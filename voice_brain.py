#!/usr/bin/env python3
"""Voice BRAIN sidecar for hermes-lan-chat calls — server-side turn taking.

Replaces the browser's fixed-600ms/RMS endpoint with the stack production voice
agents use, ALL ON CPU (standing mandate: the R9700s serve the LLM, never voice):

  * Silero VAD v5 (2.3 MB ONNX)        — neural speech start/end, not energy
  * sherpa-onnx streaming zipformer    — live partial transcripts as you speak
  * Smart Turn v3.2 CPU ONNX (8.7 MB)  — semantic "is the turn finished?" gate,
                                         replaces fixed trailing-silence waits
  * faster-whisper (via the STT sidecar /transcribe) — exact FINAL transcript;
    the streaming model only feeds partials + speculative submits

Protocol (ws, one connection per call; the chat proxy bridges /api/voice):
  client -> JSON: {type:'start', sr} | {type:'speaking', on} | {type:'ptt', on:true/false}
                 {type:'reset'}
  client -> binary: Int16LE mono 16 kHz frames (~16 ms)
  brain  -> JSON: {type:'ready'|'speech_start'|'partial',text|'turn',text,reason,p,
                   endpoint_ms|'final',text,ms|'silence_drop'|'error',message}
  GET /health answers over the same port (websockets process_request hook).

Everything stays on this box (172.17.0.1 docker bridge only — never the LAN,
never the cloud; PROTECTED B posture). Model dir: ./models. Final transcription
is delegated to stt_sidecar.py (single whisper copy resident).
"""
import asyncio
import io
import json
import logging
import os
import struct
import sys
import threading
import time
import urllib.request
import wave

import numpy as np
import onnxruntime as ort
from transformers import WhisperFeatureExtractor
import sherpa_onnx
import websockets
from websockets.asyncio.server import serve

BASE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(BASE, "models")
BIND = os.environ.get("BRAIN_BIND", "172.17.0.1")
PORT = int(os.environ.get("BRAIN_PORT", "8322"))
SIDE_URL = os.environ.get("BRAIN_SIDE_URL", "http://172.17.0.1:8321/transcribe")

VAD_ON = float(os.environ.get("BRAIN_VAD_ON", "0.50"))
VAD_OFF = float(os.environ.get("BRAIN_VAD_OFF", "0.35"))
# while the call is playing TTS, echo leaks through browser AEC on speakerphones:
VAD_ON_SPEAK = float(os.environ.get("BRAIN_VAD_ON_SPEAK", "0.65"))
SILENCE_FAST_MS = float(os.environ.get("BRAIN_SILENCE_FAST", "550"))   # first smart-turn gate
SILENCE_MAX_MS = float(os.environ.get("BRAIN_SILENCE_MAX", "1600"))    # forced end without smart
SILENCE_DUMB_MS = float(os.environ.get("BRAIN_SILENCE_DUMB", "600"))   # policy if smart-turn missing
MIN_UTTER_MS = float(os.environ.get("BRAIN_MIN_UTTER", "250"))
MAX_UTTER_MS = float(os.environ.get("BRAIN_MAX_UTTER", "45000"))
PRE_ROLL_S = 0.9
CHUNK = 256          # silero v6 window @16k = 16 ms (512 silently returns ~0!)
SMART = os.path.join(MODELS, "smart-turn-v3.2-cpu.onnx")
SILERO = os.path.join(MODELS, "silero_vad.onnx")
ZF_DIR = os.path.join(MODELS, "zipformer-en")

log = logging.getLogger("voice-brain")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", stream=sys.stderr)

# ---------------- shared engines (loaded once) ---------------- ----------------

def _ort(path):
    so = ort.SessionOptions()
    so.inter_op_num_threads = 1
    so.intra_op_num_threads = 2
    return ort.InferenceSession(path, sess_options=so, providers=["CPUExecutionProvider"])


