# Sippycup

Sippycup is a self-hosted SIP-to-Discord voice gateway. It is designed to be added to MikoPBX as a SIP telephony provider and to route dialled extensions into Discord voice channels or invitation-based private voice rooms.

**Current release:** early functional foundation (`0.1.0`). The web dashboard, OAuth2 login, route configuration, SIP registration/authentication, Drachtio signalling container, G.711 RTP bridge, Discord voice connection and image publishing workflow are included. Test against a non-production MikoPBX instance before putting it into service.

## What it does

- Accepts a SIP provider registration from MikoPBX using SIP Digest authentication.
- Receives SIP INVITEs and routes the called extension to a configured Discord destination.
- Routes an extension to an existing Discord voice channel, or to an individual Discord user who receives a DM invitation to join a temporary private voice room.
- Supports exact extension maps such as `4001 -> Alice` and `4004 -> #engineering`.
- Supports optional fuzzy user dialling. For example, with prefix `8`, dial `8` followed by at least four digits from a configured user's Discord ID. One match is accepted; ambiguous matches are rejected. Exact extension routes take priority.
- Bridges bidirectional voice audio between SIP RTP (PCMU/PCMA) and Discord voice.
- Provides a Discord OAuth2-protected web dashboard for status, route configuration, fuzzy-dial settings and call history.
- Includes a JsSIP WebSocket registration probe using a separate optional SIP account.
- Builds multi-architecture Docker images and publishes them to GHCR on pushes to `main` and version tags.

## Discord account model

Sippycup uses a **Discord bot account**, not an automated normal user account. A bot can join a server voice channel. It cannot start a normal private Discord user-to-user call on behalf of a human. For an individual-user destination, Sippycup creates a voice room visible only to the bot and the selected server member, sends that member a DM invitation, and waits for them to join. The person must accept by joining the room. The temporary room is deleted when the SIP call ends.

This requires the callee to share a server with the bot and to allow DMs from it. The bot needs permission to create and delete channels and connect to/speak in voice channels. Enable the **Server Members Intent** in the Discord Developer Portal for user-route validation and member lookups.

## Architecture

```text
MikoPBX
  | SIP REGISTER / INVITE / BYE (UDP 5060)
  | RTP audio (UDP 20000-20100)
  v
Drachtio SIP engine
  | drachtio-srf control connection
  v
Sippycup Node.js application
  | discord.js + @discordjs/voice
  | RTP G.711 <-> PCM 48 kHz
  v
Discord voice channel / private invitation room
```

Drachtio is included because JsSIP is a SIP **user-agent client**, not a SIP registrar/server. The main provider-facing SIP listener therefore uses Drachtio and its pure-JavaScript `drachtio-srf` control library. JsSIP is included for the optional browser-side WebSocket registration probe. `discord.js` handles Discord API access and `@discordjs/voice` handles the voice gateway/audio streams.

## Quick start with Docker Compose

