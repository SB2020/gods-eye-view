import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ApprovalStore } from './approvalStore.js';
import { ArtifactStore } from './artifactStore.js';

test('artifact hashes bind a single durable approval decision', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-records-'));
  const now = () => new Date('2026-08-25T20:00:00.000Z');
  try {
    const artifacts = await new ArtifactStore({ rootDir, now }).init();
    const approvals = await new ApprovalStore({ rootDir, now }).init();
    const artifact = await artifacts.create({
      missionId: 'mission_20260825200000_abcdef123456',
      kind: 'primary_agent_brief',
      content: { summary: 'Fresh context inspected.' },
      provenance: { provider: 'test', model: 'scripted' },
    });
    assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(await artifacts.get(artifact.artifact_id), artifact);

    const approval = await approvals.create({
      missionId: artifact.mission_id,
      artifactId: artifact.artifact_id,
      artifactSha256: artifact.sha256,
      prompt: 'Approve this exact brief?',
    });
    await assert.rejects(() => approvals.decide(approval.approval_id, {
      decision: 'approved',
      artifactSha256: '0'.repeat(64),
    }), /artifact changed/);

    const decided = await approvals.decide(approval.approval_id, {
      decision: 'approved',
      note: 'Context is correctly bounded.',
      artifactSha256: artifact.sha256,
    });
    assert.equal(decided.status, 'approved');
    assert.equal(decided.artifact_sha256, artifact.sha256);
    assert.deepEqual(await approvals.get(approval.approval_id), decided);
    await assert.rejects(() => approvals.decide(approval.approval_id, {
      decision: 'rejected',
      artifactSha256: artifact.sha256,
    }), /already been decided/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('artifact store detects content changed behind a preserved approval hash', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-artifact-tamper-'));
  try {
    const artifacts = await new ArtifactStore({ rootDir }).init();
    const artifact = await artifacts.create({
      missionId: 'mission_20260825200000_abcdef123456',
      kind: 'primary_agent_brief',
      content: { summary: 'Approved content.' },
    });
    const filePath = artifacts.artifactPath(artifact.artifact_id);
    const tampered = JSON.parse(await readFile(filePath, 'utf8'));
    tampered.content.summary = 'Changed after approval.';
    await writeFile(filePath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
    await assert.rejects(() => artifacts.get(artifact.artifact_id), /integrity check failed/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
