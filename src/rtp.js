'use strict';

const dgram = require('node:dgram');
const crypto = require('node:crypto');
const {
  decodeG711,
  encodeG711,
  upsample8kMonoTo48kStereo,
  downsample48kStereoTo8kMono,
} = require('./audio');

function parseRemoteSdp(sdp) {
  if (typeof sdp !== 'string' || !sdp.trim()) throw new Error('The SIP INVITE did not contain an SDP offer');

  let sessionAddress = null;
  let mediaAddress = null;
  let audio = null;
  for (const rawLine of sdp.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('c=IN IP4 ')) {
      const address = line.slice('c=IN IP4 '.length).trim();
      if (audio) mediaAddress = address;
      else sessionAddress = address;
    } else if (line.startsWith('m=audio ')) {
      const parts = line.slice(2).split(/\s+/);
      audio = { port: Number(parts[1]), protocol: parts[2], payloads: parts.slice(3).map(Number) };
      mediaAddress = null;
    }
  }

  if (!audio || !Number.isInteger(audio.port) || audio.port < 1 || audio.port > 65535) {
    throw new Error('No usable audio media line was offered');
  }
  if (!/^RTP\/AVP$/i.test(audio.protocol)) {
    throw new Error(`Unsupported SIP media profile: ${audio.protocol}`);
  }

  const payloadType = audio.payloads.includes(0) ? 0 : audio.payloads.includes(8) ? 8 : null;
  if (payloadType === null) throw new Error('The caller must offer PCMU (payload 0) or PCMA (payload 8)');
  const address = mediaAddress || sessionAddress;
  if (!address || address === '0.0.0.0') throw new Error('The caller offered an unusable SDP connection address');

  return {
    address,
    port: audio.port,
    payloadType,
    codec: payloadType === 8 ? 'PCMA' : 'PCMU',
  };
}

function bindSocket(socket, port, address) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      socket.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      socket.removeListener('error', onError);
      resolve();
    };
    socket.once('error', onError);
    socket.once('listening', onListening);
    socket.bind(port, address);
  });
}

class RtpBridge {
  constructor({ rtpSocket, rtcpSocket, rtpPort, remote, config }) {
    this.rtpSocket = rtpSocket;
    this.rtcpSocket = rtcpSocket;
    this.rtpPort = rtpPort;
    this.remote = { address: remote.address, port: remote.port };
    this.codec = remote.codec;
    this.payloadType = remote.payloadType;
    this.publicIp = config.publicIp;
    this.sequence = crypto.randomInt(0, 65536);
    this.timestamp = crypto.randomInt(0, 0x7fffffff);
    this.ssrc = crypto.randomBytes(4).readUInt32BE(0);
    this.pendingPcm = Buffer.alloc(0);
    this.onPcm = () => {};
    this.closed = false;

    this.rtpSocket.on('message', (packet, remoteInfo) => this.handleRtp(packet, remoteInfo));
    this.rtcpSocket.on('message', () => {});
    this.localSdp = [
      'v=0',
      `o=sippycup 1 1 IN IP4 ${this.publicIp}`,
      `s=Sippycup Discord bridge`,
      `c=IN IP4 ${this.publicIp}`,
      't=0 0',
      `m=audio ${this.rtpPort} RTP/AVP ${this.payloadType}`,
      this.payloadType === 0 ? 'a=rtpmap:0 PCMU/8000' : 'a=rtpmap:8 PCMA/8000',
      'a=ptime:20',
      'a=sendrecv',
      '',
    ].join('\r\n');
  }

  static async create(remote, config) {
    let lastError;
    for (let port = config.portMin; port + 1 <= config.portMax; port += 2) {
      const rtpSocket = dgram.createSocket('udp4');
      const rtcpSocket = dgram.createSocket('udp4');
      try {
        await bindSocket(rtpSocket, port, config.bindIp);
        await bindSocket(rtcpSocket, port + 1, config.bindIp);
        return new RtpBridge({ rtpSocket, rtcpSocket, rtpPort: port, remote, config });
      } catch (error) {
        lastError = error;
        try { rtpSocket.close(); } catch {}
        try { rtcpSocket.close(); } catch {}
        if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
      }
    }
    throw new Error(`No RTP port pair is available in ${config.portMin}-${config.portMax}: ${lastError ? lastError.message : 'unknown error'}`);
  }

  setPcmHandler(handler) {
    this.onPcm = typeof handler === 'function' ? handler : () => {};
  }

  handleRtp(packet, remoteInfo) {
    if (this.closed || packet.length < 12 || (packet[0] >> 6) !== 2) return;
    const csrcCount = packet[0] & 0x0f;
    let headerLength = 12 + (csrcCount * 4);
    if (packet[0] & 0x10) {
      if (packet.length < headerLength + 4) return;
      const extensionWords = packet.readUInt16BE(headerLength + 2);
      headerLength += 4 + (extensionWords * 4);
    }
    if (headerLength > packet.length) return;
    let payloadEnd = packet.length;
    if (packet[0] & 0x20) {
      const padding = packet[packet.length - 1];
      if (!padding || padding > payloadEnd - headerLength) return;
      payloadEnd -= padding;
    }
    const payloadType = packet[1] & 0x7f;
    if (payloadType !== this.payloadType) return;

    // Learn the actual NAT-mapped RTP address from the first media packet.
    this.remote = { address: remoteInfo.address, port: remoteInfo.port };
    const pcm8k = decodeG711(packet.subarray(headerLength, payloadEnd), this.codec);
    if (!pcm8k.length) return;
    this.onPcm(upsample8kMonoTo48kStereo(pcm8k));
  }

  sendDiscordPcm(pcm48kStereo) {
    if (this.closed || !Buffer.isBuffer(pcm48kStereo)) return;
    this.pendingPcm = this.pendingPcm.length
      ? Buffer.concat([this.pendingPcm, pcm48kStereo])
      : pcm48kStereo;

    // A G.711 packet is 20 ms: 160 samples at 8 kHz.
    const inputFrameBytes = 960 * 4;
    while (this.pendingPcm.length >= inputFrameBytes) {
      const frame = this.pendingPcm.subarray(0, inputFrameBytes);
      this.pendingPcm = this.pendingPcm.subarray(inputFrameBytes);
      const pcm8k = downsample48kStereoTo8kMono(frame);
      const payload = encodeG711(pcm8k, this.codec);
      const packet = Buffer.allocUnsafe(12 + payload.length);
      packet[0] = 0x80;
      packet[1] = this.payloadType;
      packet.writeUInt16BE(this.sequence, 2);
      packet.writeUInt32BE(this.timestamp >>> 0, 4);
      packet.writeUInt32BE(this.ssrc, 8);
      payload.copy(packet, 12);
      this.sequence = (this.sequence + 1) & 0xffff;
      this.timestamp = (this.timestamp + 160) >>> 0;
      this.rtpSocket.send(packet, this.remote.port, this.remote.address, (error) => {
        if (error && error.code !== 'ERR_SOCKET_DGRAM_NOT_RUNNING') {
          process.emitWarning(`RTP send failed: ${error.message}`);
        }
      });
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pendingPcm = Buffer.alloc(0);
    this.rtpSocket.close();
    this.rtcpSocket.close();
  }
}

module.exports = { RtpBridge, parseRemoteSdp };
