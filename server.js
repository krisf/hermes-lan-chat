#!/usr/bin/env node
/**
 * hermes-lan-chat — slim LAN front-end for a headless `hermes serve` backend.
 *
 * Why a proxy at all: the backend (this box, 100.120.40.115:9119) gates every
 * request with (a) a Host header that must equal the bound interface — DNS
 * rebinding defence — and (b) cookie auth for REST / access-token auth for
 * /api/ws. A raw browser on the LAN cannot set the Host header, so this tiny
 * server holds the backend session (login + cookie + token) and exposes:
 *
 *   GET  /                    the chat UI (public/)
 *   GET  /api/health          proxy + backend liveness
 *   POST /api/login           {username, password} -> backend basic login
 *   GET  /api/sessions        passthrough (limit/offset/order/archived/q...)
 *   GET  /api/search          passthrough to /api/sessions/search
 *   GET  /api/session-messages?id=&limit=   passthrough
 *   PATCH/DELETE /api/session?id=           rename/archive/pin / delete
 *   GET  /api/model, /api/status            passthrough
 *   WS   /ws                  JSON-RPC pipe to backend /api/ws (gateway protocol)
 *
 * The browser never sees backend credentials; the WS pipe forwards
 * newline-equivalent JSON frames verbatim (gateway events + RPC replies) and
 * injects {"proxy_event": ...} control frames for its own lifecycle.
 */
'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { WebSocket, WebSocketServer } = require('ws');

const BACKEND = (process.env.BACKEND || 'http://100.120.40.115:9119').replace(/\/+$/, '');
const BACKEND_URL = new URL(BACKEND);

/* "Private Local Inference" pick: qwen3.8-27b:auto when the CAST engine serves
 * it, else the qwen3.8-27b-local alias (normal path). The probe hits the same
 * host as the backend on :8180; LLM_MODELS_URL overrides it. */
const { LOCAL_PICK_MODEL, LOCAL_AUTO_MODEL, autoAvailable, resolvePickModel } = require('./resolve-local-model');
const LLM_MODELS_URL = process.env.LLM_MODELS_URL
  || `${BACKEND_URL.protocol}//${BACKEND_URL.hostname}:8180/v1/models`;
// The backend rejects any Host that isn't the interface it bound to.
const BACKEND_HOST = process.env.BACKEND_HOST_HEADER || BACKEND_URL.host;
const PORT = parseInt(process.env.PORT || '8898', 10);
const HOST = process.env.HOST || '0.0.0.0';
const USER = process.env.LAN_USER || '';
const PASS = process.env.LAN_PASS || '';
/* --- LAN front gate (basic auth) — the proxy holds the backend session, so it
   MUST NOT be an open agent drive on the LAN. Set CHAT_USER/CHAT_PASS. --- */
const GATE_USER = process.env.CHAT_USER || '';
const GATE_PASS = process.env.CHAT_PASS || '';
const GATE_COOKIE = 'hc_gate';
function gateToken() {
  return crypto.createHash('sha256').update(`hermes-lan-chat:gate:${GATE_USER}:${GATE_PASS}`).digest('hex');
}
function cookieVal(req, name) {
  const h = req.headers.cookie || '';
  for (const part of h.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1));
  }
  return '';
}
const sha = (s) => crypto.createHash('sha256').update(s).digest();
function credsMatch(a, b, ua, ub) {
  return crypto.timingSafeEqual(sha(String(a ?? '')), sha(ua)) && crypto.timingSafeEqual(sha(String(b ?? '')), sha(ub));
}
/* ---- brute-force defense (11-14) ----------------------------------------
 * Per-IP failure budget: 5 bad credential attempts in 15 min -> lockout,
 * 15m doubling per strike up to 6h. A global breaker (40 failures across all
 * IPs within 5 min -> +60s freeze on NEW authentications) absorbs distributed
 * guessing. Issued gate COOKIES are never affected: the limiter only gates
 * credential ATTEMPTS (login form + HTTP Basic + WS auth). Direct-attach app
 * (no reverse proxy), so the socket IP is the true client. */
const L_WIN = 15 * 60e3, L_MAX = 5, L_LOCK0 = 15 * 60e3, L_LOCKMAX = 6 * 3600e3;
const G_WIN = 5 * 60e3, G_MAX = 40, G_PENALTY = 60e3;
const lb = new Map();                       // ip -> { fails, win, lockUntil, strikes }
let gFail = { n: 0, win: 0 };
const TRUST_XFF = process.env.TRUST_XFF === '1';
const isPrivIp4 = (n) => Number.isFinite(n) && (
  (n >>> 24) === 10 ||                          // 10.0.0.0/8
  (n >>> 20) === 2753 ||                        // 172.16.0.0/12  (172*16 + 1)
  (n >>> 16) === 49320 ||                       // 192.168.0.0/16
  (n >>> 24) === 127 ||                         // loopback
  (n >>> 22) === 401 ||                         // 100.64.0.0/10 CGNAT (tailnet)
  (n >>> 16) === 43518);                        // 169.254.0.0/16
function xffLeftmost(req) {
  const x = req.headers['x-forwarded-for'];
  if (!x) return '';
  let s = String(x).split(',')[0].trim();
  if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7);
  const v4 = parseV4(s);
  if (v4 !== null) return s;
  if (parseV6(s) !== null) return s;
  return '';
}
function realClientIp(req) {
  // Trust order (only consulted when the socket peer is private = our own proxy chain):
  //   CF-Connecting-IP   -> set by Cloudflare when the record is orange-proxied;
  //                         survives the UDR7 L7 forwarder (which stamps XFF=192.168.0.1
  //                         and kills the real client IP on grey-cloud routes)
  //   X-Forwarded-For    -> leftmost entry (Caddy default; real client when Caddy
  //                         terminates directly, e.g. tailscale serve / future L4)
  //   X-Real-IP          -> this estate's Caddy convention (header_up X-Real-IP {remote_host})
  const cf = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cf) {
    let s = cf;
    if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7);
    if (parseV4(s) !== null || parseV6(s) !== null) return s;
  }
  const x = xffLeftmost(req);
  if (x) return x;
  const r = String(req.headers['x-real-ip'] || '').trim();
  if (r) {
    let s = r;
    if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7);
    if (parseV4(s) !== null || parseV6(s) !== null) return s;
  }
  return '';
}
const clientIp = (req) => {
  const sock = req.socket.remoteAddress || '?';
  if (TRUST_XFF) {
    let s = String(sock);
    if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7);
    const n = parseV4(s);
    const privSock = (n !== null && isPrivIp4(n)) || s === '::1' || s === '?' || s.includes(':');
    if (privSock) {
      const x = realClientIp(req);
      if (x) {
        if (process.env.DEBUG_XFF === '1') console.log(`[xff] sock=${sock} cf=${req.headers['cf-connecting-ip'] || ''} xff=${req.headers['x-forwarded-for'] || ''} real=${req.headers['x-real-ip'] || ''} -> using ${x}`);
        return x;                                 // single trusted reverse proxy hop (Caddy/CF)
      }
    }
  }
  return sock;
};
function bucket(ip) {
  const now = Date.now();
  let b = lb.get(ip);
  if (!b) { b = { fails: 0, win: now, lockUntil: 0, strikes: 0 }; lb.set(ip, b); }
  else if (b.lockUntil < now && now - b.win > L_WIN) { b.fails = 0; b.win = now; }
  return b;
}
// seconds of lock remaining for this request (0 = free to attempt)
function lockFor(req) {
  if (!GATE_USER || !GATE_PASS) return 0;
  const now = Date.now();
  const b = lb.get(clientIp(req));
  let until = b && b.lockUntil > now ? b.lockUntil : 0;
  if (gFail.n >= G_MAX && gFail.win + G_WIN > now) until = Math.max(until, gFail.win + G_WIN + G_PENALTY);
  return Math.max(0, Math.ceil((until - now) / 1000));
}
function noteFail(req, how) {
  const ip = clientIp(req), now = Date.now(), b = bucket(ip);
  b.fails++;
  if (gFail.win + G_WIN < now) gFail = { n: 0, win: now };
  gFail.n++;
  if (gFail.n === G_MAX) console.warn(`[gate] global login breaker tripped: ${G_MAX} failures in 5m (all new auths frozen ${G_PENALTY / 1000}s)`);
  if (b.fails === L_MAX) {
    const ms = Math.min(L_LOCK0 * 2 ** b.strikes, L_LOCKMAX); b.strikes++;
    b.lockUntil = now + ms;
    console.warn(`[gate] LOCKED ${ip} for ${Math.round(ms / 60e3)}m after ${L_MAX} ${how} failures`);
  } else if (b.fails > L_MAX) {
    b.lockUntil = Math.max(b.lockUntil, now + L_LOCK0);   // keep poking extends it
  }
  console.warn(`[gate] bad ${how} from ${ip} (${b.fails}/${L_MAX})`);
}
function noteOk(req) { lb.delete(clientIp(req)); }
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of lb) if (v.lockUntil < now && now - v.win > L_WIN) lb.delete(k);
  if (lb.size > 10000) lb.clear();
}, 600e3).unref?.();
/* ---- web push: "reply ready" notifications (PWA, mirrors tapo PWA 11-15) --
 * Fires when the agent finishes a turn in a session that was prompted from
 * this web app AND no open web client is actually looking at it (window
 * hidden / socket gone). Subscriptions persist under PUSH_DATA_DIR so phone
 * installs survive redeploys. All sends are best-effort; push must NEVER
 * break a chat. */
