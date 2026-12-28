// 在 Android 模擬器上走一遍：真正的 GPS 模擬、關螢幕、強制關閉
const { _android } = require('playwright');
const { execSync } = require('child_process');
const sh = c => execSync(c, { encoding: 'utf8', timeout: 60000 }).trim();
const adb = c => sh('adb ' + c), zz = ms => new Promise(r => setTimeout(r, ms));
const PKG = 'tw.ridge.map';
let bad = 0;
const ok = (n, c, x = '') => { if (!c) bad++; console.log(c ? 'PASS' : 'FAIL', n, typeof x === 'string' ? x : JSON.stringify(x)); };
const shot = n => { try { execSync(`adb exec-out screencap -p > out/${n}.png`, { shell: '/bin/bash' }); } catch {} };
const geo = p => adb(`emu geo fix ${p[0].toFixed(6)} ${p[1].toFixed(6)} ${(p[2] || 3000).toFixed(0)}`);
(async () => {
  adb('install -r android/app/build/outputs/apk/debug/app-debug.apk');
  for (const p of ['ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION', 'POST_NOTIFICATIONS']) adb(`shell pm grant ${PKG} android.permission.${p}`);
  adb('shell settings put secure location_mode 3');
  const [dev] = await _android.devices(); dev.setDefaultTimeout(60000);
  const open = async () => {
    adb(`shell am start -n ${PKG}/.MainActivity`);
    const pg = await (await dev.webView({ pkg: PKG })).page();
    pg.setDefaultTimeout(60000);
    pg.on('pageerror', e => console.log('PAGEERR', e.message)); pg.on('dialog', d => d.accept());
    await pg.waitForFunction('window.ridge&&ridge.booted'); await zz(2500); return pg;
  };
  let pg = await open();
  console.log('webview', await pg.evaluate('navigator.userAgent'));
  shot('a1'); ok('路線已預存', await pg.evaluate("ridge.tracks.filter(t=>t.baiyue).length") === 42);
  const tapText = (sel) => pg.evaluate(s => document.querySelector(s).click(), sel);
  // 多日行程（內建路線，不需要地圖）
  {
    const has = (s, t) => pg.evaluate(([s, t]) => { [...document.querySelectorAll(s)].find(x => x.textContent.includes(t)).click(); }, [s, t]);
    await tapText('#btnTracks'); await tapText('#tabs [data-t=b1]'); await has('#routeList strong', '玉山前五峰'); await zz(1500);
    await tapText('#btnDays'); await zz(500); await tapText('#dyAuto'); await zz(1500); await has('#dyList button', '多住一晚'); await zz(1000);
    await pg.evaluate("document.querySelector('#sdList .item').click()"); await zz(2500); if (await pg.evaluate("document.querySelector('#dlgAsk').open")) { await tapText('#askNo'); await zz(500); }
    ok('多日行程', await pg.evaluate("ridge.tracks[0].combo&&ridge.tracks[0].days.length") === 2, await pg.evaluate("document.querySelector('#dyList').innerText.replace(/\\n/g,' ')")); shot('d1');
    await pg.evaluate("document.querySelectorAll('dialog[open]').forEach(d=>d.close())"); await pg.evaluate("document.querySelectorAll('#dayBar button')[2].click()"); await zz(2500); ok('選 D2', await pg.evaluate('ridge.day') === 2); shot('d2');
    await tapText('#btnSearch'); await pg.evaluate("(()=>{const q=document.querySelector('#sq');q.value='南湖';q.oninput()})()"); await zz(500); ok('搜尋百岳', await pg.evaluate("document.querySelectorAll('#sList .item').length") >= 2); shot('d3');
    await pg.evaluate("document.querySelectorAll('dialog[open]').forEach(d=>d.close())");
  }
  // 真正的高程檔與魯地圖
  for (const [btn, kind, t] of [['#dlDem', 'dem', 240], ['#dlMap', 'map', 700]]) {
    await tapText('#btnOffline'); await zz(300); await tapText(btn);
    const t0 = Date.now(); let last = '';
    while (Date.now() - t0 < t * 1000) { await zz(3000); if (await pg.evaluate(k => !!ridge.pm[k], kind)) break; const m = await pg.evaluate("document.querySelector('#toast').hidden?'':document.querySelector('#toast').textContent"); if (m && m !== last) { console.log('toast', m); last = m; if (/失敗|無法|不完整|不足|不是/.test(m)) break; } }
    ok('下載 ' + kind, await pg.evaluate(k => !!ridge.pm[k], kind), { sec: Math.round((Date.now() - t0) / 1000), f: await pg.evaluate(k => ridge.files[k], kind) });
    await zz(1500); if (kind === 'map') shot('a2');
    await pg.evaluate("document.querySelectorAll('dialog[open]').forEach(d=>d.close())");
  }
  const pick = n => pg.evaluate(n => { document.querySelector('#btnTracks').click(); document.querySelector('#tabs [data-t=b1]').click(); [...document.querySelectorAll('#routeList .trk')].find(x => x.querySelector('strong').textContent === n).querySelector('strong').click(); }, n);
  await pick('雪山主東'); await zz(6000); shot('a3');
  const R = await pg.evaluate('({p:ridge.route.pts,c:ridge.route.cum})');
  ok('地圖有圖徵', await pg.evaluate("ridge.map.queryRenderedFeatures().length") > 30, String(await pg.evaluate("ridge.map.queryRenderedFeatures().length")));
  ok('沒有圖層錯誤', await pg.evaluate("(()=>{const h=new Set(ridge.meta.map.vector_layers.map(l=>l.id));return ['contour','ele_point','transportation','hiking_route'].every(x=>h.has(x))})()"), await pg.evaluate("JSON.stringify({v:ridge.meta.map.version,s:ridge.meta.map['taiwan-topo:schema']})"));
  const e = await pg.evaluate('ridge.pm.map&&ridge.route.max'); console.log('max ele', e);
  // 沿路線每約 12 公尺一點
  const at = d => { let i = R.c.findIndex(x => x > d); const t = (d - R.c[i - 1]) / (R.c[i] - R.c[i - 1]); return R.p[i].slice(0, 3).map((v, k) => R.p[i - 1][k] + (v - R.p[i - 1][k]) * t); };
  let D = 3000; geo(at(D));
  await tapText('#btnLocate');
  for (let i = 0; i < 12 && !(await pg.evaluate('!!ridge.fix')); i++) { geo(at(D)); await zz(2000); }
  ok('定位', await pg.evaluate('!!ridge.fix'), await pg.evaluate('ridge.fix'));
  await zz(3000); shot('a4');
  await tapText('#btnRec'); await zz(500); shot('a5'); await tapText('#recMain'); await zz(1500);
  await pg.evaluate("document.querySelectorAll('dialog[open]').forEach(d=>d.close())");
  const st = () => pg.evaluate('JSON.parse(RidgeNative.recState())');
  const walk = async (n, side = 0) => { for (let i = 0; i < n; i++) { D += 14; const p = at(D); geo([p[0], p[1] + side, p[2]]); await zz(2300); } };
  await walk(12); await zz(1500);
  let a = await st(); ok('螢幕開著記錄', a.state === 'on' && a.n >= 8, a); shot('a6');
  // 關螢幕
  adb('shell input keyevent 223'); await zz(1500); ok('螢幕已關', /mWakefulness=(Asleep|Dozing)/.test(adb('shell dumpsys power')));
  await walk(25);
  const off = JSON.parse(adb(`shell run-as ${PKG} wc -l files/rec.csv`).match(/\d+/)[0]);
  ok('關螢幕持續記錄', off - a.n >= 18, { before: a.n, after: off });
  await walk(8, .0011);
  adb('shell input keyevent 224'); adb('shell wm dismiss-keyguard'); await zz(3000);
  let b = await st(); ok('關螢幕時偏離有警示', b.alarms >= 1, b); shot('a7');
  console.log(adb('shell dumpsys notification --noredact').split('\n').filter(l => /android\.(title|text)=/.test(l)).slice(0, 4).join('|'));
  await walk(6); b = await st();
  // 模擬系統強制關閉
  adb(`shell run-as ${PKG} kill -9 $(adb shell pidof ${PKG})`); await zz(4000);
  pg = await open(); let c = await st(); ok('強制關閉後點還在', c.n >= b.n - 1 && c.n > 30, { before: b.n, after: c }); shot('a8');
  if (c.state !== 'on') { await tapText('#btnRec'); await zz(400); await tapText('#recMain'); await zz(1500); }
  await walk(6); c = await st(); ok('可以接續', c.state === 'on', c);
  await tapText('#btnRec'); await zz(300); await tapText('#recStop'); await zz(300); await tapText('#askYes'); await zz(3000);
  const t = await pg.evaluate("(()=>{const t=ridge.tracks[0];return {n:t.name,s:t.segs.map(s=>s.length),p:t.segs[0][0],b:!!t.baiyue}})()");
  ok('存成軌跡', /^記錄/.test(t.n) && t.p.length === 4, t); ok('原始檔已清', (await st()).state === 'idle');
  ok('服務已停止', !/ServiceRecord.*TrackService/.test(adb(`shell dumpsys activity services ${PKG}`)));
  await pg.evaluate("document.querySelectorAll('dialog[open]').forEach(d=>d.close())");
  // 點過軌跡之後，走動時里程要回到目前位置
  {
    const left = () => pg.evaluate("[document.querySelector('#lLeft').textContent,document.querySelector('#nLeft').textContent,document.querySelector('#ahead').textContent]");
    await pg.evaluate("document.querySelectorAll('dialog[open]').forEach(d=>d.close())"); await walk(2);
    const q = await pg.evaluate("(()=>{const p=ridge.route.pts[Math.floor(ridge.route.pts.length*.3)];ridge.map.jumpTo({center:[p[0],p[1]],zoom:15});const a=ridge.map.project([p[0],p[1]]);return [a.x,a.y]})()");
    await zz(2500); await pg.touchscreen.tap(q[0], q[1]).catch(() => pg.mouse.click(q[0], q[1])); await zz(1500); const a1 = await left(), on = await pg.evaluate('ridge.inspect!=null');
    await walk(11); const a2 = await left(); ok('點軌跡後自動回到目前位置', on && await pg.evaluate('ridge.inspect==null') && a2[0].startsWith('剩餘'), { on, a1, a2 }); shot('c1');
  }
  // 標記照片、備份、還原、求救頁、停止定位
  const top = () => (adb('shell dumpsys activity activities').match(/(topResumedActivity|mResumedActivity|ResumedActivity)[=:].*/) || [''])[0];
  const shut = () => pg.evaluate("document.querySelectorAll('dialog[open]').forEach(d=>d.close())");
  const tapUi = async re => { // 用畫面上的文字找按鈕
    for (let k = 0; k < 6; k++) { try { adb('shell uiautomator dump /sdcard/u.xml'); const x = adb('shell cat /sdcard/u.xml'); for (const n of x.match(/<node [^>]*>/g) || []) { const m = n.match(/ text="([^"]*)"/), b = n.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/); if (m && b && re.test(m[1])) { adb(`shell input tap ${(+b[1] + +b[3]) >> 1} ${(+b[2] + +b[4]) >> 1}`); return m[1]; } } } catch {} await zz(1500); }
    return '';
  };
  await tapText('#btnMark'); await zz(500);
  await pg.evaluate("(async()=>{const c=document.createElement('canvas');c.width=3000;c.height=2000;const x=c.getContext('2d');x.fillStyle='#2a7';x.fillRect(0,0,3000,2000);const b=await new Promise(r=>c.toBlob(r,'image/jpeg'));const d=new DataTransfer();d.items.add(new File([b],'a.jpg',{type:'image/jpeg'}));const f=document.querySelector('#mkFile');f.files=d.files;f.dispatchEvent(new Event('change'))})()");
  await zz(3000); { const h = await pg.$('#mkAdd'); await h.scrollIntoViewIfNeeded(); await h.tap().catch(() => h.click()); await zz(4000); shot('b0'); const w = top(); ok('選照片視窗', !w.includes(PKG + '/.MainActivity'), w); adb('shell input keyevent 4'); await zz(2000); }
  await pg.evaluate("document.querySelector('#mkName').value='測試水源'"); shot('b1'); await tapText('#mkSave'); await zz(1500);
  ok('標記照片', await pg.evaluate("ridge.marks[0]?.photos?.length") === 1);
  await tapText('#btnTracks'); await tapText('#tabs [data-t=mine]'); await tapText('#bkSave'); await zz(4000); shot('b2');
  const sv = await tapUi(/^(save|儲存)$/i); await zz(4000); const bk = await pg.evaluate("document.querySelector('#toast').textContent"); ok('備份存檔', /已做好備份檔/.test(bk), { sv, bk });
  const file = adb('shell find /sdcard/ -name "ridge-backup*"').split('\n')[0].trim(); ok('備份檔在手機裡', !!file, file && adb(`shell ls -l ${file}`));
  await pg.evaluate("ridge.marks.length=0"); await shut(); await tapText('#btnTracks'); await tapText('#tabs [data-t=mine]'); await zz(800);
  try { const h = await pg.$('#bkLoad'); await h.scrollIntoViewIfNeeded(); await h.tap().catch(() => h.click()); } catch (e) { console.log('tap', e.message.slice(0, 200)); }
  await zz(4000); shot('b3'); let pf = await tapUi(/^ridge-backup/); if (!pf) { shot('b3b'); } await zz(5000); if (await pg.evaluate("document.querySelector('#dlgAsk').open")) await tapText('#askYes'); await zz(1500);
  ok('從備份檔還原', await pg.evaluate("ridge.marks.length") === 1, { pf, t: await pg.evaluate("document.querySelector('#toast').textContent"), top: top() }); shot('b4');
  adb(`shell am start -n ${PKG}/.MainActivity`); await zz(1500); await shut();
  await tapText('#btnSOS'); await zz(2500); shot('b5'); ok('求救頁', /北緯/.test(await pg.evaluate("document.querySelector('#soLat').textContent")), await pg.evaluate("document.querySelector('#dlgSOS').innerText.replace(/\\n/g,' ').slice(0,260)"));
  await pg.evaluate("document.querySelector('#soPhone').value='0900000000';document.querySelector('#soPhone').onchange({target:document.querySelector('#soPhone')})");
  await tapText('#soSms'); await zz(5000); const ms = top(); shot('b6'); ok('簡訊開啟（不送出）', !ms.includes(PKG), ms); adb(`shell am start -n ${PKG}/.MainActivity`); await zz(2000);
  await tapText('#dlgSOS a[href="tel:112"]'); await zz(4000); const dl = top(); shot('b7'); ok('撥號畫面開啟（不撥出）', /dial/i.test(dl), dl); ok('沒有撥出電話', !/mCallState=[12]/.test(adb('shell dumpsys telephony.registry')));
  adb(`shell am start -n ${PKG}/.MainActivity`); await zz(2000); await shut();
  await pg.evaluate("document.querySelector('#gpsOff').click()"); await zz(1500); geo(at(D + 60)); await zz(4000); ok('停止定位', await pg.evaluate("ridge.fix===null&&ridge.watch===null"));
  await tapText('#btnLocate'); for (let i = 0; i < 8 && !(await pg.evaluate('!!ridge.fix')); i++) { geo(at(D + 60 + i)); await zz(2000); } ok('重新定位', await pg.evaluate('!!ridge.fix'));
  await shut();
  // 撤退路線：真正的魯地圖上，各條路線中段都找得到地方可去
  for (const n of ['雪山主東', '玉山前五峰', '玉山後四峰', '馬博拉斯橫斷', '奇萊主北', '能高安東軍']) {
    const r = await pg.evaluate(async n => {
      const t = ridge.tracks.find(t => t.baiyue === n); if (!t) return null;
      const { Trails } = await import('./router.js'), z = (await ridge.pm.map.getHeader()).maxZoom, net = new Trails(async (z, x, y) => (await ridge.pm.map.getZxy(z, x, y))?.data, z), q = t.segs[0][Math.floor(t.segs[0].length * .4)];
      const s = await net.snap(q[0], q[1], 500); if (!s) return { snap: false }; const t0 = performance.now(), g = await net.reach(s);
      return { ms: Math.round(performance.now() - t0), tiles: net.tiles.size, partial: g.partial, far: Math.round(g.far || 0), list: g.list.map(x => `${x.type}:${x.name}${x.road ? '(路)' + (x.near || '') : ''} ${(x.length / 1000).toFixed(1)}km @${x.at.map(v => v.toFixed(4))}${x.closed > 20 ? ' 封閉' + Math.round(x.closed) : ''}`) };
    }, n);
    if (r) ok('撤退 ' + n, r.list?.some(x => x.startsWith('下山')) && !r.list.some(x => /岔路|吊掛|^下山:(?!車行)/.test(x)), r); else console.log('沒有這條路線', n);
  }
  await tapText('#btnSOS'); await zz(1500); await tapText('#soOut');
  for (let i = 0; i < 40 && await pg.evaluate("document.querySelector('#outAgain').hidden"); i++) await zz(1500);
  ok('撤退路線畫面', await pg.evaluate("document.querySelectorAll('#outList .item').length") >= 2, await pg.evaluate("document.querySelector('#outState').innerText+' | '+[...document.querySelectorAll('#outList h3,#outList .item')].map(x=>x.innerText.replace(/\\n/g,' ')).join(' | ')")); shot('c2');
  await pg.evaluate("[...document.querySelectorAll('#outList .item')].find(b=>!b.disabled).click()"); await zz(3500); ok('切換成撤退路線', await pg.evaluate("ridge.tracks.find(t=>t.id===ridge.active).name.startsWith('撤退：')")); shot('c3');
  // 留守人行程表
  await pg.evaluate("(()=>{document.querySelector('#btnTracks').click();document.querySelector('#tabs [data-t=mine]').click();[...document.querySelectorAll('.trk')].find(x=>x.innerText.includes('多日行程')).querySelector('strong').click()})()"); await zz(3000); await shut();
  await tapText('#btnDays'); await zz(1000); await tapText('#dyGuard'); await zz(5000); const gt = await pg.evaluate("document.querySelector('#gdText').textContent");
  ok('留守人行程表', /最晚回報/.test(gt) && /可能有訊號/.test(gt) && (gt.match(/^D\d /gm) || []).length === 3, gt.replace(/\n/g, ' / ')); shot('c4');
  await pg.evaluate("document.querySelector('#gdCopy').scrollIntoView()"); { await zz(500); const q = await pg.evaluate("(()=>{const b=document.querySelector('#gdCopy').getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()"); await pg.touchscreen.tap(q[0], q[1]).catch(() => pg.mouse.click(q[0], q[1])); } await zz(800); ok('複製行程表', /已複製/.test(await pg.evaluate("document.querySelector('#toast').textContent")), await pg.evaluate("[document.querySelector('#toast').textContent,!!navigator.share]")); shot('c5');
  await pg.evaluate("(()=>{const t=document.createElement('textarea');t.id='pt';document.querySelector('#dlgGuard').append(t);t.focus()})()"); await zz(500); adb('shell input keyevent 279'); await zz(1000);
  ok('剪貼簿內容正確', await pg.evaluate("document.querySelector('#pt').value.replace(/\\r/g,'')===document.querySelector('#gdText').textContent"), String(await pg.evaluate("document.querySelector('#pt').value.length"))); await pg.evaluate("document.querySelector('#pt').remove()");
  await tapText('#gdShare'); await zz(4000); const sh2 = top(); shot('c6'); ok('分享選單開啟（不送出）', /Chooser|Resolver/i.test(sh2), sh2); adb('shell input keyevent 4'); await zz(1500); adb(`shell am start -n ${PKG}/.MainActivity`); await zz(1500); await shut();
  // 離線冷啟動
  adb('shell cmd connectivity airplane-mode enable'); adb(`shell am force-stop ${PKG}`); await zz(2000);
  pg = await open(); await zz(5000); ok('飛航模式重開', await pg.evaluate("!!ridge.pm.map&&!!ridge.pm.dem&&ridge.map.queryRenderedFeatures().length>30&&ridge.tracks.some(t=>/^記錄/.test(t.name))")); shot('a9');
  console.log(bad ? `有 ${bad} 項失敗` : '全部通過'); process.exit(0);
})().catch(e => { console.log('CRASH', e.stack); shot('crash'); process.exit(1); });
