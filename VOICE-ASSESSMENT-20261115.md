# Hermes Web Voice — Full Assessment & Improvement Plan
**Date:** 2026-11-15 · **Scope:** hermes-lan-chat (chat :8898 / mic :8899) + its gateway voice dependencies
**Method:** full code read (server.js, stt_sidecar.py, public/index.html, qwen3-tts plugin, gateway audio router), live probes, incident history, prior-session findings, current-landscape research. Read-only assessment — nothing was changed.

---

## 0. Executive summary

The voice stack is **fundamentally sound and already fast** — local STT at ~16× real-time, TTS first-audio in ~170 ms, a working call mode with barge-in, and a well-designed proxy. The problems are not the engines; they are:

1. **It keeps dying silently.** The mic origin is **down right now** (third incident of the same class in 12 days). No git, no deploy guard, no healthcheck, no monitoring.
2. **The conversation doesn't feel like a conversation.** The model doesn't know it's on a call (reads desktop-length markdown aloud), every turn pays a fixed 600 ms silence wait + batch transcription (~1 s dead air), and turn-taking uses raw energy thresholds instead of neural VAD/semantic endpointing.
3. **Mobile/access friction.** Per-device self-signed-CA installs, and switching apps ends the call.

**Recommendation: Option A — harden + upgrade the existing stack in 4 phases (~4–6 focused days).** Do NOT rewrite the chat UI or the proxy; they work. A Pipecat/LiveKit voice-layer rebuild (Option B) is the fallback if Phase 2 misses its latency gates. A full speech-native rewrite (Option C) is blocked today by GPU contention and data-posture rules — revisit later.

**Immediate action (Phase 0):** run `./redeploy.sh` to restore the mic origin, then put the repo under git with a deploy guard + watchdog so this class of outage cannot recur silently.

---

## 1. As-built architecture (verified live today)

```
Phone/laptop browser (HTTPS :8899, self-signed CA)
  │  mic → AudioWorklet → 16 kHz Int16 frames
  │  RMS VAD in JS (start .018 / stop .010 / 600 ms tail / 450 ms pre-roll)
  │  barge-in: RMS > .030 for 300 ms → {stop:true} + kill scheduled sources
  ▼
hermes-lan-chat container (node:22, server.js ~830 lines)
  ├─ gate: Basic auth → hc_gate cookie (30 d); WS tickets minted per upgrade
  ├─ REST  /api/audio/transcribe ──► STT sidecar (bridge-only, 172.17.0.1:8321)
  ├─ WS    /api/audio/speak-stream ──► gateway :9119 (ticket auth)
  ├─ WS    /api/audio/transcribe-stream ──► gateway (exists, UNUSED by UI)
  └─ JSON-RPC WS /api/ws ──► gateway :9119 (serve-ts)
                               │
STT sidecar: hermes-stt.service  │  faster-whisper small.en int8 CPU,
  .venv-stt (project-local),     │  beam 3, vad_filter, 6 threads, req_lock
  active since 11-14 16:23       │
                               ▼
Gateway speak-stream: SentenceChunker (min_len 10, idle flush ~2 s,
  markdown stripped) → qwen3-tts plugin → qwentts.cpp daemon :8234
  (Qwen3-TTS-0.6B CustomVoice ryan, CPU, MemorySwapMax=0, serial queue)
  → PCM 24 kHz streamed back → browser AudioContext scheduling
```

**Component inventory**

| Component | Where | State today |
|---|---|---|
| Chat proxy | container `hermes-lan-chat`, :8898 | up, **but :8899 + certs mount MISSING** (recreated 06:46–06:47 today without voice flags) |
| STT sidecar | `hermes-stt.service`, :8321 | healthy, `small.en` int8 CPU |
| TTS daemon | `hermes-tts-qwen3.service`, :8234 | healthy, qwen3-tts-0.6b, voice ryan |
| Gateway | serve-ts :9119 (install `5f0a1ff4045d044e`) | up; own STT dead (no faster_whisper in live env) — sidecar bypasses it |
| LLM | :8180 QFN-base, both R9700s | **100% busy on both cards** (sysfs gpu_busy_percent) → voice must stay CPU |
| CPU | Ryzen 9 9950X, 16C/32T | ample headroom (STT uses 6 threads) |

**Measured today (warm, via the real proxy path):**

