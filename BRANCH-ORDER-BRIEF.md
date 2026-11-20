# BRIEF: group branch sessions under their parent + group-level ordering

## Protocol
Read exactly three files and nothing else — this brief, then `server.js`, then
`public/index.html` — then go straight to editing. Do not grep to re-diagnose, do not
probe the environment, do not run the app. Every fact below was verified live by the
operator; trust them. If a named literal contradicts the tree, STOP and report instead
of improvising. EDIT both files THIS turn. Do NOT git commit. Touch ONLY server.js and
public/index.html. No new dependencies.

## Feature
In the session list, a branch (fork) must render immediately AFTER its parent row
("stays pinned to the parent"), and the parent+children group must sort by the NEWEST
activity among ALL its members — a fresh message in a branch bumps the whole group
(and thus the parent) up the list. Multi-level branches (branch of a branch) collapse
under the topmost ancestor present in the list. Pinned status of ANY member hoists the
whole group into the pinned section.

## Verified facts (pre-baked)
- server.js `filterList(body, comfyToo)` at line ~656: filters cron/runtime/comfy rows,
  sorts non-pinned by `ts = r.last_active || r.started_at || 0` desc, prepends pinned
  sorted ts desc. KEEP IT UNCHANGED — it still does the filtering.
- server.js GET /api/sessions handler at line ~818: merges the full backend view
  (bounded loop, order=created, dedupe), then:
  `const filtered = JSON.parse(filterList(...)).sessions;`
  `const onlyArch = u.searchParams.get('archived') === 'only';`
  `const list = onlyArch ? filtered.filter(r => r.archived) : filtered;`
  `const page = list.slice(offset, offset + limit);`
  Response: `{ sessions: page, count: list.length, total: list.length, offset, limit, has_more: offset + page.length < list.length, exhausted }`.
- List rows carry `_branched_from` = parent's stored id on TRUE branches only
  (subagents/reset children do NOT carry it). Rows also carry `pinned`, `archived`,
  `last_active`, `started_at`, `id`.
- Client renderSessions() in public/index.html (~line 2123): iterates S.sessions in
  PAYLOAD order (no client re-sort). Current blocks:
  `let lastDay = '', inPinned = true;`
  `if (s.pinned && inPinned) { inPinned = false; ... '📌 Pinned' header ... }`
  `const day = new Date((s.last_active || s.started_at || 0) * 1000).toDateString();`
  `if (!s.pinned && day !== lastDay) { lastDay = day; ... day header ... }`
  `const b = document.createElement('button'); b.className = 'srow' + (S.active?.key === s.id ? ' on' : '');`
- `.srow` CSS at line ~62. Branch badge/`branch of` preview logic already exists in
  renderSessions (pid = s._branched_from) — DO NOT alter it.
- loadSessions/loadMoreSessions preserve payload order and dedupe by id — no changes needed.
- Syntax checks (operator-verified, run both before finishing):
  `node --check server.js`
  `awk '/^<script>$/{f=1;next} /^<\/script>$/{f=0} f' public/index.html > /tmp/idx-check.js && node --check /tmp/idx-check.js`

## Changes — server.js
1. Add a pure function `groupBranches(list)` immediately AFTER filterList's closing
   brace (before filterSearch). Spec:
   - `const ts = r => r.last_active || r.started_at || 0;`
   - Index: `const byId = new Map(list.map(r => [r.id, r]));`
   - Resolve each row's group root: start at the row; while the current row has
     `_branched_from` AND `byId.has(parentId)` AND depth < 16 AND not visited →
     move to the parent. The row you stop at is the root. (A branch whose parent is
     NOT in the list is an ORPHAN: it is its own root, gets NO child markers.)
     Guard cycles with a per-row visited Set.
   - Build groups: Map rootId → { root, members: [root] }. For every row whose
     resolved root is NOT itself, push it into that root's members.
   - Sort each group's non-root members by ts desc (tie: started_at desc, then id).
   - Group key = max ts over members. Group pinned = members.some(r => r.pinned).
   - Order groups: pinned groups first, then non-pinned; within each section sort by
     group key desc; tie-break root.started_at desc, then root.id ascending
     (String localeCompare) for deterministic pagination.
   - Flatten: for each group emit the root row UNCHANGED, then each child row as a
     shallow copy `{ ...r, _grouped: true, _group_root: rootId }`. On the root of any
     PINNED group set `_group_pinned: true` (shallow copy too; standalone pinned rows
     are single-member groups and get the marker as well). Non-pinned roots: no marker.
   - Return the flattened array. It is a permutation of the input (same length).
2. In the /api/sessions handler change ONLY these two lines:
   `const page = list.slice(offset, offset + limit);`
   →
   `const grouped = groupBranches(list);`
   `const page = grouped.slice(offset, offset + limit);`
   and `has_more: offset + page.length < list.length` stays valid (same length) —
   leave the response object otherwise untouched.

## Changes — public/index.html
1. CSS after the `.srow` rule (~line 62):
   `.srow.child{margin-left:16px;width:calc(100% - 16px);border-left:2px solid var(--border);border-radius:0 10px 10px 0}`
2. In renderSessions():
   - Pinned header condition: replace `if (s.pinned && inPinned)` with
     `if ((s._group_pinned || s.pinned) && inPinned)` (server marks pinned-group
     roots; the s.pinned fallback keeps old payloads working).
   - Day header condition: replace `if (!s.pinned && day !== lastDay)` with
     `if (!s.pinned && !s._group_pinned && !s._grouped && day !== lastDay)`.
     Grouped children NEVER emit or update day headers — they belong to their
     parent's section.
   - Row class: `b.className = 'srow' + (s._grouped ? ' child' : '') + (S.active?.key === s.id ? ' on' : '');`
   - Nothing else changes: search-sticky early return, branch badge/preview logic,
     async parent-title upgrades, dataset.sid, footer all stay verbatim.

## Invariants
- Do NOT touch: filterList body, visibility filters, archived logic, fence endpoints,
  push/voice/WS code, renderSearch, loadSessions/loadMoreSessions, model picker,
  rehydration helpers.
- groupBranches must be deterministic and total-length-preserving; never drop rows,
  never mutate input row objects (shallow copies for marked rows only).
- Orphan branches (parent filtered out / on another page / archived mismatch) render
  as ordinary standalone rows — no _grouped marker, normal day headers.
- Zero console errors; esc() rules unchanged.

## Finish contract
Before your final message run BOTH syntax checks (must pass), then print:
`git diff --stat server.js public/index.html` and
`grep -n "groupBranches\|_grouped\|_group_pinned\|srow.child" server.js public/index.html`.
Your final lines must show those outputs. If you cannot complete, print NOT DONE and
list what is missing — never end on a plan.