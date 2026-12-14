export const GENERAL_LABEL = '通用知识：';
export const GENERAL_FALLBACK_LABEL = '材料里没讲，我用通用知识说：';
export const STRICT_MATERIAL_MESSAGE =
  '现在是严格材料模式：我只按你的材料回答。这个问题我不会用通用知识展开；想听通用知识的话，把严格模式关掉。';

export function wantsGeneralKnowledge(text) {
  const value = String(text ?? '');
  return (
    /(用|使用|按)?(通用知识|通识知识|常识)/u.test(value) ||
    /(不|别|不要)(用|查|检索)?材料/u.test(value)
  );
}

export function stripGeneralPrefix(text) {
  return String(text ?? '')
    .trim()
    .replace(/^[（(]?通用知识[）)]?[：:，,]\s*/u, '')
    .replace(/^材料里没讲[，,]\s*我用通用知识说[：:]\s*/u, '')
    .trim();
}

export function ensureGeneralLabel(text, label = GENERAL_LABEL) {
  const raw = stripGeneralPrefix(text);
  if (!raw) return label.replace(/[：:]\s*$/u, '');
  return `${label}${raw}`;
}