| Stage | Measurement |
|---|---|
| Proxy `/api/health` | 2 ms; **`secure_origin:false`** ← mic dead right now |
| STT, 12.7 s clip → text | 0.72 / 0.82 / 0.75 s (RTFx ≈ 16–17×), transcript exact |
| TTS time-to-first-byte | 0.17–0.18 s |
| TTS sustained | RTFx 1.5–1.6 (audio generated faster than playback) |

**Typical call-turn latency budget (warm session, reasoning pinned none):**

| Stage | Cost |
|---|---|
| Trailing-silence endpoint (fixed) | 600 ms |
| WAV encode + base64 + POST + STT (2–4 s utterance) | ~400–700 ms |
| LLM TTFT (warm session) | ~300–800 ms |
| First sentence + TTS first audio | ~200–400 ms |
| **Total end-of-speech → first audio** | **~1.5–2.5 s** |
| Cold session first turn (84 k-char prompt prefill) | **~8 s** |

---

## 2. What's good — keep it

- **server.js design**: gate + cookie, per-upgrade WS tickets, bridge-only STT exposure, no secrets in client, `secure_origin` detection, clean WS pumping with backpressure. Sound; keep.
- **qwen3 TTS daemon**: 170 ms TTFB on CPU is excellent; streaming chunker already tuned (min_len 10, idle flush). Not the bottleneck. Keep.
- **faster-whisper small.en**: accurate, 16× RT on CPU. Keep as the offline/fallback engine even if streaming STT is added.
- **Call-mode skeleton**: worklet capture, pre-roll buffer, scheduled PCM playback with tap-to-interrupt, mute/speaker toggles, wake lock, reasoning-none pin with ⚡/🧠 override, graceful STT/TTS fallbacks. Good bones.
- **Gateway speak-stream**: markdown stripping, sentence chunking, barge-in stop, lease endpoints. Already production-shaped.
- **redeploy.sh**: correct (preserves creds from running container, sets both ports + certs). The problem is it's not the *only* deploy path.

---

## 3. Findings (ranked, with evidence)

### P0 — Reliability: the experience is down, and keeps dying silently

**F1. Mic origin down RIGHT NOW.** `docker inspect`: no `8899/tcp` mapping, no certs mount; `/api/health` → `secure_origin:false`. Container recreated today 06:46–06:47 without the voice flags. **Third incident of this class:**
- 11-03→11-14: STT dead 11 days — Hermes update GC'd the venv the unit pointed at (203/EXEC loop). Fixed 11-14 with project-local `.venv-stt`.
- 11-14: manual recreate dropped `-p 8899` + certs → mic dead.
- 11-15: same port-drop again.

**F2. No git.** `git rev-parse` → not a repository. Parallel sessions actively edit this repo (server.js + README touched today 06:47–06:50). No history, no rollback, no way to see who changed what. This is the root cause of the deploy drift.

**F3. No deploy guard.** `redeploy.sh` is correct but nothing enforces its use; a bare `docker run` silently produces a mic-less container. Dockerfile has **no HEALTHCHECK**; nothing validates `secure_origin:true` after a deploy.

**F4. No monitoring.** `/api/health` exists and is cheap, but nothing polls it. All three outages were silent — discovered by the user trying to talk, hours to days later.

**F5. Doc/helper drift.** README references `public/mic-setup.html` (CA onboarding helper) — **the file is gone**; `public/` contains only index.html. README still describes call mode as "next" in places though it shipped.

### P1 — Conversation quality

**F6. The model doesn't know it's in a voice call.** Call turns go through the normal composer with the full desktop system prompt; nothing marks them as spoken. Result: desktop-length markdown replies read aloud. This was identified in the 10-22 session ("hermes-relay has errors for voice… not a great app for voice" + the verbosity finding) and **the fix never landed** — `grep personality public/index.html` = 0 hits. Upstream has a personality mechanism (`hermes_cli/personality.py`, built-ins + `agent.personalities` overlays, `display.personality` global) but it's global-config, not per-call. **Biggest perceived-quality gap.**

**F7. ~1 s dead air every turn.** Fixed 600 ms trailing silence + batch STT (whole utterance transcribed after endpoint). The gateway's `transcribe-stream` WS exists and the proxy already bridges it, but: (a) the UI never uses it, (b) gateway live-STT supports only cloud providers (OpenAI/xAI/ElevenLabs realtime) + plugin opt-in — **no local streaming provider exists**. No speculative submit.

