import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

function createDocument() {
  const attributes = new Map()
  const listeners = new Map()
  const queryCalls = []
  const queryAllCalls = []
  const head = {
    children: [],
    appendChild(child) { this.children.push(child); child.parent = this; return child },
  }
  const document = {
    head,
    hidden: false,
    visibilityState: 'visible',
    onQuery: null,
    documentElement: {
      setAttribute: (name, value) => { attributes.set(name, String(value)) },
      removeAttribute: (name) => { attributes.delete(name) },
      getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
    },
    createElement: (tag) => ({
      tag, id: '', textContent: '', removed: false,
      remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter((item) => item !== this) },
    }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    dispatch(type, event = {}) { for (const fn of [...(listeners.get(type) ?? [])]) fn(event) },
    querySelector(selector) {
      queryCalls.push(selector)
      if (typeof document.onQuery === 'function') return document.onQuery(selector)
      return null
    },
    querySelectorAll(selector) {
      queryAllCalls.push(selector)
      return []
    },
  }
  return { document, attributes, head, listeners, queryCalls, queryAllCalls }
}

function loadClient(documentStub = createDocument(), windowExtras = {}, reactExtras = {}) {
  let registration
  const intervals = []
  const timeouts = []
  const rafs = []
  const idles = []
  const clock = { now: 1_000_000 }
  let startTransitionCalls = 0
  const window = {
    __ModuleLoader__: { load(def) { registration = def } },
    setInterval(fn, ms) { const h = { fn, ms, cleared: false }; intervals.push(h); return h },
    clearInterval(h) { if (h) h.cleared = true },
    setTimeout(fn, ms) { const h = { fn, ms, cleared: false }; timeouts.push(h); return h },
    clearTimeout(h) { if (h) h.cleared = true },
    requestAnimationFrame(fn) { const h = { fn, cancelled: false }; rafs.push(h); return h },
    cancelAnimationFrame(h) { if (h) h.cancelled = true },
    requestIdleCallback(fn) { const h = { fn, cancelled: false }; idles.push(h); return h },
    cancelIdleCallback(h) { if (h) h.cancelled = true },
  }
  for (const [key, value] of Object.entries(windowExtras)) window[key] = value
  const DateStub = { now: () => clock.now }
  const context = { window, document: documentStub.document, console, Date: DateStub }
  vm.runInNewContext(source, context)
  assert.equal(registration.id, 'dsh-silky')
  const React = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
    useState(value) { return [typeof value === 'function' ? value() : value, () => {}] },
    useCallback(fn) { return fn },
    startTransition(fn) { startTransitionCalls++; return fn() },
    ...reactExtras,
  }
  const requireStub = (name) => {
    if (name === 'react') return React
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return { Switch: (props) => ({ type: 'Switch', props }) }
    throw new Error(`unexpected client require: ${name}`)
  }
  const mod = registration.factory(requireStub)

  function stepRafs() {
    const batch = rafs.splice(0, rafs.length)
    for (const h of batch) if (!h.cancelled) h.fn(clock.now)
  }
  function flushIdles() {
    const batch = idles.splice(0, idles.length)
    for (const h of batch) if (!h.cancelled) h.fn({ didTimeout: false, timeRemaining: () => 12 })
  }
  function flushTimeouts(msFilter) {
    for (let pass = 0; pass < 20; pass++) {
      const batch = timeouts.filter((h) => !h.cleared && (msFilter === undefined || h.ms === msFilter))
      // Only run each handle once.
      let ran = 0
      for (const h of batch) {
        if (h.fired) continue
        h.fired = true
        h.cleared = true
        h.fn()
        ran++
      }
      if (ran === 0) break
    }
  }
  function runScheduledTrim() {
    stepRafs()
    flushIdles()
    flushTimeouts(32)
  }
  return {
    mod, documentStub, intervals, timeouts, rafs, idles, clock,
    stepRafs, flushIdles, flushTimeouts, runScheduledTrim,
    getStartTransitionCalls: () => startTransitionCalls,
  }
}

// Real CSS specificity calculator supporting :where(), :not(), :is(), attributes, classes, pseudo-classes and pseudo-elements.
function specificity(selector) {
  const sel = selector.trim()
  let result = [0, 0, 0]
  const add = (a, b, c) => { result = [result[0] + a, result[1] + b, result[2] + c] }
  let i = 0
  let buffer = ''
  const flushTypes = () => {
    const token = buffer.replace(/[*\s]/g, '').trim()
    if (token !== '' && /^[a-zA-Z][\w-]*$/.test(token)) add(0, 0, 1)
    else if (/^[^.#:[\s*]+$/.test(buffer.trim()) && buffer.trim() !== '') {
      // Non-type tokens after combinators without space boundaries: ignore bare wildcard.
      const bare = buffer.trim()
      if (/^[a-zA-Z][\w-]*$/.test(bare)) add(0, 0, 1)
    }
    buffer = ''
  }
  while (i < sel.length) {
    const ch = sel[i]
    if (/\s/.test(ch) || ch === '>' || ch === '+' || ch === '~' || ch === ',') { flushTypes(); i++; continue }
    if (ch === '#') { flushTypes(); const m = /^#[\w-]+/.exec(sel.slice(i)); add(1, 0, 0); i += m[0].length; continue }
    if (ch === '.') {
      flushTypes()
      if (sel[i + 1] !== undefined) { add(0, 1, 0); i++; while (i < sel.length && /[\w-]/.test(sel[i])) i++; continue }
    }
    if (ch === '[') {
      flushTypes()
      let depth = 1; i++
      while (i < sel.length && depth > 0) { if (sel[i] === '[') depth++; else if (sel[i] === ']') depth--; i++ }
      add(0, 1, 0); continue
    }
    if (ch === ':') {
      if (sel[i + 1] === ':') { flushTypes(); add(0, 0, 1); i += 2; while (i < sel.length && /[\w-]/.test(sel[i])) i++; continue }
      flushTypes()
      let j = i + 1
      while (j < sel.length && /[\w-]/.test(sel[j])) j++
      const pseudo = sel.slice(i + 1, j).toLowerCase()
      if (sel[j] === '(') {
        let depth = 1, k = j + 1
        while (k < sel.length && depth > 0) {
          if (sel[k] === '(') depth++
          else if (sel[k] === ')') depth--
          k++
        }
        const inner = sel.slice(j + 1, k - 1)
        i = k
        if (pseudo === 'where') { continue }
        if (pseudo === 'not' || pseudo === 'is' || pseudo === 'matches' || pseudo === 'has') {
          // Split top-level commas and take max branch.
          const branches = []
          let depth2 = 0, start = 0
          for (let p = 0; p < inner.length; p++) {
            if (inner[p] === '(' || inner[p] === '[') depth2++
            else if (inner[p] === ')' || inner[p] === ']') depth2--
            else if (inner[p] === ',' && depth2 === 0) { branches.push(inner.slice(start, p)); start = p + 1 }
          }
          branches.push(inner.slice(start))
          let best = [0, 0, 0]
          for (const b of branches) {
            const s = specificity(b)
            if (s[0] > best[0] || (s[0] === best[0] && (s[1] > best[1] || (s[1] === best[1] && s[2] > best[2])))) best = s
          }
          add(...best)
          continue
        }
        add(0, 1, 0); continue
      }
      add(0, 1, 0)
      i = j
      continue
    }
    buffer += ch
    i++
  }
  flushTypes()
  return result
}

function compareSpec(a, b) {
  for (let k = 0; k < 3; k++) { if (a[k] !== b[k]) return a[k] - b[k] }
  return 0
}

function rulesOf(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  return [...stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1].split(',').map((item) => item.trim()).filter(Boolean),
    body: match[2].trim(),
  }))
}

