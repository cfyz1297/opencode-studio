package io.github.cfyz1297.opencodestudio;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Foreground service that owns the embedded Ubuntu/PRoot runtime and the Studio Node host.
 * The WebView activity only talks to the loopback URL exposed by this service.
 */
public class StudioService extends Service {
    private static final String TAG = "OpenCodeStudio";
    private static final String CHANNEL_ID = "opencode-studio-runtime";
    private static final int NOTIFICATION_ID = 1;
    private static final SecureRandom RANDOM = new SecureRandom();
    public static final String PREFS = "studio";
    public static final String ACTION_START = "io.github.cfyz1297.opencodestudio.START";
    public static final String ACTION_RESTART = "io.github.cfyz1297.opencodestudio.RESTART";
    public static final String ACTION_STOP = "io.github.cfyz1297.opencodestudio.STOP";

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ScheduledExecutorService monitor = Executors.newSingleThreadScheduledExecutor();
    private final AtomicBoolean starting = new AtomicBoolean(false);
    private final AtomicBoolean pendingRestart = new AtomicBoolean(false);
    private volatile Process process;
    private volatile boolean stopping;
    private volatile int unhealthyChecks = 0;
    private volatile PowerManager.WakeLock wakeLock;
    private final StringBuffer tail = new StringBuffer();
    private SharedPreferences prefs;