**F8. Energy-threshold turn-taking.** RMS VAD (0.018/0.010) and RMS barge-in (0.030/300 ms) are noise-sensitive and depend entirely on browser AEC for echo rejection — on Android speakerphone, AEC quality varies → false barge-ins or missed speech. No neural VAD, no semantic turn detection (humans endpoint on grammar/prosody, not silence).

**F9. Cold-start penalty, no session reuse.** `S.sessionId` is memory-only; every page reload creates a fresh session → ~8 s prefill on the first call turn. Within a page load calls reuse the session, but nothing persists it. Voice also inherits the full desktop agent prompt + tool surface — heavier than a casual voice chat needs.

**F10. Non-call auto-speak is batch.** `speakText()` waits for the entire reply, then synthesizes via `/api/audio/speak` — the streaming path is only used in call mode. Chat-mode auto-speak could start at sentence 1 while the reply is still generating.

### P2 — Access & mobile

**F11. Self-signed cert onboarding.** Every device must install the CA (and the helper page is missing, F5). The estate already has a proven real-cert pattern: ecobee.krisforbes.ca = CF grey CNAME → dyn → Unraid Caddy (dns-01 LE) → backend. The proxy already trusts `X-Forwarded-Proto: https` for `secure_origin`, so a Caddy-terminated real cert works with zero proxy changes.

**F12. App switch kills the call.** `visibilitychange → hidden` unconditionally calls `endCall()` (index.html:1303). On a phone, checking a notification ends the conversation. No PWA manifest, no keep-alive option, no background strategy.

**F13. Missing affordances.** No voice picker (daemon has 9 voices; config pins ryan), no push-to-talk mode (useful in noise), English-only STT (`small.en`), no wake word. All optional, but cheap ones exist.

### P3 — Code health & coupling

**F14. 2,185-line single-file UI**, all inline, no tests, no lint. Works, but every change is high-risk (and has caused regressions). The call layer (~560 lines) is a natural extraction boundary.

**F15. Upgrade coupling.** qwen3-tts plugin registers against internal Hermes TTSProvider API; serve-ts caches voice-component versions at boot (new components need one user-run restart); install workspaces are hash-named and GC-able (the 11-03 venv lesson). Any Hermes upgrade can silently break voice — currently nothing tests for that.

---

## 4. Options considered (nothing off the table)

### Option A — Harden + upgrade the existing stack ✅ RECOMMENDED
Keep proxy, TTS daemon, call skeleton, chat UI. Fix reliability, add a voice persona, replace energy VAD with Silero (WASM), add local streaming STT (sherpa-onnx) + semantic endpointing (Smart Turn v3), real TLS, PWA. Detail in §5.
- **Effort:** ~4–6 focused days, phased, each phase independently shippable + rollback-able.
- **Risk:** low. Every piece is additive; fallbacks stay in place.
- **Ceiling:** ~1.0–1.3 s end-of-speech→first-audio, natural turn-taking, zero-friction onboarding. That's competitive with cloud voice agents on LAN.

### Option B — Rebuild the voice layer on Pipecat / LiveKit (WebRTC)
Replace WS-audio + browser VAD with a LiveKit room: browser-native AEC3/AGC/NS, jitter buffers, UDP; Pipecat pipeline = local STT (sherpa-onnx) + Smart Turn + Hermes LLM + qwen3 TTS. Chat UI stays; the call button opens a WebRTC session.
- **Pros:** production-grade duplex/interruption handling; native mobile SDKs later; the framework owns the hard audio problems.
- **Cons:** self-hosted LiveKit server = one more service (Daily cloud violates the local-only posture); the Pipecat↔Hermes LLM bridge must preserve sessions/tools (wrap the gateway JSON-RPC or its OpenAI-compatible surface); rewrite of the call layer; new failure modes.
- **Effort:** ~1–2 weeks. **Trigger:** only if Option A Phase 2 misses its gates (speakerphone barge-in still unreliable, or p50 > 1.5 s).

