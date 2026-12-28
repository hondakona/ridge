package tw.ridge.map;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.hardware.GeomagneticField;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.WebView;
import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewClientCompat;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Locale;

public class MainActivity extends Activity implements LocationListener, SensorEventListener {
    private static final String HOME = "https://appassets.androidplatform.net/www/index.html";
    private static final int ASK_LOC = 1, ASK_REC = 2, PICK = 3, SAVE = 4, SAVE_BIN = 5;
    private static WeakReference<MainActivity> now = new WeakReference<>(null);

    private WebView web;
    private LocationManager lm;
    private SensorManager sensors;
    private ValueCallback<Uri[]> picking;
    private String saving;
    private File photo;
    private boolean visible, wantLoc;
    private Location lastLoc;
    private long lastHeading;
    private double lastDeg = -999;

    static void recChanged() {
        MainActivity a = now.get();
        if (a != null) a.runOnUiThread(() -> { if (a.visible) a.js("rec()"); });
    }

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        now = new WeakReference<>(this);
        lm = getSystemService(LocationManager.class);
        sensors = getSystemService(SensorManager.class);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        web = new WebView(this);
        web.setBackgroundColor(0xfff3f1e7);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setTextZoom(100);
        s.setSupportZoom(false);
        s.setUserAgentString(s.getUserAgentString() + " RidgeMap/" + BuildConfig.VERSION_NAME + " (+https://github.com/hondakona/ridge)");
        WebViewAssetLoader assets = new WebViewAssetLoader.Builder().addPathHandler("/", new WebViewAssetLoader.AssetsPathHandler(this)).build();
        web.setWebViewClient(new WebViewClientCompat() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) { return assets.shouldInterceptRequest(r.getUrl()); }
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                if (r.getUrl().toString().startsWith("https://appassets.androidplatform.net/")) return false;
                openOutside(r.getUrl());
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (picking != null) picking.onReceiveValue(null);
                picking = cb; photo = null;
                String[] types = p.getAcceptTypes();
                if (types != null && types.length > 0 && types[0].startsWith("image/")) { pickPhoto(); return true; }
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try { startActivityForResult(i, PICK); } catch (Exception e) { picking = null; cb.onReceiveValue(null); }
                return true;
            }
        });
        web.addJavascriptInterface(new Bridge(), "RidgeNative");
        web.loadUrl(HOME);
    }

    /** 外部網頁用瀏覽器開。電話只開撥號畫面、簡訊只帶入內容，都要使用者自己按才會撥出或送出 */
    private void openOutside(Uri u) {
        String s = u.getScheme() == null ? "" : u.getScheme(); Intent i;
        switch (s) {
            case "https": case "http": i = new Intent(Intent.ACTION_VIEW, u); break;
            case "tel": i = new Intent(Intent.ACTION_DIAL, u); break;
            case "sms": {
                String[] part = u.getSchemeSpecificPart().split("\\?body=", 2);
                i = new Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(part[0]))); if (part.length > 1) i.putExtra("sms_body", part[1]);
                break;
            }
            default: return;
        }
        try { startActivity(i); } catch (Exception e) { js("noapp()"); }
    }
    /** 選照片：可以從相簿選，也可以直接拍。拍照交給手機的相機 App，所以不需要相機權限 */
    private void pickPhoto() {
        Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        Intent ask = Intent.createChooser(pick, "加照片");
        try {
            File dir = new File(getCacheDir(), "photo"); dir.mkdirs(); File[] old = dir.listFiles(); if (old != null) for (File f : old) f.delete();
            photo = new File(dir, System.currentTimeMillis() + ".jpg");
            Intent cam = new Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, FileProvider.getUriForFile(this, getPackageName() + ".files", photo)).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            ask.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{cam});
        } catch (Exception e) { photo = null; }
        try { startActivityForResult(ask, PICK); } catch (Exception e) { ValueCallback<Uri[]> cb = picking; picking = null; if (cb != null) cb.onReceiveValue(null); }
    }
    private File bin() { return new File(getCacheDir(), "save.bin"); }

    void js(String call) { web.evaluateJavascript("window.__ridge&&__ridge." + call, null); }

    @Override protected void onResume() { super.onResume(); visible = true; web.onResume(); if (wantLoc) locate(true); js("rec()"); }
    @Override protected void onPause() { visible = false; locate(false); web.onPause(); super.onPause(); }
    @Override protected void onDestroy() { if (now.get() == this) now = new WeakReference<>(null); web.destroy(); super.onDestroy(); }
    @Override public void onBackPressed() {
        web.evaluateJavascript("window.__ridge&&__ridge.back()", r -> { if (!"true".equals(r)) moveTaskToBack(true); });
    }

    private boolean has(String p) { return checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED; }

    private void locate(boolean on) {
        lm.removeUpdates(this); sensors.unregisterListener(this);
        if (!on || !visible || !has(Manifest.permission.ACCESS_FINE_LOCATION)) return;
        try {
            Location l = lm.getLastKnownLocation(LocationManager.GPS_PROVIDER);
            if (l != null && System.currentTimeMillis() - l.getTime() < 20_000) onLocationChanged(l);
            lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000, 0, this);
        } catch (SecurityException | IllegalArgumentException e) { js("err(2)"); }
        if (!lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) js("err(4)");
        Sensor r = sensors.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR);
        lastDeg = -999;
        if (r != null) sensors.registerListener(this, r, SensorManager.SENSOR_DELAY_NORMAL);
    }

    @Override public void onLocationChanged(Location l) {
        lastLoc = l;
        double e = Altitude.msl(this, l);
        js(String.format(Locale.US, "fix({lon:%.7f,lat:%.7f,acc:%.1f,ele:%s,speed:%.2f,course:%s})", l.getLongitude(), l.getLatitude(), l.hasAccuracy() ? l.getAccuracy() : 20f,
            Double.isNaN(e) ? "null" : String.format(Locale.US, "%.1f", e), l.getSpeed(), l.hasBearing() ? String.format(Locale.US, "%.0f", l.getBearing()) : "null"));
    }
    @Override public void onProviderDisabled(String p) { js("err(4)"); }
    @Override public void onProviderEnabled(String p) { }
    @Override public void onStatusChanged(String p, int s, Bundle b) { }

    @Override public void onSensorChanged(SensorEvent e) {
        long t = System.currentTimeMillis();
        if (t - lastHeading < 200) return;
        float[] m = new float[9], o = new float[3];
        SensorManager.getRotationMatrixFromVector(m, e.values); SensorManager.getOrientation(m, o);
        double h = Math.toDegrees(o[0]) + getWindowManager().getDefaultDisplay().getRotation() * 90;
        // 磁北換算成真北
        if (lastLoc != null) h += new GeomagneticField((float) lastLoc.getLatitude(), (float) lastLoc.getLongitude(), (float) lastLoc.getAltitude(), t).getDeclination(); else h -= 4.7;
        if (Math.abs((h - lastDeg + 1260) % 360 - 180) < 2) return;
        lastHeading = t; lastDeg = h;
        js(String.format(Locale.US, "heading(%.0f)", (h + 720) % 360));
    }
    @Override public void onAccuracyChanged(Sensor s, int a) { }

    @Override public void onRequestPermissionsResult(int code, String[] p, int[] r) {
        boolean ok = has(Manifest.permission.ACCESS_FINE_LOCATION);
        if (!ok) { wantLoc = false; js("err(1)"); return; }
        if (code == ASK_LOC) locate(wantLoc);
        if (code == ASK_REC) { TrackService.send(this, TrackService.START); wantLoc = true; locate(true); }
    }

    @Override protected void onActivityResult(int code, int res, Intent d) {
        if (code == PICK && picking != null) {
            Uri[] u = null;
            if (res == RESULT_OK && d != null) {
                if (d.getClipData() != null) { u = new Uri[d.getClipData().getItemCount()]; for (int i = 0; i < u.length; i++) u[i] = d.getClipData().getItemAt(i).getUri(); }
                else if (d.getData() != null) u = new Uri[]{d.getData()};
            }
            if (u == null && res == RESULT_OK && photo != null && photo.length() > 0) u = new Uri[]{FileProvider.getUriForFile(this, getPackageName() + ".files", photo)};
            picking.onReceiveValue(u); picking = null;
        }
        if (code == SAVE_BIN) {
            if (res != RESULT_OK || d == null || d.getData() == null) { bin().delete(); js("saved(null)"); return; }
            Uri to = d.getData();
            new Thread(() -> {
                boolean ok = false;
                try (OutputStream o = getContentResolver().openOutputStream(to, "w")) { Files.copy(bin().toPath(), o); ok = true; } catch (Exception ignored) { }
                bin().delete(); boolean r = ok; runOnUiThread(() -> js("saved(" + r + ")"));
            }).start();
        }
        if (code == SAVE && saving != null) {
            String s = saving; saving = null;
            if (res != RESULT_OK || d == null || d.getData() == null) return;
            boolean ok = false;
            try (OutputStream o = getContentResolver().openOutputStream(d.getData())) { o.write(s.getBytes(StandardCharsets.UTF_8)); ok = true; } catch (Exception ignored) { }
            js("saved(" + ok + ")");
        }
    }

    private final class Bridge {
        private void ui(Runnable r) { runOnUiThread(r); }
        @JavascriptInterface public boolean copy(String text) {
            try { getSystemService(android.content.ClipboardManager.class).setPrimaryClip(android.content.ClipData.newPlainText("稜線", text)); return true; } catch (Exception e) { return false; }
        }
        /** 只開啟系統的分享選單，由使用者自己選要傳給誰 */
        @JavascriptInterface public void share(String text) {
            ui(() -> { try { startActivity(Intent.createChooser(new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), null)); } catch (Exception ignored) { } });
        }
        @JavascriptInterface public String version() { return BuildConfig.VERSION_NAME; }
        @JavascriptInterface public void startLocation() {
            ui(() -> {
                wantLoc = true;
                if (has(Manifest.permission.ACCESS_FINE_LOCATION)) locate(true);
                else requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}, ASK_LOC);
            });
        }
        @JavascriptInterface public void stopLocation() { ui(() -> { wantLoc = false; locate(false); }); }
        @JavascriptInterface public void keepOn(boolean on) { ui(() -> { if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON); else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON); }); }
        @JavascriptInterface public void setRoute(String json) { TrackService.setRoute(MainActivity.this, json); }
        @JavascriptInterface public String recState() { return TrackService.stateJson(MainActivity.this); }
        @JavascriptInterface public String recPoints(int from) { return TrackService.rec(MainActivity.this).json(from); }
        @JavascriptInterface public void recStart() {
            ui(() -> {
                String[] ask = Build.VERSION.SDK_INT >= 33 ? new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.POST_NOTIFICATIONS}
                    : new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION};
                boolean all = true; for (String p : ask) all &= has(p);
                if (all) { TrackService.send(MainActivity.this, TrackService.START); wantLoc = true; locate(true); } else requestPermissions(ask, ASK_REC);
            });
        }
        @JavascriptInterface public void recPause() { ui(() -> TrackService.send(MainActivity.this, TrackService.PAUSE)); }
        @JavascriptInterface public void recResume() { ui(() -> TrackService.send(MainActivity.this, TrackService.RESUME)); }
        @JavascriptInterface public void recStop() { ui(() -> TrackService.send(MainActivity.this, TrackService.STOP)); }
        /** 網頁端把軌跡存好之後才呼叫，這時才刪掉原始檔 */
        @JavascriptInterface public void recDone() { TrackService.rec(MainActivity.this).clear(); }
        @JavascriptInterface public void setAlarm(boolean on, int limit) { TrackService.prefs(MainActivity.this).edit().putBoolean("alarm", on).putInt("limit", limit).apply(); }
        @JavascriptInterface public void testAlarm() { Alarm.off(MainActivity.this); }
        @JavascriptInterface public boolean batteryOk() { return getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName()); }
        @JavascriptInterface public void askBattery() { ui(() -> { try { startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()))); } catch (Exception ignored) { } }); }
        /** 二進位檔（備份）分段寫到暫存檔，saveDone 再讓使用者選存放位置 */
        @JavascriptInterface public boolean saveChunk(String b64, boolean first) {
            try (FileOutputStream o = new FileOutputStream(bin(), !first)) { o.write(Base64.decode(b64, Base64.NO_WRAP)); return true; } catch (Exception e) { return false; }
        }
        @JavascriptInterface public void saveDone(String name, String mime) {
            ui(() -> {
                try { startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(mime).putExtra(Intent.EXTRA_TITLE, name), SAVE_BIN); } catch (Exception e) { js("saved(false)"); }
            });
        }
        @JavascriptInterface public void saveFile(String name, String text) {
            ui(() -> {
                saving = text;
                try { startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/gpx+xml").putExtra(Intent.EXTRA_TITLE, name), SAVE); } catch (Exception e) { saving = null; js("saved(false)"); }
            });
        }
    }
}
