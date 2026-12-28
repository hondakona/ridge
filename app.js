import { parseGPX, RIDGE, buildRoute, locate, atDistance, reverseTrack, circle, routePoints, passesAt, dist, replacePart, part, shortest, weave } from './geo.js';
import { Trails, stopsNear } from './router.js';
import { WebRecorder } from './recorder.js';
import { twd97, twd67, dms } from './coords.js';
import { kv, tracks, saveBig, cancelSave, removeBig, sweep, LocalSource } from './store.js';

const native = window.RidgeNative || null;   // Android 版才有
const $ = id => document.getElementById(id);
const FC = features => ({ type: 'FeatureCollection', features });
const RUDY = 'https://rudymap.tw/v1/';
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const OFF_ROUTE = 50;      // 公尺，偏離超過這個距離就警示
const STALE = 30;          // 秒，超過這麼久沒有新定位就提醒
const DECLINATION = -4.7;  // 台灣磁偏角，手機羅盤給的是磁北

const S = {
  map: null, files: {}, meta: {}, pm: {}, styles: {}, theme: 'style', layers: {}, pack: null,
  tracks: [], active: null, route: null, at: null, fix: null, heading: null, follow: 0, inspect: null, watch: null, ready: false, profile: true, profileH: 38, sizing: false, range: null, pick: null, pace: 1, tab: null, importTo: null, open: true, spot: null, rec: null, recPts: [],
  marks: [], showMarks: true, recLock: true, plan: null, day: null, dayPick: false,
};

/* ---------- 小工具 ---------- */
const topDialog = () => ['dlgAsk', 'dlgPhoto', 'dlgDayName', 'dlgSide'].map($).find(d => d.open) || document.querySelector('dialog[open]');
let toastT;
function toast(msg, action, fn) {
  const t = $('toast');
  t.textContent = msg;
  if (action) { const b = document.createElement('button'); b.textContent = action; b.onclick = fn; t.append(b); }
  // 開著的 dialog 會蓋住一般元素，所以把訊息放進最上層的 dialog
  t.hidden = false; seatToast(); clearTimeout(toastT);
  t.onclick = action ? null : () => { t.hidden = true; };
  if (!action) toastT = setTimeout(() => { t.hidden = true; }, 5000);
}
// Android 版的 WebView 不給網頁寫剪貼簿，改由 App 代為複製
async function copyText(s) { if (native?.copy) { if (!native.copy(s)) throw new Error('copy'); } else await navigator.clipboard.writeText(s); }
// iPhone 會裁掉超出 dialog 的部分，所以在 dialog 裡時放在標題列下方
function seatToast() {
  const t = $('toast'), d = topDialog(); if (t.parentElement !== (d || document.body)) (d || document.body).append(t);
  t.style.top = d ? Math.round(d.getBoundingClientRect().top + (d.querySelector('header')?.offsetHeight || 0) + 6) + 'px' : '';
}
const km = m => m < 1000 ? [Math.round(m), 'm'] : [(m / 1000).toFixed(m < 1e5 ? 1 : 0), 'km'];
const mb = b => (b / 1e6).toFixed(0) + ' MB';
function num(id, [v, unit]) {
  const el = $(id); el.textContent = v;
  if (unit) { const s = document.createElement('small'); s.textContent = unit; el.append(s); }
}
const show = id => { document.querySelectorAll('dialog[open]').forEach(d => d.close()); $(id).showModal(); if (!$('toast').hidden) seatToast(); };
document.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => b.closest('dialog').close(); });
document.querySelectorAll('dialog').forEach(d => {
  d.onclick = e => { if (e.target === d) d.close(); };
  d.onclose = () => { if (d.contains($('toast'))) seatToast(); };
});

// 自己畫的確認視窗。有些手機瀏覽器（例如 iPhone 的 Brave）會擋掉內建的 confirm()，按了刪除卻沒反應
function ask(msg, yes, danger, no = '取消') {
  const d = $('dlgAsk'); $('askNo').textContent = no; $('askMsg').textContent = msg; $('askYes').textContent = yes; $('askYes').className = danger ? 'primary red' : 'primary';
  return new Promise(ok => {
    let v = false;
    $('askYes').onclick = () => { v = true; d.close(); };
    d.addEventListener('close', () => ok(v), { once: true });
    d.showModal();
  });
}

/* ---------- 地圖 ---------- */
const protocol = new pmtiles.Protocol({ metadata: true });
maplibregl.addProtocol('pmtiles', protocol.tile);
// 使用者自行匯入的樣式包存在手機裡，用自訂協定提供圖示
maplibregl.addProtocol('ridgepack', async ({ url, type }) => {
  const data = S.pack?.files[url.replace('ridgepack://pack/', '')];
  if (!data) throw new Error('缺少圖示檔');
  return { data: type === 'json' ? JSON.parse(new TextDecoder().decode(data)) : data.slice(0) };
});

async function readArchive(name) {
  const p = new pmtiles.PMTiles(new LocalSource(name));
  const [h, m] = [await p.getHeader(), await p.getMetadata()];
  return { p, h, m };
}

async function loadArchives() {
  for (const kind of ['map', 'dem']) {
    delete S.pm[kind]; delete S.meta[kind];
    const f = S.files[kind];
    if (!f) continue;
    try {
      const { p, m } = await readArchive(f.name);
      protocol.add(p); S.pm[kind] = p; S.meta[kind] = m;
    } catch (e) {
      console.error(e);
      toast(kind === 'map' ? '地圖檔已遺失或損壞，請重新匯入' : '高程檔已遺失或損壞，請重新匯入');
    }
  }
}

async function baseStyle() {
  const n = S.theme;
  if (S.pack?.styles[n]) return structuredClone(S.pack.styles[n]);
  S.styles[n] ??= await (await fetch(`style/${n}.json`)).json();
  return structuredClone(S.styles[n]);
}
const isOn = o => S.layers[o.id] ?? o.enabled;

async function buildStyle() {
  const s = await baseStyle(), md = s.metadata, src = {};
  if (S.pm.map) src.topo = { ...s.sources.topo, url: 'pmtiles://' + S.files.map.name };
  if (S.pm.dem) src.dem = { ...s.sources.dem, url: 'pmtiles://' + S.files.dem.name };
  const cats = new Set(md['taiwan-topo:style-cats']);
  for (const o of md['taiwan-topo:overlays']) if (isOn(o)) o.cats.forEach(c => cats.add(c));
  const vl = S.meta.map?.vector_layers, has = vl && new Set(vl.map(l => l.id));
  // 關閉的圖層直接拿掉，手機要處理的圖層會少很多
  s.layers = s.layers.filter(l => {
    if (l.type === 'background') return true;
    if (!src[l.source]) return false;
    if (l.source === 'topo' && has && !has.has(l['source-layer'])) return false;
    const need = l.metadata?.['taiwan-topo:cats'];
    if (need && l.layout) delete l.layout.visibility;
    return !need || need.every(c => cats.has(c));
  });
  if (!S.pm.map) s.layers.forEach(l => { if (l.type === 'background') l.paint = { 'background-color': '#f3f1e7' }; });
  // 收訊點的電話符號一律顯示：和山頂等符號擠在一起時，移到旁邊而不是消失
  for (const l of s.layers) if (String(l.layout?.['icon-image']).startsWith('s_mobile')) l.layout = {
    'text-field': ['format', ['image', l.layout['icon-image']], {}], 'text-font': ['sans-serif'], 'text-size': 16, 'text-padding': 0, 'text-allow-overlap': true,
    'text-variable-anchor': ['center', 'left', 'right', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right'], 'text-radial-offset': 1, 'symbol-sort-key': l.layout['symbol-sort-key'] };
  delete s.glyphs;   // 文字全部用手機內建字型繪製，不需要連網抓字型
  const dir = n => n === 'paper' ? 'sprite-paper/sprite' : 'sprite/sprite';
  s.sprite = S.pack?.styles[S.theme] ? 'ridgepack://pack/' + dir(S.theme) : new URL('style/' + dir(S.theme), location.href).href;
  Object.assign(src, {
    others: { type: 'geojson', data: othersData() }, active: { type: 'geojson', data: activeData() },
    wpts: { type: 'geojson', data: wptData() }, marks: { type: 'geojson', data: markData() }, plan: { type: 'geojson', data: planData() }, range: { type: 'geojson', data: rangeData() }, rec: { type: 'geojson', data: recData() }, acc: { type: 'geojson', data: accData() }, cursor: { type: 'geojson', data: cursorData() },
  });
  const round = { 'line-join': 'round', 'line-cap': 'round' };
  const w = (a, b) => ['interpolate', ['linear'], ['zoom'], 9, a, 16, b];
  // 軌跡畫在所有線條之上、山名與圖示之下
  const top = s.layers.findLastIndex(l => l.type !== 'symbol') + 1;
  s.layers.splice(top, 0,
    // 螢光黃在淺色地圖上要有深色外框才看得清楚
    { id: 'x-ocase', type: 'line', source: 'others', layout: round, paint: { 'line-color': '#17241f', 'line-width': w(3, 5.5), 'line-opacity': .6 } },
    { id: 'x-others', type: 'line', source: 'others', layout: round, paint: { 'line-color': '#e4ff00', 'line-width': w(1.5, 3) } },
    { id: 'x-range', type: 'line', source: 'range', filter: ['==', '$type', 'LineString'], layout: round, paint: { 'line-color': '#0b62d6', 'line-width': w(12, 19), 'line-opacity': .8 } },
    { id: 'x-case', type: 'line', source: 'active', layout: round, paint: { 'line-color': '#17241f', 'line-width': w(6.5, 11), 'line-opacity': ['match', ['get', 'part'], 'other', .25, 1] } },
    { id: 'x-line', type: 'line', source: 'active', layout: round, paint: { 'line-color': ['match', ['get', 'part'], 'done', '#a3a86a', 'other', '#8f9678', '#e4ff00'], 'line-width': w(4, 7), 'line-opacity': ['match', ['get', 'part'], 'other', .45, 1] } },
    { id: 'x-recc', type: 'line', source: 'rec', layout: round, paint: { 'line-color': '#fff', 'line-width': w(4.5, 7) } },
    { id: 'x-rec', type: 'line', source: 'rec', layout: round, paint: { 'line-color': '#e0261b', 'line-width': w(2.5, 4) } },
    { id: 'x-planc', type: 'line', source: 'plan', filter: ['==', '$type', 'LineString'], layout: round, paint: { 'line-color': '#fff', 'line-width': w(6, 10) } },
    { id: 'x-plan', type: 'line', source: 'plan', filter: ['==', 'kind', 'trail'], layout: round, paint: { 'line-color': '#e8451c', 'line-width': w(3.5, 6) } },
    { id: 'x-planl', type: 'line', source: 'plan', filter: ['==', 'kind', 'line'], layout: { 'line-join': 'round' }, paint: { 'line-color': '#e8451c', 'line-width': w(3, 5), 'line-dasharray': [1.6, 1.2] } });
  s.layers.push(
    { id: 'x-acc', type: 'fill', source: 'acc', paint: { 'fill-color': '#1fd60a', 'fill-opacity': .18 } },
    { id: 'x-wpt', type: 'circle', source: 'wpts', minzoom: 10, paint: { 'circle-radius': 5.5, 'circle-color': '#fff', 'circle-stroke-color': '#17241f', 'circle-stroke-width': 3 } },
    { id: 'x-wptn', type: 'symbol', source: 'wpts', minzoom: 12, layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'], 'text-size': 14, 'text-anchor': 'top', 'text-offset': [0, .7], 'text-optional': true }, paint: { 'text-color': '#17241f', 'text-halo-color': '#fff', 'text-halo-width': 2 } },
    { id: 'x-mark', type: 'circle', source: 'marks', minzoom: 8, paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 6, 13, 12], 'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } },
    { id: 'x-marki', type: 'symbol', source: 'marks', minzoom: 11.5, layout: { 'text-field': ['get', 'ch'], 'text-font': ['sans-serif'], 'text-size': 14, 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'text-color': '#fff' } },
    { id: 'x-markn', type: 'symbol', source: 'marks', minzoom: 12.5, layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'], 'text-size': 14, 'text-anchor': 'top', 'text-offset': [0, 1], 'text-optional': true }, paint: { 'text-color': '#17241f', 'text-halo-color': '#fff', 'text-halo-width': 2 } },
    { id: 'x-planp', type: 'circle', source: 'plan', filter: ['==', '$type', 'Point'], paint: { 'circle-radius': 11, 'circle-color': '#e8451c', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5 } },
    { id: 'x-plann', type: 'symbol', source: 'plan', filter: ['==', '$type', 'Point'], layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'], 'text-size': 13, 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'text-color': '#fff' } },
    { id: 'x-ab', type: 'circle', source: 'range', filter: ['==', '$type', 'Point'], paint: { 'circle-radius': 12, 'circle-color': '#0b62d6', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } },
    { id: 'x-abn', type: 'symbol', source: 'range', filter: ['==', '$type', 'Point'], layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'], 'text-size': 14, 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'text-color': '#fff' } },
    { id: 'x-cur', type: 'circle', source: 'cursor', paint: { 'circle-radius': 7, 'circle-color': '#39ff14', 'circle-stroke-color': '#17241f', 'circle-stroke-width': 2.5 } },
  );
  s.sources = src;
  return s;
}

const line = (segs, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'MultiLineString', coordinates: segs.map(s => s.map(p => [p[0], p[1]])) } });
const othersData = () => FC(S.tracks.filter(t => t.shown && t.id !== S.active && t.segs.length).map(t => line(t.segs)));
const current = () => S.tracks.find(t => t.id === S.active);
function activeData() {
  const r = S.route;
  if (!r) return FC([]);
  // 選了某一天時，其他天的路線另外標成 other，畫得比較淡
  const parts = { other: [], done: [], todo: [] }, [lo, hi] = S.day ? S.range : [-1, Infinity];
  const cut = S.at ? S.at.i : 0;
  let seg = null, kind = null;
  r.pts.forEach((p, i) => {
    const k = r.cum[i] < lo - .5 || r.cum[i] > hi + .5 ? 'other' : i < cut ? 'done' : 'todo';
    if (r.brk[i] || !seg) { seg = [p]; kind = k; parts[k].push(seg); return; }
    if (k !== kind) {
      const edge = k !== 'other' && kind !== 'other' ? S.at.at : Math.abs(r.cum[i] - lo) < Math.abs(r.cum[i] - hi) ? lo : hi;
      const a = atDistance(r, edge), m = [a.lon, a.lat];
      seg.push(m); seg = [m]; kind = k; parts[k].push(seg);
    }
    seg.push(p);
  });
  return FC(['other', 'done', 'todo'].map(k => line(parts[k].filter(s => s.length > 1), { part: k })).filter(f => f.geometry.coordinates.length));
}
const dot = (p, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: [p[0], p[1]] } });
const wptData = () => FC([...S.tracks.filter(t => t.shown || t.id === S.active).flatMap(t => t.wpts.map(w => dot([w.lon, w.lat], { name: w.name }))),
  ...nightSpots().map(x => dot(x.p, { name: `D${x.a}${x.b > x.a ? '–D' + x.b : ''} 過夜 ${x.name}` }))]);
function nightSpots() {
  const out = [];
  if (S.route) days().forEach((d, i) => { const a = atDistance(S.route, d.at), p = [a.lon, a.lat], l = out.at(-1); if (l && dist(l.p, p) < 100) l.b = i + 1; else out.push({ p, a: i + 1, b: i + 1, name: d.name }); });
  return out;
}
const markData = () => FC(S.showMarks ? S.marks.map(m => { const k = kind(m.type); return dot([m.lon, m.lat], { id: m.id, name: m.name, ch: k.ch, color: k.color }); }) : []);
const planData = () => FC(!S.plan ? [] : [...S.plan.legs.map(l => ({ type: 'Feature', properties: { kind: l.straight ? 'line' : 'trail' }, geometry: { type: 'LineString', coordinates: l.pts.map(p => [p[0], p[1]]) } })),
  ...S.plan.via.map((p, i) => dot(p, { name: String(i + 1) }))]);
const accData = () => FC(S.fix && S.fix.acc > 12 ? [{ type: 'Feature', properties: {}, geometry: circle(S.fix.lon, S.fix.lat, S.fix.acc) }] : []);
const cursorData = () => {
  if (S.spot) return FC([{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [S.spot.lon, S.spot.lat] } }]);
  if (S.inspect == null || !S.route) return FC([]);
  const a = atDistance(S.route, S.inspect);
  return FC([{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [a.lon, a.lat] } }]);
};
// 正在記錄的軌跡，依段落分開
function recSegs() {
  const out = [];
  S.recPts.forEach((p, i) => { if (!i || p[4] !== S.recPts[i - 1][4]) out.push([]); out.at(-1).push(p.slice(0, 4)); });
  return out;
}
const recData = () => { const s = recSegs().filter(s => s.length > 1); return FC(s.length ? [line(s)] : []); };
// 選取的兩點與中間路段
const rangeData = () => {
  const r = S.route, ab = S.range || S.pick;
  if (!r || !ab?.length) return FC([]);
  const f = ab.map((d, i) => { const a = atDistance(r, d); return { type: 'Feature', properties: { name: (S.day ? '起終' : 'AB')[i] }, geometry: { type: 'Point', coordinates: [a.lon, a.lat] } }; });
  if (S.range) {
    const [a, b] = S.range, pt = d => { const x = atDistance(r, d); return [x.lon, x.lat]; }, segs = [[pt(a)]];
    r.pts.forEach((p, i) => { if (r.cum[i] <= a || r.cum[i] >= b) return; if (r.brk[i]) segs.push([]); segs.at(-1).push(p); });
    segs.at(-1).push(pt(b));
    f.unshift(line(segs.filter(s => s.length > 1)));
  }
  return FC(f);
};
const setData = (id, d) => S.map?.getSource(id)?.setData(d);
function redrawTracks() { setData('others', othersData()); setData('active', activeData()); setData('wpts', wptData()); setData('cursor', cursorData()); setData('range', rangeData()); }

const HOME = { center: [120.97, 23.7], zoom: 7 }, inMap = (lon, lat) => lon > 117.9 && lon < 122.7 && lat > 21.5 && lat < 26.6;
let me;
async function initMap() {
  let v = await kv.get('view'); if (!v || !inMap(...v.center)) v = HOME;
  S.map = new maplibregl.Map({
    container: 'map', style: await buildStyle(), center: v.center, zoom: v.zoom, maxZoom: 18, minZoom: 6,
    maxPitch: 0, attributionControl: false, pixelRatio: Math.min(devicePixelRatio || 1, 2),   // 3 倍螢幕要畫的像素多一倍以上，肉眼差異很小但很耗電
    localIdeographFontFamily: '"PingFang TC","Noto Sans TC","Noto Sans CJK TC",sans-serif', fadeDuration: 0,
  });
  S.map.touchZoomRotate.enableRotation();
  S.map.addControl(new maplibregl.ScaleControl({ maxWidth: 110 }), 'bottom-left');
  S.map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: '<a href="https://rudymap.tw">魯地圖</a>' }), 'bottom-left');
  // 版權標示先完整顯示幾秒，再收成小圖示，免得擋到地圖和按鈕
  setTimeout(() => document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'), 5000);
  S.map.on('dragstart', () => setFollow(0));
  S.map.on('click', tapMap);
  S.map.on('rotate', drawCompass);
  S.map.on('moveend', () => { const c = S.map.getCenter(); kv.set('view', { center: [c.lng, c.lat], zoom: S.map.getZoom() }).catch(() => {}); });
  S.map.on('error', e => console.error(e.error || e));
  const el = document.createElement('div');
  el.className = 'me';
  el.innerHTML = '<svg viewBox="0 0 44 44"><path id="cone" d="M22 1 31 16H13z" fill="#39ff14" stroke="#17241f" stroke-width="2" stroke-linejoin="round"/><circle cx="22" cy="22" r="12.5" fill="#fff"/><circle cx="22" cy="22" r="10" fill="#39ff14" stroke="#17241f" stroke-width="2.5"/></svg>';
  me = new maplibregl.Marker({ element: el, rotationAlignment: 'map' });
  const pad = S.pad = () => {
    if (S.sizing) return;   // 拉動剖面時先不動地圖，放開再調整
    // 地圖移動中改邊距會打斷動畫，等停下來再改
    if (S.map.isMoving()) return void S.map.once('moveend', pad);
    const h = $('sheet').offsetHeight;
    S.map.setPadding({ top: 60, bottom: h, left: 0, right: 0 });
    document.querySelectorAll('.maplibregl-ctrl-bottom-left').forEach(x => { x.style.bottom = h + 'px'; });
  };
  new ResizeObserver(pad).observe($('sheet')); pad();
}
const restyle = async () => S.map.setStyle(await buildStyle());

/* ---------- 軌跡 ---------- */
async function activate(id, fit) {
  S.active = id; S.at = null; S.inspect = null; S.range = null; S.pick = null; S.spot = null; S.day = null; S.dayPick = false;
  const t = current();
  S.route = t?.segs.length ? buildRoute(t) : null;
  if (t && !t.shown && !t.baiyue && !t.cat) { t.shown = true; await tracks.put(t); }
  await kv.set('active', id);
  syncRoute(); match(); redrawTracks(); render();
  if (fit && t) fitTrack(t);
}
function fitTrack(t) {
  const b = new maplibregl.LngLatBounds();
  t.segs.flat().forEach(p => b.extend([p[0], p[1]]));
  t.wpts.forEach(w => b.extend([w.lon, w.lat]));
  if (!b.isEmpty()) { setFollow(0); S.map.stop(); S.pad(); S.map.fitBounds(b, { padding: { top: 40, bottom: 105, left: 40, right: 40 }, maxZoom: 15, duration: 600 }); }
}

