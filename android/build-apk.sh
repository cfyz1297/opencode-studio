#!/usr/bin/env bash
# Builds the OpenCode Studio Android APK with aapt2/d8/apksigner (no Gradle needed).
# Requirements (Ubuntu 24.04 on the target arch): openjdk-21-jdk-headless, aapt, zipalign, apksigner, python3, curl, unzip.
# The embedded rootfs is produced by android/runtime/build-runtime.py.
set -euo pipefail

ANDROID_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"
ROOT="$(cd -- "$ANDROID_DIR/.." && pwd)"
APP="$ANDROID_DIR/app"
BUILD="$ANDROID_DIR/build"
TOOLCHAIN="$ANDROID_DIR/.toolchain"

VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/package.json")"
ANDROID_JAR="$TOOLCHAIN/android.jar"
R8_JAR="$TOOLCHAIN/r8.jar"
COMMONS_JAR="$TOOLCHAIN/commons-compress-1.27.1.jar"
XZ_JAR="$TOOLCHAIN/xz-1.10.jar"
COMMONS_IO_JAR="$TOOLCHAIN/commons-io-2.16.1.jar"
COMMONS_LANG_JAR="$TOOLCHAIN/commons-lang3-3.18.0.jar"
COMMONS_CODEC_JAR="$TOOLCHAIN/commons-codec-1.17.1.jar"
DEPS="$COMMONS_JAR:$XZ_JAR:$COMMONS_IO_JAR:$COMMONS_LANG_JAR:$COMMONS_CODEC_JAR"

die() { echo "error: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "missing '$1' ($2)"; }

need javac "apt-get install openjdk-21-jdk-headless"
need java "apt-get install openjdk-21-jdk-headless"
need keytool "apt-get install openjdk-21-jdk-headless"
need aapt2 "apt-get install aapt"
need zipalign "apt-get install zipalign"
need apksigner "apt-get install apksigner"
need python3 "apt-get install python3"

verify_sha() {
  local file="$1" expected="$2"
  local actual
  actual="$(sha256sum "$file" | awk '{print $1}')"
  [ "$actual" = "$expected" ] || die "checksum mismatch for $file (expected $expected, got $actual)"
}

fetch() {
  local dest="$1" sha="$2" url="$3"
  mkdir -p "$(dirname "$dest")"
  if [ -f "$dest" ] && [ "$(sha256sum "$dest" | awk '{print $1}')" = "$sha" ]; then return; fi
  echo "[apk] downloading $(basename "$dest")"
  curl -fsSL --retry 3 --max-time 180 -o "$dest.part" "$url" || die "download failed: $url"
  verify_sha "$dest.part" "$sha"
  mv "$dest.part" "$dest"
}

if [ ! -f "$ANDROID_JAR" ]; then
  echo "[apk] downloading Android platform 34"
  mkdir -p "$TOOLCHAIN"
  curl -fsSL --retry 3 --max-time 180 -o "$TOOLCHAIN/platform-34.zip" "https://dl.google.com/android/repository/platform-34-ext7_r03.zip" || die "download failed: Android platform 34"
  unzip -o -q "$TOOLCHAIN/platform-34.zip" 'android-*/android.jar' -d "$TOOLCHAIN/platform34"
  cp "$TOOLCHAIN"/platform34/android-*/android.jar "$ANDROID_JAR"
fi
verify_sha "$ANDROID_JAR" "6cea1df3efb77103ac3e2beb9bf4718964b0e0869ab16d39d29d5cbae1c147ad"
fetch "$R8_JAR" "d31fd0dc751d48740009cdd9a485126acb1d0d14c59b9f05579479940f4adf74" "https://dl.google.com/dl/android/maven2/com/android/tools/r8/8.13.17/r8-8.13.17.jar"
fetch "$COMMONS_JAR" "293d80f54b536b74095dcd7ea3cf0a29bbfc3402519281332495f4420d370d16" "https://repo.maven.apache.org/maven2/org/apache/commons/commons-compress/1.27.1/commons-compress-1.27.1.jar"
fetch "$XZ_JAR" "95c63c1a55b22dd6453890a419cc1a640f790bbf7d8ae82db1e30aefefb08888" "https://repo.maven.apache.org/maven2/org/tukaani/xz/1.10/xz-1.10.jar"
# commons-compress 1.27 needs these at runtime for TarArchiveInputStream.
fetch "$COMMONS_IO_JAR" "f41f7baacd716896447ace9758621f62c1c6b0a91d89acee488da26fc477c84f" "https://repo.maven.apache.org/maven2/commons-io/commons-io/2.16.1/commons-io-2.16.1.jar"
fetch "$COMMONS_LANG_JAR" "4eeeae8d20c078abb64b015ec158add383ac581571cddc45c68f0c9ae0230720" "https://repo.maven.apache.org/maven2/org/apache/commons/commons-lang3/3.18.0/commons-lang3-3.18.0.jar"
fetch "$COMMONS_CODEC_JAR" "f9f6cb103f2ddc3c99a9d80ada2ae7bf0685111fd6bffccb72033d1da4e6ff23" "https://repo.maven.apache.org/maven2/commons-codec/commons-codec/1.17.1/commons-codec-1.17.1.jar"

ASSETS="$APP/src/main/assets/runtime"
[ -f "$ASSETS/manifest.json" ] || die "runtime manifest missing; run: python3 android/runtime/build-runtime.py"
ABI="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["abi"])' "$ASSETS/manifest.json")"
ROOTFS_ASSET="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["rootfs"]["asset"])' "$ASSETS/manifest.json")"
[ -f "$APP/src/main/assets/$ROOTFS_ASSET" ] || die "runtime rootfs $ROOTFS_ASSET missing; run: python3 android/runtime/build-runtime.py --arch ..."
ROOTFS_FILE="$APP/src/main/assets/$ROOTFS_ASSET"
JNI_ABI_DIR="$APP/src/main/jniLibs/$ABI"
[ -d "$JNI_ABI_DIR" ] || die "missing native libraries for $ABI; run: python3 android/runtime/build-runtime.py --arch ..."
for f in proot loader libtalloc.so.2 libandroid-shmem.so; do
  [ -f "$ASSETS/proot/$f" ] || die "missing PRoot asset $f; run: python3 android/runtime/build-runtime.py"
done
for f in libproot.so libproot-loader.so libtalloc.so libandroid-shmem.so; do
  [ -f "$JNI_ABI_DIR/$f" ] || die "missing JNI asset $ABI/$f; run: python3 android/runtime/build-runtime.py --arch ..."
done
case "$ABI" in
  arm64-v8a) ARCH_LABEL="arm64" ;;
  armeabi-v7a) ARCH_LABEL="arm" ;;
  *) ARCH_LABEL="$ABI" ;;
