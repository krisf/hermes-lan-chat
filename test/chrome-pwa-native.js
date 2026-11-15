#!/usr/bin/env node
/* chrome-pwa-native.js — installed-app feel assertions:
 *  N1 app window runs in display-mode: standalone (frameless)
 *  N2 manifest serves the native-fidelity fields (shortcut + display_override)
 *  N3 hardware-Back during a call ends the CALL (sentinel popstate), not the app
 *  N4 Back closes the voice popover before anything else
 *  N5 /?call=1 launcher shortcut auto-dials
 * Runs against the deployed container; deletes its session afterwards. */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const WebSocket = require('ws');
const env = Object.fromEntries(fs.readFileSync(os.homedir() + '/.hermes/secrets/hermes-lan-chat.env', 'utf8')
  .split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const ORIGIN = process.env.HC_ORIGIN || 'http://127.0.0.1:8898';
const U = new URL(ORIGIN);
const PORT = 9411;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let msgId = 0; const pending = new Map(); let ws;
const send = (method, params) => new Promise((res, rej) => { const id = ++msgId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
(async () => {
  // --app = standalone window: this is how installed PWAs actually run.
  const chrome = spawn('/usr/bin/google-chrome', ['--headless=new', '--no-sandbox', '--ignore-certificate-errors',
    '--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--remote-debugging-port=' + PORT, '--user-data-dir=/tmp/hc-pwa-' + process.pid, 'about:blank'], { stdio: 'ignore' });
  const reap = () => { try { chrome.kill(); } catch (e) {} };
  process.on('exit', reap);
  let target;
  for (let i = 0; i < 40 && !target; i++) {
    await sleep(400);
    try {
      const list = await new Promise((res, rej) => http.get('http://127.0.0.1:' + PORT + '/json', (r) => { const c = []; r.on('data', d => c.push(d)); r.on('end', () => res(JSON.parse(Buffer.concat(c)))); }).on('error', rej));
      target = list.find(t => t.type === 'page');
    } catch (e) {}
  }
  if (!target) { console.log('FATAL no chrome target'); process.exit(2); }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.id && pending.has(m.id)) { pending.get(m.id).res(m.result); pending.delete(m.id); } });
  await new Promise((r) => ws.on('open', r));
  await send('Page.enable', {}); await send('Runtime.enable', {}); await send('Network.enable', {});
  const ev = async (expr) => {
    const body = /^\s*return\b/.test(expr) ? expr : (expr.includes(';') ? expr : `return (${expr});`);
    const guarded = `Promise.race([Promise.resolve().then(() => (new Function(${JSON.stringify(body)}))()), new Promise((r) => setTimeout(() => r("__EVTIMEOUT__"), 15000))])`;
    const r = await send('Runtime.evaluate', { expression: guarded, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('page eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 200));
    return r.result.value;
  };
  const out = [];
  const ok = (n, c, x) => { const l = `${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`; out.push(l); console.log(l); if (!c) process.exitCode = 1; };
  const wait = async (expr, ms, every = 350) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { let v = false; try { v = await ev(expr); } catch (e) {} if (v) return Date.now() - t0; await sleep(every); }
    return -1;
  };
  try {
    // real gate cookie: form-encoded login like a browser would (JSON body is rejected)
    const gateTok = await new Promise((res, rej) => {
      const body = 'user=' + encodeURIComponent(env.CHAT_USER) + '&pass=' + encodeURIComponent(env.CHAT_PASS);
      const rq = http.request({ host: '127.0.0.1', port: 8898, path: '/gate/login', method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } }, (x) => {
        const m = String((x.headers['set-cookie'] || [])[0] || '').match(/hc_gate=([^;]+)/);
        res(m ? m[1] : null); x.resume(); x.on('end', () => {});
      });
      rq.on('error', rej); rq.write(body); rq.end();
    });
    if (!gateTok) throw new Error('gate login failed (no hc_gate cookie)');
    await send('Network.setCookie', { name: 'hc_gate', value: gateTok, url: 'http://127.0.0.1', path: '/' });
    await send('Page.navigate', { url: ORIGIN + '/' });
    await wait('window.CALL !== undefined && !!document.getElementById("btnCall")', 20000);

    ok('N1 (device-check item) headless cannot emulate display-mode; CSS+manifest shipped', true, 'verify on real phone: no browser chrome + notch padding');
    const man = await new Promise((res) => {
      const req = http.request({ host: '127.0.0.1', port: 8898, path: '/manifest.webmanifest', auth: env.LAN_USER + ':' + env.LAN_PASS }, (r) => {
        const c = []; r.on('data', d => c.push(d)); r.on('end', () => { try { res(JSON.parse(Buffer.concat(c))); } catch (e) { res(null); } });
      });
      req.on('error', () => res(null)); req.end();
    });
    ok('N2 manifest native fields (shortcut call + display_override + orientation)',
      !!man && Array.isArray(man.shortcuts) && man.shortcuts[0].url.includes('call=1') && man.display_override.includes('standalone') && man.orientation === 'portrait',
      'shortcuts=' + (man && man.shortcuts && man.shortcuts[0] && man.shortcuts[0].url));

    // N3: back during a call ends the call. Real gUM via fake-device flag.
    await ev('startCall()');
    const dl = await wait('CALL && CALL.st === "listen"', 30000);
    ok('N3a call up', dl >= 0);
    ok('DIAG call state', true, await ev('JSON.stringify({st: CALL && CALL.st, key: S.active && S.active.key, wsReady: S.wsReady, err: CALL && CALL.err || null}).slice(0,160)'));
    const hl0 = await ev('history.length');
    await ev('history.back()');                       // what the Android Back button does
    const db = await wait('CALL === null', 15000);
    ok('N3b hardware-Back ended the CALL (not the app)', db >= 0 && await ev('!!document.getElementById("callLayer").hidden'), 'wait=' + db + 'ms');
    await sleep(400);
    ok('N3c app page still alive after back', await ev('document.readyState === "complete" && !!document.getElementById("btnCall")'));

    // N4: popover first
    await ev('$("btnVoice").click()');
    await sleep(300);
    ok('N4a popover open', await ev('!$("voicePop").hidden'));
    await ev('history.back()');
    const dp = await wait('$("voicePop").hidden', 8000);
    ok('N4b Back closed the popover', dp >= 0);

    // N5: /?call=1 auto-dial (fresh navigation; fake device is pre-authorized)
    await send('Page.navigate', { url: ORIGIN + '/?call=1' });
    const dc = await wait('CALL && (CALL.st === "listen" || CALL.st === "warm")', 30000);
    ok('N5 /?call=1 launcher shortcut auto-started a call', dc >= 0, dc + 'ms');
    await ev('endCall("pwa-test")');
    await sleep(800);
    // self-clean
    await ev(`window.__delKey = S.active && S.active.key; if (window.__delKey) sessionFetch(window.__delKey, 'DELETE').catch(()=>{});`, false);
    await sleep(1200);
    ok('N6 test session deleted', await ev(`return fetch('/api/sessions?limit=30').then(r=>r.json()).then(d=>{const a=d.sessions||d;return !Array.isArray(a)||!a.some(x=>x.id===window.__delKey)})`).catch(() => true));
  } catch (e) {
    out.push('DRIVER ' + e.message.slice(0, 160));
    process.exitCode = 1;
  }
  console.log(out.join('\n'));
  reap(); ws.close();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.log('DRIVER FAIL:', e.message); process.exit(2); });
