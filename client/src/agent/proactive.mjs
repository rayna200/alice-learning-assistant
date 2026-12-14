export const IDLE_SLEEPY_MS = 60_000;
export const IDLE_PROACTIVE_MS = 90_000;
export const PROACTIVE_COOLDOWN_MS = 10 * 60_000;

function truncate(text, max = 24) {
  const value = String(text ?? '').trim().replace(/\s+/g, ' ');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function pickProactiveHint({ plan = [], planRequests = [], weakPoints = [], today } = {}) {
  const pendingToday = (plan ?? []).filter(
    (item) => item.status === 'planned' && item.date === today,
  );
  if (pendingToday.length > 0) {
    const first = pendingToday[0];
    const minutes = first.target_minutes ?? 20;
    const activity = truncate(first.activity, 24);
    return {
      kind: 'plan',
      text: `今天还有 ${pendingToday.length} 项计划没做，要不要先做 ${minutes} 分钟的「${activity}」？`,
      speech: `今天还有学习计划没完成，要不要先做 ${minutes} 分钟的「${truncate(first.activity, 16)}」？`,
    };
  }
  const request = (planRequests ?? [])[0];
  if (request) {
    const activity = truncate(request.change?.activity, 24);
    const detail = activity ? `：「${activity}」` : '';
    return {
      kind: 'plan_request',
      text: `有一个学习计划调整建议等你确认${detail}。`,
      speech: '有一个学习计划调整建议等你确认。',
    };
  }
  const point = (weakPoints ?? [])
    .map((item) => String(item ?? '').trim())
    .find(Boolean);
  if (point) {
    const topic = truncate(point, 24);
    return {
      kind: 'weak_point',
      text: `上次卡在「${topic}」，要不要花 10 分钟复习一下？`,
      speech: `上次卡在${topic}，要不要花 10 分钟复习一下？`,
    };
  }
  return null;
}

export function shouldTriggerProactive({
  enabled,
  visible,
  busy,
  listening,
  speaking,
  prompted,
  now,
  lastActivityAt,
  lastProactiveAt,
} = {}) {
  if (!enabled || !visible || busy || listening || speaking || prompted) return false;
  if (!Number.isFinite(now) || !Number.isFinite(lastActivityAt)) return false;
  if (now - lastActivityAt < IDLE_PROACTIVE_MS) return false;
  if (
    Number.isFinite(lastProactiveAt) &&
    lastProactiveAt > 0 &&
    now - lastProactiveAt < PROACTIVE_COOLDOWN_MS
  ) {
    return false;
  }
  return true;
}
