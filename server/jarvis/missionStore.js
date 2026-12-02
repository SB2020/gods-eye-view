import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  MissionValidationError,
  boundedText,
  createMissionRecord,
  isMissionId,
} from './missionSchema.js';

const IDEMPOTENCY_KEY_MAX_CHARS = 240;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MISSION_TRANSITIONS = Object.freeze({
  active: new Set(['running', 'cancelled']),
  running: new Set(['awaiting_approval', 'failed', 'cancelled']),
  awaiting_approval: new Set(['approved', 'rejected', 'cancelled']),
  failed: new Set(['running', 'cancelled']),
  approved: new Set(['researching', 'cancelled']),
  researching: new Set(['awaiting_research_approval', 'research_failed', 'cancelled']),
  research_failed: new Set(['researching', 'cancelled']),
  awaiting_research_approval: new Set(['research_approved', 'research_rejected', 'cancelled']),
  research_approved: new Set(),
  research_rejected: new Set(),
  rejected: new Set(),
  cancelled: new Set(),
});

function missionId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14).toLowerCase();
  return `mission_${stamp}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function idempotencyHash(key) {
  return createHash('sha256').update(key).digest('hex');
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function atomicWriteJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  await fs.rename(tempPath, filePath);
}

/** Filesystem-backed mission store with append-only events and idempotent create. */
export class MissionStore {
  constructor({ rootDir, now = () => new Date() } = {}) {
    if (!rootDir) throw new Error('MissionStore rootDir is required');
    this.rootDir = path.resolve(rootDir);
    this.missionsDir = path.join(this.rootDir, 'missions');
    this.eventsDir = path.join(this.rootDir, 'events');
    this.idempotencyDir = path.join(this.rootDir, 'idempotency');
    this.now = now;
    this.creationLocks = new Map();
  }

  async init() {
    await Promise.all([
      fs.mkdir(this.missionsDir, { recursive: true }),
      fs.mkdir(this.eventsDir, { recursive: true }),
      fs.mkdir(this.idempotencyDir, { recursive: true }),
    ]);
    return this;
  }

  missionPath(id) {
    if (!isMissionId(id)) throw new MissionValidationError('mission id is invalid');
    return path.join(this.missionsDir, `${id}.json`);
  }

  eventPath(id) {
    if (!isMissionId(id)) throw new MissionValidationError('mission id is invalid');
    return path.join(this.eventsDir, `${id}.jsonl`);
  }

  async create(input, { idempotencyKey = '' } = {}) {
    const normalizedKey = boundedText(
      idempotencyKey,
      'idempotency_key',
      IDEMPOTENCY_KEY_MAX_CHARS,
    );
    const lockKey = normalizedKey || randomUUID();
    return this.withCreationLock(lockKey, () => this.createUnlocked(input, normalizedKey));
  }

  async createUnlocked(input, idempotencyKey) {
    if (idempotencyKey) {
      const existing = await this.readIdempotentMission(idempotencyKey);
      if (existing) return { mission: existing, reused: true };
    }

    const now = this.now();
    const id = missionId(now);
    const eventLogPath = path.posix.join('events', `${id}.jsonl`);
    const mission = createMissionRecord(input, { missionId: id, now, eventLogPath });
    await atomicWriteJson(this.missionPath(id), mission);
    await this.appendEvent(id, 'mission.created', {
      status: mission.status,
      context_captured_at: mission.context?.captured_at || null,
    }, now);
    if (idempotencyKey) {
      await atomicWriteJson(this.idempotencyPath(idempotencyKey), {
        schema_version: 1,
        idempotency_hash: idempotencyHash(idempotencyKey),
        mission_id: id,
        created_at: mission.created_at,
      });
    }
    return { mission, reused: false };
  }

  async get(id) {
    return readJson(this.missionPath(id));
  }

  async list({ limit = DEFAULT_LIST_LIMIT } = {}) {
    const boundedLimit = Math.min(MAX_LIST_LIMIT, Math.max(1, Number.parseInt(limit, 10) || DEFAULT_LIST_LIMIT));
    const entries = await fs.readdir(this.missionsDir, { withFileTypes: true });
    const missions = await Promise.all(entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => readJson(path.join(this.missionsDir, entry.name))));
    return missions
      .filter(Boolean)
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
      .slice(0, boundedLimit);
  }

  async transition(id, nextStatus, {
    patch = {},
    eventType = `mission.${nextStatus}`,
    eventData = {},
  } = {}) {
    return this.withCreationLock(`mission:${id}`, async () => {
      const current = await this.get(id);
      if (!current) return null;
      const allowed = MISSION_TRANSITIONS[current.status];
      if (!allowed?.has(nextStatus)) {
        throw new MissionValidationError(
          `mission cannot transition from ${current.status} to ${nextStatus}`,
          409,
        );
      }
      const immutable = new Set([
        'schema_version',
        'mission_id',
        'created_at',
        'event_log_path',
        'context',
        'objective',
        'knowledge_requirements',
      ]);
      const safePatch = Object.fromEntries(Object.entries(patch)
        .filter(([key]) => !immutable.has(key) && key !== 'status' && key !== 'updated_at'));
      const now = this.now();
      const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
      const updated = {
        ...current,
        ...safePatch,
        status: nextStatus,
        updated_at: timestamp,
      };
      await atomicWriteJson(this.missionPath(id), updated);
      await this.appendEvent(id, eventType, {
        from_status: current.status,
        to_status: nextStatus,
        ...eventData,
      }, now);
      return updated;
    });
  }

  async appendEvent(id, type, data = {}, at = this.now()) {
    const timestamp = at instanceof Date ? at.toISOString() : new Date(at).toISOString();
    const event = {
      schema_version: 1,
      event_id: `event_${randomUUID().replace(/-/g, '')}`,
      mission_id: id,
      type,
      at: timestamp,
      data,
    };
    await fs.appendFile(this.eventPath(id), `${JSON.stringify(event)}\n`, 'utf8');
    return event;
  }

  async readEvents(id) {
    try {
      const body = await fs.readFile(this.eventPath(id), 'utf8');
      return body.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  idempotencyPath(key) {
    return path.join(this.idempotencyDir, `${idempotencyHash(key)}.json`);
  }

  async readIdempotentMission(key) {
    const pointer = await readJson(this.idempotencyPath(key));
    if (!pointer?.mission_id || !isMissionId(pointer.mission_id)) return null;
    return this.get(pointer.mission_id);
  }

  async withCreationLock(key, create) {
    const prior = this.creationLocks.get(key) || Promise.resolve();
    const current = prior.catch(() => {}).then(create);
    this.creationLocks.set(key, current);
    try {
      return await current;
    } finally {
      if (this.creationLocks.get(key) === current) this.creationLocks.delete(key);
    }
  }
}

export { atomicWriteJson };
