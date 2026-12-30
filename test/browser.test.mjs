/**
 * Real Edge (Chromium) headless verification of dsh-silky 0.7.0.
 * - Zero npm dependencies: uses Node built-ins (http, child_process, fs, os, path) and global WebSocket (CDP).
 * - Never touches the user's running DSH process or screen: launches an isolated headless Edge with its own temp profile.
 * Run: node test/browser.test.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')

const EDGE_CANDIDATES = [
  process.env.DSH_SILKY_EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean)
const edgePath = EDGE_CANDIDATES.find((p) => existsSync(p))
if (!edgePath) {
  console.log('No local Edge/Chrome found; skipping browser test.')
  process.exit(0)
}

const harnessHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; background: #fff; font: 14px sans-serif; }
  .column { display: flex; flex-direction: column; align-items: stretch; width: 800px; }
  .seat { margin: 0 0 8px; border: 0.5px solid #ccc; box-sizing: border-box; }
  .body { max-height: min(400px, 50vh); overflow-y: auto; scrollbar-gutter: stable; }
  /* Mimic host's real compiled CSS module selectors for animation verification */
  .SNx2jG_markBusy::before {
    content: ''; display: block; width: 10px; height: 10px; border-radius: 50%;
    background: #2563eb; animation: mark-pulse 1s ease-in-out infinite;
  }
  .GRgSLq_sendingSpinner {
    width: 14px; height: 14px; border: 2px solid #2563eb; border-top-color: transparent;
    animation: spin 0.8s linear infinite;
  }
  .tsh .sweep, .tsh .highlight {
    display: block; height: 8px; background: #333;
    animation-duration: 1.5s; animation-delay: 0.3s; animation-iteration-count: infinite; animation-name: sweep-bg;
  }
  .GRgSLq_sendingSpinner._skeletonDemo {
    animation: skel 2s infinite;
  }
  .running-enters-slot { animation: running-in 140ms ease-out; }
  @keyframes mark-pulse { 50% { opacity: 0.35; transform: scale(1.2); } }
  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes sweep-bg { 0% { background-position: 0 0; } 100% { background-position: 120px 0; } }
  @keyframes skel { 50% { opacity: 0.5; } }
  @keyframes running-in { from { opacity: 0; } to { opacity: 1; } }
  .fadeTarget { width: 50px; height: 20px; background: #111; opacity: 1; transition: opacity 150ms linear; }
  .foldTarget { overflow: hidden; will-change: height; }
</style>
</head>
<body>
<div id="app"></div>
</body>
</html>`

const server = http.createServer((req, res) => {
  if (req.url === '/client.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
    res.end(clientSource)
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(harnessHtml)
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}/`
const tempProfile = await mkdtemp(join(tmpdir(), 'dsh-silky-edge-test-'))

let edgeProc = null
let ws = null
try {
  edgeProc = spawn(edgePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--window-size=1280,900', `--user-data-dir=${tempProfile}`, '--remote-debugging-port=0', 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for DevTools endpoint. Stderr: ${buf}`)), 30000)
    edgeProc.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) { clearTimeout(timer); resolve(m[1]) }
    })
    edgeProc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Edge exited early: ${code}`)) })
  })

  ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }) })

  let msgId = 0
  const pending = new Map()
  ws.addEventListener('message', (event) => {
    const data = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id)
      pending.delete(data.id)
      if (data.error) reject(new Error(JSON.stringify(data.error)))
      else resolve(data.result)
    }
  })
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++msgId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, ...(sessionId ? { sessionId } : {}), method, params }))
  })

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Page.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  await send('Page.navigate', { url: baseUrl }, sessionId)

  const evaluate = async (expression) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
      if (res.exceptionDetails) {
        if (/Cannot find module|not defined|loadEventFired|readyState/.test(JSON.stringify(res.exceptionDetails)) && attempt < 10) {
          await new Promise((r) => setTimeout(r, 100)); continue
        }
        throw new Error(`Browser exception: ${JSON.stringify(res.exceptionDetails)}`)
      }
      return res.result?.value
    }
    throw new Error('evaluate retries exhausted')
  }

  // Wait until document loaded.
  for (let i = 0; i < 50; i++) {
    const ready = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, sessionId)
    if (ready.result?.value === 'complete') break
    await new Promise((r) => setTimeout(r, 50))
  }

  const report = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const results = { checks: [], bench: {} };
    const check = (cond, name, detail) => {
      results.checks.push({ ok: Boolean(cond), name, detail });
      if (!cond) throw new Error('CHECK FAILED: ' + name + ' -> ' + JSON.stringify(detail));
    };

    // Capture module factory and run it with React + Switch stubs.
    let registration = null;
    const prevLoader = window.__ModuleLoader__;
    window.__ModuleLoader__ = { load(def) { registration = def; } };
    // Re-evaluate bundle via fetch+script to register fresh (it was loaded before loader stub).
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.textContent = '';
      fetch('/client.js').then((r) => r.text()).then((code) => { s.textContent = code; document.head.appendChild(s); resolve(); }).catch(reject);
    });
    const React = {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
      useCallback: (fn) => fn,
      startTransition: (fn) => fn(),
    };
    const mod = registration.factory((id) => id === 'react' ? React : { Switch: () => null });

    function makeSessionDom(withSlotWrapper = true) {
      const app = document.getElementById('app');
      app.innerHTML = '';
      const followWrap = document.createElement('div');
      followWrap.setAttribute('data-chat-following-tail', '');
      app.appendChild(followWrap);
      const column = document.createElement('div');
      column.className = 'column';
      column.setAttribute('data-chat-flow', '');
      followWrap.appendChild(column);
      let rowParent = column;
      if (withSlotWrapper) {
        // Exact DSH SlotOutlet DOM: <div data-slot="conversation.chat.flow" style="display:contents">
        const flowSlot = document.createElement('div');
        flowSlot.setAttribute('data-slot', 'conversation.chat.flow');
        flowSlot.style.display = 'contents';
        column.appendChild(flowSlot);
        rowParent = flowSlot;
      }
      return { app, column, rowParent };
    }

    // ------------------------------------------------------------------
    // 1. Off-screen top-level skipping + inner group scrollers + motion + until-found
    // ------------------------------------------------------------------
    for (const withSlot of [true, false]) {
      const label = withSlot ? '[slot-wrapper DOM]' : '[bare DOM]';
      const { column, rowParent } = makeSessionDom(withSlot);
      // Tall spacer row (no data-chat-flow-key, so not skipped itself) pushes test rows far off-screen.
      const spacer = document.createElement('div');
      spacer.style.height = '20000px';
      rowParent.appendChild(spacer);

      const mkRow = (text, heightPx, attrs = {}) => {
        const el = document.createElement('div');
        el.className = 'seat';
        el.setAttribute('data-chat-flow-key', 'k-' + Math.random().toString(36).slice(2));
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        const inner = document.createElement('div');
        inner.style.height = heightPx + 'px';
        inner.textContent = text;
        el.appendChild(inner);
        return el;
      };

      const normalFar = mkRow('normal far offscreen row', 180);
      const motionFar = mkRow('motion row', 210, { 'data-chat-motion': 'collapse' });
      const groupMotion = document.createElement('div');
      groupMotion.className = 'seat';
      groupMotion.setAttribute('data-chat-flow-key', 'group-motion');
      groupMotion.setAttribute('data-chat-group-key', 'group-motion');
      groupMotion.setAttribute('data-chat-motion', 'collapse');
      const innerFlowM = document.createElement('div');
      innerFlowM.setAttribute('data-chat-flow', '');
      const innerChildM = mkRow('inner child of motion group', 140);
      innerFlowM.appendChild(innerChildM);
      groupMotion.appendChild(innerFlowM);

      const emptyFar = mkRow('', 24, { 'data-chat-empty': '' });

      const groupTop = document.createElement('div');
      groupTop.className = 'seat';
      groupTop.setAttribute('data-chat-flow-key', 'group-top');
      groupTop.setAttribute('data-chat-group-key', 'group-top');
      const body = document.createElement('div');
      body.className = 'body';
      body.style.height = '400px';
      const nestedFlow = document.createElement('div');
      nestedFlow.setAttribute('data-step-process-content', '');
      nestedFlow.setAttribute('data-chat-flow', '');
      const innerRows = [];
      for (let i = 0; i < 10; i++) {
        const r = mkRow('group inner row ' + i, 80);
        innerRows.push(r);
        nestedFlow.appendChild(r);
      }
      body.appendChild(nestedFlow);
      groupTop.appendChild(body);

      rowParent.append(normalFar, motionFar, groupMotion, emptyFar, groupTop);
      document.documentElement.setAttribute('data-dsh-silky', 'on');
      const styleEl = document.createElement('style');
      styleEl.textContent = mod.buildCss();
      document.head.appendChild(styleEl);
      await sleep(50);

      const normalCv = getComputedStyle(normalFar);
      const normalH = normalFar.offsetHeight;
      check(normalCv.contentVisibility === 'auto' && normalH <= 78,
        label + ' off-screen plain top-level row skips layout (~72px estimate instead of 180px real)', { cv: normalCv.contentVisibility, normalH });

      const motionCv = getComputedStyle(motionFar);
      const motionH = motionFar.offsetHeight;
      check(motionCv.contentVisibility === 'visible' && motionH > 200,
        label + ' off-screen data-chat-motion row stays fully laid out', { cv: motionCv.contentVisibility, motionH });

      check(getComputedStyle(innerChildM).contentVisibility === 'visible' && innerChildM.offsetHeight >= 140,
        label + ' inner row of a motion group is never skipped', { h: innerChildM.offsetHeight });

      const innerInfos = innerRows.map((r) => ({ cv: getComputedStyle(r).contentVisibility, h: r.offsetHeight }));
      const allInnerVisible = innerInfos.every((x) => x.cv === 'visible' && Math.abs(x.h - 82) < 1);
      const scrollH = body.scrollHeight;
      check(allInnerVisible && scrollH === 900,
        label + ' inner .body scroller children untouched (scrollHeight exact 900px)', { allInnerVisible, scrollH });

      check(getComputedStyle(groupTop).contentVisibility === 'auto',
        label + ' off-screen group top card skips layout', getComputedStyle(groupTop).contentVisibility);

      check(getComputedStyle(emptyFar).containIntrinsicSize === 'none',
        label + ' data-chat-empty excluded from contain-intrinsic-size', getComputedStyle(emptyFar).containIntrinsicSize);

      column.setAttribute('data-chat-motion', '');
      await sleep(20);
      check(getComputedStyle(normalFar).contentVisibility === 'auto' && normalFar.offsetHeight <= 78,
        label + ' running column data-chat-motion still skips ordinary offscreen rows', { h: normalFar.offsetHeight });
      check(getComputedStyle(motionFar).contentVisibility === 'visible' && motionFar.offsetHeight > 200,
        label + ' running column keeps motion row fully laid out', { h: motionFar.offsetHeight });
      column.removeAttribute('data-chat-motion');

      const hiddenRow = mkRow('searchable collapsed row', 100);
      hiddenRow.setAttribute('hidden', 'until-found');
      rowParent.appendChild(hiddenRow);
      await sleep(20);
      check(getComputedStyle(hiddenRow).contentVisibility === 'hidden' && hiddenRow.getBoundingClientRect().height <= 3,
        label + ' hidden="until-found" row never overridden to visible', {
          cv: getComputedStyle(hiddenRow).contentVisibility, h: hiddenRow.getBoundingClientRect().height,
        });

      styleEl.remove();
    }

    // ------------------------------------------------------------------
    // 1b. Expanded long-run group member skipping + capped scroller untouched + real motion detection
    // ------------------------------------------------------------------
    {
      const { column, rowParent } = makeSessionDom(true);
      document.documentElement.setAttribute('data-dsh-silky', 'on');
      const styleEl = document.createElement('style');
      styleEl.textContent = mod.buildCss();
      document.head.appendChild(styleEl);

      const mkInner = (i) => {
        const r = document.createElement('div');
        r.className = 'seat';
        r.setAttribute('data-chat-flow-key', 'inner-' + i);
        const p = document.createElement('div');
        p.style.height = '80px';
        p.textContent = 'run member ' + i;
        r.appendChild(p);
        return r;
      };
      const expanded = document.createElement('div');
      expanded.setAttribute('data-chat-flow-key', 'group-expanded');
      expanded.setAttribute('data-chat-group-key', 'group-expanded');
      expanded.setAttribute('data-group-expanded-mode', '');
      const expBody = document.createElement('div');
      expBody.setAttribute('data-step-process-body', '');
      const expContent = document.createElement('div');
      expContent.setAttribute('data-step-process-content', '');
      expContent.setAttribute('data-chat-flow', '');
      const expRows = [];
      for (let i = 0; i < 100; i++) {
        const r = mkInner(i);
        expRows.push(r);
        expContent.appendChild(r);
      }
      expBody.appendChild(expContent);
      expanded.appendChild(expBody);
      rowParent.appendChild(expanded);
      await sleep(80);

      const nearH = expRows[0].offsetHeight;
      const farCv = getComputedStyle(expRows[99]).contentVisibility;
      const farH = expRows[99].offsetHeight;
      check(getComputedStyle(expRows[0]).contentVisibility === 'auto' && Math.abs(nearH - 82) < 2,
        'expanded group near viewport member renders at full ~82px height', { nearH });
      check(farCv === 'auto' && farH <= 62,
        'expanded long-run group far member row skips layout (~56px estimate instead of 80px)', { farCv, farH });

      // Real fold motion on the group must restore full layout immediately.
      expanded.setAttribute('data-chat-motion', 'reveal');
      await sleep(20);
      check(getComputedStyle(expRows[99]).contentVisibility === 'visible' && expRows[99].offsetHeight >= 78,
        'expanded group in reveal motion keeps every member fully laid out', { cv: getComputedStyle(expRows[99]).contentVisibility, h: expRows[99].offsetHeight });
      expanded.removeAttribute('data-chat-motion');
      await sleep(20);

      // Input fold batch on the column must also restore full layout for expanded members.
      column.setAttribute('data-input-fold', '');
      await sleep(20);
      check(getComputedStyle(expRows[99]).contentVisibility === 'visible' && expRows[99].offsetHeight >= 78,
        'input-fold batch disables expanded member skipping', { cv: getComputedStyle(expRows[99]).contentVisibility, h: expRows[99].offsetHeight });
      column.removeAttribute('data-input-fold');
      await sleep(20);
      check(getComputedStyle(expRows[99]).contentVisibility === 'auto' && expRows[99].offsetHeight <= 62,
        'expanded member skipping resumes after input-fold ends', { h: expRows[99].offsetHeight });

      // Column-level empty data-chat-motion (model running scope) is NOT real motion; row fold/reveal values are.
      column.setAttribute('data-chat-motion', '');
      await sleep(10);
      check(document.querySelector(mod.MOTION_SELECTOR) === null, 'column-level empty data-chat-motion is not matched as motion');
      check(mod.readViewState(document).motion === false, 'readViewState reports motion=false while model runs with only column scope');
      expRows[0].setAttribute('data-chat-motion', 'collapse');
      check(document.querySelector(mod.MOTION_SELECTOR) === expRows[0], 'row data-chat-motion="collapse" is matched');
      check(mod.readViewState(document).motion === true, 'readViewState reports motion=true for real row fold');
      expRows[0].setAttribute('data-chat-motion', 'reveal');
      check(document.querySelector(mod.MOTION_SELECTOR) === expRows[0], 'row data-chat-motion="reveal" is matched');
      expRows[0].removeAttribute('data-chat-motion');
      column.removeAttribute('data-chat-motion');

      styleEl.remove();
      document.getElementById('app').innerHTML = '';
    }

    // ------------------------------------------------------------------
    // 2. Real fold collapse + reveal transition measurement on off-screen row (after render memory)
    // ------------------------------------------------------------------
    {
      const { column } = makeSessionDom();
      document.documentElement.setAttribute('data-dsh-silky', 'on');
      const styleEl = document.createElement('style');
      styleEl.textContent = mod.buildCss();
      document.head.appendChild(styleEl);

      // Put a row off-screen but inside an UNCONTAINED wrapper? Host fold happens via user click on a visible header or fold batch.
      // Replicate host foldDriver + collapse on a row that user scrolled to / has been rendered:
      const row = document.createElement('div');
      row.className = 'seat foldTarget';
      row.setAttribute('data-chat-flow-key', 'fold-1');
      const inner = document.createElement('div');
      inner.style.height = '240px';
      inner.textContent = 'Foldable step content';
      row.appendChild(inner);
      column.appendChild(row);
      row.style.transition = 'height 160ms linear, margin-top 160ms linear, opacity 160ms linear';
      await sleep(30);
      const initialCv = getComputedStyle(row).contentVisibility;
      const measuredStart = row.offsetHeight;
      check(Math.abs(measuredStart - 242) < 2,
        'row natural height measured exactly (242px) before fold', { initialCv, measuredStart });

      // Exact host collapse sequence from flow-motion.ts: read offsetHeight & marginTop FIRST, then set dataset.chatMotion
      const height = row.offsetHeight;
      const marginTop = getComputedStyle(row).marginTop;
      row.dataset.chatMotion = 'collapse';
      check(getComputedStyle(row).contentVisibility === 'visible',
        'immediately after setting data-chat-motion, content-visibility becomes visible', getComputedStyle(row).contentVisibility);
      row.style.height = height + 'px';
      void row.offsetHeight;
      row.style.marginTop = '0px';
      row.style.opacity = '0.2';
      let sawCollapseEnd = false;
      let sawProperty = null;
      const endPromise = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 1500);
        row.addEventListener('transitionend', (ev) => {
          if (ev.propertyName === 'height') { clearTimeout(timer); sawCollapseEnd = true; sawProperty = ev.propertyName; resolve(true); }
        });
      });
      row.style.height = '0px';
      const okEnd = await endPromise;
      const duringCollapse = getComputedStyle(row).contentVisibility;
      check(okEnd && sawCollapseEnd && parseFloat(getComputedStyle(row).height) <= 2.5 && duringCollapse === 'visible',
        'collapse transition runs to 0px and fires transitionend for height (not swallowed)', { okEnd, sawProperty, duringCollapse, h: getComputedStyle(row).height });

      // Exact host reveal sequence: remove hidden state, measure, transition back
      row.style.transition = 'none';
      row.dataset.chatMotion = 'reveal';
      row.style.height = height + 'px';
      row.style.marginTop = marginTop;
      row.style.opacity = '1';
      void row.offsetHeight;
      row.style.transition = 'height 160ms linear, margin-top 160ms linear, opacity 160ms linear';
      row.style.height = height + 'px';
      let sawRevealEnd = false;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        row.addEventListener('transitionend', (ev) => {
          if (ev.propertyName === 'height') { clearTimeout(timer); sawRevealEnd = true; resolve(); }
        });
        // Trigger a real start point from 0 -> height
        row.style.transition = 'none';
        row.style.height = '0px';
        void row.offsetHeight;
        row.style.transition = 'height 160ms linear';
        row.style.height = height + 'px';
      });
      delete row.dataset.chatMotion;
      row.style.transition = '';
      row.style.height = '';
      row.style.marginTop = '';
      row.style.opacity = '';
      await sleep(30);
      check(sawRevealEnd && Math.abs(row.offsetHeight - 242) < 2 && getComputedStyle(row).contentVisibility === 'auto',
        'reveal transition completes cleanly to natural height and restores normal auto state', { sawRevealEnd, h: row.offsetHeight });
      styleEl.remove();
    }

    // ------------------------------------------------------------------
    // 3. Full plugin apply(): background pause of pseudo-elements/loops, transition survival, deferred resume, disposal
    // ------------------------------------------------------------------
    {
      makeSessionDom();
      const animBox = document.createElement('div');
      animBox.innerHTML = '<button class="SNx2jG_markBusy" aria-busy="true"></button><div class="GRgSLq_sendingSpinner"></div><span class="tsh" data-shimmer="true"><span class="sweep">x</span><span class="highlight">y</span></span><span class="running-enters-slot">enter</span><div id="fadeEl" class="fadeTarget"></div>';
      document.body.appendChild(animBox);
      const markBtn = animBox.querySelector('.SNx2jG_markBusy');
      const spinner = animBox.querySelector('.GRgSLq_sendingSpinner');
      const sweep = animBox.querySelector('.sweep');
      const entrance = animBox.querySelector('.running-enters-slot');
      const fadeEl = document.getElementById('fadeEl');

      const cleanups = [];
      const ctx = {
        effect(fn) { const c = fn(); if (typeof c === 'function') cleanups.push(c); },
        locale: { register: () => () => {} },
        configForms: { get: () => ({ set: async () => true }) },
        slots: { inject(_n, f) { f() }, register: () => () => {} },
        get: () => undefined,
      };
      mod.apply(ctx, undefined);
      await sleep(30);
      check(Boolean(document.getElementById(mod.STYLE_ID)) && document.documentElement.getAttribute(mod.ROOT_ATTR) === 'on',
        'apply injects official plugin style and sets root switch on', null);

      // Initially running.
      const markBefore = getComputedStyle(markBtn, '::before').animationPlayState;
      check(markBefore === 'running' && getComputedStyle(sweep).animationPlayState === 'running', 'decorative animations running before hide', null);

      // Simulate visibilitychange -> hidden via instance property override
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await sleep(20);
      const markAfter = getComputedStyle(markBtn, '::before').animationPlayState;
      const spinnerAfter = getComputedStyle(spinner).animationPlayState;
      const sweepAfter = getComputedStyle(sweep).animationPlayState;
      const entranceState = getComputedStyle(entrance).animationPlayState;
      check(markAfter === 'paused' && spinnerAfter === 'paused' && sweepAfter === 'paused',
        'hidden window pauses markBusy::before pseudo-element, spinner and shimmer sweep', { markAfter, spinnerAfter, sweepAfter });
      check(entranceState === 'running', 'finite entrance animation is NOT paused by background rule', entranceState);

      // Ordinary CSS transition while background-pause CSS is active must still complete & fire transitionend.
      const transEnd = new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), 1500);
        fadeEl.addEventListener('transitionend', (ev) => { if (ev.propertyName === 'opacity') { clearTimeout(t); resolve(true); } });
      });
      fadeEl.style.opacity = '0.2';
      const transOk = await transEnd;
      check(transOk && Math.abs(parseFloat(getComputedStyle(fadeEl).opacity) - 0.2) < 0.01,
        'ordinary CSS transition completes and fires transitionend while pause CSS active', transOk);

      // Return to visible: IDLE_ATTR must remain on right after event (deferred resume), then removed after frame+timer.
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      const idleImmediatelyAfterReturn = document.documentElement.getAttribute(mod.IDLE_ATTR);
      check(idleImmediatelyAfterReturn === 'on', 'IDLE_ATTR not removed synchronously during return event (deferred past first paint)', idleImmediatelyAfterReturn);
      await sleep(80);
      const resumedMark = getComputedStyle(markBtn, '::before').animationPlayState;
      const resumedSweep = getComputedStyle(sweep).animationPlayState;
      check(!document.documentElement.hasAttribute(mod.IDLE_ATTR) && resumedMark === 'running' && resumedSweep === 'running',
        'after deferred resume all decorative animations resume running cleanly', { resumedMark, resumedSweep });

      // Unmount/dispose: style, root attr, idle attr all removed.
      for (const c of [...cleanups].reverse()) c();
      check(!document.getElementById(mod.STYLE_ID) && !document.documentElement.hasAttribute(mod.ROOT_ATTR) && !document.documentElement.hasAttribute(mod.IDLE_ATTR),
        'dispose removes style element and root/idle attributes completely', null);
      animBox.remove();
    }

    // ------------------------------------------------------------------
    // 4. Benchmark: 2,000-row switch-mount synchronous DOM+layout cost with vs without offscreen skip
    // ------------------------------------------------------------------
    {
      const { rowParent } = makeSessionDom(true);
      const styleEl = document.createElement('style');
      styleEl.textContent = mod.buildCss();
      document.head.appendChild(styleEl);
      document.documentElement.setAttribute('data-dsh-silky', 'on');

      const build = () => {
        rowParent.innerHTML = '';
        const frag = document.createDocumentFragment();
        for (let i = 0; i < 2000; i++) {
          const seat = document.createElement('div');
          seat.className = 'seat';
          seat.setAttribute('data-chat-flow-key', 'row-' + i);
          const p = document.createElement('div');
          p.style.padding = '12px';
          p.textContent = 'Message ' + i + ' — 一段带有代码、工具结果和说明的模拟消息内容，用来测量长会话切换时浏览器的同步排版工作量。';
          seat.appendChild(p);
          frag.appendChild(seat);
        }
        rowParent.appendChild(frag);
      };

      // Warm up JIT once.
      build(); void rowParent.offsetHeight;

      document.documentElement.setAttribute('data-dsh-silky', 'off');
      build();
      let t0 = performance.now();
      void rowParent.offsetHeight;
      const offLayoutMs = performance.now() - t0;

      document.documentElement.setAttribute('data-dsh-silky', 'on');
      build();
      t0 = performance.now();
      void rowParent.offsetHeight;
      const onLayoutMs = performance.now() - t0;

      results.bench = { rows: 2000, skipOffLayoutMs: Number(offLayoutMs.toFixed(2)), skipOnLayoutMs: Number(onLayoutMs.toFixed(2)) };
      check(onLayoutMs < offLayoutMs * 0.8, '2,000-row mount layout is substantially faster with plugin skipping ON', results.bench);

      // Inner rows of one flat/expanded long-running process group (1,500 members).
      const buildExpanded = () => {
        rowParent.innerHTML = '';
        const group = document.createElement('div');
        group.className = 'seat';
        group.setAttribute('data-chat-flow-key', 'bench-group');
        group.setAttribute('data-chat-group-key', 'bench-group');
        group.setAttribute('data-group-expanded-mode', '');
        const body = document.createElement('div');
        body.setAttribute('data-step-process-body', '');
        const content = document.createElement('div');
        content.setAttribute('data-step-process-content', '');
        content.setAttribute('data-chat-flow', '');
        const frag = document.createDocumentFragment();
        for (let i = 0; i < 1500; i++) {
          const seat = document.createElement('div');
          seat.className = 'seat';
          seat.setAttribute('data-chat-flow-key', 'member-' + i);
          const p = document.createElement('div');
          p.style.padding = '12px';
          p.textContent = 'Step ' + i + ' — 模拟长时间连续调用工具产生的过程消息内容。';
          seat.appendChild(p);
          frag.appendChild(seat);
        }
        content.appendChild(frag);
        body.appendChild(content);
        group.appendChild(body);
        rowParent.appendChild(group);
      };
      buildExpanded(); void rowParent.offsetHeight;
      document.documentElement.setAttribute('data-dsh-silky', 'off');
      buildExpanded();
      let i0 = performance.now();
      void rowParent.offsetHeight;
      const innerOffMs = performance.now() - i0;
      document.documentElement.setAttribute('data-dsh-silky', 'on');
      buildExpanded();
      i0 = performance.now();
      void rowParent.offsetHeight;
      const innerOnMs = performance.now() - i0;
      results.bench.innerRows = 1500;
      results.bench.innerOffLayoutMs = Number(innerOffMs.toFixed(2));
      results.bench.innerOnLayoutMs = Number(innerOnMs.toFixed(2));
      check(innerOnMs < innerOffMs * 0.8,
        '1,500-row expanded long-run group layout is substantially faster with plugin skipping ON',
        { off: results.bench.innerOffLayoutMs, on: results.bench.innerOnLayoutMs });

      styleEl.remove();
      document.documentElement.removeAttribute('data-dsh-silky');
      document.getElementById('app').innerHTML = '';
    }

    return results;
  })()`)

  const passed = report.checks.filter((c) => c.ok)
  const failed = report.checks.filter((c) => !c.ok)
  console.log(`Edge browser checks passed: ${passed.length}/${report.checks.length}`)
  for (const c of report.checks) {
    console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? '  ' + JSON.stringify(c.detail) : ''}`)
  }
  console.log('Benchmark:', JSON.stringify(report.bench))
  assert.equal(failed.length, 0)
} finally {
  try { if (ws) ws.close() } catch {}
  try { if (edgeProc && !edgeProc.killed) edgeProc.kill('SIGKILL') } catch {}
  await new Promise((resolve) => server.close(resolve))
  for (let i = 0; i < 5; i++) {
    try { await rm(tempProfile, { recursive: true, force: true }); break } catch { await new Promise((r) => setTimeout(r, 300)) }
  }
}
