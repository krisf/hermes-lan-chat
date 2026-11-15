#!/usr/bin/env bash
# Rebuild + recreate hermes-lan-chat with the voice stack.
# - Preserves gate creds from the RUNNING container (docker inspect) — nothing typed here.
# - Voice env: HTTPS cert (:8899, mic needs a secure origin), STT sidecar route, mic hint.
# - The STT sidecar itself is the separate systemd user unit `hermes-stt.service`.
set -euo pipefail
cd "$(dirname "$0")"

docker build -t hermes-lan-chat:latest .

python3 - <<'PY'
import json, os, subprocess
out = subprocess.check_output(
    ['docker','inspect','hermes-lan-chat','--format','{{json .Config.Env}}'],
    stderr=subprocess.DEVNULL).decode() if os.system('docker inspect hermes-lan-chat >/dev/null 2>&1')==0 else '[]'
kv = dict(e.split('=',1) for e in json.loads(out) if '=' in e)
env_path = os.path.expanduser('~/.hermes/secrets/hermes-lan-chat.env')
keep = {k: kv[k] for k in ('LAN_USER','LAN_PASS','CHAT_USER','CHAT_PASS','HTTPS_CERT','HTTPS_KEY') if k in kv}
keep.update({
    'MIC_URL': 'https://192.168.0.8:8899',
    'STT_URL': 'http://172.17.0.1:8321/transcribe',
})
with open(env_path, 'w') as f:
    for k, v in keep.items():
        f.write('%s=%s\n' % (k, v))
os.chmod(env_path, 0o600)
print('env file written:', env_path, list(keep))
PY

docker rm -f hermes-lan-chat 2>/dev/null || true
docker run -d --name hermes-lan-chat --restart unless-stopped \
  -p 8898:8898 -p 8899:8899 \
  -v "$PWD/certs:/certs:ro" \
  --env-file "$HOME/.hermes/secrets/hermes-lan-chat.env" \
  hermes-lan-chat:latest
sleep 2
curl -s http://127.0.0.1:8898/api/health; echo
