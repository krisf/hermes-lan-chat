# Round 7 — condensed title-only session rows + date-ordered search

## User order (verbatim, 11-21)
"the session list should be condensed and only contain the title of the
session. search should be ordered by date"

## Doctrine
- Rows in BOTH renderers (renderSessions, renderSearch) show the TITLE ONLY:
  keep the `.t` div (pin marker stays inside it), drop the `.p` preview div
  and the `.m` meta div (timeAgo / msg count / source / here / branch badges).
- ORDER is untouched in the main list: server groupBranches() still pins
  pinned groups on top and keeps branch children adjacent to parents; the
  `.child` class stays for the visual indent; day headers stay.
- Search results are sorted by DATE, newest first, client-side via the
  existing rowTs() helper (handles last_active/updated_at/timestamp/
  started_at and ms→s). Sort a COPY — never mutate S.searchRes.
- The async branch-title upgrades in both renderers write into `.p`/`.m`,
  which no longer exist — REMOVE those blocks entirely (they would throw).
  Do NOT delete the parentTitleOf/branchParentOf/S.parentTitles definitions
  themselves; other code may use them.
- `snip` in renderSearch stays computed: the openSession onclick arg uses it.
- CSS is already correct for single-line rows (.srow .t has ellipsis; mobile
  .srow min-height:48px keeps tap targets). NO CSS changes.

## Scope — EXACTLY THREE edits in public/index.html. Read this brief, then
## the file, then edit. No diagnosis, no probing, no commits, no other changes.

### Edit 1 — renderSessions row block (title only, drop async upgrade)
OLD:
```
    const b = document.createElement('button'); b.className = 'srow' + (s._grouped ? ' child' : '') + (S.active?.key === s.id ? ' on' : '');
    const srcBadge = (s.source && s.source !== 'desktop' && s.source !== 'tui') ? `<span class="badge">${esc(s.source)}</span>` : '';
    const lanTag = S.myKeys.has(s.id) ? '<span class="badge lan">here</span>' : '';
    // True branches only: list rows carry _branched_from on real forks. NEVER
    // treat parent_session_id alone as a branch here (subagents / /new-reset
    // children carry it too).
    const pid = s._branched_from || null;
    const branchBadge = pid ? '<span class="badge branch">⑂ branch</span>' : '';
    const preview = pid ? esc(('branch of ' + (S.parentTitles.get(pid) || '…')).slice(0, 70))
                        : esc((s.preview || '').slice(0, 70));
    b.dataset.sid = s.id;
    b.innerHTML = `<div class="t">${s.pinned ? '<span class="pin">📌</span>' : ''}<span style="overflow:hidden;text-overflow:ellipsis">${esc(s.title || s.preview?.slice(0,40) || 'Untitled')}</span></div>
      <div class="p">${preview}</div>
      <div class="m">${s.is_active ? '<span class="dot"></span>' : ''}<span>${timeAgo(s.last_active || s.started_at || 0)}</span><span>${s.message_count || 0} msg</span>${srcBadge}${lanTag}${branchBadge}</div>`;
    b.onclick = () => openSession(s);
    box.appendChild(b);
    if (pid) parentTitleOf(pid).then(t => {
      const n = box.querySelector('.srow[data-sid="' + CSS.escape(s.id) + '"]');
      if (n && n.isConnected && gen === S.viewGen) n.querySelector('.p').textContent = ('branch of ' + t).slice(0, 70);
    });
```
NEW:
```
    const b = document.createElement('button'); b.className = 'srow' + (s._grouped ? ' child' : '') + (S.active?.key === s.id ? ' on' : '');
    b.dataset.sid = s.id;
    // Condensed rows (user order 11-21): title ONLY — no preview, no meta line.
    // Branch grouping/pinning still drive ORDER (server groupBranches); the
    // .child class keeps the visual indent. Pin marker stays in the title line.
    b.innerHTML = `<div class="t">${s.pinned ? '<span class="pin">📌</span>' : ''}<span style="overflow:hidden;text-overflow:ellipsis">${esc(s.title || s.preview?.slice(0,40) || 'Untitled')}</span></div>`;
    b.onclick = () => openSession(s);
    box.appendChild(b);
```

### Edit 2 — renderSearch: date order, newest first
OLD:
```
  const seen = new Set();
  for (const r of results) {
```
NEW:
```
  const seen = new Set();
  const ordered = results.slice().sort((a, b) => rowTs(b) - rowTs(a));   // user order 11-21: search by date, newest first
  for (const r of ordered) {
```

### Edit 3 — renderSearch row block (title only, drop async upgrade)
OLD:
```
    const snip = String(r.snippet || '').replace(/>>>/g, '').replace(/<<</g, '').slice(0, 90);
    b.dataset.sid = id;
    b.innerHTML = `<div class="t">${esc((r.title || id).slice(0, 44))}</div><div class="p">${esc(snip)}</div>
      <div class="m"><span>${timeAgo(rowTs(r))}</span><span class="badge">${esc(r.source||'?')}</span></div>`;
    b.onclick = () => openSession({ id, title: r.title, preview: snip, source: r.source, message_count: 0, last_active: rowTs(r), parent_session_id: r.parent_session_id });
    box.appendChild(b);
    // Search rows carry parent_session_id (subagents/resets do too): upgrade
    // only true branches, confirmed via model_config. No viewGen guard needed
    // beyond isConnected — a search repaint replaces these nodes wholesale.
    if (r.parent_session_id) {
      branchParentOf(r).then(async pid => {
        if (!pid) return;
        const n = box.querySelector('.srow[data-sid="' + CSS.escape(id) + '"]');
        if (!n || !n.isConnected) return;
        const m = n.querySelector('.m');
        if (m && !m.querySelector('.badge.branch')) m.insertAdjacentHTML('beforeend', '<span class="badge branch">⑂ branch</span>');
        const t = await parentTitleOf(pid);
        const n2 = box.querySelector('.srow[data-sid="' + CSS.escape(id) + '"]');
        if (n2 && n2.isConnected) n2.querySelector('.p').textContent = ('branch of ' + t).slice(0, 70);
      });
    }
```
NEW:
```
    const snip = String(r.snippet || '').replace(/>>>/g, '').replace(/<<</g, '').slice(0, 90);
    b.dataset.sid = id;
    // Condensed like the main list: title only; date order comes from `ordered`.
    b.innerHTML = `<div class="t"><span style="overflow:hidden;text-overflow:ellipsis">${esc(r.title || id)}</span></div>`;
    b.onclick = () => openSession({ id, title: r.title, preview: snip, source: r.source, message_count: 0, last_active: rowTs(r), parent_session_id: r.parent_session_id });
    box.appendChild(b);
```

## Constraints
- ONLY public/index.html, ONLY these three exact replacements.
- Verify: awk '/^<script>$/{f=1;next} /^<\/script>$/{f=0} f' public/index.html > /tmp/idx-check.js && node --check /tmp/idx-check.js
- Final message MUST print git diff --stat and the node --check result.
