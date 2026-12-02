import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { MissionValidationError, boundedText } from './missionSchema.js';
import { atomicWriteJson } from './missionStore.js';

const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
const MAX_CHUNK_CHARS = 2_000;
const MAX_RETRIEVAL_CHUNKS = 12;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export const KNOWLEDGE_DOCUMENT_KINDS = Object.freeze({
  iia_framework: Object.freeze({ default_record_type: 'framework_proposition' }),
  narrative_model: Object.freeze({ default_record_type: 'analysis_method' }),
  repository_links: Object.freeze({ default_record_type: 'source_reference' }),
});

const DOCUMENT_KIND_ORDER = Object.freeze(Object.keys(KNOWLEDGE_DOCUMENT_KINDS));
const STOP_WORDS = new Set([
  'and', 'are', 'but', 'for', 'from', 'has', 'have', 'into', 'not', 'that', 'the',
  'their', 'this', 'through', 'was', 'were', 'what', 'when', 'where', 'which', 'with',
]);

function sha256Buffer(value) {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeKind(value) {
  const kind = boundedText(value, 'document kind', 80, { required: true });
  if (!Object.hasOwn(KNOWLEDGE_DOCUMENT_KINDS, kind)) {
    throw new MissionValidationError(`unsupported knowledge document kind: ${kind}`);
  }
  return kind;
}

function normalizeSha256(value) {
  const digest = String(value || '').trim().toLowerCase();
  if (!SHA256_PATTERN.test(digest)) throw new MissionValidationError('knowledge sha256 is invalid');
  return digest;
}

function tokenize(value) {
  const matches = String(value || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return [...new Set(matches.filter((token) => token.length >= 3 && !STOP_WORDS.has(token)))];
}

function splitOversizedBlock(block) {
  const parts = [];
  let remaining = block.text;
  while (remaining.length > MAX_CHUNK_CHARS) {
    const preferred = remaining.lastIndexOf(' ', MAX_CHUNK_CHARS);
    const cut = preferred >= Math.floor(MAX_CHUNK_CHARS * 0.6) ? preferred : MAX_CHUNK_CHARS;
    parts.push({ ...block, text: remaining.slice(0, cut).trim() });
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) parts.push({ ...block, text: remaining });
  return parts;
}

/** Deterministically split UTF-8 source text without changing the preserved source bytes. */
export function chunkKnowledgeText(text, {
  sourceSha256,
  documentKind,
  recordType = KNOWLEDGE_DOCUMENT_KINDS[documentKind]?.default_record_type,
} = {}) {
  const digest = normalizeSha256(sourceSha256);
  const kind = normalizeKind(documentKind);
  const normalized = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks = [];
  let blockLines = [];
  let blockStart = 1;
  const flushBlock = (endLine) => {
    const blockText = blockLines.join('\n').trim();
    if (blockText) blocks.push({ text: blockText, line_start: blockStart, line_end: endLine });
    blockLines = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trimEnd();
    if (!line.trim()) {
      flushBlock(index);
      blockStart = index + 2;
      continue;
    }
    if (!blockLines.length) blockStart = index + 1;
    blockLines.push(line);
  }
  flushBlock(lines.length);

  const packed = [];
  let current = null;
  const flushChunk = () => {
    if (current?.text) packed.push(current);
    current = null;
  };
  for (const block of blocks.flatMap(splitOversizedBlock)) {
    const candidateLength = (current?.text.length || 0) + (current ? 2 : 0) + block.text.length;
    if (current && candidateLength > MAX_CHUNK_CHARS) flushChunk();
    if (!current) {
      current = { ...block };
    } else {
      current.text = `${current.text}\n\n${block.text}`;
      current.line_end = block.line_end;
    }
  }
  flushChunk();

  return packed.map((chunk, index) => ({
    schema_version: 1,
    chunk_id: `chunk_${digest.slice(0, 16)}_${String(index + 1).padStart(4, '0')}`,
    source_sha256: digest,
    document_kind: kind,
    record_type: recordType,
    authority: 'none',
    truth_status: 'unverified_operator_material',
    ordinal: index + 1,
    line_start: chunk.line_start,
    line_end: chunk.line_end,
    text_sha256: sha256Buffer(Buffer.from(chunk.text, 'utf8')),
    text: chunk.text,
  }));
}

function emptyCatalog() {
  return { schema_version: 1, sources: {} };
}

function manifestSummary(manifest) {
  return {
    source_name: manifest.source_name,
    document_kind: manifest.document_kind,
    source_sha256: manifest.source_sha256,
    source_bytes: manifest.source_bytes,
    chunk_count: manifest.chunk_count,
    default_record_type: manifest.default_record_type,
    authority: manifest.authority,
    truth_status: manifest.truth_status,
    imported_at: manifest.imported_at,
  };
}

/** Immutable, content-addressed operator knowledge with a mutable current-version catalog. */
export class KnowledgeStore {
  constructor({ rootDir, now = () => new Date() } = {}) {
    if (!rootDir) throw new Error('KnowledgeStore rootDir is required');
    this.rootDir = path.resolve(rootDir);
    this.knowledgeDir = path.join(this.rootDir, 'knowledge');
    this.versionsDir = path.join(this.knowledgeDir, 'versions');
    this.catalogPath = path.join(this.knowledgeDir, 'catalog.json');
    this.now = now;
    this.catalogLock = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.versionsDir, { recursive: true });
    try {
      await fs.writeFile(this.catalogPath, `${JSON.stringify(emptyCatalog(), null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
      });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    return this;
  }

  versionDir(sha256) {
    return path.join(this.versionsDir, normalizeSha256(sha256));
  }

  async readCatalog() {
    try {
      const catalog = JSON.parse(await fs.readFile(this.catalogPath, 'utf8'));
      if (
        catalog?.schema_version !== 1
        || !catalog.sources
        || typeof catalog.sources !== 'object'
        || Array.isArray(catalog.sources)
      ) {
        throw new Error('knowledge catalog is invalid');
      }
      return catalog;
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyCatalog();
      throw error;
    }
  }

  async withCatalogLock(operation) {
    const current = this.catalogLock.catch(() => {}).then(operation);
    this.catalogLock = current;
    return current;
  }

  async loadVersion(sha256) {
    const digest = normalizeSha256(sha256);
    const versionDir = this.versionDir(digest);
    const [manifestBody, source, chunksBody] = await Promise.all([
      fs.readFile(path.join(versionDir, 'manifest.json'), 'utf8'),
      fs.readFile(path.join(versionDir, 'source.txt')),
      fs.readFile(path.join(versionDir, 'chunks.jsonl'), 'utf8'),
    ]);
    const manifest = JSON.parse(manifestBody);
    if (manifest.source_sha256 !== digest || sha256Buffer(source) !== digest) {
      throw new Error(`knowledge source integrity check failed: ${digest}`);
    }
    const chunks = chunksBody.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    if (chunks.length !== manifest.chunk_count || chunks.some((chunk) => (
      chunk.source_sha256 !== digest
      || sha256Buffer(Buffer.from(chunk.text, 'utf8')) !== chunk.text_sha256
    ))) {
      throw new Error(`knowledge chunk integrity check failed: ${digest}`);
    }
    return { manifest, source, chunks };
  }

  async ingest({ sourceName, documentKind, content } = {}) {
    const kind = normalizeKind(documentKind);
    const name = boundedText(sourceName, 'source name', 240, { required: true });
    const source = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(String(content ?? ''), 'utf8');
    if (!source.length) throw new MissionValidationError('knowledge source is empty');
    if (source.length > MAX_SOURCE_BYTES) {
      throw new MissionValidationError(`knowledge source exceeds ${MAX_SOURCE_BYTES} bytes`);
    }
    const digest = sha256Buffer(source);
    const finalDir = this.versionDir(digest);
    let reused = false;
    let manifest;
    try {
      ({ manifest } = await this.loadVersion(digest));
      reused = true;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const timestampValue = this.now();
      const importedAt = timestampValue instanceof Date
        ? timestampValue.toISOString()
        : new Date(timestampValue).toISOString();
      const defaultRecordType = KNOWLEDGE_DOCUMENT_KINDS[kind].default_record_type;
      const chunks = chunkKnowledgeText(source.toString('utf8'), {
        sourceSha256: digest,
        documentKind: kind,
        recordType: defaultRecordType,
      });
      if (!chunks.length) throw new MissionValidationError('knowledge source has no readable text');
      manifest = {
        schema_version: 1,
        source_name: name,
        document_kind: kind,
        source_sha256: digest,
        source_bytes: source.length,
        text_encoding: 'utf-8',
        chunk_count: chunks.length,
        default_record_type: defaultRecordType,
        authority: 'none',
        truth_status: 'unverified_operator_material',
        imported_at: importedAt,
      };
      const tempDir = path.join(this.versionsDir, `.import-${digest}-${randomUUID()}`);
      await fs.mkdir(tempDir, { recursive: false });
      try {
        await Promise.all([
          fs.writeFile(path.join(tempDir, 'source.txt'), source, { flag: 'wx' }),
          fs.writeFile(
            path.join(tempDir, 'chunks.jsonl'),
            `${chunks.map((chunk) => JSON.stringify(chunk)).join('\n')}\n`,
            { encoding: 'utf8', flag: 'wx' },
          ),
          fs.writeFile(
            path.join(tempDir, 'manifest.json'),
            `${JSON.stringify(manifest, null, 2)}\n`,
            { encoding: 'utf8', flag: 'wx' },
          ),
        ]);
        try {
          await fs.rename(tempDir, finalDir);
        } catch (error) {
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error?.code)) throw error;
          ({ manifest } = await this.loadVersion(digest));
          reused = true;
        }
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    }

    if (manifest.document_kind !== kind) {
      throw new MissionValidationError(
        `knowledge content ${digest} is already registered as ${manifest.document_kind}`,
        409,
      );
    }

    await this.withCatalogLock(async () => {
      const catalog = await this.readCatalog();
      const current = catalog.sources[kind];
      if (current?.current?.source_sha256 === digest) return;
      const versions = [...new Set([...(current?.versions || []), digest])];
      catalog.sources[kind] = { current: manifestSummary(manifest), versions };
      await atomicWriteJson(this.catalogPath, catalog);
    });
    return { manifest: manifestSummary(manifest), reused };
  }

  async list() {
    const catalog = await this.readCatalog();
    return DOCUMENT_KIND_ORDER
      .map((kind) => catalog.sources[kind]?.current)
      .filter(Boolean)
      .map(manifestSummary);
  }

  async retrieve({ query, documentKinds = [], limit = 6 } = {}) {
    const requestedKinds = documentKinds.length
      ? [...new Set(documentKinds.map(normalizeKind))]
      : [...DOCUMENT_KIND_ORDER];
    const allSources = await this.list();
    const sources = allSources.filter((source) => requestedKinds.includes(source.document_kind));
    const queryTokens = tokenize(query);
    const scored = [];
    for (const source of sources) {
      const { chunks } = await this.loadVersion(source.source_sha256);
      const metadataTokens = new Set(tokenize(`${source.source_name} ${source.document_kind}`));
      const metadataOverlap = queryTokens.filter((token) => metadataTokens.has(token)).length;
      for (const chunk of chunks) {
        const chunkTokens = new Set(tokenize(chunk.text));
        const contentOverlap = queryTokens.filter((token) => chunkTokens.has(token)).length;
        const score = (contentOverlap * 10) + metadataOverlap;
        if (score > 0) scored.push({ ...chunk, source_name: source.source_name, score });
      }
    }
    const boundedLimit = Math.max(1, Math.min(
      MAX_RETRIEVAL_CHUNKS,
      Number.parseInt(limit, 10) || 6,
    ));
    const chunks = scored.sort((a, b) => (
      b.score - a.score
      || DOCUMENT_KIND_ORDER.indexOf(a.document_kind) - DOCUMENT_KIND_ORDER.indexOf(b.document_kind)
      || a.ordinal - b.ordinal
    )).slice(0, boundedLimit);
    return {
      status: !sources.length ? 'unavailable' : chunks.length ? 'available' : 'no_relevant_chunks',
      query_tokens: queryTokens,
      requested_document_kinds: requestedKinds,
      sources,
      chunks,
    };
  }
}

export { sha256Buffer };
