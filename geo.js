// 純計算：距離、爬升、軌跡比對。不碰畫面，方便單獨測試。
const R = 6371008.8, rad = Math.PI / 180;

export function dist(a, b) {
  const p1 = a[1] * rad, p2 = b[1] * rad;
  const h = Math.sin((p2 - p1) / 2) ** 2 +
    Math.cos(p1) * Math.cos(p2) * Math.sin((b[0] - a[0]) * rad / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// 匯出時把分天行程寫在 GPX 的擴充欄位，其他 App 會略過
export const RIDGE = 'https://hondakona.github.io/ridge/gpx';
export function parseGPX(text, fallbackName) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('GPX 檔案內容損壞，無法讀取');
  const all = (el, tag) => [...el.getElementsByTagNameNS('*', tag)];
  const child = (el, tag) => [...el.children].find(c => c.localName === tag)?.textContent.trim() || '';
  const point = el => {
    const lon = parseFloat(el.getAttribute('lon')), lat = parseFloat(el.getAttribute('lat'));
    if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90)) return null;
    const ele = parseFloat(child(el, 'ele'));
    const time = Date.parse(child(el, 'time'));
    const p = [lon, lat, Number.isFinite(ele) ? ele : null];
    if (Number.isFinite(time)) p.push(time);
    return p;
  };
  const wpts = all(doc, 'wpt').map(el => {
    const p = point(el);
    return p && { lon: p[0], lat: p[1], ele: p[2], name: child(el, 'name') || child(el, 'desc') || '航點', ...(child(el, 'name') && child(el, 'desc') && { note: child(el, 'desc') }), ...(child(el, 'type') && { type: child(el, 'type') }) };
  }).filter(Boolean);
  const lines = (el, seg, pt) => (seg ? all(el, seg) : [el])
    .map(s => all(s, pt).map(point).filter(Boolean)).filter(s => s.length > 1);
  const trks = all(doc, 'trk'), src = trks.length ? trks : all(doc, 'rte');
  const base = child(doc.documentElement.getElementsByTagNameNS('*', 'metadata')[0] || doc.documentElement, 'name') || fallbackName;
  const out = src.map(el => ({
    name: child(el, 'name') || base,
    segs: trks.length ? lines(el, 'trkseg', 'trkpt') : lines(el, null, 'rtept'),
    wpts: [], ridge: el.getElementsByTagNameNS(RIDGE, 'plan')[0]?.textContent,
  })).filter(t => t.segs.length);
  if (!out.length && !wpts.length) throw new Error('這個 GPX 裡沒有軌跡或航點');
  if (!out.length) out.push({ name: base, segs: [], wpts: [] });
  out[0].wpts = wpts;
  return out;
}

// 展開成一條連續路線。斷開的區段之間不計距離。
export function buildRoute(track) {
  const pts = [], cum = [], brk = [];
  let d = 0;
  for (const seg of track.segs) {
    seg.forEach((p, i) => {
      if (i) d += dist(seg[i - 1], p);
      pts.push(p); cum.push(d); brk.push(i === 0);
    });
  }
  const ele = smooth(pts, cum);
  const up = [], down = [];
  let ref = null, u = 0, v = 0;
  // 累積超過 5 公尺才算爬升或下降，避免 GPS 高度雜訊被重複加總
  ele.forEach(e => {
    if (e != null) {
      if (ref == null) ref = e;
      const x = e - ref;
      if (Math.abs(x) >= 5) { if (x > 0) u += x; else v -= x; ref = e; }
    }
    up.push(u); down.push(v);
  });
  const known = ele.filter(e => e != null);
  // 時間：有完整且遞增的時間紀錄就用紀錄，另外以 Naismith 法則估計（每小時 5 公里，每爬升 600 公尺加 1 小時）
  const timed = pts.length > 1 && pts.every((p, i) => p[3] != null && (!i || p[3] >= pts[i - 1][3])) && pts.at(-1)[3] > pts[0][3];
  return {
    time: timed ? pts.map(p => (p[3] - pts[0][3]) / 3.6e6) : null,
    est: cum.map((c, i) => c / 5000 + up[i] / 600),
    pts, cum, brk, ele, up, down, length: d,
    min: known.length ? known.reduce((a, b) => Math.min(a, b)) : null,
    max: known.length ? known.reduce((a, b) => Math.max(a, b)) : null,
  };
}

