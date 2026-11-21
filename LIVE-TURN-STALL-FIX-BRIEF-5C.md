# Round 5c — forced reattach must also recover the 'starting…' variant

Round 5b broadened the watchdog to fire when the hint sticks at 'starting…'
(admitted turn whose message.start was lost, S.streaming=false). But
rehydrateActive's recovery branch only replays when S.streaming is true, so
for that variant the forced reattach is a no-op and the hint sticks forever.

## Scope — EXACTLY one edit in public/index.html. Read this brief, then the
## file, then edit. No diagnosis, no probing, no commits, no other changes.

OLD:
```
    } else if (force && S.streaming) {
      const row = (S.sessAll || []).find(x => x.id === S.active.key)
        || { id: S.active.key, title: S.active.title };
      openSession(row).catch(() => {});
    }
```

NEW:
```
    } else if (force && (S.streaming || document.getElementById('turnHint').textContent === 'starting…')) {
      // 'starting…' variant (11-21): admitted turn whose start event was lost;
      // streaming flag never set, but a forced reattach must still replay the
      // stored answer instead of leaving the hint frozen.
      const row = (S.sessAll || []).find(x => x.id === S.active.key)
        || { id: S.active.key, title: S.active.title };
      openSession(row).catch(() => {});
    }
```

## Constraints
- ONLY public/index.html, ONLY this exact replacement.
- Verify: awk '/^<script>$/{f=1;next} /^<\/script>$/{f=0} f' public/index.html > /tmp/idx-check.js && node --check /tmp/idx-check.js
- Final message MUST print git diff --stat and the node --check result.
