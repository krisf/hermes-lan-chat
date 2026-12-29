#!/usr/bin/env bash
# SANCTIONED DEPLOY PATH for hermes-lan-chat.
# 2026-12-29: the container moved to Unraid Tower (192.168.0.123:8898) — this
# script still runs from the rig repo: build locally, ship image + env + data
# to Tower, recreate there, assert the contract. Text-only app: one listener
# (:8898), /data mount. The deploy ASSERTs the contract; a dropped flag FAILS LOUDLY.
#
#   ./redeploy.sh          build + ship to Tower + recreate + assert
#   ./redeploy.sh --check  assert the RUNNING container only (no rebuild) — used
#                          by the watchdog (~/.hermes/scripts/lan-chat-watch.py)
set -euo pipefail
cd "$(dirname "$0")"

TOWER=root@192.168.0.123
BASE=/mnt/cache/appdata/hermes-lan-chat
SSH=(ssh -o BatchMode=yes "$TOWER")
ENV_FILE="$HOME/.hermes/secrets/hermes-lan-chat.env"
DATA_SRC="$HOME/.hermes/lan-chat-data"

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
    c = http.client.HTTPConnection('192.168.0.123', 8898, timeout=8)
    c.request('GET', '/api/health', headers={'Authorization': 'Basic ' + auth})
    h = json.loads(c.getresponse().read())
except Exception as e:
    print('CHECK FAIL: proxy unreachable:', e); sys.exit(1)
bad = 0
if not h.get('ok'): print('CHECK FAIL: health not ok'); bad = 1
if not h.get('backend_reachable'): print('CHECK FAIL: backend unreachable'); bad = 1
print('health:', json.dumps({k: h.get(k) for k in ('ok','backend_reachable','secure_origin')}))
sys.exit(bad)
PY
}

structure_check() {
  local bad=0
  "${SSH[@]}" 'docker inspect hermes-lan-chat >/dev/null 2>&1' || { echo 'CHECK FAIL: container not running'; return 1; }
  "${SSH[@]}" 'docker port hermes-lan-chat 8898 >/dev/null 2>&1' || { echo 'CHECK FAIL: :8898 not published'; bad=1; }
  local mounts; mounts=$("${SSH[@]}" "docker inspect hermes-lan-chat --format '{{range .Mounts}}{{.Destination}}{{\"\n\"}}{{end}}'")
  echo "$mounts" | grep -qx '/data' || { echo 'CHECK FAIL: /data mount missing'; bad=1; }
  local st; st=$("${SSH[@]}" "docker inspect hermes-lan-chat --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}' 2>/dev/null")
  echo "container: $st"
  return $bad
}

if [ "${1:-}" = "--check" ]; then
  if structure_check && health_check; then echo 'CHAT CONTRACT OK'; exit 0; fi
  echo 'CHAT CONTRACT BROKEN'; exit 1
fi

docker build -t hermes-lan-chat:latest .
docker save hermes-lan-chat:latest | gzip | "${SSH[@]}" 'gunzip | docker load'

# Refresh the env file from the RUNNING Tower container (preserve EVERY app
# env var the container had — BACKEND included). Only docker/base builtins and
# removed voice vars are excluded. No live container → keep the file as-is.
python3 - <<'PY'
import json, os, subprocess
cmd = ['ssh', '-o', 'BatchMode=yes', 'root@192.168.0.123',
       'docker inspect hermes-lan-chat --format \'{{json .Config.Env}}\'']
try:
    out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, text=True)
    kv = dict(e.split('=', 1) for e in json.loads(out) if '=' in e)
except Exception:
    kv = {}
env_path = os.path.expanduser('~/.hermes/secrets/hermes-lan-chat.env')
BUILTIN = {'PATH', 'HOME', 'NODE_VERSION', 'YARN_VERSION'}
VOICE = {'MIC_URL', 'STT_URL', 'HTTPS_CERT', 'HTTPS_KEY', 'HTTPS_PORT', 'BRAIN_WS', 'BRAIN_HEALTH'}
keep = {k: v for k, v in kv.items() if k not in BUILTIN and k not in VOICE and not k.startswith('npm_')}
if keep:
    with open(env_path, 'w') as f:
        for k, v in sorted(keep.items()):
            f.write('%s=%s\n' % (k, v))
    os.chmod(env_path, 0o600)
    print('env file refreshed from Tower container:', sorted(keep))
else:
    print('env file kept as-is (no live container env merged)')
PY
[ -s "$ENV_FILE" ] || { echo 'CHECK FAIL: env file missing after merge'; exit 1; }

"${SSH[@]}" "mkdir -p $BASE/data"
cat "$ENV_FILE" | "${SSH[@]}" "cat > $BASE/hermes-lan-chat.env && chmod 600 $BASE/hermes-lan-chat.env"
tar -C "$DATA_SRC" -cf - . | "${SSH[@]}" "tar -C $BASE/data -xf -"
"${SSH[@]}" 'docker rm -f hermes-lan-chat 2>/dev/null || true'
"${SSH[@]}" "docker run -d --name hermes-lan-chat --restart unless-stopped \
  -p 8898:8898 \
  -v $BASE/data:/data \
  --env-file $BASE/hermes-lan-chat.env \
  hermes-lan-chat:latest"
sleep 4
structure_check
health_check
echo 'CHAT CONTRACT OK — chat http://192.168.0.123:8898 (Tower; voice removed)'
