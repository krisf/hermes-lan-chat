# Security assessment — hermes web gateway (internet-exposed)

**Date:** 2026-12-15 · **Subject:** `chat.krisforbes.ca` chain — Cloudflare → Caddy (Unraid) →
`hermes-lan-chat` (rig) → `hermes serve` gateway (tailnet) → engine (rig)
**Method:** live probes (edge + origin headers, authenticated page context, traversal/cookie/WS
checks), container + dependency inspection, `trivy image`, `npm audit`, Caddyfile + CrowdSec state,
cert inventory. Every claim below has a probe behind it.

---

## The chain, and what is actually public

| Hop | Binds | Public? | Evidence |
|---|---|---|---|
| Cloudflare edge | — | **yes** | `https://chat.krisforbes.ca` → `server: cloudflare`, `cf-ray …-YYZ` |
| Caddy (Unraid) | `0.0.0.0:2080`, `0.0.0.0:2443` | **yes** (only public entry) | Caddyfile `chat.krisforbes.ca` block, lines 337-362 |
| `hermes-lan-chat` proxy (rig) | `0.0.0.0:8898` | no — LAN/tailnet only | off-LAN probe via Midhurst proxy → `000`/empty reply |
| `hermes serve` gateway (rig) | `100.120.40.115:9119` | no — tailnet only | `ss -tlnp` on the rig |
| engine vLLM (rig) | `0.0.0.0:8180` | no — LAN/tailnet | `ss -tlnp` on the rig |

**One public surface:** Caddy on Unraid, fronted by Cloudflare. Everything behind it is private.
The gateway the user calls "the web gateway" is *not* directly internet-facing — the proxy is,
and it holds the backend session so the browser never sees gateway credentials.

---

## Verified strengths

1. **TLS end to end, both legs current.**
   - Edge: Google Trust Services `WE1`, `notBefore Nov 17 2026`, `notAfter Feb 15 2027`.
   - Origin: Let's Encrypt `YE1` (Caddy `dns-01`), `notBefore Nov 15 2026`, `notAfter Feb 13 2027`.
   - `http://chat.krisforbes.ca/` → `308 Permanent Redirect` → HTTPS.
2. **Geo fence at the edge.** Caddy `@geo_foreign` → `403 Forbidden: Canadian IPs only.` on the
   chat block; PWA-install paths (`/manifest.webmanifest`, `/sw.js`, `/icon-*.png`,
   `/apple-touch-icon.png`) deliberately carved out so the phone can install from any network.
3. **CrowdSec + AppSec inline**, bouncer heartbeat fresh (`caddy-waf ✔ 2026-12-15T23:00:22Z`,
   `caddy-waf@172.22.0.4 ✔`). Today's self-ban (home WAN `174.138.206.196`, alert 3225,
   `crowdsecurity/http-generic-bf`) was diagnosed, cleared, and the client-side cause fixed
   (commit `9cc4b95` — 401 retry storm no longer re-bans the WAN IP).
4. **Brute-force defence is layered, not single-shot.**
   - Per-IP budget: 5 failures / 15 min, then a lockout that **doubles to 6 h** on repeat offenders.
   - Global breaker: 40 failures / 5 min across all IPs → every new arrival waits the full window.
   - The gate **cookie** is never punished (a cookie that got you banned would lock you out of
     everything, including the login form that mints a new one).
   - Constant-time compare: `crypto.timingSafeEqual`.
   - Login rate-limit answers `429` with `Retry-After`; over-budget answers `401` with an HTML page.
5. **Auth is two-factor-shaped.** HTTP Basic **or** the `hc_gate` cookie (`HttpOnly`,
   `SameSite=Lax`, 30-day `Max-Age`); the form POST at `/gate/login` is the only thing that mints
   a fresh cookie. The backend gateway has its own `basic_auth` with a **scrypt** hash and a
   shared secret, and binds tailnet-only with DNS-rebind Host protection.
6. **Container hardening present.** `node:22-bookworm-slim`, `npm ci --omit=dev` (20 packages),
   `USER node` (non-root), `restart=unless-stopped`, authenticated healthcheck, `HOST=0.0.0.0
   PORT=8898` only. Secrets live in `~/.hermes/secrets/hermes-lan-chat.env` (mode **0600**) —
   `git ls-files` shows no tracked secret/key/pem/crt.
7. **Request handling guards.** 16 KiB body cap → `413`; static serving is
   `path.normalize(...)` + `startsWith(PUBLIC)` with `..` stripped — authenticated probe of
   `/etc/passwd` → **404** (no traversal); vendor assets cached `max-age=86400`, `index.html`
   `no-store`; WS upgrade accepts only `pathname === '/ws'`.
8. **Real client IPs survive the edge.** `TRUST_XFF=1` with order `CF-Connecting-IP` > `XFF` >
   `X-Real-IP` — the geo fence and the brute-force buckets see the visitor, not Caddy.
9. **No CORS opened.** No `Access-Control-*` headers anywhere → same-origin only; the page is not
   readable by other origins.
10. **The 401 storm is fixed.** `/api/version` and the 25 s session poll now halt on 401
    (`S.authHold`), the banner points at `/gate/login`, and a gate probe showed
    `WS_RECONNECTS_AFTER_401 0` where a normal close reconnects once.

