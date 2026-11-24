# Round 8 — green pulsing "working" indicator on active session rows

USER ORDER (verbatim): "sessions that are actively working should have a green pulsing
indicator light at the beginning of the session line in the list near where Pins are
placed for pinned sessions"

FILE: public/index.html (ONLY file you may edit). Exactly 3 edits below. No server.js
changes, no new RPC, no new timers, no commits, no probing, no re-diagnosis.

READ exactly two files and nothing else — this brief, then public/index.html — then go
straight to editing. Prose between tool calls stays under 25 words. Never restate the
plan; put all thinking into reads/edits. EDIT the files THIS turn before any summary;
your final lines must print `git diff --stat`. If you cannot complete, print NOT DONE
and list what is missing — never end on a plan. Completion token: LIVE_DOT_R8.

## Verified facts (operator-measured 11-23, do NOT re-verify)
- Gateway rows in BOTH /api/sessions and /api/search carry `is_active` (boolean).
  Measured: True ONLY for a session with a turn running right now; False + ended_at/
  end_reason set for idle ones. Gateway orphan-reapers clear stale flags. Trust it.
- CSS var `--ok:#3fb37f` exists (= rgb 63,179,127 — the rgba literals below match).
- `.srow .t` is `display:flex;gap:6px;align-items:center` — a flex:none dot fits.
- List refresh paths ALREADY exist: `sessions.changed` → loadSessions() (line ~603),
  stream events → sessionsDirty() 1200ms debounce (line ~653), 25s backstop. The dot
  rides these; add NO polling.
- `S` is a top-level const (NOT on window). `S.streaming` = open session mid-turn.
  `S.active?.key` = stored session id of the open row. `esc()` exists.

## EDIT 1 — CSS (anchor line ~67)
OLD (exact, one line):
```
.srow .t .pin{color:var(--warn);font-size:11px;flex:none}
```
NEW:
```
.srow .t .pin{color:var(--warn);font-size:11px;flex:none}
.srow .t .live{width:8px;height:8px;border-radius:50%;background:var(--ok);flex:none;display:inline-block;animation:livepulse 1.5s ease-in-out infinite}
@keyframes livepulse{0%,100%{opacity:1;box-shadow:0 0 0 0 rgba(63,179,127,.55)}50%{opacity:.45;box-shadow:0 0 0 5px rgba(63,179,127,0)}}
@media (prefers-reduced-motion:reduce){.srow .t .live{animation:none;box-shadow:0 0 6px var(--ok)}}
```

## EDIT 2 — renderSessions row (anchor lines ~2172-2175)
OLD (exact, 4 lines):
```
    // Condensed rows (user order 11-21): title ONLY — no preview, no meta line.
    // Branch grouping/pinning still drive ORDER (server groupBranches); the
    // .child class keeps the visual indent. Pin marker stays in the title line.
    b.innerHTML = `<div class="t">${s.pinned ? '<span class="pin">📌</span>' : ''}<span style="overflow:hidden;text-overflow:ellipsis">${esc(s.title || s.preview?.slice(0,40) || 'Untitled')}</span></div>`;
```
NEW:
```
    // Condensed rows (user order 11-21): title ONLY — no preview, no meta line.
    // Branch grouping/pinning still drive ORDER (server groupBranches); the
    // .child class keeps the visual indent. Pin marker stays in the title line.
    // Green pulse (user order 11-23): gateway is_active = a turn is running in that
    // session; S.streaming covers the open session instantly between list refreshes.
    const working = s.is_active || (S.active?.key === s.id && S.streaming);
    b.innerHTML = `<div class="t">${working ? '<span class="live" title="working"></span>' : ''}${s.pinned ? '<span class="pin">📌</span>' : ''}<span style="overflow:hidden;text-overflow:ellipsis">${esc(s.title || s.preview?.slice(0,40) || 'Untitled')}</span></div>`;
```

## EDIT 3 — renderSearch row (anchor lines ~2853-2854)
OLD (exact, 2 lines):
```
    // Condensed like the main list: title only; date order comes from `ordered`.
    b.innerHTML = `<div class="t"><span style="overflow:hidden;text-overflow:ellipsis">${esc(r.title || id)}</span></div>`;
```
NEW:
```
    // Condensed like the main list: title only; date order comes from `ordered`.
    const working = r.is_active || (S.active?.key === id && S.streaming);   // same green pulse as the main list
    b.innerHTML = `<div class="t">${working ? '<span class="live" title="working"></span>' : ''}<span style="overflow:hidden;text-overflow:ellipsis">${esc(r.title || id)}</span></div>`;
```

## Hard rules
- The dot span comes FIRST inside `.t` (before the pin span) — "beginning of the
  session line, near where Pins are placed". Pinned+working rows show BOTH dot and 📌.
- Title-only rows stay title-only: no preview/meta additions. Day headers, .child
  indent, pin hoist order, search date-sort: UNTOUCHED.
- If any OLD block does not match the tree byte-for-byte, STOP and print NOT DONE
  with the mismatch — do not improvise a different anchor.
- No commits. Final output: `git diff --stat` then LIVE_DOT_R8.
