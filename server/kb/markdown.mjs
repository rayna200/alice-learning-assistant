import { basename, extname } from 'node:path';
import { estimateTokens, sha256Hex } from './tokens.mjs';

function kbError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function normalizeMarkdown(raw) {
  let text = String(raw ?? '');
  text = text.replace(/^\uFEFF/, '');
  text = text.replace(/\r\n?/g, '\n');
  text = text.normalize('NFC');
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/u, ''))
    .join('\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  if (!text.trim()) return '';
  return text.endsWith('\n') ? text : `${text}\n`;
}

function filenameStem(filename) {
  const base = basename(String(filename || 'material.md'));
  return base.slice(0, base.length - extname(base).length) || '未命名材料';
}

function isBlank(line) {
  return /^\s*$/u.test(line);
}

function isFence(line) {
  return /^\s*```/u.test(line);
}

function headingMatch(line) {
  return line.match(/^(#{1,6})\s+(.*)$/u);
}

function isTableLine(line) {
  return /^\s*\|/u.test(line);
}

function isListLine(line) {
  return /^\s*(?:[-*+]|\d+[.)])\s+/u.test(line);
}

function isQuoteLine(line) {
  return /^\s*>/u.test(line);
}

export function parseMarkdownBlocks(text) {
  const lines = text.split('\n');
  const starts = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const endOfLine = (index) => (index + 1 < lines.length ? starts[index + 1] : text.length);

  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i += 1;
      continue;
    }

    if (isFence(line)) {
      let j = i + 1;
      while (j < lines.length && !isFence(lines[j])) j += 1;
      const endLine = j < lines.length ? j : lines.length - 1;
      blocks.push({
        type: 'code',
        text: text.slice(starts[i], endOfLine(endLine)),
        start: starts[i],
        end: endOfLine(endLine),
      });
      i = endLine + 1;
      continue;
    }

    const heading = headingMatch(line);
    if (heading) {
      blocks.push({
        type: 'heading',
        level: heading[1].length,
        title: heading[2].trim(),
        text: text.slice(starts[i], endOfLine(i)),
        start: starts[i],
        end: endOfLine(i),
      });
      i += 1;
      continue;
    }

    if (isTableLine(line)) {
      let j = i + 1;
      while (j < lines.length && isTableLine(lines[j])) j += 1;
      blocks.push({
        type: 'table',
        text: text.slice(starts[i], endOfLine(j - 1)),
        start: starts[i],
        end: endOfLine(j - 1),
      });
      i = j;
      continue;
    }

    if (isListLine(line)) {
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (isBlank(next)) break;
        if (isListLine(next) || /^\s{2,}\S/u.test(next)) {
          j += 1;
          continue;
        }
        break;
      }
      blocks.push({
        type: 'list',
        text: text.slice(starts[i], endOfLine(j - 1)),
        start: starts[i],
        end: endOfLine(j - 1),
      });
      i = j;
      continue;
    }

    if (isQuoteLine(line)) {
      let j = i + 1;
      while (j < lines.length && !isBlank(lines[j]) && isQuoteLine(lines[j])) j += 1;
      blocks.push({
        type: 'quote',
        text: text.slice(starts[i], endOfLine(j - 1)),
        start: starts[i],
        end: endOfLine(j - 1),
      });
      i = j;
      continue;
    }

    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j];
      if (
        isBlank(next) ||
        isFence(next) ||
        headingMatch(next) ||
        isTableLine(next) ||
        isListLine(next) ||
        isQuoteLine(next)
      ) {
        break;
      }
      j += 1;
    }
    blocks.push({
      type: 'paragraph',
      text: text.slice(starts[i], endOfLine(j - 1)),
      start: starts[i],
      end: endOfLine(j - 1),
    });
    i = j;
  }
  return blocks;
}

function uniqueHeadingPath(path, seen) {
  const count = (seen.get(path) ?? 0) + 1;
  seen.set(path, count);
  return count === 1 ? path : `${path} #${count}`;
}