function viewStub({ flow = true, following = true, motion = false, inputFold = false, history = 'idle' } = {}) {
  const doc = createDocument()
  doc.document.onQuery = (sel) => {
    if (sel === '[data-chat-flow]') return flow ? {} : null
    if (sel === '[data-chat-following-tail]') return following ? {} : null
    if (sel === '[data-chat-history]') return history === null ? null : { getAttribute: () => history }
    if (sel.includes('data-input-fold')) return inputFold ? {} : (motion ? {} : null)
    return null
  }
  return doc
}

function goodState(extra = {}) {
  return {
    present: true, followingTail: true, motion: false, historyEdge: true, historyBusy: false,
    enabled: true, running: false, historyIdle: true, pendingSubmissions: false, documentHidden: false,
    retainedConversation: true, events: 900, ...extra,
  }
}

function goodTiming(extra = {}) {
  return { now: 1000000, lastAttemptAt: 0, lastErrorAt: 0, lastInteractionAt: 0, ...extra }
}

function fakeSession({ count = 1500, snapshot = {}, afterCount } = {}) {
  let entries = Array.from({ length: count }, (_, i) => ({ type: 'event', event: { seq: i + 1 } }))
  let calls = 0
  const subs = new Set()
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
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn) },
    eventSource: { getSnapshot: () => ({ entries }) },
  }
  let currentSnap = null
  session.getSnapshot = () => ({ ...sessionSnapshotDefault(), ...snapshot })
  return {
    session,
    getCalls: () => calls,
    getLength: () => entries.length,
    setSnapshot(next) { currentSnap = { ...session.getSnapshot(), ...next }; session.getSnapshot = () => currentSnap },
    setCount(next) { entries = Array.from({ length: next }, (_, i) => ({ type: 'event', event: { seq: i + 1 } })) },
    emitSnapshot() { for (const fn of [...subs]) fn(session.getSnapshot()) },
    getSubscriberCount: () => subs.size,
  }
}
function sessionSnapshotDefault() {
  return { openState: 'open', running: false, loadingOlder: false, historyLoadStatus: 'idle', removed: false, awaitingFirstTurn: false, pendingSubmissions: [] }
}

function stepEntries({ steps = 100, perStep = 10, startSeq = 1 } = {}) {
  const entries = []
  let seq = startSeq
  for (let s = 1; s <= steps; s++) {
    entries.push({ type: 'event', event: { seq: seq++, type: 'step/start', data: { turn: 1, step: s } } })
    for (let k = 1; k < perStep; k++) {
      entries.push({ type: 'event', event: { seq: seq++, type: k === 1 ? 'tool/call' : 'tool/result', data: { turn: 1, step: s } } })
    }
  }
  return entries
}

/** Fake Session with the exact own fields/methods probed by the guarded step-aligned trim fallback. */
function internalsSession({ entries = stepEntries(), officialAfter = null } = {}) {
  let current = entries
  const stats = { officialCalls: 0, consumeCalls: 0, bufferedCalls: [], replaceArgs: [], dirty: 0 }
  const session = {
    baseSeq: current[0]?.event?.seq ?? 0,
    hasMore: false,
    historyWasPartial: false,
    olderRequest: null,
    pendingHistory: null,
    events: {
      bufferOlder(older, firstSeq, hostHasMore) {
        stats.bufferedCalls.push({ older, firstSeq, hostHasMore })
      },
    },
    eventSource: {
      getSnapshot: () => ({ entries: current }),
      replace(next, reset) { stats.replaceArgs.push({ next, reset }); current = next },
    },
    notifier: { markDirty() { stats.dirty++ } },
    consumeOlder() { stats.consumeCalls++ },
    getSnapshot() {
      return {
        openState: 'open', running: true, loadingOlder: false, historyLoadStatus: 'idle',
        removed: false, awaitingFirstTurn: false, pendingSubmissions: [],
      }
    },
    bufferOlder() {
      stats.officialCalls++
      if (typeof officialAfter === 'number') current = current.slice(current.length - officialAfter)
    },
    subscribe() { return () => {} },
  }
  return { session, stats, getEntries: () => current }
}

function makeSynced(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    set(next) { value = next; for (const fn of [...listeners]) fn() },
  }
}

function buildApplyCtx(sessionMap, currentBox, opts = {}) {
  const cleanups = []
  const currentSource = currentBox ?? makeSynced({ key: 's-1' })
  const ctx = {
    effect(fn) { const c = fn(); if (typeof c === 'function') cleanups.push(c); return c },
    locale: { register: () => () => {} },
    configForms: { get: () => ({ set: async () => true }) },
    slots: { inject(_n, f) { f() }, register: () => () => {}, scope: (s) => (s === 'session' ? { current: currentSource } : undefined) },
    get(name) {
      if (name === 'sessions') {
        return {
          retain: () => { throw new Error('must never call sessions.retain') },
          binding: (id) => {
            const entry = sessionMap.get(id)
            return entry ? { session: entry.session, eventSource: entry.session.eventSource } : undefined
          },
          retainInfo: opts.noRetainInfo ? undefined : (id) => ({
            getSnapshot: () => ({ referenceCount: 2, retainedBy: { mainView: 1, recentViews: 1 }, retainedFacets: { conversation: opts.conversationCount ?? 1 } }),
          }),
        }
      }
      if (name === 'uiSession') return { adapter: { current: currentSource } }
      return undefined
    },
  }
  return { ctx, cleanups, currentSource }
}

