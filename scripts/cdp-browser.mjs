#!/usr/bin/env node
/**
 * Zero-dependency Chrome DevTools Protocol (CDP) driver for manual-style browser checks
 * when the browser-automation extension cannot connect. Uses the locally installed
 * Google Chrome / Chromium and Node's built-in WebSocket + fetch (Node >= 22).
 *
 * Usage (one command per call; the browser keeps running between calls):
 *   node scripts/cdp-browser.mjs launch [url]          start Chrome (own temp profile, port 9222)
 *   node scripts/cdp-browser.mjs size 1366 768         set the page viewport (CSS px)
 *   node scripts/cdp-browser.mjs nav <url>             navigate the first page tab and wait for load
 *   node scripts/cdp-browser.mjs eval "<js>"           evaluate JS (await allowed), print JSON result
 *   node scripts/cdp-browser.mjs click <css>           real mouse click at the element centre
 *   node scripts/cdp-browser.mjs clickxy <x> <y>       real mouse click at viewport coordinates
 *   node scripts/cdp-browser.mjs drag <x1> <y1> <x2> <y2>  mouse drag (left button)
 *   node scripts/cdp-browser.mjs key <Key>             press a key (e.g. Escape, Enter, ?)
 *   node scripts/cdp-browser.mjs type "<text>"         insert text into the focused element
 *   node scripts/cdp-browser.mjs shot <file.png>       screenshot of the viewport
 *   node scripts/cdp-browser.mjs watch <log.txt>       stay attached, append console errors/warnings
 *                                                      and uncaught exceptions to the log (run in background)
 *   node scripts/cdp-browser.mjs quit                  close the browser
 * Env: CHROME_PATH (browser binary), CDP_PORT (default 9222).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.CDP_PORT ?? 9222);
const BASE = `http://127.0.0.1:${PORT}`;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('No Chrome/Chromium found — set CHROME_PATH.');
  return found;
}

async function pageTarget() {
  const list = await (await fetch(`${BASE}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
  if (!page) throw new Error('No page tab found.');
  return page;
}

/** Minimal CDP session over one WebSocket. */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let nextId = 1;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data ?? ''}`));
      else resolve(msg.result);
    } else if (msg.method) {
      for (const fn of listeners) fn(msg);
    }
  };
  return {
    send: (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    }),
    on: (fn) => listeners.push(fn),
    close: () => ws.close(),
  };
}

async function withPage(fn) {
  const target = await pageTarget();
  const s = await connect(target.webSocketDebuggerUrl);
  try {
    return await fn(s);
  } finally {
    s.close();
  }
}

async function evaluate(s, expression) {
  const r = await s.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
}

async function mouse(s, type, x, y, buttons = 1) {
  await s.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const commands = {
  async launch(url = 'about:blank') {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrosim-cdp-'));
    const child = spawn(findChrome(), [
      `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run',
      '--no-default-browser-check', '--window-size=1400,900', url,
    ], { detached: true, stdio: 'ignore' });
    child.unref();
    for (let i = 0; i < 50; i++) {
      try { await fetch(`${BASE}/json/version`); console.log(`Chrome ready on port ${PORT} (profile ${profile})`); return; } catch { await sleep(200); }
    }
    throw new Error('Chrome did not open the debugging port.');
  },
  async size(w, h) {
    await withPage(async (s) => {
      const { windowId } = await s.send('Browser.getWindowForTarget');
      const inner = await evaluate(s, '[innerWidth, innerHeight, outerWidth, outerHeight]');
      const width = Number(w) + (inner[2] - inner[0]);
      const height = Number(h) + (inner[3] - inner[1]);
      await s.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal', width, height } });
      await sleep(300);
      console.log(JSON.stringify(await evaluate(s, '[innerWidth, innerHeight]')));
    });
  },
  async nav(url) {
    await withPage(async (s) => {
      await s.send('Page.enable');
      const loaded = new Promise((r) => s.on((m) => { if (m.method === 'Page.loadEventFired') r(); }));
      await s.send('Page.navigate', { url });
      await Promise.race([loaded, sleep(20000)]);
      console.log('loaded', url);
    });
  },
  async eval(js) {
    await withPage(async (s) => console.log(JSON.stringify(await evaluate(s, js), null, 1)));
  },
  async click(selector) {
    await withPage(async (s) => {
      const box = await evaluate(s, `(() => { const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect();
        return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
      if (!box) throw new Error(`No element for ${selector}`);
      await mouse(s, 'mouseMoved', box[0], box[1], 0);
      await mouse(s, 'mousePressed', box[0], box[1]);
      await mouse(s, 'mouseReleased', box[0], box[1], 0);
      console.log('clicked', selector, box.map(Math.round));
    });
  },
  async clickxy(x, y) {
    await withPage(async (s) => {
      await mouse(s, 'mouseMoved', +x, +y, 0);
      await mouse(s, 'mousePressed', +x, +y);
      await mouse(s, 'mouseReleased', +x, +y, 0);
    });
  },
  async drag(x1, y1, x2, y2) {
    await withPage(async (s) => {
      await mouse(s, 'mouseMoved', +x1, +y1, 0);
      await mouse(s, 'mousePressed', +x1, +y1);
      for (let i = 1; i <= 10; i++) await mouse(s, 'mouseMoved', +x1 + ((x2 - x1) * i) / 10, +y1 + ((y2 - y1) * i) / 10);
      await mouse(s, 'mouseReleased', +x2, +y2, 0);
    });
  },
  async key(k) {
    await withPage(async (s) => {
      await s.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, text: k.length === 1 ? k : undefined });
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k });
    });
  },
  async type(text) {
    await withPage((s) => s.send('Input.insertText', { text }));
  },
  async shot(file) {
    await withPage(async (s) => {
      const { data } = await s.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      console.log('saved', file);
    });
  },
  async watch(logFile) {
    const target = await pageTarget();
    const s = await connect(target.webSocketDebuggerUrl);
    const log = (line) => fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    s.on((m) => {
      if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(m.params.type)) {
        log(`console.${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
      } else if (m.method === 'Runtime.exceptionThrown') {
        log(`exception: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
      } else if (m.method === 'Log.entryAdded' && ['error', 'warning'].includes(m.params.entry.level)) {
        log(`log.${m.params.entry.level} [${m.params.entry.source}]: ${m.params.entry.text} ${m.params.entry.url ?? ''}`);
      }
    });
    await s.send('Runtime.enable');
    await s.send('Log.enable');
    log('watch attached');
    await new Promise(() => {});
  },
  async quit() {
    const { webSocketDebuggerUrl } = await (await fetch(`${BASE}/json/version`)).json();
    const s = await connect(webSocketDebuggerUrl);
    await s.send('Browser.close').catch(() => {});
    console.log('closed');
  },
};

const [cmd, ...args] = process.argv.slice(2);
if (!cmd || !commands[cmd]) {
  console.error(`Unknown command. Use one of: ${Object.keys(commands).join(', ')}`);
  process.exit(2);
}
commands[cmd](...args).then(() => process.exit(0), (err) => { console.error(String(err?.message ?? err)); process.exit(1); });
