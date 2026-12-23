package tw.ridge.map;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Properties;

/** 記錄軌跡。每個點立刻寫進檔案，App 被關掉也不會遺失。 */
final class Recorder {
    static final String IDLE = "idle", ON = "on", PAUSED = "paused";
    private static final double MAX_ACC = 50, MIN_MOVE = 5, GAP_MOVE = 100;
    private static final long GAP_MS = 60_000;

    private final File csv, meta;
    /** 每點：經度, 緯度, 高度(可為 NaN), 時間, 段落編號 */
    private final List<double[]> pts = new ArrayList<>();
    String state = IDLE;
    long start, activeMs, since;
    double dist;
    private int seg;
    private boolean cut;

    Recorder(File dir) {
        csv = new File(dir, "rec.csv"); meta = new File(dir, "rec.properties");
        load();
    }

    private void load() {
        if (!meta.exists()) return;
        Properties p = new Properties();
        try (FileInputStream in = new FileInputStream(meta)) { p.load(in); } catch (IOException e) { return; }
        start = Long.parseLong(p.getProperty("start", "0"));
        activeMs = Long.parseLong(p.getProperty("active", "0"));
        long s = Long.parseLong(p.getProperty("since", "0"));
        state = p.getProperty("state", IDLE);
        try (BufferedReader r = new BufferedReader(new InputStreamReader(new FileInputStream(csv), StandardCharsets.UTF_8))) {
            for (String l; (l = r.readLine()) != null; ) {
                String[] f = l.split(",");
                if (f.length != 5) continue;   // 寫到一半斷電的那行
                try {
                    add(new double[]{Double.parseDouble(f[0]), Double.parseDouble(f[1]), Double.parseDouble(f[2]), Double.parseDouble(f[3]), Double.parseDouble(f[4])});
                } catch (NumberFormatException ignored) { }
            }
        } catch (IOException ignored) { }
        if (!pts.isEmpty()) seg = (int) pts.get(pts.size() - 1)[4];
        if (state.equals(ON)) {
            // 記錄中被系統關掉：時間只算到最後一個點，改為暫停，等使用者或服務接續
            if (!pts.isEmpty()) activeMs += Math.max(0, (long) pts.get(pts.size() - 1)[3] - s);
            state = PAUSED; cut = true;
        } else if (state.equals(PAUSED)) cut = true;
    }

    private void add(double[] p) {
        if (!pts.isEmpty()) { double[] q = pts.get(pts.size() - 1); if (q[4] == p[4]) dist += RouteGuard.meters(q[0], q[1], p[0], p[1]); }
        pts.add(p);
    }

    synchronized void begin(long now) {
        clear();
        start = since = now; state = ON;
        write("", false); saveMeta();
    }
    synchronized void pause(long now) { if (!state.equals(ON)) return; activeMs += now - since; state = PAUSED; cut = true; saveMeta(); }
    synchronized void resume(long now) { if (!state.equals(PAUSED)) return; since = now; state = ON; cut = true; saveMeta(); }
    synchronized void clear() {
        pts.clear(); dist = 0; seg = 0; cut = false; activeMs = 0; start = since = 0; state = IDLE;
        csv.delete(); meta.delete();
    }

    /** 有存下這個點才回傳 true */
    synchronized boolean offer(double lon, double lat, double ele, double acc, long time) {
        if (!state.equals(ON) || acc > MAX_ACC) return false;
        if (!pts.isEmpty()) {
            double[] q = pts.get(pts.size() - 1);
            double d = RouteGuard.meters(q[0], q[1], lon, lat);
            // 站著不動時 GPS 會飄，移動量不夠就不記，里程才不會虛增
            if (d < Math.max(MIN_MOVE, acc * .5)) return false;
            if (cut || (time - q[3] > GAP_MS && d > GAP_MOVE)) seg++;
        }
        cut = false;
        double[] p = {lon, lat, ele, time, seg};
        add(p);
        write(String.format(Locale.US, "%.6f,%.6f,%.1f,%d,%d\n", lon, lat, ele, time, seg), true);
        return true;
    }

    synchronized long elapsed(long now) { return activeMs + (state.equals(ON) ? now - since : 0); }
    synchronized int size() { return pts.size(); }
    synchronized String json(int from) {
        StringBuilder b = new StringBuilder("[");
        for (int i = Math.max(0, from); i < pts.size(); i++) {
            double[] p = pts.get(i);
            if (b.length() > 1) b.append(',');
            b.append(String.format(Locale.US, "[%.6f,%.6f,%s,%d,%d]", p[0], p[1], Double.isNaN(p[2]) ? "null" : String.format(Locale.US, "%.1f", p[2]), (long) p[3], (int) p[4]));
        }
        return b.append(']').toString();
    }

    private void write(String s, boolean append) {
        try (FileOutputStream o = new FileOutputStream(csv, append)) { o.write(s.getBytes(StandardCharsets.UTF_8)); o.getFD().sync(); } catch (IOException ignored) { }
    }
    private void saveMeta() {
        Properties p = new Properties();
        p.setProperty("start", "" + start); p.setProperty("active", "" + activeMs); p.setProperty("since", "" + since); p.setProperty("state", state);
        File t = new File(meta.getPath() + ".tmp");
        try (FileOutputStream o = new FileOutputStream(t)) { p.store(o, null); o.getFD().sync(); } catch (IOException e) { return; }
        t.renameTo(meta);
    }
}
