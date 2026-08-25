import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeStore, sha256Buffer } from './knowledgeStore.js';

async function withStore(run) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'gev-jarvis-knowledge-'));
  try {
    const store = await new KnowledgeStore({
      rootDir,
      now: () => new Date('2026-08-25T22:00:00.000Z'),
    }).init();
    await run(store, rootDir);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

test('knowledge versions preserve exact bytes, reuse hashes, and retain superseded versions', async () => {
  await withStore(async (store, rootDir) => {
    const original = Buffer.from('IIA framework proposition.\r\n\r\nOperators should review every external action.');
    const first = await store.ingest({
      sourceName: 'IIA.txt',
      documentKind: 'iia_framework',
      content: original,
    });
    assert.equal(first.reused, false);
    assert.equal(first.manifest.source_sha256, sha256Buffer(original));
    assert.equal(first.manifest.authority, 'none');
    assert.equal(first.manifest.truth_status, 'unverified_operator_material');
    const stored = await readFile(path.join(
      rootDir,
      'knowledge',
      'versions',
      first.manifest.source_sha256,
      'source.txt',
    ));
    assert.deepEqual(stored, original);

    const duplicate = await store.ingest({
      sourceName: 'IIA-renamed.txt',
      documentKind: 'iia_framework',
      content: original,
    });
    assert.equal(duplicate.reused, true);
    assert.equal((await store.list()).length, 1);

    const changed = Buffer.from(`${original.toString('utf8')}\n\nA new proposition.`);
    const second = await store.ingest({
      sourceName: 'IIA.txt',
      documentKind: 'iia_framework',
      content: changed,
    });
    assert.notEqual(second.manifest.source_sha256, first.manifest.source_sha256);
    assert.equal((await store.list())[0].source_sha256, second.manifest.source_sha256);
    assert.deepEqual((await store.loadVersion(first.manifest.source_sha256)).source, original);
  });
});

test('retrieval is bounded, typed, mission-relevant, and detects tampering', async () => {
  await withStore(async (store, rootDir) => {
    await store.ingest({
      sourceName: 'UNIFIED NARRATIVE INTELLIGENCE MODEL.txt',
      documentKind: 'narrative_model',
      content: 'Narrative intelligence maps actors, events, temporal change, and competing explanations.',
    });
    await store.ingest({
      sourceName: 'repoMASTERLINKFILE.txt',
      documentKind: 'repository_links',
      content: 'Repository reference index for geospatial data and source provenance.',
    });
    const result = await store.retrieve({
      query: 'Analyze temporal events with the narrative intelligence model.',
      documentKinds: ['narrative_model'],
      limit: 3,
    });
    assert.equal(result.status, 'available');
    assert.ok(result.chunks.length > 0 && result.chunks.length <= 3);
    assert.equal(result.chunks[0].record_type, 'analysis_method');
    assert.equal(result.chunks[0].authority, 'none');
    assert.equal(result.chunks[0].truth_status, 'unverified_operator_material');

    const empty = await store.retrieve({ query: 'quasar xylophone', documentKinds: ['narrative_model'] });
    assert.equal(empty.status, 'no_relevant_chunks');
    assert.deepEqual(empty.chunks, []);

    const source = (await store.list()).find((item) => item.document_kind === 'narrative_model');
    await writeFile(path.join(
      rootDir,
      'knowledge',
      'versions',
      source.source_sha256,
      'source.txt',
    ), 'tampered');
    await assert.rejects(() => store.retrieve({ query: 'narrative' }), /integrity check failed/);
  });
});