### Option C — Full rewrite / speech-native model
New PWA frontend + dedicated voice backend, or an end-to-end speech model (Qwen3-Omni, Moshi, Ultravox).
- **Blocked today:** both R9700s at 100% with the main engine (measured) — Omni-30B-A3B thinker+talker needs ~40 GB+ VRAM and ROCm talker support is immature; a speech-native model loses Hermes' tools/memory/personality; rebuilding the chat UI throws away working software.
- **Verdict:** not now. Revisit when a GPU frees up or small omni models mature on ROCm. Keep as a watch item.

### Cloud realtime (upstream `voice-live` / GPT-Live)
The gateway already ships a GPT-Live WebRTC path (`/api/audio/voice-live/*`). **Ruled out by the data posture**: voice sessions carry estate/GC context (PROTECTED B) — audio and transcripts may not leave the LAN. Only ever acceptable for a sandboxed, tool-less persona, and only on explicit user decision. Same applies to cloud STT/TTS (ElevenLabs/OpenAI realtime) — the gateway supports them, we don't use them.

---

## 5. Recommended plan (Option A, phased)

### Phase 0 — Stop the bleeding (~1 h) 🔴 do first
1. `./redeploy.sh` → restores :8899 + certs; verify `/api/health` shows `secure_origin:true` and a real device mic works.
2. `git init` + commit everything (creds stay in `~/.hermes/secrets`, never in the tree); add `.gitignore` (.venv-stt, node_modules, certs, test artifacts).
3. **Deploy guard:** make `redeploy.sh` the only sanctioned path; add a post-deploy assertion (`secure_origin:true` + both ports + certs mount) that fails loudly; add `HEALTHCHECK` to the Dockerfile hitting `/api/health`.
4. **Watchdog cron** (no_agent, 5 min): poll proxy health + sidecar health + TTS models; Discord alert on any failure or `secure_origin:false` (reuse the discord-webhook.json pattern, UA header rule).
5. Restore or rewrite `mic-setup.html` (CA onboarding helper) — or make it obsolete via Phase 3.
- **Gate:** mic works from a phone; killing the container or dropping a port alerts within 5 min.
- **Rollback:** git revert + redeploy.sh.

### Phase 1 — Make it sound like a conversation (~½ day)
1. **Voice persona:** add a `voice` personality under `agent.personalities` (spoken-style: ≤2–3 short sentences by default, no markdown/lists/code read aloud, numbers and URLs spoken, ask before long explanations). Apply per-call — verify whether the gateway WS accepts a per-session overlay; if not, the call layer prepends a compact spoken-style instruction to each call turn (same pattern as upstream CLI voice mode). Restore on call end.
2. **Session reuse:** persist the call session id in localStorage; resume on next call instead of cold-creating (~8 s → ~0.5 s first turn after reload).
3. **Streaming auto-speak in chat mode:** switch `speakText()` to the existing speak-stream WS (first sentence plays while the reply generates).
4. **Voice picker:** small settings row → `tts-lease` with chosen voice (daemon already supports 9).
5. **Per-stage timing log:** client marks (endpoint→STT→first-token→first-audio) + server-side timings into a JSONL; `/api/health` extended with last-turn stats. This is the measurement backbone for Phase 2 gates.
- **Gate:** blind A/B — call replies spoken-length by default; cold-call TTFT measured and logged; no desktop markdown read aloud.

### Phase 2 — Natural turn-taking (~2–3 days)
1. **Silero VAD v5/v6 in the browser** (onnxruntime-web WASM, ~2 MB, worklet): replaces RMS for speech start/stop and barge-in detection. Keep RMS as fallback if WASM fails.
2. **Local streaming STT sidecar:** sherpa-onnx (actively maintained, Nov-2026 commits; CPU; built-in WebSocket server; streaming Zipformer or Parakeet-TDT-0.6b ONNX). Benchmark 2–3 candidates on a 20-clip corpus (real mic recordings + TTS-synthesized) for WER vs current small.en and partial-emission latency. Expose the gateway `transcribe-stream` contract through the proxy bridge; UI switches from batch POST to the stream, with batch fallback.
3. **Semantic endpointing:** Smart Turn v3 (pipecat-ai, BSD-2, open weights, CPU ONNX) decides "is the user done?" from audio+prosody instead of a fixed 600 ms tail. Target tail: 200–350 ms when the model says "complete", longer when "incomplete".
4. **Speculative submit (optional stretch):** on a stable partial prefix, pre-send to the LLM; cancel via `session.interrupt` if the final transcript diverges. Saves another ~300–500 ms.
- **Gate (measured, from Phase 1 logs):** p50 end-of-speech→first-audio ≤ 1.2 s; WER ≥ current on the clip corpus; speakerphone test: 20 turns with music/TV background → ≤1 false barge-in, no clipped utterances.
- **Rollback:** config flag per feature (VAD engine, STT endpoint, endpointer) — each falls back to today's behavior independently.