const webpush = require('web-push');
const PUSH_DATA_DIR = (() => {
  const d = process.env.PUSH_DATA_DIR || '/data';
  try { fs.accessSync(d, fs.constants.W_OK); return d; } catch { return path.join(__dirname, 'data'); }
})();
const PUSH_SUBS_FILE = path.join(PUSH_DATA_DIR, 'push_subscriptions.json');
const PUSH_ON = !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
if (PUSH_ON) {
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@localhost',
    process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
}
let pushSubs = [];
try { const j = JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, 'utf8')); if (Array.isArray(j)) pushSubs = j; } catch { /* first boot */ }
function saveSubs() {
  const tmp = PUSH_SUBS_FILE + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(pushSubs)); fs.renameSync(tmp, PUSH_SUBS_FILE); } catch (e) { console.error('[push] subs save failed:', e.message); }
}
const pushLast = new Map();     // tag -> ts (cooldown per session)
const PUSH_COOLDOWN_MS = +(process.env.PUSH_COOLDOWN_S || 45) * 1000;
function pruneGone(sub, why) {
  const i = pushSubs.indexOf(sub);
  if (i >= 0) { pushSubs.splice(i, 1); saveSubs(); }
  console.warn(`[push] pruned subscription (${why})`);
}
async function sendPush(payload, subs) {
  if (!PUSH_ON || !pushSubs.length) return { sent: 0, failed: 0 };
  const list = subs || pushSubs.slice();
  let sent = 0, failed = 0;
  for (const sub of list) {
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
      sent++;
    } catch (e) {
      failed++;
      if (e && (e.statusCode === 404 || e.statusCode === 410)) pruneGone(sub, String(e.statusCode));
    }
  }
  if (subs) saveSubs();
  console.log(`[push] "${payload.title}" → ${sent} sent, ${failed} failed (${pushSubs.length} subs)`);
  return { sent, failed };
}
/* ---- turn-complete detector ----------------------------------------------
 * pending: sid -> {t0, count0, title}. Created when the bridge forwards a
 * prompt.submit (so we NEVER push for desktop-driven chats). Closed by the
 * message.complete event when nobody is looking, or by a quiet-period poller
 * when the browser socket died mid-turn (phone locked — the main use case). */
const pending = new Map();
const PENDING_MAX_AGE_MS = 45 * 60e3;
const chatConns = new Set();    // open chat WebSockets (browser side)
const connMeta = new WeakMap(); // ws -> {viewSid, visible}
function viewerWatching(sid) {
  for (const c of chatConns) {
    if (c.readyState !== WebSocket.OPEN) continue;
    const m = connMeta.get(c);
    if (m && m.viewSid === sid && m.visible) return true;
  }
  return false;
}
function titleFromResult(r) {
  try { return (r && (r.info && r.info.title || r.title || r.session && r.session.title)) || ''; } catch { return ''; }
}
function maybePushDone(sid, title) {
  pending.delete(sid);
  if (!PUSH_ON || !pushSubs.length || !sid) return;
  if (viewerWatching(sid)) return;
  const last = pushLast.get(sid) || 0;
  if (Date.now() - last < PUSH_COOLDOWN_MS) return;
  pushLast.set(sid, Date.now());
  (async () => {
    let t = title || '';
    if (!t) {
      try {
        const sess = await ensureSession();
        const r = await backendRequest('GET', `/api/sessions?limit=100&offset=0&order=recent`, null, sess.cookieHeader);
        const j = (() => { try { return JSON.parse(r.body); } catch { return {}; } })();
        const rows = j.sessions || j.items || [];
        const row = rows.find((x) => x.id === sid);
        t = (row && row.title) || '';
      } catch { /* body stays generic */ }
    }
    sendPush({ title: '💬 Hermes reply ready', body: t || 'Your agent finished a reply', url: '/?session=' + encodeURIComponent(sid), tag: sid }).catch(() => {});
  })();
}
function sniffBrowserJson(j) {
  try {
    if (!j || typeof j !== 'object') return;
    const p = j.params;
    if (j.method === 'hc.view' && p) {                    // client control frame: consume
      const m = connMeta.get(j.__ws) || {}; m.viewSid = p.session_id || null; m.visible = !!p.visible; connMeta.set(j.__ws, m);
      return;
    }
    if (j.method === 'prompt.submit' && p && p.session_id) {
      pending.set(p.session_id, { t0: Date.now(), count0: 0, title: String(p.title_preview || '') });
      const m = connMeta.get(j.__ws) || {}; m.viewSid = p.session_id; m.visible = m.visible !== false; connMeta.set(j.__ws, m);
    } else if ((j.method === 'session.resume' || j.method === 'session.create') && p && p.session_id !== undefined) {
      const m = connMeta.get(j.__ws) || {}; m.viewSid = p.session_id || null; connMeta.set(j.__ws, m);
    }
  } catch { /* sniff is advisory */ }
}
function sniffBackendJson(j) {
  try {
    if (!j || j.method !== 'event' || !j.params) return;
    const ev = j.params, sid = ev.session_id, type = ev.type || '';
    const m = connMeta.get(j.__ws); if (!m) return;
    if (type === 'message.start' && sid && String(ev.role || '') === 'user' && !pending.has(sid)) {
      pending.set(sid, { t0: Date.now(), count0: 0, title: '' });   // turn started elsewhere on this socket
    }
    if (type === 'message.complete' && sid) maybePushDone(sid, m.lastTitle || '');
  } catch { /* advisory */ }
}
function sniffRpcResult(j) {
  try {
    if (!j || !j.result || typeof j.result !== 'object' || !j.result.session_id) return;
    const m = connMeta.get(j.__ws);
    if (m && j.result.info) m.lastTitle = titleFromResult(j.result);
  } catch { /* advisory */ }
}
const pushPoll = setInterval(async () => {
  if (!pending.size || !PUSH_ON) return;
  if (!chatConns.size) { /* all clients gone: still resolve pendings via poll */ }
  let sess;
  try { sess = await ensureSession(); } catch { return; }
  for (const [sid, p] of [...pending]) {
    if (Date.now() - p.t0 > PENDING_MAX_AGE_MS) { pending.delete(sid); continue; }
    try {
      const r = await backendRequest('GET', `/api/sessions/${encodeURIComponent(sid)}`, null, sess.cookieHeader);
      if (r.status !== 200) continue;
      let row = {}; try { row = JSON.parse(r.body); } catch { continue; }
      const title = row.title || p.title;
      if ((row.message_count || 0) > (p.count0 || 0) && p.count0 > 0) { maybePushDone(sid, title); continue; }
      if (p.count0 === 0) p.count0 = row.message_count || 0;
      const la = rowTs(row);
      if (la && Date.now() - la > 25e3 && la > p.t0 && Date.now() - p.t0 > 40e3) { maybePushDone(sid, title); }
    } catch { /* retry next tick */ }
  }
}, 20e3);
pushPoll.unref?.();
function rowTs(row) {
  const v = row.updated_at || row.last_active || row.last_message_at || 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(v || ''); return Number.isNaN(t) ? 0 : t;
}

/* ---- geo-fence: Canadian IPs only (user order 11-14) --------------------
 * Public IPs must fall inside the CA-blob zone (ipdeny.com; baked into the
 * image, refreshed weekly). PRIVATE/MESH space is ALWAYS allowed — RFC1918,
 * loopback, CGNAT 100.64/10 (that is the tailnet), link-local, IPv6 ULA /
 * link-local: LAN + tailnet are this app's own transports and carry no geo
 * signal. GEO_ALLOW_ONLY='' turns the fence off; GEO_TEST_IP overrides the
 * considered IP (testing only). Zones missing/unparseable => public IPs are
 * DENIED (fail closed); a valid cookie does not exempt a foreign IP. */
