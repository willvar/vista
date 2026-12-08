package io.github.willvar.vista;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.os.Process;
import android.provider.OpenableColumns;
import android.webkit.WebMessage;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.json.JSONObject;

final class AndroidShare {
    static final String PATH = "/__vista_android_share/";
    private static final long MAX_FILE = 50L * 1024 * 1024;
    final String id = UUID.randomUUID().toString();
    private final String text;
    private final List<Uri> files;

    private AndroidShare(String text, List<Uri> files) {
        this.text = text;
        this.files = List.copyOf(files);
    }

    static boolean isShare(Intent intent) {
        return intent != null && (Intent.ACTION_SEND.equals(intent.getAction()) || Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction()));
    }

    static boolean granted(Activity activity, Uri uri, int flag) {
        return uri != null && ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) && uri.getAuthority() != null
                && activity.checkUriPermission(uri, Process.myPid(), Process.myUid(), flag) == PackageManager.PERMISSION_GRANTED;
    }

    @SuppressWarnings("deprecation")
    static AndroidShare read(Activity activity, Intent intent) {
        Bundle extras = intent.getExtras();
        Object rawText = extras == null ? null : extras.get(Intent.EXTRA_TEXT);
        if (rawText != null && !(rawText instanceof CharSequence)) throw new IllegalArgumentException();
        String text = rawText == null ? "" : rawText.toString().trim();
        if (text.length() > 8192 || text.getBytes(StandardCharsets.UTF_8).length > 8192 || text.indexOf('\0') >= 0) {
            throw new IllegalArgumentException();
        }
        Object streams = extras == null ? null : extras.get(Intent.EXTRA_STREAM);
        List<?> candidates;
        if (streams instanceof ArrayList<?>) candidates = (ArrayList<?>) streams;
        else if (streams != null) candidates = List.of(streams);
        else {
            ClipData clip = intent.getClipData();
            List<Uri> fromClip = new ArrayList<>();
            if (clip != null) {
                if (clip.getItemCount() > 32) throw new IllegalArgumentException();
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (uri != null) fromClip.add(uri);
                }
            }
            candidates = fromClip;
        }
        if (candidates.size() > 32 || candidates.isEmpty() && text.isEmpty()) throw new IllegalArgumentException();
        List<Uri> files = new ArrayList<>();
        for (Object candidate : candidates) {
            if (!(candidate instanceof Uri) || !granted(activity, (Uri) candidate, Intent.FLAG_GRANT_READ_URI_PERMISSION)) {
                throw new IllegalArgumentException();
            }
            files.add((Uri) candidate);
        }
        return new AndroidShare(text, files);
    }

    WebMessage message() {
        return new WebMessage(new JSONObject(Map.of("type", "share", "id", id, "text", text, "files", files.size())).toString());
    }

    static String safeName(String name) {
        String clean = name == null ? "" : name.replaceAll("[\\p{Cntrl}/\\\\]", "_").trim();
        if (clean.isEmpty() || ".".equals(clean) || "..".equals(clean)) return "attachment";
        if (clean.getBytes(StandardCharsets.UTF_8).length <= 1024) return clean;
        return clean.substring(0, Math.min(240, clean.length()));
    }

    WebResourceResponse file(Activity activity, WebResourceRequest request) {
        String prefix = PATH + id + "/";
        Uri url = request.getUrl();
        String path = url.getEncodedPath();
        if (request.isForMainFrame() || !"GET".equals(request.getMethod()) || url.getEncodedQuery() != null
                || path == null || !path.startsWith(prefix)) return unavailable();
        String tail = path.substring(prefix.length());
        if (!tail.matches("0|[1-9][0-9]?")) return unavailable();
        int index = Integer.parseInt(tail);
        if (index >= files.size()) return unavailable();
        Uri uri = files.get(index);
        if (!granted(activity, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)) return unavailable();
        ContentResolver resolver = activity.getContentResolver();
        try {
            String name = null;
            long expected = -1;
            try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int size = cursor.getColumnIndex(OpenableColumns.SIZE);
                    if (size >= 0 && !cursor.isNull(size)) expected = cursor.getLong(size);
                    if (expected > MAX_FILE) return unavailable();
                    int label = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (label >= 0) name = cursor.getString(label);
                }
            }
            String mime = resolver.getType(uri);
            if (mime == null || !mime.matches("[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+")) mime = "application/octet-stream";
            InputStream stream = resolver.openInputStream(uri);
            if (stream == null) return unavailable();
            InputStream bounded = new FilterInputStream(stream) {
                private long remaining = MAX_FILE;
                private void consume(int n) throws IOException {
                    if (n > 0 && (remaining -= n) < 0) throw new IOException("shared attachment exceeds the file limit");
                }
                @Override public int read() throws IOException {
                    int value = in.read();
                    if (value != -1) consume(1);
                    return value;
                }
                @Override public int read(byte[] out, int start, int length) throws IOException {
                    int read = in.read(out, start, length);
                    consume(read);
                    return read;
                }
            };
            return new WebResourceResponse("application/octet-stream", null, 200, "OK", Map.of(
                    "Cache-Control", "no-store", "X-Content-Type-Options", "nosniff", "Content-Security-Policy", "default-src 'none'",
                    "X-Vista-Filename", Uri.encode(safeName(name)), "X-Vista-Media-Type", mime,
                    "X-Vista-File-Size", Long.toString(expected)), bounded);
        } catch (IOException | RuntimeException failure) {
            return unavailable();
        }
    }

    static WebResourceResponse unavailable() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Map.of("Cache-Control", "no-store"),
                new ByteArrayInputStream(new byte[0]));
    }
}
