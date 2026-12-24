package com.pocketmic.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;

import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * Microphone foreground service. Android keeps the microphone open while the
 * screen is off as long as a foreground service of type "microphone" is running.
 * Audio goes to the PC over a TLS WebSocket (see WsClient).
 *
 * The UI in MainActivity reads the static fields below to show the same
 * screen as the browser app.
 */
public class MicService extends Service {
    public static final String ACTION_START = "com.pocketmic.app.START";
    public static final String ACTION_STOP = "com.pocketmic.app.STOP";
    public static final String IDLE_HINT = "Tap to send this phone's microphone to the PC.";
    private static final String CHANNEL = "pocketmic_live";
    private static final int NOTIF_ID = 41;
    private static final int CHUNK = 3840; // 40 ms at 48 kHz mono 16-bit

    public static volatile boolean running = false;
    public static volatile String state = "idle"; // idle | starting | live | error
    public static volatile String hint = IDLE_HINT;
    public static volatile int bufferMs = 0;
    public static volatile double netMs = 0;
    public static volatile int rate = 48000;
    public static volatile int gainDb = 0;
    public static volatile String mode = "balanced";
    private static volatile double levelPeak = 0;

    /** Loudest chunk since the last call, so the UI meter does not miss peaks. */
    public static double takeLevel() {
        double v = levelPeak;
        levelPeak = 0;
        return v;
    }

    public static void configure(int db, String m) {
        if (db < -12) db = -12;
        if (db > 24) db = 24;
        gainDb = db;
        mode = m == null || m.isEmpty() ? "balanced" : m;
    }

    private static String profileLabel() {
        return (gainDb > 0 ? "+" : "") + gainDb + " dB · raw · " + mode + " · native";
    }

    private Thread worker;
    private volatile int session = 0;
    private volatile WsClient ws;

    /** True when a newer start or a stop request replaced the worker with this id. */
    private boolean stopped(int id) {
        return id != session;
    }
    private PowerManager.WakeLock wake;
    private WifiManager.WifiLock wifi;
    private BroadcastReceiver screenReceiver;
    private long lastUsage = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Live microphone", NotificationManager.IMPORTANCE_LOW);
        ch.setShowBadge(false);
        ch.setDescription("Shown while the phone sends its microphone to your PC.");
        nm.createNotificationChannel(ch);

        screenReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null || intent.getAction() == null) return;
                if (Intent.ACTION_SCREEN_OFF.equals(intent.getAction())) diag("screen", "off");
                else if (Intent.ACTION_SCREEN_ON.equals(intent.getAction())) diag("screen", "on");
            }
        };
        IntentFilter f = new IntentFilter();
        f.addAction(Intent.ACTION_SCREEN_ON);
        f.addAction(Intent.ACTION_SCREEN_OFF);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(screenReceiver, f, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(screenReceiver, f);
        }
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stopIntent = new Intent(this, MicService.class).setAction(ACTION_STOP);
        PendingIntent sp = PendingIntent.getService(this, 1, stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL)
                .setContentTitle("PocketMic")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentIntent(pi)
                .setOngoing(true)
                .addAction(new Notification.Action.Builder(android.R.drawable.ic_media_pause, "Stop", sp).build())
                .build();
    }

    private void setStatus(String text) {
        if (text != null && text.startsWith("Live")) {
            state = "live";
            hint = "Streaming to your PC. You can lock the screen.";
        } else if (text != null && text.startsWith("Another phone")) {
            state = "error";
            hint = "Another phone connected. Tap to take it back.";
        } else if (text != null && text.startsWith("Mic error")) {
            state = "error";
            String detail = text.indexOf(':') >= 0 ? text.substring(text.indexOf(':') + 1).trim() : text;
            hint = "Could not start: " + detail;
        } else if (text != null && text.startsWith("No PC")) {
            state = "error";
            hint = text;
        } else {
            state = "starting";
            hint = text;
        }
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            nm.notify(NOTIF_ID, buildNotification(text));
        } catch (Exception ignored) {
        }
    }

    private void diag(String ev, String state) {
        WsClient c = ws;
        if (c == null) return;
        try {
            c.sendText("{\"type\":\"diag\",\"ev\":\"" + ev + "\",\"state\":\"" + state + "\"}");
        } catch (Exception ignored) {
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            session++;
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            startForeground(NOTIF_ID, buildNotification("Connecting…"),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } catch (Exception e) {
            // Android 14+ can refuse a microphone service that the system restarted
            // while the app was in the background. Stop quietly; the next tap starts it.
            state = "error";
            hint = "Open PocketMic and tap the microphone to start again.";
            running = false;
            stopSelf();
            return START_NOT_STICKY;
        }
        SharedPreferences p = getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE);
        final String host = p.getString("host", "");
        final int port = p.getInt("port", 7777);
        final String token = p.getString("token", "");
        gainDb = p.getInt("gainDb", 0);
        mode = p.getString("mode", "balanced");
        if (host.isEmpty() || token.isEmpty()) {
            setStatus("No PC address saved");
            stopSelf();
            return START_NOT_STICKY;
        }
        // Each start gets its own id, so an old worker exits without touching the new one.
        final int mySession = ++session;
        Thread old = worker;
        if (old != null && old.isAlive()) {
            try {
                old.join(1200);
            } catch (InterruptedException ignored) {
            }
        }
        running = true;
        bufferMs = 0;
        netMs = 0;
        levelPeak = 0;
        state = "starting";
        hint = "Connecting…";
        acquireLocks();
        worker = new Thread(new Runnable() {
            @Override
            public void run() {
                runLoop(mySession, host, port, token);
            }
        }, "pocketmic-mic");
        worker.start();
        return START_STICKY;
    }

    private void acquireLocks() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (wake == null || !wake.isHeld()) {
                wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PocketMic:mic");
                wake.setReferenceCounted(false);
                wake.acquire();
            }
        } catch (Exception ignored) {
        }
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
            if (wifi == null || !wifi.isHeld()) {
                wifi = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "PocketMic:wifi");
                wifi.setReferenceCounted(false);
                wifi.acquire();
            }
        } catch (Exception ignored) {
        }
    }

    private void releaseLocks() {
        try {
            if (wake != null && wake.isHeld()) wake.release();
        } catch (Exception ignored) {
        }
        try {
            if (wifi != null && wifi.isHeld()) wifi.release();
        } catch (Exception ignored) {
        }
        wake = null;
        wifi = null;
    }

    private AudioRecord openMic() {
        int rate = 48000;
        int min = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        int size = Math.max(min * 2, CHUNK * 2);
        int[] sources = new int[] {MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC};
        AudioRecord rec = null;
        for (int src : sources) {
            try {
                rec = new AudioRecord(src, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size);
                if (rec.getState() == AudioRecord.STATE_INITIALIZED) return rec;
                rec.release();
                rec = null;
            } catch (Exception e) {
                rec = null;
            }
        }
        throw new IllegalStateException("cannot open the microphone");
    }

    private void sleep(int id, long ms) {
        long end = SystemClock.elapsedRealtime() + ms;
        while (!stopped(id) && SystemClock.elapsedRealtime() < end) {
            try {
                Thread.sleep(Math.min(100, Math.max(1, end - SystemClock.elapsedRealtime())));
            } catch (InterruptedException ignored) {
                return;
            }
        }
    }

    /** Gain and soft limiter, same as the browser capture worklet. */
    private static double shape(byte[] buf, int n) {
        float g = (float) Math.pow(10.0, gainDb / 20.0);
        double sum = 0;
        int samples = n / 2;
        for (int i = 0; i + 1 < n; i += 2) {
            int v = (short) ((buf[i] & 0xff) | (buf[i + 1] << 8));
            float y = (v / 32768f) * g;
            float mag = y < 0 ? -y : y;
            if (mag > 0.85f) {
                float lim = 0.85f + 0.15f * (float) Math.tanh((mag - 0.85f) / 0.15f);
                y = y < 0 ? -lim : lim;
            }
            sum += y * y;
            int o = Math.round(y * 32767f);
            if (o > 32767) o = 32767;
            else if (o < -32768) o = -32768;
            buf[i] = (byte) (o & 0xff);
            buf[i + 1] = (byte) ((o >> 8) & 0xff);
        }
        return samples > 0 ? Math.sqrt(sum / samples) : 0;
    }

    private static long longField(String text, String key, long def) {
        int i = text.indexOf("\"" + key + "\"");
        if (i < 0) return def;
        i = text.indexOf(':', i);
        if (i < 0) return def;
        i++;
        while (i < text.length() && text.charAt(i) == ' ') i++;
        int j = i;
        while (j < text.length() && (text.charAt(j) == '-' || Character.isDigit(text.charAt(j)))) j++;
        if (j == i) return def;
        try {
            return Long.parseLong(text.substring(i, j));
        } catch (Exception e) {
            return def;
        }
    }

    private void addUsage(int sec) {
        try {
            SharedPreferences p = getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE);
            String key = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
            JSONObject o;
            try {
                o = new JSONObject(p.getString("days", "{}"));
            } catch (Exception e) {
                o = new JSONObject();
            }
            o.put(key, o.optInt(key, 0) + sec);
            p.edit().putString("days", o.toString()).apply();
        } catch (Exception ignored) {
        }
    }

    private void runLoop(int id, String host, int port, String token) {
        AudioRecord rec = null;
        WsClient client = null;
        long lastPing = 0;
        String sentProfile = "";
        try {
            try {
                rec = openMic();
                rec.startRecording();
            } catch (Exception e) {
                if (!stopped(id)) setStatus("Mic error: " + e.getMessage());
                running = false;
                return;
            }
            byte[] buf = new byte[CHUNK];
            while (!stopped(id)) {
                if (client == null) {
                    setStatus("Connecting to " + host + "…");
                    try {
                        byte[] ca = WsClient.fetchCa(host, port + 2);
                        final WsClient c = new WsClient(host, port, token, ca);
                        c.connect(new WsClient.Listener() {
                            @Override
                            public void onOpen() {
                            }

                            @Override
                            public void onText(String text) {
                                if (text == null) return;
                                if (text.contains("superseded")) {
                                    if (id == session) {
                                        setStatus("Another phone took over");
                                        session++;
                                        stopSelf();
                                    }
                                    return;
                                }
                                if (text.contains("\"hello\"")) {
                                    long r = longField(text, "rate", 0);
                                    if (r > 0) rate = (int) r;
                                } else if (text.contains("\"stats\"")) {
                                    long b = longField(text, "bufferMs", -1);
                                    if (b >= 0) bufferMs = (int) b;
                                } else if (text.contains("\"pong\"")) {
                                    long t = longField(text, "t", -1);
                                    if (t >= 0) {
                                        double rtt = Math.max(0, SystemClock.elapsedRealtime() - t);
                                        netMs = rtt / 2.0;
                                        try {
                                            c.sendText("{\"type\":\"net\",\"rtt\":" + Math.round(rtt) + "}");
                                        } catch (Exception ignored) {
                                        }
                                    }
                                }
                            }

                            @Override
                            public void onClose(String why) {
                                if (ws == c) ws = null;
                                if (!stopped(id)) setStatus("Connection lost — retrying…");
                            }
                        }, 5000);
                        ws = c;
                        client = c;
                        if (stopped(id)) break;
                        sentProfile = "";
                        lastPing = 0;
                        lastUsage = SystemClock.elapsedRealtime();
                        diag("native", "live");
                        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                        diag("screen", pm != null && pm.isInteractive() ? "on" : "off");
                        setStatus("Live — you can lock the screen");
                        final WsClient rc = c;
                        Thread reader = new Thread(new Runnable() {
                            @Override
                            public void run() {
                                rc.readLoop();
                            }
                        }, "pocketmic-ws");
                        reader.start();
                    } catch (Exception e) {
                        if (ws == null && !stopped(id)) setStatus("PC not reachable — retrying…");
                        sleep(id, 1200);
                        continue;
                    }
                }
                int n;
                try {
                    n = rec.read(buf, 0, buf.length);
                } catch (Exception e) {
                    n = -2;
                }
                if (n < 0) {
                    diag("native", "mic-error");
                    try {
                        rec.stop();
                    } catch (Exception ignored) {
                    }
                    rec.release();
                    rec = null;
                    sleep(id, 300);
                    if (stopped(id)) break;
                    try {
                        rec = openMic();
                        rec.startRecording();
                    } catch (Exception e) {
                        if (!stopped(id)) setStatus("Mic error — retrying…");
                        sleep(id, 1000);
                    }
                    continue;
                }
                if (n == 0) continue;
                try {
                    double rms = shape(buf, n);
                    if (rms > levelPeak) levelPeak = rms;
                    String label = profileLabel();
                    if (!label.equals(sentProfile)) {
                        client.sendText("{\"type\":\"profile\",\"label\":\"" + label + "\"}");
                        client.sendText("{\"type\":\"mode\",\"mode\":\"" + mode + "\"}");
                        sentProfile = label;
                    }
                    client.sendBinary(buf, 0, n);
                    long now = SystemClock.elapsedRealtime();
                    if (now - lastPing >= 2000) {
                        lastPing = now;
                        client.sendText("{\"type\":\"ping\",\"t\":" + now + "}");
                    }
                    if (now - lastUsage >= 5000) {
                        lastUsage = now;
                        addUsage(5);
                    }
                } catch (Exception e) {
                    WsClient dead = client;
                    client = null;
                    if (dead != null && ws == dead) ws = null;
                    if (dead != null) {
                        try {
                            dead.close();
                        } catch (Exception ignored) {
                        }
                    }
                    if (!stopped(id)) setStatus("Connection lost — retrying…");
                }
            }
        } finally {
            if (client != null) client.close();
            if (ws == client) ws = null;
            if (rec != null) {
                try {
                    rec.stop();
                } catch (Exception ignored) {
                }
                rec.release();
            }
        }
    }

    @Override
    public void onDestroy() {
        session++;
        running = false;
        WsClient c = ws;
        ws = null;
        if (c != null) c.close();
        Thread w = worker;
        worker = null;
        if (w != null) {
            try {
                w.join(1200);
            } catch (InterruptedException ignored) {
            }
        }
        releaseLocks();
        try {
            if (screenReceiver != null) unregisterReceiver(screenReceiver);
        } catch (Exception ignored) {
        }
        bufferMs = 0;
        netMs = 0;
        levelPeak = 0;
        if (!"error".equals(state)) {
            state = "idle";
            hint = IDLE_HINT;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
