#!/usr/bin/env bash
# Dashboard native voice round-trip probe (the contract hermes-relay + any
# native Android client uses): login -> POST /api/audio/speak -> feed the
# returned audio back through POST /api/audio/transcribe -> compare text.
# Run AFTER a serve-ts restart to confirm the av/faster_whisper STT fix landed.
# NOTE: /api/audio/transcribe loads the faster-whisper model on first call in
# a fresh serve-ts process — first transcribe can take ~60-120 s; that is
# model warmup, not failure.
set -euo pipefail
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
set -a; source ~/.hermes/secrets/hermes-lan-chat.env; set +a
B=${DASH:-http://100.120.40.115:9119}
TXT="The quick brown fox jumps over the lazy dog."

code=$(curl -s -o "$W/login.json" -w "%{http_code}" -m 10 -c "$W/ck" -X POST "$B/auth/password-login" \
  -H 'Content-Type: application/json' \
  -d "{\"provider\":\"basic\",\"username\":\"$LAN_USER\",\"password\":\"$LAN_PASS\"}")
echo "login            -> $code  (want 200; body is JSON {provider:'basic',...} — HTTP basic 422s)"
[ "$code" = 200 ] || exit 1

code=$(curl -s -o "$W/speak.json" -w "%{http_code}" -m 60 -b "$W/ck" -X POST "$B/api/audio/speak" \
  -H 'Content-Type: application/json' -d "{\"text\":\"$TXT\"}")
echo "TTS /speak       -> $code  (want 200)"
python3 - "$W" "$TXT" <<'EOF'
import json, base64, sys
w, txt = sys.argv[1], sys.argv[2]
d = json.load(open(f"{w}/speak.json"))
du = d.get("data_url") or ""
b = base64.b64decode(du.split(",", 1)[1]) if du else (
    base64.b64decode(d["audio_base64"]) if d.get("audio_base64") else None)
if not b:
    print("TTS FAIL:", str(d)[:200]); sys.exit(1)
open(f"{w}/out.aud", "wb").write(b)
mime = d.get("mime_type") or ("audio/wav" if b[:4] == b"RIFF" else "audio/ogg")
print(f"TTS audio        : {len(b)} bytes {mime}")
json.dump({"data_url": f"data:{mime};base64," + base64.b64encode(b).decode(),
           "mime_type": mime}, open(f"{w}/tr.json", "w"))
EOF

code=$(curl -s -o "$W/tr.json.out" -w "%{http_code}" -m 300 -b "$W/ck" -X POST "$B/api/audio/transcribe" \
  -H 'Content-Type: application/json' --data @"$W/tr.json")
echo "STT /transcribe  -> $code  (400 metadata_errors = serve-ts still running pre-fix av; restart it)"
head -c 300 "$W/tr.json.out"; echo
ws=$(curl -s -o "$W/tk" -w "%{http_code}" -m 10 -b "$W/ck" -X POST "$B/api/auth/ws-ticket")
echo "ws-ticket        -> $ws  (want 200; speak-stream WS rides ?ticket=)"
grep -qi "quick brown fox" "$W/tr.json.out" && echo "VERDICT: voice backend GREEN" || echo "VERDICT: STT leg not confirmed — see transcribe body above"
