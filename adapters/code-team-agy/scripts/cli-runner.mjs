import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadTeamConfig } from './data-paths.mjs';
import { isQuotaOrRateLimitError } from './pool-health.mjs';
import { appendEvent } from './record-event.mjs';

const execFileAsync = promisify(execFile);

export const CLI_ADAPTER_PRESETS = {
  mcode: {
    label: 'MiniMax Code (mcode)',
    defaultBin: 'mcode',
    searchPaths: [path.join(os.homedir(), '.minimax-code', 'bin', 'mcode')],
    versionArgs: ['--version'],
  },
  claude: {
    label: 'Claude Code (claude)',
    defaultBin: 'claude',
    searchPaths: [path.join(os.homedir(), '.local', 'bin', 'claude')],
    versionArgs: ['--version'],
  },
  codex: {
    label: 'OpenAI Codex (codex)',
    defaultBin: 'codex',
    searchPaths: [path.join(os.homedir(), '.local', 'bin', 'codex')],
    versionArgs: ['--version'],
  },
  pi: {
    label: 'Pi Coding Agent (pi)',
    defaultBin: 'pi',
    searchPaths: [path.join(os.homedir(), '.local', 'bin', 'pi')],
    versionArgs: ['--version'],
  },
  custom: {
    label: '自定义 CLI 命令',
    defaultBin: '',
    searchPaths: [],
    versionArgs: ['--version'],
  },
};

