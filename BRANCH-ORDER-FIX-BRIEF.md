# BRIEF (round 3, one defect): groupBranches phantom-group ordering bug

## Protocol
Read exactly two files — this brief, then `server.js` — then edit immediately.
Do not re-diagnose, do not probe, do not run the app, do not git commit.
Touch ONLY server.js, ONLY the group-construction block described below.

## Defect (operator-proven in live gate)
`groupBranches()` initializes a group for EVERY row:
`const groups = new Map(list.map((r) => [r.id, { root: r, members: [r] }]));`
A child row C (root resolves to parent P) therefore keeps a PHANTOM group
{root:C, members:[C]}. Its phantom key = ts(C) ties the real P-group key
(max includes C); the tie-break (root.started_at desc) sorts the phantom FIRST,
so C emits early as an unmarked standalone row and the `done` set then SKIPS it
under P. Live result: X, C, P instead of X, P, C; C gets no _grouped marker.

## Fix (replace ONLY the construction block)
Replace these exact lines:
```
  const groups = new Map(list.map((r) => [r.id, { root: r, members: [r] }]));
  for (const r of list) {
    const root = rootOf(r);
    if (root !== r) groups.get(root.id).members.push(r);
  }
  const gs = [...groups.values()];
```
with:
```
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
```
Keep EVERYTHING else verbatim: rootOf, kid sorting, g.key/g.pinned, gs.sort,
the flatten loop with its `done` set (stays as the permutation safety net),
the handler call site, and all of public/index.html (do not open it).

## Finish contract
Run `node --check server.js` (must pass), then print
`git diff --stat server.js` and `sed -n "$(grep -n 'const groups = new Map' server.js | cut -d: -f1),+12p" server.js`.
Final lines must show those outputs. Never end on a plan; if blocked print NOT DONE.