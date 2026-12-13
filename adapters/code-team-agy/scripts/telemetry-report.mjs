import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { getBriefsDir, getStateFilePath, resolvePluginDataDir } from './data-paths.mjs';
import { readEvents } from './record-event.mjs';

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function countBriefs(briefsDir) {
  if (!fs.existsSync(briefsDir)) return { plans: 0, briefs: 0 };
  let plans = 0;
  let briefs = 0;
  for (const entry of fs.readdirSync(briefsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      plans += 1;
      const sub = fs.readdirSync(`${briefsDir}/${entry.name}`);
      briefs += sub.filter((f) => f.endsWith('.md')).length;
    } else if (entry.name.endsWith('.md')) {
      briefs += 1;
    }
  }
  return { plans, briefs };
}

export function buildTelemetryReport({ days = 30, now = Date.now() } = {}) {
  const allEvents = readEvents();
  const cutoffMs = days && Number(days) > 0 ? now - Number(days) * 86400 * 1000 : 0;

  const events = cutoffMs
    ? allEvents.filter((ev) => {
        const ts = Date.parse(ev.ts || '');
        return Number.isNaN(ts) || ts >= cutoffMs;
      })
    : allEvents;

  const byPool = {};
  const byRole = {};
  const byDayMap = {};
  const skillsMap = {};
  const gateMap = {};

  let dispatches = 0;
  let succeeded = 0;
  let failed = 0;
  let rateLimited = 0;
  let gateBlocked = 0;
  let stepWarnings = 0;
  let totalTokens = 0;
  let totalCacheRead = 0;
  let durationSum = 0;
  let durationCount = 0;

  for (const ev of events) {
    const day = typeof ev.ts === 'string' && ev.ts.length >= 10 ? ev.ts.slice(0, 10) : 'unknown';
    if (!byDayMap[day]) {
      byDayMap[day] = { date: day, total: 0, succeeded: 0, failed: 0, gateBlocked: 0, tokens: 0 };
    }
    byDayMap[day].total += 1;

    const kind = ev.kind || 'unknown';
    const status = ev.status || '';
    const isGate = kind === 'gate.blocked';
    const isWarn = kind === 'telemetry.step_threshold';
    const isSettled = kind === 'dispatch.settled' || kind === 'dispatch' || kind === 'native.tool_completed';

    if (isGate) {
      gateBlocked += 1;
      byDayMap[day].gateBlocked += 1;
      const key = `${ev.gate || 'unknown'}::${ev.reason || '未记录原因'}`;
      if (!gateMap[key]) {
        gateMap[key] = { gate: ev.gate || 'unknown', reason: ev.reason || '未记录原因', count: 0, lastTs: ev.ts };
      }
      gateMap[key].count += 1;
      gateMap[key].lastTs = ev.ts;
    }

    if (isWarn) {
      stepWarnings += 1;
    }

    if (isSettled || kind === 'dispatch.routed_native') {
      dispatches += 1;
    }

    const ok = status === 'succeeded' || status === 'ok';
    const isRate = status === 'rate_limited' || status === 'timeout';
    const isFail = status === 'failed' || isRate;

    if (ok) {
      succeeded += 1;
      byDayMap[day].succeeded += 1;
    } else if (isFail) {
      failed += 1;
      byDayMap[day].failed += 1;
      if (isRate) rateLimited += 1;
    }

    const tokens = Number(ev.usage?.totalTokens || 0);
    const cacheRead = Number(ev.usage?.cacheReadTokens || 0);
    totalTokens += tokens;
    totalCacheRead += cacheRead;
    byDayMap[day].tokens += tokens;

    if (typeof ev.durationMs === 'number' && ev.durationMs > 0) {
      durationSum += ev.durationMs;
      durationCount += 1;
    }

    const pool = ev.pool || (kind === 'native.tool_completed' ? 'antigravity_native' : null);
    if (pool) {
      if (!byPool[pool]) {
        byPool[pool] = {
          count: 0,
          succeeded: 0,
          failed: 0,
          rateLimited: 0,
          totalTokens: 0,
          cacheReadTokens: 0,
          durationSum: 0,
          durationCount: 0,
        };
      }
      byPool[pool].count += 1;
      if (ok) byPool[pool].succeeded += 1;
      if (isFail) byPool[pool].failed += 1;
      if (isRate) byPool[pool].rateLimited += 1;
      byPool[pool].totalTokens += tokens;
      byPool[pool].cacheReadTokens += cacheRead;
      if (typeof ev.durationMs === 'number' && ev.durationMs > 0) {
        byPool[pool].durationSum += ev.durationMs;
        byPool[pool].durationCount += 1;
      }
    }

    if (ev.role) {
      if (!byRole[ev.role]) {
        byRole[ev.role] = { count: 0, succeeded: 0, failed: 0, totalTokens: 0 };
      }
      byRole[ev.role].count += 1;
      if (ok) byRole[ev.role].succeeded += 1;
      if (isFail) byRole[ev.role].failed += 1;
      byRole[ev.role].totalTokens += tokens;
    }

    if (Array.isArray(ev.skillsUsed)) {
      for (const s of ev.skillsUsed) {
        if (!s) continue;
        skillsMap[s] = (skillsMap[s] || 0) + 1;
      }
    }
  }

  for (const p of Object.values(byPool)) {
    p.avgDurationMs = p.durationCount > 0 ? Math.round(p.durationSum / p.durationCount) : 0;
    delete p.durationSum;
    delete p.durationCount;
  }

  const byDay = Object.values(byDayMap).sort((a, b) => a.date.localeCompare(b.date));
  const skillsUsed = Object.entries(skillsMap)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);
  const gateBlocks = Object.values(gateMap).sort((a, b) => b.count - a.count);

  const lessons = readJsonSafe(getStateFilePath('lessons.json'), []);
  const briefsSummary = countBriefs(getBriefsDir());

  const settledTotal = succeeded + failed;
  const successRate = settledTotal > 0 ? Math.round((succeeded / settledTotal) * 1000) / 10 : null;
  const cacheHitRate = totalTokens > 0 ? Math.round((totalCacheRead / totalTokens) * 1000) / 10 : null;

  return {
    generatedAt: new Date(now).toISOString(),
    dataDir: resolvePluginDataDir(),
    filterDays: days ? Number(days) : 0,
    overview: {
      totalEvents: events.length,
      dispatches,
      succeeded,
      failed,
      rateLimited,
      successRate,
      gateBlocked,
      stepWarnings,
      totalTokens,
      totalCacheRead,
      cacheHitRate,
      avgDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : 0,
      plansCount: briefsSummary.plans,
      briefsCount: briefsSummary.briefs,
    },
    byPool,
    byRole,
    byDay,
    gateBlocks,
    skillsUsed,
    lessons,
    recentEvents: events.slice(-50).reverse(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const daysArg = process.argv[2] ? Number(process.argv[2]) : 30;
  console.log(JSON.stringify(buildTelemetryReport({ days: daysArg }), null, 2));
}
