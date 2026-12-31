# hermes-lan-chat

A pretty LAN chat UI for the Hermes gateway on this box — run it from any device
on the home network. Sessions live in the same gateway store as the desktop app
and the built-in web dashboard: create new ones here, or open any existing
session and keep chatting; the desktop picks it up on refresh. No conflicts —
`session.resume` with `close_on_disconnect:false` shares a session rather than
grabbing a display lease, so nothing gets pushed out of the desktop app.

## Run

Use the redeploy helper — it rebuilds, preserves credentials from the running
container into `~/.hermes/secrets/hermes-lan-chat.env` (chmod 600), and recreates:

```bash
bash redeploy.sh
```

Manual equivalent (creds via `--env-file`, never inlined):

```bash
docker build -t hermes-lan-chat:latest .
docker run -d --name hermes-lan-chat --restart unless-stopped -p 8898:8898 -p 8899:8899 \
  --env-file ~/.hermes/secrets/hermes-lan-chat.env \
  -e BACKEND=http://100.120.40.115:9119 \
  -e HTTPS_CERT=/certs/cert.pem -e HTTPS_KEY=/certs/key.pem \
  -e STT_URL=http://172.17.0.1:8321/transcribe \
  -e MIC_URL=https://192.168.0.8:8899 \
  -v /home/ubuntu/projects/hermes-lan-chat/certs:/certs:ro \
  hermes-lan-chat:latest
```

> **LAN front gate (2026-10-17):** browsers must pass basic-auth (`CHAT_USER`/`CHAT_PASS`)
> before any page/API/WS access — without these env vars the gate is DISABLED and the
> proxy is an open agent-drive on the LAN. `LAN_USER/LAN_PASS` are the proxy→backend
> dashboard creds, NOT the client gate. Always pass both pairs via `--env-file` on rebuild.

Open `http://192.168.0.8:8898` from any LAN device.

## Voice (two-way, CPU-only, all local)

Speak to Hermes (whisper) and hear spoken replies (Qwen3-TTS). Nothing leaves the box.

- **Use for voice:** `https://ubuntu-ms-7e56.tailf4a34e.ts.net:8899` (tailnet) or
  `https://192.168.0.8:8899` (LAN). The browser blocks `getUserMedia` on plain
  http, so the mic needs this HTTPS listener (self-signed cert in `certs/`,
  SANs: both IPs + ts.net FQDN — accept the warning once). Plain `:8898`
  still works for everything except the mic, and pressing 🎙 there shows the
  HTTPS hint instead of silently dying.