esac

rm -rf "$BUILD"
mkdir -p "$BUILD/classes" "$BUILD/dex" "$BUILD/gen" "$ROOT/release"
mkdir -p "$APP/src/main/res/mipmap-xxxhdpi"
[ -f "$APP/src/main/res/mipmap-xxxhdpi/ic_launcher.png" ] || cp "$ROOT/public/icons/icon-512.png" "$APP/src/main/res/mipmap-xxxhdpi/ic_launcher.png"

echo "[apk] compiling resources"
aapt2 compile --dir "$APP/src/main/res" -o "$BUILD/res.zip"
echo "[apk] linking manifest"
LINK_ARGS=(-o "$BUILD/base.apk" -I "$ANDROID_JAR" --manifest "$APP/src/main/AndroidManifest.xml" -R "$BUILD/res.zip" --java "$BUILD/gen" --auto-add-overlay)
if [ "${OPENCODE_STUDIO_DEBUGGABLE:-0}" = "1" ]; then
  LINK_ARGS+=(--debug-mode)
fi
aapt2 link "${LINK_ARGS[@]}"

echo "[apk] compiling Java"
mapfile -t JAVA_SOURCES < <(find "$APP/src/main/java" "$BUILD/gen" -name '*.java' | sort)
javac -encoding UTF-8 -source 8 -target 8 -Xlint:-options -nowarn \
  -classpath "$ANDROID_JAR:$DEPS" \
  -d "$BUILD/classes" "${JAVA_SOURCES[@]}"

echo "[apk] dexing (D8)"
jar cf "$BUILD/classes.jar" -C "$BUILD/classes" .
java -cp "$R8_JAR" com.android.tools.r8.D8 --release --min-api 26 --lib "$ANDROID_JAR" \
  --output "$BUILD/dex" "$BUILD/classes.jar" "$COMMONS_JAR" "$XZ_JAR" "$COMMONS_IO_JAR" "$COMMONS_LANG_JAR" "$COMMONS_CODEC_JAR"
[ -f "$BUILD/dex/classes.dex" ] || die "D8 did not produce classes.dex"

echo "[apk] packaging assets and native libraries"
python3 "$ANDROID_DIR/tools/package_apk.py" \
  --base "$BUILD/base.apk" \
  --out "$BUILD/app-unsigned.apk" \
  --dex "$BUILD/dex/classes.dex" \
  --assets "$APP/src/main/assets" \
  --jni "$APP/src/main/jniLibs"

zipalign -f -p 4 "$BUILD/app-unsigned.apk" "$BUILD/app-aligned.apk"

# Keep the default signing key outside the build directory so APK updates install in place.
KEYSTORE="${OPENCODE_STUDIO_KEYSTORE:-$ANDROID_DIR/.keys/release.keystore}"
STORE_PASS="${OPENCODE_STUDIO_STORE_PASSWORD:-opencodestudio}"
KEY_ALIAS="${OPENCODE_STUDIO_KEY_ALIAS:-opencodestudio}"
KEY_PASS="${OPENCODE_STUDIO_KEY_PASSWORD:-$STORE_PASS}"
if [ ! -f "$KEYSTORE" ]; then
  echo "[apk] generating a local signing key at $KEYSTORE"
  mkdir -p "$(dirname "$KEYSTORE")"
  keytool -genkeypair -keystore "$KEYSTORE" -storepass "$STORE_PASS" -keypass "$KEY_PASS" \
    -alias "$KEY_ALIAS" -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=OpenCode Studio, O=OpenCode Studio, C=US" >/dev/null
fi

OUT="$ROOT/release/opencode-studio-$VERSION-android-$ARCH_LABEL.apk"
rm -f "$OUT"
apksigner sign --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" \
  --ks-pass "pass:$STORE_PASS" --key-pass "pass:$KEY_PASS" \
  --v4-signing-enabled false \
  --out "$OUT" "$BUILD/app-aligned.apk"
rm -f "$OUT.idsig"
apksigner verify --verbose "$OUT" | sed -n '1,12p'
aapt2 dump badging "$OUT" | sed -n '1,5p'
( cd "$(dirname "$OUT")" && sha256sum "$(basename "$OUT")" > "$(basename "$OUT").sha256" )
ls -lh "$OUT" "$OUT.sha256"
echo "[apk] built $OUT"
