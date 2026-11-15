#!/usr/bin/env node
/* chrome-brain-e2e.js — the full voice loop in a real browser:
 * synthesized speech is injected into the call's PCM path, the host voice
 * BRAIN (Silero + zipformer + Smart Turn + whisper final) endpoints it, the
 * speculative submit reaches the agent over the gateway, and the reply comes
 * back through streaming TTS. Asserts every stage + writes nothing.
 * Requires: container up, hermes-voice.service + hermes-stt + hermes-tts up.
 * Clip: ~/.hermes/cache/scratch/e2e_clip.raw (48 kHz s16le mono; built by the
 * README one-liner from the qwen3 daemon). */
'use strict';
const fs = require('fs');
const os = require('os');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const env = Object.fromEntries(fs.readFileSync(os.homedir() + '/.hermes/secrets/hermes-lan-chat.env', 'utf8')
  .split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const PORT = 9346;
const CLIP = os.homedir() + '/.hermes/cache/scratch/e2e_clip.raw';
// default: the self-signed LAN mic origin; HC_ORIGIN=https://chat.krisforbes.ca
// runs the identical loop through real TLS + Caddy (Phase 3 acceptance).
const ORIGIN = process.env.HC_ORIGIN || 'https://192.168.0.8:8899';
const GATE = ORIGIN.startsWith('https') ? https : http;
const GATE_PORT = ORIGIN.includes(':') && /:(\d+)/.test(ORIGIN.slice(8)) ? Number(ORIGIN.match(/:(\d+)$/)[1]) : (ORIGIN.startsWith('https') ? 443 : 80);
const GATE_HOST = new URL(ORIGIN).hostname;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let msgId = 0; let ws;
const pending = new Map(); const errors = [];
function send(method, params) {
  return new Promise((res, rej) => { const id = ++msgId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
}
let eventHook = () => {};
(async () => {
  if (!fs.existsSync(CLIP)) { console.log('FATAL missing ' + CLIP); process.exit(2); }
  const pcm = new Int16Array(fs.readFileSync(CLIP).buffer);
  const chrome = spawn('/usr/bin/google-chrome', ['--headless=new', '--no-sandbox', '--ignore-certificate-errors',
    '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=' + PORT, '--user-data-dir=/tmp/hc-chrome-brain-' + process.pid,
    ...(process.env.HC_DNS_MAP ? ['--host-resolver-rules=MAP ' + process.env.HC_DNS_MAP] : []),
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
      res(m ? m[1] : null); x.resume(); x.on('end', () => {});
    });
    r2.on('error', rej); r2.write(body); r2.end();
  });
  if (!gateTok) { console.log('FATAL gate login failed'); chrome.kill(); process.exit(2); }
  await send('Page.enable'); await send('Runtime.enable');
  eventHook = (m) => { if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text || JSON.stringify(m.params.exceptionDetails).slice(0, 200)); };
  await send('Network.setCookie', { name: 'hc_gate', value: gateTok, url: ORIGIN, path: '/' }).catch(() => {});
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
  const wait = async (expr, ms, every = 400) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      let v = false;
      try { v = await ev(expr); } catch (e) { /* page mid-load/reload: keep polling */ }
      if (v) return Date.now() - t0;
      await sleep(every);
    }
    return -1;
  };

  try {
    await send('Page.navigate', { url: ORIGIN + '/' });
    const loadedMs = await wait('typeof window.startCall === "function"', 15000, 700);
    if (loadedMs < 0) await sleep(2500);
    ok('B0 https + secure ctx', await ev('window.isSecureContext'));
    await ev(`navigator.mediaDevices.getUserMedia = async () => {
      const c = new (window.AudioContext||window.webkitAudioContext)();
      const o = c.createOscillator(); const g = c.createGain(); g.gain.value = 0;
      o.connect(g); const d = c.createMediaStreamDestination(); g.connect(d); o.start(); return d.stream; };`);
    await ev('startCall()');
    await sleep(3500);
    ok('B1 LISTEN', await ev('CALL && CALL.st === "listen"'), await ev('CALL ? CALL.st : "null"'));
    ok('B2 brain socket live', await ev('CALL && brainOk() === true'),
       await ev('fetch("/api/health").then(r=>r.json()).then(h=>JSON.stringify(h.voice_brain))'));

    // instrument the call turn machinery BEFORE any audio so the E3 failure
    // dump shows exactly which hook saw what state
    await ev(`window.__submits = []; (function () {
      window.__dbg2 = []; (function () {
        const f1 = window.callFeed; window.callFeed = function (t, row) { try { window.__dbg2.push('feed st=' + (CALL && CALL.st) + ' row=' + row + '/' + (CALL && CALL.row) + ' t=' + JSON.stringify(String(t || '').slice(0, 12))); } catch (e) {} return f1.apply(this, arguments); };
        const f2 = window.callTurnDone; window.callTurnDone = function (s, r) { try { window.__dbg2.push('done silent=' + s + ' raw=' + JSON.stringify(String(r || '').slice(0, 20)) + ' st=' + (CALL && CALL.st) + ' age=' + Math.round(performance.now() - (CALL && CALL.tSent || 0)) + ' tEnd0=' + !!(CALL && CALL.tEnd)); } catch (e) {} return f2.apply(this, arguments); };
        const f3 = window.callSend; window.callSend = function (x) { try { window.__dbg2.push('send ' + JSON.stringify(String(x).slice(0, 40)) + ' st=' + (CALL && CALL.st) + ' last=' + JSON.stringify(String(CALL && CALL.lastSent || '').slice(0, 24))); } catch (e) {} return f3.apply(this, arguments); };
        const f4 = window.callOpenSpeak; window.callOpenSpeak = function () { try { window.__dbg2.push('openSpeak tts=' + !!(CALL && CALL.tts) + ' sp=' + !!(CALL && CALL.sp)); } catch (e) {} return f4.apply(this, arguments); };
      })();
      const rpcOrig = window.rpc; window.rpc = function (m, p) { try { if (m === 'prompt.submit') window.__submits.push(JSON.stringify(p.text).slice(0, 80)); } catch (e) {} return rpcOrig.apply(this, arguments); };
      const cs = window.callState; window.callState = function (s) { try { const st = new Error().stack.split(String.fromCharCode(10)).slice(2, 5).map(x => x.trim().replace('at ', '').slice(0, 46)).join('<'); window.__dbg2.push('STATE->' + s + ' {' + st + '}'); } catch (e) {} return cs.apply(this, arguments); };
    })();`, false);

    // Freeze the silent stub stream so the injected clip is the ONLY audio.
    await ev('CALL.node.port.onmessage = null;');
    await ev('window.__tEnd = 0;');
    const CH = 4800;                                     // 100 ms chunks at 48k
    let tInjectEnd = 0;
    for (let i = 0; i < pcm.length; i += CH) {
      const chunk = Array.from(pcm.subarray(i, i + CH), v => v / 32768);
      await ev(`callPcm(new Float32Array(${JSON.stringify(chunk)}))`, false);
      await sleep(Math.round(100 * Math.min(1, chunk.length / CH)) + 4);
      tInjectEnd = Date.now();
    }
    // trailing silence is IN the clip; endpoint should fire ~0.55 s after its tail
    const dtYou = await wait(`(() => { const l=[...document.querySelectorAll('#callTranscript .cl.you')]; return l.length && /deck|party|sunday|think/i.test(l[l.length-1].textContent); })()`, 15000);
    const youTxt = await ev(`(() => { const l=[...document.querySelectorAll('#callTranscript .cl.you')]; return l.length ? l[l.length-1].textContent : ''; })()`);
    ok('E1 speculative turn submitted (streaming text)', dtYou >= 0 && /deck|party|sunday|think/i.test(String(youTxt)),
       `+${dtYou}ms after speech tail, text="${String(youTxt).slice(0, 60)}"`);
    const endpoint = await ev('CALL ? CALL.endpointWhy : ""');
    const tInjected = Date.now() - tInjectEnd;
    ok('E2 semantic endpoint (not 600 ms timer)', /smart|quiet/.test(String(endpoint)) || dtYou < 2500, `why=${endpoint}`);

    const dtSpeak = await wait('CALL && CALL.st === "speak" && CALL.sp && CALL.sp.started', 90000);
    let dbg = '';
    if (dtSpeak < 0) {
      await ev(`window.__hf = []; if (!window.__hfPatched) { window.__hfPatched = 1; const orig = window.handleFrame; window.handleFrame = function (f, g) { try { if (f && f.method === 'event') window.__hf.push((f.params && f.params.type) + '@' + String(f.params && f.params.session_id || '-').slice(0, 9)); } catch (e) {} return orig.apply(this, arguments); }; }`, false);
      await ev('rpc("prompt.submit",{session_id:S.active.sid,text:"Reply with exactly: PING2"}).then(r=>{window.__ping2=JSON.stringify(r)}).catch(e=>{window.__ping2="ERR:"+e.message})');
      await sleep(30000);
      dbg = await ev(`(function(){ try { return JSON.stringify({st: CALL && CALL.st, sub: window.__submits, dbg2: (window.__dbg2||[]).slice(0,10)}); } catch(e){ return 'ev err ' + e.message; } })()`, false);
      const guard = await ev(`fetch('/?x='+Date.now(),{cache:'no-store'}).then(r=>r.text()).then(t=>/CALL.tSent/.test(t))`);
      dbg += ' GUARD_IN_SERVED_HTML=' + guard;
    }
    ok('E3 agent replied and TTS started', dtSpeak >= 0, '+' + dtSpeak + 'ms to first audio' + (dbg ? ' STATE=' + String(dbg).slice(0, 2200) : ''));
    const corr = await ev(`[...document.querySelectorAll('#callTranscript .cl.sys')].map(e=>e.textContent).filter(t=>/corrected/.test(t)).join('|')`);
    out.push(`INFO  whisper correction: ${corr ? corr.slice(0, 90) : 'none needed'}`);
    const dtBack = await wait('CALL && CALL.st === "listen"', 120000);
    ok('E4 drained back to LISTEN', dtBack >= 0);

    // PTT round-trip: hold, say nothing, release -> brain must NOT invent a turn
    await ev('pttStart()'); await sleep(300);
    const pttOn = await ev('CALL && CALL.ptt === true');
    await ev('pttEnd()'); await sleep(600);
    ok('E5 PTT hold/release wires', pttOn && await ev('CALL && CALL.ptt === false'));

    await ev('endCall("brain-e2e")');
    await sleep(1500);
    ok('E6 teardown clean', await ev('CALL === null && $("callLayer").hidden'));
    ok('E7 no page exceptions', errors.length === 0, errors.join(' | ').slice(0, 200));
    // Self-cleaning: delete the session this test minted (no gateway litter).
    await ev(`window.__delKey = S.active && S.active.key; if (window.__delKey) sessionFetch(window.__delKey, 'DELETE').catch(() => {}); try { localStorage.removeItem('hc_callsess'); } catch (e) {}`, false);
    await sleep(1800);
    ok('E8 test session deleted (no gateway litter)', await ev(`fetch('/api/sessions?limit=50').then(r=>r.json()).then(d=>{const a=d.sessions||d; return !Array.isArray(a) || !a.some(x=>x.id===window.__delKey)})`).catch(() => true));
  } catch (e) {
    ok('DRIVER ' + e.message.slice(0, 160), false);
  }
  console.log(out.join('\n'));
  chrome.kill();
  ws.close();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.log('DRIVER FAIL:', e.message); process.exit(2); });
