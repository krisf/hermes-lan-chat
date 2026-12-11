#!/usr/bin/python3
"""Hermes command TTS provider: Alibaba/QwenCloud Token Plan speech synthesis.

The Token Plan is NOT OpenAI-compatible for audio (/compatible-mode/v1/audio/speech
returns 404). This provider calls the native SpeechSynthesizer endpoint directly:

  POST https://token-plan.maas.qwencloudapi.com/api/v1/services/audio/tts/SpeechSynthesizer
  -> output.audio.url (expiring) -> GET -> bytes written to the staged output path.

The key is read from ~/.hermes/.env (ALIBABA_TOKEN_PLAN_API_KEY) because Hermes
scrubs provider credentials from command-provider child environments. It is never
logged. Prices as of 2026-12: qwen-audio-3.0-tts-plus = $0.20 / 10k characters.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ENDPOINT = "https://token-plan.maas.qwencloudapi.com/api/v1/services/audio/tts/SpeechSynthesizer"
DEFAULT_MODEL = "qwen-audio-3.0-tts-plus"
DEFAULT_VOICE = "longanhuan_v3.6"
SAMPLE_RATE = 24000
FORMATS = {"mp3", "wav", "ogg", "opus", "flac", "m4a", "aac", "amr"}


def env_key(env_path: Path) -> str:
    key = os.environ.get("ALIBABA_TOKEN_PLAN_API_KEY")
    if key:
        return key
    try:
        text = env_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise RuntimeError(f"cannot read {env_path}: {exc}") from exc
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        name, _, value = line.partition("=")
        if name.strip() == "ALIBABA_TOKEN_PLAN_API_KEY":
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            if value:
                return value
    raise RuntimeError(f"ALIBABA_TOKEN_PLAN_API_KEY not found in {env_path}")


def post_json(url: str, payload: dict, key: str, timeout: int = 45) -> dict:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": "Bearer " + key,
            "Content-Type": "application/json",
            "User-Agent": "hermes-alibaba-token-plan-tts/1.0",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8", "replace"))


def download(url: str, destination: Path, timeout: int = 60) -> int:
    req = urllib.request.Request(url, headers={"User-Agent": "hermes-alibaba-token-plan-tts/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as response, destination.open("wb") as out:
        size = 0
        while True:
            chunk = response.read(65536)
            if not chunk:
                break
            size += len(chunk)
            out.write(chunk)
    if size == 0:
        raise RuntimeError("audio download was empty")
    return size


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--text-path", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--format", default="mp3")
    parser.add_argument("--voice", default=DEFAULT_VOICE)
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--env-path", default=str(Path.home() / ".hermes" / ".env"))
    args = parser.parse_args()

    fmt = args.format.lower().lstrip(".")
    if fmt not in FORMATS:
        print(f"unsupported format {fmt!r}", file=sys.stderr)
        return 2

    text = Path(args.text_path).read_text(encoding="utf-8")
    if not text.strip():
        print("empty text", file=sys.stderr)
        return 2

    key = env_key(Path(args.env_path))
    payload = {
        "model": args.model,
        "input": {
            "text": text,
            "voice": args.voice or DEFAULT_VOICE,
            "format": fmt,
            "sample_rate": SAMPLE_RATE,
        },
    }

    result = None
    last_error = None
    for attempt in range(2):
        try:
            result = post_json(ENDPOINT, payload, key)
            break
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "replace")[:300]
            last_error = f"HTTP {exc.code}: {body}"
            if exc.code not in (429, 500, 502, 503, 504):
                break
        except (urllib.error.URLError, TimeoutError, ValueError) as exc:
            last_error = f"{type(exc).__name__}: {exc}"
        if attempt == 0:
            time.sleep(2)
    if result is None:
        print(f"synthesis failed: {last_error}", file=sys.stderr)
        return 1

    url = ((result.get("output") or {}).get("audio") or {}).get("url")
    if not url:
        print(f"no audio url in response: {json.dumps(result)[:300]}", file=sys.stderr)
        return 1

    destination = Path(args.output)
    destination.parent.mkdir(parents=True, exist_ok=True)
    try:
        size = download(url, destination)
    except Exception as exc:
        print(f"download failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    print(f"alibaba-tts: {size} bytes, {len(text)} chars, model={args.model}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
