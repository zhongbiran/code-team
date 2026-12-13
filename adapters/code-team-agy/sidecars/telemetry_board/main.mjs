import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp } from 'sidecar_sdk';
import { discoverInstalledClis, testCliAvailability } from '../../scripts/cli-runner.mjs';
import { getDefaultPluginDataDir, loadTeamConfig } from '../../scripts/data-paths.mjs';
import { resetPoolHealth } from '../../scripts/pool-health.mjs';
import {
  getTeamConfigState,
  resetTeamConfigOverride,
  saveTeamConfigOverride,
} from '../../scripts/team-config.mjs';
import { buildTelemetryReport } from '../../scripts/telemetry-report.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function hasNonEmptyEvents(dir) {
  if (!dir) return false;
  const eventsPath = join(dir, 'events.jsonl');
  return existsSync(eventsPath) && statSync(eventsPath).size > 0;
}

function ensureSharedDataDir() {
  if (process.env.CODE_TEAM_DATA_DIR || process.env.CODE_TEAM_AGY_DATA_DIR) return;
  const pluginData = process.env.PLUGIN_DATA;
  if (hasNonEmptyEvents(pluginData)) return;

  const fallbackDir = getDefaultPluginDataDir();
  if (hasNonEmptyEvents(fallbackDir) || existsSync(join(fallbackDir, 'team-config.json')) || existsSync(fallbackDir)) {
    process.env.CODE_TEAM_DATA_DIR = fallbackDir;
  }
}

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

app.api(
  '/api/telemetry',
  (data) => {
    ensureSharedDataDir();
    const days = data?.days !== undefined ? Number(data.days) : 30;
    return buildTelemetryReport({ days: Number.isNaN(days) ? 30 : days });
  },
  'GET'
);

app.api(
  '/api/config',
  () => {
    ensureSharedDataDir();
    return getTeamConfigState();
  },
  'GET'
);

app.api(
  '/api/config',
  (data) => {
    ensureSharedDataDir();
    return saveTeamConfigOverride(data);
  },
  'POST'
);

app.api(
  '/api/config/reset',
  () => {
    ensureSharedDataDir();
    return resetTeamConfigOverride();
  },
  'POST'
);

app.api(
  '/api/cli/discover',
  async () => {
    const clis = await discoverInstalledClis();
    return { ok: true, clis };
  },
  'GET'
);

app.api(
  '/api/pool/test',
  async (data) => {
    ensureSharedDataDir();
    const poolId = typeof data?.poolId === 'string' ? data.poolId.trim() : '';
    const active = loadTeamConfig();
    const stored = poolId ? active.pools?.[poolId] : null;
    const cliAdapter = data?.cliAdapter || stored?.cliAdapter || 'mcode';
    const cliBin = (typeof data?.cliBin === 'string' && data.cliBin.trim()) || stored?.cliBin || '';
    return await testCliAvailability({ cliAdapter, cliBin });
  },
  'POST'
);

app.api(
  '/api/pool/health/reset',
  (data) => {
    ensureSharedDataDir();
    const poolId = typeof data?.poolId === 'string' ? data.poolId.trim() : '';
    return resetPoolHealth(poolId || null);
  },
  'POST'
);

app.run();
