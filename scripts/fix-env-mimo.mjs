import fs from 'node:fs';

const path = '.env';
const text = fs.readFileSync(path, 'utf8');
const lines = text.split(/\r?\n/);

let key = null;
for (const line of lines) {
  const match = line.match(/^\s*#\s*MIMO_API_KEY\s*=\s*(\S+)/);
  if (match && match[1].startsWith('sk-')) key = match[1];
}
if (!key) {
  console.log('no commented MIMO_API_KEY found');
  process.exit(1);
}

const drop = [
  /^\s*#\s*MiMo \(fill after you get the key\)/i,
  /^\s*#\s*MIMO_API_KEY\s*=/,
  /^\s*#\s*MIMO_BASE_URL\s*=/,
  /^\s*#\s*MIMO_MODEL\s*=/,
  /^\s*#\s*MIMO_ASR_MODEL\s*=/,
];

const out = [];
let keyReplaced = false;
for (const line of lines) {
  if (drop.some((re) => re.test(line))) continue;
  if (/^\s*MIMO_API_KEY\s*=/.test(line) && !line.trim().startsWith('#')) {
    out.push(`MIMO_API_KEY=${key}`);
    keyReplaced = true;
    continue;
  }
  out.push(line);
}
if (!keyReplaced) out.push(`MIMO_API_KEY=${key}`);

const asrIndex = out.findIndex((line) => /^\s*MIMO_ASR_MODEL\s*=/.test(line));
if (asrIndex >= 0) out[asrIndex] = 'MIMO_ASR_MODEL=mimo-v2.5-asr';
else out.push('MIMO_ASR_MODEL=mimo-v2.5-asr');

fs.writeFileSync(path, out.join('\n'), 'utf8');
console.log('fixed .env: MIMO_API_KEY is active; commented duplicates removed');
console.log(`MIMO_API_KEY: SET (len=${key.length}, prefix=${key.slice(0, 3)}***)`);