// 先補上缺少的高度，再以前後 25 公尺平均
function smooth(pts, cum) {
  const e = pts.map(p => p[2] ?? null), idx = [];
  e.forEach((v, i) => v != null && idx.push(i));
  if (idx.length < 2) return e.map(() => null);
  let k = 0;
  const full = e.map((v, i) => {
    if (v != null) return v;
    while (k < idx.length - 2 && idx[k + 1] < i) k++;
    const a = idx[k], b = idx[k + 1];
    if (i < a) return e[a];
    if (i > b) return e[b];
    const span = cum[b] - cum[a];
    return span ? e[a] + (e[b] - e[a]) * (cum[i] - cum[a]) / span : e[a];
  });
  let lo = 0, hi = 0, sum = 0;
  return full.map((_, i) => {
    while (hi < full.length && cum[hi] <= cum[i] + 25) sum += full[hi++];
    while (cum[lo] < cum[i] - 25) sum -= full[lo++];
    return sum / (hi - lo);
  });
}

// 找出目前位置在路線上的哪裡。去回同路或路線交叉時，
// 距離差不多的候選中，選最接近上次進度的一個，並優先往前走的方向。
// lo、hi 可以限定只比對其中一段（多路線行程的某一天）
export function locate(route, pos, last = null, lo = -1, hi = Infinity) {
  const passes = passesAt(route, pos, lo, hi);
  if (!passes.length) return null;
  if (last == null) return passes[0];
  const cost = c => c.off + (c.at >= last - 30 ? c.at - last : (last - c.at) * 8) * 0.05;
  return passes.reduce((a, b) => cost(b) < cost(a) ? b : a);
}

// 路線每次經過這個位置的地方（去回同路會有兩個）
export function passesAt(route, pos, lo = -1, hi = Infinity) {
  const { pts, cum, brk } = route;
  const kx = R * rad * Math.cos(pos[1] * rad), ky = R * rad;
  const cand = [];
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    if (brk[i] || cum[i] <= lo || cum[i - 1] >= hi) continue;
    const ax = (pts[i - 1][0] - pos[0]) * kx, ay = (pts[i - 1][1] - pos[1]) * ky;
    const dx = (pts[i][0] - pos[0]) * kx - ax, dy = (pts[i][1] - pos[1]) * ky - ay;
    const L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
    const off = Math.hypot(ax + t * dx, ay + t * dy);
    if (off < best) best = off;
    if (off < best + 25) cand.push({ off, i, t, at: Math.max(lo, Math.min(hi, cum[i - 1] + t * (cum[i] - cum[i - 1]))) });
  }
  // 把相連的候選併成一組，每組代表路線經過這裡的一次，取最貼近的點
  const passes = [];
  let end = -Infinity;
  for (const c of cand) {
    if (c.off > best + 25) continue;
    if (c.at - end > 100) passes.push(c);
    else if (c.off < passes.at(-1).off) passes[passes.length - 1] = c;
    end = c.at;
  }
  return passes;
}

// 某個距離處的座標、高度與累計爬升
export function atDistance(route, d) {
  const { pts, cum, ele, up, down } = route;
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
  const span = cum[hi] - cum[lo], t = span ? Math.max(0, Math.min(1, (d - cum[lo]) / span)) : 0;
  const mix = a => a[lo] == null ? null : a[lo] + (a[hi] - a[lo]) * t;
  return {
    lon: pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t,
    lat: pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t,
    ele: mix(ele), up: mix(up), down: mix(down), est: mix(route.est), time: route.time ? mix(route.time) : null,
  };
}

export const reverseTrack = t => ({ ...t, segs: t.segs.map(s => [...s].reverse()).reverse() });

export function circle(lon, lat, m) {
  const ring = [];
  for (let i = 0; i <= 48; i++) {
    const a = i / 48 * 2 * Math.PI;
    ring.push([lon + m * Math.cos(a) / (R * rad * Math.cos(lat * rad)), lat + m * Math.sin(a) / (R * rad)]);
  }
  return { type: 'Polygon', coordinates: [ring] };
}

// 內建百岳路線：每段是壓縮過的 [緯度, 經度, 高度] 差值
export function decodeLeg(str) {
  const out = [], a = [0, 0, 0];
  for (let i = 0; i < str.length;) {
    for (let k = 0; k < 3; k++) {
      let r = 0, s = 0, b;
      do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << s; s += 5; } while (b >= 32);
      a[k] += r & 1 ? ~(r >> 1) : r >> 1;
    }
    out.push([a[1] / 1e5, a[0] / 1e5, a[2]]);
  }
  return out;
}
export function routePoints(data, route) {
  return route.legs.flatMap((n, i) => {
    const p = decodeLeg(data.legs[Math.abs(n) - 1]);
    if (n < 0) p.reverse();
    return i ? p.slice(1) : p;
  });
}

