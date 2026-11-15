#!/usr/bin/env node
/* call-loop.js — full TURN simulation of the browser call mode through the proxy:
 * chat WS (/ws) session.create + prompt.submit, stream message.delta into
 * /api/audio/speak-stream exactly like index.html does, and report the latency
 * profile the phone experiences (submit -> first delta -> first audio -> drain).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const WebSocket = require('ws');
const env = Object.fromEntries(fs.readFileSync(os.homedir() + '/.hermes/secrets/hermes-lan-chat.env', 'utf8')
  .split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const GATE = { authorization: 'Basic ' + Buffer.from(env.CHAT_USER + ':' + env.CHAT_PASS).toString('base64') };
const t0 = Date.now();
const mark = (m) => console.log(`+${((Date.now() - t0) / 1000).toFixed(2)}s  ${m}`);

(async () => {
  const ws = new WebSocket('ws://127.0.0.1:8898/ws', { headers: GATE, handshakeTimeout: 15000 });
  let rpcId = 0;
  const rpc = (method, params) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params: params || {} }));
  const sp = { ws: null, rate: 24000, bytes: 0, firstDelta: 0, firstAudio: 0, done: false, pcm: [] };

  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  mark('chat WS open');

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.method === 'event' || (m.params && m.params.type)) {
      const ev = m.params || m;
      const type = ev.type || (ev.method || '').replace(/^event\./, '');
      const payload = ev.payload || {};
      if (type === 'message.delta') {
        if (!sp.firstDelta) { sp.firstDelta = Date.now(); startSpeak(); }
        feed((payload.text || ''));
      } else if (type === 'message.complete') {
        if (payload.text && !sp.firstDelta) { sp.firstDelta = Date.now(); startSpeak(); feed(payload.text); }
        if (sp.ws) { sp.ws.send(JSON.stringify({ done: true })); sp.done = true; }
      }
    }
  });
  function startSpeak() {
    sp.ws = new WebSocket('ws://127.0.0.1:8898/api/audio/speak-stream', { headers: GATE });
    sp.ws.binaryType = 'arraybuffer';
    sp.ws.on('message', (buf, isBin) => {
      if (!isBin) return;
      const n = buf.byteLength || buf.length;
      sp.bytes += n; sp.pcm.push(Buffer.from(buf));
      if (!sp.firstAudio) { sp.firstAudio = Date.now(); mark('FIRST AUDIO PCM +' + ((sp.firstAudio - sp.firstDelta)) + 'ms after first token'); }
    });
    sp.ws.on('open', () => mark('speak-stream WS open'));
    sp.ws.on('close', () => {
      if (!sp.done) return;
      const wav = wavFrom(sp.pcm, sp.rate);
      fs.writeFileSync(__dirname + '/turn_reply.wav', wav);
      mark(`drained: ${sp.bytes} PCM bytes -> turn_reply.wav (rate 24000)`);
      console.log(sp.bytes > 50000 ? 'CALL LOOP GREEN' : 'CALL LOOP WEAK (little audio)');
      process.exit(sp.bytes > 50000 ? 0 : 1);
    });
  }
  function feed(t) { if (sp.ws && sp.ws.readyState === 1) sp.ws.send(JSON.stringify({ text: t })); else if (sp.ws) setTimeout(() => feed(t), 40); }

  let sid = null;
  rpc('session.create', { source: 'web', close_on_disconnect: false });
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.id && m.result && m.result.session_id && !sid) {
      sid = m.result.session_id;
      mark('session ' + sid.slice(0, 8));
      rpc('prompt.submit', { session_id: sid, text: 'Reply with exactly two short spoken sentences about the sea. No lists, no markdown.', title_preview: 'voice call test' });
      mark('prompt submitted');
    }
  });
  ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'ready', params: {} }));
  setTimeout(() => { console.log('TIMEOUT with', sp.bytes, 'bytes'); process.exit(2); }, 120000);
})();

function wavFrom(chunks, rate) {
  const data = Buffer.concat(chunks);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
