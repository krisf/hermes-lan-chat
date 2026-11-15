#!/usr/bin/env node
/* reasoning-call.js — regression for voice-call reasoning pinning (call mode in index.html).
 * Contract proved through the REAL proxy :8898 (same /ws bridge the phone uses):
 *   1. fresh session reports the global effort (config.get reasoning)
 *   2. config.set value:'none' (2026-10-25 Fast mode) lands SESSION-scoped and reads back
 *      as 'none' — i.e. thinking disabled, first spoken word in ~60-80 ms
 *   3. the 🧠 toggle (value:'low') and back work on the same session
 *   4. a second, untouched session still reports the global effort (no bleed)
 *   5. hang-up-style restore (config.set prev) returns the session to the prior effort
 *   6. ~/.hermes/config.yaml agent.reasoning_effort is byte-for-byte unchanged
 * Usage: node test/reasoning-call.js   (creds from ~/.hermes/secrets/hermes-lan-chat.env)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const env = Object.fromEntries(fs.readFileSync(path.join(os.homedir(), '.hermes/secrets/hermes-lan-chat.env'), 'utf8')
  .split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const GATE = { authorization: 'Basic ' + Buffer.from(env.CHAT_USER + ':' + env.CHAT_PASS).toString('base64') };
const CFG = path.join(os.homedir(), '.hermes/config.yaml');
let fails = 0;
const ok = (name, cond, extra) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); if (!cond) fails++; };

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:8898/ws', { headers: GATE, handshakeTimeout: 15000 });
    let id = 0;
    const pending = new Map();
    ws.on('open', () => {
      ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'ready', params: {} }));
      resolve({
        rpc: (method, params) => new Promise((res, rej) => {
          const rid = 'rc' + (++id);
          pending.set(rid, { res, rej });
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: rid, method, params: params || {} }));
          setTimeout(() => { if (pending.delete(rid)) rej(new Error(method + ' timed out')); }, 20000);
        }),
        close: () => { try { ws.close(); } catch (e) {} },
      });
    });
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id); pending.delete(m.id);
        m.error ? rej(new Error(m.error.message || JSON.stringify(m.error))) : res(m.result);
      }
    });
    ws.on('error', reject);
  });
}
const effortOf = async (c, sid) => (await c.rpc('config.get', { session_id: sid, key: 'reasoning' })).value;

(async () => {
  const cfgBefore = fs.readFileSync(CFG, 'utf8');
  const c = await connect();

  const s1 = await c.rpc('session.create', { source: 'web', close_on_disconnect: false });
  const s2 = await c.rpc('session.create', { source: 'web', close_on_disconnect: false });
  const sid1 = s1.session_id, sid2 = s2.session_id;

  const base = await effortOf(c, sid1);
  ok('fresh session reports global effort', !!base, `effort=${base}`);
  ok('global is not already low (test needs a pinned level to be meaningful)', base !== 'low', `effort=${base}`);

  // call starts: Fast mode pins 'none' (thinking disabled) — what callReasoningSet('none') does
  await c.rpc('config.set', { session_id: sid1, key: 'reasoning', value: 'none' });
  ok("session pinned to 'none' (thinking off) after call start", (await effortOf(c, sid1)) === 'none',
     `effort=${await effortOf(c, sid1)}`);
  ok('sibling session untouched (session-scoped, no global bleed)', (await effortOf(c, sid2)) === base);
  ok('config.yaml untouched by session-scoped set', fs.readFileSync(CFG, 'utf8') === cfgBefore);

  // 🧠 mid-call toggle: park on 'low', then back to 'none'
  await c.rpc('config.set', { session_id: sid1, key: 'reasoning', value: 'low' });
  ok("🧠 toggle parks the session on 'low'", (await effortOf(c, sid1)) === 'low');
  await c.rpc('config.set', { session_id: sid1, key: 'reasoning', value: 'none' });
  ok('⚡ toggle returns the session to fast mode', (await effortOf(c, sid1)) === 'none');
  ok('toggling never touched the sibling session', (await effortOf(c, sid2)) === base);

  // hang up: restore prior effort (exactly what callReasoningRestore() does)
  await c.rpc('config.set', { session_id: sid1, key: 'reasoning', value: base });
  ok('prior effort restored on hang-up', (await effortOf(c, sid1)) === base);

  c.close();
  console.log(fails ? `\nREASONING-CALL: ${fails} FAIL(S)` : '\nREASONING-CALL GREEN');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('REASONING-CALL CRASH:', e.message); process.exit(2); });
