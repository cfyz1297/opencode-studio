package io.github.cfyz1297.opencodestudio;

import android.content.Context;
import android.content.res.AssetManager;
import android.os.StatFs;
import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import org.json.JSONObject;
import org.tukaani.xz.XZInputStream;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Extracts the bundled Ubuntu rootfs and PRoot binaries into the app's private files directory. */
final class RuntimeInstaller {
    private static final Object INSTALL_LOCK = new Object();
    interface Progress { void onProgress(double fraction, String message); }
    interface Listener { void onLines(String line); }

    static final class Manifest {
        String abi;
        String ubuntu;
        String node;
        String opencode;
        String studio;
        String rootfsAsset;
        long rootfsBytes;
        String rootfsSha256;
        String manifestSha256;
    }

    private final Context context;
    private final File filesDir;
    private final File runtimeDir;
    private final File rootfsDir;
    private final File prootDir;
    private final File homeDir;
    private final File markerFile;

    RuntimeInstaller(Context context) {
        this.context = context.getApplicationContext();
        this.filesDir = this.context.getFilesDir();
        this.runtimeDir = new File(filesDir, "runtime");
        this.rootfsDir = new File(runtimeDir, "rootfs");
        this.prootDir = new File(runtimeDir, "proot");
        this.homeDir = new File(filesDir, "studio-home");
        this.markerFile = new File(runtimeDir, "installed.json");
    }

    File runtimeDir() { return runtimeDir; }
    File rootfsDir() { return rootfsDir; }
    File prootDir() { return prootDir; }
    File homeDir() { return homeDir; }
    File hostLog() { return new File(filesDir, "studio-host.log"); }

