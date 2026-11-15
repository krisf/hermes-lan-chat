#!/usr/bin/env node
/* voice-e2e.js — end-to-end regression for the two-way voice call path.
 * Exercises the EXACT proxies the mobile browser uses:
 *   gate login -> POST /api/audio/transcribe (routed to the CPU sidecar)
 *   WS /api/audio/speak-stream  (text deltas in, sentence PCM out, barge-in stop)
 *   WS /api/audio/transcribe-stream (must fall back gracefully on local whisper)
 *   /mic-setup, /cert.pem, https listener, health shape
 * Usage: node test/voice-e2e.js  (creds from ~/.hermes/secrets/hermes-lan-chat.env CHAT_USER/PASS)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const WebSocket = require('ws');

const env = Object.fromEntries(fs.readFileSync(path.join(os.homedir(), '.hermes/secrets/hermes-lan-chat.env'), 'utf8')
  .split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const GATE = 'Basic ' + Buffer.from(env.CHAT_USER + ':' + env.CHAT_PASS).toString('base64');
const BASE = 'http://127.0.0.1:8898';
let fails = 0;
const ok = (name, cond, extra) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); if (!cond) fails++; };

function req(method, urlPath, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + urlPath);
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method,
      headers: Object.assign({ authorization: GATE }, body ? { 'content-type': 'application/json' } : {}),
      timeout: opts.timeout || 30000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject); r.on('timeout', () => { r.destroy(new Error('timeout')); });
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

(async () => {
  // 1. health
  let r = await req('GET', '/api/health');
  const h = JSON.parse(r.body);
  ok('health gate ok', r.status === 200);
  ok('health advertises sidecar STT', h.stt === 'sidecar', JSON.stringify({ stt: h.stt, secure_port: h.secure_port }));

  // 2. mic-setup + cert download
  r = await req('GET', '/mic-setup');
  ok('/mic-setup served', r.status === 200 && r.body.includes('Certificate Trust Settings'));
  r = await req('GET', '/cert.pem');
  ok('/cert.pem download', r.status === 200 && r.body.toString().includes('BEGIN CERTIFICATE'));

  // 3. gate denies anonymous
  await new Promise((resolve) => {
    const u = new URL(BASE + '/api/health');
    http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET' }, (res) => {
      ok('anon REST still 401', res.statusCode === 401, 'got ' + res.statusCode); res.resume(); res.on('end', resolve);
    }).on('error', resolve).end();
  });

  // 4. TTS POST (piper via gateway)
  r = await req('POST', '/api/audio/speak', { text: 'Voice loop self test.' });
  const j = JSON.parse(r.body);
  ok('POST speak (piper)', r.status === 200 && j.ok && j.data_url.startsWith('data:audio/'), 'provider=' + j.provider);
  const wav = Buffer.from(j.data_url.split(',')[1], 'base64');

  // 5. STT round trip through the proxy -> sidecar
  const t0 = Date.now();
  r = await req('POST', '/api/audio/transcribe', { data_url: 'data:audio/wav;base64,' + wav.toString('base64'), mime_type: 'audio/wav' }, { timeout: 60000 });
  const tr = JSON.parse(r.body);
  const text = (tr.transcript || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  ok('transcribe round trip', r.status === 200 && text.includes('voice loop self test'), `"${(tr.transcript||'').trim()}" ${Date.now()-t0}ms`);

  // 6. speak-stream WS through the proxy: start frame + PCM + end, with TTFB measured
  const wsUrl = 'ws://127.0.0.1:8898/api/audio/speak-stream';
  const t0s = Date.now();
  const sp = await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { authorization: GATE }, handshakeTimeout: 15000 });
    const st = { start: null, bytes: 0, end: false, ttfb: 0, error: null };
    ws.on('open', () => {
      ws.send(JSON.stringify({ text: 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs.' }));
      ws.send(JSON.stringify({ done: true }));
    });
    ws.on('message', (buf, isBinary) => {
      if (isBinary) { st.bytes += buf.length; if (!st.ttfb) st.ttfb = Date.now() - t0s; return; }
      const f = JSON.parse(buf.toString());
      if (f.type === 'start') st.start = f.sample_rate;
      else if (f.type === 'end') st.end = true;
      else if (f.type === 'error') st.error = f.message;
      if (f.type === 'end') { ws.close(); resolve(st); }
    });
    ws.on('error', (e) => reject(e));
    setTimeout(() => resolve(st), 25000);
  });
  ok('speak-stream WS (start frame)', sp.start >= 16000 && sp.start <= 48000, 'rate=' + sp.start + (sp.error ? ' err=' + sp.error : ''));
  ok('speak-stream PCM streamed', sp.bytes > 40000, sp.bytes + ' bytes, first audio +' + sp.ttfb + 'ms');
  ok('speak-stream end frame', sp.end);

  // 7. barge-in: long text, stop after first audio -> socket must close promptly, no end frame
  const bar = await new Promise((resolve) => {
    const ws = new WebSocket(wsUrl, { headers: { authorization: GATE }, handshakeTimeout: 15000 });
    const st = { bytes: 0, ended: false, closedAt: 0, firstAudioAt: 0 };
    ws.on('open', () => ws.send(JSON.stringify({ text: 'One. Two. Three. Four. Five. Six. Seven. Eight. Nine. Ten. Eleven. Twelve. Thirteen. Fourteen. ' })));
    ws.on('message', (buf, isBinary) => {
      if (isBinary) { st.bytes += buf.length; if (!st.firstAudioAt) { st.firstAudioAt = Date.now(); ws.send(JSON.stringify({ stop: true })); } return; }
      const f = JSON.parse(buf.toString());
      if (f.type === 'end') st.ended = true;
    });
    ws.on('close', () => { st.closedAt = Date.now(); resolve(st); });
    setTimeout(() => { ws.terminate(); resolve(st); }, 20000);
  });
  const cutoff = bar.firstAudioAt ? (bar.closedAt - bar.firstAudioAt) : 99999;
  ok('barge-in stops synthesis', bar.bytes > 0 && !bar.ended && cutoff < 6000, `${bar.bytes}B audio, closed ${cutoff}ms after first frame, end-frame=${bar.ended}`);

  // 8. transcribe-stream must degrade gracefully (local whisper has no live wire)
  const ts = await new Promise((resolve) => {
    const ws = new WebSocket('ws://127.0.0.1:8898/api/audio/transcribe-stream', { headers: { authorization: GATE }, handshakeTimeout: 15000 });
    let out = null;
    ws.on('open', () => ws.send(JSON.stringify({ sample_rate: 16000 })));
    ws.on('message', (buf, isBinary) => { if (!isBinary) { try { out = JSON.parse(buf.toString()); } catch (e) {} } });
    ws.on('error', () => {}); ws.on('close', () => resolve(out));
    setTimeout(() => { ws.terminate(); resolve(out); }, 10000);
  });
  ok('transcribe-stream graceful fallback', !!ts && ts.type === 'error', JSON.stringify(ts).slice(0, 120));

  // 9. https listener answers with the new cert
  await new Promise((resolve) => {
    https.get('https://127.0.0.1:8899/api/health', { headers: { authorization: GATE }, rejectUnauthorized: false, timeout: 8000 }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let hh = {}; try { hh = JSON.parse(Buffer.concat(chunks).toString()); } catch (e) {}
        ok('https :8899 health', res.statusCode === 200 && hh.stt === 'sidecar');
        resolve();
      });
    }).on('error', (e) => { ok('https :8899 health', false, e.message); resolve(); }).end();
  });

  console.log(fails ? `\n${fails} FAILURE(S)` : '\nALL GREEN');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('harness error:', e); process.exit(2); });
