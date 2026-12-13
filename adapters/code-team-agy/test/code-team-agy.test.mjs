import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { checkBriefDirectory, validateBriefContent } from '../checks/brief-contract.mjs';
import { checkCommandIsolation } from '../checks/isolation-guard.mjs';
import { publishBrief } from '../scripts/brief-publish.mjs';
import { buildCliInvocation } from '../scripts/cli-runner.mjs';
import { loadDefaultTeamConfig, loadTeamConfig, resolvePluginDataDir } from '../scripts/data-paths.mjs';
import { handleHookPayload } from '../scripts/dispatch-hook.mjs';
import { runAllChecks } from '../scripts/lessons.mjs';
import { appendEvent, readEvents, summarizeEvents } from '../scripts/record-event.mjs';
import {
  getTeamConfigState,
  resetTeamConfigOverride,
  saveTeamConfigOverride,
} from '../scripts/team-config.mjs';
import { buildTelemetryReport } from '../scripts/telemetry-report.mjs';
import { resetPoolHealth } from '../scripts/pool-health.mjs';
import { decideBackend, dispatchWorker, handlePoolRuntimeFailure } from '../scripts/worker-dispatch.mjs';

function withTempDataDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-team-test-'));
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevCodeTeamDir = process.env.CODE_TEAM_DATA_DIR;
  const prevLegacyDir = process.env.CODE_TEAM_AGY_DATA_DIR;
  process.env.PLUGIN_DATA = dir;
  delete process.env.CODE_TEAM_DATA_DIR;
  delete process.env.CODE_TEAM_AGY_DATA_DIR;
  try {
    return fn(dir);
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    if (prevCodeTeamDir === undefined) delete process.env.CODE_TEAM_DATA_DIR;
    else process.env.CODE_TEAM_DATA_DIR = prevCodeTeamDir;
    if (prevLegacyDir === undefined) delete process.env.CODE_TEAM_AGY_DATA_DIR;
    else process.env.CODE_TEAM_AGY_DATA_DIR = prevLegacyDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Gate 1: rejects brief missing real compile command or using -ChecksOnly', () => {
  const badStatic = `
## 目标
修复协议解析
## 文件归属
- src/proto.rs
## 验收
运行 verify.ps1 -ChecksOnly 退出码 0
`;
  const r1 = validateBriefContent(badStatic, 'bad-static.md');
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some((e) => e.includes('静态检查')));

  const good = `
## 目标
实现二进制帧解析状态机
## 文件归属
- src/proto.rs
- tests/proto_test.rs
## 验收
\`cargo check --all-targets && cargo clippy --all-targets -- -D warnings && cargo test\` 退出码 0
`;
  const r2 = validateBriefContent(good, 'good.md');
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.ownership, ['src/proto.rs', 'tests/proto_test.rs']);
});

test('Gate 2 & sha256: blocks overlapping file ownership and tampered briefs', () => {
  withTempDataDir((tmp) => {
    const srcA = path.join(tmp, 'src-a.md');
    const srcB = path.join(tmp, 'src-b.md');
    fs.writeFileSync(
      srcA,
      `## 目标\nA\n## 文件归属\n- src/shared.rs\n## 验收\n\`cargo test\` 退出码 0\n`,
      'utf8'
    );
    fs.writeFileSync(
      srcB,
      `## 目标\nB\n## 文件归属\n- src/shared.rs\n## 验收\n\`cargo test\` 退出码 0\n`,
      'utf8'
    );

    const pubA = publishBrief({ sourcePath: srcA, planId: 'plan-1', pkgId: 'pkg-a', skills: ['rust-hardware-protocol'] });
    assert.equal(pubA.ok, true);

    const pubB = publishBrief({ sourcePath: srcB, planId: 'plan-1', pkgId: 'pkg-b' });
    assert.equal(pubB.ok, false);
    assert.ok(pubB.errors.some((e) => e.includes('文件归属冲突')));

    fs.appendFileSync(pubA.briefPath, '\n# sneaky edit by main session\n', 'utf8');
    const dirCheck = checkBriefDirectory(path.dirname(pubA.briefPath));
    assert.equal(dirCheck.ok, false);
    assert.ok(dirCheck.errors.some((e) => e.includes('sha256')));

    const hookDecision = handleHookPayload({
      hookEventName: 'PreToolUse',
      toolCall: {
        name: 'invoke_subagent',
        args: { Prompt: `请执行 ${pubA.briefPath}` },
      },
    });
    assert.equal(hookDecision.decision, 'deny');
    assert.match(hookDecision.reason, /sha256/);
  });
});