// 從高程檔查海拔；軌跡沒有高度時用來補上
const demCache = new Map();
async function demTile(z, x, y) {
  const k = `${z}/${x}/${y}`;
  if (!demCache.has(k)) {
    demCache.set(k, (async () => {
      const t = await S.pm.dem.getZxy(z, x, y);
      if (!t) return null;
      const im = await createImageBitmap(new Blob([t.data]), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(im, 0, 0);
      return g.getImageData(0, 0, c.width, c.height);
    })());
    if (demCache.size > 24) demCache.delete(demCache.keys().next().value);
  }
  return demCache.get(k);
}
async function demEle(lon, lat) {
  const z = (await S.pm.dem.getHeader()).maxZoom, n = 2 ** z, r = lat * Math.PI / 180;
  const X = (lon + 180) / 360 * n, Y = (1 - Math.asinh(Math.tan(r)) / Math.PI) / 2 * n;
  const im = await demTile(z, Math.floor(X), Math.floor(Y));
  if (!im) return null;
  // 雙線性內插，避免剖面出現階梯
  const fx = Math.min(im.width - 1.001, Math.max(0, (X % 1) * im.width - .5)), fy = Math.min(im.height - 1.001, Math.max(0, (Y % 1) * im.height - .5));
  const x = Math.floor(fx), y = Math.floor(fy), a = fx - x, b = fy - y;
  const h = (i, j) => { const o = (j * im.width + i) * 4, d = im.data; return d[o] * 256 + d[o + 1] + d[o + 2] / 256 - 32768; };
  return (h(x, y) * (1 - a) + h(x + 1, y) * a) * (1 - b) + (h(x, y + 1) * (1 - a) + h(x + 1, y + 1) * a) * b;
}
async function fillEle(t) {
  if (!S.pm.dem || !t.segs.length || t.segs.flat().some(p => p[2] != null)) return false;
  for (const s of t.segs) for (const p of s) p[2] = await demEle(p[0], p[1]);
  if (!t.segs.flat().some(p => p[2] != null)) return false;
  t.demEle = true;
  return true;
}

function trackInfo(t) {
  if (!t.segs.length) return `${t.wpts.length} 個航點`;
  const r = buildRoute(t), [d, u] = km(r.length);
  return (t.combo ? `多路線行程，${(t.days?.length || 0) + 1} 天，` : '') + `${d} ${u}` + (r.max == null ? '，沒有高度資料' : `，爬升 ${Math.round(r.up.at(-1))} m，下降 ${Math.round(r.down.at(-1))} m${t.demEle ? '（高度取自高程檔）' : ''}`);
}
function trackRow(t, info) {
  const on = t.id === S.active, d = document.createElement('div'); d.className = 'trk' + (on ? ' on' : '');
  const btn = (label, fn, cls) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; if (cls) b.className = cls; return b; };
  const main = document.createElement('button'), n = document.createElement('strong');
  n.textContent = t.name; main.append(n);
  for (const s of info) { const i = document.createElement('small'); i.textContent = s; main.append(i); }
  main.setAttribute('aria-pressed', on);
  main.onclick = () => { $('dlgTracks').close(); activate(t.id, true); };
  const acts = document.createElement('div'); acts.className = 'acts';
  if (on) {
    acts.append(btn('停止導航', async () => { await activate(null); renderTracks(); }));
    if (t.segs.length) acts.append(
      btn('反轉方向', async () => { flipExtras(t); Object.assign(t, reverseTrack(t)); localStorage.removeItem('progress'); await tracks.put(t); await activate(t.id); renderTracks(); toast('已反轉起點與終點'); }),
      btn('重設進度', () => { localStorage.removeItem('progress'); S.at = null; match(); redrawTracks(); render(); $('dlgTracks').close(); toast('已從起點重新計算進度'); }));
  } else acts.append(btn(t.shown ? '隱藏' : '疊加', async () => { t.shown = !t.shown; await tracks.put(t); redrawTracks(); renderTracks(); }));
  if (!t.baiyue && !on) acts.append(btn(t.cat === 'b2' ? '移到我的軌跡' : '移到百岳2', async () => {
    t.cat = t.cat === 'b2' ? null : 'b2'; if (t.cat) t.peaks ??= peaksOn(t); await tracks.put(t); renderTracks();
  }));
  if (!t.baiyue) acts.append(btn('改名', async () => {
    const name = await askName('改名', t.name); if (!name || name === t.name) return;
    t.name = name; await tracks.put(t); renderTracks(); render();
  }));
  if (t.plan) acts.append(btn('編輯路線', () => startPlan(t)));
  if (!t.baiyue && t.segs.length) acts.append(btn('匯出 GPX', () => exportGPX(t)));
  if (!t.baiyue) acts.append(btn('刪除', async () => {
    if (!await ask(`刪除「${t.name}」？刪除後無法復原。`, '刪除', true)) return;
    await tracks.del(t.id); S.tracks = S.tracks.filter(x => x !== t);
    if (on) await activate(null); else redrawTracks();
    renderTracks();
  }, 'danger'));
  d.append(main, acts);
  return d;
}
// 這條軌跡 100 公尺內經過哪些百岳
function peaksOn(t) {
  if (!baiyue) return null;
  const pts = t.segs.flat();
  return baiyue.peaks.flatMap(([, , lon, lat], i) => pts.some(p => Math.abs(p[1] - lat) < .001 && Math.abs(p[0] - lon) < .001 && dist(p, [lon, lat]) < 100) ? [i + 1] : []);
}
const tabOf = t => t?.baiyue ? 'b1' : t?.cat === 'b2' ? 'b2' : t ? 'mine' : null;
function showTab(k) {
  S.tab = k;
  for (const b of document.querySelectorAll('#tabs button')) { b.className = b.dataset.t === k ? 'on' : ''; b.setAttribute('aria-selected', b.dataset.t === k); }
  for (const x of ['mine', 'b1', 'b2', 'mk']) $('tab-' + x).hidden = x !== k;
}
document.querySelectorAll('#tabs button').forEach(b => { b.onclick = () => showTab(b.dataset.t); });
function renderB2() {
  const list = S.tracks.filter(t => t.cat === 'b2'), names = p => (p || []).map(n => baiyue.peaks[n - 1][0]);
  $('b2List').replaceChildren(...list.map(t => trackRow(t, [trackInfo(t), t.peaks?.length ? '百岳：' + names(t.peaks).join('、') : '沒有經過百岳山頂'])));
  const got = new Set(list.flatMap(t => t.peaks || []));
  $('b2Count').textContent = list.length ? `${list.length} 條軌跡，涵蓋 ${got.size} 座百岳` : '';
  $('b2Miss').hidden = !baiyue || !list.length || got.size === 100;
  if (baiyue) $('b2MissText').textContent = baiyue.peaks.filter((_, i) => !got.has(i + 1)).map(p => p[0]).join('、');
}
function renderTracks() {
  $('bkBox').hidden = !!native && !native.saveChunk; renderBackup();
  const mine = S.tracks.filter(t => !t.baiyue && t.cat !== 'b2'), box = $('trackList');
  box.replaceChildren(...mine.map(t => trackRow(t, [trackInfo(t)])));
  if (!mine.length) box.innerHTML = '<p class="hint">還沒有自己的軌跡。可以匯入從健行筆記、Hikingbook 下載的 GPX。</p>';
  renderRoutes(); renderB2(); renderMarks();
}

/* ---------- 內建百岳路線 ---------- */
// 第一次開啟時把全部路線存進手機資料庫；資料更新時才重寫
let baiyue = null;
async function installRoutes() {
  baiyue = await (await fetch('routes.json')).json();
  const key = baiyue.date + '/1', have = new Map(S.tracks.filter(t => t.baiyue).map(t => [t.baiyue, t]));
  if (await kv.get('routes') === key && baiyue.routes.every(r => have.has(r.n))) return;
  for (const r of baiyue.routes) {
    const old = have.get(r.n);
    const t = { id: old?.id || crypto.randomUUID(), name: r.n, baiyue: r.n, demEle: true, segs: [routePoints(baiyue, r)], wpts: [], shown: false, added: 0, ...(old?.days && { days: old.days }), ...(old?.trips && { trips: old.trips }) };
    await tracks.put(t);
    if (old) Object.assign(old, t); else S.tracks.push(t);
  }
  await kv.set('routes', key);
  if (current()?.baiyue) S.route = buildRoute(current());
}
function renderRoutes() {
  const box = $('routeList'), q = $('q').value.trim().replace(/台/g, '臺'), hit = s => s.replace(/台/g, '臺').includes(q);
  box.textContent = '';
  if (!baiyue) { box.textContent = '路線資料讀取失敗，請連網後重新開啟'; return; }
  let group = '';
  for (const r of baiyue.routes) {
    const t = S.tracks.find(t => t.baiyue === r.n), names = r.peaks.map(n => baiyue.peaks[n - 1][0]);
    if (!t || (q && !hit(r.n) && !names.some(hit))) continue;
    if (r.g !== group) { const h = document.createElement('h3'); h.textContent = group = r.g; box.append(h); }
    box.append(trackRow(t, [`${r.km} km` + (r.hard >= .5 ? `，其中約 ${r.hard} km 路跡不明或標示封閉` : '') + (r.rough >= .5 ? `，約 ${r.rough} km 線條粗略，位置可能有誤差` : '') + (r.note ? `。${r.note}` : ''),
      '百岳：' + names.join('、')]));
  }
  $('baiyueCount').textContent = `${S.tracks.filter(t => t.baiyue).length} 條路線已存在手機裡，離線可用。點選後地圖會移到那條路線。`;
  if (!box.children.length) box.innerHTML = '<p class="hint">找不到符合的路線。試試山名，例如「玉山」。</p>';
}
$('q').oninput = renderRoutes;

/* ---------- 匯入 ---------- */
document.querySelectorAll('[data-import]').forEach(b => { b.onclick = () => { S.importTo = b.dataset.import || null; $('file').click(); }; });
$('file').onchange = async e => { const fs = [...e.target.files]; e.target.value = ''; await importFiles(fs); };
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); importFiles([...e.dataTransfer.files]); });

async function importFiles(files) {
  let last = null, first = true;
  const before = S.tracks.length;
  for (const f of files) {
    try {
      const head = new Uint8Array(await f.slice(0, 32).arrayBuffer()), sig = String.fromCharCode(...head);
      if (sig.startsWith('PMTiles')) await importBig(f, f.name);
      else if (sig.startsWith('mapsforge')) throw new Error('這是 .map 格式，網頁讀不了。請改下載 PMTiles 版的魯地圖');
      else if (sig.startsWith('PK')) last = await importZip(f) ?? last;
      else last = await importGPX(await f.text(), f.name) ?? last;
    } catch (e) { console.error(e); if (first) { toast(`${f.name}：${e.message}`); first = false; } }
  }
  if (last) { $('dlgTracks').close(); $('dlgOffline').close(); await activate(last, true); }
  const added = S.tracks.length - before;
  if (S.importTo && last) toast(added ? `已加入 ${added} 條軌跡到百岳2` : '這些軌跡已經匯入過了');
  S.importTo = null;
}
async function importGPX(text, file) {
  if (!/<gpx[\s>]/i.test(text.slice(0, 5000))) throw new Error('不支援這種檔案。可以匯入 GPX、PMTiles 或魯地圖樣式 zip');
  let id, lost = false, got = 0;
  const list = parseGPX(text, file.replace(/\.gpx$/i, ''));
  // 由稜線匯出、只有標記的檔案，直接放回標記清單
  if (/<gpx[^>]*creator="Ridge"/.test(text.slice(0, 1000)) && list.length === 1 && !list[0].segs.length) return importMarks(list[0].wpts);
  for (const { ridge, ...t } of list) {
    const plan = ridge && readPlan(ridge, t); if (ridge && !plan) lost = true;
    const n = t.segs.flat().length;
    const same = S.importTo && S.tracks.find(x => x.cat === S.importTo && x.name === t.name && x.segs.flat().length === n);
    if (same) {
      id ??= same.id;
      if (plan && !same.days?.length && !same.trips?.length) { Object.assign(same, plan); await tracks.put(same); got = (plan.days?.length || 0) + 1; }
      continue;
    }
    // 百岳2 可能一次匯入很多條，預設不全部疊在地圖上
    const rec = { ...t, id: crypto.randomUUID(), shown: !S.importTo, added: Date.now(), cat: S.importTo, ...plan };
    if (plan?.days?.length) got = plan.days.length + 1;
    if (S.importTo) rec.peaks = peaksOn(rec);
    await fillEle(rec); await tracks.put(rec); S.tracks.unshift(rec); id ??= rec.id;
  }
  navigator.storage?.persist?.();
  if (lost) setTimeout(() => toast('路線已匯入，但檔案裡的分天行程和路線對不起來，沒有一起匯入'), 300);
  else if (got) setTimeout(() => toast(`已匯入，包含 ${got} 天的分天行程`), 300);
  return id;
}
async function importZip(f) {
  if (f.size > 300e6) throw new Error('壓縮檔太大。地圖請直接匯入 .pmtiles 檔');
  const z = fflate.unzipSync(new Uint8Array(await f.arrayBuffer())), names = Object.keys(z), txt = n => new TextDecoder().decode(z[n]);
  if (z['ridge-backup.json']) return restore(z);
  const at = names.find(n => /(^|\/)style\.json$/.test(n));
  if (at) {
    const root = at.slice(0, -10), pack = { styles: {}, files: {} };
    for (const n of ['style', 'paper']) if (z[root + n + '.json']) pack.styles[n] = JSON.parse(txt(root + n + '.json'));
    if (!pack.styles.style.sources?.topo || !pack.styles.style.metadata?.['taiwan-topo:overlays']) throw new Error('這不是魯地圖的 PMTiles 樣式包');
    for (const n of names) if (n.startsWith(root + 'sprite')) pack.files[n.slice(root.length)] = z[n].slice().buffer;
    if (!pack.files['sprite/sprite.json']) throw new Error('樣式包裡缺少圖示');
    await kv.set('pack', pack); S.pack = pack; await restyle(); renderLayers(); await renderChecks(); toast('已更新圖例樣式');
    return;
  }
  const gpx = names.filter(n => /\.gpx$/i.test(n) && !n.startsWith('__MACOSX'));
  if (!gpx.length) throw new Error('壓縮檔裡沒有可用的 GPX');
  let id;
  for (const n of gpx) id = await importGPX(txt(n), n.split('/').pop());
  return id;
}

let busy = false;
async function importBig(source, label) {
  if (busy) throw new Error('還有檔案在處理中，請稍候');
  busy = true;
  const name = `big-${Date.now()}.pmtiles`, verb = typeof source === 'string' ? '下載' : '匯入';
  if (!$('dlgOffline').open) show('dlgOffline');
  $('job').hidden = false; $('jobButtons').hidden = true; $('jobBar').value = 0; $('jobText').textContent = `準備${verb}…`;
  let lock; try { lock = await navigator.wakeLock?.request('screen'); } catch {}
  try {
    navigator.storage.persist?.();
    const size = await saveBig(source, name, (d, t) => {
      $('jobText').textContent = `${verb} ${label}：${mb(d)}${t ? ' / ' + mb(t) : ''}。請保持畫面開啟`;
      if (t) $('jobBar').value = d / t; else $('jobBar').removeAttribute('value');
    });
    let a;
    try { a = await readArchive(name); } catch { throw new Error('檔案不完整或不是 PMTiles，請重新下載'); }
    // PMTiles 檔頭記錄資料的結尾位置，用來抓出下載到一半的檔案
    if (size < a.h.tileDataOffset + (a.h.tileDataLength || 0)) throw new Error('檔案不完整，請重新下載');
    const kind = a.h.tileType === 1 ? 'map' : 'dem';
    if (kind === 'map') {
      const ids = (a.m.vector_layers || []).map(l => l.id);
      if (!ids.includes('contour') || !ids.includes('ele_point')) throw new Error('這不是魯地圖的 PMTiles 檔');
      const need = (await baseStyle()).metadata['taiwan-topo:schema'], got = a.m['taiwan-topo:schema'];
      if (need != null && got != null && +need !== +got) setTimeout(() => toast('地圖格式比較新，部分圖例可能不正確。請匯入新版圖例樣式'), 800);
    }
    const old = S.files[kind];
    S.files = { ...S.files, [kind]: { name, size, version: a.m.version || '', added: Date.now() } };
    await kv.set('files', S.files);
    await loadArchives(); demCache.clear();
    if (kind === 'dem') {
      for (const t of S.tracks) if (await fillEle(t)) await tracks.put(t);
      if (S.active) await activate(S.active);
    }
    await restyle();
    if (old) setTimeout(() => removeBig(old.name), 2000);
    toast(kind === 'map' ? '魯地圖已存進手機' : '高程檔已存進手機');
  } catch (e) { await removeBig(name); throw e; } finally {
    busy = false; lock?.release().catch(() => {});
    $('job').hidden = true; $('jobButtons').hidden = false; await renderChecks();
  }
}
$('jobCancel').onclick = cancelSave;
const dl = (f, l) => importBig(RUDY + f, l).catch(e => toast(e.message));
$('dlMap').onclick = () => dl('MOI_OSM_Taiwan_TOPO_Rudy.pmtiles', '魯地圖');
$('dlDem').onclick = () => dl('taiwan_dem.pmtiles', '高程檔');
$('wipe').onclick = async () => {
  if (busy || !await ask('刪除手機裡的地圖與高程檔？軌跡會保留。', '刪除', true)) return;
  const old = Object.values(S.files); S.files = {}; await kv.set('files', {}); await loadArchives(); await restyle();
  for (const f of old) await removeBig(f.name);
  renderChecks();
};

async function renderChecks() {
  const sw = !!native || !!(await navigator.serviceWorker?.getRegistration())?.active;
  const kept = await navigator.storage?.persisted?.().catch(() => false);
  const rows = [
    [sw ? 'ok' : '', '程式可離線開啟', sw ? '' : '需要用 HTTPS 網址開啟一次，並等候幾秒'],
    [S.pm.map ? 'ok' : '', '魯地圖與等高線', S.pm.map ? `${mb(S.files.map.size)}${S.files.map.version ? '，版本 ' + S.files.map.version : ''}` : '尚未匯入'],
    [S.pm.dem ? 'ok' : 'opt', '高程檔（選用）', S.pm.dem ? mb(S.files.dem.size) : '用於地形陰影，以及補上軌跡缺少的高度'],
    [baiyue ? 'ok' : '', '百岳路線', baiyue ? `${S.tracks.filter(t => t.baiyue).length} 條，涵蓋 100 座百岳` : '尚未存入，請連網後重新開啟'],
    [kept ? 'ok' : 'opt', '長期保存', kept ? '系統不會自動清除' : '手機空間不足時，資料可能被系統清除。出發前請再檢查一次'],
  ];
  $('checks').innerHTML = '';
  for (const [c, t, s] of rows) {
    const li = document.createElement('li'); li.className = c;
    const d = document.createElement('div'), m = document.createElement('small'); d.textContent = t; m.textContent = s; d.append(m); li.append(d); $('checks').append(li);
  }
  S.ready = sw && !!S.pm.map;
  $('dot').className = S.ready ? 'ok' : '';
  $('wipe').hidden = !Object.keys(S.files).length;
  $('dlMap').textContent = S.pm.map ? '更新魯地圖（約 331 MB）' : '下載魯地圖（約 331 MB）';
  $('dlDem').textContent = S.pm.dem ? '更新高程檔（約 56 MB）' : '下載高程檔（約 56 MB）';
  $('iosWarn').hidden = !(ios && !installed);
  render();
}

/* ---------- 圖層 ---------- */
async function renderLayers() {
  document.querySelectorAll('#theme button').forEach(b => {
    b.className = b.dataset.v === S.theme ? 'on' : '';
    b.onclick = async () => { S.theme = b.dataset.v; S.layers = {}; await kv.set('theme', S.theme); await kv.set('layers', {}); await restyle(); renderLayers(); };
  });
  const box = $('overlays'); box.textContent = '';
  for (const o of (await baseStyle()).metadata['taiwan-topo:overlays']) {
    const l = document.createElement('label'), i = document.createElement('input');
    i.type = 'checkbox'; i.checked = isOn(o);
    i.onchange = async () => { S.layers[o.id] = i.checked; await kv.set('layers', S.layers); await restyle(); };
    l.append(o.name.zh, i); box.append(l);
  }
}

