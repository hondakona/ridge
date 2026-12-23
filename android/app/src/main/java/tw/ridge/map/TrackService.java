package tw.ridge.map;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;
import androidx.core.app.NotificationCompat;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/** 前景服務：螢幕關閉時持續定位、記錄，並在偏離軌跡時警示。 */
public class TrackService extends Service implements LocationListener {
    static final String START = "start", PAUSE = "pause", RESUME = "resume", STOP = "stop";
    private static Recorder rec;
    static final RouteGuard guard = new RouteGuard();
    static volatile boolean alive;
    static volatile int alarms;
    private static boolean routeLoaded;

    static synchronized Recorder rec(Context c) { if (rec == null) rec = new Recorder(c.getFilesDir()); return rec; }
    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("rec", 0); }
    static void send(Context c, String action) { c.startForegroundService(new Intent(c, TrackService.class).setAction(action)); }

    /** 路線存成檔案，服務被系統重啟時還能繼續比對 */
    static void setRoute(Context c, String json) {
        try (FileOutputStream o = new FileOutputStream(new File(c.getFilesDir(), "route.json"))) { o.write(json.getBytes(StandardCharsets.UTF_8)); } catch (Exception ignored) { }
        parseRoute(json);
    }
    private static synchronized void parseRoute(String json) {
        routeLoaded = true;
        try {
            JSONArray a = new JSONArray(json);
            double[][] s = new double[a.length()][];
            for (int i = 0; i < s.length; i++) {
                JSONArray q = a.getJSONArray(i); s[i] = new double[q.length()];
                for (int k = 0; k < s[i].length; k++) s[i][k] = q.getDouble(k);
            }
            synchronized (guard) { guard.setRoute(s); }
        } catch (Exception e) { synchronized (guard) { guard.setRoute(new double[0][]); } }
    }
    private static void loadRoute(Context c) {
        if (routeLoaded) return;
        File f = new File(c.getFilesDir(), "route.json");
        byte[] b = new byte[(int) f.length()];
        try (FileInputStream in = new FileInputStream(f)) { int n = 0; while (n < b.length) { int k = in.read(b, n, b.length - n); if (k < 0) break; n += k; } parseRoute(new String(b, StandardCharsets.UTF_8)); } catch (Exception ignored) { }
    }

    static String stateJson(Context c) {
        try {
            Recorder r = rec(c);
            JSONObject o = new JSONObject();
            o.put("state", r.state).put("start", r.start).put("elapsed", r.elapsed(System.currentTimeMillis())).put("dist", r.dist).put("n", r.size());
            o.put("alive", alive).put("alarms", alarms).put("alarm", prefs(c).getBoolean("alarm", true)).put("limit", prefs(c).getInt("limit", 50)).put("muted", Alarm.muted(c));
            return o.toString();
        } catch (Exception e) { return "{\"state\":\"idle\"}"; }
    }

    private HandlerThread thread;
    private Handler handler;
    private LocationManager lm;
    private PowerManager.WakeLock wake;
    private long lastFix, lastNote;
    private boolean listening;
    private final Runnable tick = new Runnable() { @Override public void run() { note(); handler.postDelayed(this, 30_000); } };

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        alive = true;
        lm = getSystemService(LocationManager.class);
        thread = new HandlerThread("track"); thread.start(); handler = new Handler(thread.getLooper());
        getSystemService(NotificationManager.class).createNotificationChannel(new NotificationChannel("rec", "軌跡記錄", NotificationManager.IMPORTANCE_LOW));
        wake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ridge:rec");
        wake.setReferenceCounted(false);
        loadRoute(this);
    }

    @Override public int onStartCommand(Intent i, int flags, int id) {
        String a = i == null ? RESUME : i.getAction();   // null 代表被系統重新啟動
        Recorder r = rec(this);
        long now = System.currentTimeMillis();
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(1, build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION); else startForeground(1, build());
        } catch (Exception e) { stopSelf(); return START_NOT_STICKY; }
        if (START.equals(a)) { r.begin(now); alarms = 0; listen(true); }
        else if (RESUME.equals(a) && !r.state.equals(Recorder.IDLE)) { r.resume(now); listen(true); }
        else if (PAUSE.equals(a)) { r.pause(now); listen(false); }
        else { if (STOP.equals(a)) r.pause(now); listen(false); stopForeground(STOP_FOREGROUND_REMOVE); stopSelf(); MainActivity.recChanged(); return START_NOT_STICKY; }
        lastFix = now; note();
        MainActivity.recChanged();
        return START_STICKY;
    }

    private void listen(boolean on) {
        if (on == listening) return;
        listening = on;
        handler.removeCallbacks(tick);
        if (on) {
            wake.acquire(72 * 3600_000L);
            try { lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 2000, 0, this, thread.getLooper()); } catch (SecurityException | IllegalArgumentException ignored) { }
            handler.postDelayed(tick, 30_000);
        } else { lm.removeUpdates(this); if (wake.isHeld()) wake.release(); }
    }

    @Override public void onLocationChanged(Location l) {
        long now = System.currentTimeMillis();
        lastFix = now;
        double acc = l.hasAccuracy() ? l.getAccuracy() : 20;
        boolean saved = rec(this).offer(l.getLongitude(), l.getLatitude(), Altitude.msl(this, l), acc, now);
        int e;
        synchronized (guard) { guard.threshold = prefs(this).getInt("limit", 50); e = guard.update(l.getLongitude(), l.getLatitude(), acc, now); }
        if (e != RouteGuard.NONE && prefs(this).getBoolean("alarm", true)) {
            if (e == RouteGuard.OFF) { alarms++; Alarm.off(this); } else Alarm.back(this);
        }
        if (e != RouteGuard.NONE || now - lastNote > 5000) note();
        if (saved) MainActivity.recChanged();
    }
    @Override public void onProviderDisabled(String p) { note(); }
    @Override public void onProviderEnabled(String p) { note(); }
    @Override public void onStatusChanged(String p, int s, Bundle b) { }

    private void note() { lastNote = System.currentTimeMillis(); if (alive) getSystemService(NotificationManager.class).notify(1, build()); }

    private Notification build() {
        Recorder r = rec(this);
        long now = System.currentTimeMillis(), m = r.elapsed(now) / 60_000;
        boolean paused = r.state.equals(Recorder.PAUSED);
        String title = String.format(Locale.US, "%s %.1f km，%d:%02d", paused ? "已暫停" : "記錄中", r.dist / 1000, m / 60, m % 60);
        String text;
        double off; boolean warn, has;
        synchronized (guard) { off = guard.off; warn = guard.isWarning(); has = guard.hasRoute(); }
        if (paused) text = "按「繼續」接著記錄";
        else if (!lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) text = "手機的定位已關閉，無法記錄";
        else if (lastFix > 0 && now - lastFix > 120_000) text = "超過 " + (now - lastFix) / 60_000 + " 分鐘收不到定位";
        else if (!has) text = "沒有選擇軌跡，不會警示偏離";
        else if (warn) text = "偏離軌跡 " + Math.round(off) + " m";
        else if (off > 2000) text = String.format(Locale.US, "離軌跡 %.1f km", off / 1000);
        else text = off < 0 ? "正在定位" : "在軌跡上";
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent act = PendingIntent.getService(this, paused ? 1 : 2, new Intent(this, TrackService.class).setAction(paused ? RESUME : PAUSE), PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, "rec").setSmallIcon(R.drawable.ic_stat).setColor(0xff1f3d34).setContentTitle(title).setContentText(text)
            .setOngoing(true).setOnlyAlertOnce(true).setContentIntent(open).addAction(0, paused ? "繼續" : "暫停", act)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE).setVisibility(NotificationCompat.VISIBILITY_PUBLIC).build();
    }

    @Override public void onDestroy() { alive = false; listen(false); handler.removeCallbacksAndMessages(null); thread.quitSafely(); super.onDestroy(); }
}