test('client bundle declares module id, exports and inject list', () => {
  const { mod } = loadClient()
  for (const fn of ['apply', 'buildCss', 'readViewState', 'shouldTrim', 'trimSessionWindow', 'trimActiveSession', 'activeTrimTarget', 'sessionQuietForBufferOlder', 'publishedEventCount', 'readConversationRetention', 'scheduleAtIdle', 'planStepTrim', 'canStepTrim', 'stepTrimSession']) {
    assert.equal(typeof mod[fn], 'function', `export ${fn}`)
  }
  assert.deepEqual([...mod.inject], ['slots', 'locale', 'configForms'])
  assert.equal(mod.NS, 'dsh-silky')
})

test('package.json is at 0.7.0 and exposes client bundle for Web', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, 'dsh-silky')
  assert.equal(pkg.version, '0.7.0')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.ok(pkg.files.includes('client.js'))
  assert.equal(pkg.dsh.client.platform, 'web')
})

test('source avoids wrapping, observers and session retain; step trim is guarded by an explicit capability probe', () => {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  for (const forbidden of [
    'MutationObserver', 'IntersectionObserver', 'ResizeObserver',
    '.retain(', 'sessions.retain(',
    'conversation.chat.node', 'entry.component', 'data-dsh-silky-defer',
    'overflow-anchor',
  ]) {
    assert.ok(!code.includes(forbidden), `forbidden mechanism in source: ${forbidden}`)
  }
  // Guard positive markers that prove the intended mechanisms are used.
  assert.ok(code.includes('React.startTransition'), 'uses React.startTransition')
  assert.ok(code.includes('requestIdleCallback'), 'uses idle callback scheduling')
  assert.ok(code.includes('readConversationRetention'), 'uses read-only retention info')
  assert.ok(code.includes('Object.getOwnPropertyDescriptor(session, key)'), 'probes writable own fields before step trim')
  assert.ok(code.includes('canStepTrim(session)') && code.includes('eventSource.replace(kept, true)'), 'step trim mirrors official buffering only after probe')
  assert.ok(code.includes('data-chat-motion="collapse"') && code.includes('data-chat-motion="reveal"'), 'real motion selector is scoped to actual fold/reveal values')
})

test('buildCss skips top-level rows and expanded-run member rows, leaves capped group scrollers untouched, and overrides win', () => {
  const { mod } = loadClient()
  const css = mod.buildCss()
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  // data-input-fold appears only as a safety exclusion on expanded group rows; no rule styles it directly.
  assert.ok(!/\btransition\s*:/.test(stripped), 'CSS never touches transitions')
  assert.ok(!css.includes('!important'), 'CSS never uses !important')
  const rules = rulesOf(css)
  const skipRules = rules.filter((r) => r.body.includes('content-visibility:auto'))
  assert.equal(skipRules.length, 2, 'one top-level skip rule and one expanded-group inner skip rule')
  const topSkip = skipRules.find((r) => r.selectors.some((s) => s.includes('[data-slot="conversation.chat.flow"]')))
  const innerSkip = skipRules.find((r) => r.selectors.some((s) => s.includes('[data-step-process-content]')))
  assert.ok(topSkip && innerSkip)

  // Two shallow top-level paths: direct children of main column, or direct children of its slot outlet.
  assert.equal(topSkip.selectors.length, 2)
  for (const skipSel of topSkip.selectors) {
    assert.ok(skipSel.startsWith(`html[${mod.ROOT_ATTR}="on"] :where(`))
    assert.ok(skipSel.includes('> '))
    assert.ok(skipSel.includes('[data-chat-flow]:not([data-chat-flow] [data-chat-flow])'))
    assert.ok(skipSel.includes(':not([hidden])'))
    assert.ok(skipSel.includes(':not([data-chat-motion])'))
    assert.ok(skipSel.includes(':not([data-chat-empty])'))
    assert.ok(!skipSel.includes('data-chat-group-key'))
    assert.ok(skipSel.split(':where([data-chat-flow-key]')[0].trim().endsWith('>'))
  }
  assert.equal(specificity(topSkip.selectors[0])[0], specificity(topSkip.selectors[1])[0], 'both top skip paths share (0,1,x) specificity')

  // One inner selector, using only expanded/uncapped groups and direct member rows.
  assert.equal(innerSkip.selectors.length, 1)
  const innerSel = innerSkip.selectors[0]
  assert.ok(innerSel.startsWith(`html[${mod.ROOT_ATTR}="on"] :where(`))
  assert.ok(innerSel.includes('[data-group-expanded-mode]'))
  assert.ok(innerSel.includes(':not([data-chat-motion])'))
  assert.ok(innerSel.includes(':not([hidden])'))
  assert.ok(innerSel.includes(':not([data-input-fold] *)'))
  assert.ok(innerSel.includes('> :where([data-chat-flow-key]'))
  assert.ok(innerSel.includes(':not([data-chat-motion])'))
  assert.ok(!innerSel.includes('[data-step-process-body] [data-chat-flow-key]'), 'never descendants of capped inner scroller')
  assert.ok(innerSkip.body.includes(`auto ${mod.INNER_ROW_ESTIMATE_PX}px`))

  const fullRules = rules.filter((r) => r.body === 'content-visibility:visible')
  assert.equal(fullRules.length, 2)
  const topFull = fullRules.find((r) => r.selectors.some((s) => s.includes('[data-slot="conversation.chat.flow"]')))
  const innerFull = fullRules.find((r) => r.selectors.some((s) => s.includes('[data-step-process-content]')))
  assert.ok(topFull && innerFull)
  assert.equal(topFull.selectors.length, 4)
  assert.equal(innerFull.selectors.length, 2)
  assert.ok(topFull.selectors.some((s) => s.endsWith('[data-chat-flow-key][data-chat-motion]:not([hidden])')))
  const allSkips = [...topSkip.selectors, ...innerSkip.selectors]
  for (const sel of [...topFull.selectors, ...innerFull.selectors]) {
    assert.ok(sel.includes(':not([hidden])'))
    for (const skipSel of allSkips) {
      assert.ok(compareSpec(specificity(sel), specificity(skipSel)) > 0, `override (${specificity(sel)}) must beat skip (${specificity(skipSel)}): ${sel}`)
    }
  }
})

test('idle pause CSS pauses verified looping animations including pseudo-elements without !important or transition changes', () => {
  const { mod } = loadClient()
  const rules = rulesOf(mod.buildCss())
  const paused = rules.filter((r) => r.body.includes('animation-play-state:paused'))
  assert.equal(paused.length, 1)
  assert.equal(paused[0].body, 'animation-play-state:paused')
  const sels = paused[0].selectors
  for (const sel of sels) assert.ok(sel.includes(`[${mod.IDLE_ATTR}="on"]`))
  assert.ok(sels.some((s) => s.endsWith('[aria-busy="true"]::before')))
  assert.ok(sels.some((s) => s.includes('[data-shimmer]')))
  assert.ok(sels.some((s) => s.includes('[class*="spinner"]')))
})