/* ---------- 定位與導航 ---------- */
function startGPS() {
  if (native) { S.watch = 1; native.startLocation(); return; }
  if (!navigator.geolocation) return toast('這支手機不支援定位');
  if (S.watch != null) navigator.geolocation.clearWatch(S.watch);
  S.watch = navigator.geolocation.watchPosition(p => {
    const c = p.coords;
    S.fix = { lon: c.longitude, lat: c.latitude, acc: c.accuracy, ele: c.altitude, eleAcc: c.altitudeAccuracy, time: Date.now(), course: c.speed > .8 ? c.heading : null };
    S.gpsErr = '';
    web?.offer(S.fix); match(); draw(); if (!asleep()) render();
  }, e => {
    S.gpsErr = e.code === 1 ? '定位權限被拒絕。請到「設定 → 隱私權與安全性 → 定位服務」允許 Safari 網站' : e.code === 3 ? '還在搜尋衛星，請到開闊處稍候' : '目前無法定位';
    if (e.code === 1) { navigator.geolocation.clearWatch(S.watch); S.watch = null; setFollow(0); }
    render();
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 30000 });
}
function match() {
  if (!S.route || !S.fix) { S.at = null; return; }
  // 離路線太遠時（例如還在家裡）不計算進度
  const one = S.day && current()?.combo, [lo, hi] = one ? S.range : [-1, Infinity];
  let last = S.at?.at ?? lastProgress(); if (one && last != null && (last < lo || last > hi)) last = null;
  const a = locate(S.route, [S.fix.lon, S.fix.lat], last, lo, hi);
  S.far = a?.off ?? null;
  S.at = a && a.off < 2000 ? a : null;
  backToLive();
  if (S.at && S.at.off < OFF_ROUTE) try { localStorage.progress = JSON.stringify([S.active, S.at.at, Date.now()]); } catch {}
}
// App 被系統關掉再打開時，接續原本的進度（去回同路才不會算錯）
function lastProgress() {
  try { const [id, at, t] = JSON.parse(localStorage.progress); return id === S.active && Date.now() - t < 432e5 ? at : null; } catch { return null; }
}
// 省電：地圖每重畫一次都要動用 GPU，所以只在看得出差別時才更新
const asleep = () => document.hidden || !$('dark').hidden;
const shown = { p: null, acc: 0, i: -1, key: '' };
function draw(force) {
  if (!S.fix || !S.map || asleep()) return;
  const p = [S.fix.lon, S.fix.lat], px = Math.cos(p[1] * Math.PI / 180) * 40075016 / 512 / 2 ** S.map.getZoom();   // 一像素幾公尺
  if (!me._on) { me.setLngLat(p); me.addTo(S.map); me._on = true; force = true; }
  const moved = shown.p ? dist(shown.p, p) / px : Infinity;
  if (force || moved > 2 || Math.abs(S.fix.acc - shown.acc) > shown.acc * .3) {
    me.setLngLat(p); setData('acc', accData()); shown.p = p; shown.acc = S.fix.acc;
  }
  const key = `${S.active}/${S.day}`, i = S.at?.i ?? 0;
  if (force || shown.i !== i || shown.key !== key) { setData('active', activeData()); shown.i = i; shown.key = key; }
  turn();
  if (S.follow && !inMap(...p)) {
    // 圖資只有台灣。移到國外只會看到空白，所以留在原地並說明
    setFollow(0); toast('目前位置在台灣以外，這份地圖只有台灣，所以不移動地圖。使用 Android 模擬器時，請先把模擬位置設在台灣');
    const c = S.map.getCenter(); if (!inMap(c.lng, c.lat)) S.map.jumpTo(HOME);
  }
  if (!S.follow) return;
  // 跟隨時不必每秒移動地圖，離中央超過 30 像素再移一次
  const c = S.map.getCenter(), off = dist([c.lng, c.lat], p) / px, near = S.map.getZoom() >= 14;
  if (force || !near || off > 300) S.map.easeTo({ center: p, zoom: Math.max(S.map.getZoom(), 14), bearing: S.follow === 2 && facing() != null ? facing() : S.map.getBearing(), duration: 500 });
  else if (off > 30 && !S.map.isMoving()) S.map.jumpTo({ center: p });
}
// 從黑畫面或背景回來時，一次補上所有更新
function wake() { if (asleep()) return; if (S.map) { setData('rec', recData()); draw(true); drawCompass(); } render(); }
function stopGPS() {
  if (native) native.stopLocation(); else navigator.geolocation.clearWatch(S.watch);
  S.watch = null; S.fix = null; S.at = null; S.far = null; S.heading = null; shown.p = null; kv.set('gps', false);
  if (onTurn) { removeEventListener('deviceorientationabsolute', onTurn); removeEventListener('deviceorientation', onTurn); onTurn = null; compass = ''; }
  me.remove(); me._on = false; setFollow(0); setData('acc', accData()); setData('active', activeData()); drawCompass(); $('coordRow').hidden = true; render();
}
$('gpsOff').onclick = () => { stopGPS(); toast('已停止定位，比較省電。要用時再按右下角箭頭'); };
function turn() {
  const h = facing();
  me.getElement().querySelector('#cone').style.display = h == null ? 'none' : '';
  if (h != null) me.setRotation(h);
}
function setFollow(n) {
  S.follow = n;
  $('btnLocate').className = n === 2 ? 'on turn' : n ? 'on' : '';
  if (n === 1 && S.map?.getBearing()) S.map.easeTo({ bearing: 0, duration: 300 });
}
let onTurn = null, dialAt = null, turnAt = null;
let compass = '', lastTurn = 0, lastDial = 0;   // compass：'' 還沒問、ask、on、denied、none
async function startCompass() {
  if (native || compass === 'ask' || compass === 'on') return;
  const D = window.DeviceOrientationEvent;
  if (!D) { compass = 'none'; return; }
  compass = 'ask';
  try { if (D.requestPermission && await D.requestPermission() !== 'granted') { compass = 'denied'; return; } } catch { compass = 'denied'; return; }
  compass = 'on';
  // 各家瀏覽器把羅盤放在不同事件裡，兩種都聽
  const on = e => {
    const w = e.webkitCompassHeading, h = w != null && w >= 0 ? w : e.absolute && e.alpha != null ? 360 - e.alpha : null;
    if (h != null) onHeading((h + DECLINATION + (screen.orientation?.angle || 0) + 360) % 360);
  };
  onTurn = on; addEventListener('deviceorientationabsolute', on); addEventListener('deviceorientation', on);
}
// 地圖要轉向哪裡：有羅盤用羅盤，沒有就用走路的方向
const facing = () => S.heading ?? S.fix?.course ?? null;
function compassHelp(asked) {
  if ((S.follow !== 2 && !asked) || S.heading != null) return;
  const why = compass === 'denied' ? '沒有取得「動作與方向」權限' : '這個瀏覽器沒有提供羅盤';
  toast(ios && !installed ? `${why}。請改用 Safari 加到主畫面，再從主畫面打開。地圖會改用走路的方向轉動`
    : compass === 'denied' ? `${why}。請把 App 完全關掉再打開，按定位後選「允許」。地圖會改用走路的方向轉動` : `${why}。地圖會改用走路的方向轉動`);
}
// 地圖右上的羅盤：紅色 N 永遠指向北方，綠色箭頭是手機面對的方向
const DIRS = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];
function drawCompass() {
  const b = S.map?.getBearing() ?? 0, h = S.heading;
  $('dial').style.transform = `rotate(${-b}deg)`;
  $('needle').style.display = h == null ? 'none' : ''; if (h != null) $('needle').style.transform = `rotate(${h - b}deg)`;
  const t = h == null ? '' : `${DIRS[Math.round(h / 45) % 8]} ${Math.round(h) % 360}°`;
  if ($('bearingText').textContent !== t) $('bearingText').textContent = t;
}
$('compass').onclick = () => {
  startCompass();
  if (native && S.watch == null) startGPS();   // Android 的方向感應器跟著定位一起啟動
  if (S.follow === 2) setFollow(1); else S.map?.easeTo({ bearing: 0, duration: 300 });
  if (!native && S.heading == null) setTimeout(() => compassHelp(true), 1200);
};
const swing = (a, b) => a == null ? 360 : Math.abs((a - b + 540) % 360 - 180);
function onHeading(h) {
  S.heading = h; if (asleep()) return;
  const now = performance.now();
  if (now - lastDial > 200 && swing(dialAt, h) >= 2) { lastDial = now; dialAt = h; drawCompass(); }
  if (!S.fix || now - lastTurn < 200 || swing(turnAt, h) < 3) return;
  lastTurn = now; turnAt = h; turn();
  if (S.follow === 2 && !S.map.isEasing() && swing((S.map.getBearing() + 360) % 360, h) >= 4) S.map.easeTo({ bearing: h, duration: 150, easing: x => x });
}
$('btnLocate').onclick = async () => {
  startCompass();                       // iOS 規定要在點擊當下要求羅盤權限
  if (S.watch == null) startGPS();
  if (S.inspect != null) letGo();
  setFollow(S.follow === 0 ? 1 : S.follow === 1 ? 2 : 1);
  if (S.follow === 2 && S.heading == null) setTimeout(compassHelp, 1200);   // 給羅盤一點時間回報
  kv.set('gps', true); draw(true); render();
};
// 切回畫面時 iOS 常會停掉定位，所以重新啟動
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (S.watch != null) startGPS();
  if (awake) lockScreen();
  wake();
});

let awake = false, lockObj = null;
async function lockScreen() {
  if (native) { native.keepOn(true); return true; }
  try { lockObj = await navigator.wakeLock.request('screen'); return true; } catch { return false; }
}
$('btnAwake').onclick = async () => {
  if (awake) { awake = false; native?.keepOn(false); lockObj?.release(); lockObj = null; if (!native && S.rec?.state === 'on') toast('螢幕會照常關閉。關閉後會停止記錄軌跡'); else toast('螢幕會照常自動關閉'); }
  else if ((native || navigator.wakeLock) && await lockScreen()) { awake = true; toast('螢幕不會自動關閉，亮度不變'); }
  else toast('無法保持螢幕開啟。iPhone 需要 iOS 18.4 以上，並關閉低耗電模式');
  $('btnAwake').setAttribute('aria-pressed', awake);
};

/* ---------- 匯出 GPX ---------- */
const xml = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
const wpt = w => `<wpt lat="${w.lat}" lon="${w.lon}">${w.ele == null ? '' : `<ele>${Math.round(w.ele * 10) / 10}</ele>`}${w.time ? `<time>${new Date(w.time).toISOString()}</time>` : ''}<name>${xml(w.name)}</name>${w.note ? `<desc>${xml(w.note)}</desc>` : ''}${w.type ? `<type>${xml(w.type)}</type>` : ''}</wpt>\n`;
// 分天行程、已儲存的走法、規劃點都跟著匯出，匯入時才能還原
const PLAN = ['days', 'trips', 'combo', 'sides', 'bases', 'joined', 'keepDetour', 'plan', 'demEle'];
function planXML(t) {
  if (!t.days?.length && !t.trips?.length && !t.combo && !t.plan) return '';
  const d = { v: 1, len: buildRoute(t).length }; for (const k of PLAN) if (t[k] != null) d[k] = t[k];
  return `<extensions><ridge:plan xmlns:ridge="${RIDGE}">${xml(JSON.stringify(d))}</ridge:plan></extensions>\n`;
}
// 讀回匯出的行程。內容不完整，或路線被別的程式改過、對不起來，就回傳 null
function readPlan(text, t) {
  let d; try { d = JSON.parse(text); } catch { return null; }
  const num = Number.isFinite, arr = Array.isArray, str = x => typeof x === 'string', pts = l => arr(l) && l.length > 0 && l.every(p => arr(p) && num(p[0]) && num(p[1]));
  const okDays = l => arr(l) && l.every(x => x && num(x.at) && str(x.name)), okSides = (l = []) => arr(l) && l.every(s => s && num(s.from) && num(s.to) && str(s.name) && (s.pts == null || pts(s.pts))), okBases = (l = []) => arr(l) && l.every(s => s && num(s.from) && num(s.to) && pts(s.pts));
  const okTrip = x => x && str(x.id) && str(x.name) && okDays(x.days) && (!x.full || (arr(x.full.segs) && x.full.segs.every(pts) && num(x.full.len) && okSides(x.full.sides) && okBases(x.full.bases)));
  if (d?.v !== 1 || !(Math.abs(d.len - buildRoute(t).length) < 5) || !okDays(d.days ?? []) || !okSides(d.sides) || !okBases(d.bases) || !(d.trips == null || (arr(d.trips) && d.trips.every(okTrip)))) return null;
  if (d.plan && !(pts(d.plan.via) && arr(d.plan.legs) && d.plan.legs.every(l => l && pts(l.pts)))) delete d.plan;
  const out = {}; for (const k of PLAN) if (d[k] != null) out[k] = d[k]; return out;
}
function toGPX(t) {
  const pt = p => `<trkpt lat="${p[1]}" lon="${p[0]}">${p[2] == null ? '' : `<ele>${p[2]}</ele>`}${p[3] ? `<time>${new Date(p[3]).toISOString()}</time>` : ''}</trkpt>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Ridge" xmlns="http://www.topografix.com/GPX/1/1">\n` +
    [...t.wpts, ...marksBy(t)].map(wpt).join('') +
    (!t.segs.length ? '</gpx>\n' : `<trk><name>${xml(t.name)}</name>\n${planXML(t)}${t.segs.map(s => `<trkseg>\n${s.map(pt).join('\n')}\n</trkseg>`).join('\n')}\n</trk></gpx>\n`);
}
async function exportGPX(t) {
  const name = t.name.replace(/[\\/:*?"<>|\s]+/g, '_') + '.gpx', text = toGPX(t);
  if (native) return native.saveFile(name, text);
  const f = new File([text], name, { type: 'application/gpx+xml' });
  if (ios && navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f] }); } catch {} return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 9000);
}

/* ---------- 記錄軌跡（Android 另有背景記錄與偏離警示） ---------- */
const web = native ? null : new WebRecorder(() => setTimeout(() => S.booted && pullRec())), REC = native || web;
let myLock = false;   // 螢幕是為了記錄才保持開啟的，結束時要還原
async function recScreen(on) {
  if (native) return;
  if (!on) { if (myLock && awake) { awake = false; lockObj?.release(); lockObj = null; $('btnAwake').setAttribute('aria-pressed', false); } myLock = false; return; }
  if (awake || !S.recLock) return;
  if (navigator.wakeLock && await lockScreen()) { awake = myLock = true; $('btnAwake').setAttribute('aria-pressed', true); }
  else toast('這個瀏覽器無法保持螢幕開啟。請到手機設定把自動鎖定調到最長，否則螢幕關閉後會停止記錄');
}
// 黑畫面：螢幕沒有關，所以記錄不會中斷，但不刺眼，OLED 螢幕也比較省電
function renderDark() {
  if ($('dark').hidden) return;
  const r = S.rec; if (r?.state !== 'on') { $('dark').hidden = true; return wake(); }
  const bad = $('status').classList.contains('bad'); $('dark').className = bad ? 'bad' : '';
  $('darkText').textContent = `${clock(r.elapsed / 3.6e6)}　${km(r.dist).join(' ')}` + (bad ? `　${$('status').textContent}` : '');
}
$('recDark').onclick = () => { $('dlgRec').close(); $('dark').hidden = false; renderDark(); };
$('dark').onclick = () => { $('dark').hidden = true; wake(); };
$('recLock').onchange = e => { S.recLock = e.target.checked; kv.set('recLock', S.recLock); if (S.rec?.state === 'on') recScreen(S.recLock); renderRec(); };
if (web) {
  web.onfail = () => toast('軌跡點沒有存成功，手機儲存空間可能不足');
  let left = 0;
  document.addEventListener('visibilitychange', () => {
    if (S.rec?.state !== 'on') return;
    if (document.visibilityState === 'hidden') { left = Date.now(); return; }
    const m = Math.round((Date.now() - left) / 60000);
    if (left && m >= 1) toast(`剛才離開畫面 ${m} 分鐘，這段時間可能沒有記錄到`);
  });
  // 定位偶爾會無聲停住，記錄中超過一分鐘沒有新位置就重新啟動
  setInterval(() => { if (S.rec?.state === 'on' && document.visibilityState === 'visible' && Date.now() - (S.fix?.time || 0) > 60000) startGPS(); }, 60000);
}
// 把選取的軌跡交給背景服務，螢幕關閉時由它比對
// 多路線行程選了某一天時，背景的偏離警示也只跟當天的路線比對
function syncRoute() {
  if (!native) return;
  const segs = S.day && S.range && current()?.combo ? [part(S.route, ...S.range)] : current()?.segs || [];
  native.setRoute(JSON.stringify(segs.map(s => s.flatMap(p => [p[0], p[1]]))));
}
let ending = false, recDrawn = 0;
async function pullRec() {
  S.rec = JSON.parse(REC.recState());
  if (S.rec.n < S.recPts.length) S.recPts = [];
  if (S.rec.n > S.recPts.length) S.recPts.push(...JSON.parse(REC.recPoints(S.recPts.length)));
  if (ending && S.rec.state !== 'on') { ending = false; await saveRec(); }
  // 紅線最多每 5 秒重畫一次
  if (S.rec.state !== 'on' || Date.now() - recDrawn > 5000) { if (!asleep()) { recDrawn = Date.now(); setData('rec', recData()); } }
  renderRec();
}
async function saveRec() {
  const segs = recSegs().filter(s => s.length > 1), d = new Date(S.rec.start), two = n => String(n).padStart(2, '0');
  if (segs.length) {
    const t = { id: crypto.randomUUID(), name: `記錄 ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}${two(d.getMinutes())}`, segs, wpts: [], shown: true, added: Date.now(), cat: null };
    try { await fillEle(t); } catch (e) { console.error(e); }
    try { await tracks.put(t); } catch { return toast('軌跡沒有存成功，手機儲存空間可能不足。記錄還保留著，清出空間後再按一次結束'); }
    S.tracks.unshift(t); redrawTracks();
    toast('已存到「我的軌跡」', '查看', () => { $('toast').hidden = true; $('dlgRec').close(); activate(t.id, true); });
  } else toast('移動距離太短，沒有存下軌跡');
  REC.recDone(); S.rec = JSON.parse(REC.recState()); S.recPts = []; recScreen(false);
}
function renderRec() {
  const r = S.rec; if (!r) return;
  const on = r.state === 'on', idle = r.state === 'idle', b = $('btnRec');
  b.hidden = false; b.className = on ? 'on' : idle ? '' : 'wait'; $('recTime').textContent = idle ? '' : clock(r.elapsed / 3.6e6);
  $('recInfo').textContent = idle ? '' : `${on ? '記錄中' : r.alive ? '已暫停' : '上次的記錄中斷了，已保留到中斷前'}：${km(r.dist).join(' ')}，${clock(r.elapsed / 3.6e6)}`;
  $('recMain').textContent = idle ? '開始記錄' : on ? '暫停' : '繼續記錄'; $('recStop').hidden = idle;
  $('alarmBox').hidden = !native; $('recHint').textContent = native ? '記錄中螢幕可以關閉。收不到衛星訊號或暫停的時段會留下缺口，不會補成直線。' : S.recLock ? '網頁版只能在螢幕開著、停在這個畫面時記錄。App 不會改變螢幕亮度，覺得太亮可以切換成黑畫面，記錄會繼續。鎖定螢幕或切到別的 App 時會中斷並留下缺口。' : '螢幕會照手機設定自動變暗、關閉。關閉後記錄會中斷並留下缺口，再打開畫面才會繼續。';
  $('webBox').hidden = !!native; $('recLock').checked = S.recLock; $('recDark').hidden = !on; renderDark();
  if (!native) return void ($('batteryBox').hidden = true);
  $('alarmOn').checked = r.alarm; $('alarmLimit').value = r.limit;
  $('alarmHint').textContent = !current()?.segs.length ? '還沒有選擇軌跡。先選一條軌跡，記錄時才會比對偏離。' : r.muted ? '手機的鬧鐘音量是 0，會聽不到警示音。請先把鬧鐘音量調高。' : `記錄時會比對「${current().name}」。警示音使用鬧鐘音量，靜音模式也會響。`;
  $('batteryBox').hidden = native.batteryOk();
}
$('btnRec').onclick = () => { pullRec(); show('dlgRec'); };
$('recMain').onclick = async () => {
  const s = S.rec.state;
  if (s === 'on') return REC.recPause();
  if (!native) { startCompass(); recScreen(true); if (S.watch == null) startGPS(); kv.set('gps', true); navigator.storage?.persist?.(); }
  if (s !== 'idle') return REC.recResume();
  S.recPts = [];
  if (await REC.recStart() === false) return toast('另一個分頁正在記錄，請回到那個分頁操作');
  if (native) S.watch = 1; else { $('dlgRec').close(); if (S.fix && Date.now() - S.fix.time < 5000) web.offer(S.fix); }
  setFollow(1); draw();
};
$('recStop').onclick = async () => { if (await ask('結束並儲存這次的記錄？', '結束並儲存')) { ending = true; S.rec.state === 'on' || S.rec.alive ? REC.recStop() : pullRec(); } };
setInterval(() => { if (S.rec?.state === 'on') pullRec(); }, 10000);
if (native) {
  $('alarmOn').onchange = $('alarmLimit').onchange = () => { native.setAlarm($('alarmOn').checked, +$('alarmLimit').value); pullRec(); };
  $('alarmTest').onclick = () => native.testAlarm();
  $('askBattery').onclick = () => native.askBattery();
  window.__ridge = {
    fix(c) {
      S.fix = { lon: c.lon, lat: c.lat, acc: c.acc, ele: c.ele, time: Date.now(), course: c.speed > .8 ? c.course : null };
      S.gpsErr = ''; if (!S.map) return;
      match(); draw(); if (!asleep()) render();
    },
    err(code) {
      S.gpsErr = code === 1 ? '沒有定位權限。請到手機「設定 → 應用程式 → 稜線 → 權限」允許精確位置' : code === 4 ? '手機的定位功能已關閉，請先開啟' : '目前無法定位';
      if (code === 1) { S.watch = null; setFollow(0); }
      render();
    },
    heading: onHeading,
    rec() { if (S.booted) pullRec(); },
    noapp() { toast('這支手機沒有可以開啟的 App。請記下座標，自行撥號或傳簡訊'); },
    saved(ok) { if (savedCb) return savedCb(ok); if (ok == null) return; toast(ok ? '已匯出 GPX' : '匯出失敗，請換一個位置再試'); },
    // 返回鍵：先關掉開著的視窗
    back() { const d = topDialog(); if (d) d.close(); return !!d; },
  };
}

