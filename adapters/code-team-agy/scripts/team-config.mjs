import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  getTeamConfigOverridePath,
  loadDefaultTeamConfig,
  loadTeamConfig,
  mergeTeamConfig,
} from './data-paths.mjs';
import { getAllPoolHealth } from './pool-health.mjs';

const POOL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const VALID_CLI_ADAPTERS = new Set(['mcode', 'claude', 'codex', 'pi', 'custom']);

export function validateTeamConfigInput(input, defaultConfig = loadDefaultTeamConfig()) {
  const errors = [];
  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['配置载荷必须为 JSON 对象'] };
  }

  const rawPools = input.pools;
  if (!rawPools || typeof rawPools !== 'object' || Array.isArray(rawPools)) {
    return { ok: false, errors: ['pools 必须为对象'] };
  }

  const normalizedPools = {};
  for (const [rawId, rawDef] of Object.entries(rawPools)) {
    const poolId = String(rawId || '').trim();
    if (!POOL_ID_RE.test(poolId)) {
      errors.push(`配额池 ID "${poolId}" 非法（仅允许小写字母、数字、下划线和连字符）`);
      continue;
    }
    if (!rawDef || typeof rawDef !== 'object') {
      errors.push(`配额池 "${poolId}" 必须是对象`);
      continue;
    }
    const label = typeof rawDef.label === 'string' && rawDef.label.trim() ? rawDef.label.trim() : poolId;
    const models = Array.isArray(rawDef.models)
      ? [...new Set(rawDef.models.map((m) => String(m || '').trim()).filter(Boolean))]
      : [];
    if (models.length === 0) {
      errors.push(`配额池 "${poolId}" 至少需要包含 1 个模型`);
      continue;
    }

    if (poolId === 'gemini_pro') {
      normalizedPools[poolId] = {
        label,
        builtin: true,
        models,
      };
      continue;
    }

    // Third-party pool binds to a native CLI (no raw API keys or base URLs stored in Code Team)
    const cliAdapter = typeof rawDef.cliAdapter === 'string' ? rawDef.cliAdapter.trim() : 'mcode';
    if (!VALID_CLI_ADAPTERS.has(cliAdapter)) {
      errors.push(`第三方配额池 "${poolId}" 的原生 CLI 类型 "${cliAdapter}" 不受支持`);
      continue;
    }
    const cliBin = typeof rawDef.cliBin === 'string' ? rawDef.cliBin.trim() : '';
    if (cliAdapter === 'custom' && !cliBin) {
      errors.push(`自定义 CLI 配额池 "${poolId}" 必须填写 CLI 可执行命令/路径`);
      continue;
    }
    const advisorModel = typeof rawDef.advisorModel === 'string' ? rawDef.advisorModel.trim() : '';
    const effort = typeof rawDef.effort === 'string' ? rawDef.effort.trim() : '';
    const extraArgs = typeof rawDef.extraArgs === 'string' ? rawDef.extraArgs.trim() : '';
    const fallbackPool =
      typeof rawDef.fallbackPool === 'string' && rawDef.fallbackPool.trim()
        ? rawDef.fallbackPool.trim()
        : 'gemini_pro';
    const cooldownSeconds =
      Number.isFinite(Number(rawDef.cooldownSeconds)) && Number(rawDef.cooldownSeconds) >= 30
        ? Math.round(Number(rawDef.cooldownSeconds))
        : 600;

    normalizedPools[poolId] = {
      label,
      builtin: false,
      cliAdapter,
      cliBin,
      advisorModel,
      effort,
      extraArgs,
      fallbackPool,
      cooldownSeconds,
      models,
    };
  }

  if (!normalizedPools.gemini_pro) {
    errors.push('默认 Gemini 池 (gemini_pro) 不可删除');
  }

  for (const [poolId, pdef] of Object.entries(normalizedPools)) {
    if (poolId === 'gemini_pro') continue;
    if (pdef.fallbackPool === poolId || !normalizedPools[pdef.fallbackPool]) {
      pdef.fallbackPool = 'gemini_pro';
    }
  }

  const rawRoles = input.roles;
  if (!rawRoles || typeof rawRoles !== 'object' || Array.isArray(rawRoles)) {
    return { ok: false, errors: [...errors, 'roles 必须为对象'] };
  }

  const normalizedRoles = {};
  for (const [roleId, defaultRole] of Object.entries(defaultConfig.roles || {})) {
    const candidate = rawRoles[roleId] || { pool: defaultRole.pool, model: defaultRole.model };
    const poolId = typeof candidate.pool === 'string' ? candidate.pool.trim() : '';
    const modelId = typeof candidate.model === 'string' ? candidate.model.trim() : '';
    const pool = normalizedPools[poolId];
    if (!pool) {
      errors.push(`角色 "${roleId}" 引用了不存在的配额池 "${poolId}"`);
      continue;
    }
    if (!pool.models.includes(modelId)) {
      errors.push(`角色 "${roleId}" 指定的模型 "${modelId}" 不在配额池 "${poolId}" 中`);
      continue;
    }
    normalizedRoles[roleId] = { pool: poolId, model: modelId };
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    override: {
      updatedAt: new Date().toISOString(),
      pools: normalizedPools,
      roles: normalizedRoles,
    },
  };
}

export function getTeamConfigState() {
  const defaultConfig = loadDefaultTeamConfig();
  const configPath = getTeamConfigOverridePath();
  const hasOverride = fs.existsSync(configPath);
  const activeConfig = loadTeamConfig();
  return {
    defaultConfig,
    activeConfig,
    poolHealth: getAllPoolHealth(),
    hasOverride,
    configPath,
  };
}

export function saveTeamConfigOverride(input) {
  const defaultConfig = loadDefaultTeamConfig();
  const validated = validateTeamConfigInput(input, defaultConfig);
  if (!validated.ok) {
    return { ok: false, errors: validated.errors };
  }
  const configPath = getTeamConfigOverridePath();
  fs.writeFileSync(configPath, `${JSON.stringify(validated.override, null, 2)}\n`, 'utf8');
  return {
    ok: true,
    hasOverride: true,
    configPath,
    activeConfig: mergeTeamConfig(defaultConfig, validated.override),
    poolHealth: getAllPoolHealth(),
  };
}

export function resetTeamConfigOverride() {
  const configPath = getTeamConfigOverridePath();
  if (fs.existsSync(configPath)) {
    fs.unlinkSync(configPath);
  }
  return {
    ok: true,
    hasOverride: false,
    configPath,
    activeConfig: loadDefaultTeamConfig(),
    poolHealth: getAllPoolHealth(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cmd = process.argv[2] || 'show';
  if (cmd === 'show') {
    const state = getTeamConfigState();
    const summary = {
      hasOverride: state.hasOverride,
      configPath: state.configPath,
      pools: state.activeConfig.pools,
      poolHealth: state.poolHealth,
      roles: Object.fromEntries(
        Object.entries(state.activeConfig.roles || {}).map(([id, r]) => [
          id,
          { label: r.label, pool: r.pool, model: r.model, subagentTier: r.subagentTier || null },
        ])
      ),
    };
    console.log(JSON.stringify(summary, null, 2));
    process.exit(0);
  }
  console.error('仅支持只读命令: team-config.mjs show（角色模型与配额池请通过 Code Team 看板 UI 修改）');
  process.exit(1);
}
