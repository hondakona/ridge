package tw.ridge.map;

import android.content.Context;
import android.location.Location;
import android.location.altitude.AltitudeConverter;
import android.os.Build;

/** Android 給的是橢球高，比地圖上的海拔高約 20 公尺，這裡換算成海拔。 */
final class Altitude {
    private static Object converter;

    static double msl(Context c, Location l) {
        if (!l.hasAltitude()) return Double.NaN;
        if (Build.VERSION.SDK_INT >= 34) {
            try {
                if (!l.hasMslAltitude()) {
                    if (converter == null) converter = new AltitudeConverter();
                    ((AltitudeConverter) converter).addMslAltitudeToLocation(c, l);
                }
                if (l.hasMslAltitude()) return l.getMslAltitudeMeters();
            } catch (Exception ignored) { }
        }
        boolean tw = l.getLatitude() > 21.5 && l.getLatitude() < 25.6 && l.getLongitude() > 119.9 && l.getLongitude() < 122.2;
        return l.getAltitude() - (tw ? 22 : 0);   // 台灣的概略平均值
    }
}
