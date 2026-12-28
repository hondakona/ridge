// 離線路線規劃：直接讀魯地圖圖磚裡的步道和道路，組成路網後找最短路線。不碰畫面。
import { dist } from './geo.js';

/* ---------- 讀取向量圖磚（MVT） ---------- */
const utf8 = new TextDecoder();
function* fields(b, i, end) {
  const v = () => { let r = 0, m = 1, c; do { c = b[i++]; r += (c & 127) * m; m *= 128; } while (c > 127); return r; };
  while (i < end) {
    const t = v(), w = t & 7, f = t >> 3;
    if (w === 0) yield [f, v()];
    else if (w === 2) { const n = v(); yield [f, i, i + n]; i += n; }
    else if (w === 1) { yield [f, i, i + 8]; i += 8; } else { yield [f, i, i + 4]; i += 4; }
  }
}
function packed(b, i, end) {
  const out = [];
  while (i < end) { let r = 0, m = 1, c; do { c = b[i++]; r += (c & 127) * m; m *= 128; } while (c > 127); out.push(r); }
  return out;
}
export function readTile(buffer, want) {
  const b = new Uint8Array(buffer), view = new DataView(b.buffer, b.byteOffset, b.byteLength), out = {};
  for (const [f, s, e] of fields(b, 0, b.length)) {
    if (f !== 3) continue;
    let name = '', extent = 4096; const keys = [], vals = [], feats = [];
    for (const [g, x, y] of fields(b, s, e)) if (g === 1) { name = utf8.decode(b.subarray(x, y)); break; }
    if (!want.includes(name)) continue;
    for (const [g, x, y] of fields(b, s, e)) {
      if (g === 2) feats.push([x, y]);
      else if (g === 3) keys.push(utf8.decode(b.subarray(x, y)));
      else if (g === 4) {
        let val = null;
        for (const [k, p, q] of fields(b, x, y)) val = k === 1 ? utf8.decode(b.subarray(p, q)) : k === 2 ? view.getFloat32(p, true) : k === 3 ? view.getFloat64(p, true) : k === 6 ? (p % 2 ? -(p + 1) / 2 : p / 2) : k === 7 ? !!p : p;
        vals.push(val);
      } else if (g === 5) extent = x;
    }
    out[name] = { extent, features: feats.map(([x, y]) => {
      const props = {}; let type = 0, lines = [];
      for (const [g, p, q] of fields(b, x, y)) {
        if (g === 2) { const t = packed(b, p, q); for (let i = 0; i < t.length; i += 2) props[keys[t[i]]] = vals[t[i + 1]]; }
        else if (g === 3) type = p;
        else if (g === 4) lines = shape(packed(b, p, q));
      }
      return { type, props, lines };
    }) };
  }
  return out;
}
function shape(c) {
  const out = []; let x = 0, y = 0, cur;
  for (let i = 0; i < c.length;) {
    const op = c[i] & 7; let n = c[i++] >> 3;
    if (op === 7) continue;
    for (; n > 0; n--) { x += (c[i] >> 1) ^ -(c[i] & 1); y += (c[i + 1] >> 1) ^ -(c[i + 1] & 1); i += 2; if (op === 1) out.push(cur = []); cur.push([x, y]); }
  }
  return out;
}

/* ---------- 路網 ---------- */
const TRAIL = new Set(['path', 'footway', 'steps', 'bridleway', 'track', 'byway']);
const ROAD = new Set([...TRAIL, 'cycleway', 'service', 'residential', 'unclassified', 'road', 'living_street', 'pedestrian', 'ford',
  'tertiary', 'secondary', 'primary', 'trunk', 'tertiary_link', 'secondary_link', 'primary_link', 'trunk_link']);
const CAR = new Set(['service', 'residential', 'unclassified', 'road', 'living_street', 'tertiary', 'secondary', 'primary', 'trunk', 'tertiary_link', 'secondary_link', 'primary_link', 'trunk_link']);
const CLOSED = 1, FAINT = 2, STREET = 4, DRIVE = 8;   // DRIVE：汽車能走的道路
const K = 2 ** 27;   // 座標編號用
const weight = f => f & CLOSED ? 3 : f & FAINT ? 1.3 : 1;   // 有得選時，避開封閉和路跡不明的路段

