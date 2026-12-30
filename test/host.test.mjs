import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const host = await import('../index.js')

function record(id, extra = {}) {
  return {
    header: { id, createdAt: 1 },
    live: false,
    persisted: true,
    formatStatus: 'current',
    ...extra,
  }
}

function snap(id, path, extra = {}) {
  return {
    header: { id, createdAt: extra.createdAt ?? 100, origin: extra.origin },
    formatStatus: extra.formatStatus ?? 'current',
    sizeBytes: extra.sizeBytes ?? 4096,
    location: path === null ? undefined : { kind: 'file', path },
    ...extra,
  }
}

function fakeQuery(records, { failList = false, failObserveFor = [] } = {}) {
  const calls = { list: [], observe: [], disposed: [] }
  const query = {
    async listSessions(signal) {
      calls.list.push(signal)
      if (failList) throw new Error('list failed')
      return records
    },
    async observeSession(id, options) {
      calls.observe.push([id, options?.projectionMode, Boolean(options?.signal?.aborted), options?.signal])
      if (failObserveFor.includes(id)) throw new Error(`unreadable ${id}`)
      return {
        [Symbol.dispose]() { calls.disposed.push(`sym:${id}`) },
        dispose() { calls.disposed.push(`fn:${id}`) },
      }
    },
  }
  return { query, calls }
}

test('host module declares the expected plugin identity and exports', async () => {
  assert.equal(host.name, 'silky')
  assert.deepEqual([...host.inject], [])
  assert.equal(typeof host.apply, 'function')
  assert.equal(typeof host.pickPrewarmTargets, 'function')
  assert.equal(typeof host.rankRecentPrewarmIds, 'function')
  assert.equal(typeof host.prewarmSessions, 'function')
  assert.ok(host.PREWARM_DELAY_MS > 0)
  assert.equal(host.PREWARM_LIMIT, 3)
  assert.ok(host.PREWARM_GAP_MS >= 1000)
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
})

test('pickPrewarmTargets filters ineligible records and respects explicit limits', () => {
  const records = [
    null,
    { header: null, live: false, persisted: true },
    record('live-1', { live: true }),
    record('unmaterialized', { persisted: false }),
    record('old-format', { formatStatus: 'migration-required' }),
    record('subagent-1', { header: { id: 'subagent-1', origin: 'subagent' } }),
    record('side-1', { header: { id: 'side-1', origin: 'side' } }),
    record('first', { header: { id: 'first', origin: 'rewind' } }),
    record('second'),
    record('third'),
    record('fourth'),
  ]
  assert.deepEqual(host.pickPrewarmTargets(records), ['first', 'second', 'third'])
  assert.deepEqual(host.pickPrewarmTargets(records, 1), ['first'])
  assert.deepEqual(host.pickPrewarmTargets(records, 2), ['first', 'second'])
  assert.deepEqual(host.pickPrewarmTargets(records, 0), [])
  assert.deepEqual(host.pickPrewarmTargets(null), [])
})

test('pickPrewarmTargets tolerates malformed ids and deduplicates', () => {
  const records = [
    record(''), record(undefined),
    { header: { id: 'dup' }, live: false, persisted: true },
    { header: { id: 'dup' }, live: false, persisted: true },
    record('next'),
  ]
  assert.deepEqual(host.pickPrewarmTargets(records, 3), ['dup', 'next'])
})

test('rankRecentPrewarmIds sorts by real log mtime (not createdAt), skips empty/live/subagent and calls persistence.list({ signal })', async () => {
  // 'old-created' has createdAt=10 (very old) but newest log mtime 5000; 'brand-new' createdAt=9999 but older mtime 1000.
  const records = [
    record('brand-new', { header: { id: 'brand-new', createdAt: 9999 } }),
    record('old-created', { header: { id: 'old-created', createdAt: 10 } }),
    record('mid'),
    record('live-one', { live: true }),
    record('empty-one'),
  ]
  const snapshots = [
    snap('brand-new', '/logs/brand.jsonl', { createdAt: 9999 }),
    snap('old-created', '/logs/old.jsonl', { createdAt: 10 }),
    snap('mid', '/logs/mid.jsonl', { createdAt: 500 }),
    snap('live-one', '/logs/live.jsonl', { createdAt: 50 }),
    snap('empty-one', '/logs/empty.jsonl', { sizeBytes: 120 }),
  ]
  const listArgs = []
  const mtimes = { '/logs/brand.jsonl': 1000, '/logs/old.jsonl': 5000, '/logs/mid.jsonl': 3000 }
  const persistence = {
    async list(arg) { listArgs.push(arg); return snapshots },
  }
  const { query } = fakeQuery(records)
  const ac = new AbortController()
  const ranked = await host.rankRecentPrewarmIds(query, {
    persistence,
    statFile: async (p) => mtimes[p] ?? 0,
  }, ac.signal)
  assert.deepEqual(ranked, ['old-created', 'mid', 'brand-new'])
  assert.deepEqual(listArgs, [{ signal: ac.signal }])
})

test('rankRecentPrewarmIds falls back to listSessions order when persistence unavailable or failing', async () => {
  const records = [record('a'), record('b'), record('c')]
  const { query } = fakeQuery(records)
  assert.deepEqual(await host.rankRecentPrewarmIds(query, {}, new AbortController().signal), ['a', 'b', 'c'])

  const failing = { async list() { throw new Error('persistence backend unavailable') } }
  assert.deepEqual(await host.rankRecentPrewarmIds(query, { persistence: failing }, new AbortController().signal), ['a', 'b', 'c'])
})

