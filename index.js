/**
 * Host half (0.6.0): prewarms the most recently active cold historical conversations into the official
 * session-query prepared-session LRU cache (capacity 5 by default), so first-open of a recent long chat
 * hits warm decoded memory instead of cold log decoding.
 * - Picks by real log file modification time (`sessionPersistence.list` + cheap non-blocking `stat`), not
 *   session creation time (a long chat created last week and chatted in today still ranks first).
 * - Warms up to 3 sessions (leaving >= 2 LRU slots free for live interactive opens), spaced out in time.
 * - Uses `projectionMode: 'none'` and releases each observation lease immediately; never retains sessions.
 */

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { stat as fsStat } from 'node:fs/promises';

export const name = 'silky';
export const inject = [];

/** Wait after startup so background prewarming never competes with first paint or the first manual session open. */
export const PREWARM_DELAY_MS = 12000;
/** Warm at most 3 cold historical sessions (official prepared cache default capacity is 5, leaving headroom). */
export const PREWARM_LIMIT = 3;
/** Yield IO between warming separate sessions so interactive opens always take priority. */
export const PREWARM_GAP_MS = 2500;
/** Concurrency for background `stat` metadata reads. */
const STAT_BATCH_SIZE = 16;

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
  prewarm: z.boolean().default(true).description('Preload recent active sessions after startup').volatile(),
});

const settingFromConfig = (config, field, fallback) => {
  try {
    const value = config?.[field];
    const plain = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
    return typeof plain === typeof fallback ? plain : fallback;
  } catch { return fallback; }
};

function isEligibleHeader(header, formatStatus) {
  if (header === null || typeof header !== 'object') return false;
  if (formatStatus === 'migration-required') return false;
  if (header.origin === 'subagent' || header.origin === 'side') return false;
  return typeof header.id === 'string' && header.id !== '';
}

/** Picks idle historical session ids from SessionRecord entries (used as fallback and eligibility filter). */
export function pickPrewarmTargets(records, limit = PREWARM_LIMIT) {
  const out = [];
  if (!Array.isArray(records) || typeof limit !== 'number' || !(limit > 0)) return out;
  for (const record of records) {
    if (out.length >= limit) break;
    if (record === null || typeof record !== 'object') continue;
    if (record.live === true || record.persisted === false) continue;
    if (!isEligibleHeader(record.header, record.formatStatus)) continue;
    if (!out.includes(record.header.id)) out.push(record.header.id);
  }
  return out;
}

/** Abortable delay that resolves cleanly (without throwing) on timeout or abort. */
function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted || !(ms > 0)) { resolve(); return; }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { signal?.removeEventListener?.('abort', finish); } catch {}
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (typeof timer.unref === 'function') timer.unref();
    try { signal?.addEventListener?.('abort', finish, { once: true }); } catch {}
  });
}

async function defaultStatMtime(path) {
  try {
    const info = await fsStat(path);
    return Number(info?.mtimeMs) || 0;
  } catch { return 0; }
}

function disposeObservation(observation) {
  if (observation === null || typeof observation !== 'object') return;
  try {
    if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]();
    else if (typeof observation.dispose === 'function') observation.dispose();
  } catch {}
}

/**
 * Ranks eligible non-live historical sessions by real log mtime when `sessionPersistence` metadata and
 * `statFile` are available; falls back to creation-order `listSessions` results otherwise.
 */
