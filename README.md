# VaultMeet — Zero-Download Browser Video Conferencing

VaultMeet is a clean, familiar Zoom / Google Meet–style video conferencing app where **clients simply open a private link you send them** — no downloads, no email, no password, and no account required.

## Highlights

- **1-Click Private Client Links**: Hosts click **Copy Client Link** to generate a single-use (or optional multi-client) expiring `/join/VM-XXXX-XXXX` link. Clients open it in any modern browser, enter their name, check their camera, and click **Join Meeting**.
- **Familiar Zoom & Google Meet UI**: Classic orange **New Meeting** / blue **Join** home screen, Google Meet–style pre-call preview, clean Waiting Room, Gallery & Speaker views, Screen Sharing (with mixed tab audio), **Live Closed Captions (`CC`)**, **Picture-in-Picture (`PiP`)** & double-click tile fullscreen, Reactions & Raise Hand, Group/Direct Chat with clickable links, Zoom keyboard shortcuts (`M`, `V`, `H`, `C`, `P`, `L`, hold `Space` push-to-talk), local WebM screen recording, and one-click **audio-only recording** (**More → Record Audio Only**) that mixes everyone's audio into a single file saved on the recorder's computer, with a recording notice shown to every participant.
- **High-Definition WebRTC & Low Latency**:
  - Pre-gathered ICE pools (`max-bundle` + `rtcpMuxPolicy: 'require'`) and `TCP_NODELAY` signaling for fast joins.
  - Preferred `VP9` / `H.264` / `AV1` codecs, adaptive HD bitrates (up to **1080p** + **3.5 Mbps** `detail`-hinted screen sharing + **96 kbps** 48 kHz voice), live quality presets (`Auto 720p HD`, `Full HD 1080p`, `Data Saver 360p`), and live RTT/HD network signal monitoring.
  - Code-split Vite frontend with Brotli/Gzip compression and `O(1)` indexed async server storage.
- **Security Built In**:
  - DTLS-SRTP encrypted WebRTC media and authenticated WebSocket signaling.
  - Host accounts protected with `crypto.scrypt` password hashing (off the event loop), `HttpOnly` `SameSite=Lax` sessions, rate limiting that cannot be dodged with a forged `X-Forwarded-For`, CSRF header checks, and a Helmet CSP with no inline scripts.
  - Read-only invite previews (`GET /api/auth/invite/:code`) prevent chat/email link unfurlers from burning single-use links before the client clicks **Join Meeting**, while allowing the invited client's own authenticated browser session to re-open their link seamlessly on refresh.
  - Each host sees only their own rooms and activity. Guests never receive anyone's email address, and TURN credentials are only issued to signed-in sessions.
  - Host Waiting Room (`Admit` / `Remove`), Lock Meeting, Mute / Mute All, and Access Activity Log. Someone the host removes or declines cannot rejoin until the host sends them a new link; someone admitted who loses their connection comes straight back without waiting again.
- **Call Reliability**:
  - Screen Wake Lock keeps laptop/phone displays awake mid-call, USB/Bluetooth hot-plug recovery automatically falls back if a headset disconnects, and session-deduplicated signaling prevents ghost tiles on reconnect.
  - Each pair of participants connects in a single offer/answer round over one audio and one video stream, tagged with a shared stream id so browsers can keep lips and sound in sync.
  - Remote audio plays independently of the video tiles, so switching layout or spotlight never interrupts sound, and push-to-talk releases the microphone if the window loses focus.

## Quick Start

```bash
# 1. Install server & client dependencies
npm run install:all

# 2. Build the frontend
npm run build

# 3. Start VaultMeet (API + WebSocket signaling + Web UI on port 3456)
npm start
```

Open `http://localhost:3456` in your browser.

### Demo Host Login
- **Email:** `host@vaultmeet.local`
- **Password:** `HostSecure!2026`

The demo accounts and the one-click **Demo Host Sign In** button are on by default, in production too. Because this password is published here, anyone can sign in as the demo host while demo mode is on. Set `DEMO_MODE=false` to turn the demo accounts off; any that already exist in the database then stop being able to sign in.

### Tests

```bash
npm test
```

Runs the server test suite (Node's built-in test runner, no extra dependencies). Each test file boots the real server on a free port with a throwaway data directory and exercises it over HTTP and WebSocket: sign-in and rate limits, invite links, host isolation, waiting room, removal, reconnects, and signaling relay.

## Production Deployment Notes

- **HTTPS Required for Remote Clients**: Browsers require `https://` (or `localhost`) for camera and microphone capture (`getUserMedia`). Deploy behind Caddy, Nginx, Cloudflare Tunnel, Render, Fly.io, or Railway with `NODE_ENV=production`.
- **Host accounts**: The demo host works out of the box. For a private host account, set `BOOTSTRAP_HOST_EMAIL` and `BOOTSTRAP_HOST_PASSWORD` (and optionally `BOOTSTRAP_HOST_NAME`); it is created at startup if it does not exist yet. Visitors cannot create accounts in production unless you set `ALLOW_SIGNUP=true`. Once you have your own account, `DEMO_MODE=false` closes the public demo login.
- **Keep the data**: Accounts, rooms and invite links live in one JSON file. Set `DATA_DIR` to a persistent disk, or they are lost when the container is replaced.
- **Reverse proxy**: `TRUST_PROXY` is the number of proxies in front of the app (default `1` in production). It must match your setup: it decides which address rate limits apply to.
- **Strict Firewalls / Corporate NAT (TURN)**: Either give VaultMeet your coturn shared secret, so every session gets its own expiring credential:
  ```bash
  TURN_URLS='turn:turn.yourdomain.com:3478,turns:turn.yourdomain.com:5349'
  TURN_SHARED_SECRET='same value as coturn static-auth-secret'
  ```
  or provide a fixed list via `ICE_SERVERS_JSON`:
  ```bash
  ICE_SERVERS_JSON='[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turn:turn.yourdomain.com:3478","username":"...","credential":"..."}]'
  ```
- **Meeting size**: Calls are a peer-to-peer mesh, so every participant uploads to every other one. `MAX_PARTICIPANTS` (default `16`) caps a room; larger meetings need a media server (SFU), which VaultMeet does not include.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `3456` / `0.0.0.0` | Listen address |
| `NODE_ENV` | `development` | `production` closes open sign-up and trusts one reverse proxy |
| `DATA_DIR` | `server/data` | Directory for the JSON database |
| `BOOTSTRAP_HOST_EMAIL`, `BOOTSTRAP_HOST_PASSWORD`, `BOOTSTRAP_HOST_NAME` | unset | Create a host account at startup if missing |
| `ALLOW_SIGNUP` | off in production | Let visitors create accounts |
| `DEMO_MODE` | on | Demo accounts, sample room and one-click demo sign-in |
| `TRUST_PROXY` | `1` in production | Number of trusted reverse proxies |
| `ALLOWED_ORIGINS` | unset | Extra origins allowed to open the signaling socket |
| `MAX_PARTICIPANTS` | `16` | Participants per room |
| `TURN_URLS`, `TURN_SHARED_SECRET` | unset | Per-session TURN credentials (coturn `use-auth-secret`) |
| `ICE_SERVERS_JSON` | public STUN | Fixed ICE server list |

See [`.env.example`](.env.example) for a commented template.

## Tech Stack
- **Backend**: Node.js 20+, Express, `ws` (WebSockets), Helmet, Node `crypto`
- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons, native browser WebRTC