test('readViewState probes official attributes in O(1) and never calls querySelectorAll', () => {
  const { mod } = loadClient()
  const empty = mod.readViewState(createDocument().document)
  assert.equal(empty.present, false)

  const idleDoc = viewStub({ history: 'idle' })
  const idle = mod.readViewState(idleDoc.document)
  assert.equal(idle.present, true)
  assert.equal(idle.followingTail, true)
  assert.equal(idle.motion, false)
  assert.equal(idle.historyBusy, false)
  assert.equal(idleDoc.queryAllCalls.length, 0, 'must never call querySelectorAll')
  assert.ok(idleDoc.queryCalls.length <= 4, 'at most 4 early-exit queries')

  assert.equal(mod.readViewState(viewStub({ history: 'loading' }).document).historyBusy, true)
  assert.equal(mod.readViewState(viewStub({ history: 'pendingConsumption' }).document).historyBusy, true)
  assert.equal(mod.readViewState(viewStub({ history: 'error' }).document).historyBusy, true)
  assert.equal(mod.readViewState(viewStub({ motion: true }).document).motion, true)
  assert.equal(mod.readViewState(viewStub({ inputFold: true }).document).motion, true, 'input fold batch counts as motion')
  assert.equal(mod.readViewState(viewStub({ following: false }).document).followingTail, false)
})

test('shouldTrim allows running, respects motion/retention/following/pending/history and adaptive quiet gates', () => {
  const { mod } = loadClient()
  assert.equal(mod.shouldTrim(goodState(), goodTiming()), true)
  assert.equal(mod.shouldTrim(goodState({ running: true }), goodTiming()), true, 'running session may trim')
  assert.equal(mod.shouldTrim(goodState({ running: undefined }), goodTiming()), true, 'running flag is not a gate')
  for (const bad of [
    { historyIdle: false }, { pendingSubmissions: true },
    { documentHidden: true }, { motion: true }, { historyBusy: true }, { followingTail: false },
    { present: false }, { enabled: false }, { retainedConversation: false },
    { events: mod.TRIM_MIN_EVENTS - 1 },
  ]) {
    assert.equal(mod.shouldTrim(goodState(bad), goodTiming()), false, JSON.stringify(bad))
  }
  assert.equal(mod.shouldTrim(goodState({ events: mod.TRIM_MIN_EVENTS }), goodTiming()), true)

  const now = 1000000
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastInteractionAt: now - mod.QUIET_INTERACTION_MS + 1 })), false)
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastInteractionAt: now - mod.QUIET_INTERACTION_MS })), true)
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastAttemptAt: now - mod.TRIM_COOLDOWN_MS + 1 })), false)
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastAttemptAt: now - mod.TRIM_COOLDOWN_MS })), true)
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastErrorAt: now - mod.ERROR_BACKOFF_MS + 1 })), false)
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastErrorAt: now - mod.ERROR_BACKOFF_MS })), true)

  // Very large windows use a shorter quiet window so repeated clicking cannot starve trimming forever.
  const urgent = goodState({ events: mod.TRIM_URGENT_EVENTS, running: true })
  assert.equal(mod.shouldTrim(urgent, goodTiming({ now, lastInteractionAt: now - mod.TRIM_URGENT_QUIET_MS + 1 })), false)
  assert.equal(mod.shouldTrim(urgent, goodTiming({ now, lastInteractionAt: now - mod.TRIM_URGENT_QUIET_MS })), true)
  // A non-urgent window still needs the normal 4s quiet time.
  assert.equal(mod.shouldTrim(goodState(), goodTiming({ now, lastInteractionAt: now - mod.TRIM_URGENT_QUIET_MS })), false)

  // Explicit fallback row-count mode (pure function only; runtime never scans DOM for rows).
  assert.equal(mod.shouldTrim(goodState({ events: undefined, rows: mod.TRIM_MIN_ROWS + 1, historyEdge: true }), goodTiming()), true)
  assert.equal(mod.shouldTrim(goodState({ events: undefined, rows: mod.TRIM_MIN_ROWS + 1, historyEdge: false }), goodTiming()), false)
  assert.equal(mod.shouldTrim(goodState({ events: -1, rows: undefined }), goodTiming()), false)
})

test('sessionQuietForBufferOlder checks public snapshot fields, allows running, and honors retention/motion context', () => {
  const { mod } = loadClient()
  assert.equal(mod.sessionQuietForBufferOlder(fakeSession().session).ok, true)
  const running = mod.sessionQuietForBufferOlder(fakeSession({ snapshot: { running: true } }).session)
  assert.equal(running.ok, true, 'running session is eligible')
  assert.equal(running.running, true)
  for (const bad of [
    { openState: 'cold' }, { openState: 'loading' }, { loadingOlder: true },
    { historyLoadStatus: 'loading' }, { historyLoadStatus: 'pendingConsumption' }, { historyLoadStatus: 'error' },
    { removed: true }, { awaitingFirstTurn: true }, { pendingSubmissions: [{ id: 'p1' }] },
  ]) {
    assert.equal(mod.sessionQuietForBufferOlder(fakeSession({ snapshot: bad }).session).ok, false, JSON.stringify(bad))
  }
  const okSession = fakeSession().session
  assert.equal(mod.sessionQuietForBufferOlder(okSession, { retainedConversation: false }).ok, false)
  assert.equal(mod.sessionQuietForBufferOlder(okSession, { motion: true }).ok, false)
  assert.equal(mod.sessionQuietForBufferOlder(okSession, { followingTail: false }).ok, false)
  assert.equal(mod.sessionQuietForBufferOlder(null).ok, false)
  assert.equal(mod.sessionQuietForBufferOlder({}).ok, false)
})

test('readConversationRetention reads official sessions.retainInfo(id).getSnapshot() without retaining', () => {
  const { mod } = loadClient()
  const makeCtx = (info, withMethod = true) => ({
    get(name) {
      if (name !== 'sessions') return undefined
      return {
        retain() { throw new Error('forbidden') },
        retainInfo: withMethod ? (id) => (id === 's-1' ? { getSnapshot: () => info } : undefined) : undefined,
      }
    },
  })
  assert.equal(mod.readConversationRetention(makeCtx({ referenceCount: 3, retainedFacets: { conversation: 1 } }), 's-1'), true)
  assert.equal(mod.readConversationRetention(makeCtx({ referenceCount: 3, retainedFacets: { conversation: 2 } }), 's-1'), true)
  assert.equal(mod.readConversationRetention(makeCtx({ referenceCount: 2, retainedFacets: { recentViews: 1 } }), 's-1'), false)
  assert.equal(mod.readConversationRetention(makeCtx({ referenceCount: 1 }), 's-1'), false)
  assert.equal(mod.readConversationRetention(makeCtx({ referenceCount: 1 }), 'other'), undefined)
  assert.equal(mod.readConversationRetention(makeCtx(undefined, false), 's-1'), undefined)
})

