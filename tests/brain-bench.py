#!/usr/bin/env python3
"""Phase-2 gate bench: conversational clips through the voice brain.

Synthesizes realistic call sentences with the local qwen3 TTS daemon (CPU),
inserts thinking pauses, streams them into voice_brain at 1.5x realtime and
scores the three acceptance gates:

  1. one commit per complete sentence (no fragmenting at thinking pauses)
  2. endpoint -> turn latency well under the classic 600 ms + batch behaviour
  3. WER of the whisper FINAL vs the written source text (must not regress)

Run:  .venv-stt/bin/python tests/brain-bench.py [--url ws://172.17.0.1:8322]
"""
import asyncio
import io
import json
import time
import re
import sys
import urllib.request
import wave

import numpy as np
import websockets

TTS = "http://127.0.0.1:8234/v1/audio/speech"
BRAIN = "ws://172.17.0.1:8322"

# (label, [(segment, trailing_silence_s), ...], expected_full_text)
CASES = [
    ("weather", [("Can you check the weather for tomorrow?", 0)], "can you check the weather for tomorrow"),
    ("lights", [("Turn off the living room lights please", 0)], "turn off the living room lights please"),
    ("remind", [("Remind me to call mom about the invoice tonight", 0)], "remind me to call mom about the invoice tonight"),
    ("email", [("Send Anne an email about the roof estimate", 0)], "send anne an email about the roof estimate"),
    ("music", [("Play some jazz in the kitchen", 0)], "play some jazz in the kitchen"),
    ("thermo", [("Set the basement temperature to eighteen degrees", 0)], "set the basement temperature to eighteen degrees"),
    ("pause-mid", [("Can you look up", 0.7), ("the meeting notes from friday", 0)],
     "can you look up the meeting notes from friday"),
    ("pause-book", [("I want to book", 0.75), ("a table for two on saturday night", 0)],
     "i want to book a table for two on saturday night"),
    ("pause-opinion", [("What do you think about", 0.8), ("moving the deck party to sunday", 0)],
     "what do you think about moving the deck party to sunday"),
    ("hesitation", [("Turn on the patio fan", 1.35)], "turn on the patio fan"),
]


def synth(text: str) -> np.ndarray:
    body = json.dumps({"model": "qwen3-tts", "input": text, "voice": "serena"}).encode()
    req = urllib.request.Request(TTS, data=body, headers={"Content-Type": "application/json"})
    raw = b""
    for _ in range(3):   # the daemon intermittently returns short/empty audio under load
        with urllib.request.urlopen(req, timeout=120) as r:
            raw = r.read()
        if len(raw) > 24000 * 2:   # >= 0.5 s of s16le @24k
            break
        time.sleep(1.5)
    if len(raw) < 24000 * 2:
        raise RuntimeError(f"TTS returned silence for {text!r}")
    a = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0   # daemon = raw s16le mono 24k
    n = int(len(a) * 16000 / 24000)
    return np.interp(np.linspace(0, len(a) - 1, n), np.arange(len(a)), a)


def build_clip(segs):
    parts = [np.zeros(int(1.2 * 16000), np.float32)]   # leading silence (settle)
    for seg, sil in segs:
        parts.append(synth(seg))
        if sil:
            parts.append(np.zeros(int(sil * 16000), np.float32))
    parts.append(np.zeros(int(2.0 * 16000), np.float32))   # tail: forces end-of-turn
    a = np.concatenate(parts)
    a = a / max(1e-6, np.abs(a).max()) * 0.9
    return (a * 32767).astype(np.int16)


def norm_words(s):
    return re.findall(r"[a-z0-9']+", s.lower())


def wer(ref, hyp):
    r, h = norm_words(ref), norm_words(hyp)
    d = np.zeros((len(r) + 1, len(h) + 1), int)
    d[:, 0] = np.arange(len(r) + 1)
    d[0, :] = np.arange(len(h) + 1)
    for i in range(1, len(r) + 1):
        for j in range(1, len(h) + 1):
            d[i, j] = min(d[i-1, j] + 1, d[i, j-1] + 1, d[i-1, j-1] + (r[i-1] != h[j-1]))
    return d[len(r), len(h)] / max(1, len(r))


async def one(name, pcm, gold):
    ev = []
    t0 = None
    async with websockets.connect(BRAIN, max_size=2**22) as ws:
        async def recv():
            nonlocal t0
            while True:
                try:
                    m = json.loads(await asyncio.wait_for(ws.recv(), 4))
                except (asyncio.TimeoutError, websockets.ConnectionClosed):
                    return
                ev.append(m)
        r = asyncio.create_task(recv())
        await ws.send(json.dumps({"type": "start", "sr": 16000}))
        N = 256
        t0 = asyncio.get_running_loop().time()
        for i in range(0, len(pcm), N):
            await ws.send(pcm[i:i+N].tobytes())
            await asyncio.sleep(N / 16000 / 1.5)
        await asyncio.sleep(3.5)
        r.cancel()
    turns = [e for e in ev if e["type"] in ("turn", "turn_hold")]
    finals = [e for e in ev if e["type"] == "final"]
    # endpoint time = when the clip speech actually ended (streamed): wall = clip_dur/1.5
    speech_end = len(pcm) / 16000 / 1.5   # includes the 2s tail
    best_final = max(finals, key=lambda e: len(e.get("text", ""))) if finals else None
    combined = " ".join(e.get("text", "") for e in turns)
    w_turn = wer(gold, combined)
    w_final = wer(gold, best_final["text"]) if best_final else 1.0
    lat = [round(e["endpoint_ms"]) for e in turns]
    print(f"{name:12s} turns={len(turns)} reasons={[e['reason'] for e in turns]} "
          f"endpoint_ms={lat} wer(turn-text)={w_turn:.2f} wer(final)={w_final:.2f} "
          f"final_ms={[e['ms'] for e in finals]}")
    print(f"             gold : {gold}")
    print(f"             turns: {' | '.join(e.get('text','') for e in turns)}")
    return dict(name=name, turns=len(turns), lat=lat, w_turn=w_turn, w_final=w_final,
                reasons=[e['reason'] for e in turns])


async def main():
    for a in sys.argv[1:]:
        if a.startswith("--url"):
            globals()["BRAIN"] = a.split("=", 1)[1] if "=" in a else BRAIN
    rows = []
    for case in CASES:
        pcm = build_clip(case[1])
        rows.append(await one(case[0], pcm, case[2]))
    ok = all(r["turns"] == (2 if r["name"].startswith("pause") or r["name"] == "hesitation" else 1) for r in rows)
    wmax = max(r["w_final"] for r in rows)
    print(f"\nSUMMARY: single-commit={ok}  max_wer(final)={wmax:.2f}  "
          f"endpoint latencies={sorted(x for r in rows for x in r['lat'])}")


asyncio.run(main())
