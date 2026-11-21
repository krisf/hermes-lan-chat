# Round 5 — live-turn stall fix (web chat client)

## Defect (one class: live-turn UI state desync)

User report: "sometimes redirecting to live turn will cause a session to stall
out in web gateway but its actually still going, requiring you to reload the
page in the web browser."

Root causes proven by live Playwright repro (scratch/redirectrepro2.out):

1. PERMANENT STALL: on backend WS reconnect, `gateway.ready` calls
   `rehydrateActive()` which returns early when `S.streaming` is true. The old
   socket's live-turn subscription died with it; the new socket never
   re-subscribes, so events never arrive again. UI frozen at "thinking…"
   until page reload.
2. DEAD-LOOKING ATTACH: `session.resume` returns `status:'working'` when a
   turn is in flight (empirically confirmed on the wire). `openSession`
   ignores it — attaching mid-turn shows no hint/stop/caret until the next
   delta happens to arrive. Mid-tool-phase attach looks completely idle.
3. REDIRECT BUBBLE MERGE: after submit status 'redirected', the aborted
   partial gets NO message.complete; the rebuilt answer's deltas append to
   the old counting bubble, and complete's shorter final text is dropped by
   the `text.length >= raw.length` guard. Two responses merge into one bubble.
4. SILENT SWALLOW: submit statuses 'rejected' (wire contract: delivered=false,
   client may re-admit) and any unknown status have no branch — the message
   looks lost and the hint sticks.

## Scope — EXACTLY these five edits, all in public/index.html

Read exactly two files — this brief, then public/index.html — then go
straight to editing. Do not diagnose, probe, run servers, or commit.
Every OLD block below was verified unique against the live tree at brief
time. Apply each as an exact find-and-replace. No other changes.

### Change 1 — openSession: restore running UI after replay when resume says working

OLD:
```
    replayReset(); for (const m of (d.messages || [])) replayMessage(m);
    if (!(d.messages||[]).length) renderEmpty();
    scrollDown();
  } catch (e) {
```

NEW:
```
    replayReset(); for (const m of (d.messages || [])) replayMessage(m);
    if (!(d.messages||[]).length) renderEmpty();
    scrollDown();
    // Attach mid-turn (11-21): resume said 'working' — show the running state
    // (caret bubble + thinking hint + stop) instead of a dead-looking idle
    // pane until the next delta happens to arrive. Later deltas append here;
    // message.complete carries the full text and replaces the placeholder.
    if ((r.status === 'working' || r.status === 'spawning') && gen === S.viewGen) startAssistant();
  } catch (e) {
```

### Change 2 — rehydrateActive: sync live-turn state from the resume response

OLD:
```
    if (r.session_id && r.session_id !== S.active.sid) {
      S.mySids.add(r.session_id);
      S.active.sid = r.session_id;
    }
    return S.active.sid;
```

NEW:
```
    if (r.session_id && r.session_id !== S.active.sid) {
      S.mySids.add(r.session_id);
      S.active.sid = r.session_id;
    }
    // Live-turn state sync (11-21): resume reports status 'working' while a
    // turn is in flight. Restore the running UI on attach; if a FORCED
    // reattach finds the turn finished (a socket blip ate the complete
    // event), replay stored history so the answer isn't lost to a frozen
    // partial bubble.
    if (r.status === 'working' || r.status === 'spawning') {
      if (!S.liveMsg) startAssistant();
    } else if (force && S.streaming) {
      const row = (S.sessAll || []).find(x => x.id === S.active.key)
        || { id: S.active.key, title: S.active.title };
      openSession(row).catch(() => {});
    }
    return S.active.sid;
```

### Change 3 — gateway.ready must FORCE reattach (subscriptions died with the socket)

OLD:
```
    rehydrateActive();   // reconnect after tab-away: runtime may have been evicted (11-15)
```

NEW:
```
    rehydrateActive(true);   // FORCE (11-21): the old socket's live-turn subscription died with it — a streaming turn must reattach too, or its events never arrive again (the reload-to-fix stall)
```

### Change 4 — send(): separate the redirected bubble; handle rejected/unknown statuses

OLD:
```
    if (st === 'steered' || st === 'redirected') {
      $('turnHint').textContent = 'Hermes is thinking…';
      sysNote(st === 'steered' ? '↪ steered into the live turn' : '↪ redirected the live turn');
    } else if (st === 'queued') {
      $('turnHint').textContent = 'queued — runs after this turn';
      sysNote('⏳ queued — runs as soon as this turn finishes');
    }
```

