// Black-box test harness: boots the real server in a child process on a free
// port with a throwaway data directory, and talks to it over HTTP and WebSocket.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEMO_HOST = { email: 'host@vaultmeet.local', password: 'HostSecure!2026' };

export async function startServer(env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultmeet-test-'));
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: repoRoot,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: '0',
      DATA_DIR: dataDir,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Server did not start in time. Output:\n${output}`)),
      15000
    );
    const onData = (chunk) => {
      output += chunk.toString();
      const match = output.match(/running on http:\/\/localhost:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (code ${code}). Output:\n${output}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    dataDir,
    output: () => output,
    client: (defaultHeaders) => createClient(baseUrl, defaultHeaders),
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        await exited;
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** A cookie-keeping API client, like one browser profile. */
export function createClient(baseUrl, defaultHeaders = {}) {
  let cookie = '';
  async function call(method, urlPath, body, headers = {}) {
    const res = await fetch(baseUrl + urlPath, {
      method,
      headers: {
        'X-Requested-With': 'VaultMeet',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
        ...defaultHeaders,
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(';')[0];
      if (pair.startsWith('vm_session=')) cookie = pair === 'vm_session=' ? '' : pair;
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, json, text, headers: res.headers };
  }
  return {
    get: (p, headers) => call('GET', p, undefined, headers),
    post: (p, body = {}, headers) => call('POST', p, body, headers),
    patch: (p, body = {}, headers) => call('PATCH', p, body, headers),
    delete: (p, headers) => call('DELETE', p, undefined, headers),
    get cookie() {
      return cookie;
    },
    set cookie(value) {
      cookie = value;
    },
    openSocket: (options) => openSocket(baseUrl, cookie, options),
  };
}

/**
 * A signaling connection with an inbox: `next(type)` resolves with the next
 * message of that type (or of any type in an array), whether already received
 * or yet to arrive, or null on timeout.
 */
export function openSocket(baseUrl, cookie, { origin } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(baseUrl.replace(/^http/, 'ws') + '/ws', {
      headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) },
    });
    const inbox = [];
    const pending = new Set();
    let closeInfo = null;
    const closeWaiters = [];

    ws.on('message', (raw) => {
      inbox.push(JSON.parse(raw.toString()));
      for (const attempt of [...pending]) attempt();
    });
    ws.on('close', (code, reason) => {
      closeInfo = { code, reason: reason.toString() };
      for (const done of closeWaiters.splice(0)) done(closeInfo);
    });

    const socket = {
      raw: ws,
      send: (payload) => ws.send(JSON.stringify(payload)),
      next(type, timeoutMs = 2000) {
        const types = Array.isArray(type) ? type : [type];
        return new Promise((done) => {
          const attempt = () => {
            const index = inbox.findIndex((m) => types.includes(m.type));
            if (index === -1) return false;
            const [message] = inbox.splice(index, 1);
            pending.delete(attempt);
            clearTimeout(timer);
            done(message);
            return true;
          };
          const timer = setTimeout(() => {
            pending.delete(attempt);
            done(null);
          }, timeoutMs);
          if (!attempt()) pending.add(attempt);
        });
      },
      /** Collects every message of a type that arrives until the line goes quiet. */
      async drain(type, quietMs = 300) {
        const messages = [];
        for (let m; (m = await socket.next(type, quietMs)); ) messages.push(m);
        return messages;
      },
      closed(timeoutMs = 2000) {
        if (closeInfo) return Promise.resolve(closeInfo);
        return new Promise((done) => {
          const timer = setTimeout(() => done(null), timeoutMs);
          closeWaiters.push((info) => {
            clearTimeout(timer);
            done(info);
          });
        });
      },
      close: () => ws.close(),
    };

    ws.once('open', () => resolve(socket));
    ws.once('unexpected-response', (_req, res) =>
      reject(Object.assign(new Error(`WebSocket upgrade refused: ${res.statusCode}`), { status: res.statusCode }))
    );
    ws.once('error', reject);
  });
}

/** Signs in the demo host and creates a room; the usual starting point for a meeting test. */
export async function hostWithRoom(server, roomOptions = {}) {
  const host = server.client();
  const login = await host.post('/api/auth/login', DEMO_HOST);
  if (login.status !== 200) throw new Error(`Demo host sign-in failed: ${login.text}`);
  const created = await host.post('/api/rooms', { title: 'Test Meeting', ...roomOptions });
  if (created.status !== 201) throw new Error(`Room creation failed: ${created.text}`);
  return { host, room: created.json.room };
}

/** Creates an invite link as the host and redeems it as a new guest browser. */
export async function inviteGuest(server, host, room, { name = 'Guest', ...codeOptions } = {}) {
  const issued = await host.post(`/api/rooms/${room.id}/codes`, { ttlMinutes: 60, ...codeOptions });
  if (issued.status !== 201) throw new Error(`Invite creation failed: ${issued.text}`);
  const guest = server.client();
  const redeemed = await guest.post('/api/auth/redeem-code', {
    code: issued.json.rawCode,
    displayName: name,
  });
  if (redeemed.status !== 200) throw new Error(`Invite redemption failed: ${redeemed.text}`);
  return { guest, rawCode: issued.json.rawCode, session: redeemed.json.session, redeemed: redeemed.json };
}

/** Opens a socket and joins the room; resolves with the socket and whichever reply came back. */
export async function joinRoom(client, room, payload = {}) {
  const socket = await client.openSocket();
  await socket.next('connected');
  socket.send({ type: 'join-room', roomId: room.id, audioEnabled: true, videoEnabled: true, ...payload });
  const reply = await socket.next(['joined', 'waiting-room', 'join-rejected']);
  return { socket, reply };
}
