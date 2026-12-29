import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

function createDocument(view = {}) {
  const attributes = new Map()
  const listeners = new Map()
  const head = { children: [], appendChild(child) { this.children.push(child); child.parent = this; return child } }
  const document = {
    head,
    hidden: Boolean(view.hidden),
    visibilityState: view.hidden ? 'hidden' : 'visible',
    documentElement: {
      setAttribute: (name, value) => { attributes.set(name, String(value)) },
      removeAttribute: (name) => { attributes.delete(name) },
      getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
    },
    createElement: (tag) => ({
      tag,
      id: '',
      textContent: '',
      removed: false,
      remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter((item) => item !== this) },
    }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
    },
    querySelector(selector) {
      const found = view.bySelector?.[selector]
      if (Array.isArray(found)) return found[0] ?? null
      return found ?? null
    },
    querySelectorAll(selector) {
      const found = view.bySelector?.[selector]
      if (found === undefined || found === null) return []
      return Array.isArray(found) ? found : [found]
    },
  }
  return { document, attributes, head, listeners }
}

function loadClient(documentStub = createDocument(), windowExtras = {}) {
  let registration
  const intervals = []
  const window = {
    __ModuleLoader__: {
      load(def) { registration = def },
    },
    setInterval(fn, ms) { const handle = { fn, ms, cleared: false }; intervals.push(handle); return handle },
    clearInterval(handle) { if (handle) handle.cleared = true },
    ...windowExtras,
  }
  const context = { window, document: documentStub.document, console }
  vm.runInNewContext(source, context)
  assert.equal(registration.id, 'dsh-silky')
  const React = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
    useState(value) { return [typeof value === 'function' ? value() : value, () => {}] },
    useCallback(fn) { return fn },
  }
  const requireStub = (name) => {
    if (name === 'react') return React
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return { Switch: (props) => ({ type: 'Switch', props }) }
    throw new Error(`unexpected client require: ${name}`)
  }
  const mod = registration.factory(requireStub)
  return { mod, documentStub, intervals }
}

function specificity(selector) {
  const withoutNot = selector.replace(/:not\(([^)]+)\)/g, ' $1 ')
  const attrs = (withoutNot.match(/\[[^\]]+\]/g) ?? []).length
  const types = (withoutNot.replace(/\[[^\]]+\]/g, ' ').match(/(^|\s)html(\s|$)/g) ?? []).length
  return [attrs, types]
}

function compareSpec(a, b) {
  return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]
}

function rulesOf(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  return [...stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1].split(',').map((item) => item.trim()).filter(Boolean),
    body: match[2].trim(),
  }))
}

function viewStub({ flow = true, following = true, motion = false, history = 'idle', rows = 20 } = {}) {
  const row = { length: rows }
  const flowEl = { querySelectorAll: () => Array.from({ length: rows }, () => row) }
  const bySelector = {}
  if (flow) bySelector['[data-chat-flow]'] = flowEl
  if (following) bySelector['[data-chat-following-tail]'] = {}
  if (motion) bySelector['[data-chat-motion]'] = {}
  if (history !== null) bySelector['[data-chat-history]'] = { getAttribute: () => history }
  // MOTION_SELECTOR is a specific string; map it dynamically via contains check below.
  const doc = createDocument()
  doc.document.querySelector = (sel) => {
    if (sel === '[data-chat-flow]') return flow ? flowEl : null
    if (sel === '[data-chat-following-tail]') return following ? {} : null
    if (sel === '[data-chat-history]') return history === null ? null : { getAttribute: () => history }
    if (sel.includes('data-chat-motion')) return motion ? {} : null
    return bySelector[sel] ?? null
  }
  doc.document.querySelectorAll = (sel) => {
    if (sel === '[data-chat-flow]') return flow ? [flowEl] : []
    return []
  }
  flowEl.querySelectorAll = () => Array.from({ length: rows }, () => row)
  return doc
}

function goodState(extra = {}) {
  return {
    present: true, rows: 20, followingTail: true, motion: false, historyEdge: true, historyBusy: false,
    enabled: true, running: false, historyIdle: true, pendingSubmissions: false, documentHidden: false,
    events: 2000, ...extra,
  }
}

function goodTiming(extra = {}) {
  return { now: 1000000, lastAttemptAt: 0, lastErrorAt: 0, lastInteractionAt: 0, ...extra }
}

