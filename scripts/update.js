// 자산 모니터 공개판: 시세 자료를 받아 data/*.json 으로 저장한다.
// GitHub Actions가 한 시간마다 이 파일을 돌린다(.github/workflows/update.yml). 노트북에서 돌려도 똑같이 된다: node scripts/update.js
//   data/history.json  주식·금·비트코인·코스피·환율 일별 기록 (하루 한 번만 새로)
//   data/apt.json      서울 아파트 KB 매매가격지수·㎡당 평균가 (하루 한 번만 새로)
//   data/live.json     지금 시세 (돌릴 때마다)
// 받는 방법은 노트북 프로그램(자산모니터/server.js)과 같다. 한쪽을 고치면 다른 쪽도 같이 고칠 것.
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, '..', 'data');
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36' };
const ASSETS = [
  { id: 'VOO', name: 'VOO', desc: '미국 S&P 500', yahoo: 'VOO', join: 'SPY', cur: 'USD', basis: '배당 재투자' },
  { id: 'SCHD', name: 'SCHD', desc: '미국 배당성장주', yahoo: 'SCHD', cur: 'USD', basis: '배당 재투자' },
  { id: 'DGRO', name: 'DGRO', desc: '미국 배당성장주(iShares)', yahoo: 'DGRO', cur: 'USD', basis: '배당 재투자' },
  { id: 'QQQ', name: 'QQQ', desc: '나스닥 100', yahoo: 'QQQ', cur: 'USD', basis: '배당 재투자' },
  { id: 'SMH', name: 'SMH', desc: '미국 반도체', yahoo: 'SMH', cur: 'USD', basis: '배당 재투자' },
  { id: 'GLD', name: 'GLD', desc: '금', yahoo: 'GLD', cur: 'USD', basis: '금 가격' },
  { id: 'BTC', name: '비트코인', desc: 'BTC', yahoo: 'BTC-USD', cur: 'USD', basis: '달러 가격', h24: true },
  { id: 'KOSPI', name: '코스피', desc: '한국 종합주가지수', yahoo: '^KS11', cur: 'PT', basis: '지수(배당 제외)' },
  { id: 'FX', name: '원/달러 환율', desc: '1달러 = 원', yahoo: 'KRW=X', cur: 'RATE', basis: '환율', clean: true },
];
const SEOUL = '11';
const FORCE = process.argv.includes('--force'); // 손으로 돌릴 때(Actions의 Run workflow)는 오늘 받은 것도 다시 받음

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const writeJson = (f, obj) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(obj)); };
const todayKst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

