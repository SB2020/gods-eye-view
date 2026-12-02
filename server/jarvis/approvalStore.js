import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  MissionValidationError,
  boundedText,
  isMissionId,
} from './missionSchema.js';
import { isArtifactId } from './artifactStore.js';
import { atomicWriteJson } from './missionStore.js';

const APPROVAL_ID_PATTERN = /^approval_[a-z0-9_-]{8,96}$/;
const DECISIONS = new Set(['approved', 'rejected']);

function approvalId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14).toLowerCase();
  return `approval_${stamp}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function isApprovalId(value) {
  return APPROVAL_ID_PATTERN.test(String(value || ''));
}

/** Hash-bound approval records. A decision can be written exactly once. */
export class ApprovalStore {
  constructor({ rootDir, now = () => new Date() } = {}) {
    if (!rootDir) throw new Error('ApprovalStore rootDir is required');
    this.rootDir = path.resolve(rootDir);
    this.approvalsDir = path.join(this.rootDir, 'approvals');
    this.now = now;
    this.locks = new Map();
  }

  async init() {
    await fs.mkdir(this.approvalsDir, { recursive: true });
    return this;
  }

  approvalPath(id) {
    if (!isApprovalId(id)) throw new MissionValidationError('approval id is invalid');
    return path.join(this.approvalsDir, `${id}.json`);
  }

  async create({ missionId, artifactId, artifactSha256, prompt } = {}) {
    if (!isMissionId(missionId)) throw new MissionValidationError('mission id is invalid');
    if (!isArtifactId(artifactId)) throw new MissionValidationError('artifact id is invalid');
    if (!/^[a-f0-9]{64}$/.test(String(artifactSha256 || ''))) {
      throw new MissionValidationError('artifact sha256 is invalid');
    }
    const now = this.now();
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const record = {
      schema_version: 1,
      approval_id: approvalId(new Date(timestamp)),
      mission_id: missionId,
      artifact_id: artifactId,
      artifact_sha256: artifactSha256,
      prompt: boundedText(prompt, 'approval prompt', 1_000, { required: true }),
      status: 'pending',
      decision: null,
      note: '',
      created_at: timestamp,
      decided_at: null,
    };
    await atomicWriteJson(this.approvalPath(record.approval_id), record);
    return record;
  }

  async get(id) {
    try {
      return JSON.parse(await fs.readFile(this.approvalPath(id), 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async decide(id, { decision, note = '', artifactSha256 } = {}) {
    const normalizedDecision = String(decision || '').toLowerCase();
    if (!DECISIONS.has(normalizedDecision)) {
      throw new MissionValidationError('decision must be approved or rejected');
    }
    return this.withLock(id, async () => {
      const current = await this.get(id);
      if (!current) return null;
      if (current.status !== 'pending') {
        throw new MissionValidationError('approval has already been decided', 409);
      }
      if (artifactSha256 !== current.artifact_sha256) {
        throw new MissionValidationError('artifact changed after approval was requested', 409);
      }
      const now = this.now();
      const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
      const decided = {
        ...current,
        status: normalizedDecision,
        decision: normalizedDecision,
        note: boundedText(note, 'approval note', 2_000),
        decided_at: timestamp,
      };
      await atomicWriteJson(this.approvalPath(id), decided);
      return decided;
    });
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