function fakeSession({ count = 1500, snapshot = {}, afterCount } = {}) {
  let entries = Array.from({ length: count }, (_, i) => ({ type: 'event', event: { seq: i + 1 } }))
  let calls = 0
  const session = {
    bufferOlder() {
      calls++
      if (typeof afterCount === 'number') entries = entries.slice(entries.length - afterCount)
    },
    getSnapshot() {
      return {
        openState: 'open', running: false, loadingOlder: false, historyLoadStatus: 'idle',
        removed: false, awaitingFirstTurn: false, pendingSubmissions: [],
        ...snapshot,
      }
    },
    eventSource: { getSnapshot: () => ({ entries }) },
  }
  return { session, getCalls: () => calls, getLength: () => entries.length }
}

test('client bundle declares module id, exports and inject list', () => {
  const { mod } = loadClient()
  assert.equal(typeof mod.apply, 'function')
  assert.equal(typeof mod.buildCss, 'function')
  assert.equal(typeof mod.trimSessionWindow, 'function')
  assert.equal(typeof mod.sessionQuietForBufferOlder, 'function')
  assert.deepEqual([...mod.inject], ['slots', 'locale', 'configForms'])
  assert.equal(mod.NS, 'dsh-silky')
})

test('package.json is at 0.5.0 and exposes client bundle for Web', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, 'dsh-silky')
  assert.equal(pkg.version, '0.5.0')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.ok(pkg.files.includes('client.js'))
  assert.equal(pkg.dsh.client.platform, 'web')
})

test('source never uses high-risk component wrapping, observers, session retain or private session mutations', () => {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  for (const forbidden of [
    'MutationObserver', 'IntersectionObserver', 'ResizeObserver',
    '.retain(', 'sessions.retain', 'retainedFacets',
    'eventSource.replace', 'events.bufferOlder(', '.baseSeq =', '.hasMore =', '.historyWasPartial =',
    'conversation.chat.node', 'entry.component', 'data-dsh-silky-defer',
    'requestIdleCallback', 'requestAnimationFrame',
  ]) {
    assert.ok(!code.includes(forbidden), `forbidden mechanism in source: ${forbidden}`)
  }
})

test('buildCss skips only non-hidden non-motion rows and remembers real sizes', () => {
  const { mod } = loadClient()
  const rules = rulesOf(mod.buildCss())
  const skip = rules.find((r) => r.body.includes('content-visibility:auto'))
  assert.ok(skip)
  assert.ok(skip.body.includes('contain-intrinsic-size:auto 72px'))
  assert.equal(skip.selectors.length, 2)
  for (const sel of skip.selectors) {
    assert.ok(sel.startsWith(`html[${mod.ROOT_ATTR}="on"] [data-chat-flow]`))
    assert.ok(sel.includes(':not([hidden])'))
    assert.ok(sel.includes(':not([data-chat-motion])'))
  }
  const full = rules.find((r) => r.body === 'content-visibility:visible')
  assert.ok(full)
  for (const sel of full.selectors) {
    assert.ok(sel.includes('[data-chat-motion]'))
    assert.ok(sel.includes(':not([hidden])'))
  }
  // For every skip selector, every motion variant inside it has higher-or-equal specificity override.
  const flowPrefix = `html[${mod.ROOT_ATTR}="on"] [data-chat-flow]`
  const keyVariants = [
    `${flowPrefix} [data-chat-flow-key][data-chat-motion]:not([hidden])`,
    `${flowPrefix} [data-chat-group-key][data-chat-motion]:not([hidden])`,
    `${flowPrefix} [data-chat-flow-key][data-chat-motion] [data-chat-flow-key]:not([hidden])`,
    `${flowPrefix} [data-chat-group-key][data-chat-motion] [data-chat-group-key]:not([hidden])`,
    `${flowPrefix} [data-chat-motion] [data-chat-flow-key]:not([hidden])`,
  ]
  for (const sel of keyVariants) {
    assert.ok(full.selectors.includes(sel), `missing motion override: ${sel}`)
  }
  // Motion rules have higher specificity than the corresponding skip selectors.
  const motionRow = full.selectors.find((s) => s.endsWith('[data-chat-flow-key][data-chat-motion]:not([hidden])'))
  assert.ok(compareSpec(specificity(motionRow), specificity(skip.selectors[0])) >= 0)
})

