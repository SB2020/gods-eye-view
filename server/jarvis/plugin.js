import path from 'node:path';
import { MissionStore } from './missionStore.js';

const MAX_REQUEST_BYTES = 320 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function isLoopbackAddress(value) {
  const address = String(value || '').toLowerCase();
  return address === '127.0.0.1'
    || address === '::1'
    || address.startsWith('::ffff:127.');
}

async function readJsonBody(req, maxBytes = MAX_REQUEST_BYTES) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      const error = new Error(`request body exceeds ${maxBytes} bytes`);
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('request body must be valid JSON');
    error.statusCode = 400;
    throw error;
  }
}

/** Create the same-origin Jarvis mission API middleware. */
export function createJarvisMissionMiddleware(store, { allowLan = false } = {}) {
  return async function jarvisMissionMiddleware(req, res, next) {
    const requestUrl = new URL(req.url || '/', 'http://localhost');
    if (!requestUrl.pathname.startsWith('/api/jarvis/')) return next();

    try {
      if (!allowLan && !isLoopbackAddress(req.socket?.remoteAddress)) {
        return sendJson(res, 403, { ok: false, error: 'Jarvis mission API is local-only' });
      }
      if (req.method === 'GET' && requestUrl.pathname === '/api/jarvis/health') {
        return sendJson(res, 200, { ok: true, service: 'jarvis-mission-core', schema_version: 1 });
      }
      if (req.method === 'GET' && requestUrl.pathname === '/api/jarvis/missions') {
        const missions = await store.list({ limit: requestUrl.searchParams.get('limit') });
        return sendJson(res, 200, { ok: true, missions });
      }
      if (req.method === 'POST' && requestUrl.pathname === '/api/jarvis/missions') {
        const body = await readJsonBody(req);
        const result = await store.create(body, {
          idempotencyKey: req.headers['idempotency-key'] || body.idempotency_key || '',
        });
        return sendJson(res, result.reused ? 200 : 201, { ok: true, ...result });
      }
      const match = requestUrl.pathname.match(/^\/api\/jarvis\/missions\/(mission_[a-z0-9_-]+)$/);
      if (req.method === 'GET' && match) {
        const mission = await store.get(match[1]);
        return mission
          ? sendJson(res, 200, { ok: true, mission })
          : sendJson(res, 404, { ok: false, error: 'mission not found' });
      }
      return sendJson(res, 404, { ok: false, error: 'Jarvis endpoint not found' });
    } catch (error) {
      return sendJson(res, error?.statusCode || 500, {
        ok: false,
        error: error?.statusCode ? error.message : 'Jarvis mission request failed',
      });
    }
  };
}

/** Vite plugin that mounts the durable local Jarvis mission API. */
export function jarvisMissionPlugin({
  rootDir = process.cwd(),
  dataDir = '',
  allowLan = false,
} = {}) {
  const resolvedDataDir = path.resolve(rootDir, dataDir || '.jarvis-data');
  const store = new MissionStore({ rootDir: resolvedDataDir });
  const ready = store.init();
  const middleware = createJarvisMissionMiddleware(store, { allowLan });
  const install = (middlewares) => {
    middlewares.use(async (req, res, next) => {
      await ready;
      return middleware(req, res, next);
    });
  };
  return {
    name: 'jarvis-mission-core',
    configureServer(server) {
      install(server.middlewares);
    },
    configurePreviewServer(server) {
      install(server.middlewares);
    },
  };
}

export { isLoopbackAddress };
