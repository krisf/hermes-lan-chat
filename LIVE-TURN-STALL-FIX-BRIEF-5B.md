# Round 5b — watchdog covers the admitted-but-never-started variant

Gate evidence: a submit can be admitted (status 'streaming') while its
message.start event never arrives (lost frame / dead subscription). The UI
then sticks at hint 'starting…' with S.streaming=false — the round-5
watchdog condition (S.streaming only) never fires for this variant.

## Scope — EXACTLY two edits in public/index.html. Read this brief, then the
## file, then edit. No diagnosis, no probing, no commits, no other changes.

### Edit 1 — broaden the watchdog condition

OLD:
```
setInterval(() => {
  if (S.streaming && S.wsReady && Date.now() - lastActiveEvt > 60000) {
    lastActiveEvt = Date.now();
    rehydrateActive(true);
  }
}, 15000);
```

NEW:
```
setInterval(() => {
  // 'starting…' with no events = admitted turn whose message.start was lost
  // (streaming flag never set) — same stall, different flag state (11-21).
  const awaiting = S.streaming || document.getElementById('turnHint').textContent === 'starting…';
  if (awaiting && S.wsReady && Date.now() - lastActiveEvt > 60000) {
    lastActiveEvt = Date.now();
    rehydrateActive(true);
  }
}, 15000);
```

### Edit 2 — reset the watchdog clock when a send starts (no spurious early fire)

OLD:
```
  $('turnHint').textContent = 'starting…';
  try {
    const res = await submitRehydrating(sendText, (text || sendText).slice(0, 60));
```

NEW:
```
  $('turnHint').textContent = 'starting…';
  lastActiveEvt = Date.now();   // watchdog clock starts at admission, not at the previous turn's last event
  try {
    const res = await submitRehydrating(sendText, (text || sendText).slice(0, 60));
```

## Constraints
- ONLY public/index.html, ONLY these two exact replacements.
- Verify: awk '/^<script>$/{f=1;next} /^<\/script>$/{f=0} f' public/index.html > /tmp/idx-check.js && node --check /tmp/idx-check.js
- Final message MUST print git diff --stat and the node --check result.