- **:8899 scheme-sniffing (2026-10-19):** Chrome auto-prefixes a typed
  `100.120.40.115:8899` with `http://`; the old TLS server dropped such
  connections silently (= the phone's `ERR_EMPTY_RESPONSE` dead page). The
  public port now runs a `net.Server` front that 301s plaintext HTTP to the
  same path on https and pipes TLS records to an internal loopback
  `https.Server`. Gotcha: modern Node terminates TLS at the listen handle
  (libuv secure listener), so `tls.Server#addConnection` /
  `emit('connection', rawSocket)` on an `https.Server` are dead ends — pipe
  bytes instead. Side effect: `[audio-bridge]` log lines for TLS legs show
  `from 127.0.0.1` (pipe hop); info-only, nothing gates on source IP.
- **STT:** `stt_sidecar.py` — faster-whisper `small.en` (int8, CPU; was `small`
  until the 2026-10-25 latency pass — English-only decoder is ~0.37 s/turn faster
  with no accuracy loss on this user's audio), systemd user
  unit `hermes-stt.service` on `172.17.0.1:8321` (docker bridge only, not
  LAN-routable). The proxy routes `/api/audio/transcribe` here when `STT_URL`
  is set. Measured 2026-10-25: 0.48 s (2 s clip) / 0.58 s (8.5 s) / 0.64 s (10 s).
  Both voice units run `MemorySwapMax=0` — the models used to page out after idle
  (TTS first request 1.15 s cold vs 0.15 s resident).
  *Why not gateway STT:* serve-ts's cached `faster_whisper` was built against
  av 19 which dropped the `metadata_errors` kwarg (500s); the venv is patched
  (`av<19` + `audio.py` guard) so the bundled path also works from any process
  started after serve-ts's next natural restart. serve-ts itself must NOT be
  restarted casually — live agent sessions run inside it.
  **INCIDENT 2026-11-14 — voice died silently for 11 days, two independent
  causes:** (1) `hermes-stt.service` ExecStart pointed at a **Hermes-managed uv
  env** (`installs/5f0a1ff4045d044e/environments/d34238d0…/venv`). A Hermes
  update on 11-03 garbage-collected that env → `status=203/EXEC` crash loop
  (90,000+ restarts, invisible unless you look), and the `small.en` weights were
  gone from the HF cache too. Now pinned to a **project-local venv**,
  `projects/hermes-lan-chat/.venv-stt` (faster-whisper 1.2.1 + `av<19`, Python
  3.13) that no Hermes install touches — never point a voice unit at
  `installs/<hash>/environments/*` again. (2) The container had been recreated
  by hand that morning **without `-p 8899:8899` and without the
  `-v …/certs:/certs:ro` mount**, so the HTTPS/mic origin never came up (the
  app logs no error — it just doesn't print the `HTTPS listening` line).
  Recreate only via `redeploy.sh`, which carries both flags.
  Post-mortem checks: `systemctl --user show -p NRestarts hermes-stt.service`
  (a big number = crash loop), `curl 172.17.0.1:8321/health`, and
  `/api/health` → `secure_origin` / `stt` fields. Gateway-DIRECT STT
  (`:9119/api/audio/transcribe`, used by hermes-relay-style clients) is still
  down: the live serve env has no `faster_whisper` at all since the 11-03
  update, so it needs the package reinstalled into the live env **plus** a
  serve-ts restart (user-run — sessions live inside it). The proxy path is
  unaffected: it routes to the sidecar.
- **TTS:** gateway TTS provider `qwen3` — Qwen3-TTS 0.6B CustomVoice (voice
  `serena`) on CPU via the resident `hermes-tts-qwen3.service` daemon
  (qwentts.cpp, 127.0.0.1:8234); plugin `qwen3-tts` streams 24 kHz PCM.
  First audio ~0.4 s after the first token (measured). Piper retired 2026-10-19.
- **Reasoning during calls (updated 2026-10-25):** 📞 call mode pins the session's
  reasoning to **`none` — thinking disabled** for the duration of the call, via the
  `⚡/🧠` button in the call controls (`config.set {session_id, key:'reasoning'}`;
  session-scoped — global `agent.reasoning_effort` stays xhigh). Hang-up restores the
  pre-call effort. Measured on :8180 with a warm prompt: `none` = 0 reasoning tokens,
  first content token at **60–80 ms**; `low` = 13–22 reasoning tokens and **0.52 / 0.95 /
  3.43 s** to first content across three reps (this variance was the lag you felt);
  `xhigh` (pre-10-22) burned a full 4096-token budget (25.7 s turns). Tap 🧠 mid-call
  when a turn needs real tool chains / maths. Regression: `node test/reasoning-call.js`
  (asserts none→low→none, session scope, no global bleed, config.yaml byte-unchanged,
  restore). If the pre-call effort read fails, the session keeps the pin until `/new`.
- **UI — 📞 Call mode (mobile-first, one tap):** full-screen call layer with a
  pulsing state ring — warm → listen → think → speak. Tap 📞, talk, it
  transcribes (browser VAD ends the utterance at **0.6 s** of silence as of
  2026-10-25; was 0.85 s), submits
  the text as a normal prompt, then **streams the agent's reply into
  `/api/audio/speak-stream`** — sentences are cut server-side and streamed as
  PCM while the
  model is still generating, so first audio lands mid-reply. **Barge-in:**
  talking while it speaks stops playback, captures the interrupting utterance,
  and sends it as the next prompt; LISTEN re-arms automatically after every
  spoken reply (or TTS failure — the loop never wedges). 🔇 mutes output,
  hang-up ends the call and leaves the text transcript in the chat.
- **UI — legacy:** 🎙 dictation pill (auto-send) + header 🔊 auto-speak toggle
  still work for quick desktop use; call mode supersedes the old hands-free
  pill on mobile.
- **One-time device setup:** open `/mic-setup` on the HTTPS listener, download
  the self-signed cert (`/cert.pem`), trust it (iOS: Settings → General →
  About → Trust Certificates; Android/Chrome: accept the warning once), then
  use `https://192.168.0.8:8899` (LAN) or the ts.net FQDN (tailnet). Pressing
  📞/🎙 on plain http shows the HTTPS hint instead of silently dying.
- **Tests:** `node test/voice-e2e.js` (proxy↔backend voice legs),
  `node test/call-loop.js` (chat WS → speak-stream round-trip, re-transcribed
  for verification), `node test/chrome-call-smoke.js` (headless-Chrome:
  secure-context guard, call boot, streaming playback, barge-in, teardown).

### Call latency budget — measured 2026-10-25 (per turn, warm, one card, :8180 live)

| stage | measured | note |
|---|---|---|
| trailing-silence wait (client VAD `CT.stopMs`) | 600 ms | was 850; still the biggest *tunable* constant |
| whisper STT (2 s / 8.5 s utterance) | 480 / 580 ms | `small.en`; `small` was 790/930, `base` 300/380 (accuracy loss), `turbo` 3400 (CPU-hostile) |
| upload + base64 to sidecar | ~20 ms | LAN/localhost, 32 kB per audio-second |
| gateway → :8180 TTFT (prefix-cache warm) | 60–90 ms | prompt ~84 k chars; cold prefill = 2.6 k tok/s ⇒ a *new* session's first turn pays ~8 s |
| reasoning before the first spoken word | **0** (default) / 520–3400 at `low` | calls pin `none` since 2026-10-25; `low` = 13–22 reasoning tokens (what made calls feel laggy); 🧠 re-enables per call |
| first sentence cut (chunker `min_len`) | ~310 ms | 20 chars ≈ 20 tok @ 64 tok/s decode |
| TTS first PCM | 150–230 ms | resident; 1150 ms if the daemon had paged out (fixed: `MemorySwapMax=0`) |
| playback start | ~30 ms | 30 ms schedule offset; context is `latencyHint:'interactive'` since 2026-10-25 |

⇒ typical **≈1.7 s** silence-to-voice in fast mode (was ~2.9 s before this pass, and
~2.4 s after the daemon fixes alone); worst case ≈2.2 s + reasoning whenever 🧠 is on.
Floor already reached: engine TTFT, TTS TTFB, decode rate (64 tok/s) and proxy hops are
all ≤ 0.3 s — no headroom left there.

Shipped 2026-10-25 (container rebuilt, `voice-e2e` / `call-loop` / `chrome-call-smoke` /
`reasoning-call` all green afterwards):
1. **Call-mode reasoning pinned to `none`** (was `low`), with a `⚡/🧠` toggle in the
   call controls: −0.5…−3.3 s per turn; near-floor when off.
2. `CT.stopMs` 850 → 600 (−250 ms), `CT.coolMs` 550 → 250, warm-up `ignoreUntil`
   900 → 500 and call-start 600 → 400 (−650 ms of take-a-turn dead air).
3. `AudioContext({latencyHint:'interactive'})` (−20…40 ms). The context rate stays
   device-native on purpose: the mic worklet captures at `ctx.sampleRate` and a 24 kHz
   context would downgrade capture 1.5:1 for no playback win (`createBuffer` at 24 kHz
   already resamples in the browser).

Still open:
4. **First turn of a *fresh* session costs ~7.7 s** before the first spoken word —
   `agent.log` for a new web session: `in=36332 … cache=2048/36332 (6%) latency=7.7s`
   vs `in=114540 … cache=108544 (95%)` on a warm one. Nothing to do with voice: it is
   the 36 k-token system prompt paying cold prefill. Workaround = start calls in an
   existing chat (don't tap + New); fixing it means making the prompt head stable
   across sessions (core change, needs a serve restart — user-gated).
5. Structural: speculative submit — fire STT 300 ms into the endpoint window and abort
   if speech resumes (−550 ms typical); or streaming whisper (LocalAgreement) to
   overlap transcription with speech (−400…600 ms, real work).


## How it works

The browser talks only to this proxy; the proxy holds the dashboard
credentials. Two reasons it must exist:

1. `hermes serve` has DNS-rebinding protection — it 403s requests whose `Host`
   header isn't its own bind address. A LAN browser can't set that header, the
   proxy can (Node's `server.setHeader('host', …)`).
2. Credentials + cookies stay server-side instead of in every device's browser.

### Auth chain (verified live)
1. `POST /auth/password-login` `{provider:"basic", username, password}` →
   sets cookie `hermes_session_at` (and `_c` CSRF token).
2. `GET /api/auth/ws-ticket` → one-time ticket for the WS upgrade
   (`/api/ws?token=<ticket>`, single-use; on WS reconnect the proxy re-mints it
   via `POST /api/auth/ws-ticket` with the session cookie).
3. REST uses the cookie; the WS carries the ticket. All forwarded with
   `X-Client-Kind: web` so the gateway doesn't treat it as another desktop.

### Chat protocol
The proxy pipes browser `WS /ws` ↔ backend `WS /api/ws` raw (JSON-RPC 2.0 +
event frames), so the UI speaks the gateway natively:
- `session.create {source:'web', close_on_disconnect:false}` — new session
- `session.resume {session_id, defer_history:true, close_on_disconnect:false}`
  — co-open an existing one (works even while the desktop has it open)
- `prompt.submit {session_id, text}` — send; deltas stream via
  `message.start/delta/complete`, tools via `tool.start/complete`,
  auto-title via `session.title` (keyed by the **stored** session id)
- `session.interrupt {session_id}` — stop button

History/rename/pin/delete use REST through the proxy:
`GET /api/session-messages`, `PATCH/DELETE /api/session`, search via
`/api/search`, status via `/api/model` + `/api/sessions`.

## Notes

### Idle-runtime rehydration — "session not found" after tab-away (11-15 fix)
The gateway can drop a session's RUNTIME while a tab is away (idle eviction /
gateway restart); the STORED key survives and `session.resume` re-creates the
runtime (what every openSession does). Before the fix, returning to a
long-lived tab and sending surfaced "Session not found" because nothing
re-hydrated. Now: `rehydrateActive(force)` resumes the active key silently
(defer_history + omit_messages + close_on_disconnect:false), updates
S.active.sid/S.mySids when the runtime id changed, and is viewGen-guarded.
Called from (a) `resumeRefresh()` when the WS survived the tab-away, (b) the
`gateway.ready` handler on every reconnect, (c) `submitRehydrating()` — the
send wrapper that retries ONCE after rehydrating when prompt.submit fails
with /session not found|not_found|unknown session/i. The streaming guard
(`S.streaming && !force` → skip) never disturbs a live turn on the passive
paths; the send path AND `gateway.ready` reconnect force (a not-found submit
proves the runtime is gone; a reconnect proves the live-turn subscription died
with the old socket — see the 11-21 stall fix below). Gate
(Playwright): establish a probe session, wait `!S.streaming`, fake
S.active.sid, call resumeRefresh() → sid restored; fake again and send →
reply arrives via auto-recovery; zero "not found" sys bubbles.

### Model picker reverting after selection (11-21 fix, rounds 6/6b/6c)

Symptom: pick a model on an existing chat; the picker sometimes snaps back to
Maple (the gateway default) and the NEXT SEND RUNS THE WRONG MODEL; re-picking
"sticks" only until the next passive event.

Root causes (three, all proven with in-page call traces — scratch/traceprobe.out):
1. `applySessionInfo` unconditionally overwrote `S.pickModel` + the picker from
   any passive `session.info` / resume report. After a runtime eviction or the
   stall-fix's forced reattach on reconnect, those reports carry the gateway
   default — the DB row's model column only updates when a turn RUNS, so a
   recreated runtime legitimately reports a model different from the pick.
2. Deferred `config.set` race: the gateway emits `session.info` confirming the
   NEW model before the config.set response is processed. With the pick
   recorded only on response, the round-6 authority guard mistook the
   confirmation for a stale report and re-applied the OLD pick — whose response
   then re-recorded the old intent (picks swapped between chats on reopen).
3. The fresh-mint remint guard re-applied a stale `S.pickModel` (carried from
   the previous chat) over the user's new pre-send pick, clobbering the
   recorded intent; the stale-response drop then discarded the new pick.

Fix doctrine — the user's explicit pick per session KEY is authoritative:
- `S.picks[key]` is recorded SYNCHRONOUSLY at `setModel` entry, before any
  await — intent exists before confirmation events can race it.
- `applySessionInfo`: a passive report contradicting the recorded pick →
  re-apply the pick via config.set once per runtime sid (`_repick`), never
  overwrite; a matching report (or no recorded pick) → normal adopt path.
- `setModel` response: dropped if a newer pick superseded it
  (`S.picks[key] !== pick`); repaints the picker only if the user is still
  viewing the session the response belongs to.
- Every guard (freshSid remint, send-time `want`) reads `S.picks[key]` FIRST;
  `S.pickModel` is only the fallback when no intent is recorded.
- `openSession` restores `S.pickModel` from `S.picks[row.id]` before applying
  resume info — per-chat memory survives reconnect/replay and chat switches.

Gate (scratch/pickgate.py, 14/14 green): pick sticks; injected default
session.info + patched-resume reopen never snap back and never push the stale
default to the backend; a send after snapback attempts RUNS the picked model
(DB model-column truth: z-ai/glm-5.3-flash); per-key picks restore across chat
switches in both directions; fresh-mint pre-send pick holds the picker AND
runs (DB: deepseek-v4.1-flash-1017); zero page errors; probes cleaned. The
original symptom repro (scratch/pickrepro.py) is green post-fix, and the
18-check live-turn stall gate was re-run green — the two fixes coexist.
Briefs: MODEL-PICK-SNAPBACK-FIX-BRIEF{,-6B,-6C}.md (DSH rounds 6/6b/6c).

### Condensed session list + date-ordered search (11-21, round 7)

User order: "the session list should be condensed and only contain the title
of the session. search should be ordered by date."

- BOTH renderers (renderSessions, renderSearch) now emit title-only rows:
  the `.t` div stays (pin marker inside it), the `.p` preview and `.m` meta
  divs (timeAgo / msg count / source / here / branch badges) are gone. The
  async branch-title upgrades that wrote into `.p`/`.m` were removed with
  them (they would null-throw); parentTitleOf/branchParentOf definitions
  stay for other callers.
- Search sorts a COPY of the results by rowTs() descending (newest first)
  before the dedupe loop — S.searchRes is never mutated, so the sticky-search
  repaint path keeps working.
- ORDER in the main list is untouched: server groupBranches() still hoists
  pinned groups and keeps branch children adjacent to parents; `.child`
  indent class, day headers, and the mobile 48px tap targets all stay.
- CSS needed no changes (.srow .t already ellipsizes).

Gate (scratch/listgate.py, 12/12 green): 100 rows all single-`.t`; DOM sid
sequence === S.sessions sequence with .child ↔ _grouped parity; pinned +
21 day headers present; search 'model' timestamps strictly descending;
search rows title-only; background renderSessions() does not stomp results;
clicking a search row opens that chat; clearing q restores the list; mobile
390px no overflow + tap height OK; zero page errors. No probe sessions
created (click test opened an existing chat read-only).
Brief: SESSION-LIST-CONDENSE-BRIEF.md (DSH round 7, +8/−34).

### Live-turn stall on redirect / reconnect (11-21 fix)
User report: sending into a busy session ("redirected to live turn") sometimes
left the chat frozen at "thinking…" while the backend kept working — only a
page reload healed it. Three client-side desyncs, proven with a raw-WS-frame
Playwright trace (`scratch/redirectgate.py`, 18 checks):
1. **Reconnect never re-attached.** `gateway.ready` called `rehydrateActive()`
   which early-returns while `S.streaming`; the old socket's live-turn
   subscription died with it, so no events ever arrived again. Now
   `gateway.ready` forces (`rehydrateActive(true)`): resume answers
   `status:'working'` mid-turn → placeholder restored; if the turn finished
   while detached, the forced branch replays stored history via openSession.
2. **Mid-turn attach looked idle.** `session.resume` returns `status:'working'`
   while a turn runs, but openSession ignored it. Now it calls
   `startAssistant()` (running hint + stop + caret) so deltas/tool events paint
   on arrival.
3. **Redirect merged bubbles.** An aborted partial gets NO `message.complete`,
   so the rebuilt answer's deltas appended onto the old counting bubble. On
   `redirected`/`queued` submit status the partial is finalized in place
   (renderMarkdown + hljs) and cleared, so `message.start` mints a fresh bubble.

Plus a **stall watchdog**: every 15s, if awaiting a turn (`S.streaming` OR the
hint stuck at `starting…` — the admitted-but-start-event-lost variant) with no
active event for 60s, force `rehydrateActive(true)`. The event clock only
advances for events that pass the isActive gate; `send()` resets it so a fresh
turn is never mistaken for a stall. The forced-replay branch covers BOTH
`S.streaming` and the `starting…` hint.

Gate (ALL GREEN 11-21): G1 redirect → separate bubbles, partial kept, idle at
end; G2 attach mid-tool-turn → running UI + answer renders + idle; G3 drop ALL
event frames 75s mid-stream → watchdog resume RPC captured, answer replayed,
idle; G3b drop BEFORE send (start event lost) → `starting…` recovers via forced
replay, hint cleared; G4 normal turn + mobile ≤392; zero pageerrors; probe
sessions deleted. Gate pitfall: `message.complete` routinely lands ~2s after
the last delta — idle assertions must poll `!S.streaming`, never sleep a fixed
interval after the body fills.

### Search results survive background refreshes (11-15 regression fix)
`renderSearch` paints into `#sesslist`, but MANY paths repaint that box via
`renderSessions()` (sessions.changed, `sessionsDirty()` debounced 1.2s from
ANY stream event, the 25s backstop interval, rename/pin/delete resyncs) —
after the search moved from client-side filtering to `/api/search`, those
repaints stomped results back to the unfiltered list ~1s after typing.
Rules: `renderSessions()` returns early while `#q` has text (re-painting
`S.searchRes` instead); the input handler stores `S.searchRes`; the archived
toggle clears the search box (toggling archives exits search — otherwise the
suppressed render makes the toggle look dead). Gate (Playwright): search,
then force `loadSessions()`, `sessionsDirty()` (wait >1.2s), and a raw
`renderSessions()` — row count must stay == `S.searchRes.length` through all
three; clearing `#q` must restore the full list.

### Model picker persistence (11-15 fix)
`S.pickModel` = the user's remembered model pick. It survives every session
state: selected with NO session yet (picker before first send), a `+ new
session` click, and the lazy session mint inside `send()`. The 11-15 bug:
`session.create` returns the gateway DEFAULT model, and `applySessionInfo`
applied it before the send-time guard — snapping the picker back to Maple and
running Maple no matter what was picked; the guard itself also hardcoded the
old two-model world. Rules now:
- `session.create` in `send()` must NOT `applySessionInfo` (default ≠ intent);
  `newSession()` re-applies `S.pickModel` after the meta line so the caption
  shows the model the session REALLY runs.
- Send guard = four-model allow-list off `S.pickModel` first, select value
  second, local fallback last.
- `S.freshSid` marks a session minted by THIS client until its first
  `prompt.submit`; a `session.info` carrying the default model while fresh is
  stale — `applySessionInfo` keeps the pick and re-applies it ONCE.
- `applySessionInfo` adopting a session's model also updates `S.pickModel`
  (opening an old Maple session makes Maple the remembered pick again).
Gate: Playwright — pick qwen4 in the blank view, Enter, assert select still
`qwen4-max-preview` AND the DB row `model=qwen4-max-preview`; then +new,
assert picker carries the pick. DB truth beats the UI (both were wrong before).

### Mobile "scrolls past the app" fix (11-15)
Installed-app symptom: the page scrolls/pans way past the intended view.
Root cause was NOT vh/dvh — the TOPBAR is a `flex-wrap:nowrap` row of 8+
inflexible controls (menu, model select, 💭 🔊 🔔 ✎📌 🗑 shown on session
open) whose combined min width (~670px) exceeded the phone viewport; on
mobile WebKit that widens the LAYOUT VIEWPORT itself (`innerWidth` reported
668 on a 390px phone) and the browser lets you pan into the void, zooming
everything out. Diagnosis recipe: compare `documentElement.scrollWidth` vs
`innerWidth` vs viewport, then bisect by hiding subtrees (`display:none` →
re-read scrollWidth) — the widest-element scan finds nothing because flex
overflow is the SUM, not one element. Fixes: topbar `flex-wrap:wrap` +
compact padding on mobile, model select capped via container
`.modelpick{max-width}` + `select{max-width:100%}` (a stale `max-width:190px`
ON the select beat the 100% and bled over the neighbouring button),
text-on-buttons (`✎ rename`, `📌 pinned`) wrap their label in
`<span class="btxt">` which is `display:none` on mobile, and
`html{overflow-x:clip}` as the belt so no future pane can widen the viewport.
Gate: Playwright mobile context must show `scrollWidth == innerWidth == 390`
and window `scrollHeight == clientHeight`; capped inner scrollers
(`.tool .out`, `.think .tk` at 260/280px) scrolling is by design.

### PWA (iOS/Android install) + web push (11-15, mirrors the tapo-viewer PWA)
Installable app experience, no stores/APK — same pattern as tapo-viewer's
`PLAN-pwa-20261115`:
- **Installable origin is `https://chat.krisforbes.ca`** (Caddy TLS via DNS-01,
  record now **orange-proxied through Cloudflare** — see Edge chain below).
  Plain LAN/tailnet HTTP stays fully functional but installs/push need a
  secure origin (Chromium/Safari rule), so phones should use the domain.
- `public/manifest.webmanifest` + icons (`icon-192/512`, dedicated
  `icon-maskable-512.png` with safe-zone padding, `apple-touch-icon`),
  standalone display, `/?call=1` shortcut. `public/sw.js` v2: shell precache,
  navigations network-first with offline fallback page, **NEVER intercepts
  /api, /ws, /gate** — all live traffic network-direct.
- Install UX: Android 📲 button appears on `beforeinstallprompt` and calls
  `prompt()`; iOS gets a dismissible "Share → Add to Home Screen" banner
  (`localStorage hc_ios_dismiss`); both hidden in standalone mode. CSS
  `[hidden]{display:none!important}` — an inline `display:flex` overriding the
  `hidden` attribute made the banner immortal (found by the browser gate).
- **Web push "reply ready"**: `web-push` npm + VAPID keys from
  `~/.hermes/secrets/hermes-chat-vapid.env` (env `VAPID_PUBLIC_KEY/PRIVATE/SUBJECT`;
  keys NEVER in repo/bundles). Subscriptions persist in `/data` (bind mount
  `~/.hermes/lan-chat-data`, survives redeploys; 404/410 auto-prune).
  Trigger: the WS bridge sniffs `prompt.submit` (marks a pending turn) and
  `message.complete` (closes it); push fires ONLY if no open web client is
  viewing that session (`hc.view` control frames carry `{session_id, visible}`,
  consumed by the proxy, never forwarded to the backend) — desktop-driven
  chats never push, and a visible phone watching the chat doesn't ping itself.
  Phone died mid-turn → 20s poller closes the pending via `/api/sessions/<id>`
  quiet-period (40s+ since start, 25s no activity), TTL 45min, 45s/session cooldown.
  Click → `/?session=<id>` deep link (client waits for the list, `openSession`).
- 🔔 topbar button: status/enable/disable/test per device; iOS non-standalone
  gets the add-to-homescreen hint instead (iOS push requires installed app).
- E2E gate script pattern: Playwright with `--host-resolver-rules=MAP
  chat.krisforbes.ca <edge-ip>`; headless Chromium has NO push service —
  inject a fake subscription via `/api/push/subscribe` and assert the server
  decision line `[push] "💬 Hermes reply ready" → ...` in docker logs.

### Edge chain + real client IP (11-15)
`chat.krisforbes.ca` → **Cloudflare (orange)** → home WAN → UDR7 L7 forwarder
→ **CaddyV2 (Unraid :2443)** → this app :8898. The UDR7 forwarder DESTROYS
`X-Forwarded-For` (stamps itself `192.168.0.1`) and grey-cloud hostnames
therefore NEVER deliver the real client IP to any app behind it. Cloudflare
fixes this: its `CF-Connecting-IP` header survives the hop and carries the
true visitor IP (verified: `[xff] cf=<real> xff=<CF egress> real=<CF egress>`).
The app (`TRUST_XFF=1`) resolves the client as `CF-Connecting-IP` >
leftmost `X-Forwarded-For` > `X-Real-IP`, only when the socket peer is
private (our proxy chain). Geo-fence + brute-force buckets key on that IP,
so the Canada-only fence and per-IP lockouts are REAL on the public origin.
Honest caveat: a client that bypasses CF (direct-to-WAN) could forge
`CF-Connecting-IP`; it would still face the login gate + lockout. `DEBUG_XFF=1`
env logs one header-trace line per proxied request for diagnosis.
```
curl -H 'CF-Connecting-IP: 8.8.8.8' http://127.0.0.1:8898/   # → 403 (geo)
```

### Geo-fence: Canadian IPs only (11-14, user order)
Every request (HTTP + WS upgrade) is checked BEFORE the credential gate:
- **Allowed unconditionally:** private/mesh space — RFC1918, loopback, link-local,
  CGNAT `100.64.0.0/10` (that range IS the tailnet), IPv6 ULA/link-local. LAN and
  tailnet clients carry no geo signal, so the fence never touches them.
- **Everything else (public internet):** must fall inside Canada's allocation
  (ipdeny.com zone, ~4.8k merged v4 + ~1.1k v6 ranges, baked into the image at
  build, re-fetched weekly into `data/` and hot-reloaded). Non-CA → `403 — this
  service is available from Canadian IP addresses only`, logged `[geo] blocked`.
- A valid `hc_gate` cookie does NOT exempt a foreign IP; the check is first.
- **Fail-closed:** if the zone files are unreadable, public IPs are denied
  (private still passes). `GEO_ALLOW_ONLY=''` disables the fence.
- Testing hook: `GEO_TEST_IP=<ip>` forces the considered IP — use a throwaway
  container (`-p 127.0.0.1:18899:8898 -e GEO_TEST_IP=8.8.8.8` → expect 403 on
  everything, even valid Basic; pick a CA line from `data/ca4.zone` → expect the
  normal login flow). Never set `GEO_TEST_IP` on prod.
- Caveat: GeoIP blocks are RIR-level; a VPN exits inside a CA-allocated block
  will pass. This is a country fence, not a VPN fence.

### Login brute-force defense (11-14)
Attempts are tracked per TRUE client IP (`req.socket.remoteAddress`; verified
Docker DNAT preserves LAN/tailnet source IPs, so buckets are per-client):
- **5 bad credential attempts in 15 min → lockout**; lockout is 15 min and
  doubles per repeat strike up to 6 h. While locked, that IP gets `429` +
  `Retry-After` on EVERY unauthenticated surface (login form, pages, APIs,
  HTTP Basic, WS upgrade) — even with the correct password until it expires.
- **Global breaker:** 40 failures across all IPs in 5 min freezes all NEW
  authentications for 60 s (distributed guessing).
- A valid `hc_gate` cookie is NEVER affected — lockout only gates new
  credential attempts, so a locked-out attacker can't evict signed-in users.
- A successful login clears that IP's counter. Wrong Basic-auth attempts
  count too (scanners with junk Authorization headers lock themselves fast).
- Audit trail in `docker logs hermes-lan-chat`: `[gate] bad login|basic-auth
  from <ip> (n/5)`, `[gate] LOCKED <ip> …`, `[gate] login OK from <ip>`.
Testing recipe (keeps prod buckets clean): run a throwaway container
`-e CHAT_USER=… -e CHAT_PASS=…` on `127.0.0.1:18898` and attack THAT — note
loopback-dialed ports show source `172.17.0.1` (userland proxy), while
`0.0.0.0`-published ports keep real source IPs.

### Session delete (hardened 11-15 — the "deleted but still shows in the list" ghost)
Reported symptom: delete returns success (UI clears the chat) but the row keeps
showing until a HARD refresh. Server-side was verified CLEAN (tombstone in
`state_meta` `gateway.retired_session.v1.*`, row gone from `GET /api/sessions`):
the ghost lived purely in the browser list cache. Three client guards landed:
1. **`loadSessions`/`loadMoreSessions` carry a request token (`_sessReq`)** —
   a list response that STARTED before the delete (25s backstop mid-flight) may
   no longer overwrite the list; previously its late arrival re-added the dead
   row, and the `S.sessLoading` guard silently dropped the delete's own refresh.
2. **`btnDel` checks `res.ok`** — the old code ran `.then()` unconditionally: a
   `409 session_busy` (chat still live on another socket/phone tab) looked like
   success, cleared the view, and the list reload put the row right back.
   Now: failure = ⚠ bubble naming the reason, list resynced with `loadSessions(true)`.
3. **Optimistic purge on success** — the row is spliced out of `S.sessAll` +
   `S.myKeys` before any fetch lands, then `loadSessions(true)` re-syncs.
   Delete now also fires `rpc session.close` on our runtime copy FIRST, so
   deleting the chat you are sitting in doesn't 409 on your own lease.
**Upstream API trap (verified 11-15, report: `UPSTREAM-delete-noop-runtime-id.md`):**
`DELETE /api/sessions/<RUNTIME-session-id>` (the 8-hex `session_id` that
`session.create` returns) hits the idempotent "already absent" shim and answers
**200 `{"ok":true,"already_absent":true}` while deleting NOTHING** — only the
`stored_session_id` row ever gets deleted. NEVER delete by runtime id; the
client uses `key = r.stored_session_id` everywhere (btnRename/btnPin/btnDel).

### Archived chats (why sessions "disappear") + 🗄 toggle
A chat can leave the list WITHOUT deletion: `archived=1` (soft-hide). Sources:
the official desktop app's Archive action (deliberate; `auto_archived=0`), CLI
`hermes sessions archive`, or the backend auto-archiver (off by default here).
The list endpoint excludes archived by default — 2026-11-14: nine web chats
from the last 4 days vanished this way (user saw "none of today's sessions").
Restore via the production writer, never raw SQL:
`with SessionDB() as db: db.set_session_archived(sid, False, notify=False)`
(no CLI unarchive flag exists). The UI now has a **🗄 archived** toggle under
search: pages `archived=only` through the same infinite scroll, badge shows
the count. Server-side honesty guards in the `GET /api/sessions` branch: the
backend force-injects PINNED active chats into `archived=only` results (rows
carry `archived:false`) — dropped there; and runtime-log mirrors are keyed off
the `local-<sha>` **id** (their `source` copies the original row, e.g. `gui`,
so source-only checks miss archived mirrors).

### Sidebar pagination (infinite scroll)
The backend list endpoint (`/api/sessions`) caps pages at 100 **and** (since
the 11-x backend update) merges unstable `local-*` runtime-mirror rows onto
every page, ignores/expands `limit`, and shuffles `order=recent` windows while
sessions are live — naive offset paging duplicates and drops rows. The proxy
branch for `GET /api/sessions` therefore: forces `order=created` (stable;
`filterList` restores pinned-first + recency display order), advances the
backend offset by the REQUESTED page size (100, not returned length — pages
arrive inflated by merged locals), dedupes by id across pages, stops when a
page yields zero new ids, and only then applies the visibility filters and
slices by the CLIENT offset (so filtering can never leave a page short).
Response carries `{total, has_more}`. Clients page at `limit=100`:
`loadMoreSessions()` fires from a `#sesslist` scroll sentinel (~260px from
bottom), appends with id-dedupe, and stops on `has_more:false`; the 25s
backstop refresh re-fetches `max(100, loaded)` so scrolled depth survives
refreshes. Scroll sentinel is suppressed while search results are displayed.

#### What `local-<sha>` rows really are (fixed 11-14 — an earlier "hide all local-" rule ate real chats)
`local-*` ids cover THREE populations; `source` is irrelevant to the
distinction (it copies the originating client: 'local', 'gui'…):
1. **True runtime mirrors** of a stored session — marked by
   `parent_session_id` pointing at the stored row (title gets a ` #N` suffix).
   Hidden (not resumable, duplicate).
2. **Empty shells** — 0 messages, abandoned runtime handles. Hidden (noise).
3. **Canonical `local`-platform chats** — real titled, resumable sessions
   started from agent panes/CLI (90 in a typical 2-week window: e.g.
   "Qwen promo for Hermes usage", "Prune plex library…"). **Must be listed.**
   An over-broad hide rule silently deleted these from the UI on 11-14 — the
   user noticed a missing chat; never widen this filter again.
`isRuntimeRow` therefore hides a `local-` row only when it has
`parent_session_id` OR `message_count === 0`. Cron rows (`source/created_source
=== 'cron'`, incl. ~1000/2wk cron `local-*` rows) are hidden by `isCronRow`.

### Code syntax highlighting
highlight.js v11 (`@highlightjs/cdn-assets` npm dep — the plain `highlight.js`
npm package ships NO prebuilt browser files in v11). The proxy vendors
`/vendor/highlight.min.js` + `/vendor/hljs.css` (github-dark theme,
`max-age=86400`); the client highlights **inside `mdToHtml` at string level**
(extract `<pre><code class="language-x">`, textarea-unescape, `hljs.highlight`
with `ignoreIllegals`, re-embed with `class="hljs …"`) — same trick as the copy
buttons, so live streaming, mid-stream partial fences, and history replay all
get identical markup. Unknown fence language → `highlightAuto` only under 5 KB;
blocks > 60 KB stay plain (streaming cost). CSS override
`.codewrap .hljs{background:transparent}` keeps the app's own pre chrome — the
theme only supplies token colors. Copy buttons unaffected (they read
`innerText`, spans are transparent to it).

### Attachments (📎 / paste / drag-drop)
By kind: images → `image.attach_bytes` (≤20 MB client / 25 MB gateway; queued,
auto-consumed by the next `prompt.submit`); PDFs → `pdf.attach` (≤45 MB; the
gateway renders pages into the same image queue); everything else →
`file.attach` (`data_url` base64 → staged into the session workspace; the
returned `@file:` **ref must be appended to the prompt text** by the client —
the gateway then inlines the file content as "Attached Context"). Mobile 📎
opens a Photo / Camera (`capture=environment`) / File menu; desktop 📎 opens
the file picker directly (camera row hidden unless `pointer:coarse`). Chips:
thumbnail for images, 📕/📄 icons otherwise; `×` detaches via `image.detach`
(images + pdf pages; files just drop the chip — staged files are harmless).
Queues re-stage automatically when the sid changes (lazy create, lease fork).

### History replay fidelity
Reopening a session rebuilds the **same** markup the live stream produces, from the
persisted rows (`/api/session-messages`): `reasoning_content` → collapsed
"💭 thought process" panel, `tool_calls[]` → `⚙ N tool calls` group with one card
per call, and each `role:'tool'` row is paired back to its card by `tool_call_id`
to fill the output block. Empty-text assistant rows get no streaming caret.
(Old versions flattened all of this to `_ran tool, tool_` text — the
"formatting lost when going back" bug.)

### Gate login fields
`POST /gate/login` takes a **form** body with fields `user`/`pass` (not JSON, not
`username`/`password`). Programmatic clients can instead send
`Cookie: hc_gate=<sha256("hermes-lan-chat:gate:<user>:<pass>")>` or HTTP basic.
The inner `/api/login` (proxy→backend session) is separate and does take JSON
`{username, password}`.
- **Front gate (`CHAT_USER`/`CHAT_PASS`)**: unauthenticated browser requests
  get an HTML login page (`POST /gate/login` → `hc_gate` cookie, 30 days,
  HttpOnly/Lax); HTTP Basic is still accepted in parallel for scripts/clients.
  This replaced Basic-only gating because **managed enterprise browsers (GC
  Edge policy) suppress the native basic-auth dialog** and just render the raw
  `401 authentication required` body — no way to sign in. Non-HTML Accept
  headers (curl/fetch) still get the plaintext 401. The WS upgrade shares
  `gateOk`, so the cookie covers `/ws` too.
- **Mobile tab restore (stale-list fix):** Chrome freezes backgrounded mobile
  tabs — the 25s backstop refresh throttles to ~1/min and the WS dies silently
  (no `onclose`), so reopening a tab painted the stale cached list until the
  browser was fully killed. `visibilitychange` + `pageshow(persisted)` now call
  `resumeRefresh()`: reconnect when `S.ws.readyState !== 1` (bump `S.wsGen` to
  invalidate old reconnect timers) and `loadSessions()` immediately. Server
  side: 30s WS ping sweep + `terminate()` on missing pong turns half-dead
  sockets into a real `onclose` → auto-reconnect.
- **Stale-tab resurrection (deploys go live instantly):** browsers resurrect
  tabs from memory — a reopened tab runs the OLD app.js indefinitely, so new
  features look "not deployed" (this is why mobile needed a full Chrome kill).
  The server injects `<meta name="app-build">` (sha of index.html) and serves
  `GET /api/version`; the client's `checkBuild()` compares them on every tab
  resume + every 5 min and `location.reload()`s itself when the server build
  changed. A redeploy now reaches every open tab within one resume, no cache
  tricks needed. (index.html itself ships `Cache-Control: no-store`.)
- **Render leak guard:** the gateway broadcasts events for *every* session this
  socket has attached (sidebar switching keeps streams flowing). The UI paints
  only when `event.session_id === active runtime sid` — background/other-window
  sessions can't bleed deltas, thinking, tool rows, errors, tray rows, or title
  changes into the session on screen. They just refresh the sidebar (debounced
  `sessions.changed`-style), so you can click over and see the live tail.
- **Lease-refusal fork button:** when the gateway refuses a send because the
  chat is open in another Hermes window ("This chat is open in another Hermes
  window/terminal…", "in use by the desktop", turn-lease claims — see
  `leaseRe`), the UI **auto-forks on the spot**: `session.branch_stored` copies
  the transcript server-side (doesn't touch the other window's lease), the
  "(branch)" copy opens here, and the rejected message is **re-sent into the
  fork automatically** — the message never dies. If the auto-fork step itself
  fails it degrades to the ⚠ bubble + manual **⑂ Fork this chat into a new
  one** button with the text restored in the composer. A failed `session.resume`
  on a locked chat offers the same manual fork button. Gotcha:
  `session.branch_stored` has a strict param schema — only
  `parent_session_id, source, cols, cwd, idempotency_key`; sending
  `close_on_disconnect` gets an "Extra inputs are not permitted" rejection.
- **List ordering:** pinned sessions are hoisted to the top under a "📌 Pinned"
  header (proxy re-sorts; recency alone can't bury them — the backend also
  back-fills pinned rows past the page limit). Toggle with the 📌 button in the
  top bar (`PATCH /api/session {pinned:true}`).
- **Cron sessions are hidden** from the list and search on every view
  (`source === 'cron'` — they're unattended job runs and cluttered the list).
- **Visibility rule:** sessions about ComfyUI / contact-sheet analysis (title
  or preview matches `comfyui|comfy ui|contact sheet`, case-insensitive) are
  **hidden on the LAN view** and fully visible when the site is opened via the
  **Tailscale address** (100.64.0.0/10). Enforced in server.js by the request
  Host header — covers the session list and search (search matches only actual
  comfy sessions, not unrelated sessions whose tool output happens to mention
  the words), and can't be bypassed client-side.
- **Model picker** is a hard allow-list of four (current 12-29): `Private Local Inference`
  (**`qwen3.8-27b-local`**, default — display name only, alias unchanged),
  `Tencent Hy4.1 Flash · OpenRouter` (`tencent/hy4.1-flash --provider openrouter` —
  replaced the nano-gpt GLM row 12-29, see that section),
  `Qwen4 Max · Alibaba` (`qwen4-max --provider alibaba-token-plan`)
  and `DeepSeek V4.1 Flash 1214 · Alibaba`
  (`deepseek-v4.1-flash-1214 --provider alibaba-token-plan`).
  The Alibaba lane rides the local Token Plan bridge (:8757; its night-rate
  discount gate answers with a clear `night_gate_closed` error outside the
  09:00–19:00 EST window — that is the bridge, not the app). Switch =
  `config.set {key:'model', value:'<model> [--provider …]', session_id}`.
  If another client (desktop) switches the session to an off-list model, the
  picker shows `⚠ …→ will switch` and the next send re-applies your pick.
  - **Do not reintroduce the bare id `qwen3.8-27b`** (2026-10-28): it is also a
    public OpenRouter model id (`qwen/qwen3.8-27b`), so when :8180 is down the
    provider resolver silently reroutes the session to metered OpenRouter and
    pins it there. The alias `qwen3.8-27b-local` matches no external catalog, so
    an outage fails loudly instead of billing. The send guard compares the
    session's ACTUAL id, so sessions left on the legacy bare name are upgraded
    to the alias on their next message. `~/.hermes/scripts/local-engine-guard.py`
    (cron `local-engine-guard`, */2) alerts if anything still bills OpenRouter.
- **💭 button** streams the model's chain of thought: sends
  `config.set {key:'reasoning', value:'show'/'hide', session_id}` on
  open/toggle (persisted per-browser in localStorage). Thinking renders as a
  live "thinking…" panel that collapses to "thought process (N chars)" when
  the turn ends.
- **Background tasks tray** appears above the composer while a session has
  subagents running (seeded via `subagent.list` on open, kept live by
  `subagent.*` events). Each card: goal, live tool count/last tool, `log` (tail 16KB of the
  child transcript), `✕` (interrupt that child only), duration/summary when
  done, failed async delegations from the durable store.
- `source:'web'` sessions appear in the desktop's list like any other (it only
  hides `subagent`/`tool` sources) — intended.
- No CSRF header is needed on proxied POSTs: every request carries the same
  Origin/sec-fetch pair the backend already checked at page load.
- `LAN_USER/LAN_PASS` unset → app serves, WS shows a sign-in modal
  (`wants_login:true` in `/api/health`), stored in the container on submit.
- Rebuild after edits: `docker build -t hermes-lan-chat:latest . && docker rm -f
  hermes-lan-chat && docker run …` (creds as above, or stash them in a
  `--env-file`).

## Voice daemon facts (absorbed from memory 2026-10-21)
- TTS voice swap = config line `tts.voice=ryan` (voice swap = edit that one line).
- Voice discovery is HOT — no gateway restart needed to pick up STT/TTS daemons.
- piper TTS is RETIRED (qwen3-tts replaced it).

## Voice-not-working triage (proven 2026-10-22)
Server stack health = quick proofs:
- TTS: `curl -X POST 127.0.0.1:8234/v1/audio/speech -d '{"model":"qwen3-tts-0.6b","input":"...","voice":"ryan","response_format":"wav"}'` → wav bytes.
- STT: `curl -X POST --data-binary @x.wav 172.17.0.1:8321/transcribe` → {"text":...} (sidecar binds 172.17.0.1:8321, NOT localhost).
- Bridge events: `docker logs -t hermes-lan-chat | grep audio-bridge` (timestamps UTC; STT journal = EDT).
If bridge shows `speak-stream` but NEVER `transcribe-stream` → mic never opened = browser-side.
**Both voice-dictation and 📞 call hard-gate on `window.isSecureContext`** (index.html startVoice/startCall):
on plain `http://…:8898` the tap shows only a transient toast and aborts — looks like "button does nothing".
Fix = reopen at `https://<host>:8899` (walk phone through `/mic-setup` cert trust). Bridge-log source IPs:
172.17.0.1 = LAN client, 127.0.0.1 = tab on the rig itself.

## Android clients (assessed 2026-10-22)
Preferred: **Codename-11/hermes-relay** (MIT, on Play Store) > Hy4ri/hermes-mobile.
Known relay voice errors are OUR serve-ts boot-cache bug (see 'Voice': voice-component
versions cached in memory at serve-ts start -> transcribe 400 'metadata_errors' for
components that landed after boot; TTS leg itself is green).

## Verify (externalized from memory 2026-10-24)
- Voice E2E check: `test/voice_roundtrip.sh` (STT+TTS+call-path roundtrip).
- Voice swap (`tts.voice=...`) is HOT-DISCOVERY — no service restart needed.
- Call mode auto-pins the session to reasoning='low' on answer; the hang-up leg MUST restore it.

## Brain mode turn policy v3 + mid-sentence merge (2026-11-15)
- Brain (voice_brain.py, hermes-voice.service, 172.17.0.1:8322) = Silero VAD v6 (CHUNK 256)
  + fp32 streaming zipformer partials + whisper finals via STT sidecar ring-tail. Acoustics own
  the endpoint (650 ms quiet => turn reason="quiet"); Smart Turn fp32 p is TELEMETRY ONLY — the
  ONNX exports did not discriminate reliably on this rig. NEVER re-gate turns on smart p.
- Client merge ladder (public/index.html): the 650 ms endpoint splits natural pauses
  ("what do you think about | moving the deck party to sunday"). brainTurn merges turn-2 into
  CALL.lastSent (key on lastSent+8s window — do NOT barge first: barge flips st to 'listen' and
  silently disarms the gate); callSend re-merges as backstop; the barge's session.interrupt
  completes the aborted run with EMPTY text — callTurnDone ignores such ghost-completes within
  3 s of a send or the fresh question answers deaf.
- overlap() divides by the SMALLER set: a 1-word spec ('party') always looks "contained" in the
  full final — brainFinal also corrects when the final is >=1.8x longer (streaming partial lost
  the head) and stitches CALL.mergeHead back on for locked/merged specs.
- checkBuild() NEVER reloads while CALL is live (killed in-call resurrects; observed as
  mid-test "CALL is not defined" when a deploy landed during E2E).

## test-session cleanup (user mandate 2026-11-15)
Tests self-clean: chrome-brain-e2e E8 + chrome-call-smoke teardown call sessionFetch(key,
'DELETE'); call-loop.js deleteSession() fences+deletes via proxy /api/session. If a run dies
mid-way, purge litter:
1. login: POST serve-ts :9119 /auth/password-login with the basic credentials —
   `{"provider":"basic","username":<LAN_USER>,"password":<LAN_PASS>}`. Both angle-bracket
   names are KEYS in ~/.hermes/secrets/hermes-lan-chat.env; no literal credential value
   lives anywhere in this repo. Keep the resolved values out of logs.
2. list: GET /api/sessions?limit=100&offset=N (limit MUST be <=100); candidates = source=='web',
   not pinned, preview/title matches the test phrases (deck party / PING / PONG / pineapple...).
3. delete (mutation fence is backend-enforced): GET /api/sessions/{id} for runtime_revision +
   runtime_generation, then DELETE /api/sessions/{id}?request_id=<64-hex>&expected_revision=<r>
   &expected_generation=<g>; 409 revision_conflict => refetch row, replay SAME request_id.

## PWA "near-native" fidelity (2026-11-15)

Install: open https://chat.krisforbes.ca on the phone → Chrome menu → *Add to
home screen* (or the one-time ✚ install hint). It then opens frameless
(no URL bar), own Recents card, splash, portrait lock. Long-press the icon for
the **Voice call** shortcut (`/?call=1` auto-dials, then cleans the URL).

Native-feel contracts in `public/index.html`:
- Hardware **Back** pops layers, never quits mid-call: an active call pushes one
  sentinel history entry; `popstate` ends the call (`endCall('back')` — which
  must NOT history.back() again) else closes the voice popover. Hang-up button
  pops the sentinel itself so Back stays one-entry-aligned.
- `@media (display-mode: standalone)` pads notch/gesture-bar safe areas for
  body, call layer, and popover (`viewport-fit=cover` already set).
- Service worker stays network-first and NEVER caches `/api` or `/ws`.

Headless note: Chrome `--app` does NOT report `display-mode: standalone`, so
`test/chrome-pwa-native.js` asserts the *logic* (back contract, auto-dial,
manifest fields incl. `shortcuts`/`display_override`/`orientation`) and marks
display-mode as a real-device check item. Gate login in CDP tests must be
FORM-ENCODED (`user=&pass=`) and cookie `hc_gate` set at plain-http host scope.

## Branch display in the session list (2026-11-20, DSH-implemented)

Defect: forked/branched sessions rendered as ordinary rows — no branch marker,
no parent reference; web forks could also keep a NULL stored title (row showed
preview-text/Untitled).

Marker semantics (verified against gateway source + live DB):
- `_branched_from` (list rows) / `model_config._branched_from` (full row) is the
  ONLY true-branch marker. Subagent rows carry `_delegate_from`, /new-reset
  children carry their own marker; ALL of them share `parent_session_id`, so
  parent_session_id alone must NEVER badge a row.
- `/api/sessions` rows include `_branched_from` → sidebar badges synchronously.
- `/api/search` rows do NOT include it → `branchParentOf()` lazily fetches
  `GET /api/session?id=` and parses `model_config` (JSON string), caching the
  verdict per row id (null = checked, not a branch).
- Parent titles are in no list payload: `parentTitleOf()` resolves cache →
  S.sessAll/S.sessions → full-row GET → 'another chat' (fallback never cached).

UI: `⑂ branch` badge (.badge.branch, accent-tinted) in the meta row; preview
line becomes `branch of <parent title>` (70-char cap). Async DOM upgrades are
connection-guarded (+ viewGen in renderSessions); dataset.sid keys every row.
Both fork paths (forkCurrent, settleLeaseFork) persist the title via fenced
`sessionFetch(stored_id,'PATCH',{title:<parent>+' (branch)'})` when
`r.info.title` is absent, BEFORE loadSessions().

Gates (all green): sidebar badge + resolved parent line on a real fork;
parent row unbadged; zero subagent rows badged; search results badge real
branches via the lazy path (parent outside the loaded page resolves via GET);
mobile 390px no overflow; zero pageerrors; probes fenced-deleted.
Brief/provenance: BRANCH-DISPLAY-BRIEF.md (DSH round, operator-reviewed diff).

## Branch grouping + group-level ordering (2026-11-20, DSH rounds 2-3)

Feature: a branch renders immediately AFTER its parent row (indented `.srow.child`
with a left rule), and the parent+children group sorts by the NEWEST activity of
ANY member — a fresh message in a branch bumps the whole group (and the parent)
up the list. Multi-level forks collapse under the topmost ancestor present in the
list. A pinned ANY-member hoists the whole group into the 📌 section.

Mechanism: server.js `groupBranches(list)` runs in the /api/sessions handler
AFTER filterList/archived filtering, BEFORE the offset/limit slice. Pure,
deterministic, length-preserving permutation; marked shallow copies only:
children get `_grouped:true` + `_group_root:<id>`, pinned-group roots get
`_group_pinned:true`. Group key = max member ts; ties: root.started_at desc,
root.id asc. Orphans (parent filtered out / other page / archived mismatch)
render standalone with NO markers. Client renderSessions: day headers skipped
for `_grouped`/`_group_pinned` rows (children belong to the parent's section);
📌 header fires on `_group_pinned || s.pinned`; payload order is never re-sorted.

PHANTOM-GROUP BUG (round-3 fix, gate-proven): initializing a group for EVERY row
lets a child's empty phantom group tie the parent's max-key and WIN the
started_at tie-break → child emits early unmarked, then the `done` set skips it
under the parent (list showed X, C, P instead of X, P, C; pinning masked it).
Groups must be created ONLY for resolved roots (two-pass), with a standalone
fallback if a resolved root is absent (cycle/depth pathology) so no row is ever
dropped. The `done` set stays as the permutation safety net.

Gates (all green): X newer than P → X, P, C adjacent with .child+badge; message
in C → group jumps above X, C still adjacent; pin P → 📌 header before P, C
adjacent in pinned section though C.pinned=false, no day header between; 100-row
list no dupes, zero .child rows preceded by a day header; load-older pagination
clean; mobile 390 no overflow; branch-display regression gate re-run green;
probes fenced-deleted. Briefs: BRANCH-ORDER-BRIEF.md + BRANCH-ORDER-FIX-BRIEF.md.

## local-id true branches were filtered as runtime noise (2026-11-20, DSH round 4)

Symptom (user-reported): parent 20261119_151315_5f6286 showed no tied child
local-fa2d03d1… in the web list. Cause: desktop/TUI-runtime forks are STORED
sessions whose id is `local-<hash>` with BOTH parent_session_id and
_branched_from; `isRuntimeRow` (id starts local- AND (parent OR no messages))
dropped them before grouping ran. 27 such true branches existed (17 unarchived),
all invisible in the main list (search showed them — search rows lack
parent_session_id so the filter never matched there).
Fix (one line): `isRuntimeRow` exempts rows carrying `_branched_from` — true
branches are never runtime noise; subagent (_delegate_from) and empty local-
rows stay filtered. Gate on the REAL pair (no probes): child adjacent after
parent with _grouped/_group_root, .child + ⑂ badge + "branch of <parent title>"
preview, group-key ordering respected, 17 local- branches visible, 3 in the
archived page, zero noise rows, mobile 390 clean, full-list invariant sweep
(no dupes, zero orphan children). Brief: BRANCH-LOCALID-FIX-BRIEF.md.

## Live "working" indicator — green pulse on active sessions (2026-11-24, rounds 8 + 8b)

User: "sessions that are actively working should have a green pulsing indicator
light at the beginning of the session line in the list near where Pins are placed
for pinned sessions." Shipped: an 8px green dot (`.srow .t .live`, `var(--ok)`,
`livepulse` 1.5s opacity+box-shadow pulse; `prefers-reduced-motion` → steady glow)
rendered BEFORE the 📌 pin and title in both `renderSessions()` and `renderSearch()`.

ROOT CAUSE (round 8 → 8b): round 8 keyed the dot off REST `/api/sessions`
`is_active`. That field is a 300s RECENCY heuristic, NOT a turn-running flag —
`hermes_cli/web_routers/sessions.py` `_is_active()` = `ended_at is None AND
now - last_active < _ACTIVE_WINDOW_S(300)`. It lingers true up to 5 min AFTER a
turn ends (stale dots) → gate G5/G6 (dots must clear when idle) FAILED. The TRUE
signal is the WS RPC `session.active_list` → `sessions[].status` ∈
{idle,starting,waiting,working,streaming,resuming} (`tui_gateway/methods_session.py`);
a probe (`semprobe8b.py`) confirmed status flips `working`→`idle` the INSTANT the
turn ends while REST `is_active` was still true.

MECHANISM (round 8b, client-only): `S.live` = id→status map rebuilt WHOLESALE by
`refreshLive()` (`rpc('session.active_list',{},8000)`; reaped sessions drop out).
Refresh on `gateway.ready`, `sessions.changed`, `sessionsDirty()`, `finishStream()`,
a 5s `setInterval` (skipped when `document.hidden`), and `visibilitychange`.
`LIVE_WORKING = new Set(['working','streaming','starting','resuming'])`; a row dots
when `LIVE_WORKING.has(S.live[s.id]) || (S.active?.key===s.id && S.streaming)` — the
`S.streaming` OR gives instant feedback on the open session between polls. Sessions
with no live runtime in the gateway process are absent from `active_list` → no dot.

GATE (`listgate8.py`, two Playwright pages, 400-word prompts for engine-contention
tolerance): 18/18 — baseline invariant, instant dot on open, mid-turn dot + invariant,
background-session dot, search-row dot, dots CLEAR ≤~10s after turn end (G5/G6),
pinned working row shows dot+pin+📌 header together (G7), mobile drawer (G10),
title-only/order/child/day regressions (G9), probe cleanup, zero page errors.
G7 lesson: pinning is PATCH→loadSessions (~2s to land); waiting on a single `.live`
selector then asserting pin+header races it — wait for the FULL conjunction.
Cleanup lesson: `btnDel` close→DELETE has a lease race (close releases the delete
lease async); settle ~1.5s or retry once. Empty 0-message `local-<sha>` runtime
shells are filtered from UI+REST by design; clear them via the client's own
`sessionFetch(key,'DELETE')` (rowFence GETs the single session for the fence).

Files: `public/index.html` only (+34/−6 over round 7). Briefs: `LIVE-DOT-BRIEF.md`
(round 8, superseded signal), `LIVE-DOT-BRIEF-8B.md` (round 8b, shipped).

## Reasoning-effort selector — per-model compatible levels, max default (2026-11-24, round 9)

A second topbar `<select id="effortSel">` (`.effortpick`, beside `.modelpick`) sets the
session's reasoning effort. It offers ONLY the levels the current model accepts on the
wire and defaults to the highest compatible level — `max` for all four configured models.

Compatible levels were curl-probed against each live route (200 vs 400), NOT taken from
the catalog (the entry clamp is wide `none..max` for every route and is not authoritative
for passthrough providers):
- `qwen3.8-27b-local` (Maple): `none, minimal, high, max`. `low/medium/xhigh` → 400; the
  chat template takes only `high`/`max`/`no_think`, and `none`/`minimal` turn thinking off.
- `z-ai/glm-5.3-flash` (nano-gpt): `low, medium, high, max`. `none` → 400 (cannot disable
  thinking on this route).
- `qwen4-max-preview` (Alibaba): `none, low, medium, high, max`.
- `deepseek-v4.1-flash-1017` (Alibaba): `none, low, medium, high, max`. `max` completes in
  ~1.1s — the old flash high/xhigh timeout does NOT reproduce on the `-1017` route.
The table lives in `EFFORTS` (per-model `{levels, def}`) + `EFFORT_LABELS` + `effortCat()`.

Mechanism: effort uses the SAME session-scoped RPC as the voice call —
`config.set { key:'reasoning', value:<level>, session_id }`. A level word sets the session
reasoning EFFORT (`create_reasoning_override`); the display words `show/hide/full/clamp`
are the separate 💭 btnThink feature and are untouched. Global `agent.reasoning_effort`
is never written. `session.info.reasoning_effort` is the restore source on resume.

Authority doctrine mirrors the model picker: `S.efforts[key]` is the authoritative pick,
recorded synchronously in `setEffort` BEFORE any await so a racing passive `session.info`
cannot clobber it; `S.pickEffort` is the pre-mint intent. `applySessionInfo` restores from
`info.reasoning_effort` (clamped to the model's catalog) only when no explicit pick exists.
A USER model switch (`modelSel.onchange` → `setModel` then `applyEffortDefault`) resets
effort to the new model's `max` default, since the old level may be incompatible. The
fresh-mint send guard applies `S.efforts[key] || S.pickEffort || def`. Boot `gateway.ready`
populates the selector at `max`.

Gate `effortgate9.py` = 9/9: boot default+options, all-4-model option repopulation+max on
switch, effort change reaches backend (`config.get reasoning`), a real gateway turn at the
selected effort completes, per-session persistence across a session switch, mobile 390px
no-overflow, cleanup, zero pageerrors. Side benefit: defaulting+applying `max` on local
sessions avoids the global `xhigh` 400/retry the local template rejects.

Files: `public/index.html` only (+66/−1 over round 8b). Brief: `EFFORT-SELECTOR-BRIEF.md`.

## Model labels — Private Local Inference + Qwen4 Max flagship (2026-11-26, round 10)

Two label/ID updates in the picker (UI-only; gateway routes untouched):
- Display `Maple (local)` → `Private Local Inference` (exactly, no suffix). The underlying
  alias `qwen3.8-27b-local` is unchanged, so no route or config change is needed.
- Dead `qwen4-max-preview` → live flagship `qwen4-max`. The preview ID was unset from
  the Alibaba token-plan route on 11-25; `qwen4-max` is configured there with
  context_length 262144 and was CLI-verified (`hermes -z ... -m qwen4-max` → PONG).
  Updated at all six sites: `<option>`, `MODELS` command map, `matchModel`, `EFFORTS`
  catalog, `TAGS`, and the explanatory comments. `matchModel('qwen4-max-preview')`
  still resolves to `qwen4-max`, so old sessions/picks stay pointed at a live model.

Verification: served page carries both new labels and zero `preview`/`Maple` strings;
gate confirmed option values+labels, `qwen4-max --provider alibaba-token-plan`,
backward alias, max effort default, and the local ladder intact. A live web-UI turn
on Qwen4 Max returned the unique token `ZORBLATX42` (DB message ground truth, not
the echoed prompt). Probe sessions and runtime shells deleted and DB-verified gone.

Files: `public/index.html` only (+10/−10).

## Stream stalls — relay heartbeat + non-destructive reattach (2026-11-27, rounds 11 + 11b)

Symptom: a long-running web session stops emitting output while the page still looks
connected; only reloading and reopening the session shows the rest.

Two independent defects, both proven with instrumented probes:

1. **The relay never heartbeated its socket to the gateway.** `server.js` pinged browser
   sockets every 30 s but sent nothing to the backend, even though the gateway answers
   `gateway.ping` (`{ok:true}`, ~0.8 s measured). A silently half-open relay→gateway socket
   never fired `close`, so the gateway kept writing a session's events into a dead socket
   and the client's watchdog resume went into the same dead hop. A page reload was the only
   way to build a fresh socket chain.
   Fix: backend heartbeat every 20 s; if no reply for 50 s, `terminate()` and let the
   existing reconnect/back-off run. Ping replies are consumed by the relay, not forwarded.
   Proof (real `server.js` against a gateway that never answers): OPEN t=0, PING 20 s,
   PING 40 s, CLOSE 60 s, re-OPEN 62 s.

2. **Rebuilding the pane on reconnect races the live stream.** The first fix made
   `gateway.ready` call `openSession()`, whose `/api/session-messages` snapshot is followed
   by `stream.innerHTML = ''` + replay. Deltas and `message.complete` arriving during that
   fetch render and are then erased; `finishStream()` nulls `S.liveMsg`, so nothing protects
   them. Measured: 441 `message.delta` + `message.complete` received after reconnect, pane
   empty at 561 chars.
   Fix: on reconnect, **reattach only** (`rehydrateActive(true)`; `session.resume` rebinds
   the transport — proven by 1109 event frames on a fresh socket). While the turn is
   working, a new `backfillLiveTurn()` reads the latest history page (`order=latest`) and
   only grows the live bubble when the current turn's assistant text is longer — never
   replaces the pane. A full replay happens only when resume reports the turn is no longer
   working and `S.wasWorking` (recorded before `finishStream` on socket close) says a turn
   was in flight.

Verification (`uiprobe3.py`, `STALL GATE 11B PASS` 5/5): forced client WS drop mid-turn →
3673 frames after reconnect (1279 text + 2253 reasoning deltas), a 14,381-char answer
visible in the DOM, zero `openSession` rebuilds while live, no page errors, probe session
deleted. Regression smoke: 4-model picker, effort selector visible with `max` default and
the local ladder `none/minimal/high/max`, live reply `OK11B`, title-only session row.

Files: `server.js` (+22), `public/index.html` (+35/−2).

## Local pick → CAST auto route, alias fallback (2026-11-29, round 13)

"Private Local Inference" now runs the engine's CAST auto route whenever the
engine serves it, and silently stays on the plain alias when it does not —
no picker entry to maintain, no user action needed.

- **Server (`resolve-local-model.js`, required by `server.js`)**: probes
  `<backend host>:8180/v1/models` (60 s cache, 2.5 s timeout; `LLM_MODELS_URL`
  overrides) and answers whether `qwen3.8-27b:auto` is listed. The relay
  rewrites a browser `config.set {key:'model', value:'qwen3.8-27b-local'}` frame
  to `qwen3.8-27b:auto` before forwarding; every other model passes through
  verbatim, and a probe failure forwards the frame unchanged (the alias is the
  normal path, never an error). `GET /api/local-model` reports
  `{pick, available, model}` for the UI and for debugging.
- **Client (`public/index.html`)**: `S.localAuto` is fetched on `gateway.ready`
  and refreshed every 5 min. `applySessionInfo` re-applies the local pick once
  per runtime sid when the session opened on the alias and the auto route is
  available — this is what moves a fresh mint / resumed / reconnected session
  onto `:auto` without the user ever touching the picker (the saved pick,
  effort ladder and `matchModel` mapping are unchanged; `:auto` still matches
  the `qwen3.8-27b` pattern, so the picker keeps reading "Private Local
  Inference"). Loops are impossible: the re-apply is guarded per sid and the
  proxy only ever answers with an id the engine actually lists.

Verification (2026-11-29): resolver unit matrix — auto served → `:auto`;
Inkling-only listing → alias; dead endpoint → alias; `qwen4-max` untouched.
Deployed `/api/local-model` → `{"available":true,"model":"qwen3.8-27b:auto"}`.
WS relay probe sending the exact browser frame `config.set(model=qwen3.8-27b-local)`
got back `value: qwen3.8-27b:auto`, and the stored session ran on it (reply
`PONG`). Browser probe (headless Chromium, real gate login): fresh session with
the picker untouched on "Private Local Inference" stored model
`qwen3.8-27b:auto` and answered `PONG`, zero page errors. Probe sessions
deleted and DB-verified gone. Deploy asserted `VOICE CONTRACT OK`.

Files: `resolve-local-model.js` (new), `server.js` (+~22), `public/index.html`
(+~18), `Dockerfile` (+1 COPY).

## Voice calls pin the CAST auto route (2026-11-29, round 14)

Two-way calls now pin the CALL session's `model` to whatever `/api/local-model`
reports whenever the engine serves `qwen3.8-27b:auto`; when auto is absent the
pin is a no-op, so the session keeps its current model and the proxy's alias
fallback is unchanged. `refreshLocalAuto()` runs at call start and again before
the first turn (covers a fresh mint and a stale 5-min cache), and the pre-call
model is restored on hang-up when one was known (a lazily minted session has no
pre-call model, so that case is a no-op) — session-scoped, same pattern as the
reasoning and persona pins, with no picker entry to maintain.
The gateway has no `config.get` for `model`; the authoritative read-back is the
`{value}` returned by `config.set`, plus the `session.info` event the page uses.

Verification: `test/chrome-call-smoke.js` gained B4m/B4n/B4o (proxy resolved
auto, `CALL.modelPinned` with a non-auto `prevModel`, gateway `config.get` read
back auto) and D3m (hang-up restored the pre-call model).

## Mobile viewport fit — visual viewport vs 100dvh (2026-11-29)

Symptom (user screenshot, Android installed app / 1080×2340 @3x = 360×780 CSS px):
the composer's lower controls were cut off at the bottom and the user had to scroll
slightly; the top header itself was fully visible, and the title `Bu…` truncation was
horizontal ellipsis, not vertical clipping. `100dvh` is the whole display, including
Android's 3-button navigation bar (bottom 44 CSS px), so a full-dvh shell placed the
composer below the usable area. Fix: mobile-only CSS `html,body{height:var(--app-h,100dvh)}`
plus `fitAppViewport()` sets `--app-h` from `visualViewport.height` when it is smaller
than `innerHeight` and updates it on resize; desktop keeps the normal 100% shell.

Verification (`layoutgate.py`): simulated 780 display / 736 usable — composer bottom
736, no document overflow, var applied, stream shrank from 569 to 525 px; desktop
1440×900 unchanged (composer bottom 900, no var, no overflow). Screenshot vision-checked.

Files: `public/index.html` only.

## Model switcher full-web gate — all scenarios (2026-11-29)

Ran `modelgate.py` against the live dashboard: 20/20 PASS. Verified boot labels/4 models/max effort; all four models actually route and reply on live turns (backend DB model ground truth, not DOM echo); per-model effort option sets and max defaults; fresh-mint pick survives stale `session.info`; switch after first send resets effort to max and changes the same session's backend model; per-session A/B model persistence across `openSession`; passive `session.info` cannot clobber explicit pick; session-scoped `config.get` effort high→max on model switch; WS reconnect restores model AND effort; `qwen4-max-preview` backward alias; mobile picker visible/no overflow; no page errors; all probe sessions deleted.

Fixed one real defect found by the gate: `gateway.ready` reconnect handler reset the effort selector to the model default despite `S.efforts[key]` holding the user's choice. It now restores the session's stored effort before reattach. Other early failures were harness artifacts: DB commit lag and `S.streaming` can stay true after the answer is already persisted, and mobile selector options paint over ~600ms — gate now polls DB truth and option sets.

Files: `public/index.html`, `README.md`.

## Stream stall + resume fidelity — client liveness & turn-grouped replay (2026-11-30, round 14, QWEN)

Two defects, both proven on the live app before fixing (operator repro `stallrepro.py`):

1. **Half-open browser→relay socket stall.** Rounds 11/11b fixed the relay→gateway hop and
   the reattach wipe, but the browser→relay leg had no client liveness: a half-open socket
   (mobile NAT timeout / network switch / frozen tab) keeps `readyState===1`, no `close`
   fires, and `resumeRefresh`/the 60s watchdog only sent `session.resume` RPCs into the void
   (repro: wsGen unchanged, one RPC stuck pending, no reconnect). Refresh was the only escape.
   Fix: `S.lastFrameAt` stamped on every received frame; a 15s liveness interval sends
   `rpc('gateway.ping',{},8000)` when frame age > 45s and `forceReconnect()` on timeout;
   `resumeRefresh` also force-reconnects on stale frame age. `forceReconnect` nulls the old
   socket handlers, rejects pending RPCs, bumps wsGen and builds a fresh socket. The relay
   already forwards a browser-originated `gateway.ping` and returns `{ok:true}` (only its own
   `hbN` ids are consumed) — no server.js change. Healthy idle sockets answer the ping (no
   reconnect spam); actively-streaming turns keep lastFrameAt fresh (never disturbed).

2. **Resume rendering fragmented.** Live stacks a turn's calls into ONE `.tgrp` + ONE `.think`;
   replay rendered one group + one collapsed think PER ASSISTANT ROW (repro: live = 1 group /
   1 open think / 1 bubble; after refresh = 3 groups / 2 collapsed thinks / 5 bubbles). Fix:
   `openSession` merges each turn's assistant rows (between user rows) into one synthetic
   assistant message — concatenated tool_calls, merged reasoning_content, last non-empty text —
   with tool result rows emitted after the aggregate, then feeds `replayMessage` unchanged.
   Result: one stacked `⚙ N tool calls` group + one thinking panel per turn, matching live and
   honoring the tool-feed density mandate.

Gate `stallgate14.py` 6/6 PASS: half-open force-reconnects (wsGen 1→3, ping healthy after);
3-tool turn replays as 1 group / 3 tools / 1 think / 1 bubble; healthy idle no reconnect spam;
live turn not disturbed; no page errors; probe sessions deleted. QWEN implemented via
`dsh-stream-qwen` (STATUS=COMPLETE, STALL_R14, +48/−6, public/index.html only; voice code untouched).

Files: `public/index.html`, `README.md`, `STALL-RESUME-FIX-BRIEF.md`.

## Footer model tag matches dropdown label (2026-11-30, round 15)

The sidebar footer next to "connected" showed the raw backend alias `qwen3.8-27b-local`
because `loadModel()` (called on every gateway.ready, i.e. every reconnect) overwrote it
with `short(m.model)`, and `applySessionInfo` used a separate short-label map. Fix: added
`modelLabel(pick)` which reads the picker's own `<option>` text — single source of truth —
and used it in both writers. `setSelectModel()` also repaints the tag because switching
with no active session skips `applySessionInfo`. All four labels now match the dropdown
exactly, including after reconnect. Gate `taggate.py` 7/7 PASS, no page errors.

File: `public/index.html`.

## Voice removed end-to-end from the web app (2026-12-05)

Android was classifying the PWA as a media app because the shell shipped mic/call
UI, speech synthesis, an audio bridge, an HTTPS mic listener and a "Voice call"
launcher shortcut. All of it is gone from the app:

- `public/index.html`: ~1,200 lines of mic/TTS/STT/call UI and JS deleted; `toast()`
  and the think-button helpers were preserved (ordinary chat uses both).
- `server.js`: audio REST/WS bridges, voice-brain bridge, `/mic-setup` + `/cert.pem`,
  the `:8899` TLS front and all voice health fields removed. `/api/health` now
  reports only `ok / backend_reachable / secure_origin`; the REST proxy is text-only.
- `redeploy.sh`: text-only contract (`:8898`, `/data`, health). Its env-preservation
  step drops `MIC_URL / STT_URL / HTTPS_* / BRAIN_*`; credentials, BACKEND and VAPID
  survive. Banner is `CHAT CONTRACT OK`, not `VOICE CONTRACT OK`.
- `~/.hermes/scripts/lan-chat-watch.py`: proxy-only leg; stale voice legs are
  pruned from its state file, so it no longer heals STT/TTS/brain for a removed feature.
- `public/manifest.webmanifest`: description no longer advertises voice calls and
  the `/?call=1` shortcut is gone. `public/sw.js` comment updated.

Host units `hermes-stt`, `hermes-tts-qwen3`, `hermes-voice` are deliberately NOT
stopped — they live outside this app and may serve other consumers; they are simply
no longer watched/healed by the chat watchdog.

Gate `textonly_gate.py` 11/11 PASS: no voice ids/glyphs/speak buttons, no
`getUserMedia / AudioContext / mediaSession / speechSynthesis / new Audio` in the
served shell, no voice shortcut, `/mic-setup` + audio route gone, `:8899`
unpublished, health clean; a text turn still streams, model switch/footer label
still match, PWA/push and mobile composer fit intact, zero page errors. Probe
sessions deleted: the gateway now requires a revision fence for session deletion
(`request_id` + `expected_revision/expected_generation`), otherwise it answers 409
`client_upgrade_required`.

Follow-up (same day): Android Auto still showed the app as a media source because
the service worker cached `/manifest.webmanifest` **cache-first** — the already-installed
WebAPK could keep the old voice manifest and shell indefinitely. `public/sw.js` is now
cache name `hermes-chat-v3` (activate deletes the v2 cache) and the manifest is no
longer in `SHELL_URLS`, so manifest metadata always re-fetches. Phone side: launch the
PWA once online, then uncheck it under Settings → Connected devices → Android Auto →
Customize launcher (and turn off Suggested apps); if still listed, uninstall/reinstall
the home-screen PWA to regenerate the WebAPK.

## Gateway 1.0.0 canonical-contract migration (2026-12-09)

`hermes serve` 1.0.0 routes the chat socket through the canonical session-authority
dispatcher, which validates params against a CLOSED set and refuses unknown keys with
`4001 invalid_params`. Clicking any session failed with `could not open: invalid_params`:

- `session.resume` sent `close_on_disconnect` — not in `CanonicalResumeParams` → refused.
  Dropped (the canonical resume is persistent either way).
- `session.create` sent `source:'web'` — the enum is now `cli|tui|gui|acp|tool|oneshot`.
  Now `source:'gui'`; `close_on_disconnect` dropped there too.
- Model picks: `config.set key=model` is refused with `use_session_mutation_model`.
  Now `session.mutate {operation:'model', payload:{model, provider}}` with
  `request_id` + `expected_revision` + `expected_generation`.
- Effort: `config.set key=reasoning` → `session.mutate {operation:'reasoning', payload:{effort}}`.
- Thinking display: `config.set {key:'show_reasoning', value:<bool>}`.
- Branch: `session.branch_stored` → `session.mutate {operation:'branch'}` on the PARENT,
  then `session.resume` the returned `branched_session_id`.
- Stop: `session.interrupt` now needs `execution_generation` (kept from resume/mutate results).
- `session.close` no longer exists on the owner — removed; DELETE's own revision fence is
  the lease path.
- `prompt.submit` now answers with a canonical ADMISSION receipt
  (`admission_id, ref, sequence, status, authority_epoch, execution_generation`).
  Its `status:'queued'` means "accepted, queued for execution" — the normal answer to
  every submit — NOT the pre-1.0 "behind a running turn". The client only shows the
  "⏳ queued" note on a receipt when a turn was already streaming in this tab.

`mutateSession(key, operation, payload)` in `public/index.html` owns the fence + one retry
on `revision_conflict`/`stale_generation` (same `request_id`, so the receipt makes the retry
idempotent). Verified 2026-12-09 in a real browser: open/new/send, model switch, effort,
thinking toggle, branch, rename, pin, delete, stop — all green, zero page errors, probe
sessions deleted with the fence.

## "Auto" effort = control-vector variant (2026-12-09)

Private Local Inference now carries an `Auto` level in the effort selector. It is not a
reasoning level: selecting it switches the session to the engine's `:auto` served sibling
of the same weights — `qwen3.8-27b-local:auto` (control vector applied automatically).
Any other level switches back to the plain `qwen3.8-27b-local` alias (vector off) and sets
reasoning effort as before.

- The picker still shows one row ("Private Local Inference"); `matchModel()` folds
  `…:auto` back to that pick so no ⚠ placeholder appears.
- `S.efforts[key]` records the level and `S.effUser[key]` marks a level the USER chose, so
  a stale `session.info` carrying the auto model cannot undo a level picked a moment later.
- `send()` compares the session's exact served id against the variant it should be on
  (`wantModel`), so an auto chat is never "corrected" back to the plain alias mid-send.
- Picking a model in the dropdown re-baselines effort to Max (vector off).
- If the engine has no control-vector config the mutate is refused; a toast names the
  failure and the rest of the app keeps working.

## Gate 401 storms can self-ban the home WAN (2026-12-15)

Symptom: `chat.krisforbes.ca` returned 403 for the user's whole home IP (desktop AND phone),
while other sites worked. Origin Caddy access log showed every `/` and `/api/*` from that IP
at 403; `cscli alerts inspect` showed alert 3225 `crowdsecurity/http-generic-bf`, six events in
~10s — `/api/version`, `/api/sessions`, `/ws` ×2, all **401** from the Android PWA with a stale
gate cookie (30-day `Max-Age`). The in-band Caddy bouncer 403'd every later request; the
firewall ipsets were empty, so this was a LAPI decision check, not a DROP. Note the proxy's
HTTP Basic auth alone does NOT renew the gate cookie — `/gate/login` form POST does.

Fix: `cscli decisions delete --ip <IP>` restores access immediately (bouncer ticker 15s).
Durable fix in `public/index.html`: any 401 from `/api/*` or `/api/version` sets `S.authHold`,
shows a "Chat sign-in expired" banner whose button navigates to `/gate/login`, and stops the
2.5s WS reconnect loop plus the 25s session poll until the user signs in again. Gate: forced
401 → hold true, banner shown, **0** WS reconnects in 12s; normal close still reconnects (1).

## DeepSeek 4.1 Flash 1017 → 1214 in the web picker (2026-12-15, user order)

The picker's Alibaba DeepSeek row is now `deepseek-v4.1-flash-1214` ("DeepSeek V4.1 Flash
1214 · Alibaba"); the wire pick adds `--provider alibaba-token-plan`. 1017 is the superseded
build — the token-plan catalog still carries it for rollback, and the QWEN DSH pointer moved
to 1214 the same day (verified by live HTTP 200 + reasoning_content at `medium`).

`matchModel()` folds **both** `v4.1-flash-1017` and `v4.1-flash-1214` into the 1214 pick, so
old sessions show no ⚠ row. Because that fold would otherwise let them keep running 1017
forever behind the new label, `send()` checks `legacyDeepSeek` explicitly and re-points the
session with `session.mutate operation=model` on its next send. 87 sessions were pinned to
some 1017 variant at switch time; they migrate lazily, one send each, no bulk DB rewrite.

Effort set unchanged (`none, low, medium, high, max`, default `max`). Gates: fresh session
on 1214 answered locally in the browser with `model=deepseek-v4.1-flash-1214
provider=custom` in `agent.log`; a probe pinned back to 1017 displayed the 1214 label and
flipped to `deepseek-v4.1-flash-1214` in `sessions.model` on its next send. No page errors;
probes deleted.

## Confirm-gated model picks (`confirmation_required`) — 2026-12-14

The gateway's **selection guards** (cost, data-policy, and the large-context warning) answer
`session.mutate operation=model` with `status: "confirmation_required"` plus a `confirm` token
bound to the resolved target AND the session revision — nothing is written until that exact token
comes back in `payload.confirm`. `mutateSession()` ignored the receipt, so a guarded switch never
applied: the session kept its old model id and every turn re-sent it.

`mutateSession()` now re-issues the mutate once with `{...payload, confirm: <token>}` on a fresh
fence, and toasts the guard's `confirm_message` (first line) so the reason is visible.

Observed case (session `local-2022dfb2d396…`, "CVE-2026-142748 assessment for dc01"): a 167k-token
session pinned to the dead `hy4-flash-exl3:auto` id 404'd three times per turn, the fallback pool
was exhausted, and the user saw "Your request was not processed." After the fix the same turn
answered locally in 0.6s (`model=qwen3.8-27b-local`).

## Control-vector `:auto` removed (2026-12-14, user order)

"Remove all hy4 flash `:auto` control vector accommodation — it's causing issues when
using other models locally." The hy4 cvec engine was replaced on the rig by
`qwen4-35b-a3b-uncensored-iq4r-df2`, which serves no `:auto` id; sessions pinned to
`hy4-flash-exl3:auto` then 404'd on every turn and the global fallback answered from
Alibaba, so "Private Local Inference" leaked to the cloud.

What is gone:

- `LOCAL_AUTO`, the `Auto` effort level for the local model (levels are now
  `none / minimal / high / max`, default `max`), and both mutation branches that
  flipped a session between the plain alias and a `:auto` sibling.
- The proxy's availability probe (`autoAvailable` / `probeModels`): `/api/local-model`
  now returns `{pick, model, served}` — served ids only, no variant guessing.
- `resolve-local-model.js` no longer resolves a variant; the local pick is always the
  alias.

What stayed, and why:

- `LOCAL_ENGINE_IDS` — every id the running :8180 engine serves is folded into the
  "Private Local Inference" row by `matchModel()`. This is the fix for *other* local
  engines: a session on `qwen4-35b-a3b-uncensored-iq4r-df2` used to paint a
  `⚠ … → will switch` row. Verified: `OTHER_ROW None`, tag `Private Local Inference`.
- Stale-id rewrite in `send()`: if the session's model is not in the served list, the
  UI mutates it to the pick before submitting, so no engine swap can quietly send the
  turn to the cloud again. Verified on a session forced to `hy4-flash-exl3:auto`
  (reply arrived, model rewritten, no fallback line).
- The `:auto` strip inside `matchModel()` is display-only — it keeps legacy rows
  (51 sessions rewritten on 2026-12-14) from painting a warning row.

## Security hardening round 1-4 (2026-12-15, user order "do 1-4 now and push it")

Follows `SECURITY-ASSESSMENT-20261215.md`. Findings 1-4 shipped; 5 (cookie `Secure`)
and 6 (WS `Origin` allow-list) stay open pending the LAN-HTTP decision.

1. **`ws` 8.22.0 → 8.23.2** (`npm audit fix`, lockfile only — `package.json` keeps
   `^8.18.0`). Clears GHSA-37g9-w4hg-h9qr / CVE-2026-140009 (memory-exhaustion DoS via
   unbounded automatic pong responses), the one advisory reachable at runtime through the
   browser WS pipe. `npm audit` now reports **0 vulnerabilities**.
2. **Security headers on every response** — `SEC_HEADERS` + `secHeaders(res)` in
   `server.js`, called as the first statement of `appHandler`, and `RAW_SEC` spliced into
   the three raw WS-upgrade error writes (403/429/401). Node merges `setHeader()` values
   with a later `writeHead()`, so one call site covers documents, `/vendor/*`, `/api`, the
   gate page and every error path:
   - CSP `default-src 'self'` + `script-src/style-src 'self' 'unsafe-inline'` +
     `img-src 'self' data:` + `connect-src 'self'` + `manifest-src/worker-src 'self'` +
     `frame-ancestors 'none'` + `base-uri 'self'` + `form-action 'self'` + `object-src 'none'`.
     `'unsafe-inline'` is unavoidable without a nonce refactor of the single-file UI (one
     inline `<script>` holding the whole app, 28 inline `style=` attrs, one `<style>`
     block); what actually contains untrusted markup is DOMPurify (item 3), not the CSP.
   - `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
     `Referrer-Policy: strict-origin-when-cross-origin`.
   - `Permissions-Policy: geolocation=(), microphone=(), camera=(self), payment=(), usb=()`
     — voice is gone from this app; `camera=(self)` stays for the attachment capture input.
   - `Strict-Transport-Security: max-age=31536000; includeSubDomains`. Browsers ignore STS
     over plain HTTP, so LAN `http://192.168.0.8:8898` is unaffected; the CF zone toggle
     stays unset because the `cfut_` token in Caddy's autosave is DNS-edit scoped.
3. **DOMPurify 3.5.1 on the markdown path** — `mdToHtml()` sanitises the `marked.parse()`
   output *before* the string-level highlight/copy-button chrome is injected, so the
   sanitiser only ever sees untrusted markup and never re-parses what we generated.
   Vendor-served at `/vendor/purify.min.js` like the other bundles (`require.resolve`
   through the package exports map); falls through unsanitised if that 404s, matching the
   existing `marked`/`hljs` guard shape. Model + tool output is semi-trusted HTML on an
   internet-exposed page — this was the assessment's medium finding.
4. **Base-image package refresh** — `node:22-bookworm-slim` was already the current TAG
   (digest `bb1bfa8eeb0e`, `docker pull` = up to date), so the 16 HIGH os-pkgs were the
   tag's baked packages lagging the security repo, not a stale tag. Fix = an in-image
   `apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*` layer placed
   right after `FROM`, so every rebuild starts patched. Verified in-image:
   libc6 `deb12u14→u15`, libpam `deb12u2→u3`, util-linux `deb12u3→u4`,
   libzstd1 `→deb12u1`.

Verification (`gate_sec.py`, all PASS): headers present with **zero** missing on `/`,
`/vendor/purify.min.js`, `/vendor/marked.min.js`, `/api/version`, `/sw.js`,
`/manifest.webmanifest`, the unauthenticated gate 401, and the raw WS-upgrade 401
(3/3 security headers on the socket write). DOMPurify probe: `<img onerror>`, `<script>`
and `<iframe>` all stripped (`pwned null`), while the table, the link, the `hljs` spans
and the copy button survive. Per-delta sanitise cost measured at **8.05 ms on a 38.9 KB
rendered message** — acceptable, but it runs on every stream delta, so it is the first
thing to cap if long answers ever lag. Zero page errors, zero CSP console violations.
Regressions `gate_ds1214.py` + `gate_authhold.py` re-run green. Trivy re-scan:
os-pkgs **16 HIGH → 0**, lang-pkgs 36 → 35 (the 35 left are npm's OWN bundled tree —
`tar`, `pacote`, `sigstore`, `cross-spawn`, `brace-expansion`, `picomatch`, `ip-address` —
verified absent from `/app/node_modules`, i.e. build-time only, not reachable).
Container deps confirmed in-image: `ws 8.23.2`, `dompurify 3.5.1`, `marked 15.0.12`,
`web-push 4.0.0`; `index.html` + `server.js` md5 match host and container.

## Gate 401 storm #2 — cookie expiry (2026-12-16, alert 3265)

Same WAF symptom, different trigger: the `hc_gate` cookie (30-day Max-Age, set ~11-16)
**expired**, and the gate used 401 for its own sign-in page. Sequence in the access log
(`174.138.206.196`, Firefox on Windows, 13:03:07–13:03:14Z): one `/api/sessions` 401 (cookie
absent — the client authHold did its job, exactly one), 5× `GET /gate/login` 401 as the
sign-in page reloaded, one `/sw.js` 401 → **7 auth_fail events in 7 s** → CrowdSec
`crowdsecurity/http-generic-bf` (capacity 5, leakspeed 10s, groupby source_ip) → 4h ban of
the home WAN (decision 5460434). The user's POST /gate/login (13:03:17) landed a 302 + a
fresh cookie, but every later request was 403 — the ban, not the cookie, was the wall.

Fix — three changes in `server.js`:

1. **The HTML sign-in page returns 200, not 401.** A sign-in page is not an
   authentication *failure*; the 401 body was parsed as `auth_fail` and counted.
   Non-HTML (API) responses still 401 — the client's `markAuthHold()` keeps those to one.
2. **PWA shell assets are served pre-gate** — `/sw.js`, `/manifest.webmanifest`,
   `/apple-touch-icon.png`, `/icon-*.png`. The browser fetches the SW + manifest on every
   page load and the old gate 401'd them; Caddy already carves the same paths out of the
   geo fence for PWA install. (`/sw.js` was the 7th event that crossed capacity.)
3. **Sliding gate cookie** — every cookie-authenticated request re-issues `hc_gate` with
   `Max-Age=2592000`, so an actively used browser never lands on the expiry path.

Gate `gate_waf401.py` (scratch): unauth `/` → 200 login form, unauth `/gate/login` GET →
200, unauth `/sw.js` + manifest → 200, unauth `/api/version` → 401, form login → 302 +
`hc_gate`, then cookie-auth requests re-issue `Set-Cookie` (incl. `/api/version` and `/`),
unauth WS upgrade still 401, and the unauthenticated page-load sequence yields **0** 401s.
`gate_sec.py`, `gate_authhold.py`, `gate_ds1214.py` re-run green after redeploy.

Unban procedure (Unraid): `docker exec crowdsec cscli decisions delete --ip 174.138.206.196`
(15s bouncer tick) — diagnose first with `cscli alerts inspect <id> -d -o json` (events
carry the exact 401 paths + UA). The IP rotates, so never whitelist it.


## Tencent Hy4.1 Flash replaces GLM 5.3 Flash in the web picker (2026-12-29, user order)

The picker's `GLM 5.3 Flash · nano-gpt` row is now `Tencent Hy4.1 Flash · OpenRouter`
(`tencent/hy4.1-flash --provider openrouter`).

**Why not nano-gpt:** the nano-gpt key (`HERMES_CUSTOM_NANO_GPT_API_KEY`) is set to
**ZDR-only** (`zdr_policy_source: api_key`) and `tencent/hy4.1-flash` has no ZDR route
there. Live probe 12-29 (both `Authorization: Bearer` and `x-api-key`): HTTP 403
`{"code":"zdr_provider_required","param":"provider.only", ...}`; its
`/api/models/tencent%2Fhy4.1-flash/providers` returns `providerDetails: []` ("This model
does not support provider selection"); every hy4.1-flash variant on nano-gpt
(`TEE/hy4.1-flash`, …) answers the same. GLM 5.3 Flash still works there because it HAS
ZDR routes. The model itself is sub-included on nano-gpt (1× input) — only the key's
Data-retention routing blocks it (nano-gpt.com/api/keys → Data retention routing →
Anonymized would enable the nano-gpt route; then swap the provider string back and
drop the `--provider openrouter`). OpenRouter serves the same id at the same list price
($0.035/$0.1405 per M, 1M ctx, vision+reasoning+tools) — the route the DSH HY4 profile has
used since 12-27 — and its model metadata declares `reasoning.supported_efforts:
['high','none']`, default `high`.

- `EFFORTS['tencent/hy4.1-flash'] = { levels: ['none','high'], def: 'high' }` — highest
  compatible level is the default; `none` = thinking off.
- `matchModel()` folds both `hy4.1-flash` and the legacy `glm-5.3-flash` id into the new
  pick; `send()` carries `legacyGlm` so a session still pinned to `z-ai/glm-5.3-flash`
  re-points through `session.mutate` on its next send instead of running GLM behind the
  Hy4.1 label (same shape as `legacyDeepSeek`). 134 sessions were pinned to plain
  `z-ai/glm-5.3-flash` (+6 uncensored) at switch time; the newest web-facing pin is
  11-16, so migration is lazy, one send each.
- Gate `gate_hy41.py` (scratch): served page carries the new option and no glm option;
  MODELS / EFFORTS / matchModel strings present; WS e2e `session.create` →
  `session.mutate model` → `reasoning high` → `prompt.submit` → `message.complete`
  text `HY41-OK`, zero error events; DB row `model=tencent/hy4.1-flash`,
  `billing_provider=custom`, `billing_base_url=https://openrouter.ai/api/v1`;
  probe session deleted.

## Smart approvals in the web UI (2026-12-31, user report: "stall the session")

**Symptom.** In a web-chat session a command smart-approval never appeared; the turn just sat
there until the approval timed out (~300 s) and did nothing.

**Root cause (code + repro).** The web client had no handler for the gateway's approval prompts:

- `public/index.html` `handleFrame()` only knew `proxy_event`, `event`, and replies to its own
  `rpc()` calls (`m.id && S.pending.has(m.id)`). A JSON-RPC server→client request — `method` +
  `id` — matched none of them and was dropped. `grep -n capabilit server.js public/index.html`
  was empty: the client never announced it could answer.
- The live stack is `hermes serve` (:9119) relaying `/api/ws` to the gateway. The gateway opens
  an approval as an **`approval.request` event** (`prompt_id`, `execution_generation`, `command`,
  `description`, `choices`, `jobs?`, `why?`, `effect?`, `file_diff?`), answered by
  `approval.respond {session_id, execution_generation, prompt_id, choice}`. The relay's
  `OldPromptWire` (hermes_cli/web_server_session_relay_prompts.py) translates that to the legacy
  **server-request frame** only for sockets that proved "old wire": the app's `prompt.submit`
  (no `submission_id`) is rewritten by `fix_up_old_shape()` → `prompts.mark_old()`. Old-wire
  requests look like `{"id":"relay-prompt-<prompt_id>","method":"approval","params":{session_id,
  request_id(=prompt_id), command, description, choices, timeout_s, edit, effect}}`; the answer
  is a response frame `{"id":"relay-prompt-…","result":{"choice":…}}`, which the relay turns
  into the gateway's `approval.respond` (filling `include` with every job the card listed).
- **Reload mid-approval**: a new socket is not yet old-wire, so the resume reply carries the
  pending prompts itself — `session.resume` → `prompts: [{kind:"approval", prompt_id,
  execution_generation, command, description, choices, …}]` (plus `open_requests: []`).

**Fix (`public/index.html`).**

- On `gateway.ready`: `client.capabilities {server_requests:true}` + client identity (the
  gateway's result lists 21 answerable server requests incl. `approval`).
- `handleFrame()`: `method` + `id` not in `S.pending` → `handleServerRequest()`: `approval` →
  `approvalArrived()` card; anything else → JSON-RPC error `-32601` straight back so the
  backend withdraws it at once instead of parking the turn.
- Approval card (`.msg.approval` → `.acard`): title per kind (command / access / network /
  schedule), description, `runs_on`, command in a `<pre>`, jobs list, `file_diff` in a
  `<details>`, effect line, why, and one button per `choices` entry (once / session / always /
  deny). Appended to `#stream` after the live bubble; answered → buttons disabled + label
  ("Approved once", "Allowed for this session", "Always allowed", "Denied"); `.done`.
- Answers: **old wire** → response frame `{jsonrpc:"2.0", id:<srq>, result:{choice}}`;
  **gateway wire** → `approval.respond {session_id, execution_generation, prompt_id, choice}`
  (+ `include` = all job indexes for an allow of a jobs card).
- Withdrawal: old wire `request.cancel` event (relay mint; reason is always `resolved` on the
  old wire) and gateway wire `approval.settled` event → card text "answered in another
  window" / "timed out — denied" / "session closed"; card stays as the record.
- Replay: `openSession()` and `rehydrateActive()` call
  `applyOpenRequests(sid, r.open_requests, r.prompts)` — cards keyed by `request_id`/
  `prompt_id` so a replay or event never doubles one; a card whose prompt is no longer listed
  is locked "no longer pending".
- Sidebar: `⚠` marker (`.apw`) on any row with a pending approval (`approvalPendingFor(s.id)`,
  main list + search results); `#turnHint` shows "waiting for your approval".
- Not covered: `clarify` prompts still get `-32601` from this client, i.e. unchanged behaviour
  (they wait out their own timeout if no other viewer answers).

**Evidence (2026-12-31, all against the deployed Tower container, `./redeploy.sh` then
`--check` CHAT CONTRACT OK, image `f1f8d938b94a…`).**

- `~/.hermes/cache/scratch/gate_approval_ui.py` (old wire, exact client behaviour):
  `caps -> 21 True`; `APPROVAL FRAME id=relay-prompt-7aa906b5… cmd='systemctl --user stop
  hermes-nonexistent-test.service' choices=['once','deny','session','always']`; `ANSWERED
  once`; tool result `"approval": "Command required approval (stop/restart system service)
  and was approved by the user."`; `APPROVAL-UI-GATE PASS` (13.0 s end-to-end).
- `gate_approval_reload.py` (reload mid-approval): socket A receives the approval srq and
  closes; socket B `session.resume` → `prompts: 1`, `open_requests: 0`; `approval.respond` →
  `{"status":"resolved"}`; `message.complete` 3.0 s later → `RELOAD-GATE PASS`.
- `~/.hermes/cache/scratch/uiharness/harness.js` (jsdom running the real `index.html`
  script): 18/18 PASS — boot with no JS errors, card for the server-request frame, exact
  command shown, 4 choice buttons, answer frame carries the srq id + choice, answered state
  locked, `approval.request` event card, `approval.respond` params
  (`prompt_id`/`execution_generation`/`choice`), `resolved` reply locks the card,
  `prompts[]` replay draws a card, `approval.settled` withdraws it, pending count/hint
  cleared, unknown server request answered `-32601`.
- Gate cleanup (corrected 12-31): the gates' `session.delete` RPC does NOT exist on the
  `hermes serve` gateway wire (it is a tui_gateway method) — the call answered an error the
  gate swallowed, and 7 probe sessions (`Run systemctl stop…`, `Run echo append…`, `#2 #3 #4`)
  were left in the list. They were deleted with the UI's own fenced path
  (`GET /api/session?id=` → `DELETE /api/session?id=&request_id=<64hex>&expected_revision=&
  expected_generation=`, 200 `{"ok":true,"deleted_ids":[…]}` ×7) and verified gone in
  `GET /api/sessions?…&archived=include` and `state.db`. Probe scripts must verify deletion
  against the list, not trust a bare RPC reply.

## Tokens/sec chip — desktop status-bar parity (2026-12-31, user order)

**Ask:** the Hermes desktop client shows a `42 t/s` stat for a session; the web chat did not.

**What the desktop actually shows** (`apps/desktop/src/lib/statusbar.tsx`): `tokensPerSecondLabel`
= `${Math.round(avg_tps)} t/s`, tooltip "Output tokens per second, averaged over the last 10
model calls" — `avg_tps` is `tokens_per_s` from `agent._api_latency_history` /
`_api_output_history` (both `deque(maxlen=10)`, output tokens ÷ latency over the last 10 API
calls; empty before the first completed call). Its `usageFromTick` rule: a partial tick never
zeroes a counter it did not carry.

**Web implementation (`public/index.html`).**

- `#tpsTag` chip in the topbar (right of `#topMeta`, visible on mobile too where `.meta` is
  hidden): `<span id="tpsTag" class="tps" hidden></span>`, `.topbar .tps` = green pill.
- `S.usage` Map (session id → `{avg_tps, avg_latency_s}`); `applyUsage(sid, payload)` reads
  `payload.usage.avg_tps` (session.usage frames nest the TUI view) or flat `tokens_per_s` /
  `avg_tps` (`session.stats`, `message.complete.usage`); `paintTps()` renders
  `Math.round(tps) + ' t/s'` with the desktop tooltip, hidden when no figure exists for the
  open session; absent/zero tps in a later tick keeps the previous value.
- Sources on the existing wire: `session.usage` events (one after every API call),
  `message.complete.usage` (turn end; `tui_usage` view), and `rpc('session.stats',
  {session_id})` on `openSession` / `rehydrateActive` (flat stats dict) — only an in-process
  agent carries the 10-call history, so a cold resumed session hides the chip until its next
  reply, exactly like the desktop's blank state.
- `paintTps()` also runs on new session / delete / session switch so the chip always reflects
  the open session.

**Evidence (12-31).**

- Live gateway probe (`~/.hermes/cache/scratch/probe_usage.py`): `session.usage` frame payload
  carries `usage.avg_tps = 0.4` + flat `tokens_per_s = 0.44`, `message.complete.usage.avg_tps =
  0.4`, `session.stats` → `tokens_per_s 0.44, avg_latency_s 94.17, api_calls 1` (probe session
  deleted via the fenced DELETE afterwards).
- `~/.hermes/cache/scratch/uiharness/tps_harness.js` (jsdom on the real page script): 12/12
  PASS — hidden at boot, `session.usage` → "42 t/s" + desktop tooltip, tps-less keep-alive frame
  keeps the value, `message.complete.usage` → "63 t/s", `session.stats` flat → "13 t/s", other
  session hidden, switch back restores, 0/null tps tick merges, fresh null-tps session hidden.
  Approval harness still 18/18.
- Deployed via `./redeploy.sh`; served build `a97cfe086de2` = local `index.html` sha;
  `--check` CHAT CONTRACT OK.
