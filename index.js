/** Host half: warms the newest historical conversation shortly after DSH starts, so opening a long session does not wait for a cold log decode. */

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export const name = 'silky';
export const inject = [];

/** Wait a little after startup so the background read never competes with the first paint of the window. */
export const PREWARM_DELAY_MS = 8000;
/** Only the most recent historical session is preloaded; the host keeps a small number of prepared sessions anyway. */
export const PREWARM_LIMIT = 1;

const ANCHORS = [
  process.env.DSH_INSTALL_DIR && join(process.env.DSH_INSTALL_DIR, 'package.json'),
  process.argv[1],
  process.resourcesPath && join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'),
  process.execPath && join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'package.json'),
  join(process.cwd(), 'package.json'), import.meta.url,
].filter(Boolean);
let cachedRequire;

function hostRequire(id) {
  for (const anchor of ANCHORS) {
    try {
      cachedRequire ??= createRequire(anchor);
      return cachedRequire(id);
    } catch { cachedRequire = undefined; }
  }
}

const schemastery = hostRequire('@deepseek-ai/schemastery');
const z = schemastery?.default ?? schemastery;
export const Config = z?.object === undefined ? undefined : z.object({
  enabled: z.boolean().default(true).description('Skip layout/paint for off-screen chat rows').volatile(),
  autoTrim: z.boolean().default(true).description('Idle auto-trim via official session.bufferOlder()').volatile(),
  idlePause: z.boolean().default(true).description('Pause decorative animations in background').volatile(),
  prewarm: z.boolean().default(true).description('Preload newest session after startup').volatile(),
});

const settingFromConfig = (config, field, fallback) => {
  try {
    const value = config?.[field];
    const plain = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
    return typeof plain === typeof fallback ? plain : fallback;
  } catch { return fallback; }
};

/** Picks the newest idle historical sessions that are worth reading in the background. */
export function pickPrewarmTargets(records, limit = PREWARM_LIMIT) {
  const out = [];
  if (!Array.isArray(records) || typeof limit !== 'number' || !(limit > 0)) return out;
  for (const record of records) {
    if (out.length >= limit) break;
    if (record === null || typeof record !== 'object') continue;
    if (record.live === true || record.persisted === false) continue;
    if (record.formatStatus === 'migration-required') continue;
    const header = record.header;
    if (header === null || typeof header !== 'object') continue;
    if (header.origin === 'subagent' || header.origin === 'side') continue;
    if (typeof header.id !== 'string' || header.id === '') continue;
    if (!out.includes(header.id)) out.push(header.id);
  }
  return out;
}

/** Reads one cold session into the shared prepared-session cache, then releases the lease. */
export async function prewarmSessions(query, options, signal = new AbortController().signal) {
  try {
    if (!options.prewarm() || signal.aborted) return;
    const records = await query.listSessions(signal);
    if (signal.aborted) return;
    for (const id of pickPrewarmTargets(records, PREWARM_LIMIT)) {
      if (!options.prewarm() || signal.aborted) return;
      let observation;
      try {
        observation = await query.observeSession(id, { signal, projectionMode: 'none' });
      } finally {
        try { observation?.[Symbol.dispose]?.(); } catch {}
      }
    }
  } catch {
    // Prewarming is best-effort: a failed or aborted read leaves the session cold, exactly as before.
  }
}

export function apply(ctx, config) {
  const setting = (field, fallback) => () => settingFromConfig(config, field, fallback);
  const options = { enabled: setting('enabled', true), prewarm: setting('prewarm', true) };
  ctx.inject(['sessionQuery'], (scope) => {
    const query = scope?.sessionQuery;
    if (query === null || typeof query !== 'object') return;
    if (typeof query.listSessions !== 'function' || typeof query.observeSession !== 'function') return;
    scope.effect(() => {
      const controller = new AbortController();
      const timer = setTimeout(() => { void prewarmSessions(query, options, controller.signal); }, PREWARM_DELAY_MS);
      if (typeof timer.unref === 'function') timer.unref();
      return () => { clearTimeout(timer); controller.abort(); };
    }, 'dsh-silky: prewarm timer');
  });
}
