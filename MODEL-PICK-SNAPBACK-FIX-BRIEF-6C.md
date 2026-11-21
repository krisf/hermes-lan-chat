# Round 6c — guards must re-apply the LATEST intent, not a stale S.pickModel

## Proven root cause (do NOT re-diagnose; gate: scratch/pickgate2.out P5)
Fresh-mint regression: user views chat A picked QW4, opens NEW chat B and
picks DeepSeek BEFORE sending. The mint's session.info(default) triggers the
freshSid remint guard, which re-applies S.pickModel — still the STALE QW4
(S.pickModel only updates on config.set response). That setModel(QW4) entry
records picks[B]=QW4, CLOBBERING the user's synchronous DeepSeek intent; the
DeepSeek response is then dropped by the r6b stale-response guard. The turn
runs QW4. Same hazard in the send guard's `want`.

Doctrine: every guard reads the latest recorded per-key intent
(S.picks[key]) first, falling back to S.pickModel only when no intent exists.

## Scope — EXACTLY TWO edits in public/index.html. Read this brief, then the
## file, then edit. No diagnosis, no probing, no commits, no other changes.

### Edit 1 — freshSid remint guard in applySessionInfo
OLD:
```
  if (S.freshSid === S.active.sid && S.pickModel && pick && pick !== S.pickModel) {
    if (S.active._remint !== S.active.sid) {
      S.active._remint = S.active.sid;
      setSelectModel(S.pickModel, S.pickModel);
      setModel(S.pickModel).catch(() => {});
    }
    return;
  }
```
NEW:
```
  const mintPick = S.picks[S.active.key] || S.pickModel;   // r6c: latest intent wins — a remint must never resurrect a superseded pick
  if (S.freshSid === S.active.sid && mintPick && pick && pick !== mintPick) {
    if (S.active._remint !== S.active.sid) {
      S.active._remint = S.active.sid;
      setSelectModel(mintPick, mintPick);
      setModel(mintPick).catch(() => {});
    }
    return;
  }
```

### Edit 2 — send guard's want
OLD:
```
  const want = MODELS[S.pickModel] ? S.pickModel
             : MODELS[$('modelSel').value] ? $('modelSel').value : 'qwen3.8-27b-local';
```
NEW:
```
  const intent = S.active?.key && S.picks[S.active.key];   // r6c: recorded per-chat intent outranks a possibly-stale S.pickModel
  const want = MODELS[intent] ? intent
             : MODELS[S.pickModel] ? S.pickModel
             : MODELS[$('modelSel').value] ? $('modelSel').value : 'qwen3.8-27b-local';
```

## Constraints
- ONLY public/index.html, ONLY these two exact replacements.
- Verify: awk '/^<script>$/{f=1;next} /^<\/script>$/{f=0} f' public/index.html > /tmp/idx-check.js && node --check /tmp/idx-check.js
- Final message MUST print git diff --stat and the node --check result.
