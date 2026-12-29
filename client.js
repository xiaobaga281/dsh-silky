/**
 * Client half (0.5.0): strictly non-invasive.
 * 1) Pure CSS `content-visibility: auto` skips layout/paint of off-screen chat rows without touching React components or fold DOM.
 * 2) Smart trim calls ONLY the official `session.bufferOlder()` public method, and only while the active session is truly idle
 *    (not running, not paging history, no fold motion, at bottom, user inactive for a while). Never touches private session fields.
 * 3) Background idle pause pauses only looping decorative CSS animations while hidden, never CSS transitions.
 * No component wrapping, no MutationObserver/IntersectionObserver, no extra session retain/prefetch, no private state edits.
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
    /** Live published-window event count at or above which smart trim may release an older prefix. */
    const TRIM_MIN_EVENTS = 1200;
    /** Fallback row count gate when the live event count is unavailable. */
    const TRIM_MIN_ROWS = 320;
    /** Minimum gap between two automatic trim attempts. */
    const TRIM_COOLDOWN_MS = 45000;
    /** Backoff after a failed trim attempt so an unexpected error can never repeat quickly. */
    const ERROR_BACKOFF_MS = 300000;
    /** How long the user must not scroll, click, type or touch before trimming is allowed. */
    const QUIET_INTERACTION_MS = 10000;
    /** How often the idle guard checks the active chat view (first line returns while hidden or on cooldown). */
    const GUARD_INTERVAL_MS = 10000;

    const ROW_SELECTOR = '[data-chat-flow-key]:not([hidden]), [data-chat-group-key]:not([hidden])';
    /** Rows or groups actually carrying a motion attribute (excluding hidden leftovers). A bare running column does not count. */
    const MOTION_SELECTOR = '[data-chat-flow-key][data-chat-motion]:not([hidden]), [data-chat-group-key][data-chat-motion]:not([hidden]), [data-chat-motion="collapse"]:not([hidden]), [data-chat-motion="reveal"]:not([hidden])';

    const zh = {
      'settings.title': '丝滑会话',
      'settings.description': '长会话、长跑、切换会话更顺滑，不改会话内容与折叠动画',
      'settings.error': '未能保存设置，请稍后重试',
      'detail.enabled.title': '离屏消息跳过排版',
      'detail.enabled.description': '屏幕外的消息行暂不排版绘制，滚到附近自动显示，动画中的行不处理',
      'detail.autoTrim.title': '会话空闲时智能瘦身',
      'detail.autoTrim.description': '空闲时自动把旧内容收进「加载更早」，留在内存里，往上翻即可展开',
      'detail.prewarm.title': '启动后预热最近会话',
      'detail.prewarm.description': '启动后在后台预读最近一个历史会话，首次点开更快',
      'detail.idlePause.title': '窗口在后台时暂停装饰动效',
      'detail.idlePause.description': '切到后台只暂停闪光、转圈等循环动画，不影响过渡效果',
      'detail.note': '只调整渲染与窗口回收时机，不改会话记录、不包装组件；关闭开关或停用插件立即恢复。',
    };
    const en = {
      'settings.title': 'Silky chat',
      'settings.description': 'Smoother long chats, long runs and session switches — without touching chat records or fold animations',
      'settings.error': 'Could not save the setting. Try again.',
      'detail.enabled.title': 'Skip layout for off-screen rows',
      'detail.enabled.description': 'Off-screen message rows skip layout and paint until scrolled near; rows in motion are left untouched',
      'detail.autoTrim.title': 'Smart trim when session is idle',
      'detail.autoTrim.description': 'Moves older turns into Load earlier when idle — kept in memory, scroll up to expand',
      'detail.prewarm.title': 'Preload the latest chat after startup',
      'detail.prewarm.description': 'Preloads the latest historical session in the background for a faster first open',
      'detail.idlePause.title': 'Pause decorative motion in background',
      'detail.idlePause.description': 'Pauses looping shimmer/spinner animations when hidden; transitions unaffected',
      'detail.note': 'Changes rendering and window-release timing only — no chat records altered, no components wrapped. Turn a switch off or disable the plugin to restore defaults immediately.',
    };

    /**
     * Off-screen chat rows skip layout and paint lazily. Each row remembers its last real height (`auto`)
     * and uses a small estimate before first measurement. Rows or groups carrying `data-chat-motion`
     * (and their nested rows) always use full layout so fold measurements stay exact.
     */
    function buildCss(rowEstimate = ROW_ESTIMATE_PX) {
      const estimate = Number.isFinite(rowEstimate) && rowEstimate > 0 ? Math.round(rowEstimate) : ROW_ESTIMATE_PX;
      const scope = `html[${ROOT_ATTR}="on"]`;
      const flowScope = `${scope} [data-chat-flow]`;
      const skip = [
        `${flowScope} [data-chat-flow-key]:not([hidden]):not([data-chat-motion])`,
        `${flowScope} [data-chat-group-key]:not([hidden]):not([data-chat-motion])`,
      ].join(',');
      const full = [
        `${flowScope} [data-chat-flow-key][data-chat-motion]:not([hidden])`,
        `${flowScope} [data-chat-group-key][data-chat-motion]:not([hidden])`,
        `${flowScope} [data-chat-flow-key][data-chat-motion] [data-chat-flow-key]:not([hidden])`,
        `${flowScope} [data-chat-flow-key][data-chat-motion] [data-chat-group-key]:not([hidden])`,
        `${flowScope} [data-chat-group-key][data-chat-motion] [data-chat-flow-key]:not([hidden])`,
        `${flowScope} [data-chat-group-key][data-chat-motion] [data-chat-group-key]:not([hidden])`,
        `${flowScope} [data-chat-motion] [data-chat-flow-key]:not([hidden])`,
        `${flowScope} [data-chat-motion] [data-chat-group-key]:not([hidden])`,
      ].join(',');
      const idleScope = `html[${ROOT_ATTR}="on"][${IDLE_ATTR}="on"]`;
      const idleAnimations = [
        `${idleScope} [class*="shimmer"]`,
        `${idleScope} [class*="Spinner"]`,
        `${idleScope} [class*="spinner"]`,
        `${idleScope} [class*="loading"]`,
        `${idleScope} [class*="pulse"]`,
      ].join(',');
      return `/* dsh-silky: off-screen chat rows skip layout and paint */`
        + `${skip}{content-visibility:auto;contain-intrinsic-size:auto ${estimate}px}`
        + `/* dsh-silky: rows in fold/collapse/reveal motion keep full layout */`
        + `${full}{content-visibility:visible}`
        + `/* dsh-silky: hidden window pauses looping decorative animations only, never transitions */`
        + `${idleAnimations}{animation-play-state:paused!important}`;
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
      return { present: false, rows: 0, followingTail: false, motion: false, historyEdge: false, historyBusy: false };
    }

    /** Read-only snapshot of the mounted chat view using DSH's own data attributes. */
    function readViewState(doc) {
      try {
        if (doc === null || typeof doc !== 'object' || typeof doc.querySelector !== 'function') return noView();
        const flow = doc.querySelector('[data-chat-flow]');
        if (flow === null || typeof flow === 'undefined') return noView();
        const list = typeof flow.querySelectorAll === 'function' ? flow.querySelectorAll(ROW_SELECTOR) : null;
        const rows = list !== null && typeof list === 'object' && typeof list.length === 'number' ? list.length : 0;
        const follow = doc.querySelector('[data-chat-following-tail]');
        const edge = doc.querySelector('[data-chat-history]');
        const moving = doc.querySelector(MOTION_SELECTOR);
        const edgeState = edge !== null && typeof edge !== 'undefined' && typeof edge.getAttribute === 'function'
          ? edge.getAttribute('data-chat-history')
          : null;
        return {
          present: true,
          rows,
          followingTail: follow !== null && typeof follow !== 'undefined',
          motion: moving !== null && typeof moving !== 'undefined',
          historyEdge: edge !== null && typeof edge !== 'undefined',
          historyBusy: edgeState !== null && edgeState !== 'idle' && edgeState !== '',
        };
      } catch { return noView(); }
    }

    /**
     * Pure predicate: may smart trim run right now?
     * Requires the plugin switch, visible document, chat present, at bottom, no fold motion,
     * no history paging, session not running, no pending submissions, user idle long enough,
     * live window above threshold, and cooldown/error backoff satisfied.
     */
    function shouldTrim(state, timing = {}) {
      try {
        if (state === null || typeof state !== 'object' || state.present !== true) return false;
        if (state.enabled !== true) return false;
        if (state.followingTail !== true) return false;
        if (state.motion === true || state.historyBusy === true) return false;
        if (state.running === true || state.running === undefined) return false;
        if (state.pendingSubmissions === true) return false;
        if (state.historyIdle === false) return false;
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
        const quietMs = Number.isFinite(timing.quietMs) ? timing.quietMs : QUIET_INTERACTION_MS;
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
      try { return ctx !== null && typeof ctx === 'object' && typeof ctx.get === 'function' ? ctx.get(name) : undefined; } catch { return undefined; }
    }

    /** Resolves the current main-view session via the existing UI binding without retaining anything extra. */
    function activeTrimTarget(ctx) {
      try {
        const sessions = serviceOf(ctx, 'sessions');
        const uiSession = serviceOf(ctx, 'uiSession');
        const source = uiSession?.adapter?.current;
        const snapshot = source !== null && typeof source === 'object' && typeof source.getSnapshot === 'function' ? source.getSnapshot() : undefined;
        const id = snapshot !== null && typeof snapshot === 'object' && typeof snapshot.key === 'string' ? snapshot.key : undefined;
        if (id === undefined || id === '') return null;
        if (sessions === null || typeof sessions !== 'object' || typeof sessions.binding !== 'function') return null;
        const binding = sessions.binding(id);
        const session = binding?.session;
        if (session === null || typeof session !== 'object') return null;
        return { id, session, binding };
      } catch { return null; }
    }

    function sessionSnapshotOf(session) {
      try {
        if (session === null || typeof session !== 'object' || typeof session.getSnapshot !== 'function') return undefined;
        return session.getSnapshot();
      } catch { return undefined; }
    }

    /** Read-only session idle check built on public Session.getSnapshot() fields. */
    function sessionQuietForBufferOlder(session) {
      try {
        if (session === null || typeof session !== 'object' || typeof session.bufferOlder !== 'function') {
          return { ok: false, running: true, reason: 'no-method' };
        }
        const snap = sessionSnapshotOf(session);
        if (snap === undefined || snap === null || typeof snap !== 'object') return { ok: false, running: true, reason: 'no-snapshot' };
        const historyLoadStatus = snap.historyLoadStatus;
        const historyIdle = historyLoadStatus === undefined || historyLoadStatus === 'idle';
        const pending = Array.isArray(snap.pendingSubmissions) && snap.pendingSubmissions.length > 0;
        const running = snap.running === true;
        const ok = running === false
          && snap.openState === 'open'
          && snap.loadingOlder !== true
          && historyIdle
          && snap.removed !== true
          && snap.awaitingFirstTurn !== true
          && !pending;
        return { ok, running, historyIdle, pending, historyLoadStatus, openState: snap.openState, reason: ok ? 'idle' : 'busy' };
      } catch { return { ok: false, running: true, reason: 'error' }; }
    }

    function publishedEventCount(session, binding) {
      const fromBinding = (() => {
        try {
          const snap = binding?.eventSource?.getSnapshot?.();
          if (snap !== null && typeof snap === 'object' && Array.isArray(snap.entries)) return snap.entries.length;
        } catch { /* ignore */ }
        return -1;
      })();
      if (fromBinding >= 0) return fromBinding;
      try {
        const snap = session?.eventSource?.getSnapshot?.();
        return Array.isArray(snap?.entries) ? snap.entries.length : -1;
      } catch { return -1; }
    }

    /**
     * Calls ONLY the official public `session.bufferOlder()` method.
     * DSH's own method consumes any pending arrived page, verifies open state and paging idle,
     * cuts at an official turn boundary and buffers older entries locally for instant paging back.
     * This function never reads or writes session.baseSeq, hasMore, historyWasPartial, eventSource.replace,
     * events.bufferOlder or notifier — all bookkeeping belongs to DSH itself.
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
      if (after >= before) return { ok: false, reason: 'noop', before, after, trimmed: 0 };
      return { ok: true, reason: 'trimmed', before, after, trimmed: before - after };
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

      ctx.effect(() => {
        if (!doc || !root) return undefined;
        const sync = () => {
          try {
            const hidden = doc.visibilityState === 'hidden' || doc.hidden === true;
            const on = enabledNow() && preferences.idlePause.ref.getSnapshot() !== false && hidden;
            if (on) root.setAttribute(IDLE_ATTR, 'on');
            else root.removeAttribute(IDLE_ATTR);
          } catch { /* ignore */ }
        };
        sync();
        const offEnabled = preferences.enabled.ref.subscribe(sync);
        const offIdle = preferences.idlePause.ref.subscribe(sync);
        if (typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', sync);
        return () => {
          try { if (typeof offEnabled === 'function') offEnabled(); } catch {}
          try { if (typeof offIdle === 'function') offIdle(); } catch {}
          if (typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', sync);
          try { root.removeAttribute(IDLE_ATTR); } catch {}
        };
      }, 'dsh-silky: idle pause');

      ctx.effect(() => {
        if (!doc || typeof doc.addEventListener !== 'function') return undefined;
        let lastInteractionAt = 0;
        const bump = () => { lastInteractionAt = Date.now(); };
        const events = ['wheel', 'pointerdown', 'keydown', 'touchstart'];
        for (const type of events) doc.addEventListener(type, bump, { passive: true });
        let lastAttemptAt = 0;
        let lastErrorAt = 0;
        const tick = () => {
          try {
            if (!enabledNow() || preferences.autoTrim.ref.getSnapshot() === false) return;
            if (doc.visibilityState === 'hidden' || doc.hidden === true) return;
            const now = Date.now();
            if (lastAttemptAt > 0 && now - lastAttemptAt < TRIM_COOLDOWN_MS) return;
            if (lastErrorAt > 0 && now - lastErrorAt < ERROR_BACKOFF_MS) return;
            if (lastInteractionAt > 0 && now - lastInteractionAt < QUIET_INTERACTION_MS) return;
            // Cheap read-only session checks before touching the DOM.
            const target = activeTrimTarget(ctx);
            if (target === null) return;
            const quiet = sessionQuietForBufferOlder(target.session);
            if (!quiet.ok) return;
            const eventsCount = publishedEventCount(target.session, target.binding);
            if (eventsCount >= 0 && eventsCount < TRIM_MIN_EVENTS) return;
            const view = readViewState(doc);
            const ok = shouldTrim({
              ...view,
              enabled: true,
              running: quiet.running,
              historyIdle: quiet.historyIdle,
              pendingSubmissions: quiet.pending === true,
              documentHidden: false,
              ...(eventsCount >= 0 ? { events: eventsCount } : {}),
            }, { now, lastAttemptAt, lastErrorAt, lastInteractionAt });
            if (!ok) return;
            lastAttemptAt = now;
            // Official method handles consumeOlder(), paging guards and durable turn-aligned cuts itself.
            target.session.bufferOlder();
          } catch {
            try { lastErrorAt = Date.now(); } catch { /* ignore */ }
          }
        };
        const host = typeof window !== 'undefined' && window !== null && typeof window.setInterval === 'function' ? window : undefined;
        if (host === undefined) return undefined;
        const timer = host.setInterval(tick, GUARD_INTERVAL_MS);
        return () => {
          for (const type of events) { try { doc.removeEventListener(type, bump, { passive: true }); } catch {} }
          try { if (typeof host.clearInterval === 'function') host.clearInterval(timer); } catch {}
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
      activeTrimTarget, sessionQuietForBufferOlder, publishedEventCount, setRootSwitch,
      ROW_ESTIMATE_PX, ROOT_ATTR, STYLE_ID, IDLE_ATTR, MOTION_SELECTOR, ROW_SELECTOR,
      TRIM_MIN_EVENTS, TRIM_MIN_ROWS, TRIM_COOLDOWN_MS, ERROR_BACKOFF_MS, QUIET_INTERACTION_MS, GUARD_INTERVAL_MS, NS,
    };
  },
});
