import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  MissionValidationError,
  boundedText,
  cloneJsonObject,
  isMissionId,
} from './missionSchema.js';
import { atomicWriteJson } from './missionStore.js';

const ARTIFACT_ID_PATTERN = /^artifact_[a-z0-9_-]{8,96}$/;
const MAX_ARTIFACT_BYTES = 512 * 1024;

function recordId(prefix, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14).toLowerCase();
  return `${prefix}_${stamp}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function sha256Json(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function isArtifactId(value) {
  return ARTIFACT_ID_PATTERN.test(String(value || ''));
}

function verifyArtifactRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new MissionValidationError('artifact record is invalid', 409);
  }
  const { sha256, ...artifact } = record;
  if (!/^[a-f0-9]{64}$/.test(String(sha256 || '')) || sha256Json(artifact) !== sha256) {
    throw new MissionValidationError('artifact integrity check failed', 409);
  }
  return record;
}

/** Durable, immutable artifacts produced by the primary Jarvis agent. */
export class ArtifactStore {
  constructor({ rootDir, now = () => new Date() } = {}) {
    if (!rootDir) throw new Error('ArtifactStore rootDir is required');
    this.rootDir = path.resolve(rootDir);
    this.artifactsDir = path.join(this.rootDir, 'artifacts');
    this.now = now;
  }

  async init() {
    await fs.mkdir(this.artifactsDir, { recursive: true });
    return this;
  }

  artifactPath(id) {
    if (!isArtifactId(id)) throw new MissionValidationError('artifact id is invalid');
    return path.join(this.artifactsDir, `${id}.json`);
  }

  async create({ missionId, kind, content, provenance = {} } = {}) {
    if (!isMissionId(missionId)) throw new MissionValidationError('mission id is invalid');
    const now = this.now();
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const artifact = {
      schema_version: 1,
      artifact_id: recordId('artifact', new Date(timestamp)),
      mission_id: missionId,
      kind: boundedText(kind, 'artifact kind', 80, { required: true }),
      approval_required: true,
      content: cloneJsonObject(content, 'artifact content', { maxBytes: MAX_ARTIFACT_BYTES }),
      provenance: cloneJsonObject(provenance, 'artifact provenance', { maxBytes: 64 * 1024 }),
      created_at: timestamp,
    };
    const record = { ...artifact, sha256: sha256Json(artifact) };
    await atomicWriteJson(this.artifactPath(record.artifact_id), record);
    return record;
  }

  async get(id) {
    try {
      return verifyArtifactRecord(JSON.parse(await fs.readFile(this.artifactPath(id), 'utf8')));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async listForMission(missionId) {
    if (!isMissionId(missionId)) throw new MissionValidationError('mission id is invalid');
    const entries = await fs.readdir(this.artifactsDir, { withFileTypes: true });
    const records = await Promise.all(entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map(async (entry) => verifyArtifactRecord(
        JSON.parse(await fs.readFile(path.join(this.artifactsDir, entry.name), 'utf8')),
      )));
    return records
      .filter((record) => record.mission_id === missionId)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  }
}

export { sha256Json };
