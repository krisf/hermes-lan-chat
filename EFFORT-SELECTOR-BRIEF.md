# Effort selector for all four web models — round 9 (EFFORT_R9)

Read exactly two files and nothing else — this brief, then `public/index.html` (the ONLY file you
edit) — then go straight to editing. Do not grep to re-diagnose, do not probe the environment, do
not run the app. Every fact below is operator-verified on 2026-11-24. Prose between tool calls stays
under 25 words. Never end on a plan: EDIT the file this turn, and your final lines must print
`git diff --stat` and the token `EFFORT_R9`. If you cannot complete, print `NOT DONE` + what is missing.

## Goal (user's words)
"add effort selectors for all the configured models we use in web interface, highest compatible
effort is always the default."

Add a reasoning-effort `<select>` beside the existing model picker in the topbar. It offers ONLY the
effort levels the current model actually accepts on the wire, and defaults to the highest compatible
level (max for all four). The user can change it per session; the change applies session-scoped via
the gateway. Mirror the existing model-pick authority doctrine so passive reports never clobber an
explicit user pick.

## VERIFIED facts (do not re-derive)
The gateway applies effort via the SAME RPC the voice call already uses:
`rpc('config.set', { key: 'reasoning', value: <level>, session_id: <sid> }, 8000)`.
A level word (none/minimal/low/medium/high/xhigh/max) sets the session reasoning EFFORT
(`create_reasoning_override`); the display words show/hide/full/clamp are a DIFFERENT feature
(the 💭 btnThink toggle) — do NOT touch those. Effort is session-scoped; global
`agent.reasoning_effort` is never touched. `session.info` payloads carry `reasoning_effort`
(the session's effective effort) — use it to restore on resume.

Empirically probed wire-compatible levels per model (curl 200 vs 400, 2026-11-24):
- `qwen3.8-27b-local` (Maple): accepts none, minimal, high, max. low/medium/xhigh → 400
  (template: "takes 'high','max','no_think'; 'none'/'minimal' turn thinking off"). Highest = max.
- `z-ai/glm-5.3-flash` (GLM, nano-gpt): accepts low, medium, high, max. none → 400 (cannot disable
  thinking). Highest = max.
- `qwen4-max-preview` (Alibaba): accepts none, low, medium, high, max. Highest = max.
- `deepseek-v4.1-flash-1017` (Alibaba): accepts none, low, medium, high, max. Highest = max.
All four accept `max` and complete fast (DS flash max = 1.1s). Default = max everywhere.

## Edit sites (all in public/index.html; line numbers are current HEAD 596d6f5)

### 1. HTML — add the selector after the model picker (the `</select></div>` closing `.modelpick`, ~line 342)
Immediately AFTER the `<div class="modelpick" ...>...</select></div>` block and BEFORE
`<button class="iconbtn" id="btnThink"`, insert:
```html
    <div class="effortpick" title="Reasoning effort — highest compatible is the default"><select id="effortSel"></select></div>
```
Options are populated by JS (empty here).

### 2. CSS — mirror `.modelpick` (rules at lines 236–241; mobile override at 285)
After the `.modelpick::after{...}` rule (~241) add:
```css
.effortpick{position:relative;flex:0 0 auto;min-width:0;max-width:104px}
.effortpick select{appearance:none;background:var(--panel);border:1px solid var(--border);color:var(--accent);
  max-width:100%;min-width:0;text-overflow:ellipsis;overflow:hidden;white-space:nowrap;
  font-size:12px;border-radius:9px;padding:6px 24px 6px 9px;outline:none;cursor:pointer}
.effortpick select:focus{border-color:var(--accent2)}
.effortpick::after{content:'▾';position:absolute;right:8px;top:6.5px;color:var(--muted);pointer-events:none;font-size:11px}
```
In the mobile media query that contains `.modelpick{max-width:150px}` (~285) add:
`.effortpick{max-width:78px}` and `.effortpick select{font-size:11px;padding:6px 20px 6px 7px}`.
The topbar must not overflow on a 390px viewport — the effort select is compact and the title flexes.

### 3. Catalog + labels — after the `MODELS` map / `matchModel` (ends ~line 477)
```js
// Wire-compatible reasoning-effort levels per model (operator curl-probed 2026-11-24).
// Highest compatible = max for all four = the default. Levels not listed here 400 on that route.
const EFFORTS = {
  'qwen3.8-27b-local':        { levels: ['none','minimal','high','max'],          def: 'max' },
  'z-ai/glm-5.3-flash':       { levels: ['low','medium','high','max'],            def: 'max' },
  'qwen4-max-preview':        { levels: ['none','low','medium','high','max'],     def: 'max' },
  'deepseek-v4.1-flash-1017': { levels: ['none','low','medium','high','max'],     def: 'max' },
};
const EFFORT_LABELS = { none:'Off', minimal:'Minimal', low:'Low', medium:'Medium', high:'High', max:'Max' };
const effortCat = (m) => EFFORTS[m] || { levels:['none','low','medium','high','max'], def:'max' };
```

### 4. State — add to the `S` object (line 442, near `picks`/`pickModel`)
Add two fields: `efforts: {},` (per-session-key authoritative effort pick, mirrors `picks`) and
`pickEffort: null,` (pre-mint intent, mirrors `pickModel`).

### 5. Functions — add near `setModel`/`setSelectModel` (after setModel ends ~941)
```js
function populateEffort(model, selected) {
  const sel = $('effortSel'); if (!sel) return effortCat(model).def;
  const cat = effortCat(model);
  const want = cat.levels.includes(selected) ? selected : cat.def;
  sel.innerHTML = cat.levels.map(l => `<option value="${l}">${EFFORT_LABELS[l] || l}</option>`).join('');
  sel.value = want;
  return want;
}
// User-initiated effort change. Record intent synchronously BEFORE any await (same reason as
// setModel: a racing session.info must not clobber it). Session-scoped config.set only.
function setEffort(level) {
  const key = S.active?.key;
  const model = (key && S.picks[key]) || S.active?.model || $('modelSel').value;
  const cat = effortCat(model);
  if (!cat.levels.includes(level)) level = cat.def;
  if (key) S.efforts[key] = level; else S.pickEffort = level;
  const sid = S.active?.sid;
  if (sid) rpc('config.set', { key:'reasoning', value:level, session_id:sid }, 8000).catch(() => {});
  populateEffort(model, level);
}
// On a USER model switch the old level may be incompatible with the new route → reset to the
// new model's highest compatible default and apply it.
function applyEffortDefault(model) {
  const key = S.active?.key;
  const def = effortCat(model).def;
  if (key) S.efforts[key] = def; else S.pickEffort = def;
  const sid = S.active?.sid;
  if (sid) rpc('config.set', { key:'reasoning', value:def, session_id:sid }, 8000).catch(() => {});
  populateEffort(model, def);
}
$('effortSel').onchange = () => setEffort($('effortSel').value);
```

### 6. Integration — four hooks (preserve existing logic; add, don't rewrite)
(a) USER model switch — line 2874 `$('modelSel').onchange = () => setModel($('modelSel').value);`
    Replace with:
    `$('modelSel').onchange = async () => { const v = $('modelSel').value; await setModel(v); applyEffortDefault(v); };`
(b) Passive/resume restore — in `applySessionInfo`, right after `S.active.model = m; setSelectModel(pick, m);`
    (~line 915–916), add effort restore that NEVER clobbers an explicit pick:
    ```js
    { const ek = S.active.key, em = pick || m;
      if (S.efforts[ek]) { populateEffort(em, S.efforts[ek]); }
      else { const cat = effortCat(em);
             const rep = info.reasoning_effort;
             const eff = cat.levels.includes(rep) ? rep : cat.def;
             S.efforts[ek] = eff; populateEffort(em, eff); } }
    ```
(c) Fresh-mint guard — after the model guard line ~2538
    `if (cur !== want.toLowerCase()) { try { await setModel(want); } catch {} }` add:
    ```js
    { const ek = S.active?.key;
      const eWant = (ek && S.efforts[ek]) || S.pickEffort || effortCat(want).def;
      const eff = populateEffort(want, eWant);
      if (ek) S.efforts[ek] = eff;
      if (S.active?.sid) rpc('config.set', { key:'reasoning', value:eff, session_id:S.active.sid }, 8000).catch(() => {}); }
    ```
(d) Boot init — line 603 ends `... personaStaleGuard(); refreshLive();`. Append
    `populateEffort($('modelSel').value, effortCat($('modelSel').value).def);` so the selector shows
    Max before any session exists.

## Hard constraints
- ONE file: public/index.html. No other file. No server.js, no README (operator docs separately).
- Do NOT modify the 💭 btnThink / applyThinking show-hide logic, the voice-call callReasoningSet/
  callReasoningRestore, the model-pick setModel/applySessionInfo model logic, or the live-dot code.
  Only ADD the effort hooks above.
- Effort is always session-scoped (`session_id` present). Never write global config.
- The selector must never offer a level absent from the current model's catalog list.
- Keep `S.efforts[key]` authoritative once set; passive session.info restores only when unset.

## Required final output
Print `git diff --stat` (must show public/index.html changed) then the token `EFFORT_R9`.
Do not commit — the operator reviews, syntax-checks, deploys and commits.