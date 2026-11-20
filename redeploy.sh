#!/usr/bin/env bash
# SANCTIONED DEPLOY PATH for hermes-lan-chat — recreate containers with THIS, never a
# bare `docker run`: voice needs TWO listeners (:8898 chat, :8899 mic HTTPS) + the
# certs mount, and a manual run that forgets them silently kills the mic on every
# phone (three silent outages came from that in Nov 2026). This script ends by
# ASSERTING the voice contract; a deploy that drops a flag FAILS LOUDLY instead.
#
#   ./redeploy.sh          build + recreate + assert
#   ./redeploy.sh --check  assert the RUNNING container only (no rebuild) — used by
#                          the watchdog (~/.hermes/scripts/lan-chat-watch.py)
set -euo pipefail
cd "$(dirname "$0")"

health_check() {
  python3 - <<'PY'
import base64, http.client, json, os, sys
env = {}
try:
    for line in open(os.path.expanduser('~/.hermes/secrets/hermes-lan-chat.env')):
        if '=' in line:
            k, v = line.strip().split('=', 1); env[k] = v
except OSError:
    print('CHECK FAIL: env file missing'); sys.exit(1)
auth = base64.b64encode(f"{env.get('CHAT_USER','')}:{env.get('CHAT_PASS','')}".encode()).decode()
try:
    c = http.client.HTTPConnection('127.0.0.1', 8898, timeout=8)
    c.request('GET', '/api/health', headers={'Authorization': 'Basic ' + auth})
    h = json.loads(c.getresponse().read())
except Exception as e:
    print('CHECK FAIL: proxy unreachable:', e); sys.exit(1)
bad = 0
if not h.get('ok'): print('CHECK FAIL: health not ok'); bad = 1
if not h.get('backend_reachable'): print('CHECK FAIL: backend unreachable'); bad = 1
if not h.get('https_ready', h.get('secure_origin')): print('CHECK FAIL: https cert not served'); bad = 1
if h.get('stt') != 'sidecar': print('CHECK FAIL: STT not on sidecar'); bad = 1
print('health:', json.dumps({k: h.get(k) for k in ('ok','backend_reachable','secure_origin','https_ready','stt','voice_brain')}))
sys.exit(bad)
PY
}

structure_check() {
  local bad=0
  docker inspect hermes-lan-chat >/dev/null 2>&1 || { echo 'CHECK FAIL: container not running'; return 1; }
  docker port hermes-lan-chat 8899 >/dev/null 2>&1 || { echo 'CHECK FAIL: :8899 (mic HTTPS) not published'; bad=1; }
  docker port hermes-lan-chat 8898 >/dev/null 2>&1 || { echo 'CHECK FAIL: :8898 not published'; bad=1; }
  local mounts; mounts=$(docker inspect hermes-lan-chat --format '{{range .Mounts}}{{.Destination}}
{{end}}')
  echo "$mounts" | grep -qx '/certs'   || { echo 'CHECK FAIL: /certs mount missing (mic HTTPS)'; bad=1; }
  echo "$mounts" | grep -qx '/metrics' || { echo 'CHECK FAIL: /metrics mount missing (turn logs)'; bad=1; }
  local st; st=$(docker inspect hermes-lan-chat --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}' 2>/dev/null)
  echo "container: $st"
  return $bad
}

if [ "${1:-}" = "--check" ]; then
  if structure_check && health_check; then echo 'VOICE CONTRACT OK'; exit 0; fi
  echo 'VOICE CONTRACT BROKEN'; exit 1
fi

docker build -t hermes-lan-chat:latest .

python3 - <<'PY'
import json, os, subprocess
out = subprocess.check_output(
    ['docker','inspect','hermes-lan-chat','--format','{{json .Config.Env}}'],
    stderr=subprocess.DEVNULL).decode() if os.system('docker inspect hermes-lan-chat >/dev/null 2>&1')==0 else '[]'
kv = dict(e.split('=',1) for e in json.loads(out) if '=' in e)
env_path = os.path.expanduser('~/.hermes/secrets/hermes-lan-chat.env')
# Preserve EVERY app env var the running container had (BACKEND included — the old
# keep-list dropped BACKEND and silently re-pointed the proxy at its default).
# Only docker/base-image builtins are excluded.
BUILTIN = {'PATH', 'HOME', 'NODE_VERSION', 'YARN_VERSION'}
keep = {k: v for k, v in kv.items() if k not in BUILTIN and not k.startswith('npm_')}
keep.update({
    'MIC_URL': 'https://192.168.0.8:8899',
    'STT_URL': 'http://172.17.0.1:8321/transcribe',
    'HTTPS_CERT': '/certs/cert.pem',
    'HTTPS_KEY': '/certs/key.pem',
})
with open(env_path, 'w') as f:
    for k, v in sorted(keep.items()):
        f.write('%s=%s\n' % (k, v))
os.chmod(env_path, 0o600)
print('env file written:', env_path, sorted(keep))
PY

mkdir -p metrics "$HOME/.hermes/lan-chat-data"
docker rm -f hermes-lan-chat 2>/dev/null || true
docker run -d --name hermes-lan-chat --restart unless-stopped \
  -p 8898:8898 -p 8899:8899 \
  -e PUBLIC_URL=https://chat.krisforbes.ca \
  -v "$PWD/certs:/certs:ro" \
  -v "$PWD/metrics:/metrics" \
  -v "$HOME/.hermes/lan-chat-data:/data" \
  --env-file "$HOME/.hermes/secrets/hermes-lan-chat.env" \
  hermes-lan-chat:latest
sleep 3
structure_check
health_check
echo 'VOICE CONTRACT OK — chat http://192.168.0.8:8898 · mic https://192.168.0.8:8899'