test('trimSessionWindow uses official bufferOlder first and never writes private fields when it already suffices or fallback is unavailable', () => {
  const { mod } = loadClient()
  let bufferCalls = 0, replaceCalls = 0
  let entries = Array.from({ length: 1500 }, (_, i) => ({ type: 'event', event: { seq: i + 1 } }))
  const session = {
    bufferOlder() { bufferCalls++; entries = entries.slice(entries.length - 400) },
    getSnapshot: () => ({ openState: 'open', running: false, loadingOlder: false, historyLoadStatus: 'idle' }),
    eventSource: { getSnapshot: () => ({ entries }), replace: () => { replaceCalls++ } },
  }
  for (const key of ['baseSeq', 'hasMore', 'historyWasPartial', 'events', 'notifier']) {
    Object.defineProperty(session, key, {
      configurable: false, get: () => undefined,
      set: () => { throw new Error(`private field write forbidden: ${key}`) },
    })
  }
  const res = mod.trimSessionWindow(session)
  assert.equal(bufferCalls, 1)
  assert.equal(replaceCalls, 0)
  assert.equal(res.ok, true)
  assert.equal(res.reason, 'trimmed')
  assert.equal(res.mode, 'official')
  assert.equal(res.trimmed, 1100)

  const noop = mod.trimSessionWindow(fakeSession({ count: 400 }).session)
  assert.equal(noop.ok, false)
  assert.equal(noop.reason, 'noop')

  const err = mod.trimSessionWindow({ bufferOlder() { throw new Error('boom') } })
  assert.equal(err.ok, false)
  assert.equal(err.reason, 'error')
})

test('planStepTrim picks the latest step/turn boundary keeping recent events and steps, and refuses unsafe cuts', () => {
  const { mod } = loadClient()
  const entries = stepEntries({ steps: 10, perStep: 10 }) // 100 entries, a step/start every 10 entries
  const planned = mod.planStepTrim(entries, { keepEvents: 25, keepSteps: 2, minCutEvents: 10, minCutRatio: 0.2 })
  assert.equal(planned.start, 70)
  assert.equal(planned.before, 100)
  assert.equal(planned.after, 30)
  assert.equal(planned.reason, 'ok')

  const minSteps = mod.planStepTrim(entries, { keepEvents: 5, keepSteps: 2, minCutEvents: 10, minCutRatio: 0.2 })
  assert.equal(minSteps.start, 80)
  assert.equal(minSteps.before, 100)
  assert.equal(minSteps.after, 20)
  assert.equal(minSteps.reason, 'ok')

  const tooLittle = mod.planStepTrim(entries, { keepEvents: 80, keepSteps: 2 })
  assert.equal(tooLittle.start, 0)
  assert.equal(tooLittle.reason, 'too-little')
  assert.ok(mod.TRIM_MIN_CUT_EVENTS >= 200)

  const noBoundary = mod.planStepTrim(Array.from({ length: 300 }, (_, i) => ({ type: 'event', event: { seq: i + 1, type: 'tool/result' } })))
  assert.equal(noBoundary.reason, 'no-boundary')

  const transient = stepEntries({ steps: 4, perStep: 10 })
  transient[0] = { type: 'assistant-stream' }
  const badPrefix = mod.planStepTrim(transient, { keepEvents: 15, keepSteps: 2, minCutEvents: 10, minCutRatio: 0.1 })
  assert.equal(badPrefix.start, 0)
  assert.equal(badPrefix.reason, 'transient-prefix')

  const badBoundary = stepEntries({ steps: 4, perStep: 10 })
  delete badBoundary[20].event.seq
  assert.equal(mod.planStepTrim(badBoundary, { keepEvents: 15, keepSteps: 2, minCutEvents: 10, minCutRatio: 0.1 }).reason, 'bad-boundary')

  assert.equal(mod.planStepTrim(null).reason, 'too-small')
  assert.equal(mod.planStepTrim([{ type: 'event', event: { seq: 1 } }]).reason, 'too-small')
})

test('step trim releases a single mega Turn at a step boundary during running, mirroring official buffering safely', () => {
  const { mod } = loadClient()
  const fb = internalsSession({ entries: stepEntries({ steps: 100, perStep: 10 }) })
  assert.equal(mod.canStepTrim(fb.session), true, 'running session with compatible own fields is probe-safe')

  const res = mod.trimSessionWindow(fb.session)
  assert.equal(fb.stats.officialCalls, 1, 'official bufferOlder is always tried first')
  assert.equal(res.ok, true)
  assert.equal(res.reason, 'trimmed')
  assert.equal(res.mode, 'step')
  assert.equal(res.before, 1000)
  assert.equal(res.after, 280)
  assert.equal(res.trimmed, 720)

  assert.equal(fb.stats.bufferedCalls.length, 1)
  assert.equal(fb.stats.bufferedCalls[0].older.length, 720)
  assert.equal(fb.stats.bufferedCalls[0].older[0].event.seq, 1)
  assert.equal(fb.stats.bufferedCalls[0].older.at(-1).event.seq, 720)
  assert.equal(fb.stats.bufferedCalls[0].firstSeq, 721)
  assert.equal(fb.stats.bufferedCalls[0].hostHasMore, false)
  assert.equal(fb.session.baseSeq, 721)
  assert.equal(fb.session.hasMore, true)
  assert.equal(fb.session.historyWasPartial, true)
  assert.equal(fb.stats.replaceArgs.length, 1)
  assert.equal(fb.stats.replaceArgs[0].next.length, 280)
  assert.equal(fb.stats.replaceArgs[0].next[0].event.seq, 721)
  assert.equal(fb.stats.replaceArgs[0].reset, true)
  assert.equal(fb.stats.dirty, 1)
  assert.equal(fb.stats.consumeCalls, 1)
  assert.equal(fb.getEntries().length, 280)

  // Official shrinks to two huge Turns, but the remaining window is still >= threshold -> official + step.
  const fb2 = internalsSession({ entries: stepEntries({ steps: 120, perStep: 10 }), officialAfter: 900 })
  const res2 = mod.trimSessionWindow(fb2.session)
  assert.equal(res2.ok, true)
  assert.equal(res2.mode, 'official+step')
  assert.equal(res2.before, 1200)
  assert.equal(res2.after, 280)
  assert.equal(res2.trimmed, 920)
  assert.equal(fb2.stats.bufferedCalls[0].older.length, 620)
  assert.equal(fb2.stats.bufferedCalls[0].firstSeq, 921)
  assert.equal(fb2.session.baseSeq, 921)
  assert.equal(fb2.stats.replaceArgs[0].reset, true)
})

