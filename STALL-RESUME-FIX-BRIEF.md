# Round 14 — fix web chat stall-on-half-open-socket + resume rendering fidelity

You are implementing TWO surgical defects in ONE file: `public/index.html` of the
hermes-lan-chat repo (cwd). `server.js` needs NO change. Do not touch any other file.

## Hard rules
- Read exactly two files first: this brief, then `public/index.html`. Then go straight to
  editing. Do NOT grep to re-diagnose, do NOT probe the environment, do NOT run the app.
- DO NOT touch voice/call code (the `CALL`/`V`/`speak`/persona regions, roughly lines
  1261-1590 and 3243+). A parallel effort owns those. Your edits are confined to the WS
  liveness region and the history-replay region named below.
- Never end on a plan or prose. EDIT the files this turn. Your final lines MUST print
  `git diff --stat` and the token `STALL_R14`. If you cannot finish, print `NOT DONE` and
  list what is missing.
- Prose between tool calls stays under 25 words. Put all thinking into reads/edits.

## Pre-baked facts (verified by the operator — trust these, do not re-derive)
- Single-file UI; top-level `const S = {...}` state object is at ~line 461-478. It is NOT
  on `window`; reference it as bare `S`.
- `connectWS()` ~583; `ws.onmessage` ~588; `ws.onclose` ~589-598 (bumps nothing, sets
  `S.wasWorking`, clears flags, `setTimeout(connectWS, 2500)` guarded by `gen===S.wsGen`).
- `rpc(method, params, timeoutMs=60000)` ~600; rejects immediately if `S.ws.readyState!==1`;
  otherwise stores a pending promise keyed by id `'lc'+(++S.reqId)` in `S.pending`.
- `resumeRefresh()` ~3114-3124: on visibilitychange/pageshow. Currently reconnects ONLY
  when `!S.ws || S.ws.readyState !== 1`; else calls `rehydrateActive()`.
- Stall watchdog `setInterval` ~2463: every 15s, if awaiting and no active event for 60s,
  calls `rehydrateActive(true)`.
- `rehydrateActive(force)` ~2472 sends `rpc('session.resume', ...)`. On a half-open socket
  this RPC vanishes and times out after 60s; nothing forces a new socket. THIS is the stall.
- The relay forwards a browser-originated `gateway.ping` to the gateway and returns its
  reply `{ok:true}` (operator-proven through the live relay). The relay only consumes its
  OWN `hbN` ping ids, so a client `rpc('gateway.ping',{},8000)` resolves normally.
- History replay: `openSession()` ~2339 fetches
  `/api/session-messages?id=...&limit=500&order=oldest&inline_images=false`, then ~2342
  `replayReset(); for (const m of (d.messages||[])) replayMessage(m);`.
- `replayMessage(m)` ~2367-2412 renders ONE `.tgrp` tool group + ONE collapsed `.think`
  panel PER ASSISTANT ROW. Tool result rows (`role:'tool'`) fill cards via the
  `replayTools` Map keyed by `tool_call_id`. `replayReset()` clears that Map.
- Live rendering (the target shape): `startAssistant()` ~698 makes ONE bubble per turn;
  `toolsGroup()` ~770 / `addTool()` ~787 stack ALL of a turn's calls into ONE `.tgrp`
  (`⚙ N tool calls`); `appendThinking()` ~754 makes ONE `.think` (open while streaming).
- History row shape (operator-proven from the live API): assistant rows carry `content`
  (string OR array of `{type:'text',text}` parts), `tool_calls` (array of
  `{id, function:{name,arguments}}`), `reasoning_content` (string, also `reasoning`).
  `role:'tool'` rows carry `tool_call_id`, `tool_name`, `content`. `compacted` rows skip.
  A TURN = a `role:'user'` row followed by assistant/tool rows until the next user row.

## DEFECT 1 — client socket liveness (the "refresh to see output" stall)
Root cause: the browser→relay socket can go half-open (mobile NAT timeout / network switch
/ frozen tab). `readyState` stays 1, no `close` fires, and neither `resumeRefresh` nor the
watchdog ever builds a new socket — they only send RPCs into the void. Operator repro:
with frames blocked + sends vanishing, after 20s `wsGen` unchanged, `readyState` 1,
`reconnected:false`, one resume RPC stuck pending.

Implement (all in `public/index.html`):
1. Add `lastFrameAt: 0` to the `S` state object.
2. In `connectWS`: set `S.lastFrameAt = Date.now()` in `ws.onopen` AND at the top of
   `ws.onmessage` (every received frame proves the path is alive).
