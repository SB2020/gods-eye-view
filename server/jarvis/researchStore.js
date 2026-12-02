import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  MissionValidationError,
  cloneJsonObject,
  isMissionId,
} from './missionSchema.js';
import { isArtifactId, sha256Json } from './artifactStore.js';
import { atomicWriteJson } from './missionStore.js';

const RESEARCH_RUN_ID_PATTERN = /^research_[a-z0-9_-]{8,96}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function researchRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14).toLowerCase();
  return `research_${stamp}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function isResearchRunId(value) {
  return RESEARCH_RUN_ID_PATTERN.test(String(value || ''));
}

/** Immutable, plan-hash-addressed source ledgers for approved research runs. */
export class ResearchStore {
  constructor({ rootDir, now = () => new Date() } = {}) {
    if (!rootDir) throw new Error('ResearchStore rootDir is required');
    this.rootDir = path.resolve(rootDir);
    this.researchDir = path.join(this.rootDir, 'research');
    this.indexDir = path.join(this.rootDir, 'research-index');
    this.now = now;
    this.locks = new Map();
  }

  async init() {
    await Promise.all([
      fs.mkdir(this.researchDir, { recursive: true }),
      fs.mkdir(this.indexDir, { recursive: true }),
    ]);
    return this;
  }

  researchPath(id) {
    if (!isResearchRunId(id)) throw new MissionValidationError('research run id is invalid');
    return path.join(this.researchDir, `${id}.json`);
  }

  indexPath(planArtifactSha256) {
    if (!SHA256_PATTERN.test(String(planArtifactSha256 || ''))) {
      throw new MissionValidationError('plan artifact sha256 is invalid');
    }
    return path.join(this.indexDir, `${planArtifactSha256}.json`);
  }

  async get(id) {
    try {
      const record = JSON.parse(await fs.readFile(this.researchPath(id), 'utf8'));
      const { sha256, ...research } = record || {};
      if (!SHA256_PATTERN.test(String(sha256 || '')) || sha256Json(research) !== sha256) {
        throw new MissionValidationError('research record integrity check failed', 409);
      }
      return record;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async findByPlanArtifactSha(planArtifactSha256) {
    try {
      const pointer = JSON.parse(await fs.readFile(this.indexPath(planArtifactSha256), 'utf8'));
      if (!pointer?.research_run_id) return null;
      const research = await this.get(pointer.research_run_id);
      if (research?.plan_artifact_sha256 !== planArtifactSha256
        || pointer.research_sha256 !== research?.sha256) {
        throw new MissionValidationError('research index integrity check failed', 409);
      }
      return research;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async createOrGet({ missionId, planArtifactId, planArtifactSha256, connectorResult } = {}) {
    if (!isMissionId(missionId)) throw new MissionValidationError('mission id is invalid');
    if (!isArtifactId(planArtifactId)) throw new MissionValidationError('plan artifact id is invalid');
    if (!SHA256_PATTERN.test(String(planArtifactSha256 || ''))) {
      throw new MissionValidationError('plan artifact sha256 is invalid');
    }
    return this.withLock(planArtifactSha256, async () => {
      const existing = await this.findByPlanArtifactSha(planArtifactSha256);
      if (existing) {
        if (existing.mission_id !== missionId || existing.plan_artifact_id !== planArtifactId) {
          throw new MissionValidationError('research plan hash is bound to another artifact', 409);
        }
        return { research: existing, reused: true };
      }
      const now = this.now();
      const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
      const research = {
        schema_version: 1,
        research_run_id: researchRunId(new Date(timestamp)),
        mission_id: missionId,
        plan_artifact_id: planArtifactId,
        plan_artifact_sha256: planArtifactSha256,
        connector_result: cloneJsonObject(connectorResult, 'research connector result', { maxBytes: 256 * 1024 }),
        created_at: timestamp,
      };
      const record = { ...research, sha256: sha256Json(research) };
      await atomicWriteJson(this.researchPath(record.research_run_id), record);
      await atomicWriteJson(this.indexPath(planArtifactSha256), {
        schema_version: 1,
        plan_artifact_sha256: planArtifactSha256,
        research_run_id: record.research_run_id,
        research_sha256: record.sha256,
        created_at: timestamp,
      });
      return { research: record, reused: false };
    });
  }

  async listForMission(missionId) {
    if (!isMissionId(missionId)) throw new MissionValidationError('mission id is invalid');
    const entries = await fs.readdir(this.researchDir, { withFileTypes: true });
    const records = await Promise.all(entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map(async (entry) => this.get(entry.name.slice(0, -5))));
    return records
      .filter((record) => record.mission_id === missionId)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  }

  async withLock(key, operation) {
    const prior = this.locks.get(key) || Promise.resolve();
    const current = prior.catch(() => {}).then(operation);
    this.locks.set(key, current);
    try {
      return await current;
    } finally {
      if (this.locks.get(key) === current) this.locks.delete(key);
    }
  }
}
