import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { config } from './config.js';
import { requireCsrfHeader } from './security.js';
import { attachSession, createAuthRouter } from './routes/auth.js';
import { createRoomsRouter } from './routes/rooms.js';
import { SignalingHub } from './signaling.js';

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) {
  app.set('trust proxy', 1);
}

// In-memory pre-compressed static asset cache (Brotli + Gzip + ETag) for sub-millisecond serving
const CONTENT_TYPES = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const staticCache = new Map(); // filePath -> { mtimeMs, etag, contentType, raw, br, gz }

function getCachedAsset(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const cached = staticCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached;
  }

  const raw = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const etag = `"${crypto.createHash('sha1').update(raw).digest('base64url')}"`;
  const compressible = ext in CONTENT_TYPES && raw.length > 256;

  const entry = {
    mtimeMs: stat.mtimeMs,
    etag,
    contentType: CONTENT_TYPES[ext] || 'application/octet-stream',
    raw,
    br: compressible
      ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } })
      : null,
    gz: compressible ? zlib.gzipSync(raw, { level: 6 }) : null,
  };
  staticCache.set(filePath, entry);
  return entry;
}

function warmStaticCache() {
  if (!fs.existsSync(config.clientDistDir)) return;
  getCachedAsset(path.join(config.clientDistDir, 'index.html'));
  const assetsDir = path.join(config.clientDistDir, 'assets');
  if (fs.existsSync(assetsDir)) {
    for (const file of fs.readdirSync(assetsDir)) {
      getCachedAsset(path.join(assetsDir, file));
    }
  }
}

function sendCachedAsset(req, res, filePath, cacheControl) {
  const entry = getCachedAsset(filePath);
  if (!entry) return false;

  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('ETag', entry.etag);
  res.setHeader('Vary', 'Accept-Encoding');

  if (req.headers['if-none-match'] === entry.etag) {
    res.status(304).end();
    return true;
  }

  res.setHeader('Content-Type', entry.contentType);
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (entry.br && acceptEncoding.includes('br')) {
    res.setHeader('Content-Encoding', 'br');
    res.setHeader('Content-Length', entry.br.length);
    res.end(entry.br);
  } else if (entry.gz && acceptEncoding.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', entry.gz.length);
    res.end(entry.gz);
  } else {
    res.setHeader('Content-Length', entry.raw.length);
    res.end(entry.raw);
  }
  return true;
}

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'", 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:', 'mediastream:'],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);

app.use(express.json({ limit: '64kb' }));
app.use(cookieParser());
app.use(attachSession);

app.use('/api', requireCsrfHeader);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'VaultMeet', timestamp: Date.now() });
});

app.get('/api/config', (_req, res) => {
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.json({
    iceServers: config.iceServers,
    demoMode: config.demoMode,
    encryption: 'WebRTC DTLS-SRTP (Peer Encrypted)',
  });
});

const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

const signalingHub = new SignalingHub(server);

app.use('/api/auth', createAuthRouter());
app.use('/api/rooms', createRoomsRouter(signalingHub));

// Pre-warm Brotli/Gzip asset buffers on startup (auto-refreshes if rebuilt)
warmStaticCache();

if (fs.existsSync(config.clientDistDir)) {
  const assetsDir = path.join(config.clientDistDir, 'assets');
  const indexHtmlPath = path.join(config.clientDistDir, 'index.html');

  app.get('/assets/:file', (req, res, next) => {
    const safeName = path.basename(req.params.file);
    const fullPath = path.join(assetsDir, safeName);
    if (!sendCachedAsset(req, res, fullPath, 'public, max-age=31536000, immutable')) {
      return next();
    }
  });

  app.use(express.static(config.clientDistDir, { index: false, maxAge: '1h' }));

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
      return next();
    }
    if (!sendCachedAsset(req, res, indexHtmlPath, 'no-cache')) {
      return next();
    }
  });
} else {
  app.get('/', (_req, res) => {
    res
      .type('text/plain')
      .send('VaultMeet API is running. Run `npm run build` or `npm run dev:client` for the UI.');
  });
}

server.listen(config.port, config.host, () => {
  console.log(`\n  VaultMeet Secure Conferencing running on http://localhost:${config.port}`);
  if (config.demoMode) {
    console.log('  Demo Mode Active:');
    console.log('    Host:   host@vaultmeet.local   / HostSecure!2026');
    console.log('    Client: client@vaultmeet.local / ClientSecure!2026');
  }
  console.log('');

  // Self-healing Cloudflare Quick Tunnel so remote clients always get a working HTTPS link
  const userPinnedPublicUrl = Boolean(process.env.PUBLIC_URL);
  if (!userPinnedPublicUrl && process.env.DISABLE_AUTO_TUNNEL !== 'true') {
    const candidates = [
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
      'cloudflared',
    ];
    const tryBin = candidates.find((c) => c === 'cloudflared' || fs.existsSync(c)) || 'cloudflared';
    let shuttingDown = false;
    let activeTunnel = null;

    const launchTunnel = () => {
      if (shuttingDown) return;
      try {
        const cf = spawn(tryBin, ['tunnel', '--url', `http://127.0.0.1:${config.port}`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        activeTunnel = cf;
        const onData = (chunk) => {
          const text = chunk.toString('utf8');
          const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
          if (match && process.env.PUBLIC_URL !== match[0]) {
            process.env.PUBLIC_URL = match[0];
            console.log(`  Public Client HTTPS Tunnel Ready: ${match[0]}`);
          }
        };
        cf.stdout.on('data', onData);
        cf.stderr.on('data', onData);
        cf.on('error', () => {});
        cf.on('close', () => {
          if (activeTunnel === cf) activeTunnel = null;
          if (!shuttingDown) {
            delete process.env.PUBLIC_URL;
            setTimeout(launchTunnel, 3500).unref?.();
          }
        });
      } catch {
        // cloudflared unavailable; local mode only
      }
    };

    launchTunnel();
    process.on('exit', () => {
      shuttingDown = true;
      try {
        activeTunnel?.kill();
      } catch {
        // ignore
      }
    });
  }
});