/* ---------- 點選軌跡 ---------- */
// 點地圖上的軌跡：剖面圖標出對應點；選兩點時則當作端點
let inspectOff, tapAt = 0;
const letGo = () => { S.inspect = null; setData('cursor', cursorData()); };
// 定位中點選軌跡只是暫時查看，20 秒後回到目前位置，免得里程停在點選的那一點
function backToLive() { if (S.inspect != null && tapAt && Date.now() - tapAt > 20000 && S.at?.off < 200 && S.fix && Date.now() - S.fix.time < STALE * 1000 && !topDialog()) letGo(); }
function tapMap(e) {
  const m = S.showMarks && S.map.getLayer('x-mark') && S.map.queryRenderedFeatures([[e.point.x - 14, e.point.y - 14], [e.point.x + 14, e.point.y + 14]], { layers: ['x-mark'] })[0];
  if (m && !S.pick && !S.dayPick && !S.plan) return openMark(S.marks.find(x => x.id === m.properties.id));
  if (S.plan) return addVia(m ? m.geometry.coordinates : [e.lngLat.lng, e.lngLat.lat]);
  const r = S.route, pos = [e.lngLat.lng, e.lngLat.lat], ps = r ? passesAt(r, pos) : [], hit = ps.length && (() => {
    const a = atDistance(r, ps[0].at), q = S.map.project([a.lon, a.lat]);
    return Math.hypot(q.x - e.point.x, q.y - e.point.y) < 26;
  })();
  if (!hit) {
    if (S.pick || S.dayPick) toast('請點在黃色軌跡上');
    else showSpot(...pos);
    return;
  }
  S.spot = null;
  if (S.dayPick) return addNight(ps.map(p => p.at));
  if (S.pick) return addPick(ps.map(p => p.at));
  clearTimeout(inspectOff);
  const ok = S.range ? ps.filter(p => p.at >= S.range[0] - 1 && p.at <= S.range[1] + 1) : ps;
  if (!ok.length) return toast('這點不在選取的兩點之間');
  // 去回同路時，再點一次同個位置會切換去程與回程
  const i = ok.findIndex(p => S.inspect != null && Math.abs(p.at - S.inspect) < Math.max(60, r.length * .004));
  S.inspect = ok[(i + 1) % ok.length].at; tapAt = Date.now(); tapped = true;
  if (ok.length > 1) toast(`這裡會經過 ${ok.length} 次，目前是第 ${(i + 1) % ok.length + 1} 次。再點一次可切換`);
  setFollow(0); setData('cursor', cursorData()); render();
}
// 點在軌跡以外：從高程檔查那一點的海拔
async function showSpot(lon, lat, name = '') {
  clearTimeout(inspectOff);
  const spot = { lon, lat, ele: undefined, name };
  S.spot = spot; S.inspect = null; setData('cursor', cursorData()); render();
  if (!S.pm.dem) return;
  let e = null;
  try { e = await demEle(lon, lat); } catch (err) { console.error(err); }
  if (S.spot === spot) { spot.ele = e; render(); }
}
// 下方要顯示座標的點：地圖上點的位置，或點在軌跡上的位置（拉動剖面時只更新，不會自己冒出來，以免面板跳動）
let tapped = false;
function spotNow() {
  if (S.spot) return S.spot;
  if (S.inspect == null || !S.route) { tapped = false; return null; }
  if (!tapped) return null;
  const a = atDistance(S.route, S.inspect); return { lon: a.lon, lat: a.lat, track: true };
}
$('spotX').onclick = () => { S.spot = null; S.inspect = null; setData('cursor', cursorData()); render(); };
$('spotText').onclick = async () => {
  const p = spotNow(); if (!p) return;
  if (!S.pm.dem && !p.track) return $('btnOffline').click();
  const s = `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`;
  try { await copyText(s); toast('已複製點選處座標（WGS84）：' + s); } catch { toast('WGS84：' + s); }
};
function renderSpot() {
  const p = spotNow(), box = $('spotText'); $('spot').hidden = !p;
  if (!p) return;
  box.textContent = '';
  if (p.track) { box.append('軌跡上點選處', document.createElement('br'), `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)} 複製座標`); return; }   // 高度已經在上面
  if (!S.pm.dem) { box.textContent = '要顯示這裡的高度，請先下載高程檔（按這裡）'; return; }
  const b = document.createElement('b');
  b.textContent = p.ele === undefined ? '查詢中…' : p.ele == null ? '沒有高度資料' : `${Math.round(p.ele)} m`;
  const away = S.fix ? `，直線 ${km(dist([S.fix.lon, S.fix.lat], [p.lon, p.lat])).join(' ')}` : '';
  box.append(p.name ? p.name + ' ' : '點選處高度 ', b, away, document.createElement('br'), `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)} 複製座標`);
}
function addPick(ats) {
  if (!S.pick.length) S.pick = [ats[0]];
  else {
    // 第二點取離第一點最近的那次經過
    const a = S.pick[0], b = ats.reduce((x, y) => Math.abs(y - a) < Math.abs(x - a) ? y : x);
    if (Math.abs(b - a) < 20) return toast('兩點太近，請再點遠一點');
    S.range = [Math.min(a, b), Math.max(a, b)]; S.pick = null; S.day = null;
  }
  S.inspect = null; setData('cursor', cursorData()); setData('range', rangeData()); render();
}
$('btnPick').onclick = () => {
  clearTimeout(inspectOff);
  S.spot = null;
  if (S.dayPick) { S.dayPick = false; render(); return show('dlgDays'); }
  if (S.range || S.pick) { S.range = null; S.pick = null; S.day = null; } else { S.pick = []; setFollow(0); }
  S.inspect = null; setData('cursor', cursorData()); setData('range', rangeData()); render();
};
const PACES = [['快', 1.2], ['一般', 1.5], ['慢', 2]];
// 選兩點時，點估計時間可以切換腳程
$('cell3').onclick = () => {
  if (!$('cell3').classList.contains('pace')) return;
  S.pace = (S.pace + 1) % 3; kv.set('pace', S.pace); render(); };
const clock = h => { const m = Math.round(h * 60); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };
// 兩個距離之間的統計
function between(r, a, b) {
  const p = atDistance(r, a), q = atDistance(r, b);
  return { km: b - a, up: q.up - p.up, down: q.down - p.down, est: (q.est - p.est) * PACES[S.pace][1], time: r.time ? q.time - p.time : null };
}

/* ---------- 自訂標記 ---------- */
const KINDS = [['水源', '水', '#0b62d6'], ['營地', '營', '#1c7a45'], ['山屋', '屋', '#8a4b14'], ['岔路', '岔', '#6b3fa0'], ['危險', '危', '#b3261e'], ['通訊點', '訊', '#0b7d86'], ['停車', '停', '#4a5560'], ['其他', '點', '#17241f']]
  .map(([name, ch, color]) => ({ name, ch, color }));
const kind = n => KINDS.find(k => k.name === n) || KINDS.at(-1);
const icon = k => { const i = document.createElement('span'); i.className = 'ico'; i.style.background = k.color; i.textContent = k.ch; return i; };
let editing = null;
function openMark(m) {
  let from = '';
  if (!m) {
    if (S.spot) { m = { lon: S.spot.lon, lat: S.spot.lat, ele: S.spot.ele ?? null, name: S.spot.name }; from = '地圖上點選的位置'; }
    else if (S.inspect != null && S.route) { const a = atDistance(S.route, S.inspect); m = { lon: a.lon, lat: a.lat, ele: a.ele }; from = '軌跡上點選的位置'; }
    else if (S.fix) {
      const age = Math.round((Date.now() - S.fix.time) / 1000);
      m = { lon: S.fix.lon, lat: S.fix.lat, ele: S.fix.ele ?? null }; from = `目前位置（±${Math.round(S.fix.acc)} m${age > STALE ? `，${age < 90 ? age + ' 秒' : Math.round(age / 60) + ' 分鐘'}前` : ''}）`;
    } else return toast('請先在地圖上點一個位置，或按箭頭開始定位');
  }
  editing = { ...m, type: m.type || '水源' }; $('mkPhotos').replaceChildren(); renderPhotos();
  $('mkTitle').textContent = m.id ? '標記' : '新增標記'; $('mkDel').hidden = !m.id;
  $('mkWhere').textContent = [from, m.ele == null ? '' : `${Math.round(m.ele)} m`, `${m.lat.toFixed(5)}, ${m.lon.toFixed(5)}`, m.id && S.fix ? `離我 ${km(dist([S.fix.lon, S.fix.lat], [m.lon, m.lat])).join(' ')}（直線）` : ''].filter(Boolean).join('，');
  $('mkName').value = m.name || ''; $('mkNote').value = m.note || '';
  markTypes(); show('dlgMark');
}
function markTypes() {
  $('mkTypes').replaceChildren(...KINDS.map(k => {
    const b = document.createElement('button'); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', k.name === editing.type);
    b.append(icon(k), k.name); b.onclick = () => { editing.type = k.name; markTypes(); }; return b;
  }));
  $('mkName').placeholder = editing.type;
}
async function putMarks() { await kv.set('marks', S.marks); marksVer++; setData('marks', markData()); renderMarks(); camps.key = null; }
$('mkSave').onclick = async () => {
  const m = { ...editing, name: $('mkName').value.trim() || editing.type, note: $('mkNote').value.trim(), id: editing.id || crypto.randomUUID(), time: editing.time || Date.now() };
  if (m.ele == null && S.pm.dem) try { m.ele = await demEle(m.lon, m.lat); } catch {}
  const i = S.marks.findIndex(x => x.id === m.id); if (i < 0) S.marks.unshift(m); else S.marks[i] = m;
  if (!S.showMarks) { S.showMarks = true; kv.set('showMarks', true); }
  try { await putMarks(); } catch { return toast('標記沒有存成功，手機儲存空間可能不足'); }
  navigator.storage?.persist?.(); $('dlgMark').close(); S.spot = null; S.inspect = null; setData('cursor', cursorData()); render(); toast(`已儲存標記「${m.name}」`);
};
async function dropMark(m) {
  if (!await ask(`刪除標記「${m.name}」？刪除後無法復原。`, '刪除', true)) return;
  S.marks = S.marks.filter(x => x.id !== m.id); await putMarks(); $('dlgMark').close(); render();
  for (const id of m.photos || []) kv.del('photo:' + id).catch(() => {});
}
$('mkDel').onclick = () => dropMark(S.marks.find(m => m.id === editing.id));
$('btnMark').onclick = $('spotMark').onclick = () => openMark();
$('mkShow').onchange = e => { S.showMarks = e.target.checked; kv.set('showMarks', S.showMarks); setData('marks', markData()); };
function renderMarks() {
  $('mkShow').checked = S.showMarks; $('mkExport').hidden = !S.marks.length;
  $('mkList').replaceChildren(...S.marks.map(m => {
    const d = document.createElement('div'), t = document.createElement('span'), n = document.createElement('strong'), s = document.createElement('small');
    d.className = 'item'; n.textContent = m.name;
    s.textContent = [m.type !== m.name ? m.type : '', m.ele == null ? '' : `${Math.round(m.ele)} m`, S.fix ? `離我 ${km(dist([S.fix.lon, S.fix.lat], [m.lon, m.lat])).join(' ')}` : '', m.photos?.length ? `照片 ${m.photos.length} 張` : '', m.note].filter(Boolean).join('，');
    const go = document.createElement('button'); go.className = 'link'; go.textContent = '看地圖';
    go.onclick = () => { $('dlgTracks').close(); setFollow(0); S.map.easeTo({ center: [m.lon, m.lat], zoom: Math.max(14, S.map.getZoom()) }); };
    const ed = document.createElement('button'); ed.className = 'link'; ed.textContent = '編輯'; ed.onclick = () => openMark(m);
    const rm = document.createElement('button'); rm.className = 'link danger'; rm.textContent = '刪除'; rm.onclick = () => dropMark(m);
    const acts = document.createElement('div'); acts.className = 'acts'; acts.append(go, ed, rm);
    t.append(n, s, acts); d.append(icon(kind(m.type)), t); return d;
  }));
  if (!S.marks.length) $('mkList').innerHTML = '<p class="hint">還沒有標記。</p>';
}
$('mkExport').onclick = () => exportGPX({ name: '稜線標記', segs: [], wpts: S.marks });
async function importMarks(list) {
  const key = m => `${m.name}|${(+m.lon).toFixed(5)}|${(+m.lat).toFixed(5)}`, have = new Set(S.marks.map(key));
  const add = list.filter(w => !have.has(key(w))).map(w => ({ ...w, type: kind(w.type).name, id: crypto.randomUUID(), time: Date.now() }));
  S.marks.unshift(...add); await putMarks(); toast(add.length ? `已加入 ${add.length} 個標記` : '這些標記已經匯入過了');
}
// 匯出軌跡時，附上路線旁的標記
function marksBy(t) {
  if (!t.segs.length || !S.marks.length) return [];
  const r = buildRoute(t); return S.marks.filter(m => passesAt(r, [m.lon, m.lat])[0]?.off < 200);
}

/* ---------- 標記照片 ---------- */
// 照片縮到長邊 1600 像素再存，每張約 300 KB。內容放在 kv 的 photo:編號，標記裡只記編號
const PHOTO_MAX = 6; let photoUrls = [];
const photoUrl = async id => { const b = await kv.get('photo:' + id); if (!b) return null; const u = URL.createObjectURL(new Blob([b], { type: 'image/jpeg' })); photoUrls.push(u); return u; };
async function shrink(file) {
  const u = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = u; await img.decode();
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const b = await new Promise(ok => c.toBlob(ok, 'image/jpeg', .8)); if (!b) throw new Error('轉檔失敗');
    return await b.arrayBuffer();
  } finally { URL.revokeObjectURL(u); }
}
async function renderPhotos() {
  const m = editing, list = m.photos || [], cells = [];
  for (const id of list) {
    const u = await photoUrl(id), b = document.createElement('button'); b.setAttribute('aria-label', '放大照片');
    if (u) { const i = document.createElement('img'); i.src = u; i.alt = ''; b.append(i); } else b.textContent = '照片遺失';
    b.onclick = () => { $('phImg').src = u || ''; $('phDel').onclick = async () => { if (!await ask('從這個標記移除這張照片？', '移除', true)) return; m.photos = m.photos.filter(x => x !== id); $('dlgPhoto').close(); renderPhotos(); }; $('dlgPhoto').showModal(); };
    cells.push(b);
  }
  if (editing !== m) return;
  $('mkPhotos').replaceChildren(...cells); $('mkPhotos').hidden = !cells.length; $('mkAdd').hidden = list.length >= PHOTO_MAX;
  $('mkAdd').textContent = list.length ? `再加照片（${list.length}/${PHOTO_MAX}）` : '加照片';
}
$('mkAdd').onclick = () => $('mkFile').click();
$('mkFile').onchange = async e => {
  const m = editing, files = [...e.target.files]; e.target.value = ''; if (!files.length) return;
  const room = PHOTO_MAX - (m.photos?.length || 0); $('mkAdd').disabled = $('mkSave').disabled = true;
  try {
    for (const f of files.slice(0, room)) {
      let b; try { b = await shrink(f); } catch { toast('有一張照片無法讀取，已略過'); continue; }
      const id = crypto.randomUUID(); await kv.set('photo:' + id, b); m.photos = [...(m.photos || []), id];
    }
    if (files.length > room) toast(`每個標記最多 ${PHOTO_MAX} 張照片`);
  } catch { toast('照片沒有存成功，手機儲存空間可能不足'); }
  $('mkAdd').disabled = $('mkSave').disabled = false; if (editing === m) renderPhotos();
};
$('dlgMark').addEventListener('close', () => { photoUrls.forEach(u => URL.revokeObjectURL(u)); photoUrls = []; });
// 清掉已經沒有標記在用的照片（按了取消、或標記已刪除）
async function sweepPhotos() {
  const used = new Set(S.marks.flatMap(m => m.photos || []).map(id => 'photo:' + id));
  for (const k of await kv.keys()) if (String(k).startsWith('photo:') && !used.has(k)) await kv.del(k);
}

/* ---------- 備份與還原 ---------- */
// 一個 zip：ridge-backup.json 加上照片。地圖檔太大不放，換手機時重新下載
let savedCb = null;   // Android 存檔完成後由原生程式通知
const deliver = async f => {
  if (native) {
    // 分段傳給原生程式寫檔，照片多時才不會一次佔用太多記憶體
    const b = new Uint8Array(await f.arrayBuffer()), N = 3 * 2 ** 18;
    for (let i = 0; i < b.length; i += N) { let s = ''; const c = b.subarray(i, i + N); for (let k = 0; k < c.length; k += 32768) s += String.fromCharCode(...c.subarray(k, k + 32768)); if (!native.saveChunk(btoa(s), i === 0)) throw new Error('手機儲存空間可能不足'); }
    return new Promise((ok, no) => { savedCb?.(null); savedCb = r => { savedCb = null; if (r === false) no(new Error('無法寫入檔案，請換一個位置')); else ok(!!r); }; native.saveDone(f.name, f.type); });
  }
  if (ios && navigator.canShare?.({ files: [f] })) {
    try { await navigator.share({ files: [f] }); return true; } catch (e) { if (e.name === 'AbortError') return false; if (e.name === 'NotAllowedError') return null; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); return true;
};
async function makeBackup() {
  const own = S.tracks.filter(t => !t.baiyue), plans = S.tracks.filter(t => t.baiyue && (t.days?.length || t.trips?.length)).map(t => ({ baiyue: t.baiyue, days: t.days || [], trips: t.trips || [] }));
  const data = { app: 'ridge', v: 1, time: Date.now(), tracks: own, plans, marks: S.marks, pace: S.pace, sos: await kv.get('sosPhone') || '' }, z = { 'ridge-backup.json': new TextEncoder().encode(JSON.stringify(data)) };
  for (const id of S.marks.flatMap(m => m.photos || [])) { const b = await kv.get('photo:' + id); if (b) z[`photos/${id}.jpg`] = [new Uint8Array(b), { level: 0 }]; }
  const d = new Date(), p = n => String(n).padStart(2, '0'), name = `ridge-backup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.zip`;
  return new File([fflate.zipSync(z)], name, { type: 'application/zip' });
}
async function renderBackup() {
  const t = await kv.get('backup').catch(() => 0), own = S.tracks.filter(x => !x.baiyue).length, pics = S.marks.reduce((a, m) => a + (m.photos?.length || 0), 0);
  $('bkInfo').textContent = `${own} 條軌跡與行程、${S.marks.length} 個標記、${pics} 張照片。` + (t ? `上次備份：${new Date(t).toLocaleDateString('zh-TW')}` : '還沒有備份過。');
}
$('bkSave').onclick = async () => {
  $('bkSave').disabled = true;
  try {
    const f = await makeBackup(), done = async () => { await kv.set('backup', Date.now()); renderBackup(); toast(`已做好備份檔（${f.size < 1e6 ? Math.ceil(f.size / 1000) + ' KB' : mb(f.size)}），請存到雲端或傳到另一支手機`); };
    const r = await deliver(f);
    if (r) await done(); else if (r === null) toast('備份檔已做好', '儲存', async () => { $('toast').hidden = true; if (await deliver(f)) done(); });
  } catch (e) { console.error(e); toast('備份失敗：' + e.message); } finally { $('bkSave').disabled = false; }
};
$('bkLoad').onclick = () => $('file').click();
const goodTrack = t => t && typeof t.id === 'string' && typeof t.name === 'string' && Array.isArray(t.wpts) && Array.isArray(t.segs) && t.segs.every(s => Array.isArray(s) && s.every(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])));
const goodMark = m => m && typeof m.id === 'string' && Number.isFinite(m.lon) && Number.isFinite(m.lat);
async function restore(z) {
  let d; try { d = JSON.parse(new TextDecoder().decode(z['ridge-backup.json'])); } catch { throw new Error('備份檔已損壞，無法讀取'); }
  if (d.app !== 'ridge' || !Array.isArray(d.tracks) || !Array.isArray(d.marks)) throw new Error('這不是稜線的備份檔');
  if (d.v > 1) throw new Error('備份檔來自較新的版本，請先更新稜線');
  const tr = d.tracks.filter(goodTrack), mk = d.marks.filter(goodMark), bare = ({ shown, ...t }) => JSON.stringify(t);
  const tOld = new Map(S.tracks.map(t => [t.id, t])), mOld = new Map(S.marks.map(m => [m.id, m])), pOld = p => S.tracks.find(t => t.baiyue === p.baiyue), plan = t => JSON.stringify([t.days || [], t.trips || []]);
  const clash = [...tr.filter(t => tOld.has(t.id) && bare(tOld.get(t.id)) !== bare(t)), ...mk.filter(m => mOld.has(m.id) && JSON.stringify(mOld.get(m.id)) !== JSON.stringify(m)),
    ...(d.plans || []).filter(p => { const t = pOld(p); return t && (t.days?.length || t.trips?.length) && plan(t) !== plan(p); })];
  const over = clash.length > 0 && await ask(`備份檔（${new Date(d.time).toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short' })}）裡有 ${clash.length} 筆和這支手機的內容不同。要用哪一份？`, '用備份檔的', true, '保留這支手機的');
  // 照片先存，全部成功後才更新標記
  for (const n in z) { const id = n.match(/^photos\/([\w-]+)\.jpg$/)?.[1]; if (id) await kv.set('photo:' + id, z[n].slice().buffer); }
  let nt = 0, nm = 0;
  for (const t of tr) {
    const old = tOld.get(t.id); if (old && !(over && bare(old) !== bare(t))) continue;
    await tracks.put(t); nt++; if (old) { for (const k in old) delete old[k]; Object.assign(old, t); } else S.tracks.push(t);
  }
  S.tracks.sort((a, b) => b.added - a.added);
  for (const p of d.plans || []) {
    const t = pOld(p); if (!t || !Array.isArray(p.days) || plan(t) === plan(p) || ((t.days?.length || t.trips?.length) && !over)) continue;
    t.days = p.days; t.trips = p.trips; await tracks.put(t); nt++;
  }
  for (const m of mk) { const i = S.marks.findIndex(x => x.id === m.id); if (i < 0) { S.marks.push(m); nm++; } else if (over && JSON.stringify(S.marks[i]) !== JSON.stringify(m)) { S.marks[i] = m; nm++; } }
  await putMarks(); if (d.sos && !await kv.get('sosPhone')) await kv.set('sosPhone', String(d.sos));
  navigator.storage?.persist?.(); await activate(current() ? S.active : null); renderTracks(); renderBackup();
  toast(nt + nm ? `已還原 ${nt} 條軌跡與行程、${nm} 個標記` : '備份檔的內容這支手機都已經有了');
}