test('step trim refuses mutation when the capability probe fails, paging is active, prefix has transient entries or no step boundary exists', () => {
  const { mod } = loadClient()

  // Non-writable own baseSeq -> unsupported; official noop result preserved, nothing mutated.
  const nonWritable = internalsSession()
  Object.defineProperty(nonWritable.session, 'baseSeq', { value: 1, writable: false, configurable: true })
  assert.equal(mod.canStepTrim(nonWritable.session), false)
  const r1 = mod.trimSessionWindow(nonWritable.session)
  assert.equal(r1.ok, false)
  assert.equal(r1.reason, 'noop')
  assert.equal(nonWritable.stats.bufferedCalls.length, 0)
  assert.equal(nonWritable.stats.replaceArgs.length, 0)
  assert.equal(nonWritable.session.hasMore, false)

  // Pending history paging blocks custom trim.
  const paging = internalsSession()
  paging.session.pendingHistory = { beforeSeq: 1 }
  assert.equal(mod.canStepTrim(paging.session), false)
  assert.equal(mod.trimSessionWindow(paging.session).reason, 'noop')
  assert.equal(paging.stats.replaceArgs.length, 0)

  // Transient prefix: every released entry must be durable, so refuse the cut.
  const transientEntries = stepEntries({ steps: 100, perStep: 10 })
  transientEntries[0] = { type: 'assistant-stream' }
  const transient = internalsSession({ entries: transientEntries })
  assert.equal(mod.canStepTrim(transient.session), true)
  assert.equal(mod.trimSessionWindow(transient.session).reason, 'noop')
  assert.equal(transient.stats.bufferedCalls.length, 0)
  assert.equal(transient.stats.replaceArgs.length, 0)
  assert.equal(transient.getEntries().length, 1000)

  // One gigantic step with no step/turn boundary -> cannot cut safely.
  const noBoundary = internalsSession({ entries: Array.from({ length: 1000 }, (_, i) => ({ type: 'event', event: { seq: i + 1, type: 'tool/result' } })) })
  assert.equal(mod.trimSessionWindow(noBoundary.session).reason, 'noop')
  assert.equal(noBoundary.stats.bufferedCalls.length, 0)
  assert.equal(noBoundary.stats.replaceArgs.length, 0)

  // Missing consumeOlder/events/notifier/eventSource.replace -> unsupported.
  for (const key of ['consumeOlder', 'notifier', 'events']) {
    const fb = internalsSession()
    delete fb.session[key]
    assert.equal(mod.canStepTrim(fb.session), false, `missing ${key}`)
    assert.equal(mod.trimSessionWindow(fb.session).reason, 'noop')
    assert.equal(fb.stats.replaceArgs.length, 0)
  }
  const noReplace = internalsSession()
  delete noReplace.session.eventSource.replace
  assert.equal(mod.canStepTrim(noReplace.session), false)
})

test('scheduleAtIdle uses rAF -> idle callback and cancel prevents execution', () => {
  const loaded = loadClient()
  let ran = 0
  const cancel = loaded.mod.scheduleAtIdle(() => { ran++ })
  assert.equal(ran, 0)
  loaded.stepRafs()
  assert.equal(ran, 0, 'still waiting for idle callback after rAF')
  cancel()
  loaded.flushIdles()
  assert.equal(ran, 0, 'cancelled before idle callback runs')

  loaded.mod.scheduleAtIdle(() => { ran++ })
  loaded.stepRafs()
  loaded.flushIdles()
  assert.equal(ran, 1)
})

test('scheduleAtIdle falls back cleanly when rAF and requestIdleCallback are unavailable', () => {
  const loaded = loadClient(createDocument(), { requestAnimationFrame: undefined, requestIdleCallback: undefined })
  let ran = 0
  const cancel = loaded.mod.scheduleAtIdle(() => { ran++ })
  assert.equal(ran, 0)
  cancel()
  loaded.flushTimeouts()
  assert.equal(ran, 0)

  loaded.mod.scheduleAtIdle(() => { ran++ })
  loaded.flushTimeouts()
  assert.equal(ran, 1)
})

test('apply mounts CSS and switch, defers unpause on return until after first paint, and cleans up on dispose', () => {
  const docStub = createDocument()
  const loaded = loadClient(docStub)
  const { mod, intervals, timeouts, rafs, idles } = loaded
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

  docStub.document.hidden = true
  docStub.document.visibilityState = 'hidden'
  docStub.document.dispatch('visibilitychange')
  assert.equal(docStub.attributes.get(mod.IDLE_ATTR), 'on')
  assert.equal(docStub.attributes.get(mod.ROOT_ATTR), 'on')

  // Becoming visible: IDLE_ATTR must NOT be removed synchronously in the visibilitychange event.
  docStub.document.hidden = false
  docStub.document.visibilityState = 'visible'
  docStub.document.dispatch('visibilitychange')
  assert.equal(docStub.attributes.get(mod.IDLE_ATTR), 'on', 'unpause must wait until after first frame')
  loaded.stepRafs()
  assert.equal(docStub.attributes.get(mod.IDLE_ATTR), 'on', 'still waiting for post-paint timer after rAF')
  loaded.flushTimeouts(0)
  assert.equal(docStub.attributes.has(mod.IDLE_ATTR), false)

  // Hiding again cancels a pending resume cleanly.
  docStub.document.hidden = true
  docStub.document.visibilityState = 'hidden'
  docStub.document.dispatch('visibilitychange')
  assert.equal(docStub.attributes.get(mod.IDLE_ATTR), 'on')

  for (const c of [...cleanups].reverse()) c()
  assert.equal(docStub.head.children.length, 0)
  assert.equal(docStub.attributes.has(mod.ROOT_ATTR), false)
  assert.equal(docStub.attributes.has(mod.IDLE_ATTR), false)
  assert.ok(intervals.every((i) => i.cleared))
  assert.ok(timeouts.every((t) => t.cleared))
  assert.ok(rafs.every((r) => r.cancelled))
  assert.ok(idles.every((i) => i.cancelled))
  for (const set of docStub.listeners.values()) assert.equal(set.size, 0)
})