export function resolveCliBinary(cliAdapter = 'mcode', cliBin = '') {
  const explicit = String(cliBin || '').trim();
  if (explicit) {
    if (explicit.includes('/') || explicit.includes('\\')) {
      const expanded = explicit.startsWith('~/')
        ? path.join(os.homedir(), explicit.slice(2))
        : explicit;
      if (fs.existsSync(expanded)) return expanded;
      return expanded;
    }
    // Check preset searchPaths first if command matches defaultBin
    const preset = CLI_ADAPTER_PRESETS[cliAdapter];
    if (preset?.searchPaths) {
      for (const candidate of preset.searchPaths) {
        if (path.basename(candidate) === explicit && fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
    return explicit;
  }

  const preset = CLI_ADAPTER_PRESETS[cliAdapter] || CLI_ADAPTER_PRESETS.mcode;
  for (const candidate of preset.searchPaths || []) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return preset.defaultBin || cliAdapter;
}

export async function discoverInstalledClis() {
  const keys = Object.keys(CLI_ADAPTER_PRESETS).filter((k) => k !== 'custom');
  const results = await Promise.all(
    keys.map(async (cliAdapter) => {
      const check = await testCliAvailability({ cliAdapter });
      return {
        cliAdapter,
        label: CLI_ADAPTER_PRESETS[cliAdapter].label,
        installed: check.ok,
        bin: check.bin,
        version: check.version || null,
        error: check.ok ? null : check.error,
      };
    })
  );
  const rtkCheck = await testCliAvailability({ cliAdapter: 'custom', cliBin: 'rtk' });
  results.push({
    cliAdapter: 'rtk',
    label: 'RTK (Rust Token Killer · 上下文压缩)',
    installed: rtkCheck.ok,
    bin: rtkCheck.bin,
    version: rtkCheck.version || null,
    error: rtkCheck.ok ? null : '未安装（推荐: brew install rtk 或 github.com/rtk-ai/rtk）',
  });
  return results;
}

export async function testCliAvailability({ cliAdapter = 'mcode', cliBin = '' } = {}) {
  const bin = resolveCliBinary(cliAdapter, cliBin);
  if (!bin) {
    return { ok: false, error: '未指定 CLI 可执行文件' };
  }
  const preset = CLI_ADAPTER_PRESETS[cliAdapter] || CLI_ADAPTER_PRESETS.custom;
  const startedAt = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(bin, preset.versionArgs || ['--version'], {
      timeout: 10000,
    });
    const version = (stdout || stderr || '').trim().split(/\r?\n/)[0] || 'ok';
    return {
      ok: true,
      cliAdapter,
      bin,
      version,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      cliAdapter,
      bin,
      latencyMs: Date.now() - startedAt,
      error: err?.code === 'ENOENT' ? `未找到 CLI 可执行文件: ${bin}` : String(err?.stderr || err?.message || err),
    };
  }
}

function splitExtraArgs(extraArgs) {
  if (Array.isArray(extraArgs)) return extraArgs.map(String).filter(Boolean);
  const raw = String(extraArgs || '').trim();
  if (!raw) return [];
  const matches = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return matches.map((s) => s.replace(/^["']|["']$/g, ''));
}

export function buildCliInvocation({
  cliAdapter = 'mcode',
  cliBin = '',
  model,
  advisorModel = '',
  effort = '',
  prompt,
  cwd,
  role = 'worker',
  maxSteps,
  timeoutSeconds = 600,
  extraArgs = '',
}) {
  const bin = resolveCliBinary(cliAdapter, cliBin);
  const extra = splitExtraArgs(extraArgs);
  const readOnly = role === 'explore' || role === 'verify';

  if (cliAdapter === 'mcode') {
    const args = ['exec', '--cwd', cwd, '--prompt-mode', 'coding', '--output-format', 'json'];
    if (model) {
      const mcodeModel = model.includes('/') ? model : `minimax/${model}`;
      args.push('--model', mcodeModel);
    }
    // Worker/Explore default to lightweight mode & low effort to avoid bloated thinking/tokens
    const resolvedEffort = effort || (role === 'worker' || role === 'explore' ? 'low' : '');
    if (resolvedEffort && !extra.includes('--effort')) {
      args.push('--effort', resolvedEffort);
    }
    if ((role === 'worker' || role === 'explore') && !extra.includes('--mode')) {
      args.push('--mode', 'lightweight');
    }
    // Native mcode --advisor (e.g. minimax/MiniMax-m4 advising MiniMax-M3.1-Flash worker)
    if (advisorModel && role === 'worker' && !extra.includes('--advisor')) {
      const adv = advisorModel.includes('/') ? advisorModel : `minimax/${advisorModel}`;
      args.push('--advisor', adv);
    }
    if (maxSteps) args.push('--max-steps', String(maxSteps));
    if (timeoutSeconds) args.push('--timeout', `${timeoutSeconds}s`);
    args.push('--permission', readOnly ? 'off' : 'smart');
    args.push(...extra);
    args.push(prompt);
    return { bin, args };
  }

  if (cliAdapter === 'claude') {
    const args = ['-p', prompt, '--output-format', 'json'];
    if (model) args.push('--model', model);
    if (maxSteps) args.push('--max-turns', String(maxSteps));
    args.push(...extra);
    return { bin, args };
  }

  if (cliAdapter === 'codex') {
    const args = ['exec', '-C', cwd];
    if (model) args.push('--model', model);
    args.push(...extra);
    args.push(prompt);
    return { bin, args };
  }

  if (cliAdapter === 'pi') {
    const args = [];
    if (model) args.push('--model', model);
    args.push(...extra);
    args.push(prompt);
    return { bin, args };
  }

  // custom: replace {model}, {cwd}, {prompt} in extraArgs, or append prompt
  const args = extra.map((tok) =>
    tok.replaceAll('{model}', model || '').replaceAll('{cwd}', cwd).replaceAll('{prompt}', prompt)
  );
  if (!extra.some((tok) => tok.includes('{prompt}'))) {
    args.push(prompt);
  }
  return { bin, args };
}

function parseCliOutput(rawStdout) {
  const trimmed = String(rawStdout || '').trim();
  if (!trimmed) return { text: '', usage: null };
  try {
    const obj = JSON.parse(trimmed);
    const text =
      obj.result ||
      obj.output ||
      obj.message ||
      obj.content ||
      obj.final_message ||
      (typeof obj === 'string' ? obj : JSON.stringify(obj));
    const u = obj.usage || obj.stats?.usage || null;
    const usage = u
      ? {
          inputTokens: Number(u.input_tokens || u.inputTokens || 0),
          outputTokens: Number(u.output_tokens || u.outputTokens || 0),
          cacheReadTokens: Number(u.cache_read_input_tokens || u.cacheReadTokens || 0),
          totalTokens:
            Number(u.total_tokens || u.totalTokens || 0) ||
            Number(u.input_tokens || u.inputTokens || 0) +
              Number(u.output_tokens || u.outputTokens || 0),
        }
      : null;
    return { text: String(text), usage };
  } catch {
    return { text: trimmed, usage: null };
  }
}

export async function runNativeCliAgent({
  role = 'worker',
  pool = 'minimax',
  model,
  cliAdapter,
  cliBin,
  advisorModel,
  effort,
  extraArgs,
  prompt,
  cwd = process.cwd(),
  planId = 'adhoc',
  pkgId = 'pkg-1',
  skillsUsed = [],
  maxSteps,
  timeoutSeconds = 600,
  onQuotaFailure,
}) {
  const startedAt = Date.now();
  const team = loadTeamConfig();
  const poolDef = team.pools?.[pool];
  const adapter = cliAdapter || poolDef?.cliAdapter || 'mcode';
  const binInput = cliBin || poolDef?.cliBin || '';
  const targetModel = model || poolDef?.models?.[0] || '';
  const stepLimit =
    Number(maxSteps) ||
    (role === 'explore' ? team.limits?.exploreMaxSteps || 20 : team.limits?.workerMaxSteps || 60);

  const { bin, args } = buildCliInvocation({
    cliAdapter: adapter,
    cliBin: binInput,
    model: targetModel,
    advisorModel: advisorModel ?? poolDef?.advisorModel ?? '',
    effort: effort ?? poolDef?.effort ?? '',
    prompt,
    cwd,
    role,
    maxSteps: stepLimit,
    timeoutSeconds,
    extraArgs: extraArgs ?? poolDef?.extraArgs ?? '',
  });

  return await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawn(bin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      const durationMs = Date.now() - startedAt;
      appendEvent({
        kind: 'dispatch.settled',
        role,
        planId,
        pkgId,
        pool,
        backend: `cli:${adapter}`,
        model: targetModel,
        status: 'timeout',
        durationMs,
        skillsUsed,
        reason: `原生 CLI (${adapter}) 执行超时 (${timeoutSeconds}s)`,
      });
      resolve({
        ok: false,
        fallbackRequired: true,
        error: `原生 CLI (${adapter}) 执行超时 (${timeoutSeconds}s)`,
        durationMs,
        stdout: stdout.slice(-4000),
        stderr: stderr.slice(-2000),
      });
    }, timeoutSeconds * 1000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      const msg = err.code === 'ENOENT' ? `未找到原生 CLI: ${bin}` : String(err.message || err);
      appendEvent({
        kind: 'dispatch.settled',
        role,
        planId,
        pkgId,
        pool,
        backend: `cli:${adapter}`,
        model: targetModel,
        status: 'failed',
        durationMs,
        skillsUsed,
        reason: msg,
      });
      resolve({
        ok: false,
        fallbackRequired: true,
        error: msg,
        durationMs,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      const combinedErr = `${stderr}\n${stdout}`.trim();

      if (code === 0) {
        const parsed = parseCliOutput(stdout);
        appendEvent({
          kind: 'dispatch.settled',
          role,
          planId,
          pkgId,
          pool,
          backend: `cli:${adapter}`,
          model: targetModel,
          status: 'succeeded',
          durationMs,
          usage: parsed.usage || undefined,
          skillsUsed,
          note: `cli=${adapter}, exit=0`,
        });
        resolve({
          ok: true,
          pool,
          model: targetModel,
          backend: `cli:${adapter}`,
          cliAdapter: adapter,
          cliBin: bin,
          role,
          durationMs,
          usage: parsed.usage,
          output: parsed.text,
        });
        return;
      }

      const quotaHit = isQuotaOrRateLimitError(0, combinedErr);
      let fallbackResult = null;
      if (quotaHit && typeof onQuotaFailure === 'function') {
        fallbackResult = onQuotaFailure({
          pool,
          role,
          statusCode: 429,
          errorMessage: combinedErr.slice(0, 300),
        });
      }
      appendEvent({
        kind: 'dispatch.settled',
        role,
        planId,
        pkgId,
        pool,
        backend: `cli:${adapter}`,
        model: targetModel,
        status: quotaHit ? 'rate_limited' : 'failed',
        durationMs,
        skillsUsed,
        reason: `CLI (${adapter}) exit=${code}: ${combinedErr.slice(0, 220)}`,
      });
      resolve({
        ok: false,
        fallbackRequired: quotaHit,
        fallbackRoute: fallbackResult?.fallbackRoute || null,
        exitCode: code,
        error: `CLI (${adapter}) exit=${code}: ${combinedErr.slice(0, 400)}`,
        durationMs,
        stdout: stdout.slice(-4000),
        stderr: stderr.slice(-2000),
      });
    });
  });
}
