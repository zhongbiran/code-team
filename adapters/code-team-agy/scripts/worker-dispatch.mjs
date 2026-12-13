import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateBriefContent } from '../checks/brief-contract.mjs';
import { resolveCliBinary, runNativeCliAgent } from './cli-runner.mjs';
import { getStateFilePath, loadDefaultTeamConfig, loadTeamConfig } from './data-paths.mjs';
import {
  getPoolHealth,
  isQuotaOrRateLimitError,
  markPoolExhausted,
} from './pool-health.mjs';
import { appendEvent } from './record-event.mjs';

function loadCooldownState() {
  const file = getStateFilePath('cooldown.json');
  if (!fs.existsSync(file)) return { packages: {} };
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { packages: {} };
  }
}

function ensureWorktree(repoDir, planId, pkgId) {
  const safePlan = String(planId || 'adhoc').replace(/[^a-zA-Z0-9._-]/g, '-');
  const safePkg = String(pkgId || 'pkg').replace(/[^a-zA-Z0-9._-]/g, '-');
  const wtRoot = path.join(repoDir, '.worktrees');
  const wtPath = path.join(wtRoot, `${safePlan}-${safePkg}`);
  const branch = `wt/${safePlan}-${safePkg}`;

  fs.mkdirSync(wtRoot, { recursive: true });
  if (fs.existsSync(wtPath)) {
    return { worktreePath: wtPath, branch, reused: true };
  }

  try {
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-B', branch, wtPath, 'HEAD'], {
      stdio: 'pipe',
    });
    return { worktreePath: wtPath, branch, reused: false };
  } catch (err) {
    throw new Error(`创建 git worktree 失败: ${err.stderr?.toString() || err.message}`);
  }
}

function resolveFallbackModel(role, fallbackPoolId, team) {
  const defaultTeam = loadDefaultTeamConfig();
  const fbPool = team.pools?.[fallbackPoolId] || defaultTeam.pools?.gemini_pro;
  const defRole = defaultTeam.roles?.[role] || defaultTeam.roles?.worker;
  if (defRole && fbPool?.models?.includes(defRole.model)) {
    return defRole.model;
  }
  return fbPool?.models?.[0] || 'gemini-4-hydrogen-medium';
}

export function decideBackend({ role = 'worker', team = loadTeamConfig() } = {}) {
  const roleCfg = team.roles?.[role] || team.roles?.worker;
  const pool = roleCfg?.pool || 'gemini_pro';
  const model = roleCfg?.model || 'gemini-4-hydrogen-medium';
  const poolDef = team.pools?.[pool];
  const poolLabel = poolDef?.label || pool;
  const subagentTier = roleCfg?.subagentTier || 'flash';

  if (pool === 'gemini_pro' || poolDef?.builtin) {
    return {
      backend: 'antigravity-native',
      pool: 'gemini_pro',
      model,
      subagentTier,
      fallbackTriggered: false,
      reason: `按 UI 配置路由至 ${poolLabel} (${model})`,
    };
  }

  // Third-party native CLI pool: check health; auto-fallback to keep loop running
  const fallbackPool = poolDef?.fallbackPool || 'gemini_pro';
  const health = getPoolHealth(pool);

  if (health.exhausted) {
    const fallbackModel = resolveFallbackModel(role, fallbackPool, team);
    const fbLabel = team.pools?.[fallbackPool]?.label || fallbackPool;
    const fallbackReason = `${poolLabel} 额度耗尽/限流熔断中（剩余 ${health.remainSeconds ?? '?'}s），自动切回 ${fbLabel} 保持 Loop 不中断`;
    return {
      backend: fallbackPool === 'gemini_pro' ? 'antigravity-native' : `cli:${team.pools?.[fallbackPool]?.cliAdapter || 'mcode'}`,
      pool: fallbackPool,
      model: fallbackModel,
      subagentTier,
      fallbackTriggered: true,
      originalPool: pool,
      originalModel: model,
      fallbackReason,
      reason: fallbackReason,
    };
  }

  const cliAdapter = poolDef?.cliAdapter || 'mcode';
  const cliBin = resolveCliBinary(cliAdapter, poolDef?.cliBin || '');
  return {
    backend: `cli:${cliAdapter}`,
    cliAdapter,
    cliBin,
    advisorModel: poolDef?.advisorModel || '',
    effort: poolDef?.effort || '',
    extraArgs: poolDef?.extraArgs || '',
    pool,
    model,
    fallbackPool,
    cooldownSeconds: Number(poolDef?.cooldownSeconds) || 600,
    subagentTier,
    fallbackTriggered: false,
    reason: `按 UI 配置路由至第三方原生 CLI ${poolLabel} (${cliAdapter} / ${model}${poolDef?.advisorModel ? ` + advisor:${poolDef.advisorModel}` : ''})`,
  };
}

