package io.github.cfyz1297.opencodestudio;

import android.os.SystemClock;
import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Single-activity WebView shell for the embedded OpenCode Studio host. */
public class MainActivity extends Activity {
    private static final String TAG = "OpenCodeStudio";
    private static final int REQUEST_FILE_CHOOSER = 1001;
    private static final int REQUEST_NOTIFICATIONS = 1002;
    private static final String BG = "#080c15";

    private WebView webView;
    private LinearLayout statusView;
    private TextView statusText;
    private ProgressBar progressBar;
    private Button retryButton;
    private Button detailsButton;
    private Handler handler;
    private SharedPreferences prefs;
    private boolean webLoaded = false;
    private boolean fetchingLink = false;
    private int loadedPort = 0;
    private int fetchingPort = 0;
    private int fetchGeneration = 0;
    private long webRetryAt = 0;
    private String errorDetails = "";
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(StudioService.PREFS, MODE_PRIVATE);
        handler = new Handler(Looper.getMainLooper());
        applySystemBars(BG, false);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor(BG));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor(BG));
        webView.setVisibility(View.GONE);
        root.addView(webView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        configureWebView();

        statusView = new LinearLayout(this);
        statusView.setOrientation(LinearLayout.VERTICAL);
        statusView.setGravity(Gravity.CENTER);
        int padding = dp(26);
        statusView.setPadding(padding, padding, padding, padding);

        ImageView icon = new ImageView(this);
        icon.setImageResource(R.mipmap.ic_launcher);
        LinearLayout.LayoutParams iconParams = new LinearLayout.LayoutParams(dp(84), dp(84));
        iconParams.bottomMargin = dp(16);
        statusView.addView(icon, iconParams);

        TextView title = new TextView(this);
        title.setText("OpenCode Studio");
        title.setTextColor(Color.parseColor("#edf2fc"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24);
        title.setGravity(Gravity.CENTER);
        statusView.addView(title);

        statusText = new TextView(this);
        statusText.setTextColor(Color.parseColor("#a8b6ce"));
        statusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        statusText.setGravity(Gravity.CENTER);
        statusText.setLineSpacing(0f, 1.22f);
        statusText.setMaxLines(5);
        statusText.setEllipsize(android.text.TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams textParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        textParams.topMargin = dp(12);
        statusView.addView(statusText, textParams);

        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(1000);
        progressBar.setIndeterminateTintList(ColorStateList.valueOf(Color.parseColor("#5b8cff")));
        progressBar.setProgressTintList(ColorStateList.valueOf(Color.parseColor("#5b8cff")));
        LinearLayout.LayoutParams progressParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(5));
        progressParams.topMargin = dp(20);
        statusView.addView(progressBar, progressParams);

        LinearLayout actions = new LinearLayout(this);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams actionsParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        actionsParams.topMargin = dp(18);

        retryButton = new Button(this);
        retryButton.setText(tr("Retry", "Повторить"));
        retryButton.setAllCaps(false);
        retryButton.setVisibility(View.GONE);
        retryButton.setBackgroundTintList(ColorStateList.valueOf(Color.parseColor("#5b8cff")));
        retryButton.setTextColor(Color.parseColor("#06122e"));
        retryButton.setOnClickListener(view -> retry());
        LinearLayout.LayoutParams retryParams = new LinearLayout.LayoutParams(dp(138), dp(48));
        retryParams.setMargins(dp(4), 0, dp(4), 0);
        actions.addView(retryButton, retryParams);

        detailsButton = new Button(this);
        detailsButton.setText(tr("Details", "Подробнее"));
        detailsButton.setAllCaps(false);
        detailsButton.setVisibility(View.GONE);
        detailsButton.setBackgroundTintList(ColorStateList.valueOf(Color.parseColor("#172134")));
        detailsButton.setTextColor(Color.parseColor("#edf2fc"));
        detailsButton.setOnClickListener(view -> showDetailsDialog());
        LinearLayout.LayoutParams detailsParams = new LinearLayout.LayoutParams(dp(138), dp(48));
        detailsParams.setMargins(dp(4), 0, dp(4), 0);
        actions.addView(detailsButton, detailsParams);

        statusView.addView(actions, actionsParams);
        root.addView(statusView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            try { requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS); } catch (Exception ignored) { /* optional */ }
        }
        startForegroundService(new Intent(this, StudioService.class).setAction(StudioService.ACTION_START));
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (handler != null) {
            handler.removeCallbacks(pollTask);
            handler.post(pollTask);
        }
    }

    @Override
    protected void onPause() {
        if (handler != null) handler.removeCallbacks(pollTask);
        super.onPause();
    }

    private String tr(String en, String ru) {
        return StudioService.tr(this, en, ru);
    }

    private int dp(int value) {
        return (int) (value * getResources().getDisplayMetrics().density + 0.5f);
    }

    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setSupportMultipleWindows(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " OpenCodeStudioAndroid/0.1.0");
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        webView.addJavascriptInterface(new Bridge(), "OpenCodeStudioAndroid");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(request.getUrl() == null ? "" : request.getUrl().toString(), request.isForMainFrame());
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUrl(url, true);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    StudioService.appendHostLog(MainActivity.this, "main frame error: " + error.getDescription());
                    onWebLoadFailure(tr("Could not load the web interface. Retrying…", "Не удалось загрузить веб-интерфейс. Повтор…"));
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (request == null || !request.isForMainFrame() || response == null) return;
                int code = response.getStatusCode();
                if (code >= 400) {
                    StudioService.appendHostLog(MainActivity.this, "main frame HTTP " + code);
                    onWebLoadFailure(code == 401 || code == 403
                        ? tr("Session expired, reconnecting…", "Сессия истекла, переподключение…")
                        : tr("Web interface error: HTTP ", "Ошибка веб-интерфейса: HTTP ") + code);
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                // Full loads happen only for fresh local login links (including after a host restart).
                // Drop older loopback entries so hardware Back never revisits a dead port/login page.
                if (url != null && (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:"))) {
                    try { view.clearHistory(); } catch (Exception ignored) { /* ignore */ }
                }
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                picker.addCategory(Intent.CATEGORY_OPENABLE);
                String[] accept = params.getAcceptTypes();
                if (accept != null && accept.length > 0 && !accept[0].trim().isEmpty()) {
                    try { picker.setType(accept[0].contains("/") ? accept[0].split(";")[0] : "*/*"); } catch (Exception ignored) { picker.setType("*/*"); }
                } else picker.setType("*/*");
                if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) picker.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(picker, REQUEST_FILE_CHOOSER);
                    return true;
                } catch (Exception error) {
                    fileCallback = null;
                    try { callback.onReceiveValue(null); } catch (Exception ignored) { /* ignore */ }
                    return true;
                }
            }

            @Override
            public boolean onConsoleMessage(android.webkit.ConsoleMessage message) {
                StudioService.appendHostLog(MainActivity.this, message.message() + " (" + message.sourceId() + ":" + message.lineNumber() + ")");
                return true;
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                    .setTitle("OpenCode Studio")
                    .setMessage(message)
                    .setPositiveButton(android.R.string.ok, (dialog, which) -> result.confirm())
                    .setOnCancelListener(dialog -> result.cancel())
                    .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                    .setTitle("OpenCode Studio")
                    .setMessage(message)
                    .setPositiveButton(android.R.string.ok, (dialog, which) -> result.confirm())
                    .setNegativeButton(android.R.string.cancel, (dialog, which) -> result.cancel())
                    .setOnCancelListener(dialog -> result.cancel())
                    .show();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, final JsPromptResult result) {
                final EditText input = new EditText(MainActivity.this);
                input.setText(defaultValue == null ? "" : defaultValue);
                input.setSingleLine(true);
                new AlertDialog.Builder(MainActivity.this)
                    .setTitle("OpenCode Studio")
                    .setMessage(message)
                    .setView(input)
                    .setPositiveButton(android.R.string.ok, (dialog, which) -> result.confirm(input.getText().toString()))
                    .setNegativeButton(android.R.string.cancel, (dialog, which) -> result.cancel())
                    .setOnCancelListener(dialog -> result.cancel())
                    .show();
                return true;
            }
        });
        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
                if (url == null || url.isEmpty() || url.startsWith("blob:") || url.startsWith("data:")) return;
                openExternalUrl(url);
            }
        });
    }

    private void openExternalUrl(String url) {
        if (!isExternalUrlAllowed(url)) return;
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception error) {
            Toast.makeText(this, tr("Cannot open link", "Не удалось открыть ссылку"), Toast.LENGTH_SHORT).show();
        }
    }

    private boolean isStudioOrigin(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if (!"http".equals(scheme)) return false;
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase();
        if (!("127.0.0.1".equals(host) || "localhost".equals(host) || "::1".equals(host))) return false;
        int expected = loadedPort > 0 ? loadedPort : prefs.getInt("port", 0);
        int port = uri.getPort();
        return expected > 0 && (port == expected || (port == -1 && expected == 80));
    }

    private boolean isExternalUrlAllowed(String url) {
        if (url == null || url.isEmpty()) return false;
        Uri uri = Uri.parse(url);
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if ("mailto".equals(scheme) || "tel".equals(scheme)) return true;
        if ("http".equals(scheme) || "https".equals(scheme)) return uri.getHost() != null && !uri.getHost().isEmpty();
        return false;
    }

    private boolean handleUrl(String url, boolean mainFrame) {
        if (url == null || url.isEmpty()) return false;
        Uri uri = Uri.parse(url);
        if (isStudioOrigin(uri)) return false;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if (isExternalUrlAllowed(url)) {
            if (mainFrame) openExternalUrl(url);
            return true;
        }
        if ("blob".equals(scheme)) {
            // Only blob URLs created by the Studio origin may stay in the WebView; the JS bridge is bound to it.
            int colon = url.indexOf(':');
            if (colon < 0 || colon + 1 >= url.length()) return true;
            return !isStudioOrigin(Uri.parse(url.substring(colon + 1)));
        }
        if ("about".equals(scheme) && "about:blank".equalsIgnoreCase(url)) return false;
        return true;
    }

    private final Runnable pollTask = new Runnable() {
        @Override
        public void run() {
            try { refreshStatus(); } catch (Exception ignored) { /* keep polling */ }
            handler.postDelayed(this, 500);
        }
    };

    private void refreshStatus() {
        String status = prefs.getString("status", "");
        String message = prefs.getString("message", "");
        int port = prefs.getInt("port", 0);
        if ("running".equals(status)) {
            if (webLoaded && loadedPort == port && port > 0) return;
            if (SystemClock.uptimeMillis() < webRetryAt) return;
            if (webLoaded && loadedPort != port) {
                webLoaded = false;
                webView.setVisibility(View.GONE);
                statusView.setVisibility(View.VISIBLE);
            }
            statusText.setText(tr("Opening web interface…", "Открытие веб-интерфейса…"));
            progressBar.setIndeterminate(false);
            progressBar.setProgress(1000);
            retryButton.setVisibility(View.GONE);
            detailsButton.setVisibility(View.GONE);
            if (port > 0 && (!fetchingLink || fetchingPort != port)) startLoginFetch(port);
        } else if ("error".equals(status)) {
            webRetryAt = 0;
            fetchGeneration++;
            fetchingLink = false;
            fetchingPort = 0;
            if (webLoaded) {
                webLoaded = false;
                webView.stopLoading();
                webView.setVisibility(View.GONE);
                statusView.setVisibility(View.VISIBLE);
            }
            String summary = prefs.getString("errorSummary", "");
            if (summary == null || summary.isEmpty()) summary = message == null || message.isEmpty() ? tr("Could not start OpenCode Studio", "Не удалось запустить OpenCode Studio") : message;
            retryButton.setText(tr("Retry", "Повторить"));
            showError(summary, prefs.getString("errorDetails", ""));
        } else if ("stopped".equals(status)) {
            webRetryAt = 0;
            fetchGeneration++;
            fetchingLink = false;
            fetchingPort = 0;
            if (webLoaded) {
                webLoaded = false;
                webView.stopLoading();
                webView.setVisibility(View.GONE);
                loadedPort = 0;
            }
            statusText.setText(message == null || message.isEmpty() ? tr("Stopped", "Остановлено") : message);
            statusText.setMaxLines(2);
            progressBar.setIndeterminate(false);
            progressBar.setProgress(0);
            detailsButton.setVisibility(View.GONE);
            retryButton.setText(tr("Start", "Запустить"));
            retryButton.setVisibility(View.VISIBLE);
            statusView.setVisibility(View.VISIBLE);
        } else {
            webRetryAt = 0;
            fetchGeneration++;
            fetchingLink = false;
            fetchingPort = 0;
            if (webLoaded) {
                webLoaded = false;
                webView.stopLoading();
                webView.setVisibility(View.GONE);
                statusView.setVisibility(View.VISIBLE);
                loadedPort = 0;
            }
            showProgress(message, prefs.getFloat("progress", 0f));
        }
    }

    private void showProgress(String message, float progress) {
        statusText.setText(message == null || message.isEmpty() ? tr("Preparing…", "Подготовка…") : message);
        statusText.setMaxLines(2);
        progressBar.setVisibility(View.VISIBLE);
        progressBar.setIndeterminate(false);
        progressBar.setProgress((int) Math.round(Math.max(0f, Math.min(1f, progress)) * 1000));
        retryButton.setVisibility(View.GONE);
        detailsButton.setVisibility(View.GONE);
        statusView.setVisibility(View.VISIBLE);
    }

    private void showError(String summary, String details) {
        errorDetails = details == null ? "" : details;
        statusText.setText(summary);
        statusText.setMaxLines(5);
        progressBar.setVisibility(View.VISIBLE);
        progressBar.setIndeterminate(false);
        progressBar.setProgress(0);
        retryButton.setText(tr("Retry", "Повторить"));
        retryButton.setVisibility(View.VISIBLE);
        detailsButton.setVisibility(errorDetails.trim().isEmpty() ? View.GONE : View.VISIBLE);
        statusView.setVisibility(View.VISIBLE);
    }

    private void showDetailsDialog() {
        String summary = prefs.getString("errorSummary", "");
        final String full = (summary == null || summary.isEmpty() ? "" : summary + "\n\n") + errorDetails;
        new AlertDialog.Builder(this)
            .setTitle(tr("Startup details", "Подробности запуска"))
            .setMessage(full)
            .setPositiveButton(tr("Copy", "Копировать"), (dialog, which) -> copyToClipboard(full, true))
            .setNegativeButton(tr("Close", "Закрыть"), (DialogInterface.OnClickListener) null)
            .show();
    }

    private void copyToClipboard(String text, boolean toast) {
        try {
            ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            if (clipboard != null) clipboard.setPrimaryClip(ClipData.newPlainText("OpenCode Studio", text == null ? "" : text));
            if (toast) Toast.makeText(this, tr("Copied", "Скопировано"), Toast.LENGTH_SHORT).show();
        } catch (Exception error) {
            if (toast) Toast.makeText(this, tr("Could not copy", "Не удалось скопировать"), Toast.LENGTH_SHORT).show();
        }
    }

    private void retry() {
        fetchGeneration++;
        fetchingLink = false;
        fetchingPort = 0;
        webLoaded = false;
        loadedPort = 0;
        prefs.edit()
            .putString("status", "starting")
            .putString("message", tr("Starting OpenCode Studio…", "Запуск OpenCode Studio…"))
            .putFloat("progress", 0f)
            .putString("errorSummary", "")
            .putString("errorDetails", "")
            .apply();
        retryButton.setVisibility(View.GONE);
        detailsButton.setVisibility(View.GONE);
        progressBar.setVisibility(View.VISIBLE);
        progressBar.setProgress(0);
        statusText.setText(tr("Starting OpenCode Studio…", "Запуск OpenCode Studio…"));
        statusView.setVisibility(View.VISIBLE);
        webView.setVisibility(View.GONE);
        try { webView.stopLoading(); webView.loadUrl("about:blank"); } catch (Exception ignored) { /* ignore */ }
        startForegroundService(new Intent(this, StudioService.class).setAction(StudioService.ACTION_RESTART));
    }

    private void startLoginFetch(final int port) {
        final int generation = ++fetchGeneration;
        fetchingLink = true;
        fetchingPort = port;
        new Thread(() -> {
            final String url = fetchLoginUrl(port);
            runOnUiThread(() -> {
                if (generation != fetchGeneration) return;
                fetchingLink = false;
                int currentPort = prefs.getInt("port", 0);
                String status = prefs.getString("status", "");
                boolean stillRunning = "running".equals(status) && currentPort == port;
                if (url != null) {
                    if (stillRunning) showWeb(url, port);
                } else if (stillRunning) {
                    showError(tr("The local host is running but did not return a login link. Tap Retry.", "Локальный хост работает, но не выдал ссылку для входа. Нажмите «Повторить»."), prefs.getString("errorDetails", ""));
                }
            });
        }, "studio-login-link").start();
    }

    private void showWeb(String url, int port) {
        webLoaded = true;
        loadedPort = port;
        webRetryAt = 0;
        statusView.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        webView.loadUrl(url);
    }

    /** Shows a retryable status while the running host is re-opened with a fresh login link. */
    private void onWebLoadFailure(String message) {
        if (!webLoaded) return;
        fetchGeneration++;
        fetchingLink = false;
        fetchingPort = 0;
        webLoaded = false;
        loadedPort = 0;
        webRetryAt = SystemClock.uptimeMillis() + 1500;
        runOnUiThread(() -> {
            if (webView != null) { webView.stopLoading(); webView.setVisibility(View.GONE); }
            statusView.setVisibility(View.VISIBLE);
            statusText.setText(message);
            statusText.setMaxLines(2);
            progressBar.setVisibility(View.VISIBLE);
            progressBar.setIndeterminate(false);
            progressBar.setProgress(0);
            detailsButton.setVisibility(View.GONE);
            retryButton.setText(tr("Retry", "Повторить"));
            retryButton.setVisibility(View.VISIBLE);
        });
    }

    private String fetchLoginUrl(int port) {
        File tokenFile = new File(getFilesDir(), "studio-home/.local/share/opencode-studio/host-token");
        long deadline = System.currentTimeMillis() + 15000;
        while (System.currentTimeMillis() < deadline) {
            HttpURLConnection connection = null;
            try {
                String token = StudioService.verifiedHostToken(tokenFile, port, 3000);
                if (token != null) {
                    connection = (HttpURLConnection) new URL("http://127.0.0.1:" + port + "/studio/api/auth/local-link").openConnection();
                    connection.setRequestMethod("POST");
                    connection.setConnectTimeout(3000);
                    connection.setReadTimeout(5000);
                    connection.setUseCaches(false);
                    connection.setDoOutput(true);
                    connection.setRequestProperty("Authorization", "Bearer " + token);
                    connection.setRequestProperty("x-ocstudio-request", "1");
                    connection.setRequestProperty("Content-Type", "application/json");
                    try (OutputStream output = connection.getOutputStream()) {
                        output.write("{}".getBytes(StandardCharsets.UTF_8));
                    }
                    int code = connection.getResponseCode();
                    if (code == 200) {
                        String body;
                        try (InputStream input = connection.getInputStream()) {
                            body = new String(RuntimeInstaller.readAll(input), StandardCharsets.UTF_8);
                        }
                        String url = new JSONObject(body).optString("url", "");
                        if (!url.isEmpty()) return url;
                    }
                }
            } catch (Exception ignored) {
                // host may still be writing its token file
            } finally {
                if (connection != null) connection.disconnect();
            }
            try { Thread.sleep(350); } catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); return null; }
        }
        return null;
    }

    private final class Bridge {
        @JavascriptInterface
        public void saveBase64(String name, String mime, String base64) {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                String safeName = name == null ? "download.bin" : name.replaceAll("[\\\\/:*?\"<>|]", "_");
                if (safeName.isEmpty() || ".".equals(safeName) || "..".equals(safeName)) safeName = "download.bin";
                String saved = "Downloads/" + safeName;
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentResolver resolver = getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, mime == null || mime.isEmpty() ? "application/octet-stream" : mime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri item = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (item == null) throw new IOException("MediaStore insert failed");
                    try (OutputStream output = resolver.openOutputStream(item)) {
                        if (output == null) throw new IOException("Cannot open Downloads output");
                        output.write(bytes);
                    }
                } else {
                    File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null) dir = getFilesDir();
                    dir.mkdirs();
                    File file = new File(dir, safeName);
                    try (FileOutputStream output = new FileOutputStream(file)) { output.write(bytes); }
                    saved = file.getAbsolutePath();
                }
                final String message = tr("Saved: ", "Сохранено: ") + saved;
                runOnUiThread(() -> Toast.makeText(MainActivity.this, message, Toast.LENGTH_LONG).show());
            } catch (Exception error) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, tr("Save failed: ", "Ошибка сохранения: ") + error.getMessage(), Toast.LENGTH_LONG).show());
            }
        }

        @JavascriptInterface
        public void toast(String message) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, message == null ? "" : message, Toast.LENGTH_SHORT).show());
        }

        @JavascriptInterface
        public void setTheme(String background, boolean light) {
            applySystemBars(background, light);
        }

        @JavascriptInterface
        public void copyText(String text) {
            try {
                ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                if (clipboard != null) clipboard.setPrimaryClip(ClipData.newPlainText("OpenCode Studio", text == null ? "" : text));
            } catch (Exception ignored) { /* JS falls back if needed */ }
        }

        @JavascriptInterface
        public String getClipboardText() {
            try {
                ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                if (clipboard == null || clipboard.getPrimaryClip() == null) return "";
                CharSequence text = clipboard.getPrimaryClip().getItemAt(0).coerceToText(MainActivity.this);
                return text == null ? "" : text.toString();
            } catch (Exception error) {
                return "";
            }
        }

        @JavascriptInterface
        public void openExternal(String url) {
            runOnUiThread(() -> openExternalUrl(url));
        }
    }

    private void applySystemBars(String background, boolean light) {
        try {
            int color = Color.parseColor(background == null || background.isEmpty() ? BG : background);
            runOnUiThread(() -> {
                try {
                    getWindow().setStatusBarColor(color);
                    getWindow().setNavigationBarColor(color);
                    View decor = getWindow().getDecorView();
                    int flags = decor.getSystemUiVisibility();
                    if (light) {
                        flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                    } else {
                        flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                    }
                    decor.setSystemUiVisibility(flags);
                } catch (Exception ignored) { /* not available on some ROMs */ }
            });
        } catch (Exception ignored) { /* invalid color from the page */ }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_FILE_CHOOSER) {
            if (fileCallback == null) return;
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int count = data.getClipData().getItemCount();
                    results = new Uri[count];
                    for (int i = 0; i < count; i++) results[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            fileCallback.onReceiveValue(results);
            fileCallback = null;
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (webView == null || webView.getVisibility() != View.VISIBLE) {
            moveTaskToBack(true);
            return;
        }
        // Close web drawers/dialogs/sheets on hardware back before navigating or leaving the app.
        String js = "(function(){var had=!!document.querySelector('.modal-backdrop, .sidebar.is-open, .session-panel, .agent-menu, details[open]');document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));var open=document.querySelectorAll('details[open]');for(var i=0;i<open.length;i++)open[i].open=false;return had?'open':'none';})()";
        try {
            webView.evaluateJavascript(js, value -> {
                if (value != null && value.contains("open")) return;
                if (webView != null && webView.canGoBack()) webView.goBack();
                else moveTaskToBack(true);
            });
        } catch (Exception error) {
            if (webView != null && webView.canGoBack()) webView.goBack();
            else moveTaskToBack(true);
        }
    }

    @Override
    protected void onDestroy() {
        if (handler != null) handler.removeCallbacks(pollTask);
        if (fileCallback != null) {
            fileCallback.onReceiveValue(null);
            fileCallback = null;
        }
        super.onDestroy();
    }
}
