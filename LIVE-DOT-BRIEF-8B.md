# ROUND 8b — live-dot TRUE working signal (client-only)

## Root cause (verified, do not re-diagnose)
Round 8 rendered the green pulse from REST `is_active`. That field is a **300s recency
window** (`hermes_cli/web_routers/sessions.py:141 _is_active`, `_ACTIVE_WINDOW_S = 300`):
`ended_at is None AND now - last_active < 300`. It stays true up to 5 minutes AFTER a
turn ends, so dots never cleared (gate G6/G5 failed at 40s and 90s).

The correct signal is gateway RPC **`session.active_list`** (already allowed on the WS
pipe; the chat client's `rpc(method, params, timeoutMs)` helper at index.html:570 sends
it over the existing `/ws` socket). It returns `{sessions:[{session_key, id, status,...}]}`
where status is the LIVE turn state: `idle | starting | waiting | working | streaming | resuming`.

Empirically proven this session (semprobe8b): mid-turn status=`working` (30 samples);
the instant the turn ended status=`idle` while REST is_active was still true; +20s still
`idle`. Sessions with no live runtime in this gateway process are simply absent.

## Scope
ONLY `public/index.html`. No server.js. No CSS changes (round-8 `.live` CSS stays).
No new timers except the one 5s interval specified below. No commits, no probing,
no re-diagnosis. Exactly 8 edits below.

## Edit 1 — state fields
Find:
```
  streaming: false, liveMsg: null, viewGen: 0,
```
Replace with:
```
  streaming: false, liveMsg: null, viewGen: 0,
  live: {}, liveBusy: false,           // round 8b: session key -> live status from session.active_list
```

## Edit 2 — sessionsDirty also refreshes live status
Find:
```
function sessionsDirty() { clearTimeout(_sdTimer); _sdTimer = setTimeout(loadSessions, 1200); }
```
Replace with:
```
function sessionsDirty() { clearTimeout(_sdTimer); _sdTimer = setTimeout(() => { loadSessions(); refreshLive(); }, 1200); }
```

## Edit 3 — gateway.ready refreshes live status
Find:
```
    paintThinkBtn(); loadSessions(); loadModel(); loadMicHint(); personaStaleGuard();
```
Replace with:
```
    paintThinkBtn(); loadSessions(); loadModel(); loadMicHint(); personaStaleGuard(); refreshLive();
```

## Edit 4 — sessions.changed refreshes live status
Find:
```
  if (type === 'sessions.changed') { loadSessions(); return; }
```
Replace with:
```
  if (type === 'sessions.changed') { loadSessions(); refreshLive(); return; }
```

## Edit 5 — turn end clears the dot immediately
Find:
```
  S.streaming = false; $('turnHint').textContent = ''; $('btnStop').style.display = 'none';
```
Replace with:
```
  S.streaming = false; $('turnHint').textContent = ''; $('btnStop').style.display = 'none'; refreshLive();
```

## Edit 6 — the live-status poller (insert AFTER the backstop line)
Find:
```
setInterval(() => { if (S.wsReady) loadSessions(); }, 25000); // backstop refresh
```
Replace with:
```
setInterval(() => { if (S.wsReady) loadSessions(); }, 25000); // backstop refresh
// round 8b: TRUE working signal. REST is_active is a 300s recency window (stays true up
// to 5 min after a turn ends); session.active_list returns the gateway's LIVE per-session
// status. Poll over the existing WS pipe; rebuild the map wholesale so reaped sessions
// drop out. Sessions live in OTHER processes (TUI/cron) are absent => no dot (honest).
const LIVE_WORKING = new Set(['working', 'streaming', 'starting', 'resuming']);
async function refreshLive() {
  if (S.liveBusy || !S.ws || S.ws.readyState !== 1) return;
  S.liveBusy = true;
  try {
    const r = await rpc('session.active_list', {}, 8000);
    const m = {};
    for (const x of (r.sessions || [])) m[x.session_key || x.id] = x.status;
    S.live = m;
    renderSessions(); if (S.searchRes) renderSearch(S.searchRes);
  } catch (e) { /* keep last map; next tick retries */ }
  finally { S.liveBusy = false; }
}
setInterval(() => { if (!document.hidden) refreshLive(); }, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshLive(); });
```

## Edit 7 — main-list working predicate
Find:
```
    const working = s.is_active || (S.active?.key === s.id && S.streaming);
```
Replace with:
```
    const working = LIVE_WORKING.has(S.live[s.id]) || (S.active?.key === s.id && S.streaming);
```

## Edit 8 — search working predicate
Find:
```
    const working = r.is_active || (S.active?.key === id && S.streaming);   // same green pulse as the main list
```
Replace with:
```
    const working = LIVE_WORKING.has(S.live[id]) || (S.active?.key === id && S.streaming);   // same green pulse as the main list
```

## Invariants (must survive)
- Title-only rows, pin placement, `.child` indent, day headers, branch adjacency,
  pinned hoist, mobile 48px tap targets, reduced-motion CSS: UNTOUCHED.
- The dot span markup and CSS from round 8: UNTOUCHED.
- `renderSessions()` search guard behavior unchanged (it early-returns into renderSearch).
- No is_active references may remain in either working predicate.

## Completion
Run `git diff --stat` and print it. Print token `LIVE_DOT_R8B` only if all 8 edits
landed exactly. If anything is incomplete print `NOT DONE` with the reason.