/* ---------- 求救資訊 ---------- */
let sosT, sosEle = null;
const sosText = () => {
  const f = S.fix, t = twd97(f.lon, f.lat), e = f.ele ?? sosEle, hm = new Date(f.time).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `登山求救，我的位置（${hm} 定位，誤差 ${Math.round(f.acc)} 公尺）\nWGS84：${f.lat.toFixed(5)}, ${f.lon.toFixed(5)}\nTWD97：${Math.round(t.x)}, ${Math.round(t.y)}` + (e == null ? '' : `\n高度約 ${Math.round(e)} 公尺`) + `\nhttps://maps.google.com/?q=${f.lat.toFixed(5)},${f.lon.toFixed(5)}`;
};
function nearestName(p) {
  let best = null;
  const add = (name, what, lon, lat) => { if (Math.abs(lat - p[1]) > .03 || Math.abs(lon - p[0]) > .03) return; const d = dist(p, [lon, lat]); if (!best || d < best.d) best = { name, what, lon, lat, d }; };
  for (const [n, , lon, lat] of baiyue?.peaks || []) add(n, '', lon, lat);
  for (const x of names.list) if (x[1] <= 2) add(x[0], '', x[2], x[3]);
  if (!best) return '';
  const k = Math.cos(p[1] * Math.PI / 180), a = (Math.atan2((p[0] - best.lon) * k, p[1] - best.lat) * 180 / Math.PI + 360) % 360;
  return `在「${best.name}」${['北', '東北', '東', '東南', '南', '西南', '西', '西北'][Math.round(a / 45) % 8]}方 ${km(best.d).join(' ')}（直線）`;
}
function renderSOS() {
  if (!$('dlgSOS').open) return clearInterval(sosT);
  const f = S.fix, ok = !!f; $('soData').hidden = !ok;
  for (const id of ['soSms', 'soCopy']) $(id).classList.toggle('off', !ok);
  if (!ok) { $('soState').textContent = S.gpsErr || '正在定位…請到看得到天空的地方，並保持這個畫面開著。'; $('soState').className = 'warn'; return; }
  const age = Math.round((Date.now() - f.time) / 1000), old = age > STALE, rough = f.acc > 50, t = twd97(f.lon, f.lat), u = twd67(f.lon, f.lat), e = f.ele ?? sosEle;
  $('soState').textContent = old ? `注意：這是 ${age < 90 ? age + ' 秒' : Math.round(age / 60) + ' 分鐘'}前的位置，正在重新定位` : rough ? `注意：誤差較大（±${Math.round(f.acc)} m），請等一下再報座標` : `目前位置，誤差 ±${Math.round(f.acc)} m`;
  $('soState').className = old || rough ? 'warn' : '';
  $('soLat').textContent = `北緯 ${f.lat.toFixed(5)}`; $('soLon').textContent = `東經 ${f.lon.toFixed(5)}`;
  $('soDms').textContent = `${dms(f.lat, 'N', 'S')}　${dms(f.lon, 'E', 'W')}`;
  $('so97').textContent = `X ${Math.round(t.x)}　Y ${Math.round(t.y)}`; $('so67').parentElement.hidden = !u; if (u) $('so67').textContent = `X ${Math.round(u.x)}　Y ${Math.round(u.y)}`;
  $('soZone').textContent = t.zone === 121 ? '' : `（${t.zone} 分帶）`;
  $('soEle').textContent = [e == null ? '' : `高度約 ${Math.round(e)} m`, nearestName([f.lon, f.lat])].filter(Boolean).join('。');
  $('soSms').href = `sms:${$('soPhone').value.replace(/[^\d+]/g, '')}${ios ? '&' : '?'}body=${encodeURIComponent(sosText())}`;
}
$('btnSOS').onclick = async () => {
  $('soPhone').value = await kv.get('sosPhone').catch(() => '') || ''; show('dlgSOS'); loadNames();
  if (S.watch == null || !S.fix || Date.now() - S.fix.time > 20000) startGPS();
  sosEle = null; renderSOS(); clearInterval(sosT); sosT = setInterval(renderSOS, 1000);
  if (S.fix && S.fix.ele == null && S.pm.dem) try { sosEle = await demEle(S.fix.lon, S.fix.lat); renderSOS(); } catch {}
};
$('soPhone').onchange = e => { kv.set('sosPhone', e.target.value.trim()); renderSOS(); };
$('soSms').onclick = e => { if (!S.fix) { e.preventDefault(); toast('還沒有定位到位置，請稍候'); } };
$('soCopy').onclick = async () => { if (!S.fix) return toast('還沒有定位到位置，請稍候'); const s = sosText(); try { await copyText(s); toast('已複製求救文字，可以貼到 LINE 或簡訊'); } catch { toast(s); } };

/* ---------- 前方提示 ---------- */
// 路線旁的水源、山屋、營地、通訊點與自己的標記。直接從手機裡的地圖圖磚讀取
const ahead = { key: null, busy: false, list: [] };
let marksVer = 0;
const aheadKey = () => `${S.active}/${Math.round(S.route.length)}/${marksVer}/${S.files.map?.name}/${!!S.pm.map}`;
async function loadAhead() {
  const key = aheadKey(); if (ahead.key === key || ahead.busy) return; ahead.busy = true;
  try {
    const r = S.route, t = current(), C = .004, cell = new Set(), raw = [];
    // 先用格子篩掉遠的，再算離路線多遠
    r.pts.forEach((p, i) => { const q = i && !r.brk[i] ? r.pts[i - 1] : p, n = Math.ceil(dist(q, p) / 200) || 1; for (let k = 0; k <= n; k++) { const x = Math.floor((q[0] + (p[0] - q[0]) * k / n) / C), y = Math.floor((q[1] + (p[1] - q[1]) * k / n) / C); for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) cell.add((x + i) + '/' + (y + j)); } });
    const near = (lon, lat) => cell.has(Math.floor(lon / C) + '/' + Math.floor(lat / C));
    for (const m of S.marks) if (near(m.lon, m.lat)) raw.push({ ...m, type: kind(m.type).name, mine: true, max: 200 });
    for (const w of t.wpts) if (near(w.lon, w.lat)) raw.push({ ...w, type: /水源|取水/.test(w.name) ? '水源' : /山屋|山莊|避難/.test(w.name) ? '山屋' : /營地/.test(w.name) ? '營地' : /通訊/.test(w.name) ? '通訊點' : kind(w.type).name, max: 200 });
    if (S.pm.map) raw.push(...(await stopsNear(mapTile, (await S.pm.map.getHeader()).maxZoom, r.pts)).map(c => ({ ...c, max: c.type === '山屋' || c.type === '營地' ? 250 : 120 })));
    const list = [];
    for (const c of raw) for (const p of passesAt(r, [c.lon, c.lat])) if (p.off < c.max && !list.some(x => x.type === c.type && Math.abs(x.at - p.at) < 30 && dist([x.lon, x.lat], [c.lon, c.lat]) < 40)) list.push({ at: p.at, off: p.off, name: c.name, type: c.type, lon: c.lon, lat: c.lat, mine: c.mine, note: c.note });
    if (S.route === r) { ahead.key = key; ahead.list = list.sort((a, b) => a.at - b.at); }
  } catch (e) { console.error(e); ahead.key = key; ahead.list = []; } finally { ahead.busy = false; }
  if (S.route) render(); if ($('dlgAhead').open) renderAhead();
}
// 從哪裡看到哪裡：點了軌跡就從那一點，有定位在路線上就從目前位置，否則從起點（或當天起點）
function aheadSpan() {
  const [lo, hi] = S.day && S.range ? S.range : [0, S.route.length], live = S.at && S.at.off < 200 && S.at.at >= lo && S.at.at <= hi;
  if (S.inspect != null && S.inspect >= lo && S.inspect <= hi) return { lo, from: S.inspect, to: hi, label: '此處起', where: '點選的位置' };
  return { lo, from: live ? S.at.at : lo, to: hi, label: live ? '前方' : '從起點', where: live ? '目前位置' : S.day ? '當天起點' : '起點' };
}
// 前方全部，加上每一種剛走過的最近一個（距離是負值）。從起點算的時候沒有「走過」
function aheadList() {
  const { lo, from, to, label } = aheadSpan(), last = new Map(), next = [];
  for (const x of ahead.list) if (x.at >= from) { if (x.at <= to + 60) next.push(x); } else if (x.at >= lo - 60 && label !== '從起點') last.set(x.type, x);   // 過夜的山屋常比當天終點多幾公尺
  return [...[...last.values()].sort((a, b) => a.at - b.at), ...next];
}
const signed = d => (Math.round(d) < 0 ? '−' : '') + km(Math.abs(d)).join(' ');
function renderAheadBar() {
  if (ahead.key !== aheadKey()) loadAhead();
  const box = $('ahead'), g = { 水源: '水源', 山屋: '山屋', 營地: '營地', 通訊點: '通訊', 危險: '危險', 岔路: '岔路' }, seen = new Set(), { from, label } = aheadSpan(), out = [];
  // 每一種顯示前後最近的兩點：剛走過的（負值）／前方的
  if (ahead.key === aheadKey()) {
    const list = aheadList().filter(x => g[x.type]);
    for (const x of [...list].sort((a, b) => Math.abs(a.at - from) - Math.abs(b.at - from))) if (!seen.has(x.type)) {
      seen.add(x.type); const same = list.filter(y => y.type === x.type), gone = same.find(y => y.at < from), next = same.find(y => y.at >= from);
      out.push([x.type, `${g[x.type]} ${[gone, next].filter(Boolean).map(y => signed(y.at - from)).join('／')}`]);
    }
  }
  box.hidden = !out.length || S.pick || S.dayPick || (S.range && !S.day); if (box.hidden) return;
  const text = label + out.map(x => x[1]).join(); if (box.dataset.t === text) return; box.dataset.t = text;
  const b = document.createElement('b'); b.textContent = label;
  box.replaceChildren(b, ...out.map(([type, s]) => { const e = document.createElement('span'); e.textContent = s; e.style.color = kind(type).color; return e; }));
}
function renderAhead() {
  const { from, to, where } = aheadSpan(), r = S.route, list = aheadList();
  $('ahInfo').textContent = `${current().name}${S.day ? ` D${S.day}` : ''}，從${where}到終點還有 ${km(to - from).join(' ')}。`;
  $('ahList').replaceChildren(...list.map(x => {
    const gone = x.at < from, v = gone ? null : between(r, from, x.at), b = document.createElement('button'), t = document.createElement('span'), n = document.createElement('strong'), s = document.createElement('small');
    b.className = 'item'; n.textContent = x.name === x.type ? x.name : `${x.name}`;
    s.textContent = [signed(x.at - from), ...(gone ? ['已走過'] : [r.max == null ? '' : `爬升 ${Math.round(v.up)} m`, `約\u00a0${clock(v.est)}`]), x.off > 40 ? `離路線 ${Math.round(x.off)} m` : '', x.mine ? '我的標記' : '', x.note].filter(Boolean).join('，');
    t.append(n, s); b.append(icon(kind(x.type)), t);
    b.onclick = () => { $('dlgAhead').close(); setFollow(0); S.map.stop(); S.map.easeTo({ center: [x.lon, x.lat], zoom: Math.max(14.5, S.map.getZoom()) }); showSpot(x.lon, x.lat, x.name); };
    return b;
  }));
  if (!list.length) $('ahList').innerHTML = '<p class="hint">路線旁沒有找到水源、山屋、營地或通訊點。</p>';
  $('ahNote').textContent = S.pm.map ? '' : '還沒有魯地圖，目前只列出你的標記。';
}
$('ahead').onclick = () => { renderAhead(); show('dlgAhead'); };

/* ---------- 撤退路線 ---------- */
let outSeq = 0, outSrc = 'gps';
const outTap = () => S.spot || (S.inspect != null && S.route ? atDistance(S.route, S.inspect) : null);
let outPoint = null;   // 開啟時點選的位置；開著的時候地圖上的點可能自動清掉
function openOut(src) {
  if (S.plan) return toast('請先結束路線規劃');
  if (!S.pm.map) { toast('找撤退路線需要魯地圖，請先下載'); return $('btnOffline').click(); }
  outPoint = outTap(); outSrc = src === 'tap' && outPoint ? 'tap' : 'gps'; show('dlgOut'); loadNames(); findOut();
}
$('soOut').onclick = () => openOut('gps');
$('ahOut').onclick = () => openOut('tap');
$('outAgain').onclick = () => findOut();
$('outSrc').querySelectorAll('button').forEach(b => { b.onclick = () => { outSrc = b.dataset.s; findOut(); }; });
$('dlgOut').addEventListener('close', () => { outSeq++; });
async function findOut() {
  const my = ++outSeq, off = () => my !== outSeq, say = (s, warn) => { $('outState').textContent = s; $('outState').className = warn ? 'warn' : ''; };
  $('outList').replaceChildren(); $('outAgain').hidden = true; $('outSrc').hidden = !outPoint;
  $('outSrc').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.s === outSrc));
  let p, where;
  if (outSrc === 'tap') { p = [outPoint.lon, outPoint.lat]; where = '點選的位置'; }
  else {
    // 位置太舊就重新定位，最多等 30 秒
    const fresh = () => S.fix && Date.now() - S.fix.time < 60000;
    if (!fresh()) { say('正在定位…請到看得到天空的地方'); if (S.watch == null || !S.fix || Date.now() - S.fix.time > 20000) startGPS(); for (let i = 0; i < 60 && !fresh(); i++) { await new Promise(r => setTimeout(r, 500)); if (off()) return; } }
    if (!S.fix) { say(S.gpsErr || '還沒有定位到位置。請稍候再按「重新計算」，或先在地圖上點一個位置。', true); $('outAgain').hidden = false; return; }
    const age = Math.round((Date.now() - S.fix.time) / 60000);
    p = [S.fix.lon, S.fix.lat]; where = age >= 1 ? `${age} 分鐘前的位置` : `目前位置（±${Math.round(S.fix.acc)} m）`;
  }
  say('正在找路…');
  try {
    const net = await network(), s = await net.snap(p[0], p[1], 500); if (off()) return;
    if (!s) { say(`${where} 500 公尺內沒有地圖上的步道，算不出路線。請留在安全的地方，需要時求救。`, true); $('outAgain').hidden = false; return; }
    const extra = S.marks.map(m => ({ lon: m.lon, lat: m.lat, name: m.name, mine: true, type: { 山屋: '山屋', 通訊點: '通訊點', 停車: '下山' }[kind(m.type).name] })).filter(m => m.type);
    const got = await net.reach(s, { extra, stop: off, step: d => { if (!off()) say(`正在找路…已找到 ${km(d).join(' ')} 遠`); } }); if (off() || !got) return;
    const gap = s.off > 15, f = PACES[S.pace];
    for (const x of got.list) {
      const pts = gap ? [p, ...x.pts] : x.pts; x.seg = await thicken(pts); if (off()) return;
      const r = buildRoute({ segs: [x.seg] }); Object.assign(x, { len: r.length, up: r.up.at(-1), down: r.down.at(-1), est: r.est.at(-1) * f[1], flat: r.max == null });
    }
    const far = got.partial ? `只找到 ${km(got.far).join(' ')} 內的地點。` : '';
    say([`從${where}出發，時間以「${f[0]}」腳程估計，不含休息。`, gap ? `你離最近的步道約 ${Math.round(s.off)} m，這一段是直線，沒有考慮地形。` : '', far].join(''), gap);
    const box = $('outList');
    for (const [type, title, none] of [['山屋', '最近的山屋', '走得到的範圍內沒有山屋'], ['下山', '下山到車行道路', '走得到的範圍內沒有車行道路'], ['通訊點', '最近的收訊點', '走得到的範圍內沒有標示收訊點']]) {
      const h = document.createElement('h3'), l = got.list.filter(x => x.type === type).sort((a, b) => a.est - b.est).filter((x, i, v) => !i || x.len < Math.max(8000, v[0].len * 2));   // 太遠的不列
      h.textContent = title; box.append(h);
      if (!l.length) { const q = document.createElement('p'); q.className = 'hint'; q.textContent = none + '。'; box.append(q); }
      for (const x of l) {
        const b = document.createElement('button'), t = document.createElement('span'), n = document.createElement('strong'), i = document.createElement('small'), here = x.len < 30;
        b.className = 'item'; n.textContent = x.road ? x.near ? `${x.near}（車行道路）` : '車行道路' + (here ? '' : `：${nearestName(x.at).replace(/^在/, '') || '地圖上的道路'}`) : x.name;
        i.textContent = here ? '就在這裡' : `${km(x.len).join(' ')}` + (x.flat ? '' : `，爬升 ${Math.round(x.up)} m，下降 ${Math.round(x.down)} m`) + `，約\u00a0${clock(x.est)}` + (x.mine ? '，我的標記' : ''); t.append(n, i);
        const bad = [/施工|封閉|關閉|拆除|停用|廢棄|倒塌/.test(x.name) && '地圖註明這裡可能無法使用', x.closed > 20 && `封閉或禁止進入 ${km(x.closed).join(' ')}`, x.faint > 20 && `路跡不明 ${km(x.faint).join(' ')}`].filter(Boolean);
        if (bad.length) { const w = document.createElement('small'); w.className = 'late'; w.textContent = '注意：' + bad.join('、'); t.append(w); }
        b.append(icon(kind(type === '下山' ? '停車' : type)), t); b.disabled = here; b.onclick = () => useOut(x); box.append(b);
      }
    }
  } catch (e) { console.error(e); if (!off()) say('讀取地圖資料失敗，請再試一次', true); }
  $('outAgain').hidden = false;
}
// 撤退路線只留最新的一條，原本的軌跡不動
async function useOut(x) {
  const old = S.tracks.filter(t => t.retreat), was = current(), t = { id: crypto.randomUUID(), name: `撤退：${x.near || x.name}`, segs: [x.seg], wpts: [], added: Date.now(), cat: null, shown: true, demEle: !!S.pm.dem, retreat: true };
  try { await tracks.put(t); } catch { return toast('路線沒有存成功，手機儲存空間可能不足'); }
  for (const o of old) await tracks.del(o.id);
  S.tracks = [t, ...S.tracks.filter(o => !o.retreat)]; $('dlgOut').close(); localStorage.removeItem('progress'); await activate(t.id, true);
  toast(`已切換成「${t.name}」。` + (was && !was.retreat ? `要回到「${was.name}」，請按左上角選擇軌跡` : ''));
}

/* ---------- 留守人行程表 ---------- */
let guard = null, guardSeq = 0;
const guardKey = () => 'guard:' + S.active, two = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const dayOf = i => { const [y, m, d] = guard.date.split('-').map(Number); return new Date(y, m - 1, d + i); };
const md = d => `${d.getMonth() + 1}/${d.getDate()}（${'日一二三四五六'[d.getDay()]}）`;
const startOf = i => guard.starts[i] || (i > 1 && guard.starts.slice(1, i).filter(Boolean).at(-1)) || '06:00';
// 第 i 天、時刻 h（小時，可能超過 24）→ 日期與時間，取整到 10 分鐘
function stamp(i, h) { const m = Math.round(h * 6) * 10, d = Math.floor(m / 1440); return { day: dayOf(i + d), hm: `${two(Math.floor(m / 60) % 24)}:${two(m % 60)}`, next: d }; }
const at10 = (i, h) => { const s = stamp(i, h); return (s.next ? md(s.day) + ' ' : '') + s.hm; };
// 每天的出發與抵達；休息時間依走路時間平均分攤
function guardDays() {
  const r = S.route, c = cuts(), d = days();
  return c.slice(1).map((b, i) => {
    const v = between(r, c[i], b), [h, m] = startOf(i).split(':').map(Number), go = h + m / 60, k = v.est > 0 ? 1 + guard.rest / v.est : 1;
    return { i, a: c[i], b, v, go, end: go + v.est * k, when: x => go + between(r, c[i], x).est * k, from: i ? d[i - 1].name : '起點', to: d[i]?.name || '終點' };
  });
}
function guardText() {
  const r = S.route, t = current(), list = guardDays(), end = list.at(-1), pos = x => { const p = atDistance(r, x); return `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`; }, out = [];
  const back = stamp(end.i, end.end), late = stamp(end.i, end.end + guard.over), full = s => `${md(s.day)} ${s.hm}`;
  out.push(`【登山留守資料】${t.name}`, `${md(dayOf(0))}${list.length > 1 ? `～${md(back.day)}，${nights(days())}` : '，單日'}，全程 ${km(r.length).join(' ')}`);
  if (guard.team) out.push(`隊伍：${guard.team}`); if (guard.more) out.push(guard.more);
  out.push('', `預計下山：${full(back)}`, `★ 最晚回報：${full(late)}`, '超過最晚回報時間還聯絡不到，請撥 119，說「登山逾時未歸」，並提供這份資料。');
  for (const x of list) {
    const inside = s => s.from > x.a - 1 && s.to < x.b + 1, loops = (t.sides || []).filter(inside), only = loops.length && !(t.bases || []).some(inside), names = loops.map(s => s.name).join('＋');
    out.push('', `D${x.i + 1} ${md(dayOf(x.i))}`, only ? `路線：${names}（從${x.to === '終點' ? x.from : x.to}出發，當天返回）` : `路線：${x.from} → ${x.to}${names ? `，加走 ${names}` : ''}`,
      `${km(x.v.km).join(' ')}` + (r.max == null ? '' : `，爬升 ${Math.round(x.v.up)} m，下降 ${Math.round(x.v.down)} m`), `${startOf(x.i)} 出發，預計 ${at10(x.i, x.end)} 到${x.to}`);
    const tops = baiyue ? peaksOn({ segs: [part(r, x.a, x.b)] }) || [] : []; if (tops.length) out.push('百岳：' + tops.map(n => baiyue.peaks[n - 1][0]).join('、'));
    // 收訊點太多時平均挑 4 個，免得訊息太長
    const tel = ahead.key === aheadKey() ? ahead.list.filter(p => p.type === '通訊點' && p.at > x.a + 1 && p.at <= x.b + 1) : [], pick = tel.length > 4 ? [0, 1, 2, 3].map(k => tel[Math.round(k * (tel.length - 1) / 3)]) : tel;
    if (pick.length) out.push('可能有訊號：' + pick.map(p => { const who = p.name.replace(/^通訊點\s*/, '').replace(/^[(（](.*)[)）]$/, '$1'); return `約 ${at10(x.i, x.when(p.at))}${who ? `（${who}）` : ''}`; }).join('、'));
    if (x.i < list.length - 1) out.push(`過夜：${x.to}（${pos(x.b)}）`);
  }
  out.push('', `起點座標：${pos(0)}`, `終點座標：${pos(r.length)}`, '時間是估計值，實際會因天氣和體力改變。山上常沒有訊號，途中沒回訊息不一定是出事。');
  return out.join('\n');
}
function renderGuard() {
  $('gdDays').replaceChildren(...guardDays().map(x => {
    const el = document.createElement('label'), day = document.createElement('span'), t = document.createElement('span'), n = document.createElement('strong'), s = document.createElement('small'), i = document.createElement('input');
    el.className = 'item'; day.className = 'day'; day.textContent = `D${x.i + 1}`; n.textContent = `${at10(x.i, x.end)} 到${x.to}`; s.textContent = `${md(dayOf(x.i))}，右邊填出發時間`; t.append(n, s);
    if (x.end >= 17) { const w = document.createElement('small'); w.className = 'late'; w.textContent = '抵達時間偏晚，可能天黑，建議提早出發或縮短行程'; t.append(w); }
    i.type = 'time'; i.value = startOf(x.i); i.setAttribute('aria-label', `D${x.i + 1} 出發時間`); i.onchange = () => { guard.starts[x.i] = i.value; saveGuard(); };
    el.append(day, t, i); return el;
  }));
  $('gdText').textContent = guardText();
}
function saveGuard() {
  const { team, more, ...own } = guard; renderGuard();
  Promise.all([kv.set(guardKey(), own), kv.set('guardTeam', { team, more })]).catch(e => { console.error(e); toast('資料沒有存成功，手機儲存空間可能不足'); });
}
$('dyGuard').onclick = async () => {
  const my = ++guardSeq, id = S.active, own = await kv.get(guardKey()) || {}, all = await kv.get('guardTeam') || {}, now = new Date(), next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  guard = { rest: 1.5, over: 6, starts: [], team: '', more: '', ...own, ...all };
  if (!guard.date || guard.date < ymd(now)) guard.date = ymd(next);
  $('gdDate').value = guard.date; $('gdPace').value = S.pace; $('gdRest').value = guard.rest; $('gdOver').value = guard.over; $('gdTeam').value = guard.team; $('gdMore').value = guard.more;
  const can = !!(native?.share || navigator.share); $('gdShare').hidden = !can; $('gdCopy').className = can ? 'second' : 'primary';
  renderGuard(); show('dlgGuard');
  // 收訊點還沒讀完就等一下再補上
  for (let i = 0; i < 40 && my === guardSeq && S.active === id && ahead.key !== aheadKey(); i++) { loadAhead(); await new Promise(r => setTimeout(r, 250)); }
  if (my === guardSeq && S.active === id && $('dlgGuard').open) $('gdText').textContent = guardText();
};
$('gdDate').onchange = e => { if (e.target.value) guard.date = e.target.value; else e.target.value = guard.date; saveGuard(); };
$('gdPace').onchange = e => { S.pace = +e.target.value; kv.set('pace', S.pace); render(); saveGuard(); };
$('gdRest').onchange = e => { guard.rest = +e.target.value; saveGuard(); };
$('gdOver').onchange = e => { guard.over = +e.target.value; saveGuard(); };
for (const [id, k] of [['gdTeam', 'team'], ['gdMore', 'more']]) $(id).oninput = e => { guard[k] = e.target.value.trim(); $('gdText').textContent = guardText(); };
for (const id of ['gdTeam', 'gdMore']) $(id).onchange = () => saveGuard();
$('gdCopy').onclick = async () => { try { await copyText(guardText()); toast('已複製，可以貼到 LINE 或簡訊'); } catch { toast('無法複製，請長按預覽文字選取'); } };
$('gdShare').onclick = async () => { if (native?.share) return native.share(guardText()); try { await navigator.share({ text: guardText() }); } catch (e) { if (e.name !== 'AbortError') toast('無法分享，請改按「複製文字」'); } };

