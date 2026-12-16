package cn.willvar.vista;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Process;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import java.io.ByteArrayInputStream;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.Predicate;
import org.json.JSONObject;

public final class VistaActivity extends Activity {
    private static final int PICK_FILES = 2;
    private FrameLayout root;
    private LinearLayout statusPanel;
    private TextView message;
    private Button startButton;
    private WebView web;
    private volatile VistaService.Endpoint displayed;
    private OnBackInvokedCallback backCallback;
    private Object pendingBack;
    private WebMessagePort hostStatePort;
    private int startupPage;
    private volatile AndroidShare shared;
    private final AndroidDownload downloads = new AndroidDownload(this);
    private Insets webSafeArea = Insets.NONE;
    private boolean composerFocused;
    private boolean pickerOpen;
    private ValueCallback<Uri[]> pendingFiles;
    private VistaService.Connection service;
    private boolean bound;
    private final Consumer<VistaService.Endpoint> observer = this::display;
    private final ServiceConnection connection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            service = (VistaService.Connection) binder;
            service.observe(observer);
        }

        @Override public void onServiceDisconnected(ComponentName name) {
            service = null;
            showStatus(R.string.failed);
        }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        shared = (AndroidShare) getLastNonConfigurationInstance();
        if (state == null && shared == null) receiveShare(getIntent());
        if (Build.VERSION.SDK_INT >= 33) {
            backCallback = this::onBackPressed;
            // Default priority leaves Back available to the input method first.
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
        }
        root = new FrameLayout(this);
        Window window = getWindow();
        window.setDecorFitsSystemWindows(false);
        WindowManager.LayoutParams attributes = window.getAttributes();
        attributes.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
        window.setAttributes(attributes);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        window.setNavigationBarDividerColor(Color.TRANSPARENT);
        window.setStatusBarContrastEnforced(false);
        window.setNavigationBarContrastEnforced(false);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsets.Type.ime());
            // Resize for the keyboard here. The full-bleed WebView draws the bars area;
            // its controls only need the part not already covered by this resize.
            view.setPadding(ime.left, ime.top, ime.right, ime.bottom);
            Insets safe = Insets.of(Math.max(0, bars.left - ime.left), Math.max(0, bars.top - ime.top),
                    Math.max(0, bars.right - ime.right), Math.max(0, bars.bottom - ime.bottom));
            statusPanel.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            if (!safe.equals(webSafeArea)) {
                webSafeArea = safe;
                if (web != null && hostStatePort != null) web.evaluateJavascript(safeAreaScript(safe), null);
            }
            // Don't also apply the same insets through newer WebView engines.
            return WindowInsets.CONSUMED;
        });
        statusPanel = new LinearLayout(this);
        statusPanel.setOrientation(LinearLayout.VERTICAL);
        statusPanel.setGravity(Gravity.CENTER);
        message = new TextView(this);
        statusPanel.addView(message);
        startButton = new Button(this);
        startButton.setText(R.string.start);
        startButton.setOnClickListener(view -> startVista());
        statusPanel.addView(startButton);
        setContentView(root);
        showStatus(R.string.starting);
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED && !getPreferences(0).getBoolean("asked_notifications", false)) {
            getPreferences(0).edit().putBoolean("asked_notifications", true).apply();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (AndroidShare.isShare(intent)) {
            receiveShare(intent);
            if (displayed == null) startVista();
        }
    }

    @Override public Object onRetainNonConfigurationInstance() { return shared; }

    private void receiveShare(Intent intent) {
        if (!AndroidShare.isShare(intent)) return;
        if (shared != null) {
            Toast.makeText(this, R.string.share_pending, Toast.LENGTH_SHORT).show();
            return;
        }
        try {
            shared = AndroidShare.read(this, intent);
            publishShare();
        } catch (RuntimeException invalid) {
            Toast.makeText(this, R.string.share_unavailable, Toast.LENGTH_SHORT).show();
        }
    }

    private void publishShare() {
        if (hostStatePort != null && shared != null) hostStatePort.postMessage(shared.message());
    }

    @Override protected void onStart() {
        super.onStart();
        startVista();
    }

    private void startVista() {
        Intent intent = new Intent(this, VistaService.class);
        try {
            startForegroundService(intent);
            if (!bound) bound = bindService(intent, connection, Context.BIND_AUTO_CREATE);
            if (!bound) showStatus(R.string.failed);
        } catch (IllegalStateException | SecurityException failure) {
            showStatus(R.string.failed);
        }
    }

    private void display(VistaService.Endpoint endpoint) {
        if (endpoint == null) {
            showStatus(service.status());
            return;
        }
        if (endpoint == displayed) return;
        releaseWebView();
        if (WebView.getCurrentWebViewPackage() == null) {
            showStatus(R.string.update_webview);
            return;
        }
        root.removeAllViews();
        WebView view = new WebView(this);
        view.setVisibility(View.INVISIBLE);
        view.setBackgroundColor(getColor(R.color.vista_startup_background));
        web = view;
        displayed = endpoint;
        view.getSettings().setJavaScriptEnabled(true);
        view.getSettings().setDomStorageEnabled(true);
        view.getSettings().setAllowFileAccess(false);
        view.getSettings().setAllowContentAccess(false);
        Uri origin = Uri.parse(endpoint.origin);
        Predicate<Uri> local = url -> displayed == endpoint && "http".equals(url.getScheme())
                && origin.getAuthority().equals(url.getEncodedAuthority());
        view.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView source, ValueCallback<Uri[]> callback,
                    FileChooserParams params) {
                String url = source.getUrl();
                if (source != web || url == null || !local.test(Uri.parse(url)) || pickerOpen) return false;
                int mode = params.getMode();
                if (mode != FileChooserParams.MODE_OPEN && mode != FileChooserParams.MODE_OPEN_MULTIPLE) return false;
                Intent options = params.createIntent();
                Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(options.getType() == null ? "*/*" : options.getType())
                        .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, mode == FileChooserParams.MODE_OPEN_MULTIPLE);
                String[] mimeTypes = options.getStringArrayExtra(Intent.EXTRA_MIME_TYPES);
                if (mimeTypes != null) picker.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes);
                try {
                    startActivityForResult(picker, PICK_FILES);
                } catch (ActivityNotFoundException | SecurityException failure) {
                    return false;
                }
                pickerOpen = true;
                pendingFiles = callback;
                return true;
            }
        });
        view.setDownloadListener((url, agent, disposition, type, length) -> {
            if (view == web && displayed == endpoint && !pickerOpen) downloads.offer(endpoint, url, disposition, type);
        });
        view.setWebViewClient(new WebViewClient() {

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (local.test(url)) {
                    String path = url.getEncodedPath();
                    return path != null && path.startsWith(AndroidShare.PATH);
                }
                if (request.isForMainFrame() && request.hasGesture() && !"127.0.0.1".equals(url.getHost())
                        && ("https".equals(url.getScheme()) || "http".equals(url.getScheme()))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE));
                    } catch (ActivityNotFoundException ignored) { }
                }
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (local.test(request.getUrl())) {
                    String path = request.getUrl().getEncodedPath();
                    if (path == null || !path.startsWith(AndroidShare.PATH)) return null;
                    AndroidShare share = shared;
                    return share == null ? AndroidShare.unavailable() : share.file(VistaActivity.this, request);
                }
                // The session cookie must never be sent to another local port.
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", Map.of(),
                        new ByteArrayInputStream(new byte[0]));
            }

            @Override public void onPageStarted(WebView view, String url, Bitmap favicon) {
                if (view == web) {
                    if (view.getVisibility() != View.VISIBLE) waitForPage(view);
                    clearHostState();
                    finishFileSelection(null);
                }
            }

            @Override public void onPageFinished(WebView view, String url) {
                if (view == web && local.test(Uri.parse(url))) {
                    Insets safe = webSafeArea;
                    view.evaluateJavascript(safeAreaScript(safe) + "window._vistaAndroidApp = true; "
                            + "window._vistaAndroidWebViewLabel = " + JSONObject.quote(webViewRuntimeLabel()) + "; "
                            + "document.documentElement.setAttribute('data-vista-android-app', ''); "
                            + "window.dispatchEvent(new Event('vista:android-runtime-ready')); "
                            // Test the actual engine, not the OS version or an OEM package name.
                            + "typeof Array.prototype.at === 'function' && typeof Object.hasOwn === 'function' && "
                            + "(typeof AbortSignal.any === 'function' || (typeof WeakRef === 'function' && typeof FinalizationRegistry === 'function'))", supported -> {
                        String current = view == web ? view.getUrl() : null;
                        if (current != null && local.test(Uri.parse(current))) {
                            if ("false".equals(supported)) {
                                showStatus(R.string.update_webview);
                                return;
                            }
                            bindHostState(view, origin);
                            if (!safe.equals(webSafeArea)) view.evaluateJavascript(safeAreaScript(webSafeArea), null);
                        }
                    });
                }
            }

            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (view == web && request.isForMainFrame()) showStatus(R.string.failed);
            }

            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (view == web && view.getVisibility() != View.VISIBLE && request.isForMainFrame()) showStatus(R.string.failed);
            }

            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (view == web) showStatus(R.string.failed);
                return true;
            }
        });
        root.addView(view, new FrameLayout.LayoutParams(-1, -1));
        waitForPage(view);
        // Set the HttpOnly cookie through Android, not a URL, JS bridge or the public listener.
        CookieManager.getInstance().setCookie(endpoint.origin + "/",
                "vista_app=" + endpoint.token + "; Path=/; HttpOnly; SameSite=Strict", accepted -> {
                    if (view != web || displayed != endpoint) return;
                    if (accepted) view.loadUrl(endpoint.origin + "/");
                    else showStatus(R.string.failed);
                });
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == AndroidDownload.CREATE_DOCUMENT) {
            downloads.result(result, data);
            return;
        }
        if (request != PICK_FILES) return;
        pickerOpen = false;
        if (pendingFiles != null) finishFileSelection(result == RESULT_OK ? selectedFiles(data) : null);
    }

    private Uri[] selectedFiles(Intent data) {
        if (data == null) return null;
        ClipData clip = data.getClipData();
        Uri[] files = new Uri[clip == null ? 1 : clip.getItemCount()];
        for (int i = 0; i < files.length; i++) {
            Uri uri = clip == null ? data.getData() : clip.getItemAt(i).getUri();
            // Pass only documents to which the system picker granted this app read access.
            if (uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())
                    || checkUriPermission(uri, Process.myPid(), Process.myUid(),
                            Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED) return null;
            files[i] = uri;
        }
        return files.length == 0 ? null : files;
    }

    private void finishFileSelection(Uri[] files) {
        ValueCallback<Uri[]> callback = pendingFiles;
        pendingFiles = null;
        if (callback != null) callback.onReceiveValue(files);
    }

    private String webViewRuntimeLabel() {
        PackageInfo provider = WebView.getCurrentWebViewPackage();
        if (provider == null) return "WebView";
        String name = provider.packageName;
        ApplicationInfo info = provider.applicationInfo;
        if (info != null) {
            String label = info.loadLabel(getPackageManager()).toString().trim();
            if (!label.isEmpty() && !label.equals(info.name)) name = label;
        }
        if (name == null || name.isEmpty()) name = "WebView";
        String version = provider.versionName == null ? "" : provider.versionName.trim();
        return version.isEmpty() ? name : name + " " + version;
    }

    private static String safeAreaScript(Insets safe) {
        return "(() => {const s = document.documentElement.style, d = window.devicePixelRatio || 1;"
                + "s.setProperty('--vista-safe-top'," + safe.top + " / d + 'px');"
                + "s.setProperty('--vista-safe-right'," + safe.right + " / d + 'px');"
                + "s.setProperty('--vista-safe-bottom'," + safe.bottom + " / d + 'px');"
                + "s.setProperty('--vista-safe-left'," + safe.left + " / d + 'px');})(); ";
    }

    private void bindHostState(WebView view, Uri origin) {
        clearHostState();
        // The authenticated main page owns this channel; only the current share can be imported.
        WebMessagePort[] ports = view.createWebMessageChannel();
        hostStatePort = ports[0];
        ports[0].setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort port, WebMessage message) {
                if (port != hostStatePort || view != web) return;
                String hint = message.getData();
                if ("focused".equals(hint) || "blurred".equals(hint)) {
                    composerFocused = "focused".equals(hint);
                } else if ("light".equals(hint) || "dark".equals(hint)) {
                    setBarIconAppearance("light".equals(hint));
                } else if ("share-ready".equals(hint)) {
                    publishShare();
                } else if (shared != null && ("share-done:" + shared.id).equals(hint)) {
                    shared = null;
                } else if ("page-ready".equals(hint) && view.getVisibility() != View.VISIBLE) {
                    // Visibility changes only when WebView confirms a drawable frame.
                    view.postVisualStateCallback(startupPage, new WebView.VisualStateCallback() {
                        @Override public void onComplete(long page) {
                            if (view != web || port != hostStatePort || page != startupPage) return;
                            view.setVisibility(View.VISIBLE);
                            root.removeView(statusPanel);
                        }
                    });
                }
            }
        });
        view.postWebMessage(new WebMessage("vista:android-host-state", new WebMessagePort[]{ports[1]}), origin);
    }

    private void clearHostState() {
        pendingBack = null;
        composerFocused = false;
        if (hostStatePort != null) {
            hostStatePort.close();
            hostStatePort = null;
        }
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        if (composerFocused && web != null && web.hasFocus()) {
            // Normal view dispatch runs after the input method had its turn.
            event = AndroidKeyboard.composerShortcut(event);
        }
        return super.dispatchKeyEvent(event);
    }

    @Override public void onBackPressed() {
        WebView view = web;
        if (view == null || hostStatePort == null || view.getVisibility() != View.VISIBLE) {
            backThroughHistory(view);
            return;
        }
        if (pendingBack != null) return;
        Object request = new Object();
        pendingBack = request;
        view.evaluateJavascript("!window.dispatchEvent(new Event('vista:android-back',{cancelable:true}))", result -> {
            if (pendingBack != request) return;
            pendingBack = null;
            if (view == web && !isFinishing() && !isDestroyed() && !"true".equals(result)) backThroughHistory(view);
        });
    }

    private void backThroughHistory(WebView view) {
        // Route layers are normal WebView entries. Only visit one when the
        // current interaction did not consume the request (IME keeps priority).
        if (view != null && view.canGoBack()) view.goBack();
        else super.onBackPressed();
    }

    private void setBarIconAppearance(boolean lightBackground) {
        WindowInsetsController controller = getWindow().getInsetsController();
        if (controller == null) return;
        int lightBars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
        controller.setSystemBarsAppearance(lightBackground ? lightBars : 0, lightBars);
    }

    private void waitForPage(WebView view) {
        if (statusPanel.getParent() == null) addStatusPanel(R.string.starting);
        int page = ++startupPage;
        // The mounted-page signal is the readiness gate; this is only a failure deadline.
        root.postDelayed(() -> {
            if (web == view && page == startupPage && view.getVisibility() != View.VISIBLE) showStatus(R.string.failed);
        }, 30_000);
    }

    private void showStatus(int text) {
        releaseWebView();
        root.removeAllViews();
        addStatusPanel(text);
    }

    private void addStatusPanel(int text) {
        root.setBackgroundColor(getColor(R.color.vista_startup_background));
        int mode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        setBarIconAppearance(mode != Configuration.UI_MODE_NIGHT_YES);
        message.setText(text);
        boolean failed = text == R.string.failed || text == R.string.port_in_use || text == R.string.update_webview;
        startButton.setText(failed ? R.string.retry : R.string.start);
        startButton.setVisibility(text == R.string.stopped || failed ? Button.VISIBLE : Button.GONE);
        root.addView(statusPanel, new FrameLayout.LayoutParams(-1, -1));
    }

    private void releaseWebView() {
        downloads.cancel();
        finishFileSelection(null);
        clearHostState();
        displayed = null;
        if (web != null) {
            WebView previous = web;
            web = null;
            root.removeView(previous);
            previous.destroy();
        }
    }

    @Override public void onDestroy() {
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
        }
        if (service != null) service.remove(observer);
        if (bound) unbindService(connection);
        releaseWebView();
        super.onDestroy();
    }
}