const GEO_ON = ((process.env.GEO_ALLOW_ONLY || 'CA').trim() === 'CA');
const GEO_DIR = process.env.GEO_DIR || path.join(__dirname, 'data');
const GEO_URLS = [
  ['ca4.zone', 'https://www.ipdeny.com/ipblocks/data/countries/ca.zone'],
  ['ca6.zone', 'https://www.ipdeny.com/ipv6/ipaddresses/blocks/ca.zone'],
];
let GEO4 = [], GEO6 = [];
function parseV4(s) {
  const p = String(s).trim().split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const x of p) { const v = Number(x); if (!Number.isInteger(v) || v < 0 || v > 255) return null; n = n * 256 + v; }
  return n;
}
function parseV6(s) {
  s = String(s).trim(); const z = s.indexOf('%'); if (z >= 0) s = s.slice(0, z);
  const parts = s.split('::'); if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts[1] ? parts[1].split(':') : [];
  if (parts.length === 1 && head.length !== 8) return null;
  if (parts.length === 2 && head.length + tail.length > 7) return null;
  const g = [...head];
  if (parts.length === 2) for (let k = 8 - head.length - tail.length; k > 0; k--) g.push('0');
  g.push(...tail);
  if (g.length !== 8) return null;
  let n = 0n;
  for (const w of g) { if (!/^[0-9a-fA-F]{1,4}$/.test(w)) return null; n = (n << 16n) | BigInt(parseInt(w, 16)); }
  return n;
}
function mergeSorted(rs) {
  rs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
  const out = [];
  const ONE = rs.length && typeof rs[0][0] === 'bigint' ? 1n : 1;   // v6 lists are BigInt; +1 would mix types
  for (const r of rs) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + ONE) { if (r[1] > last[1]) last[1] = r[1]; } else out.push([r[0], r[1]]);
  }
  return out;
}
function geoIn(list, x) { // sorted non-overlapping [lo,hi]
  let lo = 0, hi = list.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1, r = list[m];
    if (x < r[0]) hi = m - 1; else if (x > r[1]) lo = m + 1; else return true;
  }
  return false;
}
function loadGeo() {
  const t4 = [], t6 = [];
  try {
    for (const line of fs.readFileSync(path.join(GEO_DIR, 'ca4.zone'), 'utf8').split('\n')) {
      const s = line.trim(); if (!s || s[0] === '#') continue;
      const [a, p] = s.split('/'); const base = parseV4(a); if (base === null) continue;
      const plen = p === undefined ? 32 : Number(p); if (!Number.isInteger(plen) || plen < 0 || plen > 32) continue;
      const size = 2 ** (32 - plen);
      t4.push([Math.floor(base / size) * size, Math.floor(base / size) * size + size - 1]);
    }
  } catch (e) { console.error('[geo] ca4.zone unreadable — public IPs DENIED:', e.message); }
  try {
    for (const line of fs.readFileSync(path.join(GEO_DIR, 'ca6.zone'), 'utf8').split('\n')) {
      const s = line.trim(); if (!s || s[0] === '#') continue;
      const [a, p] = s.split('/'); const base = parseV6(a); if (base === null) continue;
      const plen = p === undefined ? 128 : Number(p); if (!Number.isInteger(plen) || plen < 0 || plen > 128) continue;
      const shift = BigInt(128 - plen); const lo = (base >> shift) << shift;
      t6.push([lo, lo + (1n << shift) - 1n]);
    }
  } catch (e) { console.error('[geo] ca6.zone unreadable — public IPv6 DENIED:', e.message); }
  GEO4 = mergeSorted(t4); GEO6 = mergeSorted(t6);
  console.log(`[geo] CA zones loaded: ${GEO4.length} v4 / ${GEO6.length} v6 ranges`);
}
loadGeo();
async function geoRefresh() {
  for (const [f, url] of GEO_URLS) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) continue;
      const txt = await r.text();
      if (!/(^|\n)[0-9a-fA-F:.]+\/[0-9]+/.test(txt.slice(0, 2000))) continue;  // sanity: looks like CIDRs
      const tmp = path.join(GEO_DIR, f + '.tmp');
      fs.writeFileSync(tmp, txt); fs.renameSync(tmp, path.join(GEO_DIR, f));
    } catch { /* keep baked/stale copy */ }
  }
  loadGeo();
}
setTimeout(geoRefresh, 60e3).unref?.();
setInterval(geoRefresh, 7 * 86400e3).unref?.();
const PRIV4 = [[10 * 2 ** 24, 11 * 2 ** 24 - 1], [172 * 2 ** 24 + 16 * 2 ** 16, 172 * 2 ** 24 + 31 * 2 ** 16 + 65535],
  [192 * 2 ** 24 + 168 * 2 ** 16, 192 * 2 ** 24 + 168 * 65535 + 65535], [127 * 2 ** 24, 127 * 2 ** 24 + 16777215],
  [100 * 2 ** 24 + 64 * 2 ** 16, 100 * 2 ** 24 + 127 * 2 ** 16 + 65535], [169 * 2 ** 24 + 254 * 2 ** 16, 169 * 2 ** 24 + 255 * 2 ** 16 - 1]];
