/**
 * Client half (0.7.0): frame-aware, built for long-running sessions.
 * 1) Pure CSS `content-visibility: auto` skips layout/paint for off-screen outer flow rows AND for member rows of a
 *    flat/expanded process group (the long-running Turn layout). Capped inner group scrollers are never touched so
 *    their exact scrollHeight / follow-to-bottom measurement stays intact. Hidden, animating, focused rows and input
 *    fold batches stay fully laid out. Official `until-found` visibility is never overridden.
 * 2) Smart trim runs during a model run too (not only after it ends): it first calls official `session.bufferOlder()`;
 *    when a single mega Turn or huge recent Turns make that a no-op or leave too large a window, a strictly probed
 *    step-aligned trim mirrors the official buffering sequence to release an older prefix at a `step/start` /
 *    `turn/start` boundary. Runs only in a browser idle slot inside `React.startTransition`, after re-validating
 *    user quiet, session state, conversation retention, no row animation/input fold/history paging.
 * 3) Background pause targets only verified looping decorative animations (including pseudo-elements and shimmer
 *    sweeps) while hidden, never CSS transitions, and defers resume until after the first foreground paint.
 * No component wrapping, no DOM observers, no session retain.
 */

window.__ModuleLoader__.load({
  id: 'dsh-silky',
  factory(require) {
    const React = require('react');
    const { Switch } = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const h = React.createElement;
    const NS = 'dsh-silky', STYLE_ID = 'dsh-silky-style', ROOT_ATTR = 'data-dsh-silky';
    const IDLE_ATTR = 'data-dsh-silky-idle';
    const ROW_ESTIMATE_PX = 72;
    const INNER_ROW_ESTIMATE_PX = 56;
    /** Live published-window event count at or above which smart trim may release an older prefix. */
    const TRIM_MIN_EVENTS = 800;
    /** Optional row-count fallback gate for callers passing an explicit row count (runtime avoids DOM counting). */
    const TRIM_MIN_ROWS = 320;
    /** Step-aligned trim keeps at least this many recent events / steps so the live tail stays readable and settled. */
    const TRIM_KEEP_EVENTS = 280;
    const TRIM_KEEP_STEPS = 2;
    /** Refuse tiny/pointless step cuts that would just invalidate work and rebuild DOM for little gain. */
    const TRIM_MIN_CUT_EVENTS = 200;
    const TRIM_MIN_CUT_RATIO = 0.3;
    /** A very large window may use a shorter quiet window so continuous clicking cannot starve trimming forever. */
    const TRIM_URGENT_EVENTS = 1600;
    const TRIM_URGENT_QUIET_MS = 1200;
    /** Minimum gap between two successful automatic trims of the same session. */
    const TRIM_COOLDOWN_MS = 30000;
    /** Shorter retry gap when the official method decides not to cut yet (tail still small or in flight). */
    const NOOP_RETRY_MS = 20000;
    /** Backoff after a failed trim attempt so an unexpected error can never repeat quickly. */
    const ERROR_BACKOFF_MS = 300000;
    /** How long the user must not scroll, click, type or touch before trimming is allowed. */
    const QUIET_INTERACTION_MS = 4000;
    /** Lightweight memory-first timer interval (returns on timestamps/state before touching DOM). */
    const GUARD_INTERVAL_MS = 5000;
    /** Extra settle time after a model run finishes before trimming. */
    const POST_RUN_SETTLE_MS = 2500;
    /** Maximum delay in milliseconds for requestIdleCallback to run a scheduled trim. */
    const IDLE_CALLBACK_TIMEOUT_MS = 1200;

    const ROW_SELECTOR = '[data-chat-flow-key]';
    /** Outermost chat column only: excludes ChatGroupSeat's nested `[data-chat-flow]` inner scroll content. */
    const MAIN_FLOW_SELECTOR = ':where([data-chat-flow]:not([data-chat-flow] [data-chat-flow]))';
    /**
     * Real motion only: a row actually collapsing/revealing, or an input-fold batch on the column.
     * ChatView puts an empty `data-chat-motion` scope attribute on the whole column while the model runs; that is
     * NOT a running animation and must not block either CSS skipping or smart trim.
     */
    const MOTION_SELECTOR = '[data-chat-motion="collapse"]:not([hidden]), [data-chat-motion="reveal"]:not([hidden]), [data-input-fold]';

    const zh = {
      'settings.title': '丝滑会话',
      'settings.description': '长会话、长跑、切换会话更顺滑，不改会话与折叠动画',
      'settings.error': '未能保存设置，请稍后重试',
      'detail.enabled.title': '离屏消息跳过排版',
      'detail.enabled.description': '屏幕外消息和长任务过程暂不排版，滚到附近自动显示',
      'detail.autoTrim.title': '智能瘦身（运行中也自动）',
      'detail.autoTrim.description': '把旧内容收进「加载更早」，往上翻可展开，运行中也不卡',
      'detail.prewarm.title': '启动后预热最近会话',
      'detail.prewarm.description': '启动后分批预读最近活跃的 3 个历史会话，首次点开更快',
      'detail.idlePause.title': '窗口在后台时暂停装饰动效',
      'detail.idlePause.description': '切到后台暂停循环装饰动画，切回自动恢复，不影响过渡',
      'detail.note': '不改会话记录与折叠动画，关闭开关立即恢复。',
    };
    const en = {
      'settings.title': 'Silky chat',
      'settings.description': 'Smoother long chats, long runs and switches — chat records and fold motion untouched',
      'settings.error': 'Could not save the setting. Try again.',
      'detail.enabled.title': 'Skip layout for off-screen rows',
      'detail.enabled.description': 'Off-screen messages and long-run process rows stay unrendered until scrolled near',
      'detail.autoTrim.title': 'Smart trim, including during runs',
      'detail.autoTrim.description': 'Moves older content into Load earlier while streaming too; scroll up to read',
      'detail.prewarm.title': 'Preload latest chats after startup',
      'detail.prewarm.description': 'Gently preloads the 3 most recently active historical chats for faster first open',
      'detail.idlePause.title': 'Pause decorative motion in background',
      'detail.idlePause.description': 'Pauses looping decorative animations when hidden, resumes after returning',
      'detail.note': 'Chat records and fold animations stay untouched; turning a switch off restores immediately.',
    };

    /**
     * Selector strategy (verified against DSH 0.4.0 source):
     * - ChatView renders `.column[data-chat-flow]` containing the slot outlet `<div data-slot="conversation.chat.flow"
     *   style="display:contents">`, inside which `ChatFlow` returns row seats directly. Host `use-chat-viewport.ts`
     *   resolves top-level row containers as `column.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? column`.
     * - Two shallow paths mirror that exact logic: direct row children of the main column AND direct row children of
     *   the main column's immediate slot outlet. Inner `ChatGroupSeat` rows live inside nested `[data-chat-flow]`
     *   inside a seat, so `>` child combinators never match them.
     * - `:where(...)` contributes zero specificity to structural wrappers and exclusions, keeping both skip selectors
     *   at specificity (0,1,1). Override selectors have (0,4,1) and exclude `[hidden]` so Chromium's UA rule for
     *   `hidden="until-found"` is never overridden.
     * - Column-level `data-chat-motion` (model running) does NOT disable off-screen skipping; only rows with
     *   their own real fold/reveal `data-chat-motion` value get full layout.
     * - Flat/expanded process-group member rows (`[data-group-expanded-mode]`, the layout used by the live running
     *   Turn) are direct flow rows in the outer scroller, so they get the same off-screen skip; capped inner group
     *   scrollers (`[data-step-process-body]` with its own scrollHeight/follow logic) are deliberately untouched.
     */
    function buildCss(rowEstimate = ROW_ESTIMATE_PX, innerRowEstimate = INNER_ROW_ESTIMATE_PX) {
      const estimate = Number.isFinite(rowEstimate) && rowEstimate > 0 ? Math.round(rowEstimate) : ROW_ESTIMATE_PX;
      const innerEstimate = Number.isFinite(innerRowEstimate) && innerRowEstimate > 0 ? Math.round(innerRowEstimate) : INNER_ROW_ESTIMATE_PX;
      const scope = `html[${ROOT_ATTR}="on"]`;
      const mainFlow = `${scope} ${MAIN_FLOW_SELECTOR}`;
      const parents = [
        `${mainFlow}`,
        `${mainFlow} > :where([data-slot="conversation.chat.flow"])`,
      ];
      const rowGuard = ':where([data-chat-flow-key]:not([hidden]):not([data-chat-motion]):not([data-chat-empty]))';
      const skip = parents.map((p) => `${p} > ${rowGuard}`).join(',');
      const full = parents.flatMap((p) => [
        `${p} > [data-chat-flow-key][data-chat-motion]:not([hidden])`,
        `${p} > [data-chat-flow-key]:focus-within:not([hidden])`,
      ]).join(',');
      // Expanded (uncapped) group members live in the outer flow just like top-level rows. Exclude anything with
      // row motion, hidden or inside an input-fold batch; capped group scrollers have no `data-group-expanded-mode`.
      const innerParents = `${scope} :where([data-chat-group-key][data-group-expanded-mode]:not([data-chat-motion]):not([hidden]):not([data-input-fold] *)) [data-step-process-content]`;
      const innerSkip = `${innerParents} > ${rowGuard}`;
      const innerFull = [
        `${innerParents} > [data-chat-flow-key][data-chat-motion]:not([hidden])`,
        `${innerParents} > [data-chat-flow-key]:focus-within:not([hidden])`,
      ].join(',');
      // Specificity (0,3,2) or higher via `html[a][b] body X` beats all module-level animation selectors without `!important`.
      const idleScope = `html[${ROOT_ATTR}="on"][${IDLE_ATTR}="on"] body`;
      const pauseTargets = [
        '[data-shimmer]', '[data-shimmer] *', '[data-shimmer-decoration]',
        '[aria-busy="true"]', '[aria-busy="true"]::before', '[aria-busy="true"]::after',
        '[class*="spinner"]', '[class*="Spinner"]', '[class*="_skeleton"]', '[class*="_sweep"]',
      ].map((target) => `${idleScope} ${target}`).join(',');
      return `/* dsh-silky: top-level off-screen chat rows skip layout and paint */`
        + `${skip}{content-visibility:auto;contain-intrinsic-size:auto ${estimate}px}`
        + `/* dsh-silky: rows in fold motion, input fold or keyboard focus keep full layout */`
        + `${full}{content-visibility:visible}`
        + `/* dsh-silky: expanded long-run process rows skip off-screen layout; capped group scrollers untouched */`
        + `${innerSkip}{content-visibility:auto;contain-intrinsic-size:auto ${innerEstimate}px}`
        + `${innerFull}{content-visibility:visible}`
        + `/* dsh-silky: hidden window pauses looping decorative animations only, never transitions */`
        + `${pauseTargets}{animation-play-state:paused}`;
    }

    const CSS = buildCss();

    const rowStyle = { display: 'flex', alignItems: 'center', gap: '8px', padding: '16px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)' };
    const labelStyle = { display: 'flex', flexDirection: 'column', flex: 1, gap: '4px', minWidth: 0, paddingRight: '48px' };
    const titleStyle = { color: 'var(--dsw-alias-label-primary)', fontSize: '14px', fontWeight: 400, lineHeight: '22px' };
    const descriptionStyle = { color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px', fontWeight: 400, lineHeight: '18px' };
    const errorStyle = { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', lineHeight: '18px' };
    const noteStyle = { color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px', fontWeight: 400, lineHeight: '18px', paddingTop: '12px' };

    function createBox(initial) {
      let value = initial;
      const listeners = new Set();
      return {
        getSnapshot: () => value,
        subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        set: (next) => {
          if (Object.is(next, value)) return;
          value = next;
          for (const listener of [...listeners]) listener();
        },
      };
    }

    function resolvePreference(config, field, fallback) {
      const synced = config !== null && typeof config === 'object' ? config[field] : undefined;
      if (synced !== null && typeof synced === 'object' && typeof synced.getSnapshot === 'function' && typeof synced.subscribe === 'function') {
        return {
          synced,
          ref: {
            getSnapshot: () => { const value = synced.getSnapshot(); return typeof value === typeof fallback ? value : fallback; },
            subscribe: (listener) => synced.subscribe(listener),
          },
        };
      }
      return { synced: null, ref: createBox(fallback) };
    }

    function setRootSwitch(on, doc = typeof document !== 'undefined' ? document : undefined) {
      try {
        const root = doc?.documentElement;
        if (root === null || typeof root === 'undefined') return;
        if (on) root.setAttribute(ROOT_ATTR, 'on');
        else root.removeAttribute(ROOT_ATTR);
      } catch { /* best effort */ }
    }

    function noView() {
      return { present: false, followingTail: false, motion: false, historyEdge: false, historyBusy: false };
    }

    /**
     * Read-only O(1) probe of official DOM attributes. Uses only a handful of early-exit `querySelector` calls and
     * NEVER `querySelectorAll` over all rows (so periodic checks never scan a thousands-row DOM).
     */
    function readViewState(doc) {
      try {
        if (doc === null || typeof doc !== 'object' || typeof doc.querySelector !== 'function') return noView();
        const flow = doc.querySelector('[data-chat-flow]');
        if (flow === null || typeof flow === 'undefined') return noView();
        const follow = doc.querySelector('[data-chat-following-tail]');
        const edge = doc.querySelector('[data-chat-history]');
        const moving = doc.querySelector(MOTION_SELECTOR);
        const edgeState = edge !== null && typeof edge !== 'undefined' && typeof edge.getAttribute === 'function'
          ? edge.getAttribute('data-chat-history')
          : null;
        return {
          present: true,
          followingTail: follow !== null && typeof follow !== 'undefined',
          motion: moving !== null && typeof moving !== 'undefined',
          historyEdge: edge !== null && typeof edge !== 'undefined',
          historyBusy: edgeState !== null && edgeState !== 'idle' && edgeState !== '',
        };
      } catch { return noView(); }
    }

    /**
     * Pure predicate: may smart trim run right now?
     * Requires master switch, following tail, no real row motion/input fold, no history paging, no pending submissions,
     * retention, user quiet long enough (shorter for very large windows so repeated clicking cannot starve trim),
     * cooldown/backoff satisfied, and either a live event count above threshold or a supplied row count above threshold.
     * Running is intentionally allowed: a long model run must not let the window grow without bound.
     */
    function shouldTrim(state, timing = {}) {
      try {
        if (state === null || typeof state !== 'object' || state.present !== true) return false;
        if (state.enabled !== true) return false;
        if (state.followingTail !== true) return false;
        if (state.motion === true || state.historyBusy === true) return false;
        if (state.pendingSubmissions === true) return false;
        if (state.historyIdle === false) return false;
        if (state.retainedConversation === false) return false;
        if (state.documentHidden === true) return false;
        const hasEvents = typeof state.events === 'number' && Number.isFinite(state.events) && state.events >= 0;
        if (hasEvents) {
          const minEvents = Number.isFinite(timing.minEvents) ? timing.minEvents : TRIM_MIN_EVENTS;
          if (!(state.events >= minEvents)) return false;
        } else {
          if (state.historyEdge !== true) return false;
          const minRows = Number.isFinite(timing.minRows) ? timing.minRows : TRIM_MIN_ROWS;
          if (typeof state.rows !== 'number' || !(state.rows >= minRows)) return false;
        }
        const now = Number.isFinite(timing.now) ? timing.now : Date.now();
        const urgentEvents = Number.isFinite(timing.urgentEvents) ? timing.urgentEvents : TRIM_URGENT_EVENTS;
        const urgentQuiet = Number.isFinite(timing.urgentQuietMs) ? timing.urgentQuietMs : TRIM_URGENT_QUIET_MS;
        const adaptiveQuiet = hasEvents && state.events >= urgentEvents
          ? Math.min(QUIET_INTERACTION_MS, urgentQuiet)
          : QUIET_INTERACTION_MS;
        const quietMs = Number.isFinite(timing.quietMs) ? timing.quietMs : adaptiveQuiet;
        const lastInteraction = Number.isFinite(timing.lastInteractionAt) ? timing.lastInteractionAt : 0;
        if (lastInteraction > 0 && now - lastInteraction < quietMs) return false;
        const cooldown = Number.isFinite(timing.cooldownMs) ? timing.cooldownMs : TRIM_COOLDOWN_MS;
        const last = Number.isFinite(timing.lastAttemptAt) ? timing.lastAttemptAt : 0;
        if (last > 0 && now - last < cooldown) return false;
        const backoff = Number.isFinite(timing.errorBackoffMs) ? timing.errorBackoffMs : ERROR_BACKOFF_MS;
        const lastError = Number.isFinite(timing.lastErrorAt) ? timing.lastErrorAt : 0;
        if (lastError > 0 && now - lastError < backoff) return false;
        return true;
      } catch { return false; }
    }

    function serviceOf(ctx, name) {
      if (ctx === null || typeof ctx !== 'object') return undefined;
      try {
        if (typeof ctx.get === 'function') {
          const viaGet = ctx.get(name);
          if (viaGet !== undefined && viaGet !== null) return viaGet;
        }
      } catch { /* fall back to property lookup */ }
      try { return ctx[name]; } catch { return undefined; }
    }

    /** Resolves the host's session scope adapter through public `slots.scope('session')` with legacy fallback. */
    function currentSessionAdapter(ctx) {
      const slots = serviceOf(ctx, 'slots');
      if (slots != null && typeof slots.scope === 'function') {
        try {
          const scopeAdapter = slots.scope('session');
          if (scopeAdapter != null && typeof scopeAdapter === 'object' && scopeAdapter.current) return scopeAdapter;
        } catch { /* fall back */ }
      }
      const uiSession = serviceOf(ctx, 'uiSession');
      return uiSession?.adapter ?? null;
    }

    /** Resolves the current main-view session via existing UI binding without retaining or creating anything. */
    function activeTrimTarget(ctx) {
      try {
        const sessions = serviceOf(ctx, 'sessions');
        const source = currentSessionAdapter(ctx)?.current;
        const snapshot = source !== null && typeof source === 'object' && typeof source.getSnapshot === 'function' ? source.getSnapshot() : undefined;
        const id = snapshot !== null && typeof snapshot === 'object'
          ? (typeof snapshot.key === 'string' ? snapshot.key : (typeof snapshot.sessionId === 'string' ? snapshot.sessionId : undefined))
          : undefined;
        if (id === undefined || id === '') return null;
        if (sessions === null || typeof sessions !== 'object' || typeof sessions.binding !== 'function') return null;
        const binding = sessions.binding(id);
        const session = binding?.session;
        if (session === null || typeof session !== 'object') return null;
        return { id, session, binding };
      } catch { return null; }
    }

    /**
     * Read-only check of official conversation retention via `sessions.retainInfo(id).getSnapshot()`.
     * Returns `true` when the conversation facet is retained, `false` when explicitly zero, or `undefined` when
     * the host does not expose `retainInfo` (older host / test stub -> defer to view checks).
     */
    function readConversationRetention(ctx, id) {
      try {
        const sessions = serviceOf(ctx, 'sessions');
        if (sessions === null || typeof sessions !== 'object' || typeof sessions.retainInfo !== 'function') return undefined;
        if (typeof id !== 'string' || id === '') return undefined;
        const info = sessions.retainInfo(id)?.getSnapshot?.();
        if (info === null || typeof info !== 'object') return undefined;
        const conversationCount = Number(info?.retainedFacets?.conversation ?? 0);
        return Number.isFinite(conversationCount) && conversationCount > 0;
      } catch { return undefined; }
    }

    function sessionSnapshotOf(session) {
      try {
        if (session === null || typeof session !== 'object' || typeof session.getSnapshot !== 'function') return undefined;
        return session.getSnapshot();
      } catch { return undefined; }
    }

    /** Read-only session eligibility check built on public Session.getSnapshot() fields and official retention info. */
    function sessionQuietForBufferOlder(session, extra = {}) {
      try {
        if (session === null || typeof session !== 'object' || typeof session.bufferOlder !== 'function') {
          return { ok: false, running: true, reason: 'no-method' };
        }
        const snap = sessionSnapshotOf(session);
        if (snap === undefined || snap === null || typeof snap !== 'object') return { ok: false, running: true, reason: 'no-snapshot' };
        const historyLoadStatus = snap.historyLoadStatus;
        const historyIdle = historyLoadStatus === undefined || historyLoadStatus === 'idle';
        const pending = Array.isArray(snap.pendingSubmissions) ? snap.pendingSubmissions.length > 0 : (snap.pendingSubmissions !== undefined && snap.pendingSubmissions !== 0 && snap.pendingSubmissions !== false);
        const running = snap.running === true;
        // Running is allowed: only paging/submission/retention/motion make the window unsafe to cut.
        let ok = snap.openState === 'open'
          && snap.loadingOlder !== true
          && historyIdle
          && snap.removed !== true
          && snap.awaitingFirstTurn !== true
          && !pending;
        if (ok && extra !== null && typeof extra === 'object') {
          if (extra.retainedConversation === false || extra.motion === true || extra.followingTail === false) ok = false;
        }
        return { ok, running, historyIdle, pending, historyLoadStatus, openState: snap.openState, reason: ok ? 'idle' : 'busy' };
      } catch { return { ok: false, running: true, reason: 'error' }; }
    }

    function publishedEventCount(session, binding) {
      try {
        const snap = binding?.eventSource?.getSnapshot?.();
        if (snap !== null && typeof snap === 'object' && Array.isArray(snap.entries)) return snap.entries.length;
      } catch { /* ignore */ }
      try {
        const snap = session?.eventSource?.getSnapshot?.();
        return Array.isArray(snap?.entries) ? snap.entries.length : -1;
      } catch { return -1; }
    }

    function isDurableEntry(entry) {
      return entry !== null && typeof entry === 'object' && entry.type === 'event';
    }

    /**
     * Pure planner for step-aligned trimming. Scans backwards and returns the latest `step/start` / `turn/start`
     * boundary that keeps at least `keepEvents` recent entries AND `keepSteps` steps (or a turn start with a step
     * already kept). Returns start=0 when no boundary, a transient prefix, or too small a cut would result.
     */
    function planStepTrim(entries, options = {}) {
      try {
        if (!Array.isArray(entries) || entries.length < 2) {
          return { start: 0, before: Array.isArray(entries) ? entries.length : 0, after: Array.isArray(entries) ? entries.length : 0, reason: 'too-small' };
        }
        const keepEvents = Number.isFinite(options.keepEvents) ? Math.max(1, Math.floor(options.keepEvents)) : TRIM_KEEP_EVENTS;
        const keepSteps = Number.isFinite(options.keepSteps) ? Math.max(1, Math.floor(options.keepSteps)) : TRIM_KEEP_STEPS;
        const minCut = Number.isFinite(options.minCutEvents) ? Math.max(1, Math.floor(options.minCutEvents)) : TRIM_MIN_CUT_EVENTS;
        const minRatio = Number.isFinite(options.minCutRatio) ? options.minCutRatio : TRIM_MIN_CUT_RATIO;
        const n = entries.length;
        let stepsKept = 0;
        let start = 0;
        for (let i = n - 1; i >= 1; i--) {
          const entry = entries[i];
          if (entry === null || typeof entry !== 'object' || entry.type !== 'event') continue;
          const type = entry.event?.type;
          if (type === 'step/start') {
            const tail = n - i;
            const stepsWithThis = stepsKept + 1;
            if (tail >= keepEvents && stepsWithThis >= keepSteps) { start = i; break; }
            stepsKept = stepsWithThis;
          } else if (type === 'turn/start') {
            const tail = n - i;
            if (tail >= keepEvents && stepsKept >= 1) { start = i; break; }
          }
        }
        if (!(start > 0)) return { start: 0, before: n, after: n, reason: 'no-boundary' };
        const first = entries[start];
        if (first === null || typeof first !== 'object' || first.type !== 'event' || !Number.isSafeInteger(first.event?.seq) || first.event.seq < 0) {
          return { start: 0, before: n, after: n, reason: 'bad-boundary' };
        }
        for (let i = 0; i < start; i++) {
          if (!isDurableEntry(entries[i])) return { start: 0, before: n, after: n, reason: 'transient-prefix' };
        }
        const cut = start;
        if (cut < minCut || cut / n < minRatio) return { start: 0, before: n, after: n, reason: 'too-little' };
        return { start, before: n, after: n - start, reason: 'ok' };
      } catch {
        const n = Array.isArray(entries) ? entries.length : 0;
        return { start: 0, before: n, after: n, reason: 'error' };
      }
    }

    /**
     * Strict capability probe for DSH Session internals used by the step-aligned trim fallback. If any expected
     * own field/method is missing or shaped differently (e.g. a future DSH refactor), return false and only the
     * official public `bufferOlder()` remains in use.
     */
    function canStepTrim(session) {
      try {
        if (session === null || typeof session !== 'object') return false;
        if (typeof session.bufferOlder !== 'function' || typeof session.consumeOlder !== 'function') return false;
        if (typeof session.getSnapshot !== 'function') return false;
        const snap = session.getSnapshot();
        if (snap === null || typeof snap !== 'object' || snap.openState !== 'open') return false;
        if (snap.loadingOlder === true || snap.removed === true) return false;
        if (snap.historyLoadStatus !== undefined && snap.historyLoadStatus !== 'idle') return false;
        const pending = Array.isArray(snap.pendingSubmissions)
          ? snap.pendingSubmissions.length > 0
          : (snap.pendingSubmissions !== undefined && snap.pendingSubmissions !== 0 && snap.pendingSubmissions !== false);
        if (pending) return false;
        if (session.olderRequest !== null || session.pendingHistory !== null) return false;
        const events = session.events;
        if (events === null || typeof events !== 'object' || typeof events.bufferOlder !== 'function') return false;
        for (const key of ['baseSeq', 'hasMore', 'historyWasPartial']) {
          const descriptor = Object.getOwnPropertyDescriptor(session, key);
          if (descriptor === undefined || descriptor.writable !== true) return false;
        }
        const eventSource = session.eventSource;
        if (eventSource === null || typeof eventSource !== 'object') return false;
        if (typeof eventSource.getSnapshot !== 'function' || typeof eventSource.replace !== 'function') return false;
        const notifier = session.notifier;
        if (notifier === null || typeof notifier !== 'object' || typeof notifier.markDirty !== 'function') return false;
        return true;
      } catch { return false; }
    }

    /**
     * Mirrors the official Session.bufferOlder() buffering sequence but cuts at a step/turn boundary chosen by
     * planStepTrim so a single mega Turn (or huge recent Turns) cannot keep the live window unbounded.
     */
    function stepTrimSession(session) {
      if (!canStepTrim(session)) return { ok: false, reason: 'unsupported', before: -1, after: -1, trimmed: 0 };
      const before = publishedEventCount(session, undefined);
      if (before < 0) return { ok: false, reason: 'unsupported', before, after: before, trimmed: 0 };
      try {
        session.consumeOlder();
        if (!canStepTrim(session)) return { ok: false, reason: 'unsupported', before, after: before, trimmed: 0 };
        const events = session.events;
        const snapshot = session.eventSource.getSnapshot();
        const entries = snapshot?.entries;
        if (!Array.isArray(entries)) return { ok: false, reason: 'unsupported', before, after: before, trimmed: 0 };
        const plan = planStepTrim(entries);
        if (plan.reason !== 'ok') {
          return { ok: false, reason: plan.reason === 'too-little' || plan.reason === 'no-boundary' ? 'noop' : 'unsupported', stepReason: plan.reason, before: entries.length, after: entries.length, trimmed: 0 };
        }
        const older = entries.slice(0, plan.start);
        const kept = entries.slice(plan.start);
        const first = kept[0];
        const prevHasMore = session.hasMore === true;
        events.bufferOlder(older, first.event.seq, prevHasMore);
        session.baseSeq = first.event.seq;
        session.hasMore = true;
        session.historyWasPartial = true;
        session.eventSource.replace(kept, true);
        session.notifier.markDirty();
        const after = publishedEventCount(session, undefined);
        const finalAfter = after >= 0 ? after : kept.length;
        return { ok: finalAfter < entries.length, reason: finalAfter < entries.length ? 'trimmed' : 'noop', mode: 'step', before: entries.length, after: finalAfter, trimmed: Math.max(0, entries.length - finalAfter) };
      } catch {
        return { ok: false, reason: 'error', before, after: publishedEventCount(session, undefined), trimmed: 0 };
      }
    }

    /**
     * Smart trim: first calls official `session.bufferOlder()`; when the window is still >= TRIM_MIN_EVENTS
     * (official is a no-op for a single mega Turn and keeps at least two whole Turns), falls back to the guarded
     * step-aligned trim. All replacements are synchronous; callers wrap them in startTransition at an idle slot.
     */
    function trimSessionWindow(session) {
      if (session === null || typeof session !== 'object' || typeof session.bufferOlder !== 'function') {
        return { ok: false, reason: 'unavailable', before: -1, after: -1, trimmed: 0 };
      }
      const before = publishedEventCount(session, undefined);
      try {
        session.bufferOlder();
      } catch {
        return { ok: false, reason: 'error', before, after: publishedEventCount(session, undefined), trimmed: 0 };
      }
      const after = publishedEventCount(session, undefined);
      if (before < 0 || after < 0) return { ok: true, reason: 'unknown', before, after, trimmed: 0 };
      const officialTrimmed = after < before;
      if (!officialTrimmed && after < TRIM_MIN_EVENTS) return { ok: false, reason: 'noop', before, after, trimmed: 0 };
      if (after >= TRIM_MIN_EVENTS) {
        try {
          const step = stepTrimSession(session);
          const stepAfter = step.after >= 0 ? step.after : publishedEventCount(session, undefined);
          if (step.ok && stepAfter >= 0 && stepAfter < after) {
            return { ok: true, reason: 'trimmed', mode: officialTrimmed ? 'official+step' : 'step', before, after: stepAfter, trimmed: before - stepAfter };
          }
          if (step.reason === 'error' && !officialTrimmed) {
            return { ok: false, reason: 'error', before, after: publishedEventCount(session, undefined), trimmed: 0 };
          }
        } catch { /* fall back to the official result below */ }
      }
      if (officialTrimmed) return { ok: true, reason: 'trimmed', mode: 'official', before, after, trimmed: before - after };
      return { ok: false, reason: 'noop', before, after, trimmed: 0 };
    }

    function trimActiveSession(ctx) {
      const target = activeTrimTarget(ctx);
      if (target === null) return { ok: false, reason: 'unavailable', before: -1, after: -1, trimmed: 0 };
      const quiet = sessionQuietForBufferOlder(target.session);
      if (!quiet.ok) return { ok: false, reason: 'not-idle', before: publishedEventCount(target.session, target.binding), after: publishedEventCount(target.session, target.binding), trimmed: 0 };
      const before = publishedEventCount(target.session, target.binding);
      const result = trimSessionWindow(target.session);
      const after = result.after >= 0 ? result.after : publishedEventCount(target.session, target.binding);
      return { ...result, before: before >= 0 ? before : result.before, after, trimmed: before >= 0 && after >= 0 ? Math.max(0, before - after) : result.trimmed };
    }

    /**
     * Schedule `fn` at a frame/idle boundary. Returns a cancel function that cancels whichever phase is pending.
     * Uses rAF -> requestIdleCallback when available (visible windows) and falls back to a short timer otherwise.
     */
    function scheduleAtIdle(fn) {
      const win = typeof window !== 'undefined' ? window : undefined;
      if (!win) return () => {};
      let rafId = null, idleId = null, timerId = null, cancelled = false;
      const canRaf = typeof win.requestAnimationFrame === 'function' && typeof win.cancelAnimationFrame === 'function';
      const canIdle = typeof win.requestIdleCallback === 'function' && typeof win.cancelIdleCallback === 'function';
      const run = () => { if (!cancelled) fn(); };
      const queueIdle = () => {
        if (cancelled) return;
        if (canIdle) {
          idleId = win.requestIdleCallback(() => { idleId = null; run(); }, { timeout: IDLE_CALLBACK_TIMEOUT_MS });
        } else if (typeof win.setTimeout === 'function') {
          timerId = win.setTimeout(() => { timerId = null; run(); }, 32);
        } else {
          run();
        }
      };
      if (canRaf) {
        rafId = win.requestAnimationFrame(() => { rafId = null; queueIdle(); });
      } else {
        queueIdle();
      }
      return () => {
        cancelled = true;
        try {
          if (rafId !== null && canRaf) win.cancelAnimationFrame(rafId);
          if (idleId !== null && canIdle) win.cancelIdleCallback(idleId);
          if (timerId !== null && typeof win.clearTimeout === 'function') win.clearTimeout(timerId);
        } catch { /* ignore */ }
        rafId = idleId = timerId = null;
      };
    }

    function useToggle(setter) {
      const [busy, setBusy] = React.useState(false);
      const [failed, setFailed] = React.useState(false);
      const change = React.useCallback((next) => {
        if (busy) return;
        setBusy(true); setFailed(false);
        void (async () => {
          try { await setter(next); } catch { setFailed(true); } finally { setBusy(false); }
        })();
      }, [busy, setter]);
      return { busy, failed, change };
    }

    function toggleRow({ field, row, title, description, checked, toggle, t }) {
      return h('div', { key: field, 'data-dsh-silky': row, 'data-field': field, style: rowStyle },
        h('div', { style: labelStyle },
          h('div', { style: titleStyle }, title), h('div', { style: descriptionStyle }, description),
          toggle.failed && h('div', { role: 'alert', style: errorStyle }, t('settings.error'))),
        h(Switch, { checked, disabled: toggle.busy, label: title, onChange: toggle.change }));
    }

    function SilkySettings({ useEnabled, setEnabled, t }) {
      const enabled = useEnabled((value) => value !== false);
      const toggle = useToggle(setEnabled);
      return toggleRow({ field: 'enabled', row: 'settings-row', title: t('settings.title'), description: t('settings.description'), checked: enabled, toggle, t });
    }

    function SilkyPluginSettings({ view, useEnabled, setEnabled, useAutoTrim, setAutoTrim, useIdlePause, setIdlePause, usePrewarm, setPrewarm, t }) {
      const enabled = useEnabled((value) => value !== false);
      const autoTrim = useAutoTrim((value) => value !== false);
      const idlePause = useIdlePause((value) => value !== false);
      const prewarm = usePrewarm((value) => value !== false);
      const enabledToggle = useToggle(setEnabled);
      const autoTrimToggle = useToggle(setAutoTrim);
      const idlePauseToggle = useToggle(setIdlePause);
      const prewarmToggle = useToggle(setPrewarm);
      if (view === 'summary') return null;
      return h('div', { 'data-dsh-silky': 'plugin-settings', style: { display: 'flex', flexDirection: 'column' } },
        toggleRow({ field: 'enabled', row: 'plugin-setting', title: t('detail.enabled.title'), description: t('detail.enabled.description'), checked: enabled, toggle: enabledToggle, t }),
        toggleRow({ field: 'autoTrim', row: 'plugin-setting', title: t('detail.autoTrim.title'), description: t('detail.autoTrim.description'), checked: autoTrim, toggle: autoTrimToggle, t }),
        toggleRow({ field: 'idlePause', row: 'plugin-setting', title: t('detail.idlePause.title'), description: t('detail.idlePause.description'), checked: idlePause, toggle: idlePauseToggle, t }),
        toggleRow({ field: 'prewarm', row: 'plugin-setting', title: t('detail.prewarm.title'), description: t('detail.prewarm.description'), checked: prewarm, toggle: prewarmToggle, t }),
        h('div', { style: noteStyle }, t('detail.note')));
    }

    const inject = ['slots', 'locale', 'configForms'];

    function apply(ctx, config) {
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-silky: dictionaries');
      const defaults = { enabled: true, autoTrim: true, idlePause: true, prewarm: true };
      const preferences = Object.fromEntries(Object.entries(defaults).map(([field, fallback]) => [field, resolvePreference(config, field, fallback)]));
      const hooks = Object.fromEntries(Object.entries(preferences).map(([field, preference]) => [field, preference.ref]));
      const form = ctx.configForms.get(NS);
      const setters = Object.fromEntries(Object.entries(preferences).map(([field, preference]) => [field, preference.synced !== null
        ? async (next) => { if (!await form.set(field, next)) throw new Error('setting was not accepted'); }
        : async (next) => { preference.ref.set(next); }]));
      const enabledNow = () => preferences.enabled.ref.getSnapshot() !== false;
      const doc = typeof document !== 'undefined' && document !== null ? document : undefined;
      const root = doc?.documentElement;

      ctx.effect(() => {
        if (!doc) return undefined;
        const style = doc.createElement('style');
        style.id = STYLE_ID; style.textContent = CSS;
        (doc.head ?? doc.documentElement).appendChild(style);
        return () => style.remove();
      }, 'dsh-silky: style');

      ctx.effect(() => {
        const sync = () => setRootSwitch(enabledNow(), doc);
        sync();
        const unsubscribe = preferences.enabled.ref.subscribe(sync);
        return () => {
          try { if (typeof unsubscribe === 'function') unsubscribe(); else if (unsubscribe && typeof unsubscribe.dispose === 'function') unsubscribe.dispose(); } catch {}
          setRootSwitch(false, doc);
        };
      }, 'dsh-silky: root switch');

      // Background pause: pause immediately once hidden; when becoming visible, let the first frame paint
      // before unpausing so the resume style recalc never lands on the critical first foreground paint.
      ctx.effect(() => {
        if (!doc || !root) return undefined;
        const win = typeof window !== 'undefined' ? window : undefined;
        let cancelled = false;
        let rafId = null, timerId = null;
        const cancelPendingResume = () => {
          try {
            if (rafId !== null && win && typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(rafId);
            if (timerId !== null && win && typeof win.clearTimeout === 'function') win.clearTimeout(timerId);
          } catch { /* ignore */ }
          rafId = timerId = null;
        };
        const applyIdleState = () => {
          try {
            if (cancelled) return;
            const hidden = doc.visibilityState === 'hidden' || doc.hidden === true;
            const on = enabledNow() && preferences.idlePause.ref.getSnapshot() !== false && hidden;
            if (on) {
              cancelPendingResume();
              root.setAttribute(IDLE_ATTR, 'on');
            } else if (root.getAttribute(IDLE_ATTR) === 'on') {
              cancelPendingResume();
              const finish = () => { timerId = null; if (!cancelled) root.removeAttribute(IDLE_ATTR); };
              if (win && typeof win.requestAnimationFrame === 'function' && typeof win.setTimeout === 'function') {
                rafId = win.requestAnimationFrame(() => {
                  rafId = null;
                  if (cancelled) return;
                  timerId = win.setTimeout(finish, 0);
                });
              } else if (win && typeof win.setTimeout === 'function') {
                timerId = win.setTimeout(finish, 16);
              } else {
                root.removeAttribute(IDLE_ATTR);
              }
            }
          } catch { /* ignore */ }
        };
        applyIdleState();
        const offEnabled = preferences.enabled.ref.subscribe(applyIdleState);
        const offIdle = preferences.idlePause.ref.subscribe(applyIdleState);
        if (typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', applyIdleState);
        return () => {
          cancelled = true;
          cancelPendingResume();
          try { if (typeof offEnabled === 'function') offEnabled(); } catch {}
          try { if (typeof offIdle === 'function') offIdle(); } catch {}
          if (typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', applyIdleState);
          try { root.removeAttribute(IDLE_ATTR); } catch {}
        };
      }, 'dsh-silky: idle pause');

      // Frame-aware smart trim guard.
      ctx.effect(() => {
        if (!doc || typeof doc.addEventListener !== 'function') return undefined;
        const win = typeof window !== 'undefined' ? window : undefined;
        if (win === undefined) return undefined;
        const currentSource = currentSessionAdapter(ctx)?.current;
        let lastInteractionAt = 0;
        let lastSwitchAt = Date.now();
        let disposed = false;
        let cancelScheduled = null;
        let runEndTimer = null;
        let watchedSession = null;
        let watchedRunning = false;
        let unsubSession = null;
        const perSession = new Map();

        const clearRunEndTimer = () => {
          if (runEndTimer !== null && typeof win.clearTimeout === 'function') {
            try { win.clearTimeout(runEndTimer); } catch { /* ignore */ }
          }
          runEndTimer = null;
        };
        const cancelPending = () => {
          if (typeof cancelScheduled === 'function') {
            try { cancelScheduled(); } catch { /* ignore */ }
          }
          cancelScheduled = null;
        };
        let pointerHeld = false;
        const bumpInteraction = () => {
          if (disposed) return;
          lastInteractionAt = Date.now();
          cancelPending();
        };
        const onPointerDown = () => { pointerHeld = true; bumpInteraction(); };
        const onPointerUp = () => { pointerHeld = false; bumpInteraction(); };
        const onPointerMove = () => { if (pointerHeld) bumpInteraction(); };
        const events = ['wheel', 'keydown', 'touchstart', 'touchmove'];
        const pointerEvents = [['pointerdown', onPointerDown], ['pointerup', onPointerUp], ['pointercancel', onPointerUp], ['pointermove', onPointerMove]];
        for (const type of events) {
          try { doc.addEventListener(type, bumpInteraction, { passive: true }); } catch { doc.addEventListener(type, bumpInteraction); }
        }
        for (const [type, fn] of pointerEvents) {
          try { doc.addEventListener(type, fn, { passive: true }); } catch { doc.addEventListener(type, fn); }
        }
        const removeInputListeners = () => {
          for (const type of events) { try { doc.removeEventListener(type, bumpInteraction); } catch {} }
          for (const [type, fn] of pointerEvents) { try { doc.removeEventListener(type, fn); } catch {} }
        };

        const quietGate = (target, view, now) => {
          const retained = readConversationRetention(ctx, target.id);
          const quiet = sessionQuietForBufferOlder(target.session, {
            retainedConversation: retained,
            motion: view.motion,
            followingTail: view.followingTail,
          });
          if (!quiet.ok) return { ok: false, quiet };
          const entry = perSession.get(target.id);
          const lastAttemptAt = entry?.lastAttemptAt ?? 0;
          const lastErrorAt = entry?.lastErrorAt ?? 0;
          const lastNoopAt = entry?.lastNoopAt ?? 0;
          const noopGapOk = lastNoopAt === 0 || now - lastNoopAt >= NOOP_RETRY_MS;
          const eventsCount = publishedEventCount(target.session, target.binding);
          if (eventsCount >= 0 && eventsCount < TRIM_MIN_EVENTS) return { ok: false, quiet };
          return {
            ok: noopGapOk && shouldTrim({
              ...view,
              enabled: enabledNow() && preferences.autoTrim.ref.getSnapshot() !== false,
              running: quiet.running,
              historyIdle: quiet.historyIdle,
              pendingSubmissions: quiet.pending === true,
              retainedConversation: retained !== false,
              documentHidden: false,
              ...(eventsCount >= 0 ? { events: eventsCount } : {}),
            }, { now, lastAttemptAt, lastErrorAt, lastInteractionAt }),
            quiet,
          };
        };

        const MIN_QUIET_MS = Math.min(QUIET_INTERACTION_MS, TRIM_URGENT_QUIET_MS);
        const runTrimNow = (expectedId) => {
          cancelScheduled = null;
          try {
            if (disposed || !enabledNow() || preferences.autoTrim.ref.getSnapshot() === false) return;
            if (pointerHeld) return;
            const isHidden = doc.visibilityState === 'hidden' || doc.hidden === true;
            if (isHidden) return;
            const now = Date.now();
            // Only the shortest quiet window is checked here; the full adaptive quiet check runs in shouldTrim below.
            if (now - lastInteractionAt < MIN_QUIET_MS) return;
            if (now - lastSwitchAt < QUIET_INTERACTION_MS) return;
            const target = activeTrimTarget(ctx);
            if (target === null || (expectedId !== undefined && target.id !== expectedId)) return;
            const view = readViewState(doc);
            const gate = quietGate(target, view, now);
            if (!gate.ok) return;
            const execute = () => trimSessionWindow(target.session);
            const result = typeof React.startTransition === 'function'
              ? (() => { let out; React.startTransition(() => { out = execute(); }); return out ?? { ok: false, reason: 'deferred', trimmed: 0 }; })()
              : execute();
            const end = Date.now();
            let entry = perSession.get(target.id) ?? { lastAttemptAt: 0, lastErrorAt: 0, lastNoopAt: 0 };
            if (result.reason === 'error') {
              entry = { ...entry, lastErrorAt: end };
            } else if (result.reason === 'noop') {
              entry = { ...entry, lastNoopAt: end };
            } else {
              entry = { lastAttemptAt: end, lastErrorAt: 0, lastNoopAt: 0 };
            }
            perSession.set(target.id, entry);
            if (perSession.size > 64) {
              const firstKey = perSession.keys().next().value;
              perSession.delete(firstKey);
            }
          } catch {
            try {
              const target = activeTrimTarget(ctx);
              if (target !== null) {
                const prev = perSession.get(target.id) ?? { lastAttemptAt: 0, lastNoopAt: 0 };
                perSession.set(target.id, { ...prev, lastErrorAt: Date.now() });
              }
            } catch { /* ignore */ }
          }
        };

        const tick = () => {
          try {
            if (disposed || !enabledNow() || preferences.autoTrim.ref.getSnapshot() === false) return;
            if (pointerHeld) return;
            if (doc.visibilityState === 'hidden' || doc.hidden === true) return;
            const now = Date.now();
            // Pure timestamp and memory checks first — no DOM access unless potentially ready.
            if (now - lastInteractionAt < MIN_QUIET_MS) return;
            if (now - lastSwitchAt < QUIET_INTERACTION_MS) return;
            if (cancelScheduled !== null) return;
            const target = activeTrimTarget(ctx);
            if (target === null) return;
            const retained = readConversationRetention(ctx, target.id);
            const quiet = sessionQuietForBufferOlder(target.session, { retainedConversation: retained });
            if (!quiet.ok) return;
            const entry = perSession.get(target.id);
            const lastAttemptAt = entry?.lastAttemptAt ?? 0;
            if (lastAttemptAt > 0 && now - lastAttemptAt < TRIM_COOLDOWN_MS) return;
            const lastErrorAt = entry?.lastErrorAt ?? 0;
            if (lastErrorAt > 0 && now - lastErrorAt < ERROR_BACKOFF_MS) return;
            const lastNoopAt = entry?.lastNoopAt ?? 0;
            if (lastNoopAt > 0 && now - lastNoopAt < NOOP_RETRY_MS) return;
            const eventsCount = publishedEventCount(target.session, target.binding);
            if (eventsCount >= 0 && eventsCount < TRIM_MIN_EVENTS) return;
            // Adaptive quiet check still uses only memory timestamps: huge windows may trim after 1.2s quiet,
            // ordinary windows need the full 4s. This happens before any DOM query.
            const neededQuiet = eventsCount >= TRIM_URGENT_EVENTS ? MIN_QUIET_MS : QUIET_INTERACTION_MS;
            if (now - lastInteractionAt < neededQuiet) return;
            // Only now touch DOM, with at most 4 O(1) early-exit queries.
            const view = readViewState(doc);
            if (!shouldTrim({
              ...view,
              enabled: true,
              running: quiet.running,
              historyIdle: quiet.historyIdle,
              pendingSubmissions: quiet.pending === true,
              retainedConversation: retained !== false,
              documentHidden: false,
              ...(eventsCount >= 0 ? { events: eventsCount } : {}),
            }, { now, lastAttemptAt, lastErrorAt, lastInteractionAt })) return;
            cancelScheduled = scheduleAtIdle(() => { runTrimNow(target.id); });
          } catch { /* guard never throws */ }
        };

        // Watch active session `running` transitions so that right after a long run settles, its grown window is reclaimed.
        const bindSessionWatcher = () => {
          try {
            const target = activeTrimTarget(ctx);
            const nextSession = target?.session;
            if (nextSession === watchedSession) return;
            if (typeof unsubSession === 'function') { try { unsubSession(); } catch { /* ignore */ } }
            unsubSession = null;
            watchedSession = nextSession ?? null;
            watchedRunning = watchedSession ? sessionSnapshotOf(watchedSession)?.running === true : false;
            if (watchedSession && typeof watchedSession.subscribe === 'function') {
              const sub = watchedSession.subscribe(() => {
                try {
                  if (disposed) return;
                  const isRunning = sessionSnapshotOf(watchedSession)?.running === true;
                  const justFinished = watchedRunning && !isRunning;
                  watchedRunning = isRunning;
                  if (justFinished) {
                    clearRunEndTimer();
                    if (typeof win.setTimeout === 'function') {
                      const sid = target?.id ?? watchedSession;
                      runEndTimer = win.setTimeout(() => {
                        runEndTimer = null;
                        const resolved = activeTrimTarget(ctx);
                        if (disposed || resolved === null) return;
                        if (resolved.session !== watchedSession && resolved.id !== sid) return;
                        tick();
                      }, POST_RUN_SETTLE_MS);
                    }
                  }
                } catch { /* ignore */ }
              });
              unsubSession = typeof sub === 'function' ? sub : (sub && typeof sub.dispose === 'function' ? () => sub.dispose() : null);
            }
          } catch { /* ignore */ }
        };
        bindSessionWatcher();

        let offCurrent = null;
        if (currentSource && typeof currentSource.subscribe === 'function') {
          try {
            const sub = currentSource.subscribe(() => {
              if (disposed) return;
              cancelPending();
              clearRunEndTimer();
              lastSwitchAt = Date.now();
              lastInteractionAt = lastSwitchAt;
              bindSessionWatcher();
            });
            offCurrent = typeof sub === 'function' ? sub : (sub && typeof sub.dispose === 'function' ? () => sub.dispose() : null);
          } catch { offCurrent = null; }
        }

        if (typeof win.setInterval !== 'function') return () => {
          disposed = true;
          cancelPending();
          clearRunEndTimer();
          if (unsubSession) { try { unsubSession(); } catch { /* ignore */ } }
          if (offCurrent) { try { offCurrent(); } catch { /* ignore */ } }
          removeInputListeners();
        };
        const timer = win.setInterval(() => {
          bindSessionWatcher();
          tick();
        }, GUARD_INTERVAL_MS);
        return () => {
          disposed = true;
          cancelPending();
          clearRunEndTimer();
          if (unsubSession) { try { unsubSession(); } catch { /* ignore */ } }
          if (offCurrent) { try { offCurrent(); } catch { /* ignore */ } }
          removeInputListeners();
          try { if (typeof win.clearInterval === 'function') win.clearInterval(timer); } catch {}
        };
      }, 'dsh-silky: idle smart trim guard');

      const slot = (name, options, component) => ctx.slots.inject(name, () => ctx.slots.register({ name, locale: NS, ...options }, component));
      slot('plugins.bundle.config', {
        key: 'dsh-silky', inject: () => ({
          hooks,
          setEnabled: setters.enabled, setAutoTrim: setters.autoTrim, setIdlePause: setters.idlePause, setPrewarm: setters.prewarm,
        }),
      }, SilkyPluginSettings);
      slot('settings.general.group.interaction.item', { id: 'dsh-silky', order: 11, inject: () => ({ hooks, setEnabled: setters.enabled }) }, SilkySettings);
    }

    return {
      inject, apply, buildCss, readViewState, shouldTrim, trimActiveSession, trimSessionWindow,
      activeTrimTarget, sessionQuietForBufferOlder, publishedEventCount, readConversationRetention,
      scheduleAtIdle, setRootSwitch, planStepTrim, canStepTrim, stepTrimSession,
      ROW_ESTIMATE_PX, INNER_ROW_ESTIMATE_PX, ROOT_ATTR, STYLE_ID, IDLE_ATTR, MOTION_SELECTOR, ROW_SELECTOR, MAIN_FLOW_SELECTOR,
      TRIM_MIN_EVENTS, TRIM_MIN_ROWS, TRIM_KEEP_EVENTS, TRIM_KEEP_STEPS, TRIM_MIN_CUT_EVENTS, TRIM_MIN_CUT_RATIO,
      TRIM_URGENT_EVENTS, TRIM_URGENT_QUIET_MS, TRIM_COOLDOWN_MS, NOOP_RETRY_MS, ERROR_BACKOFF_MS, QUIET_INTERACTION_MS,
      GUARD_INTERVAL_MS, POST_RUN_SETTLE_MS, IDLE_CALLBACK_TIMEOUT_MS, NS,
    };
  },
});