test('buildCss idle pause only pauses decorative animations and never touches CSS transitions', () => {
  const { mod } = loadClient()
  const css = mod.buildCss()
  assert.ok(!css.includes('transition:none') && !css.includes('transition:none!important'))
  assert.ok(!/\btransition\s*:/.test(css.replace(/\/\*[\s\S]*?\*\//g, '')))
  const rules = rulesOf(css)
  const paused = rules.filter((r) => r.body.includes('animation-play-state:paused'))
  assert.equal(paused.length, 1)
  for (const sel of paused[0].selectors) {
    assert.ok(sel.includes(`[${mod.IDLE_ATTR}="on"]`))
  }
  assert.ok(!css.includes('[data-input-fold]'))
})

test('readViewState reads flow, following-tail, motion and history state from official attributes', () => {
  const { mod } = loadClient()
  assert.equal(mod.readViewState(createDocument().document).present, false)
  const idle = mod.readViewState(viewStub({ history: 'idle' }).document)
  assert.equal(idle.present, true)
  assert.equal(idle.followingTail, true)
  assert.equal(idle.motion, false)
  assert.equal(idle.historyBusy, false)

  const loading = mod.readViewState(viewStub({ history: 'loading' }).document)
  assert.equal(loading.historyBusy, true)
  const pending = mod.readViewState(viewStub({ history: 'pendingConsumption' }).document)
  assert.equal(pending.historyBusy, true)
  const err = mod.readViewState(viewStub({ history: 'error' }).document)
  assert.equal(err.historyBusy, true)

  const folding = mod.readViewState(viewStub({ motion: true }).document)
  assert.equal(folding.motion, true)
  const notFollowing = mod.readViewState(viewStub({ following: false }).document)
  assert.equal(notFollowing.followingTail, false)
})

test('shouldTrim allows trim only in a fully idle, settled, tail-following state above threshold', () => {
  const { mod } = loadClient()
  assert.equal(mod.shouldTrim(goodState(), goodTiming()), true)
  assert.equal(mod.shouldTrim(goodState({ running: true }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ running: undefined }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ historyIdle: false }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ pendingSubmissions: true }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ documentHidden: true }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ motion: true }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ historyBusy: true }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ followingTail: false }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ present: false }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ enabled: false }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ events: mod.TRIM_MIN_EVENTS - 1 }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ events: mod.TRIM_MIN_EVENTS }), goodTiming()), true)
})

test('shouldTrim respects user inactivity window, cooldown and error backoff', () => {
  const { mod } = loadClient()
  const now = 1000000
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastInteractionAt: now - mod.QUIET_INTERACTION_MS + 100 })), false)
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastInteractionAt: now - mod.QUIET_INTERACTION_MS })), true)
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastAttemptAt: now - mod.TRIM_COOLDOWN_MS + 100 })), false)
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastAttemptAt: now - mod.TRIM_COOLDOWN_MS })), true)
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastErrorAt: now - mod.ERROR_BACKOFF_MS + 100 })), false)
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastErrorAt: now - mod.ERROR_BACKOFF_MS })), true)
})

test('shouldTrim fallback without event count requires history edge and row threshold', () => {
  const { mod } = loadClient()
  const base = goodState({ events: undefined, rows: mod.TRIM_MIN_ROWS + 10 })
  assert.equal(mod.shouldTrim(base, goodTiming()), true)
  assert.equal(mod.shouldTrim({ ...base, historyEdge: false }, goodTiming()), false)
  assert.equal(mod.shouldTrim({ ...base, rows: mod.TRIM_MIN_ROWS - 1 }, goodTiming()), false)
})

test('sessionQuietForBufferOlder uses public snapshot fields and blocks running or non-idle history', () => {
  const { mod } = loadClient()
  assert.equal(mod.sessionQuietForBufferOlder(fakeSession().session).ok, true)
  for (const bad of [
    { running: true },
    { openState: 'cold' },
    { openState: 'opening' },
    { loadingOlder: true },
    { historyLoadStatus: 'loading' },
    { historyLoadStatus: 'pendingConsumption' },
    { historyLoadStatus: 'error' },
    { removed: true },
    { awaitingFirstTurn: true },
    { pendingSubmissions: [{ id: 'p1' }] },
  ]) {
    const { session } = fakeSession({ snapshot: bad })
    assert.equal(mod.sessionQuietForBufferOlder(session).ok, false, JSON.stringify(bad))
  }
  assert.equal(mod.sessionQuietForBufferOlder(null).ok, false)
  assert.equal(mod.sessionQuietForBufferOlder({}).ok, false)
})

