'use strict';

const { PassThrough } = require('node:stream');
const prism = require('prism-media');
const {
  Client,
  GatewayIntentBits,
  ChannelType,
  PermissionFlagsBits,
} = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  StreamType,
  VoiceConnectionStatus,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  EndBehaviorType,
  entersState,
} = require('@discordjs/voice');

class DiscordGateway {
  constructor(config, store, logger = console) {
    this.config = config;
    this.store = store;
    this.logger = logger;
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildVoiceStates,
      ],
    });
    this.activeCalls = new Set();
    this.ready = false;
    this.client.once('ready', () => {
      this.ready = true;
      this.logger.info?.(`Discord bot ready as ${this.client.user.tag}`);
    });
    this.client.on('error', (error) => this.logger.error?.('Discord client error', error));
    this.client.on('shardError', (error) => this.logger.error?.('Discord gateway shard error', error));
  }

  async start() {
    if (!this.config.discord.token) {
      this.logger.warn?.('DISCORD_BOT_TOKEN is not set; Discord voice calls will be unavailable');
      return false;
    }
    await this.client.login(this.config.discord.token);
    return true;
  }

  isReady() {
    return this.ready && this.client.isReady();
  }

  async getGuild(guildId) {
    if (!this.isReady()) throw new Error('Discord bot is not connected');
    const guild = this.client.guilds.cache.get(String(guildId)) || await this.client.guilds.fetch(String(guildId));
    if (!guild) throw new Error(`The bot cannot access Discord server ${guildId}`);
    return guild;
  }

  async listGuilds() {
    if (!this.isReady()) return [];
    return this.client.guilds.cache.map((guild) => ({ id: guild.id, name: guild.name }));
  }

  async listVoiceChannels(guildId) {
    const guild = await this.getGuild(guildId);
    const channels = await guild.channels.fetch();
    return channels
      .filter((channel) => channel && channel.type === ChannelType.GuildVoice)
      .map((channel) => ({ id: channel.id, name: channel.name, members: channel.members.size }));
  }

  async validateRoute(route) {
    const guild = await this.getGuild(route.guildId);
    if (route.type === 'channel') {
      const channel = await guild.channels.fetch(route.targetId);
      if (!channel || channel.type !== ChannelType.GuildVoice) {
        throw new Error('The selected destination must be a normal Discord voice channel');
      }
      return true;
    }

    if (route.type === 'user') {
      await guild.members.fetch(route.targetId);
      return true;
    }
    throw new Error('Route type must be channel or user');
  }

  async createPrivateCallRoom(guild, userId) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) throw new Error('That Discord user is not a member of the configured server');

    const safeName = (member.displayName || member.user.username)
      .toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'user';
    const channel = await guild.channels.create({
      name: `sippycup-${safeName}`,
      type: ChannelType.GuildVoice,
      reason: 'Temporary private voice room for an incoming SIP call',
      permissionOverwrites: [
        {
          id: guild.roles.everyone.id,
          deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
        },
        {
          id: userId,
          allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak],
        },
        {
          id: this.client.user.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.Connect,
            PermissionFlagsBits.Speak,
            PermissionFlagsBits.ManageChannels,
          ],
        },
      ],
    });

    try {
      await member.send(
        `You have an incoming voice call through Sippycup. Join <#${channel.id}> to answer. ` +
        'The call will expire if you do not join soon. You can leave the room to hang up.'
      );
    } catch (error) {
      await channel.delete('Could not deliver the private call invitation').catch(() => {});
      throw new Error(`Could not DM ${member.user.username}; they may have DMs disabled (${error.message})`);
    }

    return { channel, member };
  }

  async waitForMember(channel, userId, timeoutMs, signal) {
    if (signal?.aborted) throw signal.reason || new Error('The call was cancelled');
    if (channel.members.has(userId)) return;
    await new Promise((resolve, reject) => {
      const finish = (error) => {
        clearTimeout(timeout);
        this.client.off('voiceStateUpdate', onVoiceState);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(() => finish(new Error('The Discord user did not answer the call')), timeoutMs);
      const onVoiceState = (_oldState, newState) => {
        if (newState.id === userId && newState.channelId === channel.id) finish();
      };
      const onAbort = () => finish(signal.reason || new Error('The call was cancelled'));
      this.client.on('voiceStateUpdate', onVoiceState);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async openCall(route, callbacks = {}) {
    if (callbacks.signal?.aborted) throw callbacks.signal.reason || new Error('The call was cancelled');
    if (!this.isReady()) throw new Error('Discord bot is not connected');
    const guild = await this.getGuild(route.guildId);
    let channel;
    let ownedChannel = false;

    if (route.type === 'channel') {
      channel = await guild.channels.fetch(route.targetId);
      if (!channel || channel.type !== ChannelType.GuildVoice) {
        throw new Error('The configured Discord voice channel no longer exists');
      }
    } else if (route.type === 'user') {
      const result = await this.createPrivateCallRoom(guild, route.targetId);
      channel = result.channel;
      ownedChannel = true;
      try {
        await this.waitForMember(channel, route.targetId, this.config.calls.userRingSeconds * 1000, callbacks.signal);
      } catch (error) {
        await channel.delete('The Discord call was not answered').catch(() => {});
        throw error;
      }
    } else {
      throw new Error('Unsupported Discord route type');
    }

    if (callbacks.signal?.aborted) {
      if (ownedChannel) await channel.delete('The SIP call was cancelled').catch(() => {});
      throw callbacks.signal.reason || new Error('The call was cancelled');
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });

    let onAbort;
    try {
      const abortPromise = callbacks.signal ? new Promise((_, reject) => {
        onAbort = () => reject(callbacks.signal.reason || new Error('The call was cancelled'));
        if (callbacks.signal.aborted) onAbort();
        else callbacks.signal.addEventListener('abort', onAbort, { once: true });
      }) : new Promise(() => {});
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Ready, 20_000),
        abortPromise,
      ]);
    } catch (error) {
      connection.destroy();
      if (ownedChannel) await channel.delete('The voice connection failed').catch(() => {});
      throw new Error(`Could not connect to Discord voice: ${error.message}`);
    } finally {
      if (onAbort) callbacks.signal?.removeEventListener('abort', onAbort);
    }

    const incomingPcm = new PassThrough({ highWaterMark: 3840 * 20 });
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    const resource = createAudioResource(incomingPcm, { inputType: StreamType.Raw });
    player.on('error', (error) => this.logger.error?.('Discord audio player error', error));
    player.play(resource);
    connection.subscribe(player);

    const subscriptions = new Map();
    const targetUserId = route.type === 'user' ? route.targetId : null;
    const onVoiceStateUpdate = (oldState, newState) => {
      if (targetUserId && newState.id === targetUserId && oldState.channelId === channel.id && newState.channelId !== channel.id) {
        callbacks.onDisconnected?.();
      }
    };
    this.client.on('voiceStateUpdate', onVoiceStateUpdate);

    const onSpeaking = (userId) => {
      if (userId === this.client.user.id || (targetUserId && userId !== targetUserId) || subscriptions.has(userId)) return;
      const opusStream = connection.receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.AfterSilence, duration: 1000 },
      });
      const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
      subscriptions.set(userId, { opusStream, decoder });
      opusStream.pipe(decoder);
      decoder.on('data', (pcm) => callbacks.onPcmFromDiscord?.(pcm));
      const remove = () => {
        const current = subscriptions.get(userId);
        if (current && current.decoder === decoder) subscriptions.delete(userId);
        decoder.destroy();
      };
      opusStream.once('end', remove);
      opusStream.once('close', remove);
      opusStream.once('error', (error) => this.logger.warn?.(`Discord voice receive stream error: ${error.message}`));
      decoder.once('error', (error) => this.logger.warn?.(`Opus decode error: ${error.message}`));
    };

    connection.receiver.speaking.on('start', onSpeaking);
    const call = {
      channelId: channel.id,
      guildId: guild.id,
      writePcmFromSip: (pcm) => {
        if (!incomingPcm.destroyed && Buffer.isBuffer(pcm)) incomingPcm.write(pcm);
      },
      close: async () => {
        connection.receiver.speaking.off('start', onSpeaking);
        this.client.off('voiceStateUpdate', onVoiceStateUpdate);
        for (const { opusStream, decoder } of subscriptions.values()) {
          opusStream.destroy();
          decoder.destroy();
        }
        subscriptions.clear();
        incomingPcm.end();
        player.stop(true);
        connection.destroy();
        if (ownedChannel) {
          await channel.delete('Sippycup call ended').catch(() => {});
        }
      },
    };

    this.activeCalls.add(call);
    const originalClose = call.close;
    call.close = async () => {
      this.activeCalls.delete(call);
      await originalClose();
    };

    connection.on('stateChange', (_oldState, newState) => {
      if (newState.status === VoiceConnectionStatus.Destroyed) {
        callbacks.onDisconnected?.();
      }
    });
    player.on('stateChange', (_oldState, newState) => {
      if (newState.status === AudioPlayerStatus.Idle && !incomingPcm.readableEnded) {
        // The player can return to idle during stream starvation; keep the call alive.
      }
    });

    return call;
  }

  async close() {
    for (const call of [...this.activeCalls]) await call.close().catch(() => {});
    this.client.destroy();
    this.ready = false;
  }
}

module.exports = { DiscordGateway };