test('Gate 4: isolation-guard and PreToolUse hook block production DB / destructive commands', () => {
  const res = checkCommandIsolation('pytest tests/ --dsn postgresql://prod.example.com/app');
  assert.equal(res.ok, false);

  const hookRes = handleHookPayload({
    hookEventName: 'PreToolUse',
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'redis-cli FLUSHALL' },
    },
  });
  assert.equal(hookRes.decision, 'deny');
  assert.match(hookRes.reason, /隔离红线/);

  const safeRes = handleHookPayload({
    hookEventName: 'PreToolUse',
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'cargo test --offline' },
    },
  });
  assert.equal(safeRes.decision, 'allow');
});

test('Default config only ships Gemini pool and UI override supports custom pools & role models', () => {
  withTempDataDir(() => {
    const def = loadDefaultTeamConfig();
    assert.deepEqual(Object.keys(def.pools), ['gemini_pro']);
    for (const roleCfg of Object.values(def.roles)) {
      assert.equal(roleCfg.pool, 'gemini_pro');
    }

    // Cannot delete built-in gemini_pro pool
    const badDelete = saveTeamConfigOverride({
      pools: { custom_pool: { label: 'Custom', models: ['m1'] } },
      roles: { worker: { pool: 'custom_pool', model: 'm1' } },
    });
    assert.equal(badDelete.ok, false);
    assert.ok(badDelete.errors.some((e) => e.includes('gemini_pro')));

    // coordinator and coder removed (merged into overmind); advisor removed in favor of native CLI --advisor & IDE model
    assert.equal(def.roles.coordinator, undefined);
    assert.equal(def.roles.coder, undefined);
    assert.equal(def.roles.advisor, undefined);
    assert.ok(def.roles.overmind);

    // Rejects custom CLI pool missing cliBin
    const missingBin = saveTeamConfigOverride({
      pools: {
        ...def.pools,
        my_custom: { label: 'Custom CLI', cliAdapter: 'custom', models: ['m1'] },
      },
      roles: Object.fromEntries(
        Object.entries(def.roles).map(([id, r]) => [id, { pool: r.pool, model: r.model }])
      ),
    });
    assert.equal(missingBin.ok, false);
    assert.ok(missingBin.errors.some((e) => e.includes('CLI 可执行命令')));

    // Add MiniMax池 bound to native mcode CLI (no raw API key / URL in Code Team)
    const nextPools = {
      ...def.pools,
      minimax: {
        label: 'MiniMax池',
        cliAdapter: 'mcode',
        cliBin: '',
        advisorModel: 'minimax/MiniMax-m4',
        effort: 'low',
        fallbackPool: 'gemini_pro',
        cooldownSeconds: 600,
        models: ['minimax/MiniMax-M4', 'minimax/MiniMax-M3.1-Flash'],
      },
    };
    const nextRoles = Object.fromEntries(
      Object.entries(def.roles).map(([id, r]) => [id, { pool: r.pool, model: r.model }])
    );
    nextRoles.worker = { pool: 'minimax', model: 'minimax/MiniMax-M3.1-Flash' };
    nextRoles.explore = { pool: 'minimax', model: 'minimax/MiniMax-M3.1-Flash' };

    const saved = saveTeamConfigOverride({ pools: nextPools, roles: nextRoles });
    assert.equal(saved.ok, true);
    assert.equal(saved.hasOverride, true);
    assert.equal(saved.activeConfig.pools.minimax.cliAdapter, 'mcode');
    assert.equal(saved.activeConfig.pools.minimax.advisorModel, 'minimax/MiniMax-m4');
    assert.equal(saved.activeConfig.pools.minimax.effort, 'low');
    assert.equal(saved.activeConfig.pools.minimax.apiKey, undefined);

    const active = loadTeamConfig();
    assert.equal(active.roles.worker.pool, 'minimax');
    assert.equal(active.roles.worker.model, 'minimax/MiniMax-M3.1-Flash');
    assert.equal(def.roles.advisor, undefined);

    const routeWorker = decideBackend({ role: 'worker' });
    assert.equal(routeWorker.backend, 'cli:mcode');
    assert.equal(routeWorker.cliAdapter, 'mcode');
    assert.equal(routeWorker.advisorModel, 'minimax/MiniMax-m4');
    assert.equal(routeWorker.effort, 'low');
    assert.equal(routeWorker.pool, 'minimax');
    assert.equal(routeWorker.model, 'minimax/MiniMax-M3.1-Flash');
    assert.equal(routeWorker.fallbackTriggered, false);

    const inv = buildCliInvocation({
      cliAdapter: 'mcode',
      model: 'MiniMax-M3.1-Flash',
      advisorModel: 'MiniMax-m4',
      effort: 'low',
      prompt: 'do work',
      cwd: '/tmp',
      role: 'worker',
    });
    assert.ok(inv.args.includes('--effort'));
    assert.ok(inv.args.includes('low'));
    assert.ok(inv.args.includes('--mode'));
    assert.ok(inv.args.includes('lightweight'));
    assert.ok(inv.args.includes('--advisor'));
    assert.ok(inv.args.includes('minimax/MiniMax-m4'));

    // Quota exhaustion automatically trips minimax and falls back to gemini_pro so loop never stops
    const fb = handlePoolRuntimeFailure({
      pool: 'minimax',
      role: 'worker',
      statusCode: 429,
      errorMessage: 'insufficient_balance: quota exceeded',
    });
    assert.equal(fb.ok, true);
    assert.equal(fb.tripped, true);
    assert.equal(fb.fallbackRoute.fallbackTriggered, true);
    assert.equal(fb.fallbackRoute.pool, 'gemini_pro');
    assert.equal(fb.fallbackRoute.backend, 'antigravity-native');
    assert.equal(fb.fallbackRoute.model, 'gemini-4-hydrogen-medium');

    // Subsequent dispatches during cooldown also route to gemini_pro seamlessly
    const duringCooldown = decideBackend({ role: 'worker' });
    assert.equal(duringCooldown.fallbackTriggered, true);
    assert.equal(duringCooldown.pool, 'gemini_pro');

    // Manual reset restores routing to minimax
    resetPoolHealth('minimax');
    const afterReset = decideBackend({ role: 'worker' });
    assert.equal(afterReset.fallbackTriggered, false);
    assert.equal(afterReset.pool, 'minimax');

    // Reset restores pure Gemini default
    const reset = resetTeamConfigOverride();
    assert.equal(reset.ok, true);
    assert.equal(reset.hasOverride, false);
    const state = getTeamConfigState();
    assert.deepEqual(Object.keys(state.activeConfig.pools), ['gemini_pro']);
    assert.equal(state.activeConfig.roles.worker.pool, 'gemini_pro');
  });
});

