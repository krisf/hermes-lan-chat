# BRIEF: show branched sessions as branches in the web session list

## Protocol
Read exactly two files and nothing else — this brief, then `public/index.html` — then go
straight to editing. Do not grep to re-diagnose, do not probe the environment, do not run
the app. Every fact below was verified live by the operator minutes ago; trust them. If a
named literal contradicts the tree, STOP and report the contradiction instead of improvising.
EDIT the file THIS turn before any summary. Do NOT git commit. Do NOT touch any other file
(no server.js, no backend, no README, no package.json). No new dependencies.

## Defect
Branched sessions (forks) render as ordinary rows in the sidebar and in search results —
no branch marker, no parent reference. Web-created forks can also have a NULL stored title,
so they show as preview-text/Untitled.

## Verified facts (pre-baked — do not re-derive)
- List rows (`S.sessions` / `S.sessAll`, from `/api/sessions`) carry `_branched_from` =
  parent's STORED session id on true branches; null/absent = not a branch.
  IMPORTANT: subagent rows and /new-reset children ALSO carry `parent_session_id` but do
  NOT carry `_branched_from`. On list rows, NEVER treat `parent_session_id` alone as a branch.
- Search rows (`renderSearch(results)`, from `/api/search`) carry `parent_session_id` but
  NOT `_branched_from`. The full row via `GET /api/session?id=<id>` returns `model_config`
  (a JSON STRING) whose parsed object carries `_branched_from` on true branches, and `title`.
- Parent titles are in NO list payload. Resolution order: cache → find row with `id===pid`
  in `S.sessAll` then `S.sessions` (use its `.title`) → `GET /api/session?id=<pid>` → `.title`
  → fallback string `'another chat'`.
- Existing helpers (all in public/index.html): `api(path)` (line ~2017, fetch+json, throws
  on !ok), `esc()`, `rpc()`, `sessionFetch(id, method, body)` (line ~2641, fenced
  PATCH/DELETE with retry — use it for the rename), `loadSessions()`, `S.viewGen` (line ~446),
  `S.sessAll`, `S.sessions`, `S.myKeys`.
- Anchors: `renderSessions()` ~2090 (its first lines are a search-sticky early return —
  PRESERVE verbatim), `renderSearch()` ~2705, `forkCurrent(btn)` ~2369,
  `settleLeaseFork()` ~2311, `.badge` CSS lines 70–71, `const S = {` ~437.
- Both fork paths call `rpc('session.branch_stored', { parent_session_id, source: 'web' })`
  and set the LOCAL title `(parentTitle || 'branch') + ' (branch)'`; the stored row title
  can remain null. `r.info` may or may not carry `.title`.
- One inline `<script>` block (starts at a bare `<script>` line). Operator-verified syntax
  check command (run it yourself before finishing):
  `awk '/^<script>$/{f=1;next} /^<\/script>$/{f=0} f' public/index.html > /tmp/idx-check.js && node --check /tmp/idx-check.js`

## Changes (all in public/index.html)
1. CSS directly after the `.badge.lan` rule (line ~71):
   `.badge.branch{color:var(--accent);border-color:rgba(96,165,250,.35);background:rgba(96,165,250,.10)}`
2. In the `const S = {` object add: `branchMeta: new Map(), parentTitles: new Map(),`.
   Add two async helpers immediately BEFORE `renderSessions()`:
   - `async function branchParentOf(r)` — for search rows:
     `const id = r.session_id || r.id;`
     if `'_branched_from' in r` → return `r._branched_from || null` (no fetch);
     if `!r.parent_session_id` → return null;
     if `S.branchMeta.has(id)` → return cached;
     else `const d = await api('/api/session?id=' + encodeURIComponent(id));`
     parse `let mc = {}; try { mc = JSON.parse(d.model_config || '{}'); } catch {}`
     const pid = mc._branched_from || null; cache it; return pid.
     Wrap the fetch in try/catch → on failure cache null and return null (never throw to callers).
   - `async function parentTitleOf(pid)` —
     if `S.parentTitles.has(pid)` return cached;
     const hit = (S.sessAll || []).find(x => x.id === pid) || (S.sessions || []).find(x => x.id === pid);
     if (hit && hit.title) cache+return hit.title;
     try fetch `/api/session?id=<pid>` → `d.title` if truthy cache+return;
     catch/empty → return `'another chat'` (do NOT cache the fallback).
     Neither helper writes DOM.
3. `renderSessions()`: keep the search-sticky early return and ALL existing logic
   (pinned hoist, day headers, srcBadge, lanTag, footer). Per row:
   `const pid = s._branched_from || null;` (list rows are synchronous — no await in the loop).
   Set `b.dataset.sid = s.id;` on every row.
   When pid: append `<span class="badge branch">⑂ branch</span>` into the `.m` div
   (after srcBadge/lanTag), and make `.p` read
   `esc(('branch of ' + (S.parentTitles.get(pid) || '…')).slice(0, 70))` instead of the preview.
   Then fire-and-forget:
   `parentTitleOf(pid).then(t => { const n = box.querySelector('.srow[data-sid="' + CSS.escape(s.id) + '"]'); if (n && n.isConnected && gen === S.viewGen) n.querySelector('.p').textContent = ('branch of ' + t).slice(0, 70); });`
   where `const gen = S.viewGen;` is captured at the TOP of renderSessions (before the loop).
   Non-branch rows render exactly as today.
4. `renderSearch()`: keep dedupe/snippet/openSession wiring. Add `parent_session_id:
   r.parent_session_id` to the object passed to openSession. Set `b.dataset.sid = id;`.
   For rows with `r.parent_session_id`, after appending the node, fire-and-forget:
   `branchParentOf(r).then(async pid => { if (!pid) return; const n = box.querySelector('.srow[data-sid="' + CSS.escape(id) + '"]'); if (!n || !n.isConnected) return; const m = n.querySelector('.m'); if (m && !m.querySelector('.badge.branch')) m.insertAdjacentHTML('beforeend', '<span class="badge branch">⑂ branch</span>'); const t = await parentTitleOf(pid); const n2 = box.querySelector('.srow[data-sid="' + CSS.escape(id) + '"]'); if (n2 && n2.isConnected) n2.querySelector('.p').textContent = ('branch of ' + t).slice(0, 70); });`
   (No viewGen guard needed here beyond isConnected — search repaints replace nodes wholesale.)
5. Title persistence in BOTH fork paths (`forkCurrent` and `settleLeaseFork`):
   immediately after the `S.active = {...}` assignment (and after `parentTitle` is computed),
   add:
   `if (!(r.info && r.info.title) && r.stored_session_id) { try { await sessionFetch(r.stored_session_id, 'PATCH', { title: (parentTitle || 'branch') + ' (branch)' }); } catch {} }`
   Place it BEFORE the existing `loadSessions()` call in each path so the refreshed list
   shows the persisted title. Do not change anything else in those functions.

## Invariants
- `esc()` every interpolated string. No innerHTML with unescaped user data.
- Do not alter: search-sticky guard, pinned/day logic, infinite scroll, model picker,
  rehydration helpers, mobile CSS, service worker registration.
- Badges live inside the existing `.m` flex row — no new layout containers.
- Zero console errors; all async DOM upgrades must be connection-guarded as specified.

## Finish contract
Before your final message: run the awk+node --check command above (must pass), then print:
`git diff --stat public/index.html` and `grep -n "badge.branch\|branchParentOf\|parentTitleOf" public/index.html`.
Your final lines must show those outputs. If you cannot complete, print NOT DONE and list
what is missing — never end on a plan.