export function handlePoolRuntimeFailure({
  pool,
  role = 'worker',
  statusCode = 429,
  errorMessage = 'quota exceeded',
  team = loadTeamConfig(),
} = {}) {
  const poolDef = team.pools?.[pool];
  if (!pool || pool === 'gemini_pro' || poolDef?.builtin) {
    return { ok: false, tripped: false, reason: '内置 Gemini 池不触发第三方切回' };
  }
  if (!isQuotaOrRateLimitError(statusCode, errorMessage)) {
    return { ok: false, tripped: false, reason: '非额度/限流错误，不触发池熔断' };
  }
  const marked = markPoolExhausted(pool, {
    reason: errorMessage,
    statusCode,
    cooldownSeconds: Number(poolDef?.cooldownSeconds) || 600,
    fallbackPool: poolDef?.fallbackPool || 'gemini_pro',
    role,
  });
  const fallbackRoute = decideBackend({ role, team });
  return {
    ok: true,
    tripped: true,
    health: marked.health,
    fallbackRoute,
  };
}

export function dispatchWorker(opts) {
  const team = loadTeamConfig();
  const limits = team.limits || {};
  const cooldown = loadCooldownState();
  const role = opts.role || 'worker';
  const planId = opts.plan || 'adhoc';
  const pkgId = opts.pkg || 'pkg-1';
  const pkgKey = `${planId}:${pkgId}`;
  const skillsUsed = Array.isArray(opts.skills) ? opts.skills : [];

  // 1. Validate brief if provided (Gate 1 & sha256 integrity)
  let promptText = opts.prompt || '';
  let briefOwnership = [];
  if (opts.brief) {
    if (!fs.existsSync(opts.brief)) {
      return { ok: false, error: `brief 文件不存在: ${opts.brief}` };
    }
    const briefBody = fs.readFileSync(opts.brief, 'utf8');
    const check = validateBriefContent(briefBody, path.basename(opts.brief));
    if (!check.ok) {
      return { ok: false, gateBlocked: true, errors: check.errors };
    }
    briefOwnership = check.ownership || [];
    const metaPath = opts.brief.replace(/\.md$/, '.meta.json');
    if (fs.existsSync(metaPath)) {
      const briefMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (briefMeta.sha256 && briefMeta.sha256 !== check.sha256) {
        return {
          ok: false,
          gateBlocked: true,
          errors: ['brief sha256 与签名元数据不匹配（疑似被主会话篡改），拒绝派工'],
        };
      }
    }
    promptText = [
      `请严格按照以下已签名的 Overmind Brief 执行（只改白名单内文件，同一错误连续 3 次未收敛立即停工上报）：`,
      '',
      briefBody,
    ].join('\n');
  }

  if (!promptText.trim()) {
    return { ok: false, error: '必须提供 --brief <path> 或 --prompt "<text>"' };
  }

  // 2. Enforce retry cooldown guard
  const prevPkg = cooldown.packages?.[pkgKey];
  const cooldownMs = (limits.retryCooldownSeconds || 120) * 1000;
  if (prevPkg && prevPkg.failedAt && Date.now() - prevPkg.failedAt < cooldownMs && !opts.retryAck) {
    const remainSec = Math.ceil((cooldownMs - (Date.now() - prevPkg.failedAt)) / 1000);
    return {
      ok: false,
      gateBlocked: true,
      errors: [
        `冷却期拦截：包 ${pkgKey} 在 ${remainSec}s 冷却期内禁止同规模重派。请先降并发、运行 git status 核查落盘深度，并在续派说明补齐已落盘进度后传 --retry-ack。`,
      ],
    };
  }

  // 3. Resolve role pool & model strictly from active config (default Gemini or UI override)
  const route = decideBackend({ role, team });

  // 4. Optional isolated worktree preparation
  let worktreeInfo = null;
  if (opts.worktree && role === 'worker') {
    if (!opts.repo) {
      return { ok: false, error: '使用 --worktree 时必须指定 --repo <git仓库路径>' };
    }
    if (!opts.dryRun) {
      worktreeInfo = ensureWorktree(opts.repo, planId, pkgId);
    } else {
      worktreeInfo = {
        worktreePath: path.join(opts.repo, '.worktrees', `${planId}-${pkgId}`),
        branch: `wt/${planId}-${pkgId}`,
        dryRun: true,
      };
    }
  }

  const decisionPayload = {
    ok: true,
    dryRun: Boolean(opts.dryRun),
    action: route.backend === 'antigravity-native' ? 'delegate_to_antigravity_native' : 'delegate_to_external_pool',
    role,
    planId,
    pkgId,
    route,
    pool: route.pool,
    recommendedModel: route.model,
    subagentTier: route.subagentTier,
    fallbackTriggered: Boolean(route.fallbackTriggered),
    worktree: worktreeInfo,
    reason: route.reason,
    limits: {
      maxSteps: limits.workerMaxSteps || 100,
      softContextTokens: limits.workerSoftContextTokens || 180000,
      hardContextTokens: limits.workerHardContextTokens || 512000,
    },
    ownership: briefOwnership,
    promptText,
    skillsUsed,
  };

  if (!opts.dryRun) {
    appendEvent({
      kind: route.fallbackTriggered
        ? 'dispatch.fallback_routed'
        : route.backend.startsWith('cli:')
          ? 'dispatch.routed_cli'
          : 'dispatch.routed_native',
      role,
      planId,
      pkgId,
      pool: route.pool,
      backend: route.backend,
      model: route.model,
      status: route.fallbackTriggered ? 'warning' : 'routed',
      worktree: worktreeInfo?.worktreePath || null,
      skillsUsed,
      reason: route.reason,
    });
  }

  return decisionPayload;
}