test('CODE_TEAM_DATA_DIR overrides empty PLUGIN_DATA so sidecar reads shared hook telemetry', () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-team-empty-'));
  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-team-shared-'));
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevCodeTeamDir = process.env.CODE_TEAM_DATA_DIR;
  try {
    process.env.PLUGIN_DATA = emptyDir;
    process.env.CODE_TEAM_DATA_DIR = sharedDir;
    assert.equal(resolvePluginDataDir(), path.resolve(sharedDir));

    appendEvent({
      kind: 'native.tool_completed',
      role: 'verify',
      pool: 'gemini_pro',
      model: 'gemini-4-neon-medium',
      status: 'ok',
    });
    const report = buildTelemetryReport({ days: 30 });
    assert.equal(report.overview.totalEvents, 1);
    assert.equal(report.dataDir, path.resolve(sharedDir));
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    if (prevCodeTeamDir === undefined) delete process.env.CODE_TEAM_DATA_DIR;
    else process.env.CODE_TEAM_DATA_DIR = prevCodeTeamDir;
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(sharedDir, { recursive: true, force: true });
  }
});

test('worker-dispatch dry-run & event summary track skillsUsed and Gemini pool', () => {
  withTempDataDir((tmp) => {
    const src = path.join(tmp, 'brief.md');
    fs.writeFileSync(
      src,
      `## 目标\n测试 dry-run\n## 文件归属\n- src/app.ts\n## 验收\n\`npm run build\` 退出码 0\n`,
      'utf8'
    );
    const pub = publishBrief({ sourcePath: src, planId: 'p-dry', pkgId: 'pkg-1', skills: ['frontend-design-and-e2e'] });
    assert.equal(pub.ok, true);

    const dry = dispatchWorker({
      role: 'worker',
      plan: 'p-dry',
      pkg: 'pkg-1',
      repo: tmp,
      brief: pub.briefPath,
      worktree: true,
      dryRun: true,
      skills: ['frontend-design-and-e2e', 'test-driven-development'],
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.route.backend, 'antigravity-native');
    assert.equal(dry.route.pool, 'gemini_pro');
    assert.equal(dry.route.model, 'gemini-4-hydrogen-medium');

    appendEvent({
      kind: 'dispatch.settled',
      pool: 'gemini_pro',
      status: 'succeeded',
      usage: { totalTokens: 12000, cacheReadTokens: 8000 },
      skillsUsed: ['frontend-design-and-e2e', 'test-driven-development'],
    });
    const summary = summarizeEvents();
    assert.equal(summary.byPool.gemini_pro.totalTokens, 12000);
    assert.equal(summary.skillsUsed['frontend-design-and-e2e'], 2);
  });
});

test('lessons.mjs check passes full plugin self-check', () => {
  withTempDataDir(() => {
    const res = runAllChecks();
    assert.equal(res.ok, true, `Expected checks to pass, got errors: ${res.errors.join('; ')}`);
  });
});

test('telemetry-report aggregates pools, gate blocks, skills, and PostToolUse native events', () => {
  withTempDataDir(() => {
    appendEvent({
      kind: 'dispatch.settled',
      role: 'worker',
      pool: 'gemini_pro',
      status: 'succeeded',
      durationMs: 2500,
      usage: { totalTokens: 10000, cacheReadTokens: 6000 },
      skillsUsed: ['contract-first-architect'],
    });
    appendEvent({
      kind: 'gate.blocked',
      gate: 'isolation',
      status: 'denied',
      reason: '禁止连接生产库',
    });
    handleHookPayload({
      hookEventName: 'PostToolUse',
      conversationId: 'conv-1',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'overmind', Model: 'inherit' } },
    });

    const events = readEvents();
    assert.ok(events.some((e) => e.kind === 'native.tool_completed' && e.role === 'overmind'));

    const report = buildTelemetryReport({ days: 30 });
    assert.equal(report.overview.totalEvents, 3);
    assert.equal(report.overview.gateBlocked, 1);
    assert.equal(report.overview.succeeded, 2);
    assert.equal(report.byPool.gemini_pro.totalTokens, 10000);
    assert.equal(report.byPool.antigravity_native.count, 1);
    assert.equal(report.byRole.overmind.count, 1);
    assert.equal(report.gateBlocks[0].gate, 'isolation');
    assert.equal(report.skillsUsed[0].name, 'contract-first-architect');
  });
});
