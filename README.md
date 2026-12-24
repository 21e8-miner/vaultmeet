# VaultMeet — Zero-Download Browser Video Conferencing

VaultMeet is a clean, familiar Zoom / Google Meet–style video conferencing app where **clients simply open a private link you send them** — no downloads, no email, no password, and no account required.

## Highlights

- **1-Click Private Client Links**: Hosts click **Copy Client Link** to generate a single-use (or optional multi-client) expiring `/join/VM-XXXX-XXXX` link. Clients open it in any modern browser, enter their name, check their camera, and click **Join Meeting**.
- **Familiar Zoom & Google Meet UI**: Classic orange **New Meeting** / blue **Join** home screen, Google Meet–style pre-call preview, clean Waiting Room, Gallery & Speaker views, Screen Sharing (with mixed tab audio), **Live Closed Captions (`CC`)**, **Picture-in-Picture (`PiP`)** & double-click tile fullscreen, Reactions & Raise Hand, Group/Direct Chat with clickable links, Zoom keyboard shortcuts (`M`, `V`, `H`, `C`, `P`, `L`, hold `Space` push-to-talk), and local WebM recording.
- **High-Definition WebRTC & Low Latency**:
  - Pre-gathered ICE pools (`max-bundle` + `rtcpMuxPolicy: 'require'`) and `TCP_NODELAY` signaling for fast joins.
  - Preferred `VP9` / `H.264` / `AV1` codecs, adaptive HD bitrates (up to **1080p** + **3.5 Mbps** `detail`-hinted screen sharing + **96 kbps** 48 kHz voice), live quality presets (`Auto 720p HD`, `Full HD 1080p`, `Data Saver 360p`), and live RTT/HD network signal monitoring.
  - Code-split Vite frontend with Brotli/Gzip compression and `O(1)` indexed async server storage.
- **Security Built In**:
  - DTLS-SRTP encrypted WebRTC media and authenticated WebSocket signaling.
  - Host accounts protected with `crypto.scrypt` password hashing, `HttpOnly` `SameSite=Lax` sessions, rate limiting, CSRF header checks, and Helmet CSP headers.
  - Read-only invite previews (`GET /api/auth/invite/:code`) prevent chat/email link unfurlers from burning single-use links before the client clicks **Join Meeting**, while allowing the invited client's own authenticated browser session to re-open their link seamlessly on refresh.
  - Screen Wake Lock keeps laptop/phone displays awake mid-call, USB/Bluetooth hot-plug recovery automatically falls back if a headset disconnects, and session-deduplicated signaling prevents ghost tiles on reconnect.
  - Host Waiting Room (`Admit` / `Remove`), Lock Meeting, Mute / Mute All, and Access Activity Log.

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

### Local Demo Host Login (enabled by default; disable in production with `DEMO_MODE=false`)
- **Email:** `host@vaultmeet.local`
- **Password:** `HostSecure!2026`

## Production Deployment Notes

- **HTTPS Required for Remote Clients**: Browsers require `https://` (or `localhost`) for camera and microphone capture (`getUserMedia`). Deploy behind Caddy, Nginx, Cloudflare Tunnel, Render, Fly.io, or Railway with `NODE_ENV=production`, `TRUST_PROXY=true`, and `DEMO_MODE=false`.
- **Strict Firewalls / Corporate NAT (TURN)**: Configure TURN servers via `ICE_SERVERS_JSON`:
  ```bash
  ICE_SERVERS_JSON='[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turn:turn.yourdomain.com:3478","username":"...","credential":"..."}]'
  ```

## Tech Stack
- **Backend**: Node.js, Express, `ws` (WebSockets), Helmet, Node `crypto`
- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons, native browser WebRTC
