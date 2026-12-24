// 網頁版的軌跡記錄。介面和 Android 的背景服務相同，差別是只有畫面開著時才收得到定位。
// 每個點都會立刻寫進手機資料庫，程式被關掉也能接續。
import { dist } from './geo.js';
import { kv } from './store.js';

const MAX_ACC = 50, MIN_MOVE = 5, GAP_MOVE = 100, GAP_MS = 60000, CHUNK = 100;   // 規則和 Android 版一致

export class WebRecorder {
  constructor(changed) { this.changed = changed; this.zero(); }
  zero() { Object.assign(this, { state: 'idle', start: 0, active: 0, since: 0, pts: [], dist: 0, seg: 0, cut: false, alive: false }); }
  // 兩個分頁同時記錄會互相覆蓋，所以只允許一個
  lock() {
    if (this.free || !navigator.locks) return Promise.resolve(true);
    return new Promise(ok => navigator.locks.request('ridge-rec', { ifAvailable: true }, l => { ok(!!l); return l && new Promise(r => { this.free = r; }); }));
  }
  unlock() { this.free?.(); this.free = null; }
  // 開啟程式時讀回上次的記錄；中斷不到 6 小時就自動接續。回傳是否接續了
  async load() {
    const m = await kv.get('rec'); if (!m) return false;
    if (!await this.lock()) return false;
    Object.assign(this, { state: 'paused', start: m.start, active: m.active, since: m.since, cut: true });
    for (let i = 0; ; i++) { const c = await kv.get('rec:' + m.start + ':' + i); if (!c) break; for (const p of c) this.add(p); if (c.length < CHUNK) break; }
    this.seg = this.pts.at(-1)?.[4] ?? 0;
    const last = this.pts.at(-1)?.[3] ?? m.since;
    if (m.state === 'on') {
      this.active += Math.max(0, last - m.since);
      if (Date.now() - last < 216e5) { this.recResume(); return true; }
      this.saveMeta();
    }
    this.changed(); return false;
  }
  add(p) { const q = this.pts.at(-1); if (q && q[4] === p[4]) this.dist += dist(q, p); this.pts.push(p); }
  saveMeta() { this.write('rec', { state: this.state, start: this.start, active: this.active, since: this.since }); }
  write(k, v) { this.last = kv.set(k, v).catch(e => { console.error(e); if (!this.failed) { this.failed = true; this.onfail?.(); } }); }

  async recStart() {
    if (!await this.lock()) return false;
    this.zero(); this.failed = false; this.start = this.since = Date.now(); this.state = 'on'; this.alive = true; this.saveMeta(); this.changed(); return true;
  }
  recPause() { if (this.state !== 'on') return; this.active += Date.now() - this.since; this.state = 'paused'; this.cut = true; this.saveMeta(); this.changed(); }
  recResume() { if (this.state !== 'paused') return; this.since = Date.now(); this.state = 'on'; this.cut = this.alive = true; this.saveMeta(); this.changed(); }
  recStop() { this.recPause(); this.changed(); }
  recDone() {
    const s = this.start, n = Math.floor(this.pts.length / CHUNK);
    kv.del('rec').catch(() => {}); for (let i = 0; i <= n; i++) kv.del('rec:' + s + ':' + i).catch(() => {});
    this.zero(); this.unlock();
  }
  offer(f) {
    if (this.state !== 'on' || f.acc > MAX_ACC) return;
    const q = this.pts.at(-1);
    if (q) {
      const d = dist(q, [f.lon, f.lat]);
      // 站著不動時 GPS 會飄，移動量不夠就不記，里程才不會虛增
      if (d < Math.max(MIN_MOVE, f.acc * .5)) return;
      if (this.cut || (f.time - q[3] > GAP_MS && d > GAP_MOVE)) this.seg++;
    }
    this.cut = false;
    this.add([+f.lon.toFixed(6), +f.lat.toFixed(6), f.ele == null ? null : +f.ele.toFixed(1), f.time, this.seg]);
    const i = Math.floor((this.pts.length - 1) / CHUNK);
    this.write('rec:' + this.start + ':' + i, this.pts.slice(i * CHUNK)); this.changed();
  }
  recState() { return JSON.stringify({ state: this.state, start: this.start, elapsed: this.active + (this.state === 'on' ? Date.now() - this.since : 0), dist: this.dist, n: this.pts.length, alive: this.alive, alarm: false, limit: 50 }); }
  recPoints(from) { return JSON.stringify(this.pts.slice(from)); }
  batteryOk() { return true; }
}
