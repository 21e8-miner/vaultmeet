import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { config, getIceServersFor } from './config.js';
import { requireCsrfHeader } from './security.js';
import { store } from './store.js';
import { attachSession, createAuthRouter } from './routes/auth.js';
import { createRoomsRouter } from './routes/rooms.js';
import { SignalingHub } from './signaling.js';

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) {
  app.set('trust proxy', config.trustProxyHops);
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

// Same-origin signaling socket, spelled out for browsers whose CSP 'self' does not cover ws(s):
function signalingSocketSources(req) {
  const host = String(req.headers.host || '');
  return /^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host) ? [`ws://${host}`, `wss://${host}`] : [];
}

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // The Vite build ships only external module scripts, so no inline script is allowed.
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'", 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:', 'mediastream:'],
        connectSrc: ["'self'", (req) => signalingSocketSources(req).join(' ') || "'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);

app.use((_req, res, next) => {
  res.setHeader(
    'Permissions-Policy',
    'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()'
  );
  next();
});

app.use(express.json({ limit: '64kb' }));
app.use(cookieParser());
app.use(attachSession);

app.use('/api', requireCsrfHeader);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'VaultMeet', timestamp: Date.now() });
});

app.get('/api/config', (req, res) => {
  // The answer depends on who is asking (TURN credentials need a session), so it is not cached.
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    iceServers: getIceServersFor(req.session),
    demoMode: config.demoMode,
    allowSignup: config.allowSignup,
    encryption: 'WebRTC DTLS-SRTP (Peer Encrypted)',
  });
});

const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

const signalingHub = new SignalingHub(server);

app.use('/api/auth', createAuthRouter());
app.use('/api/rooms', createRoomsRouter(signalingHub));

// Unknown API routes and API errors answer in JSON, like every other API response.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found.' });
});

app.use((err, req, res, next) => {
  if (res.headersSent || !req.path.startsWith('/api')) return next(err);
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request is too large.' });
  }
  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Request body is not valid JSON.' });
  }
  console.error('[VaultMeet] Request failed:', err);
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// Pre-warm Brotli/Gzip asset buffers on startup (auto-refreshes if rebuilt)
warmStaticCache();

if (fs.existsSync(config.clientDistDir)) {
  const assetsDir = path.join(config.clientDistDir, 'assets');
  const indexHtmlPath = path.join(config.clientDistDir, 'index.html');

  app.get('/assets/:file', (req, res, next) => {
    const safeName = path.basename(req.params.file);
    const fullPath = path.join(assetsDir, safeName);
    if (!sendCachedAsset(req, res, fullPath, 'public, max-age=31536000, immutable')) {
      // A missing hashed asset (e.g. a tab still open from before a deploy) must
      // be a 404, not the HTML shell served with a 200.
      res.status(404).type('text/plain').send('Not found');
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
  const { port } = server.address();
  console.log(`\n  VaultMeet Secure Conferencing running on http://localhost:${port}`);
  if (config.demoMode) {
    console.log('  Demo Mode Active (accounts with published passwords exist):');
    console.log('    Host:   host@vaultmeet.local   / HostSecure!2026');
    console.log('    Client: client@vaultmeet.local / ClientSecure!2026');
    if (config.isProd) {
      console.warn(
        '  Note: the demo host password is public, so anyone can sign in as that host. Set DEMO_MODE=false to turn the demo accounts off.'
      );
    }
  }
  if (!config.allowSignup) {
    console.log(
      '  Account sign-up is closed (set BOOTSTRAP_HOST_EMAIL / BOOTSTRAP_HOST_PASSWORD to create a host, or ALLOW_SIGNUP=true).'
    );
  }
  console.log('');
});

// Stop cleanly: tell connected clients, write pending data, then exit.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  ${signal} received, shutting down…`);
  signalingHub.close();
  server.close();
  server.closeIdleConnections?.();
  store
    .close()
    .catch((err) => console.error('[VaultMeet] Final save failed:', err.message))
    .finally(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