NEW:
```
    if (st === 'steered' || st === 'redirected') {
      $('turnHint').textContent = 'Hermes is thinking…';
      sysNote(st === 'steered' ? '↪ steered into the live turn' : '↪ redirected the live turn');
      if (st === 'redirected' && S.liveMsg) {
        // The interrupted partial is finalized context; the rebuilt answer is
        // a NEW response. Close the old bubble so the rebuilt deltas don't
        // merge into the partial (and complete's shorter final text isn't
        // dropped by the length guard). Steer keeps one bubble — same turn.
        const body = S.liveMsg.node.querySelector('.body');
        const caret = body.querySelector('.caret'); if (caret) caret.remove();
        if (!S.liveMsg.raw) body.innerHTML = '<i style="color:var(--faint)">(interrupted)</i>';
        S.liveMsg.node._raw = S.liveMsg.raw || '';
        S.liveMsg = null;
      }
    } else if (st === 'queued') {
      $('turnHint').textContent = 'queued — runs after this turn';
      sysNote('⏳ queued — runs as soon as this turn finishes');
    } else if (st === 'rejected') {
      // Wire contract: delivered=false → the client may re-admit once.
      $('turnHint').textContent = 'starting…';
      sysNote('↪ not delivered — re-sending after the live turn');
      const rd = { text: sendText, title: (text || sendText).slice(0, 60) };
      setTimeout(async () => {
        if (!S.active?.sid) return;
        try {
          const r2 = await submitRehydrating(rd.text, rd.title);
          if (r2?.status === 'rejected') throw new Error('rejected twice');
        } catch {
          $('input').value = rd.text; autoGrow(); refreshSend();
          $('turnHint').textContent = '';
          sysNote('⚠ still not delivered — press send again');
        }
      }, 1500);
    } else if (st && st !== 'streaming' && st !== 'working' && st !== 'spawning') {
      // Unknown status: never let the message look silently swallowed.
      $('turnHint').textContent = '';
      sysNote('⚠ gateway status "' + st + '" — if no reply follows, send again');
      const inp = $('input');
      if (!inp.value.trim()) { inp.value = text; autoGrow(); refreshSend(); }
    }
```

### Change 5 — stall watchdog (two inserts)

5a. Reset the clock on every active-session event.

OLD:
```
    return;
  }

  if (type === 'message.start') { startAssistant(); }
```

NEW:
```
    return;
  }

  lastActiveEvt = Date.now();   // stall-watchdog clock (11-21): any active-session event proves the subscription is alive
  if (type === 'message.start') { startAssistant(); }
```

5b. Declare the watchdog right after the nfRe constant.

OLD:
```
const nfRe = /session not found|no session found|not_found|unknown session/i;
```

NEW:
```
const nfRe = /session not found|no session found|not_found|unknown session/i;
/* Stall watchdog (11-21): a live turn whose events stop arriving (backend
 * socket blip, missed complete, runtime swap) freezes the UI at "thinking…"
 * forever — rehydrateActive refuses to disturb a streaming turn, so nothing
 * self-heals short of a page reload. Any active-session event resets the
 * clock; 60 s of silence while streaming forces a reattach (idempotent:
 * working → keep the live UI, finished → replay the stored answer). */
let lastActiveEvt = Date.now();
setInterval(() => {
  if (S.streaming && S.wsReady && Date.now() - lastActiveEvt > 60000) {
    lastActiveEvt = Date.now();
    rehydrateActive(true);
  }
}, 15000);
```

## Constraints

- ONLY public/index.html. No server.js, no CSS, no other file.
- No commits, no git add, no deploys, no running servers/browsers.
- Functions referenced (startAssistant, finishStream, openSession, sysNote,
  autoGrow, refreshSend, submitRehydrating, S.sessAll, S.liveMsg, S.viewGen)
  all exist in the current file — do not rename or restructure anything.
- After editing, verify syntax:
  awk '/^<script>$/{f=1;next} /^<\/script>$/{f=0} f' public/index.html > /tmp/idx-check.js && node --check /tmp/idx-check.js
- Final message MUST print: `git diff --stat` output and the node --check
  result. Nothing else is required.
