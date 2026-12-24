// 手機內的儲存：小資料放 IndexedDB，大型圖資放 OPFS（網頁專用的檔案空間）
const open = new Promise((ok, no) => {
  const r = indexedDB.open('ridge', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('tracks', { keyPath: 'id' }); };
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
const run = async (store, mode, fn) => {
  const db = await open;
  return new Promise((ok, no) => {
    const tx = db.transaction(store, mode), rq = fn(tx.objectStore(store));
    tx.oncomplete = () => ok(rq.result); tx.onerror = tx.onabort = () => no(tx.error || rq.error);
  });
};
export const kv = {
  get: k => run('kv', 'readonly', s => s.get(k)),
  set: (k, v) => run('kv', 'readwrite', s => s.put(v, k)),
  del: k => run('kv', 'readwrite', s => s.delete(k)),
  keys: () => run('kv', 'readonly', s => s.getAllKeys()),
};
export const tracks = {
  all: () => run('tracks', 'readonly', s => s.getAll()),
  put: t => run('tracks', 'readwrite', s => s.put(t)),
  del: id => run('tracks', 'readwrite', s => s.delete(id)),
};

export const openBig = async name => (await (await navigator.storage.getDirectory()).getFileHandle(name)).getFile();
export const removeBig = async name => { try { await (await navigator.storage.getDirectory()).removeEntry(name); } catch {} };

// 清掉匯入中斷時留下的半成品
export async function sweep(keep) {
  try {
    const dir = await navigator.storage.getDirectory();
    for await (const name of dir.keys()) if (!keep.includes(name)) await dir.removeEntry(name).catch(() => {});
  } catch {}
}

// source 是 File 或網址。寫入交給 worker，畫面不會卡住，也不會整檔讀進記憶體。
let current = null;
export function saveBig(source, name, onProgress) {
  return new Promise((ok, no) => {
    const w = new Worker('import-worker.js');
    const end = (fn, v) => { w.terminate(); current = null; fn(v); };
    current = () => { end(no, new Error('已取消')); setTimeout(() => removeBig(name), 500); };
    w.onerror = () => end(no, new Error('這個瀏覽器無法儲存大型檔案，請確認不是無痕模式'));
    w.onmessage = ({ data }) => {
      if (data.progress) onProgress(data.done, data.total);
      else if (data.error) { end(no, new Error(data.error)); removeBig(name); }
      else end(ok, data.size);
    };
    w.postMessage({ source, name });
  });
}
export const cancelSave = () => current?.();

// 給 PMTiles 用的讀取來源。系統回收檔案參照時會重新開啟一次。
export class LocalSource {
  constructor(name) { this.name = name; this.file = null; }
  getKey() { return this.name; }
  async getBytes(offset, length) {
    for (let tries = 0; ; tries++) {
      try {
        this.file ??= await openBig(this.name);
        return { data: await this.file.slice(offset, offset + length).arrayBuffer() };
      } catch (e) { this.file = null; if (tries) throw e; }
    }
  }
}
