'use strict';
/* Local-pick resolution for the "Private Local Inference" entry.
 *
 * We always send the house alias `qwen3.8-27b-local`. There is no control-vector
 * `:auto` sibling any more: that id only existed while the hy4 cvec config was
 * loaded, and it fought with every other engine on :8180 (qwen4, qwen4-unc),
 * which serve no such id — a dead id then fell through to the global cloud
 * fallback, so a local pick silently answered from Alibaba.
 *
 * The one thing still worth probing is WHICH ids the running engine serves, so
 * the UI can spot a session pinned to an id this engine does not serve (stale
 * after a model swap) and rewrite it before the gateway 404s it into the cloud.
 *
 * Cache is short: a pick right after an engine swap must land on the new ids.
 */

const LOCAL_PICK_MODEL = 'qwen3.8-27b-local';

let cache = { at: 0, url: '', served: null };

async function servedModels(url, { ttlMs = 15000, timeoutMs = 2500 } = {}) {
  const now = Date.now();
  if (cache.url === url && cache.served && now - cache.at < ttlMs) return cache.served;
  let served = [];
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json();
    if (j && Array.isArray(j.data)) served = j.data.map((m) => m && m.id).filter(Boolean);
  } catch (_) {
    served = [];
  }
  cache = { at: now, url, served };
  return served;
}

/* Kept for callers that await it: the local pick is always the alias. */
async function resolvePickModel(value) {
  return String(value || '').trim() === LOCAL_PICK_MODEL ? LOCAL_PICK_MODEL : value;
}

module.exports = { LOCAL_PICK_MODEL, servedModels, resolvePickModel };