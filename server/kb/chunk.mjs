import {
  CHUNKER_VERSION,
  LEXICAL_VERSION,
  NORMALIZATION_VERSION,
  estimateTokens,
  sha256Hex,
} from './tokens.mjs';
import { kbError } from './markdown.mjs';

const TARGET_MIN = 500;
const TARGET_MAX = 800;
const HARD_MAX = 1000;
const OVERLAP_RATIO = 0.15;

function buildTerms(text) {
  const terms = new Set();
  const tokens = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  for (const token of tokens) {
    if (/^\p{Script=Han}+$/u.test(token)) {
      const chars = [...token];
      if (chars.length === 1) terms.add(chars[0]);
      for (let i = 0; i < chars.length - 1; i += 1) terms.add(chars[i] + chars[i + 1]);
      if (chars.length >= 2) terms.add(token);
    } else if (token.length >= 2) {
      terms.add(token);
    }
  }
  return [...terms].join(' ');
}

function splitLongBlock(block) {
  if (estimateTokens(block.text) <= HARD_MAX) {
    return [{ start: block.start, end: block.end, text: block.text, type: block.type }];
  }

  const pieces = [];
  let lineOffset = 0;
  for (const line of block.text.split('\n')) {
    const lineStart = block.start + lineOffset;
    const lineEnd = lineStart + line.length;
    lineOffset += line.length + 1;
    if (!line || estimateTokens(line) <= HARD_MAX) {
      pieces.push({ start: lineStart, end: lineEnd, text: line, type: block.type });
      continue;
    }
    const sentences = line.split(/(?<=[。！？；.!?])/u);
    let sentenceOffset = 0;
    for (const sentence of sentences) {
      if (!sentence) continue;
      const start = lineStart + sentenceOffset;
      const end = start + sentence.length;
      sentenceOffset += sentence.length;
      if (estimateTokens(sentence) <= HARD_MAX) {
        pieces.push({ start, end, text: sentence, type: block.type });
      } else {
        const chars = [...sentence];
        const step = Math.max(200, Math.floor(HARD_MAX * 0.8));
        for (let i = 0; i < chars.length; i += step) {
          const part = chars.slice(i, i + step).join('');
          pieces.push({ start: start + i, end: start + i + part.length, text: part, type: block.type });
        }
      }
    }
  }
  return pieces.filter((piece) => piece.text.trim().length > 0);
}

function findOverlapStart(text, chunkEnd, chunkTokens, sectionStart) {
  const overlapChars = Math.max(1, Math.floor(chunkTokens * OVERLAP_RATIO));
  const desired = Math.max(sectionStart, chunkEnd - overlapChars);
  const windowStart = Math.max(sectionStart, desired - 40);
  const slice = text.slice(windowStart, desired);
  const candidates = ['\n\n', '。', '！', '？', '；', '.', '!', '?', ';'];
  let best = -1;
  for (const marker of candidates) {
    const index = slice.lastIndexOf(marker);
    if (index >= 0) best = Math.max(best, windowStart + index + marker.length);
  }
  return best > sectionStart && best < chunkEnd ? best : desired;
}

export function chunkSection(section, normalizedText, {
  materialId,
  materialTitle,
  documentVersionId,
}) {
  const blocks = (section.contentBlocks ?? []).flatMap(splitLongBlock);
  if (blocks.length === 0) return [];

  const segments = blocks.map((block) => ({
    ...block,
    tokens: estimateTokens(block.text),
  }));

  const chunks = [];
  let cursor = 0;
  let start = segments[0].start;
  let ordinal = 0;
  const seenHashes = new Set();

  while (cursor < segments.length) {
    while (cursor < segments.length && segments[cursor].end <= start) cursor += 1;
    if (cursor >= segments.length) break;

    let end = start;
    let tokens = 0;
    let next = cursor;
    while (next < segments.length) {
      const segment = segments[next];
      const segmentStart = next === cursor ? start : segment.start;
      if (segment.end <= segmentStart) {
        next += 1;
        continue;
      }
      const segmentText = normalizedText.slice(segmentStart, segment.end);
      const segmentTokens = estimateTokens(segmentText);
      if (next > cursor && tokens >= TARGET_MIN && tokens + segmentTokens > TARGET_MAX) break;
      if (next > cursor && tokens + segmentTokens > HARD_MAX) break;
      end = segment.end;
      tokens += segmentTokens;
      next += 1;
    }

    if (end <= start || next === cursor) break;
    const text = normalizedText.slice(start, end);
    if (text.trim()) {
      const contentHash = sha256Hex(
        [materialId, section.headingPath, text, CHUNKER_VERSION, NORMALIZATION_VERSION].join('\n'),
      );
      if (!seenHashes.has(contentHash)) {
        seenHashes.add(contentHash);
        const embeddingText = `【材料】${materialTitle}\n【章节】${section.headingPath}\n${text}`;
        chunks.push({
          id: `chk_${contentHash.slice(0, 24)}`,
          ordinal,
          charStart: start,
          charEnd: end,
          text,
          embeddingText,
          terms: buildTerms(embeddingText),
          tokenCount: estimateTokens(text),
          contentHash,
          sectionId: section.id,
          documentVersionId,
          chunkerVersion: CHUNKER_VERSION,
          normalizationVersion: NORMALIZATION_VERSION,
          lexicalVersion: LEXICAL_VERSION,
        });
        ordinal += 1;
      }
    }

    if (next >= segments.length) break;
    const overlapStart = findOverlapStart(normalizedText, end, tokens, section.charStart);
    start = Math.max(overlapStart, start + 1);
    cursor = next;
  }

  return chunks;
}

export function chunkDocument(structure, normalizedText, {
  materialId,
  materialTitle,
  documentVersionId,
  sectionIds,
}) {
  const chunks = [];
  structure.sections.forEach((section, index) => {
    section.id = sectionIds[index];
    chunks.push(
      ...chunkSection(section, normalizedText, {
        materialId,
        materialTitle,
        documentVersionId,
      }),
    );
  });
  if (chunks.length === 0) throw kbError('NO_CHUNKS', 'markdown produced no chunks');
  return chunks;
}

export { buildTerms };