test('smart trim runs while the model is running after quiet, in an idle slot inside startTransition, with zero DOM scans', () => {
  const docStub = viewStub({ flow: true, following: true, motion: false, history: 'idle' })
  const fs = fakeSession({ count: 2400, afterCount: 400 })
  fs.setSnapshot({ running: true })
  const currentBox = makeSynced({ key: 's-1' })
  const { ctx, cleanups } = buildApplyCtx(new Map([['s-1', fs]]), currentBox)
  const loaded = loadClient(docStub)
  const { mod, clock } = loaded
  mod.apply(ctx, undefined)
  const guard = loaded.intervals.find((i) => i.ms === mod.GUARD_INTERVAL_MS)
  assert.ok(guard)

  // Recent input suppresses scheduling entirely (no DOM queries, no trim).
  docStub.document.dispatch('wheel')
  guard.fn()
  assert.equal(docStub.queryCalls.length, 0, 'no DOM queries while user is active')
  assert.equal(fs.getCalls(), 0)

  // Still running, but quiet long enough: schedules into rAF+idle rather than trimming synchronously in interval.
  clock.now += mod.QUIET_INTERACTION_MS + 200
  guard.fn()
  assert.equal(fs.getCalls(), 0, 'must NOT call bufferOlder synchronously inside interval tick')
  loaded.runScheduledTrim()
  assert.equal(fs.getCalls(), 1, 'long-running session trims while model is still running')
  assert.equal(fs.session.getSnapshot().running, true)
  assert.equal(fs.getLength(), 400)
  assert.equal(loaded.getStartTransitionCalls(), 1, 'wrapped in React.startTransition')
  assert.equal(docStub.queryAllCalls.length, 0, 'never uses querySelectorAll during trim')
  for (const c of [...cleanups].reverse()) c()
})

test('queued trim is cancelled by user wheel and aborted by pending submission/motion before execution, while running alone no longer aborts', () => {
  const docStub = viewStub({ flow: true })
  const fs = fakeSession({ count: 2000, afterCount: 300 })
  const { ctx, cleanups } = buildApplyCtx(new Map([['s-1', fs]]))
  const loaded = loadClient(docStub)
  const { mod, clock } = loaded
  mod.apply(ctx, undefined)
  const guard = loaded.intervals.find((i) => i.ms === mod.GUARD_INTERVAL_MS)
  fs.setSnapshot({ running: true })

  // Pass initial switch quiet window and run 1st trim while running.
  clock.now += mod.QUIET_INTERACTION_MS + 200
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fs.getCalls(), 1)

  // Grow again after cooldown; queue trim; user scrolls before idle callback fires -> cancelled.
  fs.setCount(2200)
  clock.now += mod.TRIM_COOLDOWN_MS + 5000
  guard.fn()
  docStub.document.dispatch('wheel')
  loaded.runScheduledTrim()
  assert.equal(fs.getCalls(), 1, 'wheel cancels queued trim before it runs')

  // Pending submission appears after queueing but before execution -> pre-execution recheck aborts.
  clock.now += mod.QUIET_INTERACTION_MS + 5000
  guard.fn()
  fs.setSnapshot({ pendingSubmissions: [{ id: 'p1' }] })
  loaded.runScheduledTrim()
  assert.equal(fs.getCalls(), 1, 're-checks pending submission right before trim')

  // Input-fold / real row motion appears after queueing -> pre-execution recheck also aborts.
  fs.setSnapshot({ pendingSubmissions: [] })
  clock.now += mod.QUIET_INTERACTION_MS + 5000
  guard.fn()
  const baseQuery = docStub.document.onQuery
  docStub.document.onQuery = (sel) => (sel.includes('data-input-fold') ? {} : baseQuery(sel))
  loaded.runScheduledTrim()
  assert.equal(fs.getCalls(), 1, 'motion/input-fold aborts queued trim at execution')
  docStub.document.onQuery = baseQuery

  // Clear motion and retry; model still running -> trim executes.
  clock.now += mod.QUIET_INTERACTION_MS + 5000
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fs.getCalls(), 2, 'running state alone does not abort trim')
  assert.equal(fs.session.getSnapshot().running, true)
  for (const c of [...cleanups].reverse()) c()
})

test('urgent large windows use the shorter quiet window so repeated clicks cannot starve trimming', () => {
  const docStub = viewStub({ flow: true })
  const fs = fakeSession({ count: 500, afterCount: 300 })
  fs.setSnapshot({ running: true })
  const { ctx, cleanups } = buildApplyCtx(new Map([['s-1', fs]]))
  const loaded = loadClient(docStub)
  const { mod, clock } = loaded
  mod.apply(ctx, undefined)
  const guard = loaded.intervals.find((i) => i.ms === mod.GUARD_INTERVAL_MS)

  // Pass initial switch protection while window is small (nothing scheduled).
  clock.now += mod.QUIET_INTERACTION_MS + 500
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fs.getCalls(), 0)

  // Window becomes huge; a click 1.3s ago is still within normal 4s quiet but past urgent 1.2s quiet.
  fs.setCount(mod.TRIM_URGENT_EVENTS)
  docStub.document.dispatch('pointerdown')
  docStub.document.dispatch('pointerup')
  clock.now += mod.TRIM_URGENT_QUIET_MS + 100
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fs.getCalls(), 1, 'urgent window trims after short quiet even during running')
  for (const c of [...cleanups].reverse()) c()
})

test('smart trim respects retainedFacets.conversation, motion/input-fold, hidden and per-session cooldown', () => {
  const fsA = fakeSession({ count: 2000, afterCount: 300 })
  const fsB = fakeSession({ count: 2000, afterCount: 300 })
  const map = new Map([['s-A', fsA], ['s-B', fsB]])
  const currentBox = makeSynced({ key: 's-A' })
  const opts = { conversationCount: 0 }
  const { ctx, cleanups } = buildApplyCtx(map, currentBox, opts)
  const docStub = viewStub({ flow: true })
  const loaded = loadClient(docStub)
  const { mod, clock } = loaded
  mod.apply(ctx, undefined)
  const guard = loaded.intervals.find((i) => i.ms === mod.GUARD_INTERVAL_MS)
  clock.now += mod.QUIET_INTERACTION_MS + 500

  // conversation facet not retained -> no trim even though quiet.
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fsA.getCalls(), 0)

  // Retain conversation, but input-fold batch active -> motion blocks.
  const convBox = makeSynced(1)
  void convBox
  // Switch opts object property via re-apply is not needed; mutate via closure: opts.conversationCount read at call time.
  opts.conversationCount = 1
  const docMotion = docStub.document.onQuery
  docStub.document.onQuery = (sel) => {
    if (sel.includes('data-input-fold') || sel.includes('data-chat-motion')) return {}
    return docMotion(sel)
  }
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fsA.getCalls(), 0)
  docStub.document.onQuery = docMotion

  // Hidden document -> no trim.
  docStub.document.hidden = true
  docStub.document.visibilityState = 'hidden'
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fsA.getCalls(), 0)
  docStub.document.hidden = false
  docStub.document.visibilityState = 'visible'

  // Trim A once, then switch to B: A's cooldown must NOT block B.
  clock.now += mod.QUIET_INTERACTION_MS + 500
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fsA.getCalls(), 1)

  currentBox.set({ key: 's-B' }) // switch notifies -> updates lastSwitchAt, no DOM touched yet
  clock.now += mod.QUIET_INTERACTION_MS + 500
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fsB.getCalls(), 1, 'different session is not blocked by A cooldown')
  assert.equal(fsA.getCalls(), 1, 'old session not trimmed again while cooldown active')
  for (const c of [...cleanups].reverse()) c()
})

