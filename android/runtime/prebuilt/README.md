# Prebuilt PRoot binaries

These are Termux PRoot builds used by `android/runtime/build-runtime.py`.

- `arm64-v8a/` — Termux aarch64 PRoot `5.1.107.105`, libtalloc `2.6.0`, libandroid-shmem `0.7` (same binaries used for the phone APK).
- `x86_64/` — Termux x86_64 packages from the official `packages.termux.dev` repository:
  - `proot_5.1.107.105_x86_64.deb` SHA-256 `34ffe5451db21351365202c4932b0713d668628c34aad4a04046fe2dacc9e388`
  - `libtalloc_2.6.0_x86_64.deb` SHA-256 `55769ac31bb6ff4ac4ef3df9e12d4d78a48ac788047d3b45581bdcf577c93fff`
  - `libandroid-shmem_0.7_x86_64.deb` SHA-256 `ffa9e4c87467b158b148d0ff92dda796aa038276c2075af3269cdcdb06f25797`

Each ABI directory mirrors the layout expected by the runtime packer:
`assets/runtime/proot/{proot,loader,libtalloc.so.2,libandroid-shmem.so}` and
`jniLibs/<abi>/{libproot.so,libproot-loader.so,libtalloc.so,libandroid-shmem.so}`.

The checked-in binaries are patched for Android JNI fallback: `RUNPATH` is `$ORIGIN` instead of Termux paths, and JNI `libproot.so`/`libtalloc.so` use SONAME `libtalloc.so` (`build-runtime.py` reapplies the same patch when copying).

Sources and licenses: <https://github.com/termux/proot>, <https://github.com/termux/termux-packages>, <https://github.com/termux/libandroid-shmem> (PRoot GPL-2.0, talloc LGPL-3.0-or-later, libandroid-shmem).