    static String tr(Context context, String en, String ru) {
        return "ru".equalsIgnoreCase(Locale.getDefault().getLanguage()) ? ru : en;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        createChannel();
        try {
            PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
            if (power != null) {
                wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "OpenCodeStudio:runtime");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
        } catch (Exception ignored) { /* optional */ }
        monitor.scheduleWithFixedDelay(() -> {
            try { worker.execute(this::monitorCheck); } catch (Exception ignored) { /* service is shutting down */ }
        }, 5, 5, TimeUnit.SECONDS);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            stopping = true;
            updateStatus("stopped", 0.0, tr(this, "Stopped", "Остановлено"));
            worker.execute(() -> {
                stopHost();
                releaseWakeLock();
                stopForeground(true);
                stopSelf();
            });
            return START_NOT_STICKY;
        }
        startForeground(NOTIFICATION_ID, buildNotification(currentMessage()));
        if (ACTION_RESTART.equals(action)) {
            stopping = false;
            requestStart(true);
            return START_STICKY;
        }
        stopping = false;
        requestStart(false);
        return START_STICKY;
    }

    /** Queues a start/restart on the single worker thread. A request during startup is replayed afterwards. */
    private void requestStart(boolean restart) {
        if (stopping) return;
        if (starting.get()) {
            if (restart) pendingRestart.set(true);
            return;
        }
        if (!restart && process != null && process.isAlive() && "running".equals(prefs.getString("status", ""))) return;
        starting.set(true);
        prefs.edit()
            .putString("status", "starting")
            .putFloat("progress", 0f)
            .putString("message", tr(this, "Starting OpenCode Studio…", "Запуск OpenCode Studio…"))
            .putString("errorSummary", "")
            .putString("errorDetails", "")
            .apply();
        updateNotification(tr(this, "Starting OpenCode Studio…", "Запуск OpenCode Studio…"));
        worker.execute(() -> runStartLoop(restart));
    }

    private void runStartLoop(boolean firstRestart) {
        try {
            while (!stopping) {
                pendingRestart.set(false);
                stopHost();
                startRuntime();
                if (!pendingRestart.get() || stopping) break;
            }
        } finally {
            starting.set(false);
            if (pendingRestart.getAndSet(false) && !stopping) {
                requestStart(true);
            }
        }
    }

    private void startRuntime() {
        RuntimeInstaller installer = new RuntimeInstaller(this);
        synchronized (tail) { tail.setLength(0); }
        try {
            updateStatus("installing", 0.0, tr(this, "Preparing Linux environment", "Подготовка Linux-окружения"));
            RuntimeInstaller.Manifest manifest = installer.ensureInstalled((fraction, message) -> {
                String localized = message == null ? "" : message;
                if (localized.contains("Unpacking")) localized = tr(this, "Unpacking Linux environment", "Распаковка Linux-окружения");
                else if (localized.contains("installed")) localized = tr(this, "Linux environment installed", "Linux-окружение установлено");
                else if (localized.contains("ready")) localized = tr(this, "Linux runtime is ready", "Linux-окружение готово");
                updateStatus("installing", fraction, localized);
            });
            installer.writeResolvConf(dnsServers());
            updateStatus("starting", 0.0, tr(this, "Starting OpenCode Studio", "Запуск OpenCode Studio"));
            // Keep the loopback port stable: WebView localStorage (theme, accent, language, recent workspaces,
            // favorites) and the offline cache are scoped to the origin including the port.
            int port = prefs.getInt("port", 0);
            if (port <= 0 || port > 65535) {
                port = choosePort();
                prefs.edit().putInt("port", port).apply();
            }
            String lastError = tryStartOnPort(installer, port);
            if (!lastError.isEmpty() && !stopping && portOccupied(port)) {
                // A foreign process took the persisted port; pick a fresh one (preferences reset only in this rare case).
                int nextPort = choosePort();
                if (nextPort != port) {
                    prefs.edit().putInt("port", nextPort).apply();
                    appendLog("port " + port + " is busy, retrying on " + nextPort);
                    lastError = tryStartOnPort(installer, nextPort);
                }
            }
            if (!lastError.isEmpty()) throw new IllegalStateException(lastError);
        } catch (Throwable error) {
            if (stopping) return;
            Log.e(TAG, "runtime start failed", error);
            String message = error.getMessage() == null ? error.toString() : error.getMessage();
            String summary = firstLine(message);
            if (summary.isEmpty()) summary = tr(this, "Could not start OpenCode Studio", "Не удалось запустить OpenCode Studio");
            if (summary.length() > 260) summary = summary.substring(0, 257) + "…";
            String details = message;
            String log = logTail();
            if (!log.isEmpty() && !details.contains(log)) details = details + "\n\n" + tr(this, "Host log:", "Лог хоста:") + "\n" + log;
            updateError(summary, details);
            stopHost();
        }
    }

    /** Tries the PRoot launch modes on one loopback port. Returns an empty string on success. */
    private String tryStartOnPort(RuntimeInstaller installer, int port) {
        String lastError = "";
        int preferred = prefs.getInt("launch_mode", 0);
        List<Integer> modes = new ArrayList<>();
        modes.add(preferred % 4);
        for (int mode = 0; mode < 4; mode++) if (!modes.contains(mode)) modes.add(mode);
        for (int mode : modes) {
            if (stopping) return "";
            String modeError = "";
            try {
                stopHost();
                Process started = launchProot(installer, mode, port);
                if (stopping) { try { started.destroyForcibly(); } catch (Exception ignored) { /* service is stopping */ } return ""; }
                process = started;
                if (waitForHost(port, 25000, started)) {
                    prefs.edit().putInt("port", port).putInt("launch_mode", mode).putString("errorSummary", "").putString("errorDetails", "").apply();
                    updateStatus("running", 1.0, tr(this, "OpenCode Studio is running", "OpenCode Studio запущен"));
                    return "";
                }
                modeError = tr(this, "OpenCode host did not respond (launch mode " + mode + ")", "Хост OpenCode не ответил (режим запуска " + mode + ")");
                stopHost();
            } catch (Exception error) {
                modeError = (error.getMessage() == null ? error.toString() : error.getMessage());
                stopHost();
            }
            lastError = modeError;
            appendLog(modeError);
        }
        return lastError.isEmpty() ? tr(this, "Could not start OpenCode Studio", "Не удалось запустить OpenCode Studio") : lastError;
    }

    private boolean portOccupied(int port) {
        if (port <= 0) return false;
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 400);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static String firstLine(String value) {
        if (value == null) return "";
        for (String line : value.split("\\r?\\n")) {
            String trimmed = line.trim();
            if (!trimmed.isEmpty()) return trimmed;
        }
        return "";
    }

    private Process launchProot(RuntimeInstaller installer, int mode, int port) throws IOException {
        File filesDir = getFilesDir();
        File rootfs = installer.rootfsDir();
        File home = installer.homeDir();
        File prootDir = installer.prootDir();
        boolean nativeMode = mode >= 2;
        boolean useLinker = mode % 2 == 1;
        File nativeDir = new File(getApplicationInfo().nativeLibraryDir);
        File proot = nativeMode ? new File(nativeDir, "libproot.so") : new File(prootDir, "proot");
        File loader = nativeMode ? new File(nativeDir, "libproot-loader.so") : new File(prootDir, "loader");
        if (!proot.isFile() || !loader.isFile()) {
            throw new IllegalStateException("PRoot binaries are missing (mode " + mode + ")");
        }
        String libDir = nativeMode ? nativeDir.getAbsolutePath() : prootDir.getAbsolutePath();
        File linker = new File("/system/bin/linker64");
        List<String> command = new ArrayList<>();
        if (useLinker && linker.isFile()) {
            command.add(linker.getAbsolutePath());
            command.add(proot.getAbsolutePath());
        } else {
            command.add(proot.getAbsolutePath());
        }
        command.addAll(Arrays.asList(
            "--link2symlink", "-0", "--kill-on-exit",
            "-r", rootfs.getAbsolutePath(),
            "-b", "/dev", "-b", "/proc", "-b", "/sys",
            "-b", home.getAbsolutePath() + ":/root",
            "-w", "/root/workspace",
            "/usr/bin/env", "-i",
            "HOME=/root",
            "PATH=/opt/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "LANG=C.UTF-8", "LC_ALL=C.UTF-8", "TERM=xterm-256color", "SHELL=/bin/bash",
            "USER=root", "LOGNAME=root",
            "OPENCODE_DISABLE_AUTOUPDATE=1",
            "COLORTERM=truecolor"
        ));
        if (new File(rootfs, "opt/opencode-studio/lib/librenameat.so").isFile()) {
            command.add("LD_PRELOAD=/opt/opencode-studio/lib/librenameat.so");
        }
        command.addAll(Arrays.asList(
            "/opt/node/bin/node", "/opt/opencode-studio/bin/opencode-studio.mjs",
            "start", "--replace", "--no-open", "--child", "--port", String.valueOf(port),
            "--home", "/root/.local/share/opencode-studio"
        ));
        File tmp = new File(getCacheDir(), "proot-tmp");
        tmp.mkdirs();
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.directory(home);
        builder.redirectErrorStream(true);
        builder.environment().clear();
        builder.environment().put("PATH", "/system/bin:/system/xbin");
        builder.environment().put("HOME", filesDir.getAbsolutePath());
        builder.environment().put("TMPDIR", tmp.getAbsolutePath());
        builder.environment().put("PROOT_TMP_DIR", tmp.getAbsolutePath());
        builder.environment().put("PROOT_LOADER", loader.getAbsolutePath());
        builder.environment().put("LD_LIBRARY_PATH", libDir);
        builder.environment().put("PROOT_NO_SECCOMP", "1");
        builder.environment().put("ANDROID_ROOT", System.getenv("ANDROID_ROOT") != null ? System.getenv("ANDROID_ROOT") : "/system");
        builder.environment().put("ANDROID_DATA", System.getenv("ANDROID_DATA") != null ? System.getenv("ANDROID_DATA") : "/data");
        appendLog("launch mode " + mode + " on port " + port);
        Process started = builder.start();
        try { started.getOutputStream().close(); } catch (Exception ignored) { /* no stdin */ }
        final Process current = started;
        Thread pump = new Thread(() -> pumpOutput(current), "studio-host-log");
        pump.setDaemon(true);
        pump.start();
        return started;
    }

    private void pumpOutput(Process source) {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(source.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                appendLog(line);
            }
        } catch (Exception ignored) { /* process ended */ }
    }

    private boolean waitForHost(int port, long timeoutMs, Process source) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (source != null && !source.isAlive()) return false;
            if (hostHealthy(port, 700)) return true;
            try { Thread.sleep(400); } catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); return false; }
        }
        return false;
    }

    private static String toHex(byte[] bytes) {
        StringBuilder builder = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) builder.append(String.format(Locale.US, "%02x", value));
        return builder.toString();
    }

    /**
     * Returns the host token only after the loopback server proves it knows the same token.
     * This stops a local app that grabbed the port from receiving Studio's host token.
     */
    static String verifiedHostToken(File tokenFile, int port, int timeoutMs) {
        if (port <= 0 || timeoutMs <= 0) return null;
        HttpURLConnection connection = null;
        try {
            String token = new JSONObject(RuntimeInstaller.readText(tokenFile)).optString("token", "");
            if (token.isEmpty()) return null;
            byte[] nonce = new byte[16];
            RANDOM.nextBytes(nonce);
            String challenge = toHex(nonce);
            connection = (HttpURLConnection) new URL("http://127.0.0.1:" + port + "/studio/api/health").openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(timeoutMs);
            connection.setReadTimeout(timeoutMs);
            connection.setUseCaches(false);
            connection.setRequestProperty("x-ocstudio-challenge", challenge);
            connection.setRequestProperty("Accept", "application/json");
            if (connection.getResponseCode() != 200) return null;
            StringBuilder body = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                char[] buffer = new char[512];
                int count;
                while (body.length() < 4096 && (count = reader.read(buffer)) != -1) {
                    body.append(buffer, 0, Math.min(count, 4096 - body.length()));
                }
            }
            String proof = new JSONObject(body.toString()).optString("proof", "");
            if (proof.isEmpty()) return null;
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(token.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            String expected = toHex(mac.doFinal(challenge.getBytes(StandardCharsets.UTF_8)));
            if (!MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8), proof.toLowerCase(Locale.US).getBytes(StandardCharsets.UTF_8))) return null;
            return token;
        } catch (Exception ignored) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private boolean hostHealthy(int port, int timeoutMs) {
        if (port <= 0) return false;
        File tokenFile = new File(getFilesDir(), "studio-home/.local/share/opencode-studio/host-token");
        return verifiedHostToken(tokenFile, port, timeoutMs) != null;
    }

    /** Runs on the worker thread. Restarts the host automatically if it exits or stops answering. */
    private void monitorCheck() {
        if (stopping || starting.get()) return;
        if (!"running".equals(prefs.getString("status", ""))) return;
        Process current = process;
        int port = prefs.getInt("port", 0);
        boolean alive = current != null && current.isAlive();
        if (alive && hostHealthy(port, 1500)) {
            unhealthyChecks = 0;
            return;
        }
        unhealthyChecks++;
        if (alive && unhealthyChecks < 2) return;
        unhealthyChecks = 0;
        if (!starting.compareAndSet(false, true)) return;
        updateStatus("starting", 0.0, tr(this, "Restarting OpenCode Studio…", "Перезапуск OpenCode Studio…"));
        try {
            stopHost();
            startRuntime();
        } finally {
            starting.set(false);
        }
    }

    private void stopHost() {
        Process current = process;
        process = null;
        if (current == null) return;
        try { current.destroy(); } catch (Exception ignored) { /* ignore */ }
        try {
            if (!current.waitFor(5, TimeUnit.SECONDS)) {
                current.destroyForcibly();
                current.waitFor(3, TimeUnit.SECONDS);
            }
        } catch (Exception ignored) {
            try { current.destroyForcibly(); } catch (Exception ignoredAgain) { /* ignore */ }
        }
    }

    private int choosePort() throws IOException {
        try (ServerSocket socket = new ServerSocket()) {
            socket.setReuseAddress(true);
            socket.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0));
            return socket.getLocalPort();
        }
    }

    private List<String> dnsServers() {
        List<String> ipv4 = new ArrayList<>();
        List<String> ipv6 = new ArrayList<>();
        try {
            ConnectivityManager manager = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (manager != null) {
                Network network = manager.getActiveNetwork();
                LinkProperties properties = network == null ? null : manager.getLinkProperties(network);
                if (properties != null) {
                    for (InetAddress address : properties.getDnsServers()) {
                        String host = address.getHostAddress();
                        if (host == null || host.contains("%")) continue;
                        if (host.contains(":")) { if (!ipv6.contains(host)) ipv6.add(host); }
                        else if (!ipv4.contains(host)) ipv4.add(host);
                    }
                }
            }
        } catch (Exception ignored) { /* fall back to public DNS */ }
        List<String> servers = new ArrayList<>(ipv4);
        servers.addAll(ipv6);
        return servers;
    }

    private String currentMessage() {
        String message = prefs.getString("message", "");
        if (message != null && !message.isEmpty()) return message;
        return tr(this, "OpenCode Studio", "OpenCode Studio");
    }

    private void updateStatus(String status, double progress, String message) {
        prefs.edit()
            .putString("status", status)
            .putFloat("progress", (float) Math.max(0.0, Math.min(1.0, progress)))
            .putString("message", message == null ? "" : message)
            .apply();
        if (!"error".equals(status)) {
            String text = message == null ? "OpenCode Studio" : message;
            try {
                NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (manager != null && !"stopped".equals(status)) manager.notify(NOTIFICATION_ID, buildNotification(text));
            } catch (Exception ignored) { /* notifications are optional */ }
        }
    }

    private void updateError(String summary, String details) {
        prefs.edit()
            .putString("status", "error")
            .putFloat("progress", 0.0f)
            .putString("message", summary)
            .putString("errorSummary", summary)
            .putString("errorDetails", details == null ? "" : details)
            .apply();
        try {
            NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (manager != null) manager.notify(NOTIFICATION_ID, buildNotification(summary));
        } catch (Exception ignored) { /* notifications are optional */ }
    }

    private void updateNotification(String text) {
        try {
            NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (manager != null) manager.notify(NOTIFICATION_ID, buildNotification(text));
        } catch (Exception ignored) { /* notifications are optional */ }
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent content = PendingIntent.getActivity(this, 1, open, flags);
        Intent stop = new Intent(this, StudioService.class).setAction(ACTION_STOP);
        PendingIntent stopIntent = PendingIntent.getService(this, 2, stop, flags);
        String shortText = text != null && text.length() > 140 ? text.substring(0, 140) + "…" : (text == null ? "" : text);
        Notification.Action stopAction = new Notification.Action.Builder(
            android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
            "Stop", stopIntent).build();
        return new Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("OpenCode Studio")
            .setContentText(shortText)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentIntent(content)
            .setOngoing(true)
            .addAction(stopAction)
            .build();
    }

    private void createChannel() {
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "OpenCode Studio runtime", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Keeps the embedded Linux runtime running");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    private void appendLog(String line) {
        if (line == null) return;
        String clean = line.replaceAll("[\\r\\n]+", " ");
        synchronized (tail) {
            tail.append(clean).append('\n');
            if (tail.length() > 12000) tail.delete(0, tail.length() - 8000);
        }
        Log.i(TAG, clean);
        synchronized (StudioService.this) {
            try {
                File file = new File(getFilesDir(), "studio-host.log");
                if (file.exists() && file.length() > 2L * 1024 * 1024) {
                    try (FileInputStream input = new FileInputStream(file)) {
                        byte[] keep = new byte[1024 * 1024];
                        long skip = Math.max(0, file.length() - keep.length);
                        long skipped = 0;
                        while (skipped < skip) skipped += input.skip(skip - skipped);
                        int read = 0;
                        while (read < keep.length) {
                            int count = input.read(keep, read, keep.length - read);
                            if (count < 0) break;
                            read += count;
                        }
                        try (FileOutputStream trim = new FileOutputStream(file, false)) {
                            trim.write(keep, 0, read);
                        }
                    }
                }
                String stamp = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date());
                try (OutputStream output = new FileOutputStream(file, true)) {
                    output.write((stamp + " " + clean + "\n").getBytes(StandardCharsets.UTF_8));
                }
            } catch (Exception ignored) { /* logging must never break the runtime */ }
        }
    }

    private String logTail() {
        synchronized (tail) {
            String value = tail.toString().trim();
            if (value.length() > 4000) return value.substring(value.length() - 4000);
            return value;
        }
    }

    public static void appendHostLog(Context context, String line) {
        try {
            File file = new File(context.getFilesDir(), "studio-host.log");
            String stamp = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date());
            try (OutputStream output = new FileOutputStream(file, true)) {
                output.write((stamp + " [web] " + line + "\n").getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) { /* ignore */ }
    }

    private void releaseWakeLock() {
        try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); } catch (Exception ignored) { /* ignore */ }
    }

    @Override
    public void onDestroy() {
        stopping = true;
        try { monitor.shutdownNow(); } catch (Exception ignored) { /* ignore */ }
        final Process current = process;
        process = null;
        if (current != null) {
            try { current.destroy(); } catch (Exception ignored) { /* ignore */ }
            Thread killer = new Thread(() -> {
                try { if (!current.waitFor(2, TimeUnit.SECONDS)) current.destroyForcibly(); } catch (Exception ignoredKill) { /* ignore */ }
            }, "studio-host-stop");
            killer.setDaemon(true);
            killer.start();
        }
        releaseWakeLock();
        worker.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