class Engines:
    def __init__(self):
        self.lock_vad = threading.Lock()
        self.lock_asr = threading.Lock()
        self.lock_smart = threading.Lock()
        self.vad = None
        self.asr = None
        self.smart = None
        self.fx = None
        self.info = {"vad": None, "asr": None, "smart_turn": None}

    def load(self):
        if os.path.exists(SILERO):
            self.vad = _ort(SILERO)
            self.info["vad"] = "silero-v6"
        enc = os.path.join(ZF_DIR, "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx")
        if os.path.exists(enc):
            self.asr = sherpa_onnx.OnlineRecognizer.from_transducer(
                tokens=os.path.join(ZF_DIR, "tokens.txt"),
                encoder=enc,
                decoder=os.path.join(ZF_DIR, "decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx"),
                joiner=os.path.join(ZF_DIR, "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx"),
                num_threads=4, sample_rate=16000, feature_dim=80,
                decoding_method="greedy_search",
                enable_endpoint_detection=False,  # turn policy is ours (smart gate), not sherpa's rules
            )
            self.info["asr"] = "zipformer-streaming"
        if os.path.exists(SMART):
            self.smart = _ort(SMART)
            self.fx = WhisperFeatureExtractor(chunk_length=8)
            self.info["smart_turn"] = "v3.2-cpu"
        log.info("engines: %s", self.info)


ENG = Engines()


def smart_predict(audio16: np.ndarray) -> float:
    """P(turn complete) over the last <=8 s of audio. ~40 ms on this 9950X."""
    if ENG.smart is None:
        return -1.0
    a = audio16[-8 * 16000:]
    with ENG.lock_smart:
        inp = ENG.fx(a, sampling_rate=16000, return_tensors="np", padding="max_length",
                     max_length=8 * 16000, truncation=True, do_normalize=True).input_features
        out = ENG.smart.run(None, {"input_features": inp.astype(np.float32)})[0][0].item()
    return float(out)


