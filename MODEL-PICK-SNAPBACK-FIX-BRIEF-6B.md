# Round 6b — fix the pick-vs-confirmation race in setModel (one edit)

## Proven root cause (do NOT re-diagnose; trace: scratch/traceprobe.out)
Round 6 records S.picks[key] only when config.set RESPONDS. While the response
is in flight, the gateway emits session.info confirming the NEW model; the
round-6 guard compares it against the OLD recorded pick, treats the
confirmation as a stale report, and re-applies the OLD model — whose response
then re-records the old pick. Net effect: a fresh pick gets reverted by its own
confirmation event, and picks can swap between session keys on reopen.

Fix: record the user's intent SYNCHRONOUSLY at setModel entry (before any
await), and drop a config.set response that a newer pick has superseded.
Also: a response belonging to a session the user has since switched away from
must not repaint the current picker.

## Scope — EXACTLY ONE edit in public/index.html. Read this brief, then the
## file, then edit. No diagnosis, no probing, no commits, no other changes.

### Edit — setModel: synchronous intent + stale-response guards
OLD:
```
async function setModel(pick) {
  if (!MODELS[pick]) return;
  if (!S.active?.sid) { S.pickModel = pick; setSelectModel(pick, pick); return; }  // applied when the session mints
  try {
    let r = await rpc('config.set', { key: 'model', value: MODELS[pick], session_id: S.active.sid });
    if (r?.confirm_required && !confirm(r.confirm_message || 'Switch model?')) return;
    if (r?.confirm_required) r = await rpc('config.set', { key: 'model', value: MODELS[pick], session_id: S.active.sid, confirm_expensive_model: true });
    if (r?.value) { S.pickModel = pick; if (S.active?.key) S.picks[S.active.key] = pick; S.active.model = String(r.value).split(' ')[0]; applySessionInfo({ model: S.active.model }); }
```
NEW:
```
async function setModel(pick) {
  if (!MODELS[pick]) return;
  const key = S.active?.key;
  // Intent is authoritative the instant it is chosen — BEFORE any await (r6b):
  // the gateway's session.info confirming this switch races the config.set
  // response; if the pick were recorded only on response, the round-6 guard
  // would mistake the confirmation for a stale report and revert the pick.
  if (key) S.picks[key] = pick;
  if (!S.active?.sid) { S.pickModel = pick; setSelectModel(pick, pick); return; }  // applied when the session mints
  try {
    let r = await rpc('config.set', { key: 'model', value: MODELS[pick], session_id: S.active.sid });
    if (r?.confirm_required && !confirm(r.confirm_message || 'Switch model?')) return;
    if (r?.confirm_required) r = await rpc('config.set', { key: 'model', value: MODELS[pick], session_id: S.active.sid, confirm_expensive_model: true });
    if (r?.value) {
      if (key && S.picks[key] !== pick) return;   // a newer pick superseded this in-flight switch — never clobber it
      S.pickModel = pick; if (key) S.picks[key] = pick;
      // only repaint the picker if the user is still viewing the session this response belongs to
      if (S.active?.key === key) { S.active.model = String(r.value).split(' ')[0]; applySessionInfo({ model: S.active.model }); }
    }
```

## Constraints
- ONLY public/index.html, ONLY this exact replacement (the rest of setModel —
  the topMeta suffix lines, catch, closing braces — stays untouched).
- Verify: awk '/^<script>$/{f=1;next} /^<\/script>$/{f=0} f' public/index.html > /tmp/idx-check.js && node --check /tmp/idx-check.js
- Final message MUST print git diff --stat and the node --check result.