test('prewarmSessions warms 3 spaced-out sessions with projectionMode none and releases every lease', async () => {
  const records = [record('a'), record('b'), record('c'), record('d')]
  const { query, calls } = fakeQuery(records)
  const sleeps = []
  await host.prewarmSessions(query, { prewarm: () => true }, new AbortController().signal, {
    gapMs: 2500,
    sleep: async (ms, sig) => { sleeps.push([ms, Boolean(sig?.aborted)]) },
  })
  assert.deepEqual(calls.observe.map((c) => [c[0], c[1], c[2]]), [
    ['a', 'none', false], ['b', 'none', false], ['c', 'none', false],
  ])
  // Symbol.dispose takes precedence and dispose() is never called twice on the same lease.
  assert.deepEqual(calls.disposed, ['sym:a', 'sym:b', 'sym:c'])
  assert.deepEqual(sleeps, [[2500, false], [2500, false]], 'sleeps between items, not after the last')
})

test('prewarmSessions survives one unreadable session and stops early when switch turns off or signal aborts', async () => {
  const { query, calls } = fakeQuery([record('bad'), record('good1'), record('good2')], { failObserveFor: ['bad'] })
  await host.prewarmSessions(query, { prewarm: () => true }, new AbortController().signal, { gapMs: 0 })
  assert.deepEqual(calls.observe.map((c) => c[0]), ['bad', 'good1', 'good2'])

  // Switch flips off after first prewarm -> loop stops.
  let flag = true
  const second = fakeQuery([record('one'), record('two'), record('three')])
  await host.prewarmSessions(second.query, { prewarm: () => flag }, new AbortController().signal, {
    gapMs: 100,
    sleep: async () => { flag = false },
  })
  assert.deepEqual(second.calls.observe.map((c) => c[0]), ['one'])

  // Switch off initially -> zero work.
  const off = fakeQuery([record('newest')])
  await host.prewarmSessions(off.query, { prewarm: () => false })
  assert.deepEqual(off.calls.list.length, 0)
  assert.deepEqual(off.calls.observe, [])

  // Already aborted -> zero work.
  const ac = new AbortController(); ac.abort()
  const aborted = fakeQuery([record('newest')])
  await host.prewarmSessions(aborted.query, { prewarm: () => true }, ac.signal)
  assert.deepEqual(aborted.calls.list, [])
  assert.deepEqual(aborted.calls.observe, [])
})

test('prewarmSessions never throws when query list or persistence stat fails', async () => {
  const { query, calls } = fakeQuery([record('newest')], { failList: true })
  await host.prewarmSessions(query, { prewarm: () => true })
  assert.deepEqual(calls.observe, [])

  const flakyStat = { async list() { return [snap('newest', '/x')] } }
  const q2 = fakeQuery([record('newest')])
  await host.prewarmSessions(q2.query, { prewarm: () => true }, new AbortController().signal, {
    persistence: flakyStat,
    statFile: async () => { throw new Error('EACCES') },
    gapMs: 0,
  })
  assert.equal(q2.calls.observe.length, 1)
})

test('apply schedules delayed prewarm, uses soft sessionPersistence lookup and cancels on dispose', async () => {
  const { query, calls } = fakeQuery([record('newest')])
  const scheduled = []
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  let nextId = 1
  globalThis.setTimeout = (fn, delay) => {
    const entry = { id: nextId++, fn, delay, cleared: false }
    scheduled.push(entry)
    return { entry, unref() {} }
  }
  globalThis.clearTimeout = (handle) => { if (handle?.entry) handle.entry.cleared = true }

  const scopeEffects = []
  const ctx = {
    inject(deps, callback) {
      assert.deepEqual([...deps], ['sessionQuery'])
      callback({
        sessionQuery: query,
        get() { return undefined },
        effect(fn, label) { const c = fn(); assert.ok(label); scopeEffects.push(c); return c },
      })
    },
  }
  try {
    host.apply(ctx, undefined)
    assert.equal(scheduled.length, 1)
    assert.equal(scheduled[0].delay, host.PREWARM_DELAY_MS)
    assert.equal(scheduled[0].cleared, false)

    scheduled[0].fn()
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(calls.observe.map((item) => item[0]), ['newest'])
    assert.deepEqual(calls.disposed, ['sym:newest'])

    // Second setup with dispose before timer fires -> clears timer and aborts controller.
    let abortSignal
    let secondEffect
    host.apply({
      inject(_d, cb) {
        cb({
          sessionQuery: { async listSessions(sig) { abortSignal = sig; return [record('other')] }, async observeSession() { return undefined } },
          effect(fn) { secondEffect = fn() },
        })
      },
    }, undefined)
    secondEffect()
    assert.equal(scheduled[1].cleared, true)
    scopeEffects[0]()
    assert.equal(scheduled[0].cleared, true)
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
})

test('apply tolerates a host without sessionQuery or without scope.get', () => {
  assert.doesNotThrow(() => host.apply({ inject(_d, cb) { cb({}) } }, undefined))
  assert.doesNotThrow(() => host.apply({ inject(_d, cb) { cb({ sessionQuery: {} }) } }, undefined))
  assert.doesNotThrow(() => host.apply({ inject(_d, cb) { cb({ sessionQuery: { listSessions: async () => [], observeSession: async () => null }, effect: (fn) => fn() }) } }, undefined))
})

test('host config exposes only the four safe switches and package is at 0.7.0', async () => {
  const text = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  for (const field of ['enabled', 'autoTrim', 'idlePause', 'prewarm']) {
    assert.ok(text.includes(`  ${field}: z.boolean().default(true)`), `config field: ${field}`)
  }
  assert.ok(!text.includes('lazyMount:'))
  assert.ok(!text.includes('prefetch:'))
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '0.7.0')
  assert.ok(pkg.keywords.includes('long-running'))
  assert.ok(pkg.keywords.includes('session-switch'))
})