const PRIV6 = [[0x7f000000n << 96n, (0x7f000001n << 96n) - 1n], [0xff00n << 112n, (0x10000n << 112n) - 1n], [0xfe80n << 112n, (0xfeffc000n << 96n) - 1n]];
const inList = (l, x) => { for (const [a, b] of l) if (x >= a && x <= b) return true; return false; };
function geoIp(req) { return process.env.GEO_TEST_IP || clientIp(req); }
function geoAllow(ipRaw) {
  if (!GEO_ON) return true;
  let s = String(ipRaw || '');
  if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7);
  if (!s.includes(':')) {
    const n = parseV4(s);
    if (n === null) return false;
    return inList(PRIV4, n) || geoIn(GEO4, n);
  }
  const n = parseV6(s);
  if (n === null) return false;
  return (n === 0n || inList(PRIV6, n)) || geoIn(GEO6, n);
}
function geoDeny(req, res) {
  console.warn(`[geo] blocked ${geoIp(req)}`);
  res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('403 — this service is available from Canadian IP addresses only');
}
function gateCookieOk(req) {  const tok = cookieVal(req, GATE_COOKIE);
  return !!tok && tok.length === 64 && crypto.timingSafeEqual(sha(tok), sha(gateToken()));
}
function gateOk(req) {
  if (!GATE_USER || !GATE_PASS) return true;
  if (gateCookieOk(req)) return true;
  const m = /^Basic\s+(.+)$/i.exec(req.headers['authorization'] || '');
  if (!m) return false;
  let raw; try { raw = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return false; }
  const i = raw.indexOf(':'); if (i < 0) return false;
  const ok = credsMatch(raw.slice(0, i), raw.slice(i + 1), GATE_USER, GATE_PASS);
  if (!ok) noteFail(req, 'basic-auth');
  return ok;
}
// Managed browsers (corporate Edge/Chrome policies) can suppress the native
// basic-auth dialog and just render the 401 body — so unauthenticated HTML
// requests get a real login page that sets the gate cookie instead.
const GATE_HTML = (err) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hermes Chat — sign in</title><style>
:root{color-scheme:dark}body{margin:0;min-height:100vh;display:flex;align-items:center;
justify-content:center;background:#0b0e14;color:#e6e9ef;font:15px/1.5 system-ui,sans-serif}
.card{background:#141926;border:1px solid #232a3b;border-radius:14px;padding:28px 30px;
width:min(340px,88vw)}h1{font-size:17px;margin:0 0 4px}.sub{color:#8b93a7;font-size:13px;
margin:0 0 18px}label{display:block;font-size:12px;color:#8b93a7;margin:12px 0 4px}
input{width:100%;box-sizing:border-box;background:#0b0e14;border:1px solid #2a3247;
border-radius:8px;color:#e6e9ef;padding:10px 12px;font:inherit}
input:focus{outline:none;border-color:#4c7dff}button{margin-top:18px;width:100%;
background:#4c7dff;border:0;border-radius:8px;color:#fff;padding:11px;font:inherit;
font-weight:600;cursor:pointer}button:active{transform:translateY(1px)}
.err{color:#ff6b6b;font-size:13px;margin:12px 0 0}</style></head><body>
<form class="card" method="POST" action="/gate/login">
<h1>Hermes Chat</h1><p class="sub">Sign in to continue</p>
${err ? `<p class="err">${err}</p>` : ''}
<label>Username</label><input name="user" autocomplete="username" autofocus required>
<label>Password</label><input name="pass" type="password" autocomplete="current-password" required>
<button>Sign in</button></form></body></html>`;
function lockHtml(sec) { return GATE_HTML(`Too many failed sign-ins — locked for ${Math.max(1, Math.ceil(sec / 60))} more minute(s).`); }
function handleGateLogin(req, res) {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 16384) { res.writeHead(413); res.end(); req.destroy(); } });
  req.on('end', () => {
    const rl = lockFor(req);
    if (rl) { res.writeHead(429, { 'Retry-After': String(rl), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(lockHtml(rl)); }
    let form; try { form = new URLSearchParams(body); } catch { form = new URLSearchParams(); }
    const ok = form.get('user') != null && form.get('pass') != null
      && credsMatch(form.get('user'), form.get('pass'), GATE_USER, GATE_PASS);
    if (!ok) {
      noteFail(req, 'login');
      const rl2 = lockFor(req);
      if (rl2) { res.writeHead(429, { 'Retry-After': String(rl2), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(lockHtml(rl2)); }
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(GATE_HTML('Invalid credentials'));
    }
    noteOk(req);
    console.log(`[gate] login OK from ${clientIp(req)}`);
    res.writeHead(302, {
      Location: '/',
      'Set-Cookie': `${GATE_COOKIE}=${gateToken()}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`,
    });
    res.end();
  });
}
const GATE_401 = { 'WWW-Authenticate': 'Basic realm="Hermes Chat"', 'Content-Type': 'text/plain' };
const PUBLIC = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

/* ---------------- backend session (cookie + access token) ---------------- */

let session = null;            // { cookieHeader, accessToken }
let loginPromise = null;

function backendRequest(method, urlPath, bodyObj, cookieHeader, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const data = bodyObj === undefined ? null : Buffer.from(JSON.stringify(bodyObj));
    const req = http.request({
      hostname: BACKEND_URL.hostname,
      port: BACKEND_URL.port || 80,
      method,
      path: urlPath,
      headers: {
        Host: BACKEND_HOST,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        adoptRotatedCookies(res.headers);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error('backend timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function login(username, password) {
  const r = await backendRequest('POST', '/auth/password-login',
    { provider: 'basic', username, password });
  if (r.status !== 200) {
    const err = new Error(`backend login ${r.status}: ${r.body.slice(0, 200)}`);
    err.status = r.status;
    throw err;
  }
  const pairs = (r.headers['set-cookie'] || []).map((c) => c.split(';')[0]);
  const cookieHeader = pairs.join('; ');
  const at = pairs.find((p) => p.startsWith('hermes_session_at='));
  if (!at) throw new Error('login produced no hermes_session_at cookie');
  return { cookieHeader, accessToken: at.split('=').slice(1).join('=') };
}

function ensureSession() {
  if (session) return loginPromise || Promise.resolve(session);
  if (!USER || !PASS) return Promise.reject(Object.assign(new Error('no backend credentials configured'), { status: 401 }));
  if (!loginPromise) {
    loginPromise = login(USER, PASS)
      .then((s) => { session = s; return s; })
      .catch((e) => { loginPromise = null; throw e; });
  }
  return loginPromise;
}

function invalidateSession() { session = null; loginPromise = null; }

// The backend rotates the session on every refresh (sliding expiry + reuse
// detection): passthrough responses carry fresh set-cookie headers, and our
// cached cookie/token pair dies the moment the backend rotates behind us.
// Adopt any rotated cookies so the cache can't go stale, and force a re-login
// whenever a backend WS handshake fails (see backend 'close' handler).
function adoptRotatedCookies(resHeaders) {
  if (!session) return;
  const pairs = (resHeaders && resHeaders['set-cookie'] || []).map((c) => c.split(';')[0]);
  const at = pairs.find((p) => p.startsWith('hermes_session_at='));
  if (!at) return;
  const map = new Map(session.cookieHeader.split('; ').map((p) => {
    const i = p.indexOf('='); return [p.slice(0, i), p.slice(i + 1)];
  }));
  for (const p of pairs) { const i = p.indexOf('='); if (i > 0) map.set(p.slice(0, i), p.slice(i + 1)); }
  session.cookieHeader = [...map].map(([k, v]) => `${k}=${v}`).join('; ');
  session.accessToken = at.split('=').slice(1).join('=');
}

/* ---------------- visibility filter (LAN vs Tailscale) ----------------
 * ComfyUI / contact-sheet sessions are noise on the plain-LAN view; they are
 * hidden there but fully visible when the site is opened via the Tailscale
 * address (100.64.0.0/10). Enforced here, not in the UI, so both the session
 * list and search are covered and the rule can't be bypassed client-side. */
const HIDE_RE = /(comfy[\s_-]?ui|contact sheet)/i;
function isTailscaleHost(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '');
  // CGNAT 100.64.0.0/10 addresses and MagicDNS ts.net hostnames are both tailnet views.
  return /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(host) || /\.ts\.net$/.test(host);
}
function hideRow(row) {
  return HIDE_RE.test(String(row.title || '')) || HIDE_RE.test(String(row.preview || row.snippet || ''));
}
const isCronRow = (r) => r.source === 'cron' || r.created_source === 'cron';
function rowHiddenId(row) {
  return row.session_id || row.id || row.lineage_root || '';
}
/* Search snippets quote raw tool output, which mentions "comfyui" incidentally in
 * unrelated sessions. For search we hide only rows that are comfy/contact-sheet
 * SESSIONS: title match, or the session appears in the hidden set derived from
 * the (title|preview) rule over the full list. Cached briefly; best-effort. */
let _hidCache = { at: 0, ids: new Set() };
async function hiddenIds() {
  if (Date.now() - _hidCache.at < 60000) return _hidCache.ids;
  try {
    const ids = new Set();
    let sess = await ensureSession();
    for (let off = 0; off < 2000; off += 100) {
      const r = await backendRequest('GET', `/api/sessions?limit=100&offset=${off}&order=recent`, undefined, sess.cookieHeader);
      if (r.status !== 200) break;
      const d = JSON.parse(r.body);
      const rows = d.sessions || [];
      for (const s of rows) {
        if (hideRow(s)) { ids.add(s.id); if (s.lineage_root) ids.add(s.lineage_root); }
      }
      if (rows.length < 100 || off + rows.length >= (d.total || 0)) break;
    }
    _hidCache = { at: Date.now(), ids };
  } catch (_) { /* keep previous cache */ }
  return _hidCache.ids;
}
function filterHidden(body) {
  try {
    const d = JSON.parse(body);
    if (Array.isArray(d.sessions)) {
      d.sessions = d.sessions.filter((s) => !isCronRow(s));
      d.count = d.sessions.length;
    }
    return JSON.stringify(d);
  } catch (_) { return body; }
}
/* LAN view additionally drops comfy/contact-sheet sessions. Pinned rows are
 * hoisted above the recency sort so activity elsewhere can't bury them.
 * Runtime-noise rows are hidden (see isRuntimeRow); crons and comfy sessions
 * per the visibility rules. */
// `local-<sha>` rows are three different things: (1) TRUE runtime mirrors of
// a stored session — the only noise, marked by parent_session_id; (2) empty
// 0-message shells (abandoned runtime handles); (3) CANONICAL chats of the
// `local` platform (chats started in agent panes — e.g. "Qwen promo for Hermes
// usage") — real, titled, resumable, MUST be listed. `source` copies whatever
// the originating client was ('local', 'gui', …) and is NOT a marker.
// True branches (_branched_from) are stored sessions, never runtime noise —
// desktop-runtime forks keep local- ids AND a parent pointer, so exempt them.
const isRuntimeRow = (r) => !r._branched_from && String(r.id || '').startsWith('local-') && (!!r.parent_session_id || !r.message_count);
function filterList(body, comfyToo) {
  try {
    const d = JSON.parse(body);
    for (const key of ['sessions']) {
      if (!Array.isArray(d[key])) continue;
      let rows = d[key].filter((r) => !isCronRow(r) && !isRuntimeRow(r));
      if (comfyToo) rows = rows.filter((r) => !hideRow(r));
      const ts = (r) => r.last_active || r.started_at || 0;
      rows = rows.filter(r => !r.pinned).sort((a, b) => ts(b) - ts(a));
      d[key] = [...d[key].filter(r => r.pinned && !isCronRow(r) && !isRuntimeRow(r) && (!comfyToo || !hideRow(r)))
                 .sort((a, b) => ts(b) - ts(a)), ...rows];
      if ('count' in d && typeof d.count === 'number') d.count = d[key].length;
    }
    return JSON.stringify(d);
  } catch (_) { return body; }
}
/* Group branch (fork) sessions under their parent for the list view: a branch
 * renders immediately after its parent row, the parent+children group sorts by
 * the NEWEST activity of ANY member (a fresh branch message bumps the whole
 * group up), multi-level forks collapse under the topmost ancestor present in
 * the list, and a pinned member hoists the whole group into the pinned
 * section. Pure and deterministic: input rows are never mutated (shallow
 * copies only where a marker is added) and the output is a permutation of the
 * input. An ORPHAN branch (parent not in the list) is its own root: no child
 * markers, renders as an ordinary standalone row. */
function groupBranches(list) {
  const ts = (r) => r.last_active || r.started_at || 0;
  const byId = new Map(list.map((r) => [r.id, r]));
  // Walk _branched_from up to the topmost ancestor present in the list.
  // Stop conditions: no parent / parent absent (orphan) / depth cap / cycle.
  const rootOf = (row) => {
    const seen = new Set([row.id]);          // per-row visited set (cycle guard)
    let cur = row, depth = 0;
    while (cur._branched_from && byId.has(cur._branched_from) && depth < 16) {
      const parent = byId.get(cur._branched_from);
      if (seen.has(parent.id)) break;        // cycle: stop where we stand
      seen.add(parent.id);
      cur = parent;
      depth++;
    }
    return cur;
  };
  // Groups exist ONLY for resolved roots — a child must never keep a phantom
  // group of its own (it would tie the parent's key, win the started_at
  // tie-break, and emit the child early as an unmarked standalone row).
  const groups = new Map();
  for (const r of list) if (rootOf(r) === r) groups.set(r.id, { root: r, members: [r] });
  for (const r of list) {
    const root = rootOf(r);
    if (root === r) continue;
    const g = groups.get(root.id);
    if (g) g.members.push(r);
    else if (!groups.has(r.id)) groups.set(r.id, { root: r, members: [r] }); // pathological cycle/depth fallback: standalone, never dropped
  }
  const gs = [...groups.values()];
  for (const g of gs) {
    const kids = g.members.filter((m) => m !== g.root)
      .sort((a, b) => (ts(b) - ts(a)) || ((b.started_at || 0) - (a.started_at || 0))
        || String(a.id).localeCompare(String(b.id)));
    g.members = [g.root, ...kids];
    g.key = Math.max(...g.members.map(ts));            // group order = newest member activity
    g.pinned = g.members.some((r) => r.pinned);        // any pinned member hoists the group
  }
  gs.sort((a, b) => ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) || (b.key - a.key)
    || ((b.root.started_at || 0) - (a.root.started_at || 0))
    || String(a.root.id).localeCompare(String(b.root.id)));   // deterministic pagination
  const out = [], done = new Set();                    // done: keeps output a strict permutation
  for (const g of gs) {
    if (!done.has(g.root.id)) {
      done.add(g.root.id);
      out.push(g.pinned ? { ...g.root, _group_pinned: true } : g.root);   // standalone pinned rows get the marker too
    }
    for (const m of g.members) {
      if (m === g.root || done.has(m.id)) continue;
      done.add(m.id);
      out.push({ ...m, _grouped: true, _group_root: g.root.id });
    }
  }
  return out;
}
function filterSearch(body, ids, comfyToo) {
  try {
    const d = JSON.parse(body);
    if (Array.isArray(d.results)) {
      d.results = d.results.filter((r) => !isCronRow(r) && !isRuntimeRow(r)
        && (!comfyToo || !(HIDE_RE.test(String(r.title || '')) || ids.has(rowHiddenId(r)) || ids.has(r.session_id))));
    }
    return JSON.stringify(d);
  } catch (_) { return body; }
}

/* ---------------- REST proxy ---------------- */

const PASSTHROUGH = {
  '/api/sessions': (u) => '/api/sessions' + (u.search || ''),
  '/api/config': (u) => '/api/config' + (u.search || ''),   // voice picker reads/writes tts.* (deep-merge PUT, hot)
  '/api/search': (u) => '/api/sessions/search' + (u.search || ''),
  '/api/session-messages': (u) => `/api/sessions/${encodeURIComponent(u.searchParams.get('id') || '')}/messages?` + (() => {
    const q = new URLSearchParams(u.search); q.delete('id'); return q.toString();
  })(),
  '/api/session': (u) => `/api/sessions/${encodeURIComponent(u.searchParams.get('id') || '')}` +
    (() => { const q = new URLSearchParams(u.search); q.delete('id'); const s = q.toString(); return s ? '?' + s : ''; })(),
  '/api/model': () => '/api/model/info',
  '/api/status': () => '/api/status',
  '/api/audio/transcribe': () => '/api/audio/transcribe',
  '/api/audio/speak': () => '/api/audio/speak',
  '/api/audio/voice-config': () => '/api/audio/voice-config',
  '/api/audio/stt-lease': () => '/api/audio/stt-lease',
  '/api/audio/tts-lease': () => '/api/audio/tts-lease',
};
// Audio-family paths: big JSON bodies (WAV data URLs) and long upstream timeouts
// (cold whisper loads inside stt-lease / transcribe can run tens of seconds).
const AUDIO_PATHS = new Set(['/api/audio/transcribe', '/api/audio/speak', '/api/audio/stt-lease', '/api/audio/tts-lease']);
// STT sidecar (faster-whisper CPU) — the gateway's bundled whisper is broken
// on this box until its next restart (av 19 kwarg skew); TTS stays on gateway.
const STT_URL = process.env.STT_URL || '';

async function handleApi(req, res, u) {
  /* Debug/inspection endpoint: what the local pick resolves to right now. */
  if (u.pathname === '/api/local-model' && req.method === 'GET') {
    let available = false;
    try { available = await autoAvailable(LLM_MODELS_URL); } catch (_) { available = false; }
    return json(res, 200, { pick: LOCAL_PICK_MODEL, available,
                            model: available ? LOCAL_AUTO_MODEL : LOCAL_PICK_MODEL });
  }
  if (u.pathname.startsWith('/api/push/')) {
    const send = (code, obj) => json(res, code, obj);
    if (u.pathname === '/api/push/key' && req.method === 'GET') return send(200, { key: process.env.VAPID_PUBLIC_KEY || '', enabled: PUSH_ON });
    if (u.pathname === '/api/push/status' && req.method === 'GET') return send(200, { enabled: PUSH_ON, count: pushSubs.length });
    if (u.pathname === '/api/push/subscribe' && req.method === 'POST') {
      const b = await readBody(req, 16e3);
      const endpoint = String((b && b.endpoint) || '');
      const keys = (b && b.keys) || {};
      if (!endpoint.startsWith('http') || !keys.p256dh || !keys.auth) return send(400, { error: 'invalid subscription' });
      if (!PUSH_ON) return send(400, { error: 'push not configured' });
      const sub = { endpoint, keys: { p256dh: String(keys.p256dh), auth: String(keys.auth) } };
      const dup = pushSubs.findIndex((s) => s.endpoint === sub.endpoint);
      if (dup >= 0) pushSubs[dup] = sub; else pushSubs.push(sub);
      saveSubs();
      console.log(`[push] subscribed (${pushSubs.length} total)`);
      return send(200, { ok: true, count: pushSubs.length });
    }
    if (u.pathname === '/api/push/unsubscribe' && req.method === 'POST') {
      const b = await readBody(req, 16e3);
      const endpoint = String((b && b.endpoint) || '');
      const before = pushSubs.length;
      pushSubs = pushSubs.filter((s) => s.endpoint !== endpoint);
      if (pushSubs.length !== before) saveSubs();
      return send(200, { ok: true, count: pushSubs.length });
    }
    if (u.pathname === '/api/push/test' && req.method === 'POST') {
      if (!PUSH_ON) return send(400, { error: 'push not configured' });
      const r = await sendPush({ title: '🔔 Hermes test', body: 'Notifications are wired up', url: '/', tag: 'hermes-test' });
      return send(200, r);
    }
    return send(404, { error: 'unknown push route' });
  }
  if (u.pathname === '/api/health') {
    let s = ensureSession();
    let sess = null;
    try { sess = await Promise.race([s, new Promise((_, rej) => setTimeout(() => rej(new Error('login timeout')), 8000))]); } catch (_) { /* report below */ }
    return json(res, 200, {
      ok: true, proxy: 'hermes-lan-chat',
      backend: BACKEND, backend_reachable: !!sess,
      wants_login: !sess && (!USER || !PASS),
      mic_url: process.env.MIC_URL || '',
      public_url: process.env.PUBLIC_URL || '',
      // secure_origin = the origin the CLIENT reaches us over (TLS socket, or
      // X-Forwarded-Proto https when Caddy terminates a real LE cert);
      // https_ready = the self-signed :8899 listener the mic-setup path needs.
      // The watchdog asserts https_ready; browsers assert the real thing.
      secure_origin: !!(req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https'),
      https_ready: !!(HTTPS_CERT && fs.existsSync(HTTPS_CERT)),
      secure_port: HTTPS_PORT,
      stt: STT_URL ? 'sidecar' : 'gateway',
      voice_brain: await brainHealth(),
    });
  }
  if (u.pathname === '/api/login') {
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e5) req.destroy(); });
    req.on('end', async () => {
      try {
        const { username, password } = JSON.parse(body || '{}');
        invalidateSession();
        session = await login(username || '', password || '');
        json(res, 200, { ok: true });
      } catch (e) {
        json(res, e.status === 401 ? 401 : 502, { error: String(e.message || e) });
      }
    });
    return;
  }
  if (u.pathname === '/api/audio/transcribe' && STT_URL) {
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    readBody(req, 25e6).then((j) => {
      fetch(STT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(j),
        signal: AbortSignal.timeout(120000),
      }).then(async (r) => {
        const txt = await r.text();
        res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(txt);
      }).catch((e) => json(res, 502, { error: 'stt sidecar: ' + (e.message || e) }));
    });
    return;
  }
  if (u.pathname === '/api/metrics' && req.method === 'POST') {
    // Voice-latency turn logs from the client (call turns + read-aloud). One JSON
    // line per turn: console (docker logs) + /metrics/turns.jsonl (volume mount,
    // declared in redeploy.sh). Never rejects for content reasons — metrics must
    // never break the flow that reports them.
    // readBody already JSON-parses (and swallows parse errors as {}) — use it directly.
    let obj;
    try { obj = await readBody(req, 8192); } catch (e) { return json(res, 200, { ok: 1 }); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Object.keys(obj).length) return json(res, 200, { ok: 1 });
    obj.ts = new Date().toISOString();
    obj.ip = req.socket.remoteAddress || '';
    const line = JSON.stringify(obj).replace(/[\r\n]+/g, ' ');
    console.log('[turn] ' + line);
    fs.appendFile('/metrics/turns.jsonl', line + '\n', () => {});
    return json(res, 200, { ok: 1 });
  }
  const map = PASSTHROUGH[u.pathname];
  if (!map) return json(res, 404, { error: 'unknown api path' });
  // GET /api/sessions: true pagination. Offset/limit apply AFTER the visibility
  // filters, so a page never comes up short because cron/comfy rows were
  // stripped downstream. The backend view is merged in full (same bounded loop
  // hiddenIds() already runs) so pin-hoisting can't shift rows across page
  // boundaries and drop them.
  if (req.method === 'GET' && u.pathname === '/api/sessions') {
    const limit = Math.min(Math.max(parseInt(u.searchParams.get('limit'), 10) || 80, 1), 500);
    const offset = Math.max(parseInt(u.searchParams.get('offset'), 10) || 0, 0);
    const comfy = !isTailscaleHost(req);
    try {
      const sess = await ensureSession();
      const q = new URLSearchParams(u.search);
      q.delete('limit'); q.delete('offset');
      // Stable pagination order: the backend shuffles `order=recent` windows
      // while sessions are live (a row you're typing into moves between
      // pages). Display order is restored by filterList anyway.
      q.set('order', 'created');
      const seen = new Map();
      let off = 0, exhausted = false;
      while (!exhausted && off < 2000) {
        q.set('limit', '100'); q.set('offset', String(off));
        let r = await backendRequest('GET', '/api/sessions?' + q.toString(), undefined, sess.cookieHeader, 20000);
        if (r.status === 401 && USER && PASS) {
          invalidateSession();
          r = await backendRequest('GET', '/api/sessions?' + q.toString(), undefined, (await ensureSession()).cookieHeader, 20000);
        }
        if (r.status !== 200) return json(res, r.status, { error: `backend ${r.status}` });
        const rows = (JSON.parse(r.body).sessions) || [];
        let fresh = 0;
        for (const row of rows) if (!seen.has(row.id)) { seen.set(row.id, row); fresh++; }
        // The backend re-merges runtime/local rows onto EVERY page (page size
        // > limit, order unstable); a page with no new ids means the SQL
        // window ran past the end. Offset advances by the REQUESTED size.
        if (fresh === 0 || rows.length === 0) exhausted = true;
        off += 100;
      }
      const filtered = JSON.parse(filterList(JSON.stringify({ sessions: [...seen.values()] }), comfy)).sessions;
      // The backend force-injects PINNED active chats into archived=only views;
      // an archived listing must show only archived rows or the toggle lies.
      const onlyArch = u.searchParams.get('archived') === 'only';
      const list = onlyArch ? filtered.filter(r => r.archived) : filtered;
      const grouped = groupBranches(list);
      const page = grouped.slice(offset, offset + limit);
      json(res, 200, { sessions: page, count: list.length, total: list.length,
                       offset, limit, has_more: offset + page.length < list.length,
                       exhausted });
    } catch (e) {
      json(res, 502, { error: String(e.message || e) });
    }
    return;
  }
  const upstreamPath = map(u);
  const doFilter = req.method === 'GET' && u.pathname === '/api/search';
  const comfyToo = !isTailscaleHost(req); // comfy/contact-sheet hidden off-tailnet
  try {
    let sess = await ensureSession();
    const isAudio = AUDIO_PATHS.has(u.pathname);
    const fwdBody = (req.method === 'GET' || req.method === 'DELETE') ? undefined : await readBody(req, isAudio ? 25e6 : 1e6);
    let r = await backendRequest(req.method, upstreamPath, fwdBody, sess.cookieHeader, isAudio ? 90000 : 20000);
    if ((r.status === 401 || r.status === 404) && USER && PASS && /session|auth/.test(r.body || '')) {
      // cookie aged out mid-day: re-login once, replay
      invalidateSession();
      sess = await ensureSession();
      r = await backendRequest(req.method, upstreamPath, fwdBody, sess.cookieHeader, isAudio ? 90000 : 20000);
    }
    let outBody = r.body;
    if (doFilter && r.status === 200) {
      outBody = filterSearch(r.body, await hiddenIds(), comfyToo);
    }
    res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(outBody);
  } catch (e) {
    json(res, 502, { error: String(e.message || e) });
  }
}

function readBody(req, maxBytes = 1e6) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > maxBytes) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (_) { resolve({}); } });
  });
}

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/* ---------------- WS bridge: browser /ws <-> backend /api/ws ---------------- */

const wss = new WebSocketServer({ noServer: true });  // upgrade routed manually below

wss.on('connection', (browser) => {
  browser.isAlive = true;
  browser.on('pong', () => { browser.isAlive = true; });
  chatConns.add(browser);
  connMeta.set(browser, { viewSid: null, visible: true });
  let backend = null;
  let closed = false;
  let attempt = 0;
  let reconnectTimer = null;
  let queue = [];   // browser frames sent before backend is open
  // Liveness on the relay->gateway hop. The gateway answers gateway.ping; a silently
  // half-open socket never fires 'close', so without this the session's event transport
  // dies while the browser stays connected (the "reload to see more output" stall).
  let hbTimer = null, hbLast = 0, hbSeq = 0;
  const hbIds = new Set();
  const stopHeartbeat = () => { if (hbTimer) { clearInterval(hbTimer); hbTimer = null; } hbIds.clear(); };
  const startHeartbeat = () => {
    stopHeartbeat(); hbLast = Date.now();
    hbTimer = setInterval(() => {
      if (!backend || backend.readyState !== WebSocket.OPEN) return;
      if (Date.now() - hbLast > 50000) { try { backend.terminate(); } catch (_) {} return; }
      const id = 'hb' + (++hbSeq); hbIds.add(id);
      try { backend.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'gateway.ping', params: {} })); } catch (_) {}
      if (hbIds.size > 8) hbIds.clear();
    }, 20000);
    hbTimer.unref?.();
  };

  const parseSniff = (text) => {
    if (text.length > 12000) return null;
    if (text[0] !== '{') return null;
    try { const j = JSON.parse(text); j.__ws = browser; return j; } catch { return null; }
  };

  const send = (obj) => { if (browser.readyState === WebSocket.OPEN) browser.send(JSON.stringify(obj)); };

  async function connectBackend(reconnect) {
    let sess;
    try { sess = await ensureSession(); } catch (e) {
      send({ proxy_event: 'auth_failed', detail: String(e.message || e) });
      return browser.close(4400, 'backend auth failed');
    }
    const url = `${BACKEND.replace(/^http/, 'ws')}/api/ws?token=${encodeURIComponent(sess.accessToken)}`;
    backend = new WebSocket(url, {
      headers: { Host: BACKEND_HOST, Cookie: sess.cookieHeader },
      handshakeTimeout: 15000,
    });
    let opened = false;
    backend.on('open', () => {
      opened = true; attempt = 0;
      startHeartbeat();
      send({ proxy_event: reconnect ? 'backend_reconnected' : 'backend_connected' });
      for (const q of queue.splice(0)) backend.send(q);
    });
    backend.on('message', (buf) => {
      const hb = (() => { try { const j = JSON.parse(buf.toString('utf8')); return j && hbIds.has(j.id) ? j.id : null; } catch (_) { return null; } })();
      if (hb) { hbIds.delete(hb); hbLast = Date.now(); return; }   // ping reply: consume, don't forward
      const text = buf.toString('utf8');
      if (!opened) opened = true;
      const j = parseSniff(text);
      if (j) { sniffBackendJson(j); sniffRpcResult(j); }
      // pass gateway frames through untouched
      if (browser.readyState === WebSocket.OPEN) browser.send(text);
    });
    backend.on('close', (code, reason) => {
      if (closed) return;
      stopHeartbeat();
      const txt = (reason || Buffer.from('')).toString();
      if (!opened) {
        // Handshake never completed: the cached cookie/token is stale (the
        // backend rotates sessions and rejects old tokens with a bare 1006
        // close, not 4401/4403). Re-login once, then reconnect.
        invalidateSession();
        return ensureSession().then(() => connectBackend(true)).catch(() => {
          send({ proxy_event: 'auth_failed', detail: 'backend rejected re-login' });
          browser.close(4400, 'backend auth failed');
        });
      }
      send({ proxy_event: 'backend_closed', code, reason: txt });
      attempt += 1;
      const delay = Math.min(15000, 1000 * 2 ** Math.min(attempt, 4));
      send({ proxy_event: 'reconnecting', delay_ms: delay });
      reconnectTimer = setTimeout(() => connectBackend(true).catch(() => {}), delay);
    });
    backend.on('error', () => {}); // 'close' follows
  }

  connectBackend(false).catch(() => {
    send({ proxy_event: 'auth_failed', detail: 'cannot reach backend' });
    browser.close(4400, 'backend unreachable');
  });

  browser.on('message', (buf) => {
    const text = buf.toString('utf8');
    const j = parseSniff(text);
    if (j) {
      if (j.method === 'hc.view') { sniffBrowserJson(j); return; }   // proxy-internal control frame
      sniffBrowserJson(j);
      /* Local pick → auto route. Awaited outside the sync path so the engine
       * probe never blocks the socket; other frames forward verbatim. */
      if (j.method === 'config.set' && j.params && j.params.key === 'model'
          && String(j.params.value || '').trim() === LOCAL_PICK_MODEL) {
        resolvePickModel(j.params.value, LLM_MODELS_URL)
          .then((model) => {
            if (model !== LOCAL_PICK_MODEL) { j.params.value = model; }
            const frame = model !== LOCAL_PICK_MODEL ? JSON.stringify(j) : text;
            if (backend && backend.readyState === WebSocket.OPEN) backend.send(frame);
            else if (!closed) { queue.push(frame); if (queue.length > 64) queue.shift(); }
          })
          .catch(() => {
            if (backend && backend.readyState === WebSocket.OPEN) backend.send(text);
            else if (!closed) { queue.push(text); if (queue.length > 64) queue.shift(); }
          });
        return;
      }
    }
    if (backend && backend.readyState === WebSocket.OPEN) backend.send(text);
    else if (!closed) {
      queue.push(text);
      if (queue.length > 64) queue.shift();
    }
  });
  browser.on('close', () => {
    closed = true;
    stopHeartbeat();
    chatConns.delete(browser);
    clearTimeout(reconnectTimer);
    if (backend) { try { backend.close(); } catch (_) {} }
  });
});

/* ---------------- voice WS bridge: browser <-> backend /api/audio/*-stream ---
 * Two-way voice calls stream TTS PCM over /api/audio/speak-stream (text deltas
 * in as the agent generates, sentence PCM out immediately) and, on backends
 * whose STT provider supports live sessions, /api/audio/transcribe-stream.
 * The backend WS endpoints require a single-use ?ticket= minted from the held
 * session cookie, so every browser upgrade mints a fresh one before dialing.
 * Frames are piped verbatim in both directions (binary PCM + JSON control).
 */
const AUDIO_WS_PATHS = new Set(['/api/audio/speak-stream', '/api/audio/transcribe-stream']);
const audioWss = new WebSocketServer({ noServer: true });

async function mintAudioTicket() {
  let sess = await ensureSession();
  let r = await backendRequest('POST', '/api/auth/ws-ticket', {}, sess.cookieHeader);
  if (r.status === 401 || r.status === 404) {
    invalidateSession();
    sess = await ensureSession();
    r = await backendRequest('POST', '/api/auth/ws-ticket', {}, sess.cookieHeader);
  }
  if (r.status !== 200) throw new Error(`ws-ticket ${r.status}: ${r.body.slice(0, 120)}`);
  const ticket = JSON.parse(r.body).ticket;
  if (!ticket) throw new Error('ws-ticket response had no ticket');
  return ticket;
}

function attachAudioUpgrade(req, socket, head, u) {
  console.log('[audio-bridge] upgrade', u.pathname, 'from', req.socket.remoteAddress);
  audioWss.handleUpgrade(req, socket, head, (browser) => {
    console.log('[audio-bridge] browser accepted', u.pathname);
    let backend = null;
    let queue = [];   // browser frames sent before the backend socket is open (ticket mint is async!)
    const fwd = (data, isBinary) => {
      if (backend && backend.readyState === WebSocket.OPEN) backend.send(data, { binary: isBinary });
      else if (backend === null || backend.readyState === WebSocket.CONNECTING) { if (queue.length < 512) queue.push([data, isBinary]); }
    };
    mintAudioTicket().then((ticket) => {
      console.log('[audio-bridge] ticket minted len=' + String(ticket).length);
      if (browser.readyState !== WebSocket.OPEN) return;
      const qs = new URLSearchParams({ ticket });
      const profile = u.searchParams.get('profile');
      if (profile) qs.set('profile', profile);
      backend = new WebSocket(`${BACKEND.replace(/^http/, 'ws')}${u.pathname}?${qs}`, {
        headers: { host: BACKEND_HOST },
        handshakeTimeout: 15000,
      });
      backend.on('open', () => { console.log('[audio-bridge] backend open'); for (const q of queue.splice(0)) backend.send(q[0], { binary: q[1] }); });
      backend.on('message', (buf, isBinary) => {
        if (browser.readyState === WebSocket.OPEN) browser.send(buf, { binary: isBinary });
      });
      backend.on('close', (code, reason) => {
        if (browser.readyState === WebSocket.OPEN) {
          try { browser.close(code >= 1000 && code < 5000 ? code : 1011, (reason || Buffer.from('')).toString()); } catch (_) {}
        }
      });
      backend.on('error', (e) => console.log('[audio-bridge] backend error', e.message));
    }).catch((e) => {
      console.log('[audio-bridge] ticket mint failed:', e.message);
      try { browser.close(4400, String(e && e.message || e).slice(0, 80)); } catch (_) {}
    });
    browser.on('message', fwd);
    browser.on('close', () => { if (backend) { try { backend.close(); } catch (_) {} } });
    browser.on('error', () => {});
  });
}

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, 30000);

/* ---------------- voice brain bridge: browser <-> host voice_brain.py -------
 * The brain (ws://172.17.0.1:8322 — host CPU sidecar) owns turn taking during
 * calls: Silero VAD, streaming zipformer partials, Smart-Turn semantic
 * endpointing, and whisper finals. Frames pipe verbatim both ways; no gateway
 * ticket needed (the chat gate already authenticated this browser, and the
 * brain binds the docker bridge only). If the brain is down the browser falls
 * back to its classic local VAD loop — a missing brain must never kill calls.
 */
const BRAIN_WS = process.env.BRAIN_WS || 'ws://172.17.0.1:8322';
const brainWss = new WebSocketServer({ noServer: true });

/* Cached liveness ping so /api/health (and the watchdog) can report the brain
 * without hammering it; 800 ms budget, 3 s cache. Null = brain down, and the
 * browser call layer degrades to its classic endpoint loop. */
const BRAIN_HEALTH_URL = process.env.BRAIN_HEALTH || 'http://172.17.0.1:8322/health';
let brainCache = { at: 0, val: null };
function brainHealth() {
  if (Date.now() - brainCache.at < 3000) return Promise.resolve(brainCache.val);
  return new Promise((resolve) => {
    const t0 = Date.now();
    const req = http.get(BRAIN_HEALTH_URL, { timeout: 800 }, (r) => {
      let b = '';
      r.on('data', (c) => { b += c; if (b.length > 65536) req.destroy(); });
      r.on('end', () => {
        let v = null;
        if (r.statusCode === 200) { try { const j = JSON.parse(b); v = { up: !!j.ok, engines: j.engines || {}, ms: Date.now() - t0 }; } catch (_) {} }
        brainCache = { at: Date.now(), val: v };
        resolve(v);
      });
    });
    req.on('error', () => { brainCache = { at: Date.now(), val: null }; resolve(null); });
    req.on('timeout', () => { req.destroy(); brainCache = { at: Date.now(), val: null }; resolve(null); });
  });
}

function attachBrainUpgrade(req, socket, head) {
  brainWss.handleUpgrade(req, socket, head, (browser) => {
    const backend = new WebSocket(BRAIN_WS, { handshakeTimeout: 8000, maxPayload: 4 * 1024 * 1024 });
    const queue = [];
    backend.on('open', () => { for (const q of queue.splice(0)) backend.send(q[0], { binary: q[1] }); });
    backend.on('message', (buf, isBinary) => { if (browser.readyState === WebSocket.OPEN) browser.send(buf, { binary: isBinary }); });
    backend.on('close', () => { try { browser.close(1011, 'brain closed'); } catch (_) {} });
    backend.on('error', () => { try { browser.close(4502, 'brain down'); } catch (_) {} });
    browser.on('message', (data, isBinary) => {
      if (backend.readyState === WebSocket.OPEN) backend.send(data, { binary: isBinary });
      else if (backend.readyState === WebSocket.CONNECTING && queue.length < 512) queue.push([data, isBinary]);
    });
    browser.on('close', () => { try { backend.close(); } catch (_) {} });
    browser.on('error', () => {});
  });
}

/* ---------------- static UI ---------------- */

/* ---------------- mic setup (secure-context helper) ----------------
 * Browsers only grant getUserMedia over https (or localhost). Plain http on a
 * LAN IP therefore kills the mic on every phone. When a cert is mounted we
 * also serve https (:8899); this page walks the user through trusting the
 * self-signed cert once per device, and hands out the cert file itself.
 */
const HTTPS_CERT = process.env.HTTPS_CERT || '';
const HTTPS_KEY = process.env.HTTPS_KEY || '';
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT || '8899', 10);
const MIC_SETUP_HTML = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hermes Chat — enable the mic</title><style>
:root{color-scheme:dark}body{margin:0;background:#0b0e14;color:#e6e9ef;font:15px/1.6 system-ui,sans-serif}
.wrap{max-width:640px;margin:0 auto;padding:28px 20px 60px}h1{font-size:20px}h2{font-size:15px;margin:26px 0 6px;color:#9fb4d8}
code{background:#161d29;border-radius:5px;padding:2px 6px;font-size:13px}
a.btn{display:inline-block;background:#4c7dff;color:#fff;text-decoration:none;border-radius:9px;padding:10px 18px;font-weight:650;margin:8px 8px 0 0}
a.alt{background:#1b2432;color:#9fb4d8}.note{color:#8b93a7;font-size:13px}
.ok{color:#3fb37f}.bad{color:#e06868}</style></head><body><div class="wrap">
<h1>🎙️ Voice calls need HTTPS (once per device)</h1>
<h2 style="margin-top:14px">Recommended: use the domain</h2>
<p><a class="btn" href="https://chat.krisforbes.ca">Open https://chat.krisforbes.ca</a></p>
<p class="note">Real Let's Encrypt certificate — nothing to install, mic works instantly on every phone, at home or away. Bookmark that address and this page is history.</p>
<h2>Alternative: LAN address + self-signed cert</h2>
<p class="note">Phones only hand the microphone to a page served over a secure origin.
Open the chat over <code>https</code> on port <b>8899</b> and trust this site's certificate once — after that the 📞 call button works everywhere you reach the chat from.</p>
<h2>0. Try it directly</h2>
<p><a class="btn" id="try" href="#">Open https://this-host:8899</a></p>
<h2>1. Install the certificate (if step 0 shows a warning)</h2>
<p><a class="btn alt" href="/cert.pem">⬇ Download certificate</a>
<span class="note">file <code>hermes-lan-chat-CA.pem</code> — safe to keep on the phone</span></p>
<h2>📱 iPhone</h2>
<p>1. Tap <b>Download certificate</b> above → <b>Allow</b> when offered a profile download.<br>
2. <b>Settings → Profile Downloaded → Install</b> (top-right).<br>
3. <b>Settings → General → About → Certificate Trust Settings</b> → switch <b>Hermes LAN Chat</b> fully on.<br>
4. Reopen the https link. Chrome/Safari on the phone can also use a passcode-only <i>per-site</i> bypass by tapping <b>Show Details → visit this website</b> on the warning page (Safari only, iOS 16+).</p>
<h2>🤖 Android</h2>
<p>1. Download the certificate to the device.<br>
2. <b>Settings → Security → More security settings (or Encryption &amp; credentials) → Install a certificate → CA certificate</b> → pick the file → name it <code>Hermes</code>.<br>
3. Accept the warning, reopen the https link.<br>
<span class="note">Chrome: a one-off “Advanced → Continue” on the warning page also works but must be repeated after restarts; installing the CA is the permanent fix.</span></p>
<h2>💻 Laptop</h2>
<p>Chrome/Edge: on the warning page type <code>thisisunsafe</code> (no dialog needed), or install the cert into the OS trust store. Firefox: Settings → Privacy → Certificates → Import.</p>
<p class="note" style="margin-top:30px">Current page: <span id="loc"></span></p>
<script>
document.getElementById('try').href = 'https://' + location.hostname + ':8899';
document.getElementById('loc').textContent = location.href;
</script></div></body></html>`;

// Build fingerprint: hash of the served index.html. The UI polls /api/version and
// auto-reloads when it changes — Chrome/Edge resurrect tabs from memory, so a fresh
// deploy is otherwise invisible until the user force-quits the browser.
const BUILD = (() => { try { return crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC, 'index.html'))).digest('hex').slice(0, 12); } catch { return 'dev'; } })();

async function appHandler(req, res) {
  const u = new URL(req.url, 'http://x');
  if (!geoAllow(geoIp(req))) return geoDeny(req, res);
  if (!gateCookieOk(req)) {
    const rl = lockFor(req);
    if (rl && u.pathname === '/gate/login' && req.method === 'POST') { /* handled inside */ }
    if (rl && !(u.pathname === '/gate/login' && req.method === 'POST')) {
      res.writeHead(429, { 'Retry-After': String(rl), 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      return res.end(`too many failed sign-ins; retry after ${rl}s`);
    }
  }
  if (!gateOk(req)) {
    if (u.pathname === '/gate/login' && req.method === 'POST') return handleGateLogin(req, res);
    const wantsHtml = !u.pathname.startsWith('/api/') && (req.headers.accept || '').includes('text/html');
    if (wantsHtml) { res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(GATE_HTML(false)); }
    res.writeHead(401, GATE_401); return res.end('authentication required');
  }
  if (u.pathname === '/api/version') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ build: BUILD, ok: true }));
  }
  if (u.pathname.startsWith('/api/')) return handleApi(req, res, u);
  if (u.pathname === '/mic-setup') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(MIC_SETUP_HTML);
  }
  if (u.pathname === '/cert.pem') {
    if (!HTTPS_CERT || !fs.existsSync(HTTPS_CERT)) { res.writeHead(404); return res.end('no cert configured'); }
    res.writeHead(200, {
      'Content-Type': 'application/x-pem-file',
      'Content-Disposition': 'attachment; filename="hermes-lan-chat-CA.pem"',
      'Cache-Control': 'no-store',
    });
    return res.end(fs.readFileSync(HTTPS_CERT));
  }
  const VENDOR = {
    '/vendor/marked.min.js':   ['marked/marked.min.js', 'application/javascript'],
    '/vendor/highlight.min.js': ['@highlightjs/cdn-assets/highlight.min.js', 'application/javascript'],
    '/vendor/hljs.css':        ['@highlightjs/cdn-assets/styles/github-dark.min.css', 'text/css'],
  };
  if (VENDOR[u.pathname]) {
    try {
      const p = require.resolve(VENDOR[u.pathname][0]);
      res.writeHead(200, { 'Content-Type': MIME['.' + (u.pathname.endsWith('.css') ? 'css' : 'js')] || VENDOR[u.pathname][1], 'Cache-Control': 'public, max-age=86400' });
      return res.end(fs.readFileSync(p));
    } catch (_) { res.writeHead(404); return res.end(); }
  }
  let file = u.pathname === '/' ? '/index.html' : u.pathname;
  file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
  const abs = path.join(PUBLIC, file);
  if (!abs.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(abs, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    if (file === '/index.html') {
      let html = data.toString('utf8');
      if (html.includes('<meta name="app-build"')) html = html.replace(/<meta name="app-build" content="[^"]*">/, '<meta name="app-build" content="' + BUILD + '">');
      else html = html.replace(/<head[^>]*>/, (m) => m + '<meta name="app-build" content="' + BUILD + '">');
      data = Buffer.from(html, 'utf8');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

function attachUpgrade(srv) {
  srv.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://x');
    if (!geoAllow(geoIp(req))) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy(); return;
    }
    if (u.pathname !== '/ws' && u.pathname !== '/api/voice' && !AUDIO_WS_PATHS.has(u.pathname)) { socket.destroy(); return; }
    if (!gateCookieOk(req) && lockFor(req)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nRetry-After: ' + lockFor(req) + '\r\nConnection: close\r\n\r\n');
      socket.destroy(); return;
    }
    if (!gateOk(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="Hermes Chat"\r\nConnection: close\r\n\r\n');
      socket.destroy(); return;
    }
    if (u.pathname === '/ws') { wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)); return; }
    if (u.pathname === '/api/voice') { attachBrainUpgrade(req, socket, head); return; }
    attachAudioUpgrade(req, socket, head, u);
  });
}

