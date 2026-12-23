import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
  return [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];
}

export const config = {
  port: Number(process.env.PORT || 3456),
  host: process.env.HOST || '0.0.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  demoMode: process.env.DEMO_MODE !== 'false',
  trustProxy: process.env.TRUST_PROXY === 'true' || process.env.NODE_ENV === 'production',
  sessionCookieName: 'vm_session',
  accountSessionTtlMs: 24 * 60 * 60 * 1000, // 24 hours
  otcSessionTtlMs: 8 * 60 * 60 * 1000, // 8 hours
  dataDir: path.join(__dirname, 'data'),
  dataFile: path.join(__dirname, 'data', 'vaultmeet-db.json'),
  clientDistDir: path.resolve(__dirname, '..', 'client', 'dist'),
  iceServers: parseIceServers(),
};
