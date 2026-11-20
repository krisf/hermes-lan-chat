# BRIEF (round 4, one line): isRuntimeRow hides true branches with local- ids

## Protocol
Read exactly two files — this brief, then `server.js` — then edit immediately.
Do not re-diagnose, do not probe, do not run the app, do not git commit.
Touch ONLY server.js, ONLY the isRuntimeRow definition (line ~655).

## Defect (operator-proven on live data)
`const isRuntimeRow = (r) => String(r.id || '').startsWith('local-') && (!!r.parent_session_id || !r.message_count);`
Desktop/TUI-runtime forks are STORED sessions whose id is `local-<hash>` and
which carry BOTH parent_session_id AND model_config._branched_from. The filter
drops them as "runtime noise" before grouping/badging ever runs. Live proof:
parent 20261119_151315_5f6286 visible, its true branch
local-fa2d03d1b104503e8b7d093de2a6cc6cf200db0e039eb470a95760f8dd5840a1 absent;
27 such true branches exist in the DB (17 unarchived), all hidden.

## Fix (replace ONLY that one line)
```
// True branches (_branched_from) are stored sessions, never runtime noise —
// desktop-runtime forks keep local- ids AND a parent pointer, so exempt them.
const isRuntimeRow = (r) => !r._branched_from && String(r.id || '').startsWith('local-') && (!!r.parent_session_id || !r.message_count);
```
Everything else stays verbatim: subagent rows (_delegate_from, no
_branched_from) and empty local- rows remain filtered; filterList,
groupBranches, the search filter call site, and public/index.html untouched.

## Finish contract
Run `node --check server.js` (must pass), then print
`grep -n "isRuntimeRow =" server.js` and `git diff --stat server.js`.
Final lines must show those outputs. Never end on a plan; if blocked print NOT DONE.