test('trimSessionWindow calls only official bufferOlder() and never writes session internals or eventSource.replace', () => {
  const { mod } = loadClient()
  let bufferCalls = 0
  let replaceCalls = 0
  let entries = Array.from({ length: 1500 }, (_, i) => ({ type: 'event', event: { seq: i + 1 } }))
  const session = {
    bufferOlder() {
      bufferCalls++
      // Simulate official behaviour trimming to an official tail page (400 entries) via internal closure only.
      entries = entries.slice(entries.length - 400)
    },
    getSnapshot() { return { openState: 'open', running: false, loadingOlder: false, historyLoadStatus: 'idle' } },
    eventSource: {
      getSnapshot: () => ({ entries }),
      replace: () => { replaceCalls++ },
    },
  }
  for (const key of ['baseSeq', 'hasMore', 'historyWasPartial', 'events', 'notifier']) {
    Object.defineProperty(session, key, {
      configurable: false,
      get: () => undefined,
      set: () => { throw new Error(`private field write forbidden: ${key}`) },
    })
  }
  const res = mod.trimSessionWindow(session)
  assert.equal(bufferCalls, 1)
  assert.equal(replaceCalls, 0)
  assert.equal(res.ok, true)
  assert.equal(res.reason, 'trimmed')
  assert.equal(res.trimmed, 1100)

  // Noop case: official method decides not to cut (small tail already).
  const small = fakeSession({ count: 400 }).session
  const noopRes = mod.trimSessionWindow(small)
  assert.equal(noopRes.ok, false)
  assert.equal(noopRes.reason, 'noop')

  // Error case: never throws out, returns reason 'error'.
  const errRes = mod.trimSessionWindow({ bufferOlder() { throw new Error('boom') } })
  assert.equal(errRes.ok, false)
  assert.equal(errRes.reason, 'error')
})

function makeSynced(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    set(next) { value = next; for (const fn of [...listeners]) fn() },
  }
}

test('apply mounts CSS and root switch, pauses only decorative animations while hidden, and cleans everything up on dispose', () => {
  const docStub = createDocument()
  const { mod, intervals } = loadClient(docStub)
  const cleanups = []
  const ctx = {
    effect(fn) { const c = fn(); if (typeof c === 'function') cleanups.push(c) },
    locale: { register: () => () => {} },
    configForms: { get: () => ({ set: async () => true }) },
    slots: { inject(_n, f) { f() }, register() { return () => {} } },
    get: () => undefined,
  }
  mod.apply(ctx, undefined)
  assert.equal(docStub.head.children.length, 1)
  assert.equal(docStub.head.children[0].id, mod.STYLE_ID)
  assert.equal(docStub.attributes.get(mod.ROOT_ATTR), 'on')
  assert.equal(docStub.attributes.has(mod.IDLE_ATTR), false)

  // Hide window -> decorative pause attribute on, root still on, check interval still installed.
  docStub.document.hidden = true
  docStub.document.visibilityState = 'hidden'
  docStub.document.dispatch('visibilitychange')
  assert.equal(docStub.attributes.get(mod.IDLE_ATTR), 'on')
  assert.equal(docStub.attributes.get(mod.ROOT_ATTR), 'on')

  docStub.document.hidden = false
  docStub.document.visibilityState = 'visible'
  docStub.document.dispatch('visibilitychange')
  assert.equal(docStub.attributes.has(mod.IDLE_ATTR), false)

  // Dispose runs all effect cleanups.
  for (const c of [...cleanups].reverse()) c()
  assert.equal(docStub.head.children.length, 0)
  assert.equal(docStub.attributes.has(mod.ROOT_ATTR), false)
  assert.equal(docStub.attributes.has(mod.IDLE_ATTR), false)
  assert.ok(intervals.every((i) => i.cleared))
  for (const set of docStub.listeners.values()) assert.equal(set.size, 0)
})

