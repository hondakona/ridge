package tw.ridge.map;

import static org.junit.Assert.*;
import java.io.File;
import java.io.FileWriter;
import java.nio.file.Files;
import org.junit.Test;

public class CoreTest {
    static final double LAT = 24.38, M = 1 / 111195.0, MX = M / Math.cos(Math.toRadians(LAT));

    @Test public void guard() {
        RouteGuard g = new RouteGuard();
        g.setRoute(new double[][]{{121, LAT, 121.02, LAT}});
        assertEquals(100, g.distance(121.01, LAT + 100 * M), 1);
        // 還沒到過路線上：不警示
        for (int i = 0; i < 5; i++) assertEquals(0, g.update(121.01, LAT + 100 * M, 10, i));
        assertEquals(0, g.update(121.01, LAT, 10, 10));
        // 一次跳動不警示，連續三次才警示，之後每分鐘一次
        assertEquals(0, g.update(121.01, LAT + 90 * M, 10, 1000)); assertEquals(0, g.update(121.01, LAT, 10, 2000));
        assertEquals(0, g.update(121.01, LAT + 90 * M, 10, 3000)); assertEquals(0, g.update(121.01, LAT + 90 * M, 10, 4000));
        assertEquals(RouteGuard.OFF, g.update(121.01, LAT + 90 * M, 10, 5000));
        assertEquals(0, g.update(121.01, LAT + 90 * M, 10, 30000));
        assertEquals(RouteGuard.OFF, g.update(121.01, LAT + 90 * M, 10, 66000));
        // 精度太差時不判斷
        assertEquals(0, g.update(121.01, LAT + 900 * M, 200, 200000));
        assertEquals(RouteGuard.BACK, g.update(121.01, LAT + 5 * M, 10, 201000));
        // 開車離開
        for (int i = 0; i < 9; i++) assertEquals(0, g.update(121.01, LAT + 5000 * M, 10, 300000 + i));
        assertFalse(g.isWarning());
    }

    @Test public void recorder() throws Exception {
        File d = Files.createTempDirectory("rec").toFile();
        Recorder r = new Recorder(d);
        r.begin(0);
        for (int i = 0; i <= 100; i++) assertTrue(r.offer(121 + i * 10 * MX, LAT, 3000, 8, i * 5000L));
        assertEquals(1000, r.dist, 2);
        // 休息時飄移不增加里程
        for (int i = 0; i < 50; i++) assertFalse(r.offer(121 + 1000 * MX + (i % 3) * MX, LAT, 3000, 8, 500000 + i * 2000L));
        assertFalse(r.offer(121.5, LAT, 3000, 80, 600001));
        // 長時間收不到定位又移動很遠：另起一段，缺口不計里程
        assertTrue(r.offer(121 + 3000 * MX, LAT, 3000, 8, 900000));
        assertEquals(1000, r.dist, 2);
        assertTrue(r.json(101).endsWith(",1]]"));
        // 沒有正常結束就被關掉，檔案最後還有寫到一半的一行
        try (FileWriter w = new FileWriter(new File(d, "rec.csv"), true)) { w.write("121.0,24."); }
        Recorder q = new Recorder(d);
        assertEquals(102, q.size()); assertEquals(Recorder.PAUSED, q.state); assertEquals(1000, q.dist, 2); assertEquals(900000, q.elapsed(5000000));
        q.resume(5000000); q.offer(121 + 3020 * MX, LAT, Double.NaN, 8, 5001000);
        assertTrue(q.json(102).contains("null,5001000,2"));
        q.pause(5060000); assertEquals(960000, q.elapsed(9999999));
        q.clear(); assertEquals(0, new Recorder(d).size());
    }
}
