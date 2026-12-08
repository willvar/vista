package io.github.willvar.vista;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.webkit.URLUtil;
import android.widget.Toast;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class AndroidDownload {
    static final int CREATE_DOCUMENT = 3;
    private static final Pattern RESOURCE = Pattern.compile("(?:/(?:workspaces|profiles)/[a-f0-9-]{36})?/api/sessions/[A-Za-z0-9_-]{1,128}/(?:resources/[a-f0-9]{64}|messages/[A-Za-z0-9_-]{1,128}/images/[0-9]{1,6})");
    private static final Pattern UTF8_NAME = Pattern.compile("(?:^|;)\\s*filename\\*=utf-8''([^;\\s]+)", Pattern.CASE_INSENSITIVE);
    private final Activity activity;
    private Request pending;

    private static final class Request {
        final String url;
        final String token;
        volatile boolean cancelled;
        volatile HttpURLConnection connection;
        Request(String url, String token) { this.url = url; this.token = token; }
    }

    AndroidDownload(Activity activity) { this.activity = activity; }

    void offer(VistaService.Endpoint endpoint, String raw, String disposition, String type) {
        if (raw == null || pending != null) return;
        Uri url = Uri.parse(raw);
        String path = url.getEncodedPath();
        if (!"http".equals(url.getScheme()) || !Uri.parse(endpoint.origin).getEncodedAuthority().equals(url.getEncodedAuthority())
                || !"download=1".equals(url.getEncodedQuery()) || url.getEncodedFragment() != null
                || path == null || !RESOURCE.matcher(path).matches()) return;
        String mime = type != null && type.matches("[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+") ? type : "application/octet-stream";
        Matcher utf8 = UTF8_NAME.matcher(disposition == null ? "" : disposition);
        String name = utf8.find() ? Uri.decode(utf8.group(1)) : URLUtil.guessFileName(raw, disposition, mime);
        pending = new Request(endpoint.origin + path + "?download=1", endpoint.token);
        try {
            activity.startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(mime).putExtra(Intent.EXTRA_TITLE, AndroidShare.safeName(name)), CREATE_DOCUMENT);
        } catch (RuntimeException failure) {
            pending = null;
            notice(R.string.download_failed);
        }
    }

    void result(int result, Intent data) {
        Request request = pending;
        if (request == null) return;
        if (result != Activity.RESULT_OK) { pending = null; return; }
        Uri target = data == null ? null : data.getData();
        if (!AndroidShare.granted(activity, target, Intent.FLAG_GRANT_WRITE_URI_PERMISSION)) {
            pending = null;
            if (!request.cancelled) notice(R.string.download_failed);
            return;
        }
        new Thread(() -> save(request, target), "Vista save original").start();
    }

    void cancel() {
        Request request = pending;
        if (request != null) {
            request.cancelled = true;
            HttpURLConnection connection = request.connection;
            if (connection != null) connection.disconnect();
        }
    }

    private void save(Request request, Uri target) {
        boolean saved = false;
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(request.url).openConnection(Proxy.NO_PROXY);
            request.connection = connection;
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(30000);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("Cookie", "vista_app=" + request.token);
            if (request.cancelled || connection.getResponseCode() != HttpURLConnection.HTTP_OK) throw new IOException();
            try (InputStream input = connection.getInputStream(); OutputStream output = activity.getContentResolver().openOutputStream(target, "w")) {
                if (output == null) throw new IOException();
                byte[] buffer = new byte[32 * 1024];
                long total = 0;
                for (int count; (count = input.read(buffer)) != -1; ) {
                    if (request.cancelled) throw new IOException();
                    output.write(buffer, 0, count);
                    total += count;
                }
                long length = connection.getContentLengthLong();
                if (length >= 0 && length != total) throw new IOException();
            }
            saved = !request.cancelled;
        } catch (IOException | RuntimeException failure) {
            // The platform picker created the target; don't report an incomplete copy as saved.
        } finally {
            if (request.connection != null) request.connection.disconnect();
            if (!saved) {
                try { DocumentsContract.deleteDocument(activity.getContentResolver(), target); }
                catch (IOException | RuntimeException ignored) { }
            }
            boolean complete = saved;
            activity.runOnUiThread(() -> {
                if (pending != request) return;
                pending = null;
                if (!request.cancelled) notice(complete ? R.string.download_saved : R.string.download_failed);
            });
        }
    }

    private void notice(int text) { Toast.makeText(activity, text, Toast.LENGTH_SHORT).show(); }
}
