package cn.willvar.vista;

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
    // Binder's shared 1 MiB transaction buffer limits the actual Intent first.
    // Mirror these bridge guards in android-host-state.ts, not in upload policy.
    private static final int MAX_TEXT_UNITS = 1 << 20;
    private static final long MAX_UNKNOWN_BYTES = 50L << 20;
    private static final long MAX_EXACT_BYTES = (1L << 53) - 1; // JS safe integer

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

    static String shareText(Object raw) {
        if (raw == null) return "";
        if (!(raw instanceof CharSequence)) throw new IllegalArgumentException();
        String text = raw.toString();
        if (text.length() > MAX_TEXT_UNITS || text.indexOf('\0') >= 0) throw new IllegalArgumentException();
        return text;
    }

    @SuppressWarnings("deprecation")
    static AndroidShare read(Activity activity, Intent intent) {
        Bundle extras = intent.getExtras();
        String text = shareText(extras == null ? null : extras.get(Intent.EXTRA_TEXT));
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
                    if (expected < -1 || expected > MAX_EXACT_BYTES) return unavailable();
                    int label = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (label >= 0) name = cursor.getString(label);
                }
            }
            String mime = resolver.getType(uri);
            if (mime == null || !mime.matches("[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+")) mime = "application/octet-stream";
            InputStream stream = resolver.openInputStream(uri);
            if (stream == null) return unavailable();
            return new WebResourceResponse("application/octet-stream", null, 200, "OK", Map.of(
                    "Cache-Control", "no-store", "X-Content-Type-Options", "nosniff", "Content-Security-Policy", "default-src 'none'",
                    "X-Vista-Filename", Uri.encode(safeName(name)), "X-Vista-Media-Type", mime,
                    "X-Vista-File-Size", Long.toString(expected)), checkedStream(stream, expected));
        } catch (IOException | RuntimeException failure) {
            return unavailable();
        }
    }

    static InputStream checkedStream(InputStream source, long expected) {
        return new InputStream() {
            private long remaining = expected < 0 ? MAX_UNKNOWN_BYTES : expected;
            private final byte[] single = new byte[1];

            @Override public int read() throws IOException {
                return read(single, 0, 1) == -1 ? -1 : single[0] & 0xff;
            }

            @Override public int read(byte[] out, int start, int length) throws IOException {
                // Probe one byte past the boundary instead of silently truncating.
                int n = source.read(out, start, (int) Math.min(length, remaining + 1));
                if (n > remaining || (n == -1 && expected >= 0 && remaining != 0)) {
                    throw new IOException("invalid shared attachment size");
                }
                if (n > 0) remaining -= n;
                return n;
            }

            @Override public void close() throws IOException { source.close(); }
        };
    }

    static WebResourceResponse unavailable() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Map.of("Cache-Control", "no-store"),
                new ByteArrayInputStream(new byte[0]));
    }
}