def whisper_final(pcm16: bytes) -> tuple[str, int]:
    """Batch faster-whisper via the STT sidecar (single resident whisper copy)."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
        w.writeframes(pcm16)
    import base64
    body = json.dumps({"data_url": "data:audio/wav;base64," + base64.b64encode(buf.getvalue()).decode(),
                       "mime_type": "audio/wav"}).encode()
    t0 = time.perf_counter()
    req = urllib.request.Request(SIDE_URL, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        j = json.loads(r.read())
    return (j.get("text") or j.get("transcript") or "").strip(), int((time.perf_counter() - t0) * 1000)


# ---------------- per-connection session ---------------- ----------------

class VoiceSession:
    def __init__(self, ws):
        self.ws = ws
        self.f32 = np.zeros(0, dtype=np.float32)     # unaligned silero feed
        self.ring = np.zeros(0, dtype=np.float32)    # last ~9 s (smart-turn window)
        self.pre = []                                 # (int16 array, t_ms) pre-roll
        self.utter = []                               # int16 chunks, current utterance
        self.utter_ms = 0.0
        self.silent_ms = 0.0
        self.voiced = False
        self.hot = 0
        self.smart_checked_at = -1.0                  # silent_ms of last smart check
        self.speaking = False
        self.ignore_until = time.perf_counter() + 0.4
        self.ptt = False
        self.h = np.zeros((2, 1, 128), dtype=np.float32)   # silero v5 combined RNN state
        self.c = None
        self.stream = None
        self.partial = ""
        self.partial_at = 0.0
        self.dead = False

    async def send(self, **obj):
        if self.dead:
            return
        try:
            await self.ws.send(json.dumps(obj))
        except Exception:  # noqa: BLE001
            self.dead = True

    # ---- silero ----
    def vad_prob(self, chunk: np.ndarray) -> float:
        if ENG.vad is None:
            rms = float(np.sqrt(np.mean(chunk * chunk)) + 1e-9)
            return 1.0 if rms > 0.02 else 0.0        # RMS fallback keeps the policy alive
        with ENG.lock_vad:
            out = ENG.vad.run(None, {"input": chunk.reshape(1, -1).astype(np.float32),
                                     "state": self.h,
                                     "sr": np.array(16000, dtype=np.int64)})
        prob = float(out[0][0][0])
        self.h = out[1]
        return prob

    # ---- asr ----
    def asr_reset(self):
        if ENG.asr is not None:
            with ENG.lock_asr:
                self.stream = ENG.asr.create_stream()
        self.partial = ""

    def asr_feed(self, pcm: np.ndarray) -> str:
        if ENG.asr is None or self.stream is None:
            return self.partial
        with ENG.lock_asr:
            self.stream.accept_waveform(16000, pcm.astype(np.float32) / 32768.0)
            while ENG.asr.is_ready(self.stream):
                ENG.asr.decode_stream(self.stream)
            return str(ENG.asr.get_result(self.stream)).strip()
        # NOTE: returns the text; the caller stores it into self.partial when the
        # partial-event throttle allows — do NOT assign self.partial here.

    # ---- utterance lifecycle ----
    def start_utter(self):
        self.utter = [a for a, _ in self.pre]
        self.utter_ms = sum(len(a) for a in self.utter) / 16.0
        self.pre = []
        self.silent_ms = 0.0
        self.smart_checked_at = -1.0
        self.asr_reset()
        if self.utter and ENG.asr is not None:
            # the new stream must see the pre-roll audio or the head is lost
            self.partial = self.asr_feed(np.concatenate(self.utter))

    async def emit_turn(self, reason: str, p: float, endpoint_ms: float):
        text = self.partial
        utter_ms = self.utter_ms
        log.info("turn reason=%s p=%.2f utter=%.0fms endpoint=%.0fms partial=%r",
                 reason, p, utter_ms, endpoint_ms, text[:80])
        # An empty streaming text must never become a speculative turn: the client
        # has nothing to send and a hallucinated "" wastes a round-trip. Deliver it
        # as a bare whisper FINAL instead (the classic batch path, minus the wait).
        if text:
            await self.send(type="turn", text=text, reason=reason, p=round(p, 3),
                            endpoint_ms=round(endpoint_ms), utter_ms=round(utter_ms))
        else:
            await self.send(type="turn_hold", reason=reason,
                            endpoint_ms=round(endpoint_ms), utter_ms=round(utter_ms))
        # final pass (whisper) on the audio captured up to the turn point
        pcm = b"".join(a.tobytes() for a in self.utter)
        self.start_next_utterance()
        if len(pcm) < int(MIN_UTTER_MS * 32):
            await self.send(type="silence_drop")   # clears any client hold state too
            return
        try:
            text_f, ms_f = await asyncio.to_thread(whisper_final, pcm)
            await self.send(type="final", text=text_f, ms=ms_f)
        except Exception as e:  # noqa: BLE001
            log.warning("whisper final failed: %s", e)
            await self.send(type="error", message="final transcription failed: " + str(e)[:120])

    def start_next_utterance(self):
        # audio after a turn belongs to the NEXT utterance (user may keep talking)
        self.voiced = False
        self.utter = []
        self.utter_ms = 0.0
        self.silent_ms = 0.0
        self.smart_checked_at = -1.0
        self.asr_reset()

    # ---- feed loop ----
    async def feed(self, data: bytes):
        now = time.perf_counter()
        pcm = np.frombuffer(data, dtype=np.int16)
        if now < self.ignore_until:
            return
        f = pcm.astype(np.float32) / 32768.0
        self.ring = np.concatenate([self.ring, f])[-9 * 16000:]
        self.f32 = np.concatenate([self.f32, f])
        frames_ms = len(pcm) / 16.0
        while self.f32.shape[0] >= CHUNK:
            chunk, self.f32 = self.f32[:CHUNK], self.f32[CHUNK:]
            prob = self.vad_prob(chunk)
            gate = VAD_ON_SPEAK if self.speaking else VAD_ON
            voiced_now = prob >= (gate if not self.voiced else VAD_OFF)
            int_chunk = (chunk * 32767.0).astype(np.int16)
            if self.voiced:
                self.utter.append(int_chunk)
                self.utter_ms += CHUNK / 16.0
                newp = self.asr_feed(int_chunk)
                if newp and newp != self.partial and now - self.partial_at > 0.2:
                    self.partial = newp
                    self.partial_at = now
                    await self.send(type="partial", text=newp)
                elif newp != self.partial:
                    # keep text current for the turn payload even while throttled,
                    # but do not bump partial_at (event-rate stays human)
                    self.partial = newp
                # ---- turn policy ----
                if prob < VAD_OFF:
                    self.silent_ms += CHUNK / 16.0
                else:
                    self.silent_ms = 0.0
                if not self.ptt and self.utter_ms >= MIN_UTTER_MS:
                    words = len(self.partial.split())
                    if self.silent_ms >= SILENCE_MAX_MS:
                        await self.emit_turn("silence_max", -1, self.silent_ms)
                    elif self.silent_ms >= SILENCE_FAST_MS and self.smart_checked_at < 0:
                        p = await asyncio.to_thread(smart_predict, self.ring) if ENG.smart else -1.0
                        self.smart_checked_at = self.silent_ms
                        if ENG.smart is None:
                            await self.emit_turn("silence", p, self.silent_ms)
                        elif p > 0.5 and words >= 2:
                            # commit only if the smart gate says done AND the stream has
                            # real words; a pause after two words ("can you | check")
                            # must NOT split unless the model is confident the THOUGHT
                            # is complete
                            await self.emit_turn("smart", p, self.silent_ms)
                    elif 0 <= self.smart_checked_at < self.silent_ms \
                            and self.silent_ms - self.smart_checked_at >= 300:
                        p = await asyncio.to_thread(smart_predict, self.ring)
                        self.smart_checked_at = self.silent_ms
                        if ENG.smart and p > 0.5 and words >= 2:
                            await self.emit_turn("smart_late", p, self.silent_ms)
                    if self.utter_ms >= MAX_UTTER_MS:
                        await self.emit_turn("max_len", -1, self.silent_ms)
            else:
                self.pre.append((int_chunk, now))
                cap = int(PRE_ROLL_S * 1000 / (CHUNK / 16.0))
                if len(self.pre) > cap:
                    self.pre.pop(0)
                self.hot = self.hot + 1 if prob >= gate else 0
                onset_ok = self.hot >= 2 or self.ptt
                if onset_ok and (not self.speaking or prob >= VAD_ON_SPEAK):
                    self.voiced = True
                    if self.utter_ms == 0:
                        # NO ignore-window here: it ate the head of every utterance.
                        # Echo protection is the 'speaking' gate above + the browser's
                        # own ignoreUntil (frames are not even sent during TTS tails).
                        await self.send(type="speech_start", prob=round(prob, 3))
                        self.start_utter()
                        self.hot = 0
        _ = frames_ms


async def handler(ws):
    sess = VoiceSession(ws)
    await sess.send(type="ready", **ENG.info)
    try:
        async for msg in ws:
            if isinstance(msg, (bytes, bytearray)):
                await sess.feed(bytes(msg))
                continue
            try:
                m = json.loads(msg)
            except Exception:  # noqa: BLE001
                continue
            t = m.get("type")
            if t == "start":
                sess.ignore_until = 0.0   # browser manages its own echo guard
            elif t == "speaking":
                on = bool(m.get("on"))
                sess.speaking = on
                if not on:
                    sess.ignore_until = time.perf_counter() + 0.4   # tail echo guard
                    sess.h = np.zeros((2, 1, 128), dtype=np.float32)
            elif t == "ptt":
                on = bool(m.get("on"))
                sess.ptt = on
                if not on and sess.voiced and sess.utter_ms >= MIN_UTTER_MS:
                    await sess.emit_turn("ptt", -1, 0)
                elif not on:
                    sess.start_next_utterance()
            elif t == "reset":
                sess.start_next_utterance()
                sess.pre = []
                sess.ignore_until = time.perf_counter() + 0.3
    except websockets.ConnectionClosed:
        pass
    finally:
        sess.dead = True


async def health_conn(connection, request):
    from websockets.asyncio.server import Response
    from websockets.datastructures import Headers
    if request.path == "/health":
        body = json.dumps({"ok": True, "engines": ENG.info,
                           "policy": {"vad_on": VAD_ON, "vad_speak": VAD_ON_SPEAK,
                                      "silence_fast": SILENCE_FAST_MS, "silence_max": SILENCE_MAX_MS,
                                      "smart": ENG.smart is not None}}).encode()
        return Response(200, reason_phrase="OK",
                        headers=Headers([("Content-Type", "application/json")]), body=body)
    return None


async def main():
    ENG.load()
    async with serve(handler, BIND, PORT, process_request=health_conn,
                     max_size=2 ** 20, compression=None, ping_interval=20):
        log.info("voice brain on %s:%s", BIND, PORT)
        await asyncio.get_running_loop().create_future()   # run forever


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
