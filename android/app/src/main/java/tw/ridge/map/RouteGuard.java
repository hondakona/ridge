package tw.ridge.map;

/** 判斷是否偏離軌跡，以及何時該發出警示。純計算，不依賴 Android。 */
final class RouteGuard {
    static final int NONE = 0, OFF = 1, BACK = 2;
    /** 連續幾次都偏離才警示，避免 GPS 跳動誤報 */
    private static final int NEED = 3;
    private static final long REPEAT_MS = 60_000;
    /** 離路線太遠（還沒到登山口，或已經開車離開）就不警示 */
    private static final double GIVE_UP = 2000;

    private double[][] segs = new double[0][];
    double threshold = 50;
    double off = -1;
    private boolean armed, warning;
    private int count;
    private long last;

    /** 每段是 [經度, 緯度, 經度, 緯度, …] */
    void setRoute(double[][] s) { segs = s; armed = warning = false; count = 0; off = -1; }
    boolean hasRoute() { return segs.length > 0; }
    boolean isWarning() { return warning; }

    int update(double lon, double lat, double acc, long now) {
        if (segs.length == 0) { off = -1; return NONE; }
        off = distance(lon, lat);
        if (acc > threshold) return NONE;
        if (off > GIVE_UP) { armed = warning = false; count = 0; return NONE; }
        if (off <= threshold) {
            armed = true; count = 0;
            if (warning) { warning = false; return BACK; }
            return NONE;
        }
        if (!armed || ++count < NEED) return NONE;
        if (!warning || now - last >= REPEAT_MS) { warning = true; last = now; return OFF; }
        return NONE;
    }

    double distance(double lon, double lat) {
        double ky = 111195, kx = ky * Math.cos(Math.toRadians(lat)), best = Double.MAX_VALUE;
        for (double[] s : segs) for (int i = 2; i + 1 < s.length; i += 2) {
            double ax = (s[i - 2] - lon) * kx, ay = (s[i - 1] - lat) * ky;
            double dx = (s[i] - lon) * kx - ax, dy = (s[i + 1] - lat) * ky - ay, l = dx * dx + dy * dy;
            double t = l == 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l));
            best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
        }
        return best;
    }

    static double meters(double lon1, double lat1, double lon2, double lat2) {
        double p1 = Math.toRadians(lat1), p2 = Math.toRadians(lat2);
        double h = Math.pow(Math.sin((p2 - p1) / 2), 2) + Math.cos(p1) * Math.cos(p2) * Math.pow(Math.sin(Math.toRadians(lon2 - lon1) / 2), 2);
        return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
    }
}