### Phase 3 — Zero-friction access & mobile (~1 day)
1. **Real TLS:** `chat.krisforbes.ca` (or similar) — CF grey CNAME → dyn → Unraid Caddy dns-01 LE cert → rig :8898, `X-Forwarded-Proto: https`. Proxy already honors it; mic works with **zero cert installs**. Keep the self-signed :8899 path as LAN fallback. (Pattern proven by ecobee.krisforbes.ca.)
2. **PWA:** manifest + icons + install prompt; optional "keep call alive when tab hidden" setting (default stays end-call for privacy; wake lock + audio playback keep the tab alive when enabled).
3. **Push-to-talk mode** (hold-to-speak button) for noisy environments — trivial on the existing capture path.
4. Optional: wake word (openWakeWord, local) — only if wanted.
- **Gate:** a fresh phone onboards with no cert installs; call survives an app switch with keep-alive on; PTT works.

### Phase 4 — Only if gates miss (later)
- **Option B** (LiveKit/Pipecat WebRTC voice layer) if Phase 2 speakerphone/latency gates fail.
- **GPU TTS upgrade** (Chatterbox-Turbo 350M MIT w/ paralinguistics, or Qwen3-TTS-1.7B) **only when a card is free** — never contend with the :8180 engine.
- Watch item: small speech-native omni models on ROCm (Option C) — reassess quarterly.

---

## 6. Standing constraints (do not violate)

- **Local-only:** no cloud STT/TTS/realtime for anything carrying estate/GC context (PROTECTED B posture).
- **Never restart serve-ts casually** — live sessions; voice-component changes that need a restart get batched into a user-run window.
- **CPU-first voice** while both R9700s serve the engine (measured 100% busy).
- **Never point systemd units at `installs/<hash>/environments/*`** — Hermes updates GC them (the 11-day STT outage).
- **Don't rewrite the chat UI or proxy** — they work; extract, don't replace.
- Parallel sessions edit this repo — after Phase 0, git is the coordination mechanism; re-read HEAD before every change.

## 7. Evidence appendix

```text
# 2026-11-15 ~07:00 EST, all read-only
docker inspect hermes-lan-chat  → ports 8898 only; mounts: none (no certs)
GET /api/health (authed)        → {"ok":true,"secure_origin":false,...}   [2 ms]
POST /api/audio/transcribe      → 12.7 s clip: 0.72/0.82/0.75 s, exact transcript
POST :8234/v1/audio/speech ×3   → TTFB 0.17/0.17/0.18 s; RTFx 1.53–1.61
GET :8321/health                → ok, small.en int8 cpu beam 3 vad_filter
systemctl hermes-stt            → active since 11-14 16:23, .venv-stt (fixed)
sysfs gpu_busy_percent          → card1=100 card2=100 card3(iGPU)=0
git rev-parse                   → fatal: not a git repository
public/                         → index.html ONLY (mic-setup.html missing)
grep personality index.html     → 0 hits (voice persona never landed)
gateway transcription_streaming → OpenAIRealtime/XAI/ElevenLabs sessions only; local: none
gateway audio.py                → speak-stream: SentenceChunker + stop/barge-in + leases (sound)
Dockerfile                      → no HEALTHCHECK; redeploy.sh correct but unenforced
Prior sessions: 10-22 hermes-relay rejected (voice errors) + verbosity finding;
                11-14 postmortem (venv GC + port drop); 11-15 port drop recurrence.
Research: sherpa-onnx (k2-fsa, active Nov-2026, streaming+Parakeet, CPU, WS server);
          Smart Turn v3.2 (pipecat-ai, BSD-2, open weights); Silero VAD WASM (~2 MB);
          TTS landscape 2026 (Qwen3-TTS ~97 ms streaming Apache-2.0; Chatterbox Turbo
          350M MIT; CosyVoice3 Apache; IndexTTS2/Fish license caveats);
          Qwen3-Omni (Apache-2.0, vLLM path, ~40 GB+ VRAM class).
```