export class Trails {
  // getTile(z, x, y) 回傳解壓後的圖磚內容，沒有就回傳空值
  constructor(getTile, z) { this.getTile = getTile; this.z = z; this.tiles = new Map(); this.nodes = new Map(); this.E = 4096; }
  world(lon, lat) {
    const n = 2 ** this.z * this.E, r = lat * Math.PI / 180;
    return [(lon + 180) / 360 * n, (1 - Math.asinh(Math.tan(r)) / Math.PI) / 2 * n];
  }
  lonlat(x, y) { const n = 2 ** this.z * this.E; return [x / n * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI]; }
  node(x, y) {
    const k = x * K + y; let o = this.nodes.get(k);
    if (!o) this.nodes.set(k, o = { x, y, p: this.lonlat(x, y), adj: [], joined: false });
    return o;
  }
  link(a, b, flag) {
    const len = dist(a.p, b.p), cost = len * weight(flag);
    a.adj.push({ to: b, len, cost, flag }); b.adj.push({ to: a, len, cost, flag });
  }
  tile(tx, ty) {
    const k = tx + '/' + ty;
    if (!this.tiles.has(k)) this.tiles.set(k, this.load(tx, ty));
    return this.tiles.get(k);
  }
  async load(tx, ty) {
    const segs = [], edge = new Set(), got = await this.getTile(this.z, tx, ty);
    const L = got && readTile(got, ['transportation']).transportation;
    if (!L) return { segs, edge };
    const E = this.E, k = E / L.extent, ends = new Set();
    for (const f of L.features) {
      const p = f.props;
      if (f.type !== 2 || !ROAD.has(p.class) || p.area || p.foot === 'ft_no' || p.foot === 'no') continue;
      const flag = (['no', 'acc_no', 'private'].includes(p.access) || p.closed ? CLOSED : 0) |
        (['bad', 'horrible', 'no'].includes(p.trail_visibility) ? FAINT : 0) | (TRAIL.has(p.class) ? 0 : STREET) | (CAR.has(p.class) ? DRIVE : 0);
      const over = !!(p.bridge || p.tunnel || p.brunnel);
      for (const l of f.lines) {
        // 圖磚邊緣有重疊，先裁到圖磚範圍內，再和隔壁圖磚的同一點接起來
        let prev = null;
        for (let i = 1; i < l.length; i++) {
          const c = clip(l[i - 1][0] * k, l[i - 1][1] * k, l[i][0] * k, l[i][1] * k, E);
          if (!c) { if (prev) ends.add(prev); prev = null; continue; }
          const a = this.node(tx * E + Math.round(c[0]), ty * E + Math.round(c[1])), b = this.node(tx * E + Math.round(c[2]), ty * E + Math.round(c[3]));
          if (a !== prev) { if (prev) ends.add(prev); ends.add(a); }
          if (a !== b) { this.link(a, b, flag); segs.push([a, b, flag, over]); }
          for (const n of [a, b]) if (n.x % E === 0 || n.y % E === 0) edge.add(n);
          prev = b;
        }
        if (prev) ends.add(prev);
      }
    }
    this.knit(segs, ends, edge);
    return { segs, edge };
  }
  // 圖磚簡化後，岔路口的共同點可能只剩一邊有，或兩邊都沒有，這裡把它們接回來
  knit(segs, ends, edge) {
    const cell = 64, pad = 8, grid = new Map();
    const box = (a, b, fn) => {
      for (let x = Math.floor((Math.min(a.x, b.x) - pad) / cell); x <= Math.floor((Math.max(a.x, b.x) + pad) / cell); x++)
        for (let y = Math.floor((Math.min(a.y, b.y) - pad) / cell); y <= Math.floor((Math.max(a.y, b.y) + pad) / cell); y++) fn(x * K + y);
    };
    segs.forEach((s, i) => box(s[0], s[1], g => { const v = grid.get(g); if (v) v.push(i); else grid.set(g, [i]); }));
    const seen = new Set(), over = new Set();
    for (const s of segs) if (s[3]) over.add(s[0]).add(s[1]);
    for (const s of segs) for (const n of [s[0], s[1]]) {
      if (seen.has(n) || edge.has(n)) continue; seen.add(n);
      const end = ends.has(n); if (over.has(n) && !end) continue;
      const done = new Set([n, ...n.adj.map(e => e.to)]);
      for (const i of grid.get(Math.floor(n.x / cell) * K + Math.floor(n.y / cell)) || []) {
        const [a, b, flag, br] = segs[i];
        if (br || done.has(a) || done.has(b)) continue;
        const t = foot(a, b, n.x, n.y), q = [a.p[0] + (b.p[0] - a.p[0]) * t, a.p[1] + (b.p[1] - a.p[1]) * t];
        if (dist(q, n.p) > (end ? 3 : 1.2)) continue;   // 公尺
        this.link(n, a, flag); this.link(n, b, flag); done.add(a).add(b);
      }
    }
    // 兩條路交叉但都沒有節點
    const pairs = new Set(), N = segs.length;
    for (const v of grid.values()) for (let i = 0; i < v.length; i++) for (let j = i + 1; j < v.length; j++) {
      const [a, b, f1, o1] = segs[v[i]], [c, d, f2, o2] = segs[v[j]];
      if (o1 || o2 || a === c || a === d || b === c || b === d) continue;
      const ux = b.x - a.x, uy = b.y - a.y, vx = d.x - c.x, vy = d.y - c.y, D = ux * vy - uy * vx; if (!D) continue;
      const s = ((c.x - a.x) * vy - (c.y - a.y) * vx) / D, t = ((c.x - a.x) * uy - (c.y - a.y) * ux) / D;
      if (!(s > 0 && s < 1 && t > 0 && t < 1)) continue;
      const id = v[i] * N + v[j]; if (pairs.has(id)) continue; pairs.add(id);
      const m = this.node(Math.round(a.x + ux * s), Math.round(a.y + uy * s));
      for (const [n, f] of [[a, f1], [b, f1], [c, f2], [d, f2]]) if (n !== m) this.link(m, n, f);
    }
  }
  // 圖磚邊界上的點：載入隔壁圖磚，接到同一位置的點
  async join(n) {
    if (n.joined) return; n.joined = true;
    const E = this.E, X = n.x % E ? [Math.floor(n.x / E)] : [n.x / E - 1, n.x / E], Y = n.y % E ? [Math.floor(n.y / E)] : [n.y / E - 1, n.y / E];
    if (X.length + Y.length === 2) return;
    for (const t of await Promise.all(X.flatMap(x => Y.map(y => this.tile(x, y)))))
      for (const m of t.edge) if (m !== n && ((!(n.x % E) && m.x === n.x) || (!(n.y % E) && m.y === n.y)) && Math.abs(m.x - n.x) + Math.abs(m.y - n.y) <= 5 && !n.adj.some(e => e.to === m)) this.link(n, m, 0);
  }
  // 最近的路上位置；maxM 公尺內沒有就回傳 null
  async snap(lon, lat, maxM) {
    const [x, y] = this.world(lon, lat), E = this.E, unit = dist([lon, lat], this.lonlat(x + 1000, y)) / 1000, r = maxM / unit;
    let best = null; const jobs = [];
    for (let i = Math.floor((x - r) / E); i <= Math.floor((x + r) / E); i++) for (let j = Math.floor((y - r) / E); j <= Math.floor((y + r) / E); j++) jobs.push(this.tile(i, j));
    for (const { segs } of await Promise.all(jobs)) for (const [a, b, flag] of segs) {
      const t = foot(a, b, x, y), off = Math.hypot(a.x + (b.x - a.x) * t - x, a.y + (b.y - a.y) * t - y);
      if (off <= r && (!best || off < best.off)) best = { a, b, t, flag, off };
    }
    if (!best) return null;
    const { a, b, t } = best;
    return { ...best, off: best.off * unit, p: [a.p[0] + (b.p[0] - a.p[0]) * t, a.p[1] + (b.p[1] - a.p[1]) * t] };
  }
  // A*。圖磚邊走邊載入，所以只會讀到路線附近的圖磚。找不到路或繞太遠時回傳 null
  async route(s, g, { maxTiles = 400, stop = () => false } = {}) {
    const goal = { p: g.p }, start = { p: s.p }, straight = dist(s.p, g.p), cap = Math.max(15000, straight * 7), had = this.tiles.size;
    const best = new Map([[start, { cost: 0 }]]), heap = new Heap();
    const push = (n, cost, prev, e) => {
      const o = best.get(n); if (o && o.cost <= cost) return;
      best.set(n, { cost, prev, e }); heap.push(cost + dist(n.p, g.p), n, cost);
    };
    const part = (snap, n) => { const len = dist(snap.p, n.p); return { len, cost: len * weight(snap.flag), flag: snap.flag }; };
    for (const n of [s.a, s.b]) { const e = part(s, n); push(n, e.cost, start, e); }
    if ((s.a === g.a && s.b === g.b) || (s.a === g.b && s.b === g.a)) push(goal, straight * weight(s.flag), start, { len: straight, flag: s.flag });
    for (let turn = 0; heap.size;) {
      const [, n, cost] = heap.pop();
      if (cost > best.get(n).cost) continue;
      if (n === goal) return trace(best, start, goal);
      if (cost > cap || this.tiles.size - had > maxTiles || stop()) return null;
      if (++turn % 20000 === 0) await new Promise(r => setTimeout(r));
      if (n.x % this.E === 0 || n.y % this.E === 0) await this.join(n);
      if (n === g.a || n === g.b) { const e = part(g, n); push(goal, cost + e.cost, n, e); }
      for (const e of n.adj) push(e.to, cost + e.cost, n, e);
    }
    return null;
  }
  // 從一點沿著路網往外找，由近到遠列出山屋、接到車行道路的地方和收訊點
  // 地圖上的「登山口」很多是深山裡登頂的岔路口，不能當成下山出口，只用來替附近的馬路取名字
  // extra：另外要找的點 [{ lon, lat, name, type }]。回傳 { list, partial }，partial 表示還沒找齊就停了
  async reach(s, { want = 3, cap = 45000, maxTiles = 500, extra = [], stop = () => false, step = () => {} } = {}) {
    const start = { p: s.p }, best = new Map([[start, { cost: 0, st: false }]]), heap = new Heap(), had = this.tiles.size, E = this.E;
    const push = (n, cost, prev, e) => {
      const o = best.get(n); if (o && o.cost <= cost) return;
      best.set(n, { cost, prev, e, st: best.get(prev).st || !!(e.flag & DRIVE) }); heap.push(cost, n, cost);
    };
    const leg = (snap, n) => { const len = dist(snap.p, n.p); return { len, cost: len * weight(snap.flag), flag: snap.flag }; };
    const at = new Map(), heads = [], ready = new Set(), seen = new Set(), list = [], count = t => list.filter(x => x.type === t).length;
    const add = async c => {
      const id = c.type + Math.round(c.lon * 5000) + '/' + Math.round(c.lat * 5000); if (seen.has(id)) return; seen.add(id);
      const q = await this.snap(c.lon, c.lat, 150); if (!q) return;
      const goal = { p: q.p, stop: c };
      if ((q.a === s.a && q.b === s.b) || (q.a === s.b && q.b === s.a)) { const len = dist(s.p, q.p); push(goal, len * weight(s.flag), start, { len, flag: s.flag }); }
      for (const n of [q.a, q.b]) { const e = leg(q, n), v = at.get(n); if (v) v.push([goal, e]); else at.set(n, [[goal, e]]); if (best.has(n)) push(goal, best.get(n).cost + e.cost, n, e); }
    };
    const own = new Map(); for (const c of extra) { const [x, y] = this.world(c.lon, c.lat), k = Math.floor(x / E) + '/' + Math.floor(y / E); own.set(k, [...own.get(k) || [], c]); }
    const prep = async (tx, ty) => {
      const k = tx + '/' + ty; if (ready.has(k)) return; ready.add(k);
      const buf = await this.getTile(this.z, tx, ty), L = buf && readTile(buf, ['poi']).poi;
      for (const c of own.get(k) || []) await add(c);
      for (const { props: p, lines } of L?.features || []) {
        const kind = stopKind(p), type = p.highway === 'trailhead' || /登山口/.test(p.name || '') ? '下山' : kind === '山屋' || kind === '通訊點' ? kind : ''; if (!type) continue;
        for (const [q] of lines) { const [lon, lat] = this.lonlat((tx + q[0] / L.extent) * E, (ty + q[1] / L.extent) * E); if (type === '下山') { if (p.name) heads.push({ p: [lon, lat], name: String(p.name) }); } else await add({ lon, lat, type, name: p.name ? String(p.name) : type }); }
      }
    };
    // 真的接到馬路，而不是山屋旁一小段路：順著車行道路至少要有 1 公里
    const road = async n => {
      let len = 0; const done = new Set([n]), todo = [n];
      while (todo.length && len < 1000 && done.size < 400) {
        const a = todo.shift(); if (a.x % E === 0 || a.y % E === 0) await this.join(a);
        for (const e of a.adj) if (!done.has(e.to) && !(e.flag & CLOSED) && (e.flag & DRIVE || e.len < 1)) { done.add(e.to); len += e.len; todo.push(e.to); }
      }
      return len >= 1000;
    };
    const take = (n, c) => {
      const near = c.type === '下山' ? 800 : c.type === '山屋' ? 60 : 0;
      if (near && list.some(x => x.type === c.type && !x.mine === !c.mine && dist(x.at, n.p) < near)) return;
      if (count(c.type) < want) list.push({ ...c, at: n.p, ...trace(best, start, n) });
    };
    const done = (partial, far) => {
      for (const x of list) if (x.road) { const h = heads.map(h => [dist(h.p, x.at), h.name]).sort((a, b) => a[0] - b[0])[0]; if (h?.[0] < 600) x.near = h[1]; }
      return { list, partial, far };
    };
    if (s.flag & DRIVE && !(s.flag & CLOSED) && await road(s.a)) list.push({ type: '下山', name: '車行道路', road: true, at: s.p, pts: [s.p], length: 0, closed: 0, faint: 0, street: 0 });
    for (const n of [s.a, s.b]) { const e = leg(s, n); push(n, e.cost, start, e); }
    for (let turn = 0; heap.size;) {
      const [, n, cost] = heap.pop(), o = best.get(n);
      if (cost > o.cost) continue;
      if (stop()) return null;
      if (cost > cap || this.tiles.size - had > maxTiles) return done(true, Math.min(cost, cap));
      if (n.stop) { take(n, n.stop); if (['山屋', '下山', '通訊點'].every(t => count(t) >= want)) return done(false, cost); continue; }
      if (++turn % 3000 === 0) { step(cost); await new Promise(r => setTimeout(r)); }
      await prep(Math.floor(n.x / E), Math.floor(n.y / E));
      if (n.x % E === 0 || n.y % E === 0) await this.join(n);
      if (!o.st && count('下山') < want && n.adj.some(e => e.flag & DRIVE && !(e.flag & CLOSED)) && await road(n)) take(n, { type: '下山', name: '車行道路', road: true });
      for (const [g, e] of at.get(n) || []) push(g, cost + e.cost, n, e);
      for (const e of n.adj) push(e.to, cost + e.cost, n, e);
    }
    return done(false, null);
  }
}
function trace(best, start, goal) {
  const pts = [goal.p], out = { pts, length: 0, closed: 0, faint: 0, street: 0 };
  for (let n = goal; n !== start;) {
    const { prev, e } = best.get(n);
    out.length += e.len; if (e.flag & CLOSED) out.closed += e.len; if (e.flag & FAINT) out.faint += e.len; if (e.flag & STREET) out.street += e.len;
    if (e.len > .01) pts.push(prev.p); n = prev;
  }
  pts.reverse();
  return out;
}
// 線段裁切到 0..E 的方框（Liang–Barsky）
function clip(x0, y0, x1, y1, E) {
  let a = 0, b = 1; const dx = x1 - x0, dy = y1 - y0;
  for (const [p, q] of [[-dx, x0], [dx, E - x0], [-dy, y0], [dy, E - y0]]) {
    if (p === 0) { if (q < 0) return null; continue; }
    const r = q / p;
    if (p < 0) { if (r > b) return null; if (r > a) a = r; } else { if (r < a) return null; if (r < b) b = r; }
  }
  return [x0 + dx * a, y0 + dy * a, x0 + dx * b, y0 + dy * b];
}
function foot(a, b, x, y) {
  const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
  return L ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / L)) : 0;
}
class Heap {
  constructor() { this.h = []; }
  get size() { return this.h.length; }
  push(...v) {
    const h = this.h; let i = h.length; h.push(v);
    while (i) { const p = (i - 1) >> 1; if (h[p][0] <= v[0]) break; h[i] = h[p]; i = p; }
    h[i] = v;
  }
  pop() {
    const h = this.h, top = h[0], v = h.pop(), n = h.length;
    if (n) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && h[c + 1][0] < h[c][0]) c++; if (h[c][0] >= v[0]) break; h[i] = h[c]; i = c; } h[i] = v; }
    return top;
  }
}

