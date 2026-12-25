# OpenCode Studio

[![CI](https://github.com/cfyz1297/opencode-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/cfyz1297/opencode-studio/actions/workflows/ci.yml)

A **self-contained local host and PWA client for OpenCode**. It starts the official OpenCode 2 engine on loopback, downloads and verifies it when needed, and serves a full web client for chat, tools, approvals, models, terminal, files, Git and remote OpenCode servers (V2 and V1).

![OpenCode Studio chat](docs/screenshots/02-chat-streaming.png)

## Features

- Streaming chat with reasoning, tool calls (shell, read/write/edit/patch, subagent, question, …), diff cards, image attachments, Markdown highlighting, message fork, undo of the last message (staged with an Apply/Cancel banner), message queue (steer/queue), interrupts and compaction.
- Permission approval cards (once/always/reject with note) and question forms, including a global pending queue.
- Models and providers: model/variant picker, favorites/hidden models, API-key connections, OAuth/command/external integration methods, credentials, opencode.json editor and config reload.
- Agents, slash commands, skills, subagents with navigation into child sessions.
- File browser/editor/upload/search and a full xterm terminal over the OpenCode PTY (tabs, keys, paste/copy, resize).
- Git status/diff/branch and worktrees.
- MCP server management and automations (at/every/cron/event → prompt/shell/code).
- Multiple servers: local engine plus encrypted remote connections (AES-256-GCM) with automatic V1/V2 API detection.
- Diagnostics with secret redaction, logs, encrypted backups (scrypt + AES-GCM), engine updater with SHA-256 verification and background auto-update of new OpenCode releases (on by default, waits while sessions are active).
- Phone access: HTTPS LAN mode with self-signed certificate, one-time device pairing codes, device revocation, QR links.
- Dark/light/system themes, 6 accents, density, English/Russian UI, responsive mobile layout, PWA manifest/service worker, offline demo page, Ctrl/⌘ K command palette (navigation, theme/language toggle), browser notifications, and a localStorage cache of recent sessions/transcripts (shown with an offline banner when the engine or remote server is unreachable).

## Quick start

Requires **Node.js 22+** and GitHub access for the engine download (or an OpenCode 2 binary in `PATH` / `engine.path`).

```bash
npm install
npm run build
npm start               # start host, open browser, print a one-time login link
# headless:
node bin/opencode-studio.mjs start --no-open
```

### Self-contained release bundle

```bash
npm run package -- --with-node --with-opencode --zip
# -> release/opencode-studio-<version>-<platform>-<arch>-full.tar.gz (+ .zip, SHA256SUMS)
```

The archive contains the built UI, dependency-free server code, an `opencode-studio` launcher, optional Node runtime (`--with-node`) and optional verified OpenCode 2 binary (`--with-opencode[=path]`).

### Android app

A native Android shell is included: **WebView + foreground service + embedded Ubuntu 24.04 arm64 PRoot rootfs** with Node 24.22.3, OpenCode 2.6.7 and Studio 0.1.0, so Termux/root are not required. Requirements: Android 8.0+, arm64, ~1 GB free space, about 15–60 s for the first unpack.

Install [release/opencode-studio-0.1.0-android-arm64.apk](release/opencode-studio-0.1.0-android-arm64.apk) (or `adb install -r ...`), allow unknown sources, launch and wait for the WebView UI. Files/exports are saved to Downloads; a Stop action is available in the foreground notification.

The WebView UI is mobile-first: a navigation drawer, bottom tabs (Chats, Files, Terminal, Settings, More), a mobile top bar with command palette and new-chat actions, bottom-sheet dialogs, thumb-sized controls and a composer that follows the Android keyboard. Swipe right on the content to open the drawer, swipe left to close it, swipe down to dismiss a bottom sheet, and swipe right on the session panel to close it. Motion uses transform/opacity animations, drops expensive backdrop blur on phones and follows the system reduce-motion setting. System bars follow the light/dark theme. ![Mobile chat](docs/screenshots/17-mobile.png)

Build from source: `npm run build && python3 android/runtime/build-runtime.py && bash android/build-apk.sh`. Architecture, data locations, build prerequisites and limitations: [docs/android.md](docs/android.md). The APK was built and structurally verified in this environment, not installed on a physical Android device.

## CLI

```text
opencode-studio start [--port N] [--no-open] [--detach] [--home DIR]
opencode-studio open [--no-open]
opencode-studio status | stop | logs [--engine] [--tail N]
opencode-studio install | update | pair | diagnostics | doctor | version
```

## Security

See [SECURITY.md](SECURITY.md) and [docs/security-audit.md](docs/security-audit.md). In short: one-time login links, HttpOnly SameSite=Strict cookies, CSRF markers, Host/Origin validation, encrypted connection passwords, checksum-verified engine downloads, strict CSP and archive/path traversal guards. A paired LAN device gets full Studio access — only pair trusted devices.

## Remote servers / V1 compatibility

OpenCode 2.x (V2) is fully supported. OpenCode 1.18.x (V1) is supported through a built-in adapter for chat, streaming, tools, permissions, questions, catalogs, provider API keys, read-only files/Git and session export; V2-only features return explicit 501 errors. See [docs/v1-compatibility.md](docs/v1-compatibility.md).

## Development and tests

```bash
npm run typecheck
npm test                 # unit, host security, Android asset/APK checks and real V2/V1 integration tests
npm run test:coverage    # same suite with minimum 95% line/function/branch coverage for src/server and src/shared
npm run test:e2e         # Playwright UI scenario; needs: npx playwright install chromium
npm run test:emulator    # Android emulator smoke test; needs adb + x86_64 APK
```

Integration tests use OpenCode binaries from `OPENCODE_TEST_BIN` / `OPENCODE_V1_TEST_BIN` and skip when not present. The UI test covers login, chat streaming, approvals, question forms, model picker, session panel, models/config, files, terminal, settings/themes, connections, diagnostics, reload, mobile layout and demo mode.

GitHub Actions (`.github/workflows/ci.yml`) runs three jobs on every push and pull request:

- **Web tests** on Node 24: typecheck, Vite build, coverage suite with real OpenCode 2.6.7 and V1.18.3 integration binaries, and Playwright e2e.
- **Android arm64** on a native arm64 runner: builds the Ubuntu 24.04 arm64 PRoot rootfs, builds and signs the APK, validates it with `tests/android.test.mjs` and uploads the APK artifact.
- **Android x86_64 emulator**: builds an x86_64 runtime and debuggable APK, boots an API 34 x86_64 emulator and runs `scripts/android-emulator-smoke.mjs`: installs the APK, waits for the embedded PRoot/Node/Studio host, checks `/studio/api/health` and the live WebView DOM through Chrome DevTools, and uploads a screenshot artifact.

## License

MIT. Third-party components: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