---

## Findings

| # | Sev | Finding | Evidence | Fix |
|---|---|---|---|---|
| 1 | **HIGH** | `ws` **8.22.0** — DoS via unbounded automatic pong responses (memory exhaustion) | `npm audit` GHSA-37g9-w4hg-h9qr; trivy CVE-2026-140009, fixed in **8.23.0** | `npm audit fix` → rebuild → redeploy |
| 2 | **MEDIUM** | **No security headers anywhere** — CSP, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, HSTS all absent at origin *and* edge | header scan of `server.js`/`index.html` (zero matches); live edge `HEAD` returns only `cache-control`, `content-type`, `date`, `server`, `via` | add a header block in Caddy (or `server.js`); HSTS in CF |
| 3 | **MEDIUM** | **Model/tool output renders as raw HTML with no sanitiser** — `marked.parse()` → `innerHTML`, no DOMPurify | `index.html:463-469`, `:691`, `:706`; `grep -c purify\|sanitize` → 0 | DOMPurify (or `marked` sanitize) on the render path |
| 4 | **LOW** | Base image carries **16 HIGH** Debian 12.15 pkg CVEs (`libc6`, `libpam*`, `util-linux`, `libzstd1`, `mount`, …) — all with fixes | `trivy image` os-pkgs, debian 12.15 | rebuild on a current `node:22-bookworm-slim` point release |
| 5 | **LOW** | `hc_gate` cookie has **no `Secure` flag** | `server.js:~499` `Set-Cookie: hc_gate=…; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`; Playwright cookie dump `secure=False` | add `Secure` — but note LAN HTTP (`http://192.168.0.8:8898`) would then drop it |
| 6 | **LOW** | WS upgrade has **no `Origin` check** | `server.js:1128-1134` checks path only | allow-list `Origin` against `PUBLIC_URL` |
| 7 | **LOW** | 35 further lang-pkgs HIGH/CRITICAL in trivy (`tar`, `pacote`, `sigstore`, `cross-spawn`, `brace-expansion`, `picomatch`, `ip-address`) | all resolve to `/usr/local/lib/node_modules/npm/node_modules/*`, **none** in `/app/node_modules` | build-time only, not reachable at runtime — note, don't chase |
| 8 | **INFO** | `/api/health` discloses the backend URL, `wants_login`, `secure_origin` | authenticated probe body | gated behind auth; acceptable |
| 9 | **INFO** | `/data/push_subscriptions.json` is `0644` (endpoint URLs + VAPID keys) | `ls -la ~/.hermes/lan-chat-data` | node-owned dir; low |
| 10 | **INFO** | Trivy itself is 0.73.0 (0.77.0 available) | trivy notice | bump on the rig |

**Not a finding (checked and clean):** path traversal (`/../etc/passwd` → 401 at edge,
`/..%2f..%2fetc/passwd` → 400, authenticated `/etc/passwd` → 404); secrets in git; CORS exposure;
WS accepting arbitrary paths; gateway reachable from WAN (tailnet-only bind).

---

## Blind spots

- **Cloudflare zone settings unread** — the `cfut_` token in Caddy's autosave is DNS-edit-scoped,
  so `always_use_https`, `min_tls_version`, `security_level`, `bot_fight_mode` and the WAF ruleset
  could not be read back (`Authentication error` / `Unauthorized`). The *behaviour* is proven
  (308 redirect, `cf-ray`, CrowdSec 403s), but the zone toggles are unverified.
- **No off-LAN reachability proof for `0.0.0.0:8898`** — the Midhurst proxy leg returned an empty
  reply, which is consistent with "not forwarded" but is not a positive test. The published port is
  wildcard; if a future port-forward appears, it becomes public.
- **No image CVE scan of the base in CI** — trivy ran ad hoc here; the rig has a trivy binary
  (`~/.local/bin/trivy`) but the chat image is not in a scheduled scan.

---

## Recommended order (cheapest first)

1. **`npm audit fix`** for `ws` → 8.23.0, rebuild, `./redeploy.sh`, re-run the picker gate.
   One dependency, one advisory, reachable at runtime through the WS pipe.
2. **Security headers** in the Caddy chat block (or `server.js`): `X-Content-Type-Options: nosniff`,
   `X-Frame-Options: DENY` (or CSP `frame-ancestors`), `Referrer-Policy: strict-origin-when-cross-origin`,
   a CSP sized for the app's inline vendor bundles, and HSTS at the CF zone.
3. **Sanitise markdown output** — DOMPurify on `mdToHtml()`; the content source is cloud models and
   tool results, i.e. semi-trusted, on an internet-exposed page.
4. **Rebuild the base image** to clear the 16 Debian HIGHs (rides along with any redeploy).
5. **Cookie `Secure` + WS `Origin` allow-list** — decide the LAN-HTTP question first: if
   `http://192.168.0.8:8898` must keep working, `Secure` breaks it, so gate the flag on the request
   scheme instead of setting it unconditionally.

Items 1-4 are all "do it on the next redeploy" sized; none needs a design decision except 5.
