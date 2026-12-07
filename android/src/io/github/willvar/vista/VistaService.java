package io.github.willvar.vista;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;
import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.function.Consumer;

public final class VistaService extends Service {
    private static final int NOTIFICATION = 1;
    private static final String CHANNEL = "vista_service";
    private static final String STOP = "io.github.willvar.vista.STOP";

    static final class Endpoint {
        final String origin;
        final String token;

        Endpoint(String ready) throws IOException {
            if (ready == null || !ready.matches("[0-9]{1,5} [A-Z2-7]{26}")) {
                throw new IOException("Vista did not report a valid local endpoint");
            }
            String[] fields = ready.split(" ");
            int port = Integer.parseInt(fields[0]);
            if (port < 1 || port > 65535) throw new IOException("Invalid Vista port");
            origin = "http://127.0.0.1:" + port;
            token = fields[1];
        }
    }

    final class Connection extends Binder {
        void observe(Consumer<Endpoint> listener) {
            listeners.add(listener);
            listener.accept(endpoint);
        }

        void remove(Consumer<Endpoint> listener) { listeners.remove(listener); }
        int status() { return status; }
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Connection connection = new Connection();
    private final ArrayList<Consumer<Endpoint>> listeners = new ArrayList<>();
    private Endpoint endpoint;
    private Backend backend;
    private int status = R.string.starting;

    @Override public void onCreate() {
        super.onCreate();
        NotificationChannel channel = new NotificationChannel(CHANNEL, getString(R.string.channel),
                NotificationManager.IMPORTANCE_LOW);
        getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }

    @Override public IBinder onBind(Intent intent) { return connection; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            if (backend != null) {
                setState(null, R.string.stopping);
                backend.stop();
            } else {
                stopSelf();
            }
            return START_NOT_STICKY;
        }
        startForeground(NOTIFICATION, notification(backend == null ? R.string.starting : status));
        if (backend == null) {
            Backend next = new Backend();
            backend = next;
            setState(null, R.string.starting);
            new Thread(next, "Vista backend").start();
            main.postDelayed(() -> {
                if (backend == next && status == R.string.starting) {
                    setState(null, R.string.failed);
                    next.stop();
                }
            }, 30_000);
        } else if (endpoint != null) {
            setState(endpoint, R.string.running);
        }
        return START_NOT_STICKY;
    }

    private Notification notification(int text) {
        Intent open = new Intent(this, VistaActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent show = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stop = PendingIntent.getService(this, 1,
                new Intent(this, VistaService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.vista_notification).setContentTitle("Vista").setContentText(getString(text))
                .setOngoing(true).setOnlyAlertOnce(true).setContentIntent(show)
                .addAction(new Notification.Action.Builder(null, getString(R.string.stop), stop).build());
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private void setState(Endpoint value, int text) {
        endpoint = value;
        status = text;
        for (Consumer<Endpoint> listener : new ArrayList<>(listeners)) listener.accept(value);
        if (text == R.string.running || text == R.string.stopping) {
            getSystemService(NotificationManager.class).notify(NOTIFICATION, notification(text));
        }
    }

    private void finished(Backend ended, int failureText) {
        if (backend != ended) return;
        backend = null;
        setState(null, status == R.string.stopping ? R.string.stopped : failureText);
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onDestroy() {
        if (backend != null) backend.stop();
        super.onDestroy();
    }

    private final class Backend implements Runnable {
        private boolean stopping;
        private Process child;

        synchronized void stop() {
            stopping = true;
            if (child == null) return;
            Process process = child;
            try { process.getOutputStream().close(); } catch (IOException ignored) { }
            // Pipe EOF lets Vista drain its workers and SQLite before the fallback kill.
            main.postDelayed(() -> { if (process.isAlive()) process.destroyForcibly(); }, 10_000);
        }

        @Override public void run() {
            Process process = null;
            int failureText = R.string.failed;
            try {
                File executable = new File(getApplicationInfo().nativeLibraryDir, "libvista.so");
                ProcessBuilder builder = new ProcessBuilder(executable.getAbsolutePath(), "android-serve")
                        .directory(getFilesDir()).redirectError(new File(getCacheDir(), "vista-backend.log"));
                builder.environment().put("HOME", getFilesDir().getAbsolutePath());
                builder.environment().put("XDG_CONFIG_HOME", getFilesDir().getAbsolutePath());
                builder.environment().put("TMPDIR", getCacheDir().getAbsolutePath());
                builder.environment().put("VISTA_ANDROID_RELEASE", Build.VERSION.RELEASE);
                synchronized (this) {
                    if (stopping) return;
                    process = child = builder.start();
                }
                try (BufferedReader stdout = new BufferedReader(new InputStreamReader(
                        process.getInputStream(), StandardCharsets.US_ASCII))) {
                    String firstLine = stdout.readLine();
                    if ("port-in-use".equals(firstLine)) {
                        failureText = R.string.port_in_use;
                        process.waitFor();
                        return;
                    }
                    Endpoint ready = new Endpoint(firstLine);
                    main.post(() -> {
                        if (backend == this && status == R.string.starting) {
                            setState(ready, R.string.running);
                        }
                    });
                    process.waitFor();
                }
            } catch (IOException | InterruptedException failure) {
                Log.w("Vista", "Local backend stopped: " + failure.getMessage());
            } finally {
                if (process != null && process.isAlive()) process.destroyForcibly();
                int text = failureText;
                main.post(() -> finished(this, text));
            }
        }
    }
}
