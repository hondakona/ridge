package tw.ridge.map;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.os.VibrationEffect;
import android.os.Vibrator;

/** 警示音走「鬧鐘」音量，手機靜音或震動模式時也聽得到。 */
final class Alarm {
    private static final int RATE = 22050;

    static void off(Context c) { play(new int[]{1320, 880, 1320, 880, 1320, 880}, 260); vibrate(c, new long[]{0, 500, 200, 500, 200, 800}); }
    static void back(Context c) { play(new int[]{660, 990}, 180); vibrate(c, new long[]{0, 150}); }
    static boolean muted(Context c) { return c.getSystemService(AudioManager.class).getStreamVolume(AudioManager.STREAM_ALARM) == 0; }

    private static void play(int[] hz, int ms) {
        int n = RATE * ms / 1000;
        short[] b = new short[n * hz.length];
        for (int k = 0; k < hz.length; k++) for (int i = 0; i < n; i++) {
            double edge = Math.min(1, Math.min(i, n - i) / 200.0);   // 避免爆音
            b[k * n + i] = (short) (Math.sin(2 * Math.PI * hz[k] * i / RATE) * 30000 * edge);
        }
        new Thread(() -> {
            AudioTrack t = null;
            try {
                t = new AudioTrack.Builder()
                    .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                    .setAudioFormat(new AudioFormat.Builder().setSampleRate(RATE).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                    .setBufferSizeInBytes(b.length * 2).setTransferMode(AudioTrack.MODE_STATIC).build();
                t.write(b, 0, b.length); t.play();
                Thread.sleep((long) ms * hz.length + 200);
            } catch (Exception ignored) { } finally { if (t != null) t.release(); }
        }).start();
    }
    private static void vibrate(Context c, long[] p) {
        Vibrator v = c.getSystemService(Vibrator.class);
        if (v != null && v.hasVibrator()) v.vibrate(VibrationEffect.createWaveform(p, -1), new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build());
    }
}
