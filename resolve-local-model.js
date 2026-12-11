'use strict';
/* Pick-time resolution for the "Private Local Inference" entry.
 *
 * The house alias `qwen3.8-27b-local` always exists on :8180. A CAST auto
 * (control-vector) route is served as a sibling id ending in `:auto`, but its
 * base id changes with the engine config (hy4-flash-exl3:auto today, something
 * else after a swap), and it disappears entirely on configs that do not load a
 * control vector. So never hardcode it: probe /v1/models, use whatever `:auto`
 * id the engine actually serves, otherwise stay on the alias.
 *
 * `served` is returned too so the UI can spot a session pinned to an id the
 * current engine does not serve (that is what silently fell back to the cloud
 * when hy4 was swapped for qwen4-unc).
 *
 * Cache is short: a pick right after an engine swap must land on the new ids.
 */

const LOCAL_PICK_MODEL = 'qwen3.8-27b-local';
const LOCAL_AUTO_MODEL = 'qwen3.8-27b:auto'; // legacy id, only used if actually served
const AUTO_RE = /:auto$/i;

let cache = { at: 0, url: '', info: null };

async function probeModels(url, { ttlMs = 15000, timeoutMs = 2500 } = {}) {
  const now = Date.now();
  if (cache.url === url && cache.info && now - cache.at < ttlMs) return cache.info;
  let served = [];
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json();
    if (j && Array.isArray(j.data)) served = j.data.map((m) => m && m.id).filter(Boolean);
  } catch (_) {
    served = [];
  }
  const auto = served.find((id) => AUTO_RE.test(id)) || '';
  const info = { served, auto, available: !!auto, model: auto || LOCAL_PICK_MODEL };
  cache = { at: now, url, info };
  return info;
}

async function autoAvailable(url, opts) {
  return (await probeModels(url, opts)).available;
}

/* Returns the model id to set for a picker value: unchanged for every other
 * model, served-auto-or-alias for the local entry. */
async function resolvePickModel(value, url, opts) {
  if (String(value || '').trim() !== LOCAL_PICK_MODEL) return value;
  return (await probeModels(url, opts)).model;
}

module.exports = { LOCAL_PICK_MODEL, LOCAL_AUTO_MODEL, probeModels, autoAvailable, resolvePickModel };