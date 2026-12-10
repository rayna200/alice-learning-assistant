import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PDFParse } from 'pdf-parse';
import {
  deleteMaterialContent,
  insertChapter,
  insertChunk,
  insertChunkEmbedding,
  insertSection,
  updateMaterial,
} from './db.mjs';
import { embedTexts, DEFAULT_MODEL } from './embeddings.mjs';

const CHUNKER_VERSION = 'kb-v1';
const MAX_CHARS = 1000;
const OVERLAP_CHARS = 150;
const EMBED_BATCH = 16;

function hashId(prefix, value) {
  return `${prefix}_${createHash('sha256').update(value).digest('hex').slice(0, 20)}`;
}

function tokenCount(text) {
  return Math.max(1, Math.ceil(text.length / 1.5));
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripHtml(html) {
  const withHeadings = html.replace(
    /<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_match, level, inner) => `\n\n${'#'.repeat(Number(level))} ${inner.replace(/<[^>]+>/g, ' ')}\n\n`,
  );
  return decodeEntities(
    withHeadings
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t]+/g, ' '),
  );
}

function normalizeText(text) {
  return String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\s*-- \d+ of \d+ --\s*$/gm, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isHeading(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 90) return false;
  if (/^#{1,3}\s+\S/.test(trimmed)) return true;
  if (/^\d{1,3}$/.test(trimmed)) return false;
  return /^(第[一二三四五六七八九十百0-9]+[章节]|[0-9]+(\.[0-9]+){0,2}[\s、.]+|[一二三四五六七八九十]+、|（[一二三四五六七八九十]+）)/.test(
    trimmed,
  );
}

function cleanHeading(line) {
  return line
    .trim()
    .replace(/^#{1,3}\s+/, '')
    .replace(/[：:]\s*$/, '')
    .trim()
    .slice(0, 120);
}

function splitSections(text) {
  const lines = text.split('\n');
  const sections = [];
  let title = '全文';
  let buffer = [];
  let sawHeading = false;

  const flush = () => {
    const body = buffer.join('\n').trim();
    if (body) sections.push({ title, text: body });
    buffer = [];
  };

  for (const line of lines) {
    if (isHeading(line)) {
      if (sawHeading || buffer.join('\n').trim()) flush();
      title = cleanHeading(line);
      sawHeading = true;
    } else {
      buffer.push(line);
    }
  }
  flush();
  if (sections.length === 0 && text.trim()) {
    sections.push({ title: '全文', text: text.trim() });
  }
  return sections;
}

function splitLongParagraph(paragraph, maxChars) {
  const parts = [];
  let rest = paragraph.trim();
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('。', maxChars);
    if (cut < maxChars * 0.5) cut = rest.lastIndexOf('；', maxChars);
    if (cut < maxChars * 0.5) cut = rest.lastIndexOf('\n', maxChars);
    if (cut < maxChars * 0.5) cut = maxChars;
    parts.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

function chunkText(text) {
  const paragraphs = normalizeText(text)
    .split(/\n{2,}/)
    .flatMap((paragraph) => (paragraph.length > MAX_CHARS ? splitLongParagraph(paragraph, MAX_CHARS) : [paragraph]))
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  const chunks = [];
  let buffer = '';
  for (const paragraph of paragraphs) {
    if (buffer && buffer.length + paragraph.length + 2 > MAX_CHARS) {
      chunks.push(buffer.trim());
      buffer = `${buffer.slice(-OVERLAP_CHARS)}\n\n${paragraph}`;
    } else {
      buffer += `${buffer ? '\n\n' : ''}${paragraph}`;
    }
  }
  if (buffer.trim()) chunks.push(buffer.trim());
  return chunks.filter((chunk, index) => chunk && chunks.indexOf(chunk) === index);
}

async function extractPages(material) {
  const buffer = await readFile(material.stored_path);
  if (material.format === 'pdf') {
    const parser = new PDFParse({ data: buffer });
    try {
      const result = await parser.getText();
      const pages = Array.isArray(result.pages) ? result.pages : [];
      return pages.map((page) => ({
        page: page.num ?? null,
        text: normalizeText(page.text ?? ''),
      }));
    } finally {
      await parser.destroy().catch(() => {});
    }
  }
  let text = buffer.toString('utf8');
  if (material.format === 'html' || material.format === 'htm') text = stripHtml(text);
  return [{ page: null, text: normalizeText(text) }];
}

function chapterTitleFor(material, pages) {
  for (const page of pages) {
    for (const line of page.text.split('\n')) {
      if (/^#\s+\S/.test(line.trim())) return cleanHeading(line);
    }
  }
  return material.title;
}

export async function ingestMaterial(db, material) {
  deleteMaterialContent(db, material.id);
  let pages;
  try {
    pages = await extractPages(material);
  } catch (error) {
    updateMaterial(db, material.id, { status: 'failed', embedding_status: 'pending' });
    throw error;
  }
  const totalChars = pages.reduce((sum, page) => sum + page.text.length, 0);
  if (totalChars < 20) {
    updateMaterial(db, material.id, { status: 'failed', embedding_status: 'pending', text_chars: totalChars });
    throw new Error(material.format === 'pdf' ? 'TEXT_PDF_REQUIRED' : 'EMPTY_MATERIAL');
  }

  const chapterTitle = chapterTitleFor(material, pages);
  const chapterId = hashId('ch', `${material.id}:${CHUNKER_VERSION}:${chapterTitle}`);
  insertChapter(db, { id: chapterId, materialId: material.id, title: chapterTitle, ordinal: 0 });

  const chunkRecords = [];
  let sectionOrdinal = 0;
  let chunkOrdinal = 0;
  for (const page of pages) {
    const sections = splitSections(page.text);
    for (const section of sections) {
      const sectionTitle =
        page.page !== null && (section.title === '全文' || section.text.length === 0)
          ? `第 ${page.page} 页`
          : section.title;
      const sectionId = hashId(
        'sec',
        `${chapterId}:${sectionOrdinal}:${sectionTitle}:${CHUNKER_VERSION}`,
      );
      insertSection(db, {
        id: sectionId,
        chapterId,
        title: sectionTitle,
        ordinal: sectionOrdinal,
        pageStart: page.page,
        pageEnd: page.page,
      });
      sectionOrdinal += 1;
      for (const text of chunkText(section.text)) {
        const id = hashId('ck', `${sectionId}:${chunkOrdinal}:${text}:${CHUNKER_VERSION}`);
        const record = {
          id,
          sectionId,
          materialId: material.id,
          chapterTitle,
          sectionTitle,
          page: page.page,
          ordinal: chunkOrdinal,
          text,
          tokenCount: tokenCount(text),
          contentHash: createHash('sha256').update(text).digest('hex'),
        };
        insertChunk(db, record);
        chunkRecords.push(record);
        chunkOrdinal += 1;
      }
    }
  }

  if (chunkRecords.length === 0) {
    updateMaterial(db, material.id, { status: 'failed', embedding_status: 'pending', text_chars: totalChars });
    throw new Error('EMPTY_MATERIAL');
  }

  let embeddingStatus = 'ready';
  try {
    for (let index = 0; index < chunkRecords.length; index += EMBED_BATCH) {
      const batch = chunkRecords.slice(index, index + EMBED_BATCH);
      const vectors = await embedTexts(batch.map((chunk) => chunk.text));
      for (let offset = 0; offset < batch.length; offset += 1) {
        const vector = vectors[offset];
        if (!vector) continue;
        insertChunkEmbedding(db, {
          chunkId: batch[offset].id,
          model: DEFAULT_MODEL,
          dim: vector.length,
          vector: new Float32Array(vector),
        });
      }
    }
  } catch (error) {
    embeddingStatus = 'pending';
    console.error('KB embedding failed; lexical fallback remains available', error);
  }

  updateMaterial(db, material.id, {
    title: chapterTitle,
    status: 'ready',
    embedding_status: embeddingStatus,
    text_chars: totalChars,
  });

  return {
    material_id: material.id,
    chapter_id: chapterId,
    chapter_title: chapterTitle,
    sections: sectionOrdinal,
    chunks: chunkRecords.length,
    text_chars: totalChars,
    embedding_status: embeddingStatus,
  };
}

export { chunkText, splitSections, normalizeText };