// 把 [from, to] 這段換成另一串點，其他部分不動。from 等於 to 時就是插入
export function replacePart(route, from, to, mid) {
  const xyz = p => [p[0], p[1], p[2] ?? null], at = d => { const a = atDistance(route, d); return [a.lon, a.lat, a.ele]; };
  const head = [[]], tail = [[]];
  route.pts.forEach((p, i) => {
    if (route.cum[i] < from) { if (route.brk[i] && head.at(-1).length) head.push([]); head.at(-1).push(xyz(p)); }
    else if (route.cum[i] > to) { if (route.brk[i] && tail.at(-1).length) tail.push([]); tail.at(-1).push(xyz(p)); }
  });
  const join = [...head.pop(), at(from), ...mid.map(xyz), at(to), ...tail.shift()];
  return [...head, join, ...tail].filter(s => s.length > 1);
}
// 取出 a 到 b 之間的點；a 大於 b 時方向相反
export function part(route, a, b) {
  const lo = Math.min(a, b), hi = Math.max(a, b), at = d => { const x = atDistance(route, d); return [x.lon, x.lat, x.ele]; };
  const out = [at(lo), ...route.pts.filter((_, i) => route.cum[i] > lo && route.cum[i] < hi).map(p => [p[0], p[1], p[2] ?? null]), at(hi)];
  return a > b ? out.reverse() : out;
}
// 把多條軌跡接成路網，從 start 找到每個 goal 的最短走法。goals 是 [經度, 緯度]，回傳點列或 null
export function shortest(tracks, start, goals, limit) {
  const nodes = new Map(), K = 1e5, near = new Map();
  const cell = p => [Math.floor(p[0] * 5000), Math.floor(p[1] * 5000)];   // 約 20 公尺一格
  const link = (a, b) => { const d = dist(a.p, b.p); a.adj.push([b, d]); b.adj.push([a, d]); };
  let base = null;
  for (const t of tracks) for (const seg of t.segs) {
    let prev = null, run = 0;
    for (const p of seg) {
      if (dist(p, start) > limit) { prev = null; continue; }
      const k = Math.round(p[0] * K) + '/' + Math.round(p[1] * K); let n = nodes.get(k);
      if (!n) { nodes.set(k, n = { p: [p[0], p[1], p[2] ?? null], adj: [], t, run: 0, cost: Infinity }); }
      if (prev && prev !== n) {
        run += dist(prev.p, n.p); if (!n.adj.some(e => e[0] === prev)) link(prev, n);
        const kx = Math.cos(start[1] * rad), ax = (prev.p[0] - start[0]) * kx, ay = prev.p[1] - start[1], dx = (n.p[0] - start[0]) * kx - ax, dy = n.p[1] - start[1] - ay, L = dx * dx + dy * dy;
        const u = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0, off = Math.hypot(ax + u * dx, ay + u * dy);
        if (!base || off < base.off) base = { off, a: prev, b: n, u };
      }
      // 自己匯入的軌跡，去程和回程的點不會完全重合，15 公尺內視為同一條路
      if (!t.baiyue && !n.done) {
        const [x, y] = cell(n.p);
        for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const m of near.get((x + i) + '/' + (y + j)) || [])
          if ((m.t !== t || Math.abs(m.run - run) > 150) && dist(m.p, n.p) < 15) link(m, n);
      }
      if (!n.done) { n.done = true; n.t = t; n.run = run; const c = cell(n.p).join('/'); if (near.has(c)) near.get(c).push(n); else near.set(c, [n]); }
      prev = n;
    }
  }
  if (!base || base.off * rad * R > 300) return goals.map(() => null);
  const e = base.a.p[2] == null || base.b.p[2] == null ? null : base.a.p[2] + (base.b.p[2] - base.a.p[2]) * base.u;
  const from = { p: [base.a.p[0] + (base.b.p[0] - base.a.p[0]) * base.u, base.a.p[1] + (base.b.p[1] - base.a.p[1]) * base.u, e], cost: 0 };
  const heap = [], push = (n, c, prev) => { if (n.cost <= c) return; n.cost = c; n.prev = prev; let i = heap.length; heap.push([c, n]); while (i) { const q = (i - 1) >> 1; if (heap[q][0] <= heap[i][0]) break; [heap[q], heap[i]] = [heap[i], heap[q]]; i = q; } };
  for (const n of [base.a, base.b]) push(n, dist(from.p, n.p), from);
  while (heap.length) {
    const [c, n] = heap[0], last = heap.pop();
    if (heap.length) { heap[0] = last; for (let i = 0; ;) { let k = 2 * i + 1; if (k >= heap.length) break; if (k + 1 < heap.length && heap[k + 1][0] < heap[k][0]) k++; if (heap[i][0] <= heap[k][0]) break; [heap[i], heap[k]] = [heap[k], heap[i]]; i = k; } }
    if (c > n.cost || c > limit) continue;
    for (const [m, d] of n.adj) push(m, c + d, n);
  }
  return goals.map(g => {
    let best = null, off = 100;
    for (const n of nodes.values()) if (n.cost < Infinity && Math.abs(n.p[1] - g[1]) < .001) { const d = dist(n.p, g); if (d < off) { off = d; best = n; } }
    if (!best) return null;
    const out = []; for (let n = best; n; n = n.prev) out.push(n.p);
    return out.reverse();
  });
}

