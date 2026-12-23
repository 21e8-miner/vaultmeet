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

// Lightweight zero-dependency Brotli / Gzip compression for fast client loads
const COMPRESSIBLE = /\.(js|css|html|svg|json)$/i;
function sendCompressedStatic(req, res, filePath, cacheControl) {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const ext = path.extname(filePath).toLowerCase();
  const contentTypes = {
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
  };

  res.setHeader('Cache-Control', cacheControl);
  if (contentTypes[ext]) res.setHeader('Content-Type', contentTypes[ext]);
  res.setHeader('Vary', 'Accept-Encoding');

  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.status(404).end();
  });

  if (COMPRESSIBLE.test(filePath) && acceptEncoding.includes('br')) {
    res.setHeader('Content-Encoding', 'br');
    stream.pipe(zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })).pipe(res);
  } else if (COMPRESSIBLE.test(filePath) && acceptEncoding.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    stream.pipe(zlib.createGzip({ level: 6 })).pipe(res);
  } else {
    stream.pipe(res);
  }
}

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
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

// API routes protected against CSRF on mutating methods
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
// Keep HTTP connections warm for faster API & asset round trips
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

const signalingHub = new SignalingHub(server);

app.use('/api/auth', createAuthRouter());
app.use('/api/rooms', createRoomsRouter(signalingHub));

// Serve built React frontend with Brotli/Gzip compression & immutable asset caching
if (fs.existsSync(config.clientDistDir)) {
  const assetsDir = path.join(config.clientDistDir, 'assets');

  app.get('/assets/:file', (req, res, next) => {
    const safeName = path.basename(req.params.file);
    const fullPath = path.join(assetsDir, safeName);
    if (!fs.existsSync(fullPath)) return next();
    return sendCompressedStatic(req, res, fullPath, 'public, max-age=31536000, immutable');
  });

  app.use(express.static(config.clientDistDir, { index: false, maxAge: '1h' }));

  const indexHtmlPath = path.join(config.clientDistDir, 'index.html');
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
      return next();
    }
    return sendCompressedStatic(req, res, indexHtmlPath, 'no-cache');
  });
} else {
  app.get('/', (_req, res) => {
    res.type('text/plain').send('VaultMeet API is running. Run `npm run build` or `npm run dev:client` for the UI.');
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
});