1. Create a Discord application and bot in the [Discord Developer Portal](https://discord.com/developers/applications). Enable the Server Members Intent. Add the bot to the server containing the intended voice destinations. Grant it View Channels, Manage Channels, Connect, Speak and Send Messages. For user routes, the bot needs permission to DM the target user.
2. Copy the example environment file and edit it:

   ```sh
   cp .env.example .env
   ```

3. Set at least:
   - `DISCORD_BOT_TOKEN`
   - `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`
   - `DISCORD_REDIRECT_URI` to `https://your-dashboard-host/auth/discord/callback`
   - `ADMIN_USER_IDS` to the Discord user ID(s) allowed to administer Sippycup
   - a random `SESSION_SECRET`
   - a random `SIP_PASSWORD`
   - a separate random `DRAUGHTIO_SECRET` of at least 16 characters (hexadecimal is ideal)
   - `SIP_REALM` and `SIP_ADVERTISED_HOST`
   - `RTP_PUBLIC_IP` to the IP address MikoPBX can reach for RTP
4. Keep the Drachtio admin port `9022` private. The Compose file does not publish it to the host. Do not expose it to the public Internet.
5. Start the stack:

   ```sh
   docker compose pull
   docker compose up -d
   docker compose logs -f sippycup drachtio
   ```

6. Put the web dashboard behind HTTPS using a reverse proxy. Visit `https://your-dashboard-host` and sign in with an allowlisted Discord account.

The web UI is bound to `127.0.0.1:3000` on the Docker host; put it behind HTTPS using a reverse proxy on the host. SIP UDP `5060` and RTP UDP `20000-20100` are bound only to `SIP_BIND_IP`, which must be an IPv4 address assigned to the Docker host. Set `SIP_BIND_IP` to the server's LAN address for a local deployment, or preferably its WireGuard address when MikoPBX is on another network. Set `RTP_PUBLIC_IP` to the address that MikoPBX can actually reach. Restrict the host firewall to the MikoPBX peer/address. Do not expose SIP/RTP to the whole Internet.

## MikoPBX provider configuration

In MikoPBX, open **Call Routing → Telephony Providers → Connect SIP**. Use the following values:

| MikoPBX field | Value |
| --- | --- |
| Provider name | Sippycup |
| Account type | **Outgoing Registration** |
| Host / server | `SIP_ADVERTISED_HOST` |
| Port | `5060` |
| Username | `SIP_USERNAME` |
| Password | `SIP_PASSWORD` |
| Transport | UDP |
| DTMF mode | Auto |

The direction matters: **Outgoing Registration** means MikoPBX registers to Sippycup. Sippycup challenges the REGISTER with SIP Digest and accepts authenticated registrations. MikoPBX then sends calls to the provider host. The alternative MikoPBX **Incoming Registration** mode is for an external endpoint registering to MikoPBX, which is not the default integration path here.

After saving the provider, check the Sippycup dashboard's SIP engine status and MikoPBX's provider registration status. Create an outbound route in MikoPBX that sends the desired number range to the Sippycup provider.

Example dial plan:

- `4001` routes to the user extension assigned to Alice.
- `4004` routes to the configured Engineering voice channel.
- `8` plus a unique fragment of a configured user's Discord ID uses fuzzy dialling (when enabled).

The caller dials these numbers from a MikoPBX extension/phone. The corresponding Discord voice participant can speak back through the same call.

## Discord route setup

In the web dashboard:

1. Select a Discord server the bot has joined.
2. Choose `Voice channel` or `Individual user`.
3. Enter a numeric SIP extension.
4. Select a voice channel or enter the target user's Discord ID.
5. Save the route.

For an individual user, the user must be a member of the selected server. The bot creates a temporary private room, sends a DM, and waits up to `USER_CALL_RING_SECONDS` for the person to join. If they do not join, the SIP call is rejected as unanswered.

Fuzzy dialling only searches the user routes already configured in the dashboard; it does not enumerate or call arbitrary Discord accounts. A longer ID fragment reduces ambiguity.

## JsSIP registration probe

The dashboard includes a JsSIP registration probe for SIP-over-WebSocket interoperability. Drachtio listens for WebSocket SIP on TCP `5061`. Set `SIP_WEBPHONE_USERNAME` and `SIP_WEBPHONE_PASSWORD` to create a **separate** Digest-authenticated account for the probe. Do not reuse the Miko trunk username; registrations are tracked per SIP username.

The browser requires `wss://` when the dashboard is served over HTTPS. Terminate TLS at a reverse proxy and forward WebSocket traffic to Drachtio port `5061`. Example Caddy site (adjust DNS/network names):

```caddyfile
sip-ws.example.com {
    reverse_proxy drachtio:5061
}
```

The probe tests SIP registration only. It is not a WebRTC media phone; the SIP-to-Discord media bridge currently accepts RTP/AVP with PCMU or PCMA.

## Environment variables

See [`.env.example`](.env.example) for the full list. Important settings:

| Variable | Purpose |
| --- | --- |
| `DISCORD_BOT_TOKEN` | Discord bot token |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | Discord OAuth2 application credentials |
| `DISCORD_REDIRECT_URI` | Exact OAuth2 callback URL |
| `ADMIN_USER_IDS` | Comma-separated Discord user IDs allowed into the dashboard |
| `SIP_USERNAME`, `SIP_PASSWORD` | MikoPBX provider registration credentials |
| `SIP_REALM` | SIP Digest realm |
| `SIP_ADVERTISED_HOST` | Hostname/IP shown in the provider settings |
| `DRAUGHTIO_SECRET` | Drachtio Node-control secret; must match the generated Drachtio config |
| `RTP_PUBLIC_IP` | Address advertised in SDP and reachable by MikoPBX |
| `RTP_PORT_MIN`, `RTP_PORT_MAX` | UDP RTP/RTCP port range |
| `MAX_CONCURRENT_CALLS` | Concurrent call limit |
| `FUZZY_DIAL_ENABLED`, `FUZZY_DIAL_PREFIX`, `FUZZY_DIAL_MIN_DIGITS` | Fuzzy dial settings |
| `DATABASE_PATH` | SQLite database path |

## Docker image publishing

The GitHub Actions workflow builds `linux/amd64` and `linux/arm64` images and publishes:

```sh
docker pull ghcr.io/camisadan/sippycup:latest
```

The workflow requires the repository's default `GITHUB_TOKEN` to have package write permission, which is declared in the workflow. On the first package publication, check the GHCR package visibility and make it public if you want unauthenticated pulls.

## Current limitations

This is an initial release, not a carrier-grade SBC:

- The media bridge currently negotiates only PCMU (G.711 μ-law) and PCMA (G.711 A-law) over RTP/AVP. Other codecs and secure RTP profiles are rejected.
- The RTP path uses a minimal packet handler and no adaptive jitter buffer, packet-loss concealment, echo cancellation or transcoding. For best results use 20 ms G.711 packets and a stable low-latency LAN.
- RTCP is received and discarded; detailed RTP statistics are not yet collected.
- SIP re-INVITE media renegotiation is rejected with `488 Not Acceptable Here`.
- DTMF forwarding, call transfer, hold, voicemail and multiple simultaneous Discord participants mixed into one RTP stream are not implemented.
- Discord voice receive is not a documented stable Discord API surface; behaviour may change with Discord voice protocol updates.
- A user's direct call is represented by a temporary private server voice room and a DM invitation, not a normal Discord DM/group call.
- SIP/TLS, SIP over WSS provider registration, IP allowlists, fail2ban integration and external SBC integration are deployment responsibilities for now.

Do not expose the SIP listener to the whole Internet without network restrictions and an SBC/firewall. Use strong unique secrets, restrict the bot's server permissions, keep the Drachtio admin socket private and back up the SQLite volume.

## Development

```sh
npm install
npm run check
npm test
```

The Drachtio server must be running and reachable at `DRAUGHTIO_HOST:DRAUGHTIO_PORT` before the SIP gateway can accept traffic.