test('idle trim guard calls official bufferOlder only when idle, visible, following tail and quiet', () => {
  // Use real Date.now by stubbing lastInteraction indirectly via document events and real timers' ms.
  const docStub = viewStub({ flow: true, following: true, motion: false, history: 'idle' })
  const fs = fakeSession({ count: 2000, afterCount: 400 })
  const intervals = []
  const { mod } = loadClient(docStub, {
    setInterval(fn, ms) { const h = { fn, ms, cleared: false }; intervals.push(h); return h },
    clearInterval(h) { h.cleared = true },
  })
  let currentSnap = { openState: 'open', running: false, loadingOlder: false, historyLoadStatus: 'idle', pendingSubmissions: [] }
  fs.session.getSnapshot = () => currentSnap
  const ctx = {
    effect(fn) { const c = fn(); return c },
    locale: { register: () => () => {} },
    configForms: { get: () => ({ set: async () => true }) },
    slots: { inject(_n, f) { f() }, register() { return () => {} } },
    get(name) {
      if (name === 'sessions') return { binding: (id) => (id === 's-1' ? { session: fs.session, eventSource: fs.session.eventSource } : undefined) }
      if (name === 'uiSession') return { adapter: { current: { getSnapshot: () => ({ key: 's-1' }) } } }
      return undefined
    },
  }
  // Capture cleanups via a wrapping ctx so we can dispose cleanly.
  const cleanups = []
  ctx.effect = (fn) => { const c = fn(); if (typeof c === 'function') cleanups.push(c) }
  mod.apply(ctx, undefined)
  const guard = intervals.find((i) => i.ms === mod.GUARD_INTERVAL_MS)
  assert.ok(guard, 'guard interval scheduled')

  // 1) Running session -> no trim.
  currentSnap = { ...currentSnap, running: true }
  guard.fn()
  assert.equal(fs.getCalls(), 0)

  // 2) Idle session -> trims once through official method.
  currentSnap = { ...currentSnap, running: false }
  guard.fn()
  assert.equal(fs.getCalls(), 1)
  assert.equal(fs.getLength(), 400)

  // 3) Immediate second tick -> cooldown prevents a second trim.
  guard.fn()
  assert.equal(fs.getCalls(), 1)

  // 4) Hidden document -> never trims.
  docStub.document.hidden = true
  docStub.document.visibilityState = 'hidden'
  guard.fn()
  assert.equal(fs.getCalls(), 1)
  docStub.document.hidden = false
  docStub.document.visibilityState = 'visible'

  // 5) Fresh guard: user interaction (wheel) within quiet window -> no trim even when session is idle.
  const docQuiet = viewStub({ flow: true, following: true, motion: false, history: 'idle' })
  const fsQuiet = fakeSession({ count: 2000 })
  const intervalsQuiet = []
  const loadedQuiet = loadClient(docQuiet, {
    setInterval(fn, ms) { const h = { fn, ms }; intervalsQuiet.push(h); return h },
    clearInterval() {},
  })
  const quietCtx = (sessionObj) => ({
    effect(fn) { return fn() },
    locale: { register: () => () => {} },
    configForms: { get: () => ({ set: async () => true }) },
    slots: { inject(_n, f) { f() }, register() { return () => {} } },
    get(name) {
      if (name === 'sessions') return { binding: () => ({ session: sessionObj, eventSource: sessionObj.eventSource }) }
      if (name === 'uiSession') return { adapter: { current: { getSnapshot: () => ({ key: 's-3' }) } } }
      return undefined
    },
  })
  loadedQuiet.mod.apply(quietCtx(fsQuiet.session), undefined)
  docQuiet.document.dispatch('wheel')
  intervalsQuiet[0].fn()
  assert.equal(fsQuiet.getCalls(), 0, 'recent wheel activity blocks trimming')

  // 6) Fresh guard with below-threshold event count -> no trim.
  const fsSmall = fakeSession({ count: 300 })
  const docSmall = viewStub({ flow: true })
  const intervals2 = []
  const loaded2 = loadClient(docSmall, {
    setInterval(fn, ms) { const h = { fn, ms }; intervals2.push(h); return h },
    clearInterval() {},
  })
  loaded2.mod.apply(quietCtx(fsSmall.session), undefined)
  intervals2[0].fn()
  assert.equal(fsSmall.getLength(), 300)

  for (const c of cleanups.reverse()) c()
})

test('plugins.bundle.config settings component renders exactly the four safe switches and hides in summary view', () => {
  const { mod } = loadClient()
  const registered = []
  const ctx = {
    effect(fn) { const c = fn(); return c },
    locale: { register: () => () => {} },
    configForms: { get: () => ({ set: async () => true }) },
    slots: {
      inject(_n, f) { f() },
      register(options, component) { registered.push({ options, component }); return () => {} },
    },
    get: () => undefined,
  }
  mod.apply(ctx, undefined)
  const bundleSlot = registered.find((r) => r.options.name === 'plugins.bundle.config')
  assert.ok(bundleSlot)
  const hookVal = () => true
  const baseProps = {
    view: 'detail', t: (k) => k,
    useEnabled: hookVal, useAutoTrim: hookVal, useIdlePause: hookVal, usePrewarm: hookVal,
    setEnabled: async () => {}, setAutoTrim: async () => {}, setIdlePause: async () => {}, setPrewarm: async () => {},
  }
  assert.equal(bundleSlot.component({ ...baseProps, view: 'summary' }), null)
  const tree = bundleSlot.component(baseProps)
  const fields = tree.children.filter((c) => c?.props?.['data-field']).map((c) => c.props['data-field'])
  assert.deepEqual(fields, ['enabled', 'autoTrim', 'idlePause', 'prewarm'])
})
