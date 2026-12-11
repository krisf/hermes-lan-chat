#!/usr/bin/env node
/* persona-leak-smoke.js — the voice persona must never outlive the call that set it.
 *
 * The failure this pins down (seen in request dumps 11-18 → 11-29 on desktop/tui chats):
 * `config.set personality` persists GLOBALLY even with a session_id, so a tab that dies
 * mid-call strands `voice` for every surface, and the next call reads that stranded value
 * back as "the value to restore" — the pin then perpetuates itself.
 *
 * Three assertions:
 *   P1 a stranded global `voice` is NOT adopted as prevPersona at call start (normalized to none)
 *   P2 hanging up heals the global value back to `none`
 *   P3 the boot stale guard normalizes a stored `voice` instead of writing it back
 *
 * Leaves global personality at `none` on every exit path.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const env = Object.fromEntries(fs.readFileSync(os.homedir() + '/.hermes/secrets/hermes-lan-chat.env', 'utf8')
  .split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const PORT = 9347;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let msgId = 0; let ws;
const pending = new Map(); const errors = [];
function send(method, params) {
  return new Promise((res, rej) => { const id = ++msgId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
}
let eventHook = () => {};
(async () => {
  const chrome = spawn('/usr/bin/google-chrome', ['--headless=new', '--no-sandbox', '--ignore-certificate-errors',
    '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=' + PORT, '--user-data-dir=/tmp/hc-chrome-persona-' + process.pid,
    'about:blank'], { stdio: 'ignore' });
  const reap = () => { try { chrome.kill(); } catch (e) {} };
  process.on('exit', reap);
  process.on('uncaughtException', (e) => { console.log('DRIVER FAIL:', e.message); reap(); process.exit(2); });
  let target;
  for (let i = 0; i < 40 && !target; i++) {
    await sleep(400);
    try {
      const list = await new Promise((res, rej) => http.get('http://127.0.0.1:' + PORT + '/json', (r) => {
        const c = []; r.on('data', d => c.push(d)); r.on('end', () => res(JSON.parse(Buffer.concat(c)))); }).on('error', rej));
      target = list.find(t => t.type === 'page');
    } catch (e) {}
  }
  if (!target) { console.log('FATAL no chrome target'); chrome.kill(); process.exit(2); }
  ws = new WebSocket(target.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); }
    else eventHook(m);
  });
  await new Promise(r => ws.on('open', r));
  const gateTok = await new Promise((res, rej) => {
    const body = 'user=' + encodeURIComponent(env.CHAT_USER) + '&pass=' + encodeURIComponent(env.CHAT_PASS);
    const r2 = http.request({ hostname: '127.0.0.1', port: 8898, path: '/gate/login', method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } }, (x) => {
      const sc = x.headers['set-cookie'] || [];
      const m = String(sc[0] || '').match(/hc_gate=([^;]+)/);
      res(m ? m[1] : null); x.resume();
    });
    r2.on('error', rej); r2.write(body); r2.end();
  });
  if (!gateTok) { console.log('FATAL gate login failed'); chrome.kill(); process.exit(2); }
  await send('Page.enable'); await send('Runtime.enable');
  eventHook = (m) => { if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text || JSON.stringify(m.params.exceptionDetails).slice(0, 200)); };
  await send('Network.setCookie', { name: 'hc_gate', value: gateTok, url: 'http://192.168.0.8', path: '/' }).catch(() => {});
  const ev = async (expr, awaitP = true) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: awaitP, returnByValue: true });
    if (r.exceptionDetails) {
      const d = (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || '';
      throw new Error('page eval [' + expr.slice(0, 50).replace(/\s+/g, ' ') + ']: ' + String(d).slice(0, 240));
    }
    return r.result.value;
  };
  const out = [];
  const ok = (n, c, x) => { out.push(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) process.exitCode = 1; };
  const globalPersona = () => ev('rpc("config.get",{key:"personality"}).then(r=>r.value)');
  const setGlobal = (v) => ev(`rpc("config.set",{key:"personality",value:${JSON.stringify(v)}}).then(()=>rpc("config.get",{key:"personality"})).then(r=>r.value)`);

  try {
    await send('Page.navigate', { url: 'https://192.168.0.8:8899/' });
    await sleep(3000);
    await ev(`navigator.mediaDevices.getUserMedia = async () => {
      const c = new (window.AudioContext||window.webkitAudioContext)();
      const o = c.createOscillator(); const g = c.createGain(); g.gain.value = 0;
      o.connect(g); const d = c.createMediaStreamDestination(); g.connect(d); o.start(); return d.stream; };`);
    await ev('input.value = "__persona_guard__";');

    // P1 — strand the global value the way a dead call tab does, then start a call.
    const stranded = await setGlobal('voice');
    ok('P0 stranded global voice confirmed', stranded === 'voice', 'value=' + stranded);
    await ev('startCall()');
    await sleep(3500);
    ok('P1 call reached LISTEN', await ev('CALL && CALL.st === "listen"'), await ev('CALL ? CALL.st : "null"'));
    // a fresh client has no session at startCall time, so the pin retries on the first send
    // (index.html: callPersonaSet is fire-and-forget at startCall and again when a send runs)
    await ev('ensureSidForAttach()');
    await sleep(1500);
    await ev('callPersonaSet()');
    await sleep(1500);
    const livePin = await ev('rpc("config.get",{session_id:S.active && S.active.sid,key:"personality"}).then(r=>r.value)');
    ok('P1b call pinned the voice persona', livePin === 'voice', 'value=' + livePin);
    const prev = await ev('CALL && CALL.prevPersona');
    ok('P1 stranded voice never adopted as prevPersona', prev === 'none', 'prevPersona=' + prev);

    // P2 — hang-up must heal both the session overlay and the global value.
    await ev('endCall("persona-smoke")');
    await sleep(2000);
    const sessAfter = await ev('rpc("config.get",{session_id:S.active && S.active.sid,key:"personality"}).then(r=>r.value)');
    ok('P2 session persona restored', sessAfter === 'none', 'value=' + sessAfter);
    const afterHangup = await globalPersona();
    ok('P2 hang-up heals global to none', afterHangup === 'none', 'value=' + afterHangup);

    // P3 — boot stale guard: a stored `voice` must be normalized, not written back.
    const stranded2 = await setGlobal('voice');
    await ev(`localStorage.setItem('hc_persona','voice')`);
    ok('P3 precondition: global voice + stored hc_persona', stranded2 === 'voice');
    await send('Page.navigate', { url: 'https://192.168.0.8:8899/' });
    await sleep(5000);
    const afterGuard = await globalPersona();
    ok('P3 boot guard normalizes stored voice', afterGuard === 'none', 'value=' + afterGuard);

    ok('E no page exceptions', errors.length === 0, errors.join(' | ').slice(0, 200));
  } catch (e) {
    ok('DRIVER ' + e.message.slice(0, 160), false);
  } finally {
    // never leave the estate tainted, whatever happened above
    try { await setGlobal('none'); } catch (e) {}
    try { await ev(`try { localStorage.removeItem('hc_persona'); localStorage.removeItem('hc_callsess'); } catch (e) {}`, false); } catch (e) {}
    try { const k = await ev('S.active && S.active.key'); if (k) await ev(`sessionFetch(${JSON.stringify(k)}, 'DELETE').catch(()=>{})`, false); } catch (e) {}
  }
  console.log(out.join('\n'));
  chrome.kill();
  ws.close();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.log('DRIVER FAIL:', e.message); process.exit(2); });