export function buildMarkdownStructure(blocks, text, { filename }) {
  if (!text.trim()) throw kbError('MARKDOWN_EMPTY');
  const chapterHeading = blocks.find((block) => block.type === 'heading' && block.level === 1) ?? null;
  const chapterTitle = chapterHeading?.title || filenameStem(filename);
  const chapterHeadingSource = chapterHeading ? 'outline' : 'filename';

  const sectionHeadings = blocks.filter(
    (block) => block.type === 'heading' && block !== chapterHeading && block.level <= 4,
  );
  const sections = [];
  const pathSeen = new Map();
  let ordinal = 1;

  const pushSection = ({ title, headingPath, headingSource, depth, parentIndex, start, end, contentBlocks }) => {
    const sectionText = text.slice(start, end);
    const path = uniqueHeadingPath(headingPath, pathSeen);
    sections.push({
      ordinal: ordinal++,
      title,
      headingPath: path,
      headingSource,
      depth,
      parentIndex: parentIndex ?? null,
      charStart: start,
      charEnd: end,
      tokenCount: estimateTokens(sectionText),
      textHash: sha256Hex(sectionText),
      text: sectionText,
      contentBlocks,
    });
  };

  if (sectionHeadings.length > 0) {
    const introStart = chapterHeading ? chapterHeading.end : 0;
    const introEnd = sectionHeadings[0].start;
    const introBlocks = blocks.filter(
      (block) => block.type !== 'heading' && block.start >= introStart && block.start < introEnd,
    );
    if (introBlocks.length > 0) {
      pushSection({
        title: '前言',
        headingPath: `${chapterTitle} / 前言`,
        headingSource: 'paragraph',
        depth: 1,
        parentIndex: null,
        start: introStart,
        end: introEnd,
        contentBlocks: introBlocks,
      });
    }

    const stack = [];
    for (const heading of sectionHeadings) {
      while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) stack.pop();
      const parent = stack.length > 0 ? stack[stack.length - 1] : null;
      const nextHeading = sectionHeadings.find((candidate) => candidate.start > heading.start);
      const sectionEnd = nextHeading ? nextHeading.start : text.length;
      const contentBlocks = blocks.filter(
        (block) => block.type !== 'heading' && block.start >= heading.end && block.start < sectionEnd,
      );
      const parentPath = stack.map((entry) => entry.title).join(' / ');
      const headingPath = [chapterTitle, parentPath, heading.title].filter(Boolean).join(' / ');
      pushSection({
        title: heading.title,
        headingPath,
        headingSource: 'outline',
        depth: stack.length + 1,
        parentIndex: parent ? parent.index : null,
        start: heading.start,
        end: sectionEnd,
        contentBlocks,
      });
      stack.push({ level: heading.level, title: heading.title, index: sections.length - 1 });
    }
  } else {
    const contentStart = chapterHeading ? chapterHeading.end : 0;
    const contentBlocks = blocks.filter(
      (block) => block.type !== 'heading' && block.start >= contentStart,
    );
    if (contentBlocks.length === 0) throw kbError('MARKDOWN_EMPTY');

    let group = [];
    let tokens = 0;
    let groupNo = 1;
    const flush = () => {
      if (group.length === 0) return;
      pushSection({
        title: `段落组 ${groupNo}`,
        headingPath: `${chapterTitle} / 段落组 ${groupNo}`,
        headingSource: 'paragraph',
        depth: 1,
        parentIndex: null,
        start: group[0].start,
        end: group[group.length - 1].end,
        contentBlocks: group,
      });
      groupNo += 1;
      group = [];
      tokens = 0;
    };
    for (const block of contentBlocks) {
      const blockTokens = estimateTokens(block.text);
      if (group.length > 0 && tokens + blockTokens > 800) flush();
      group.push(block);
      tokens += blockTokens;
      if (tokens >= 500) flush();
    }
    flush();
  }

  if (sections.length === 0) throw kbError('MARKDOWN_EMPTY');

  return {
    chapter: {
      ordinal: 1,
      title: chapterTitle,
      headingPath: chapterTitle,
      headingSource: chapterHeadingSource,
      charStart: 0,
      charEnd: text.length,
      tokenCount: estimateTokens(text),
    },
    sections,
  };
}

export { kbError, filenameStem };
