# Stream-stall fix — relay heartbeat + auto-reattach (STALL_R11)

Read exactly two files and nothing else — this brief, then the two files you edit:
`server.js` and `public/index.html`. Then go straight to editing. Do not grep to re-diagnose,
do not probe the environment, do not run the app. Every fact below is operator-verified.
Prose between tool calls stays under 25 words. Never end on a plan: EDIT both files this turn.
Final lines must print `git diff --stat` and the token `STALL_R11`. If you cannot complete,
print `NOT DONE` + what is missing.

## Root cause (verified)
`hermes-lan-chat` bridges browser WS -> gateway WS (`server.js` `wss.on('connection')`). It pings
ONLY the browser side (`setInterval` over `wss.clients`, ~line 1129). It NEVER sends
`gateway.ping` to the backend socket. The gateway answers `gateway.ping` (tui_gateway/ws.py) and
expects a client heartbeat. A half-open backend socket therefore looks OPEN forever: the gateway
writes events into it, `server.js` never sees `close`, the browser never reconnects, and the
client's 60 s watchdog `session.resume` goes into the same dead socket and times out. Only a page
reload builds a fresh socket chain -> the "reload to see more output" stall.

The gateway fans out to multiple live clients (`FanoutTransport`), so this is NOT transport
stealing. Do not change gateway behavior.

## Edit 1 — server.js: heartbeat the backend socket
Anchor: in `wss.on('connection', (browser) => {` the lines
```js
  let reconnectTimer = null;
  let queue = [];   // browser frames sent before backend is open
```
After `let queue = ...;` insert:
```js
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
```
In `backend.on('open', () => {` after `opened = true; attempt = 0;` add `startHeartbeat();`.
In `backend.on('message', (buf) => {` at the top (before `const text = ...` is fine, after is fine)
add:
```js
      const hb = (() => { try { const j = JSON.parse(buf.toString('utf8')); return j && hbIds.has(j.id) ? j.id : null; } catch (_) { return null; } })();
      if (hb) { hbIds.delete(hb); hbLast = Date.now(); return; }   // ping reply: consume, don't forward
```
In `backend.on('close', (code, reason) => {` after `if (closed) return;` add `stopHeartbeat();`.
In `browser.on('close', () => {` after `closed = true;` add `stopHeartbeat();`.

Do not otherwise change the bridge, auth, queue, or reconnect logic.

## Edit 2 — public/index.html: auto-reattach rebuilds the active turn
Anchor: in `handleEvent`, the `gateway.ready` branch currently ends with:
```js
    populateEffort($('modelSel').value, effortCat($('modelSel').value).def);
    rehydrateActive(true);   // FORCE (11-21): the old socket's live-turn subscription died with it — a streaming turn must reattach too, or its events never arrive again (the reload-to-fix stall)
```
Replace the `rehydrateActive(true);` line (keep its comment above it) with:
```js
    // Auto-reload equivalent: if a session is open (and especially a live turn), rebuild it from
    // stored history on the fresh socket, exactly like the manual page reload that healed stalls.
    // A pure re-attach cannot recover text/tool output emitted while the old socket was dead.
    {
      const akey = S.active?.key;
      const arow = akey && ((S.sessAll || []).find(x => x.id === akey)
        || { id: akey, title: S.active.title });
      if (arow && (S.active?.sid || S.streaming)) openSession(arow).catch(() => {});
      else rehydrateActive(true);
    }
```
No other change in that branch. Keep `openSession` as-is.

## Hard constraints
- Only `server.js` and `public/index.html`. No README, no gateway code, no config.
- Do not change auth, geo, push, voice, session list, model picker, or effort logic.
- Do not add dependencies. Node `ws` is already imported.
- Do not commit; the operator reviews, syntax-checks, deploys and tests.

## Required final output
`git diff --stat` (must show both files) then `STALL_R11`.