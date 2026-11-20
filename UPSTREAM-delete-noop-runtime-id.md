# Upstream bug: DELETE /api/sessions/<runtime-id> answers 200 success and deletes nothing

- **Date:** 2026-11-15 (verified live on this estate)
- **Surface:** dashboard/gateway HTTP API (`hermes serve`)
- **Build observed:** hermes-agent checkout @ `3b42157858` (2026-11-09), `hermes serve --host 100.120.40.115 --port 9119`
- **Severity:** medium-high — a *successful* delete response can be a no-op, which is how
  "deleted session still shows in the session list" ghosts are born in any client that
  holds the WS-layer `session_id` instead of the stored row id.

## Summary

A WS gateway session has two ids: the runtime `session_id` (8-hex, e.g. `a322b77b`,
returned by `session.create` as `session_id`) and the durable `stored_session_id`
(`20261115_215137_3d431e`, the row listed by `GET /api/sessions`).

`DELETE /api/sessions/{session_id}` resolves the id through the mutation authority, which
only knows *stored* ids. The runtime id therefore raises `404 not_found`, and the
endpoint's idempotency shim (`hermes_cli/web_routers/sessions.py`, `delete_session_endpoint`,
"Already-absent is an idempotent success") turns it into:

```
200 {"ok":true,"already_absent":true}
```

while the real row (the one every session list renders) is untouched. The client believes
the delete succeeded; the next list refresh re-shows the session. The idempotent shim was
added so a desktop's optimistic-remove never resurrects a row another client deleted
(#60207 / comment at the shim) — but its guard is `db.get_session(id) is None`, which is
also true for a runtime id of a LIVE conversation whose stored row exists.

## Reproduction (verified 2026-11-15)

1. WS `/api/ws` → `session.create {source:'web', close_on_disconnect:false}`
   → `{"session_id":"a322b77b","stored_session_id":"20261115_215137_3d431e",...}`
2. `prompt.submit` (so the row is materialised with messages; auto-title set).
3. `DELETE /api/sessions/a322b77b?request_id=<64hex>&expected_revision=0&expected_generation=0`
   → **`200 {"ok":true,"already_absent":true}`**
4. `GET /api/sessions?order=created&limit=100` → the row
   `20261115_215137_3d431e` ('Ghost probe repro test', mc=2) is still listed.
   Control: the same DELETE against `stored_session_id` returns a real receipt
   (`"deleted_ids":["20261115_215137_3d431e"]`) and the row is gone from every later list.

The same trap applies to `PATCH` (rename/pin): a runtime-id PATCH is answered by the GET/
mutate path with `404` (or no-ops via other shims) while the stored row keeps the old
title — clients must use `stored_session_id` for ALL row mutations.

## Suggested fix

Either:

1. **Resolve before the shim:** in `delete_session_endpoint` (and the PATCH sibling), when
   the authority answers `not_found`, look the id up in the live runtime registry
   (`authority.sessions` maps runtime `session_id` → its binding, which carries the
   `stored_session_id` / lineage root). If the runtime id belongs to a live session whose
   stored row exists, retarget the mutation at that row (fence accordingly), instead of
   answering `already_absent`.
2. **Or fail loudly:** restrict the idempotent-success shim to ids that match the stored
   id grammar and have no live runtime binding, and answer `422 {"detail":"runtime_id"}`
   for a runtime id, so clients can never mistake a no-op for success.

Option 1 keeps the desktop's optimistic-delete contract (#60207) intact and fixes the
class of bug at the seam that has the missing knowledge. Option 2 is one-line but leaves
every runtime-id caller broken (loudly, which is at least honest).

## Client-side mitigation (done here, hermes-lan-chat)

Never mutate by runtime id: `key = created.stored_session_id` everywhere
(rename/pin/delete); delete additionally fires `session.close` on the runtime copy first
(so the chat you sit in doesn't 409 `session_busy` on its own lease) and checks `res.ok`
before claiming success. See README "Session delete (hardened 11-15)".