async function getJson(url) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0]}`);
  return r.json();
}
async function yahoo(q) {
  try { return await getJson('https://query1.finance.yahoo.com' + q); }
  catch (e) { return getJson('https://query2.finance.yahoo.com' + q); }
}

// ── 일별 기록 (d = 1970-01-01부터 날 수, v = 배당 재투자 수정 종가) ──
async function yahooDaily(sym) {
  const p2 = Math.floor(Date.now() / 1000) + 86400;
  const j = await yahoo(`/v8/finance/chart/${encodeURIComponent(sym)}?period1=0&period2=${p2}&interval=1d&events=div%2Csplit`);
  const r = j.chart.result[0], off = r.meta.gmtoffset || 0, ts = r.timestamp || [];
  const adj = (r.indicators.adjclose && r.indicators.adjclose[0].adjclose) || r.indicators.quote[0].close;
  const d = [], v = [];
  for (let i = 0; i < ts.length; i++) {
    const x = adj[i];
    if (x == null || !(x > 0)) continue;
    const day = Math.floor((ts[i] + off) / 86400), val = +x.toPrecision(7);
    if (d.length && d[d.length - 1] >= day) { if (d[d.length - 1] === day) v[v.length - 1] = val; continue; }
    d.push(day); v.push(val);
  }
  return { d, v };
}
// 앞뒤 날은 비슷한데 그날만 2.5% 넘게 튄 값 → 앞뒤 평균으로 (환율 기록의 잘못 찍힌 값)
function dropSpikes(s) {
  const v = s.v.slice();
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (let i = 1; i < v.length - 1; i++) {
      const a = v[i - 1], b = v[i], c = v[i + 1];
      if (Math.abs(c / a - 1) < 0.015 && Math.abs(b / a - 1) > 0.025 && Math.abs(b / c - 1) > 0.025 && Math.sign(b - a) === Math.sign(b - c)) { v[i] = +((a + c) / 2).toPrecision(7); changed = true; }
    }
    if (!changed) break;
  }
  return { d: s.d, v };
}
async function history() {
  const file = path.join(DATA, 'history.json'), old = readJson(file);
  if (!FORCE && old && old.fetched === todayKst() && ASSETS.every((x) => old.assets.some((a) => a.id === x.id && a.d && a.d.length))) { console.log('일별 기록: 오늘 이미 받음'); return; }
  const errors = {}, list = [];
  for (const a of ASSETS) {
    let rec = null;
    try {
      let s = await yahooDaily(a.yahoo);
      if (a.clean) s = dropSpikes(s);
      let joined = null;
      if (a.join) {
        const b = await yahooDaily(a.join), k = b.d.indexOf(s.d[0]);
        if (k > 0) {
          const f = s.v[0] / b.v[k];
          joined = { from: b.d[0], to: s.d[0], sym: a.join };
          s = { d: b.d.slice(0, k).concat(s.d), v: b.v.slice(0, k).map((x) => +(x * f).toPrecision(7)).concat(s.v) };
        }
      }
      if (s.d.length < 200) throw new Error('기록이 너무 짧음 ' + s.d.length);
      rec = { ...s, joined };
    } catch (e) {
      errors[a.id] = String(e.message || e);
      const prev = old && old.assets.find((x) => x.id === a.id);
      if (prev && prev.d) rec = { d: prev.d, v: prev.v, joined: prev.joined || null };
    }
    list.push({ id: a.id, name: a.name, desc: a.desc, cur: a.cur, basis: a.basis, h24: !!a.h24, ...(rec || {}) });
  }
  if (Object.keys(errors).length === ASSETS.length && old) { console.log('일별 기록: 모두 실패, 지난 기록 그대로', errors); return; }
  writeJson(file, { assets: list, fetched: todayKst(), at: Date.now(), errors });
  console.log('일별 기록 저장', Object.keys(errors).length ? errors : '');
}

// ── 지금 시세 ──
async function live() {
  const q = {}, errors = {}, now = Date.now() / 1000;
  const syms = ASSETS.filter((a) => a.id !== 'KOSPI').map((a) => a.yahoo);
  await Promise.all([
    yahoo(`/v7/finance/spark?symbols=${syms.map(encodeURIComponent).join(',')}&range=1d&interval=1d`).then((j) => {
      for (const it of j.spark.result) {
        const m = it.response && it.response[0] && it.response[0].meta;
        if (!m || !m.regularMarketPrice) continue;
        const reg = m.currentTradingPeriod && m.currentTradingPeriod.regular, a = ASSETS.find((x) => x.yahoo === it.symbol);
        q[a ? a.id : it.symbol] = {
          p: m.regularMarketPrice, prev: m.chartPreviousClose, t: m.regularMarketTime * 1000,
          day: Math.floor((m.regularMarketTime + (m.gmtoffset || 0)) / 86400),
          open: (a && a.h24) || !!(reg && now >= reg.start && now < reg.end), tz: m.exchangeTimezoneName,
        };
      }
    }).catch((e) => { errors.yahoo = String(e.message || e); }),
    getJson('https://polling.finance.naver.com/api/realtime/domestic/index/KOSPI').then((j) => {
      const x = j.datas[0];
      const p = parseFloat(x.closePriceRaw || String(x.closePrice).replace(/,/g, ''));
      const ch = parseFloat(x.compareToPreviousClosePriceRaw || String(x.compareToPreviousClosePrice).replace(/,/g, ''));
      const ds = String(x.localTradedAt || '').slice(0, 10).split('-').map(Number);
      q.KOSPI = { p, prev: +(p - ch).toFixed(2), t: Date.parse(x.localTradedAt), day: Date.UTC(ds[0], ds[1] - 1, ds[2]) / 86400e3, open: x.marketStatus === 'OPEN', tz: 'Asia/Seoul' };
    }).catch((e) => { errors.naver = String(e.message || e); }),
    getJson('https://api.upbit.com/v1/ticker?markets=KRW-BTC').then((j) => {
      q.UPBIT = { p: j[0].trade_price, prev: j[0].prev_closing_price, t: j[0].trade_timestamp };
    }).catch((e) => { errors.upbit = String(e.message || e); }),
  ]);
  const file = path.join(DATA, 'live.json'), old = readJson(file);
  if (!Object.keys(q).length && old) { console.log('지금 시세: 모두 실패, 지난 시세 그대로', errors); return; }
  // 받지 못한 종목은 지난 시세로 채운다
  if (old && old.q) for (const k of Object.keys(old.q)) if (!q[k]) q[k] = old.q[k];
  writeJson(file, { at: Date.now(), q, errors });
  console.log('지금 시세 저장', Object.keys(errors).length ? errors : '');
}

// ── 서울 아파트 (KB부동산 주택가격동향) ──
async function kb(name, params) {
  const j = await getJson('https://data-api.kbland.kr/bfmstat/weekMnthlyHuseTrnd/' + name + '?' + new URLSearchParams(params));
  const d = j.dataBody && j.dataBody.data;
  if (!d || !d.날짜리스트) throw new Error(`KB ${name} 응답 이상`);
  const n = d.날짜리스트.length;
  return { dates: d.날짜리스트, rows: d.데이터리스트.map((x) => ({ code: x.지역코드, name: x.지역명, v: x.dataList.slice(0, n).map((y) => (y == null ? null : +Number(y).toPrecision(7))) })) };
}
async function apt() {
  const file = path.join(DATA, 'apt.json'), old = readJson(file);
  if (!FORCE && old && old.fetched === todayKst()) { console.log('아파트: 오늘 이미 받음'); return; }
  try {
    const base = { 매물종별구분: '01', 매매전세코드: '01' };
    const [monthly, weekly, sqm, avg] = await Promise.all([
      kb('priceIndex', { 월간주간구분코드: '01', ...base, 지역코드: SEOUL, 기간: '50' }),
      kb('priceIndex', { 월간주간구분코드: '02', ...base, 지역코드: SEOUL, 기간: '2' }),
      kb('avgPrcPerSqmt', { ...base, 지역코드: SEOUL, 기간: '50' }),
      kb('avgPrc', { ...base, 기간: '50' }),
    ]);
    const seoulOnly = (t) => ({ dates: t.dates, rows: t.rows.filter((r) => r.code.startsWith('11')) });
    const avgKeep = { dates: avg.dates, rows: avg.rows.filter((r) => ['1100000000', '1A0000', '1B0000'].includes(r.code)) };
    writeJson(file, { fetched: todayKst(), at: Date.now(), monthly: seoulOnly(monthly), weekly: seoulOnly(weekly), sqm: seoulOnly(sqm), avg: avgKeep });
    console.log('아파트 저장');
  } catch (e) {
    console.log('아파트 실패(지난 자료 그대로):', e.message || e);
    if (!old) throw e;
  }
}

// ── MDD 대시보드 (mdd.html): 최근 1년 종가 최고점 대비 지금 얼마나 내려와 있나 ──
const MDD = [
  { g: 'ETF', id: 'DIA', name: '다우존스 30' }, { g: 'ETF', id: 'SPY', name: 'S&P 500' },
  { g: 'ETF', id: 'QQQ', name: '나스닥 100' }, { g: 'ETF', id: 'MAGS', name: '매그니피센트 7' },
  { g: 'ETF', id: 'SOXX', name: '반도체(iShares)' }, { g: 'ETF', id: 'SMH', name: '반도체(VanEck)' },
  { g: 'ETF', id: 'SCHD', name: '배당성장(슈왑)' }, { g: 'ETF', id: 'DGRO', name: '배당성장(iShares)' }, { g: 'ETF', id: 'GLDM', name: '금(GLDM)' },
  { g: 'BIG', id: 'AAPL', name: '애플' }, { g: 'BIG', id: 'MSFT', name: '마이크로소프트' },
  { g: 'BIG', id: 'NVDA', name: '엔비디아' }, { g: 'BIG', id: 'GOOGL', name: '알파벳' },
  { g: 'BIG', id: 'AMZN', name: '아마존' }, { g: 'BIG', id: 'META', name: '메타' },
  { g: 'BIG', id: 'TSLA', name: '테슬라' }, { g: 'BIG', id: 'SPCX', name: '스페이스X' },
  { g: 'BIG', id: 'ANT', name: '앤트로픽' },
];
async function mdd() {
  const file = path.join(DATA, 'mdd.json'), old = readJson(file) || { items: [] };
  const items = [], errors = {}, now = Math.floor(Date.now() / 1000);
  await Promise.all(MDD.map(async (a) => {
    try {
      // 최근 20년 일별 종가(액면분할 반영, 배당 미포함)
      const j = await yahoo(`/v8/finance/chart/${encodeURIComponent(a.id)}?period1=${now - Math.round(20 * 365.25 * 86400)}&period2=${now + 86400}&interval=1d`);
      const r = j.chart.result[0], m = r.meta, ts = r.timestamp || [], cl = r.indicators.quote[0].close || [], off = m.gmtoffset || 0;
      const all = [];
      for (let i = 0; i < ts.length; i++) if (cl[i] > 0) {
        const day = Math.floor((ts[i] + off) / 86400), v = +cl[i].toPrecision(7);
        if (all.length && all[all.length - 1][0] >= day) { if (all[all.length - 1][0] === day) all[all.length - 1] = [day, v, ts[i]]; continue; }
        all.push([day, v, ts[i]]);
      }
      if (!all.length) throw new Error('자료 없음');
      const p = m.regularMarketPrice || all[all.length - 1][1];
      // ① 최근 1년
      const cut = all[all.length - 1][0] - 365, yr = all.filter((x) => x[0] > cut);
      let hi = yr[0], lo = yr[0];
      for (const x of yr) { if (x[1] >= hi[1]) hi = x; if (x[1] <= lo[1]) lo = x; }
      let hiV = hi[1], hiT = hi[2];
      if (p > hiV) { hiV = p; hiT = m.regularMarketTime || hiT; }
      const young = all[0][2] > now - 300 * 86400;
      // ② 20년 최대 낙폭
      let pk = all[0][1], pkI = 0, mx = 0, mxP = 0, mxT = 0;
      for (let i = 0; i < all.length; i++) { if (all[i][1] >= pk) { pk = all[i][1]; pkI = i; } const d = all[i][1] / pk - 1; if (d < mx) { mx = d; mxP = pkI; mxT = i; } }
      // ③ 평범한 해의 하락: 꽉 찬 해마다 그 해 안에서 고점→저점으로 가장 많이 빠진 폭, 그 가운데 값
      const yOf = (day) => new Date(day * 864e5).getUTCFullYear(), firstY = yOf(all[0][0]), lastY = yOf(all[all.length - 1][0]);
      const idds = [];
      for (let y = firstY + 1; y < lastY; y++) {
        let b = -1; for (let i = 0; i < all.length; i++) { if (yOf(all[i][0]) < y) b = i; else break; }
        if (b < 0) continue;
        let yp = all[b][1], idd = 0;
        for (let i = b + 1; i < all.length && yOf(all[i][0]) === y; i++) { if (all[i][1] > yp) yp = all[i][1]; idd = Math.min(idd, all[i][1] / yp - 1); }
        idds.push(idd);
      }
      idds.sort((x, y) => x - y);
      const med = idds.length >= 3 ? (idds.length % 2 ? idds[(idds.length - 1) / 2] : (idds[idds.length / 2 - 1] + idds[idds.length / 2]) / 2) : null;
      // ④ 200일선: 최근 200거래일 종가 평균(200일이 안 되면 없음)
      const l200 = all.slice(-200), ma200 = l200.length >= 200 ? +(l200.reduce((s, x) => s + x[1], 0) / 200).toPrecision(7) : null;
      items.push({ ...a, p, prev: null, ma200, t: (m.regularMarketTime || 0) * 1000,
        hi: hiV, hiT: hiT * 1000, lo: lo[1], loT: lo[2] * 1000, dd: +((p / hiV - 1) * 100).toFixed(2), since: all[0][2] * 1000, young,
        typ: med === null ? null : +(med * 100).toFixed(1), typN: idds.length,
        mx: +(Math.min(mx, p / pk - 1) * 100).toFixed(1), mxFrom: all[mxP][2] * 1000, mxTo: all[mxT][2] * 1000, yrs: +((all[all.length - 1][0] - all[0][0]) / 365.25).toFixed(1),
        d: yr.map((x) => x[0]), c: yr.map((x) => x[1]) });
    } catch (e) {
      errors[a.id] = String(e.message || e);
      const o = old.items.find((x) => x.id === a.id);
      if (o) items.push(o);
    }
  }));
  items.sort((x, y) => MDD.findIndex((a) => a.id === x.id) - MDD.findIndex((a) => a.id === y.id));
  writeJson(file, { at: Date.now(), items, errors });
  console.log('MDD 저장', Object.keys(errors).length ? errors : '');
}

// ── 종목별 연평균 수익률(배당 재투자 포함, 최근 최대 10년) → data/cagr.json ──
// 기록이 3년 미만이면 proxy(비슷한 오래된 종목)로 대신 계산
const CAGR = [
  ['DIVO'], ['O'], ['GOOGL'], ['QQQI'], ['NVDA'], ['SPCX'], ['SCHD'], ['DGRO'], ['SMH'], ['SGOV'],
  ['IQQ', 'QQQ'], ['MAIN'], ['QLD'], ['TSLA'], ['AMZN'], ['MRVL'], ['MSFT'], ['PFE'], ['GLDM'], ['MO'],
  ['GGLL'], ['COPX'], ['ANT'], ['GOVT'],
  ['068760.KQ'], ['000660.KS'], ['068270.KS'], ['005387.KS'], ['418660.KS', 'QLD'], ['409820.KS', 'QLD'],
  ['078340.KQ'], ['464920.KS', 'SMH'], ['379810.KS', 'QQQ'], ['449190.KS', 'QQQ'], ['034020.KS'],
  ['449180.KS', 'SPY'], ['379800.KS', 'SPY'], ['035720.KS'], ['441640.KS', 'SCHD'], ['438100.KS'],
];
async function cagrOf(sym) {
  const now = Math.floor(Date.now() / 1000);
  const j = await yahoo(`/v8/finance/chart/${encodeURIComponent(sym)}?period1=${now - Math.round(10.05 * 365.25 * 86400)}&period2=${now + 86400}&interval=1d&events=div,split`);
  const r = j.chart.result[0], ts = r.timestamp || [], adj = (r.indicators.adjclose && r.indicators.adjclose[0].adjclose) || r.indicators.quote[0].close || [];
  const pts = []; for (let i = 0; i < ts.length; i++) if (adj[i] > 0) pts.push([ts[i], adj[i]]);
  if (pts.length < 2) throw new Error('자료 없음');
  const yrs = (pts[pts.length - 1][0] - pts[0][0]) / (365.25 * 86400);
  return { yrs: +yrs.toFixed(2), cagr: yrs >= 1 ? +(((pts[pts.length - 1][1] / pts[0][1]) ** (1 / yrs) - 1) * 100).toFixed(2) : null, from: pts[0][0] * 1000 };
}
async function cagr() {
  const file = path.join(DATA, 'cagr.json'), old = readJson(file) || { items: {} };
  if (!FORCE && old.at && Date.now() - old.at < 20 * 3600e3) { console.log('CAGR: 오늘 이미 받음'); return; }
  const items = {}, errors = {};
  await Promise.all(CAGR.map(async ([sym, proxy]) => {
    try {
      const a = await cagrOf(sym);
      if (a.yrs >= 3 || !proxy) { items[sym] = { ...a, proxy: null }; return; }
      const b = await cagrOf(proxy);
      items[sym] = { ...b, own: a.cagr, ownYrs: a.yrs, proxy };
    } catch (e) { errors[sym] = String(e.message || e); if (old.items[sym]) items[sym] = old.items[sym]; }
  }));
  writeJson(file, { at: Date.now(), items, errors });
  console.log('CAGR 저장', Object.keys(errors).length ? errors : '');
}

// ── 종목별 배당(최근 1년, 주당) → data/div.json ── 수량·금액은 넣지 않음
async function div() {
  const file = path.join(DATA, 'div.json'), old = readJson(file) || { items: {} };
  if (!FORCE && old.at && Date.now() - old.at < 20 * 3600e3) { console.log('배당: 오늘 이미 받음'); return; }
  const items = {}, errors = {}, now = Math.floor(Date.now() / 1000);
  await Promise.all(CAGR.map(async ([sym]) => {
    try {
      const j = await yahoo(`/v8/finance/chart/${encodeURIComponent(sym)}?period1=${now - 2 * 366 * 86400}&period2=${now + 86400}&interval=1mo&events=div`);
      const r = j.chart.result[0], m = r.meta, evs = Object.values((r.events && r.events.dividends) || {}).sort((a, b) => a.date - b.date);
      const yr = evs.filter((e) => e.date > now - 365 * 86400);
      const ttm = yr.reduce((a, e) => a + e.amount, 0);
      const months = [...new Set(yr.map((e) => new Date(e.date * 1000).getUTCMonth() + 1))].sort((a, b) => a - b);
      const price = m.regularMarketPrice || null;
      items[sym] = { cur: m.currency || null, ttm: +ttm.toFixed(4), n: yr.length, months, last: evs.length ? { t: evs[evs.length - 1].date * 1000, a: evs[evs.length - 1].amount } : null,
        price, yield: price && ttm ? +((ttm / price) * 100).toFixed(2) : 0 };
    } catch (e) { errors[sym] = String(e.message || e); if (old.items[sym]) items[sym] = old.items[sym]; }
  }));
  writeJson(file, { at: Date.now(), items, errors });
  console.log('배당 저장', Object.keys(errors).length ? errors : '');
}

// ── ONEONENINE ETF용: 5년 주간 가격(배당 재투자) + 비교 ETF 최신가 → data/hist.json, data/bench.json ──
const BENCH = ['QQQ', 'SPY', 'SCHD', 'DGRO'];
async function hist() {
  const file = path.join(DATA, 'hist.json'), old = readJson(file);
  const items = {}, errors = {}, now = Math.floor(Date.now() / 1000);
  const syms = [...new Set([...CAGR.map((x) => x[0]), ...CAGR.filter((x) => x[1]).map((x) => x[1]), ...BENCH, 'KRW=X'])];
  // 비교 ETF 최신가는 매번
  const bench = { at: Date.now(), q: {} };
  await Promise.all(BENCH.concat('KRW=X').map(async (s) => {
    try { const j = await yahoo(`/v8/finance/chart/${encodeURIComponent(s)}?range=5d&interval=1d`); const m = j.chart.result[0].meta; bench.q[s] = { p: m.regularMarketPrice, t: (m.regularMarketTime || 0) * 1000 }; } catch (e) { bench.q[s] = null; }
  }));
  writeJson(path.join(DATA, 'bench.json'), bench);
  if (!FORCE && old && old.at && Date.now() - old.at < 20 * 3600e3) { console.log('5년 기록: 오늘 이미 받음'); return; }
  await Promise.all(syms.map(async (s) => {
    try {
      const j = await yahoo(`/v8/finance/chart/${encodeURIComponent(s)}?period1=${now - Math.round(5.1 * 365.25 * 86400)}&period2=${now + 86400}&interval=1wk&events=div,split`);
      const r = j.chart.result[0], ts = r.timestamp || [], adj = (r.indicators.adjclose && r.indicators.adjclose[0].adjclose) || r.indicators.quote[0].close || [];
      const d = [], c = [];
      for (let i = 0; i < ts.length; i++) if (adj[i] > 0) { d.push(Math.floor(ts[i] / 86400)); c.push(+adj[i].toPrecision(6)); }
      items[s] = { cur: r.meta.currency || null, d, c };
    } catch (e) { errors[s] = String(e.message || e); if (old && old.items && old.items[s]) items[s] = old.items[s]; }
  }));
  writeJson(file, { at: Date.now(), items, errors });
  console.log('5년 기록 저장', Object.keys(errors).length ? errors : '');
}

(async () => {
  await Promise.all([history(), live(), apt(), mdd(), cagr(), div(), hist()]);
})().catch((e) => { console.error(e); process.exit(1); });