    static String sha256Hex(byte[] data) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] hash = digest.digest(data);
        StringBuilder builder = new StringBuilder();
        for (byte value : hash) builder.append(String.format(Locale.US, "%02x", value));
        return builder.toString();
    }

    Manifest manifest() throws Exception {
        AssetManager assets = context.getAssets();
        byte[] bytes;
        try (InputStream input = assets.open("runtime/manifest.json")) {
            bytes = readAll(input);
        }
        JSONObject json = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
        JSONObject rootfs = json.getJSONObject("rootfs");
        Manifest manifest = new Manifest();
        manifest.abi = json.optString("abi", "arm64-v8a");
        manifest.ubuntu = json.optString("ubuntu", "24.04");
        manifest.node = json.optString("node", "");
        manifest.opencode = json.optString("opencode", "");
        manifest.studio = json.optString("studio", "");
        manifest.rootfsAsset = rootfs.getString("asset");
        manifest.rootfsBytes = rootfs.optLong("bytes", 0);
        manifest.rootfsSha256 = rootfs.optString("sha256", "");
        manifest.manifestSha256 = sha256Hex(bytes);
        return manifest;
    }

    private String markerValue(Manifest manifest) {
        return manifest.manifestSha256 + ":" + manifest.rootfsSha256 + ":" + manifest.rootfsBytes;
    }

    boolean isInstalled() {
        try {
            Manifest manifest = manifest();
            if (!markerFile.isFile()) return false;
            String saved = readText(markerFile).trim();
            if (!saved.equals(markerValue(manifest))) return false;
            return new File(rootfsDir, "opt/node/bin/node").isFile()
                && new File(rootfsDir, "opt/opencode/opencode").isFile()
                && new File(rootfsDir, "opt/opencode-studio/dist/index.html").isFile();
        } catch (Exception error) {
            return false;
        }
    }

    /** Installs or repairs the runtime. Safe to call from a foreground service worker thread. */
    Manifest ensureInstalled(Progress progress) throws Exception {
        synchronized (INSTALL_LOCK) {
            return ensureInstalledLocked(progress);
        }
    }

    private Manifest ensureInstalledLocked(Progress progress) throws Exception {
        Manifest manifest = manifest();
        runtimeDir.mkdirs();
        installProot();
        cleanupStaleStaging();
        if (isInstalled()) {
            prepareHome();
            progress.onProgress(1.0, "Linux runtime is ready");
            return manifest;
        }
        long needed = Math.max(manifest.rootfsBytes * 3L, 900L * 1024L * 1024L);
        StatFs stat = new StatFs(filesDir.getAbsolutePath());
        long available = stat.getAvailableBytes();
        if (available < needed) {
            throw new IllegalStateException("Not enough free space: " + (available / 1000000L) + " MB available, about " + (needed / 1000000L) + " MB needed");
        }
        // Unique staging directory: a previous interrupted unpack (or a symlink left by it) can never block a retry.
        File staging = new File(runtimeDir, "rootfs.tmp-" + System.currentTimeMillis());
        deleteTree(staging);
        try {
            Files.createDirectories(staging.toPath());
        } catch (Exception createError) {
            deleteTree(staging);
            throw new IllegalStateException("Could not create the runtime staging directory: " + createError.getMessage());
        }
        if (!staging.isDirectory()) {
            throw new IllegalStateException("Could not create the runtime staging directory: storage is unavailable");
        }

        if (manifest.rootfsSha256 != null && !manifest.rootfsSha256.isEmpty()) {
            String assetHash;
            try (InputStream verify = context.getAssets().open(manifest.rootfsAsset, AssetManager.ACCESS_STREAMING)) {
                MessageDigest verifyDigest = MessageDigest.getInstance("SHA-256");
                byte[] verifyBuffer = new byte[1 << 16];
                int verifyCount;
                while ((verifyCount = verify.read(verifyBuffer)) != -1) verifyDigest.update(verifyBuffer, 0, verifyCount);
                assetHash = toHex(verifyDigest.digest());
            }
            if (!manifest.rootfsSha256.equalsIgnoreCase(assetHash)) {
                throw new IllegalStateException("Runtime asset failed its SHA-256 integrity check");
            }
        }
        long totalBytes = manifest.rootfsBytes > 0 ? manifest.rootfsBytes : 1;
        long lastBytes = -1;
        List<SymlinkEntry> symlinks = new ArrayList<>();
        List<HardlinkEntry> hardlinks = new ArrayList<>();
        long lastProgressTime = 0;

        try (InputStream raw = context.getAssets().open(manifest.rootfsAsset, AssetManager.ACCESS_STREAMING);
             InputStream buffered = new BufferedInputStream(raw, 1 << 16);
             InputStream xz = new XZInputStream(buffered);
             TarArchiveInputStream tar = new TarArchiveInputStream(xz)) {
            TarArchiveEntry entry;
            byte[] buffer = new byte[1 << 16];
            while ((entry = tar.getNextTarEntry()) != null) {
                String name = entry.getName();
                while (name.startsWith("./")) name = name.substring(2);
                if (name.isEmpty() || name.equals(".")) continue;
                if (name.startsWith("/")) continue;
                Path relative = Paths.get(name).normalize();
                if (relative.isAbsolute() || relative.startsWith("..")) continue;
                File target = new File(staging, relative.toString());
                String parentPath = new File(staging, relative.getParent() == null ? "" : relative.getParent().toString()).getCanonicalPath();
                if (!parentPath.equals(staging.getCanonicalPath()) && !parentPath.startsWith(staging.getCanonicalPath() + File.separator)) continue;
                if (entry.isDirectory()) {
                    target.mkdirs();
                    setMode(target, entry.getMode(), true);
                    continue;
                }
                if (entry.isSymbolicLink()) {
                    symlinks.add(new SymlinkEntry(target, entry.getLinkName()));
                    continue;
                }
                if (entry.isLink()) {
                    hardlinks.add(new HardlinkEntry(target, entry.getLinkName()));
                    continue;
                }
                if (entry.isCharacterDevice() || entry.isBlockDevice() || entry.isFIFO()) continue;
                target.getParentFile().mkdirs();
                try (OutputStream output = new FileOutputStream(target)) {
                    int count;
                    while ((count = tar.read(buffer)) != -1) {
                        output.write(buffer, 0, count);
                    }
                }
                setMode(target, entry.getMode(), false);
                long now = System.currentTimeMillis();
                if (now - lastProgressTime > 350) {
                    lastProgressTime = now;
                    double fraction = Math.max(0.0, Math.min(0.97, (double) tar.getBytesRead() / (double) totalBytes));
                    progress.onProgress(fraction, "Unpacking Linux environment");
                }
            }
        } catch (Exception error) {
            deleteTree(staging);
            throw error;
        }

        for (SymlinkEntry link : symlinks) {
            try {
                File parent = link.path.getParentFile();
                if (parent != null) parent.mkdirs();
                Path path = link.path.toPath();
                Files.deleteIfExists(path);
                Files.createSymbolicLink(path, Paths.get(link.target));
            } catch (Exception ignored) {
                // A few base-image links (for example device-specific ones) are optional.
            }
        }
        for (HardlinkEntry link : hardlinks) {
            try {
                File source = new File(staging, link.target);
                if (!source.isFile()) continue;
                link.path.getParentFile().mkdirs();
                Files.copy(source.toPath(), link.path.toPath(), StandardCopyOption.REPLACE_EXISTING);
            } catch (Exception ignored) { /* optional */ }
        }

        // Keep the previous rootfs until the new one is ready, then swap it in.
        File previous = new File(runtimeDir, "rootfs.old-" + System.currentTimeMillis());
        boolean hadPrevious = rootfsDir.exists();
        if (hadPrevious && !rootfsDir.renameTo(previous)) deleteTree(rootfsDir);
        boolean moved = false;
        try {
            Files.move(staging.toPath(), rootfsDir.toPath(), StandardCopyOption.ATOMIC_MOVE);
            moved = true;
        } catch (Exception atomicError) {
            try {
                Files.move(staging.toPath(), rootfsDir.toPath(), StandardCopyOption.REPLACE_EXISTING);
                moved = true;
            } catch (Exception moveError) {
                deleteTree(rootfsDir);
                copyTree(staging.toPath(), rootfsDir.toPath());
                deleteTree(staging);
                moved = rootfsDir.isDirectory();
            }
        }
        if (!moved) {
            if (hadPrevious && previous.exists()) previous.renameTo(rootfsDir);
            throw new IllegalStateException("Could not move the extracted Linux environment into place");
        }
        deleteTree(previous);
        prepareHome();
        JSONObject marker = new JSONObject();
        marker.put("marker", markerValue(manifest));
        marker.put("installedAt", System.currentTimeMillis());
        writeText(markerFile, marker.toString());
        progress.onProgress(1.0, "Linux environment installed");
        return manifest;
    }

    void installProot() throws Exception {
        prootDir.mkdirs();
        AssetManager assets = context.getAssets();
        String[] names = {"proot", "loader", "libtalloc.so.2", "libandroid-shmem.so"};
        for (String name : names) {
            byte[] bytes;
            try (InputStream input = assets.open("runtime/proot/" + name)) {
                bytes = readAll(input);
            }
            File target = new File(prootDir, name);
            if (target.isFile() && target.length() == bytes.length && sameBytes(target, bytes)) {
                target.setReadable(true, true);
                target.setExecutable(true, false);
                continue;
            }
            File temp = new File(prootDir, "." + name + ".new");
            try (FileOutputStream output = new FileOutputStream(temp)) {
                output.write(bytes);
            }
            temp.setReadable(true, true);
            temp.setExecutable(true, false);
            try {
                Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (Exception error) {
                target.delete();
                Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            target.setReadable(true, true);
            target.setExecutable(true, false);
        }
    }

    void prepareHome() {
        File guestTmp = new File(rootfsDir, "tmp/opencode");
        guestTmp.mkdirs();
        guestTmp.setReadable(true, false);
        guestTmp.setWritable(true, false);
        guestTmp.setExecutable(true, false);
        new File(homeDir, "workspace").mkdirs();
        new File(homeDir, ".local/share").mkdirs();
        new File(homeDir, ".config").mkdirs();
        new File(homeDir, ".cache").mkdirs();
        new File(homeDir, ".local/share/opencode-studio").mkdirs();
    }

    void writeResolvConf(List<String> dns) {
        try {
            File etc = new File(rootfsDir, "etc");
            if (!etc.isDirectory()) return;
            List<String> servers = new ArrayList<>();
            for (String server : dns) {
                if (server != null && !server.isEmpty() && !servers.contains(server)) servers.add(server);
            }
            for (String fallback : new String[]{"1.1.1.1", "8.8.8.8"}) {
                if (!servers.contains(fallback)) servers.add(fallback);
            }
            StringBuilder text = new StringBuilder();
            for (String server : servers.subList(0, Math.min(4, servers.size()))) text.append("nameserver ").append(server).append('\n');
            text.append("options timeout:2 attempts:2\n");
            File resolv = new File(etc, "resolv.conf");
            if (resolv.exists()) resolv.delete();
            writeText(resolv, text.toString());
        } catch (Exception ignored) { /* guest DNS is best effort */ }
    }

    private static final class SymlinkEntry {
        final File path;
        final String target;
        SymlinkEntry(File path, String target) { this.path = path; this.target = target; }
    }

    private static final class HardlinkEntry {
        final File path;
        final String target;
        HardlinkEntry(File path, String target) { this.path = path; this.target = target; }
    }

    private static void setMode(File file, int mode, boolean directory) {
        boolean executable = directory || (mode & 0111) != 0;
        file.setReadable(true, false);
        file.setWritable(true, false);
        if (executable) file.setExecutable(true, false);
    }

    private static boolean sameBytes(File file, byte[] bytes) throws IOException {
        if (file.length() != bytes.length) return false;
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[8192];
            int offset = 0;
            int count;
            while ((count = input.read(buffer)) != -1) {
                for (int i = 0; i < count; i++) {
                    if (offset + i >= bytes.length || buffer[i] != bytes[offset + i]) return false;
                }
                offset += count;
            }
            return offset == bytes.length;
        }
    }

    static byte[] readAll(InputStream input) throws IOException {
        java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int count;
        while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
        return output.toByteArray();
    }

    static String readText(File file) throws IOException {
        try (InputStream input = new FileInputStream(file)) {
            return new String(readAll(input), StandardCharsets.UTF_8);
        }
    }

    static void writeText(File file, String text) throws IOException {
        File parent = file.getParentFile();
        if (parent != null) parent.mkdirs();
        try (OutputStream output = new FileOutputStream(file)) {
            output.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder builder = new StringBuilder();
        for (byte value : bytes) builder.append(String.format(Locale.US, "%02x", value));
        return builder.toString();
    }

    /** Removes interrupted unpack directories without following symlinks. */
    private void cleanupStaleStaging() {
        File[] children = runtimeDir.listFiles();
        if (children == null) return;
        for (File child : children) {
            String name = child.getName();
            if (name != null && (name.startsWith("rootfs.tmp") || name.startsWith("rootfs.old"))) deleteTree(child);
        }
    }

    static void deleteTree(File file) {
        if (file == null) return;
        try {
            Path root = file.toPath();
            if (!Files.exists(root, LinkOption.NOFOLLOW_LINKS)) return;
            Files.walkFileTree(root, new SimpleFileVisitor<Path>() {
                @Override
                public FileVisitResult visitFile(Path path, BasicFileAttributes attrs) {
                    try { Files.deleteIfExists(path); }
                    catch (Exception error) {
                        try { path.toFile().setWritable(true); Files.deleteIfExists(path); } catch (Exception ignored) { /* best effort */ }
                    }
                    return FileVisitResult.CONTINUE;
                }
                @Override
                public FileVisitResult visitFileFailed(Path path, IOException error) {
                    try { Files.deleteIfExists(path); } catch (Exception ignored) { /* best effort */ }
                    return FileVisitResult.CONTINUE;
                }
                @Override
                public FileVisitResult postVisitDirectory(Path dir, IOException error) {
                    try { Files.deleteIfExists(dir); }
                    catch (Exception deleteError) {
                        try { dir.toFile().setWritable(true); Files.deleteIfExists(dir); } catch (Exception ignored) { /* best effort */ }
                    }
                    return FileVisitResult.CONTINUE;
                }
            });
        } catch (Exception ignored) { /* best effort */ }
    }

    static void copyTree(Path source, Path target) throws IOException {
        Files.walkFileTree(source, new SimpleFileVisitor<Path>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) throws IOException {
                Path relative = source.relativize(dir);
                Path out = relative.toString().isEmpty() ? target : target.resolve(relative.toString());
                Files.createDirectories(out);
                return FileVisitResult.CONTINUE;
            }
            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                Path out = target.resolve(source.relativize(file).toString());
                if (out.getParent() != null) Files.createDirectories(out.getParent());
                if (attrs.isSymbolicLink()) {
                    Files.deleteIfExists(out);
                    Files.createSymbolicLink(out, Files.readSymbolicLink(file));
                } else {
                    Files.copy(file, out, StandardCopyOption.REPLACE_EXISTING);
                    out.toFile().setExecutable(file.toFile().canExecute(), false);
                }
                return FileVisitResult.CONTINUE;
            }
            @Override
            public FileVisitResult visitFileFailed(Path file, IOException error) {
                return FileVisitResult.CONTINUE;
            }
        });
    }
}