export async function rankRecentPrewarmIds(query, deps, signal) {
  const records = await query.listSessions(signal);
  if (signal.aborted) return [];
  const fallback = () => pickPrewarmTargets(records, Number.MAX_SAFE_INTEGER);
  const persistence = deps?.persistence;
  if (!persistence || typeof persistence.list !== 'function') return fallback();
  const statFile = typeof deps?.statFile === 'function' ? deps.statFile : defaultStatMtime;
  try {
    const snapshots = await persistence.list({ signal });
    if (signal.aborted || !Array.isArray(snapshots) || snapshots.length === 0) return fallback();
    const eligibleSet = new Set(fallback());
    const candidates = [];
    for (const item of snapshots) {
      const id = item?.header?.id;
      if (typeof id !== 'string' || !eligibleSet.has(id)) continue;
      if (item?.formatStatus === 'migration-required') continue;
      // Skip near-empty logs when byte size is reported (brand-new empty chats are not worth prewarming).
      if (typeof item.sizeBytes === 'number' && item.sizeBytes <= 512) continue;
      candidates.push({
        id,
        createdAt: Number(item?.header?.createdAt) || 0,
        path: typeof item?.location?.path === 'string' ? item.location.path : null,
      });
    }
    if (candidates.length === 0) return fallback();
    // Stat in bounded batches off the main thread, aborting early when disposed.
    for (let i = 0; i < candidates.length; i += STAT_BATCH_SIZE) {
      if (signal.aborted) return [];
      const batch = candidates.slice(i, i + STAT_BATCH_SIZE);
      const times = await Promise.all(batch.map(async (c) => {
        if (c.path === null) return c.createdAt;
        try {
          const mtime = await statFile(c.path);
          return typeof mtime === 'number' && Number.isFinite(mtime) && mtime > 0 ? mtime : c.createdAt;
        } catch { return c.createdAt; }
      }));
      for (let j = 0; j < batch.length; j++) batch[j].mtime = times[j];
    }
    if (signal.aborted) return [];
    candidates.sort((a, b) => (b.mtime - a.mtime) || (b.createdAt - a.createdAt));
    return candidates.map((c) => c.id);
  } catch {
    return signal.aborted ? [] : fallback();
  }
}

/** Reads cold sessions into the shared prepared-session cache (leases released immediately). */
export async function prewarmSessions(query, options, signal = new AbortController().signal, deps = {}) {
  try {
    if (!options.prewarm() || signal.aborted) return;
    if (!query || typeof query.listSessions !== 'function' || typeof query.observeSession !== 'function') return;
    const limit = typeof deps.limit === 'number' && deps.limit > 0 ? deps.limit : PREWARM_LIMIT;
    const gapMs = typeof deps.gapMs === 'number' && deps.gapMs >= 0 ? deps.gapMs : PREWARM_GAP_MS;
    const sleep = typeof deps.sleep === 'function' ? deps.sleep : abortableSleep;
    const ordered = await rankRecentPrewarmIds(query, deps, signal);
    if (signal.aborted) return;
    const ids = [];
    for (const id of ordered) {
      if (ids.length >= limit) break;
      if (!ids.includes(id)) ids.push(id);
    }
    for (let i = 0; i < ids.length; i++) {
      if (!options.prewarm() || signal.aborted) return;
      const id = ids[i];
      let observation;
      try {
        observation = await query.observeSession(id, { signal, projectionMode: 'none' });
      } catch {
        // A single unreadable historical log should not stop warming the rest.
      } finally {
        disposeObservation(observation);
      }
      if (i < ids.length - 1 && gapMs > 0) await sleep(gapMs, signal);
    }
  } catch {
    // Prewarming is best-effort: a failed or aborted read leaves the session cold, exactly as before.
  }
}

function softGet(scope, key) {
  try {
    if (typeof scope?.get === 'function') {
      const value = scope.get(key);
      if (value !== undefined && value !== null) return value;
    }
  } catch { /* ignore */ }
  try { return scope?.[key]; } catch { return undefined; }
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
      const timer = setTimeout(() => {
        const persistence = softGet(scope, 'sessionPersistence');
        void prewarmSessions(query, options, controller.signal, { persistence });
      }, PREWARM_DELAY_MS);
      if (typeof timer.unref === 'function') timer.unref();
      return () => { clearTimeout(timer); controller.abort(); };
    }, 'dsh-silky: prewarm timer');
  });
}
