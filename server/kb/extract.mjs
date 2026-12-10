import { parse } from 'node-html-parser';
import JSZip from 'jszip';
import { basename, extname } from 'node:path';

function kbError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function filenameStem(filename) {
  const base = basename(String(filename || 'document'));
  return base.slice(0, base.length - extname(base).length) || '未命名文档';
}

function cleanInline(text) {
  return String(text ?? '').replace(/\s+/gu, ' ').trim();
}

function htmlToMarkdown(html, filename) {
  const root = parse(String(html ?? ''), {
    blockTextElements: { script: true, style: true, pre: true },
  });
  for (const selector of [
    'script', 'style', 'noscript', 'svg', 'iframe', 'canvas', 'nav', 'footer', 'aside', 'form',
  ]) {
    for (const node of root.querySelectorAll(selector)) node.remove();
  }
  const body = root.querySelector('main') ?? root.querySelector('article') ?? root.querySelector('body') ?? root;
  const parts = [];
  const push = (text) => parts.push(text);

  function render(node) {
    if (!node) return;
    if (node.nodeType === 3) {
      const text = cleanInline(node.textContent);
      if (text) push(text);
      return;
    }
    const tag = (node.rawTagName ?? '').toLowerCase();
    if (!tag) {
      for (const child of node.childNodes ?? []) render(child);
      return;
    }
    if (/^h[1-6]$/u.test(tag)) {
      const level = Number(tag[1]);
      const text = cleanInline(node.textContent);
      if (text) push(`\n${'#'.repeat(level)} ${text}\n\n`);
      return;
    }
    if (tag === 'p') {
      const text = cleanInline(node.textContent);
      if (text) push(`\n${text}\n\n`);
      return;
    }
    if (tag === 'li') {
      const text = cleanInline(node.textContent);
      if (text) push(`\n- ${text}\n`);
      return;
    }
    if (tag === 'tr') {
      const cells = node
        .querySelectorAll('th,td')
        .map((cell) => cleanInline(cell.textContent))
        .filter((cell) => cell.length > 0);
      if (cells.length > 0) push(`\n| ${cells.join(' | ')} |\n`);
      return;
    }
    if (tag === 'pre') {
      const text = String(node.textContent ?? '').trim();
      if (text) push(`\n\`\`\`\n${text}\n\`\`\`\n\n`);
      return;
    }
    if (tag === 'br') {
      push('\n');
      return;
    }
    if (tag === 'hr') {
      push('\n---\n');
      return;
    }
    if (tag === 'img') {
      const alt = cleanInline(node.getAttribute('alt'));
      if (alt) push(`\n${alt}\n`);
      return;
    }
    for (const child of node.childNodes ?? []) render(child);
  }

  render(body);
  let markdown = parts.join('').replace(/[ \t]+$/gmu, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!markdown) throw kbError('HTML_EMPTY');
  if (!/^#\s+/mu.test(markdown)) markdown = `# ${filenameStem(filename)}\n\n${markdown}`;
  return markdown;
}

function decodeXml(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&');
}

async function pptxToMarkdown(buffer, filename) {
  const zip = await JSZip.loadAsync(buffer);
  const slides = Object.keys(zip.files)
    .map((path) => {
      const match = path.match(/^ppt\/slides\/slide(\d+)\.xml$/u);
      return match ? { path, number: Number(match[1]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.number - b.number);
  if (slides.length === 0) throw kbError('PPTX_NO_SLIDES');

  const parts = [`# ${filenameStem(filename)}`];
  let textSlides = 0;
  for (const slide of slides) {
    const xml = await zip.file(slide.path)?.async('string');
    if (!xml) continue;
    const texts = [...xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/gu)]
      .map((match) => decodeXml(match[1]).trim())
      .filter(Boolean);
    if (texts.length === 0) continue;
    textSlides += 1;
    parts.push(`\n## 第 ${slide.number} 页：${cleanInline(texts[0])}`);
    if (texts.length > 1) parts.push(texts.slice(1).join('\n'));
  }
  if (textSlides === 0) throw kbError('PPTX_NO_TEXT');
  return parts.join('\n');
}

async function pdfToMarkdown(buffer, filename) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
  }).promise;
  const parts = [`# ${filenameStem(filename)}`];
  let textPages = 0;
  try {
    for (let number = 1; number <= doc.numPages; number += 1) {
      const page = await doc.getPage(number);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => String(item.str ?? ''))
        .join(' ')
        .normalize('NFKC')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, ' ')
        .replace(/(?<=[\p{Script=Han}])\s+(?=[\p{Script=Han}])/gu, '')
        .replace(/\s+([，。！？；：、,.!?;:])/gu, '$1')
        .replace(/([，。！？；：、])\s+/gu, '$1')
        .replace(/\s+/gu, ' ')
        .trim();
      if (!text) continue;
      textPages += 1;
      parts.push(`\n## 第 ${number} 页\n\n${text}`);
    }
  } finally {
    await doc.destroy();
  }
  if (textPages === 0) throw kbError('PDF_NO_TEXT');
  return parts.join('\n');
}

export async function extractDocument({ format, buffer, filename }) {
  const normalized = format === 'htm' ? 'html' : format;
  if (normalized === 'md' || normalized === 'txt') {
    return { markdown: buffer.toString('utf8'), parserVersion: `${normalized}-v1` };
  }
  if (normalized === 'html') {
    return { markdown: htmlToMarkdown(buffer.toString('utf8'), filename), parserVersion: 'html-v1' };
  }
  if (normalized === 'pptx') {
    return { markdown: await pptxToMarkdown(buffer, filename), parserVersion: 'pptx-v1' };
  }
  if (normalized === 'pdf') {
    return { markdown: await pdfToMarkdown(buffer, filename), parserVersion: 'pdf-v1' };
  }
  throw kbError('FORMAT_NOT_IMPLEMENTED', `format ${format}`);
}

export { htmlToMarkdown, pdfToMarkdown, pptxToMarkdown };