3. Add a `forceReconnect()` function near `connectWS`:
   - null the old socket's `onopen/onmessage/onclose`, `try{old.close()}catch{}`,
   - reject + clear all `S.pending` (clear their timers),
   - `S.wsReady = false`, bump `S.wsGen`, then `connectWS()`.
   (Mirror the reconnect branch of `resumeRefresh`; do NOT rely on the half-open socket's
   own `close` event firing.)
4. Add a liveness `setInterval(..., 15000)` near the other boot intervals:
   - return unless `S.wsReady && S.ws && S.ws.readyState === 1`;
   - return if `Date.now() - S.lastFrameAt < 45000` (recent traffic = alive);
   - else `rpc('gateway.ping', {}, 8000).then(()=>{ S.lastFrameAt = Date.now(); })
     .catch(()=> forceReconnect());`
   A healthy idle socket answers the ping (no reconnect); a half-open one times out →
   forceReconnect. Never reconnect a socket that is actively receiving frames.
5. In `resumeRefresh`, change the condition so a stale frame age also forces a fresh
   socket: reconnect when `!S.ws || S.ws.readyState !== 1 || Date.now() - S.lastFrameAt > 45000`
   (use `forceReconnect()` for that branch); otherwise keep `rehydrateActive()`.

## DEFECT 2 — resume rendering: stack tools + show thinking per TURN (not per row)
Root cause: replay renders one group + one collapsed think per assistant ROW, so a turn
that live shows as ONE stacked `⚙ N tool calls` group + ONE thinking block becomes N
fragmented groups + N collapsed panels after reopen. Operator repro: live = 1 group / 1
open think / 1 bubble; after refresh = 3 groups / 2 collapsed thinks / 5 bubbles. This
also violates the standing tool-feed density mandate (one collapsed group per turn).

Implement by MERGING each turn's assistant rows into one synthetic assistant message
BEFORE feeding `replayMessage`, so `replayMessage` itself stays unchanged:
- In `openSession`, replace the `for (const m of (d.messages||[])) replayMessage(m);` loop
  with a merge pass that builds a `merged[]` array, then `replayReset(); for (const m of
  merged) replayMessage(m);`.
- Merge algorithm (preserve order, pair tool outputs correctly):
  ```
  const merged = []; let agg = null; let toolRows = [];
  const flush = () => { if (agg) { merged.push(agg); agg = null; }
                        for (const t of toolRows) merged.push(t); toolRows = []; };
  for (const m of (d.messages || [])) {
    if (m.compacted) continue;
    if (m.role === 'user') { flush(); merged.push(m); }
    else if (m.role === 'assistant') {
      if (!agg) agg = { role:'assistant', content:'', tool_calls:[], reasoning_content:'' };
      const t = typeof m.content === 'string' ? m.content
        : Array.isArray(m.content) ? m.content.filter(p=>p.type==='text').map(p=>p.text).join('\n') : '';
      if (t) agg.content = t;                       // last non-empty text = the turn's answer
      if (Array.isArray(m.tool_calls)) agg.tool_calls.push(...m.tool_calls.filter(c=>c&&c.function));
      const th = m.reasoning_content || m.reasoning || '';
      if (th) agg.reasoning_content += (agg.reasoning_content ? '\n' : '') + th;
    }
    else if (m.role === 'tool') { toolRows.push(m); }   // emitted AFTER the turn aggregate
    // system rows: skip
  }
  flush();
  ```
  Result per turn: ONE assistant bubble whose `.tgrp` stacks ALL the turn's calls (tool
  result rows fill the cards via `replayTools`), ONE `.think` with the turn's merged
  reasoning, and the final answer text in the body. User rows render unchanged.
- Keep `replayReset()` called once before the merged loop. Do not change `replayMessage`,
  `backfillLiveTurn`, or the live handlers.

## Acceptance (operator will gate; you do not run it)
- Half-open socket (frames blocked, sends vanishing) → client force-reconnects within ~50s
  (wsGen bumps, new gateway.ready), instead of staying stuck.
- A multi-tool turn after refresh shows ONE stacked `⚙ N tool calls` group and a thinking
  panel per turn (matching live), not one group per assistant row.
- Healthy idle socket is NOT reconnect-spammed; live streaming turns are not disturbed.
- `node --check` passes on the extracted inline script.

## Syntax check command (operator uses this; you may run it)
```
awk '/^<script>$/{f=1;next} /^<\/script>$/{f=0} f' public/index.html > /tmp/idx14.js && node --check /tmp/idx14.js
```
Finish with `git diff --stat` and `STALL_R14`.