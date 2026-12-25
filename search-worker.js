// 從魯地圖圖磚收集地名，建立離線搜尋用的索引。在背景執行，不影響地圖操作
importScripts('vendor/pmtiles.js');
const SKIP = new Set(['restaurant', 'cafe', 'fast_food', 'bar', 'pub', 'bank', 'atm', 'pharmacy', 'clinic', 'dentist', 'doctors', 'fuel', 'bicycle_rental', 'kindergarten', 'post_box', 'bench', 'waste_basket', 'vending_machine', 'biergarten', 'ice_cream', 'car_wash', 'veterinary', 'recycling', 'charging_station']);
// 種類：0 山頭 1 山屋 2 營地 3 水源 4 通訊點 5 地名 6 步道 7 其他地點
function kindOf(layer, p) {
  if (layer === 'ele_point') return 0;
  if (layer === 'place') return 5;
  if (layer === 'hiking_route') return 6;
  if (p.information === 'mobile' || /通訊點|通訊/.test(p.name)) return 4;   // 地圖上的電話圖示
  if (['alpine_hut', 'wilderness_hut'].includes(p.tourism) || p.shelter_type === 'basic_hut' || /山屋|山莊|避難/.test(p.name)) return 1;
  if (p.tourism === 'camp_site' || /營地/.test(p.name)) return 2;
  if (p.natural === 'spring' || p.amenity === 'drinking_water' || p.man_made === 'water_well' || /水源/.test(p.name)) return 3;
  return p.shop || SKIP.has(p.amenity) || /bicycle_rental/.test(p.amenity || '') ? -1 : 7;
}
onmessage = async ({ data: { name, box } }) => {
  try {
    const [{ readTile }, { LocalSource }] = await Promise.all([import('./router.js'), import('./store.js')]);
    const P = new pmtiles.PMTiles(new LocalSource(name)), h = await P.getHeader(), z = h.maxZoom, n = 2 ** z;
    const X = lon => Math.floor((lon + 180) / 360 * n), Y = lat => Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n);
    const x0 = X(Math.max(box[0], h.minLon)), x1 = X(Math.min(box[2], h.maxLon)), y0 = Y(Math.min(box[3], h.maxLat)), y1 = Y(Math.max(box[1], h.minLat));
    const seen = new Set(), total = (x1 - x0 + 1) * (y1 - y0 + 1); let done = 0, next = 0, out = [], told = 0;
    const one = async i => {
      const x = x0 + i % (x1 - x0 + 1), y = y0 + Math.floor(i / (x1 - x0 + 1)), t = await P.getZxy(z, x, y); if (!t) return;
      const L = readTile(t.data, ['ele_point', 'poi', 'place', 'hiking_route']);
      for (const layer in L) for (const { props: p, lines } of L[layer].features) {
        const q = lines[0]?.[0]; if (!q) continue;
        // 山屋、營地、水源、通訊點沒有名字也要收，用種類當名字
        const bare = p.name == null || p.name === ''; p.name = bare ? '' : String(p.name); const k = kindOf(layer, p); if (k < 0) continue;
        if (bare) { if (k < 1 || k > 4) continue; p.name = ['', '山屋', '營地', '水源', '通訊點'][k]; }
        const lon = (x + q[0] / L[layer].extent) / n * 360 - 180, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + q[1] / L[layer].extent) / n))) * 180 / Math.PI;
        // 圖磚邊緣會重複，相距幾公尺；同名的通訊點、水源常常連續好幾個，所以這幾種只合併 20 公尺內的。步道只留每 10 公里左右一筆
        const g = k === 6 ? 10 : k >= 1 && k <= 4 ? 10000 : 400, a = Math.round(lon * g), b = Math.round(lat * g), id = (i, j) => `${k}|${p.name}|${i}|${j}`;
        let dup = false; for (let i = a - 1; i <= a + 1 && !dup; i++) for (let j = b - 1; j <= b + 1; j++) if (seen.has(id(i, j))) { dup = true; break; }
        if (dup) continue; seen.add(id(a, b));
        const ele = parseFloat(p.ele); out.push([p.name, k, +lon.toFixed(5), +lat.toFixed(5), Number.isFinite(ele) ? Math.round(ele) : null]);
      }
    };
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (next < total) {
        const i = next++; await one(i); done++;
        if (performance.now() - told > 400) { told = performance.now(); postMessage({ done, total, add: out }); out = []; }
      }
    }));
    postMessage({ done: total, total, add: out, end: true });
  } catch (e) { postMessage({ error: String(e?.message || e) }); }
};
