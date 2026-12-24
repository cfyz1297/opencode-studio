# Android app

Native WebView + foreground-service shell with an embedded Ubuntu 24.04 arm64 PRoot rootfs (Node 24.22.3, OpenCode 2.6.7, Studio 0.1.0). No Termux/root needed on the phone.

Full documentation (Russian): [docs/android.md](../docs/android.md).

```bash
npm run build
python3 android/runtime/build-runtime.py   # rootfs-arm64.tar.xz + manifest + PRoot assets
bash android/build-apk.sh                  # release/opencode-studio-0.1.0-android-arm64.apk
```

- Package: `io.github.cfyz1297.opencodestudio`, minSdk 26, targetSdk 28, arm64-v8a.
- Mobile UI: navigation drawer, bottom tabs, bottom-sheet dialogs, theme-aware system bars, keyboard-safe composer. Details in docs/android.md.
- First launch unpacks ~500 MB rootfs into app-private storage; allow ~1 GB free space.
- Build prerequisites: JDK 21, `aapt` (aapt2), `zipalign`, `apksigner`, python3, git, openssl, ripgrep; toolchain jars and Android platform jar are downloaded with pinned SHA-256 by the build script.