const server = http.createServer(appHandler);
attachUpgrade(server);
server.listen(PORT, HOST, () => {
  console.log(`hermes-lan-chat listening on ${HOST}:${PORT} -> backend ${BACKEND} (Host: ${BACKEND_HOST})`);
  if (USER && PASS) ensureSession().then(
    () => console.log('backend session established'),
    (e) => console.error('backend login failed:', e.message));
});

// Optional TLS listener: browsers only grant microphone access to secure origins,
// so when certs are mounted we also serve https (self-signed LAN fallback; see
// the /mic-setup page). Env: HTTPS_CERT, HTTPS_KEY, HTTPS_PORT (default 8899).
try {
  if (HTTPS_CERT && HTTPS_KEY && fs.existsSync(HTTPS_CERT) && fs.existsSync(HTTPS_KEY)) {
    // Internal TLS listener on loopback; the public port runs a sniffing front.
    const tls = https.createServer({ cert: fs.readFileSync(HTTPS_CERT), key: fs.readFileSync(HTTPS_KEY) }, appHandler);
    attachUpgrade(tls);
    tls.listen(0, '127.0.0.1', () => {
      const tlsPort = tls.address().port;
      // Front listener on HTTPS_PORT sniffs the first packet: TLS records are
      // piped to the internal https server; plaintext HTTP gets a 301 to the
      // same path on https instead of the silent socket-drop browsers render
      // as ERR_EMPTY_RESPONSE (Chrome auto-prefixes typed "host:8899" with
      // http://, which used to dead-end here).
      const front = net.createServer((socket) => {
        socket.setTimeout(5000, () => socket.destroy()); // pre-protocol laggards
        socket.once('data', (chunk) => {
          socket.setTimeout(0);
          const isTls = chunk.length >= 3 && chunk[0] === 0x16 && chunk[1] === 0x03;
          if (!isTls) {
            let buf = Buffer.alloc(0);
            const respond = () => {
              const text = buf.toString('latin1');
              const hostM = text.match(/^Host: *([^\r\n/:]+)/im);
              const pathM = text.match(/^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (\S+)/);
              if (!hostM) { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return; }
              const loc = `https://${hostM[1]}:${HTTPS_PORT}${(pathM && pathM[1]) || '/'}`;
              const body = `Moved to ${loc}\n`;
              socket.end('HTTP/1.1 301 Moved Permanently\r\n' +
                `Location: ${loc}\r\nContent-Type: text/plain\r\n` +
                `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n` + body);
            };
            const onData = (c) => {
              buf = Buffer.concat([buf, c]);
              if (buf.includes('\r\n\r\n') || buf.length > 4096) { socket.removeListener('data', onData); respond(); }
            };
            socket.on('data', onData);
            onData(chunk); // the whole request often fits in this first packet
            return;
          }
          const up = net.connect(tlsPort, '127.0.0.1');
          socket.pipe(up); up.pipe(socket);
          socket.unshift(chunk);
          const drop = () => { socket.destroy(); up.destroy(); };
          socket.on('error', drop); up.on('error', drop);
          socket.on('close', drop); up.on('close', drop);
        });
      });
      front.on('error', (e) => console.error('https front listener error:', e.message));
      front.listen(HTTPS_PORT, HOST, () => console.log(`hermes-lan-chat HTTPS listening on ${HOST}:${HTTPS_PORT} (http:// on this port 301s to https)`));
    });
  }
} catch (e) { console.error('https listener failed:', e.message); }
