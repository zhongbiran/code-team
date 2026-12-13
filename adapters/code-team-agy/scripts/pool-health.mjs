import fs from 'node:fs';
import { getStateFilePath } from './data-paths.mjs';
import { appendEvent } from './record-event.mjs';

const QUOTA_PATTERNS = [
  /insufficient[_\s-]?balance/i,
  /insufficient[_\s-]?quota/i,
  /quota[_\s-]?exceeded/i,
  /rate[_\s-]?limit/i,
  /credit[_\s-]?balance/i,
  /billing/i,
  /余额不足/,
  /额度.*用完|额度不足|配额.*耗尽/,
  /overloaded/i,
];

function getHealthFilePath() {
  return getStateFilePath('pool-health.json');
}

export function loadPoolHealthMap() {
  const file = getHealthFilePath();
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function savePoolHealthMap(map) {
  const file = getHealthFilePath();
  fs.writeFileSync(file, `${JSON.stringify(map, null, 2)}\n`, 'utf8');
}

export function isQuotaOrRateLimitError(statusCode, errorMessage = '') {
  const code = Number(statusCode || 0);
  if (code === 402 || code === 429) return true;
  const msg = String(errorMessage || '');
  return QUOTA_PATTERNS.some((re) => re.test(msg));
}

export function getPoolHealth(poolId, nowMs = Date.now()) {
  if (!poolId || poolId === 'gemini_pro') {
    return { poolId: poolId || 'gemini_pro', status: 'healthy', exhausted: false };
  }
  const map = loadPoolHealthMap();
  const entry = map[poolId];
  if (!entry || entry.status !== 'exhausted') {
    return { poolId, status: 'healthy', exhausted: false };
  }
  if (entry.resumeAt && nowMs >= entry.resumeAt) {
    // Cooldown expired -> auto recover
    delete map[poolId];
    savePoolHealthMap(map);
    return { poolId, status: 'healthy', exhausted: false, autoRecovered: true };
  }
  const remainSeconds = entry.resumeAt ? Math.max(0, Math.ceil((entry.resumeAt - nowMs) / 1000)) : null;
  return {
    poolId,
    status: 'exhausted',
    exhausted: true,
    reason: entry.reason || '第三方配额池额度耗尽或限流',
    statusCode: entry.statusCode || null,
    trippedAt: entry.trippedAt || null,
    resumeAt: entry.resumeAt || null,
    remainSeconds,
    fallbackPool: entry.fallbackPool || 'gemini_pro',
  };
}

export function getAllPoolHealth(nowMs = Date.now()) {
  const map = loadPoolHealthMap();
  const out = {};
  let dirty = false;
  for (const [poolId, entry] of Object.entries(map)) {
    if (entry?.status === 'exhausted' && entry.resumeAt && nowMs >= entry.resumeAt) {
      delete map[poolId];
      dirty = true;
      continue;
    }
    if (entry?.status === 'exhausted') {
      out[poolId] = {
        poolId,
        status: 'exhausted',
        exhausted: true,
        reason: entry.reason || '额度耗尽或触发限流',
        statusCode: entry.statusCode || null,
        trippedAt: entry.trippedAt || null,
        resumeAt: entry.resumeAt || null,
        remainSeconds: entry.resumeAt ? Math.max(0, Math.ceil((entry.resumeAt - nowMs) / 1000)) : null,
        fallbackPool: entry.fallbackPool || 'gemini_pro',
      };
    }
  }
  if (dirty) savePoolHealthMap(map);
  return out;
}

export function markPoolExhausted(
  poolId,
  { reason = '额度耗尽或限流', statusCode = 429, cooldownSeconds = 600, fallbackPool = 'gemini_pro', role = null } = {}
) {
  if (!poolId || poolId === 'gemini_pro') {
    return { ok: false, error: '内置 Gemini 池不可标记为第三方熔断' };
  }
  const now = Date.now();
  const cd = Math.max(30, Number(cooldownSeconds) || 600);
  const resumeAt = now + cd * 1000;
  const map = loadPoolHealthMap();
  map[poolId] = {
    status: 'exhausted',
    reason: String(reason || '额度耗尽或限流'),
    statusCode: statusCode ? Number(statusCode) : null,
    trippedAt: new Date(now).toISOString(),
    resumeAt,
    fallbackPool: fallbackPool || 'gemini_pro',
  };
  savePoolHealthMap(map);

  appendEvent({
    kind: 'pool.fallback_triggered',
    pool: poolId,
    role,
    status: 'warning',
    reason: `配额池 ${poolId} 触发熔断（${reason}），冷却 ${cd}s 内自动切回 ${fallbackPool || 'gemini_pro'}，保持执行 Loop 不中断`,
  });

  return { ok: true, health: getPoolHealth(poolId, now) };
}

export function resetPoolHealth(poolId) {
  const map = loadPoolHealthMap();
  if (poolId) {
    delete map[poolId];
  } else {
    for (const key of Object.keys(map)) delete map[key];
  }
  savePoolHealthMap(map);
  if (poolId) {
    appendEvent({
      kind: 'pool.health_reset',
      pool: poolId,
      status: 'ok',
      reason: `用户手动恢复配额池 ${poolId}`,
    });
  }
  return { ok: true, health: getAllPoolHealth() };
}
