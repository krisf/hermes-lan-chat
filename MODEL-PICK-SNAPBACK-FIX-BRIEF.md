# Round 6 — model picker snaps back to the gateway default after a passive info event

## Proven root cause (do NOT re-diagnose; repro: scratch/pickrepro.out)
On an established session the user picks GLM (picker, S.pickModel, runtime all
agree). Then EITHER:
- a passive `session.info` WS event carrying the gateway default
  (qwen3.8-27b-local) arrives — handleEvent line ~641 calls applySessionInfo,
  which UNCONDITIONALLY overwrites S.active.model, the picker AND S.pickModel;
- OR openSession/resume reports the default (runtime evicted + recreated, or
  reconnect replay — the 11-21 stall fix forces openSession on every
  reconnect/watchdog heal) — line ~2193 applies r.info.model the same way.
Result: picker reverts to Maple and the NEXT SEND RUNS THE WRONG MODEL
(send guard reads the already-overwritten S.pickModel). The existing guard
only covers freshly-minted sessions before the first submit (S.freshSid).
The DB row's model column only updates when a turn runs, so a recreated
runtime can legitimately report a model different from the user's pick.

Doctrine: the user's explicit pick for a session KEY is authoritative until
the user changes it or switches chats. Passive reports that contradict it
must re-apply the pick (config.set), never overwrite it. Per-key memory
survives openSession (which resets S.active) and reconnect replays.

## Scope — EXACTLY four edits in public/index.html. Read this brief, then the
## file, then edit. No diagnosis, no probing, no commits, no other changes.

### Edit 1 — per-key pick memory on S
OLD:
```
  thinkOn: localStorage.getItem('lanthink') !== '0',
};
```
NEW:
```
  thinkOn: localStorage.getItem('lanthink') !== '0',
  picks: {},                           // session key -> user's explicit model pick (survives reconnect/replay)
};
```

### Edit 2 — record the pick when config.set succeeds (setModel)
OLD:
```
    if (r?.value) { S.pickModel = pick; S.active.model = String(r.value).split(' ')[0]; applySessionInfo({ model: S.active.model }); }
```
NEW:
```
    if (r?.value) { S.pickModel = pick; if (S.active?.key) S.picks[S.active.key] = pick; S.active.model = String(r.value).split(' ')[0]; applySessionInfo({ model: S.active.model }); }
```

### Edit 3 — generalized authority guard in applySessionInfo
Insert BETWEEN the freshSid guard block (ends with `return;\n  }`) and the
`S.active.model = m;` line. OLD (unique anchor):
```
  S.active.model = m;
  setSelectModel(pick, m);
```
NEW:
```
  // The user's explicit pick for THIS session key is authoritative (11-21 r6):
  // passive session.info / resume reports can carry the gateway default after
  // a runtime eviction or reconnect replay — never overwrite the pick; re-apply
  // it to the backend once per runtime sid instead.
  const up = S.picks[S.active.key];
  if (up && pick && pick !== up) {
    if (S.active._repick !== S.active.sid) {
      S.active._repick = S.active.sid;
      setSelectModel(up, up);
      setModel(up).catch(() => {});
    }
    return;
  }
  S.active.model = m;
  setSelectModel(pick, m);
```

### Edit 4 — openSession restores the remembered pick for the chat being opened
OLD (unique 4-line anchor — do NOT touch the similar blocks in the send/mint
paths; the Edit-3 guard covers those):
```
    S.mySids.add(r.session_id); S.myKeys.add(row.id);
    S.subs.clear(); S.failedSubs = []; renderTray();
    if (r.info?.model) { S.active.model = r.info.model; applySessionInfo(r.info); }
    reportView();
```
NEW:
```
    S.mySids.add(r.session_id); S.myKeys.add(row.id);
    S.subs.clear(); S.failedSubs = []; renderTray();
    if (S.picks[row.id]) S.pickModel = S.picks[row.id];   // this chat's pick survives reconnect/replay; Edit-3 guard re-applies it if resume reports a stale default
    if (r.info?.model) { S.active.model = r.info.model; applySessionInfo(r.info); }
    reportView();
```

## Constraints
- ONLY public/index.html, ONLY these four exact replacements.
- Verify: awk '/^<script>$/{f=1;next} /^<\/script>$/{f=0} f' public/index.html > /tmp/idx-check.js && node --check /tmp/idx-check.js
- Final message MUST print git diff --stat and the node --check result.