test('noop uses short retry gap instead of full cooldown, and run-end schedules post-settle check', () => {
  const noopFs = fakeSession({ count: 2000 }) // bufferOlder does not shrink -> noop
  const { ctx, cleanups } = buildApplyCtx(new Map([['s-1', noopFs]]))
  const docStub = viewStub({ flow: true })
  const loaded = loadClient(docStub)
  const { mod, clock } = loaded
  mod.apply(ctx, undefined)
  const guard = loaded.intervals.find((i) => i.ms === mod.GUARD_INTERVAL_MS)

  clock.now += mod.QUIET_INTERACTION_MS + 500
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(noopFs.getCalls(), 1)

  // Before NOOP_RETRY_MS -> blocked.
  clock.now += Math.max(0, mod.NOOP_RETRY_MS - 200)
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(noopFs.getCalls(), 1)

  // After NOOP_RETRY_MS (< TRIM_COOLDOWN_MS) -> retries even though full cooldown has not elapsed.
  clock.now += 300
  assert.ok(clock.now - 1000000 < mod.TRIM_COOLDOWN_MS + mod.QUIET_INTERACTION_MS + 500 || mod.NOOP_RETRY_MS < mod.TRIM_COOLDOWN_MS)
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(noopFs.getCalls(), 2)

  // Run-end transition running true -> false schedules a timer of POST_RUN_SETTLE_MS.
  noopFs.setSnapshot({ running: true })
  noopFs.emitSnapshot()
  noopFs.setSnapshot({ running: false })
  noopFs.emitSnapshot()
  const runTimer = loaded.timeouts.find((t) => t.ms === mod.POST_RUN_SETTLE_MS)
  assert.ok(runTimer, 'run-end timer scheduled after model finishes')
  assert.ok(mod.POST_RUN_SETTLE_MS < mod.QUIET_INTERACTION_MS, 'run-end timer fires before quiet elapsed so guard schedules at next idle tick')
  for (const c of [...cleanups].reverse()) c()
})

test('scrollbar drag or held-pointer move keeps user active and prevents trimming mid-drag', () => {
  const docStub = viewStub({ flow: true })
  const fs = fakeSession({ count: 2500, afterCount: 300 })
  const { ctx, cleanups } = buildApplyCtx(new Map([['s-1', fs]]))
  const loaded = loadClient(docStub)
  const { mod, clock } = loaded
  mod.apply(ctx, undefined)
  const guard = loaded.intervals.find((i) => i.ms === mod.GUARD_INTERVAL_MS)

  // User presses down on scrollbar and keeps dragging for a long time (> QUIET_INTERACTION_MS) without releasing.
  docStub.document.dispatch('pointerdown')
  clock.now += mod.QUIET_INTERACTION_MS * 4
  docStub.document.dispatch('pointermove')
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fs.getCalls(), 0, 'no trim while user is actively dragging with pointer held')

  // Still holding without moving for a long time -> pointer down time passes, but as soon as user moves again it bumps.
  docStub.document.dispatch('pointermove')
  guard.fn()
  assert.equal(fs.getCalls(), 0)

  // Release pointer and remain idle past QUIET_INTERACTION_MS -> trim allowed.
  docStub.document.dispatch('pointerup')
  clock.now += mod.QUIET_INTERACTION_MS + 100
  guard.fn()
  loaded.runScheduledTrim()
  assert.equal(fs.getCalls(), 1)
  for (const c of [...cleanups].reverse()) c()
})

test('dispose cancels pending idle jobs and run-end timers so no background trim happens after unload', () => {
  const fs = fakeSession({ count: 2000, afterCount: 300 })
  const { ctx, cleanups } = buildApplyCtx(new Map([['s-1', fs]]))
  const docStub = viewStub({ flow: true })
  const loaded = loadClient(docStub)
  const { mod, clock } = loaded
  mod.apply(ctx, undefined)
  const guard = loaded.intervals.find((i) => i.ms === mod.GUARD_INTERVAL_MS)

  clock.now += mod.QUIET_INTERACTION_MS + 500
  guard.fn() // schedules pending rAF + idle callback
  fs.setSnapshot({ running: true }); fs.emitSnapshot()
  fs.setSnapshot({ running: false }); fs.emitSnapshot()

  for (const c of [...cleanups].reverse()) c()
  loaded.runScheduledTrim()
  loaded.flushTimeouts()
  assert.equal(fs.getCalls(), 0, 'no trim after dispose')
  assert.equal(fs.getSubscriberCount(), 0, 'session subscription released')
})

test('plugins.bundle.config settings component renders four concise switches and hides in summary view', () => {
  const { mod } = loadClient()
  const registered = []
  const ctx = {
    effect(fn) { const c = fn(); return c },
    locale: { register(_ns, dict) { ctx._dict = dict } },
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
  const hookVal = (selector) => selector(true)
  const baseProps = {
    view: 'detail', t: (k) => ctx._dict.zh[k] ?? k,
    useEnabled: hookVal, useAutoTrim: hookVal, useIdlePause: hookVal, usePrewarm: hookVal,
    setEnabled: async () => {}, setAutoTrim: async () => {}, setIdlePause: async () => {}, setPrewarm: async () => {},
  }
  assert.equal(bundleSlot.component({ ...baseProps, view: 'summary' }), null)
  const tree = bundleSlot.component(baseProps)
  const fields = tree.children.filter((c) => c?.props?.['data-field']).map((c) => c.props['data-field'])
  assert.deepEqual(fields, ['enabled', 'autoTrim', 'idlePause', 'prewarm'])
  // Guard concise detail copy: master explicitly requested short explanatory text.
  for (const key of ['settings.description', 'detail.enabled.description', 'detail.autoTrim.description', 'detail.prewarm.description', 'detail.idlePause.description', 'detail.note']) {
    assert.ok(ctx._dict.zh[key].length <= 34, `${key} should stay concise: ${ctx._dict.zh[key].length}`)
  }
})
