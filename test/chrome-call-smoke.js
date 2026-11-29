#!/usr/bin/env node
/* chrome-call-smoke.js — drive headless Chrome (CDP) against hermes-lan-chat and
 * exercise the CALL MODE engine in a real browser: secure-context guard, https
 * boot, streaming TTS playback state machine, barge-in, VAD utterance end.
 * Deterministic: getUserMedia is stubbed to a silent MediaStream.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const env = Object.fromEntries(fs.readFileSync(os.homedir() + '/.hermes/secrets/hermes-lan-chat.env', 'utf8')
  .split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const GATE_B64 = Buffer.from(env.CHAT_USER + ':' + env.CHAT_PASS).toString('base64');
const PORT = 9344;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let msgId = 0; let ws;
const pending = new Map(); const errors = [];
function send(method, params) {
  return new Promise((res, rej) => { const id = ++msgId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
}
let eventHook = () => {};
(async () => {
  const chrome = spawn('/usr/bin/google-chrome', ['--headless=new', '--no-sandbox', '--ignore-certificate-errors',
    '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=' + PORT, '--user-data-dir=/tmp/hc-chrome-smoke-' + process.pid,
    'about:blank'], { stdio: 'ignore' });
  const reap = () => { try { chrome.kill(); } catch (e) {} };
  process.on('exit', reap); process.on('uncaughtException', (e) => { console.log('DRIVER FAIL:', e.message); reap(); process.exit(2); });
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
  // real gate cookie: POST the login form like a browser would
  const gateTok = await new Promise((res, rej) => {
    const body = 'user=' + encodeURIComponent(env.CHAT_USER) + '&pass=' + encodeURIComponent(env.CHAT_PASS);
    const r2 = http.request({ hostname: '127.0.0.1', port: 8898, path: '/gate/login', method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } }, (x) => {
      const sc = x.headers['set-cookie'] || [];
      const m = String(sc[0] || '').match(/hc_gate=([^;]+)/);
      res(m ? m[1] : null); x.resume(); x.on('end', () => {});
    });
    r2.on('error', rej); r2.write(body); r2.end();
  });
  if (!gateTok) { console.log('FATAL gate login failed'); chrome.kill(); process.exit(2); }
  await send('Page.enable'); await send('Runtime.enable');
  eventHook = (m) => { if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text || JSON.stringify(m.params.exceptionDetails).slice(0, 200)); };
  // Cookies are host-scoped (port-agnostic) and the gate cookie is non-Secure, so ONE
  // http-scope cookie covers both :8898 and :8899. Setting an https-scope copy after
  // would REPLACE it with a Secure cookie that then never rides on plain http.
  await send('Network.setCookie', { name: 'hc_gate', value: gateTok, url: 'http://192.168.0.8', path: '/' }).catch(() => {});
  const ev = async (expr, awaitP = true) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: awaitP, returnByValue: true });
    if (r.exceptionDetails) {
      const d = (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || JSON.stringify(r.exceptionDetails).slice(0, 300);
      throw new Error('page eval [' + expr.slice(0, 60).replace(/\s+/g, ' ') + ']: ' + String(d).slice(0, 300));
    }
    return r.result.value;
  };
  const out = [];
  const ok = (n, c, x) => { out.push(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) process.exitCode = 1; };

  // Phase A: insecure http — call button must refuse with the HTTPS hint
  try {
  await send('Page.navigate', { url: 'http://192.168.0.8:8898/' });
  await sleep(2500);
  ok('A0 http page loaded', await ev('typeof $ === "function" && !!document.getElementById("btnCall") && /LAN Chat/.test(document.title)'));
  await ev('window.isSecureContext');
  await ev('startCall()');
  await sleep(400);
  const toastTxt = await ev('document.getElementById("gcToast") ? document.getElementById("gcToast").textContent : ""');
  ok('A1 http guard toast', /HTTPS/i.test(String(toastTxt)), String(toastTxt).slice(0, 90));
  ok('A2 no overlay on http', await ev('$("callLayer").hidden'));

  // Phase B: https origin — real call boot with silent mic stub
  await send('Page.navigate', { url: 'https://192.168.0.8:8899/' });
  await sleep(2500);
  ok('B0 https secure context', await ev('window.isSecureContext'));
  await ev(`navigator.mediaDevices.getUserMedia = async () => {
    const c = new (window.AudioContext||window.webkitAudioContext)();
    const o = c.createOscillator(); const g = c.createGain(); g.gain.value = 0;
    o.connect(g); const d = c.createMediaStreamDestination(); g.connect(d); o.start(); return d.stream; };`);
  await ev('input.value = "__smoke_guard__";');   // swallow any accidental auto-send
  await ev('startCall()');
  await sleep(3500);
  ok('B1 call reached LISTEN', await ev('CALL && CALL.st === "listen"'), await ev('CALL ? CALL.st : "null"'));
  ok('B2 overlay visible + wake ring listen', await ev('!$("callLayer").hidden && $("callLayer").dataset.st === "listen"'));
  ok('B3 health sidecar detected (no stt lease)', await ev('CALL && CALL.sttSidecar === true'));

  // Phase B4/B5 (2026-10-25 latency pass): fast-mode reasoning pin + ⚡/🧠 toggle,
  // proven against the gateway, not just the page variable.
  await ev('ensureSidForAttach()');
  await sleep(1500);
  ok('B4 fast mode pins thinking off', await ev('CALL && CALL.pinned === true && CALL.think === "none"'));
  const eff1 = await ev('rpc("config.get",{session_id:S.active.sid,key:"reasoning"}).then(r=>r.value)');
  ok('B4m local auto resolved by proxy', await ev('S.localAuto && S.localAuto.available === true && S.localAuto.model === "qwen3.8-27b:auto"'));
  ok('B4n call pinned CAST auto', await ev('CALL && CALL.modelPinned === true && CALL.prevModel !== null && CALL.prevModel !== "qwen3.8-27b:auto"'));
  const mdl1 = await ev('rpc("config.get",{session_id:S.active.sid,key:"model"}).then(r=>r.value)');
  ok('B4o gateway reports auto for the call session', mdl1 === 'qwen3.8-27b:auto', 'value=' + mdl1);
  ok('B4b gateway reports none for the call session', eff1 === 'none', 'value=' + eff1);
  await ev('$("callThink").click()');
  await sleep(1500);
  const eff2 = await ev('rpc("config.get",{session_id:S.active.sid,key:"reasoning"}).then(r=>r.value)');
  ok('B5 🧠 toggle parks the session on low', (await ev('CALL.think')) === 'low' && eff2 === 'low', 'value=' + eff2);
  await ev('$("callThink").click()');
  await sleep(1500);
  const eff3 = await ev('rpc("config.get",{session_id:S.active.sid,key:"reasoning"}).then(r=>r.value)');
  ok('B5b toggle returns to fast mode', (await ev('CALL.think')) === 'none' && eff3 === 'none', 'value=' + eff3);
  ok('B6 tuned VAD/cooldown constants live', await ev('CT.stopMs === 600 && CT.coolMs === 250'),
     await ev('CT.stopMs + "/" + CT.coolMs'));

  // Phase C: streaming TTS + playback state machine via a fed session
  await ev(`(() => { CALL.st='think'; callOpenSpeak();
      spSend(CALL.sp, {text: 'First sentence for the smoke test.'});
      spSend(CALL.sp, {text: ' Second one arrives right away.'});
      window.__fedAt = Date.now(); })()`);
  await sleep(4000);
  ok('C1 speak state + audio started', await ev('CALL && CALL.st === "speak" && CALL.sp && CALL.sp.started'));
  await ev('spSend(CALL.sp, {done:true}); CALL.sp.doneSent = true;');
  await sleep(6000);
  ok('C2 drained back to listen', await ev('CALL && CALL.st === "listen" && !CALL.sp'));

  // Phase D: barge-in
  await ev(`(() => { CALL.st='think'; callOpenSpeak();
      spSend(CALL.sp, {text: 'This is a very long spoken monologue that should never finish because the user will interrupt it halfway through with a barge in event now please.'}); })()`);
  await sleep(1800);
  ok('D1 speaking', await ev('CALL && CALL.st === "speak"'));
  await ev('doBarge()');
  await sleep(500);
  ok('D2 barge stops + captures', await ev('CALL && CALL.st === "listen" && CALL.active === true && !CALL.sp'));
  await ev('window.__prevModelAtEnd = CALL && CALL.prevModel; endCall("smoke")');
  await sleep(1500);
  ok('D3 teardown clean', await ev('CALL === null && $("callLayer").hidden'));
  const mdl2 = await ev('rpc("config.get",{session_id:S.active.sid,key:"model"}).then(r=>r.value)');
  ok('D3m hang-up restores pre-call model', mdl2 === (await ev('window.__prevModelAtEnd')), 'value=' + mdl2 + ' expected=' + (await ev('window.__prevModelAtEnd')));
  ok('E no page exceptions', errors.length === 0, errors.join(' | ').slice(0, 200));
  // Self-cleaning: delete the session this smoke minted (no gateway litter).
  await ev(`window.__delKey = S.active && S.active.key; if (window.__delKey) sessionFetch(window.__delKey, 'DELETE').catch(() => {}); try { localStorage.removeItem('hc_callsess'); } catch (e) {}`, false);
  await sleep(1500);
  } catch (e) {
    ok('DRIVER ' + e.message.slice(0, 160), false);
  }
  console.log(out.join('\n'));
  chrome.kill();
  ws.close();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.log('DRIVER FAIL:', e.message); process.exit(2); });