/* ---------- 規劃路線 ---------- */
const mapTile = async (z, x, y) => (await S.pm.map.getZxy(z, x, y))?.data;
let trails = null, planStop = 0;
async function network() {
  if (trails?.pm !== S.pm.map) { trails = new Trails(mapTile, (await S.pm.map.getHeader()).maxZoom); trails.pm = S.pm.map; }
  return trails;
}
// 剖面和爬升要有夠密的點，最長每 25 公尺補一點，再從高程檔查高度
async function thicken(pts) {
  const out = [];
  pts.forEach((p, i) => {
    const q = pts[i - 1], n = q ? Math.ceil(dist(q, p) / 25) : 1;
    for (let k = 1; k < n; k++) out.push([q[0] + (p[0] - q[0]) * k / n, q[1] + (p[1] - q[1]) * k / n, null]);
    out.push([p[0], p[1], null]);
  });
  return lift(out);
}
async function lift(pts) { if (S.pm.dem) for (const p of pts) if (p[2] == null) p[2] = await demEle(p[0], p[1]); return pts; }
async function startPlan(t, side) {
  if (!S.pm.map) { toast('規劃路線需要魯地圖，請先下載'); return $('btnOffline').click(); }
  if (S.plan?.via.length && !await ask('目前有規劃到一半的路線，要放棄並重新開始嗎？', '放棄並重新開始', true)) return;
  $('dlgTracks').close();
  S.plan = { via: [], legs: [], mode: 'trail', ...(side && { side }) };
  if (t) { S.plan = { ...structuredClone(t.plan), mode: 'trail', id: t.id, name: t.name }; for (const l of S.plan.legs) await lift(l.pts); if (S.active === t.id) await activate(null); t.shown = false; }
  S.spot = null; S.inspect = null; S.pick = null; S.dayPick = false; S.open = true; setFollow(0);
  redrawTracks(); planned();
  if (t) fitTrack(t);
  if (side) { S.map.jumpTo({ center: side.p, zoom: Math.max(13, S.map.getZoom()) }); await addVia(side.p); }
}
$('planNew').onclick = () => startPlan();
function planned() { setData('plan', planData()); render(); if (S.plan) kv.set('draft', { ...S.plan, busy: false }).catch(() => {}); else kv.del('draft').catch(() => {}); }
async function addVia(pos) {
  const p = S.plan; if (p.busy) return toast('上一段還在計算，請稍候');
  if (!S.pm.map) return toast('規劃路線需要魯地圖，請先下載');
  const my = ++planStop, last = p.via.at(-1), off = () => my !== planStop || S.plan !== p;
  p.busy = true; render();
  try {
    let at = null, leg = null;
    if (p.mode === 'trail') {
      const net = await network(), wide = 40075016 * Math.cos(pos[1] * Math.PI / 180) / 512 / 2 ** S.map.getZoom() * 36;   // 手指誤差換算成公尺
      at = await net.snap(pos[0], pos[1], Math.max(30, Math.min(300, wide)));
      if (off()) return;
      if (!at && !last) toast('附近沒有步道，起點先放在點選的位置');
      const from = last && await net.snap(last[0], last[1], 15);
      if (at && from) { const o = await net.route(from, at, { stop: off }); if (o) leg = { pts: o.pts, closed: o.closed, faint: o.faint, street: o.street }; }
      if (off()) return;
      if (last && !leg) toast(at ? '這兩點之間找不到相連的步道，先用直線連接' : '這裡沒有步道，先用直線連接');
    }
    const here = at ? at.p : [pos[0], pos[1]];
    if (last && dist(last, here) < 5) return toast('和上一點太近，請點遠一點');
    if (last) {
      leg ??= { pts: [last, here], straight: true };
      leg.pts = await thicken(leg.pts); if (off()) return;
      p.legs.push(leg);
    }
    p.via.push(here);
  } catch (e) { console.error(e); toast('讀取地圖資料失敗，請再試一次'); } finally { p.busy = false; if (S.plan === p) planned(); }
}
$('qUndo').onclick = () => {
  if (S.plan.busy) { planStop++; S.plan.busy = false; return render(); }
  S.plan.via.pop(); S.plan.legs.pop(); planned();
};
$('qBack').onclick = () => { const p = S.plan; if (p.via.length > 1) addVia(p.via[0]); };
$('qMode').querySelectorAll('button').forEach(b => { b.onclick = () => { S.plan.mode = b.dataset.m; render(); }; });
$('qCancel').onclick = async () => {
  if (S.plan.legs.length && !await ask(S.plan.id ? '放棄這次的修改？' : '放棄這條規劃中的路線？', '放棄', true)) return;
  planStop++; const t = S.tracks.find(x => x.id === S.plan.id); if (t) t.shown = true;
  const side = S.plan.side; S.plan = null; planned(); redrawTracks();
  if (side && S.active === side.id) openDays();
};
$('qPace').onclick = () => $('cell3').classList.add('pace') || $('cell3').onclick();
const planSeg = () => S.plan.legs.flatMap((l, i) => i ? l.pts.slice(1) : l.pts);
const planWarn = legs => {
  const sum = k => legs.reduce((a, l) => a + (l[k] || 0), 0), line = legs.reduce((a, l) => a + (l.straight ? l.pts.reduce((s, p, i) => i ? s + dist(l.pts[i - 1], p) : 0, 0) : 0), 0);
  return [[sum('closed'), '標示封閉或禁止進入'], [sum('faint'), '路跡不明'], [line, '是直線，沒有步道資料']].filter(x => x[0] > 20).map(([m, s]) => `${km(m).join(' ')} ${s}`).join('、');
};
function renderPlan() {
  const p = S.plan, r = p.legs.length ? buildRoute({ segs: [planSeg()] }) : null, e = r?.max != null;
  num('qLen', r ? km(r.length) : ['–']); num('qUp', e ? [Math.round(r.up.at(-1)), 'm'] : ['–']); num('qDown', e ? [Math.round(r.down.at(-1)), 'm'] : ['–']);
  num('qTime', [r ? clock(r.est.at(-1) * PACES[S.pace][1]) : '–']); $('qTimeL').textContent = `估時・${PACES[S.pace][0]}`;
  const w = planWarn(p.legs); $('qWarn').hidden = !w; $('qWarn').textContent = w ? '其中 ' + w : '';
  $('qMode').querySelectorAll('button').forEach(b => { b.className = b.dataset.m === p.mode ? 'on' : ''; b.setAttribute('aria-pressed', b.dataset.m === p.mode); });
  if (p.side && r && dist(p.via[0], p.via.at(-1)) > 60) { $('qWarn').hidden = false; $('qWarn').textContent = [w && `其中 ${w}`, '儲存時會加上原路返回'].filter(Boolean).join('。'); }
  $('qSave').textContent = p.side ? '加入行程' : '儲存路線'; $('qBack').textContent = p.side ? '回山屋' : '回起點';
  $('qUndo').disabled = p.via.length < (p.side ? 2 : 1); $('qUndo').textContent = p.busy ? '停止' : '復原'; $('qBack').disabled = p.via.length < 2 || p.busy; $('qSave').disabled = !r || p.busy;
}
$('qSave').onclick = async () => {
  if (S.plan.side) return planSide();
  const d = new Date(), w = planWarn(S.plan.legs);
  $('plName').value = S.plan.name || `規劃 ${d.getMonth() + 1}月${d.getDate()}日`;
  $('plInfo').textContent = '路線依地圖上的步道計算，不代表目前開放或好走。' + (w ? `其中 ${w}。` : ''); show('dlgPlan');
};
$('plSave').onclick = async () => {
  const p = S.plan, old = S.tracks.find(t => t.id === p.id), seg = planSeg(), len = buildRoute({ segs: [seg] }).length;
  const t = { ...(old || { id: crypto.randomUUID(), wpts: [], added: Date.now(), cat: null }), name: $('plName').value.trim() || '規劃路線', segs: [seg], shown: true, demEle: !!S.pm.dem, plan: { via: p.via, legs: p.legs } };
  if (t.days) t.days = t.days.filter(d => d.at < len - 100);
  if (t.trips) t.trips = t.trips.map(x => ({ ...x, days: x.days.filter(d => d.at < len - 100) })).filter(x => x.days.length);
  try { await tracks.put(t); } catch { return toast('路線沒有存成功，手機儲存空間可能不足'); }
  if (old) Object.assign(old, t); else S.tracks.unshift(t);
  $('dlgPlan').close(); S.plan = null; planned(); localStorage.removeItem('progress'); await activate(t.id, true); toast(`已儲存「${t.name}」`);
};
// 反轉軌跡時，規劃點和過夜點也要跟著反過來
function flipExtras(t) {
  if (t.plan) { t.plan.via.reverse(); t.plan.legs.reverse(); for (const l of t.plan.legs) l.pts.reverse(); }
  if (!t.days?.length && !t.trips?.length && !t.sides?.length) return;
  const len = buildRoute(t).length; flipDays(t, len);
  // 多路線行程存的每一種走法長度不同，各用自己的長度反轉
  if (t.trips) t.trips = t.trips.map(x => {
    const y = { ...x, ...(x.full && { full: { ...x.full, segs: x.full.segs.map(s => [...s].reverse()).reverse() } }) };
    const n = x.full ? buildRoute(x.full).length : len; flipDays(y, n); if (y.full) flipDays(y.full, n); return y;
  });
}
function flipDays(o, len) {
  if (o.days) o.days = o.days.map(d => ({ ...d, at: len - d.at })).reverse();
  if (o.sides) o.sides = o.sides.map(s => ({ ...s, from: len - s.to, to: len - s.from, ...(s.pts && { pts: [...s.pts].reverse() }) })).reverse();
  if (o.bases) o.bases = o.bases.map(s => ({ from: len - s.to, to: len - s.from, pts: [...s.pts].reverse() }));
}

