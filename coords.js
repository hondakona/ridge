// 座標換算：經緯度（WGS84）轉台灣常用的 TWD97、TWD67 二度分帶（公尺）
const R = Math.PI / 180, A = 6378137, F = 1 / 298.257222101, E2 = F * (2 - F), E4 = E2 * E2, E6 = E4 * E2, K0 = .9999;
export function twd97(lon, lat) {
  const zone = lon < 120 ? 119 : 121, p = lat * R, s = Math.sin(p), c = Math.cos(p), t = Math.tan(p) ** 2, ep = E2 / (1 - E2), C = ep * c * c, a = (lon - zone) * R * c, n = A / Math.sqrt(1 - E2 * s * s);
  const m = A * ((1 - E2 / 4 - 3 * E4 / 64 - 5 * E6 / 256) * p - (3 * E2 / 8 + 3 * E4 / 32 + 45 * E6 / 1024) * Math.sin(2 * p) + (15 * E4 / 256 + 45 * E6 / 1024) * Math.sin(4 * p) - 35 * E6 / 3072 * Math.sin(6 * p));
  return { zone,
    x: 250000 + K0 * n * (a + (1 - t + C) * a ** 3 / 6 + (5 - 18 * t + t * t + 72 * C - 58 * ep) * a ** 5 / 120),
    y: K0 * (m + n * Math.sqrt(t) * (a * a / 2 + (5 - t + 9 * C + 4 * C * C) * a ** 4 / 24 + (61 - 58 * t + t * t + 600 * C - 330 * ep) * a ** 6 / 720)) };
}
// 台灣本島通用的近似公式，誤差約數公尺；離島不適用
export function twd67(lon, lat) {
  const { zone, x, y } = twd97(lon, lat); if (zone !== 121) return null;
  return { zone, x: x - 807.8 - .00001549 * x - .000006521 * y, y: y + 248.6 - .00001549 * y - .000006521 * x };
}
export function dms(v, pos, neg) {
  let s = Math.round(Math.abs(v) * 36000) / 10; const d = Math.floor(s / 3600); s -= d * 3600; const m = Math.floor(s / 60); s -= m * 60;
  return `${v < 0 ? neg : pos} ${d}°${String(m).padStart(2, '0')}'${s.toFixed(1).padStart(4, '0')}"`;
}
