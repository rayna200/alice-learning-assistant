import { createHash } from 'node:crypto';

export const TOKENIZER_VERSION = 'cjk-est-v1';
export const CHUNKER_VERSION = `kb-md-v1:${TOKENIZER_VERSION}`;
export const NORMALIZATION_VERSION = 'nfc-lf-v1';
export const LEXICAL_VERSION = 'bigram-latin-v1';

export function estimateTokens(text) {
  if (!text) return 0;
  const cjk = (text.match(/\p{Script=Han}/gu) ?? []).length;
  const kana = (text.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length;
  const words = (text.match(/[A-Za-z0-9]+/g) ?? []).length;
  return cjk + kana + words;
}

export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function shortHash(value, length = 24) {
  return sha256Hex(value).slice(0, length);
}

export function nowIso() {
  return new Date().toISOString();
}
