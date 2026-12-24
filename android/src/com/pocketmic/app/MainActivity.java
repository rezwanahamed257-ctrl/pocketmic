package com.pocketmic.app;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * PocketMic native: a phone microphone that keeps streaming while the screen
 * is locked. The screen uses the same layout as the browser app; the real
 * work is in MicService (microphone foreground service).
 */
public class MainActivity extends Activity {
    public static final String PREFS = "pocketmic";
    private static final int REQ_PERMS = 7;

    private FrameLayout frame;
    private WebView webView;
    private boolean setupShown = false;
    private volatile boolean checkingUpdate = false;

    private EditText addressInput;
    private EditText tokenInput;
    private TextView errorText;
    private Button actionButton;
    private Button batteryButton;

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private GradientDrawable box(int color, int radiusDp, int strokeColor) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(dp(radiusDp));
        if (strokeColor != 0) g.setStroke(dp(1), strokeColor);
        return g;
    }

    private boolean configured() {
        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        return !p.getString("host", "").isEmpty() && !p.getString("token", "").isEmpty();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        MicService.configure(p.getInt("gainDb", 0), p.getString("mode", "balanced"));
        frame = new FrameLayout(this);
        frame.setBackgroundColor(0xFF050708);
        setContentView(frame);
        if (configured()) showUi();
        else showSetup();
    }

    /* ---------------- main screen (same layout as the browser app) ---------------- */

    private void showUi() {
        if (webView == null) {
            WebView w = new WebView(this);
            w.setBackgroundColor(0xFF050708);
            w.setOverScrollMode(View.OVER_SCROLL_NEVER);
            WebSettings s = w.getSettings();
            s.setJavaScriptEnabled(true);
            s.setDomStorageEnabled(true);
            s.setAllowFileAccess(true);
            s.setSupportZoom(false);
            s.setBuiltInZoomControls(false);
            s.setDisplayZoomControls(false);
            s.setMediaPlaybackRequiresUserGesture(false);
            w.addJavascriptInterface(new Bridge(), "Android");
            w.setWebViewClient(new WebViewClient());
            w.loadUrl("file:///android_asset/index.html");
            webView = w;
        }
        setupShown = false;
        if (webView.getParent() != null) ((ViewGroup) webView.getParent()).removeView(webView);
        frame.removeAllViews();
        frame.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
    }

    /* ---------------- PC address setup ---------------- */

    private void showSetup() {
        setupShown = true;
        if (webView != null && webView.getParent() != null) {
            ((ViewGroup) webView.getParent()).removeView(webView);
        }
        frame.removeAllViews();

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(0xFF050708);
        scroll.setFillViewport(true);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(24);
        root.setPadding(pad, dp(44), pad, pad);
        root.setBackgroundColor(0xFF050708);
        scroll.addView(root);

        TextView title = new TextView(this);
        title.setText("PocketMic");
        title.setTextColor(0xFFE8ECF2);
        title.setTextSize(32);
        title.setTypeface(null, Typeface.BOLD);
        root.addView(title);

        TextView sub = new TextView(this);
        sub.setText("Phone mic for your PC. Keeps sending while the screen is locked.");
        sub.setTextColor(0xFF8D9A98);
        sub.setTextSize(15);
        sub.setPadding(0, dp(6), 0, dp(22));
        root.addView(sub);

        TextView addrLabel = new TextView(this);
        addrLabel.setText("PC ADDRESS OR PHONE LINK");
        addrLabel.setTextColor(0xFF6E7C7A);
        addrLabel.setTextSize(11);
        addrLabel.setLetterSpacing(0.12f);
        root.addView(addrLabel);

        addressInput = new EditText(this);
        addressInput.setHint("192.168.1.2:7777 or https://…/?t=…");
        addressInput.setHintTextColor(0xFF5A6664);
        addressInput.setTextColor(0xFFE8ECF2);
        addressInput.setTextSize(16);
        addressInput.setSingleLine(true);
        addressInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        addressInput.setBackground(box(0xFF11161A, 16, 0xFF1E2A2C));
        addressInput.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(6);
        lp.bottomMargin = dp(16);
        root.addView(addressInput, lp);

        TextView tokenLabel = new TextView(this);
        tokenLabel.setText("TOKEN (only if the link has none)");
        tokenLabel.setTextColor(0xFF6E7C7A);
        tokenLabel.setTextSize(11);
        tokenLabel.setLetterSpacing(0.12f);
        root.addView(tokenLabel);

        tokenInput = new EditText(this);
        tokenInput.setHint("Pairing token from your PC");
        tokenInput.setHintTextColor(0xFF5A6664);
        tokenInput.setTextColor(0xFFE8ECF2);
        tokenInput.setTextSize(16);
        tokenInput.setSingleLine(true);
        tokenInput.setBackground(box(0xFF11161A, 16, 0xFF1E2A2C));
        tokenInput.setPadding(dp(16), dp(14), dp(16), dp(14));
        lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(6);
        lp.bottomMargin = dp(8);
        root.addView(tokenInput, lp);

        errorText = new TextView(this);
        errorText.setTextColor(0xFFFF8A80);
        errorText.setTextSize(13);
        errorText.setPadding(0, dp(2), 0, dp(6));
        root.addView(errorText);

        actionButton = new Button(this);
        actionButton.setText("Start mic");
        actionButton.setTextColor(0xFF06110F);
        actionButton.setTextSize(18);
        actionButton.setTypeface(null, Typeface.BOLD);
        actionButton.setAllCaps(false);
        actionButton.setStateListAnimator(null);
        actionButton.setBackground(box(0xFF7CF9D3, 28, 0));
        actionButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                onAction();
            }
        });
        lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(58));
        lp.topMargin = dp(10);
        root.addView(actionButton, lp);

        batteryButton = new Button(this);
        batteryButton.setTextSize(14);
        batteryButton.setAllCaps(false);
        batteryButton.setTypeface(null, Typeface.BOLD);
        batteryButton.setStateListAnimator(null);
        batteryButton.setTextColor(0xFFE8ECF2);
        batteryButton.setBackground(box(0xFF11161A, 16, 0xFF1E2A2C));
        batteryButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                requestBatteryExemption();
            }
        });
        lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(48));
        lp.topMargin = dp(10);
        root.addView(batteryButton, lp);

        TextView note = new TextView(this);
        note.setText("A small notification stays on while it is live. Android keeps the "
                + "microphone open with it, even when the screen is locked. If the mic stops "
                + "when you lock the screen, allow PocketMic to run in the background. "
                + "Nothing leaves your Wi-Fi.");
        note.setTextColor(0xFF6E7C7A);
        note.setTextSize(12);
        note.setPadding(0, dp(18), 0, 0);
        root.addView(note);

        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        addressInput.setText(p.getString("address", ""));
        tokenInput.setText(p.getString("token", ""));
        paintBatteryButton();

        frame.addView(scroll, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
    }

    private void onAction() {
        errorText.setText("");
        String[] parsed = parseAddressAndToken(
                addressInput.getText().toString(), tokenInput.getText().toString());
        if (parsed == null) {
            errorText.setText("Enter the PC address and the pairing token, or paste the phone link.");
            return;
        }
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        e.putString("address", addressInput.getText().toString().trim());
        e.putString("host", parsed[0]);
        e.putInt("port", Integer.parseInt(parsed[1]));
        e.putString("token", parsed[2]);
        e.apply();

        List<String> need = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.RECORD_AUDIO);
        }
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (!need.isEmpty()) {
            requestPermissions(need.toArray(new String[0]), REQ_PERMS);
            return;
        }
        startMicService();
        showUi();
        askBatteryExemptionOnce();
        checkForUpdate();
    }

    @Override
    protected void onResume() {
        super.onResume();
        paintBatteryButton();
        if (!setupShown && configured()) checkForUpdate();
    }

    private void stopMic() {
        Intent i = new Intent(this, MicService.class).setAction(MicService.ACTION_STOP);
        startService(i);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_PERMS) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            startMicService();
            showUi();
            askBatteryExemptionOnce();
            checkForUpdate();
        } else if (errorText != null) {
            errorText.setText("Microphone permission is required.");
        }
    }

    private void startMicService() {
        Intent i = new Intent(this, MicService.class).setAction(MicService.ACTION_START);
        startForegroundService(i);
    }

    /* ---------------- background use ----------------
     * Some phones stop a microphone service when the screen locks unless the
     * app is exempt from battery limits. Ask once, and keep a button for later.
     */

    private boolean batteryExempt() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            return pm == null || pm.isIgnoringBatteryOptimizations(getPackageName());
        } catch (Exception e) {
            return true;
        }
    }

    private void paintBatteryButton() {
        if (batteryButton == null) return;
        batteryButton.setText(batteryExempt() ? "Background use: allowed" : "Allow background use");
    }

    private void askBatteryExemptionOnce() {
        if (batteryExempt()) return;
        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        if (p.getBoolean("asked_battery", false)) return;
        p.edit().putBoolean("asked_battery", true).apply();
        requestBatteryExemption();
    }

    private void requestBatteryExemption() {
        if (batteryExempt()) {
            paintBatteryButton();
            return;
        }
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            i.setData(Uri.parse("package:" + getPackageName()));
            startActivity(i);
            return;
        } catch (Exception ignored) {
        }
        try {
            startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            return;
        } catch (Exception ignored) {
        }
        try {
            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getPackageName())));
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onBackPressed() {
        if (setupShown && configured()) {
            showUi();
            return;
        }
        super.onBackPressed();
    }

    /** Accepts "IP[:port]", "https://IP:port/?t=token", or a bare token. */
    private String[] parseAddressAndToken(String address, String tokenField) {
        String s = address == null ? "" : address.trim();
        String token = tokenField == null ? "" : tokenField.trim();
        if (s.isEmpty()) return null;

        int t = s.indexOf("t=");
        if (t >= 0) {
            String rest = s.substring(t + 2);
            int cut = rest.indexOf('&');
            if (cut >= 0) rest = rest.substring(0, cut);
            cut = rest.indexOf('#');
            if (cut >= 0) rest = rest.substring(0, cut);
            cut = rest.indexOf('/');
            if (cut >= 0) rest = rest.substring(0, cut);
            if (!rest.isEmpty()) token = rest;
        }

        // A bare token pasted in the address box.
        if (!s.contains("://") && !s.contains(".") && !s.contains(":") && s.indexOf('?') < 0) {
            if (token.isEmpty()) token = s;
            s = "";
        }
        if (s.isEmpty()) return null;

        String hostPort = s;
        int scheme = hostPort.indexOf("://");
        if (scheme >= 0) hostPort = hostPort.substring(scheme + 3);
        int slash = hostPort.indexOf('/');
        if (slash >= 0) hostPort = hostPort.substring(0, slash);
        int q = hostPort.indexOf('?');
        if (q >= 0) hostPort = hostPort.substring(0, q);
        if (hostPort.isEmpty()) return null;
        String host = hostPort;
        int port = 7777;
        int colon = hostPort.lastIndexOf(':');
        if (colon > 0) {
            host = hostPort.substring(0, colon);
            try {
                port = Integer.parseInt(hostPort.substring(colon + 1));
            } catch (Exception ex) {
                port = 7777;
            }
        }
        if (host.isEmpty() || token.length() < 4) return null;
        return new String[] {host, String.valueOf(port), token};
    }

    /* ---------------- app updates ----------------
     * When this PC has a newer PocketMic.apk (its setup page reports the
     * version), download it and open Android's installer. The new APK is
     * signed with the same key, so Android accepts it as an update.
     */

    private void checkForUpdate() {
        if (checkingUpdate || !configured()) return;
        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        final String host = p.getString("host", "");
        final int port = p.getInt("port", 7777);
        if (host.isEmpty()) return;
        checkingUpdate = true;
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    runUpdateCheck(host, port);
                } catch (Exception ignored) {
                } finally {
                    checkingUpdate = false;
                }
            }
        }, "pocketmic-update").start();
    }

    private void runUpdateCheck(String host, int port) throws Exception {
        String current = "";
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            if (info.versionName != null) current = info.versionName;
        } catch (Exception ignored) {
        }
        String remote = null;
        int setupPort = -1;
        // The setup page normally sits two ports above the phone port.
        for (int p = port + 2; p <= port + 5 && remote == null; p++) {
            try {
                byte[] raw = WsClient.fetch(host, p, "/pocketmic-version", 64);
                String v = new String(raw, "UTF-8").trim();
                if (v.length() > 0 && v.length() < 32) {
                    remote = v;
                    setupPort = p;
                }
            } catch (Exception ignored) {
            }
        }
        if (remote == null || !isNewerVersion(remote, current)) return;
        File apk = new File(getCacheDir(), "PocketMic-update.apk");
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        if (!apk.exists() || !remote.equals(prefs.getString("update_downloaded", ""))) {
            byte[] bytes = WsClient.fetch(host, setupPort, "/pocketmic.apk", 8 * 1024 * 1024);
            if (bytes.length < 1024) return;
            File tmp = new File(getCacheDir(), "PocketMic-update.tmp");
            FileOutputStream out = new FileOutputStream(tmp);
            try {
                out.write(bytes);
            } finally {
                out.close();
            }
            if (apk.exists()) apk.delete();
            if (!tmp.renameTo(apk)) return;
            prefs.edit().putString("update_downloaded", remote).apply();
        }
        final File ready = apk;
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                promptInstall(ready);
            }
        });
    }

    private static boolean isNewerVersion(String remote, String current) {
        int[] a = versionParts(remote);
        int[] b = versionParts(current);
        for (int i = 0; i < 3; i++) {
            if (a[i] != b[i]) return a[i] > b[i];
        }
        return false;
    }

    private static int[] versionParts(String v) {
        int[] out = new int[3];
        String s = v == null ? "" : v.trim();
        if (s.startsWith("v")) s = s.substring(1);
        String[] parts = s.split("\\.");
        for (int i = 0; i < 3 && i < parts.length; i++) {
            try {
                out[i] = Integer.parseInt(parts[i].trim());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private void promptInstall(File apk) {
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            Toast.makeText(this, "Allow installs for PocketMic, then open the app again.", Toast.LENGTH_LONG).show();
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())));
            } catch (Exception ignored) {
            }
            return;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(ApkProvider.uriFor(apk), "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception e) {
            Toast.makeText(this, "Could not open the update installer.", Toast.LENGTH_SHORT).show();
        }
    }

    /* ---------------- bridge to the UI ---------------- */

    public class Bridge {
        @JavascriptInterface
        public String getState() {
            try {
                JSONObject o = new JSONObject();
                SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
                o.put("state", MicService.state);
                o.put("hint", MicService.hint);
                o.put("running", MicService.running);
                o.put("bufferMs", MicService.bufferMs);
                o.put("netMs", Math.round(MicService.netMs));
                o.put("rate", MicService.rate);
                o.put("level", MicService.takeLevel());
                o.put("gainDb", MicService.gainDb);
                o.put("mode", MicService.mode);
                JSONObject days;
                try {
                    days = new JSONObject(p.getString("days", "{}"));
                } catch (Exception e) {
                    days = new JSONObject();
                }
                o.put("days", days);
                return o.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void start() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    startFromUi();
                }
            });
        }

        @JavascriptInterface
        public void stop() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (MicService.running) stopMic();
                }
            });
        }

        @JavascriptInterface
        public void setGain(final int db) {
            SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
            e.putInt("gainDb", db);
            e.apply();
            MicService.configure(db, MicService.mode);
        }

        @JavascriptInterface
        public void setMode(final String m) {
            SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
            e.putString("mode", m);
            e.apply();
            MicService.configure(MicService.gainDb, m);
        }

        @JavascriptInterface
        public void openSetup() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    showSetup();
                }
            });
        }
    }

    private void startFromUi() {
        if (MicService.running) return;
        List<String> need = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.RECORD_AUDIO);
        }
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (!need.isEmpty()) {
            requestPermissions(need.toArray(new String[0]), REQ_PERMS);
            return;
        }
        startMicService();
        askBatteryExemptionOnce();
    }
}
