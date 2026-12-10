export function nowIso() {
  return new Date().toISOString();
}

export function safeJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}