/* ---------- 分天行程 ---------- */
// 過夜點記在軌跡上：[{ at: 離起點幾公尺, name }]
function days() { const r = S.route; return r ? (current()?.days || []).filter(d => d.at < r.length) : []; }
const cuts = () => [0, ...days().map(d => d.at), S.route.length];
function setDay(n) {
  clearTimeout(inspectOff);
  const c = cuts(); S.day = n || null; S.range = n ? [c[n - 1], c[n]] : null;
  if (current().combo) { S.at = null; match(); setData('active', activeData()); }
  S.pick = null; S.inspect = null; S.spot = null;
  setData('cursor', cursorData()); setData('range', rangeData()); render();
  const b = new maplibregl.LngLatBounds(), [a, z] = S.range || [0, S.route.length];
  for (let i = 0; i <= 60; i++) { const p = atDistance(S.route, a + (z - a) * i / 60); b.extend([p.lon, p.lat]); }
  setFollow(0); S.map.stop(); S.pad(); S.map.fitBounds(b, { padding: { top: 40, bottom: 105, left: 40, right: 60 }, maxZoom: 15, duration: 600 });
}
let keptDay;
function renderDayBar() {
  if (S.booted && keptDay !== `${S.active}/${S.day}`) { keptDay = `${S.active}/${S.day}`; keepDay(); setData('active', activeData()); if (current()?.combo) syncRoute(); }
  const box = $('dayBar'), n = days().length; box.hidden = !n; if (!n) return;
  const key = `${S.active}/${n}/${S.day}`; if (box.dataset.k === key) return; box.dataset.k = key;
  box.replaceChildren(...['全程', ...Array.from({ length: n + 1 }, (_, i) => `D${i + 1}`)].map((s, i) => {
    const b = document.createElement('button'), on = (S.day || 0) === i; b.textContent = s; b.className = on ? 'on' : ''; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', on); b.onclick = () => setDay(i); return b;
  }));
  box.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
// 路線旁 250 公尺內的山屋、營地與自己的標記；去回同路會各列一次
async function camps() {
  if (camps.key === S.active) return camps.list;
  const id = S.active, r = S.route, t = current(), raw = [...S.marks.filter(m => m.type === '營地' || m.type === '山屋').map(m => ({ ...m, what: '我的標記' })), ...t.wpts.map(w => ({ ...w, what: '航點' }))];
  if (S.pm.map) try { raw.push(...(await stopsNear(mapTile, (await S.pm.map.getHeader()).maxZoom, r.pts)).filter(c => c.type === '山屋' || c.type === '營地').map(c => ({ ...c, what: c.type }))); } catch (e) { console.error(e); }
  const list = [];
  for (const c of raw) for (const p of passesAt(r, [c.lon, c.lat])) if (p.off < 250 && p.at > 300 && p.at < r.length - 300 && !list.some(x => x.name === c.name && Math.abs(x.at - p.at) < 200)) list.push({ at: p.at, name: c.name, what: c.what });
  // 多路線行程：當日來回的路段裡不列
  if (t.sides?.length) for (let i = list.length; i--;) if (t.sides.some(s => list[i].at > s.from - 200 && list[i].at < s.to + 200)) list.splice(i, 1);
  list.sort((a, b) => a.at - b.at);
  if (S.active === id) { camps.key = id; camps.list = list; }
  return list;
}
// 記住選了哪一天，重開後不用再選
function keepDay() { try { if (S.day) localStorage.day = JSON.stringify([S.active, S.day]); else localStorage.removeItem('day'); } catch {} }
function lastDay() {
  try { const [id, n] = JSON.parse(localStorage.day), c = cuts(); if (id === S.active && n < c.length) { S.day = n; S.range = [c[n - 1], c[n]]; } } catch {}
}
const dayRoute = () => S.day && current()?.combo ? ` D${S.day} 路線` : '';
let wantDays = 2;
async function putDays(list) {
  const t = current(); t.days = list.sort((a, b) => a.at - b.at);
  wantDays = Math.max(2, t.days.length + 1);
  S.day = null; S.range = null; await tracks.put(t); redrawTracks(); render(); await renderDays();
}
async function renderDays() {
  const r = S.route, d = days(), c = cuts(), near = (a, b) => Math.abs(a - b) < 60, p = PACES[S.pace];
  $('dyInfo').textContent = `${current().name}，全程 ${km(r.length).join(' ')}`; $('dyN').textContent = wantDays;
  const combo = !!current().combo, sides = current().sides || [], loopsOf = i => sides.filter(s => s.from > c[i] - 1 && s.to < c[i + 1] + 1);
  $('dyClear').hidden = $('dySave').hidden = $('dyList').hidden = !d.length; renderTrips();
  $('dySideHint').hidden = !d.length || !!sides.length; $('dyCount').hidden = $('dyAuto').hidden = combo; if (combo) $('dyClear').hidden = true;
  $('dyDown').hidden = dist(r.pts[0], r.pts.at(-1)) < 500;
  $('dyPace').textContent = `時間以「${p[0]}」腳程估計，不含休息。選一天之後，點估時可以切換腳程。`;
  $('dyList').replaceChildren(...(d.length ? c.slice(1).map((b, i) => {
    const v = between(r, c[i], b), el = document.createElement('div'), day = document.createElement('span'), t = document.createElement('span'), n = document.createElement('strong'), s = document.createElement('small');
    el.className = 'item'; day.className = 'day'; day.textContent = `D${i + 1}`;
    const loops = loopsOf(i), only = loops.length && !(current().bases || []).some(s => s.from > c[i] - 1 && s.to < b + 1), names = loops.map(x => x.name).join('＋');
    n.textContent = only ? names : `${i ? d[i - 1].name : '起點'} → ${d[i]?.name || '終點'}`;
    s.textContent = (only ? `從${(d[i] || d[i - 1]).name}出發，當天返回。` : loops.length ? `加走 ${names}。` : '') + `${km(v.km).join(' ')}` + (r.max == null ? '' : `，爬升 ${Math.round(v.up)} m，下降 ${Math.round(v.down)} m`) + `，約\u00a0${clock(v.est)}`;
    t.append(n, s); el.append(day, t);
    const tops = baiyue ? peaksOn({ segs: [part(r, c[i], b)] }) || [] : [];
    if (tops.length) { const p = document.createElement('small'); p.className = 'tops'; p.textContent = '百岳：' + tops.map(n => baiyue.peaks[n - 1][0]).join('、'); t.append(p); }
    const acts = document.createElement('div'), link = (label, fn, cls = 'link') => { const x = document.createElement('button'); x.className = cls; x.textContent = label; x.onclick = fn; acts.append(x); };
    acts.className = 'acts';
    const turn = detour(i);
    if (turn) { const w = document.createElement('small'); w.className = 'turn'; w.textContent = `這天會先從${turn.name}繞 ${km(turn.len).join(' ')} 回到${turn.name}，再往前走。`; t.append(w); link('改成直接走，不繞', () => dropDetour(turn)); }
    if (d[i]) link('＋多住一晚', () => openSide(d[i], 'night'));
    link('＋同一天走別條路線', () => openSide(d[i] || d[i - 1], d[i] ? 'end' : 'start'));
    if (loops.length) for (const x of loops) link(loops.length > 1 || !only ? `移除${x.name}` : '移除', () => dropSide(x), 'link danger');
    else if (d[i]) link('移除', () => dropNight(d[i]), 'link danger');
    t.append(acts);
    return el;
  }) : []));
  const list = await camps(), box = $('dyCamps');
  box.replaceChildren(...list.map(k => {
    const el = document.createElement('label'), i = document.createElement('input'), t = document.createElement('span'), n = document.createElement('strong'), s = document.createElement('small'), q = atDistance(r, k.at);
    el.className = 'item'; i.type = 'checkbox'; i.checked = d.some(x => near(x.at, k.at)); n.textContent = k.name;
    s.textContent = `${k.what}，距起點 ${km(k.at).join(' ')}` + (q.ele == null ? '' : `，${Math.round(q.ele)} m`);
    i.onchange = () => putDays(i.checked ? [...d, { at: k.at, name: k.name }] : d.filter(x => !near(x.at, k.at)));
    t.append(n, s); el.append(i, t); return el;
  }));
  if (!list.length) box.innerHTML = `<p class="hint">${S.pm.map ? '地圖上沒有找到路線旁的山屋或營地。可以在地圖上點選，或先加「營地」標記。' : '下載魯地圖後，這裡會列出沿線的山屋和營地。'}</p>`;
}
// 已儲存的行程：同一條軌跡可以留好幾種分法，存在軌跡裡
const sameDays = (a, b) => a.length === b.length && a.every((d, i) => Math.abs(d.at - b[i].at) < 1);
// 多路線行程的每一種走法路線都不同，所以連路線一起存在 full 裡
const sameSides = (a = [], b = []) => a.length === b.length && a.every((s, i) => s.name === b[i].name && Math.abs(s.from - b[i].from) < 1 && Math.abs(s.to - b[i].to) < 1);
const inUse = x => { const t = current(); return !!x.full === !!t.combo && sameDays(x.days, days()) && (!x.full || (Math.abs(x.full.len - S.route.length) < 1 && sameSides(x.full.sides, t.sides))); };
const tripText = (d, sides) => `過夜：${stops(d)}` + (sides?.length ? `。加走：${sides.map(s => s.name).join('、')}` : '');
const nights = l => `${l.length + 1} 天 ${l.length} 夜`;
const stops = l => l.map(d => d.name).join(' → ');
function renderTrips() {
  const list = current().trips || [], used = list.find(inUse);
  $('dySavedBox').hidden = !list.length; $('dySave').disabled = !!used; $('dySave').textContent = used ? `已儲存為「${used.name}」` : '儲存行程';
  $('dySaved').replaceChildren(...list.map(x => {
    const el = document.createElement('div'), t = document.createElement('span'), n = document.createElement('strong'), s = document.createElement('small'), acts = document.createElement('div');
    const btn = (label, fn, cls = 'link') => { const b = document.createElement('button'); b.className = cls; b.textContent = label; b.onclick = fn; return b; };
    el.className = 'item'; acts.className = 'acts'; n.textContent = x.name; s.textContent = `${nights(x.days)}，${tripText(x.days, x.full?.sides)}`;
    if (x === used) { const u = document.createElement('span'); u.className = 'using'; u.textContent = '使用中'; acts.append(u); }
    else acts.append(btn('套用', async () => {
      if (days().length && !list.some(inUse) && !await ask('目前的行程還沒儲存，套用後會被取代。要繼續嗎？', '套用', true)) return;
      if (x.full) {
        const f = structuredClone(x.full), t = current(); t.keepDetour = f.keepDetour;
        if (!await putCombo(f.segs, structuredClone(x.days), f.sides, f.bases)) return;
      } else await putDays(structuredClone(x.days));
      toast(`已套用「${x.name}」`);
    }));
    acts.append(btn('刪除', async () => {
      if (!await ask(`刪除行程「${x.name}」？刪除後無法復原。`, '刪除', true)) return;
      await putTrips((current().trips || []).filter(y => y.id !== x.id)); renderTrips();
    }, 'link danger'));
    t.append(n, s, acts); el.append(t); return el;
  }));
}
async function putTrips(list) {
  const t = current(), old = t.trips; t.trips = list;
  try { await tracks.put(t); return true; } catch { t.trips = old; toast('行程沒有存成功，手機儲存空間可能不足'); return false; }
}
function askName(title, value, info = '') {
  const d = $('dlgDayName'); $('dnTitle').textContent = title; $('dnName').value = value; $('dnInfo').textContent = info;
  return new Promise(ok => {
    let v = null;
    $('dnSave').onclick = () => { v = $('dnName').value.trim() || value; d.close(); };
    d.addEventListener('close', () => ok(v), { once: true });
    d.showModal();
  });
}
$('dySave').onclick = async () => {
  const d = structuredClone(days()), base = nights(d), have = (current().trips || []).map(x => x.name); let name = base;
  for (let i = 2; have.includes(name); i++) name = `${base}（${i}）`;
  name = await askName('儲存行程', name, tripText(d, current().sides)); if (!name) return;
  const list = current().trips || [], old = list.find(x => x.name === name);
  if (old && !await ask(`已經有「${name}」，要取代嗎？`, '取代', true)) return;
  const t = current(), full = t.combo && structuredClone({ segs: t.segs, sides: t.sides || [], bases: t.bases || [], len: S.route.length, keepDetour: !!t.keepDetour });
  const x = { id: old?.id || crypto.randomUUID(), name, days: d, time: Date.now(), ...(full && { full }) };
  if (!await putTrips(old ? list.map(y => y === old ? x : y) : [x, ...list])) return;
  renderTrips(); toast(`已儲存行程「${name}」`);
};

/* ---------- 多路線行程：同一個山屋住好幾晚 ---------- */
// 把每天的路線依序接成一條新軌跡，導航、剖面、分天都能照用。
// sides 記錄哪幾段是從山屋出發、當天返回的路線：[{ from, to, name }]
async function dropNight(d) {
  if ((current().sides || []).some(s => Math.abs(s.from - d.at) < 1 || Math.abs(s.to - d.at) < 1)) return toast('這裡接著其他天的路線，請先移除那幾天');
  await putDays(days().filter(x => x !== d));
}
async function putCombo(segs, list, sides, bases = current().bases || []) {
  const t = current(), first = !t.combo;
  const n = { ...(first ? { id: crypto.randomUUID(), name: `${t.name} 多日行程`, wpts: structuredClone(t.wpts), added: Date.now(), cat: null, demEle: t.demEle } : t), combo: true, segs, shown: true, days: list.sort((a, b) => a.at - b.at), sides: sides.sort((a, b) => a.from - b.from), bases, joined: JOIN };
  try { await tracks.put(n); } catch { toast('行程沒有存成功，手機儲存空間可能不足'); return false; }
  if (first) S.tracks.unshift(n); else Object.assign(t, n);
  localStorage.removeItem('progress'); localStorage.removeItem('day'); camps.key = null;
  await activate(n.id); openDays();
  return first ? n.name : true;
}
// 一天是由「原本軌跡的路段」加上幾條「從山屋出發、當天返回的路線」併成的。併的時候會省掉重複的路，
// 所以另外留著每一段完整的點，移除其中一條時才能還原。from、to 都是那一天的範圍，先後順序就是加入的順序：
// 當日路線存在 sides：[{ from, to, name, pts }]，原本的路段存在 bases：[{ from, to, pts }]
const JOIN = 3;
const stateNow = () => { const t = current(); return { r: S.route, days: days(), sides: t.sides || [], bases: t.bases || [] }; };
const cutsOf = st => [0, ...st.days.map(d => d.at), st.r.length];
const inDay = (st, i) => { const c = cutsOf(st); return s => s.from > c[i] - 1 && s.to < c[i + 1] + 1; };
function itemsOf(st, i) {
  const c = cutsOf(st), a = c[i], b = c[i + 1], mine = st.sides.filter(inDay(st, i)), base = st.bases.find(inDay(st, i));
  if (current().joined === JOIN || !mine.length) return [...(base ? [{ base: true, pts: base.pts }] : mine.length ? [] : [{ base: true, pts: part(st.r, a, b) }]), ...mine.map(s => ({ name: s.name, pts: s.pts, side: s }))];
  // 舊版：各段依序相接，沒有另外存完整的點
  const pts = []; let at = a; mine.sort((p, q) => p.from - q.from);
  for (const s of mine) { if (s.from > at + 1) pts.push(...part(st.r, at, s.from)); at = s.to; }
  if (b > at + 1) pts.push(...part(st.r, at, b));
  return [...(pts.length ? [{ base: true, pts }] : []), ...mine.map(s => ({ name: s.name, pts: s.pts || part(st.r, s.from, s.to), side: s }))];
}
// 第 i 天改由 items 併成，後面的行程跟著移動
function rebuildDay(st, i, items) {
  const c = cutsOf(st), from = c[i], to = c[i + 1], base = items.find(x => x.base), loops = items.filter(x => !x.base);
  let pts = base?.pts || loops[0]?.pts || []; for (const x of base ? loops : loops.slice(1)) pts = weave(pts, x.pts);
  const segs = replacePart(st.r, from, to, pts), r = buildRoute({ segs }), delta = r.length - st.r.length;
  const shift = list => list.filter(s => s.to < from + 1 || s.from > to - 1).map(s => s.from > to - 1 ? { ...s, from: s.from + delta, to: s.to + delta } : s);
  return { r, segs, days: st.days.map((d, k) => k < i ? d : { ...d, at: d.at + delta }),
    sides: [...shift(st.sides), ...loops.map(x => ({ name: x.name, pts: x.pts, from, to: to + delta }))],
    bases: [...shift(st.bases), ...(base && loops.length ? [{ pts: base.pts, from, to: to + delta }] : [])] };
}
// how：night 多住一晚；end 當天抵達後再走；start 最後一天出發前先走
async function addSide(at, name, pts, how) {
  let st = stateNow(); const k = st.days.findIndex(x => Math.abs(x.at - at) < 1); if (k < 0) return;
  if (how === 'night') {
    const segs = replacePart(st.r, at, at, pts), len = buildRoute({ segs }).length - st.r.length, move = s => s.from > at - 1 ? { ...s, from: s.from + len, to: s.to + len } : s;
    st = { segs, days: [...st.days.map(d => d.at > at + 1 ? { ...d, at: d.at + len } : d), { at: at + len, name: st.days[k].name }], sides: [...st.sides.map(move), { from: at, to: at + len, name, pts }], bases: st.bases.map(move) };
  } else {
    const i = how === 'end' ? k : k + 1, n = rebuildDay(st, i, [...itemsOf(st, i), { name, pts }]);
    if (n.r.length - st.r.length < 30) return toast(`D${i + 1} 本來就會經過「${name}」，不用再加`);
    st = n;
  }
  const made = await putCombo(st.segs, st.days, st.sides, st.bases);
  if (!made) return;
  toast(typeof made === 'string' ? `已另存為「${made}」，原本的軌跡不變` : `已加入「${name}」`);
  if (how === 'night') await askDetour();
}
async function dropSide(s) {
  const st = stateNow(), c = cutsOf(st), i = c.findIndex((x, k) => s.from > x - 1 && s.to < c[k + 1] + 1), left = itemsOf(st, i).filter(x => x.side !== s);
  if (!await ask(left.length ? `移除「${s.name}」？其他路線會保留。` : `移除「${s.name}」這一天？`, '移除', true)) return;
  const n = rebuildDay(st, i, left); if (!left.length) n.days.splice(i, 1);
  await putCombo(n.segs, n.days, n.sides, n.bases);
}
// 舊版存的行程，每段之間會先回山屋；開啟時改接成在岔路口直接轉
async function straighten() {
  const t = current(); if (!t?.combo || t.joined === JOIN) return false;
  let st = stateNow(); const was = st.r.length, n = st.days.length;
  for (let i = 0; i <= n; i++) { const items = itemsOf(st, i); if (items.some(x => !x.base)) st = rebuildDay(st, i, items); }
  if (!st.segs) { t.joined = JOIN; await tracks.put(t); return false; }
  if (!await putCombo(st.segs, st.days, st.sides, st.bases)) return false;
  const less = was - S.route.length; if (less > 50) toast(`已改成在岔路口直接轉，不先回山屋，全程少走 ${km(less).join(' ')}`);
  return true;
}
// 原本的軌跡離開山屋後，又繞回同一個山屋才繼續走。沒有就回傳 null
function detour(i) {
  if (!i || !current().combo) return null;
  const st = stateNow(), items = itemsOf(st, i), k = items.findIndex(x => x.base); if (k < 0) return null;
  const r = buildRoute({ segs: [items[k].pts] }), ps = passesAt(r, r.pts[0], 300).filter(p => p.off < 80 && p.at > 500 && r.length - p.at > 300); if (!ps.length) return null;
  const to = Math.max(...ps.map(p => p.at));
  return { i, len: to, pts: part(r, 0, to), rest: part(r, to, r.length), name: st.days[i - 1].name };
}
const detourPeaks = x => (baiyue && peaksOn({ segs: [x.pts] }) || []).map(n => baiyue.peaks[n - 1][0]);
async function dropDetour(x) {
  const st = stateNow(), items = itemsOf(st, x.i); items.find(y => y.base).pts = x.rest;
  const n = rebuildDay(st, x.i, items); if (await putCombo(n.segs, n.days, n.sides, n.bases)) toast(`已改成從${x.name}直接走，少了 ${km(st.r.length - n.r.length).join(' ')}`);
}
// 加完一晚後，問剩下的那段繞行還要不要走
async function askDetour() {
  const t = current(); if (!t.combo || t.keepDetour) return;
  for (let i = 1; i < cuts().length - 1; i++) {
    const x = detour(i); if (!x) continue;
    const top = detourPeaks(x), last = i === cuts().length - 2;
    if (await ask(`原本的軌跡離開${x.name}後，會先繞 ${km(x.len).join(' ')}${top.length ? `（${top.join('、')}）` : ''}回到${x.name}，才${last ? '走到終點' : '繼續往前'}。D${i + 1} 要怎麼走？`, last ? '直接走到終點' : '直接往前走', false, '保留這段繞行')) return dropDetour(x);
    if (S.active !== t.id) return;
    t.keepDetour = true; await tracks.put(t); return;
  }
}
$('dyDown').onclick = async () => {
  const r = S.route, end = r.length, near = (await camps()).filter(c => end - c.at < 500).at(-1), p = r.pts.at(-1);
  const hut = near?.name || S.marks.find(m => ['營地', '山屋'].includes(m.type) && dist(p, [m.lon, m.lat]) < 300)?.name || current().wpts.find(w => dist(p, [w.lon, w.lat]) < 300)?.name || '折返點';
  const segs = replacePart(r, end, end, []); segs.at(-1).push(...part(r, end, 0));   // 走回起點就結束，不再接回山屋
  const made = await putCombo(segs, [...days(), { at: end, name: hut }], current().sides || []);
  if (made) toast(typeof made === 'string' ? `已另存為「${made}」，原本的軌跡不變` : '已加上原路返回');
};
let sideAt = null;
function openSide(d, how) {
  const a = atDistance(S.route, d.at), p = [a.lon, a.lat]; sideAt = { id: S.active, at: d.at, name: d.name, p, how };
  $('sdTitle').textContent = how === 'night' ? '多住一晚' : '同一天走別條路線';
  $('sdInfo').textContent = how === 'night' ? `從${d.name}出發，當天返回。原本接下來的行程會往後延一天。` : '會從當天路線上最近的岔路口轉過去再回來，不必先回山屋。天數不變。';
  const list = sideChoices(p);
  $('sdList').replaceChildren(...list.map(o => {
    const b = document.createElement('button'), t = document.createElement('span'), n = document.createElement('strong'), s = document.createElement('small'), i = document.createElement('span');
    b.className = 'item'; n.textContent = o.name; s.textContent = `${o.what}，${km(o.len).join(' ')}${o.up == null ? '' : `，爬升 ${Math.round(o.up)} m`}` + (o.peaks.length > 1 ? `。經過：${o.peaks.join('、')}` : '');
    t.append(n, s); b.append(i, t); i.hidden = true; b.onclick = () => { $('dlgSide').close(); addSide(d.at, o.name, o.pts, how); };
    return b;
  }));
  if (!list.length) $('sdList').innerHTML = '<p class="hint">沒有其他軌跡經過這裡（300 公尺內）。可以在地圖上規劃，或先匯入 GPX。</p>';
  $('dlgSide').showModal();
}
// 現有軌跡中，從這個山屋出發又回到這裡的走法。一天超過 40 公里的不列
const DAY_MAX = 40000;
function sideChoices(p) {
  const out = [], near = baiyue ? baiyue.peaks.filter(k => dist(p, [k[2], k[3]]) < DAY_MAX / 2) : [];
  const make = (name, what, pts) => {
    const q = buildRoute({ segs: [pts] }), peaks = baiyue ? (peaksOn({ segs: [pts] }) || []).map(n => baiyue.peaks[n - 1][0]) : [];
    return { name, what, pts, len: q.length, up: q.max == null ? null : q.up.at(-1), peaks };
  };
  // 來回附近的百岳：在所有軌跡接成的路網上找最短的走法，不照原軌跡的先後順序繞
  const tops = [], src = S.tracks.filter(t => t.segs.length && !t.combo);
  shortest(src, p, near.map(k => [k[2], k[3]]), DAY_MAX / 2).forEach((pts, i) => {
    if (!pts || pts.length < 2) return;
    const o = make(near[i][0], `來回${near[i][0]}`, [...pts, ...[...pts].reverse()]); if (o.len > 300) tops.push(o);
  });
  for (const t of src) {
    if (!t.segs.some(s => s.some(q => Math.abs(q[1] - p[1]) < .02 && Math.abs(q[0] - p[0]) < .02))) continue;
    const r = buildRoute(t), ps = passesAt(r, p).filter(x => x.off < 300).map(x => x.at).sort((a, b) => a - b); if (!ps.length) continue;
    const back = (a, b) => { const x = part(r, a, b); return [...x, ...[...x].reverse()]; };
    const add = (what, len, pts) => { if (len < 500 || len > DAY_MAX) return; const o = make(t.name, what, pts()); if (!t.baiyue || o.peaks.length > 1) out.push(o); };
    ps.slice(1).forEach((b, i) => add('從這裡出發再回來的路段', b - ps[i], () => part(r, ps[i], b)));
    if (t.baiyue) continue;   // 內建路線都以百岳為目的地，其他走法上面已經涵蓋
    if (dist(r.pts[0], r.pts.at(-1)) > 500) {
      add('走到軌跡終點，原路返回', (r.length - ps.at(-1)) * 2, () => back(ps.at(-1), r.length));
      add('走到軌跡起點，原路返回', ps[0] * 2, () => back(ps[0], 0));
    }
  }
  return [...tops.sort((a, b) => a.len - b.len), ...out.sort((a, b) => a.len - b.len)];
}
$('sdPlan').onclick = async () => { $('dlgSide').close(); $('dlgDays').close(); await startPlan(null, sideAt); };
async function planSide() {
  const p = S.plan, s = p.side;
  if (S.active !== s.id || !S.route || !days().some(d => Math.abs(d.at - s.at) < 1)) return toast('原本的行程已經改變，請取消後重新加入');
  const n = (current().sides || []).length, back = dist(p.via[0], p.via.at(-1)) > 60, pts = planSeg(), w = planWarn(p.legs);
  const name = await askName('當天路線', `路線 ${String.fromCharCode(65 + n % 26)}`, (back ? '會加上原路返回。' : '') + (w ? `其中 ${w}。` : '')); if (!name || S.plan !== p) return;
  S.plan = null; planned();
  await addSide(s.at, name, back ? [...pts, ...[...pts].reverse()] : pts, s.how);
}
const openDays = $('btnDays').onclick = async () => {
  if (await straighten()) return;
  wantDays = Math.max(2, days().length + 1); $('dyCamps').textContent = ''; renderDays(); show('dlgDays'); };
$('dyLess').onclick = () => { wantDays = Math.max(2, wantDays - 1); $('dyN').textContent = wantDays; };
$('dyMore').onclick = () => { wantDays = Math.min(15, wantDays + 1); $('dyN').textContent = wantDays; };
$('dyAuto').onclick = async () => {
  if (days().length && !await ask('要用自動分配取代目前的過夜點嗎？', '取代')) return;
  const r = S.route, T = r.est.at(-1), list = await camps(), out = [], one = T / wantDays;
  for (let i = 1, prev = 0; i < wantDays; i++) {
    const goal = one * i, est = at => atDistance(r, at).est;
    // 附近有山屋或營地就選它，否則選時間剛好的位置
    let pick = list.filter(c => c.at > prev + 500 && Math.abs(est(c.at) - goal) < one * .35).sort((a, b) => Math.abs(est(a.at) - goal) - Math.abs(est(b.at) - goal))[0];
    if (!pick) { let k = r.est.findIndex(e => e >= goal); if (k < 1) k = 1; const at = r.cum[k - 1] + (r.cum[k] - r.cum[k - 1]) * ((goal - r.est[k - 1]) / (r.est[k] - r.est[k - 1] || 1)); pick = { at, name: `${(at / 1000).toFixed(1)} km 處` }; }
    if (pick.at <= prev) continue;
    out.push({ at: pick.at, name: pick.name }); prev = pick.at;
  }
  await putDays(out);
  if (out.some(d => / km 處$/.test(d.name))) toast('有些過夜點附近沒有山屋或營地，只是依時間切開。請確認能不能紮營');
};
$('dyPick').onclick = () => { S.dayPick = true; S.day = null; S.range = null; S.pick = null; S.inspect = null; S.open = true; setData('range', rangeData()); $('dlgDays').close(); setFollow(0); render(); };
$('dyClear').onclick = async () => { if (await ask('清除這條軌跡的分天？', '清除', true)) putDays([]); };
async function addNight(ats) {
  const d = days(), r = S.route, free = ats.filter(a => !(current().sides || []).some(s => a > s.from - 100 && a < s.to + 100) && a > 300 && a < r.length - 300 && !d.some(x => Math.abs(x.at - a) < 100));
  if (!free.length) return toast('這裡已經是過夜點、當日來回的路段，或太靠近起點、終點');
  const at = free[0], c = (await camps()).filter(x => Math.abs(x.at - at) < 200).sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0];
  S.dayPick = false; await putDays([...d, { at, name: c?.name || `${(at / 1000).toFixed(1)} km 處` }]); show('dlgDays');
  if (ats.length > 1) toast(`路線會經過這裡 ${ats.length} 次，這次加在 ${(at / 1000).toFixed(1)} km 處`);
}

/* ---------- 避免整個網頁被放大 ---------- */
// iPhone 會忽略 user-scalable=no，所以另外擋掉手勢。地圖自己的雙指縮放用的是觸控事件，不受影響
for (const e of ['gesturestart', 'gesturechange']) document.addEventListener(e, x => x.preventDefault(), { passive: false });
document.addEventListener('touchmove', e => { if (e.touches.length > 1 && !e.target.closest?.('#map') && e.cancelable) e.preventDefault(); }, { passive: false });
// 萬一還是被放大（例如系統的輔助使用功能），自動縮回原來大小
if (window.visualViewport) {
  const meta = document.querySelector('meta[name=viewport]'), base = meta.content; let t;
  const fix = () => { clearTimeout(t); t = setTimeout(() => {
    if (visualViewport.scale < 1.05) return;
    meta.content = base + ',minimum-scale=1'; requestAnimationFrame(() => setTimeout(() => { meta.content = base; window.scrollTo(0, 0); }, 60));
  }, 350); };
  visualViewport.addEventListener('resize', fix); addEventListener('pageshow', fix); document.addEventListener('focusout', fix);
}

