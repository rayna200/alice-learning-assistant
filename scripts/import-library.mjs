import { readdir, readFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const baseDir = resolve(arg('dir', 'F:/football-agent-worktrees/资料库'));
const server = arg('server', 'http://127.0.0.1:8787').replace(/\/+$/u, '');
const limit = Number(arg('limit', '0')) || 0;
const chapterPrefixes = arg('chapter', '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
const dryRun = process.argv.includes('--dry-run');
const supported = new Set(['.md', '.html', '.htm', '.pptx', '.pdf']);
const timeoutMs = Number(arg('timeout', '600000'));
const batchSize = Math.max(1, Number(arg('batch-size', '40')) || 40);

async function collectFiles(dir) {
  const result = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile() && supported.has(extname(entry.name).toLowerCase())) result.push(path);
    }
  }
  return result.sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

const chapterDirs = (await readdir(baseDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort((a, b) => a.localeCompare(b, 'zh-CN'));
const matchingChapters = chapterPrefixes.length > 0
  ? chapterDirs.filter((name) => chapterPrefixes.some((prefix) => name.startsWith(prefix)))
  : chapterDirs;
const selected = limit > 0 ? matchingChapters.slice(0, limit) : matchingChapters;

const uploaded = [];
let skipped = 0;
for (const chapter of selected) {
  const files = await collectFiles(join(baseDir, chapter));
  if (files.length === 0) {
    skipped += 1;
    console.log('SKIP', chapter, '(no supported files)');
    continue;
  }
  console.log('CHAPTER', chapter, `(${files.length} files)`);
  if (dryRun) continue;
  const query = `?collection=${encodeURIComponent(chapter)}&source_folder=${encodeURIComponent(chapter)}`;
  for (let start = 0; start < files.length; start += batchSize) {
    const batch = files.slice(start, start + batchSize);
    const form = new FormData();
    for (const file of batch) {
      form.append('files', new Blob([await readFile(file)]), basename(file));
    }
    const response = await fetch(`${server}/api/materials${query}`, { method: 'POST', body: form });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.log('FAIL', chapter, `files ${start + 1}-${start + batch.length}`, response.status, body);
      continue;
    }
    for (const material of body.materials ?? []) {
      if (material.duplicate) {
        console.log('DUP', material.title, material.id);
        continue;
      }
      uploaded.push({ id: material.id, title: material.title, chapter, status: material.status });
    }
    for (const error of body.errors ?? []) console.log('ERROR', chapter, error);
  }
}

console.log('uploaded', uploaded.length, 'chapters', selected.length, 'skipped', skipped);
if (dryRun || uploaded.length === 0) process.exit(0);

const started = Date.now();
let last = '';
while (Date.now() - started < timeoutMs) {
  const response = await fetch(`${server}/api/materials`);
  const body = await response.json();
  const rows = uploaded
    .map((item) => body.materials.find((material) => material.id === item.id))
    .filter(Boolean);
  const state = rows.map((row) => `${row.status}/${row.ingest_status ?? '-'}`).join(' | ');
  if (state !== last) {
    console.log(`${((Date.now() - started) / 1000).toFixed(1)}s`, state);
    last = state;
  }
  if (rows.length === uploaded.length && rows.every((row) => row.status === 'ready' || row.status === 'failed')) {
    for (const item of uploaded) {
      const row = rows.find((candidate) => candidate.id === item.id);
      console.log(row.status === 'ready' ? 'READY' : 'FAILED', item.chapter, '/', item.title, row.error_message ?? '');
    }
    process.exit(rows.every((row) => row.status === 'ready') ? 0 : 1);
  }
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000));
}
console.error('TIMEOUT waiting for ingest');
process.exit(1);
