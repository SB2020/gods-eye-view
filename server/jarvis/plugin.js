import path from 'node:path';
import { ApprovalStore } from './approvalStore.js';
import { ArtifactStore } from './artifactStore.js';
import { KnowledgeStore } from './knowledgeStore.js';
import { MissionStore } from './missionStore.js';
import { PrimaryAgentRuntime } from './primaryAgentRuntime.js';
import { ResearchStore } from './researchStore.js';
import { NewsIndexResearchConnector } from './connectors/newsIndexResearchConnector.js';
import { OpenAIResponsesModelPort } from './providers/openaiResponsesModelPort.js';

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
export function createJarvisMissionMiddleware({
  missionStore,
  artifactStore,
  approvalStore,
  knowledgeStore,
  researchStore,
  runtime,
}, { allowLan = false } = {}) {
  return async function jarvisMissionMiddleware(req, res, next) {
    const requestUrl = new URL(req.url || '/', 'http://localhost');
    if (!requestUrl.pathname.startsWith('/api/jarvis/')) return next();

    try {
      if (!allowLan && !isLoopbackAddress(req.socket?.remoteAddress)) {
        return sendJson(res, 403, { ok: false, error: 'Jarvis mission API is local-only' });
      }
      if (req.method === 'GET' && requestUrl.pathname === '/api/jarvis/health') {
        const knowledgeSources = await knowledgeStore.list();
        return sendJson(res, 200, {
          ok: true,
          service: 'jarvis-mission-core',
          schema_version: 3,
          primary_agent: runtime.availability(),
          research_connector: runtime.researchAvailability(),
          operator_knowledge: {
            source_count: knowledgeSources.length,
            source_sha256s: knowledgeSources.map((source) => source.source_sha256),
          },
        });
      }
      if (req.method === 'GET' && requestUrl.pathname === '/api/jarvis/knowledge') {
        const sources = await knowledgeStore.list();
        return sendJson(res, 200, { ok: true, sources });
      }
      if (req.method === 'GET' && requestUrl.pathname === '/api/jarvis/missions') {
        const missions = await missionStore.list({ limit: requestUrl.searchParams.get('limit') });
        return sendJson(res, 200, { ok: true, missions });
      }
      if (req.method === 'POST' && requestUrl.pathname === '/api/jarvis/missions') {
        const body = await readJsonBody(req);
        const result = await missionStore.create(body, {
          idempotencyKey: req.headers['idempotency-key'] || body.idempotency_key || '',
        });
        return sendJson(res, result.reused ? 200 : 201, { ok: true, ...result });
      }
      const runMatch = requestUrl.pathname.match(/^\/api\/jarvis\/missions\/(mission_[a-z0-9_-]+)\/run$/);
      if (req.method === 'POST' && runMatch) {
        const result = await runtime.run(runMatch[1]);
        return sendJson(res, result.reused ? 200 : 201, { ok: true, ...result });
      }
      const researchRunMatch = requestUrl.pathname.match(/^\/api\/jarvis\/missions\/(mission_[a-z0-9_-]+)\/research$/);
      if (req.method === 'POST' && researchRunMatch) {
        const result = await runtime.runResearch(researchRunMatch[1]);
        return sendJson(res, result.reused ? 200 : 201, { ok: true, ...result });
      }
      const eventMatch = requestUrl.pathname.match(/^\/api\/jarvis\/missions\/(mission_[a-z0-9_-]+)\/events$/);
      if (req.method === 'GET' && eventMatch) {
        const mission = await missionStore.get(eventMatch[1]);
        if (!mission) return sendJson(res, 404, { ok: false, error: 'mission not found' });
        const events = await missionStore.readEvents(eventMatch[1]);
        return sendJson(res, 200, { ok: true, events });
      }
      const artifactMatch = requestUrl.pathname.match(/^\/api\/jarvis\/artifacts\/(artifact_[a-z0-9_-]+)$/);
      if (req.method === 'GET' && artifactMatch) {
        const artifact = await artifactStore.get(artifactMatch[1]);
        return artifact
          ? sendJson(res, 200, { ok: true, artifact })
          : sendJson(res, 404, { ok: false, error: 'artifact not found' });
      }
      const researchMatch = requestUrl.pathname.match(/^\/api\/jarvis\/research\/(research_[a-z0-9_-]+)$/);
      if (req.method === 'GET' && researchMatch) {
        const research = await researchStore.get(researchMatch[1]);
        return research
          ? sendJson(res, 200, { ok: true, research })
          : sendJson(res, 404, { ok: false, error: 'research run not found' });
      }
      const approvalMatch = requestUrl.pathname.match(/^\/api\/jarvis\/approvals\/(approval_[a-z0-9_-]+)$/);
      if (req.method === 'GET' && approvalMatch) {
        const approval = await approvalStore.get(approvalMatch[1]);
        return approval
          ? sendJson(res, 200, { ok: true, approval })
          : sendJson(res, 404, { ok: false, error: 'approval not found' });
      }
      const decisionMatch = requestUrl.pathname.match(/^\/api\/jarvis\/approvals\/(approval_[a-z0-9_-]+)\/decision$/);
      if (req.method === 'POST' && decisionMatch) {
        const body = await readJsonBody(req);
        const result = await runtime.decide(decisionMatch[1], body);
        return sendJson(res, 200, { ok: true, ...result });
      }
      const missionMatch = requestUrl.pathname.match(/^\/api\/jarvis\/missions\/(mission_[a-z0-9_-]+)$/);
      if (req.method === 'GET' && missionMatch) {
        const mission = await missionStore.get(missionMatch[1]);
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
  apiKey = process.env.OPENAI_API_KEY || '',
  model = process.env.JARVIS_OPENAI_MODEL || 'gpt-5.4',
  reasoningEffort = process.env.JARVIS_OPENAI_REASONING_EFFORT || 'low',
  openaiEndpoint = process.env.JARVIS_OPENAI_ENDPOINT || 'https://api.openai.com/v1/responses',
  researchTimeoutMs = process.env.JARVIS_RESEARCH_TIMEOUT_MS || 12_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const resolvedDataDir = path.resolve(rootDir, dataDir || '.jarvis-data');
  const missionStore = new MissionStore({ rootDir: resolvedDataDir });
  const artifactStore = new ArtifactStore({ rootDir: resolvedDataDir });
  const approvalStore = new ApprovalStore({ rootDir: resolvedDataDir });
  const knowledgeStore = new KnowledgeStore({ rootDir: resolvedDataDir });
  const researchStore = new ResearchStore({ rootDir: resolvedDataDir });
  const researchConnector = new NewsIndexResearchConnector({ fetchImpl, timeoutMs: researchTimeoutMs });
  const modelPort = new OpenAIResponsesModelPort({
    apiKey,
    model,
    reasoningEffort,
    endpoint: openaiEndpoint,
    fetchImpl,
  });
  const runtime = new PrimaryAgentRuntime({
    missionStore,
    artifactStore,
    approvalStore,
    knowledgeStore,
    researchStore,
    researchConnector,
    modelPort,
  });
  const ready = Promise.all([
    missionStore.init(),
    artifactStore.init(),
    approvalStore.init(),
    knowledgeStore.init(),
    researchStore.init(),
  ]).then(() => runtime.init());
  const middleware = createJarvisMissionMiddleware({
    missionStore,
    artifactStore,
    approvalStore,
    knowledgeStore,
    researchStore,
    runtime,
  }, { allowLan });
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