/* ---------- 路線旁的山屋、營地、水源與通訊點 ---------- */
// 直接讀圖磚，地圖上看得到的就找得到。回傳種類名稱，不是這四種就回傳空字串
export function stopKind(p) {
  const n = p.name == null ? '' : String(p.name);
  if (p.information === 'mobile' || /通訊/.test(n)) return '通訊點';   // 地圖上的電話圖示
  // 只靠名字判斷時，排除名字裡剛好有山屋、水源的指示牌、岔路口、停機坪
  const sign = p.information || p.highway || p.aeroway || /岔路|叉路|平[臺台]|停機坪|登山口|方向|往/.test(n);
  if (['alpine_hut', 'wilderness_hut'].includes(p.tourism) || p.shelter_type === 'basic_hut' || (!sign && /山屋|山莊|避難/.test(n) && !/營地|舊址|遺址/.test(n))) return '山屋';
  if (p.tourism === 'camp_site' || (!sign && /營地/.test(n))) return '營地';
  if (p.natural === 'spring' || p.amenity === 'drinking_water' || p.man_made === 'water_well' || (!sign && /水源/.test(n))) return '水源';
  return '';
}
export async function stopsNear(getTile, z, pts) {
  const n = 2 ** z, seen = new Set(), out = new Map();
  for (const [lon, lat] of pts) {
    const x = (lon + 180) / 360 * n, y = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n;
    for (const dx of [-.12, .12]) for (const dy of [-.12, .12]) seen.add(Math.floor(x + dx) + '/' + Math.floor(y + dy));
  }
  for (const k of seen) {
    const [tx, ty] = k.split('/').map(Number), buf = await getTile(z, tx, ty), L = buf && readTile(buf, ['poi']).poi;
    for (const { props: p, lines } of L?.features || []) {
      const type = stopKind(p); if (!type) continue;
      const name = p.name ? String(p.name) : type;
      // 屬性相同的點在圖磚裡會合併成一筆，裡面有好幾個座標，每一個都要讀
      for (const [q] of lines) {
        const wx = (tx + q[0] / L.extent) / n, wy = (ty + q[1] / L.extent) / n, lon = wx * 360 - 180, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * wy))) * 180 / Math.PI;
        out.set(type + name + lon.toFixed(4) + '/' + lat.toFixed(4), { lon, lat, name, type });   // 圖磚邊緣重複的只留一筆
      }
    }
  }
  return [...out.values()];
}