/* ---------- 離線搜尋 ---------- */
const PLACE = ['山頭', '山屋', '營地', '水源', '通訊點', '地名', '步道', '地點'];
const plain = s => s.replace(/台/g, '臺').replace(/\s+/g, '').toLowerCase();
const NAMES_V = 3;   // 收集規則改變時加一，舊索引會在背景重建
const names = { map: null, v: 0, list: [], busy: false, done: 0 };
// 第一次搜尋時從魯地圖建立地名索引，存進手機；換了地圖檔才重建
async function indexNames() {
  if (!S.pm.map || names.busy || (names.map === S.files.map.name && names.v === NAMES_V)) return;
  if (await loadNames() && names.v === NAMES_V) return renderSearch();
  if (names.busy) return;
  const map = S.files.map.name, old = names.map === map && names.list.length > 0, fresh = [];   // 重建時先沿用舊的
  names.busy = true; names.done = 0; if (!old) names.list = []; renderSearch();
  const w = new Worker('search-worker.js'), end = msg => { w.terminate(); names.busy = false; if (msg && !old) { toast(msg); $('sHint').textContent = msg; } };
  w.onerror = () => end('這個瀏覽器無法建立地名索引。仍可搜尋百岳、軌跡和標記');
  w.onmessage = ({ data }) => {
    if (data.error) return end('建立地名索引失敗：' + data.error);
    if (S.files.map?.name !== map) return end();
    for (const x of data.add) (old ? fresh : names.list).push([...x, plain(x[0])]);
    names.done = data.done / data.total;
    if (data.end) { end(); if (old) names.list = fresh; names.map = map; names.v = NAMES_V; kv.set('names', { map, v: NAMES_V, list: names.list.map(x => x.slice(0, 5)) }).catch(() => {}); if (S.route) render(); }
    renderSearch(!data.end);
  };
  w.postMessage({ name: map, box: [117.9, 21.5, 122.7, 26.6] });
}
// 讀回已經建好的索引，不會重新建立
async function loadNames() {
  if (!S.pm.map || names.busy) return false; const map = S.files.map.name; if (names.map === map) return true;
  const old = await kv.get('names').catch(() => null); if (old?.map !== map || names.busy) return false;
  names.map = map; names.v = old.v || 1; names.list = old.list.map(x => [...x, plain(x[0])]); return true;
}
function findPlaces(text) {
  const c = text.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (c) { let [a, b] = [+c[1], +c[2]]; if (a > 90) [a, b] = [b, a]; return inMap(b, a) ? [{ name: `${a.toFixed(5)}, ${b.toFixed(5)}`, what: '座標（緯度, 經度）', lon: b, lat: a, away: null }] : []; }
  const q = plain(text), out = []; if (!q) return out;
  const m = S.map?.getCenter(), here = S.fix && inMap(S.fix.lon, S.fix.lat) ? [S.fix.lon, S.fix.lat] : m ? [m.lng, m.lat] : [120.97, 23.7];
  const add = (name, key, what, order, lon, lat, ele, go) => {
    const i = key.indexOf(q); if (i < 0) return;
    out.push({ name, what, lon, lat, ele, go, away: lon == null ? 0 : dist(here, [lon, lat]), rank: (key === q ? 0 : i === 0 ? 1 : 2) * 10 + order });
  };
  for (const k of S.marks) add(k.name, plain(k.name + k.type), '我的標記', 0, k.lon, k.lat, k.ele);
  for (const [n, e, lon, lat] of baiyue?.peaks || []) add(n, plain(n), '百岳', 1, lon, lat, e);
  for (const t of S.tracks) add(t.name, plain(t.name), t.baiyue ? '百岳路線' : '我的軌跡', 3, null, null, null, () => activate(t.id, true));
  for (const [n, k, lon, lat, e, key] of names.list) add(n, key, PLACE[k], [2, 2, 3, 3, 4, 4, 5, 6][k], lon, lat, e);
  out.sort((a, b) => a.rank - b.rank || a.away - b.away);
  // 百岳和地圖上的山頭常是同一座，只留一筆
  const kept = [];
  for (const x of out) { if (kept.length >= 60) break; if (x.lon != null && kept.some(y => y.lon != null && y.name === x.name && dist([x.lon, x.lat], [y.lon, y.lat]) < 400)) continue; kept.push(x); }
  return kept;
}
function renderSearch(quiet) {
  if (!$('dlgSearch').open) return;
  const text = $('sq').value, hit = findPlaces(text);
  $('sHint').textContent = names.busy ? `正在建立地名索引 ${Math.floor(names.done * 100)}%，只需要做一次。建立中就可以搜尋，結果會陸續增加`
    : !S.pm.map ? '還沒有魯地圖，目前只能搜尋百岳、軌跡和標記' : names.list.length ? `可搜尋 ${names.list.length.toLocaleString()} 個地名，不需要網路` : '';
  if (quiet && !text.trim()) return;
  $('sList').replaceChildren(...hit.map(x => {
    const b = document.createElement('button'), t = document.createElement('span'), n = document.createElement('strong'), s = document.createElement('small'), i = document.createElement('span');
    b.className = 'item'; i.hidden = true; n.textContent = x.name;
    s.textContent = [x.what, x.ele == null ? '' : `${Math.round(x.ele)} m`, x.away == null || x.lon == null ? '' : `${S.fix ? '離我' : '離地圖中心'} ${km(x.away).join(' ')}`].filter(Boolean).join('，');
    t.append(n, s); b.append(i, t);
    b.onclick = () => {
      $('sq').blur(); $('dlgSearch').close(); if (x.go) return S.plan ? toast('規劃中不能切換軌跡，請先儲存或取消') : x.go();
      setFollow(0); S.map.stop(); S.map.easeTo({ center: [x.lon, x.lat], zoom: Math.max(14.5, S.map.getZoom()), duration: 600 });
      if (!S.plan) showSpot(x.lon, x.lat, x.what.startsWith('座標') ? '' : x.name);
    };
    return b;
  }));
  if (!hit.length && text.trim()) $('sList').innerHTML = `<p class="hint">找不到「<span></span>」。試試較短的關鍵字。</p>`, $('sList').querySelector('span').textContent = text.trim();
}
$('sq').oninput = () => renderSearch();
$('btnSearch').onclick = () => { show('dlgSearch'); $('sq').focus(); $('sq').select(); renderSearch(); indexNames(); };

/* ---------- 下方面板 ---------- */
function render() {
  renderSpot();
  const t = current(), r = S.route, st = $('status');
  $('btnSheet').hidden = !r && !S.fix && !S.plan;
  const closed = !S.open && !$('btnSheet').hidden;
  $('btnSheet').setAttribute('aria-expanded', !closed); $('btnSheet').setAttribute('aria-label', closed ? '展開面板' : '收起面板');
  $('btnSheet').firstElementChild.textContent = closed ? '展開' : '收起';
  $('sheet').className = closed ? 'closed' : !r ? '' : !S.profile ? 'mini' : S.profileH < 60 ? 'mid' : '';
  $('trackHint').hidden = !t;
  $('trackName').textContent = t ? t.name : S.tracks.length ? '選擇軌跡' : '選擇或匯入軌跡';
  $('nav').hidden = !r || !!S.plan; $('planBox').hidden = !S.plan; $('btnMark').hidden = !!S.plan;
  const age = S.fix ? (Date.now() - S.fix.time) / 1000 : 0;
  const stale = S.watch != null && S.fix && age > STALE;
  let msg = '', bad = false;
  if (stale) { msg = `位置是 ${age < 90 ? Math.round(age) + ' 秒' : Math.round(age / 60) + ' 分鐘'}前的，正在重新定位`; bad = true; }
  else if (S.gpsErr && !S.fix) msg = S.gpsErr;
  else if (!S.fix) msg = S.watch != null ? '正在定位…' : !S.pm.map && S.booted ? '還沒有離線地圖，按右上角下載圖示加入' : '按右下角箭頭開始定位';
  else if (!inMap(S.fix.lon, S.fix.lat)) msg = '目前位置在台灣以外，不在地圖範圍內';
  else if (r && S.far != null && S.far >= 2000) msg = `距離${dayRoute() || '這條軌跡'} ${km(S.far).join(' ')}`;
  else if (r && S.fix.acc > OFF_ROUTE) msg = `定位精度低（±${Math.round(S.fix.acc)} m），無法判斷是否偏離`;
  else if (r && S.at && S.at.off > OFF_ROUTE) { msg = `偏離${dayRoute() || '軌跡'} ${km(S.at.off).join(' ')}`; bad = true; }
  else if (r && S.at) msg = dayRoute() ? `在${dayRoute()}上，已走 ${km(S.at.at - S.range[0]).join(' ')}` : `在軌跡上，已走 ${km(S.at.at).join(' ')}`;
  else msg = `已定位，精度 ±${Math.round(S.fix.acc)} m`;
  if (S.dayPick && !stale) { msg = '在軌跡上點過夜的地點'; bad = false; }
  if (S.plan && !bad) msg = S.plan.busy ? '正在找步道…' : S.plan.side && S.plan.via.length ? `從${S.plan.side.name}出發，點要去的地方` : !S.plan.via.length ? '點地圖上的起點' : S.plan.via.length === 1 ? '再點下一個要經過的地點' : `已選 ${S.plan.via.length} 點，可繼續點下一點`;
  if (S.pick && !stale) { msg = S.pick.length ? '再點第二點（B）' : '在軌跡或剖面圖上點第一點（A）'; bad = false; }
  // 面板收起時，點地圖軌跡的結果改顯示在這一行；警示優先
  if (closed && r && S.inspect != null && !bad && !S.pick) {
    const p = atDistance(r, S.inspect);
    msg = `此處${p.ele == null ? '' : ` ${Math.round(p.ele)} m`}，${S.day ? '距終點' : S.range ? '距 B 點' : '距起點'} ${km(S.range ? S.range[1] - S.inspect : S.inspect).join(' ')}`;
  }
  if (st.textContent !== msg) st.textContent = msg;
  st.className = bad ? stale ? 'bad stale' : 'bad' : '';
  me?.getElement().classList.toggle('old', !!stale);
  if (S.fix) { $('coordRow').hidden = !!S.plan; $('gpsOff').hidden = (!!native && !native.stopLocation) || S.rec?.state === 'on'; $('coord').textContent = `${S.fix.lat.toFixed(5)}, ${S.fix.lon.toFixed(5)}（±${Math.round(S.fix.acc)} m）複製座標`; }
  if (S.plan) return void (closed || renderPlan());
  if (!r || closed) return;
  renderDayBar();
  const look = S.inspect != null ? atDistance(r, S.inspect) : null, end = r.up.at(-1);
  const noE = r.max == null;
  const climb = (name, up, down) => {
    num('nUp', noE ? ['–'] : [Math.round(up), 'm']); $('lUp').textContent = name + '爬升';
    num('nDown', noE ? ['–'] : [Math.round(down), 'm']); $('lDown').textContent = name + '下降';
  };
  let pace = false;
  if (look) {
    // 選了兩點時，改顯示到 B 點還有多遠
    num('nLeft', km(S.range ? S.range[1] - S.inspect : S.inspect)); $('lLeft').textContent = S.day ? `距 D${S.day} 終點` : S.range ? '距 B 點' : '距起點';
    const v = S.range ? between(r, S.inspect, S.range[1]) : look;
    climb(S.day ? '到終點' : S.range ? '到 B ' : '累計', v.up, v.down);
    num('nEle', look.ele == null ? ['–'] : [Math.round(look.ele), 'm']); $('lEle').textContent = '該點海拔';
  } else if (S.range) {
    // 人在這一天的路段上時，改顯示到當天終點還剩多少
    const live = S.day && S.at && S.at.at > S.range[0] && S.at.at < S.range[1];
    const v = between(r, live ? S.at.at : S.range[0], S.range[1]);
    if (S.day) v.time = null;
    num('nLeft', km(v.km)); $('lLeft').textContent = S.day ? `D${S.day} ${live ? '剩餘' : '距離'}` : 'A 到 B 距離';
    climb(live ? '剩餘' : '總', v.up, v.down);
    pace = v.time == null;
    num('nEle', [clock(v.time ?? v.est)]); $('lEle').textContent = pace ? `估時・${PACES[S.pace][0]}` : '紀錄時間';
  } else {
    const a = S.at ? atDistance(r, S.at.at) : null;
    num('nLeft', km(r.length - (S.at?.at ?? 0))); $('lLeft').textContent = a ? '剩餘距離' : '總距離';
    climb(a ? '剩餘' : '總', end - (a?.up ?? 0), r.down.at(-1) - (a?.down ?? 0));
    const gps = S.fix?.ele;
    const e = gps ?? a?.ele ?? r.max;
    num('nEle', e != null ? [Math.round(e), 'm'] : ['–']);
    $('lEle').textContent = gps != null ? 'GPS 海拔' : a?.ele != null ? '軌跡海拔' : '最高海拔';
  }
  renderAheadBar();
  $('cell3').className = pace ? 'pace' : '';
  $('btnProfile').setAttribute('aria-expanded', S.profile);
  $('grip').hidden = $('pInfo').hidden = !S.profile || r.max == null;
  $('btnPick').hidden = !S.profile && !S.dayPick; $('btnDays').hidden = !S.profile; $('btnDays').className = days().length ? 'on' : '';
  setProfileH(S.profileH);
  $('btnPick').textContent = S.dayPick ? '取消' : S.range ? '全程' : S.pick ? '取消' : '選兩點'; $('btnPick').className = S.pick || S.dayPick ? 'on' : '';
  $('profile').hidden = !S.profile || r.max == null; $('noEle').hidden = !S.profile || r.max != null;
  if (S.profile && r.max != null) drawProfile(r);
}
$('coord').onclick = async () => {
  const s = `${S.fix.lat.toFixed(6)}, ${S.fix.lon.toFixed(6)}`;
  try { await copyText(s); toast('已複製座標（WGS84）：' + s); } catch { toast('WGS84：' + s); }
};

$('btnSheet').onclick = () => { S.open = !S.open; kv.set('open', S.open); render(); };
$('btnProfile').onclick = () => { S.profile = !S.profile; kv.set('profile', S.profile); render(); };

// 拉動把手調整剖面高度；往上拉變高，往下拉變矮
const maxH = () => Math.max(80, Math.min(300, innerHeight * .4));
function setProfileH(h) {
  h = Math.round(Math.max(38, Math.min(maxH(), h)));
  $('profile').style.height = h + 'px'; $('grip').setAttribute('aria-valuenow', h);
  return h;
}
{
  const g = $('grip');
  let y0 = 0, h0 = 0;
  const end = () => { if (!S.sizing) return; S.sizing = false; kv.set('profileH', S.profileH); S.pad?.(); };
  g.onpointerdown = e => { S.sizing = true; y0 = e.clientY; h0 = $('profile').clientHeight; try { g.setPointerCapture(e.pointerId); } catch {} };
  g.onpointermove = e => { if (S.sizing) { S.profileH = setProfileH(h0 + y0 - e.clientY); render(); } };
  g.onpointerup = g.onpointercancel = end;
  g.onkeydown = e => {
    const d = { ArrowUp: 20, ArrowDown: -20 }[e.key]; if (!d) return;
    e.preventDefault(); S.profileH = setProfileH(S.profileH + d); kv.set('profileH', S.profileH); render();
  };
}

const P = { l: 44, r: 12, t: 23, b: 17 };
const nice = (span, n) => { const s = span / n, p = 10 ** Math.floor(Math.log10(s)); return [1, 2, 5, 10].map(k => k * p).find(v => v >= s); };
function drawProfile(r) {
  const c = $('profile'), w = c.clientWidth, h = c.clientHeight, dpr = devicePixelRatio || 1;
  if (!w) return;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  // 圖很矮時只畫曲線，高度數字改放在標題列
  const [d0, d1] = S.range || [0, r.length || 1], inR = d => d != null && d >= d0 - 1 && d <= d1 + 1;
  const atIn = inR(S.at?.at) ? S.at.at : null;
  const small = h < 90, look = S.inspect ?? atIn, info = $('pInfo');
  P.t = small ? 7 : look != null || S.pick?.length ? 23 : 5; P.b = h < 60 ? 2 : h < 110 ? 17 : 31;
  info.textContent = small && look != null ? `${S.inspect != null ? '此處' : '現在'} ${Math.round(atDistance(r, look).ele)} m` : '';
  info.className = S.inspect != null ? 'look' : '';
  const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i <= 400; i++) { const e = atDistance(r, d0 + (d1 - d0) * i / 400).ele; mn = Math.min(mn, e); mx = Math.max(mx, e); }
  if (!S.range) { mn = r.min; mx = r.max; }
  const span = Math.max(S.range ? 40 : 100, mx - mn), lo = mn - span * .06, hi = mn + span * 1.04, len = d1 - d0;
  const x = d => P.l + (d - d0) / len * (w - P.l - P.r), y = e => h - P.b - (e - lo) / (hi - lo) * (h - P.t - P.b);
  g.font = '12px -apple-system,"PingFang TC",sans-serif'; g.fillStyle = '#586860'; g.strokeStyle = '#d3d3c4'; g.lineWidth = 1; g.textBaseline = 'middle'; g.textAlign = 'right';
  const ey = nice(hi - lo, h < 90 ? 2 : h < 160 ? 3 : 5);
  for (let e = Math.ceil(lo / ey) * ey; e <= hi; e += ey) { g.beginPath(); g.moveTo(P.l, y(e)); g.lineTo(w - P.r, y(e)); g.stroke(); if (y(e) < h - 6 && y(e) > 6) g.fillText(e, P.l - 6, y(e)); }
  g.textBaseline = 'alphabetic'; g.textAlign = 'center';
  const dx = nice(len / 1000, 5);
  if (P.b > 10) for (let d = 0; d <= len / 1000 + 1e-9; d += dx) { const X = x(d0 + d * 1000); if (X >= w - 32) continue;
    g.fillText(+d.toFixed(2), X, h - P.b + 14);
    // 刻度下方是從起點（或 A 點）算起的時間
    if (P.b > 20 && X < w - 50) { const v = between(r, d0, d0 + d * 1000); g.fillText(clock(v.time ?? v.est), X, h - 3); }
  }
  g.textAlign = 'right'; if (P.b > 10) g.fillText('km', w - 2, h - P.b + 14);
  if (P.b > 20) g.fillText('時間', w - 2, h - 3);
  // 每個像素取一個點，長軌跡也不會慢
  const line = [];
  for (let X = P.l; X <= w - P.r; X++) line.push([X, y(atDistance(r, d0 + (X - P.l) / (w - P.l - P.r) * len).ele)]);
  const area = (a, b, col) => {
    const s = line.filter(p => p[0] >= a && p[0] <= b); if (s.length < 2) return;
    g.beginPath(); g.moveTo(s[0][0], h - P.b); s.forEach(p => g.lineTo(...p)); g.lineTo(s.at(-1)[0], h - P.b); g.fillStyle = col; g.fill();
  };
  const at = S.at ? Math.max(P.l, Math.min(w - P.r, x(S.at.at))) : P.l;
  area(P.l, at + 1, '#c9cabb'); area(at, w, '#e4ff00');
  g.beginPath(); line.forEach((p, i) => i ? g.lineTo(...p) : g.moveTo(...p)); g.strokeStyle = '#17241f'; g.lineWidth = 2; g.lineJoin = 'round'; g.stroke();
  // 每天的分界
  if (!S.range) for (const d of days()) { g.beginPath(); g.moveTo(x(d.at), P.t - 4); g.lineTo(x(d.at), h - P.b); g.setLineDash([4, 3]); g.strokeStyle = '#0b62d6'; g.lineWidth = 2; g.stroke(); g.setLineDash([]); }
  g.textAlign = 'center';
  const mark = (d, col, name) => {
    const lit = col === '#39ff14', edge = lit ? '#17241f' : col;   // 螢光綠底要配深色字和線
    const e = atDistance(r, d).ele, X = x(d), Y = y(e), s = `${name} ${Math.round(e)} m`;
    g.font = '700 14px -apple-system,"PingFang TC",sans-serif';
    const m = g.measureText(s).width / 2 + 8, c = Math.max(m, Math.min(w - m, X));
    if (name && !small) {
      g.fillStyle = col; g.beginPath(); g.roundRect(c - m, 0, m * 2, 21, 6); g.fill();
      g.fillStyle = lit ? '#17241f' : '#fff'; g.fillText(s, c, 15.5);
    }
    g.beginPath(); g.moveTo(X, small ? 0 : 21); g.lineTo(X, h - P.b); g.strokeStyle = edge; g.lineWidth = 1.5; g.stroke();
    g.beginPath(); g.arc(X, Y, 5, 0, 7); g.fillStyle = col; g.fill(); g.strokeStyle = lit ? '#17241f' : '#fff'; g.lineWidth = 2; g.stroke();
  };
  if (atIn != null) mark(atIn, '#39ff14', S.inspect == null ? '目前位置' : '');
  if (S.inspect != null) mark(S.inspect, '#39ff14', '此處');
  if (S.pick?.length) mark(S.pick[0], '#0b62d6', 'A');
}
{
  const c = $('profile');
  const move = e => {
    const b = c.getBoundingClientRect(), k = (e.clientX - b.left - P.l) / (b.width - P.l - P.r);
    const [d0, d1] = S.range || [0, S.route.length];
    S.inspect = d0 + Math.max(0, Math.min(1, k)) * (d1 - d0); setData('cursor', cursorData()); render();
  };
  // 拉動時「前後有什麼」可能從一行變兩行，先固定高度，手指下的剖面才不會跑掉
  const hold = on => { const x = $('ahead'); x.style.height = on && !x.hidden ? x.offsetHeight + 'px' : ''; };
  c.onpointerdown = e => { hold(true); if (S.spot) tapped = true; S.spot = null; clearTimeout(inspectOff); try { c.setPointerCapture(e.pointerId); } catch {} move(e); };
  c.onpointermove = e => { if (e.buttons) move(e); };
  // 放開後停留幾秒再回到目前位置的數字
  c.onpointerup = () => { hold(); if (S.pick && S.inspect != null) return addPick([S.inspect]); hide(); };
  c.onpointercancel = () => { hold(); hide(); };
  const hide = () => { inspectOff = setTimeout(() => { S.inspect = null; setData('cursor', cursorData()); render(); }, 4000); };
}
addEventListener('resize', render);
setInterval(() => { if (!document.hidden) { backToLive(); render(); } }, 5000);

/* ---------- 啟動 ---------- */
$('btnTracks').onclick = () => { $('q').value = ''; renderTracks(); showTab(tabOf(current()) || S.tab || 'b1'); show('dlgTracks'); };
$('btnLayers').onclick = () => { renderLayers(); show('dlgLayers'); };
$('btnOffline').onclick = () => { renderChecks(); show('dlgOffline'); };
async function registerSW() {
  if (native || !('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('sw.js');
    const offer = w => toast('有新版程式', '更新', () => { w.postMessage('update'); navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true }); });
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w);
        if (w.state === 'activated') renderChecks();
      });
    });
    await navigator.serviceWorker.ready; renderChecks();
  } catch (e) { console.warn('service worker', e); }
}

(async () => {
  try {
    S.files = await kv.get('files') || {};
    S.pack = await kv.get('pack') || null;
    S.theme = await kv.get('theme') || 'style';
    S.layers = await kv.get('layers') || {};
    S.profile = await kv.get('profile') ?? true;
    S.profileH = await kv.get('profileH') ?? 38;
    S.pace = await kv.get('pace') ?? 1;
    S.open = await kv.get('open') ?? true;
    S.tracks = (await tracks.all()).sort((a, b) => b.added - a.added);
    S.active = await kv.get('active') || null;
    S.marks = await kv.get('marks') || []; S.showMarks = await kv.get('showMarks') ?? true; S.recLock = await kv.get('recLock') ?? true;
    S.plan = await kv.get('draft') || null;
    if (current()?.segs.length) S.route = buildRoute(current());
    try { await installRoutes(); } catch (e) { console.error(e); }
    sweep(Object.values(S.files).map(f => f.name));
    await loadArchives();
  } catch (e) { console.error(e); toast('無法讀取手機儲存空間。請不要使用無痕模式'); }
  registerSW();   // 不等地圖，確保離線功能一定會啟動
  try { await initMap(); } catch (e) {
    console.error(e); S.map = null; S.booted = true; render();
    toast('地圖無法顯示，這個瀏覽器可能不支援或關閉了 WebGL');
    return renderChecks();
  }
  S.booted = true;
  if (S.route) { lastDay(); setData('range', rangeData()); }
  render(); drawCompass();
  if (native) syncRoute();
  else try { if (await web.load()) { recScreen(true); startGPS(); toast('已接續剛才的記錄，中斷的時段會留下缺口'); } } catch (e) { console.error(e); }
  pullRec();
  if (S.watch == null && await kv.get('gps').catch(() => 0)) startGPS();
  setTimeout(async () => { if (await loadNames()) { render(); if (names.v !== NAMES_V && S.rec?.state !== 'on') indexNames(); } sweepPhotos().catch(e => console.error(e)); }, 1500);
  await renderChecks();
})();
window.ridge = S;
