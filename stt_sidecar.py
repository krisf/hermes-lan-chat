#!/usr/bin/env python3
"""Tiny CPU STT sidecar for hermes-lan-chat.

The gateway's built-in faster-whisper path is pinned to an av version that
breaks on this box's Python 3.14 (av 19 dropped metadata_errors; module is
cached in the long-lived serve process), and we must NOT restart serve-ts --
the live agent session runs inside it. So the chat proxy forwards
/api/audio/transcribe here instead. Same venv as serve (faster-whisper
installed + audio.py patched, av 18.1.0), fresh process -> picks up the fix.

API:
  GET  /health      -> {"ok":true,"model":"small","loaded":bool}
  POST /transcribe  -> {"text": "..."}
      body: {"data_url": "data:audio/webm;base64,..."} or raw audio bytes

Listens on 127.0.0.1 only (the docker bridge host-gateway route reaches it;
LAN clients do not). stdlib http.server, single worker thread (CPU whisper is
the bottleneck anyway -> requests queue instead of thrashing cores).
"""
import base64
import json
import os
import re
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL_NAME = os.environ.get("STT_MODEL", "small")
PORT = int(os.environ.get("STT_PORT", "8321"))
COMPUTE = os.environ.get("STT_COMPUTE", "int8")
# 172.17.0.1 = docker bridge gateway: reachable from the chat container, not from the LAN
BIND = os.environ.get("STT_BIND", "172.17.0.1")

model = None
model_lock = threading.Lock()
req_lock = threading.Lock()

MIME_EXT = {
    "webm": ".webm", "wav": ".wav", "wave": ".wav", "mpeg": ".mp3", "mp3": ".mp3",
    "mp4": ".m4a", "m4a": ".m4a", "aac": ".aac", "ogg": ".ogg", "flac": ".flac",
    "x-m4a": ".m4a", "3gpp": ".3gp", "amr": ".amr", "opus": ".opus",
}


def ensure_model():
    global model
    if model is None:
        with model_lock:
            if model is None:
                from faster_whisper import WhisperModel
                model = WhisperModel(MODEL_NAME, device="cpu", compute_type=COMPUTE)
    return model


def transcribe_bytes(raw: bytes, mime_hint: str = "") -> str:
    ext = ".wav"
    m = re.search(r"audio/([\w.+-]+)", mime_hint or "")
    if m:
        ext = MIME_EXT.get(m.group(1).lower(), ".wav")
    fd, path = tempfile.mkstemp(suffix=ext)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
        m = ensure_model()
        with req_lock:
            segs, _info = m.transcribe(path, beam_size=3, vad_filter=True)
            return " ".join(s.text.strip() for s in segs).strip()
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"ok": True, "model": MODEL_NAME, "loaded": model is not None})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/transcribe":
            self._send(404, {"error": "not found"})
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > 64 * 1024 * 1024:
                self._send(400, {"error": "bad content length"})
                return
            body = self.rfile.read(n)
            ctype = self.headers.get("Content-Type", "")
            mime_hint = ctype
            if ctype.startswith("application/json"):
                j = json.loads(body)
                du = j.get("data_url", "")
                mime_hint = j.get("mime_type") or du
                if not du:
                    self._send(400, {"error": "data_url required"})
                    return
                raw = base64.b64decode(du.split(",", 1)[1] if "," in du[:64] else du)
            else:
                raw = body
            text = transcribe_bytes(raw, mime_hint)
            self._send(200, {"text": text, "transcript": text})
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": f"{type(e).__name__}: {e}"})

    def log_message(self, fmt, *args):  # quiet
        sys.stderr.write("stt: " + (fmt % args) + "\n")


if __name__ == "__main__":
    threading.Thread(target=lambda: ensure_model(), daemon=True).start()  # prewarm
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    print(f"stt sidecar on {BIND}:{PORT} model={MODEL_NAME} compute={COMPUTE}", flush=True)
    srv.serve_forever()
