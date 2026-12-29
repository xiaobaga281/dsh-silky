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

test('host module declares the expected plugin identity and exports', async () => {
  assert.equal(host.name, 'silky')
  assert.deepEqual([...host.inject], [])
  assert.equal(typeof host.apply, 'function')
  assert.equal(typeof host.pickPrewarmTargets, 'function')
  assert.equal(typeof host.prewarmSessions, 'function')
  assert.ok(host.PREWARM_DELAY_MS > 0)
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
})

test('pickPrewarmTargets picks the newest idle historical session and skips ineligible records', () => {
  const records = [
    null,
    { header: null, live: false, persisted: true },
    record('live-1', { live: true }),
    record('unmaterialized', { persisted: false }),
    record('old-format', { formatStatus: 'migration-required' }),
    record('subagent-1', { header: { id: 'subagent-1', origin: 'subagent' } }),
    record('side-1', { header: { id: 'side-1', origin: 'side' } }),
    record('newest', { header: { id: 'newest', origin: 'rewind' } }),
    record('older'),
  ]
  assert.deepEqual(host.pickPrewarmTargets(records), ['newest'])
  assert.deepEqual(host.pickPrewarmTargets(records, 2), ['newest', 'older'])
  assert.deepEqual(host.pickPrewarmTargets(records, 0), [])
  assert.deepEqual(host.pickPrewarmTargets(null), [])
  assert.deepEqual(host.pickPrewarmTargets([record('only')]), ['only'])
})

test('pickPrewarmTargets tolerates malformed ids and deduplicates', () => {
  const records = [
    record(''),
    record(undefined),
    { header: { id: 'dup' }, live: false, persisted: true },
    { header: { id: 'dup' }, live: false, persisted: true },
    record('next'),
  ]
  assert.deepEqual(host.pickPrewarmTargets(records, 3), ['dup', 'next'])
})

function fakeQuery(records, { failList = false } = {}) {
  const calls = { list: [], observe: [], disposed: [] }
  const query = {
    async listSessions(signal) {
      calls.list.push(Boolean(signal?.aborted))
      if (failList) throw new Error('list failed')
      return records
    },
    async observeSession(id, options) {
      calls.observe.push([id, options?.projectionMode, Boolean(options?.signal?.aborted)])
      return {
        [Symbol.dispose]() { calls.disposed.push(id) },
      }
    },
  }
  return { query, calls }
}

test('prewarmSessions reads the newest session once with projectionMode none and releases the lease', async () => {
  const { query, calls } = fakeQuery([record('newest'), record('older')])
  await host.prewarmSessions(query, { prewarm: () => true })
  assert.deepEqual(calls.list, [false])
  assert.deepEqual(calls.observe, [['newest', 'none', false]])
  assert.deepEqual(calls.disposed, ['newest'])
})

test('prewarmSessions does nothing when the prewarm switch is off or the signal is aborted', async () => {
  const off = fakeQuery([record('newest')])
  await host.prewarmSessions(off.query, { prewarm: () => false })
  assert.deepEqual(off.calls, { list: [], observe: [], disposed: [] })

  const abort = new AbortController()
  abort.abort()
  const aborted = fakeQuery([record('newest')])
  await host.prewarmSessions(aborted.query, { prewarm: () => true }, abort.signal)
  assert.deepEqual(aborted.calls, { list: [], observe: [], disposed: [] })
})

test('prewarmSessions never throws when the query fails', async () => {
  const { query, calls } = fakeQuery([record('newest')], { failList: true })
  await host.prewarmSessions(query, { prewarm: () => true })
  assert.deepEqual(calls.observe, [])
})

test('apply schedules one delayed prewarm and cancels it on dispose', async () => {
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

  let scopeEffect
  const ctx = {
    inject(deps, callback) {
      assert.deepEqual([...deps], ['sessionQuery'])
      callback({ sessionQuery: query, effect(fn, label) { scopeEffect = fn(); assert.ok(label) } })
    },
  }
  try {
    host.apply(ctx, undefined)
    assert.equal(scheduled.length, 1)
    assert.equal(scheduled[0].delay, host.PREWARM_DELAY_MS)
    assert.equal(scheduled[0].cleared, false)

    scheduled[0].fn()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(calls.observe.map((item) => item[0]), ['newest'])
    assert.deepEqual(calls.disposed, ['newest'])

    scopeEffect()
    assert.equal(scheduled[0].cleared, true)
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
})

test('apply tolerates a host without sessionQuery', () => {
  let injected = false
  const ctx = {
    inject(deps, callback) {
      injected = true
      callback({})
    },
  }
  assert.doesNotThrow(() => host.apply(ctx, undefined))
  assert.equal(injected, true)
})

test('host config exposes only the four safe switches and package is at 0.5.0', async () => {
  const text = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  for (const field of ['enabled', 'autoTrim', 'idlePause', 'prewarm']) {
    assert.ok(text.includes(`  ${field}: z.boolean().default(true)`), `config field: ${field}`)
  }
  assert.ok(!text.includes('lazyMount:'), 'lazyMount removed')
  assert.ok(!text.includes('prefetch:'), 'prefetch removed')
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '0.5.0')
  assert.ok(pkg.keywords.includes('long-running'))
  assert.ok(pkg.keywords.includes('session-switch'))
})
