import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { KnowledgeStore } from '../server/jarvis/knowledgeStore.js';

const SOURCE_FLAGS = Object.freeze({
  '--iia': 'iia_framework',
  '--narrative': 'narrative_model',
  '--references': 'repository_links',
});

export function parseKnowledgeImportArgs(argv) {
  const parsed = { dataDir: '.jarvis-data', sources: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--help' || flag === '-h') return { ...parsed, help: true };
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a path`);
    index += 1;
    if (flag === '--data-dir') {
      parsed.dataDir = value;
      continue;
    }
    const documentKind = SOURCE_FLAGS[flag];
    if (!documentKind) throw new Error(`unknown argument: ${flag}`);
    parsed.sources.push({ documentKind, sourcePath: value });
  }
  return parsed;
}

export async function importKnowledge(argv = process.argv.slice(2)) {
  const args = parseKnowledgeImportArgs(argv);
  if (args.help) {
    return {
      help: 'node scripts/jarvis-import-knowledge.mjs --data-dir <dir> --iia <file> --narrative <file> --references <file>',
    };
  }
  if (!args.sources.length) throw new Error('provide at least one knowledge source');
  const store = await new KnowledgeStore({ rootDir: path.resolve(args.dataDir) }).init();
  const imported = [];
  for (const source of args.sources) {
    const sourcePath = path.resolve(source.sourcePath);
    const content = await fs.readFile(sourcePath);
    const result = await store.ingest({
      sourceName: path.basename(sourcePath),
      documentKind: source.documentKind,
      content,
    });
    imported.push({ ...result.manifest, reused: result.reused });
  }
  return { data_dir: path.resolve(args.dataDir), imported };
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  try {
    const result = await importKnowledge();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`Jarvis knowledge import failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