// 把一天裡的好幾段接起來：前一段的尾巴和下一段的開頭重疊時，在分岔的地方直接轉過去
// 回傳接好的點列，以及每一段結束時的距離
export function chain(list) {
  const loop = p => dist(p[0], p.at(-1)) < 60;   // 從山屋出發又回來的路線，最遠點一定要走到，所以最多重疊到一半
  let pts = list[0].map(p => [...p]), last = list[0]; const joints = [];
  for (const next of list.slice(1)) {
    const back = buildRoute({ segs: [[...pts].reverse()] }), go = buildRoute({ segs: [next] });
    const most = loop(next) ? go.length / 2 + 1 : go.length, far = loop(last) ? buildRoute({ segs: [last] }).length / 2 + 1 : back.length;
    let k = 0, cut = 0, miss = 0;
    for (let i = 1; i < next.length && go.cum[i] <= most && miss < 3; i++) {
      // 照走過的距離推算下一點應該在哪裡，附近有好幾個可能時取最接近的（步道常有之字形）
      const want = cut + go.cum[i] - go.cum[k], slack = 40 + (want - cut) * .15;
      const c = passesAt(back, next[i], Math.max(-1, Math.max(cut, want - slack)), want + slack).filter(c => c.off < 20).sort((a, b) => Math.abs(a.at - want) - Math.abs(b.at - want))[0];
      if (!c || c.at > far) { miss++; continue; }
      k = i; cut = c.at; miss = 0;
    }
    pts = part(back, back.length, cut); joints.push(buildRoute({ segs: [pts] }).length);
    pts.push(...next.slice(k).map(p => [...p])); last = next;
  }
  return { pts, ends: [...joints, buildRoute({ segs: [pts] }).length] };
}

// 把一條從山屋出發的路線 add 併進當天的路線 day。
// 原路來回的，從當天路線上離目的地最近的岔路口轉進去再出來；環狀的則接在頭尾
export function weave(day, add) {
  const D = buildRoute({ segs: [day] }), A = buildRoute({ segs: [add] }), half = A.length / 2;
  const back = [.1, .25, .4, .48].every(f => { const p = atDistance(A, A.length * f), q = atDistance(A, A.length * (1 - f)); return dist([p.lon, p.lat], [q.lon, q.lat]) < 30; });
  if (!back) return dist(day.at(-1), add[0]) < 300 ? chain([day, add]).pts : chain([add, day]).pts;
  const out = part(A, 0, half), hit = p => { const c = passesAt(D, p).filter(c => c.off < 25); return c.length ? { off: Math.min(...c.map(x => x.off)), at: c.at(-1).at } : null; };
  let i = out.length - 1, h = hit(out[i]);
  while (i > 0 && !h) h = hit(out[--i]);
  if (!h) return chain([day, add]).pts;
  for (let n; i > 0 && (n = hit(out[i - 1])) && dist(out[i], out[i - 1]) < (h.off - n.off) * 3;) { h = n; i--; }
  const spur = out.slice(i);
  if (spur.length < 2) return day.map(p => [...p]);   // 本來就會經過
  return [...part(D, 0, h.at), ...spur.map(p => [...p]), ...[...spur].reverse().slice(1).map(p => [...p]), ...part(D, h.at, D.length)];
}
