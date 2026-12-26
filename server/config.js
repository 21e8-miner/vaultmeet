import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

function parseIceServers() {
  if (process.env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    } catch {
      console.warn('[VaultMeet] Invalid ICE_SERVERS_JSON, falling back to default STUN servers.');
    }
  }
  return DEFAULT_STUN_SERVERS;
}

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** An env flag that is on/off when set explicitly, and otherwise follows `fallback`. */
function parseFlag(value, fallback) {
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return fallback;
}

function parseTrustProxyHops(value, isProd) {
  if (value === undefined || value === '') return isProd ? 1 : 0;
  if (value === 'true') return 1;
  if (value === 'false') return 0;
  const hops = Number(value);
  return Number.isInteger(hops) && hops >= 0 ? hops : isProd ? 1 : 0;
}

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const isProd = process.env.NODE_ENV === 'production';
const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
const accountSessionTtlMs = 24 * 60 * 60 * 1000; // 24 hours
const otcSessionTtlMs = 8 * 60 * 60 * 1000; // 8 hours
const trustProxyHops = parseTrustProxyHops(process.env.TRUST_PROXY, isProd);

export const config = {
  port: process.env.PORT ? Number(process.env.PORT) : 3456,
  host: process.env.HOST || '0.0.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd,
  // Demo accounts (one-click "Demo Host Sign In") are on everywhere, production
  // included, unless DEMO_MODE=false. Their passwords are published in the
  // README, so anyone can sign in as the demo host while this is on.
  demoMode: parseFlag(process.env.DEMO_MODE, true),
  // Self-service account creation. Closed by default in production so that a
  // stranger who finds the site cannot make themselves a host on it.
  allowSignup: parseFlag(process.env.ALLOW_SIGNUP, !isProd),
  bootstrapHost: {
    email: process.env.BOOTSTRAP_HOST_EMAIL || '',
    password: process.env.BOOTSTRAP_HOST_PASSWORD || '',
    name: process.env.BOOTSTRAP_HOST_NAME || '',
  },
  trustProxyHops,
  trustProxy: trustProxyHops > 0,
  // Extra browser origins allowed to open the signaling WebSocket (comma-separated).
  allowedOrigins: parseList(process.env.ALLOWED_ORIGINS),
  maxParticipantsPerRoom: parsePositiveInt(process.env.MAX_PARTICIPANTS, 16),
  maxWaitingPerRoom: 50,
  sessionCookieName: 'vm_session',
  accountSessionTtlMs,
  otcSessionTtlMs,
  dataDir,
  dataFile: path.join(dataDir, 'vaultmeet-db.json'),
  clientDistDir: path.resolve(__dirname, '..', 'client', 'dist'),
  iceServers: parseIceServers(),
  // Optional short-lived TURN credentials (coturn `use-auth-secret` / TURN REST API).
  turnUrls: parseList(process.env.TURN_URLS),
  turnSharedSecret: process.env.TURN_SHARED_SECRET || '',
  // Outlives the longest session, so credentials handed out at sign-in stay valid for it.
  turnCredentialTtlSec: Math.ceil(Math.max(accountSessionTtlMs, otcSessionTtlMs) / 1000) + 3600,
};

function hasCredential(server) {
  return Boolean(server && (server.credential || server.username));
}

/**
 * ICE servers for one caller. Anyone can be told about STUN servers, but TURN
 * credentials let the holder relay traffic through your TURN server, so they
 * only go to signed-in sessions. With TURN_URLS + TURN_SHARED_SECRET set, each
 * session gets its own expiring credential instead of a shared static one.
 */
export function getIceServersFor(session, now = Date.now()) {
  if (!session) {
    const open = config.iceServers.filter((s) => !hasCredential(s));
    return open.length > 0 ? open : DEFAULT_STUN_SERVERS;
  }
  const servers = [...config.iceServers];
  if (config.turnUrls.length > 0 && config.turnSharedSecret) {
    const expiry = Math.floor(now / 1000) + config.turnCredentialTtlSec;
    const username = `${expiry}:${session.id}`;
    const credential = crypto
      .createHmac('sha1', config.turnSharedSecret)
      .update(username)
      .digest('base64');
    servers.push({ urls: config.turnUrls, username, credential });
  }
  return servers;
}
