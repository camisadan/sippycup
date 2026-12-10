# Security policy

Sippycup is an early-stage SIP gateway. Do not expose its SIP listener directly to the public Internet without a firewall and, preferably, a SIP-aware SBC.

## Reporting a vulnerability

Please do not publish credentials, SIP traces containing personal data, or an exploitable security issue in a public issue. Use GitHub's private vulnerability reporting for this repository. Include the affected version, deployment mode, impact, and a minimal reproduction where possible.

## Deployment baseline

- Keep the Drachtio admin port (9022) private.
- Restrict SIP and RTP ingress to the MikoPBX host/network.
- Use unique SIP, Drachtio, and session secrets.
- Put the dashboard behind HTTPS and restrict OAuth access with `ADMIN_USER_IDS`.
- Keep the Discord bot's server permissions as narrow as practical.
- Back up the SQLite data volume and protect it as sensitive operational data.
