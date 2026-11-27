# Stall fix round 11b — remove the rebuild race, backfill without wiping (STALL_R11B)

Read exactly two files: this brief, then `public/index.html`. Go straight to editing after reading.
Do not re-diagnose, do not run the app, do not touch `server.js` (its heartbeat stays).
Prose between tool calls under 25 words. Never end on a plan: EDIT the file this turn.
Final lines print `git diff --stat` and `STALL_R11B`. If blocked, print `NOT DONE` + what is missing.

## Verified root cause of the wipe (operator evidence)
The relay heartbeat (round 11, server.js) fixed the dead-socket stall. But round 11 also made
`gateway.ready` call `openSession()`, and that rebuild RACES the live stream: `openSession` fetches
`/api/session-messages` (a snapshot) and then does `stream.innerHTML = ''` + replay. If deltas /
`message.complete` land while that fetch is in flight, they render and are then erased by the
replay. Measured: browser received 441 `message.delta` + 1 `message.complete` after reconnect yet
the pane ended at 561 chars with every `.body` empty. `finishStream()` nulls `S.liveMsg`, so a
finished turn leaves nothing for the replay to protect. So: reattach must NEVER wipe the pane;
only a confirmed-idle turn may rebuild.

## Edit 1 — gateway.ready: revert to pure reattach
Find this block inside `if (type === 'gateway.ready') {`:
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
Replace the whole block with exactly:
```js
    // Reattach only. A full openSession() rebuild here races the live stream: its history
    // fetch can predate the turn's final message and its innerHTML replace wipes deltas that
    // arrived while the fetch was in flight (observed: 441 deltas rendered, then erased).
    rehydrateActive(true);
```

## Edit 2 — S state: remember a turn was running when the socket dropped
In `const S = {` find `  wsGen: 0,` and add the next line:
```js
  wasWorking: false,
```

## Edit 3 — record it before finishStream clears the flags
In `ws.onclose = () => {` find:
```js
    S.wsReady = false; finishStream(true);
```
Replace with:
```js
    S.wasWorking = !!(S.streaming || document.getElementById('turnHint').textContent === 'starting…');
    S.wsReady = false; finishStream(true);
```

## Edit 4 — rehydrateActive: backfill while live, rebuild only when confirmed finished
Find:
```js
    if (r.status === 'working' || r.status === 'spawning') {
      if (!S.liveMsg) startAssistant();
    } else if (force && (S.streaming || document.getElementById('turnHint').textContent === 'starting…')) {
```
Replace with:
```js
    if (r.status === 'working' || r.status === 'spawning') {
      if (!S.liveMsg) startAssistant();
      if (force && S.liveMsg) backfillLiveTurn();   // recover text emitted while the socket was dead
    } else if (force && (S.streaming || S.wasWorking || document.getElementById('turnHint').textContent === 'starting…')) {
      S.wasWorking = false;
```
Leave the rest of that branch (the `const row = ...; openSession(row)...`) unchanged.

## Edit 5 — add backfillLiveTurn() after rehydrateActive()
Insert immediately BEFORE `async function submitRehydrating(text, titlePreview) {`:
```js
/* Non-destructive gap backfill (11-27b): after a forced reattach, read the LATEST page of stored
   history and, if the CURRENT turn's assistant text (only rows after its final user row) is longer
   than the live bubble, seed the bubble with it. Never replaces the pane — a wipe races live deltas.
   Only grows raw, only while still streaming. */
async function backfillLiveTurn() {
  if (!S.active?.key || !S.liveMsg) return;
  const gen = S.viewGen, key = S.active.key;
  try {
    const d = await api(`/api/session-messages?id=${encodeURIComponent(key)}&limit=200&order=latest&inline_images=false`);
    if (gen !== S.viewGen || !S.liveMsg || !S.streaming) return;
    const msgs = d.messages || [];
    let u = -1;
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') { u = i; break; }
    if (u < 0) return;                       // current turn's prompt not in this page — stay safe
    let txt = '';
    for (let i = msgs.length - 1; i > u; i--) {
      const m = msgs[i]; if (m.role !== 'assistant') continue;
      const t = typeof m.content === 'string' ? m.content
        : Array.isArray(m.content) ? m.content.filter(p => p.type === 'text').map(p => p.text).join('\n') : '';
      if (t) { txt = t; break; }
    }
    if (txt && txt.length > (S.liveMsg.raw || '').length) { S.liveMsg.raw = txt; renderAssistant(); }
  } catch { /* offline/gate — live deltas still flow */ }
}
async function submitRehydrating(text, titlePreview) {
```

## Hard constraints
- Only `public/index.html`. Do not touch server.js, README, gateway, auth, geo, voice, effort, or list code.
- No new dependencies. Keep every other line byte-identical.
- Do not commit.

## Required final output
`git diff --stat` then `STALL_R11B`.