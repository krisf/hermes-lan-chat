'use strict';
/* Pick-time resolution for the "Private Local Inference" entry.
 *
 * The house alias `qwen3.8-27b-local` always exists on :8180. The CAST auto
 * route `qwen3.8-27b:auto` exists only while the hy4 engine is serving that
 * config, so the pick must never depend on it: probe /v1/models, use :auto
 * when it is there, otherwise stay on the alias (the normal path).
 *
 * Cache is 60 s so a pick right after an engine swap still lands correctly
 * without hammering the engine on every switch.
 */

const LOCAL_PICK_MODEL = 'qwen3.8-27b-local';
const LOCAL_AUTO_MODEL = 'qwen3.8-27b:auto';

let cache = { at: 0, url: '', ok: false };

async function autoAvailable(url, { ttlMs = 60000, timeoutMs = 2500 } = {}) {
  const now = Date.now();
  if (cache.url === url && now - cache.at < ttlMs) return cache.ok;
  let ok = false;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json();
    ok = !!(j && Array.isArray(j.data) && j.data.some((m) => m && m.id === LOCAL_AUTO_MODEL));
  } catch (_) {
    ok = false;
  }
  cache = { at: now, url, ok };
  return ok;
}

/* Returns the model id to set for a picker value: unchanged for every other
 * model, auto-or-alias for the local entry. */
async function resolvePickModel(value, url, opts) {
  if (String(value || '').trim() !== LOCAL_PICK_MODEL) return value;
  const ok = await autoAvailable(url, opts).catch(() => false);
  return ok ? LOCAL_AUTO_MODEL : LOCAL_PICK_MODEL;
}

module.exports = { LOCAL_PICK_MODEL, LOCAL_AUTO_MODEL, autoAvailable, resolvePickModel };