export async function dispatchAndExecute(opts) {
  const decision = dispatchWorker(opts);
  if (!decision.ok || decision.dryRun) {
    return decision;
  }
  if (!String(decision.route?.backend || '').startsWith('cli:')) {
    return decision;
  }
  const workDir = decision.worktree?.worktreePath || opts.cwd || opts.repo || process.cwd();
  const runRes = await runNativeCliAgent({
    role: decision.role,
    pool: decision.route.pool,
    model: decision.route.model,
    cliAdapter: decision.route.cliAdapter,
    cliBin: decision.route.cliBin,
    advisorModel: decision.route.advisorModel,
    effort: decision.route.effort,
    extraArgs: decision.route.extraArgs,
    prompt: decision.promptText,
    cwd: workDir,
    planId: decision.planId,
    pkgId: decision.pkgId,
    skillsUsed: decision.skillsUsed || [],
    maxSteps: opts.maxSteps ? Number(opts.maxSteps) : undefined,
    timeoutSeconds: opts.timeoutSeconds ? Number(opts.timeoutSeconds) : 600,
    onQuotaFailure: (info) => handlePoolRuntimeFailure(info),
  });
  return {
    ...decision,
    executed: true,
    ok: runRes.ok,
    fallbackRequired: Boolean(runRes.fallbackRequired),
    fallbackRoute: runRes.fallbackRoute || null,
    execution: runRes,
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const k = token.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[k] = next;
        i++;
      } else {
        out[k] = true;
      }
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const skills = args.skills
    ? String(args.skills)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const opts = {
    role: args.role || 'worker',
    plan: args.plan,
    pkg: args.pkg,
    repo: args.repo,
    cwd: args.cwd,
    brief: args.brief,
    prompt: args.prompt,
    worktree: Boolean(args.worktree),
    retryAck: Boolean(args.retryAck),
    dryRun: Boolean(args.dryRun),
    maxSteps: args.maxSteps ? Number(args.maxSteps) : undefined,
    skills,
  };
  const res = args.execute ? await dispatchAndExecute(opts) : dispatchWorker(opts);
  const { promptText: _omitPrompt, ...printable } = res;
  console.log(JSON.stringify(printable, null, 2));
  process.exit(res.ok ? 0 : 1);
}
