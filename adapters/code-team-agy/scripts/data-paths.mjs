import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolve plugin root strictly from PLUGIN_ROOT or relative to this script.
 * Never guess host directories via "../../".
 */
export function resolvePluginRoot() {
  if (process.env.PLUGIN_ROOT && fs.existsSync(process.env.PLUGIN_ROOT)) {
    return path.resolve(process.env.PLUGIN_ROOT);
  }
  return path.resolve(__dirname, '..');
}

export function getDefaultPluginDataDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin-data', 'code-team-agy');
}

/**
 * Resolve persistent plugin data directory.
 * Explicit CODE_TEAM_DATA_DIR / CODE_TEAM_AGY_DATA_DIR overrides PLUGIN_DATA so the
 * Sidecar can reliably fall back to the shared hook data directory when Antigravity
 * injects an empty sidecar-scoped PLUGIN_DATA.
 */
export function resolvePluginDataDir() {
  const explicit = process.env.CODE_TEAM_DATA_DIR || process.env.CODE_TEAM_AGY_DATA_DIR;
  if (explicit) {
    fs.mkdirSync(explicit, { recursive: true });
    return path.resolve(explicit);
  }
  if (process.env.PLUGIN_DATA) {
    fs.mkdirSync(process.env.PLUGIN_DATA, { recursive: true });
    return path.resolve(process.env.PLUGIN_DATA);
  }
  const fallback = getDefaultPluginDataDir();
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

export function loadDefaultTeamConfig() {
  const root = resolvePluginRoot();
  const configPath = path.join(root, 'config', 'team.json');
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

export function getTeamConfigOverridePath() {
  return path.join(resolvePluginDataDir(), 'team-config.json');
}

export function mergeTeamConfig(baseConfig, override) {
  const merged = structuredClone(baseConfig);
  if (!override || typeof override !== 'object') {
    return merged;
  }

  if (override.pools && typeof override.pools === 'object') {
    const nextPools = {};
    // Always preserve built-in gemini_pro pool first
    const baseGemini = merged.pools?.gemini_pro;
    const overrideGemini = override.pools.gemini_pro;
    if (baseGemini) {
      nextPools.gemini_pro = {
        ...baseGemini,
        label:
          typeof overrideGemini?.label === 'string' && overrideGemini.label.trim()
            ? overrideGemini.label.trim()
            : baseGemini.label,
        builtin: true,
        models:
          Array.isArray(overrideGemini?.models) && overrideGemini.models.length > 0
            ? [...new Set(overrideGemini.models.map((m) => String(m).trim()).filter(Boolean))]
            : [...baseGemini.models],
      };
    }
    for (const [poolId, poolDef] of Object.entries(override.pools)) {
      if (poolId === 'gemini_pro' || !poolDef || typeof poolDef !== 'object') continue;
      const models = Array.isArray(poolDef.models)
        ? [...new Set(poolDef.models.map((m) => String(m).trim()).filter(Boolean))]
        : [];
      if (models.length === 0) continue;
      const validAdapters = ['mcode', 'claude', 'codex', 'pi', 'custom'];
      const cliAdapter = validAdapters.includes(poolDef.cliAdapter) ? poolDef.cliAdapter : 'mcode';
      nextPools[poolId] = {
        label: typeof poolDef.label === 'string' && poolDef.label.trim() ? poolDef.label.trim() : poolId,
        builtin: false,
        cliAdapter,
        cliBin: typeof poolDef.cliBin === 'string' ? poolDef.cliBin.trim() : '',
        advisorModel: typeof poolDef.advisorModel === 'string' ? poolDef.advisorModel.trim() : '',
        effort: typeof poolDef.effort === 'string' ? poolDef.effort.trim() : '',
        extraArgs: typeof poolDef.extraArgs === 'string' ? poolDef.extraArgs.trim() : '',
        fallbackPool:
          typeof poolDef.fallbackPool === 'string' && poolDef.fallbackPool.trim()
            ? poolDef.fallbackPool.trim()
            : 'gemini_pro',
        cooldownSeconds:
          Number.isFinite(Number(poolDef.cooldownSeconds)) && Number(poolDef.cooldownSeconds) >= 30
            ? Math.round(Number(poolDef.cooldownSeconds))
            : 600,
        models,
      };
    }
    merged.pools = nextPools;
  }

  if (override.roles && typeof override.roles === 'object') {
    for (const [roleId, roleDef] of Object.entries(merged.roles || {})) {
      const ov = override.roles[roleId];
      if (!ov || typeof ov !== 'object') continue;
      const poolId = typeof ov.pool === 'string' ? ov.pool.trim() : '';
      const modelId = typeof ov.model === 'string' ? ov.model.trim() : '';
      const pool = merged.pools?.[poolId];
      if (pool && Array.isArray(pool.models) && pool.models.includes(modelId)) {
        roleDef.pool = poolId;
        roleDef.model = modelId;
      }
    }
  }

  return merged;
}

export function loadTeamConfig() {
  const baseConfig = loadDefaultTeamConfig();
  const overridePath = getTeamConfigOverridePath();
  if (!fs.existsSync(overridePath)) {
    return baseConfig;
  }
  try {
    const override = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
    return mergeTeamConfig(baseConfig, override);
  } catch {
    return baseConfig;
  }
}

export function getEventsFilePath() {
  return path.join(resolvePluginDataDir(), 'events.jsonl');
}

export function getBriefsDir() {
  const dir = path.join(resolvePluginDataDir(), 'briefs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getStateFilePath(name) {
  const dir = path.join(resolvePluginDataDir(), 'state');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}
