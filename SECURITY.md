# Security policy and notes

## Reporting

This is a self-hosted local-first application. If you find a vulnerability, open a private report or contact the maintainer rather than publishing working exploits before a fix is available. Include the version, platform, browser and a minimal reproduction.

## Trust model

- **Local owner** — whoever can open the Studio data directory, the printed one-time login URL, or run the CLI. They control the OpenCode engine, files, backups, connection credentials and the host token.
- **Paired LAN devices** — a device gets a session only after a one-time pairing code created by an already-authenticated owner. Once paired it has full Studio control (chat, files, terminal, settings). Revoke devices in Settings or via `DELETE /studio/api/lan/devices/:id`.
- **Remote OpenCode servers** — credentials are stored locally encrypted with AES-256-GCM; the host adds Basic auth on the server side and never exposes the password to the browser.
- **The browser** — untrusted input is limited to HTML produced from Markdown (sanitised with DOMPurify), API responses and terminal output (rendered inside xterm). External links from forms are restricted to http/https. The UI never uses `innerHTML` with unsanitised content. Signing out clears the local transcript/session cache and disconnects the event stream.

## Controls implemented

- One-time login links (5 min TTL, hashed at rest, rate-limited per IP) and HttpOnly, SameSite=Strict cookies (Secure on HTTPS). Host-token bearer auth is accepted on allowed hosts; the token lives only in the Studio data directory (0600) and is used by the CLI. Comparisons are constant-time.
- CSRF marker required on mutating requests authenticated by cookie; Host and Origin validation on HTTP and WebSocket upgrades (origin must match the request host and port, or the configured `publicUrl`).
- Per-run random OpenCode password on loopback; the engine is not reachable from the network unless the owner deliberately configures a system binary differently.
- LAN access uses HTTPS with a self-signed certificate (TLS 1.2+, generated with openssl, key mode 0600) and requires pairing codes. Certificate SANs are regenerated if LAN addresses change.
- Connection passwords encrypted at rest (AES-256-GCM, master key 0600); backups encrypted with scrypt (min. passphrase length 8) and unique file names. Secrets are not returned by APIs and are redacted in logs and diagnostics, including quoted JSON fields such as {"apiKey":"..."}.
- SSRF guard for connection probes: only http/https, no URL credentials, link-local/metadata targets blocked (including trailing-dot hostnames, IPv4-mapped IPv6 and the full fe80::/10 range); LAN and public addresses remain usable by design because the selected URL is the server the owner wants to connect to. Updater downloads only from fixed GitHub repositories, require a published SHA-256 checksum, and refuse HTTPS-to-HTTP downgrades.
- Archive extraction rejects absolute paths, `..`, symlinks/hardlinks, oversized entries and zip files without validated checksums; extraction limits apply.
- Path traversal protection for static files, proxy API paths, backups and the V1 file adapter; OpenCode API paths are restricted to `/api/`.
- Strict CSP, `X-Frame-Options: DENY`, `nosniff`, referrer policy and no-store for API responses. Service worker caches only the static shell and never API/SSE/terminal traffic.
- Settings are field-whitelisted and bounded; the engine hostname is restricted to loopback.

## Android shell

- The Android APK embeds an Ubuntu 24.04 arm64 rootfs, Node 24, OpenCode 2, Studio and Termux PRoot binaries. The rootfs asset is verified against the SHA-256 in the APK manifest before the first unpack; the APK is signed with APK Signature Scheme v2/v3 (local key by default; protect `android/build/release.keystore` or supply your own).
- Studio's host is started with `--no-open` on a random loopback port inside PRoot; the WebView loads only that loopback origin. External links are handed to the system browser. The host token, rootfs and studio-home live in app-private storage; app backup is disabled.
- The only exported component is the launcher activity; the foreground service is not exported. Permissions are limited to INTERNET, ACCESS_NETWORK_STATE, FOREGROUND_SERVICE, POST_NOTIFICATIONS and WAKE_LOCK. No storage permission is requested: the WebView download bridge uses MediaStore `Downloads` (Android 10+) or the app's external files directory (Android 8–9).
- The WebView file-chooser uses `ACTION_OPEN_DOCUMENT` and returns only user-selected URIs. The WebView keeps navigation inside the exact loopback Studio origin/port (plus blob URLs created by that origin), blocks top-level data:/foreign loopback pages, and only opens http/https/mailto/tel links externally. The `OpenCodeStudioAndroid` JS bridge is therefore reachable only from the Studio page; `saveBase64` rejects dot-only names and writes a user-requested download to the download locations above.
- The Android service and activity verify that the loopback port is really Studio before trusting its health or sending the host token: the health response must include HMAC-SHA256(hostToken, random challenge) from the host token stored in app-private storage. The embedded host is launched with `--child` so one-time login links are not written to the service log.
- The APK targets SDK 28 and executes PRoot/guest binaries from app-private storage; that is required for PRoot but means newer Android releases may tighten this behavior. Only sideload trusted builds: a modified rootfs or APK has the same access as Studio (chat, files, terminal, network).

## Out of scope / residual risks

- Anyone who obtains the host's local login link or host token has full control until it expires/rotates; protect the Studio data directory and terminal output.
- LAN pairing is TOFU: the self-signed certificate is not trusted by public CAs and must be accepted manually by the client. Do not enable LAN mode on untrusted networks without additional network controls.
- A paired LAN device has full access to the engine, files and terminal. Treat pairing codes like root passwords.
- A compromised system OpenCode binary runs with the user's privileges; prefer the managed download with checksum verification.
- The V1 compatibility adapter is intentionally partial (see `docs/v1-compatibility.md`); unsupported V2-only endpoints return explicit 501 errors instead of falling through to HTML.
- `npm audit` in this environment returned 0 vulnerabilities against registry.npmjs.org at build time; advisories can appear later. Re-run `npm audit --registry=https://registry.npmjs.org` before shipping.

## Cryptography details

- Session tokens: 32 random bytes (base64url), stored as SHA-256 hashes.
- Login/pairing codes: random 144-bit URL-safe strings, stored hashed with expiry.
- Connections: AES-256-GCM (random IV), master key generated with 32 random bytes and stored with 0600 permissions.
- Backups: scrypt (N=16384, r=8, p=1) + AES-256-GCM; wrong passphrase returns HTTP 401.
