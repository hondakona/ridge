onmessage = async ({ data: { source, name } }) => {
  let h;
  try {
    let stream, total;
    if (typeof source === 'string') {
      const r = await fetch(source, { cache: 'no-store' });
      if (!r.ok) throw new Error('下載失敗（' + r.status + '），請稍後再試');
      stream = r.body; total = +r.headers.get('content-length') || 0;
    } else { total = source.size; }
    const dir = await navigator.storage.getDirectory();
    h = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
    let done = 0, shown = 0;
    const put = buf => {
      const n = h.write(buf, { at: done });
      if (n !== buf.byteLength) throw new DOMException('', 'QuotaExceededError');
      done += n;
      if (done - shown > 2e6) { shown = done; postMessage({ progress: true, done, total }); }
    };
    if (stream) {
      const rd = stream.getReader();
      for (;;) { const x = await rd.read(); if (x.done) break; put(x.value); }
      if (total && done < total) throw new Error('下載中斷，檔案不完整，請重試');
    } else {
      for (let o = 0; o < total; o += 8388608) put(new Uint8Array(await source.slice(o, o + 8388608).arrayBuffer()));
    }
    await h.flush(); await h.close(); h = null;
    postMessage({ size: done });
  } catch (e) {
    try { await h?.close(); } catch {}
    postMessage({
      error: e.name === 'QuotaExceededError' ? '手機空間不足，請清出空間後再試'
        : e.name === 'TypeError' && typeof source === 'string' ? '無法連線下載。請改用「手動下載」，再把檔案匯入'
        : e.message || String(e),
    });
  }
};
