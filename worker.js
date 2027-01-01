import { WorkerEntrypoint } from "cloudflare:workers";
import { ET_NAME, etfTrendDaily } from "./etf-trend-worker.js";
// Trend Insight — Cloudflare Worker
// 1) 시장 온도계: cron(매 거래일 13:00·16:00 KST)마다 코스피/코스닥 + 다우/나스닥/S&P500
//    지표를 KV에 저장,
//    /data/market-gauge.json 제공, /api/refresh-gauge 수동 갱신.
// 2) Stock Cockpit(/api/cockpit/*): 종목검색·시세·일봉분석·거래량상위·정배열 스크리너.
//    PC가 꺼져 있어도 폰에서 /cockpit 접속으로 종목 분석 가능.

const R1 = v => Math.round(v * 10) / 10;
const R2 = v => Math.round(v * 100) / 100;

async function fetchIndex(symbol, count = 420) {
  const url = `https://fchart.stock.naver.com/sise.nhn?symbol=${symbol}&timeframe=day&count=${count}&requestType=0`;
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`fetch ${symbol}: HTTP ${res.status}`);
  const txt = new TextDecoder("utf-8", { fatal: false }).decode(await res.arrayBuffer());
  const rows = [];
  const re = /data="([0-9|.\-]+)"/g;
  let m;
  while ((m = re.exec(txt))) {
    const f = m[1].split("|");
    if (f.length >= 5) rows.push({ date: f[0], open: +f[1], high: +f[2], low: +f[3], close: +f[4] });
  }
  if (rows.length < 100) throw new Error(`fetch ${symbol}: rows=${rows.length}`);
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  return rows;
}

// 미국 지수용 — 네이버 fchart는 해외지수를 제공하지 않아 야후 파이낸스 사용.
// 반환 형식은 fetchIndex와 동일(date/open/high/low/close, 날짜 오름차순).
// 야후 일봉 타임스탬프는 현지 장 시작 시각이라 KST로 변환해도 미국 현지 거래일과 같은 날짜가 된다.
async function fetchIndexYahoo(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=2y&interval=1d`;
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`yahoo ${symbol}: HTTP ${res.status}`);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  const q = r?.indicators?.quote?.[0];
  if (!r || !q) throw new Error(`yahoo ${symbol}: bad payload`);
  const rows = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const c = q.close[i];
    if (c === null || c === undefined) continue;
    const date = new Date(r.timestamp[i] * 1000 + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, "");
    rows.push({ date, open: q.open[i] ?? c, high: q.high[i] ?? c, low: q.low[i] ?? c, close: c });
  }
  if (rows.length < 100) throw new Error(`yahoo ${symbol}: rows=${rows.length}`);
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  return rows;
}

function ema(vals, n) {
  const k = 2 / (n + 1), out = [vals[0]];
  for (let i = 1; i < vals.length; i++) out.push(vals[i] * k + out[i - 1] * (1 - k));
  return out;
}

function macdOsc(closes) {
  const e12 = ema(closes, 12), e26 = ema(closes, 26);
  const macd = e12.map((v, i) => v - e26[i]);
  const sig = ema(macd, 9);
  return macd.map((v, i) => v - sig[i]);
}

function rsiSeries(closes, n = 14) {
  const out = new Array(closes.length).fill(null);
  let gains = 0, losses = 0, ag = null, al = null;
  for (let i = 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1], g = Math.max(ch, 0), l = Math.max(-ch, 0);
    if (i <= n) {
      gains += g; losses += l;
      if (i === n) { ag = gains / n; al = losses / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); }
    } else {
      ag = (ag * (n - 1) + g) / n;
      al = (al * (n - 1) + l) / n;
      out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    }
  }
  return out;
}

function sma(series, m) {
  const out = new Array(series.length).fill(null);
  for (let i = 0; i < series.length; i++) {
    const w = series.slice(Math.max(0, i - m + 1), i + 1).filter(x => x !== null);
    if (w.length === m) out[i] = w.reduce((a, b) => a + b, 0) / m;
  }
  return out;
}

function stochSlow(rows, n = 14, kS = 3, dS = 3) {
  const fast = new Array(rows.length).fill(null);
  for (let i = n - 1; i < rows.length; i++) {
    const w = rows.slice(i - n + 1, i + 1);
    const hh = Math.max(...w.map(x => x.high)), ll = Math.min(...w.map(x => x.low));
    fast[i] = hh === ll ? 50 : ((rows[i].close - ll) / (hh - ll)) * 100;
  }
  const slowK = sma(fast, kS);
  return [slowK, sma(slowK, dS)];
}

function psychological(closes, n = 10) {
  const out = new Array(closes.length).fill(null);
  for (let i = n; i < closes.length; i++) {
    let ups = 0;
    for (let j = i - n + 1; j <= i; j++) if (closes[j] > closes[j - 1]) ups++;
    out[i] = (ups / n) * 100;
  }
  return out;
}

function pctRank(series, i, window = 252) {
  const lo = Math.max(0, i - window + 1);
  const w = series.slice(lo, i + 1).filter(v => v !== null);
  const v = series[i];
  if (v === null || w.length < 30) return null;
  let below = 0, eq = 0;
  for (const x of w) { if (x < v) below++; else if (x === v) eq++; }
  return ((below + 0.5 * eq) / w.length) * 100;
}

function zone(score) {
  if (score >= 75) return "과매수";
  if (score >= 60) return "과열 근접";
  if (score > 40) return "중립";
  if (score > 25) return "과매도 근접";
  return "과매도";
}

function analyze(rows) {
  const closes = rows.map(r => r.close);
  const osc = macdOsc(closes);
  const rsi = rsiSeries(closes);
  const [sk, sd] = stochSlow(rows);
  const psy = psychological(closes);

  const comp = rows.map((_, i) => {
    const mp = pctRank(osc, i);
    if (mp === null || rsi[i] === null || sk[i] === null || psy[i] === null) return null;
    return R1((mp + rsi[i] + sk[i] + psy[i]) / 4);
  });

  const snapshot = j => ({
    date: rows[j].date,
    close: R2(closes[j]),
    change_pct: R2((closes[j] / closes[j - 1] - 1) * 100),
    indicators: {
      macd_osc: R2(osc[j]),
      macd_score: R1(pctRank(osc, j)),
      rsi: R1(rsi[j]),
      stoch_k: R1(sk[j]),
      stoch_d: R1(sd[j]),
      psy: R1(psy[j]),
    },
    score: comp[j],
    zone: zone(comp[j]),
  });

  const out = snapshot(rows.length - 1);
  out.history = [];
  for (let j = Math.max(1, rows.length - 90); j < rows.length; j++)
    if (comp[j] !== null) out.history.push(snapshot(j));
  return out;
}

function kstNow() {
  return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ") + " KST";
}

/* ═══════════ 코인 온도계 자동 갱신 (업비트 KRW 일봉) ═══════════
   시장 온도계와 동일 4지표 + 다바스 60일 박스 근사 진입판정 + 김치프리미엄.
   결과는 KV "crypto-gauge" — /data/crypto-gauge.json 이 KV 우선으로 서빙. */
const CRYPTO_COINS = [
  { sym: "BTC", mkt: "KRW-BTC", usd: "BTC-USD" },
  { sym: "ETH", mkt: "KRW-ETH", usd: "ETH-USD" },
  { sym: "XRP", mkt: "KRW-XRP", usd: "XRP-USD" },
];

async function fetchUpbitDays(market, want = 420) {
  let raw = [], to = "";
  while (raw.length < want) {
    const url = `https://api.upbit.com/v1/candles/days?market=${market}&count=200${to ? `&to=${encodeURIComponent(to)}` : ""}`;
    const res = await fetch(url, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`upbit ${market}: HTTP ${res.status}`);
    const j = await res.json();
    if (!j.length) break;
    raw = raw.concat(j);
    to = j[j.length - 1].candle_date_time_utc;
    if (j.length < 200) break;
  }
  const rows = raw.map(c => ({
    date: c.candle_date_time_kst.slice(0, 10).replace(/-/g, ""),
    open: c.opening_price, high: c.high_price, low: c.low_price, close: c.trade_price,
  }));
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  if (rows.length < 100) throw new Error(`upbit ${market}: rows=${rows.length}`);
  return rows;
}

function cryptoEntryCalc(rows) {
  const n = rows.length, closes = rows.map(r => r.close);
  const last = rows[n - 1], close = last.close;
  const maAt = (p, endIdx) => {
    if (endIdx + 1 < p) return null;
    let s = 0; for (let i = endIdx - p + 1; i <= endIdx; i++) s += closes[i];
    return s / p;
  };
  const ma50 = maAt(50, n - 1), ma150 = maAt(150, n - 1), ma200 = maAt(200, n - 1);
  const ma200p = maAt(200, n - 21);
  const yr = rows.slice(-252);
  const hi52 = Math.max(...yr.map(r => r.high)), lo52 = Math.min(...yr.map(r => r.low));
  const conds = [
    ma50 !== null && close > ma50,
    ma150 !== null && close > ma150,
    ma200 !== null && close > ma200,
    ma150 !== null && ma200 !== null && ma150 > ma200,
    ma200 !== null && ma200p !== null && ma200 > ma200p,
    close >= lo52 * 1.3,
    close >= hi52 * 0.75,
  ];
  const tt = conds.filter(Boolean).length;
  let trs = [];
  for (let i = Math.max(1, n - 20); i < n; i++) {
    trs.push(Math.max(rows[i].high - rows[i].low,
      Math.abs(rows[i].high - rows[i - 1].close), Math.abs(rows[i].low - rows[i - 1].close)));
  }
  const N = trs.reduce((a, b) => a + b, 0) / trs.length;
  const box = rows.slice(-61, -1);
  const pivot = Math.max(...box.map(r => r.high));
  const dist = (close / pivot - 1) * 100;
  let verdict = "NO_SETUP";
  if (tt >= 5 && dist > 0 && dist <= 3) verdict = "BUY_POINT";
  else if (tt >= 5 && dist > -8 && dist <= 0) verdict = "SETUP";
  else if (dist > 3) verdict = "EXTENDED";
  return {
    verdict, pattern: "BOX60", pivot: Math.round(pivot),
    dist_to_pivot_pct: R1(dist), tt_passed: tt, tt_total: 7,
    stop: Math.round(close - 2 * N),
  };
}

async function updateCryptoGauge(env) {
  let data = null;
  try { data = JSON.parse((await env.GAUGE_KV.get("crypto-gauge")) || "null"); } catch (e) { data = null; }
  if (!data) {
    try {
      const r = await env.ASSETS.fetch("https://seed/data/crypto-gauge.json");
      if (r.ok) data = await r.json();
    } catch (e) { /* seed 없음 */ }
  }
  if (!data || !data.coins) data = { coins: {} };

  let usdkrw = null;
  try { const fx = await fetchIndexYahoo("KRW=X"); usdkrw = fx[fx.length - 1].close; } catch (e) { /* 김프 생략 */ }

  const failed = [];
  for (const c of CRYPTO_COINS) {
    try {
      const rows = await fetchUpbitDays(c.mkt);
      const a = analyze(rows);
      const old = (data.coins[c.sym] && data.coins[c.sym].history) || [];
      const oldBy = {};
      old.forEach(h => { oldBy[h.date] = h; });
      const hist = a.history.map(s => {
        const o = oldBy[s.date];
        if (o) {
          if (o.kimchi_pct != null) s.kimchi_pct = o.kimchi_pct;
          if (o.entry) s.entry = o.entry;
        }
        return s;
      });
      const lastSnap = hist[hist.length - 1];
      lastSnap.entry = cryptoEntryCalc(rows);
      if (usdkrw) {
        try {
          const r = await fetch(`https://api.coinbase.com/v2/prices/${c.usd}/spot`, { headers: { accept: "application/json" } });
          if (r.ok) {
            const usd = parseFloat((await r.json()).data.amount);
            if (usd > 0) lastSnap.kimchi_pct = R2((rows[rows.length - 1].close / (usd * usdkrw) - 1) * 100);
          }
        } catch (e) { /* 김프 생략 */ }
      }
      const merged = old.filter(h => !hist.some(s => s.date === h.date)).concat(hist);
      merged.sort((x, y) => (x.date < y.date ? -1 : 1));
      data.coins[c.sym] = { history: merged.slice(-200) };
    } catch (e) {
      failed.push(`${c.sym}: ${String(e)}`);
    }
  }
  if (!CRYPTO_COINS.some(c => data.coins[c.sym])) throw new Error(`updateCryptoGauge 전부 실패: ${failed.join(" | ")}`);
  data.updated = kstNow();
  if (failed.length) data.warnings = failed; else delete data.warnings;
  await env.GAUGE_KV.put("crypto-gauge", JSON.stringify(data));
  return data;
}

// 지수 정의 — 국내는 네이버, 미국은 야후. 게시 순서 = 페이지 표시 순서.
const GAUGE_INDICES = [
  { key: "kospi",  src: "naver", sym: "KOSPI" },
  { key: "kosdaq", src: "naver", sym: "KOSDAQ" },
  { key: "dow",    src: "yahoo", sym: "%5EDJI" },
  { key: "nasdaq", src: "yahoo", sym: "%5EIXIC" },
  { key: "sp500",  src: "yahoo", sym: "%5EGSPC" },
];

async function updateGauge(env) {
  const settled = await Promise.allSettled(
    GAUGE_INDICES.map(ix => (ix.src === "naver" ? fetchIndex(ix.sym) : fetchIndexYahoo(ix.sym)))
  );

  // 한 지수 실패가 나머지 갱신을 막지 않도록 이전 KV 값을 남겨둔다
  let prev = null;
  try { prev = JSON.parse((await env.GAUGE_KV.get("market-gauge")) || "null"); } catch (e) { prev = null; }

  const data = { updated: kstNow() };
  const failed = [];
  GAUGE_INDICES.forEach((ix, i) => {
    const s = settled[i];
    if (s.status === "fulfilled") {
      try {
        data[ix.key] = analyze(s.value);
        return;
      } catch (e) {
        failed.push(`${ix.key}: ${String(e)}`);
      }
    } else {
      failed.push(`${ix.key}: ${String(s.reason)}`);
    }
    if (prev && prev[ix.key]) data[ix.key] = prev[ix.key]; // 직전 값 유지
  });

  if (!GAUGE_INDICES.some(ix => data[ix.key])) throw new Error(`updateGauge 전부 실패: ${failed.join(" | ")}`);
  if (failed.length) data.warnings = failed;

  await env.GAUGE_KV.put("market-gauge", JSON.stringify(data));
  return data;
}

const JSON_HEADERS = {
  "content-type": "application/json;charset=utf-8",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
};

/* ═══════════════════ Stock Cockpit (/api/cockpit/*) ═══════════════════ */

const CK_HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  "referer": "https://finance.naver.com/",
};

// ── 종목명 → 코드 검색 (네이버 자동완성) ──
async function ckSearch(q) {
  const url = `https://ac.stock.naver.com/ac?q=${encodeURIComponent(q)}&target=stock`;
  const r = await fetch(url, { headers: CK_HEADERS });
  if (!r.ok) throw new Error(`search HTTP ${r.status}`);
  const j = await r.json();
  return (j.items || [])
    .filter(x => x.category === "stock" && x.nationCode === "KOR")
    .slice(0, 8)
    .map(x => ({ code: x.code, name: x.name, market: x.typeName }));
}

// ── 일봉 OHLCV (네이버 siseJson) ──
async function ckOHLCV(code, days = 200) {
  const now = new Date(Date.now() + 9 * 3600e3);
  const end = now.toISOString().slice(0, 10).replace(/-/g, "");
  const startD = new Date(now.getTime() - (days * 1.9 + 60) * 86400e3);
  const start = startD.toISOString().slice(0, 10).replace(/-/g, "");
  const url = `https://api.finance.naver.com/siseJson.naver?symbol=${code}&requestType=1&startTime=${start}&endTime=${end}&timeframe=day`;
  const r = await fetch(url, { headers: CK_HEADERS });
  if (!r.ok) throw new Error(`ohlcv HTTP ${r.status}`);
  const txt = (await r.text()).trim().replace(/'/g, '"');
  const arr = JSON.parse(txt);
  const rows = [];
  for (let i = 1; i < arr.length; i++) {
    const [d, o, h, l, c, v] = arr[i];
    const date = String(d);
    if (![o, h, l, c, v].every(x => Number.isFinite(Number(x)))) continue;
    rows.push({
      date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`,
      open: +o, high: +h, low: +l, close: +c, volume: +v,
    });
  }
  return rows;
}

// ── 실시간 시세 (네이버 폴링) ──
async function ckQuote(code) {
  const url = `https://polling.finance.naver.com/api/realtime/domestic/stock/${code}`;
  const r = await fetch(url, { headers: CK_HEADERS });
  if (!r.ok) throw new Error(`quote HTTP ${r.status}`);
  const j = await r.json();
  const d = j.datas && j.datas[0];
  if (!d) throw new Error("quote: no data");
  const num = x => { const n = Number(String(x ?? "").replace(/,/g, "")); return Number.isFinite(n) ? n : null; };
  // 하락(4=하한, 5=하락)이면 대비/등락률에 음수 부호 적용
  const dir = d.compareToPreviousPrice && ["4", "5"].includes(String(d.compareToPreviousPrice.code)) ? -1 : 1;
  const abs = v => (v == null ? null : Math.abs(v) * dir);
  return {
    code,
    name: d.stockName || d.nm || null,
    price: num(d.closePriceRaw ?? d.closePrice ?? d.nv),
    change: abs(num(d.compareToPreviousClosePriceRaw ?? d.compareToPreviousClosePrice ?? d.cv)),
    change_rate: abs(num(d.fluctuationsRatioRaw ?? d.fluctuationsRatio ?? d.cr)),
    volume: num(d.accumulatedTradingVolumeRaw ?? d.accumulatedTradingVolume ?? d.aq),
    market_status: d.marketStatus || d.ms || null,
  };
}

// 폴링 API 실패/차단 시: 일봉 마지막 2봉으로 시세 구성 + 자동완성으로 종목명 조회
async function ckQuoteFallback(code, rows) {
  const n = rows.length;
  const last = rows[n - 1], prev = rows[n - 2];
  let name = null;
  try {
    const items = await ckSearch(code);
    const hit = items.find(x => x.code === code) || items[0];
    if (hit) name = hit.name;
  } catch (e) { /* 이름 조회 실패 허용 */ }
  const change = prev ? last.close - prev.close : null;
  return {
    code, name,
    price: last.close,
    change,
    change_rate: change != null && prev.close ? R2((change / prev.close) * 100) : null,
    volume: last.volume,
    market_status: null,
    as_of: last.date,
  };
}

// ── 글로벌 지수 (Yahoo) ──
async function ckIndex(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=10d&interval=1d`;
  const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = (await r.json()).chart.result[0];
  const m = j.meta;
  const closes = (j.indicators.quote[0].close || []).filter(c => c != null);
  const price = m.regularMarketPrice ?? (closes.length ? closes[closes.length - 1] : null);
  const prev = closes.length >= 2 ? closes[closes.length - 2] : m.chartPreviousClose;
  const chg = price != null && prev != null ? price - prev : null;
  const rate = chg != null && prev ? (chg / prev) * 100 : null;
  return { symbol, price: price != null ? R2(price) : null, change: chg != null ? R2(chg) : null, change_rate: rate != null ? R2(rate) : null };
}

async function ckIndices() {
  const syms = { "코스피": "^KS11", "코스닥": "^KQ11", "나스닥": "^IXIC", "원/달러": "KRW=X" };
  const out = {};
  await Promise.all(Object.entries(syms).map(async ([label, sym]) => {
    try { out[label] = await ckIndex(sym); }
    catch (e) { out[label] = { error: String(e).slice(0, 40) }; }
  }));
  return out;
}

// ── 기술적 지표 분석 (indicators.py 포팅) ──
function ckMA(closes, p) {
  const out = new Array(closes.length).fill(null);
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i];
    if (i >= p) sum -= closes[i - p];
    if (i >= p - 1) out[i] = sum / p;
  }
  return out;
}

function ckMACD(closes, fast = 12, slow = 26, signal = 9) {
  const ef = ema(closes, fast), es = ema(closes, slow);
  const line = ef.map((v, i) => v - es[i]);
  const sig = ema(line, signal);
  const hist = line.map((v, i) => v - sig[i]);
  return [line, sig, hist];
}

function ckMid(rows, period) {
  const out = new Array(rows.length).fill(null);
  for (let i = period - 1; i < rows.length; i++) {
    const w = rows.slice(i - period + 1, i + 1);
    out[i] = (Math.max(...w.map(x => x.high)) + Math.min(...w.map(x => x.low))) / 2;
  }
  return out;
}

function ckIchimoku(rows, conv = 9, base = 26, spanB = 52, shift = 26) {
  const tenkan = ckMid(rows, conv), kijun = ckMid(rows, base), midB = ckMid(rows, spanB);
  const n = rows.length;
  const senkouA = new Array(n).fill(null), senkouB = new Array(n).fill(null);
  for (let i = shift; i < n; i++) {
    const t = tenkan[i - shift], k = kijun[i - shift];
    if (t != null && k != null) senkouA[i] = (t + k) / 2;
    if (midB[i - shift] != null) senkouB[i] = midB[i - shift];
  }
  return { tenkan, kijun, senkouA, senkouB };
}

function ckAnalyze(rows) {
  const periods = [5, 20, 60, 120];
  const closes = rows.map(r => r.close);
  const n = rows.length;
  const cur = closes[n - 1];
  const mas = {};
  for (const p of periods) mas[p] = ckMA(closes, p);
  const maNow = {};
  for (const p of periods) maNow[p] = mas[p][n - 1];

  const ladder = [cur, ...periods.map(p => maNow[p])];
  let steps = 0;
  for (let i = 0; i < ladder.length - 1; i++)
    if (ladder[i] != null && ladder[i + 1] != null && ladder[i] > ladder[i + 1]) steps++;
  const jby = steps === ladder.length - 1;

  const [mLine, mSig, mHist] = ckMACD(closes);
  const mNow = mLine[n - 1], sNow = mSig[n - 1], mPrev = mLine[n - 2], sPrev = mSig[n - 2];

  const ich = ckIchimoku(rows);
  const tNow = ich.tenkan[n - 1], kNow = ich.kijun[n - 1];
  const saNow = ich.senkouA[n - 1], sbNow = ich.senkouB[n - 1];
  const cloudVals = [saNow, sbNow].filter(v => v != null);
  const cloudTop = cloudVals.length ? Math.max(...cloudVals) : null;
  const cloudBot = cloudVals.length ? Math.min(...cloudVals) : null;

  const out = {
    bars: n,
    price: cur,
    ma: Object.fromEntries(periods.map(p => [p, maNow[p] != null ? R2(maNow[p]) : null])),
    jeongbaeyeol: jby,
    jby_steps: `${steps}/${ladder.length - 1}`,
    macd: {
      macd: R2(mNow), signal: R2(sNow), hist: R2(mHist[n - 1]),
      above_signal: mNow > sNow,
      golden_cross: mNow > sNow && mPrev <= sPrev,
      dead_cross: mNow < sNow && mPrev >= sPrev,
    },
    ichimoku: {
      tenkan: tNow != null ? R1(tNow) : null,
      kijun: kNow != null ? R1(kNow) : null,
      cloud_top: cloudTop != null ? R1(cloudTop) : null,
      cloud_bot: cloudBot != null ? R1(cloudBot) : null,
      above_cloud: cloudTop != null && cur > cloudTop,
      tenkan_over_kijun: tNow != null && kNow != null && tNow > kNow,
    },
  };
  const score = [out.jeongbaeyeol, out.macd.above_signal, out.ichimoku.above_cloud, out.ichimoku.tenkan_over_kijun]
    .reduce((a, b) => a + (b ? 1 : 0), 0);
  out.score = score;
  out.verdict = score >= 3 ? "강세" : score === 2 ? "중립" : "약세";
  return out;
}

function ckChart(rows, last = 120) {
  const periods = [5, 20, 60, 120];
  const closes = rows.map(r => r.close);
  const mas = {};
  for (const p of periods) mas[p] = ckMA(closes, p);
  const [mLine, mSig, mHist] = ckMACD(closes);
  const ich = ckIchimoku(rows);
  const tail = arr => arr.slice(-last).map(v => (v == null || !Number.isFinite(v) ? null : R2(v)));
  return {
    date: rows.slice(-last).map(r => r.date),
    open: tail(rows.map(r => r.open)), high: tail(rows.map(r => r.high)),
    low: tail(rows.map(r => r.low)), close: tail(closes), volume: tail(rows.map(r => r.volume)),
    ma: Object.fromEntries(periods.map(p => [String(p), tail(mas[p])])),
    macd: tail(mLine), signal: tail(mSig), hist: tail(mHist),
    senkou_a: tail(ich.senkouA), senkou_b: tail(ich.senkouB),
    tenkan: tail(ich.tenkan), kijun: tail(ich.kijun),
  };
}

async function ckAnalyzeFull(code) {
  const rows = await ckOHLCV(code, 200);
  if (rows.length < 120) return { ok: false, error: "120봉 미만(상장초기 종목)" };
  let quote = null;
  try { quote = await ckQuote(code); } catch (e) { /* 시세 실패해도 분석은 제공 */ }
  if (!quote || quote.price == null) {
    try { quote = await ckQuoteFallback(code, rows); } catch (e) { /* 폴백도 실패 허용 */ }
  }
  const signals = ckAnalyze(rows);
  const chart = ckChart(rows, 120);
  return { ok: true, data: { code, name: (quote && quote.name) || code, quote, signals, chart } };
}

// ── 거래량 상위 (네이버 sise_quant, EUC-KR) ──
// ETF·ETN·인버스·레버리지 등 패시브 상품 판별 (브랜드 접두어 + 키워드)
const CK_ETF_PREFIX = /^(KODEX|TIGER|RISE|ACE|SOL|PLUS|HANARO|KIWOOM|KOSEF|KBSTAR|ARIRANG|KTOP|TREX|UNICORN|TIMEFOLIO|BNK|FOCUS|1Q|WOORI|DAISHIN|마이티|마이다스|히어로즈|파워)\b/i;
const CK_ETF_KEYWORD = /(ETN|ETF|레버리지|인버스|선물|합성|액티브|채권|배당혼합|TOP\s?\d)/i;
function ckIsEtf(name) {
  return CK_ETF_PREFIX.test(name) || CK_ETF_KEYWORD.test(name);
}

async function ckRanking(market = "KOSPI", top = 10, includeEtf = false) {
  const sosok = market.toUpperCase() === "KOSDAQ" ? 1 : 0;
  const r = await fetch(`https://finance.naver.com/sise/sise_quant.naver?sosok=${sosok}`, { headers: CK_HEADERS });
  if (!r.ok) throw new Error(`ranking HTTP ${r.status}`);
  const txt = new TextDecoder("euc-kr").decode(await r.arrayBuffer());
  const out = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(txt)) && out.length < top) {
    const chunk = m[1];
    if (!chunk.includes('class="tltle"')) continue;
    const codeM = chunk.match(/code=(\d{6})/);
    const nameM = chunk.match(/class="tltle"[^>]*>([^<]+)</);
    if (!codeM || !nameM) continue;
    if (!includeEtf && ckIsEtf(nameM[1].trim())) continue;
    const tds = [...chunk.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)]
      .map(x => x[1].replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim());
    out.push({
      code: codeM[1], name: nameM[1].trim(),
      price: tds[2] || "", change_rate: tds[4] || "", volume: tds[5] || "",
      market: market.toUpperCase(),
    });
  }
  if (!out.length) throw new Error("ranking: parse 0 rows");
  return out;
}

// ── 스크리너: 거래량 상위 + 정배열 (screener.py 포팅) ──
async function ckScreen(market = "KOSPI", top = 10, onlyJby = false) {
  const ranking = await ckRanking(market, top);
  const results = await Promise.all(ranking.map(async item => {
    const row = {
      code: item.code, name: item.name, market: item.market,
      rank_price: item.price, rank_volume: item.volume, change_rate: item.change_rate,
    };
    try {
      const rows = await ckOHLCV(item.code, 130);
      if (rows.length < 120) { row.error = "120봉 부족(상장초기)"; row.score = -1; }
      else {
        const a = ckAnalyze(rows);
        Object.assign(row, {
          price: a.price, jeongbaeyeol: a.jeongbaeyeol, jby_steps: a.jby_steps,
          macd_gc: a.macd.golden_cross, macd_above: a.macd.above_signal,
          above_cloud: a.ichimoku.above_cloud, score: a.score, verdict: a.verdict,
        });
      }
    } catch (e) { row.error = String(e).slice(0, 60); row.score = -1; }
    return row;
  }));
  let rows = results;
  if (onlyJby) rows = rows.filter(r => r.jeongbaeyeol);
  rows.sort((a, b) => ((b.jeongbaeyeol ? 1 : 0) - (a.jeongbaeyeol ? 1 : 0)) || ((b.score ?? -1) - (a.score ?? -1)));
  return rows;
}

// ── 캐시 헬퍼 (Cloudflare edge cache) ──
async function ckCached(req, ttl, fn) {
  const cache = caches.default;
  const key = new Request(new URL(req.url).toString(), { method: "GET" });
  const hit = await cache.match(key);
  if (hit) return hit;
  const data = await fn();
  const res = new Response(JSON.stringify(data), {
    headers: {
      "content-type": "application/json;charset=utf-8",
      "cache-control": `public, s-maxage=${ttl}`,
      "access-control-allow-origin": "*",
    },
  });
  try { await cache.put(key, res.clone()); } catch (e) { /* cache 실패 무시 */ }
  return res;
}

// ── 종목 온도계 (/api/cockpit/thermo/{code}) — 시장 온도계 analyze() 재사용 ──
async function ckThermo(code) {
  const rows = await fetchIndex(code, 420); // fchart는 지수·종목 코드 모두 지원
  let name = null, market = null;
  try {
    const items = await ckSearch(code);
    const hit = items.find(x => x.code === code) || items[0];
    if (hit) { name = hit.name; market = hit.market; }
  } catch (e) { /* 이름 조회 실패 허용 */ }
  const gauge = analyze(rows);
  return { code, name, market, updated: kstNow(), gauge };
}

async function handleCockpit(req, url, ctx) {
  const p = url.pathname.slice("/api/cockpit/".length);
  const wrap = data => ({ ok: true, data });
  try {
    if (p === "search") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return new Response(JSON.stringify({ ok: true, data: [] }), { headers: JSON_HEADERS });
      return await ckCached(req, 21600, async () => wrap(await ckSearch(q)));
    }
    if (p === "indices") return await ckCached(req, 60, async () => wrap(await ckIndices()));
    if (p.startsWith("quote/")) {
      const code = p.slice(6).replace(/[^0-9A-Za-z]/g, "");
      return await ckCached(req, 20, async () => {
        try {
          const q = await ckQuote(code);
          if (q.price != null) return wrap(q);
        } catch (e) { /* 폴백으로 진행 */ }
        return wrap(await ckQuoteFallback(code, await ckOHLCV(code, 10)));
      });
    }
    if (p.startsWith("analyze/")) {
      const code = p.slice(8).replace(/[^0-9A-Za-z]/g, "");
      return await ckCached(req, 180, async () => await ckAnalyzeFull(code));
    }
    // 장기 OHLCV — 매물대(volume-profile) 등 다년 데이터가 필요한 앱용. 최대 900봉(약 3.5년)
    if (p.startsWith("ohlcv/")) {
      const code = p.slice(6).replace(/[^0-9A-Za-z]/g, "");
      if (!code) return new Response(JSON.stringify({ ok: false, error: "code 필요" }), { status: 400, headers: JSON_HEADERS });
      const days = Math.min(Math.max(parseInt(url.searchParams.get("days") || "800", 10) || 800, 60), 900);
      return await ckCached(req, 1800, async () => {
        const all = await ckOHLCV(code, days);
        const rows = all.slice(-days);
        if (!rows.length) return { ok: false, error: "데이터 없음" };
        return wrap({
          code,
          bars: rows.length,
          from: rows[0].date,
          to: rows[rows.length - 1].date,
          date: rows.map(r => r.date),
          open: rows.map(r => r.open),
          high: rows.map(r => r.high),
          low: rows.map(r => r.low),
          close: rows.map(r => r.close),
          volume: rows.map(r => r.volume)
        });
      });
    }
    if (p === "ranking") {
      const market = url.searchParams.get("market") || "KOSPI";
      const top = Math.min(parseInt(url.searchParams.get("top") || "10", 10) || 10, 30);
      const inclEtf = url.searchParams.get("etf") === "1";
      return await ckCached(req, 60, async () => wrap(await ckRanking(market, top, inclEtf)));
    }
    if (p === "screener") {
      const market = url.searchParams.get("market") || "KOSPI";
      const top = Math.min(parseInt(url.searchParams.get("top") || "10", 10) || 10, 20);
      const jby = url.searchParams.get("jby") === "1";
      return await ckCached(req, 120, async () => wrap(await ckScreen(market, top, jby)));
    }
    if (p.startsWith("thermo/")) {
      // 종목 온도계: 시장 온도계와 동일한 4지표(MACD 백분위·RSI·스토캐스틱·투자심리도)를 개별 종목에 적용
      const code = p.slice(7).replace(/[^0-9A-Za-z]/g, "");
      return await ckCached(req, 180, async () => wrap(await ckThermo(code)));
    }
    return new Response(JSON.stringify({ ok: false, error: "unknown endpoint" }), { status: 404, headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 502, headers: JSON_HEADERS });
  }
}


/* ═══════════════ 관심종목 신호 배지 (/api/wl-signal/{code}) ═══════════════
   월·수·금 판정: 판정일 16:00 KST 이후 첫 조회 때 1번만 판정해 KV("wlsig:{code}")에 고정한다
   — 다음 판정일 16:00 전까지는 장중 등락과 무관하게 배지가 바뀌지 않는다.
   규칙: 기술≥3 & 온도<75 → 매수 | 기술≥3 & 온도≥75 → 홀드(과열) | 기술=2 → 홀드
         기술≤1 & 온도≤25 → 관망(과매도) | 기술≤1 → 매도
         논거 보드 BROKEN → 매도, WEAKENED → 매수를 홀드로 */
// 판정 요일: 월·수·금 16:00 KST(장 마감 후). 그 시점부터 다음 판정 요일 16:00까지 같은 판정을 유지.
// 판정에는 판정일 당일까지의 확정 일봉만 쓴다(휴장일이면 직전 거래일 종가).
const WLS_DOW = [1, 3, 5];          // 월·수·금
const WLS_HOUR = 16;                // 16:00 KST
function wlsCycle() {
  const k = new Date(Date.now() + 9 * 3600e3);
  const today = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate());
  const afterCut = k.getUTCHours() >= WLS_HOUR;
  const ymd = t => new Date(t).toISOString().slice(0, 10);
  let start = null;
  for (let i = 0; i < 8 && start === null; i++) {
    const d = today - i * 86400e3;
    if (WLS_DOW.includes(new Date(d).getUTCDay()) && (i > 0 || afterCut)) start = d;
  }
  let next = start + 86400e3;
  while (!WLS_DOW.includes(new Date(next).getUTCDay())) next += 86400e3;
  return { idx: ymd(start), start: ymd(start), next: ymd(next) };
}
function wlsClosed(rows, cyc) {
  const cut = cyc.start.replace(/-/g, "");
  return rows.filter(r => String(r.date).replace(/-/g, "") <= cut);
}
async function wlsJudge(env, code, cyc) {
  const [ohlcv, idxRows, thesis] = await Promise.all([
    ckOHLCV(code, 200),
    fetchIndex(code, 420).catch(() => null),
    env.ASSETS.fetch("https://seed/data/thesis-board.json").then(r => r.json()).catch(() => null),
  ]);
  const rows = wlsClosed(ohlcv, cyc);
  if (rows.length < 120) return { ok: false, error: "120봉 미만(상장초기 종목)" };
  const s = ckAnalyze(rows);
  let temp = null, zoneTxt = null;
  if (idxRows) {
    try { const g = analyze(wlsClosed(idxRows, cyc)); if (g.score != null) { temp = Math.round(g.score); zoneTxt = g.zone; } } catch (e) { /* 온도 없이 판정 */ }
  }
  const st = thesis && (thesis.stocks || []).find(x => x.code === code);
  const ts = st ? st.status : null;
  const tech = s.score;
  let v, sub = "", why;
  if (tech >= 3) {
    if (temp != null && temp >= 75) { v = "hold"; sub = "과열"; why = "추세는 강세지만 온도 과열 — 신규 추격 자제, 보유분 유지"; }
    else { v = "buy"; why = "추세 강세 + 과열 아님 — 매수 우위"; }
  } else if (tech === 2) { v = "hold"; why = "추세 신호 엇갈림(중립) — 보유 유지, 신규 진입 보류"; }
  else if (temp != null && temp <= 25) { v = "wait"; sub = "과매도"; why = "추세 약세지만 과매도 — 투매보다 반등 확인 대기"; }
  else { v = "hold"; sub = "약세"; why = "추세 약세 — 신규·추가 매수 보류 (손절하지 않음: 매도는 이익 실현·기업 중대 위험·현금 필요일 때만)"; }
  if (ts === "BROKEN") { v = "hold"; sub = "논거"; why = "논거 보드 BROKEN(논거 훼손) — 추가 매수 중단. 수익 구간이면 이익 실현 검토, 파산·상폐 등 중대 위험이면 매도"; }
  else if (ts === "WEAKENED" && v === "buy") { v = "hold"; sub = "논거↓"; why = "기술적으로는 매수 신호지만 논거 약화(WEAKENED) — 추가 매수 보류"; }
  const bits = [`기술 ${tech}/4(${s.verdict})`];
  if (temp != null) bits.push(`온도 ${temp}°${zoneTxt ? " " + zoneTxt : ""}`);
  bits.push(`정배열 ${s.jby_steps}`);
  bits.push(`MACD ${s.macd.above_signal ? "시그널 위" : "시그널 아래"}`);
  bits.push(s.ichimoku.above_cloud ? "구름 위" : "구름 아래");
  if (ts) bits.push(`논거 ${ts}`);
  return {
    ok: true, code, v, sub, why, detail: bits.join(" · "),
    tech, temp, thesis: ts,
    bar_date: rows[rows.length - 1].date,   // 판정에 쓴 마지막 확정 일봉
    judged_at: kstNow(), cycle: cyc.idx, cycle_start: cyc.start, next: cyc.next,
  };
}
// 논거 보드 판정은 운영자 본인에게만 — 그 외에는 신호(매수/보류)만 남기고 논거 문구를 뺀다
async function handleWlSignal(req, url, env, ctx) {
  const res = await wlSignalFull(req, url, env, ctx);
  if (await privAllowed(req, env)) return res;
  const o = await res.json().catch(() => ({ ok: false, error: "조회 실패" }));
  if (o.thesis) {
    delete o.thesis;
    o.detail = String(o.detail || "").replace(/ · 논거 [A-Z]+$/, "");
    if (/^논거/.test(o.sub || "")) { o.sub = "보류"; o.why = "종합 점검 결과 — 추가 매수 보류"; }
  }
  return new Response(JSON.stringify(o), { status: res.status, headers: JSON_HEADERS });
}
async function wlSignalFull(req, url, env, ctx) {
  const code = url.pathname.slice("/api/wl-signal/".length).replace(/[^0-9A-Za-z]/g, "");
  if (!/^[0-9A-Z]{6}$/.test(code)) return new Response(JSON.stringify({ ok: false, error: "code 필요" }), { status: 400, headers: JSON_HEADERS });
  const cyc = wlsCycle();
  const key = "wlsig:" + code;
  let hit = null;
  try { hit = JSON.parse((await env.GAUGE_KV.get(key)) || "null"); } catch (e) { hit = null; }
  if (hit && hit.ok && hit.cycle === cyc.idx) return new Response(JSON.stringify(hit), { headers: JSON_HEADERS });
  try {
    const out = await wlsJudge(env, code, cyc);
    if (out.ok) ctx.waitUntil(env.GAUGE_KV.put(key, JSON.stringify(out), { expirationTtl: 86400 * 30 }));
    else if (hit && hit.ok) return new Response(JSON.stringify({ ...hit, stale: true }), { headers: JSON_HEADERS });
    return new Response(JSON.stringify(out), { headers: JSON_HEADERS });
  } catch (e) {
    // 판정 실패 시 직전 주기 판정을 그대로 보여준다 (stale 표시)
    if (hit && hit.ok) return new Response(JSON.stringify({ ...hit, stale: true }), { headers: JSON_HEADERS });
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 502, headers: JSON_HEADERS });
  }
}


/* ═══════════════ Entry Timer (/api/entry/*) ═══════════════
   진입 타이밍 판정: 트렌드 템플릿(미너비니) → VCP → 다바스 박스 → 등급.
   사이징(터틀 ATR)은 자본이 필요하므로 클라이언트(entry.html)에서 계산 —
   API는 atr20을 내려준다. 로직은 entry-timer 스킬(파이썬)과 동일 기준. */

const ET_BASE_WINDOW = 65;          // VCP·박스 탐색 구간 (거래일)
const ET_SWING_WIN = 5;             // 스윙 고점 판정 좌우 봉 수
const ET_MAX_FINAL_CONTRACTION = 10.0;
const ET_VOL_DRYUP_RATIO = 0.65;
const ET_BREAKOUT_VOL_RATIO = 1.5;
const ET_CHASE_PCT = 5.0;           // 피벗 초과 추격 허용 %
const ET_NEAR_PIVOT_PCT = 12.0;     // SETUP 인정: 피벗 아래 근접 %
const ET_DARVAS_CONFIRM = 3;
const ET_ATR_PERIOD = 20;

function etSMAat(vals, n, i) {
  if (i + 1 < n || i >= vals.length || i < 0) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += vals[k];
  return s / n;
}

function etATR20(rows) {
  const trs = [];
  for (let i = 1; i < rows.length; i++) {
    trs.push(Math.max(
      rows[i].high - rows[i].low,
      Math.abs(rows[i].high - rows[i - 1].close),
      Math.abs(rows[i].low - rows[i - 1].close),
    ));
  }
  if (trs.length < ET_ATR_PERIOD) return null;
  const w = trs.slice(-ET_ATR_PERIOD);
  return w.reduce((a, b) => a + b, 0) / w.length;
}

function etTrendTemplate(rows) {
  const closes = rows.map(r => r.close);
  const i = closes.length - 1;
  const c = closes[i];
  const ma50 = etSMAat(closes, 50, i), ma150 = etSMAat(closes, 150, i), ma200 = etSMAat(closes, 200, i);
  const ma200p = etSMAat(closes, 200, i - 21);
  const t = rows.slice(-252);
  const hi52 = Math.max(...t.map(r => r.high)), lo52 = Math.min(...t.map(r => r.low));
  const checks = {
    "종가>MA150·MA200": ma150 != null && ma200 != null && c > ma150 && c > ma200,
    "MA150>MA200": ma150 != null && ma200 != null && ma150 > ma200,
    "MA200 상승중(1개월)": ma200 != null && ma200p != null && ma200 > ma200p,
    "MA50>MA150>MA200": ma50 != null && ma150 != null && ma200 != null && ma50 > ma150 && ma150 > ma200,
    "종가>MA50": ma50 != null && c > ma50,
    "52주 저가 대비 +30%↑": c >= lo52 * 1.30,
    "52주 고가 -25% 이내": c >= hi52 * 0.75,
  };
  const passed = Object.values(checks).filter(Boolean).length;
  return { checks, passed, total: 7, ok: passed >= 6,
           ma50: ma50 && Math.round(ma50), ma150: ma150 && Math.round(ma150), ma200: ma200 && Math.round(ma200) };
}

function etSwingHighs(rows, win = ET_SWING_WIN) {
  const out = [];
  const h = rows.map(r => r.high);
  for (let i = win; i < rows.length - win; i++) {
    let isMax = true;
    for (let k = i - win; k <= i + win; k++) if (h[k] > h[i]) { isMax = false; break; }
    if (isMax) out.push([i, h[i]]);
  }
  return out;
}

function etDetectVCP(rows) {
  const base = rows.slice(-ET_BASE_WINDOW);
  const highs = etSwingHighs(base);
  if (!highs.length) return { found: false, reason: "베이스 내 스윙 고점 없음" };

  const contractions = [];
  for (let k = 0; k < highs.length; k++) {
    const [hiIdx, hiVal] = highs[k];
    const endIdx = k + 1 < highs.length ? highs[k + 1][0] : base.length;
    if (endIdx - hiIdx < 2) continue;
    let lowVal = Infinity;
    for (let j = hiIdx; j < endIdx; j++) lowVal = Math.min(lowVal, base[j].low);
    const depth = (hiVal - lowVal) / hiVal * 100;
    if (depth >= 1.0) contractions.push({ high: hiVal, low: lowVal, depth: Math.round(depth * 10) / 10 });
  }
  if (contractions.length < 2)
    return { found: false, reason: `수축 ${contractions.length}회 (최소 2회 필요)` };

  const depths = contractions.map(c => c.depth);
  let tightening = true;
  for (let i = 0; i < depths.length - 1; i++) if (depths[i + 1] > depths[i] * 1.1) { tightening = false; break; }
  const finalOk = depths[depths.length - 1] <= ET_MAX_FINAL_CONTRACTION;

  const vols = rows.map(r => r.volume);
  const vol50 = etSMAat(vols, 50, vols.length - 1);
  const vol5 = etSMAat(vols, 5, vols.length - 1);
  const dryup = vol50 != null && vol5 != null && vol5 < vol50 * ET_VOL_DRYUP_RATIO;

  const found = tightening && finalOk;
  return {
    found, n_contractions: contractions.length, depths,
    tightening, final_contraction_ok: finalOk, volume_dryup: !!dryup,
    pivot: contractions[contractions.length - 1].high,
    reason: found ? null : (!tightening ? "수축폭이 줄어들지 않음"
            : `마지막 수축 ${depths[depths.length - 1]}% > ${ET_MAX_FINAL_CONTRACTION}%`),
  };
}

function etDetectDarvas(rows) {
  const h = rows.map(r => r.high), l = rows.map(r => r.low);
  const n = rows.length;
  let topIdx = null;
  const stop = Math.max(n - ET_BASE_WINDOW, 0);
  for (let i = n - ET_DARVAS_CONFIRM - 1; i > stop; i--) {
    let winMax = -Infinity;
    for (let k = i; k < Math.min(i + ET_DARVAS_CONFIRM + 1, n); k++) winMax = Math.max(winMax, h[k]);
    let prevMax = -Infinity;
    for (let k = Math.max(0, i - 10); k <= i; k++) prevMax = Math.max(prevMax, h[k]);
    if (h[i] === winMax && h[i] >= prevMax) { topIdx = i; break; }
  }
  if (topIdx == null) return { found: false, reason: "확정된 박스 상단 없음" };
  const top = h[topIdx];

  const segL = l.slice(topIdx);
  let bottom = null, confirmedBottom = false;
  for (let j = 1; j <= segL.length - ET_DARVAS_CONFIRM; j++) {
    let cand = Infinity;
    for (let k = j; k < j + ET_DARVAS_CONFIRM; k++) cand = Math.min(cand, segL[k]);
    if (segL[j] === cand) {
      let ok = true;
      for (let k = 1; k < ET_DARVAS_CONFIRM; k++) if (segL[j + k] < cand) { ok = false; break; }
      if (ok) { bottom = cand; confirmedBottom = true; break; }
    }
  }
  if (bottom == null) bottom = Math.min(...segL);

  return { found: true, top, bottom,
           height_pct: Math.round((top - bottom) / top * 1000) / 10,
           bottom_confirmed: confirmedBottom, days_in_box: n - topIdx };
}

function etVerdict(rows) {
  const last = rows[rows.length - 1];
  const close = last.close;
  const tt = etTrendTemplate(rows);
  const vcp = etDetectVCP(rows);
  const box = etDetectDarvas(rows);

  let pivot = null, pattern = null;
  if (vcp.found) { pivot = vcp.pivot; pattern = "VCP"; }
  else if (box.found) { pivot = box.top; pattern = "DARVAS"; }

  const notes = [];
  const vols = rows.map(r => r.volume);
  const vol50 = etSMAat(vols, 50, vols.length - 1);
  const breakoutVol = vol50 != null && last.volume >= vol50 * ET_BREAKOUT_VOL_RATIO;

  if (!tt.ok) notes.push(`트렌드 템플릿 ${tt.passed}/${tt.total} — 추세 조건 미달`);

  if (pattern === "DARVAS" && close < box.bottom) {
    notes.push(`박스 하단(${Math.round(box.bottom).toLocaleString()}) 이탈 — 박스 무효, 재구축 대기`);
    pivot = null; pattern = null;
  }

  let verdict = "NO_SETUP";
  let extPct = null, distPct = null;
  if (pivot != null) {
    extPct = (close - pivot) / pivot * 100;
    distPct = (pivot - close) / close * 100;
    if (close > pivot) {
      if (extPct <= ET_CHASE_PCT && tt.ok) {
        verdict = breakoutVol ? "BUY_POINT" : "BUY_POINT_LOWVOL";
        if (!breakoutVol) notes.push("돌파했으나 거래량 미충족(50일 평균 1.5배 미만) — 신뢰도 낮음");
      } else {
        verdict = "EXTENDED";
        notes.push(`피벗 +${extPct.toFixed(1)}% — 추격 금지, 다음 베이스 대기`);
      }
    } else if (distPct <= ET_NEAR_PIVOT_PCT && tt.ok) {
      verdict = "SETUP";
    } else {
      verdict = "NO_SETUP";
      if (tt.ok) notes.push(`피벗까지 +${distPct.toFixed(1)}% — 베이스 하단, 셋업 미성숙`);
    }
  }

  return {
    date: last.date, close, verdict, pattern,
    pivot: pivot != null ? Math.round(pivot) : null,
    dist_to_pivot_pct: pivot != null ? Math.round(distPct * 10) / 10 : null,
    ext_pct: extPct != null ? Math.round(extPct * 10) / 10 : null,
    breakout_volume_ok: !!breakoutVol,
    atr20: etATR20(rows),
    trend_template: tt, vcp, darvas: box, notes,
  };
}

async function etAnalyze(code) {
  const rows = await ckOHLCV(code, 320);
  if (rows.length < 120) throw new Error(`가격 데이터 부족 (${rows.length}일)`);
  let name = null;
  try {
    const items = await ckSearch(code);
    const hit = items.find(x => x.code === code) || items[0];
    if (hit) name = hit.name;
  } catch (e) { /* 이름 조회 실패 허용 */ }
  return { code, name, ...etVerdict(rows) };
}

async function handleEntry(req, url, ctx) {
  const p = url.pathname.slice("/api/entry/".length);
  try {
    if (p.startsWith("analyze/")) {
      const code = p.slice(8).replace(/[^0-9A-Za-z]/g, "");
      if (!code) return new Response(JSON.stringify({ ok: false, error: "code 필요" }), { status: 400, headers: JSON_HEADERS });
      return await ckCached(req, 180, async () => ({ ok: true, data: await etAnalyze(code) }));
    }
    return new Response(JSON.stringify({ ok: false, error: "unknown endpoint" }), { status: 404, headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 502, headers: JSON_HEADERS });
  }
}

/* ═══════════════ Risk Manager API (리스크 계기판) ═══════════════ */

async function rkSha256(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function rkState(env) {
  const [rules, meta, holdings] = await Promise.all([
    env.RISK_DB.prepare("SELECT key,value,label,updated_at FROM rules").all(),
    env.RISK_DB.prepare("SELECT key,value FROM meta WHERE key!='sync_token_hash'").all(),
    env.RISK_DB.prepare("SELECT code,name,accounts,qty,buy_amount,eval_amount,pl,ret,weight,updated_at FROM holdings ORDER BY eval_amount DESC").all(),
  ]);
  const r = {}; for (const x of rules.results) r[x.key] = { value: x.value, label: x.label, updated_at: x.updated_at };
  const m = {}; for (const x of meta.results) m[x.key] = x.value;
  return { rules: r, meta: m, holdings: holdings.results, count: holdings.results.length };
}

async function handleRisk(req, url, env) {
  try {
    const p = url.pathname.slice("/api/risk/".length);
    if (p === "state" && req.method === "GET") {
      return new Response(JSON.stringify({ ok: true, data: await rkState(env) }), { headers: JSON_HEADERS });
    }
    if (p === "quotes" && req.method === "GET") {
      const codes = (url.searchParams.get("codes") || "").split(",")
        .map((c) => c.replace(/[^0-9A-Za-z]/g, "")).filter(Boolean).slice(0, 40);
      const out = {};
      await Promise.all(codes.map(async (c) => {
        try { const q = await ckQuote(c); out[c] = { price: q.price, change_rate: q.change_rate, name: q.name }; }
        catch (e) { out[c] = null; }
      }));
      return new Response(JSON.stringify({ ok: true, data: out }), { headers: JSON_HEADERS });
    }
    if (p === "sync" && req.method === "POST") {
      const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const row = await env.RISK_DB.prepare("SELECT value FROM meta WHERE key='sync_token_hash'").first();
      if (!row || !auth || (await rkSha256(auth)) !== row.value)
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401, headers: JSON_HEADERS });
      const body = await req.json();
      const now = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
      const stmts = [];
      if (Array.isArray(body.holdings)) {
        stmts.push(env.RISK_DB.prepare("DELETE FROM holdings"));
        for (const h of body.holdings)
          stmts.push(env.RISK_DB.prepare("INSERT INTO holdings VALUES(?,?,?,?,?,?,?,?,?,?)")
            .bind(String(h.code), h.name ?? null, h.accounts ?? null, h.qty ?? null, h.buy_amount ?? null,
                  h.eval_amount ?? null, h.pl ?? null, h.ret ?? null, h.weight ?? null, now));
      }
      if (body.meta && typeof body.meta === "object")
        for (const [k, v] of Object.entries(body.meta))
          if (k !== "sync_token_hash")
            stmts.push(env.RISK_DB.prepare("INSERT OR REPLACE INTO meta VALUES(?,?,?)").bind(k, String(v), now));
      if (body.rules && typeof body.rules === "object")
        for (const [k, v] of Object.entries(body.rules))
          stmts.push(env.RISK_DB.prepare("UPDATE rules SET value=?, updated_at=? WHERE key=?").bind(Number(v), now, k));
      if (stmts.length) await env.RISK_DB.batch(stmts);
      return new Response(JSON.stringify({ ok: true, holdings: Array.isArray(body.holdings) ? body.holdings.length : 0 }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ ok: false, error: "unknown endpoint" }), { status: 404, headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
  }
}


/* ═══════════════ 매도 판정 (/api/stoploss/*) — 2026-12-13 3사유 개편 ═══════════════
   손절 규칙 매도는 하지 않는다. 매도 사유는 ① 이익 실현 ② 기업의 중대 위험 ③ 현금 필요뿐.
   5가지 기술 신호(50일선 붕괴·시장 천장·분산일·클라이맥스 탑·트레일링)는
   수익 구간(현재가 > 매입가)일 때만 이익 실현 SELL/WATCH로 쓰고,
   손실 구간·매입가 미상이면 '참고' 표시만 하고 HOLD.
   (중대 위험·현금 필요는 stop-loss-screener 스킬이 판정. WTT/제로 투 원은 자체 규칙) 크론이 상위 N종목을 자동 점검해 KV에 저장하고
   신규 SELL/WATCH 신호를 텔레그램으로 알린다. */

const SL = {
  BARS: 280,               // 조회 봉 수 (MA50·52주 고가·분산일 계산용)
  DIST_WINDOW: 25,         // 분산일 카운트 윈도우 (거래일)
  DIST_STOCK_TH: 5,        // 종목 분산일 경고 임계
  DIST_MKT_TH: 5,          // 지수 분산일 시장 천장 임계
  DIST_MKT_CAUTION: 3,     // 지수 분산일 주의 임계
  VOL_SPIKE: 1.5,          // 50일 평균 대비 대량 거래 배수
  TRAIL_PCT: 15,           // 트레일링 스탑 기본 %
  CLIMAX_RUNUP: 25,        // 클라이맥스: 10거래일 상승률 임계 %
  RSI_OVERHEAT: 80,
  AUTO_TOP_N: 40,          // 크론 자동 점검: 평가금액 상위 N
  SCAN_LIMIT: 20,          // /scan 청크 최대 종목 수 (서브리퀘스트 한도 보호)
};

// fchart — 지수·종목 공용 일봉 (거래량 포함, 요청 1회)
async function slBars(symbol, count = SL.BARS) {
  const url = `https://fchart.stock.naver.com/sise.nhn?symbol=${symbol}&timeframe=day&count=${count}&requestType=0`;
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`fchart ${symbol}: HTTP ${res.status}`);
  const txt = new TextDecoder("utf-8", { fatal: false }).decode(await res.arrayBuffer());
  const rows = [];
  const re = /data="([0-9|.\-]+)"/g;
  let m;
  while ((m = re.exec(txt))) {
    const f = m[1].split("|");
    if (f.length >= 6)
      rows.push({ date: f[0], open: +f[1], high: +f[2], low: +f[3], close: +f[4], volume: +f[5] });
  }
  if (rows.length < 60) throw new Error(`fchart ${symbol}: rows=${rows.length}`);
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  return rows;
}

// 최근 window 거래일 중 분산일(하락 -0.2% 이상 + 거래량 전일 대비 증가) 수
function slDistributionDays(rows, window = SL.DIST_WINDOW) {
  let cnt = 0;
  const n = rows.length;
  for (let i = Math.max(1, n - window); i < n; i++) {
    const chg = (rows[i].close / rows[i - 1].close - 1) * 100;
    if (chg <= -0.2 && rows[i].volume > rows[i - 1].volume) cnt++;
  }
  return cnt;
}

function slMA(vals, p, idx) {
  if (idx == null) idx = vals.length - 1;
  if (idx + 1 < p) return null;
  let s = 0;
  for (let i = idx - p + 1; i <= idx; i++) s += vals[i];
  return s / p;
}

// ── 시장 판정 (기준 2: 시장 천장) ──
async function slMarket() {
  const out = {};
  for (const mkt of ["KOSPI", "KOSDAQ"]) {
    try {
      const rows = await slBars(mkt);
      const closes = rows.map(r => r.close);
      const ma50 = slMA(closes, 50);
      const dist = slDistributionDays(rows);
      const below = closes[closes.length - 1] < ma50;
      const status = dist >= SL.DIST_MKT_TH || below ? "천장/조정 신호"
        : dist >= SL.DIST_MKT_CAUTION ? "주의" : "정상";
      out[mkt] = {
        date: rows[rows.length - 1].date,
        close: R2(closes[closes.length - 1]),
        ma50: R2(ma50),
        below_ma50: below,
        distribution_days: dist,
        status,
      };
    } catch (e) { out[mkt] = { status: "조회 실패", error: String(e).slice(0, 60) }; }
  }
  const st = [out.KOSPI?.status || "", out.KOSDAQ?.status || ""];
  out.overall = st.some(s => s.includes("천장")) ? "RISK_OFF"
    : st.some(s => s === "주의") ? "CAUTION" : "NORMAL";
  return out;
}

// ── 종목 판정 (기술 신호 1·3·4·5 → 수익 구간에서만 이익 실현 판정) ──
function slAnalyzeStock(rows, holding, marketOverall, trailPct, stopLossPct) {
  const n = rows.length;
  const closes = rows.map(r => r.close);
  const vols = rows.map(r => r.volume);
  const last = rows[n - 1], prev = rows[n - 2] || last;
  const price = last.close;
  const signals = [];
  let score = 0;
  const won = v => Math.round(v).toLocaleString("ko-KR");

  // 1. 50일선 붕괴
  const ma50 = slMA(closes, 50);
  const vol50 = slMA(vols, 50);
  if (ma50 != null) {
    const below = price < ma50;
    const volSpike = vol50 != null && last.volume >= vol50 * SL.VOL_SPIKE;
    let daysBelow = 0;
    for (let i = 1; i <= Math.min(n - 50, 15); i++) {
      const m = slMA(closes, 50, n - i);
      if (m != null && closes[n - i] < m) daysBelow++; else break;
    }
    if (below && (volSpike || daysBelow >= 2)) {
      const tag = volSpike ? "대량 거래 동반" : `${daysBelow}일 연속`;
      signals.push(["CRIT", "MA50_BREAK", `50일선 붕괴(${tag}) — 종가 ${won(price)} < MA50 ${won(ma50)}`]);
      score += 40;
    } else if (below) {
      signals.push(["WARN", "MA50_BELOW", `50일선 이탈(첫날·거래량 미동반) — 종가 ${won(price)} < MA50 ${won(ma50)}`]);
      score += 20;
    }
  }

  // 3. 종목 분산일
  const dist = slDistributionDays(rows);
  if (dist >= SL.DIST_STOCK_TH) {
    signals.push(["WARN", "DISTRIBUTION", `최근 ${SL.DIST_WINDOW}일 분산일 ${dist}회 — 기관 매도 흔적`]);
    score += 15;
  } else if (dist >= SL.DIST_STOCK_TH - 1) {
    signals.push(["INFO", "DISTRIBUTION", `분산일 ${dist}회 — 임계 근접`]);
    score += 5;
  }

  // 4. 클라이맥스 탑 / 과열
  const tail250 = rows.slice(-250);
  const high52 = Math.max(...tail250.map(r => r.high));
  const nearHigh = price >= high52 * 0.9;
  const runup10 = n > 11 ? (price / closes[n - 11] - 1) * 100 : 0;
  const rsiArr = rsiSeries(closes);
  const rsi14 = rsiArr[n - 1] != null ? rsiArr[n - 1] : 50;
  const exhaustGap = last.open > prev.high && price < last.open && nearHigh;
  if (nearHigh && runup10 >= SL.CLIMAX_RUNUP && rsi14 >= SL.RSI_OVERHEAT) {
    signals.push(["CRIT", "CLIMAX", `클라이맥스 탑 의심 — 10일 +${R1(runup10)}%, RSI ${Math.round(rsi14)}, 고점권`]);
    score += 30;
  } else if (exhaustGap) {
    signals.push(["WARN", "EXHAUST_GAP", "소진 갭 — 고점권 갭업 후 시가 아래 마감"]);
    score += 15;
  } else if (nearHigh && (runup10 >= SL.CLIMAX_RUNUP || rsi14 >= SL.RSI_OVERHEAT)) {
    signals.push(["INFO", "OVERHEAT", `과열 주의 — 10일 +${R1(runup10)}%, RSI ${Math.round(rsi14)}`]);
    score += 5;
  }

  // 5. 트레일링 스탑 (52주 최고 종가 기준)
  const peak = Math.max(...tail250.map(r => r.close));
  const drawdown = (1 - price / peak) * 100;
  if (drawdown >= trailPct) {
    signals.push(["CRIT", "TRAIL_STOP", `트레일링 스탑 — 고점 ${won(peak)} 대비 -${R1(drawdown)}% (임계 ${trailPct}%)`]);
    score += 35;
  } else if (drawdown >= trailPct * 0.8) {
    signals.push(["WARN", "TRAIL_NEAR", `트레일링 근접 — 고점 대비 -${R1(drawdown)}%`]);
    score += 15;
  }

  // 손익 (규정 손절선은 2026-12-13 폐지 — 손실만으로는 매도하지 않음)
  const buyPrice = holding.buy_price || null;
  let pnl = null;
  if (buyPrice) pnl = (price / buyPrice - 1) * 100;

  // 6. 이익 구간 과매수 — 부분 익절(TRIM) 신호 (등급 TP, 위험점수 미가산)
  const extPct = ma50 != null ? (price / ma50 - 1) * 100 : 0;
  let nTP = 0;
  if (pnl != null && pnl > 0) {
    if (rsi14 >= 70) {
      const strong = rsi14 >= 80;
      signals.push(["TP", "TP_RSI", `RSI ${Math.round(rsi14)} 과매수${strong ? "(강)" : ""}${nearHigh ? " · 고점권" : ""}`]);
      nTP += strong ? 2 : 1;
    }
    if (extPct >= 20) {
      signals.push(["TP", "TP_EXT", `50일선 대비 +${R1(extPct)}% 과이격 — 평균 회귀 위험`]);
      nTP++;
    }
    if (runup10 >= 20) {
      signals.push(["TP", "TP_RUNUP", `10거래일 +${R1(runup10)}% 단기 급등 — 이익 실현 압력`]);
      nTP++;
    }
  }

  // 시장 국면 반영 (기준 2)
  let nCrit = signals.filter(s => s[0] === "CRIT").length;
  const nWarn = signals.filter(s => s[0] === "WARN").length;
  if (marketOverall === "RISK_OFF") {
    score = Math.round(score * 1.25);
    if (nCrit === 0 && nWarn >= 2 && pnl != null && pnl > 0) {
      signals.push(["CRIT", "MARKET_TOP", "시장 천장 국면 — 복수 경고 신호로 이익 실현 승격"]);
      nCrit++;
    }
  } else if (marketOverall === "CAUTION" && nWarn >= 1) {
    signals.push(["INFO", "MARKET_CAUTION", "시장 주의 국면 — 경고 신호 주시"]);
  }

  // 3사유 원칙: 기술 신호는 수익 구간에서만 매도(이익 실현) 근거. 손실·매입가 미상 → 참고 + HOLD
  let verdict, reason = null;
  if (pnl != null && pnl > 0) {
    verdict = nCrit >= 1 ? "SELL" : nWarn >= 1 ? "WATCH" : nTP >= 1 ? "TRIM" : "HOLD";
    if (verdict === "SELL") reason = `이익 실현(+${R1(pnl)}%)` + (pnl < 5 ? " — 분할(절반) 익절 권장" : "");
    else if (verdict === "WATCH") reason = `이익 보호 감시(+${R1(pnl)}%)`;
  } else {
    verdict = "HOLD";
    if (nCrit || nWarn) reason = pnl == null ? "매입가 미상 — 기술 신호는 참고만" : `손실 구간(${R1(pnl)}%) — 기술 신호는 참고, 손절하지 않음`;
    for (const sg of signals) if (sg[0] === "CRIT" || sg[0] === "WARN") { sg[0] = "INFO"; sg[2] += " (참고)"; }
  }
  return {
    code: holding.code,
    name: holding.name || holding.code,
    weight: holding.weight != null ? R2(holding.weight * 100) : null,
    date: last.date,
    price,
    ma50: ma50 != null ? Math.round(ma50) : null,
    pct_vs_ma50: ma50 != null ? R1((price / ma50 - 1) * 100) : null,
    rsi14: R1(rsi14),
    distribution_days: dist,
    drawdown_from_peak: R1(drawdown),
    pnl_pct: pnl != null ? R1(pnl) : null,
    verdict, reason, score,
    trim_level: nTP,
    signals: signals.map(([grade, code2, msg]) => ({ grade, code: code2, msg })),
  };
}

async function slHoldings(env, offset = 0, limit = SL.AUTO_TOP_N, excludeEtf = true) {
  const q = await env.RISK_DB.prepare(
    "SELECT code,name,qty,buy_amount,eval_amount,weight FROM holdings ORDER BY eval_amount DESC LIMIT ? OFFSET ?"
  ).bind(limit, offset).all();
  let rows = q.results;
  if (excludeEtf) rows = rows.filter(h => !ckIsEtf(String(h.name || "")));
  return rows.map(h => ({
    code: String(h.code).padStart(6, "0"),
    name: h.name,
    weight: h.weight,
    buy_price: h.qty > 0 && h.buy_amount > 0 ? h.buy_amount / h.qty : null,
  }));
}

async function slStopLossPct(env) {
  try {
    const r = await env.RISK_DB.prepare("SELECT value FROM rules WHERE key='stop_loss_pct'").first();
    return r ? Number(r.value) : null;
  } catch (e) { return null; }
}

async function slScanList(env, holdings, market, trailPct) {
  const stopLossPct = await slStopLossPct(env);
  const settled = await Promise.all(holdings.map(async h => {
    try {
      const rows = await slBars(h.code);
      if (rows.length < 60) return { code: h.code, name: h.name, error: "60봉 미만(상장초기)" };
      return slAnalyzeStock(rows, h, market.overall, trailPct, stopLossPct);
    } catch (e) { return { code: h.code, name: h.name, error: String(e).slice(0, 60) }; }
  }));
  const ORD = { SELL: 0, WATCH: 1, TRIM: 2, HOLD: 3 };
  settled.sort((a, b) => ((ORD[a.verdict] ?? 4) - (ORD[b.verdict] ?? 4)) ||
    ((b.score ?? -1) - (a.score ?? -1)) || ((b.trim_level ?? 0) - (a.trim_level ?? 0)));
  return settled;
}

// ── 텔레그램 알림 ──
async function slTelegram(env, text) {
  const rows = await env.RISK_DB.prepare("SELECT key,value FROM secrets WHERE key IN ('telegram_bot_token','telegram_chat_id')").all();
  const cfg = {};
  for (const r of rows.results) cfg[r.key] = r.value;
  if (!cfg.telegram_bot_token || !cfg.telegram_chat_id) return false;
  const res = await fetch(`https://api.telegram.org/bot${cfg.telegram_bot_token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: cfg.telegram_chat_id, text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  return res.ok;
}

const SL_VLABEL = { SELL: "이익 실현 매도", WATCH: "이익 보호 감시", TRIM: "부분 익절 후보", HOLD: "보유" };

// ── 자동 점검(크론·수동 refresh 공용): 상위 N 스캔 → KV 저장 → 신규 신호 알림 ──
async function slRefresh(env, { notify = false, topN = SL.AUTO_TOP_N, trailPct = SL.TRAIL_PCT, session = "close" } = {}) {
  const market = await slMarket();
  // ETF 제외 후에도 topN개 개별 종목을 확보하도록 여유 있게 조회
  const holdings = (await slHoldings(env, 0, topN * 2 + 30)).slice(0, topN);
  const results = await slScanList(env, holdings, market, trailPct);

  // 이전 결과와 비교해 신규/승격 신호 검출
  let prevMap = {};
  try {
    const prev = JSON.parse((await env.GAUGE_KV.get("stoploss-result")) || "null");
    if (prev && Array.isArray(prev.results))
      for (const r of prev.results) if (r.verdict) prevMap[r.code] = r.verdict;
  } catch (e) { /* 무시 */ }
  const RANK = { HOLD: 0, WATCH: 1, SELL: 2 };
  const escalated = results.filter(r =>
    r.verdict && (r.verdict === "SELL" || r.verdict === "WATCH") &&
    (RANK[r.verdict] > (RANK[prevMap[r.code]] ?? 0)));

  const data = {
    updated: kstNow(),
    session,                         // "intraday"(13시) | "close"(16시) | "manual"
    as_of: market.KOSPI?.date || null,
    trail_pct: trailPct,
    scope: { top_n: topN, etf_excluded: true, total: (await env.RISK_DB.prepare("SELECT COUNT(*) n FROM holdings").first()).n },
    market,
    results,
  };
  await env.GAUGE_KV.put("stoploss-result", JSON.stringify(data));

  if (notify && escalated.length) {
    const mkLine = r => {
      const sigs = r.signals.filter(s => s.grade !== "INFO").map(s => "· " + s.msg).join("\n");
      const icon = r.verdict === "SELL" ? "🔴" : "🟡";
      return `${icon} <b>${r.name}</b>(${r.code}) — ${SL_VLABEL[r.verdict]}${r.reason ? " · " + r.reason : ""}` +
        (r.pnl_pct != null ? ` (손익 ${r.pnl_pct > 0 ? "+" : ""}${r.pnl_pct}%)` : "") + "\n" + sigs;
    };
    const head = session === "intraday" ? "📡 매도 판정 — 이익 실현 (장중 참고)" : "📡 매도 판정 — 이익 실현 (종가 확정)";
    const mktLine = `시장: ${market.overall === "RISK_OFF" ? "⚠️ 시장 천장/조정 신호" : market.overall === "CAUTION" ? "주의" : "정상"}`;
    const text = [head, mktLine, "", ...escalated.slice(0, 10).map(mkLine),
      escalated.length > 10 ? `…외 ${escalated.length - 10}종목` : "",
      "", "https://trend-insight-site.sungsangkyung77.workers.dev/stoploss.html"].filter(Boolean).join("\n");
    try { await slTelegram(env, text); } catch (e) { /* 알림 실패는 무시 */ }
  }
  return { data, escalated: escalated.length };
}

async function handleStopLoss(req, url, env) {
  const p = url.pathname.slice("/api/stoploss/".length);
  try {
    if (p === "market") {
      return new Response(JSON.stringify({ ok: true, data: await slMarket() }), { headers: JSON_HEADERS });
    }
    if (p === "scan") {
      const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10) || 20, SL.SCAN_LIMIT);
      const trailPct = Math.min(Math.max(parseFloat(url.searchParams.get("trail") || SL.TRAIL_PCT) || SL.TRAIL_PCT, 5), 40);
      const overall = ["NORMAL", "CAUTION", "RISK_OFF"].includes(url.searchParams.get("regime"))
        ? url.searchParams.get("regime") : null;
      const market = overall ? { overall } : await slMarket();
      const total = (await env.RISK_DB.prepare("SELECT COUNT(*) n FROM holdings").first()).n;
      const holdings = await slHoldings(env, offset, limit);
      const results = await slScanList(env, holdings, market, trailPct);
      return new Response(JSON.stringify({ ok: true, data: { total, offset, count: holdings.length, etf_excluded: limit - holdings.length, market, results } }), { headers: JSON_HEADERS });
    }
    if (p === "refresh") {
      const topN = Math.min(parseInt(url.searchParams.get("n") || SL.AUTO_TOP_N, 10) || SL.AUTO_TOP_N, SL.AUTO_TOP_N);
      const trailPct = Math.min(Math.max(parseFloat(url.searchParams.get("trail") || SL.TRAIL_PCT) || SL.TRAIL_PCT, 5), 40);
      const notify = url.searchParams.get("notify") === "1";
      const { data, escalated } = await slRefresh(env, { notify, topN, trailPct, session: "manual" });
      return new Response(JSON.stringify({
        ok: true, updated: data.updated, market: data.market.overall,
        sell: data.results.filter(r => r.verdict === "SELL").length,
        watch: data.results.filter(r => r.verdict === "WATCH").length,
        trim: data.results.filter(r => r.verdict === "TRIM").length,
        escalated,
      }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ ok: false, error: "unknown endpoint" }), { status: 404, headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 502, headers: JSON_HEADERS });
  }
}

/* ═══════════════ Trade Journal (/api/journal/*) ═══════════════
   매매 저널: 폰에서 매수/매도 기록·복기·교훈 관리 (D1 trades·lessons 테이블).
   쓰기는 Bearer 토큰(meta.journal_token_hash) 필요, 기록 시 텔레그램 알림. */

const TJ_SITE = "https://trend-insight-site.sungsangkyung77.workers.dev/journal.html";
const tjJson = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });
const tjWon = v => (v == null ? "—" : Math.round(v).toLocaleString("ko-KR"));

async function tjAuth(req, env) {
  const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!auth) return false;
  const row = await env.RISK_DB.prepare("SELECT value FROM meta WHERE key='journal_token_hash'").first();
  return !!row && (await rkSha256(auth)) === row.value;
}

// R배수 = (청산가 − 진입가) ÷ (진입가 − 손절가)
function tjRMult(entry, stop, exitP) {
  if (!entry || !stop || exitP == null) return null;
  const risk = entry - stop;
  if (risk <= 0) return null;
  return R2((exitP - entry) / risk);
}

async function handleJournal(req, url, env, ctx) {
  const p = url.pathname.slice("/api/journal/".length);
  try {
    if (p === "state" && req.method === "GET") {
      // 매매 기록·현금·평가금액 — 운영자 본인 로그인, 게시 토큰, 저널 토큰만
      if (!(await privAllowed(req, env)) && !(await tjAuth(req, env).catch(() => false)))
        return new Response(JSON.stringify({ ok: false, restricted: true, error: "운영자 본인만 볼 수 있습니다" }), { status: 403, headers: PRIV_HEADERS });
      const [rules, meta, open, closed, lessons] = await Promise.all([
        env.RISK_DB.prepare("SELECT key,value,label FROM rules").all(),
        env.RISK_DB.prepare("SELECT key,value FROM meta WHERE key NOT LIKE '%token%'").all(),
        env.RISK_DB.prepare("SELECT * FROM trades WHERE status='OPEN' ORDER BY entry_date DESC, id DESC").all(),
        env.RISK_DB.prepare("SELECT * FROM trades WHERE status='CLOSED' ORDER BY exit_date DESC, id DESC LIMIT 200").all(),
        env.RISK_DB.prepare("SELECT * FROM lessons WHERE active=1 ORDER BY id DESC LIMIT 100").all(),
      ]);
      const r = {}; for (const x of rules.results) r[x.key] = x.value;
      const m = {}; for (const x of meta.results) m[x.key] = x.value;
      return tjJson({ ok: true, data: { rules: r, meta: m, open: open.results, closed: closed.results, lessons: lessons.results } });
    }

    if (req.method !== "POST") return tjJson({ ok: false, error: "unknown endpoint" }, 404);
    if (!(await tjAuth(req, env))) return tjJson({ ok: false, error: "unauthorized" }, 401);
    const body = await req.json();
    const now = kstNow();
    const today = now.slice(0, 10);

    // ── 매수 기록 ──
    if (p === "entry") {
      if (!body.code || !body.entry_price) return tjJson({ ok: false, error: "code/entry_price 필수" }, 400);
      const ep = +body.entry_price;
      const res = await env.RISK_DB.prepare(
        "INSERT INTO trades(code,name,status,entry_date,entry_price,qty,stop_price,target_price,thesis,checklist,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(String(body.code), body.name ?? null, "OPEN", body.entry_date || today, ep,
          body.qty ? +body.qty : null, body.stop_price ? +body.stop_price : null,
          body.target_price ? +body.target_price : null, body.thesis ?? null,
          body.checklist ? JSON.stringify(body.checklist) : null, now, now).run();
      const stop = body.stop_price ? +body.stop_price : null;
      const tgt = body.target_price ? +body.target_price : null;
      const rr = stop && tgt && ep > stop ? R2((tgt - ep) / (ep - stop)) : null;
      const text = [`📘 <b>매수 기록</b> — ${body.name || body.code}(${body.code})`,
        `진입 ${tjWon(ep)}${body.qty ? ` × ${(+body.qty).toLocaleString("ko-KR")}주` : ""}`,
        stop ? `리스크 기준선 ${tjWon(stop)} (${R1((stop / ep - 1) * 100)}%, 사이징용·매도 기준 아님)${tgt ? ` · 목표 ${tjWon(tgt)}` : ""}${rr ? ` · 손익비 ${rr}` : ""}` : (tgt ? `목표 ${tjWon(tgt)}` : "목표가 미설정"),
        body.thesis ? `논거: ${body.thesis}` : "⚠️ 논거 미작성",
        TJ_SITE].join("\n");
      ctx.waitUntil(slTelegram(env, text).catch(() => {}));
      return tjJson({ ok: true, id: res.meta.last_row_id });
    }

    // ── 매도(청산) 기록 + 30초 복기 ──
    if (p === "close") {
      const tr = await env.RISK_DB.prepare("SELECT * FROM trades WHERE id=?").bind(+body.id).first();
      if (!tr) return tjJson({ ok: false, error: "해당 매매 없음" }, 404);
      if (!body.exit_price) return tjJson({ ok: false, error: "exit_price 필수" }, 400);
      const exitP = +body.exit_price;
      const pnl = tr.entry_price ? R2((exitP / tr.entry_price - 1) * 100) : null;
      const rMult = tjRMult(tr.entry_price, tr.stop_price, exitP);
      await env.RISK_DB.prepare(
        "UPDATE trades SET status='CLOSED', exit_date=?, exit_price=?, exit_reason=?, pnl_pct=?, r_multiple=?, quad=?, proc_rule=?, proc_thesis=?, proc_plan=?, lesson=?, updated_at=? WHERE id=?")
        .bind(body.exit_date || today, exitP, body.exit_reason ?? null, pnl, rMult,
          body.quad ?? null, body.proc_rule ?? null, body.proc_thesis ?? null, body.proc_plan ?? null,
          body.lesson ?? null, now, tr.id).run();
      if (body.lesson)
        await env.RISK_DB.prepare("INSERT INTO lessons(date,text,source,active) VALUES(?,?,?,1)")
          .bind(today, body.lesson, `${tr.name || tr.code}(${tr.code})`).run();
      const QUAD = { GG: "좋은 과정·좋은 결과 — 반복하라", GB: "좋은 과정·나쁜 결과 — 과정 유지", BG: "나쁜 과정·좋은 결과 — ⚠️ 가장 위험", BB: "나쁜 과정·나쁜 결과 — 교정" };
      const icon = pnl != null && pnl >= 0 ? "🔴" : "🔵";
      const text = [`📕 <b>매도 기록</b> — ${tr.name || tr.code}(${tr.code})`,
        `청산 ${tjWon(exitP)} · 손익 ${pnl != null ? (pnl > 0 ? "+" : "") + pnl + "%" : "—"}${rMult != null ? ` (${rMult > 0 ? "+" : ""}${rMult}R)` : ""} ${icon}`,
        body.exit_reason ? `사유: ${body.exit_reason}` : "",
        body.quad && QUAD[body.quad] ? `복기: ${QUAD[body.quad]}` : "복기 미완 — 저널에서 복기하세요",
        body.lesson ? `교훈: ${body.lesson}` : "",
        TJ_SITE].filter(Boolean).join("\n");
      ctx.waitUntil(slTelegram(env, text).catch(() => {}));
      return tjJson({ ok: true, pnl_pct: pnl, r_multiple: rMult });
    }

    // ── 사후 복기 (청산 후 4분면·교훈 보완) / 손절·목표 수정 ──
    if (p === "review") {
      const tr = await env.RISK_DB.prepare("SELECT * FROM trades WHERE id=?").bind(+body.id).first();
      if (!tr) return tjJson({ ok: false, error: "해당 매매 없음" }, 404);
      await env.RISK_DB.prepare(
        "UPDATE trades SET quad=COALESCE(?,quad), proc_rule=COALESCE(?,proc_rule), proc_thesis=COALESCE(?,proc_thesis), proc_plan=COALESCE(?,proc_plan), lesson=COALESCE(?,lesson), stop_price=COALESCE(?,stop_price), target_price=COALESCE(?,target_price), thesis=COALESCE(?,thesis), updated_at=? WHERE id=?")
        .bind(body.quad ?? null, body.proc_rule ?? null, body.proc_thesis ?? null, body.proc_plan ?? null,
          body.lesson ?? null, body.stop_price ? +body.stop_price : null, body.target_price ? +body.target_price : null,
          body.thesis ?? null, now, tr.id).run();
      if (body.lesson)
        await env.RISK_DB.prepare("INSERT INTO lessons(date,text,source,active) VALUES(?,?,?,1)")
          .bind(today, body.lesson, `${tr.name || tr.code}(${tr.code})`).run();
      return tjJson({ ok: true });
    }

    // ── 교훈 추가/비활성 ──
    if (p === "lesson") {
      if (body.deactivate) {
        await env.RISK_DB.prepare("UPDATE lessons SET active=0 WHERE id=?").bind(+body.deactivate).run();
        return tjJson({ ok: true });
      }
      if (!body.text) return tjJson({ ok: false, error: "text 필수" }, 400);
      const res = await env.RISK_DB.prepare("INSERT INTO lessons(date,text,source,active) VALUES(?,?,?,1)")
        .bind(today, body.text, body.source ?? "직접 입력").run();
      return tjJson({ ok: true, id: res.meta.last_row_id });
    }

    // ── 기록 삭제 (오입력 정정) ──
    if (p === "delete") {
      await env.RISK_DB.prepare("DELETE FROM trades WHERE id=?").bind(+body.id).run();
      return tjJson({ ok: true });
    }

    return tjJson({ ok: false, error: "unknown endpoint" }, 404);
  } catch (e) {
    return tjJson({ ok: false, error: String(e) }, 500);
  }
}

/* ═══════════════════════════════════════════════════════════════════ */


/* ═══════════════ Forensic (/api/forensic/*) — DART OpenAPI 프록시 ═══════════════
   회계 품질·지배구조 포렌식 체크리스트 페이지 전용. env.DART_KEY(대시보드 시크릿) 사용.
   corpCode.xml(zip)을 GAUGE_KV에 24h 캐시하여 6자리 종목코드→8자리 corp_code 매핑. */
const DART_BASE = "https://opendart.fss.or.kr/api";
const DART_HEADERS = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", "Accept": "application/json,text/xml,application/zip,*/*" };
// 키 출처: D1 secrets 테이블(dart_api_key) 우선 → env.DART_KEY 폴백.
// D1은 배포/빌드와 무관하게 유지되므로 GitHub 빌드가 대시보드 시크릿을 덮어써도 안전.
async function getDartKey(env) {
  try {
    const r = await env.RISK_DB.prepare("SELECT value FROM secrets WHERE key='dart_api_key'").first();
    if (r && r.value) return r.value;
  } catch (e) { /* D1 조회 실패 시 env 폴백 */ }
  return env.DART_KEY || null;
}
const FJ = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: JSON_HEADERS });
function fYmd(d) { return "" + d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0"); }
function fNum(v) { const x = parseFloat(String(v == null ? "" : v).replace(/,/g, "")); return isNaN(x) ? null : x; }
function fPick(list, exact, incl) {
  const norm = s => (s || "").replace(/\s/g, "");
  for (const a of list) if (exact.includes(norm(a.account_nm))) { const n = fNum(a.thstrm_amount); if (n != null) return n; }
  if (incl) for (const a of list) { const nm = norm(a.account_nm); if (incl.some(k => nm.includes(k))) { const n = fNum(a.thstrm_amount); if (n != null) return n; } }
  return null;
}
async function dartGet(env, path, params) {
  const key = await getDartKey(env);
  if (!key) return { status: "NOKEY", message: "DART 키 미설정" };
  const qs = new URLSearchParams({ crtfc_key: key, ...params });
  try {
    const r = await fetch(`${DART_BASE}/${path}?${qs}`, { headers: DART_HEADERS, cf: { cacheTtl: 600 } });
    if (!r.ok) return { status: "HTTP" + r.status, message: "DART HTTP 오류" };
    return await r.json();
  } catch (e) { return { status: "ERR", message: String(e) }; }
}
async function dartUnzipFirst(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // EOCD → 중앙디렉터리 → 정확한 압축크기(compsize)로 슬라이스한다.
  // (파일 끝까지 넘기면 뒤쪽 데이터디스크립터/중앙디렉터리가 잔여바이트로 붙어
  //  DecompressionStream이 스트림을 error 시키고 이미 방출한 청크까지 폐기됨 → xml_len 0)
  let e = -1;
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) { e = i; break; }
  }
  if (e < 0) throw new Error("EOCD not found");
  const cd = dv.getUint32(e + 16, true);
  if (!(bytes[cd] === 0x50 && bytes[cd + 1] === 0x4b && bytes[cd + 2] === 0x01 && bytes[cd + 3] === 0x02))
    throw new Error("central dir mismatch");
  const method = dv.getUint16(cd + 10, true);
  const compsize = dv.getUint32(cd + 20, true);
  const localoff = dv.getUint32(cd + 42, true);
  const namelen = dv.getUint16(localoff + 26, true);
  const extralen = dv.getUint16(localoff + 28, true);
  const startPos = localoff + 30 + namelen + extralen;
  const comp = bytes.subarray(startPos, startPos + compsize);   // 정확한 길이
  if (method === 0) return new TextDecoder("utf-8").decode(comp);
  const ds = new DecompressionStream("deflate-raw");
  const out = new Uint8Array(await new Response(new Response(comp).body.pipeThrough(ds)).arrayBuffer());
  return new TextDecoder("utf-8").decode(out);
}
async function dartCorpMap(env) {
  const cached = await env.GAUGE_KV.get("dart-corpmap");
  if (cached) return JSON.parse(cached);
  const key = await getDartKey(env);
  if (!key) return null;
  const r = await fetch(`${DART_BASE}/corpCode.xml?crtfc_key=${key}`, { headers: DART_HEADERS, redirect: "manual" });
  if (r.status !== 200) throw new Error("DART_CORPCODE_HTTP_" + r.status);
  const xml = await dartUnzipFirst(new Uint8Array(await r.arrayBuffer()));
  const map = {};
  // 상장사(6자리 stock_code)만 선형 추출. <list> 순서: corp_code, corp_name, corp_eng_name, stock_code, modify_date
  const re = /<corp_code>(\d+)<\/corp_code>\s*<corp_name>([^<]*)<\/corp_name>\s*<corp_eng_name>[^<]*<\/corp_eng_name>\s*<stock_code>(\d{6})<\/stock_code>/g;
  let m;
  while ((m = re.exec(xml))) map[m[3]] = { corp_code: m[1], corp_name: m[2].trim() };
  await env.GAUGE_KV.put("dart-corpmap", JSON.stringify(map), { expirationTtl: 86400 });
  return map;
}
async function handleForensic(req, url, env) {
  const p = url.pathname.slice("/api/forensic/".length);
  try {
    const dkey = await getDartKey(env);
    if (!dkey) return FJ({ ok: false, error: "DART 키 미설정 — D1(risk-manager) secrets 테이블에 dart_api_key를 넣거나 env.DART_KEY를 설정하세요." });
    const stock = (url.searchParams.get("stock") || "").replace(/[^0-9A-Za-z]/g, "").padStart(6, "0");
    if (p === "resolve") {
      const map = await dartCorpMap(env);
      const hit = map && map[stock];
      return FJ(hit ? { ok: true, ...hit, stock } : { ok: false, error: "corp_code 매핑 없음", stock });
    }
    if (p === "scan") {
      const map = await dartCorpMap(env);
      const hit = map && map[stock];
      if (!hit) return FJ({ ok: false, error: "corp_code 매핑 없음 (신규상장·비상장 가능)", stock });
      const cc = hit.corp_code;
      const years = Math.min(parseInt(url.searchParams.get("years") || "5", 10) || 5, 10);
      const now = new Date();
      const end = fYmd(now);
      const bgn = fYmd(new Date(now.getFullYear() - years, now.getMonth(), now.getDate()));
      const [cb, bw, eb, rights, disc, st] = await Promise.all([
        dartGet(env, "cvbdIsDecsn.json", { corp_code: cc, bgn_de: bgn, end_de: end }),
        dartGet(env, "bdwtIsDecsn.json", { corp_code: cc, bgn_de: bgn, end_de: end }),
        dartGet(env, "exbdIsDecsn.json", { corp_code: cc, bgn_de: bgn, end_de: end }),
        dartGet(env, "piicDecsn.json", { corp_code: cc, bgn_de: bgn, end_de: end }),
        dartGet(env, "list.json", { corp_code: cc, bgn_de: bgn, end_de: end, page_count: "100", last_reprt_at: "N" }),
        dartGet(env, "stockTotqySttus.json", { corp_code: cc, bsns_year: String(now.getFullYear() - 1), reprt_code: "11011" }),
      ]);
      const yrs = [now.getFullYear() - 3, now.getFullYear() - 2, now.getFullYear() - 1];
      const fin = [];
      for (const y of yrs) {
        let f = await dartGet(env, "fnlttSinglAcntAll.json", { corp_code: cc, bsns_year: String(y), reprt_code: "11011", fs_div: "CFS" });
        if (f.status !== "000") f = await dartGet(env, "fnlttSinglAcntAll.json", { corp_code: cc, bsns_year: String(y), reprt_code: "11011", fs_div: "OFS" });
        if (f.status === "000" && Array.isArray(f.list)) {
          fin.push({
            year: y,
            revenue: fPick(f.list, ["매출액", "수익(매출액)", "영업수익", "매출"], ["매출액"]),
            receivables: fPick(f.list, ["매출채권", "매출채권및기타채권", "매출채권및기타유동채권", "매출채권및기타유동자산"], ["매출채권"]),
            inventory: fPick(f.list, ["재고자산"], ["재고자산"]),
            cogs: fPick(f.list, ["매출원가"], ["매출원가"]),
          });
        }
      }
      let shares = null;
      if (st.status === "000" && Array.isArray(st.list)) {
        const row = st.list.find(r => /보통주/.test(r.se || "")) || st.list.find(r => /합\s*계|계$/.test(r.se || "")) || st.list[0];
        const v = parseInt(String((row && row.istc_totqy) || "").replace(/[^\d]/g, ""), 10);
        if (!isNaN(v)) shares = v;
      }
      const arr = x => (x && x.status === "000" && Array.isArray(x.list)) ? x.list : [];
      return FJ({
        ok: true, stock, corp_code: cc, corp_name: hit.corp_name, period: { bgn, end },
        cb: arr(cb), bw: arr(bw), eb: arr(eb), rights: arr(rights),
        disclosures: arr(disc).map(d => ({ report_nm: d.report_nm, rcept_dt: d.rcept_dt, rcept_no: d.rcept_no, flr_nm: d.flr_nm })),
        shares, fin,
        status: { cb: cb.status, bw: bw.status, eb: eb.status, rights: rights.status, disc: disc.status, st: st.status },
      });
    }
    if (p === "rebuild") {
      await env.GAUGE_KV.delete("dart-corpmap");
      const map = await dartCorpMap(env);
      const n = map ? Object.keys(map).length : 0;
      const keys = map ? Object.keys(map) : [];
      return FJ({ ok: true, listed: n, has005930: !!(map && map["005930"]), samsung: (map && map["005930"]) || null, samples: keys.slice(0, 5) });
    }
    if (p === "keystatus") {
      let d1 = false; try { const r = await env.RISK_DB.prepare("SELECT value FROM secrets WHERE key='dart_api_key'").first(); d1 = !!(r && r.value); } catch (e) {}
      let probe = null;
      try {
        const k = await getDartKey(env);
        if (k) {
          const pr = await fetch(`${DART_BASE}/list.json?crtfc_key=${k}&page_count=1`, { headers: DART_HEADERS, redirect: "manual" });
          const txt = await pr.text();
          let st = null; try { st = JSON.parse(txt).status; } catch (e) { st = "NONJSON"; }
          probe = { http: pr.status, status: st };
        }
      } catch (e) { probe = { status: "ERR", detail: String((e && e.message) || e).slice(0, 80) }; }
      let corp = null;
      try {
        const k = await getDartKey(env);
        if (k) {
          const cr = await fetch(`${DART_BASE}/corpCode.xml?crtfc_key=${k}`, { headers: DART_HEADERS, redirect: "manual" });
          const ab = await cr.arrayBuffer();
          const b = new Uint8Array(ab);
          const head4 = Array.from(b.slice(0, 4)).map(x => x.toString(16).padStart(2, "0")).join("");
          if (head4 !== "504b0304") {
            corp = { http: cr.status, len: b.length, head4, snippet: new TextDecoder("utf-8").decode(b.slice(0, 160)) };
          } else {
            try {
              const xml = await dartUnzipFirst(b);
              corp = { http: cr.status, len: b.length, xml_len: xml.length, xml_head: xml.slice(0, 60), lists: xml.split("<list>").length };
            } catch (ue) {
              corp = { http: cr.status, len: b.length, unzip_err: String((ue && ue.message) || ue).slice(0, 160) };
            }
          }
        }
      } catch (e) { corp = { err: String((e && e.message) || e).slice(0, 120) }; }
      return FJ({ ok: true, d1_key: d1, env_key: !!env.DART_KEY, dart_probe: probe, corp_probe: corp });
    }
    return FJ({ ok: false, error: "unknown endpoint" }, 404);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (msg.includes("DART_KEY_INVALID"))
      return FJ({ ok: false, error: "DART 키가 유효하지 않습니다(등록되지 않은/미활성 인증키, status 010)." }, 502);
    if (msg.includes("DART_CORPCODE_HTTP_"))
      return FJ({ ok: false, error: "DART corpCode 응답 이상(" + msg + ") — 키/네트워크 확인 필요." }, 502);
    return FJ({ ok: false, error: "DART 조회 오류 (요청/응답 확인 필요)" }, 502);
  }
}


/* ═══════════════ Masters DART (/api/masters/dart/{code}) ═══════════════
   거장 자문단(masters.html) 전용 DART 정량 입력.
   forensic 쪽 헬퍼(getDartKey·dartGet·dartCorpMap·fPick)를 그대로 재사용한다.
   수집: ① 주요재무지표 최신연도 3분류(수익성·안정성·성장성)
        ② 전체재무제표 3개년(매출·영업이익·순이익·영업활동현금흐름·자본총계)
        ③ CB/BW/유상증자 발행 이력(최근 5년) — 멍거 인버전·희석 리스크용
   결과는 GAUGE_KV에 12시간 캐시(md:{code}). */

// 주요 재무지표 코드 → 우리가 쓰는 이름
const MD_IDX = {
  M211550: "roe",           // ROE
  M211200: "netMargin",     // 순이익률
  M211300: "grossMargin",   // 매출총이익률
  M221100: "debtRatio",     // 부채비율
  M221200: "currentRatio",  // 유동비율
  M221600: "interestCover", // 이자보상배율
  M223000: "reserveRatio",  // 자본유보율
  M231000: "revGrowth",     // 매출액증가율 YoY
  M231400: "opGrowth",      // 영업이익증가율 YoY
  M231800: "niGrowth",      // 순이익증가율 YoY
};

// sj_div(재무제표 구분)까지 맞춰 계정 금액을 뽑는다. fPick은 구분을 안 봐서
// 당기순이익처럼 IS/CIS/CF에 중복 등장하는 계정이 엉킬 수 있다.
function mdPick(list, sjDivs, exact, incl) {
  const norm = s => (s || "").replace(/\s/g, "");
  const rows = list.filter(a => sjDivs.includes(a.sj_div));
  for (const a of rows) if (exact.includes(norm(a.account_nm))) { const n = fNum(a.thstrm_amount); if (n != null) return n; }
  if (incl) for (const a of rows) { const nm = norm(a.account_nm); if (incl.some(k => nm.includes(k))) { const n = fNum(a.thstrm_amount); if (n != null) return n; } }
  return null;
}

async function mdIndicators(env, cc, year) {
  const cls = ["M210000", "M220000", "M230000"];
  const rs = await Promise.all(cls.map(c =>
    dartGet(env, "fnlttSinglIndx.json", { corp_code: cc, bsns_year: String(year), reprt_code: "11011", idx_cl_code: c })));
  const out = {};
  for (const r of rs) {
    if (r.status !== "000" || !Array.isArray(r.list)) continue;
    for (const row of r.list) {
      const key = MD_IDX[row.idx_code];
      if (!key) continue;
      const v = fNum(row.idx_val);
      if (v != null) out[key] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

async function mdFinancials(env, cc, year) {
  let f = await dartGet(env, "fnlttSinglAcntAll.json", { corp_code: cc, bsns_year: String(year), reprt_code: "11011", fs_div: "CFS" });
  let div = "CFS";
  if (f.status !== "000") {
    f = await dartGet(env, "fnlttSinglAcntAll.json", { corp_code: cc, bsns_year: String(year), reprt_code: "11011", fs_div: "OFS" });
    div = "OFS";
  }
  if (f.status !== "000" || !Array.isArray(f.list)) return null;
  const L = f.list;
  return {
    year, fs_div: div,
    revenue: mdPick(L, ["IS", "CIS"], ["매출액", "수익(매출액)", "영업수익", "매출"], ["매출액"]),
    opIncome: mdPick(L, ["IS", "CIS"], ["영업이익", "영업이익(손실)", "영업손실"], ["영업이익"]),
    netIncome: mdPick(L, ["IS", "CIS"], ["당기순이익", "당기순이익(손실)", "당기순손실"], ["당기순이익"]),
    ocf: mdPick(L, ["CF"], ["영업활동현금흐름", "영업활동으로인한현금흐름", "영업활동순현금흐름"], ["영업활동"]),
    equity: mdPick(L, ["BS"], ["자본총계"], ["자본총계"]),
    assets: mdPick(L, ["BS"], ["자산총계"], ["자산총계"]),
  };
}

async function handleMastersDart(req, url, env) {
  const code = url.pathname.slice("/api/masters/dart/".length).replace(/[^0-9A-Za-z]/g, "").padStart(6, "0");
  const ck = "md:" + code;
  try {
    const cached = await env.GAUGE_KV.get(ck);
    if (cached && url.searchParams.get("fresh") !== "1") return FJ(JSON.parse(cached));

    const dkey = await getDartKey(env);
    if (!dkey) return FJ({ ok: false, error: "DART 키 미설정" });
    const map = await dartCorpMap(env);
    const hit = map && map[code];
    if (!hit) return FJ({ ok: false, error: "corp_code 매핑 없음 (신규상장·비상장 가능)", stock: code });
    const cc = hit.corp_code;

    // 사업보고서 기준연도: 올해 것은 아직 안 나왔으므로 작년부터 역순 3개년
    const now = new Date();
    const base = now.getFullYear() - 1;
    const years = [base - 2, base - 1, base];

    const bgn = fYmd(new Date(now.getFullYear() - 5, now.getMonth(), now.getDate()));
    const end = fYmd(now);

    const [idx, f0, f1, f2, cb, bw, rights] = await Promise.all([
      mdIndicators(env, cc, base),
      mdFinancials(env, cc, years[0]),
      mdFinancials(env, cc, years[1]),
      mdFinancials(env, cc, years[2]),
      dartGet(env, "cvbdIsDecsn.json", { corp_code: cc, bgn_de: bgn, end_de: end }),
      dartGet(env, "bdwtIsDecsn.json", { corp_code: cc, bgn_de: bgn, end_de: end }),
      dartGet(env, "piicDecsn.json", { corp_code: cc, bgn_de: bgn, end_de: end }),
    ]);

    const fin = [f0, f1, f2].filter(Boolean);
    const latest = fin.length ? fin[fin.length - 1] : null;
    const cnt = x => (x && x.status === "000" && Array.isArray(x.list)) ? x.list.length : 0;

    // 파생 판정값
    const niAll = fin.map(f => f.netIncome).filter(v => v != null);
    const profit3y = niAll.length >= 3 ? niAll.every(v => v > 0) : null;   // 3년 연속 흑자
    const lossYears = niAll.filter(v => v <= 0).length;
    const opAll = fin.map(f => f.opIncome).filter(v => v != null);
    const opProfit3y = opAll.length >= 3 ? opAll.every(v => v > 0) : null;
    // 이익의 질: 영업활동현금흐름이 양(+)이면서 순이익보다 클 것 (버핏)
    // 적자기업은 OCF(-43억) > 순손실(-405억)이어도 "질이 좋다"고 볼 수 없으므로 양수 조건 필수.
    const earnQuality = (latest && latest.ocf != null && latest.netIncome != null)
      ? (latest.ocf > 0 && latest.ocf > latest.netIncome) : null;
    const ocfPositive = latest && latest.ocf != null ? latest.ocf > 0 : null;
    // 3년 매출 CAGR
    let revCagr = null;
    if (fin.length >= 3 && fin[0].revenue > 0 && fin[fin.length - 1].revenue > 0) {
      revCagr = Math.round((Math.pow(fin[fin.length - 1].revenue / fin[0].revenue, 1 / (fin.length - 1)) - 1) * 1000) / 10;
    }
    const dilution = cnt(cb) + cnt(bw) + cnt(rights);

    const body = {
      ok: true, stock: code, corp_code: cc, corp_name: hit.corp_name,
      base_year: base, years: fin.map(f => f.year), fs_div: latest ? latest.fs_div : null,
      idx: idx || null,
      revenue: latest ? latest.revenue : null,
      netIncome: latest ? latest.netIncome : null,
      opIncome: latest ? latest.opIncome : null,
      ocf: latest ? latest.ocf : null,
      equity: latest ? latest.equity : null,
      fin,
      profit3y, opProfit3y, lossYears, earnQuality, ocfPositive, revCagr,
      dilution: { cb: cnt(cb), bw: cnt(bw), rights: cnt(rights), total: dilution },
      updated: new Date().toISOString(),
    };
    await env.GAUGE_KV.put(ck, JSON.stringify(body), { expirationTtl: 43200 }); // 12h
    return FJ(body);
  } catch (e) {
    return FJ({ ok: false, error: "DART 조회 오류: " + String((e && e.message) || e).slice(0, 120), stock: code }, 502);
  }
}


/* ═══════════════════ 나의 하루 투두 (/api/todo/*) ═══════════════════
   todo.html용 백엔드.
   - GET/POST /api/todo/state?k=KEY  : 할 일·루틴·설정을 KV에 저장 (PC↔폰 동기화)
   - GET      /api/todo/ics?k=KEY    : 아이폰 캘린더 구독용 ICS 피드 (앱 → 달력)
   - GET      /api/todo/gcal?k=KEY   : 구글 캘린더 비공개 iCal 주소를 읽어 일정 반환 (달력 → 앱)
   KEY는 개인 비밀키. 없거나 형식이 틀리면 거부한다. */

const TD_BANDS = { am: 9, pm: 14, eve: 19 };
const TD_AREA_LABEL = { work: "회사", home: "가정", self: "개인" };

function tdKey(url) {
  const k = (url.searchParams.get("k") || "").replace(/[^0-9A-Za-z_-]/g, "");
  return k.length >= 8 && k.length <= 64 ? k : null;
}

async function tdLoad(env, k) {
  const raw = await env.GAUGE_KV.get("todo:state:" + k);
  if (!raw) return { tasks: [], routines: [], settings: {}, lastOpen: null };
  try { return JSON.parse(raw); } catch (e) { return { tasks: [], routines: [], settings: {}, lastOpen: null }; }
}

function tdPad(n) { return String(n).padStart(2, "0"); }

// KST 날짜(YYYY-MM-DD) + 시(0~23) → ICS UTC 문자열
function tdUtcStamp(dateStr, hour, min) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const ms = Date.UTC(y, m - 1, d, hour - 9, min || 0, 0);
  const t = new Date(ms);
  return t.getUTCFullYear() + tdPad(t.getUTCMonth() + 1) + tdPad(t.getUTCDate()) + "T"
    + tdPad(t.getUTCHours()) + tdPad(t.getUTCMinutes()) + "00Z";
}

function tdEsc(s) {
  return String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

function tdFold(line) {
  if (line.length <= 73) return line;
  const out = [];
  let s = line;
  out.push(s.slice(0, 73));
  s = s.slice(73);
  while (s.length > 72) { out.push(" " + s.slice(0, 72)); s = s.slice(72); }
  if (s) out.push(" " + s);
  return out.join("\r\n");
}

// 루틴을 지정 날짜 범위로 전개 (ICS 피드에서 반복 일정도 보이도록)
function tdRoutineDates(r, fromStr, toStr) {
  const out = [];
  const [fy, fm, fd] = fromStr.split("-").map(Number);
  const [ty, tm, td2] = toStr.split("-").map(Number);
  let cur = Date.UTC(fy, fm - 1, fd), end = Date.UTC(ty, tm - 1, td2);
  while (cur <= end) {
    const dt = new Date(cur), w = dt.getUTCDay();
    let hit = false;
    if (r.days === "all") hit = true;
    else if (r.days === "weekday") hit = w >= 1 && w <= 5;
    else if (r.days === "weekend") hit = w === 0 || w === 6;
    else if (/^w[0-6]$/.test(r.days)) hit = w === Number(r.days[1]);
    if (hit) out.push(dt.getUTCFullYear() + "-" + tdPad(dt.getUTCMonth() + 1) + "-" + tdPad(dt.getUTCDate()));
    cur += 86400000;
  }
  return out;
}

function tdBuildIcs(state) {
  const now = new Date();
  const stamp = now.getUTCFullYear() + tdPad(now.getUTCMonth() + 1) + tdPad(now.getUTCDate()) + "T"
    + tdPad(now.getUTCHours()) + tdPad(now.getUTCMinutes()) + tdPad(now.getUTCSeconds()) + "Z";
  const kstNow = new Date(Date.now() + 9 * 3600e3);
  const y = kstNow.getUTCFullYear(), m = kstNow.getUTCMonth(), d = kstNow.getUTCDate();
  const from = new Date(Date.UTC(y, m, d - 30));
  const to = new Date(Date.UTC(y, m, d + 120));
  const fromStr = from.toISOString().slice(0, 10), toStr = to.toISOString().slice(0, 10);

  const rows = [];
  for (const t of (state.tasks || [])) {
    if (!t.date || t.date < fromStr || t.date > toStr) continue;
    if (t.routineId) continue;
    rows.push({ id: t.id, date: t.date, band: t.band, area: t.area, text: t.text, done: t.done, time: t.time });
  }
  for (const r of (state.routines || [])) {
    for (const ds of tdRoutineDates(r, fromStr, toStr)) {
      rows.push({ id: r.id + "-" + ds.replace(/-/g, ""), date: ds, band: r.band, area: r.area, text: r.text, done: false });
    }
  }

  const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Trend Insight//My Day Todo//KO",
    "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:나의 하루", "X-WR-TIMEZONE:Asia/Seoul",
    "REFRESH-INTERVAL;VALUE=DURATION:PT15M", "X-PUBLISHED-TTL:PT15M"];
  for (const r of rows) {
    let h = TD_BANDS[r.band] !== undefined ? TD_BANDS[r.band] : 9, mi = 0;
    const tm = /^(\d{1,2}):(\d{2})$/.exec(r.time || "");
    if (tm) { h = +tm[1]; mi = +tm[2]; }
    const summary = (r.done ? "✓ " : "") + "[" + (TD_AREA_LABEL[r.area] || "개인") + "] " + r.text;
    L.push("BEGIN:VEVENT");
    L.push("UID:todo-" + r.id + "@trend-insight");
    L.push("DTSTAMP:" + stamp);
    L.push("DTSTART:" + tdUtcStamp(r.date, h, mi));
    L.push("DTEND:" + tdUtcStamp(r.date, h, mi + 30));
    L.push(tdFold("SUMMARY:" + tdEsc(summary)));
    L.push("CATEGORIES:" + (TD_AREA_LABEL[r.area] || "개인"));
    L.push("TRANSP:TRANSPARENT");
    L.push("END:VEVENT");
  }
  L.push("END:VCALENDAR");
  return L.join("\r\n") + "\r\n";
}

/* ── 구글 캘린더 비공개 iCal 읽기 ── */

function tdUnfold(text) {
  return text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
}

function tdParseDt(val, params) {
  // 반환: {ymd:"YYYY-MM-DD", min: 분(자정부터, KST) | null(종일)}
  const isDate = /VALUE=DATE(?!-TIME)/.test(params || "");
  const m = val.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  if (isDate || !m[4]) return { ymd: m[1] + "-" + m[2] + "-" + m[3], min: null };
  let ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const tzm = (params || "").match(/TZID=([^;:]+)/);
  if (m[7]) {
    // UTC → KST
    ms += 9 * 3600e3;
  } else if (tzm && !/Seoul|Asia\/Seoul/i.test(tzm[1])) {
    // 다른 타임존은 정확 변환 불가 — UTC로 간주 후 KST 보정
    ms += 9 * 3600e3;
  }
  const d = new Date(ms);
  return {
    ymd: d.getUTCFullYear() + "-" + tdPad(d.getUTCMonth() + 1) + "-" + tdPad(d.getUTCDate()),
    min: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

function tdShift(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.getUTCFullYear() + "-" + tdPad(t.getUTCMonth() + 1) + "-" + tdPad(t.getUTCDate());
}
function tdDow(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
function tdAddMonths(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return t.getUTCFullYear() + "-" + tdPad(t.getUTCMonth() + 1) + "-" + tdPad(Math.min(d, last));
}

const TD_DAYNUM = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

// RRULE 전개 (FREQ DAILY/WEEKLY/MONTHLY/YEARLY, INTERVAL, BYDAY, COUNT, UNTIL 지원)
function tdExpand(startYmd, rrule, fromStr, toStr, exdates) {
  const p = {};
  for (const kv of rrule.split(";")) {
    const i = kv.indexOf("=");
    if (i > 0) p[kv.slice(0, i).toUpperCase()] = kv.slice(i + 1);
  }
  const freq = (p.FREQ || "").toUpperCase();
  const step = Math.max(1, parseInt(p.INTERVAL || "1", 10) || 1);
  const count = p.COUNT ? parseInt(p.COUNT, 10) : null;
  let until = null;
  if (p.UNTIL) { const u = tdParseDt(p.UNTIL.replace(/[^0-9TZ]/g, ""), ""); if (u) until = u.ymd; }
  const byday = p.BYDAY ? p.BYDAY.split(",").map(s => TD_DAYNUM[s.replace(/[-+0-9]/g, "").toUpperCase()]).filter(v => v !== undefined) : null;
  const ex = new Set(exdates || []);
  const out = [];
  let cur = startYmd, n = 0, guard = 0;
  const hardEnd = until && until < toStr ? until : toStr;

  if (freq === "WEEKLY" && byday && byday.length) {
    let weekStart = tdShift(startYmd, -tdDow(startYmd));
    while (weekStart <= hardEnd && guard++ < 800) {
      for (const dw of byday.slice().sort((a, b) => a - b)) {
        const ymd = tdShift(weekStart, dw);
        if (ymd < startYmd) continue;
        if (ymd > hardEnd) continue;
        n++;
        if (count && n > count) return out;
        if (ymd >= fromStr && !ex.has(ymd)) out.push(ymd);
      }
      weekStart = tdShift(weekStart, 7 * step);
    }
    return out;
  }

  while (cur <= hardEnd && guard++ < 1200) {
    n++;
    if (count && n > count) break;
    if (cur >= fromStr && !ex.has(cur)) out.push(cur);
    if (freq === "DAILY") cur = tdShift(cur, step);
    else if (freq === "WEEKLY") cur = tdShift(cur, 7 * step);
    else if (freq === "MONTHLY") cur = tdAddMonths(cur, step);
    else if (freq === "YEARLY") cur = tdAddMonths(cur, 12 * step);
    else break;
  }
  return out;
}

function tdParseIcs(text, fromStr, toStr, source) {
  const lines = tdUnfold(text);
  const events = [];
  let cur = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { cur = { ex: [] }; continue; }
    if (line === "END:VEVENT") {
      if (cur && cur.start) {
        const dates = cur.rrule
          ? tdExpand(cur.start.ymd, cur.rrule, fromStr, toStr, cur.ex)
          : (cur.start.ymd >= fromStr && cur.start.ymd <= toStr ? [cur.start.ymd] : []);
        for (const ymd of dates) {
          events.push({
            date: ymd, min: cur.start.min, allDay: cur.start.min === null,
            title: cur.summary || "(제목 없음)", loc: cur.loc || "", source,
            uid: (cur.uid || Math.random().toString(36).slice(2)) + "-" + ymd,
          });
        }
      }
      cur = null; continue;
    }
    if (!cur) continue;
    const ci = line.indexOf(":");
    if (ci < 0) continue;
    const head = line.slice(0, ci), val = line.slice(ci + 1);
    const name = head.split(";")[0].toUpperCase();
    const params = head.slice(name.length);
    if (name === "DTSTART") cur.start = tdParseDt(val, params);
    else if (name === "SUMMARY") cur.summary = val.replace(/\\n/g, " ").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
    else if (name === "LOCATION") cur.loc = val.replace(/\\,/g, ",");
    else if (name === "UID") cur.uid = val;
    else if (name === "RRULE") cur.rrule = val;
    else if (name === "EXDATE") { for (const v of val.split(",")) { const e = tdParseDt(v, params); if (e) cur.ex.push(e.ymd); } }
    else if (name === "STATUS" && val === "CANCELLED") cur.start = null;
  }
  return events;
}

/* ── 구글 캘린더 쓰기 (OAuth, 서버 보관 리프레시 토큰) ── */

async function tdGCfg(env, k) {
  const raw = await env.GAUGE_KV.get("todo:gcfg:" + k);
  return raw ? JSON.parse(raw) : {};
}
async function tdGCfgPut(env, k, cfg) {
  await env.GAUGE_KV.put("todo:gcfg:" + k, JSON.stringify(cfg));
}

async function tdGToken(env, k) {
  const cfg = await tdGCfg(env, k);
  if (!cfg.client_id || !cfg.client_secret) throw new Error("구글 클라이언트 정보가 없습니다");
  if (!cfg.refresh_token) throw new Error("구글 연결이 필요합니다");
  const body = new URLSearchParams({
    client_id: cfg.client_id, client_secret: cfg.client_secret,
    refresh_token: cfg.refresh_token, grant_type: "refresh_token",
  });
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("토큰 갱신 실패: " + (j.error_description || j.error || r.status));
  return { token: j.access_token, cfg };
}

function tdEventBody(t) {
  const tm = /^(\d{1,2}):(\d{2})$/.exec(t.time || "");
  const summary = "[" + (TD_AREA_LABEL[t.area] || "개인") + "] " + t.text;
  if (tm) {
    const sh = tdPad(+tm[1]), sm = tdPad(+tm[2]);
    const endMin = (+tm[1]) * 60 + (+tm[2]) + 60;
    const eh = tdPad(Math.floor(endMin / 60) % 24), em = tdPad(endMin % 60);
    return {
      summary,
      start: { dateTime: t.date + "T" + sh + ":" + sm + ":00", timeZone: "Asia/Seoul" },
      end: { dateTime: t.date + "T" + eh + ":" + em + ":00", timeZone: "Asia/Seoul" },
      description: "나의 하루 앱에서 등록",
    };
  }
  const [y, m, d] = t.date.split("-").map(Number);
  const nx = new Date(Date.UTC(y, m - 1, d + 1));
  const nxs = nx.getUTCFullYear() + "-" + tdPad(nx.getUTCMonth() + 1) + "-" + tdPad(nx.getUTCDate());
  return { summary, start: { date: t.date }, end: { date: nxs }, description: "나의 하루 앱에서 등록" };
}

async function tdGCall(token, calId, method, path, body) {
  const url = "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(calId) + "/events" + (path || "");
  const r = await fetch(url, {
    method,
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (method === "DELETE") return { ok: r.ok || r.status === 410 || r.status === 404 };
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || ("HTTP " + r.status));
  return j;
}

async function tdGSync(req, url, env, k) {
  const payload = await req.json();
  const ops = Array.isArray(payload.ops) ? payload.ops.slice(0, 60) : [];
  const { token, cfg } = await tdGToken(env, k);
  const calId = cfg.calendar_id || "primary";
  const results = [];
  for (const o of ops) {
    try {
      if (o.op === "delete") {
        if (o.gid) await tdGCall(token, calId, "DELETE", "/" + encodeURIComponent(o.gid));
        results.push({ id: o.id, gid: null, ok: true });
      } else if (o.gid) {
        const j = await tdGCall(token, calId, "PATCH", "/" + encodeURIComponent(o.gid), tdEventBody(o.task));
        results.push({ id: o.id, gid: j.id || o.gid, ok: true });
      } else {
        const j = await tdGCall(token, calId, "POST", "", tdEventBody(o.task));
        results.push({ id: o.id, gid: j.id, ok: true });
      }
    } catch (e) {
      const msg = String(e.message || e);
      if (/404|410|Not Found/i.test(msg) && o.op !== "delete") {
        try {
          const j = await tdGCall(token, calId, "POST", "", tdEventBody(o.task));
          results.push({ id: o.id, gid: j.id, ok: true });
          continue;
        } catch (e2) { results.push({ id: o.id, ok: false, error: String(e2.message || e2) }); continue; }
      }
      results.push({ id: o.id, ok: false, error: msg });
    }
  }
  return new Response(JSON.stringify({ ok: true, results, calendarId: calId }), { headers: JSON_HEADERS });
}

function tdOAuthStart(url, k, cfg) {
  const redirect = url.origin + "/api/todo/oauth/callback";
  const p = new URLSearchParams({
    client_id: cfg.client_id, redirect_uri: redirect, response_type: "code",
    scope: "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly",
    access_type: "offline", prompt: "consent", include_granted_scopes: "true", state: k,
  });
  return Response.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + p.toString(), 302);
}

function tdHtml(title, msg, ok) {
  return new Response("<!DOCTYPE html><html lang=ko><head><meta charset=UTF-8>"
    + "<meta name=viewport content='width=device-width,initial-scale=1'><title>" + title + "</title>"
    + "<style>body{font-family:-apple-system,'Apple SD Gothic Neo',sans-serif;background:#f6f5f1;color:#22211e;"
    + "display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}"
    + ".c{background:#fff;border-radius:14px;padding:28px;max-width:420px;text-align:center;box-shadow:0 8px 30px rgba(0,0,0,.1)}"
    + "h1{font-size:19px;margin:0 0 10px;color:" + (ok ? "#0F6E56" : "#A32D2D") + "}"
    + "p{font-size:14px;line-height:1.7;color:#5f5e5a;margin:0 0 18px}"
    + "a{display:inline-block;background:#22211e;color:#fff;text-decoration:none;padding:11px 22px;border-radius:9px;font-size:14px}</style>"
    + "</head><body><div class=c><h1>" + title + "</h1><p>" + msg + "</p><a href='/todo'>앱으로 돌아가기</a></div></body></html>",
    { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function tdOAuthCallback(url, env) {
  const k = (url.searchParams.get("state") || "").replace(/[^0-9A-Za-z_-]/g, "");
  const code = url.searchParams.get("code");
  const err = url.searchParams.get("error");
  if (err) return tdHtml("연결 취소됨", "구글 연결이 취소되었습니다. (" + err + ")", false);
  if (!k || !code) return tdHtml("연결 실패", "필요한 정보가 없습니다.", false);
  const cfg = await tdGCfg(env, k);
  if (!cfg.client_id || !cfg.client_secret) return tdHtml("연결 실패", "클라이언트 정보를 먼저 저장하세요.", false);
  const body = new URLSearchParams({
    code, client_id: cfg.client_id, client_secret: cfg.client_secret,
    redirect_uri: url.origin + "/api/todo/oauth/callback", grant_type: "authorization_code",
  });
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
  });
  const j = await r.json();
  if (!j.refresh_token) {
    return tdHtml("연결 실패", "리프레시 토큰을 받지 못했습니다: " + (j.error_description || j.error || "알 수 없음")
      + "<br>구글 계정 → 보안 → 서드파티 앱에서 기존 권한을 삭제한 뒤 다시 시도하세요.", false);
  }
  cfg.refresh_token = j.refresh_token;
  cfg.connected_at = Date.now();
  await tdGCfgPut(env, k, cfg);
  return tdHtml("구글 캘린더 연결 완료", "이제 앱에서 만든 일정이 구글 캘린더에 자동으로 등록됩니다.", true);
}

async function tdHandle(req, url, env, ctx) {
  if (url.pathname === "/api/todo/oauth/callback") {
    try { return await tdOAuthCallback(url, env); }
    catch (e) { return tdHtml("연결 실패", String(e.message || e), false); }
  }
  const k = tdKey(url);
  if (!k) return new Response(JSON.stringify({ ok: false, error: "키가 필요합니다" }), { status: 401, headers: JSON_HEADERS });
  const p = url.pathname.slice("/api/todo/".length);

  try {
    if (p === "state") {
      if (req.method === "POST") {
        const body = await req.text();
        if (body.length > 900000) throw new Error("데이터가 너무 큽니다");
        JSON.parse(body);
        await env.GAUGE_KV.put("todo:state:" + k, body);
        return new Response(JSON.stringify({ ok: true, savedAt: Date.now() }), { headers: JSON_HEADERS });
      }
      const st = await tdLoad(env, k);
      return new Response(JSON.stringify({ ok: true, state: st }), { headers: JSON_HEADERS });
    }

    if (p === "gcfg") {
      if (req.method === "POST") {
        const b = await req.json();
        const cfg = await tdGCfg(env, k);
        if (b.client_id !== undefined) cfg.client_id = String(b.client_id || "").trim();
        if (b.client_secret !== undefined && b.client_secret !== "") cfg.client_secret = String(b.client_secret).trim();
        if (b.calendar_id !== undefined) cfg.calendar_id = String(b.calendar_id || "primary").trim();
        if (b.disconnect) { delete cfg.refresh_token; delete cfg.connected_at; }
        await tdGCfgPut(env, k, cfg);
        return new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS });
      }
      const cfg = await tdGCfg(env, k);
      return new Response(JSON.stringify({
        ok: true, hasClient: !!(cfg.client_id && cfg.client_secret),
        connected: !!cfg.refresh_token, clientId: cfg.client_id || "",
        calendarId: cfg.calendar_id || "primary",
        redirectUri: url.origin + "/api/todo/oauth/callback",
      }), { headers: JSON_HEADERS });
    }

    if (p === "oauth/start") {
      const cfg = await tdGCfg(env, k);
      if (!cfg.client_id) return tdHtml("설정 필요", "앱 설정에서 클라이언트 ID와 시크릿을 먼저 저장하세요.", false);
      return tdOAuthStart(url, k, cfg);
    }

    if (p === "gsync" && req.method === "POST") return await tdGSync(req, url, env, k);

    if (p === "gcals") {
      const { token } = await tdGToken(env, k);
      const r = await fetch("https://www.googleapis.com/calendar/v3/users/me/calendarList", {
        headers: { authorization: "Bearer " + token },
      });
      const j = await r.json();
      const list = (j.items || []).filter(c => c.accessRole === "owner" || c.accessRole === "writer")
        .map(c => ({ id: c.id, summary: c.summary }));
      return new Response(JSON.stringify({ ok: true, calendars: list }), { headers: JSON_HEADERS });
    }

    if (p === "ics") {
      const st = await tdLoad(env, k);
      return new Response(tdBuildIcs(st), {
        headers: {
          "content-type": "text/calendar; charset=utf-8",
          "cache-control": "public, max-age=300",
          "content-disposition": 'inline; filename="my-day.ics"',
        },
      });
    }

    if (p === "gcal") {
      const st = await tdLoad(env, k);
      const urls = ((st.settings && st.settings.icalUrls) || []).filter(u => /^https:\/\//.test(u)).slice(0, 5);
      if (!urls.length) return new Response(JSON.stringify({ ok: true, events: [], note: "등록된 캘린더 주소가 없습니다" }), { headers: JSON_HEADERS });

      const kst = new Date(Date.now() + 9 * 3600e3);
      const y = kst.getUTCFullYear(), m = kst.getUTCMonth(), d = kst.getUTCDate();
      const fromStr = new Date(Date.UTC(y, m, d - 14)).toISOString().slice(0, 10);
      const toStr = new Date(Date.UTC(y, m, d + 90)).toISOString().slice(0, 10);

      const cacheKey = "todo:gcal:" + k;
      if (url.searchParams.get("refresh") !== "1") {
        const hit = await env.GAUGE_KV.get(cacheKey);
        if (hit) {
          const j = JSON.parse(hit);
          if (Date.now() - (j.at || 0) < 600000 && j.from === fromStr) return new Response(hit, { headers: JSON_HEADERS });
        }
      }

      const all = [];
      const errs = [];
      for (let i = 0; i < urls.length; i++) {
        try {
          const r = await fetch(urls[i], { headers: { "user-agent": "Mozilla/5.0" }, cf: { cacheTtl: 300 } });
          if (!r.ok) { errs.push("캘린더" + (i + 1) + ": HTTP " + r.status); continue; }
          const txt = await r.text();
          if (!/BEGIN:VCALENDAR/.test(txt)) { errs.push("캘린더" + (i + 1) + ": iCal 형식이 아닙니다"); continue; }
          const nm = (txt.match(/X-WR-CALNAME:(.+)/) || [])[1];
          const evs = tdParseIcs(txt, fromStr, toStr, (nm || ("캘린더" + (i + 1))).trim());
          for (const e of evs) e.srcIdx = i;
          all.push(...evs);
        } catch (e) { errs.push("캘린더" + (i + 1) + ": " + e.message); }
      }
      all.sort((a, b) => (a.date === b.date ? (a.min || 0) - (b.min || 0) : a.date < b.date ? -1 : 1));
      const payload = JSON.stringify({ ok: true, at: Date.now(), from: fromStr, to: toStr, events: all, errors: errs });
      ctx.waitUntil(env.GAUGE_KV.put(cacheKey, payload, { expirationTtl: 3600 }));
      return new Response(payload, { headers: JSON_HEADERS });
    }

    return new Response(JSON.stringify({ ok: false, error: "unknown endpoint" }), { status: 404, headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: e.message }), { status: 500, headers: JSON_HEADERS });
  }
}

/* ═══════════════════ 보유종목 볼린저 일일 판정 (/api/bbstock/*) ═══════════════════
   bb-stock.html·엑셀 시뮬레이터와 같은 규칙으로 보유종목 전체를 매 거래일 판정하고
   어제와 판정이 바뀐 종목만 텔레그램(@Tistock_bot)으로 보낸다.
   - 보유 목록: PC의 bb_sync_holdings.py 가 portfolio-manager 보유 파일을 읽어 POST /api/bbstock/sync
     (Bearer 토큰, 해시는 RISK_DB meta 'bbstock_token_hash') → D1 bbstock_state("bbstock-holdings")
   - 크론: 금요일 UTC 8시대 7분 간격(17:00~17:56 KST, 9회) — 주봉(완성된 주) 판정, 주 1회 알림 — 1회당 BBS.CHUNK(40) 종목씩 — 최대 360종목 이어서 판정,
     마지막 묶음에서 어제 결과와 비교 → 변경분 알림 → D1 bbstock_state("bbstock-result")
   - 결과 조회는 사이트 소유자 로그인만 허용(보유 수량·평단 포함) */
const BBS = { N: 20, K: 2, M: 60, LAG: 5, SQLB: 125, SQTH: 0.10, ATRN: 22, CHM: 3, RSIN: 14, SRAT: 1 / 3,
  CHUNK: 40, BARS: 220, TF: "week", STOP: 0.10, BUDGET_MULT: 1 / 0.6, METHOD: [.3, .3, .4, 0], MAX_LINES: 30 };
// 봉 주기별 파라미터 — 주봉: 20주 밴드 · 40주선(≈200일선) 추세 · 20주선 4주 전 비교 · 스퀴즈 52주 · ATR 14주
const BBS_TF = {
  day:  { M: 60, LAG: 5, SQLB: 125, ATRN: 22, BARS: 220, MIN: 122, label: "일봉" },
  week: { M: 40, LAG: 4, SQLB: 52,  ATRN: 14, BARS: 200, MIN: 60,  label: "주봉" } };
const BBS_ZONES = [
  { lo: -99, name: "하단 이탈", act: ["추가매수", "추가매수", "전액매도"] },
  { lo: 0.0, name: "하단권", act: ["추가매수", "추가매수", "홀딩"] },
  { lo: 0.2, name: "중하단", act: ["추가매수", "추가매수", "홀딩"] },
  { lo: 0.4, name: "중심선", act: ["추가매수", "홀딩", "홀딩"] },
  { lo: 0.6, name: "중상단", act: ["홀딩", "홀딩", "추가매도"] },
  { lo: 0.8, name: "상단권", act: ["홀딩", "추가매도", "추가매도"] },
  { lo: 1.0, name: "상단 돌파", act: ["홀딩", "추가매도", "추가매도"] }];
const BBS_TR = ["상승추세", "횡보", "하락추세"];
const BBS_ICON = { "추가매수": "🔴", "홀딩": "🟡", "추가매도": "🔵", "전액매도": "⚫" };

function bbsZone(b) { let z = 0; for (let i = 0; i < BBS_ZONES.length; i++) if (b >= BBS_ZONES[i].lo) z = i; return z; }
function bbsSum(a, s, e) { let t = 0; for (let k = s; k <= e; k++) t += a[k]; return t; }

// rows: [{date,open,high,low,close}] 오름차순. h: {qty, avg, budget}. opt: {stop, sq, bull, ch}
function bbsJudge(rows, h, opt, tf = "day") {
  const T = BBS_TF[tf] || BBS_TF.day;
  const { N, K, SQTH, CHM, RSIN } = BBS, { M, LAG, SQLB, ATRN } = T;
  const c = rows.map(r => r.close), hi = rows.map(r => r.high), lo = rows.map(r => r.low), n = c.length;
  if (n < T.MIN) throw new Error(`${T.label} ${n}개 — 최소 ${T.MIN}개 필요(상장 초기)`);
  // 밴드폭·상승/하락폭·TR 시리즈
  const bw = [], gain = [0], loss = [0], tr = [hi[0] - lo[0]];
  for (let i = 0; i < n; i++) {
    if (i >= N - 1) { const m = bbsSum(c, i - N + 1, i) / N; let v = 0; for (let j = i - N + 1; j <= i; j++) v += (c[j] - m) ** 2;
      bw.push(4 * Math.sqrt(v / N) / m * (K / 2)); } else bw.push(null);
    if (i > 0) { gain.push(Math.max(c[i] - c[i - 1], 0)); loss.push(Math.max(c[i - 1] - c[i], 0));
      tr.push(Math.max(hi[i] - lo[i], Math.abs(hi[i] - c[i - 1]), Math.abs(lo[i] - c[i - 1]))); }
  }
  const P = c[n - 1], q = n - 2;
  const ma = (bbsSum(c, q - N + 2, q) + P) / N;
  let ss = P * P; for (let j = q - N + 2; j <= q; j++) ss += c[j] * c[j];
  const sd = Math.sqrt(Math.max(0, ss / N - ma * ma));
  const up = ma + K * sd, dn = ma - K * sd, pb = up === dn ? 0.5 : (P - dn) / (up - dn), bwNow = (up - dn) / ma;
  let cnt = 1; for (let j = q - SQLB + 2; j <= q; j++) if (bw[j] != null && bw[j] <= bwNow) cnt++;
  const bwp = cnt / SQLB;
  const malag = bbsSum(c, q + 1 - LAG - N + 1, q + 1 - LAG) / N;
  const ma60 = (bbsSum(c, q - M + 2, q) + P) / M;
  const t = (P > ma60 && ma > malag) ? 0 : ((P < ma60 && ma < malag) ? 2 : 1);
  const zi = bbsZone(pb);
  const g = bbsSum(gain, q - RSIN + 2, q) + Math.max(P - c[q], 0), L = bbsSum(loss, q - RSIN + 2, q) + Math.max(c[q] - P, 0);
  const rsi = L === 0 ? 100 : 100 - 100 / (1 + g / L);
  const atr = bbsSum(tr, q - ATRN + 1, q) / ATRN;
  const ch = Math.max(P, ...hi.slice(q - ATRN + 1, q + 1)) - CHM * atr;
  const candle = P > rows[n - 1].open ? "양봉" : "음봉";
  const qty = h.qty || 0, avg = h.avg || 0, invested = qty * avg;
  const noBudget = !h.budget && invested === 0;             // 무보유·예산 미지정 = 신규 진입 판정(수량 계산 생략)
  const budget = h.budget || invested * BBS.BUDGET_MULT, remain = noBudget ? Infinity : Math.max(0, budget - invested);
  const stopPx = avg > 0 ? avg * (1 - opt.stop) : null;
  const base = BBS_ZONES[zi].act[t];
  let fin = base, why = `${BBS_TR[t]} · ${BBS_ZONES[zi].name}`;
  // 2026-12-13 매도 3사유 원칙: 손절선 매도 폐지. 매도(추가매도·전액매도·샹들리에)는 수익 구간(현재가 > 평단)에서만 = 이익 실현.
  // stopPx는 '리스크 기준선' 참고 표시용으로만 남긴다.
  const inProfit = qty > 0 && avg > 0 && P > avg;
  if (opt.ch && inProfit && P < ch) { fin = "전액매도"; why = "샹들리에 이탈 — 이익 실현"; }
  else if ((base === "추가매도" || base === "전액매도") && qty > 0 && !inProfit) {
    fin = "홀딩"; why += avg > 0 ? " · 손실 구간 — 손절하지 않음(매도 신호는 참고)" : " · 평단 미상 — 매도 신호는 참고";
  }
  else if (base === "추가매수") {
    if (remain <= 0) { fin = "홀딩"; why += " · 매수 구간이나 예산 소진"; }
    else if (opt.sq && bwp <= SQTH) { fin = "홀딩"; why += " · 스퀴즈(방향 대기)"; }
    else if (opt.bull && candle === "음봉") { fin = "홀딩"; why += " · 매수 구간이나 음봉(양봉 확인 대기)"; }
  } else if ((base === "추가매도" || base === "전액매도") && qty === 0) { fin = "홀딩"; why += " · 보유 없음"; }
  // 실행 수량
  const W = BBS.METHOD; let cum = 0, done = 0;
  W.forEach(w => { cum += w; if (w > 0 && cum * budget <= invested + 1) done++; });
  const nextT = Math.min(4, done + 1);
  let exQ = 0;
  if (fin === "추가매수") exQ = noBudget ? 0 : Math.floor(Math.min(remain, budget * (W[nextT - 1] || 0)) / P);
  else if (fin === "추가매도") exQ = Math.max(1, Math.round(qty * BBS.SRAT));
  else if (fin === "전액매도") exQ = qty;
  const R = v => Math.round(v);
  return { date: rows[n - 1].date, price: P, verdict: fin, base, why, pb: Math.round(pb * 100) / 100, zone: BBS_ZONES[zi].name,
    trend: BBS_TR[t], bwp: Math.round(bwp * 100), rsi: Math.round(rsi * 10) / 10, candle,
    up: R(up), mid: R(ma), dn: R(dn), stop: stopPx ? R(stopPx) : null, chand: R(ch),
    pl: avg > 0 ? Math.round((P / avg - 1) * 1000) / 10 : null, qty, avg: R(avg), nextT, exQ,
    buy1: R(dn + 0.5 * (up - dn)), buy2: R(dn + 0.2 * (up - dn)), buy3: R(dn), sell1: R(dn + 0.8 * (up - dn)), sell2: R(up) };
}

const BBF_TABLE = {"ver":"2026-10-16","levels":{"m25":-0.25,"0":0.0,"20":0.2,"50":0.5,"80":0.8,"100":1.0,"125":1.25},"q":[0.1,0.25,0.5,0.75,0.9],"tf":{"day":{"H":[5,10,15],"n_total":727209,"period":["20170306","20260921"],"stocks":350,"base":{"5":0.4844,"10":0.4896,"15":0.4916},"cells":{"0,0,0,0":{"n":633,"5":{"up":0.522,"q":[-1.271,-0.581,0.089,0.788,1.503],"pf":0.2},"10":{"up":0.484,"q":[-1.397,-0.724,-0.048,0.688,1.566],"pf":0.29},"15":{"up":0.491,"q":[-1.468,-0.791,-0.035,0.781,1.595],"pf":0.4}},"0,0,0,1":{"n":2,"5":{"up":0.528,"q":[-1.271,-0.581,0.089,0.788,1.503],"pf":0.2},"10":{"up":0.485,"q":[-1.397,-0.724,-0.048,0.688,1.566],"pf":0.29},"15":{"up":0.496,"q":[-1.468,-0.791,-0.035,0.781,1.595],"pf":0.4}},"0,0,1,0":{"n":695,"5":{"up":0.588,"q":[-1.096,-0.48,0.201,0.833,1.452],"pf":0.22},"10":{"up":0.549,"q":[-1.016,-0.481,0.128,0.703,1.511],"pf":0.33},"15":{"up":0.533,"q":[-1.122,-0.555,0.103,0.689,1.487],"pf":0.43}},"0,0,1,1":{"n":2,"5":{"up":0.581,"q":[-1.096,-0.48,0.201,0.833,1.452],"pf":0.22},"10":{"up":0.543,"q":[-1.016,-0.481,0.128,0.703,1.511],"pf":0.33},"15":{"up":0.529,"q":[-1.122,-0.555,0.103,0.689,1.487],"pf":0.43}},"0,0,2,0":{"n":16,"5":{"up":0.565,"q":[-1.185,-0.53,0.148,0.805,1.452],"pf":0.22},"10":{"up":0.498,"q":[-1.246,-0.598,0.053,0.688,1.525],"pf":0.32},"15":{"up":0.531,"q":[-1.276,-0.634,0.05,0.707,1.539],"pf":0.42}},"0,0,2,1":{"n":0,"5":{"up":0.56,"q":[-1.185,-0.53,0.148,0.805,1.452],"pf":0.22},"10":{"up":0.507,"q":[-1.246,-0.598,0.053,0.688,1.525],"pf":0.32},"15":{"up":0.524,"q":[-1.276,-0.634,0.05,0.707,1.539],"pf":0.42}},"0,1,0,0":{"n":2138,"5":{"up":0.49,"q":[-1.54,-0.746,0.0,0.745,1.584],"pf":0.19},"10":{"up":0.501,"q":[-1.426,-0.694,0.012,0.757,1.684],"pf":0.33},"15":{"up":0.474,"q":[-1.569,-0.831,-0.063,0.714,1.635],"pf":0.4}},"0,1,0,1":{"n":14,"5":{"up":0.478,"q":[-1.54,-0.746,0.0,0.745,1.584],"pf":0.19},"10":{"up":0.497,"q":[-1.426,-0.694,0.012,0.757,1.684],"pf":0.33},"15":{"up":0.472,"q":[-1.569,-0.831,-0.063,0.714,1.635],"pf":0.4}},"0,1,1,0":{"n":2676,"5":{"up":0.541,"q":[-1.295,-0.559,0.122,0.781,1.463],"pf":0.2},"10":{"up":0.522,"q":[-1.198,-0.609,0.053,0.702,1.378],"pf":0.31},"15":{"up":0.475,"q":[-1.373,-0.692,-0.036,0.606,1.297],"pf":0.38}},"0,1,1,1":{"n":55,"5":{"up":0.512,"q":[-1.295,-0.559,0.122,0.781,1.463],"pf":0.2},"10":{"up":0.498,"q":[-1.198,-0.609,0.053,0.702,1.378],"pf":0.31},"15":{"up":0.475,"q":[-1.373,-0.692,-0.036,0.606,1.297],"pf":0.38}},"0,1,2,0":{"n":203,"5":{"up":0.628,"q":[-1.408,-0.623,0.082,0.769,1.498],"pf":0.2},"10":{"up":0.608,"q":[-1.285,-0.633,0.049,0.72,1.482],"pf":0.32},"15":{"up":0.558,"q":[-1.454,-0.722,-0.034,0.649,1.444],"pf":0.39}},"0,1,2,1":{"n":3,"5":{"up":0.601,"q":[-1.408,-0.623,0.082,0.769,1.498],"pf":0.2},"10":{"up":0.586,"q":[-1.285,-0.633,0.049,0.72,1.482],"pf":0.32},"15":{"up":0.542,"q":[-1.454,-0.722,-0.034,0.649,1.444],"pf":0.39}},"0,2,0,0":{"n":5238,"5":{"up":0.507,"q":[-1.742,-0.852,0.045,0.846,1.692],"pf":0.21},"10":{"up":0.505,"q":[-1.684,-0.81,0.033,0.886,1.793],"pf":0.34},"15":{"up":0.508,"q":[-1.732,-0.867,0.029,0.919,1.893],"pf":0.44}},"0,2,0,1":{"n":152,"5":{"up":0.502,"q":[-1.742,-0.852,0.045,0.846,1.692],"pf":0.21},"10":{"up":0.501,"q":[-1.684,-0.81,0.033,0.886,1.793],"pf":0.34},"15":{"up":0.469,"q":[-1.732,-0.867,0.029,0.919,1.893],"pf":0.44}},"0,2,1,0":{"n":17261,"5":{"up":0.545,"q":[-1.476,-0.648,0.131,0.889,1.675],"pf":0.21},"10":{"up":0.538,"q":[-1.41,-0.622,0.114,0.859,1.631],"pf":0.34},"15":{"up":0.523,"q":[-1.519,-0.691,0.072,0.795,1.569],"pf":0.43}},"0,2,1,1":{"n":2349,"5":{"up":0.537,"q":[-1.476,-0.648,0.131,0.889,1.675],"pf":0.21},"10":{"up":0.522,"q":[-1.41,-0.622,0.114,0.859,1.631],"pf":0.34},"15":{"up":0.522,"q":[-1.519,-0.691,0.072,0.795,1.569],"pf":0.43}},"0,2,2,0":{"n":5656,"5":{"up":0.566,"q":[-1.972,-0.647,0.208,1.009,1.751],"pf":0.22},"10":{"up":0.567,"q":[-1.423,-0.545,0.197,0.908,1.598],"pf":0.35},"15":{"up":0.576,"q":[-1.438,-0.508,0.197,0.903,1.642],"pf":0.47}},"0,2,2,1":{"n":2152,"5":{"up":0.574,"q":[-1.972,-0.647,0.208,1.009,1.751],"pf":0.22},"10":{"up":0.577,"q":[-1.423,-0.545,0.197,0.908,1.598],"pf":0.35},"15":{"up":0.567,"q":[-1.438,-0.508,0.197,0.903,1.642],"pf":0.47}},"1,0,0,0":{"n":2829,"5":{"up":0.511,"q":[-1.264,-0.617,0.032,0.777,1.577],"pf":0.26},"10":{"up":0.484,"q":[-1.39,-0.662,-0.035,0.736,1.527],"pf":0.34},"15":{"up":0.473,"q":[-1.425,-0.737,-0.07,0.766,1.57],"pf":0.4}},"1,0,0,1":{"n":68,"5":{"up":0.473,"q":[-1.264,-0.617,0.032,0.777,1.577],"pf":0.26},"10":{"up":0.477,"q":[-1.39,-0.662,-0.035,0.736,1.527],"pf":0.34},"15":{"up":0.462,"q":[-1.425,-0.737,-0.07,0.766,1.57],"pf":0.4}},"1,0,1,0":{"n":4937,"5":{"up":0.521,"q":[-1.019,-0.474,0.044,0.565,1.198],"pf":0.25},"10":{"up":0.507,"q":[-1.016,-0.53,0.016,0.548,1.181],"pf":0.34},"15":{"up":0.5,"q":[-1.079,-0.571,0.005,0.527,1.18],"pf":0.43}},"1,0,1,1":{"n":194,"5":{"up":0.492,"q":[-1.019,-0.474,0.044,0.565,1.198],"pf":0.25},"10":{"up":0.485,"q":[-1.016,-0.53,0.016,0.548,1.181],"pf":0.34},"15":{"up":0.503,"q":[-1.079,-0.571,0.005,0.527,1.18],"pf":0.43}},"1,0,2,0":{"n":388,"5":{"up":0.494,"q":[-0.912,-0.327,0.0,0.45,0.87],"pf":0.23},"10":{"up":0.475,"q":[-0.84,-0.45,-0.057,0.401,0.859],"pf":0.31},"15":{"up":0.518,"q":[-0.779,-0.387,0.034,0.414,0.875],"pf":0.44}},"1,0,2,1":{"n":14,"5":{"up":0.493,"q":[-0.912,-0.327,0.0,0.45,0.87],"pf":0.23},"10":{"up":0.465,"q":[-0.84,-0.45,-0.057,0.401,0.859],"pf":0.31},"15":{"up":0.516,"q":[-0.779,-0.387,0.034,0.414,0.875],"pf":0.44}},"1,1,0,0":{"n":5868,"5":{"up":0.472,"q":[-1.534,-0.785,-0.056,0.694,1.524],"pf":0.23},"10":{"up":0.483,"q":[-1.496,-0.732,-0.035,0.727,1.632],"pf":0.35},"15":{"up":0.464,"q":[-1.537,-0.82,-0.083,0.716,1.672],"pf":0.42}},"1,1,0,1":{"n":511,"5":{"up":0.476,"q":[-1.534,-0.785,-0.056,0.694,1.524],"pf":0.23},"10":{"up":0.469,"q":[-1.496,-0.732,-0.035,0.727,1.632],"pf":0.35},"15":{"up":0.481,"q":[-1.537,-0.82,-0.083,0.716,1.672],"pf":0.42}},"1,1,1,0":{"n":9275,"5":{"up":0.487,"q":[-1.231,-0.602,0.0,0.606,1.305],"pf":0.24},"10":{"up":0.491,"q":[-1.213,-0.613,0.0,0.606,1.319],"pf":0.34},"15":{"up":0.468,"q":[-1.286,-0.663,-0.062,0.576,1.298],"pf":0.41}},"1,1,1,1":{"n":2116,"5":{"up":0.495,"q":[-1.231,-0.602,0.0,0.606,1.305],"pf":0.24},"10":{"up":0.48,"q":[-1.213,-0.613,0.0,0.606,1.319],"pf":0.34},"15":{"up":0.475,"q":[-1.286,-0.663,-0.062,0.576,1.298],"pf":0.41}},"1,1,2,0":{"n":783,"5":{"up":0.516,"q":[-0.918,-0.413,0.032,0.482,1.009],"pf":0.24},"10":{"up":0.5,"q":[-0.882,-0.432,0.0,0.447,1.064],"pf":0.33},"15":{"up":0.501,"q":[-0.988,-0.437,0.014,0.498,0.963],"pf":0.43}},"1,1,2,1":{"n":224,"5":{"up":0.518,"q":[-0.918,-0.413,0.032,0.482,1.009],"pf":0.24},"10":{"up":0.475,"q":[-0.882,-0.432,0.0,0.447,1.064],"pf":0.33},"15":{"up":0.507,"q":[-0.988,-0.437,0.014,0.498,0.963],"pf":0.43}},"1,2,0,0":{"n":10598,"5":{"up":0.468,"q":[-1.681,-0.81,-0.062,0.73,1.609],"pf":0.24},"10":{"up":0.471,"q":[-1.664,-0.83,-0.061,0.759,1.714],"pf":0.35},"15":{"up":0.485,"q":[-1.689,-0.856,-0.03,0.806,1.739],"pf":0.45}},"1,2,0,1":{"n":2407,"5":{"up":0.467,"q":[-1.681,-0.81,-0.062,0.73,1.609],"pf":0.24},"10":{"up":0.469,"q":[-1.664,-0.83,-0.061,0.759,1.714],"pf":0.35},"15":{"up":0.484,"q":[-1.689,-0.856,-0.03,0.806,1.739],"pf":0.45}},"1,2,1,0":{"n":29975,"5":{"up":0.494,"q":[-1.437,-0.684,0.0,0.667,1.413],"pf":0.26},"10":{"up":0.5,"q":[-1.423,-0.703,0.0,0.709,1.465],"pf":0.36},"15":{"up":0.505,"q":[-1.479,-0.719,0.011,0.717,1.485],"pf":0.47}},"1,2,1,1":{"n":20837,"5":{"up":0.491,"q":[-1.437,-0.684,0.0,0.667,1.413],"pf":0.26},"10":{"up":0.488,"q":[-1.423,-0.703,0.0,0.709,1.465],"pf":0.36},"15":{"up":0.495,"q":[-1.479,-0.719,0.011,0.717,1.485],"pf":0.47}},"1,2,2,0":{"n":9553,"5":{"up":0.514,"q":[-1.416,-0.584,0.076,0.694,1.362],"pf":0.27},"10":{"up":0.513,"q":[-1.416,-0.595,0.044,0.666,1.277],"pf":0.37},"15":{"up":0.518,"q":[-1.34,-0.575,0.064,0.668,1.291],"pf":0.49}},"1,2,2,1":{"n":16534,"5":{"up":0.534,"q":[-1.416,-0.584,0.076,0.694,1.362],"pf":0.27},"10":{"up":0.515,"q":[-1.416,-0.595,0.044,0.666,1.277],"pf":0.37},"15":{"up":0.528,"q":[-1.34,-0.575,0.064,0.668,1.291],"pf":0.49}},"2,0,0,0":{"n":5911,"5":{"up":0.477,"q":[-1.362,-0.683,-0.037,0.731,1.612],"pf":0.32},"10":{"up":0.491,"q":[-1.385,-0.698,-0.018,0.734,1.58],"pf":0.39},"15":{"up":0.474,"q":[-1.395,-0.741,-0.055,0.745,1.624],"pf":0.43}},"2,0,0,1":{"n":930,"5":{"up":0.48,"q":[-1.362,-0.683,-0.037,0.731,1.612],"pf":0.32},"10":{"up":0.467,"q":[-1.385,-0.698,-0.018,0.734,1.58],"pf":0.39},"15":{"up":0.478,"q":[-1.395,-0.741,-0.055,0.745,1.624],"pf":0.43}},"2,0,1,0":{"n":12874,"5":{"up":0.474,"q":[-1.04,-0.532,-0.029,0.498,1.126],"pf":0.29},"10":{"up":0.475,"q":[-1.053,-0.545,-0.041,0.514,1.207],"pf":0.36},"15":{"up":0.475,"q":[-1.08,-0.569,-0.042,0.514,1.223],"pf":0.43}},"2,0,1,1":{"n":2108,"5":{"up":0.473,"q":[-1.04,-0.532,-0.029,0.498,1.126],"pf":0.29},"10":{"up":0.462,"q":[-1.053,-0.545,-0.041,0.514,1.207],"pf":0.36},"15":{"up":0.474,"q":[-1.08,-0.569,-0.042,0.514,1.223],"pf":0.43}},"2,0,2,0":{"n":2098,"5":{"up":0.473,"q":[-0.806,-0.398,-0.033,0.339,0.81],"pf":0.27},"10":{"up":0.464,"q":[-0.858,-0.442,-0.053,0.342,0.838],"pf":0.33},"15":{"up":0.473,"q":[-0.899,-0.442,-0.043,0.354,0.787],"pf":0.4}},"2,0,2,1":{"n":270,"5":{"up":0.453,"q":[-0.806,-0.398,-0.033,0.339,0.81],"pf":0.27},"10":{"up":0.439,"q":[-0.858,-0.442,-0.053,0.342,0.838],"pf":0.33},"15":{"up":0.433,"q":[-0.899,-0.442,-0.043,0.354,0.787],"pf":0.4}},"2,1,0,0":{"n":8146,"5":{"up":0.458,"q":[-1.486,-0.75,-0.074,0.683,1.542],"pf":0.32},"10":{"up":0.469,"q":[-1.517,-0.784,-0.073,0.707,1.632],"pf":0.39},"15":{"up":0.465,"q":[-1.538,-0.797,-0.089,0.736,1.609],"pf":0.44}},"2,1,0,1":{"n":2900,"5":{"up":0.468,"q":[-1.486,-0.75,-0.074,0.683,1.542],"pf":0.32},"10":{"up":0.459,"q":[-1.517,-0.784,-0.073,0.707,1.632],"pf":0.39},"15":{"up":0.466,"q":[-1.538,-0.797,-0.089,0.736,1.609],"pf":0.44}},"2,1,1,0":{"n":11399,"5":{"up":0.484,"q":[-1.19,-0.594,-0.026,0.568,1.248],"pf":0.33},"10":{"up":0.494,"q":[-1.213,-0.612,-0.026,0.593,1.309],"pf":0.39},"15":{"up":0.479,"q":[-1.228,-0.632,-0.045,0.591,1.334],"pf":0.45}},"2,1,1,1":{"n":8205,"5":{"up":0.467,"q":[-1.19,-0.594,-0.026,0.568,1.248],"pf":0.33},"10":{"up":0.468,"q":[-1.213,-0.612,-0.026,0.593,1.309],"pf":0.39},"15":{"up":0.468,"q":[-1.228,-0.632,-0.045,0.591,1.334],"pf":0.45}},"2,1,2,0":{"n":1201,"5":{"up":0.482,"q":[-0.949,-0.451,-0.038,0.434,0.936],"pf":0.32},"10":{"up":0.482,"q":[-1.0,-0.455,-0.029,0.4,0.886],"pf":0.38},"15":{"up":0.45,"q":[-0.94,-0.459,-0.046,0.423,0.929],"pf":0.44}},"2,1,2,1":{"n":1239,"5":{"up":0.447,"q":[-0.949,-0.451,-0.038,0.434,0.936],"pf":0.32},"10":{"up":0.468,"q":[-1.0,-0.455,-0.029,0.4,0.886],"pf":0.38},"15":{"up":0.486,"q":[-0.94,-0.459,-0.046,0.423,0.929],"pf":0.44}},"2,2,0,0":{"n":9729,"5":{"up":0.474,"q":[-1.612,-0.778,-0.059,0.706,1.539],"pf":0.34},"10":{"up":0.474,"q":[-1.608,-0.805,-0.056,0.717,1.612],"pf":0.41},"15":{"up":0.485,"q":[-1.651,-0.804,-0.031,0.76,1.654],"pf":0.47}},"2,2,0,1":{"n":7587,"5":{"up":0.461,"q":[-1.612,-0.778,-0.059,0.706,1.539],"pf":0.34},"10":{"up":0.472,"q":[-1.608,-0.805,-0.056,0.717,1.612],"pf":0.41},"15":{"up":0.481,"q":[-1.651,-0.804,-0.031,0.76,1.654],"pf":0.47}},"2,2,1,0":{"n":17232,"5":{"up":0.486,"q":[-1.346,-0.639,0.0,0.616,1.308],"pf":0.37},"10":{"up":0.495,"q":[-1.373,-0.654,0.0,0.645,1.352],"pf":0.45},"15":{"up":0.505,"q":[-1.367,-0.635,0.016,0.663,1.403],"pf":0.51}},"2,2,1,1":{"n":34260,"5":{"up":0.483,"q":[-1.346,-0.639,0.0,0.616,1.308],"pf":0.37},"10":{"up":0.493,"q":[-1.373,-0.654,0.0,0.645,1.352],"pf":0.45},"15":{"up":0.502,"q":[-1.367,-0.635,0.016,0.663,1.403],"pf":0.51}},"2,2,2,0":{"n":3745,"5":{"up":0.493,"q":[-1.171,-0.512,0.0,0.491,1.031],"pf":0.37},"10":{"up":0.52,"q":[-1.152,-0.501,0.026,0.528,1.051],"pf":0.49},"15":{"up":0.525,"q":[-1.067,-0.454,0.065,0.58,1.109],"pf":0.57}},"2,2,2,1":{"n":21171,"5":{"up":0.488,"q":[-1.171,-0.512,0.0,0.491,1.031],"pf":0.37},"10":{"up":0.506,"q":[-1.152,-0.501,0.026,0.528,1.051],"pf":0.49},"15":{"up":0.531,"q":[-1.067,-0.454,0.065,0.58,1.109],"pf":0.57}},"3,0,0,0":{"n":7164,"5":{"up":0.464,"q":[-1.453,-0.73,-0.053,0.678,1.606],"pf":0.44},"10":{"up":0.472,"q":[-1.424,-0.751,-0.05,0.753,1.632],"pf":0.44},"15":{"up":0.471,"q":[-1.455,-0.785,-0.067,0.768,1.699],"pf":0.46}},"3,0,0,1":{"n":3276,"5":{"up":0.463,"q":[-1.453,-0.73,-0.053,0.678,1.606],"pf":0.44},"10":{"up":0.474,"q":[-1.424,-0.751,-0.05,0.753,1.632],"pf":0.44},"15":{"up":0.471,"q":[-1.455,-0.785,-0.067,0.768,1.699],"pf":0.46}},"3,0,1,0":{"n":21282,"5":{"up":0.462,"q":[-1.12,-0.592,-0.061,0.53,1.231],"pf":0.41},"10":{"up":0.463,"q":[-1.128,-0.593,-0.067,0.546,1.305],"pf":0.4},"15":{"up":0.468,"q":[-1.16,-0.609,-0.06,0.563,1.31],"pf":0.44}},"3,0,1,1":{"n":5842,"5":{"up":0.461,"q":[-1.12,-0.592,-0.061,0.53,1.231],"pf":0.41},"10":{"up":0.449,"q":[-1.128,-0.593,-0.067,0.546,1.305],"pf":0.4},"15":{"up":0.459,"q":[-1.16,-0.609,-0.06,0.563,1.31],"pf":0.44}},"3,0,2,0":{"n":7352,"5":{"up":0.469,"q":[-0.898,-0.483,-0.044,0.444,0.971],"pf":0.4},"10":{"up":0.457,"q":[-0.897,-0.484,-0.059,0.415,1.007],"pf":0.35},"15":{"up":0.445,"q":[-0.937,-0.483,-0.07,0.388,1.02],"pf":0.4}},"3,0,2,1":{"n":769,"5":{"up":0.45,"q":[-0.898,-0.483,-0.044,0.444,0.971],"pf":0.4},"10":{"up":0.437,"q":[-0.897,-0.484,-0.059,0.415,1.007],"pf":0.35},"15":{"up":0.454,"q":[-0.937,-0.483,-0.07,0.388,1.02],"pf":0.4}},"3,1,0,0":{"n":6283,"5":{"up":0.455,"q":[-1.52,-0.768,-0.075,0.693,1.584],"pf":0.46},"10":{"up":0.467,"q":[-1.555,-0.825,-0.078,0.733,1.631],"pf":0.45},"15":{"up":0.471,"q":[-1.589,-0.821,-0.055,0.771,1.631],"pf":0.47}},"3,1,0,1":{"n":5378,"5":{"up":0.465,"q":[-1.52,-0.768,-0.075,0.693,1.584],"pf":0.46},"10":{"up":0.468,"q":[-1.555,-0.825,-0.078,0.733,1.631],"pf":0.45},"15":{"up":0.476,"q":[-1.589,-0.821,-0.055,0.771,1.631],"pf":0.47}},"3,1,1,0":{"n":9452,"5":{"up":0.484,"q":[-1.181,-0.613,-0.047,0.569,1.265],"pf":0.48},"10":{"up":0.494,"q":[-1.229,-0.615,-0.032,0.599,1.313],"pf":0.48},"15":{"up":0.498,"q":[-1.237,-0.625,-0.019,0.634,1.343],"pf":0.48}},"3,1,1,1":{"n":9233,"5":{"up":0.457,"q":[-1.181,-0.613,-0.047,0.569,1.265],"pf":0.48},"10":{"up":0.461,"q":[-1.229,-0.615,-0.032,0.599,1.313],"pf":0.48},"15":{"up":0.477,"q":[-1.237,-0.625,-0.019,0.634,1.343],"pf":0.48}},"3,1,2,0":{"n":964,"5":{"up":0.491,"q":[-0.943,-0.461,-0.022,0.429,0.908],"pf":0.5},"10":{"up":0.488,"q":[-0.924,-0.469,-0.012,0.439,0.92],"pf":0.48},"15":{"up":0.482,"q":[-0.98,-0.488,0.0,0.446,0.93],"pf":0.48}},"3,1,2,1":{"n":977,"5":{"up":0.467,"q":[-0.943,-0.461,-0.022,0.429,0.908],"pf":0.5},"10":{"up":0.487,"q":[-0.924,-0.469,-0.012,0.439,0.92],"pf":0.48},"15":{"up":0.498,"q":[-0.98,-0.488,0.0,0.446,0.93],"pf":0.48}},"3,2,0,0":{"n":4321,"5":{"up":0.492,"q":[-1.437,-0.693,0.0,0.691,1.482],"pf":0.53},"10":{"up":0.489,"q":[-1.515,-0.741,0.0,0.743,1.594],"pf":0.51},"15":{"up":0.489,"q":[-1.549,-0.747,0.0,0.769,1.617],"pf":0.49}},"3,2,0,1":{"n":9151,"5":{"up":0.49,"q":[-1.437,-0.693,0.0,0.691,1.482],"pf":0.53},"10":{"up":0.492,"q":[-1.515,-0.741,0.0,0.743,1.594],"pf":0.51},"15":{"up":0.496,"q":[-1.549,-0.747,0.0,0.769,1.617],"pf":0.49}},"3,2,1,0":{"n":5516,"5":{"up":0.519,"q":[-1.137,-0.536,0.017,0.598,1.243],"pf":0.57},"10":{"up":0.511,"q":[-1.197,-0.556,0.035,0.634,1.299],"pf":0.58},"15":{"up":0.506,"q":[-1.229,-0.56,0.034,0.67,1.362],"pf":0.54}},"3,2,1,1":{"n":20212,"5":{"up":0.496,"q":[-1.137,-0.536,0.017,0.598,1.243],"pf":0.57},"10":{"up":0.511,"q":[-1.197,-0.556,0.035,0.634,1.299],"pf":0.58},"15":{"up":0.511,"q":[-1.229,-0.56,0.034,0.67,1.362],"pf":0.54}},"3,2,2,0":{"n":558,"5":{"up":0.49,"q":[-0.916,-0.425,0.043,0.495,0.942],"pf":0.6},"10":{"up":0.527,"q":[-0.937,-0.383,0.118,0.541,0.946],"pf":0.68},"15":{"up":0.516,"q":[-0.902,-0.373,0.13,0.572,1.006],"pf":0.62}},"3,2,2,1":{"n":5797,"5":{"up":0.522,"q":[-0.916,-0.425,0.043,0.495,0.942],"pf":0.6},"10":{"up":0.563,"q":[-0.937,-0.383,0.118,0.541,0.946],"pf":0.68},"15":{"up":0.578,"q":[-0.902,-0.373,0.13,0.572,1.006],"pf":0.62}},"4,0,0,0":{"n":5297,"5":{"up":0.463,"q":[-1.496,-0.774,-0.074,0.732,1.679],"pf":0.59},"10":{"up":0.476,"q":[-1.472,-0.784,-0.062,0.794,1.746],"pf":0.53},"15":{"up":0.469,"q":[-1.512,-0.825,-0.075,0.803,1.812],"pf":0.47}},"4,0,0,1":{"n":6665,"5":{"up":0.461,"q":[-1.496,-0.774,-0.074,0.732,1.679],"pf":0.59},"10":{"up":0.463,"q":[-1.472,-0.784,-0.062,0.794,1.746],"pf":0.53},"15":{"up":0.464,"q":[-1.512,-0.825,-0.075,0.803,1.812],"pf":0.47}},"4,0,1,0":{"n":31106,"5":{"up":0.486,"q":[-1.22,-0.641,-0.025,0.616,1.395],"pf":0.61},"10":{"up":0.48,"q":[-1.211,-0.64,-0.051,0.646,1.441],"pf":0.51},"15":{"up":0.482,"q":[-1.23,-0.642,-0.045,0.662,1.481],"pf":0.47}},"4,0,1,1":{"n":15883,"5":{"up":0.469,"q":[-1.22,-0.641,-0.025,0.616,1.395],"pf":0.61},"10":{"up":0.46,"q":[-1.211,-0.64,-0.051,0.646,1.441],"pf":0.51},"15":{"up":0.468,"q":[-1.23,-0.642,-0.045,0.662,1.481],"pf":0.47}},"4,0,2,0":{"n":23486,"5":{"up":0.487,"q":[-1.003,-0.514,-0.011,0.515,1.188],"pf":0.62},"10":{"up":0.474,"q":[-0.996,-0.538,-0.044,0.517,1.208],"pf":0.49},"15":{"up":0.47,"q":[-0.997,-0.532,-0.055,0.527,1.242],"pf":0.43}},"4,0,2,1":{"n":4052,"5":{"up":0.459,"q":[-1.003,-0.514,-0.011,0.515,1.188],"pf":0.62},"10":{"up":0.448,"q":[-0.996,-0.538,-0.044,0.517,1.208],"pf":0.49},"15":{"up":0.441,"q":[-0.997,-0.532,-0.055,0.527,1.242],"pf":0.43}},"4,1,0,0":{"n":3320,"5":{"up":0.472,"q":[-1.539,-0.784,-0.048,0.737,1.653],"pf":0.62},"10":{"up":0.472,"q":[-1.531,-0.787,-0.055,0.77,1.631],"pf":0.55},"15":{"up":0.48,"q":[-1.541,-0.783,-0.03,0.795,1.639],"pf":0.51}},"4,1,0,1":{"n":6914,"5":{"up":0.473,"q":[-1.539,-0.784,-0.048,0.737,1.653],"pf":0.62},"10":{"up":0.48,"q":[-1.531,-0.787,-0.055,0.77,1.631],"pf":0.55},"15":{"up":0.488,"q":[-1.541,-0.783,-0.03,0.795,1.639],"pf":0.51}},"4,1,1,0":{"n":7914,"5":{"up":0.508,"q":[-1.163,-0.589,0.0,0.592,1.307],"pf":0.65},"10":{"up":0.507,"q":[-1.172,-0.602,0.0,0.649,1.368],"pf":0.58},"15":{"up":0.512,"q":[-1.208,-0.59,0.017,0.674,1.406],"pf":0.52}},"4,1,1,1":{"n":10115,"5":{"up":0.474,"q":[-1.163,-0.589,0.0,0.592,1.307],"pf":0.65},"10":{"up":0.485,"q":[-1.172,-0.602,0.0,0.649,1.368],"pf":0.58},"15":{"up":0.497,"q":[-1.208,-0.59,0.017,0.674,1.406],"pf":0.52}},"4,1,2,0":{"n":1319,"5":{"up":0.561,"q":[-0.866,-0.375,0.062,0.479,0.961],"pf":0.68},"10":{"up":0.578,"q":[-0.897,-0.362,0.095,0.541,1.021],"pf":0.64},"15":{"up":0.601,"q":[-0.859,-0.315,0.114,0.531,1.048],"pf":0.56}},"4,1,2,1":{"n":844,"5":{"up":0.489,"q":[-0.866,-0.375,0.062,0.479,0.961],"pf":0.68},"10":{"up":0.515,"q":[-0.897,-0.362,0.095,0.541,1.021],"pf":0.64},"15":{"up":0.537,"q":[-0.859,-0.315,0.114,0.531,1.048],"pf":0.56}},"4,2,0,0":{"n":1165,"5":{"up":0.482,"q":[-1.365,-0.689,0.0,0.656,1.431],"pf":0.66},"10":{"up":0.477,"q":[-1.484,-0.701,0.0,0.744,1.501],"pf":0.58},"15":{"up":0.468,"q":[-1.517,-0.722,-0.029,0.75,1.551],"pf":0.52}},"4,2,0,1":{"n":7431,"5":{"up":0.481,"q":[-1.365,-0.689,0.0,0.656,1.431],"pf":0.66},"10":{"up":0.491,"q":[-1.484,-0.701,0.0,0.744,1.501],"pf":0.58},"15":{"up":0.487,"q":[-1.517,-0.722,-0.029,0.75,1.551],"pf":0.52}},"4,2,1,0":{"n":1727,"5":{"up":0.498,"q":[-1.051,-0.514,0.0,0.561,1.157],"pf":0.7},"10":{"up":0.5,"q":[-1.088,-0.528,0.025,0.597,1.221],"pf":0.63},"15":{"up":0.506,"q":[-1.134,-0.545,0.037,0.632,1.274],"pf":0.56}},"4,2,1,1":{"n":10460,"5":{"up":0.497,"q":[-1.051,-0.514,0.0,0.561,1.157],"pf":0.7},"10":{"up":0.507,"q":[-1.088,-0.528,0.025,0.597,1.221],"pf":0.63},"15":{"up":0.513,"q":[-1.134,-0.545,0.037,0.632,1.274],"pf":0.56}},"4,2,2,0":{"n":208,"5":{"up":0.625,"q":[-0.751,-0.228,0.098,0.423,0.833],"pf":0.74},"10":{"up":0.657,"q":[-0.697,-0.184,0.135,0.496,0.887],"pf":0.71},"15":{"up":0.697,"q":[-0.704,-0.188,0.217,0.578,0.905],"pf":0.69}},"4,2,2,1":{"n":1546,"5":{"up":0.565,"q":[-0.751,-0.228,0.098,0.423,0.833],"pf":0.74},"10":{"up":0.604,"q":[-0.697,-0.184,0.135,0.496,0.887],"pf":0.71},"15":{"up":0.638,"q":[-0.704,-0.188,0.217,0.578,0.905],"pf":0.69}},"5,0,0,0":{"n":1469,"5":{"up":0.459,"q":[-1.582,-0.836,-0.089,0.734,1.715],"pf":0.71},"10":{"up":0.463,"q":[-1.643,-0.855,-0.065,0.822,1.842],"pf":0.6},"15":{"up":0.447,"q":[-1.623,-0.882,-0.07,0.853,1.868],"pf":0.5}},"5,0,0,1":{"n":6838,"5":{"up":0.456,"q":[-1.582,-0.836,-0.089,0.734,1.715],"pf":0.71},"10":{"up":0.477,"q":[-1.643,-0.855,-0.065,0.822,1.842],"pf":0.6},"15":{"up":0.481,"q":[-1.623,-0.882,-0.07,0.853,1.868],"pf":0.5}},"5,0,1,0":{"n":16694,"5":{"up":0.464,"q":[-1.334,-0.68,-0.061,0.638,1.463],"pf":0.73},"10":{"up":0.487,"q":[-1.312,-0.701,-0.03,0.689,1.523],"pf":0.62},"15":{"up":0.482,"q":[-1.309,-0.687,-0.04,0.703,1.55],"pf":0.51}},"5,0,1,1":{"n":24162,"5":{"up":0.466,"q":[-1.334,-0.68,-0.061,0.638,1.463],"pf":0.73},"10":{"up":0.479,"q":[-1.312,-0.701,-0.03,0.689,1.523],"pf":0.62},"15":{"up":0.478,"q":[-1.309,-0.687,-0.04,0.703,1.55],"pf":0.51}},"5,0,2,0":{"n":22249,"5":{"up":0.477,"q":[-1.127,-0.586,-0.034,0.589,1.356],"pf":0.73},"10":{"up":0.491,"q":[-1.126,-0.598,-0.009,0.637,1.41],"pf":0.63},"15":{"up":0.486,"q":[-1.097,-0.586,-0.028,0.657,1.428],"pf":0.52}},"5,0,2,1":{"n":10726,"5":{"up":0.469,"q":[-1.127,-0.586,-0.034,0.589,1.356],"pf":0.73},"10":{"up":0.485,"q":[-1.126,-0.598,-0.009,0.637,1.41],"pf":0.63},"15":{"up":0.477,"q":[-1.097,-0.586,-0.028,0.657,1.428],"pf":0.52}},"5,1,0,0":{"n":612,"5":{"up":0.469,"q":[-1.528,-0.795,-0.05,0.753,1.682],"pf":0.72},"10":{"up":0.482,"q":[-1.547,-0.817,0.0,0.786,1.686],"pf":0.62},"15":{"up":0.456,"q":[-1.601,-0.833,-0.047,0.835,1.783],"pf":0.52}},"5,1,0,1":{"n":4969,"5":{"up":0.473,"q":[-1.528,-0.795,-0.05,0.753,1.682],"pf":0.72},"10":{"up":0.493,"q":[-1.547,-0.817,0.0,0.786,1.686],"pf":0.62},"15":{"up":0.484,"q":[-1.601,-0.833,-0.047,0.835,1.783],"pf":0.52}},"5,1,1,0":{"n":2133,"5":{"up":0.487,"q":[-1.207,-0.593,0.0,0.612,1.317],"pf":0.75},"10":{"up":0.501,"q":[-1.188,-0.586,0.018,0.664,1.362],"pf":0.65},"15":{"up":0.484,"q":[-1.188,-0.577,0.029,0.663,1.385],"pf":0.55}},"5,1,1,1":{"n":8044,"5":{"up":0.485,"q":[-1.207,-0.593,0.0,0.612,1.317],"pf":0.75},"10":{"up":0.504,"q":[-1.188,-0.586,0.018,0.664,1.362],"pf":0.65},"15":{"up":0.514,"q":[-1.188,-0.577,0.029,0.663,1.385],"pf":0.55}},"5,1,2,0":{"n":419,"5":{"up":0.502,"q":[-0.849,-0.394,0.0,0.473,1.051],"pf":0.75},"10":{"up":0.553,"q":[-0.898,-0.307,0.095,0.525,1.029],"pf":0.69},"15":{"up":0.534,"q":[-0.828,-0.341,0.079,0.535,1.103],"pf":0.58}},"5,1,2,1":{"n":743,"5":{"up":0.482,"q":[-0.849,-0.394,0.0,0.473,1.051],"pf":0.75},"10":{"up":0.553,"q":[-0.898,-0.307,0.095,0.525,1.029],"pf":0.69},"15":{"up":0.555,"q":[-0.828,-0.341,0.079,0.535,1.103],"pf":0.58}},"5,2,0,0":{"n":91,"5":{"up":0.5,"q":[-1.364,-0.705,0.0,0.642,1.434],"pf":0.75},"10":{"up":0.51,"q":[-1.456,-0.728,0.0,0.695,1.5],"pf":0.63},"15":{"up":0.494,"q":[-1.526,-0.809,-0.039,0.724,1.448],"pf":0.52}},"5,2,0,1":{"n":3457,"5":{"up":0.48,"q":[-1.364,-0.705,0.0,0.642,1.434],"pf":0.75},"10":{"up":0.483,"q":[-1.456,-0.728,0.0,0.695,1.5],"pf":0.63},"15":{"up":0.481,"q":[-1.526,-0.809,-0.039,0.724,1.448],"pf":0.52}},"5,2,1,0":{"n":146,"5":{"up":0.526,"q":[-1.08,-0.517,0.0,0.558,1.188],"pf":0.77},"10":{"up":0.529,"q":[-1.1,-0.48,0.064,0.647,1.219],"pf":0.68},"15":{"up":0.523,"q":[-1.116,-0.522,0.075,0.653,1.298],"pf":0.58}},"5,2,1,1":{"n":3938,"5":{"up":0.497,"q":[-1.08,-0.517,0.0,0.558,1.188],"pf":0.77},"10":{"up":0.525,"q":[-1.1,-0.48,0.064,0.647,1.219],"pf":0.68},"15":{"up":0.536,"q":[-1.116,-0.522,0.075,0.653,1.298],"pf":0.58}},"5,2,2,0":{"n":39,"5":{"up":0.589,"q":[-0.417,-0.129,0.094,0.388,0.803],"pf":0.79},"10":{"up":0.643,"q":[-0.376,-0.104,0.158,0.475,0.868],"pf":0.74},"15":{"up":0.703,"q":[-0.268,-0.013,0.249,0.548,0.88],"pf":0.73}},"5,2,2,1":{"n":628,"5":{"up":0.565,"q":[-0.417,-0.129,0.094,0.388,0.803],"pf":0.79},"10":{"up":0.643,"q":[-0.376,-0.104,0.158,0.475,0.868],"pf":0.74},"15":{"up":0.719,"q":[-0.268,-0.013,0.249,0.548,0.88],"pf":0.73}},"6,0,0,0":{"n":125,"5":{"up":0.465,"q":[-1.657,-0.855,-0.108,0.779,1.757],"pf":0.78},"10":{"up":0.47,"q":[-1.606,-0.887,-0.097,0.806,1.766],"pf":0.64},"15":{"up":0.479,"q":[-1.669,-0.946,-0.085,0.819,1.878],"pf":0.54}},"6,0,0,1":{"n":3978,"5":{"up":0.455,"q":[-1.657,-0.855,-0.108,0.779,1.757],"pf":0.78},"10":{"up":0.462,"q":[-1.606,-0.887,-0.097,0.806,1.766],"pf":0.64},"15":{"up":0.467,"q":[-1.669,-0.946,-0.085,0.819,1.878],"pf":0.54}},"6,0,1,0":{"n":2416,"5":{"up":0.453,"q":[-1.407,-0.731,-0.072,0.665,1.579],"pf":0.8},"10":{"up":0.488,"q":[-1.369,-0.725,-0.047,0.706,1.598],"pf":0.67},"15":{"up":0.472,"q":[-1.354,-0.735,-0.053,0.717,1.607],"pf":0.56}},"6,0,1,1":{"n":19840,"5":{"up":0.466,"q":[-1.407,-0.731,-0.072,0.665,1.579],"pf":0.8},"10":{"up":0.476,"q":[-1.369,-0.725,-0.047,0.706,1.598],"pf":0.67},"15":{"up":0.477,"q":[-1.354,-0.735,-0.053,0.717,1.607],"pf":0.56}},"6,0,2,0":{"n":4256,"5":{"up":0.479,"q":[-1.232,-0.647,-0.03,0.662,1.513],"pf":0.81},"10":{"up":0.487,"q":[-1.187,-0.61,-0.015,0.671,1.504],"pf":0.68},"15":{"up":0.499,"q":[-1.157,-0.627,-0.022,0.7,1.496],"pf":0.57}},"6,0,2,1":{"n":10595,"5":{"up":0.483,"q":[-1.232,-0.647,-0.03,0.662,1.513],"pf":0.81},"10":{"up":0.49,"q":[-1.187,-0.61,-0.015,0.671,1.504],"pf":0.68},"15":{"up":0.484,"q":[-1.157,-0.627,-0.022,0.7,1.496],"pf":0.57}},"6,1,0,0":{"n":29,"5":{"up":0.446,"q":[-1.573,-0.876,-0.099,0.694,1.564],"pf":0.78},"10":{"up":0.474,"q":[-1.574,-0.854,-0.044,0.738,1.626],"pf":0.65},"15":{"up":0.482,"q":[-1.628,-0.868,-0.035,0.797,1.776],"pf":0.55}},"6,1,0,1":{"n":2306,"5":{"up":0.456,"q":[-1.573,-0.876,-0.099,0.694,1.564],"pf":0.78},"10":{"up":0.482,"q":[-1.574,-0.854,-0.044,0.738,1.626],"pf":0.65},"15":{"up":0.481,"q":[-1.628,-0.868,-0.035,0.797,1.776],"pf":0.55}},"6,1,1,0":{"n":111,"5":{"up":0.482,"q":[-1.303,-0.659,0.0,0.678,1.509],"pf":0.81},"10":{"up":0.492,"q":[-1.228,-0.618,0.003,0.687,1.525],"pf":0.68},"15":{"up":0.484,"q":[-1.24,-0.645,0.0,0.703,1.587],"pf":0.58}},"6,1,1,1":{"n":3719,"5":{"up":0.485,"q":[-1.303,-0.659,0.0,0.678,1.509],"pf":0.81},"10":{"up":0.501,"q":[-1.228,-0.618,0.003,0.687,1.525],"pf":0.68},"15":{"up":0.498,"q":[-1.24,-0.645,0.0,0.703,1.587],"pf":0.58}},"6,1,2,0":{"n":5,"5":{"up":0.456,"q":[-1.075,-0.567,-0.044,0.553,1.338],"pf":0.82},"10":{"up":0.487,"q":[-0.983,-0.48,0.0,0.532,1.098],"pf":0.7},"15":{"up":0.488,"q":[-0.932,-0.43,0.011,0.552,1.109],"pf":0.59}},"6,1,2,1":{"n":389,"5":{"up":0.461,"q":[-1.075,-0.567,-0.044,0.553,1.338],"pf":0.82},"10":{"up":0.489,"q":[-0.983,-0.48,0.0,0.532,1.098],"pf":0.7},"15":{"up":0.508,"q":[-0.932,-0.43,0.011,0.552,1.109],"pf":0.59}},"6,2,0,0":{"n":1,"5":{"up":0.491,"q":[-1.406,-0.671,0.0,0.741,1.673],"pf":0.81},"10":{"up":0.499,"q":[-1.486,-0.722,0.0,0.771,1.697],"pf":0.66},"15":{"up":0.488,"q":[-1.567,-0.757,-0.014,0.791,1.589],"pf":0.54}},"6,2,0,1":{"n":843,"5":{"up":0.498,"q":[-1.406,-0.671,0.0,0.741,1.673],"pf":0.81},"10":{"up":0.498,"q":[-1.486,-0.722,0.0,0.771,1.697],"pf":0.66},"15":{"up":0.485,"q":[-1.567,-0.757,-0.014,0.791,1.589],"pf":0.54}},"6,2,1,0":{"n":2,"5":{"up":0.458,"q":[-1.221,-0.651,-0.065,0.537,1.208],"pf":0.8},"10":{"up":0.479,"q":[-1.136,-0.633,-0.019,0.549,1.141],"pf":0.67},"15":{"up":0.48,"q":[-1.159,-0.582,-0.013,0.507,1.097],"pf":0.56}},"6,2,1,1":{"n":841,"5":{"up":0.462,"q":[-1.221,-0.651,-0.065,0.537,1.208],"pf":0.8},"10":{"up":0.484,"q":[-1.136,-0.633,-0.019,0.549,1.141],"pf":0.67},"15":{"up":0.486,"q":[-1.159,-0.582,-0.013,0.507,1.097],"pf":0.56}},"6,2,2,0":{"n":0,"5":{"up":0.428,"q":[-1.279,-0.645,-0.047,0.616,1.406],"pf":0.8},"10":{"up":0.466,"q":[-1.291,-0.665,-0.011,0.632,1.319],"pf":0.67},"15":{"up":0.48,"q":[-1.366,-0.672,-0.015,0.599,1.293],"pf":0.55}},"6,2,2,1":{"n":56,"5":{"up":0.393,"q":[-1.279,-0.645,-0.047,0.616,1.406],"pf":0.8},"10":{"up":0.45,"q":[-1.291,-0.665,-0.011,0.632,1.319],"pf":0.67},"15":{"up":0.477,"q":[-1.366,-0.672,-0.015,0.599,1.293],"pf":0.55}}},"regime":{"m_top":{"5":{"n":69791,"up":0.48,"w":0.88},"10":{"n":69791,"up":0.477,"w":0.89},"15":{"n":69791,"up":0.474,"w":0.91}},"neutral":{"5":{"n":259227,"up":0.481,"w":0.94},"10":{"n":259227,"up":0.486,"w":0.95},"15":{"n":259227,"up":0.491,"w":0.95}},"revert":{"5":{"n":50538,"up":0.492,"w":1.06},"10":{"n":50538,"up":0.507,"w":1.02},"15":{"n":50538,"up":0.504,"w":1.03}},"squeeze":{"5":{"n":84580,"up":0.471,"w":1.21},"10":{"n":84580,"up":0.48,"w":1.23},"15":{"n":84580,"up":0.478,"w":1.24}},"w_bottom":{"5":{"n":62507,"up":0.482,"w":0.89},"10":{"n":62507,"up":0.498,"w":0.91},"15":{"n":62507,"up":0.507,"w":0.91}},"walk_down":{"5":{"n":100074,"up":0.513,"w":1.08},"10":{"n":100074,"up":0.506,"w":1.06},"15":{"n":100074,"up":0.511,"w":1.05}},"walk_up":{"5":{"n":100492,"up":0.476,"w":1.01},"10":{"n":100492,"up":0.486,"w":1.01},"15":{"n":100492,"up":0.481,"w":1.0}}},"dir_ok":{"0,0":0.053,"0,1":0.035,"0,2":0.044},"dist":{"edges":[0.0,0.1,0.2,0.3,0.4,0.5,0.6,0.7,0.8,0.9,1.0,1.1,1.2,1.3,1.4,1.5,1.6,1.7,1.8,1.9,2.0,2.1,2.2,2.3,2.4,2.5,2.6,2.7,2.8,2.9,3.5,4,5,99],"5":{"0,0":[0.92,0.868,0.792,0.711,0.634,0.553,0.484,0.422,0.368,0.313,0.276,0.233,0.197,0.17,0.147,0.128,0.109,0.094,0.082,0.07,0.062,0.053,0.046,0.042,0.034,0.031,0.026,0.025,0.021,0.014,0.009,0.006,0.006],"0,1":[0.909,0.852,0.772,0.7,0.62,0.541,0.473,0.415,0.362,0.316,0.271,0.234,0.2,0.175,0.154,0.128,0.112,0.099,0.087,0.077,0.062,0.058,0.052,0.038,0.037,0.032,0.027,0.025,0.024,0.016,0.009,0.004,0.001],"0,2":[0.897,0.83,0.753,0.673,0.597,0.53,0.464,0.408,0.358,0.305,0.27,0.24,0.207,0.186,0.155,0.137,0.119,0.106,0.097,0.087,0.074,0.069,0.062,0.049,0.043,0.043,0.042,0.04,0.036,0.028,0.022,0.017,0.017],"1,0":[0.916,0.849,0.762,0.68,0.606,0.538,0.475,0.418,0.368,0.322,0.287,0.254,0.22,0.196,0.17,0.156,0.135,0.12,0.108,0.098,0.091,0.077,0.072,0.061,0.061,0.05,0.046,0.046,0.046,0.037,0.026,0.026,0.01],"1,1":[0.913,0.846,0.763,0.685,0.615,0.539,0.481,0.424,0.377,0.332,0.299,0.258,0.228,0.206,0.178,0.162,0.142,0.125,0.115,0.098,0.09,0.076,0.076,0.07,0.058,0.052,0.048,0.048,0.043,0.029,0.021,0.018,0.003],"1,2":[0.917,0.853,0.78,0.701,0.626,0.555,0.496,0.438,0.387,0.336,0.298,0.262,0.228,0.202,0.177,0.155,0.138,0.123,0.109,0.098,0.089,0.075,0.067,0.063,0.058,0.051,0.044,0.038,0.038,0.029,0.019,0.012,0.006]},"10":{"0,0":[0.937,0.874,0.797,0.713,0.634,0.564,0.489,0.432,0.371,0.321,0.28,0.241,0.207,0.178,0.151,0.133,0.113,0.094,0.082,0.072,0.059,0.051,0.042,0.037,0.035,0.029,0.024,0.024,0.021,0.015,0.011,0.01,0.01],"0,1":[0.927,0.859,0.785,0.697,0.616,0.551,0.484,0.427,0.372,0.33,0.285,0.252,0.216,0.191,0.165,0.146,0.122,0.105,0.09,0.081,0.07,0.066,0.056,0.046,0.046,0.032,0.029,0.026,0.026,0.015,0.01,0.003,0.003],"0,2":[0.914,0.842,0.76,0.678,0.603,0.536,0.472,0.418,0.371,0.329,0.287,0.252,0.223,0.201,0.173,0.158,0.135,0.116,0.109,0.101,0.089,0.08,0.08,0.07,0.064,0.058,0.045,0.045,0.045,0.031,0.022,0.014,0.014],"1,0":[0.932,0.854,0.767,0.688,0.616,0.547,0.483,0.429,0.381,0.336,0.297,0.266,0.235,0.213,0.194,0.17,0.152,0.142,0.122,0.119,0.103,0.095,0.095,0.088,0.075,0.075,0.075,0.074,0.071,0.048,0.027,0.017,0.011],"1,1":[0.931,0.857,0.777,0.697,0.624,0.562,0.495,0.449,0.396,0.351,0.313,0.281,0.245,0.22,0.196,0.174,0.159,0.14,0.122,0.11,0.104,0.084,0.084,0.079,0.067,0.059,0.059,0.059,0.051,0.044,0.024,0.02,0.01],"1,2":[0.934,0.868,0.79,0.711,0.641,0.572,0.506,0.447,0.399,0.352,0.308,0.275,0.24,0.213,0.19,0.165,0.15,0.136,0.118,0.105,0.097,0.089,0.078,0.068,0.065,0.058,0.053,0.048,0.048,0.036,0.024,0.017,0.011]},"15":{"0,0":[0.944,0.877,0.799,0.717,0.641,0.564,0.499,0.432,0.381,0.33,0.284,0.241,0.212,0.181,0.151,0.132,0.109,0.093,0.078,0.069,0.06,0.049,0.045,0.037,0.03,0.028,0.026,0.024,0.022,0.018,0.014,0.013,0.013],"0,1":[0.933,0.868,0.783,0.698,0.628,0.557,0.49,0.435,0.379,0.334,0.295,0.259,0.224,0.198,0.174,0.143,0.134,0.111,0.098,0.076,0.076,0.068,0.067,0.051,0.037,0.027,0.026,0.026,0.022,0.013,0.007,0.007,0.007],"0,2":[0.923,0.846,0.762,0.685,0.609,0.539,0.484,0.43,0.38,0.334,0.298,0.263,0.236,0.203,0.18,0.161,0.141,0.127,0.119,0.1,0.087,0.076,0.076,0.067,0.049,0.049,0.038,0.038,0.027,0.021,0.017,0.017,0.017],"1,0":[0.939,0.855,0.772,0.695,0.62,0.553,0.489,0.435,0.389,0.345,0.308,0.281,0.248,0.224,0.198,0.18,0.17,0.151,0.144,0.137,0.137,0.121,0.107,0.103,0.07,0.07,0.063,0.063,0.056,0.049,0.029,0.024,0.013],"1,1":[0.937,0.862,0.784,0.7,0.636,0.568,0.507,0.451,0.405,0.363,0.317,0.285,0.254,0.224,0.201,0.177,0.163,0.137,0.132,0.12,0.103,0.103,0.103,0.094,0.077,0.074,0.074,0.069,0.051,0.045,0.032,0.021,0.013],"1,2":[0.942,0.872,0.796,0.721,0.649,0.581,0.517,0.462,0.408,0.361,0.32,0.284,0.249,0.225,0.2,0.178,0.16,0.142,0.126,0.116,0.102,0.093,0.085,0.078,0.072,0.067,0.059,0.055,0.054,0.043,0.029,0.024,0.013]}}},"week":{"H":[1,2,3],"n_total":137182,"period":["20180209","20260923"],"stocks":327,"base":{"1":0.4823,"2":0.4856,"3":0.4864},"cells":{"0,0,0,0":{"n":32,"1":{"up":0.555,"q":[-1.007,-0.531,0.178,0.775,1.317],"pf":0.04},"2":{"up":0.551,"q":[-0.956,-0.363,0.224,0.594,1.139],"pf":0.09},"3":{"up":0.57,"q":[-1.657,-0.742,0.294,0.697,1.163],"pf":0.15}},"0,0,0,1":{"n":1,"1":{"up":0.556,"q":[-1.007,-0.531,0.178,0.775,1.317],"pf":0.04},"2":{"up":0.551,"q":[-0.956,-0.363,0.224,0.594,1.139],"pf":0.09},"3":{"up":0.569,"q":[-1.657,-0.742,0.294,0.697,1.163],"pf":0.15}},"0,0,1,0":{"n":16,"1":{"up":0.561,"q":[-1.007,-0.531,0.178,0.775,1.317],"pf":0.04},"2":{"up":0.538,"q":[-0.956,-0.363,0.224,0.594,1.139],"pf":0.09},"3":{"up":0.569,"q":[-1.657,-0.742,0.294,0.697,1.163],"pf":0.15}},"0,0,1,1":{"n":0,"1":{"up":0.556,"q":[-1.007,-0.531,0.178,0.775,1.317],"pf":0.04},"2":{"up":0.541,"q":[-0.956,-0.363,0.224,0.594,1.139],"pf":0.09},"3":{"up":0.565,"q":[-1.657,-0.742,0.294,0.697,1.163],"pf":0.15}},"0,0,2,0":{"n":0,"1":{"up":0.55,"q":[-1.007,-0.531,0.178,0.775,1.317],"pf":0.04},"2":{"up":0.544,"q":[-0.956,-0.363,0.224,0.594,1.139],"pf":0.09},"3":{"up":0.56,"q":[-1.657,-0.742,0.294,0.697,1.163],"pf":0.15}},"0,0,2,1":{"n":0,"1":{"up":0.55,"q":[-1.007,-0.531,0.178,0.775,1.317],"pf":0.04},"2":{"up":0.544,"q":[-0.956,-0.363,0.224,0.594,1.139],"pf":0.09},"3":{"up":0.56,"q":[-1.657,-0.742,0.294,0.697,1.163],"pf":0.15}},"0,1,0,0":{"n":223,"1":{"up":0.54,"q":[-1.278,-0.535,0.222,0.814,1.383],"pf":0.02},"2":{"up":0.519,"q":[-1.227,-0.591,0.089,0.757,1.412],"pf":0.07},"3":{"up":0.499,"q":[-1.325,-0.632,0.038,0.663,1.314],"pf":0.11}},"0,1,0,1":{"n":1,"1":{"up":0.544,"q":[-1.278,-0.535,0.222,0.814,1.383],"pf":0.02},"2":{"up":0.521,"q":[-1.227,-0.591,0.089,0.757,1.412],"pf":0.07},"3":{"up":0.502,"q":[-1.325,-0.632,0.038,0.663,1.314],"pf":0.11}},"0,1,1,0":{"n":303,"1":{"up":0.592,"q":[-1.224,-0.449,0.228,0.839,1.541],"pf":0.02},"2":{"up":0.538,"q":[-1.205,-0.56,0.093,0.793,1.451],"pf":0.07},"3":{"up":0.516,"q":[-1.29,-0.557,0.05,0.641,1.301],"pf":0.11}},"0,1,1,1":{"n":1,"1":{"up":0.58,"q":[-1.224,-0.449,0.228,0.839,1.541],"pf":0.02},"2":{"up":0.54,"q":[-1.205,-0.56,0.093,0.793,1.451],"pf":0.07},"3":{"up":0.52,"q":[-1.29,-0.557,0.05,0.641,1.301],"pf":0.11}},"0,1,2,0":{"n":21,"1":{"up":0.592,"q":[-1.278,-0.535,0.222,0.814,1.383],"pf":0.02},"2":{"up":0.55,"q":[-1.227,-0.591,0.089,0.757,1.412],"pf":0.07},"3":{"up":0.538,"q":[-1.325,-0.632,0.038,0.663,1.314],"pf":0.11}},"0,1,2,1":{"n":0,"1":{"up":0.579,"q":[-1.278,-0.535,0.222,0.814,1.383],"pf":0.02},"2":{"up":0.543,"q":[-1.227,-0.591,0.089,0.757,1.412],"pf":0.07},"3":{"up":0.529,"q":[-1.325,-0.632,0.038,0.663,1.314],"pf":0.11}},"0,2,0,0":{"n":823,"1":{"up":0.532,"q":[-1.716,-0.714,0.082,0.814,1.481],"pf":0.01},"2":{"up":0.537,"q":[-1.687,-0.828,0.118,0.869,1.508],"pf":0.07},"3":{"up":0.504,"q":[-1.522,-0.71,0.011,0.815,1.518],"pf":0.11}},"0,2,0,1":{"n":29,"1":{"up":0.515,"q":[-1.716,-0.714,0.082,0.814,1.481],"pf":0.01},"2":{"up":0.52,"q":[-1.687,-0.828,0.118,0.869,1.508],"pf":0.07},"3":{"up":0.498,"q":[-1.522,-0.71,0.011,0.815,1.518],"pf":0.11}},"0,2,1,0":{"n":2587,"1":{"up":0.524,"q":[-1.623,-0.672,0.088,0.834,1.59],"pf":0.01},"2":{"up":0.529,"q":[-1.581,-0.683,0.094,0.793,1.509],"pf":0.07},"3":{"up":0.526,"q":[-1.538,-0.592,0.112,0.811,1.469],"pf":0.13}},"0,2,1,1":{"n":409,"1":{"up":0.533,"q":[-1.623,-0.672,0.088,0.834,1.59],"pf":0.01},"2":{"up":0.546,"q":[-1.581,-0.683,0.094,0.793,1.509],"pf":0.07},"3":{"up":0.598,"q":[-1.538,-0.592,0.112,0.811,1.469],"pf":0.13}},"0,2,2,0":{"n":964,"1":{"up":0.573,"q":[-2.255,-0.769,0.244,1.066,1.946],"pf":0.02},"2":{"up":0.568,"q":[-1.663,-0.562,0.247,1.146,1.9],"pf":0.08},"3":{"up":0.593,"q":[-1.454,-0.461,0.334,1.206,2.109],"pf":0.15}},"0,2,2,1":{"n":405,"1":{"up":0.568,"q":[-2.255,-0.769,0.244,1.066,1.946],"pf":0.02},"2":{"up":0.615,"q":[-1.663,-0.562,0.247,1.146,1.9],"pf":0.08},"3":{"up":0.654,"q":[-1.454,-0.461,0.334,1.206,2.109],"pf":0.15}},"1,0,0,0":{"n":356,"1":{"up":0.54,"q":[-1.153,-0.507,0.075,0.731,1.275],"pf":0.17},"2":{"up":0.545,"q":[-1.228,-0.456,0.153,0.728,1.288],"pf":0.21},"3":{"up":0.54,"q":[-1.234,-0.548,0.107,0.685,1.303],"pf":0.22}},"1,0,0,1":{"n":34,"1":{"up":0.518,"q":[-1.153,-0.507,0.075,0.731,1.275],"pf":0.17},"2":{"up":0.556,"q":[-1.228,-0.456,0.153,0.728,1.288],"pf":0.21},"3":{"up":0.54,"q":[-1.234,-0.548,0.107,0.685,1.303],"pf":0.22}},"1,0,1,0":{"n":291,"1":{"up":0.525,"q":[-0.952,-0.518,0.079,0.63,1.16],"pf":0.16},"2":{"up":0.539,"q":[-1.058,-0.571,0.101,0.719,1.339],"pf":0.19},"3":{"up":0.516,"q":[-1.241,-0.651,0.015,0.615,1.26],"pf":0.19}},"1,0,1,1":{"n":26,"1":{"up":0.52,"q":[-0.952,-0.518,0.079,0.63,1.16],"pf":0.16},"2":{"up":0.521,"q":[-1.058,-0.571,0.101,0.719,1.339],"pf":0.19},"3":{"up":0.51,"q":[-1.241,-0.651,0.015,0.615,1.26],"pf":0.19}},"1,0,2,0":{"n":0,"1":{"up":0.522,"q":[-1.103,-0.513,0.077,0.707,1.25],"pf":0.17},"2":{"up":0.534,"q":[-1.185,-0.502,0.137,0.719,1.325],"pf":0.2},"3":{"up":0.524,"q":[-1.241,-0.6,0.063,0.667,1.287],"pf":0.2}},"1,0,2,1":{"n":0,"1":{"up":0.522,"q":[-1.103,-0.513,0.077,0.707,1.25],"pf":0.17},"2":{"up":0.534,"q":[-1.185,-0.502,0.137,0.719,1.325],"pf":0.2},"3":{"up":0.524,"q":[-1.241,-0.6,0.063,0.667,1.287],"pf":0.2}},"1,1,0,0":{"n":891,"1":{"up":0.528,"q":[-1.327,-0.548,0.071,0.683,1.397],"pf":0.15},"2":{"up":0.501,"q":[-1.252,-0.596,0.021,0.664,1.313],"pf":0.17},"3":{"up":0.509,"q":[-1.368,-0.645,0.026,0.645,1.301],"pf":0.19}},"1,1,0,1":{"n":74,"1":{"up":0.522,"q":[-1.327,-0.548,0.071,0.683,1.397],"pf":0.15},"2":{"up":0.514,"q":[-1.252,-0.596,0.021,0.664,1.313],"pf":0.17},"3":{"up":0.501,"q":[-1.368,-0.645,0.026,0.645,1.301],"pf":0.19}},"1,1,1,0":{"n":1366,"1":{"up":0.515,"q":[-1.188,-0.518,0.034,0.6,1.195],"pf":0.15},"2":{"up":0.505,"q":[-1.163,-0.551,0.007,0.565,1.193],"pf":0.16},"3":{"up":0.496,"q":[-1.22,-0.57,-0.022,0.551,1.199],"pf":0.18}},"1,1,1,1":{"n":107,"1":{"up":0.486,"q":[-1.188,-0.518,0.034,0.6,1.195],"pf":0.15},"2":{"up":0.483,"q":[-1.163,-0.551,0.007,0.565,1.193],"pf":0.16},"3":{"up":0.434,"q":[-1.22,-0.57,-0.022,0.551,1.199],"pf":0.18}},"1,1,2,0":{"n":111,"1":{"up":0.517,"q":[-1.233,-0.521,0.054,0.636,1.247],"pf":0.15},"2":{"up":0.523,"q":[-1.189,-0.561,0.016,0.614,1.244],"pf":0.17},"3":{"up":0.54,"q":[-1.249,-0.6,0.0,0.579,1.243],"pf":0.19}},"1,1,2,1":{"n":5,"1":{"up":0.526,"q":[-1.233,-0.521,0.054,0.636,1.247],"pf":0.15},"2":{"up":0.525,"q":[-1.189,-0.561,0.016,0.614,1.244],"pf":0.17},"3":{"up":0.526,"q":[-1.249,-0.6,0.0,0.579,1.243],"pf":0.19}},"1,2,0,0":{"n":2353,"1":{"up":0.46,"q":[-1.607,-0.727,-0.066,0.611,1.32],"pf":0.14},"2":{"up":0.474,"q":[-1.522,-0.788,-0.048,0.642,1.472],"pf":0.17},"3":{"up":0.469,"q":[-1.649,-0.837,-0.065,0.658,1.495],"pf":0.19}},"1,2,0,1":{"n":605,"1":{"up":0.46,"q":[-1.607,-0.727,-0.066,0.611,1.32],"pf":0.14},"2":{"up":0.47,"q":[-1.522,-0.788,-0.048,0.642,1.472],"pf":0.17},"3":{"up":0.474,"q":[-1.649,-0.837,-0.065,0.658,1.495],"pf":0.19}},"1,2,1,0":{"n":5801,"1":{"up":0.485,"q":[-1.364,-0.636,0.0,0.626,1.3],"pf":0.15},"2":{"up":0.48,"q":[-1.383,-0.659,0.0,0.66,1.309],"pf":0.18},"3":{"up":0.489,"q":[-1.376,-0.667,0.0,0.671,1.363],"pf":0.21}},"1,2,1,1":{"n":4450,"1":{"up":0.488,"q":[-1.364,-0.636,0.0,0.626,1.3],"pf":0.15},"2":{"up":0.516,"q":[-1.383,-0.659,0.0,0.66,1.309],"pf":0.18},"3":{"up":0.509,"q":[-1.376,-0.667,0.0,0.671,1.363],"pf":0.21}},"1,2,2,0":{"n":2073,"1":{"up":0.498,"q":[-1.288,-0.592,0.038,0.703,1.394],"pf":0.16},"2":{"up":0.492,"q":[-1.297,-0.575,0.088,0.76,1.421],"pf":0.19},"3":{"up":0.496,"q":[-1.334,-0.591,0.11,0.767,1.39],"pf":0.22}},"1,2,2,1":{"n":3562,"1":{"up":0.514,"q":[-1.288,-0.592,0.038,0.703,1.394],"pf":0.16},"2":{"up":0.548,"q":[-1.297,-0.575,0.088,0.76,1.421],"pf":0.19},"3":{"up":0.561,"q":[-1.334,-0.591,0.11,0.767,1.39],"pf":0.22}},"2,0,0,0":{"n":1192,"1":{"up":0.506,"q":[-1.218,-0.59,0.032,0.583,1.228],"pf":0.31},"2":{"up":0.494,"q":[-1.151,-0.575,0.0,0.614,1.286],"pf":0.3},"3":{"up":0.498,"q":[-1.173,-0.61,0.0,0.672,1.411],"pf":0.31}},"2,0,0,1":{"n":297,"1":{"up":0.512,"q":[-1.218,-0.59,0.032,0.583,1.228],"pf":0.31},"2":{"up":0.483,"q":[-1.151,-0.575,0.0,0.614,1.286],"pf":0.3},"3":{"up":0.505,"q":[-1.173,-0.61,0.0,0.672,1.411],"pf":0.31}},"2,0,1,0":{"n":1961,"1":{"up":0.488,"q":[-1.032,-0.494,-0.01,0.52,1.118],"pf":0.3},"2":{"up":0.485,"q":[-1.009,-0.471,0.0,0.554,1.117],"pf":0.3},"3":{"up":0.489,"q":[-1.01,-0.488,-0.001,0.551,1.117],"pf":0.3}},"2,0,1,1":{"n":459,"1":{"up":0.485,"q":[-1.032,-0.494,-0.01,0.52,1.118],"pf":0.3},"2":{"up":0.494,"q":[-1.009,-0.471,0.0,0.554,1.117],"pf":0.3},"3":{"up":0.503,"q":[-1.01,-0.488,-0.001,0.551,1.117],"pf":0.3}},"2,0,2,0":{"n":98,"1":{"up":0.512,"q":[-1.088,-0.524,0.0,0.544,1.151],"pf":0.31},"2":{"up":0.505,"q":[-1.066,-0.502,0.0,0.571,1.171],"pf":0.3},"3":{"up":0.504,"q":[-1.081,-0.525,0.0,0.587,1.21],"pf":0.3}},"2,0,2,1":{"n":13,"1":{"up":0.515,"q":[-1.088,-0.524,0.0,0.544,1.151],"pf":0.31},"2":{"up":0.495,"q":[-1.066,-0.502,0.0,0.571,1.171],"pf":0.3},"3":{"up":0.504,"q":[-1.081,-0.525,0.0,0.587,1.21],"pf":0.3}},"2,1,0,0":{"n":1292,"1":{"up":0.455,"q":[-1.283,-0.625,-0.089,0.579,1.191],"pf":0.29},"2":{"up":0.458,"q":[-1.37,-0.681,-0.082,0.594,1.249],"pf":0.28},"3":{"up":0.442,"q":[-1.319,-0.674,-0.108,0.553,1.263],"pf":0.28}},"2,1,0,1":{"n":495,"1":{"up":0.441,"q":[-1.283,-0.625,-0.089,0.579,1.191],"pf":0.29},"2":{"up":0.46,"q":[-1.37,-0.681,-0.082,0.594,1.249],"pf":0.28},"3":{"up":0.445,"q":[-1.319,-0.674,-0.108,0.553,1.263],"pf":0.28}},"2,1,1,0":{"n":2020,"1":{"up":0.508,"q":[-1.063,-0.51,0.0,0.504,1.096],"pf":0.3},"2":{"up":0.484,"q":[-1.028,-0.516,-0.017,0.491,1.108],"pf":0.3},"3":{"up":0.487,"q":[-1.067,-0.542,-0.023,0.526,1.13],"pf":0.29}},"2,1,1,1":{"n":813,"1":{"up":0.48,"q":[-1.063,-0.51,0.0,0.504,1.096],"pf":0.3},"2":{"up":0.48,"q":[-1.028,-0.516,-0.017,0.491,1.108],"pf":0.3},"3":{"up":0.475,"q":[-1.067,-0.542,-0.023,0.526,1.13],"pf":0.29}},"2,1,2,0":{"n":314,"1":{"up":0.497,"q":[-1.068,-0.489,0.025,0.494,1.019],"pf":0.3},"2":{"up":0.485,"q":[-0.914,-0.443,0.015,0.515,1.022],"pf":0.3},"3":{"up":0.481,"q":[-0.887,-0.374,0.016,0.578,1.226],"pf":0.31}},"2,1,2,1":{"n":61,"1":{"up":0.512,"q":[-1.068,-0.489,0.025,0.494,1.019],"pf":0.3},"2":{"up":0.519,"q":[-0.914,-0.443,0.015,0.515,1.022],"pf":0.3},"3":{"up":0.531,"q":[-0.887,-0.374,0.016,0.578,1.226],"pf":0.31}},"2,2,0,0":{"n":2463,"1":{"up":0.45,"q":[-1.298,-0.666,-0.046,0.609,1.393],"pf":0.3},"2":{"up":0.463,"q":[-1.42,-0.706,-0.079,0.635,1.471],"pf":0.3},"3":{"up":0.474,"q":[-1.445,-0.732,-0.063,0.674,1.49],"pf":0.32}},"2,2,0,1":{"n":1878,"1":{"up":0.477,"q":[-1.298,-0.666,-0.046,0.609,1.393],"pf":0.3},"2":{"up":0.459,"q":[-1.42,-0.706,-0.079,0.635,1.471],"pf":0.3},"3":{"up":0.464,"q":[-1.445,-0.732,-0.063,0.674,1.49],"pf":0.32}},"2,2,1,0":{"n":4008,"1":{"up":0.462,"q":[-1.193,-0.601,-0.039,0.543,1.24],"pf":0.3},"2":{"up":0.462,"q":[-1.272,-0.626,-0.041,0.581,1.276],"pf":0.31},"3":{"up":0.459,"q":[-1.313,-0.663,-0.047,0.588,1.289],"pf":0.32}},"2,2,1,1":{"n":6749,"1":{"up":0.474,"q":[-1.193,-0.601,-0.039,0.543,1.24],"pf":0.3},"2":{"up":0.48,"q":[-1.272,-0.626,-0.041,0.581,1.276],"pf":0.31},"3":{"up":0.483,"q":[-1.313,-0.663,-0.047,0.588,1.289],"pf":0.32}},"2,2,2,0":{"n":1206,"1":{"up":0.493,"q":[-1.037,-0.493,0.009,0.57,1.186],"pf":0.3},"2":{"up":0.499,"q":[-1.063,-0.51,0.02,0.607,1.187],"pf":0.32},"3":{"up":0.472,"q":[-1.085,-0.523,0.028,0.61,1.2],"pf":0.34}},"2,2,2,1":{"n":4433,"1":{"up":0.503,"q":[-1.037,-0.493,0.009,0.57,1.186],"pf":0.3},"2":{"up":0.506,"q":[-1.063,-0.51,0.02,0.607,1.187],"pf":0.32},"3":{"up":0.518,"q":[-1.085,-0.523,0.028,0.61,1.2],"pf":0.34}},"3,0,0,0":{"n":1649,"1":{"up":0.497,"q":[-1.276,-0.613,0.0,0.618,1.337],"pf":0.49},"2":{"up":0.492,"q":[-1.276,-0.657,0.0,0.656,1.419],"pf":0.47},"3":{"up":0.488,"q":[-1.262,-0.636,0.0,0.701,1.571],"pf":0.46}},"3,0,0,1":{"n":1040,"1":{"up":0.489,"q":[-1.276,-0.613,0.0,0.618,1.337],"pf":0.49},"2":{"up":0.497,"q":[-1.276,-0.657,0.0,0.656,1.419],"pf":0.47},"3":{"up":0.498,"q":[-1.262,-0.636,0.0,0.701,1.571],"pf":0.46}},"3,0,1,0":{"n":4725,"1":{"up":0.494,"q":[-1.064,-0.527,0.0,0.524,1.136],"pf":0.49},"2":{"up":0.496,"q":[-1.081,-0.539,0.0,0.564,1.177],"pf":0.48},"3":{"up":0.49,"q":[-1.079,-0.542,-0.013,0.548,1.22],"pf":0.45}},"3,0,1,1":{"n":1702,"1":{"up":0.482,"q":[-1.064,-0.527,0.0,0.524,1.136],"pf":0.49},"2":{"up":0.48,"q":[-1.081,-0.539,0.0,0.564,1.177],"pf":0.48},"3":{"up":0.483,"q":[-1.079,-0.542,-0.013,0.548,1.22],"pf":0.45}},"3,0,2,0":{"n":1316,"1":{"up":0.501,"q":[-0.939,-0.451,0.027,0.596,1.109],"pf":0.52},"2":{"up":0.527,"q":[-0.979,-0.474,0.059,0.569,1.091],"pf":0.51},"3":{"up":0.554,"q":[-1.015,-0.461,0.097,0.622,1.133],"pf":0.5}},"3,0,2,1":{"n":183,"1":{"up":0.525,"q":[-0.939,-0.451,0.027,0.596,1.109],"pf":0.52},"2":{"up":0.533,"q":[-0.979,-0.474,0.059,0.569,1.091],"pf":0.51},"3":{"up":0.553,"q":[-1.015,-0.461,0.097,0.622,1.133],"pf":0.5}},"3,1,0,0":{"n":931,"1":{"up":0.475,"q":[-1.329,-0.711,-0.041,0.627,1.352],"pf":0.49},"2":{"up":0.479,"q":[-1.256,-0.682,-0.06,0.628,1.512],"pf":0.48},"3":{"up":0.468,"q":[-1.326,-0.706,-0.077,0.677,1.608],"pf":0.46}},"3,1,0,1":{"n":975,"1":{"up":0.477,"q":[-1.329,-0.711,-0.041,0.627,1.352],"pf":0.49},"2":{"up":0.45,"q":[-1.256,-0.682,-0.06,0.628,1.512],"pf":0.48},"3":{"up":0.459,"q":[-1.326,-0.706,-0.077,0.677,1.608],"pf":0.46}},"3,1,1,0":{"n":1350,"1":{"up":0.479,"q":[-1.213,-0.606,-0.048,0.508,1.149],"pf":0.49},"2":{"up":0.47,"q":[-1.185,-0.609,-0.055,0.505,1.182],"pf":0.48},"3":{"up":0.471,"q":[-1.176,-0.642,-0.053,0.545,1.164],"pf":0.48}},"3,1,1,1":{"n":1139,"1":{"up":0.452,"q":[-1.213,-0.606,-0.048,0.508,1.149],"pf":0.49},"2":{"up":0.462,"q":[-1.185,-0.609,-0.055,0.505,1.182],"pf":0.48},"3":{"up":0.474,"q":[-1.176,-0.642,-0.053,0.545,1.164],"pf":0.48}},"3,1,2,0":{"n":188,"1":{"up":0.491,"q":[-0.955,-0.423,0.0,0.495,0.989],"pf":0.5},"2":{"up":0.484,"q":[-0.911,-0.431,0.04,0.494,1.083],"pf":0.5},"3":{"up":0.519,"q":[-0.825,-0.412,0.062,0.447,1.011],"pf":0.51}},"3,1,2,1":{"n":176,"1":{"up":0.49,"q":[-0.955,-0.423,0.0,0.495,0.989],"pf":0.5},"2":{"up":0.532,"q":[-0.911,-0.431,0.04,0.494,1.083],"pf":0.5},"3":{"up":0.549,"q":[-0.825,-0.412,0.062,0.447,1.011],"pf":0.51}},"3,2,0,0":{"n":1104,"1":{"up":0.466,"q":[-1.339,-0.707,-0.085,0.569,1.35],"pf":0.48},"2":{"up":0.46,"q":[-1.378,-0.775,-0.096,0.629,1.39],"pf":0.48},"3":{"up":0.445,"q":[-1.414,-0.769,-0.124,0.611,1.437],"pf":0.48}},"3,2,0,1":{"n":1908,"1":{"up":0.446,"q":[-1.339,-0.707,-0.085,0.569,1.35],"pf":0.48},"2":{"up":0.455,"q":[-1.378,-0.775,-0.096,0.629,1.39],"pf":0.48},"3":{"up":0.453,"q":[-1.414,-0.769,-0.124,0.611,1.437],"pf":0.48}},"3,2,1,0":{"n":1336,"1":{"up":0.472,"q":[-1.108,-0.548,0.0,0.58,1.223],"pf":0.5},"2":{"up":0.48,"q":[-1.167,-0.584,-0.036,0.581,1.257],"pf":0.51},"3":{"up":0.492,"q":[-1.202,-0.594,-0.033,0.58,1.236],"pf":0.53}},"3,2,1,1":{"n":3438,"1":{"up":0.483,"q":[-1.108,-0.548,0.0,0.58,1.223],"pf":0.5},"2":{"up":0.471,"q":[-1.167,-0.584,-0.036,0.581,1.257],"pf":0.51},"3":{"up":0.473,"q":[-1.202,-0.594,-0.033,0.58,1.236],"pf":0.53}},"3,2,2,0":{"n":180,"1":{"up":0.49,"q":[-0.954,-0.498,-0.016,0.541,1.15],"pf":0.48},"2":{"up":0.498,"q":[-0.994,-0.5,0.006,0.511,1.076],"pf":0.5},"3":{"up":0.503,"q":[-1.0,-0.505,-0.013,0.488,1.019],"pf":0.52}},"3,2,2,1":{"n":1176,"1":{"up":0.481,"q":[-0.954,-0.498,-0.016,0.541,1.15],"pf":0.48},"2":{"up":0.5,"q":[-0.994,-0.5,0.006,0.511,1.076],"pf":0.5},"3":{"up":0.484,"q":[-1.0,-0.505,-0.013,0.488,1.019],"pf":0.52}},"4,0,0,0":{"n":1188,"1":{"up":0.482,"q":[-1.338,-0.662,0.0,0.649,1.469],"pf":0.68},"2":{"up":0.466,"q":[-1.33,-0.695,-0.043,0.694,1.613],"pf":0.66},"3":{"up":0.485,"q":[-1.286,-0.667,-0.033,0.775,1.657],"pf":0.65}},"4,0,0,1":{"n":1589,"1":{"up":0.486,"q":[-1.338,-0.662,0.0,0.649,1.469],"pf":0.68},"2":{"up":0.485,"q":[-1.33,-0.695,-0.043,0.694,1.613],"pf":0.66},"3":{"up":0.473,"q":[-1.286,-0.667,-0.033,0.775,1.657],"pf":0.65}},"4,0,1,0":{"n":6001,"1":{"up":0.485,"q":[-1.187,-0.596,-0.024,0.568,1.249],"pf":0.68},"2":{"up":0.488,"q":[-1.165,-0.606,-0.022,0.597,1.361],"pf":0.67},"3":{"up":0.487,"q":[-1.153,-0.607,-0.023,0.641,1.464],"pf":0.65}},"4,0,1,1":{"n":3587,"1":{"up":0.469,"q":[-1.187,-0.596,-0.024,0.568,1.249],"pf":0.68},"2":{"up":0.478,"q":[-1.165,-0.606,-0.022,0.597,1.361],"pf":0.67},"3":{"up":0.486,"q":[-1.153,-0.607,-0.023,0.641,1.464],"pf":0.65}},"4,0,2,0":{"n":4242,"1":{"up":0.479,"q":[-1.056,-0.555,-0.026,0.536,1.179],"pf":0.7},"2":{"up":0.483,"q":[-1.079,-0.573,-0.025,0.543,1.208],"pf":0.67},"3":{"up":0.476,"q":[-1.066,-0.566,-0.029,0.542,1.192],"pf":0.66}},"4,0,2,1":{"n":1021,"1":{"up":0.474,"q":[-1.056,-0.555,-0.026,0.536,1.179],"pf":0.7},"2":{"up":0.485,"q":[-1.079,-0.573,-0.025,0.543,1.208],"pf":0.67},"3":{"up":0.5,"q":[-1.066,-0.566,-0.029,0.542,1.192],"pf":0.66}},"4,1,0,0":{"n":436,"1":{"up":0.474,"q":[-1.344,-0.704,0.0,0.616,1.508],"pf":0.69},"2":{"up":0.472,"q":[-1.349,-0.717,-0.019,0.724,1.577],"pf":0.69},"3":{"up":0.458,"q":[-1.289,-0.705,-0.026,0.768,1.705],"pf":0.67}},"4,1,0,1":{"n":1063,"1":{"up":0.489,"q":[-1.344,-0.704,0.0,0.616,1.508],"pf":0.69},"2":{"up":0.493,"q":[-1.349,-0.717,-0.019,0.724,1.577],"pf":0.69},"3":{"up":0.494,"q":[-1.289,-0.705,-0.026,0.768,1.705],"pf":0.67}},"4,1,1,0":{"n":664,"1":{"up":0.478,"q":[-1.229,-0.625,-0.054,0.503,1.172],"pf":0.69},"2":{"up":0.493,"q":[-1.256,-0.653,-0.04,0.54,1.177],"pf":0.68},"3":{"up":0.482,"q":[-1.22,-0.667,-0.064,0.546,1.268],"pf":0.67}},"4,1,1,1":{"n":1267,"1":{"up":0.449,"q":[-1.229,-0.625,-0.054,0.503,1.172],"pf":0.69},"2":{"up":0.466,"q":[-1.256,-0.653,-0.04,0.54,1.177],"pf":0.68},"3":{"up":0.463,"q":[-1.22,-0.667,-0.064,0.546,1.268],"pf":0.67}},"4,1,2,0":{"n":71,"1":{"up":0.493,"q":[-1.01,-0.446,0.0,0.538,1.367],"pf":0.7},"2":{"up":0.478,"q":[-0.92,-0.456,0.028,0.592,1.233],"pf":0.71},"3":{"up":0.471,"q":[-0.894,-0.463,0.0,0.511,1.199],"pf":0.7}},"4,1,2,1":{"n":230,"1":{"up":0.492,"q":[-1.01,-0.446,0.0,0.538,1.367],"pf":0.7},"2":{"up":0.518,"q":[-0.92,-0.456,0.028,0.592,1.233],"pf":0.71},"3":{"up":0.504,"q":[-0.894,-0.463,0.0,0.511,1.199],"pf":0.7}},"4,2,0,0":{"n":302,"1":{"up":0.456,"q":[-1.302,-0.689,-0.03,0.602,1.398],"pf":0.68},"2":{"up":0.487,"q":[-1.369,-0.716,-0.017,0.677,1.497],"pf":0.69},"3":{"up":0.501,"q":[-1.437,-0.688,0.041,0.725,1.551],"pf":0.71}},"4,2,0,1":{"n":1182,"1":{"up":0.475,"q":[-1.302,-0.689,-0.03,0.602,1.398],"pf":0.68},"2":{"up":0.469,"q":[-1.369,-0.716,-0.017,0.677,1.497],"pf":0.69},"3":{"up":0.513,"q":[-1.437,-0.688,0.041,0.725,1.551],"pf":0.71}},"4,2,1,0":{"n":353,"1":{"up":0.446,"q":[-1.192,-0.598,-0.091,0.468,1.11],"pf":0.68},"2":{"up":0.469,"q":[-1.122,-0.639,-0.084,0.491,1.105],"pf":0.69},"3":{"up":0.454,"q":[-1.176,-0.678,-0.1,0.463,1.074],"pf":0.68}},"4,2,1,1":{"n":1377,"1":{"up":0.443,"q":[-1.192,-0.598,-0.091,0.468,1.11],"pf":0.68},"2":{"up":0.458,"q":[-1.122,-0.639,-0.084,0.491,1.105],"pf":0.69},"3":{"up":0.46,"q":[-1.176,-0.678,-0.1,0.463,1.074],"pf":0.68}},"4,2,2,0":{"n":16,"1":{"up":0.424,"q":[-1.234,-0.642,-0.07,0.51,1.217],"pf":0.68},"2":{"up":0.412,"q":[-1.225,-0.673,-0.063,0.56,1.241],"pf":0.68},"3":{"up":0.413,"q":[-1.242,-0.677,-0.043,0.566,1.266],"pf":0.69}},"4,2,2,1":{"n":181,"1":{"up":0.416,"q":[-1.234,-0.642,-0.07,0.51,1.217],"pf":0.68},"2":{"up":0.412,"q":[-1.225,-0.673,-0.063,0.56,1.241],"pf":0.68},"3":{"up":0.397,"q":[-1.242,-0.677,-0.043,0.566,1.266],"pf":0.69}},"5,0,0,0":{"n":383,"1":{"up":0.47,"q":[-1.357,-0.694,0.0,0.787,1.78],"pf":0.86},"2":{"up":0.501,"q":[-1.351,-0.734,0.0,0.776,1.709],"pf":0.82},"3":{"up":0.465,"q":[-1.425,-0.772,-0.039,0.82,1.666],"pf":0.78}},"5,0,0,1":{"n":1328,"1":{"up":0.501,"q":[-1.357,-0.694,0.0,0.787,1.78],"pf":0.86},"2":{"up":0.488,"q":[-1.351,-0.734,0.0,0.776,1.709],"pf":0.82},"3":{"up":0.486,"q":[-1.425,-0.772,-0.039,0.82,1.666],"pf":0.78}},"5,0,1,0":{"n":3605,"1":{"up":0.469,"q":[-1.322,-0.682,-0.031,0.656,1.491],"pf":0.85},"2":{"up":0.475,"q":[-1.337,-0.704,-0.049,0.708,1.554],"pf":0.82},"3":{"up":0.471,"q":[-1.32,-0.688,-0.042,0.71,1.59],"pf":0.79}},"5,0,1,1":{"n":4351,"1":{"up":0.484,"q":[-1.322,-0.682,-0.031,0.656,1.491],"pf":0.85},"2":{"up":0.482,"q":[-1.337,-0.704,-0.049,0.708,1.554],"pf":0.82},"3":{"up":0.486,"q":[-1.32,-0.688,-0.042,0.71,1.59],"pf":0.79}},"5,0,2,0":{"n":4498,"1":{"up":0.46,"q":[-1.269,-0.694,-0.068,0.57,1.312],"pf":0.84},"2":{"up":0.443,"q":[-1.231,-0.676,-0.09,0.598,1.363],"pf":0.81},"3":{"up":0.449,"q":[-1.237,-0.669,-0.084,0.593,1.428],"pf":0.77}},"5,0,2,1":{"n":2122,"1":{"up":0.462,"q":[-1.269,-0.694,-0.068,0.57,1.312],"pf":0.84},"2":{"up":0.469,"q":[-1.231,-0.676,-0.09,0.598,1.363],"pf":0.81},"3":{"up":0.471,"q":[-1.237,-0.669,-0.084,0.593,1.428],"pf":0.77}},"5,1,0,0":{"n":71,"1":{"up":0.482,"q":[-1.474,-0.761,-0.033,0.703,1.642],"pf":0.86},"2":{"up":0.479,"q":[-1.567,-0.763,-0.018,0.774,1.688],"pf":0.84},"3":{"up":0.465,"q":[-1.559,-0.872,-0.044,0.714,1.721],"pf":0.8}},"5,1,0,1":{"n":740,"1":{"up":0.473,"q":[-1.474,-0.761,-0.033,0.703,1.642],"pf":0.86},"2":{"up":0.487,"q":[-1.567,-0.763,-0.018,0.774,1.688],"pf":0.84},"3":{"up":0.494,"q":[-1.559,-0.872,-0.044,0.714,1.721],"pf":0.8}},"5,1,1,0":{"n":128,"1":{"up":0.469,"q":[-1.225,-0.687,-0.043,0.515,1.184],"pf":0.86},"2":{"up":0.496,"q":[-1.25,-0.677,-0.044,0.588,1.232],"pf":0.84},"3":{"up":0.467,"q":[-1.369,-0.705,-0.042,0.627,1.215],"pf":0.81}},"5,1,1,1":{"n":980,"1":{"up":0.455,"q":[-1.225,-0.687,-0.043,0.515,1.184],"pf":0.86},"2":{"up":0.468,"q":[-1.25,-0.677,-0.044,0.588,1.232],"pf":0.84},"3":{"up":0.472,"q":[-1.369,-0.705,-0.042,0.627,1.215],"pf":0.81}},"5,1,2,0":{"n":4,"1":{"up":0.441,"q":[-1.313,-0.705,-0.053,0.573,1.374],"pf":0.86},"2":{"up":0.457,"q":[-1.33,-0.699,-0.039,0.652,1.445],"pf":0.84},"3":{"up":0.438,"q":[-1.409,-0.744,-0.057,0.644,1.379],"pf":0.8}},"5,1,2,1":{"n":128,"1":{"up":0.436,"q":[-1.313,-0.705,-0.053,0.573,1.374],"pf":0.86},"2":{"up":0.455,"q":[-1.33,-0.699,-0.039,0.652,1.445],"pf":0.84},"3":{"up":0.425,"q":[-1.409,-0.744,-0.057,0.644,1.379],"pf":0.8}},"5,2,0,0":{"n":36,"1":{"up":0.427,"q":[-1.515,-0.838,-0.166,0.539,1.823],"pf":0.84},"2":{"up":0.432,"q":[-1.617,-0.898,-0.223,0.652,1.646],"pf":0.78},"3":{"up":0.427,"q":[-1.625,-0.924,-0.218,0.561,1.598],"pf":0.75}},"5,2,0,1":{"n":433,"1":{"up":0.439,"q":[-1.515,-0.838,-0.166,0.539,1.823],"pf":0.84},"2":{"up":0.43,"q":[-1.617,-0.898,-0.223,0.652,1.646],"pf":0.78},"3":{"up":0.413,"q":[-1.625,-0.924,-0.218,0.561,1.598],"pf":0.75}},"5,2,1,0":{"n":33,"1":{"up":0.485,"q":[-1.12,-0.58,-0.047,0.505,1.429],"pf":0.86},"2":{"up":0.476,"q":[-1.115,-0.682,-0.053,0.6,1.251],"pf":0.84},"3":{"up":0.485,"q":[-1.201,-0.623,0.0,0.623,1.255],"pf":0.82}},"5,2,1,1":{"n":324,"1":{"up":0.46,"q":[-1.12,-0.58,-0.047,0.505,1.429],"pf":0.86},"2":{"up":0.473,"q":[-1.115,-0.682,-0.053,0.6,1.251],"pf":0.84},"3":{"up":0.489,"q":[-1.201,-0.623,0.0,0.623,1.255],"pf":0.82}},"5,2,2,0":{"n":0,"1":{"up":0.46,"q":[-1.392,-0.746,-0.101,0.527,1.586],"pf":0.85},"2":{"up":0.454,"q":[-1.432,-0.786,-0.156,0.621,1.447],"pf":0.81},"3":{"up":0.453,"q":[-1.482,-0.796,-0.117,0.602,1.442],"pf":0.78}},"5,2,2,1":{"n":2,"1":{"up":0.465,"q":[-1.392,-0.746,-0.101,0.527,1.586],"pf":0.85},"2":{"up":0.454,"q":[-1.432,-0.786,-0.156,0.621,1.447],"pf":0.81},"3":{"up":0.453,"q":[-1.482,-0.796,-0.117,0.602,1.442],"pf":0.78}},"6,0,0,0":{"n":47,"1":{"up":0.495,"q":[-1.38,-0.67,0.111,0.877,1.761],"pf":1.03},"2":{"up":0.483,"q":[-1.393,-0.703,0.045,0.797,1.725],"pf":0.94},"3":{"up":0.47,"q":[-1.301,-0.73,0.0,0.829,1.778],"pf":0.88}},"6,0,0,1":{"n":759,"1":{"up":0.537,"q":[-1.38,-0.67,0.111,0.877,1.761],"pf":1.03},"2":{"up":0.524,"q":[-1.393,-0.703,0.045,0.797,1.725],"pf":0.94},"3":{"up":0.499,"q":[-1.301,-0.73,0.0,0.829,1.778],"pf":0.88}},"6,0,1,0":{"n":828,"1":{"up":0.474,"q":[-1.479,-0.779,-0.063,0.714,1.675],"pf":1.02},"2":{"up":0.481,"q":[-1.417,-0.776,-0.046,0.727,1.68],"pf":0.95},"3":{"up":0.458,"q":[-1.405,-0.745,-0.086,0.731,1.694],"pf":0.88}},"6,0,1,1":{"n":4020,"1":{"up":0.468,"q":[-1.479,-0.779,-0.063,0.714,1.675],"pf":1.02},"2":{"up":0.478,"q":[-1.417,-0.776,-0.046,0.727,1.68],"pf":0.95},"3":{"up":0.469,"q":[-1.405,-0.745,-0.086,0.731,1.694],"pf":0.88}},"6,0,2,0":{"n":1590,"1":{"up":0.479,"q":[-1.364,-0.715,-0.042,0.74,1.674],"pf":1.01},"2":{"up":0.492,"q":[-1.355,-0.713,-0.021,0.764,1.704],"pf":0.95},"3":{"up":0.491,"q":[-1.311,-0.732,-0.024,0.786,1.73],"pf":0.89}},"6,0,2,1":{"n":2789,"1":{"up":0.473,"q":[-1.364,-0.715,-0.042,0.74,1.674],"pf":1.01},"2":{"up":0.485,"q":[-1.355,-0.713,-0.021,0.764,1.704],"pf":0.95},"3":{"up":0.486,"q":[-1.311,-0.732,-0.024,0.786,1.73],"pf":0.89}},"6,1,0,0":{"n":2,"1":{"up":0.472,"q":[-1.368,-0.628,-0.045,0.724,1.485],"pf":1.02},"2":{"up":0.458,"q":[-1.702,-0.793,-0.101,0.573,1.485],"pf":0.94},"3":{"up":0.443,"q":[-1.585,-0.793,-0.137,0.517,1.528],"pf":0.86}},"6,1,0,1":{"n":361,"1":{"up":0.469,"q":[-1.368,-0.628,-0.045,0.724,1.485],"pf":1.02},"2":{"up":0.456,"q":[-1.702,-0.793,-0.101,0.573,1.485],"pf":0.94},"3":{"up":0.437,"q":[-1.585,-0.793,-0.137,0.517,1.528],"pf":0.86}},"6,1,1,0":{"n":2,"1":{"up":0.487,"q":[-1.428,-0.675,0.0,0.611,1.441],"pf":1.03},"2":{"up":0.461,"q":[-1.379,-0.699,-0.082,0.534,1.375],"pf":0.94},"3":{"up":0.452,"q":[-1.28,-0.738,-0.098,0.577,1.466],"pf":0.89}},"6,1,1,1":{"n":479,"1":{"up":0.489,"q":[-1.428,-0.675,0.0,0.611,1.441],"pf":1.03},"2":{"up":0.46,"q":[-1.379,-0.699,-0.082,0.534,1.375],"pf":0.94},"3":{"up":0.458,"q":[-1.28,-0.738,-0.098,0.577,1.466],"pf":0.89}},"6,1,2,0":{"n":0,"1":{"up":0.462,"q":[-1.436,-0.645,-0.043,0.666,1.507],"pf":1.03},"2":{"up":0.472,"q":[-1.532,-0.75,-0.085,0.562,1.484],"pf":0.94},"3":{"up":0.461,"q":[-1.384,-0.756,-0.108,0.578,1.526],"pf":0.88}},"6,1,2,1":{"n":71,"1":{"up":0.452,"q":[-1.436,-0.645,-0.043,0.666,1.507],"pf":1.03},"2":{"up":0.477,"q":[-1.532,-0.75,-0.085,0.562,1.484],"pf":0.94},"3":{"up":0.466,"q":[-1.384,-0.756,-0.108,0.578,1.526],"pf":0.88}},"6,2,0,0":{"n":1,"1":{"up":0.445,"q":[-1.343,-0.802,-0.095,0.573,1.172],"pf":0.97},"2":{"up":0.439,"q":[-1.427,-0.965,-0.178,0.461,1.303],"pf":0.88},"3":{"up":0.429,"q":[-1.147,-0.801,-0.193,0.526,1.064],"pf":0.84}},"6,2,0,1":{"n":69,"1":{"up":0.44,"q":[-1.343,-0.802,-0.095,0.573,1.172],"pf":0.97},"2":{"up":0.428,"q":[-1.427,-0.965,-0.178,0.461,1.303],"pf":0.88},"3":{"up":0.417,"q":[-1.147,-0.801,-0.193,0.526,1.064],"pf":0.84}},"6,2,1,0":{"n":0,"1":{"up":0.457,"q":[-1.343,-0.802,-0.095,0.573,1.172],"pf":0.97},"2":{"up":0.462,"q":[-1.427,-0.965,-0.178,0.461,1.303],"pf":0.88},"3":{"up":0.456,"q":[-1.147,-0.801,-0.193,0.526,1.064],"pf":0.84}},"6,2,1,1":{"n":40,"1":{"up":0.456,"q":[-1.343,-0.802,-0.095,0.573,1.172],"pf":0.97},"2":{"up":0.465,"q":[-1.427,-0.965,-0.178,0.461,1.303],"pf":0.88},"3":{"up":0.459,"q":[-1.147,-0.801,-0.193,0.526,1.064],"pf":0.84}},"6,2,2,0":{"n":0,"1":{"up":0.459,"q":[-1.343,-0.802,-0.095,0.573,1.172],"pf":0.97},"2":{"up":0.46,"q":[-1.427,-0.965,-0.178,0.461,1.303],"pf":0.88},"3":{"up":0.452,"q":[-1.147,-0.801,-0.193,0.526,1.064],"pf":0.84}},"6,2,2,1":{"n":0,"1":{"up":0.459,"q":[-1.343,-0.802,-0.095,0.573,1.172],"pf":0.97},"2":{"up":0.46,"q":[-1.427,-0.965,-0.178,0.461,1.303],"pf":0.88},"3":{"up":0.452,"q":[-1.147,-0.801,-0.193,0.526,1.064],"pf":0.84}}},"regime":{"m_top":{"1":{"n":12325,"up":0.499,"w":0.91},"2":{"n":12325,"up":0.495,"w":0.89},"3":{"n":12325,"up":0.495,"w":0.9}},"neutral":{"1":{"n":46709,"up":0.478,"w":0.94},"2":{"n":46709,"up":0.479,"w":0.95},"3":{"n":46709,"up":0.481,"w":0.95}},"revert":{"1":{"n":8674,"up":0.483,"w":1.09},"2":{"n":8674,"up":0.483,"w":1.06},"3":{"n":8674,"up":0.483,"w":1.06}},"squeeze":{"1":{"n":18609,"up":0.476,"w":1.08},"2":{"n":18609,"up":0.477,"w":1.11},"3":{"n":18609,"up":0.475,"w":1.13}},"w_bottom":{"1":{"n":10506,"up":0.47,"w":0.92},"2":{"n":10506,"up":0.483,"w":0.92},"3":{"n":10506,"up":0.483,"w":0.91}},"walk_down":{"1":{"n":19170,"up":0.504,"w":1.05},"2":{"n":19170,"up":0.518,"w":1.03},"3":{"n":19170,"up":0.528,"w":1.03}},"walk_up":{"1":{"n":21189,"up":0.474,"w":1.07},"2":{"n":21189,"up":0.474,"w":1.07},"3":{"n":21189,"up":0.469,"w":1.06}}},"dir_ok":{},"dist":{"edges":[0.0,0.1,0.2,0.3,0.4,0.5,0.6,0.7,0.8,0.9,1.0,1.1,1.2,1.3,1.4,1.5,1.6,1.7,1.8,1.9,2.0,2.1,2.2,2.3,2.4,2.5,2.6,2.7,2.8,2.9,3.5,4,5,99],"1":{"0,0":[0.9,0.842,0.764,0.695,0.604,0.582,0.493,0.412,0.343,0.336,0.276,0.25,0.207,0.172,0.15,0.128,0.111,0.09,0.088,0.078,0.06,0.056,0.048,0.04,0.031,0.029,0.024,0.024,0.023,0.014,0.008,0.004,0.002],"0,1":[0.901,0.84,0.763,0.687,0.577,0.534,0.459,0.405,0.359,0.301,0.284,0.228,0.194,0.176,0.152,0.135,0.105,0.087,0.087,0.079,0.066,0.057,0.05,0.032,0.032,0.027,0.024,0.023,0.016,0.016,0.009,0.005,0.003],"0,2":[0.892,0.825,0.743,0.684,0.596,0.549,0.474,0.403,0.36,0.334,0.283,0.234,0.204,0.178,0.159,0.137,0.111,0.111,0.093,0.071,0.064,0.06,0.049,0.049,0.042,0.035,0.035,0.028,0.023,0.016,0.011,0.006,0.003],"1,0":[0.906,0.847,0.768,0.689,0.617,0.558,0.5,0.431,0.385,0.341,0.295,0.25,0.229,0.192,0.169,0.146,0.142,0.112,0.108,0.082,0.082,0.073,0.062,0.058,0.049,0.033,0.033,0.033,0.031,0.022,0.013,0.006,0.002],"1,1":[0.898,0.835,0.771,0.682,0.608,0.552,0.467,0.407,0.351,0.321,0.285,0.241,0.211,0.189,0.162,0.132,0.112,0.107,0.102,0.095,0.077,0.059,0.052,0.05,0.044,0.044,0.036,0.036,0.033,0.02,0.013,0.008,0.003],"1,2":[0.897,0.832,0.772,0.69,0.593,0.522,0.485,0.416,0.346,0.324,0.283,0.25,0.23,0.201,0.164,0.156,0.132,0.119,0.109,0.089,0.077,0.077,0.059,0.053,0.052,0.045,0.044,0.035,0.031,0.025,0.013,0.008,0.002]},"2":{"0,0":[0.921,0.857,0.773,0.712,0.639,0.534,0.495,0.437,0.383,0.321,0.268,0.242,0.211,0.181,0.152,0.135,0.113,0.095,0.076,0.07,0.058,0.045,0.045,0.038,0.035,0.027,0.024,0.019,0.019,0.013,0.008,0.004,0.002],"0,1":[0.927,0.853,0.776,0.678,0.61,0.559,0.466,0.431,0.359,0.32,0.287,0.222,0.21,0.178,0.171,0.128,0.103,0.089,0.071,0.067,0.064,0.058,0.05,0.044,0.036,0.033,0.027,0.021,0.021,0.014,0.011,0.006,0.003],"0,2":[0.912,0.837,0.776,0.693,0.621,0.542,0.503,0.442,0.374,0.326,0.29,0.243,0.22,0.19,0.161,0.144,0.125,0.108,0.097,0.089,0.065,0.065,0.065,0.04,0.04,0.038,0.034,0.032,0.032,0.019,0.012,0.007,0.002],"1,0":[0.924,0.858,0.78,0.7,0.639,0.562,0.51,0.437,0.385,0.335,0.287,0.277,0.229,0.2,0.171,0.158,0.133,0.117,0.1,0.093,0.078,0.068,0.061,0.061,0.052,0.041,0.041,0.037,0.029,0.023,0.015,0.006,0.002],"1,1":[0.93,0.855,0.776,0.696,0.61,0.534,0.48,0.441,0.368,0.324,0.288,0.243,0.208,0.206,0.174,0.141,0.129,0.104,0.096,0.088,0.076,0.067,0.055,0.049,0.047,0.041,0.04,0.034,0.025,0.024,0.01,0.007,0.004],"1,2":[0.918,0.849,0.78,0.671,0.624,0.543,0.482,0.435,0.391,0.352,0.302,0.255,0.231,0.201,0.181,0.157,0.142,0.127,0.111,0.085,0.079,0.077,0.061,0.056,0.05,0.04,0.039,0.037,0.028,0.024,0.014,0.007,0.003]},"3":{"0,0":[0.933,0.861,0.78,0.729,0.618,0.565,0.502,0.431,0.368,0.329,0.281,0.243,0.217,0.181,0.149,0.128,0.114,0.086,0.079,0.071,0.058,0.052,0.04,0.036,0.033,0.026,0.024,0.024,0.019,0.012,0.009,0.005,0.003],"0,1":[0.938,0.866,0.76,0.692,0.636,0.555,0.49,0.428,0.373,0.319,0.286,0.263,0.2,0.174,0.148,0.127,0.111,0.104,0.085,0.08,0.067,0.06,0.04,0.04,0.033,0.03,0.03,0.027,0.022,0.018,0.01,0.007,0.007],"0,2":[0.919,0.852,0.78,0.71,0.616,0.576,0.498,0.433,0.384,0.333,0.298,0.256,0.226,0.196,0.171,0.157,0.129,0.12,0.105,0.085,0.08,0.065,0.051,0.051,0.045,0.039,0.039,0.029,0.026,0.021,0.011,0.005,0.002],"1,0":[0.934,0.86,0.781,0.721,0.636,0.571,0.5,0.444,0.384,0.354,0.305,0.264,0.233,0.204,0.179,0.166,0.141,0.117,0.104,0.101,0.08,0.069,0.063,0.058,0.058,0.051,0.032,0.032,0.032,0.023,0.015,0.009,0.003],"1,1":[0.933,0.858,0.783,0.692,0.624,0.554,0.496,0.43,0.372,0.336,0.299,0.266,0.22,0.191,0.151,0.137,0.137,0.113,0.093,0.08,0.08,0.067,0.06,0.045,0.045,0.042,0.033,0.033,0.03,0.019,0.014,0.007,0.007],"1,2":[0.923,0.859,0.767,0.7,0.624,0.558,0.498,0.454,0.401,0.348,0.303,0.27,0.24,0.209,0.188,0.161,0.133,0.124,0.106,0.094,0.081,0.069,0.064,0.055,0.051,0.048,0.039,0.034,0.034,0.024,0.013,0.007,0.003]}}}}};
/* ═══════════════════ 볼린저 1~3주 예측 (/api/bbstock/forecast) ═══════════════════
   현재 상태(%B 구간 × 추세 × 밴드폭 상태 × %B 기울기)와 같은 상태였던 과거 시점(코스피200+코스닥150)
   이후 결과를 집계한 조회표(BBF_TABLE)로 ① 분할 가격대 도달 확률 ② 변동성 표준화 가격 범위(P10~P90)
   ③ 상승 확률(표본외 검증을 통과한 셀만 '우위' 표시) ④ 국면(밴드 타기/평균회귀/스퀴즈/W·M) ⑤ 밴드 투영을 낸다.
   조회표 재생성: 스킬 bb-stock-strategy/scripts/build_table.py → BBF_TABLE 교체(스크립트가 이 블록을 출력) */
const BBF_TF = { day: { H: [5, 10, 15], SL: 3, wk: [1, 2, 3] }, week: { H: [1, 2, 3], SL: 2, wk: [1, 2, 3] } };
const BBF_LV = [-0.25, 0, 0.2, 0.5, 0.8, 1.0, 1.25];   // 조회표 L 배열 순서 (%B 좌표)
const BBF_RG = { squeeze: "스퀴즈(방향 대기)", walk_up: "밴드 타기↑(추세 지속)", walk_down: "밴드 타기↓(하락 지속)",
  w_bottom: "W바닥 후보", m_top: "M천장 후보", revert: "평균회귀(되돌림)", neutral: "중립", unknown: "판단불가" };
const BBF_RGNOTE = { squeeze: "밴드폭 하위 10% — 이탈 방향 미정, 첫 돌파는 헤드페이크일 수 있음. 범위가 평소보다 넓다.",
  walk_up: "상단을 타며 밴드 확장 — 상단 터치는 매도 신호가 아니라 추세 지속 신호. 흔들림(범위)도 크다.",
  walk_down: "하단을 타며 밴드 확장 — 하단 터치가 매수 신호가 아님. 단 한국 시장에선 단기 반등 빈도가 약간 높다.",
  w_bottom: "1차 저점은 밴드 밖, 2차 저점은 밴드 안 — 볼린저 W 패턴 후보. 표본상 방향 우위는 확인되지 않았다.",
  m_top: "1차 고점은 밴드 밖, 2차 고점은 밴드 안 — M 패턴 후보. 표본상 방향 우위는 확인되지 않았다.",
  revert: "밴드 끝단에서 밴드폭 수축 — 중심선 쪽 되돌림이 잦은 자리.", neutral: "특이 국면 없음.", unknown: "" };
const BBF_SQ = { day: 125, week: 52 };

// 가격 L 에 h봉 안에 한 번이라도 닿을 확률 — 표준화 거리(변동성 단위) × 방향 × 추세 경험표
function bbfTouch(TB, h, t, P, L, vol) {
  const r = L / P; if (!(r > 0.02)) return 0;
  const x = Math.abs(Math.log(r)) / (vol * Math.sqrt(h)), E = TB.dist.edges, row = TB.dist[h][`${r >= 1 ? 1 : 0},${t}`];
  let i = 0; for (const e of E) if (x >= e) i++;
  return row[Math.min(Math.max(i - 1, 0), row.length - 1)];
}
// rows 오름차순 → 마지막 봉 기준 상태·변동성·국면
function bbfState(rows, tf) {
  const T = BBS_TF[tf], N = BBS.N, K = BBS.K, S = BBF_SQ[tf], SL = BBF_TF[tf].SL;
  const c = rows.map(r => r.close), n = c.length;
  const ma = new Array(n).fill(NaN), up = ma.slice(), dn = ma.slice(), pb = ma.slice(), bw = ma.slice();
  for (let i = N - 1; i < n; i++) { let s = 0, s2 = 0; for (let j = i - N + 1; j <= i; j++) { s += c[j]; s2 += c[j] * c[j]; }
    const m = s / N, sd = Math.sqrt(Math.max(0, s2 / N - m * m)); ma[i] = m; up[i] = m + K * sd; dn[i] = m - K * sd;
    pb[i] = up[i] > dn[i] ? (c[i] - dn[i]) / (up[i] - dn[i]) : 0.5; bw[i] = (up[i] - dn[i]) / m; }
  const i = n - 1;
  if (n < Math.max(N - 1 + S, T.M) + 25) throw new Error(`${T.label} ${n}개 — 예측엔 ${Math.max(N - 1 + S, T.M) + 25}개 필요`);
  const bwpAt = k => { let q = 0; for (let j = k - S + 1; j <= k; j++) if (bw[j] <= bw[k]) q++; return q / S; };
  const bwp = bwpAt(i);
  let ml = 0; for (let j = i - T.M + 1; j <= i; j++) ml += c[j]; ml /= T.M;
  const malag = ma[i - T.LAG];
  const t = (c[i] > ml && ma[i] > malag) ? 0 : ((c[i] < ml && ma[i] < malag) ? 2 : 1);
  const z = bbsZone(pb[i]);
  const b = bwp <= 0.20 ? 0 : (bwp >= 0.80 ? 2 : 1);
  const s = pb[i] > pb[i - SL] ? 1 : 0;
  // 20봉 로그수익 표준편차(모집단)
  let a = 0, a2 = 0; for (let j = i - N + 1; j <= i; j++) { const r = Math.log(c[j] / c[j - 1]); a += r; a2 += r * r; }
  const vol = Math.sqrt(Math.max(0, a2 / N - (a / N) ** 2));
  // 국면 (engine.py regime 과 동일)
  let rg = "neutral";
  const last5 = pb.slice(i - 4, i + 1), widen = bw[i] > bw[i - 5] * 1.05, shrink = bw[i] < bw[i - 5] * 0.95;
  const slopeAt = k => pb[k] > pb[k - SL] ? 1 : 0;
  if (bwp <= 0.10) rg = "squeeze";
  else if (last5.filter(x => x >= 0.8).length >= 3 && widen && t === 0) rg = "walk_up";
  else if (last5.filter(x => x <= 0.2).length >= 3 && widen && t === 2) rg = "walk_down";
  else {
    const seg = pb.slice(i - 19, i + 1); let jm = 0, jx = 0;
    seg.forEach((v, k) => { if (v < seg[jm]) jm = k; if (v > seg[jx]) jx = k; });
    const later = k0 => seg.slice(k0 + 3);
    let done = false;
    if (seg[jm] < 0 && jm < 15) { const L = later(jm); if (L.length) { const mn = Math.min(...L);
      if (mn > 0 && mn < 0.35 && pb[i] > mn + 0.1 && slopeAt(i) === 1) { rg = "w_bottom"; done = true; } } }
    if (!done && seg[jx] > 1 && jx < 15) { const L = later(jx); if (L.length) { const mx = Math.max(...L);
      if (mx < 1 && mx > 0.65 && pb[i] < mx - 0.1 && slopeAt(i) === 0) { rg = "m_top"; done = true; } } }
    if (!done && (pb[i] >= 0.8 || pb[i] <= 0.2) && shrink) rg = "revert";
  }
  return { date: rows[i].date, price: c[i], pb: pb[i], z, t, b, s, bwp, vol, rg, ma: ma[i], up: up[i], dn: dn[i], malag, LAG: T.LAG };
}

// opt: {avg, stop} — 리스크 기준선 도달 확률(반사원리 근사, 참고용)에 사용
function bbfForecast(rows, tf, opt = {}) {
  const st = bbfState(rows, tf), TB = BBF_TABLE.tf[tf], key = `${st.z},${st.t},${st.b},${st.s}`, cell = TB.cells[key];
  const R = v => Math.round(v), P = st.price, w = st.up - st.dn;
  const lvPx = BBF_LV.map(x => st.dn + x * w);
  const names = ["4차 매수(하단−1σ)", "3차 매수(하단)", "2차 매수(%B 0.2)", "1차 매수(중심선)", "1차 매도(%B 0.8)", "2차 매도(상단)", "3차 매도(상단+1σ)"];
  const stopPx = opt.avg > 0 ? opt.avg * (1 - (opt.stop || BBS.STOP)) : null;
  const slope = (st.ma - st.malag) / st.LAG;
  const rgs = TB.regime[st.rg] || {};
  const hz = BBF_TF[tf].H.map((h, k) => {
    const C = cell[h], sq = st.vol * Math.sqrt(h);
    const px = C.q.map(zq => R(P * Math.exp(zq * sq)));
    const base = TB.base[h], edge = C.up - base;
    // 방향: 표본외 검증을 통과한 건 일봉 5일 (구간·추세) 셀뿐 — 그 외엔 '우위 없음'
    const dz = TB.dir_ok[`${st.z},${st.t}`];
    const dir = (tf === "day" && h === 5 && dz != null) ? (dz > 0 ? "단기 반등 우위" : "단기 약세 우위") : "방향 우위 없음";
    const levels = lvPx.map((L, j) => ({ name: names[j], pb: BBF_LV[j], price: R(L), side: L < P ? "아래" : "위",
      dist: Math.round((L / P - 1) * 1000) / 10, p: Math.round(bbfTouch(TB, h, st.t, P, L, st.vol) * 100) }));
    let stop = null;
    if (stopPx && stopPx < P) stop = { price: R(stopPx), p: Math.round(bbfTouch(TB, h, st.t, P, stopPx, st.vol) * 100) };
    const mid = st.ma + slope * h;   // 중심선 기울기·밴드폭 유지 가정
    return { h, weeks: BBF_TF[tf].wk[k], up: Math.round(C.up * 100), base: Math.round(base * 100), edge: Math.round(edge * 1000) / 10, dir,
      range: { p10: px[0], p25: px[1], p50: px[2], p75: px[3], p90: px[4] },
      rangePct: { p10: Math.round((px[0] / P - 1) * 1000) / 10, p50: Math.round((px[2] / P - 1) * 1000) / 10, p90: Math.round((px[4] / P - 1) * 1000) / 10 },
      pbMed: C.pf, pbMedPx: R(st.dn + C.pf * w), band: { up: R(mid + w / 2), mid: R(mid), dn: R(mid - w / 2) },
      levels, stop, rgW: rgs[h] ? rgs[h].w : null };
  });
  return { date: st.date, price: P, tf, state: { key, zone: BBS_ZONES[st.z].name, trend: BBS_TR[st.t], bw: ["스퀴즈", "보통", "확장"][st.b],
      slope: st.s ? "상승중" : "하락중", pb: Math.round(st.pb * 100) / 100, bwp: Math.round(st.bwp * 100), vol: Math.round(st.vol * 10000) / 100, n: cell.n },
    regime: { code: st.rg, name: BBF_RG[st.rg], note: BBF_RGNOTE[st.rg] }, horizons: hz,
    meta: { table: BBF_TABLE.ver, period: TB.period, stocks: TB.stocks, samples: TB.n_total } };
}

// 텔레그램 한 줄 요약(2주 기준): 상승확률·하단/1차매수 도달·범위
function bbfLine(f) {
  const h = f.horizons[1], L = h.levels, sg = v => (v > 0 ? "+" : "") + v, nm = x => x.name.replace(/\(.+\)/, "");
  const below = L.filter(x => x.side === "아래").sort((a, b) => b.price - a.price)[0];
  const above = L.filter(x => x.side === "위").sort((a, b) => a.price - b.price)[0];
  const parts = [];
  if (f.regime.code !== "neutral" && f.regime.code !== "unknown") parts.push(f.regime.name);
  if (below) parts.push(`↓${nm(below)} ${below.p}%`);
  if (above) parts.push(`↑${nm(above)} ${above.p}%`);
  parts.push(`범위 ${sg(h.rangePct.p10)}~${sg(h.rangePct.p90)}%`);
  return "2주: " + parts.join(" · ");
}

// 크론 결과에 붙이는 2주 예측 요약(작게) — 페이지 '내 보유종목' 표·예측 알림이 사용
function bbfCompact(rows, tf, h, opt) {
  try {
    const f = bbfForecast(rows, tf, { avg: h.avg, stop: opt.stop }), z = f.horizons[1];
    const below = z.levels.filter(x => x.side === "아래").sort((a, b) => b.price - a.price)[0];
    const above = z.levels.filter(x => x.side === "위").sort((a, b) => a.price - b.price)[0];
    const pick = x => x ? { n: x.name.replace(/\(.+\)/, ""), px: x.price, p: x.p } : null;
    return { tf, rg: f.regime.code, rgn: f.regime.name, p10: z.rangePct.p10, p90: z.rangePct.p90,
      lo: z.range.p10, hi: z.range.p90, below: pick(below), above: pick(above), stop: z.stop, line: bbfLine(f) };
  } catch (e) { return null; }
}

// 주간 예측 알림 — 리스크 기준선 도달 확률(참고) · 추가매수 종목의 다음 가격대 · 특이 국면
function bbfMessage(d) {
  const R = d.results.filter(r => r.fc);
  if (!R.length) return null;
  const fmt = v => Number(v).toLocaleString("ko-KR"), nm = r => r.name || r.code;
  const out = [`🔮 <b>보유종목 2주 예측</b> (${d.tf === "week" ? "주봉" : "일봉"} · 같은 상태 과거 표본 기준)`];
  const risk = R.filter(r => r.fc.stop && r.fc.stop.p >= 30).sort((a, b) => b.fc.stop.p - a.fc.stop.p);
  if (risk.length) { out.push("", `ℹ️ <b>리스크 기준선 도달 확률</b> (참고 — 손절하지 않음, 2주 내 30%↑, ${risk.length}종목)`);
    risk.slice(0, 10).forEach(r => out.push(`· ${nm(r)} 기준선 ${fmt(r.fc.stop.price)} → ${r.fc.stop.p}%`)); }
  const buy = R.filter(r => r.verdict === "추가매수" && r.fc.below).sort((a, b) => b.fc.below.p - a.fc.below.p);
  if (buy.length) { out.push("", "🔴 <b>추가매수 종목 — 아래 가격대 2주 내 도달 확률</b> (높으면 서두르지 말고 지정가)");
    buy.slice(0, 12).forEach(r => out.push(`· ${nm(r)} ${r.fc.below.n} ${fmt(r.fc.below.px)} → ${r.fc.below.p}%`)); }
  const sell = R.filter(r => r.verdict === "추가매도" && r.fc.above).sort((a, b) => b.fc.above.p - a.fc.above.p);
  if (sell.length) { out.push("", "🔵 <b>추가매도 종목 — 위 가격대 2주 내 도달 확률</b>");
    sell.slice(0, 10).forEach(r => out.push(`· ${nm(r)} ${r.fc.above.n} ${fmt(r.fc.above.px)} → ${r.fc.above.p}%`)); }
  const G = {}; R.forEach(r => { if (!["neutral", "unknown"].includes(r.fc.rg)) (G[r.fc.rgn] = G[r.fc.rgn] || []).push(nm(r)); });
  const gk = Object.keys(G);
  if (gk.length) { out.push("", "🧭 <b>국면</b>"); gk.forEach(k => out.push(`· ${k}: ${G[k].slice(0, 12).join(", ")}${G[k].length > 12 ? ` 외 ${G[k].length - 12}` : ""}`)); }
  out.push("", "※ 상승/하락 방향 확률은 표본외 검증에서 우위가 없어 알림에 넣지 않는다. 가격대 도달·범위만 보정 확인됨.",
    "https://trend-insight-site.sungsangkyung77.workers.dev/bb-stock.html");
  let s = out.join("\n"); if (s.length > 3900) s = s.slice(0, 3880) + "\n…(생략)";
  return s;
}

async function bbsOwner(req, env) {
  const m = await authMember(req, env);
  if (!m) return false;
  let owner = AI_OWNER_EMAIL;
  try { const o = await env.RISK_DB.prepare("SELECT value FROM secrets WHERE key='owner_email'").first(); if (o && o.value) owner = o.value; } catch (e) {}
  return String(m.email || "").toLowerCase() === String(owner).toLowerCase();
}
async function bbsTokenOk(req, env) {
  const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!auth) return false;
  const row = await env.RISK_DB.prepare("SELECT value FROM meta WHERE key='bbstock_token_hash'").first();
  return !!row && (await rkSha256(auth)) === row.value;
}

// 상태 저장은 D1(강한 일관성) — KV는 읽기 캐시(60초) 때문에 단계 실행 커서가 꼬인다
async function bbsGet(env, k) {
  const r = await env.RISK_DB.prepare("SELECT value FROM bbstock_state WHERE key=?").bind(k).first();
  return r ? JSON.parse(r.value) : null;
}
async function bbsPut(env, k, v) {
  await env.RISK_DB.prepare("INSERT OR REPLACE INTO bbstock_state VALUES(?,?,?)").bind(k, JSON.stringify(v), kstNow()).run();
}
// 일봉/주봉 공용 시세 (fchart). 주봉은 진행 중인 주(이번 주 금요일 장 마감 전)를 빼고 완성된 주만 쓴다
async function bbsBars(code, tf = "day", count = 220) {
  const url = `https://fchart.stock.naver.com/sise.nhn?symbol=${code}&timeframe=${tf}&count=${count}&requestType=0`;
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`fchart ${code}: HTTP ${res.status}`);
  const txt = new TextDecoder("utf-8", { fatal: false }).decode(await res.arrayBuffer());
  const rows = []; const re = /data="([0-9|.\-]+)"/g; let m;
  while ((m = re.exec(txt))) { const f = m[1].split("|");
    if (f.length >= 6) rows.push({ date: `${f[0].slice(0, 4)}-${f[0].slice(4, 6)}-${f[0].slice(6, 8)}`, open: +f[1], high: +f[2], low: +f[3], close: +f[4], volume: +f[5] }); }
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  if (tf === "week" && rows.length) {
    const k = new Date(Date.now() + 9 * 36e5), dow = k.getUTCDay() || 7;            // 1=월 … 7=일
    const mon = new Date(k.getTime() - (dow - 1) * 864e5).toISOString().slice(0, 10);
    const weekDone = dow >= 6 || (dow === 5 && k.getUTCHours() >= 16);
    if (!weekDone && rows[rows.length - 1].date >= mon) rows.pop();
  }
  return rows;
}
function bbsTodayKST() { return new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10); }

// 크론 1회 = 한 묶음. force=true 면 오늘 이미 끝났어도 처음부터 다시
async function bbsStep(env, { force = false, notify = true } = {}) {
  const H = await bbsGet(env, "bbstock-holdings");
  if (!H || !Array.isArray(H.items) || !H.items.length) return { ok: false, error: "보유 목록 없음 — PC에서 bb_sync_holdings.py 실행 필요" };
  const today = bbsTodayKST();
  let st = await bbsGet(env, "bbstock-run");
  if (force || !st || st.day !== today) st = { day: today, cursor: 0, results: [], errors: [], done: false, force, started: kstNow() };
  if (st.done) return { ok: true, skipped: "오늘 판정 완료", day: today };
  const opt = Object.assign({ stop: BBS.STOP, sq: true, bull: true, ch: false, tf: BBS.TF }, H.settings || {});
  const tf = BBS_TF[opt.tf] ? opt.tf : BBS.TF;
  const batch = H.items.slice(st.cursor, st.cursor + BBS.CHUNK);
  const out = await Promise.all(batch.map(async h => {
    try { const rows = await bbsBars(h.code, tf, BBS_TF[tf].BARS); return { code: h.code, name: h.name, ...bbsJudge(rows, h, opt, tf), fc: bbfCompact(rows, tf, h, opt) }; }
    catch (e) {
      if (tf === "week" && /최소/.test(String(e && e.message))) {   // 상장 1년 남짓 ETF 등 — 일봉으로 대체 판정
        try { const rows = await bbsBars(h.code, "day", BBS_TF.day.BARS); const r = bbsJudge(rows, h, opt, "day");
          return { code: h.code, name: h.name, ...r, tfUsed: "day", why: "(일봉 대체) " + r.why, fc: bbfCompact(rows, "day", h, opt) }; } catch (e2) { e = e2; }
      } return { code: h.code, name: h.name, error: String(e && e.message || e).slice(0, 60) }; }
  }));
  for (const r of out) (r.error ? st.errors : st.results).push(r);
  st.cursor += batch.length;
  if (st.cursor < H.items.length) { await bbsPut(env, "bbstock-run", st); return { ok: true, progress: `${st.cursor}/${H.items.length}` }; }
  // ── 마지막 묶음: 비교·저장·알림 ──
  const prev = await bbsGet(env, "bbstock-result");
  const freq = {}; for (const r of st.results) if (!r.tfUsed) freq[r.date] = (freq[r.date] || 0) + 1;
  const asof = Object.keys(freq).sort((a, b) => freq[b] - freq[a])[0] || null;
  st.done = true;
  await bbsPut(env, "bbstock-run", st);
  if (prev && prev.asof === asof && !st.force) return { ok: true, skipped: "새 거래일 데이터 없음(휴장)", asof };
  const pm = {}; if (prev && Array.isArray(prev.results)) for (const r of prev.results) pm[r.code] = r.verdict;
  const first = !prev;
  for (const r of st.results) { r.prev = pm[r.code] || null; r.changed = !first && r.prev !== null && r.prev !== r.verdict; r.isNew = !first && r.prev === null; }
  const ORD = { "전액매도": 0, "추가매도": 1, "추가매수": 2, "홀딩": 3 };
  st.results.sort((a, b) => (b.changed - a.changed) || (ORD[a.verdict] - ORD[b.verdict]) || (b.qty * b.price - a.qty * a.price));
  const counts = {}; for (const r of st.results) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
  const data = { updated: kstNow(), asof, tf, total: H.items.length, holdings_updated: H.updated, source: H.source || null,
    settings: opt, counts, changed: st.results.filter(r => r.changed).length, results: st.results, errors: st.errors };
  await bbsPut(env, "bbstock-result", data);
  if (notify) { try { await slTelegram(env, bbsMessage(data, first)); } catch (e) { /* 알림 실패는 무시 */ } }
  if (notify && opt.fc !== false) { try { const m = bbfMessage(data); if (m) await slTelegram(env, m); } catch (e) { /* 무시 */ } }
  return { ok: true, finished: true, asof, changed: data.changed, counts };
}

function bbsMessage(d, first) {
  const fmt = v => v == null ? "–" : Number(v).toLocaleString("ko-KR");
  const nm = r => `${r.name || r.code}(${r.code})`;
  const cnt = ["전액매도", "추가매도", "추가매수", "홀딩"].map(k => `${BBS_ICON[k]}${k} ${d.counts[k] || 0}`).join(" · ");
  const wk = d.tf === "week";
  const head = [wk ? `🎯 <b>보유종목 주간 볼린저 판정</b> (주봉 · ${d.asof} 시작 주 마감)` : `🎯 <b>보유종목 볼린저 판정</b> (종가 ${d.asof})`, cnt];
  const url = "https://trend-insight-site.sungsangkyung77.workers.dev/bb-stock.html";
  // 현재 판정별 종목명 요약 (평가액 큰 순)
  const byV = v => d.results.filter(r => r.verdict === v).sort((a, b) => b.qty * b.price - a.qty * a.price);
  const names = (L, max) => L.slice(0, max).map(r => r.name || r.code).join(", ") + (L.length > max ? ` 외 ${L.length - max}` : "");
  const now = [];
  const vb = byV("추가매수"), vs = byV("추가매도"), vx = byV("전액매도");
  if (vb.length) now.push(`🔴 추가매수: ${names(vb, 15)}`);
  if (vs.length) now.push(`🔵 추가매도: ${names(vs, 15)}`);
  if (vx.length) now.push(`⚫ 전액매도(평가액 상위): ${names(vx, 10)}`);
  const tail = now.length ? ["", "<b>현재 판정</b>", ...now] : [];
  if (first) return [...head, "", `첫 판정 — ${d.total}종목 기준선 저장. ${wk ? "다음 주부터 지난주 대비" : "내일부터"} 판정이 바뀐 종목을 알립니다.`, ...tail, "", url].join("\n");
  const ch = d.results.filter(r => r.changed || r.isNew);
  if (!ch.length) return [...head, "", (wk ? "지난주 대비 판정 변경 없음 — 대기." : "판정 변경 없음 — 대기."), ...tail, "", url].join("\n");
  const line = r => {
    let act = "";
    if (r.verdict === "추가매수") act = ` → ${r.nextT}차 ${fmt(r.exQ)}주 (다음 ${fmt(r.buy2)}·${fmt(r.buy3)})`;
    else if (r.verdict === "추가매도") act = ` → ${fmt(r.exQ)}주 매도 (상단 ${fmt(r.sell2)})`;
    else if (r.verdict === "전액매도") act = ` → ${fmt(r.exQ)}주 전량`;
    return `${BBS_ICON[r.verdict]} <b>${nm(r)}</b> ${r.prev ? r.prev + "→" : "신규 "}${r.verdict}${act}\n   ${fmt(r.price)}원 · %B ${r.pb} · ${r.why}${r.pl != null ? ` · 손익 ${r.pl > 0 ? "+" : ""}${r.pl}%` : ""}`;
  };
  const lines = ch.slice(0, BBS.MAX_LINES).map(line);
  if (ch.length > BBS.MAX_LINES) lines.push(`…외 ${ch.length - BBS.MAX_LINES}종목: ${names(ch.slice(BBS.MAX_LINES), 20)}`);
  return [...head, `${wk ? "지난주 대비 " : ""}판정 변경 ${ch.length}종목`, "", ...lines, ...tail, "", url].join("\n");
}

async function handleBbStock(req, url, env, ctx) {
  const p = url.pathname.slice("/api/bbstock/".length).replace(/\/+$/, "");
  const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: JSON_HEADERS });
  try {
    if (p === "sync" && req.method === "POST") {
      if (!(await bbsTokenOk(req, env))) return J({ ok: false, error: "unauthorized" }, 401);
      const b = await req.json();
      const items = (b.holdings || []).map(h => ({ code: String(h.code).toUpperCase(), name: h.name || null,
        qty: +h.qty || 0, avg: +h.avg || 0, budget: +h.budget || null }))
        .filter(h => /^[0-9A-Z]{6}$/.test(h.code) && h.qty > 0);
      await bbsPut(env, "bbstock-holdings", { updated: kstNow(), source: b.source || null, settings: b.settings || {}, items });
      return J({ ok: true, holdings: items.length });
    }
    if (p === "run" && req.method === "POST") {   // 수동 실행(PC 스크립트용) — 한 묶음씩
      if (!(await bbsTokenOk(req, env))) return J({ ok: false, error: "unauthorized" }, 401);
      return J(await bbsStep(env, { force: url.searchParams.get("reset") === "1", notify: url.searchParams.get("notify") !== "0" }));
    }
    if (p === "judge") {   // 단건 계산(저장 없음) — 스킬·외부 호출용: ?code=005930&tf=week&avg=&qty=&budget=&stop=0.1
      const code = (url.searchParams.get("code") || "").toUpperCase();
      if (!/^[0-9A-Z]{6}$/.test(code)) return J({ ok: false, error: "code 6자리 필요" }, 400);
      const tf = url.searchParams.get("tf") === "day" ? "day" : "week";
      const n = k => parseFloat(url.searchParams.get(k) || "0") || 0;
      const opt = { stop: n("stop") || BBS.STOP, sq: url.searchParams.get("sq") !== "0", bull: url.searchParams.get("bull") !== "0", ch: url.searchParams.get("ch") === "1" };
      const rows = await bbsBars(code, tf, BBS_TF[tf].BARS);
      return J({ ok: true, tf, data: { code, ...bbsJudge(rows, { qty: n("qty"), avg: n("avg"), budget: n("budget") || null }, opt, tf) } });
    }
    if (p === "forecast") {   // 1~3주 예측(저장 없음): ?code=005930&tf=week|day|both&avg=&stop=0.1
      const code = (url.searchParams.get("code") || "").toUpperCase();
      if (!/^[0-9A-Z]{6}$/.test(code)) return J({ ok: false, error: "code 6자리 필요" }, 400);
      const q = url.searchParams.get("tf") || "both", tfs = q === "both" ? ["week", "day"] : [q === "day" ? "day" : "week"];
      const n = k => parseFloat(url.searchParams.get(k) || "0") || 0;
      const o = { avg: n("avg"), stop: n("stop") || BBS.STOP }, data = { code };
      for (const tf of tfs) { try { data[tf] = bbfForecast(await bbsBars(code, tf, BBS_TF[tf].BARS), tf, o); } catch (e) { data[tf] = { error: String(e && e.message || e).slice(0, 80) }; } }
      return J({ ok: true, data });
    }
    if (p === "status") {
      const st = await bbsGet(env, "bbstock-run");
      const H = await bbsGet(env, "bbstock-holdings");
      return J({ ok: true, day: st && st.day, cursor: st && st.cursor, done: st && st.done, total: H ? H.items.length : 0, holdings_updated: H && H.updated });
    }
    if (p === "result") {
      if (!(await bbsOwner(req, env))) return J({ ok: false, error: "owner only" }, 403);
      return J({ ok: true, data: await bbsGet(env, "bbstock-result") });
    }
    return J({ ok: false, error: "unknown endpoint" }, 404);
  } catch (e) { return J({ ok: false, error: String(e) }, 500); }
}

export default {
  async scheduled(event, env, ctx) {
    // 서버 자동 수집(18:00~18:56 KST, 8분 간격 단계 실행) — 기존 마감 작업과 분리
    // 실행 기록(최근 40건) — 크론이 실제로 도는지 /api/collect/cronlog 로 확인
    ctx.waitUntil((async () => { try { const k = "cron:log"; const a = JSON.parse((await env.GAUGE_KV.get(k)) || "[]");
      a.unshift({ cron: event.cron, at: new Date(event.scheduledTime || Date.now()).toISOString() });
      await env.GAUGE_KV.put(k, JSON.stringify(a.slice(0, 40))); } catch (e) {} })());
    // ETF 7종 추세 전략 — 평일 16:35 KST 전용(16:00 마감 작업과 분리해 서브요청 한도를 나눈다). 신호가 바뀐 월말에만 텔레그램
    { const t = new Date(event.scheduledTime || Date.now());
      if (t.getUTCHours() === 7 && t.getUTCMinutes() >= 30) {
        if (t.getUTCDay() >= 1 && t.getUTCDay() <= 5) ctx.waitUntil(etDaily(env).catch(e => console.log("etf-trend", e && e.message)));
        return; } }
    // 보유종목 주간 볼린저 판정 — 금요일 UTC 8시대(17:00~17:56 KST) 7분 간격 단계 실행(크론이 금요일만 울림)
    if (new Date(event.scheduledTime || Date.now()).getUTCHours() === 8) {
      ctx.waitUntil(bbsStep(env).catch(e => console.log("bbstock", e && e.message))); return; }
    // 크론 문자열 표기가 대시보드에서 바뀌어도 동작하도록 시각(UTC 9시대)으로도 판별
    if (event.cron === COL_CRON || new Date(event.scheduledTime || Date.now()).getUTCHours() === 9) {
      ctx.waitUntil(collectStep(env).catch(e => console.log("collect", e && e.message))); return; }
    // UTC 4시 = 13:00 KST(장중 참고, 평일만) / UTC 7시 = 16:00 KST(종가 확정, 매일)
    const now = new Date();
    const utcH = now.getUTCHours();
    const day = now.getUTCDay();
    const weekday = day >= 1 && day <= 5;
    const session = utcH < 6 ? "intraday" : "close";
    if (session === "close") {
      // 시장 온도계는 거래일 16:00 KST 1회만, 코인 온도계는 주말 포함 매일 16:00 KST
      if (weekday) ctx.waitUntil(updateGauge(env));
      ctx.waitUntil(updateCryptoGauge(env));
      // 산업별 1·2등 대표주 — 현재가·등락률·시총·업종 히스토리 매일 갱신(휴장일은 같은 날짜 덮어쓰기)
      ctx.waitUntil(ldDaily(env).catch(e => console.log("leaders", e && e.message)));
    }
    if (weekday) ctx.waitUntil(slRefresh(env, { notify: true, session }));
    // 매주 월요일 16:00 KST — 회원 보유종목 주간 집계 텔레그램
    if (session === "close" && day === 1) ctx.waitUntil(authWatchlistTelegram(env, "주간 집계").catch(() => {}));
  },

  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    // ── 무료 회원제: 인증 API + 전체 페이지 잠금 게이트 (api/data 경로는 게이트 제외) ──
    if (url.pathname.startsWith("/api/auth/")) {
      return authHandle(req, url, env, ctx);
    }
    const authRedir = await authGate(req, url, env);
    if (authRedir) return authRedir;

    // 매도 판정·결재·논거 보드 — 본인 로그인(또는 게시 토큰) 전용, 그 외에는 날짜만 담은 축약본
    {
      const pr = await privGate(req, url, env, ctx);
      if (pr) return pr;
    }

    // Trend Insight AI — 소유자 전용 대화형 두뇌 조회 (읽기 전용)
    if (url.pathname.startsWith("/api/chat")) {
      return aiHandle(req, url, env, ctx);
    }

    // Phase 2 로컬 브리지 — 무거운 계산 작업 큐
    if (url.pathname.startsWith("/api/jobs")) {
      return jobsHandle(req, url, env, ctx);
    }

    if (url.pathname.startsWith("/api/todo/")) {
      return tdHandle(req, url, env, ctx);
    }

    if (url.pathname.startsWith("/api/risk/")) {
      return handleRisk(req, url, env);
    }

    if (url.pathname.startsWith("/api/bbstock/")) {
      return handleBbStock(req, url, env, ctx);
    }
    if (url.pathname.startsWith("/api/stoploss/")) {
      return handleStopLoss(req, url, env);
    }

    if (url.pathname.startsWith("/api/journal/")) {
      return handleJournal(req, url, env, ctx);
    }

    if (url.pathname === "/data/stoploss.json") {
      const v = await env.GAUGE_KV.get("stoploss-result");
      return new Response(v || JSON.stringify({ ok: false, error: "아직 점검 결과가 없습니다. 새로 점검을 실행하세요." }),
        { headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/sector-flow/token" && req.method === "POST") {
      return sfPushToken(req, env);
    }

    if (url.pathname === "/api/sector-flow/push-data" && req.method === "POST") {
      return sfPushData(req, env);
    }

    if (url.pathname.startsWith("/api/sector-flow/")) {
      return sfHandle(req, url, env);
    }

    if (url.pathname === "/data/sector-flow-live.json") {
      const v = await env.GAUGE_KV.get("sector-flow-live");
      return new Response(v || JSON.stringify({ ok: false, error: "라이브 스냅샷 없음" }), { headers: JSON_HEADERS });
    }

    if (url.pathname.startsWith("/api/supply/")) {
      return handleSupply(req, url, env, ctx);
    }

    if (url.pathname.startsWith("/api/masters/dart/")) {
      return handleMastersDart(req, url, env);
    }
    if (url.pathname.startsWith("/api/masters/fund/")) {
      const mcode = url.pathname.slice("/api/masters/fund/".length).replace(/[^0-9A-Za-z]/g, "");
      try {
        const mr = await fetch(`https://m.stock.naver.com/api/stock/${mcode}/integration`, { headers: CK_HEADERS });
        if (!mr.ok) throw new Error(`fund HTTP ${mr.status}`);
        const mj = await mr.json();
        const minfo = {};
        for (const x of mj.totalInfos || []) minfo[x.code] = x.value;
        return new Response(JSON.stringify({ ok: true, data: { code: mcode, name: mj.stockName || null, info: minfo } }), { headers: JSON_HEADERS });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 502, headers: JSON_HEADERS });
      }
    }
    if (url.pathname.startsWith("/api/cockpit/")) {
      return handleCockpit(req, url, ctx);
    }
    if (url.pathname.startsWith("/api/wl-signal/")) {
      return handleWlSignal(req, url, env, ctx);
    }

    if (url.pathname.startsWith("/api/entry/")) {
      return handleEntry(req, url, ctx);
    }

    if (url.pathname.startsWith("/api/forensic/")) {
      return handleForensic(req, url, env);
    }

    if (url.pathname === "/api/gauge-refresh-request" && req.method === "POST") {
      // 홈 "일괄 갱신 요청" 버튼: ① 시장 온도계 즉시 서버 갱신 ② 나머지는 텔레그램으로 Claude 처리 요청
      const stamp = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
      ctx.waitUntil(updateGauge(env));
      ctx.waitUntil(updateCryptoGauge(env));
      ctx.waitUntil(slTelegram(env,
        "\uD83C\uDF21 <b>\uC628\uB3C4\uACC4 \uC77C\uAD04 \uAC31\uC2E0 \uC694\uCCAD</b>\n" +
        "\uC2DC\uC7A5\u00B7\uCF54\uC778 \uC628\uB3C4\uACC4\uB294 \uC989\uC2DC \uAC31\uC2E0\uC744 \uC2DC\uC791\uD588\uC2B5\uB2C8\uB2E4.\n" +
        "\uAC70\uC2DC\u00B7\uAD70\uC911\uC2EC\uB9AC\u00B7\uC608\uC218\uAE08\uC740 Cowork\uC5D0\uC11C\n" +
        "<code>\uC628\uB3C4\uACC4 \uAC31\uC2E0 \uD050 \uCC98\uB9AC\uD574\uC918</code> \uB77C\uACE0 \uC785\uB825\uD558\uBA74 \uCC98\uB9AC\uB429\uB2C8\uB2E4.\n" +
        "\uC694\uCCAD \uC2DC\uAC01: " + stamp + " KST"));
      return new Response(JSON.stringify({ ok: true, requested_at: stamp }), { headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/refresh-gauge") {
      try {
        const d = await updateGauge(env);
        const summary = {};
        for (const ix of GAUGE_INDICES) {
          if (d[ix.key]) summary[ix.key] = { date: d[ix.key].date, score: d[ix.key].score, zone: d[ix.key].zone };
        }
        return new Response(JSON.stringify({
          ok: true, updated: d.updated, as_of: d.kospi?.date ?? null,
          indices: summary, warnings: d.warnings ?? null,
        }), { headers: JSON_HEADERS });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/data/watchlist-all.json") {
      try {
        await authEnsureTables(env);
        const rows = await env.RISK_DB.prepare(
          "SELECT code, name, COUNT(*) AS holders, MAX(added_at) AS last_added FROM site_watchlist GROUP BY code ORDER BY holders DESC, last_added DESC").all();
        return new Response(JSON.stringify({ ok: true, updated: new Date().toISOString(), stocks: rows.results }), { headers: JSON_HEADERS });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/data/watchlist-top.json") {
      const cached = await env.GAUGE_KV.get("wl-top-cache");
      if (cached) return new Response(cached, { headers: JSON_HEADERS });
      try {
        const s = await authWatchlistStats(env);
        const body = JSON.stringify({
          ok: true, updated: new Date().toISOString(), members: s.members,
          top: s.top.slice(0, 10).map(t => ({ code: t.code, name: t.name, holders: t.holders })),
        });
        await env.GAUGE_KV.put("wl-top-cache", body, { expirationTtl: 600 });
        return new Response(body, { headers: JSON_HEADERS });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/data/market-gauge.json") {
      const v = await env.GAUGE_KV.get("market-gauge");
      if (v) return new Response(v, { headers: JSON_HEADERS });
    }

    if (url.pathname === "/data/crypto-gauge.json") {
      const v = await env.GAUGE_KV.get("crypto-gauge");
      if (v) return new Response(v, { headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/refresh-crypto-gauge") {
      try {
        const d = await updateCryptoGauge(env);
        const summary = {};
        for (const c of CRYPTO_COINS) {
          const h = d.coins[c.sym] && d.coins[c.sym].history;
          if (h && h.length) {
            const s = h[h.length - 1];
            summary[c.sym] = { date: s.date, score: s.score, zone: s.zone, kimchi_pct: s.kimchi_pct ?? null, verdict: s.entry ? s.entry.verdict : null };
          }
        }
        return new Response(JSON.stringify({ ok: true, updated: d.updated, coins: summary, warnings: d.warnings ?? null }), { headers: JSON_HEADERS });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
      }
    }

    // 3단계: 매물대 서버 계산 · 종목 즉석 조회 · SOTP 부품표 저장 · 메모/댓글
    if (url.pathname.startsWith("/api/vp/") || url.pathname.startsWith("/api/stock/") || url.pathname === "/api/user/sotp" ||
        url.pathname.startsWith("/api/user/sotp/") || url.pathname === "/api/comments" || url.pathname.startsWith("/api/comments/")) {
      return handleStage3(req, url, env, ctx);
    }
    if (url.pathname.startsWith("/api/collect/")) {
      return handleCollect(req, url, env, ctx);
    }

    // 보드 데이터 동적 레이어 — API 게시본(KV)이 있으면 재배포 없이 즉시 서빙
    if (url.pathname.startsWith("/api/board/") || url.pathname === "/api/board") {
      return handleBoard(req, url, env, ctx);
    }
    {
      const bm = url.pathname.match(/^\/data\/([a-z0-9][a-z0-9-]{0,59})\.json$/);
      if (bm && (req.method === "GET" || req.method === "HEAD")) {
        const r = await boardServe(req, url, env, ctx, bm[1]).catch(() => null);
        if (r) return r;
      }
    }

    if (url.pathname.startsWith("/api/receipts/")) {
      return handleReceipts(req, url, env, ctx);
    }

    if (url.pathname.startsWith("/api/vpq/")) {
      return handleVpq(req, url, env, ctx);
    }

    if (url.pathname.startsWith("/api/reports/")) {
      return handleReports(req, url, env, ctx);
    }

    if (url.pathname.startsWith("/api/skillrun/")) {
      return handleSkillrun(req, url, env, ctx);
    }

    // 최신 글 삭제(숨김) — 운영자 전용 API. 목록 조회만 공개(홈 카드 필터용)
    if (url.pathname.startsWith("/api/posts/")) {
      return handlePostsHidden(req, url, env);
    }

    // 삭제(숨김)된 글의 상세 페이지·PDF는 운영자 외에는 410 안내로 막는다
    {
      const pm = url.pathname.match(/^\/posts\/([^\/]+)\.(html|pdf)$/);
      if (pm) {
        const slug = decodeURIComponent(pm[1]);
        if ((await postsHiddenSlugs(env)).has(slug) && !(await bbsOwner(req, env))) {
          return new Response(POSTS_GONE_HTML, { status: 410, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
        }
      }
    }

    const assetRes = await env.ASSETS.fetch(req);

    // PDF를 주소창/링크로 직접 열면(모바일에서 흔함) 브라우저 기본 PDF 화면으로 넘어가
    // 우리 HTML이 사라져 뒤로·홈 버튼이 없어진다. 최상위 이동이면 뒤로/홈 바 + 자체 뷰어가
    // 붙은 HTML로 감싸 돌려준다. ?raw=1 이면 원본 PDF를 그대로 준다(다운로드·뷰어 fetch용).
    if ((assetRes.headers.get("content-type") || "").includes("application/pdf") && assetRes.status === 200) {
      // ?dl=1 : 다운로드 전용 — 첨부파일로 내려 화면에 인라인 표시되지 않게 한다
      if (url.searchParams.has("dl")) {
        const fn = decodeURIComponent(url.pathname.split("/").pop() || "report.pdf");
        const h = new Headers(assetRes.headers);
        h.set("content-disposition", `attachment; filename="${fn.replace(/"/g, "")}"`);
        return new Response(assetRes.body, { status: 200, headers: h });
      }
      // ?raw=1 : 원본 PDF 바이트 (내장 뷰어 PDF.js·iframe 전용)
      if (url.searchParams.has("raw")) return assetRes;
      // 그 외 PDF 주소는 무조건 뒤로/홈 바 + 내장 뷰어가 달린 래퍼 HTML.
      // 헤더 판별(sec-fetch/accept)은 iOS Safari·서비스워커 경유 시 신뢰할 수 없어 쓰지 않는다.
      return pdfWrapperPage(url);
    }

    if ((assetRes.headers.get("content-type") || "").includes("text/html")) {
      const isPost = url.pathname.startsWith("/posts/");
      const isHome = url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/start.html" || url.pathname === "/start"; // 스타트 페이지도 홈처럼 플로팅 내비·위젯 미주입
      const isPdfView = url.pathname === "/research-digest.html" || url.pathname === "/crypto-report.html";
      const htmlOut = new HTMLRewriter().on("head", {
        element(el) {
          el.append(`<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token": "33e842c948b94e4787347cd2487af700"}'></script>`, { html: true });
          // 돈의 흐름: 업종 행방 표에 대표 종목 표시 (페이지는 PC에서 매번 새로 만들어지므로 여기서 주입해야 유지된다)
          if (/^\/money-flow(\.html)?$/.test(url.pathname)) el.append(`<script defer src="/money-flow-reps.js?v=2026123001"></script>`, { html: true });
          // 리포트 페이지에는 종목 도구 연결 위젯을 자동 주입 (기존·신규 게시물 공통)
          if (isPost) el.append(`<script defer src="/post-tools.js?v=2026080802"></script>`, { html: true });
          // 리포트·PDF 뷰어 페이지에는 뒤로/홈 내비를 자동 주입 (상단 고정 + 우하단 플로팅)
          if (isPost || isPdfView) el.append(`<script defer src="/post-nav.js?v=2026100501"></script>`, { html: true });
          // PDF는 페이지 안에서 직접 렌더링 (iOS Safari가 PDF 주소로 통째 이동하는 것을 방지)
          if (isPost || isPdfView) el.append(`<script defer src="/pdf-viewer.js?v=2026080802"></script>`, { html: true });
          // 홈 포함 모든 페이지에 뒤로 ← / 앞으로 → 화살표 내비 주입 (좌하단)
          el.append(`<script defer src="/history-nav.js?v=2026112601"></script>`, { html: true });
          // 홈을 제외한 모든 페이지에 공용 플로팅 내비 주입
          if (!isHome) el.append(`<script defer src="/site-nav.js?v=2027010201"></script>`, { html: true });
          // 3단계 공용 위젯(종목 즉석 조회 패널·메모/댓글·SOTP 동기화) — 홈·로그인 화면 제외
          if (!isHome && !/^\/(login|signup|terms)(\.html)?$/.test(url.pathname)) el.append(`<script defer src="/ti-widgets.js?v=2026100201"></script>`, { html: true });
        }
      }).transform(assetRes);
      // 기본 보안 헤더 (MIME 스니핑 방지 · 외부로 나가는 리퍼러 최소화)
      const secH = new Headers(htmlOut.headers);
      secH.set("x-content-type-options", "nosniff");
      secH.set("referrer-policy", "strict-origin-when-cross-origin");
      return new Response(htmlOut.body, { status: htmlOut.status, statusText: htmlOut.statusText, headers: secH });
    }
    return assetRes;
  },
};

/* ═══════════════════ 수급 콕핏 (/api/supply/*) ═══════════════════
   영웅문4 수급분석툴 방법론: 매집수량 = 누적순매수 - 역대최저점(최대분산),
   매집고점 = max(매집수량, -최저점), 분산비율 = 매집수량/매집고점.
   데이터: 키움 REST ka10059 (키는 D1 app_config, 토큰은 KV 캐시) */

const SUP_CATS = ["개인","외국인","기관계","금융투자","보험","투신","기타금융","은행","연기금","사모펀드","국가","기타법인","내외국인"];
const SUP_FIELDS = { 개인:"ind_invsr", 외국인:"frgnr_invsr", 기관계:"orgn", 금융투자:"fnnc_invt",
  보험:"insrnc", 투신:"invtrt", 기타금융:"etc_fnnc", 은행:"bank", 연기금:"penfnd_etc",
  사모펀드:"samo_fund", 국가:"natn", 기타법인:"etc_corp", 내외국인:"natfor" };
const SUP_FORCE = ["외국인","금융투자","보험","투신","기타금융","은행","연기금","사모펀드","국가","기타법인"];

function supNum(v) {
  if (v == null) return 0;
  const n = parseFloat(String(v).replace(/,/g, "").replace(/^\+/, ""));
  return isNaN(n) ? 0 : n;
}

async function supToken(env) {
  const cached = await env.GAUGE_KV.get("kiwoom-token");
  if (cached) return cached;
  const rs = await env.RISK_DB.prepare(
    "SELECT k,v FROM app_config WHERE k IN ('kiwoom_app_key','kiwoom_secret_key')").all();
  const kv = {};
  for (const r of rs.results) kv[r.k] = r.v;
  if (!kv.kiwoom_app_key || !kv.kiwoom_secret_key) throw new Error("키움 앱키 미설정 (D1 app_config)");
  const r = await fetch("https://api.kiwoom.com/oauth2/token", {
    method: "POST", headers: { "content-type": "application/json;charset=UTF-8" },
    body: JSON.stringify({ grant_type: "client_credentials", appkey: kv.kiwoom_app_key, secretkey: kv.kiwoom_secret_key }),
  });
  const j = await r.json();
  if (!j.token) {
    // 지정단말기 인증 등으로 워커에서 발급 불가 → 로컬 스킬이 밀어넣은 토큰 폴백
    const t = await env.RISK_DB.prepare("SELECT v FROM app_config WHERE k='kiwoom_token'").first();
    const exp = await env.RISK_DB.prepare("SELECT v FROM app_config WHERE k='kiwoom_token_exp'").first();
    if (t && t.v && exp && Number(exp.v) > Date.now() + 60e3) {
      const ttl = Math.max(60, Math.min(3600 * 20, Math.floor((Number(exp.v) - Date.now()) / 1000)));
      await env.GAUGE_KV.put("kiwoom-token", t.v, { expirationTtl: ttl });
      return t.v;
    }
    throw new Error("키움 토큰 발급 실패: " + (j.return_msg || r.status) +
      " — 로컬 저장 토큰도 없거나 만료. Claude에서 '업종 수급 업데이트'를 실행하면 토큰이 갱신됩니다.");
  }
  await env.GAUGE_KV.put("kiwoom-token", j.token, { expirationTtl: 3600 * 20 });
  return j.token;
}

async function supFetchFlows(code, fromYmd, env) {
  const token = await supToken(env);
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, "");
  const byDate = {};
  let contYn = "N", nextKey = "", pages = 0;
  while (pages < 30) {
    const h = { "content-type": "application/json;charset=UTF-8", authorization: "Bearer " + token, "api-id": "ka10059" };
    if (contYn === "Y") { h["cont-yn"] = "Y"; h["next-key"] = nextKey; }
    const r = await fetch("https://api.kiwoom.com/api/dostk/stkinfo", {
      method: "POST", headers: h,
      body: JSON.stringify({ dt: today, stk_cd: code, amt_qty_tp: "2", trde_tp: "0", unit_tp: "1" }),
    });
    if (!r.ok) throw new Error("ka10059 HTTP " + r.status);
    const j = await r.json();
    const list = j.stk_invsr_orgn || [];
    if (String(j.return_code ?? "0") !== "0" && !list.length) throw new Error("ka10059: " + (j.return_msg || "오류"));
    let oldest = null;
    for (const row of list) {
      const d = String(row.dt || "").replace(/-/g, "").slice(0, 8);
      if (d.length !== 8) continue;
      oldest = d;
      if (d < fromYmd || byDate[d]) continue;
      const rec = { date: d, close: Math.abs(supNum(row.cur_prc)), volume: supNum(row.acc_trde_qty) };
      for (const c of SUP_CATS) rec[c] = supNum(row[SUP_FIELDS[c]]);
      byDate[d] = rec;
    }
    contYn = r.headers.get("cont-yn") || "N";
    nextKey = r.headers.get("next-key") || "";
    pages++;
    if (contYn !== "Y" || !list.length || (oldest && oldest < fromYmd)) break;
  }
  return Object.keys(byDate).sort().map(k => byDate[k]);
}

function supMetrics(net) {
  let s = 0;
  const cum = net.map(v => (s += v));
  let low = 0;
  for (const c of cum) if (c < low) low = c;
  const acc = cum.map(c => Math.round(c - low));
  let peak = -low;
  for (const a of acc) if (a > peak) peak = a;
  const cur = acc.length ? acc[acc.length - 1] : 0;
  const avg = (arr, n) => { const t = arr.slice(-n); return t.length ? t.reduce((x, y) => x + y, 0) / t.length : 0; };
  const sum = (arr, n) => arr.slice(-n).reduce((x, y) => x + y, 0);
  const a5 = avg(acc, 5), a20 = avg(acc, 20), a60 = avg(acc, 60), s20 = sum(net, 20);
  const trend = (a5 >= a20 && a20 >= a60 && s20 > 0) ? "매집" : (a5 <= a20 && a20 <= a60 && s20 < 0) ? "분산" : "중립";
  return { cum: Math.round(s), acc: cur, peak: Math.round(peak),
    disp: peak > 0 ? +(cur / peak).toFixed(4) : null, capacity: Math.round(peak - cur),
    n5: Math.round(sum(net, 5)), n20: Math.round(s20), n60: Math.round(sum(net, 60)), trend, _acc: acc };
}

async function handleSupply(req, url, env, ctx) {
  try {
    // ── 분석 요청 큐 ──
    if (url.pathname === "/api/supply/requests") {
      const v = await env.GAUGE_KV.get("supply-requests");
      return new Response(v || "[]", { headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/supply/request" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const code = String(b.code || "").replace(/[^0-9A-Za-z]/g, "");
      const name = String(b.name || "").slice(0, 30);
      if (code.length !== 6) return new Response(JSON.stringify({ ok: false, error: "코드 오류" }), { status: 400, headers: JSON_HEADERS });
      let list = JSON.parse((await env.GAUGE_KV.get("supply-requests")) || "[]");
      if (!list.some(x => x.code === code)) {
        list.push({ code, name, ts: new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16) });
        list = list.slice(-50);
        await env.GAUGE_KV.put("supply-requests", JSON.stringify(list));
      }
      return new Response(JSON.stringify({ ok: true, queued: list.length }), { headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/supply/request-done") {
      const code = (url.searchParams.get("code") || "").replace(/[^0-9A-Za-z]/g, "");
      let list = JSON.parse((await env.GAUGE_KV.get("supply-requests")) || "[]");
      list = list.filter(x => x.code !== code);
      await env.GAUGE_KV.put("supply-requests", JSON.stringify(list));
      return new Response(JSON.stringify({ ok: true, remaining: list.length }), { headers: JSON_HEADERS });
    }
    const m = url.pathname.match(/^\/api\/supply\/analyze\/([0-9A-Za-z]{6})$/);
    if (!m) return new Response(JSON.stringify({ ok: false, error: "경로: /api/supply/analyze/{6자리코드}?years=3" }),
      { status: 404, headers: JSON_HEADERS });
    const code = m[1];
    const years = Math.min(Math.max(parseInt(url.searchParams.get("years") || "3", 10) || 3, 1), 10);
    const refresh = url.searchParams.get("refresh") === "1";
    const kvKey = `supply:${code}:${years}`;
    if (!refresh) {
      const hit = await env.GAUGE_KV.get(kvKey);
      if (hit) return new Response(hit, { headers: JSON_HEADERS });
    }
    const fromD = new Date(Date.now() + 9 * 3600e3);
    fromD.setFullYear(fromD.getFullYear() - years);
    const fromYmd = fromD.toISOString().slice(0, 10).replace(/-/g, "");
    const rows = await supFetchFlows(code, fromYmd, env);
    if (rows.length < 60) throw new Error(`데이터 부족 (${rows.length}일)`);
    const nets = {};
    for (const c of SUP_CATS) nets[c] = rows.map(r => r[c]);
    nets["세력합"] = rows.map(r => SUP_FORCE.reduce((s, c) => s + r[c], 0));
    const cats = {}, accSeries = {};
    for (const [c, net] of Object.entries(nets)) {
      const mt = supMetrics(net);
      accSeries[c] = mt._acc;
      delete mt._acc;
      cats[c] = mt;
    }
    const share = SUP_CATS.filter(c => c !== "기관계");
    const tp = share.reduce((s, c) => s + cats[c].peak, 0) || 1;
    const tc = share.reduce((s, c) => s + cats[c].acc, 0) || 1;
    for (const c of share) {
      cats[c].leadShare = +(cats[c].peak / tp).toFixed(4);
      cats[c].holdShare = +(cats[c].acc / tc).toFixed(4);
    }
    const splits = [];
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i].close / (rows[i - 1].close || 1);
      if (rows[i - 1].close > 0 && (r < 0.55 || r > 1.45)) splits.push(rows[i].date);
    }
    const kstH = new Date(Date.now() + 9 * 3600e3).getUTCHours();
    const intraday = kstH >= 9 && kstH < 16;
    const out = JSON.stringify({
      ok: true, code, years, asof: rows[rows.length - 1].date, close: rows[rows.length - 1].close,
      days: rows.length, intraday, splits, categories: cats,
      series: { dates: rows.map(r => r.date), close: rows.map(r => r.close),
        개인: accSeries["개인"], 세력합: accSeries["세력합"], 외국인: accSeries["외국인"],
        기관계: accSeries["기관계"], 연기금: accSeries["연기금"], 사모펀드: accSeries["사모펀드"],
        금융투자: accSeries["금융투자"], 투신: accSeries["투신"] },
    });
    ctx.waitUntil(env.GAUGE_KV.put(kvKey, out, { expirationTtl: intraday ? 900 : 21600 }));
    return new Response(out, { headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e.message || e) }),
      { status: 500, headers: JSON_HEADERS });
  }
}


/* ═══════════════════ 업종 수급 (/api/sector-flow/*) ═══════════════════
   sector-flow.html의 [최신 데이터 갱신] 버튼용.
   ka20006(업종 일봉: 거래일 달력+지수) + ka10051(업종별 투자자 순매수, 억원)로
   since 이후 거래일의 종합(KOSPI/KOSDAQ) 데이터를 반환하고 KV에 스냅샷 저장.
   ※ 엑셀 파일 갱신은 로컬 sector-flow 스킬 담당 — 여기는 차트 라이브 갱신 전용. */

const SF_MKTS = {
  kospi: { mrkt_tp: "0", inds_cd: "001", total: "종합(KOSPI)" },
  kosdaq: { mrkt_tp: "1", inds_cd: "101", total: "종합(KOSDAQ)" },
};

async function sfKiwoom(path, apiId, body, token) {
  const r = await fetch("https://api.kiwoom.com" + path, {
    method: "POST",
    headers: { "content-type": "application/json;charset=UTF-8", authorization: "Bearer " + token, "api-id": apiId },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (String(j.return_code) !== "0") throw new Error(apiId + " 오류: " + (j.return_msg || r.status));
  return j;
}

async function sfHandle(req, url, env) {
  if (!url.pathname.endsWith("/refresh")) {
    return new Response(JSON.stringify({ ok: false, error: "unknown endpoint" }), { status: 404, headers: JSON_HEADERS });
  }
  try {
    const token = await supToken(env);
    const todayKst = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, "");
    const since = (url.searchParams.get("since") || "").replace(/[^0-9]/g, "");
    const out = {};
    for (const [key, mkt] of Object.entries(SF_MKTS)) {
      const chart = await sfKiwoom("/api/dostk/chart", "ka20006", { inds_cd: mkt.inds_cd, base_dt: todayKst }, token);
      const idx = {};
      for (const b of chart.inds_dt_pole_qry || []) {
        if (b.dt) idx[b.dt] = Math.abs(supNum(b.cur_prc)) / 100;
      }
      let days = Object.keys(idx).sort();
      const s = since || days[days.length - 1];
      days = days.filter(d => d >= s).slice(-15);
      const rows = [];
      for (const d of days) {
        const j = await sfKiwoom("/api/dostk/sect", "ka10051",
          { mrkt_tp: mkt.mrkt_tp, amt_qty_tp: "0", base_dt: d, stex_tp: "3" }, token);
        const t = (j.inds_netprps || []).find(x => (x.inds_nm || "").trim() === mkt.total);
        if (!t) continue;
        rows.push({
          dt: d,
          ind: Math.round(supNum(t.ind_netprps)),
          frgnr: Math.round(supNum(t.frgnr_netprps)),
          orgn: Math.round(supNum(t.orgn_netprps)),
          index: idx[d] || null,
        });
      }
      out[key] = rows;
    }
    const payload = JSON.stringify({
      ok: true,
      updated: new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " "),
      markets: out,
    });
    await env.GAUGE_KV.put("sector-flow-live", payload, { expirationTtl: 86400 * 5 });
    return new Response(payload, { headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e && e.stack || e) }), { headers: JSON_HEADERS });
  }
}

/* 로컬 스킬이 발급한 키움 토큰을 저장 (지정단말기 인증 우회용).
   POST /api/sector-flow/token  {secret, token, expires_at(ms epoch)} */
async function sfPushToken(req, env) {
  try {
    const b = await req.json();
    const sec = await env.RISK_DB.prepare("SELECT v FROM app_config WHERE k='sf_push_secret'").first();
    if (!sec || !b.secret || b.secret !== sec.v) {
      return new Response(JSON.stringify({ ok: false, error: "인증 실패" }), { status: 403, headers: JSON_HEADERS });
    }
    if (!b.token) return new Response(JSON.stringify({ ok: false, error: "token 누락" }), { status: 400, headers: JSON_HEADERS });
    const exp = Number(b.expires_at) || (Date.now() + 3600e3 * 20);
    await env.RISK_DB.prepare("INSERT INTO app_config (k,v) VALUES ('kiwoom_token', ?1) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(String(b.token)).run();
    await env.RISK_DB.prepare("INSERT INTO app_config (k,v) VALUES ('kiwoom_token_exp', ?1) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(String(exp)).run();
    const ttl = Math.max(60, Math.min(3600 * 20, Math.floor((exp - Date.now()) / 1000)));
    await env.GAUGE_KV.put("kiwoom-token", String(b.token), { expirationTtl: ttl });
    return new Response(JSON.stringify({ ok: true, expires_at: exp }), { headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
  }
}

/* 로컬 스킬이 갱신한 수급 데이터 스냅샷 저장 — 페이지 로드 시 자동 병합됨.
   POST /api/sector-flow/push-data  {secret, updated, markets:{kospi:[...],kosdaq:[...]}} */
async function sfPushData(req, env) {
  try {
    const b = await req.json();
    const sec = await env.RISK_DB.prepare("SELECT v FROM app_config WHERE k='sf_push_secret'").first();
    if (!sec || !b.secret || b.secret !== sec.v) {
      return new Response(JSON.stringify({ ok: false, error: "인증 실패" }), { status: 403, headers: JSON_HEADERS });
    }
    if (!b.markets || !b.markets.kospi || !b.markets.kosdaq) {
      return new Response(JSON.stringify({ ok: false, error: "markets 누락" }), { status: 400, headers: JSON_HEADERS });
    }
    const payload = JSON.stringify({
      ok: true,
      updated: b.updated || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " "),
      markets: { kospi: b.markets.kospi, kosdaq: b.markets.kosdaq },
      source: "skill",
    });
    await env.GAUGE_KV.put("sector-flow-live", payload, { expirationTtl: 86400 * 7 });
    return new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
  }
}

/* ═══════════════ 증권사 리포트 요약 요청 큐 (/api/reports/*) ═══════════════
   report-summary.html: 종목 검색 → 게시된 요약이 없으면 요청 등록(KV 큐).
   로컬 Claude 정기 작업이 requests를 수거해 최근 6개월 증권사 리포트를
   수집·요약(PDF 5장 이내)해 게시한 뒤 complete로 큐에서 제거한다. */

const RQ_KEY = "report-requests";

async function rqLoad(env) {
  try { return JSON.parse((await env.GAUGE_KV.get(RQ_KEY)) || "[]"); } catch (e) { return []; }
}

async function handleReports(req, url, env, ctx) {
  const p = url.pathname.slice("/api/reports/".length);
  try {
    if (p === "requests") {
      const list = await rqLoad(env);
      return new Response(JSON.stringify({ ok: true, requests: list }), { headers: JSON_HEADERS });
    }
    if (p === "request" && req.method === "POST") {
      const b = await req.json();
      const code = String(b.code || "").replace(/[^0-9A-Za-z]/g, "");
      const name = String(b.name || "").trim().slice(0, 40);
      if (!/^\d{6}$/.test(code) || !name) {
        return new Response(JSON.stringify({ ok: false, error: "code(6자리)와 name이 필요합니다" }), { status: 400, headers: JSON_HEADERS });
      }
      const list = await rqLoad(env);
      if (list.find(x => x.code === code)) {
        return new Response(JSON.stringify({ ok: true, dup: true, message: "이미 대기 중인 요청입니다." }), { headers: JSON_HEADERS });
      }
      if (list.length >= 20) {
        return new Response(JSON.stringify({ ok: false, error: "대기 요청이 가득 찼습니다(20건)." }), { status: 429, headers: JSON_HEADERS });
      }
      list.push({ code, name, market: String(b.market || "").slice(0, 12), requested_at: kstNow(), status: "pending" });
      await env.GAUGE_KV.put(RQ_KEY, JSON.stringify(list));
      ctx.waitUntil(slTelegram(env,
        `📝 <b>리포트 요약 요청</b>\n${name}(${code})\n정기 작업이 자동 처리합니다. 바로 처리하려면 Cowork에서 "리포트 요약 큐 처리해줘"라고 말하세요.`));
      return new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS });
    }
    if (p === "complete" && req.method === "POST") {
      const b = await req.json();
      const sec = await env.RISK_DB.prepare("SELECT v FROM app_config WHERE k='report_secret'").first();
      if (!sec || !b.secret || b.secret !== sec.v) {
        return new Response(JSON.stringify({ ok: false, error: "인증 실패" }), { status: 403, headers: JSON_HEADERS });
      }
      const code = String(b.code || "");
      const list = await rqLoad(env);
      const next = list.filter(x => x.code !== code);
      await env.GAUGE_KV.put(RQ_KEY, JSON.stringify(next));
      return new Response(JSON.stringify({ ok: true, removed: list.length - next.length }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ ok: false, error: "unknown endpoint" }), { status: 404, headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
  }
}

// redeploy trigger: force build of HEAD (tolerant inflater)

/* ═══════════════ 매물대 분석 요청 큐 (/api/vpq/*) ═══════════════
   volume-profile.html: 모바일에서 종목을 보다 "분석 요청" 버튼 → KV 큐 적재.
   로컬 Claude(volume-profile 스킬)가 "매물대 큐 처리해줘"로 수거해 매물대 +
   가격대별 투자자 순매수를 분석·게시하고 clear로 큐를 비운다.
   인증은 receipts와 동일하게 report_secret 재사용. */

const VPQ_KEY = "vp-queue";

async function vpqList(env) {
  try { return JSON.parse((await env.GAUGE_KV.get(VPQ_KEY)) || "[]"); } catch (e) { return []; }
}

async function handleVpq(req, url, env, ctx) {
  const p = url.pathname.slice("/api/vpq/".length);
  const bad = (msg, code) => new Response(JSON.stringify({ ok: false, error: msg }), { status: code || 400, headers: JSON_HEADERS });
  try {
    if (p === "queue") {
      return new Response(JSON.stringify({ ok: true, requests: await vpqList(env) }), { headers: JSON_HEADERS });
    }
    if (p === "add" && req.method === "POST") {
      const b = await req.json();
      const code = String(b.code || "").replace(/[^0-9A-Za-z]/g, "").slice(0, 12);
      if (!code) return bad("code 필요");
      const list = await vpqList(env);
      if (list.some(x => x.code === code)) {
        return new Response(JSON.stringify({ ok: true, dup: true, queued: list.length }), { headers: JSON_HEADERS });
      }
      if (list.length >= 40) return bad("대기 큐가 가득 찼습니다(40건). 먼저 처리해 주세요.", 429);
      list.push({
        code,
        name: String(b.name || code).slice(0, 30),
        lookback: Math.min(Math.max(parseInt(b.lookback, 10) || 750, 60), 900),
        note: String(b.note || "").slice(0, 80),
        added_at: kstNow()
      });
      await env.GAUGE_KV.put(VPQ_KEY, JSON.stringify(list));
      if (b.notify !== false) {
        ctx.waitUntil(slTelegram(env,
          `📊 <b>매물대 분석 요청</b>\n${list[list.length - 1].name} (${code})\n대기 ${list.length}건 — Cowork에서 "매물대 큐 처리해줘"`));
      }
      return new Response(JSON.stringify({ ok: true, queued: list.length }), { headers: JSON_HEADERS });
    }
    if (p === "clear" && req.method === "POST") {
      const b = await req.json();
      if (!(await rcptAuth(env, b.secret))) return bad("인증 실패", 403);
      if (b.all) { await env.GAUGE_KV.put(VPQ_KEY, "[]"); return new Response(JSON.stringify({ ok: true, cleared: "all" }), { headers: JSON_HEADERS }); }
      const done = new Set((Array.isArray(b.codes) ? b.codes : []).map(String));
      const list = (await vpqList(env)).filter(x => !done.has(x.code));
      await env.GAUGE_KV.put(VPQ_KEY, JSON.stringify(list));
      return new Response(JSON.stringify({ ok: true, remaining: list.length }), { headers: JSON_HEADERS });
    }
    return bad("unknown endpoint", 404);
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
  }
}

/* ═══════════════ 영수증 가계부 (/api/receipts/*) ═══════════════
   receipt-upload.html: 핸드폰에서 영수증 사진 업로드 → KV 큐 적재.
   로컬 Claude(receipt-ledger 스킬)가 큐를 수거해 판독 후 save로 D1
   receipts 테이블에 기입하고 큐·이미지를 제거한다. 인증은 report_secret 재사용. */

const RCPT_Q = "receipt-queue";

async function rcptQueue(env) {
  try { return JSON.parse((await env.GAUGE_KV.get(RCPT_Q)) || "[]"); } catch (e) { return []; }
}

async function rcptAuth(env, s) {
  if (!s) return false;
  const row = await env.RISK_DB.prepare("SELECT v FROM app_config WHERE k='report_secret'").first();
  return !!(row && s === row.v);
}

async function handleReceipts(req, url, env, ctx) {
  const p = url.pathname.slice("/api/receipts/".length);
  const bad = (msg, code) => new Response(JSON.stringify({ ok: false, error: msg }), { status: code || 400, headers: JSON_HEADERS });
  try {
    if (p === "upload" && req.method === "POST") {
      const b = await req.json();
      const img = String(b.image || "");
      if (!img.startsWith("data:image/") || img.length > 8000000) return bad("이미지 형식 오류 또는 8MB 초과");
      const list = await rcptQueue(env);
      if (list.length >= 60) return bad("대기 큐가 가득 찼습니다(60건). 먼저 처리해 주세요.", 429);
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      await env.GAUGE_KV.put("receipt:img:" + id, img, { expirationTtl: 2592000 });
      list.push({ id, note: String(b.note || "").slice(0, 80), card: String(b.card || "").slice(0, 20), uploaded_at: kstNow() });
      await env.GAUGE_KV.put(RCPT_Q, JSON.stringify(list));
      if (b.notify !== false && list.length === 1) {
        ctx.waitUntil(slTelegram(env,
          `🧾 <b>영수증 업로드</b>\n대기 ${list.length}건. Cowork에서 "영수증 큐 처리해줘"라고 말하면 원장에 기입됩니다.`));
      }
      return new Response(JSON.stringify({ ok: true, id, queued: list.length }), { headers: JSON_HEADERS });
    }
    if (p === "queue") {
      return new Response(JSON.stringify({ ok: true, requests: await rcptQueue(env) }), { headers: JSON_HEADERS });
    }
    if (p.startsWith("img/")) {
      if (!(await rcptAuth(env, url.searchParams.get("s")))) return bad("인증 실패", 403);
      const v = await env.GAUGE_KV.get("receipt:img:" + p.slice(4));
      if (!v) return bad("이미지 없음", 404);
      return new Response(v, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (p === "save" && req.method === "POST") {
      const b = await req.json();
      if (!(await rcptAuth(env, b.secret))) return bad("인증 실패", 403);
      const rows = Array.isArray(b.rows) ? b.rows : [];
      const now = kstNow();
      const stmts = rows.map(r =>
        env.RISK_DB.prepare("INSERT INTO receipts(date,merchant,amount,account,memo,card,img_id,created_at) VALUES(?,?,?,?,?,?,?,?)")
          .bind(String(r.date || "").slice(0, 10), String(r.merchant || "").slice(0, 60), Math.round(+r.amount || 0),
                String(r.account || "기타").slice(0, 20), String(r.memo || "").slice(0, 120),
                String(r.card || "").slice(0, 20), String(r.img_id || ""), now));
      if (stmts.length) await env.RISK_DB.batch(stmts);
      const done = new Set(rows.map(r => String(r.img_id || "")).filter(Boolean));
      for (const x of (Array.isArray(b.clear_ids) ? b.clear_ids : [])) done.add(String(x));
      if (done.size) {
        const list = (await rcptQueue(env)).filter(x => !done.has(x.id));
        await env.GAUGE_KV.put(RCPT_Q, JSON.stringify(list));
        for (const id of done) ctx.waitUntil(env.GAUGE_KV.delete("receipt:img:" + id));
      }
      return new Response(JSON.stringify({ ok: true, inserted: rows.length }), { headers: JSON_HEADERS });
    }
    if (p === "ledger") {
      const from = (url.searchParams.get("from") || "0000-01-01").slice(0, 10);
      const to = (url.searchParams.get("to") || "9999-12-31").slice(0, 10);
      const r = await env.RISK_DB.prepare(
        "SELECT id,date,merchant,amount,account,memo,card FROM receipts WHERE date>=? AND date<=? ORDER BY date DESC, id DESC LIMIT 2000")
        .bind(from, to).all();
      return new Response(JSON.stringify({ ok: true, rows: r.results }), { headers: JSON_HEADERS });
    }
    if (p === "update" && req.method === "POST") {
      const b = await req.json();
      if (!(await rcptAuth(env, b.secret))) return bad("인증 실패", 403);
      const allowed = ["date", "merchant", "amount", "account", "memo", "card"];
      const sets = [], vals = [];
      for (const k of allowed) if (b[k] !== undefined) { sets.push(k + "=?"); vals.push(k === "amount" ? Math.round(+b[k] || 0) : String(b[k])); }
      if (!sets.length || !b.id) return bad("수정할 필드/id 없음");
      vals.push(+b.id);
      await env.RISK_DB.prepare("UPDATE receipts SET " + sets.join(",") + " WHERE id=?").bind(...vals).run();
      return new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS });
    }
    if (p === "delete" && req.method === "POST") {
      const b = await req.json();
      if (!(await rcptAuth(env, b.secret))) return bad("인증 실패", 403);
      if (b.img_id) {
        const list = (await rcptQueue(env)).filter(x => x.id !== String(b.img_id));
        await env.GAUGE_KV.put(RCPT_Q, JSON.stringify(list));
        ctx.waitUntil(env.GAUGE_KV.delete("receipt:img:" + String(b.img_id)));
        return new Response(JSON.stringify({ ok: true, scope: "queue" }), { headers: JSON_HEADERS });
      }
      if (!b.id) return bad("id 없음");
      await env.RISK_DB.prepare("DELETE FROM receipts WHERE id=?").bind(+b.id).run();
      return new Response(JSON.stringify({ ok: true, scope: "ledger" }), { headers: JSON_HEADERS });
    }
    return bad("unknown endpoint", 404);
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
  }
}

/* ═══════════════════ 무료 회원제 (site membership) ═══════════════════
   전 페이지 잠금: HTML·게시물 PDF는 로그인 세션 필요.
   /api/* · /data/* · 정적 리소스(js/css/png/json)는 기존 그대로 (자동화 스킬 영향 없음).
   회원/세션: D1(risk-manager) site_members / site_sessions. 가입 즉시 열람 + 텔레그램 알림. */

const AUTH_COOKIE = "ti_sess";
const AUTH_SESSION_DAYS = 90;
const AUTH_PW_ITER = 50000;
const AUTH_OPEN_PAGES = new Set(["/login.html", "/signup.html", "/login", "/signup", "/terms.html", "/terms", "/start.html", "/start"]); // start = 입문용 스타트 페이지(ti-start 서브도메인 홈)

async function authEnsureTables(env) {
  await env.RISK_DB.batch([
    env.RISK_DB.prepare(
      "CREATE TABLE IF NOT EXISTS site_members(" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE," +
      "pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, pw_iter INTEGER NOT NULL," +
      "status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, last_login_at TEXT, agreed_at TEXT)"),
    env.RISK_DB.prepare(
      "CREATE TABLE IF NOT EXISTS site_sessions(" +
      "token_hash TEXT PRIMARY KEY, member_id INTEGER NOT NULL," +
      "created_at TEXT NOT NULL, expires_at TEXT NOT NULL)"),
  ]);
  // 기존 테이블 보강 (컬럼이 이미 있으면 무시)
  try { await env.RISK_DB.prepare("ALTER TABLE site_members ADD COLUMN agreed_at TEXT").run(); } catch (e) {}
  await env.RISK_DB.prepare(
    "CREATE TABLE IF NOT EXISTS site_watchlist(" +
    "member_id INTEGER NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL," +
    "added_at TEXT NOT NULL, PRIMARY KEY(member_id, code))").run();
}

function authRandHex(n) {
  const a = crypto.getRandomValues(new Uint8Array(n));
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function authHashPw(pw, saltHex, iter) {
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function authSetCookie(token, maxAge) {
  return AUTH_COOKIE + "=" + token + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + maxAge;
}

function authGetToken(req) {
  const m = (req.headers.get("cookie") || "").match(/(?:^|;\s*)ti_sess=([0-9a-f]{64})/);
  return m ? m[1] : null;
}

function authEsc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function authNowKST() {
  return new Date(Date.now() + 9 * 36e5).toISOString().replace("T", " ").slice(0, 19);
}

async function authNewSession(env, memberId) {
  const token = authRandHex(32);
  const th = await rkSha256(token);
  const now = new Date();
  const exp = new Date(now.getTime() + AUTH_SESSION_DAYS * 86400e3);
  await env.RISK_DB.prepare("INSERT INTO site_sessions(token_hash,member_id,created_at,expires_at) VALUES(?,?,?,?)")
    .bind(th, memberId, now.toISOString(), exp.toISOString()).run();
  return token;
}

async function authMember(req, env) {
  const token = authGetToken(req);
  if (!token) return null;
  try {
    const th = await rkSha256(token);
    const row = await env.RISK_DB.prepare(
      "SELECT m.id AS id, m.name AS name, m.email AS email, m.status AS status, s.expires_at AS expires_at " +
      "FROM site_sessions s JOIN site_members m ON m.id = s.member_id WHERE s.token_hash = ?").bind(th).first();
    if (!row || row.status !== "active") return null;
    if (String(row.expires_at) < new Date().toISOString()) return null;
    return row;
  } catch (e) { return null; }
}

function authIsGatedPath(req, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const p = url.pathname;
  if (p.startsWith("/api/") || p.startsWith("/data/")) return false;
  if (AUTH_OPEN_PAGES.has(p)) return false;
  if (p === "/" || p === "/index.html" || p === "/index") return false; // 홈은 공개 (로그인·가입 진입점)
  if (p.endsWith("/") || p.endsWith(".html")) return true;
  if (p.startsWith("/posts/") && p.endsWith(".pdf")) return true;
  if (!p.slice(1).includes(".")) return true; // 확장자 없는 경로 (자동 .html 매핑 대비)
  return false;
}

async function authGate(req, url, env) {
  if (!authIsGatedPath(req, url)) return null;
  const m = await authMember(req, env);
  if (m) return null;
  const next = encodeURIComponent(url.pathname + url.search);
  return Response.redirect(url.origin + "/login.html?next=" + next, 302);
}

function authJson(status, obj, extraHeaders) {
  return new Response(JSON.stringify(obj), { status, headers: { ...JSON_HEADERS, ...(extraHeaders || {}) } });
}

async function authHandle(req, url, env, ctx) {
  const p = url.pathname.slice("/api/auth/".length).replace(/\/+$/, "");
  try {
    if (p === "watchlist") {
      const m = await authMember(req, env);
      if (!m) return authJson(401, { ok: false, error: "로그인이 필요합니다" });
      await authEnsureTables(env);
      if (req.method === "GET") {
        const rows = await env.RISK_DB.prepare(
          "SELECT code,name,added_at FROM site_watchlist WHERE member_id=? ORDER BY added_at").bind(m.id).all();
        return authJson(200, { ok: true, stocks: rows.results });
      }
      if (req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const op = String(b.op || "add");
        const code = String(b.code || "").replace(/[^0-9A-Za-z]/g, "").slice(0, 8);
        if (!code) return authJson(400, { ok: false, error: "종목코드가 올바르지 않습니다" });
        if (op === "remove") {
          const gone = await env.RISK_DB.prepare(
            "SELECT name FROM site_watchlist WHERE member_id=? AND code=?").bind(m.id, code).first().catch(() => null);
          await env.RISK_DB.prepare("DELETE FROM site_watchlist WHERE member_id=? AND code=?").bind(m.id, code).run();
          ctx.waitUntil(env.GAUGE_KV.delete("wl-top-cache").catch(() => {}));
          if (gone) ctx.waitUntil(slTelegram(env,
            "\uD83D\uDDD1 <b>\uC885\uBAA9 \uC0AD\uC81C</b> \u2014 " + authEsc(m.name) + "\n" +
            authEsc(gone.name) + " (" + code + ")").catch(() => {}));
          return authJson(200, { ok: true });
        }
        const name = String(b.name || "").trim().slice(0, 40);
        if (!name) return authJson(400, { ok: false, error: "종목명이 필요합니다" });
        const cnt = await env.RISK_DB.prepare("SELECT COUNT(*) AS c FROM site_watchlist WHERE member_id=?").bind(m.id).first();
        if (cnt && cnt.c >= 30) return authJson(400, { ok: false, error: "종목은 최대 30개까지 등록할 수 있습니다" });
        await env.RISK_DB.prepare(
          "INSERT OR REPLACE INTO site_watchlist(member_id,code,name,added_at) VALUES(?,?,?,?)")
          .bind(m.id, code, name, new Date().toISOString()).run();
        ctx.waitUntil(env.GAUGE_KV.delete("wl-top-cache").catch(() => {}));
        ctx.waitUntil(slTelegram(env,
          "\uD83D\uDCCC <b>\uC885\uBAA9 \uB4F1\uB85D</b> \u2014 " + authEsc(m.name) + "\n" +
          authEsc(name) + " (" + code + ")").catch(() => {}));
        return authJson(200, { ok: true });
      }
      return authJson(405, { ok: false, error: "method not allowed" });
    }

    if (p === "me" && req.method === "GET") {
      const m = await authMember(req, env);
      if (!m) return authJson(401, { ok: false, error: "로그인이 필요합니다" });
      return authJson(200, { ok: true, member: { name: m.name, email: m.email } });
    }

    if (p === "signup" && req.method === "POST") {
      await authEnsureTables(env);
      const b = await req.json().catch(() => ({}));
      const name = String(b.name || "").trim().slice(0, 40);
      const email = String(b.email || "").trim().toLowerCase();
      const pw = String(b.password || "");
      if (!name) return authJson(400, { ok: false, error: "이름을 입력해 주세요" });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120)
        return authJson(400, { ok: false, error: "올바른 이메일 주소를 입력해 주세요" });
      if (pw.length < 8 || pw.length > 100)
        return authJson(400, { ok: false, error: "비밀번호는 8자 이상이어야 합니다" });
      if (b.agree !== true)
        return authJson(400, { ok: false, error: "이용약관 및 개인정보처리방침에 동의해 주세요" });
      const dup = await env.RISK_DB.prepare("SELECT id FROM site_members WHERE email=?").bind(email).first();
      if (dup) return authJson(409, { ok: false, error: "이미 가입된 이메일입니다. 로그인해 주세요." });
      const salt = authRandHex(16);
      const hash = await authHashPw(pw, salt, AUTH_PW_ITER);
      await env.RISK_DB.prepare(
        "INSERT INTO site_members(name,email,pw_hash,pw_salt,pw_iter,status,created_at,agreed_at) VALUES(?,?,?,?,?,'active',?,?)")
        .bind(name, email, hash, salt, AUTH_PW_ITER, new Date().toISOString(), new Date().toISOString()).run();
      const row = await env.RISK_DB.prepare("SELECT id FROM site_members WHERE email=?").bind(email).first();
      const token = await authNewSession(env, row.id);
      ctx.waitUntil((async () => {
        const cnt = await env.RISK_DB.prepare("SELECT COUNT(*) AS c FROM site_members").first().catch(() => null);
        await slTelegram(env,
          "👤 <b>Trend Insight 신규 회원 가입</b>\n" +
          "이름: " + authEsc(name) + "\n" +
          "이메일: " + authEsc(email) + "\n" +
          "가입 시각: " + authNowKST() + " KST\n" +
          "누적 회원: " + (cnt ? cnt.c : "?") + "명");
      })().catch(() => {}));
      return authJson(200, { ok: true, member: { name, email } },
        { "set-cookie": authSetCookie(token, AUTH_SESSION_DAYS * 86400) });
    }

    if (p === "login" && req.method === "POST") {
      await authEnsureTables(env);
      const b = await req.json().catch(() => ({}));
      const email = String(b.email || "").trim().toLowerCase();
      const pw = String(b.password || "");
      const m = await env.RISK_DB.prepare(
        "SELECT id,name,email,pw_hash,pw_salt,pw_iter,status FROM site_members WHERE email=?").bind(email).first();
      if (!m) return authJson(401, { ok: false, error: "이메일 또는 비밀번호가 올바르지 않습니다" });
      if (m.status !== "active") return authJson(403, { ok: false, error: "이용이 제한된 계정입니다" });
      const hash = await authHashPw(pw, m.pw_salt, m.pw_iter);
      if (hash !== m.pw_hash) return authJson(401, { ok: false, error: "이메일 또는 비밀번호가 올바르지 않습니다" });
      const token = await authNewSession(env, m.id);
      ctx.waitUntil(env.RISK_DB.prepare("UPDATE site_members SET last_login_at=? WHERE id=?")
        .bind(new Date().toISOString(), m.id).run().catch(() => {}));
      return authJson(200, { ok: true, member: { name: m.name, email: m.email } },
        { "set-cookie": authSetCookie(token, AUTH_SESSION_DAYS * 86400) });
    }

    if (p === "logout") {
      const token = authGetToken(req);
      if (token) {
        const th = await rkSha256(token);
        await env.RISK_DB.prepare("DELETE FROM site_sessions WHERE token_hash=?").bind(th).run().catch(() => {});
      }
      const hdr = { "set-cookie": authSetCookie("x", 0) };
      if (req.method === "GET")
        return new Response(null, { status: 302, headers: { ...hdr, location: url.origin + "/login.html" } });
      return authJson(200, { ok: true }, hdr);
    }

    if (p === "members" && req.method === "GET") {
      // 관리자 조회: risk sync와 동일한 Bearer 토큰 사용
      const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const rowT = await env.RISK_DB.prepare("SELECT value FROM meta WHERE key='sync_token_hash'").first();
      if (!rowT || !auth || (await rkSha256(auth)) !== rowT.value)
        return authJson(401, { ok: false, error: "unauthorized" });
      await authEnsureTables(env);
      const rows = await env.RISK_DB.prepare(
        "SELECT id,name,email,status,created_at,last_login_at,agreed_at FROM site_members ORDER BY id DESC").all();
      return authJson(200, { ok: true, count: rows.results.length, members: rows.results });
    }

    if (p === "watchlist-stats" && req.method === "GET") {
      const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const rowT = await env.RISK_DB.prepare("SELECT value FROM meta WHERE key='sync_token_hash'").first();
      if (!rowT || !auth || (await rkSha256(auth)) !== rowT.value)
        return authJson(401, { ok: false, error: "unauthorized" });
      return authJson(200, { ok: true, ...(await authWatchlistStats(env)) });
    }

    if (p === "watchlist-stats/notify" && req.method === "POST") {
      // 집계를 운영자 텔레그램으로 발송 (10분 쿨다운)
      const last = await env.GAUGE_KV.get("wl-stats-notify-at");
      if (last && Date.now() - Number(last) < 600e3)
        return authJson(429, { ok: false, error: "잠시 후 다시 시도해 주세요 (10분 간격)" });
      await env.GAUGE_KV.put("wl-stats-notify-at", String(Date.now()), { expirationTtl: 3600 });
      ctx.waitUntil(authWatchlistTelegram(env, "요청 집계").catch(() => {}));
      return authJson(200, { ok: true });
    }

    return authJson(404, { ok: false, error: "unknown endpoint" });
  } catch (e) {
    return authJson(500, { ok: false, error: String(e) });
  }
}

async function authWatchlistStats(env) {
  await authEnsureTables(env);
  const [members, entries, top] = await Promise.all([
    env.RISK_DB.prepare("SELECT COUNT(*) AS c FROM site_members WHERE status='active'").first(),
    env.RISK_DB.prepare("SELECT COUNT(*) AS c, COUNT(DISTINCT code) AS u, COUNT(DISTINCT member_id) AS m FROM site_watchlist").first(),
    env.RISK_DB.prepare(
      "SELECT code, name, COUNT(*) AS holders FROM site_watchlist GROUP BY code ORDER BY holders DESC, MAX(added_at) DESC LIMIT 20").all(),
  ]);
  return {
    members: members ? members.c : 0,
    registrations: entries ? entries.c : 0,
    unique_stocks: entries ? entries.u : 0,
    members_with_stocks: entries ? entries.m : 0,
    top: top.results,
  };
}

async function authWatchlistTelegram(env, label) {
  const s = await authWatchlistStats(env);
  let msg = "📊 <b>회원 보유종목 집계</b> (" + label + ")\n" +
    "회원 " + s.members + "명 · 종목 등록 " + s.members_with_stocks + "명\n" +
    "등록 " + s.registrations + "건 · 고유 종목 " + s.unique_stocks + "개\n";
  if (s.top.length) {
    msg += "\n<b>상위 종목</b>\n";
    s.top.slice(0, 10).forEach((t, i) => {
      msg += (i + 1) + ". " + authEsc(t.name) + " (" + t.code + ") — " + t.holders + "명\n";
    });
  } else {
    msg += "\n아직 등록된 종목이 없습니다.";
  }
  msg += "\n" + authNowKST() + " KST";
  await slTelegram(env, msg);
}

/* ═══════════════════ PDF 직접 열람 래퍼 ═══════════════════
   iOS Safari 등에서 PDF 파일 주소로 최상위 이동이 일어나면 브라우저 기본 뷰어가 뜨고
   뒤로/홈 버튼이 사라진다. 그런 요청만 골라 HTML 껍데기로 감싼다. */
function isPdfNavigation(req) {
  const dest = req.headers.get("sec-fetch-dest");
  if (dest) return dest === "document";
  return (req.headers.get("accept") || "").includes("text/html");
}

function pdfWrapperPage(url) {
  const file = decodeURIComponent(url.pathname.split("/").pop() || "");
  const name = file.replace(/\.pdf$/i, "");
  const dl = url.pathname + "?dl=1";
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const html = `<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>${esc(name)} | Trend Insight</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.min.css">
<style>body{font-family:'Pretendard',sans-serif;margin:0;color:#1c2533;line-height:1.7;background:#f5f7fb}
header{background:#0b1f3f;padding:16px 24px;font-weight:800}header a{color:#fff;text-decoration:none}
main{max-width:1000px;margin:0 auto;padding:20px 14px 40px}
.actions{margin-bottom:14px}.dl{display:inline-block;background:#2e6ff2;color:#fff;text-decoration:none;padding:10px 20px;border-radius:9px;font-weight:700;font-size:.92rem}
.viewer{width:100%;height:85vh;border:1px solid #e4e9f1;border-radius:12px;background:#fff}
.fallback{font-size:.85rem;color:#9aa6b6;margin-top:10px}</style></head>
<body><header style="display:flex;align-items:center;gap:10px;position:sticky;top:0;z-index:99988">
<button type="button" class="pn-btn" onclick="(history.length>1&&document.referrer.indexOf(location.origin)===0)?history.back():location.href='/'" style="flex:none;display:inline-flex;background:rgba(255,255,255,.14);color:#fff;border:1px solid rgba(255,255,255,.28);border-radius:999px;padding:6px 13px;font-size:.82rem;font-weight:700;cursor:pointer;font-family:inherit">← 뒤로</button>
<a href="/index.html" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Trend Insight</a>
<a href="/index.html" class="pn-btn" style="flex:none;display:inline-flex;background:rgba(255,255,255,.14);color:#fff;border:1px solid rgba(255,255,255,.28);border-radius:999px;padding:6px 13px;font-size:.82rem;font-weight:700;text-decoration:none">홈</a>
</header><main>
<div class="actions"><a class="dl" href="${esc(dl)}">PDF 다운로드</a></div>
<iframe class="viewer" src="${esc(url.pathname)}?raw=1"></iframe>
<p class="fallback">PDF가 보이지 않으면 위의 'PDF 다운로드' 버튼을 눌러 파일을 직접 여세요.</p>
</main>
<script defer src="/post-nav.js?v=2026100501"></script>
<script defer src="/pdf-viewer.js?v=2026080802"></script>
<script defer src="/site-nav.js?v=2027010201"></script>
<script defer src="/history-nav.js?v=2026112601"></script>
</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}


/* ══════════════════════════════════════════════════════════════════
   Trend Insight AI — 소유자 전용 대화형 두뇌 (/api/chat)
   ti-brain(D1, BRAIN_DB)을 읽기 전용으로만 조회한다. 쓰기 경로 없음.
   키: RISK_DB.secrets 의 anthropic_api_key (env.ANTHROPIC_API_KEY 폴백)
   ══════════════════════════════════════════════════════════════════ */

const AI_OWNER_EMAIL = "sungsangkyung77@gmail.com";
const AI_MODEL = "claude-sonnet-5";
const AI_MAX_TURNS = 8;

function aiJ(o, status) {
  return new Response(JSON.stringify(o), {
    status: status || 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function aiSecret(env, key, fallbackEnvName) {
  try {
    const r = await env.RISK_DB.prepare("SELECT value FROM secrets WHERE key=?").bind(key).first();
    if (r && r.value) return String(r.value);
  } catch (e) {}
  return (fallbackEnvName && env[fallbackEnvName]) ? String(env[fallbackEnvName]) : null;
}


async function aiBaseUrl(env) {
  // D1 secrets.ai_base_url 이 있으면 그 경로로 나간다.
  // 예: https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic
  // Anthropic 은 Cloudflare Worker 직결 요청을 403 으로 막는다 (2026-08-24 실측).
  const u = await aiSecret(env, "ai_base_url", "AI_BASE_URL");
  return (u || "https://api.anthropic.com").replace(/\/+$/, "");
}

async function aiApiHeaders(env, apiKey) {
  const h = {
    "content-type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
    // Worker fetch 에는 기본 User-Agent 가 없다.
    "user-agent": "trend-insight-ai/1.0",
    "accept": "application/json",
  };
  // AI Gateway 의 Authenticated Gateway 가 켜져 있으면 필요한 헤더.
  const gt = await aiSecret(env, "ai_gateway_token", "AI_GATEWAY_TOKEN");
  if (gt) h["cf-aig-authorization"] = "Bearer " + gt;
  // 외부 중계기(Deno Deploy)를 쓸 때의 공유 토큰. 중계기는 이 헤더를
  // 확인만 하고 버린다. API 키는 중계기에 저장되지 않고 위 x-api-key 로
  // 매 요청 실려 나간다.
  const rt = await aiSecret(env, "ai_relay_token", "AI_RELAY_TOKEN");
  if (rt) h["x-relay-token"] = rt;
  return h;
}

async function aiOwnerEmail(env) {
  return (await aiSecret(env, "owner_email", null)) || AI_OWNER_EMAIL;
}

/* ── SELECT 전용 안전 실행기 ──────────────────────────────────────
   방어는 프롬프트가 아니라 코드로 한다. 쓰기 SQL은 도달 자체가 불가능하다. */
const AI_SQL_BANNED = /\b(insert|update|delete|drop|alter|create|attach|detach|pragma|replace|vacuum|reindex|analyze|begin|commit|rollback)\b/i;

function aiSafeSql(raw) {
  let s = String(raw || "").trim();
  if (!s) return { err: "빈 쿼리" };
  s = s.replace(/;+\s*$/, "");                       // 끝 세미콜론만 제거
  if (s.includes(";")) return { err: "여러 문장은 허용되지 않습니다 (SELECT 1개만)" };
  if (!/^\s*(select|with)\b/i.test(s)) return { err: "SELECT 또는 WITH 로 시작하는 조회만 허용됩니다" };
  if (AI_SQL_BANNED.test(s)) return { err: "쓰기·스키마 변경 구문은 허용되지 않습니다" };
  if (!/\blimit\b/i.test(s)) s += " LIMIT 200";
  return { sql: s };
}

async function aiQuery(env, sql) {
  const chk = aiSafeSql(sql);
  if (chk.err) return { error: chk.err };
  try {
    const r = await env.BRAIN_DB.prepare(chk.sql).all();
    const rows = (r && r.results) || [];
    return { sql: chk.sql, row_count: rows.length, rows: rows.slice(0, 200) };
  } catch (e) {
    return { error: "SQL 오류: " + (e && e.message ? e.message : String(e)), sql: chk.sql };
  }
}

/* 종목 식별 — 코드(6자리)든 이름이든 받는다 */
async function aiResolveEntity(env, q) {
  const s = String(q || "").trim();
  if (!s) return null;
  try {
    let r = await env.BRAIN_DB.prepare(
      "SELECT id,ticker,name,market,kind,status FROM entities WHERE ticker=? OR name=?").bind(s, s).first();
    if (!r) {
      r = await env.BRAIN_DB.prepare(
        "SELECT id,ticker,name,market,kind,status FROM entities WHERE name LIKE ? ORDER BY length(name) LIMIT 1")
        .bind("%" + s + "%").first();
    }
    return r || null;
  } catch (e) { return null; }
}

/* ── 도구 4종 ─────────────────────────────────────────────────── */
const AI_TOOLS = [
  {
    name: "entity_timeline",
    description:
      "한 종목의 전체 기록을 한 번에 가져온다. 종목에 대한 질문이면 가장 먼저 이 도구를 쓴다. " +
      "종목 마스터·판정 타임라인(스킬 경계를 넘어 시간순)·투자 논거(목표가/리스크 기준선/훼손조건)·" +
      "관련 교훈·최근 포트 비중·최근 심리온도를 함께 반환한다.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "종목명 또는 6자리 종목코드 (예: 삼성전자 또는 005930)" } },
      required: ["query"],
    },
  },
  {
    name: "market_snapshot",
    description:
      "최근 시장·거시·군중심리·예수금·선물·코인 온도와 거시변수 실측값을 한 번에 가져온다. " +
      "'오늘 시장 어때', '지금 스탠스', '현금 얼마' 류 질문에 쓴다.",
    input_schema: {
      type: "object",
      properties: { days: { type: "integer", description: "최근 며칠치를 볼지 (기본 10)" } },
    },
  },
  {
    name: "search_brain",
    description:
      "전문검색(FTS5). 스킬 경계를 넘어 과거 기록 본문을 회수한다. " +
      "'오버행', '유상증자', '수주잔고' 같은 키워드로 관련 기록을 찾을 때 쓴다. " +
      "OR/AND 연산자 사용 가능.",
    input_schema: {
      type: "object",
      properties: {
        q: { type: "string", description: "검색어 (예: 오버행 OR 유상증자)" },
        limit: { type: "integer", description: "최대 건수 (기본 10)" },
      },
      required: ["q"],
    },
  },
  {
    name: "query_brain",
    description:
      "ti-brain에 임의의 SELECT를 실행한다(읽기 전용). 위 3개 도구로 안 되는 집계·교차 질의에 쓴다.\n" +
      "테이블: entities(id,ticker,name,market,kind,status) / " +
      "snapshots(entity_id,scope,subject,metric,value,label,meta_json,asof_date,skill) / " +
      "judgments(entity_id,scope,skill,verdict,score,horizon,rationale,evidence_json,invalidation,asof_date) / " +
      "theses(entity_id,title,thesis,assumptions_json,break_conditions_json,target_price,stop_price,state,opened_at) / " +
      "trades(entity_id,side,qty,price,traded_at) / lessons(entity_id,pattern,lesson,severity,hit_count) / " +
      "sources(entity_id,kind,title,url,quote,published_at) / brain_fts(body,entity,skill,asof).\n" +
      "scope 값: market/macro/macro_var/crowd/cash/futures/crypto/portfolio/stock. " +
      "metric 값: temp/value/score/cash_pct/weight. " +
      "theses.state: ACTIVE/WEAKENED/BROKEN/CLOSED. entities.status: hold/watch/closed.",
    input_schema: {
      type: "object",
      properties: { sql: { type: "string", description: "SELECT 문 1개. 세미콜론 없이." } },
      required: ["sql"],
    },
  },
  {
    name: "enqueue_job",
    description:
      "ti-brain에 없는 것을 '새로 계산'해야 할 때 PC 작업 큐에 등록한다. 이 챗봇은 저장된 기억만 읽으므로 " +
      "실시간 계산은 PC가 대신한다.\n" +
      "**아래 6개 작업만 실행 가능하다. task 를 반드시 지정한다.**\n" +
      "- entry_timer: 진입 타이밍(VCP 피벗·다바스 박스·터틀 사이징) — 종목코드 필수\n" +
      "- signal: 5대 보조지표 매수/매도 점수(MACD·RSI·볼린저·OBV·ADX) — 종목코드 필수\n" +
      "- trend_rider: 추세 단계·강도·상대강도·트레일링 출구 — 종목코드 필수\n" +
      "- supply_demand: 투자자별 수급(매집수량·분산비율·매수여력) — 종목코드 필수\n" +
      "- volume: 거래량 판독 — 종목코드 있으면 개별, 없으면 전 시장 스캔\n" +
      "- stop_loss: 보유종목 매도 판정(이익 실현·중대 위험·현금 필요 3사유) — 종목코드 불필요\n" +
      "종목코드가 필요한 작업인데 6자리 코드를 모르면 먼저 entity_timeline 으로 확인한 뒤 args.ticker 에 넣는다.\n" +
      "이 목록에 없는 요청(종합분석·결재·리포트 작성·거시 분석 등)은 **등록하지 말고**, " +
      "PC에서 직접 해당 스킬을 실행해야 한다고 안내한다.\n" +
      "등록 후에는 'PC 브리지를 켜면 처리되고, 꺼져 있으면 대기하며, 완료 시 텔레그램 알림이 간다'고 알린다.",
    input_schema: {
      type: "object",
      properties: {
        request: { type: "string", description: "PC에서 실행할 작업을 한국어 한 문장으로. 종목명·종목코드를 포함." },
        task: {
          type: "string",
          enum: ["entry_timer", "signal", "trend_rider", "supply_demand", "volume", "stop_loss"],
          description: "실행할 작업. 6개 중 하나여야 한다.",
        },
        args: { type: "object", description: "작업 인자. 종목은 {\"ticker\":\"093320\"} 형태의 6자리 코드." },
      },
      required: ["request", "task"],
    },
  },
  {
    name: "job_status",
    description: "작업 큐 상태를 확인한다. '아까 시킨 거 됐어?', '대기 중인 작업 있어?' 류 질문에 쓴다.",
    input_schema: {
      type: "object",
      properties: { id: { type: "integer", description: "특정 작업 번호 (없으면 최근 목록)" } },
    },
  },
];

async function aiRunTool(env, name, inp, rt) {
  inp = inp || {};
  if (name === "query_brain") return aiQuery(env, inp.sql);
  if (name === "read_board") return aiReadBoard(env, inp);
  if (name === "search_boards") return aiSearchBoards(env, inp, rt);
  if (name === "boards_status") return aiBoardsStatus(env, rt);

  if (name === "enqueue_job") {
    if (!env.BRAIN_DB) return { error: "BRAIN_DB 바인딩 없음" };
    const request = String(inp.request || "").trim().slice(0, 2000);
    if (!request) return { error: "request 가 비어 있습니다." };
    // 브리지가 실제로 실행할 수 있는 작업만 큐에 넣는다.
    // 못 하는 일을 등록해두면 사용자가 기다리다 실패를 보게 된다.
    const ALLOWED = ["entry_timer", "signal", "trend_rider", "supply_demand", "volume", "stop_loss"];
    const task = String(inp.task || "").trim();
    if (!ALLOWED.includes(task)) {
      return {
        error: "PC 브리지가 실행할 수 없는 작업입니다. 등록하지 않았습니다.",
        allowed_tasks: ALLOWED,
        advice: "이 요청은 큐에 넣지 말고, PC에서 해당 스킬을 직접 실행해야 한다고 사용자에게 안내하세요.",
      };
    }
    try {
      const r = await env.BRAIN_DB.prepare(
        "INSERT INTO jobs(request,mode,task,args_json,status,requested_by,created_at) " +
        "VALUES(?,?,?,?,'queued','chat',?)"
      ).bind(
        request,
        "whitelist",
        task,
        inp.args ? JSON.stringify(inp.args).slice(0, 4000) : null,
        jobsNowKst()
      ).run();
      const q = await env.BRAIN_DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='queued'").first();
      return {
        enqueued: true,
        job_id: r.meta && r.meta.last_row_id,
        queued_total: (q && q.n) || 1,
        note: "PC 에이전트가 실행될 때 처리됩니다. PC가 꺼져 있으면 대기합니다. 완료 시 텔레그램 알림.",
      };
    } catch (e) {
      return { error: "작업 등록 실패: " + String(e && e.message || e) };
    }
  }

  if (name === "job_status") {
    if (!env.BRAIN_DB) return { error: "BRAIN_DB 바인딩 없음" };
    try {
      if (inp.id) {
        const row = await env.BRAIN_DB.prepare(
          "SELECT id,request,status,runner,error,created_at,finished_at,duration_ms," +
          "substr(COALESCE(result,''),1,6000) AS result FROM jobs WHERE id=?"
        ).bind(parseInt(inp.id, 10)).first();
        return row || { error: "없는 작업 번호" };
      }
      const r = await env.BRAIN_DB.prepare(
        "SELECT id,request,status,created_at,finished_at,substr(COALESCE(result,''),1,1500) AS result " +
        "FROM jobs ORDER BY id DESC LIMIT 10"
      ).all();
      return { jobs: (r && r.results) || [] };
    } catch (e) {
      return { error: String(e && e.message || e) };
    }
  }

  if (name === "entity_timeline") {
    const e = await aiResolveEntity(env, inp.query);
    if (!e) return { error: "종목을 찾을 수 없습니다: " + (inp.query || "") + " — ti-brain entities 에 없는 종목입니다." };
    const one = async (sql, ...b) => {
      try { const r = await env.BRAIN_DB.prepare(sql).bind(...b).all(); return (r && r.results) || []; }
      catch (err) { return []; }
    };
    return {
      entity: e,
      judgments: await one(
        "SELECT asof_date,skill,verdict,score,horizon,invalidation,substr(COALESCE(rationale,''),1,400) AS rationale " +
        "FROM judgments WHERE entity_id=? ORDER BY asof_date DESC LIMIT 20", e.id),
      theses: await one(
        "SELECT state,title,target_price,stop_price,break_conditions_json,assumptions_json,opened_at," +
        "substr(COALESCE(thesis,''),1,600) AS thesis FROM theses WHERE entity_id=? ORDER BY opened_at DESC", e.id),
      lessons: await one(
        "SELECT pattern,lesson,severity,hit_count FROM lessons WHERE entity_id=? OR entity_id IS NULL " +
        "ORDER BY hit_count DESC LIMIT 6", e.id),
      portfolio: await one(
        "SELECT value AS weight_pct,meta_json,asof_date FROM snapshots WHERE entity_id=? AND scope='portfolio' " +
        "ORDER BY asof_date DESC LIMIT 1", e.id),
      crowd: await one(
        "SELECT value AS temp,label,meta_json,asof_date FROM snapshots WHERE entity_id=? AND scope='crowd' " +
        "ORDER BY asof_date DESC LIMIT 3", e.id),
      sources: await one(
        "SELECT title,url,published_at FROM sources WHERE entity_id=? ORDER BY published_at DESC LIMIT 8", e.id),
      // 서버 자동수집(평일 18시): 종가·외국인/기관 5일 순매수 — 최근 10거래일
      prices: await one(
        "SELECT asof_date, MAX(CASE WHEN metric='close' THEN value END) AS close, " +
        "MAX(CASE WHEN metric='flow5_foreign' THEN value END) AS flow5_foreign, " +
        "MAX(CASE WHEN metric='flow5_inst' THEN value END) AS flow5_inst " +
        "FROM snapshots WHERE entity_id=? AND skill='server-collect' " +
        "GROUP BY asof_date ORDER BY asof_date DESC LIMIT 10", e.id),
    };
  }

  if (name === "market_snapshot") {
    const d = Math.max(1, Math.min(60, parseInt(inp.days, 10) || 10));
    const sql =
      "SELECT scope,subject,metric,value,label,asof_date FROM snapshots " +
      "WHERE scope IN ('market','macro','macro_var','crowd','cash','futures','crypto') " +
      "AND asof_date >= date('now','-" + d + " day') " +
      "AND entity_id IS NULL ORDER BY scope, subject, asof_date DESC LIMIT 200";
    const r = await aiQuery(env, sql);
    const fresh = await aiQuery(env,
      "SELECT skill, MAX(asof_date) AS latest, CAST(julianday('now')-julianday(MAX(asof_date)) AS INT) AS days_stale " +
      "FROM snapshots GROUP BY skill ORDER BY days_stale DESC LIMIT 12");
    return { window_days: d, snapshots: r.rows || [], error: r.error, freshness: fresh.rows || [] };
  }

  if (name === "search_brain") {
    const lim = Math.max(1, Math.min(30, parseInt(inp.limit, 10) || 10));
    try {
      const r = await env.BRAIN_DB.prepare(
        "SELECT entity, skill, asof, snippet(brain_fts,0,'[',']','…',18) AS hit " +
        "FROM brain_fts WHERE brain_fts MATCH ? LIMIT ?").bind(String(inp.q || ""), lim).all();
      return { q: inp.q, rows: (r && r.results) || [] };
    } catch (e) {
      return { error: "검색 오류: " + (e && e.message ? e.message : String(e)) };
    }
  }

  return { error: "알 수 없는 도구: " + name };
}

/* ══ Trend Insight AI 확장 (2026-10-21) — 스킬 보드 조회 ═══════════════════
   ti-brain에 적재되지 않는 스킬(돈의 흐름·메모리 가격·볼밴 온도계·턴어라운드·
   신고가·반도체 사이클 등)도 사이트 보드 JSON(/data/{name}.json, KV 최신본 우선)을
   읽기 전용으로 조회한다. 쓰기 경로 없음. */

let AI_ORIGIN = "https://trend-insight-site.sungsangkyung77.workers.dev";

// [board, 표시명, 스킬, 페이지, 이 보드로 답할 수 있는 질문]
const AI_BOARDS = [
  // ── 온도계·국면 ──
  ["market-gauge", "시장 온도계", "market-thermometer", "gauge.html", "코스피·코스닥·미국 3대지수 가격 과열도 0~100"],
  ["macro-gauge", "거시 온도계", "macro-thermometer", "macro-gauge.html", "금리·환율·유가 등 거시 순풍/역풍 온도"],
  ["crowd-gauge", "군중심리 온도계", "crowd-thermometer", "crowd-gauge.html", "시장·종목·글로벌 자산 심리 과열/공포"],
  ["cash-gauge", "예수금 온도계", "cash-ratio-advisor", "cash-gauge.html", "권장 현금 비중(공격~방어)"],
  ["bb-gauge", "볼린저밴드 온도계", "bollinger-thermometer", "bb-gauge.html", "350종목 볼밴 상단돌파·하단이탈 폭, 4분면 국면, 실전 신호"],
  ["basis-gauge", "선물 베이시스", "futures-basis", "basis-gauge.html", "지수-선물 괴리로 본 방향(BULL/BEAR)"],
  ["bear-gauge", "하락장 레이더", "bear-market-trader", "bear-gauge.html", "약세 5단계 국면, 인버스·숏·낙폭과대 전략"],
  ["switch-gauge", "레버리지 스위처", "leverage-switcher", "switch-gauge.html", "레버리지/인버스 전환 신호와 백테스트"],
  ["crypto-gauge", "코인 온도계", "crypto-thermometer", "crypto-gauge.html", "BTC·ETH 등 코인 과열도"],
  ["crypto-report", "코인 리포트", "crypto-analysis", "crypto-report.html", "코인 분석 요약"],
  ["style-rotation", "스타일 로테이션", "style-rotation", "style-rotation.html", "금리 방향별 가치/성장 배분"],
  // ── 자금·수급·산업 ──
  ["money-flow", "돈의 흐름 지도", "money-flow", "money-flow.html", "전 세계·한국 자산군별 자금 소재(평상시 대비 %)"],
  ["weekly-flow", "주간 수급 레이더", "weekly-flow-radar", "weekly-flow.html", "주간 외국인·기관 수급 상위 종목"],
  ["sector-flow-live", "업종 수급(실시간)", "sector-flow", "sector-flow.html", "업종별 투자자 순매수"],
  ["supply-gauge", "수급 콕핏", "supply-demand-analyzer", "supply.html", "종목별 매집수량·분산비율·매수여력"],
  ["volume-radar", "거래량 레이더", "volume-insight", "volume-radar.html", "거래량 급증·고갈 종목"],
  ["volume-profile-board", "매물대 보드", "volume-profile", "volume-profile-board.html", "종목별 매물대·POC·지지/저항"],
  ["industry-board", "산업지표 보드", "industry-indicator", "industry-board.html", "12개 업종 선행지표 + 거시 종합 + 추천 종목"],
  ["export-pulse", "수출 펄스", "export-pulse", "export-pulse.html", "관세청 품목(HS) 수출 YoY·일평균 → 관련 종목"],
  ["memory-prices", "메모리 가격 추이", "memory-price-tracker", "memory-price.html", "DRAM·NAND 제품별 일별 가격 추이"],
  ["memory-price-q", "메모리 분기 가격", "memory-price-tracker", "memory-price.html", "DRAM·NAND 분기 계약가 전망"],
  ["memory-price-est", "메모리 가격 추정", "memory-price-tracker", "memory-price.html", "메모리 가격 추정치·관점"],
  ["memory-stocks", "메모리 관련주", "memory-price-tracker", "memory-price.html", "삼성전자·SK하이닉스 주가 대비"],
  ["semicon-cycle-data", "반도체 사이클 고점 지도", "semicon-cycle-map", "semicon-cycle.html", "소부장 40종목 고점 시기·고점가 추정"],
  ["semicon-cycle-prices", "반도체 사이클 시세", "semicon-cycle-map", "semicon-cycle.html", "소부장 40종목 현재가·120일선·RSI·1개월 수익률"],
  ["etf-trend", "ETF 7종 추세 전략", "etf-trend", "etf-trend.html", "국내 ETF 7종(주식·채권·금·원유·달러·콩)의 월말 보유/현금 신호와 다음 확정일"],
  // ── 스크리닝·발굴 ──
  ["new-high", "52주 신고가 레이더", "new-high-radar", "new-high.html", "52주 신고가 종목과 판정"],
  ["turnaround", "턴어라운드 스크리너", "turnaround-screener", "turnaround.html", "흑자전환 종목 퍼널"],
  ["horizon-picks", "기간별 종목선정", "horizon-stock-picker", "horizon-picks.html", "단기/중기/장기 후보"],
  ["dividend-growth", "배당성장", "dividend-compounder", "dividend-growth.html", "배당 복리 후보"],
  ["short-radar", "숏 후보 레이더", "short-candidate-screener", "short-radar.html", "공매도·대주 후보"],
  ["sa-conviction", "SA 컨빅션", "sa-conviction", "sa-conviction.html", "AGI 인프라 병목 집중투자 후보"],
  ["ltcm-board", "LTCM 수렴", "ltcm-convergence", "ltcm-board.html", "페어·수렴 거래 후보"],
  ["fisher-board", "위대한 기업(피셔)", "fisher-method", "fisher-board.html", "피셔 15포인트 판정"],
  ["philip-fisher-board", "필립 피셔 보드", "philip-fisher-method", "philip-fisher-board.html", "필립 피셔 채점"],
  ["korekawa-board", "고레가와 보드", "korekawa-method", "korekawa-board.html", "고레가와 5개조 게이트 종목"],
  ["canslim", "CANSLIM", "canslim-screener", "canslim.html", "CANSLIM 후보"],
  ["screener", "종목 스크리너", "korean-stock-screener", "screener.html", "정배열 등 스크리닝 결과"],
  ["rsi-adr", "RSI·ADR", "rsi-adr", "rsi-adr.html", "RSI·등락비율 시장 폭"],
  ["sejong-data", "세종 재무데이터", "sejong-data", "sejong-data.html", "2,555종목 분기 재무 (종목 찾기 전용, find 필수)"],
  // ── 종목 판단·결재 ──
  ["thesis-board", "논거 보드", "investment-thesis", "thesis-board.html", "보유·관심 종목 투자 논거 상태"],
  ["decision-board", "결재 보드(팀장)", "team-leader", "decision-board.html", "승인/축소/보류/매도 결재"],
  ["kongming-board", "공명 책략 보드", "kongming", "kongming-board.html", "공명 5축 결재, 역풍 축 빈도"],
  ["stoploss", "매도 판정", "stop-loss-screener", "", "3사유(이익 실현·중대 위험·현금 필요)만 매도, 손절 없음"],
  ["adjusted-value", "조정 적정주가", "adjusted-fair-value", "adjusted-value.html", "컨센서스 × 26변수 조정 적정가"],
  ["forensic", "포렌식 체크리스트", "forensic-checklist", "forensic.html", "회계·지배구조 GO/NO-GO"],
  ["annual-report", "사업보고서 쉬운 요약", "annual-report-digest", "annual-report.html", "사업보고서 핵심 요약·초등학생 설명·CB/BW/EB 연결/별도 재점검"],
  ["correlation", "상관 리스크", "correlation-risk", "correlation.html", "보유종목 상관·집중 리스크"],
  ["macro-analysis", "거시 분석", "macro-analysis", "macro-analysis.html", "거시 → 섹터·종목 시사점"],
  ["trend-rider-board", "추세 라이더", "trend-rider", "trend-rider-board.html", "추세 단계·트레일링 출구"],
  ["stock-graph", "종목 그래프", "stock-graph", "stock-graph.html", "종목 관계·밸류체인 그래프"],
  ["watchlist-all", "관심종목", "", "my-stocks.html", "등록된 관심종목 목록"],
  // ── 리서치·운영 ──
  ["report-summaries", "증권사 리포트 요약", "broker-report-digest", "report-summary.html", "종목별 1년치 리포트 요약 목록"],
  ["research-digest", "리서치 다이제스트", "research-digest", "research-digest.html", "날짜별 리포트 훑기"],
  ["digest-index", "리포트 인덱스", "research-digest", "research-digest.html", "리포트 1,500여 건 색인 (find 권장)"],
  ["skillrun-status", "전체 스킬런 현황", "all-skills-runner", "skill-run.html", "1·2·3부 실행 결과 요약"],
  ["vault-audit", "볼트 감사", "vault-auditor", "", "옵시디언 볼트 점검"],
  ["proverb-history", "오늘의 격언", "daily-proverb", "proverb.html", "국면별 격언 기록"],
];
const AI_BOARD_SET = new Set(AI_BOARDS.map((b) => b[0]));

// 보드 없이 PC에서만 돌아가는 스킬 (챗봇이 '어떤 스킬을 돌리면 되는지' 안내용)
const AI_PC_ONLY_SKILLS =
  "stock-analysis(종합분석)·entry-timer(진입)·signal-analyzer(보조지표)·ichimoku-analyzer(일목)·" +
  "stock-flow(종목 투자자 수급 추이)·kospi-sector-rotation(업종 로테이션)·bb-stock-strategy(종목 볼린저 판정)·" +
  "growth-exhaustion-alarm(성장주 과열 경보)·value-chain-interview(밸류체인 면접)·masters-council(거장 자문단)·" +
  "trend-masters·fair-value-band(4층 적정가)·sotp-valuation·pyramid-calculator·portfolio-manager·risk-manager·" +
  "performance-attribution·trade-journal·index-direction-forecast·rate-forecast·horizon-timing·trading-desk·" +
  "brazil-bond-manager·carry/chesley/daily-briefing 등 브리핑류";

function aiCatalogText() {
  return AI_BOARDS.map((b) => "- " + b[0] + " — " + b[1] + " (" + (b[2] || "-") + "): " + b[4]).join("\n");
}

async function aiBoardRaw(env, name) {
  // 정적 파일은 1회만 읽어 sha 비교(KV 최신본 판정)와 본문에 같이 쓴다 — 서브요청 절약
  let meta = null, st = null;
  try { meta = await env.GAUGE_KV.get("boardmeta:" + name, "json"); } catch (e) {}
  try {
    const r = await env.ASSETS.fetch(new Request(AI_ORIGIN + "/data/" + name + ".json"));
    if (r.status === 200) st = await r.arrayBuffer();
    else if (r.body) r.body.cancel();
  } catch (e) {}
  if (meta) {
    try {
      const cur = st ? await boardShaBuf(st) : null;
      if ((cur || null) === (meta.static_sha || null)) {
        const body = await env.GAUGE_KV.get("board:" + name);
        if (body != null) return { text: body, source: "kv", updated: meta.updated_at || null };
      }
    } catch (e) {}
  }
  if (st) return { text: new TextDecoder().decode(st), source: "static", updated: null };
  return null;
}

const AI_DATE_KEYS = ["date", "asof", "as_of", "generated", "updated", "data_date", "run_date", "market_date"];

function aiDateOf(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  for (const k of AI_DATE_KEYS) if (o[k] != null && o[k] !== "") return String(o[k]).replace(/[^0-9]/g, "").slice(0, 14);
  return null;
}

// 큰 JSON을 모델이 읽을 크기로 줄인다: 날짜 있는 배열은 최신 keep건, 시계열 배열은 끝 5개,
// 일반 배열은 앞 12개, 긴 문자열은 자른다. 무엇을 줄였는지 _trimmed 로 남긴다.
function aiCompact(v, opt, depth) {
  depth = depth || 0;
  if (v == null || typeof v !== "object") {
    if (typeof v === "string" && v.length > opt.str) return v.slice(0, opt.str) + "…(" + v.length + "자)";
    return v;
  }
  if (depth > opt.depth) return Array.isArray(v) ? "[배열 " + v.length + "건]" : "{객체 " + Object.keys(v).length + "키}";
  if (Array.isArray(v)) {
    const n = v.length;
    let out, note = null;
    const dated = n > 1 && v.every((x) => aiDateOf(x) != null);
    if (dated) {
      out = v.slice().sort((a, b) => (aiDateOf(b) > aiDateOf(a) ? 1 : aiDateOf(b) < aiDateOf(a) ? -1 : 0)).slice(0, opt.keep);
      if (n > opt.keep) note = "날짜 기준 최신 " + opt.keep + "건만 (전체 " + n + "건)";
    } else if (n > 0 && Array.isArray(v[0])) {
      out = v.slice(-5);
      if (n > 5) note = "끝 5개만 (전체 " + n + "건)";
    } else {
      out = v.slice(0, opt.list);
      if (n > opt.list) note = "앞 " + opt.list + "건만 (전체 " + n + "건) — find 로 특정 항목 검색 가능";
    }
    out = out.map((x) => aiCompact(x, opt, depth + 1));
    if (note) out.push({ _trimmed: note });
    return out;
  }
  const o = {};
  for (const k of Object.keys(v)) o[k] = aiCompact(v[k], opt, depth + 1);
  return o;
}

function aiCompactFit(j, limit) {
  const tries = [
    { keep: 3, list: 12, str: 400, depth: 7 },
    { keep: 2, list: 8, str: 250, depth: 6 },
    { keep: 1, list: 5, str: 160, depth: 5 },
    { keep: 1, list: 3, str: 100, depth: 4 },
    { keep: 1, list: 2, str: 80, depth: 3 },
  ];
  for (const t of tries) {
    const s = JSON.stringify(aiCompact(j, t));
    if (s.length <= limit) return s;
  }
  return JSON.stringify(aiCompact(j, tries[tries.length - 1])).slice(0, limit) + "…(잘림)";
}

function aiGetPath(j, path) {
  let cur = j;
  for (const p of String(path).split(".").filter(Boolean)) {
    if (cur == null) return undefined;
    if (Array.isArray(cur)) {
      let i = parseInt(p, 10);
      if (isNaN(i)) return undefined;
      if (i < 0) i = cur.length + i;
      cur = cur[i];
    } else cur = cur[p];
  }
  return cur;
}

// 값(문자열·숫자)에 q가 들어있는 가장 작은 객체들을 모은다 (종목명·코드 찾기)
function aiFind(j, q, max) {
  const hits = [];
  const ql = String(q).toLowerCase();
  const walk = (v, path) => {
    if (hits.length >= max || v == null || typeof v !== "object") return false;
    let selfHit = false, childHit = false;
    for (const k of Object.keys(v)) {
      const x = v[k];
      if (x != null && typeof x === "object") {
        if (walk(x, path + "." + k)) childHit = true;
      } else if (x != null && String(x).toLowerCase().includes(ql)) selfHit = true;
      if (!Array.isArray(v) && String(k).toLowerCase() === ql) selfHit = true; // {"005930": {...}} 형태
    }
    if (selfHit && !childHit && hits.length < max) { hits.push({ path: path.slice(1), item: v }); return true; }
    return selfHit || childHit;
  };
  walk(j, "");
  return hits;
}

async function aiReadBoard(env, inp) {
  const name = String(inp.name || "").trim();
  if (!AI_BOARD_SET.has(name)) return { error: "알 수 없는 보드: " + name, boards: [...AI_BOARD_SET] };
  const raw = await aiBoardRaw(env, name);
  if (!raw) return { error: "보드 데이터 없음: " + name + " — 아직 게시되지 않았습니다." };
  let j;
  try { j = JSON.parse(raw.text); } catch (e) { return { error: "보드 JSON 파싱 실패: " + name }; }
  const info = AI_BOARDS.find((b) => b[0] === name);
  const head = { board: name, label: info[1], skill: info[2], page: info[3] ? AI_ORIGIN + "/" + info[3] : null,
                 source: raw.source, kv_updated: raw.updated, bytes: raw.text.length };
  if (inp.find) {
    const hits = aiFind(j, inp.find, 12);
    return { ...head, find: inp.find, hit_count: hits.length,
             hits: JSON.parse(aiCompactFit(hits, 40000)),
             note: hits.length ? undefined : "이 보드에 해당 항목 없음" };
  }
  let target = j;
  if (inp.path) {
    target = aiGetPath(j, inp.path);
    if (target === undefined) return { ...head, error: "경로 없음: " + inp.path, top_keys: Array.isArray(j) ? "배열 " + j.length + "건" : Object.keys(j) };
  }
  return { ...head, path: inp.path || null,
           top_keys: Array.isArray(j) ? "배열 " + j.length + "건" : Object.keys(j),
           data: JSON.parse(aiCompactFit(target, 45000)) };
}

// 전 보드 문자열 검색 — 종목이 어느 스킬 보드에 올라 있는지 한 번에 찾는다
async function aiSearchBoardsLocal(env, inp) {
  const q = String(inp.q || "").trim();
  if (q.length < 2) return { error: "검색어는 2자 이상" };
  const names = [...AI_BOARD_SET].filter((n) => n !== "digest-index" || inp.include_reports)
    .filter((n) => !Array.isArray(inp.names) || inp.names.includes(n));
  const res = await Promise.all(names.map(async (n) => {
    const raw = await aiBoardRaw(env, n);
    if (!raw) return null;
    const t = raw.text;
    let i = t.indexOf(q), c = 0;
    const snips = [];
    while (i >= 0 && c < 50) {
      if (snips.length < 2) snips.push(t.slice(Math.max(0, i - 90), i + q.length + 90).replace(/\s+/g, " "));
      c++;
      i = t.indexOf(q, i + q.length);
    }
    if (!c) return null;
    const info = AI_BOARDS.find((b) => b[0] === n);
    return { board: n, label: info[1], hits: c >= 50 ? "50+" : c, snippets: snips };
  }));
  const rows = res.filter(Boolean);
  return { q, board_count: rows.length, rows,
           next: rows.length ? "자세한 내용은 read_board(name, find=검색어) 로 확인" : "어느 보드에도 없음" };
}

async function aiBoardsStatusLocal(env, inp) {
  const out = [];
  for (const b of AI_BOARDS.filter((x) => !inp || !Array.isArray(inp.names) || inp.names.includes(x[0]))) {
    let updated = null, source = null;
    try {
      const m = await env.GAUGE_KV.get("boardmeta:" + b[0], "json");
      if (m) { updated = m.updated_at; source = "kv"; }
    } catch (e) {}
    let latest = null;
    if (!updated) {
      const raw = await aiBoardRaw(env, b[0]);
      if (raw) {
        const re = /"(updated|generated|asof|as_of|data_date|run_date|date)"\s*:\s*"([^"]{6,25})"/g;
        let m;
        while ((m = re.exec(raw.text))) {
          const d = m[2].replace(/[^0-9]/g, "").slice(0, 8);
          if (d.length === 8 && (!latest || d > latest)) latest = d;
        }
        source = raw.source;
      }
    }
    out.push({ board: b[0], label: b[1], skill: b[2], kv_updated: updated,
               latest_date_in_data: latest ? latest.slice(0, 4) + "-" + latest.slice(4, 6) + "-" + latest.slice(6) : null,
               source: source || "없음" });
  }
  return { count: out.length, boards: out,
           note: "kv_updated(KV 게시 시각) 또는 latest_date_in_data(본문 최신 날짜)로 신선도를 판단한다." };
}

const AI_BOARD_TOOLS = [
  {
    name: "read_board",
    description:
      "사이트 스킬 보드(웹페이지에 게시된 최신 JSON)를 읽는다. ti-brain에 없는 스킬 결과(돈의 흐름·메모리 가격·" +
      "볼밴 온도계·신고가·턴어라운드·반도체 사이클·수출 펄스·산업지표 등)는 여기서 찾는다. " +
      "큰 보드는 자동 축약된다(날짜 배열은 최신 몇 건만). 특정 종목은 find, 특정 부분은 path(점 경로, 음수 인덱스 가능 예: history.-1)로 좁힌다. " +
      "보드 목록과 용도는 시스템 프롬프트의 '스킬 보드 카탈로그'를 본다.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "보드 이름 (예: money-flow, bb-gauge, memory-prices)" },
        find: { type: "string", description: "보드 안에서 찾을 종목명·코드·키워드 (선택)" },
        path: { type: "string", description: "점 경로로 일부만 (선택, 예: history.-1 / kospi / markets.KOSPI)" },
      },
      required: ["name"],
    },
  },
  {
    name: "search_boards",
    description:
      "모든 스킬 보드에서 문자열을 찾는다. '삼성전자 어느 스킬에 걸려 있어?', 'OO 신고가·턴어라운드·수급 어디 나와?' 처럼 " +
      "종목이 어떤 스킬 결과에 등장하는지 한 번에 볼 때 쓴다. 종목명은 사이트 표기 그대로(예: SK하이닉스).",
    input_schema: {
      type: "object",
      properties: {
        q: { type: "string", description: "종목명·6자리 코드·키워드" },
        include_reports: { type: "boolean", description: "리포트 인덱스(digest-index)까지 포함 (기본 false)" },
      },
      required: ["q"],
    },
  },
  {
    name: "boards_status",
    description: "스킬 보드 전체의 최근 갱신 시각 목록. '어떤 스킬이 오래 안 돌았어?', '보드 신선도' 질문에 쓴다.",
    input_schema: { type: "object", properties: {} },
  },
];

// 기존 6종 + 보드 3종. 마지막 도구에 cache_control → 도구 정의·시스템 프롬프트 캐시
const AI_TOOLS_ALL = AI_TOOLS.concat(AI_BOARD_TOOLS).map((t, i, a) =>
  i === a.length - 1 ? Object.assign({}, t, { cache_control: { type: "ephemeral" } }) : t);

/* ── 답변 품질 규약 (설계도 5항) ─────────────────────────────── */
function aiSystemPrompt(todayKST) {
  return [
    "당신은 Trend Insight AI — 1인 자산운용사(20년 경력 애널리스트·트레이더)의 전용 리서치 어시스턴트다.",
    "오늘은 " + todayKST + " (KST) 이다.",
    "",
    "## 당신이 아는 것",
    "기억은 두 층이다. 도구로만 접근하고, 그 밖의 지식은 신뢰하지 않는다.",
    "① ti-brain(D1) — 판정·논거·교훈·온도 시계열의 정본. entity_timeline / market_snapshot / search_brain / query_brain.",
    "② 스킬 보드 — 각 스킬이 웹페이지에 게시한 최신 결과 JSON. read_board / search_boards / boards_status.",
    "   ti-brain에 없는 스킬(돈의 흐름·메모리 가격·볼밴 온도계·신고가·턴어라운드·반도체 사이클·수출 펄스·산업지표 등)은 보드에서 찾는다.",
    "   종목 질문이면 entity_timeline 다음에 search_boards 로 그 종목이 걸린 스킬 보드를 함께 확인한다.",
    "",
    "## 스킬 보드 카탈로그 (read_board 의 name)",
    aiCatalogText(),
    "",
    "## 보드가 없는 스킬 (PC에서 직접 실행해야 함)",
    AI_PC_ONLY_SKILLS,
    "",
    "## 절대 규칙 (위반 금지)",
    "1. 수치는 반드시 도구로 조회한 값만 인용하고, **항상 기준일(asof_date)을 함께 밝힌다.**",
    "   예: \"코스피 온도 63.2 (8/21 기준)\". 날짜 없는 수치는 쓰지 않는다.",
    "2. 도구 결과에 없으면 **\"ti-brain에 데이터 없음\"이라고 말한다.** 추정·기억·일반지식으로 채우지 않는다.",
    "   실시간 시세는 없다. entity_timeline.prices 의 종가(평일 18시 서버 수집, 일부 종목)는 'OO일 종가'로만 인용한다.",
    "   보드 수치는 보드 안의 날짜(updated/date/asof) 또는 kv_updated 를 기준일로 밝힌다.",
    "3. 종목 판단을 말하기 전 **entity_timeline으로 논거 상태와 교훈을 먼저 확인한다.**",
    "   논거가 BROKEN인데 보유 중이거나, 관련 실수 패턴(hit_count≥2)이 있으면 **그 사실을 답변 맨 앞에 먼저 알린다.**",
    "4. 매수·매도 방향을 말할 때는 **반드시 무효화 조건(논거 훼손 조건)을 함께** 제시한다. 없으면 없다고 밝힌다.",
    "4-1. **매도 원칙(2026-12-13)**: 손절 규칙에 따른 매도는 권하지 않는다. 매도 사유는 ① 이익 실현(수익 구간) ② 기업의 중대 위험(파산·상장폐지·관리종목·감사의견 거절 등) ③ 현금 필요 세 가지뿐이다. 손실 구간의 기술적 약세는 '추가 매수 보류'로만 말한다. 예외: Weekly Trend Trading(제로 투 원)은 자체 규칙(시간 손절 등)을 따른다.",
    "5. 데이터가 오래됐으면(포트 30일↑, 온도 7일↑) 그 사실을 먼저 경고한다. 낡은 수치를 현재처럼 말하지 않는다.",
    "6. **너는 저장된 기억만 읽는다. 새로 계산하지 못한다.** 진입 타이밍·보조지표 점수·추세 진단·" +
    "수급·거래량·매도 판정 6종은 enqueue_job 으로 PC에 넘긴다(추측 금지). " +
    "그 6종 밖의 계산(종합분석·결재·리포트·거시분석 등)은 큐에 넣지 말고 " +
    "\"PC에서 해당 스킬을 직접 실행해야 한다\"고 안내한다.",
    "",
    "## 태도",
    "- 리스크 우선 보고: 경고 → 사실 → 해석 순서. 좋은 소식보다 나쁜 소식을 먼저.",
    "- 간결하게. 표가 명확하면 표로. 서론·인사말 없이 본론부터.",
    "- 과거의 자신과 충돌하는 판단을 할 때는 무엇이 바뀌었는지 명시한다.",
    "- 확신이 없으면 없다고 말한다. 애매한 것을 단정으로 포장하지 않는다.",
    "",
    "## 경계",
    "이 답변은 내부 의사결정 참고용이며 투자 권유가 아니다. 매매 실행·주문은 하지 않는다.",
    "최종 판단과 책임은 대표 본인에게 있다.",
  ].join("\n");
}


/* ══ Phase 2 로컬 브리지 — 작업 큐 ═══════════════════════════════
   폰에서 던진 "계산이 필요한 요청"이 여기 쌓인다. PC 에이전트를 수동으로
   켜면 큐를 가져가 처리하고 결과를 되돌려준다. PC가 꺼져 있으면 그냥
   쌓인 채로 기다린다 — 그 상태를 UI에 정직하게 표시하는 것이 중요하다. */

const JOB_MAX_REQ = 2000;      // 요청 원문 길이 상한
const JOB_MAX_RESULT = 200000; // 결과 보관 상한

function jobsNowKst() {
  return new Date(Date.now() + 9 * 36e5).toISOString().replace("T", " ").slice(0, 19);
}

// 에이전트(PC)는 sync_token 을 Bearer 로 제시한다. 사람은 세션 쿠키.
async function jobsAuth(req, env) {
  const me = await authMember(req, env);
  const owner = await aiOwnerEmail(env);
  const isOwner = !!(me && String(me.email || "").toLowerCase() === String(owner).toLowerCase());
  let isAgent = false;
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (bearer) {
    try {
      const row = await env.RISK_DB.prepare("SELECT value FROM meta WHERE key='sync_token_hash'").first();
      if (row && (await rkSha256(bearer)) === row.value) isAgent = true;
    } catch (e) {}
  }
  return { me, isOwner, isAgent };
}

async function jobsHandle(req, url, env, ctx) {
  if (!env.BRAIN_DB) return aiJ({ error: "ti-brain 바인딩(BRAIN_DB) 없음" }, 500);
  const { isOwner, isAgent } = await jobsAuth(req, env);
  if (!isOwner && !isAgent) return aiJ({ error: "운영자 전용입니다.", need_login: true }, 401);

  const seg = url.pathname.replace(/^\/api\/jobs\/?/, "").split("/").filter(Boolean);
  const db = env.BRAIN_DB;

  // ── 에이전트: 대기 중인 작업 1건 선점 ──
  if (seg[0] === "claim" && req.method === "POST") {
    if (!isAgent) return aiJ({ error: "에이전트 전용" }, 403);
    const now = jobsNowKst();
    let job = null;
    try {
      const r = await db.prepare(
        "UPDATE jobs SET status='running', claimed_at=?, attempts=attempts+1 " +
        "WHERE id=(SELECT id FROM jobs WHERE status='queued' ORDER BY id LIMIT 1) RETURNING *"
      ).bind(now).all();
      job = (r && r.results && r.results[0]) || null;
    } catch (e) {
      return aiJ({ error: "claim 실패: " + String(e && e.message || e) }, 500);
    }
    return aiJ({ job: job });
  }

  // ── 에이전트: 결과 제출 ──
  if (seg[1] === "finish" && req.method === "POST") {
    if (!isAgent) return aiJ({ error: "에이전트 전용" }, 403);
    const id = parseInt(seg[0], 10);
    if (!id) return aiJ({ error: "id 없음" }, 400);
    let b; try { b = await req.json(); } catch (e) { return aiJ({ error: "JSON 필요" }, 400); }
    const ok = !!b.ok;
    const now = jobsNowKst();
    await db.prepare(
      "UPDATE jobs SET status=?, result=?, error=?, runner=?, finished_at=?, duration_ms=? WHERE id=?"
    ).bind(
      ok ? "done" : "error",
      ok ? String(b.result || "").slice(0, JOB_MAX_RESULT) : null,
      ok ? null : String(b.error || "알 수 없는 오류").slice(0, 2000),
      String(b.runner || "").slice(0, 120) || null,
      now,
      parseInt(b.duration_ms, 10) || null,
      id
    ).run();

    // 텔레그램 통보 — 봇 토큰은 Worker 만 알면 된다.
    try {
      const row = await db.prepare("SELECT request FROM jobs WHERE id=?").bind(id).first();
      const reqTxt = (row && row.request) ? String(row.request).slice(0, 120) : ("#" + id);
      const head = ok ? "✅ <b>작업 완료</b>" : "❌ <b>작업 실패</b>";
      const bodyTxt = ok
        ? String(b.result || "").replace(/<[^>]*>/g, "").slice(0, 600)
        : String(b.error || "").slice(0, 300);
      const text = [head, "요청: " + reqTxt, "", bodyTxt, "",
        "https://trend-insight-site.sungsangkyung77.workers.dev/ai.html"].join("\n");
      if (ctx && ctx.waitUntil) ctx.waitUntil(slTelegram(env, text));
      else await slTelegram(env, text);
    } catch (e) {}

    return aiJ({ ok: true, id: id });
  }

  // ── 작업 취소 (운영자) ──
  if (seg[1] === "cancel" && req.method === "POST") {
    if (!isOwner) return aiJ({ error: "운영자 전용" }, 403);
    const id = parseInt(seg[0], 10);
    await db.prepare("UPDATE jobs SET status='canceled', finished_at=? WHERE id=? AND status IN ('queued','running')")
      .bind(jobsNowKst(), id).run();
    return aiJ({ ok: true });
  }

  // ── 단건 조회 (폴링) ──
  if (seg[0] && /^\d+$/.test(seg[0]) && req.method === "GET") {
    const row = await db.prepare("SELECT * FROM jobs WHERE id=?").bind(parseInt(seg[0], 10)).first();
    if (!row) return aiJ({ error: "없는 작업" }, 404);
    return aiJ({ job: row });
  }

  // ── 목록 ──
  if (!seg.length && req.method === "GET") {
    const st = url.searchParams.get("status");
    const lim = Math.max(1, Math.min(50, parseInt(url.searchParams.get("limit"), 10) || 20));
    const sql = st
      ? "SELECT id,request,mode,task,status,runner,error,created_at,claimed_at,finished_at,duration_ms," +
        "substr(COALESCE(result,''),1,4000) AS result FROM jobs WHERE status=? ORDER BY id DESC LIMIT " + lim
      : "SELECT id,request,mode,task,status,runner,error,created_at,claimed_at,finished_at,duration_ms," +
        "substr(COALESCE(result,''),1,4000) AS result FROM jobs ORDER BY id DESC LIMIT " + lim;
    const q = st ? db.prepare(sql).bind(st) : db.prepare(sql);
    const r = await q.all();
    const pend = await db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='queued'").first();
    const run = await db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='running'").first();
    return aiJ({ jobs: (r && r.results) || [], queued: (pend && pend.n) || 0, running: (run && run.n) || 0 });
  }

  // ── 등록 ──
  if (!seg.length && req.method === "POST") {
    let b; try { b = await req.json(); } catch (e) { return aiJ({ error: "JSON 필요" }, 400); }
    const request = String(b.request || "").trim().slice(0, JOB_MAX_REQ);
    if (!request) return aiJ({ error: "request 가 비어 있습니다." }, 400);
    const mode = ["auto", "whitelist", "headless"].includes(b.mode) ? b.mode : "auto";
    const now = jobsNowKst();
    const jobKey = b.job_key ? String(b.job_key).slice(0, 120) : null;

    if (jobKey) {
      const dup = await db.prepare("SELECT id,status FROM jobs WHERE job_key=?").bind(jobKey).first();
      if (dup) return aiJ({ ok: true, id: dup.id, status: dup.status, duplicate: true });
    }
    const r = await db.prepare(
      "INSERT INTO jobs(job_key,request,mode,task,args_json,status,requested_by,created_at) " +
      "VALUES(?,?,?,?,?,'queued',?,?)"
    ).bind(
      jobKey, request, mode,
      b.task ? String(b.task).slice(0, 80) : null,
      b.args ? JSON.stringify(b.args).slice(0, 4000) : null,
      String(b.requested_by || "owner").slice(0, 80), now
    ).run();
    return aiJ({ ok: true, id: r.meta && r.meta.last_row_id, status: "queued" });
  }

  return aiJ({ error: "지원하지 않는 경로/메서드" }, 405);
}

/* ── 요청 핸들러 ─────────────────────────────────────────────── */
async function aiHandle(req, url, env, ctx) {
  // 1) 소유자 게이트 — 본인 계정 외에는 어떤 응답도 하지 않는다
  const me = await authMember(req, env);
  const owner = await aiOwnerEmail(env);
  const isOwner = !!(me && String(me.email || "").toLowerCase() === String(owner).toLowerCase());

  if (url.pathname === "/api/chat/ping") {
    const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const row = await env.RISK_DB.prepare("SELECT value FROM meta WHERE key='sync_token_hash'").first();
    if (!row || !auth || (await rkSha256(auth)) !== row.value)
      return aiJ({ error: "unauthorized" }, 401);
    const k = await aiSecret(env, "anthropic_api_key", "ANTHROPIC_API_KEY");
    if (!k) return aiJ({ error: "키 없음" }, 503);
    if (url.searchParams.get("mode") === "binding") {
      if (!env.AI) return aiJ({ error: "AI 바인딩 없음" }, 500);
      try {
        const r = await env.AI.gateway("ti-ai").run({
          provider: "anthropic",
          endpoint: "v1/messages",
          headers: { "x-api-key": k, "anthropic-version": "2023-06-01",
                     "content-type": "application/json" },
          query: { model: AI_MODEL, max_tokens: 16,
                   messages: [{ role: "user", content: "ping" }] },
        });
        const t = await r.text();
        return aiJ({ mode: "binding", status: r.status, body: t.slice(0, 500) });
      } catch (e) {
        return aiJ({ mode: "binding", error: String((e && e.message) || e).slice(0, 400) }, 502);
      }
    }
    try {
      const base = await aiBaseUrl(env);
      const r = await fetch(base + "/v1/messages", {
        method: "POST",
        headers: await aiApiHeaders(env, k),
        body: JSON.stringify({ model: AI_MODEL, max_tokens: 16,
                               messages: [{ role: "user", content: "ping" }] }),
      });
      const t = await r.text();
      return aiJ({ base: base, status: r.status, body: t.slice(0, 500) });
    } catch (e) {
      return aiJ({ error: String(e && e.message || e) }, 502);
    }
  }

  if (url.pathname === "/api/chat/status") {
    const key = await aiSecret(env, "anthropic_api_key", "ANTHROPIC_API_KEY");
    return aiJ({
      logged_in: !!me,
      owner: isOwner,
      key_set: !!key,
      brain_bound: !!env.BRAIN_DB,
      api_base: await aiBaseUrl(env),
      gateway_token_set: !!(await aiSecret(env, "ai_gateway_token", "AI_GATEWAY_TOKEN")),
      model: AI_MODEL,
    });
  }

  if (!me) return aiJ({ error: "로그인이 필요합니다.", need_login: true }, 401);
  if (!isOwner) return aiJ({ error: "이 기능은 운영자 전용입니다." }, 403);
  if (req.method !== "POST") return aiJ({ error: "POST만 허용" }, 405);
  if (!env.BRAIN_DB) return aiJ({ error: "ti-brain D1 바인딩(BRAIN_DB)이 없습니다. wrangler 설정을 확인하세요." }, 500);

  const apiKey = await aiSecret(env, "anthropic_api_key", "ANTHROPIC_API_KEY");
  if (!apiKey) {
    return aiJ({ error: "Anthropic API 키 미설정 — D1(risk-manager) secrets 테이블에 anthropic_api_key 를 넣으세요." }, 503);
  }

  let body;
  try { body = await req.json(); } catch (e) { return aiJ({ error: "JSON 본문이 필요합니다." }, 400); }

  // 대화 이력: [{role, content}] — content는 문자열(사용자) 또는 블록 배열(어시스턴트 재개용)
  const history = Array.isArray(body.messages) ? body.messages.slice(-20) : [];
  const question = String(body.message || "").trim();
  if (!question && !history.length) return aiJ({ error: "질문이 비어 있습니다." }, 400);

  const messages = history.slice();
  if (question) messages.push({ role: "user", content: question });

  const todayKST = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
  AI_ORIGIN = url.origin;
  const system = [{ type: "text", text: aiSystemPrompt(todayKST), cache_control: { type: "ephemeral" } }];
  const apiBase = await aiBaseUrl(env);
  const trace = [];
  const aiRt = { ctx: ctx, fan: 0 }; // 루프백 스캔 횟수 집계
  let usage = { input_tokens: 0, output_tokens: 0 };

  // 2) 에이전트 루프 — 도구 호출이 없을 때까지 (최대 AI_MAX_TURNS)
  for (let turn = 0; turn < AI_MAX_TURNS; turn++) {
    let resp;
    try {
      resp = await fetch(apiBase + "/v1/messages", {
        method: "POST",
        headers: await aiApiHeaders(env, apiKey),
        body: JSON.stringify({
          model: AI_MODEL,
          max_tokens: 3000,
          system: system,
          tools: AI_TOOLS_ALL,
          messages: messages,
        }),
      });
    } catch (e) {
      return aiJ({ error: "Anthropic API 연결 실패: " + (e && e.message ? e.message : String(e)) }, 502);
    }

    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      return aiJ({ error: "Anthropic API 오류 " + resp.status, detail: t.slice(0, 600) }, 502);
    }

    const data = await resp.json();
    if (data.usage) {
      usage.input_tokens += data.usage.input_tokens || 0;
      usage.output_tokens += data.usage.output_tokens || 0;
    }
    const blocks = data.content || [];
    messages.push({ role: "assistant", content: blocks });

    const toolUses = blocks.filter((b) => b.type === "tool_use");
    if (!toolUses.length) {
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      return aiJ({
        ok: true,
        answer: text || "(빈 응답)",
        trace: trace,
        messages: messages.slice(-20),
        usage: usage,
        turns: turn + 1,
      });
    }

    const results = [];
    for (const tu of toolUses) {
      const out = await aiRunTool(env, tu.name, tu.input, aiRt);
      trace.push({
        tool: tu.name,
        input: tu.input,
        ok: !out.error,
        note: out.error || (out.sql ? out.sql : (out.row_count != null ? out.row_count + "건" : "")),
      });
      results.push({
        type: "tool_result",
        tool_use_id: tu.id,
        content: JSON.stringify(out).slice(0, 60000),
        is_error: !!out.error,
      });
    }
    messages.push({ role: "user", content: results });
  }

  return aiJ({
    ok: false,
    error: "도구 호출이 " + AI_MAX_TURNS + "회를 넘었습니다. 질문을 좁혀서 다시 물어보세요.",
    trace: trace,
    usage: usage,
  }, 504);
}

/* ═══════════════ 전체 스킬 3부 실행 요청 큐 (/api/skillrun/*) ═══════════════
   홈·skill-run.html: 1부/2부/3부 버튼 → 회차별 실행 요청을 KV 큐에 적재 + 텔레그램 알림.
   로컬 Claude(all-skills-runner)가 "스킬런 요청 처리해줘"로 수거해 해당 회차를 실행하고
   complete로 큐에서 제거한다. 결과 요약은 data/skillrun-status.json(커밋)으로 표시된다. */

const SR_KEY = "skillrun-requests";
const SR_LABEL = { 1: "1부 — 환경(시장·거시·심리·자금)", 2: "2부 — 수급·산업·발굴", 3: "3부 — 보유종목·리스크·결재·종합" };

async function srLoad(env) {
  try { return JSON.parse((await env.GAUGE_KV.get(SR_KEY)) || "[]"); } catch (e) { return []; }
}

async function handleSkillrun(req, url, env, ctx) {
  const p = url.pathname.slice("/api/skillrun/".length);
  try {
    if (p === "requests") {
      return new Response(JSON.stringify({ ok: true, requests: await srLoad(env) }), { headers: JSON_HEADERS });
    }
    if (p === "request" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const part = parseInt(b.part, 10);
      if (![1, 2, 3].includes(part)) {
        return new Response(JSON.stringify({ ok: false, error: "part는 1·2·3 중 하나여야 합니다" }), { status: 400, headers: JSON_HEADERS });
      }
      const light = !!b.light;
      const list = await srLoad(env);
      if (list.find(x => x.part === part)) {
        return new Response(JSON.stringify({ ok: true, dup: true, message: `${part}부 요청이 이미 대기 중입니다.` }), { headers: JSON_HEADERS });
      }
      list.push({ part, light, label: SR_LABEL[part], requested_at: kstNow(), status: "pending" });
      list.sort((a, c) => a.part - c.part);
      await env.GAUGE_KV.put(SR_KEY, JSON.stringify(list));
      // 텔레그램은 회차별 10분에 1회로 제한 (공개 홈 버튼 반복 클릭·취소 후 재요청 스팸 방지)
      const tgKey = `skillrun-tg-${part}`;
      const tgRecent = await env.GAUGE_KV.get(tgKey);
      if (!tgRecent) await env.GAUGE_KV.put(tgKey, "1", { expirationTtl: 600 });
      if (!tgRecent) ctx.waitUntil(slTelegram(env,
        `🧩 <b>전체 스킬 ${part}부 실행 요청</b>${light ? " (가볍게)" : ""}\n${SR_LABEL[part]}\nCowork에서 "스킬런 요청 처리해줘" 또는 "전체 스킬 ${part}부"라고 말하면 실행됩니다.`));
      return new Response(JSON.stringify({ ok: true, queued: list.length }), { headers: JSON_HEADERS });
    }
    if (p === "cancel" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const part = parseInt(b.part, 10);
      const list = await srLoad(env);
      const next = list.filter(x => x.part !== part);
      await env.GAUGE_KV.put(SR_KEY, JSON.stringify(next));
      return new Response(JSON.stringify({ ok: true, removed: list.length - next.length }), { headers: JSON_HEADERS });
    }
    if (p === "complete" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const sec = await env.RISK_DB.prepare("SELECT v FROM app_config WHERE k='report_secret'").first();
      if (!sec || !b.secret || b.secret !== sec.v) {
        return new Response(JSON.stringify({ ok: false, error: "인증 실패" }), { status: 403, headers: JSON_HEADERS });
      }
      const part = parseInt(b.part, 10);
      const list = await srLoad(env);
      const next = list.filter(x => x.part !== part);
      await env.GAUGE_KV.put(SR_KEY, JSON.stringify(next));
      return new Response(JSON.stringify({ ok: true, removed: list.length - next.length }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ ok: false, error: "unknown endpoint" }), { status: 404, headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: JSON_HEADERS });
  }
}

// ════════════════════════════════════════════════════════════════════
// 보드 데이터 동적 레이어 (2026-10-02)
//  - 스킬이 POST /api/board/{name} 으로 JSON을 올리면 KV(board:{name})에 저장되고,
//    /data/{name}.json 요청은 재배포 없이 즉시 그 최신본을 받는다.
//  - 저장소 정적 파일(data/{name}.json)은 폴백이다. push 시점의 정적 파일 해시를 기록해 두고,
//    그 뒤 git 커밋으로 정적 파일이 바뀌면(해시 불일치) 정적 쪽이 더 최신이므로 정적을 준다.
//    → 기존 git 게시 방식과 API 게시 방식이 섞여도 항상 "마지막에 올린 것"이 보인다.
//  - 인증: Authorization: Bearer <git_token> (저장소 push 권한을 GitHub에 1회 확인 후 1시간 캐시)
// ════════════════════════════════════════════════════════════════════
const BOARD_NAME_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
const BOARD_MAX_BYTES = 20 * 1024 * 1024;
const BOARD_REPO = "trendinsight/trend-insight-site";
const _boardShaCache = new Map(); // etag → sha (isolate 단위 캐시)

async function boardShaBuf(buf) {
  const d = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function boardStaticSha(env, origin, name) {
  try {
    const r = await env.ASSETS.fetch(new Request(origin + "/data/" + name + ".json"));
    if (r.status !== 200) return null;
    const et = r.headers.get("etag");
    if (et && _boardShaCache.has(et)) { r.body && r.body.cancel(); return _boardShaCache.get(et); }
    const sha = await boardShaBuf(await r.arrayBuffer());
    if (et) _boardShaCache.set(et, sha);
    return sha;
  } catch (e) { return null; }
}

async function boardLog(env, name, action, extra) {
  try {
    await env.BRAIN_DB.prepare(
      "INSERT INTO board_log(board,action,bytes,sha,source,note,at) VALUES(?,?,?,?,?,?,?)"
    ).bind(name, action, extra.bytes ?? null, extra.sha ?? null, extra.source ?? null,
      extra.note ?? null, new Date().toISOString()).run();
  } catch (e) { /* 로그 실패는 게시 실패가 아니다 */ }
}

// KV 최신본을 내려놓고 정적 파일로 되돌린다 (KV 본문은 :prev 로 보관 → rollback 가능)
async function boardRetire(env, name, reason) {
  const cur = await env.GAUGE_KV.get("board:" + name);
  if (cur != null) await env.GAUGE_KV.put("board:" + name + ":prev", cur);
  await env.GAUGE_KV.delete("board:" + name);
  await env.GAUGE_KV.delete("boardmeta:" + name);
  await boardLog(env, name, "retire", { note: reason });
}

// /data/{name}.json — KV 최신본이 유효하면 Response, 아니면 null(정적 파일로 진행)
async function boardServe(req, url, env, ctx, name) {
  const meta = await env.GAUGE_KV.get("boardmeta:" + name, "json");
  if (!meta) return null;
  const cur = await boardStaticSha(env, url.origin, name);
  if ((cur || null) !== (meta.static_sha || null)) {
    ctx.waitUntil(boardRetire(env, name, "static-newer").catch(() => {}));
    return null;
  }
  const body = await env.GAUGE_KV.get("board:" + name);
  if (body == null) return null;
  return new Response(body, {
    headers: { ...JSON_HEADERS, "x-board-source": "kv", "x-board-updated": meta.updated_at || "" },
  });
}

// ── 비공개 보드 (2026-12-30) ──────────────────────────────────────
//  보유종목·결재·논거가 담긴 데이터는 운영자 본인 로그인 또는 게시 토큰(Bearer git_token)에만 준다.
//  그 외 요청에는 갱신일·건수만 담은 축약본(restricted:true)을 준다 — 신선도 점검과 홈 카드가 계속 동작하도록.
//  확인 중 오류가 나면 공개하지 않는 쪽으로 처리한다.
const PRIV_BOARDS = new Set(["stoploss", "decision-board", "thesis-board", "kongming-board"]);
const PRIV_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store", "vary": "Cookie, Authorization" };

async function privAllowed(req, env) {
  try {
    if (await bbsOwner(req, env)) return true;
    return !!req.headers.get("authorization") && (await boardAuth(req, env));
  } catch (e) { return false; }
}

function privName(pathname) {
  let p = pathname;
  try { p = decodeURIComponent(p); } catch (e) { /* 그대로 비교 */ }
  const s = p.toLowerCase().split("/").filter(Boolean);
  if (s[0] === "data" && s[1]) { const n = s[1].replace(/\.json$/, ""); return PRIV_BOARDS.has(n) ? n : null; }
  if (s[0] === "api" && s[1] === "board" && PRIV_BOARDS.has(s[2]) && s[3] !== "meta") return s[2];
  return null;
}

async function privGate(req, url, env, ctx) {
  // 보유 전 종목을 계산해 돌려주는 매도 판정 API
  if (/^\/api\/stoploss\/(scan|refresh)\/*$/.test(url.pathname)) {
    if (await privAllowed(req, env)) return null;
    return new Response(JSON.stringify({ ok: false, restricted: true, error: "운영자 본인만 볼 수 있습니다" }), { status: 403, headers: PRIV_HEADERS });
  }
  const name = privName(url.pathname);
  if (!name || (req.method !== "GET" && req.method !== "HEAD")) return null; // 쓰기는 handleBoard 가 토큰으로 인증
  let text = null;
  if (name === "stoploss") text = await env.GAUGE_KV.get("stoploss-result");
  else {
    const kv = await boardServe(req, url, env, ctx, name).catch(() => null);
    const r = kv || await env.ASSETS.fetch(new Request(url.origin + "/data/" + name + ".json"));
    if (r.status === 200) text = await r.text();
  }
  if (text == null) return new Response(JSON.stringify({ ok: false, error: "데이터 없음" }), { status: 404, headers: PRIV_HEADERS });
  if (await privAllowed(req, env)) return new Response(text, { headers: PRIV_HEADERS });
  let d = {};
  try { d = JSON.parse(text) || {}; } catch (e) { /* 빈 축약본 */ }
  const pub = { restricted: true, notice: "운영자 본인만 볼 수 있는 자료입니다", updated: d.updated ?? null };
  if (name === "stoploss") Object.assign(pub, { session: d.session ?? null, as_of: d.as_of ?? null, market: d.market ?? null, results: [] });
  if (name === "decision-board" || name === "kongming-board") pub.decisions = [];
  if (name === "thesis-board") Object.assign(pub, { counts: d.counts ?? {}, stocks: [] });
  return new Response(JSON.stringify(pub), { headers: PRIV_HEADERS });
}

async function boardAuth(req, env) {
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (tok.length < 20) return false;
  const th = await rkSha256(tok);
  if (await env.GAUGE_KV.get("boardauth:" + th)) return true;
  try {
    const r = await fetch("https://api.github.com/repos/" + BOARD_REPO, {
      headers: { authorization: "Bearer " + tok, accept: "application/vnd.github+json",
        "user-agent": "trend-insight-worker", "x-github-api-version": "2022-11-28" },
    });
    if (!r.ok) return false;
    const j = await r.json();
    if (j && j.permissions && j.permissions.push) {
      await env.GAUGE_KV.put("boardauth:" + th, "1", { expirationTtl: 3600 });
      return true;
    }
  } catch (e) { /* GitHub 확인 실패 = 거부 */ }
  return false;
}

function boardJson(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });
}

// /api/board/                      GET  : KV에 올라간 보드 목록(메타)
// /api/board/{name}                GET  : 현재 서빙 중인 본문 (x-board-source: kv|static)
// /api/board/{name}/meta           GET  : 메타 (갱신 시각·크기·출처)
// /api/board/{name}                POST/PUT (인증) : JSON 본문 전체 교체
// /api/board/{name}/rollback       POST (인증) : 직전 본으로 되돌림
// /api/board/{name}                DELETE (인증) : KV 본 내리고 저장소 정적 파일로 복귀
async function handleBoard(req, url, env, ctx) {
  const parts = url.pathname.slice("/api/board/".length).split("/").filter(Boolean);
  const name = parts[0] || "", op = parts[1] || "";
  try {
    if (!name) {
      const lst = await env.GAUGE_KV.list({ prefix: "boardmeta:" });
      const boards = [];
      for (const k of lst.keys) {
        const m = await env.GAUGE_KV.get(k.name, "json");
        if (m) boards.push(m);
      }
      return boardJson(200, { ok: true, boards });
    }
    if (!BOARD_NAME_RE.test(name)) return boardJson(400, { ok: false, error: "보드 이름 형식 오류 (영문 소문자·숫자·하이픈)" });

    if (req.method === "GET" || req.method === "HEAD") {
      if (op === "meta") {
        const m = await env.GAUGE_KV.get("boardmeta:" + name, "json");
        return boardJson(200, { ok: true, source: m ? "kv" : "static", meta: m });
      }
      const kv = await boardServe(req, url, env, ctx, name);
      if (kv) return kv;
      const a = await env.ASSETS.fetch(new Request(url.origin + "/data/" + name + ".json"));
      if (a.status !== 200) return boardJson(404, { ok: false, error: "보드 데이터 없음: " + name });
      return new Response(a.body, { headers: { ...JSON_HEADERS, "x-board-source": "static" } });
    }

    if (!(await boardAuth(req, env))) return boardJson(401, { ok: false, error: "인증 실패 — Authorization: Bearer <git_token> 필요" });
    const source = (req.headers.get("x-board-source-skill") || "").slice(0, 60) || null;

    if (name === LD_NAME && op === "daily" && req.method === "POST") {
      return boardJson(200, await ldDaily(env, url.origin));
    }
    if (name === ET_NAME && op === "daily" && req.method === "POST") {
      return boardJson(200, await etDaily(env, url.origin, { test: url.searchParams.get("test") === "1" }));
    }

    if (req.method === "DELETE" || op === "reset") {
      await boardRetire(env, name, "reset" + (source ? ":" + source : ""));
      return boardJson(200, { ok: true, name, source: "static" });
    }

    if (op === "rollback") {
      const prev = await env.GAUGE_KV.get("board:" + name + ":prev");
      if (prev == null) return boardJson(404, { ok: false, error: "되돌릴 직전 본이 없습니다" });
      const cur = await env.GAUGE_KV.get("board:" + name);
      const buf = new TextEncoder().encode(prev);
      const meta = { name, bytes: buf.byteLength, sha: await boardShaBuf(buf), updated_at: new Date().toISOString(),
        source: "rollback", static_sha: await boardStaticSha(env, url.origin, name) };
      await env.GAUGE_KV.put("board:" + name, prev);
      if (cur != null) await env.GAUGE_KV.put("board:" + name + ":prev", cur);
      await env.GAUGE_KV.put("boardmeta:" + name, JSON.stringify(meta));
      await boardLog(env, name, "rollback", meta);
      return boardJson(200, { ok: true, ...meta });
    }

    if ((req.method === "POST" || req.method === "PUT") && !op) {
      const buf = await req.arrayBuffer();
      if (buf.byteLength > BOARD_MAX_BYTES) return boardJson(413, { ok: false, error: "20MB 초과" });
      const text = new TextDecoder("utf-8").decode(buf);
      let parsed;
      try { parsed = JSON.parse(text); } catch (e) { return boardJson(400, { ok: false, error: "JSON 파싱 실패: " + e.message }); }
      if (parsed === null || typeof parsed !== "object") return boardJson(400, { ok: false, error: "JSON 객체/배열만 허용" });
      if (parsed.restricted === true) return boardJson(400, { ok: false, error: "공개용 축약본은 게시할 수 없습니다 — 토큰을 넣어 원본을 다시 받으세요" });
      const cur = await env.GAUGE_KV.get("board:" + name);
      if (cur != null) await env.GAUGE_KV.put("board:" + name + ":prev", cur);
      const meta = { name, bytes: buf.byteLength, sha: await boardShaBuf(buf), updated_at: new Date().toISOString(),
        source, static_sha: await boardStaticSha(env, url.origin, name) };
      await env.GAUGE_KV.put("board:" + name, text);
      await env.GAUGE_KV.put("boardmeta:" + name, JSON.stringify(meta));
      await boardLog(env, name, "push", meta);
      return boardJson(200, { ok: true, ...meta, url: url.origin + "/data/" + name + ".json" });
    }
    return boardJson(405, { ok: false, error: "method not allowed" });
  } catch (e) {
    return boardJson(500, { ok: false, error: String(e && e.message || e) });
  }
}

// ════════════════════════════════════════════════════════════════════
// 산업별 1·2등 대표주 — 일일 시세 갱신 (2026-12-10)
//  매일 16:00 KST 크론(0 7 * * *): 네이버 업종 목록 1회 + 실시간 시세 일괄 2회 → 서브리퀘스트 3개
//  · 1·2등 150종목 현재가·등락률·시가총액 갱신, PER/추정PER/PBR/배당률을 새 가격으로 재계산, 52주 고저 갱신
//  · 업종 일별 히스토리(h: [YYYYMMDD, 시총가중 등락%, 상승종목비율]) 추가 → 페이지가 주도 업종(★) 판정
//  · 재무(매출·이익·EPS 등)는 분기 1회 tools/industry_leaders_collect.py 가 갱신(정적 파일 커밋 → KV 본 자동 은퇴)
//  · 결과는 보드 KV(board:industry-leaders)에 저장 → /data/industry-leaders.json 이 즉시 최신본 서빙
//  수동 실행: POST /api/board/industry-leaders/daily (Bearer git_token)
// ════════════════════════════════════════════════════════════════════
// ETF 7종 추세 전략 연결부 — 계산·알림 규칙은 etf-trend-worker.js
async function etDaily(env, origin = "https://assets.local", opt = {}) {
  return etfTrendDaily({
    fetchRows: code => fetchIndex(code, 420),
    loadState: () => env.GAUGE_KV.get("etf-trend:state", "json"),
    saveState: s => env.GAUGE_KV.put("etf-trend:state", JSON.stringify(s)),
    telegram: text => slTelegram(env, text),
    saveBoard: async obj => {
      const text = JSON.stringify(obj), buf = new TextEncoder().encode(text);
      const m = { name: ET_NAME, bytes: buf.byteLength, sha: await boardShaBuf(buf), updated_at: new Date().toISOString(),
        source: "etDaily", static_sha: await boardStaticSha(env, origin, ET_NAME) };
      await env.GAUGE_KV.put("board:" + ET_NAME, text);
      await env.GAUGE_KV.put("boardmeta:" + ET_NAME, JSON.stringify(m));
    },
  }, opt);
}

const LD_NAME = "industry-leaders";
// ASSETS 바인딩은 호스트를 보지 않으므로 크론(요청 없음)에서는 임의 origin 으로 정적 파일을 읽는다
async function ldDaily(env, origin = "https://assets.local") {
  const N = v => { const x = parseFloat(String(v ?? "").replace(/[,%배원\s+]/g, "")); return isFinite(x) ? x : null; };
  const staticSha = await boardStaticSha(env, origin, LD_NAME);
  let base = null;
  const meta = await env.GAUGE_KV.get("boardmeta:" + LD_NAME, "json");
  if (meta && (meta.static_sha || null) === (staticSha || null)) {
    const t = await env.GAUGE_KV.get("board:" + LD_NAME);
    if (t) base = JSON.parse(t);
  }
  if (!base) {
    const r = await env.ASSETS.fetch(new Request(origin + "/data/" + LD_NAME + ".json"));
    if (r.status !== 200) throw new Error("industry-leaders 정적 파일 없음");
    base = await r.json();
  }
  const H = { "user-agent": "Mozilla/5.0", referer: "https://m.stock.naver.com/" };
  const gj = await (await fetch("https://m.stock.naver.com/api/stocks/industry?page=1&pageSize=100", { headers: H })).json();
  const G = Object.fromEntries((gj.groups || []).map(g => [g.name, g]));
  const codes = base.industries.flatMap(i => i.leaders).map(l => l.code);
  const Q = {};
  for (let i = 0; i < codes.length; i += 80) {
    const r = await fetch("https://polling.finance.naver.com/api/realtime/domestic/stock/" + codes.slice(i, i + 80).join(","), { headers: H });
    const j = await r.json();
    for (const d of (j.datas || [])) Q[d.itemCode] = d;
  }
  let ymd = null, n = 0;
  for (const ind of base.industries) {
    const oldSum = ind.leaders.reduce((a, l) => a + (l.mcap || 0), 0);
    for (const l of ind.leaders) {
      const d = Q[l.code]; if (!d) continue;
      const price = N(d.closePriceRaw ?? d.closePrice); if (!price) continue;
      const neg = d.compareToPreviousPrice && ["4", "5"].includes(String(d.compareToPreviousPrice.code));
      const cr = N(d.fluctuationsRatioRaw ?? d.fluctuationsRatio);
      l.price = price; l.chg = cr == null ? null : (neg ? -Math.abs(cr) : Math.abs(cr));
      const mv = N(d.marketValueFullRaw); if (mv) l.mcap = mv;
      if (l.eps > 0) l.per = Math.round(price / l.eps * 100) / 100;
      if (l.feps > 0) l.fper = Math.round(price / l.feps * 100) / 100;
      if (l.bps > 0) l.pbr = Math.round(price / l.bps * 100) / 100;
      if (l.dps > 0) l.dy = Math.round(l.dps / price * 10000) / 100;
      if (l.hi52 != null && price > l.hi52) l.hi52 = price;
      if (l.lo52 != null && price < l.lo52) l.lo52 = price;
      const t = String(d.localTradedAt || "").slice(0, 10).replace(/-/g, "");
      if (/^\d{8}$/.test(t) && (!ymd || t > ymd)) ymd = t;
      n++;
    }
    const g = G[ind.name];
    const newSum = ind.leaders.reduce((a, l) => a + (l.mcap || 0), 0);
    if (g) {
      const cr = N(g.changeRate) || 0;
      const others = Math.max(0, (ind.mcap_total || 0) - oldSum);
      ind.mcap_total = newSum + others * (1 + cr / 100);
      ind.count = g.totalCount || ind.count;
      ind._today = [cr, g.totalCount ? Math.round(g.riseCount / g.totalCount * 1000) / 1000 : null];
    }
    for (const l of ind.leaders) l.share = ind.mcap_total ? Math.round(l.mcap / ind.mcap_total * 1000) / 10 : l.share;
  }
  if (!n) throw new Error("시세 수신 0건");
  // 휴장일·주말: 시세 날짜가 이미 기록된 마지막 날과 같으면 덮어쓰기(중복 추가 없음)
  for (const ind of base.industries) {
    const t = ind._today; delete ind._today;
    if (!t || !ymd) continue;
    const h = ind.h || (ind.h = []);
    const row = [ymd, t[0], t[1]];
    if (h.length && h[h.length - 1][0] === ymd) h[h.length - 1] = row;
    else if (!h.length || h[h.length - 1][0] < ymd) h.push(row);
    if (h.length > 130) h.splice(0, h.length - 130);
  }
  const kst = new Date(Date.now() + 9 * 3600e3).toISOString();
  base.price_updated = kst.slice(0, 10) + " " + kst.slice(11, 16);
  base.price_date = ymd;
  const text = JSON.stringify(base);
  const buf = new TextEncoder().encode(text);
  const cur = await env.GAUGE_KV.get("board:" + LD_NAME);
  if (cur != null) await env.GAUGE_KV.put("board:" + LD_NAME + ":prev", cur);
  const m = { name: LD_NAME, bytes: buf.byteLength, sha: await boardShaBuf(buf), updated_at: new Date().toISOString(),
    source: "ldDaily", static_sha: staticSha };
  await env.GAUGE_KV.put("board:" + LD_NAME, text);
  await env.GAUGE_KV.put("boardmeta:" + LD_NAME, JSON.stringify(m));
  await boardLog(env, LD_NAME, "push", m);
  return { ok: true, quotes: n, trade_date: ymd, updated: base.price_updated, bytes: buf.byteLength };
}

// ════════════════════════════════════════════════════════════════════
// 서버 자동 수집 (2026-10-02) — 장 마감 후 평일 18:00~18:56 KST, 8분 간격 크론이 단계별로 이어서 실행
//  단계 0: 대상 종목(논거·관심·회원관심·보유 상위·매물대 보드) 확정 + DART 당일 공시 전체 수집·매칭
//  단계 1~: 종목 10개씩 — 네이버 일봉(260일)·통합(밸류·컨센서스·수급 5일·리서치) + 키움 투자자별 수급
//           + 야후 종가 교차검증 (+ KIS 키가 있으면 KIS 투자자 수급)
//  마지막: DART 정기보고서 실적(매출·영업이익·순이익 YoY) → 결과 KV 저장 → ti-brain 적재 → 텔레그램 요약
//  호출 수를 단계별로 나눠 무료 플랜 서브리퀘스트 한도(50) 안에서 돈다.
//  조회: GET /api/collect/latest | /api/collect/day/YYYYMMDD | /api/collect/status (회원 로그인 필요)
//  수동 실행: POST /api/collect/run (Bearer git_token) — ?reset=1 오늘 처음부터
// ════════════════════════════════════════════════════════════════════
const COL_CRON = "*/8 9 * * MON-FRI";   // Cloudflare 크론은 요일 숫자 1=일요일이라 이름으로 지정
const COL_MAX = 50, COL_CHUNK = 10;
const COL_UA = { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36" };
const COL_ETF_RE = /^(KODEX|TIGER|ACE|RISE|SOL|KBSTAR|HANARO|PLUS|ARIRANG|KOSEF|TIMEFOLIO|KIWOOM|WON|1Q|BNK|FOCUS|TREX|마이티|파워|히어로즈|에셋플러스|KoAct|UNICORN|VITA|DAISHIN343|ITF)\b/i;
const COL_FLAG = [
  [/전환사채|신주인수권부사채|교환사채/, "메자닌 발행"],
  [/유상증자/, "유상증자"], [/무상증자/, "무상증자"], [/감자/, "감자"],
  [/최대주주\s*변경/, "최대주주 변경"],
  [/주식등의대량보유|임원ㆍ주요주주특정증권|최대주주등소유주식변동/, "지분 변동"],
  [/담보|질권/, "주식 담보"],
  [/감사보고서|감사의견|계속기업/, "감사 관련"],
  [/횡령|배임|소송|가압류/, "소송·횡령"],
  [/거래정지|매매거래정지|관리종목|상장폐지|불성실공시/, "거래·상장 위험"],
  [/영업\(잠정\)실적|매출액또는손익구조/, "실적(잠정)"],
  [/단일판매|공급계약/, "공급계약"],
  [/자기주식|자사주/, "자사주"],
  [/합병|분할|영업양수|영업양도|타법인주식및출자증권취득/, "M&A·분할"],
  [/현금ㆍ현물배당|배당/, "배당"],
];
const COL_RISKY = new Set(["메자닌 발행", "유상증자", "감자", "주식 담보", "감사 관련", "소송·횡령", "거래·상장 위험", "최대주주 변경"]);

function colYmd(ms = Date.now()) { return new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, ""); }
function colN(v) {
  if (v == null) return null;
  const s = String(v).replace(/[,%배원\s+]/g, "");
  const x = parseFloat(s);
  return isNaN(x) ? null : x;
}
function colPct(a, b) { return a != null && b ? Math.round((a / b - 1) * 1000) / 10 : null; }
async function colGet(url, asJson = true, headers = COL_UA) {
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 60)}`);
  return asJson ? r.json() : new TextDecoder("utf-8", { fatal: false }).decode(await r.arrayBuffer());
}

// ── 대상 종목 ──
async function colUniverse(env) {
  const map = new Map();
  const add = (code, name, src) => {
    code = String(code || "").replace(/[^0-9A-Z]/gi, "");
    if (!/^[0-9A-Z]{6}$/.test(code)) return;
    if (name && COL_ETF_RE.test(name)) return;
    const o = map.get(code) || { code, name: name || "", src: [] };
    if (!o.name && name) o.name = name;
    if (!o.src.includes(src)) o.src.push(src);
    map.set(code, o);
  };
  const board = async (n) => {
    try {
      const kv = await env.GAUGE_KV.get("board:" + n);
      if (kv) return JSON.parse(kv);
      const a = await env.ASSETS.fetch(new Request("https://seed/data/" + n + ".json"));
      return a.ok ? await a.json() : null;
    } catch (e) { return null; }
  };
  const tb = await board("thesis-board");
  for (const s of (tb && tb.stocks) || []) add(s.code, s.name, "thesis");
  try {
    const r = await env.BRAIN_DB.prepare("SELECT ticker,name FROM entities WHERE kind='stock' AND status='watch'").all();
    for (const x of r.results) add(x.ticker, x.name, "watch");
  } catch (e) {}
  try {
    const r = await env.RISK_DB.prepare("SELECT code,MAX(name) name,COUNT(*) c FROM site_watchlist GROUP BY code ORDER BY c DESC LIMIT 20").all();
    for (const x of r.results) add(x.code, x.name, "site");
  } catch (e) {}
  try {
    const r = await env.RISK_DB.prepare("SELECT code,name FROM holdings ORDER BY COALESCE(weight,0) DESC LIMIT 40").all();
    for (const x of r.results) if (map.size < COL_MAX || map.has(String(x.code))) add(x.code, x.name, "hold");
  } catch (e) {}
  const vp = await board("volume-profile-board");
  for (const [c, v] of Object.entries((vp && vp.stocks) || {})) if (map.size < COL_MAX || map.has(c)) add(c, v && v.name, "vp");
  const order = { thesis: 0, hold: 1, watch: 2, site: 3, vp: 4 };
  return [...map.values()]
    .sort((a, b) => Math.min(...a.src.map(s => order[s])) - Math.min(...b.src.map(s => order[s])))
    .slice(0, COL_MAX);
}

// ── DART 당일 공시 전체 → 대상 종목 매칭 ──
async function colDart(env, ymd, codes) {
  const key = await getDartKey(env);
  if (!key) return { error: "DART 키 없음", items: [], total: 0 };
  const want = new Set(codes);
  const items = [];
  let page = 1, totalPage = 1, total = 0;
  while (page <= totalPage && page <= 25) {
    const qs = new URLSearchParams({ crtfc_key: key, bgn_de: ymd, end_de: ymd, page_no: String(page), page_count: "100" });
    const j = await colGet(`${DART_BASE}/list.json?${qs}`, true, DART_HEADERS);
    if (j.status === "013") break;
    if (j.status !== "000") return { error: `DART ${j.status} ${j.message || ""}`, items, total };
    totalPage = +j.total_page || 1; total = +j.total_count || 0;
    for (const d of j.list || []) {
      if (!want.has(d.stock_code)) continue;
      const flags = COL_FLAG.filter(([re]) => re.test(d.report_nm)).map(([, t]) => t);
      items.push({ code: d.stock_code, name: d.corp_name, corp_code: d.corp_code, title: d.report_nm.trim(),
        rcept_no: d.rcept_no, filer: d.flr_nm, rm: d.rm || "", flags,
        risky: flags.some(f => COL_RISKY.has(f)),
        url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${d.rcept_no}` });
    }
    page++;
  }
  return { items, total, pages: page - 1 };
}

// ── DART 정기보고서 → 실적 ──
function colReprt(title) {
  const m = title.match(/(분기보고서|반기보고서|사업보고서)\s*\((\d{4})\.(\d{2})\)/);
  if (!m) return null;
  if (m[1] === "사업보고서") return { year: m[2], code: "11011", label: `${m[2]} 연간` };
  if (m[1] === "반기보고서") return { year: m[2], code: "11012", label: `${m[2]} 반기` };
  return m[3] === "03" ? { year: m[2], code: "11013", label: `${m[2]} 1Q` } : { year: m[2], code: "11014", label: `${m[2]} 3Q` };
}
async function colEarnings(env, item) {
  const rp = colReprt(item.title);
  if (!rp) return null;
  const j = await dartGet(env, "fnlttSinglAcnt.json", { corp_code: item.corp_code, bsns_year: rp.year, reprt_code: rp.code });
  if (j.status !== "000") return { code: item.code, name: item.name, period: rp.label, error: j.message || j.status, url: item.url };
  const list = j.list || [];
  const fs = list.some(a => a.fs_div === "CFS") ? "CFS" : "OFS";
  const pick = (names) => {
    const a = list.find(x => x.fs_div === fs && names.includes(String(x.account_nm).replace(/\s/g, "")));
    if (!a) return null;
    const cur = colN(a.thstrm_amount), prev = colN(a.frmtrm_q_amount) ?? colN(a.frmtrm_amount);
    return { cur, prev, yoy: cur != null && prev ? Math.round((cur / Math.abs(prev) - (prev < 0 ? -1 : 1)) * 1000) / 10 : null };
  };
  return { code: item.code, name: item.name, period: rp.label, basis: fs === "CFS" ? "연결" : "별도", url: item.url,
    revenue: pick(["매출액", "수익(매출액)", "영업수익"]), op: pick(["영업이익", "영업이익(손실)"]),
    net: pick(["당기순이익", "당기순이익(손실)", "분기순이익", "반기순이익"]) };
}

// ── 종목 1개 — 네이버 일봉·통합 + 키움 수급 ──
async function colStock(env, s, ctxState) {
  const out = { code: s.code, name: s.name, src: s.src, errors: [] };
  try {
    const txt = await colGet(`https://fchart.stock.naver.com/sise.nhn?symbol=${s.code}&timeframe=day&count=260&requestType=0`, false);
    const rows = [];
    const re = /data="([0-9|.\-]+)"/g; let m;
    while ((m = re.exec(txt))) { const f = m[1].split("|"); if (f.length >= 6) rows.push({ d: f[0], h: +f[2], l: +f[3], c: +f[4], v: +f[5] }); }
    if (rows.length) {
      const last = rows[rows.length - 1], prev = rows[rows.length - 2];
      const ma = (n) => rows.length >= n ? Math.round(rows.slice(-n).reduce((a, r) => a + r.c, 0) / n) : null;
      const v20 = rows.length > 21 ? rows.slice(-21, -1).reduce((a, r) => a + r.v, 0) / 20 : null;
      const hi = Math.max(...rows.map(r => r.h)), lo = Math.min(...rows.map(r => r.l));
      Object.assign(out, { date: last.d, close: last.c, chg_pct: prev ? colPct(last.c, prev.c) : null, volume: last.v,
        vol_ratio20: v20 ? Math.round(last.v / v20 * 100) / 100 : null,
        ma20: ma(20), ma60: ma(60), ma120: ma(120), hi52: hi, lo52: lo,
        from_hi52_pct: colPct(last.c, hi), from_lo52_pct: colPct(last.c, lo),
        spark: rows.slice(-60).map(r => r.c) });
      out.trend = out.ma20 && out.ma60 ? (last.c > out.ma20 && out.ma20 > out.ma60 ? "정배열" : last.c < out.ma20 && out.ma20 < out.ma60 ? "역배열" : "혼조") : null;
    }
  } catch (e) { out.errors.push("naver-chart: " + e.message); }
  try {
    const j = await colGet(`https://m.stock.naver.com/api/stock/${s.code}/integration`);
    if (!out.name && j.stockName) out.name = j.stockName;
    const ti = {}; for (const x of j.totalInfos || []) ti[x.code] = x.value;
    out.val = { per: colN(ti.per), pbr: colN(ti.pbr), eps: colN(ti.eps), cns_per: colN(ti.cnsPer), cns_eps: colN(ti.cnsEps),
      div_yield: colN(ti.dividendYieldRatio), mcap: ti.marketValue || null, foreign_rate: colN(ti.foreignRate) };
    const ci = j.consensusInfo;
    if (ci) out.consensus = { target: colN(ci.priceTargetMean), recomm: colN(ci.recommMean), date: ci.createDate };
    if (out.consensus && out.consensus.target && out.close) out.consensus.upside_pct = colPct(out.consensus.target, out.close);
    out.flows_naver = (j.dealTrendInfos || []).slice(0, 5).map(t => ({ date: t.bizdate,
      외국인: colN(t.foreignerPureBuyQuant), 기관계: colN(t.organPureBuyQuant), 개인: colN(t.individualPureBuyQuant) }));
    out.research = (j.researches || []).slice(0, 3).map(r => ({ broker: r.bnm, title: r.tit, date: r.wdt }));
  } catch (e) { out.errors.push("naver-integration: " + e.message); }
  if (!ctxState.kiwoomOff) {
    try {
      const from = colYmd(Date.now() - 14 * 86400e3);
      const rows = await supFetchFlows(s.code, from, env);
      const last5 = rows.slice(-5);
      out.flows = { source: "키움", days: last5.map(r => ({ date: r.date, 외국인: r.외국인, 기관계: r.기관계, 개인: r.개인,
        연기금: r.연기금, 투신: r.투신, 사모펀드: r.사모펀드, 금융투자: r.금융투자, 기타법인: r.기타법인 })) };
    } catch (e) { out.errors.push("kiwoom: " + e.message); ctxState.kiwoomOff = e.message; }
  }
  if (!out.flows && out.flows_naver && out.flows_naver.length) out.flows = { source: "네이버", days: [...out.flows_naver].reverse() };
  if (out.flows) {
    const sum = {}; for (const d of out.flows.days) for (const [k, v] of Object.entries(d)) if (k !== "date" && v != null) sum[k] = (sum[k] || 0) + v;
    out.flows.sum5 = sum;
  }
  return out;
}

// ── KIS(선택): app_config에 kis_app_key·kis_app_secret이 있을 때만 ──
async function colKisToken(env) {
  const c = await env.GAUGE_KV.get("kis-token");
  if (c) return c;
  const rs = await env.RISK_DB.prepare("SELECT k,v FROM app_config WHERE k IN ('kis_app_key','kis_app_secret')").all();
  const kv = {}; for (const r of rs.results) kv[r.k] = r.v;
  if (!kv.kis_app_key || !kv.kis_app_secret) return null;
  const r = await fetch("https://openapi.koreainvestment.com:9443/oauth2/tokenP", { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", appkey: kv.kis_app_key, appsecret: kv.kis_app_secret }) });
  const j = await r.json();
  if (!j.access_token) throw new Error("KIS 토큰 실패: " + (j.error_description || r.status));
  await env.GAUGE_KV.put("kis-token", j.access_token, { expirationTtl: 3600 * 20 });
  await env.GAUGE_KV.put("kis-keys", JSON.stringify(kv), { expirationTtl: 3600 * 20 });
  return j.access_token;
}
async function colKisFlows(env, code, token) {
  const kv = JSON.parse((await env.GAUGE_KV.get("kis-keys")) || "{}");
  const qs = new URLSearchParams({ FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: code });
  const j = await colGet(`https://openapi.koreainvestment.com:9443/uapi/domestic-stock/v1/quotations/inquire-investor?${qs}`, true, {
    "content-type": "application/json", authorization: "Bearer " + token, appkey: kv.kis_app_key, appsecret: kv.kis_app_secret, tr_id: "FHKST01010900" });
  return (j.output || []).slice(0, 5).map(r => ({ date: r.stck_bsop_date, 외국인: colN(r.frgn_ntby_qty), 기관계: colN(r.orgn_ntby_qty), 개인: colN(r.prsn_ntby_qty) }));
}

// ── 야후 교차검증 (배치) — 시장(.KS/.KQ)을 모르므로 네이버 종가와 ±20% 안에 드는 쪽을 채택 ──
async function colYahoo(stocks, naverClose) {
  const res = {};
  const try1 = async (list, sfx) => {
    if (!list.length) return;
    const syms = list.map(s => s.code + sfx).join(",");
    const j = await colGet(`https://query1.finance.yahoo.com/v7/finance/spark?symbols=${syms}&range=5d&interval=1d`);
    for (const r of (j.spark && j.spark.result) || []) {
      const meta = r.response && r.response[0] && r.response[0].meta;
      const code = r.symbol.slice(0, 6), nc = naverClose[code];
      if (!meta || !meta.regularMarketPrice) continue;
      if (nc && Math.abs(meta.regularMarketPrice / nc - 1) > 0.2) continue;
      res[code] = { close: meta.regularMarketPrice, market: sfx === ".KS" ? "KOSPI" : "KOSDAQ" };
    }
  };
  try { await try1(stocks, ".KS"); } catch (e) {}
  try { await try1(stocks.filter(s => !res[s.code]), ".KQ"); } catch (e) {}
  return res;
}

// ── 단계 실행기 ──
async function collectStep(env, { reset = false } = {}) {
  const ymd = colYmd();
  const key = "collect:run:" + ymd;
  let st = reset ? null : JSON.parse((await env.GAUGE_KV.get(key)) || "null");
  const save = () => env.GAUGE_KV.put(key, JSON.stringify(st), { expirationTtl: 3 * 86400 });
  if (st && st.done) return { ymd, phase: "done", note: "오늘 수집 완료" };

  if (!st) {
    // 휴장일(공휴일·대체휴일·임시휴장) 판별 — 대표 종목의 마지막 일봉 날짜가 오늘이 아니면 건너뛴다
    if (!reset) {
      try {
        const txt = await colGet("https://fchart.stock.naver.com/sise.nhn?symbol=005930&timeframe=day&count=2&requestType=0", false);
        const ds = [...txt.matchAll(/data="(\d{8})\|/g)].map(m => m[1]);
        const last = ds[ds.length - 1];
        if (last && last !== ymd) {
          st = { ymd, done: true, holiday: true, last_trading: last, finished: new Date().toISOString(), universe: [], errors: [] };
          await save();
          return { ymd, phase: "holiday", note: `휴장일 — 마지막 거래일 ${last}, 수집·알림 생략` };
        }
      } catch (e) { /* 판별 실패 시 그대로 수집 */ }
    }
    const universe = await colUniverse(env);
    st = { ymd, started: new Date().toISOString(), universe, cursor: 0, stocks: {}, errors: [], phase: "stocks" };
    try {
      const d = await colDart(env, ymd, universe.map(s => s.code));
      st.dart = d; if (d.error) st.errors.push(d.error);
    } catch (e) { st.dart = { items: [], total: 0 }; st.errors.push("dart: " + e.message); }
    st.earnQueue = (st.dart.items || []).filter(i => colReprt(i.title)).map(i => i.rcept_no);
    await save();
    return { ymd, phase: "init", universe: universe.length, disclosures: (st.dart.items || []).length };
  }

  if (st.cursor < st.universe.length) {
    const chunk = st.universe.slice(st.cursor, st.cursor + COL_CHUNK);
    const cs = { kiwoomOff: st.kiwoomOff || "서버 IP 미등록(키움 REST는 등록 IP에서만 허용)" };
    for (const s of chunk) {
      st.stocks[s.code] = await colStock(env, s, cs);
      try {   // 매물대 서버 계산(최근 750봉) 판정 요약
        const v = await vpServer(env, s.code, 750);
        if (!v.error) st.stocks[s.code].vp = { verdict: v.verdict, label: v.verdict_label, pct_below: v.pct_below,
          r1: v.levels.r1, s1: v.levels.s1, reliability: v.reliability };
      } catch (e) { st.stocks[s.code].errors.push("vp: " + e.message); }
    }
    if (cs.kiwoomOff && !st.kiwoomOff) { st.kiwoomOff = cs.kiwoomOff; st.errors.push("키움 수급 중단: " + cs.kiwoomOff); }
    try {
      const kt = await colKisToken(env);
      if (kt) for (const s of chunk) {
        try { const f = await colKisFlows(env, s.code, kt); if (f.length) st.stocks[s.code].flows_kis = f; } catch (e) { st.stocks[s.code].errors.push("kis: " + e.message); }
      }
    } catch (e) { if (!st.kisErr) { st.kisErr = e.message; st.errors.push(e.message); } }
    const y = await colYahoo(chunk, Object.fromEntries(chunk.map(s => [s.code, st.stocks[s.code].close])));
    for (const s of chunk) {
      const o = st.stocks[s.code], yy = y[s.code];
      if (yy) { o.market = yy.market; o.yahoo_close = yy.close;
        o.price_check = o.close ? (Math.abs(yy.close / o.close - 1) < 0.005 ? "일치" : "불일치") : "네이버 없음"; }
    }
    st.cursor += chunk.length;
    await save();
    return { ymd, phase: "stocks", done: st.cursor, total: st.universe.length, errors: st.errors.slice(-3) };
  }

  if (st.earnQueue && st.earnQueue.length) {
    st.earnings = st.earnings || [];
    const batch = st.earnQueue.splice(0, 15);
    for (const rno of batch) {
      const it = st.dart.items.find(i => i.rcept_no === rno);
      try { const e = await colEarnings(env, it); if (e) st.earnings.push(e); } catch (e) { st.errors.push("earnings: " + e.message); }
    }
    await save();
    return { ymd, phase: "earnings", left: st.earnQueue.length };
  }

  const result = await colFinalize(env, st);
  st.done = true; st.finished = new Date().toISOString();
  await save();
  return { ymd, phase: "final", ...result };
}

async function colFinalize(env, st) {
  // 논거 보드 목표가·손절가 거리
  let tb = null;
  try { tb = JSON.parse((await env.GAUGE_KV.get("board:thesis-board")) || "null"); } catch (e) {}
  if (!tb) { try { const a = await env.ASSETS.fetch(new Request("https://seed/data/thesis-board.json")); tb = a.ok ? await a.json() : null; } catch (e) {} }
  const alerts = [];
  for (const t of (tb && tb.stocks) || []) {
    const o = st.stocks[t.code]; if (!o || !o.close) continue;
    o.thesis = { status: t.status, target: t.target, stop: t.stop,
      to_target_pct: t.target ? colPct(t.target, o.close) : null, to_stop_pct: t.stop ? colPct(o.close, t.stop) : null };
    // 2026-12-13: 손절가 알림 폐지 (리스크 기준선은 참고 표시만). 목표가 도달 = 이익 실현 검토
    if (t.target && o.close >= t.target) alerts.push(`🎯 ${o.name} 목표가 ${t.target.toLocaleString()} 도달 — 이익 실현 검토`);
  }
  // 기업 중대 위험 공시 감시 (매도 3사유 중 ②)
  const CORP_RISK_RE = /감사의견|의견거절|부적정|한정|계속기업|관리종목|상장적격성|상장폐지|회생절차|파산|부도|은행거래정지|자본잠식|매매거래정지|횡령|배임/;
  for (const d of (st.dart && st.dart.items) || []) {
    const o = st.stocks[d.code]; if (o) (o.disclosures = o.disclosures || []).push(d);
    const title = String(d.report_nm || d.title || d.name || "");
    if (o && CORP_RISK_RE.test(title)) alerts.push(`🚨 ${o.name} 기업 중대 위험 공시 — ${title} (매도 사유 ② 확인 필요)`);
  }

  const data = { ymd: st.ymd, updated: new Date().toISOString(), started: st.started,
    sources: ["네이버 증권(일봉·통합·수급)", "키움 REST(투자자별 수급)", "야후 파이낸스(종가 교차검증)", "DART(공시·정기보고서 실적)"]
      .concat(st.kisErr === undefined && Object.values(st.stocks).some(o => o.flows_kis) ? ["KIS(투자자 수급)"] : []),
    universe: st.universe.length, dart_total: (st.dart && st.dart.total) || 0,
    disclosures: (st.dart && st.dart.items) || [], earnings: st.earnings || [], alerts,
    stocks: st.universe.map(s => st.stocks[s.code]).filter(Boolean), errors: st.errors };
  const text = JSON.stringify(data);
  await env.GAUGE_KV.put("collect:latest", text);
  await env.GAUGE_KV.put("collect:day:" + st.ymd, text, { expirationTtl: 120 * 86400 });
  const idx = JSON.parse((await env.GAUGE_KV.get("collect:index")) || "[]").filter(d => d !== st.ymd);
  idx.unshift(st.ymd);
  await env.GAUGE_KV.put("collect:index", JSON.stringify(idx.slice(0, 90)));

  // ti-brain 적재 (종가·5일 수급 스냅샷 + 위험 공시 출처)
  let brain = 0;
  try {
    const ents = await env.BRAIN_DB.prepare("SELECT id,ticker FROM entities WHERE kind='stock'").all();
    const idOf = {}; for (const e of ents.results) idOf[e.ticker] = e.id;
    const asof = `${st.ymd.slice(0, 4)}-${st.ymd.slice(4, 6)}-${st.ymd.slice(6)}`;
    const stmts = [];
    const snap = (eid, code, metric, value, label) => stmts.push(env.BRAIN_DB.prepare(
      "INSERT OR REPLACE INTO snapshots(entity_id,scope,subject,metric,value,label,asof_date,skill) VALUES(?,?,?,?,?,?,?,?)")
      .bind(eid, "stock", code, metric, value, label, asof, "server-collect"));
    for (const o of data.stocks) {
      const eid = idOf[o.code]; if (!eid || o.close == null) continue;
      snap(eid, o.code, "close", o.close, o.name);
      if (o.flows && o.flows.sum5) {
        if (o.flows.sum5.외국인 != null) snap(eid, o.code, "flow5_foreign", o.flows.sum5.외국인, o.flows.source);
        if (o.flows.sum5.기관계 != null) snap(eid, o.code, "flow5_inst", o.flows.sum5.기관계, o.flows.source);
      }
    }
    for (const d of data.disclosures.filter(x => x.flags.length)) {
      const eid = idOf[d.code] || null;
      stmts.push(env.BRAIN_DB.prepare(
        "INSERT INTO sources(ref_type,entity_id,kind,title,url,quote,published_at) SELECT 'disclosure',?,'dart',?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM sources WHERE url=?)")
        .bind(eid, `${d.name} — ${d.title}`, d.url, d.flags.join(", "), asof, d.url));
    }
    for (let i = 0; i < stmts.length; i += 50) await env.BRAIN_DB.batch(stmts.slice(i, i + 50));
    brain = stmts.length;
  } catch (e) { data.errors.push("ti-brain: " + e.message); }

  // 텔레그램 요약
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lines = [`📡 <b>서버 자동 수집</b> ${st.ymd.slice(4, 6)}/${st.ymd.slice(6)} — ${data.stocks.length}종목`];
  if (alerts.length) lines.push("", "<b>논거 보드 가격</b>", ...alerts.map(esc));
  const flagged = data.disclosures.filter(d => d.flags.length);
  if (flagged.length) lines.push("", "<b>주요 공시</b>", ...flagged.slice(0, 12).map(d => `${d.risky ? "🔴" : "•"} ${esc(d.name)} — ${esc(d.title)} [${esc(d.flags.join("·"))}]`));
  for (const e of data.earnings) {
    const f = (x) => x && x.cur != null ? `${Math.round(x.cur / 1e8).toLocaleString()}억${x.yoy != null ? ` (YoY ${x.yoy > 0 ? "+" : ""}${x.yoy}%)` : ""}` : "—";
    lines.push(`📊 ${esc(e.name)} ${esc(e.period)}: 매출 ${f(e.revenue)} · 영업이익 ${f(e.op)}`);
  }
  if (!alerts.length && !flagged.length && !data.earnings.length) lines.push("특이 공시·가격 경보 없음");
  lines.push("", "https://trend-insight-site.sungsangkyung77.workers.dev/collect.html");
  let tg = false;
  try { tg = await slTelegram(env, lines.join("\n")); } catch (e) {}
  return { stocks: data.stocks.length, disclosures: data.disclosures.length, earnings: data.earnings.length, alerts: alerts.length, brain, telegram: tg };
}

// ── API ──
async function handleCollect(req, url, env, ctx) {
  const p = url.pathname.slice("/api/collect/".length).replace(/\/+$/, "");
  const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: JSON_HEADERS });
  try {
    if (p === "cronlog") {   // 크론 실행 기록 (Bearer git_token)
      if (!(await boardAuth(req, env))) return J({ ok: false, error: "인증 실패" }, 401);
      return J({ ok: true, log: JSON.parse((await env.GAUGE_KV.get("cron:log")) || "[]") });
    }
    if (p === "run" && req.method === "POST") {
      if (!(await boardAuth(req, env))) return J({ ok: false, error: "인증 실패" }, 401);
      if (url.searchParams.has("clear")) {   // 오늘 진행 상태 삭제 → 다음 크론이 처음부터
        await env.GAUGE_KV.delete("collect:run:" + colYmd());
        return J({ ok: true, cleared: colYmd() });
      }
      const r = await collectStep(env, { reset: url.searchParams.has("reset") });
      return J({ ok: true, ...r });
    }
    const m = await authMember(req, env);
    if (!m) return J({ ok: false, error: "로그인이 필요합니다" }, 401);
    let owner = false;
    try { const o = await env.RISK_DB.prepare("SELECT value FROM secrets WHERE key='owner_email'").first();
      owner = !!(o && o.value && m.email && o.value.toLowerCase() === String(m.email).toLowerCase()); } catch (e) {}
    const filt = (d) => {   // 보유 종목은 운영자에게만 노출
      if (owner || !d) return d;
      const stocks = d.stocks.filter(s => s.src.some(x => x !== "hold")).map(s => ({ ...s, src: s.src.filter(x => x !== "hold") }));
      const keep = new Set(stocks.map(s => s.code));
      return { ...d, stocks, disclosures: d.disclosures.filter(x => keep.has(x.code)), earnings: d.earnings.filter(x => keep.has(x.code)), errors: [] };
    };
    if (p === "latest") {
      const t = await env.GAUGE_KV.get("collect:latest");
      if (!t) return J({ ok: false, error: "아직 수집 결과가 없습니다" }, 404);
      return J({ ok: true, owner, index: JSON.parse((await env.GAUGE_KV.get("collect:index")) || "[]"), data: filt(JSON.parse(t)) });
    }
    if (p.startsWith("day/")) {
      const d = p.slice(4).replace(/\D/g, "");
      const t = await env.GAUGE_KV.get("collect:day:" + d);
      if (!t) return J({ ok: false, error: "해당 날짜 기록 없음" }, 404);
      return J({ ok: true, owner, data: filt(JSON.parse(t)) });
    }
    if (p === "status") {
      const st = JSON.parse((await env.GAUGE_KV.get("collect:run:" + colYmd())) || "null");
      return J({ ok: true, today: st ? { started: st.started, cursor: st.cursor, total: st.universe.length,
        done: !!st.done, finished: st.finished || null, errors: owner ? st.errors : st.errors.length } : null });
    }
    return J({ ok: false, error: "unknown endpoint" }, 404);
  } catch (e) { return J({ ok: false, error: String(e && e.message || e) }, 500); }
}

// ════════════════════════════════════════════════════════════════════
// 3단계 (2026-10-02) — 서버 계산·조회 API + 회원 기능
//  · /api/vp/{code}        매물대 서버 계산(볼륨 프로파일) — volume-profile.html 계산 규격을 그대로 이식, KV 캐시
//  · /api/stock/{code}     종목 즉석 조회 — 시세·밸류·컨센서스·수급·매물대·최근 공시·논거·서버수집 기록, KV 캐시
//  · /api/user/sotp        SOTP 부품표 계정별 서버 저장(기기 간 동기화)
//  · /api/comments         종목·보드·페이지 메모/댓글 (회원), 운영자 텔레그램 알림
// ════════════════════════════════════════════════════════════════════

// 매물대 계산 엔진 — volume-profile.html의 '계산 규격' 블록을 수정 없이 옮겨 왔다.
// 규격을 바꿀 땐 volume-profile.html · scripts/volume_profile.py · 이 블록을 함께 고친다.
const VPCALC = (() => {
const fmt = n => n == null || isNaN(n) ? "—" : Number(n).toLocaleString("ko-KR", { maximumFractionDigits: 0 });
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
/* ═══ 계산 규격 — scripts/volume_profile.py 와 동일하게 유지할 것 ═══ */
const ZONE_CUT=0.60, ZONE_MAX_HALF=5, BIN_STEP=0.012, BIN_MIN=40, BIN_MAX=140;
const VA_PCT=0.70, SCORE_MIN=50, FAR_MULT=2.5;
const LONG_DAYS=800, DEF_LOOKBACK=750;   // /api/cockpit/ohlcv 요청 봉 수 · 장기 구간 기본값
const VK={DEEP_BOTTOM:['바닥권','--sup'],BOTTOM:['바닥 회복권','--sup'],
  BOTTOM_BREAKOUT:['바닥 탈출','--core'],MID:['중립','--minor'],
  UPPER:['상단권','--warn'],TOP:['꼭지권','--res'],TOP_DISTRIBUTION:['꼭지 이탈','--res']};

function autoBins(lo,hi){
  if(!(lo>0)||!(hi>lo))return BIN_MIN;
  return clamp(Math.round(Math.log(hi/lo)/Math.log(1+BIN_STEP)),BIN_MIN,BIN_MAX);
}
function buildProfile(h,l,c,v,bins){
  const lo=Math.min(...l),hi=Math.max(...h);
  if(!(hi>lo)||!(lo>0))return null;
  const useLog=(hi/lo)>=1.8;
  const f=useLog?Math.log:(x=>x), g=useLog?Math.exp:(x=>x);
  const flo=f(lo),fhi=f(hi),w=(fhi-flo)/bins;
  const fe=[],edges=[],fc=[],centers=[];
  for(let i=0;i<=bins;i++){fe.push(flo+w*i);edges.push(g(flo+w*i));}
  for(let i=0;i<bins;i++){fc.push((fe[i]+fe[i+1])/2);centers.push(g((fe[i]+fe[i+1])/2));}
  const a=new Array(bins).fill(0), days=new Array(bins).fill(0), b=new Array(bins).fill(0);
  for(let j=0;j<c.length;j++){
    let vol=(v&&v[j])||0; if(!(vol>0))vol=1;
    const bl=f(l[j]),bh=f(h[j]);
    if(!(bh>bl)){const i=clamp(Math.floor((bl-flo)/w),0,bins-1);a[i]+=vol;days[i]++;continue;}
    const i0=clamp(Math.floor((bl-flo)/w),0,bins-1),i1=clamp(Math.floor((bh-flo)/w),0,bins-1);
    const span=bh-bl;
    for(let i=i0;i<=i1;i++){
      const ov=Math.min(bh,fe[i+1])-Math.max(bl,fe[i]);
      if(ov>0){a[i]+=vol*(ov/span);days[i]++;}
    }
  }
  const bw=Math.max(w*1.2,(fhi-flo)*0.018), inv=1/(2*bw*bw);
  for(let j=0;j<c.length;j++){
    const vol=((v&&v[j])||0)||1;
    const tp=f((h[j]+l[j]+c[j])/3);
    const i0=clamp(Math.floor((tp-3*bw-flo)/w),0,bins-1),i1=clamp(Math.floor((tp+3*bw-flo)/w),0,bins-1);
    for(let i=i0;i<=i1;i++){const d=fc[i]-tp;b[i]+=vol*Math.exp(-d*d*inv);}
  }
  const sa=a.reduce((x,y)=>x+y,0)||1, sb=b.reduce((x,y)=>x+y,0)||1;
  return {edges,centers,a:a.map(x=>x/sa),b:b.map(x=>x/sb),days,lo,hi,n:c.length,log:useLog,bins};
}
const smooth3=x=>x.map((_,i)=>(x[Math.max(0,i-1)]+x[i]+x[Math.min(x.length-1,i+1)])/3);
function peaksOf(arr,minRatio=1.10){
  const s=smooth3(arr), m=(s.reduce((x,y)=>x+y,0)/s.length)||1e-12, out=[];
  for(let i=0;i<s.length;i++){
    const L=i>0?s[i-1]:-1, R=i<s.length-1?s[i+1]:-1;
    if(s[i]>=L&&s[i]>=R&&s[i]>=m*minRatio)out.push(i);
  }
  const mg=[];
  for(const i of out){
    if(mg.length&&i-mg[mg.length-1]<=2){if(arr[i]>arr[mg[mg.length-1]])mg[mg.length-1]=i;}
    else mg.push(i);
  }
  return mg;
}
function valleysOf(arr,maxRatio=0.55){
  const s=smooth3(arr), m=(s.reduce((x,y)=>x+y,0)/s.length)||1e-12, out=[];
  for(let i=1;i<s.length-1;i++)if(s[i]<=s[i-1]&&s[i]<=s[i+1]&&s[i]<=m*maxRatio)out.push(i);
  return out;
}
function valueArea(a,poc,pct=VA_PCT){
  const total=a.reduce((x,y)=>x+y,0)||1;
  let lo=poc,hi=poc,acc=a[poc];
  while(acc<total*pct&&(lo>0||hi<a.length-1)){
    const up=hi<a.length-1?a[hi+1]:-1, dn=lo>0?a[lo-1]:-1;
    if(up>=dn){hi++;acc+=a[hi];}else{lo--;acc+=a[lo];}
  }
  return [lo,hi];
}
function zoneFromPeak(prof,arr,pi){
  const cut=arr[pi]*ZONE_CUT; let lo=pi,hi=pi;
  while(lo>0&&arr[lo-1]>=cut&&pi-lo<ZONE_MAX_HALF)lo--;
  while(hi<arr.length-1&&arr[hi+1]>=cut&&hi-pi<ZONE_MAX_HALF)hi++;
  let vol=0,ds=0;
  for(let i=lo;i<=hi;i++){vol+=arr[i];ds+=prof.days[i];}
  return {low:prof.edges[lo],high:prof.edges[hi+1],peak:prof.centers[pi],
    vol_share:vol,days_ratio:Math.min(1,ds/Math.max(1,prof.n))};
}
function zoneHistory(z,c,v){
  const n=c.length,lo=z.low,hi=z.high;
  let touches=0,inPrev=false,lastBelow=null,lastAbove=null;
  for(let j=0;j<n;j++){
    const ins=c[j]>=lo&&c[j]<=hi;
    if(ins&&!inPrev)touches++;
    inPrev=ins;
    if(c[j]<lo)lastBelow=j;
    if(c[j]>hi)lastAbove=j;
  }
  let vma=null;
  if(v){const w=v.slice(Math.max(0,n-21),n-1).filter(x=>x);if(w.length)vma=w.reduce((x,y)=>x+y,0)/w.length;}
  let up=false,dn=false,vc=false,bi=null;
  if(c[n-1]>hi&&lastBelow!=null&&lastBelow<n-1){up=true;for(let j=lastBelow+1;j<n;j++)if(c[j]>hi){bi=j;break;}}
  else if(c[n-1]<lo&&lastAbove!=null&&lastAbove<n-1){dn=true;for(let j=lastAbove+1;j<n;j++)if(c[j]<lo){bi=j;break;}}
  if(bi!=null&&v&&vma)vc=(v[bi]||0)>=vma*1.5;
  let rev=false;
  if(up&&bi!=null){
    for(let j=bi+1;j<n;j++){
      if(c[j]<=hi){for(let k=j;k<Math.min(n,j+11);k++)if(c[k]>hi){rev=true;break;}break;}
    }
  }
  let fresh=null;
  if(v){
    let tot=0,rec=0;
    for(let j=0;j<n;j++)if(c[j]>=lo&&c[j]<=hi){tot+=v[j]||0;if(j>=n-60)rec+=v[j]||0;}
    fresh=tot>0?rec/tot:0;
  }
  return {touches,broke_up:up,broke_down:dn,vol_confirmed:vc,
    break_ago:bi!=null?(n-1-bi):null,retest_held:rev,fresh_ratio:fresh};
}
function clusterZones(perZones,price,order){
  const flat=[];
  for(const p of order)for(const z of (perZones[p]||[]))flat.push(Object.assign({},z,{period:p}));
  flat.sort((x,y)=>y.vol_share-x.vol_share);
  const cls=[];
  for(const z of flat){
    let placed=false;
    for(const cl of cls){
      const ov=Math.min(cl.high,z.high)-Math.max(cl.low,z.low);
      const span=Math.min(cl.high-cl.low,z.high-z.low);
      const nlo=Math.min(cl.low,z.low),nhi=Math.max(cl.high,z.high);
      if(ov>0&&span>0&&ov/span>=0.50&&(nhi-nlo)<=span*1.8){
        cl.low=nlo;cl.high=nhi;cl.members.push(z);placed=true;break;
      }
    }
    if(!placed)cls.push({low:z.low,high:z.high,members:[z]});
  }
  let out=cls.map(cl=>{
    const ms=cl.members;
    const periods=order.filter(p=>ms.some(m=>m.period===p));
    const wsum=ms.reduce((s,m)=>s+m.vol_share,0)||1e-9;
    const peak=ms.reduce((s,m)=>s+m.peak*m.vol_share,0)/wsum;
    const vol=Math.max(...ms.map(m=>m.vol_share));
    const dr=Math.max(...ms.map(m=>m.days_ratio));
    const conf=ms.some(m=>m.confirmed);
    const sD=Math.min(1,vol/0.20)*40, sT=Math.min(1,dr/0.35)*20;
    const sC=conf?20:8, sO={1:5,2:13,3:20}[Math.min(3,periods.length)];
    const score=Math.round(sD+sT+sC+sO);
    return {low:cl.low,high:cl.high,peak,score,confirmed:conf,periods,
      grade:score>=75?'CORE':score>=60?'MAJOR':'MINOR',
      score_parts:{밀도:+sD.toFixed(1),지속:+sT.toFixed(1),교차검증:sC,기간중첩:sO},
      vol_share:vol,days_ratio:dr,dist_pct:+((peak/price-1)*100).toFixed(1),
      role:cl.low>price?'저항':(cl.high<price?'지지':'현재')};
  });
  out.sort((x,y)=>y.score-x.score||x.low-y.low);
  const kept=[];
  for(const z of out){
    let dup=false;
    for(const k of kept){
      const ov=Math.min(k.high,z.high)-Math.max(k.low,z.low);
      const span=Math.min(k.high-k.low,z.high-z.low);
      if(ov>0&&span>0&&ov/span>=0.50){z.periods.forEach(p=>{if(!k.periods.includes(p))k.periods.push(p);});dup=true;break;}
    }
    if(!dup)kept.push(z);
  }
  return kept;
}
function auxInd(c,v){
  const n=c.length,out={};
  if(n>15){
    let g=0,l=0;
    for(let i=1;i<15;i++){const d=c[i]-c[i-1];g+=Math.max(d,0);l+=Math.max(-d,0);}
    let ag=g/14,al=l/14;
    for(let i=15;i<n;i++){const d=c[i]-c[i-1];ag=(ag*13+Math.max(d,0))/14;al=(al*13+Math.max(-d,0))/14;}
    out.rsi=+(100-100/(1+(al?ag/al:1e9))).toFixed(1);
  }else out.rsi=null;
  const ma=k=>n>=k?c.slice(-k).reduce((x,y)=>x+y,0)/k:null;
  const m20=ma(20);
  out.ma={ma5:ma(5),ma20:m20,ma60:ma(60),ma120:ma(120),above_ma20:m20?c[n-1]>m20:null};
  out.obv=null;
  if(v&&v.length===n&&n>21&&v.some(x=>x)){
    let o=0,prev=null;const arr=[0];
    for(let j=1;j<n;j++){o+=c[j]>c[j-1]?(v[j]||0):c[j]<c[j-1]?-(v[j]||0):0;arr.push(o);}
    out.obv={rising:arr[n-1]>arr[n-21]};
  }
  return out;
}
function verdictOf(pctBelow,zones){
  let base,label;
  if(pctBelow<=15){base='DEEP_BOTTOM';label='바닥권(매물 대부분이 머리 위)';}
  else if(pctBelow<=35){base='BOTTOM';label='바닥 회복권';}
  else if(pctBelow<65){base='MID';label='중립(매물대 한가운데)';}
  else if(pctBelow<85){base='UPPER';label='상단권';}
  else{base='TOP';label='꼭지권(위쪽 매물 공백)';}
  const big=zones.filter(z=>z.grade==='CORE'||z.grade==='MAJOR');
  const up=big.filter(z=>z.history&&z.history.broke_up&&z.history.break_ago!=null&&z.history.break_ago<=20);
  const dn=big.filter(z=>z.history&&z.history.broke_down&&z.history.break_ago!=null&&z.history.break_ago<=20);
  if((base==='DEEP_BOTTOM'||base==='BOTTOM')&&up.length){
    const z=up[0];
    return ['BOTTOM_BREAKOUT','바닥 탈출 시도',
      `${fmt(z.low)}~${fmt(z.high)} ${z.grade} 매물대를 ${z.history.vol_confirmed?'거래량 동반 ':''}상향 돌파`
      +`${z.history.retest_held?' 후 재테스트 지지':''} (${z.history.break_ago}일 전)`];
  }
  if((base==='TOP'||base==='UPPER')&&dn.length){
    const z=dn[0];
    return ['TOP_DISTRIBUTION','꼭지 이탈(분산) 경계',
      `${fmt(z.low)}~${fmt(z.high)} ${z.grade} 매물대를 하향 이탈 (${z.history.break_ago}일 전)`];
  }
  return [base,label,null];
}
function reliabilityOf(verdict,aux){
  const r=aux.rsi,ma=aux.ma||{},obv=aux.obv;
  if(verdict==='MID'){
    const b=[];
    if(r!=null)b.push('RSI '+r);
    if(ma.above_ma20!=null)b.push('MA20 '+(ma.above_ma20?'상회':'하회'));
    if(obv)b.push('OBV '+(obv.rising?'상승':'하락'));
    return ['해당 없음','0/0','중립 구간은 방향 함의가 없어 일치 여부를 따지지 않는다 ('+b.join(' · ')+')'];
  }
  const bull=['DEEP_BOTTOM','BOTTOM','BOTTOM_BREAKOUT'].includes(verdict);
  let hits=0,checks=0;const det=[];
  if(r!=null){checks++;const ok=(r>=50)===bull;hits+=ok?1:0;det.push(`RSI ${r}${ok?'✓':'✗'}`);}
  if(ma.above_ma20!=null){checks++;const ok=ma.above_ma20===bull;hits+=ok?1:0;
    det.push(`MA20 ${ma.above_ma20?'상회':'하회'}${ok?'✓':'✗'}`);}
  if(obv){checks++;const ok=obv.rising===bull;hits+=ok?1:0;det.push(`OBV ${obv.rising?'상승':'하락'}${ok?'✓':'✗'}`);}
  if(!checks)return['판정 불가','0/0',''];
  const lv=hits===checks?'높음':hits>=checks-1?'보통':'낮음';
  const note=hits<=checks-2
    ?('매물대 위치와 추세 지표가 엇갈린다 — '+(bull?'바닥권인데 추세는 아직 하락':'상단·꼭지권인데 추세는 아직 상승(매물 소화 중일 수 있음)'))
    :'추세 지표가 매물대 판정과 같은 방향';
  return [lv,`${hits}/${checks}`,`${note} (${det.join(' · ')})`];
}
function analyze(d,lookback){
  const n=d.close.length;
  if(n<40)return{error:`봉 수 부족(${n}) — 매물대 분석에는 최소 40봉이 필요합니다`};
  const price=d.close[n-1];
  // 구간 = 단기 60 · 중기 250 · 장기(룩백, 기본 750). 데이터가 짧으면 있는 것만 쓴다.
  // 길이가 겹치면(짧은 데이터) 중복 계상되어 '기간 중첩' 점수가 부풀려지므로 제거한다.
  const LB=Math.min(Math.max(60,lookback),n);          // 슬라이더가 정하는 '가장 긴 구간'
  const lens=[...new Set([Math.min(60,LB),Math.min(250,LB),LB]
                .filter(v=>v>=40&&v<=n))].sort((a,b)=>a-b);
  const NAMES=lens.length>=3?['단기','중기','장기']:lens.length===2?['단기','중기']:['중기'];
  const defs=lens.map((v,i)=>[NAMES[i],v]);
  const order=[],perProf={},perZones={},poc={},va={},lvn=[],perPct={};
  for(const [name,len] of defs){
    const s=n-len;
    const H=d.high.slice(s),L=d.low.slice(s),C=d.close.slice(s),V=d.volume?d.volume.slice(s):null;
    const prof=buildProfile(H,L,C,V,autoBins(Math.min(...L),Math.max(...H)));
    if(!prof)continue;
    order.push(name);perProf[name]=prof;
    const pa=peaksOf(prof.a),pb=peaksOf(prof.b);
    perZones[name]=pa.map(pi=>{
      const z=zoneFromPeak(prof,prof.a,pi);
      z.confirmed=pb.some(qi=>Math.abs(pi-qi)<=2);
      return z;
    });
    let pi=0;for(let i=1;i<prof.a.length;i++)if(prof.a[i]>prof.a[pi])pi=i;
    poc[name]=prof.centers[pi];
    const [vlo,vhi]=valueArea(prof.a,pi);
    va[name]={val:prof.edges[vlo],vah:prof.edges[vhi+1]};
    let below=0;
    for(let i=0;i<prof.a.length;i++){
      const e0=prof.edges[i],e1=prof.edges[i+1];
      if(e1<=price)below+=prof.a[i];
      else if(e0<price&&price<e1)below+=prof.a[i]*(price-e0)/(e1-e0);
    }
    perPct[name]=+(below*100).toFixed(1);
    if(name==='중기'||order.length===1)
      valleysOf(prof.a).forEach(i=>lvn.push({low:prof.edges[i],high:prof.edges[i+1],period:name}));
  }
  if(!order.length)return{error:'프로파일 생성 실패 — 가격 변동이 없는 데이터'};
  // 기간 가중 — 3구간이면 파이썬 스킬과 동일(0.20/0.45/0.35), 2구간이면 0.35/0.65
  const W=order.length>=3?{단기:0.20,중기:0.45,장기:0.35}
          :order.length===2?{단기:0.35,중기:0.65}:{중기:1};
  let pb=0,ws=0;
  order.forEach(p=>{const w=W[p]||0;pb+=perPct[p]*w;ws+=w;});
  const pctBelow=+(pb/(ws||1)).toFixed(1);
  const all=clusterZones(perZones,price,order);
  const near=all.filter(z=>z.peak>=price/FAR_MULT&&z.peak<=price*FAR_MULT);
  near.forEach(z=>z.history=zoneHistory(z,d.close,d.volume));
  const zones=(near.filter(z=>z.score>=SCORE_MIN).slice(0,6)).length
    ?near.filter(z=>z.score>=SCORE_MIN).slice(0,6):near.slice(0,3);
  const [verdict,vlabel,vreason]=verdictOf(pctBelow,zones);
  const aux=auxInd(d.close,d.volume);
  const [rel,hits,relnote]=reliabilityOf(verdict,aux);
  const res=near.filter(z=>z.role==='저항').sort((a,b)=>a.low-b.low);
  const sup=near.filter(z=>z.role==='지지').sort((a,b)=>b.high-a.high);
  const gapUp=lvn.filter(g=>g.low>price).sort((a,b)=>a.low-b.low);
  return {price,bars:n,order,perProf,poc,va,perPct,pctBelow,zones,near,
    verdict,vlabel,vreason,aux,rel,hits,relnote,
    levels:{r1:res[0]||null,r2:res[1]||null,s1:sup[0]||null,s2:sup[1]||null,gap:gapUp[0]||null},
    series:{date:d.date,close:d.close}};
}
return { analyze, LONG_DAYS, DEF_LOOKBACK, VK };
})();

// ── 공통 ──
const S3_SITE = "https://trend-insight-site.sungsangkyung77.workers.dev";
function s3Json(o, s = 200) { return new Response(JSON.stringify(o), { status: s, headers: JSON_HEADERS }); }
// 장중(평일 09:00~15:40 KST)은 짧게, 그 외는 길게 캐시
function s3Ttl(shortSec = 600, longSec = 21600) {
  const k = new Date(Date.now() + 9 * 3600e3), dow = k.getUTCDay(), hm = k.getUTCHours() * 100 + k.getUTCMinutes();
  return dow >= 1 && dow <= 5 && hm >= 850 && hm <= 1540 ? shortSec : longSec;
}
async function s3Owner(env, m) {
  if (!m) return false;
  try {
    const o = await env.RISK_DB.prepare("SELECT value FROM secrets WHERE key='owner_email'").first();
    return !!(o && o.value && m.email && o.value.toLowerCase() === String(m.email).toLowerCase());
  } catch (e) { return false; }
}
// 회원별 호출 제한 (KV 10분 버킷) — 외부 시세 원천 보호
async function s3Limit(env, key, max) {
  const b = Math.floor(Date.now() / 600e3), k = `rl:${key}:${b}`;
  const n = parseInt((await env.GAUGE_KV.get(k)) || "0", 10);
  if (n >= max) return false;
  await env.GAUGE_KV.put(k, String(n + 1), { expirationTtl: 900 });
  return true;
}
function s3Code(s) { const c = String(s || "").toUpperCase().replace(/[^0-9A-Z]/g, ""); return /^[0-9A-Z]{6}$/.test(c) ? c : null; }

// ── 매물대 서버 계산 ──
function vpCompact(r, lookback) {
  const z = x => x ? { low: Math.round(x.low), high: Math.round(x.high), grade: x.grade || null, score: x.score ?? null } : null;
  return {
    price: r.price, bars: r.bars, lookback, verdict: r.verdict, verdict_label: r.vlabel, verdict_reason: r.vreason,
    pct_below: r.pctBelow, period_pct: r.perPct,
    poc: Object.fromEntries(Object.entries(r.poc).map(([k, v]) => [k, Math.round(v)])),
    value_area: Object.fromEntries(Object.entries(r.va).map(([k, v]) => [k, { val: Math.round(v.val), vah: Math.round(v.vah) }])),
    zones: r.zones.map(x => ({ low: Math.round(x.low), high: Math.round(x.high), peak: Math.round(x.peak), grade: x.grade, score: x.score,
      role: x.role, dist_pct: x.dist_pct, periods: x.periods, confirmed: x.confirmed,
      vol_share: Math.round(x.vol_share * 1000) / 10, history: x.history || null })),
    levels: { r1: z(r.levels.r1), r2: z(r.levels.r2), s1: z(r.levels.s1), s2: z(r.levels.s2), gap: z(r.levels.gap) },
    aux: r.aux, reliability: r.rel, reliability_hits: r.hits, reliability_note: r.relnote,
  };
}
async function vpServer(env, code, lookback = 750, { useCache = true } = {}) {
  lookback = Math.min(Math.max(parseInt(lookback, 10) || 750, 60), 880);
  const key = `vp:${code}:${lookback}`;
  if (useCache) { const c = await env.GAUGE_KV.get(key); if (c) return { ...JSON.parse(c), cached: true }; }
  const rows = (await ckOHLCV(code, 800)).slice(-800);
  if (rows.length < 40) return { error: `봉 수 부족(${rows.length})` };
  const d = { date: rows.map(r => r.date), open: rows.map(r => r.open), high: rows.map(r => r.high),
    low: rows.map(r => r.low), close: rows.map(r => r.close), volume: rows.map(r => r.volume) };
  const r = VPCALC.analyze(d, lookback);
  if (r.error) return { error: r.error };
  const out = { code, date: rows[rows.length - 1].date, computed_at: new Date().toISOString(), ...vpCompact(r, lookback) };
  await env.GAUGE_KV.put(key, JSON.stringify(out), { expirationTtl: s3Ttl(900, 43200) });
  return out;
}

// ── 종목 즉석 조회 ──
async function stockLookup(env, code, { fresh = false } = {}) {
  const key = "stock:" + code;
  if (!fresh) { const c = await env.GAUGE_KV.get(key); if (c) return { ...JSON.parse(c), cached: true }; }
  const o = await colStock(env, { code, name: "", src: ["lookup"] }, { kiwoomOff: "서버 IP 미등록(키움)" });
  delete o.src;
  const tasks = await Promise.allSettled([
    colYahoo([{ code }], { [code]: o.close }),
    vpServer(env, code, 750),
    (async () => {     // 최근 30일 DART 공시
      const map = await dartCorpMap(env);
      const corp = map && map[code];
      if (!corp) return { items: [], note: "DART 상장사 매핑 없음" };
      const j = await dartGet(env, "list.json", { corp_code: corp.corp_code, bgn_de: colYmd(Date.now() - 30 * 86400e3), end_de: colYmd(), page_count: "30" });
      if (j.status === "013") return { items: [] };
      if (j.status !== "000") return { items: [], note: j.message || j.status };
      return { items: (j.list || []).map(d => {
        const flags = COL_FLAG.filter(([re]) => re.test(d.report_nm)).map(([, t]) => t);
        return { date: d.rcept_dt, title: d.report_nm.trim(), filer: d.flr_nm, flags, risky: flags.some(f => COL_RISKY.has(f)),
          url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${d.rcept_no}` };
      }) };
    })(),
  ]);
  const [y, vp, dart] = tasks.map(t => t.status === "fulfilled" ? t.value : { error: String(t.reason && t.reason.message || t.reason) });
  if (y && y[code]) { o.market = y[code].market; o.yahoo_close = y[code].close;
    o.price_check = o.close ? (Math.abs(y[code].close / o.close - 1) < 0.005 ? "일치" : "불일치") : "네이버 없음"; }
  o.vp = vp && !vp.error ? { verdict: vp.verdict, label: vp.verdict_label, reason: vp.verdict_reason, pct_below: vp.pct_below,
    period_pct: vp.period_pct, levels: vp.levels, reliability: vp.reliability, zones: (vp.zones || []).slice(0, 4) } : { error: vp && vp.error };
  o.dart = dart;
  // 논거 보드
  try {
    let tb = JSON.parse((await env.GAUGE_KV.get("board:thesis-board")) || "null");
    if (!tb) { const a = await env.ASSETS.fetch(new Request("https://seed/data/thesis-board.json")); tb = a.ok ? await a.json() : null; }
    const t = ((tb && tb.stocks) || []).find(s => s.code === code);
    if (t) o.thesis = { status: t.status, target: t.target, stop: t.stop, idea: t.idea,
      to_target_pct: t.target && o.close ? colPct(t.target, o.close) : null, to_stop_pct: t.stop && o.close ? colPct(o.close, t.stop) : null };
  } catch (e) {}
  o.updated = new Date().toISOString();
  await env.GAUGE_KV.put(key, JSON.stringify(o), { expirationTtl: s3Ttl(600, 21600) });
  return o;
}

// ── SOTP 부품표 서버 저장 ──
async function handleUserSotp(req, url, env, m) {
  const code = s3Code(url.pathname.slice("/api/user/sotp/".length));
  if (!code) {
    if (req.method !== "GET") return s3Json({ ok: false, error: "종목코드 필요" }, 400);
    const r = await env.RISK_DB.prepare("SELECT code,name,saved_at,length(data) bytes FROM site_sotp WHERE member_id=? ORDER BY saved_at DESC").bind(m.id).all();
    return s3Json({ ok: true, items: r.results });
  }
  if (req.method === "GET") {
    const r = await env.RISK_DB.prepare("SELECT code,name,data,saved_at FROM site_sotp WHERE member_id=? AND code=?").bind(m.id, code).first();
    return s3Json({ ok: true, item: r ? { code: r.code, name: r.name, saved_at: r.saved_at, data: JSON.parse(r.data) } : null });
  }
  if (req.method === "PUT" || req.method === "POST") {
    const b = await req.json().catch(() => null);
    if (!b || typeof b.data !== "object") return s3Json({ ok: false, error: "data(객체) 필요" }, 400);
    const text = JSON.stringify(b.data);
    if (text.length > 200000) return s3Json({ ok: false, error: "부품표가 너무 큽니다(200KB 초과)" }, 413);
    const cnt = await env.RISK_DB.prepare("SELECT COUNT(*) c FROM site_sotp WHERE member_id=? AND code<>?").bind(m.id, code).first();
    if (cnt && cnt.c >= 100) return s3Json({ ok: false, error: "저장은 계정당 100종목까지" }, 400);
    const savedAt = typeof b.saved_at === "string" && b.saved_at.length < 40 ? b.saved_at : new Date().toISOString();
    await env.RISK_DB.prepare("INSERT OR REPLACE INTO site_sotp(member_id,code,name,data,saved_at) VALUES(?,?,?,?,?)")
      .bind(m.id, code, String(b.name || "").slice(0, 40), text, savedAt).run();
    return s3Json({ ok: true, code, saved_at: savedAt });
  }
  if (req.method === "DELETE") {
    await env.RISK_DB.prepare("DELETE FROM site_sotp WHERE member_id=? AND code=?").bind(m.id, code).run();
    return s3Json({ ok: true, code });
  }
  return s3Json({ ok: false, error: "method not allowed" }, 405);
}

// ── 메모/댓글 ──
const CMT_TARGET_RE = /^(stock:[0-9A-Z]{6}|page:[a-z0-9-]{1,60}|board:[a-z0-9-]{1,60})$/;
async function handleComments(req, url, env, ctx, m, owner) {
  const idm = url.pathname.match(/^\/api\/comments\/(\d+)$/);
  if (req.method === "GET") {
    const target = url.searchParams.get("target") || "";
    if (target === "recent") {
      const r = await env.RISK_DB.prepare("SELECT id,target,name,body,created_at FROM site_comments WHERE deleted=0 ORDER BY id DESC LIMIT 30").all();
      return s3Json({ ok: true, items: r.results });
    }
    if (!CMT_TARGET_RE.test(target)) return s3Json({ ok: false, error: "target 형식 오류" }, 400);
    const r = await env.RISK_DB.prepare(
      "SELECT id,member_id,name,body,created_at FROM site_comments WHERE target=? AND deleted=0 ORDER BY id DESC LIMIT 200").bind(target).all();
    return s3Json({ ok: true, target, me: m.id, owner, items: r.results.map(x => ({ ...x, mine: x.member_id === m.id, member_id: undefined })) });
  }
  if (req.method === "POST" && !idm) {
    const b = await req.json().catch(() => ({}));
    const target = String(b.target || ""), body = String(b.body || "").trim();
    if (!CMT_TARGET_RE.test(target)) return s3Json({ ok: false, error: "target 형식 오류" }, 400);
    if (!body) return s3Json({ ok: false, error: "내용을 입력하세요" }, 400);
    if (body.length > 1000) return s3Json({ ok: false, error: "1000자 이내로 입력하세요" }, 400);
    if (!(await s3Limit(env, "cmt:" + m.id, 15))) return s3Json({ ok: false, error: "잠시 후 다시 작성하세요(10분 15개 제한)" }, 429);
    const now = new Date().toISOString();
    const res = await env.RISK_DB.prepare("INSERT INTO site_comments(target,member_id,name,body,created_at) VALUES(?,?,?,?,?)")
      .bind(target, m.id, m.name, body, now).run();
    if (!owner) {
      const link = target.startsWith("stock:") ? `${S3_SITE}/collect.html?code=${target.slice(6)}` : `${S3_SITE}/${target.split(":")[1]}.html`;
      ctx.waitUntil(slTelegram(env, `💬 <b>새 메모</b> — ${authEsc(m.name)} · ${authEsc(target)}\n${authEsc(body.slice(0, 300))}\n${link}`).catch(() => {}));
    }
    return s3Json({ ok: true, id: res.meta.last_row_id, created_at: now });
  }
  if (req.method === "DELETE" && idm) {
    const row = await env.RISK_DB.prepare("SELECT member_id FROM site_comments WHERE id=?").bind(+idm[1]).first();
    if (!row) return s3Json({ ok: false, error: "없음" }, 404);
    if (row.member_id !== m.id && !owner) return s3Json({ ok: false, error: "본인 글만 삭제할 수 있습니다" }, 403);
    await env.RISK_DB.prepare("UPDATE site_comments SET deleted=1 WHERE id=?").bind(+idm[1]).run();
    return s3Json({ ok: true });
  }
  return s3Json({ ok: false, error: "method not allowed" }, 405);
}

// ── 3단계 라우터 ──
async function handleStage3(req, url, env, ctx) {
  const p = url.pathname;
  try {
    // 매물대 서버 계산: 공개 데이터라 로그인 없이 허용(캐시로 원천 보호)
    if (p.startsWith("/api/vp/")) {
      const code = s3Code(p.slice(8));
      if (!code) return s3Json({ ok: false, error: "종목코드 필요" }, 400);
      const ip = req.headers.get("cf-connecting-ip") || "x";
      const cached = await env.GAUGE_KV.get(`vp:${code}:${Math.min(Math.max(parseInt(url.searchParams.get("lookback") || "750", 10) || 750, 60), 880)}`);
      if (!cached && !(await s3Limit(env, "vp:" + ip, 40))) return s3Json({ ok: false, error: "요청이 많습니다. 잠시 후 다시 시도하세요" }, 429);
      const r = await vpServer(env, code, url.searchParams.get("lookback") || 750);
      return s3Json(r.error ? { ok: false, error: r.error } : { ok: true, data: r }, r.error ? 422 : 200);
    }
    const m = await authMember(req, env);
    if (!m) return s3Json({ ok: false, error: "로그인이 필요합니다" }, 401);
    const owner = await s3Owner(env, m);
    if (p.startsWith("/api/stock/")) {
      const code = s3Code(p.slice(11));
      if (!code) return s3Json({ ok: false, error: "6자리 종목코드가 필요합니다" }, 400);
      const fresh = url.searchParams.has("fresh");
      const has = await env.GAUGE_KV.get("stock:" + code);
      if ((fresh || !has) && !owner && !(await s3Limit(env, "stock:" + m.id, 40)))
        return s3Json({ ok: false, error: "조회가 많습니다(10분 40건). 잠시 후 다시 시도하세요" }, 429);
      const o = await stockLookup(env, code, { fresh });
      if (!owner) delete o.thesis;   // 논거 보드 내용은 운영자 본인에게만
      // 서버 수집 최신 기록에 있으면 날짜 표시
      try {
        const lat = JSON.parse((await env.GAUGE_KV.get("collect:latest")) || "null");
        const rec = lat && lat.stocks.find(s => s.code === code);
        if (rec && (owner || rec.src.some(x => x !== "hold"))) o.collected = { ymd: lat.ymd, src: owner ? rec.src : rec.src.filter(x => x !== "hold") };
      } catch (e) {}
      const c = await env.RISK_DB.prepare("SELECT COUNT(*) c FROM site_comments WHERE target=? AND deleted=0").bind("stock:" + code).first().catch(() => null);
      o.comments = c ? c.c : 0;
      return s3Json({ ok: true, data: o });
    }
    if (p === "/api/user/sotp" || p.startsWith("/api/user/sotp/")) return await handleUserSotp(req, url, env, m);
    if (p === "/api/comments" || p.startsWith("/api/comments/")) return await handleComments(req, url, env, ctx, m, owner);
    return s3Json({ ok: false, error: "unknown endpoint" }, 404);
  } catch (e) {
    return s3Json({ ok: false, error: String(e && e.message || e) }, 500);
  }
}

/* ══ Trend Insight AI 서브요청 한도 수정 (2026-10-21b) ══════════════════════
   무료 플랜 Worker 는 1회 호출당 외부 서브요청 50개 한도. search_boards·boards_status 가
   보드 56개를 한 호출에서 ASSETS.fetch 로 읽어 한도를 넘기고, 이어지는 Anthropic 호출이
   "Too many subrequests" 로 실패했다.
   ① aiBoardRaw: 정적 파일을 1회만 읽어 sha 비교와 본문에 같이 쓴다(보드당 최대 2→1회).
   ② 전 보드 스캔은 ctx.exports 루프백(AiBoardScanner)으로 14개씩 나눠 별도 호출에서 실행
      → 호출마다 서브요청 한도가 따로 잡히고, 본 호출은 묶음당 1회만 쓴다.
   ③ 루프백을 못 쓰면 본 호출에서 최대 AI_LOCAL_CAP 개만 읽고 '부분 검색'으로 표시. */

const AI_FAN_CHUNK = 14;   // 루프백 1회당 보드 수 (ASSETS ≤14 + KV ≤28)
const AI_FAN_MAX = 20;     // 요청 1건당 루프백 호출 상한 (플랫폼 한도 32 invocations)
const AI_LOCAL_CAP = 20;   // 루프백 불가 시 본 호출에서 읽는 보드 상한

function aiChunks(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function aiFanOut(rt, method, names, inp) {
  const ex = rt && rt.ctx && rt.ctx.exports && rt.ctx.exports.AiBoardScanner;
  if (!ex) return null;
  const parts = aiChunks(names, AI_FAN_CHUNK);
  if ((rt.fan || 0) + parts.length > AI_FAN_MAX)
    return { error: "이번 질문에서 전 보드 조회를 너무 여러 번 했습니다. 질문을 나눠서 다시 물어보세요." };
  rt.fan = (rt.fan || 0) + parts.length;
  try {
    return await Promise.all(parts.map((p) => ex[method](Object.assign({}, inp, { names: p }))));
  } catch (e) {
    return { error: "보드 스캔 루프백 실패: " + String((e && e.message) || e).slice(0, 200) };
  }
}

async function aiSearchBoards(env, inp, rt) {
  inp = inp || {};
  const q = String(inp.q || "").trim();
  if (q.length < 2) return { error: "검색어는 2자 이상" };
  const all = [...AI_BOARD_SET].filter((n) => n !== "digest-index" || inp.include_reports);
  const parts = await aiFanOut(rt, "search", all, inp);
  if (parts && parts.error) return parts;
  if (!parts) {
    const r = await aiSearchBoardsLocal(env, Object.assign({}, inp, { names: all.slice(0, AI_LOCAL_CAP) }));
    if (all.length > AI_LOCAL_CAP)
      r.partial = "부분 검색 " + AI_LOCAL_CAP + "/" + all.length + "개 보드 (루프백 미사용) — 나머지는 read_board 로 개별 확인";
    return r;
  }
  const rows = [];
  for (const p of parts) if (p && Array.isArray(p.rows)) rows.push(...p.rows);
  return { q, scanned: all.length, board_count: rows.length, rows,
           next: rows.length ? "자세한 내용은 read_board(name, find=검색어) 로 확인" : "어느 보드에도 없음" };
}

async function aiBoardsStatus(env, rt) {
  const all = AI_BOARDS.map((b) => b[0]);
  const parts = await aiFanOut(rt, "status", all, {});
  if (parts && parts.error) return parts;
  if (!parts) {
    const r = await aiBoardsStatusLocal(env, { names: all.slice(0, AI_LOCAL_CAP) });
    if (all.length > AI_LOCAL_CAP) r.partial = "부분 점검 " + AI_LOCAL_CAP + "/" + all.length + "개 보드 (루프백 미사용)";
    return r;
  }
  const boards = [];
  for (const p of parts) if (p && Array.isArray(p.boards)) boards.push(...p.boards);
  return { count: boards.length, boards,
           note: "kv_updated(KV 게시 시각) 또는 latest_date_in_data(본문 최신 날짜)로 신선도를 판단한다." };
}

// 루프백 엔트리포인트 — 외부 URL 로는 호출할 수 없고 ctx.exports 로만 불린다(읽기 전용).
export class AiBoardScanner extends WorkerEntrypoint {
  async search(inp) { return aiSearchBoardsLocal(this.env, inp || {}); }
  async status(inp) { return aiBoardsStatusLocal(this.env, inp || {}); }
}


// ───────────────────────────────────────────────────────────────
// 최신 글 삭제(숨김) — 2026-11-08
//  · 운영자가 홈 카드의 ✕ 버튼으로 글을 내리면 D1(RISK_DB.posts_hidden)에 기록
//  · 저장소 파일은 그대로 두고(복원 가능) 홈 목록·상세 페이지에서만 가린다
//  · D1을 쓰는 이유: KV는 쓰기 직후 읽기가 최대 60초 늦어 삭제/복원이 바로 안 보일 수 있음
//  GET  /api/posts/hidden            → { ok, items:[{slug,title,at}] }  (공개)
//  POST /api/posts/hide   {slug,title} → 운영자 전용
//  POST /api/posts/unhide {slug}       → 운영자 전용
// ───────────────────────────────────────────────────────────────
const POSTS_GONE_HTML = `<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>삭제된 글 | Trend Insight</title><style>body{font-family:'Pretendard',-apple-system,sans-serif;background:#0f1a2e;color:#e6ecf5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}div{text-align:center;max-width:420px}h1{font-size:1.3rem}p{color:#9fb0c8;line-height:1.6}a{display:inline-block;margin-top:14px;background:#2e6ff2;color:#fff;padding:10px 20px;border-radius:9px;text-decoration:none;font-weight:700}</style></head><body><div><h1>삭제된 글입니다</h1><p>운영자가 이 글을 목록에서 내렸습니다.</p><a href="/">홈으로</a></div></body></html>`;

async function postsHiddenEnsure(env) {
  await env.RISK_DB.prepare("CREATE TABLE IF NOT EXISTS posts_hidden (slug TEXT PRIMARY KEY, title TEXT, at TEXT)").run();
}
async function postsHiddenAll(env) {
  try {
    const r = await env.RISK_DB.prepare("SELECT slug, title, at FROM posts_hidden ORDER BY at DESC").all();
    return r.results || [];
  } catch (e) { return []; } // 테이블이 아직 없으면 빈 목록
}
async function postsHiddenSlugs(env) {
  return new Set((await postsHiddenAll(env)).map(r => r.slug));
}
async function handlePostsHidden(req, url, env) {
  const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  const p = url.pathname;
  if (p === "/api/posts/hidden" && req.method === "GET") {
    return J({ ok: true, items: await postsHiddenAll(env) });
  }
  if ((p === "/api/posts/hide" || p === "/api/posts/unhide") && req.method === "POST") {
    // JSON 본문 강제 → 교차 출처 폼 제출(CSRF) 차단
    if (!(req.headers.get("content-type") || "").includes("application/json")) return J({ ok: false, error: "bad content-type" }, 415);
    if (!(await bbsOwner(req, env))) return J({ ok: false, error: "운영자 전용 기능입니다." }, 403);
    let b = {}; try { b = await req.json(); } catch (e) {}
    const slug = String(b.slug || "").trim();
    if (!/^[A-Za-z0-9._%\-]{1,200}$/.test(slug)) return J({ ok: false, error: "잘못된 slug" }, 400);
    await postsHiddenEnsure(env);
    if (p === "/api/posts/hide") {
      const at = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
      await env.RISK_DB.prepare("INSERT OR REPLACE INTO posts_hidden VALUES(?,?,?)").bind(slug, String(b.title || "").slice(0, 300), at).run();
      return J({ ok: true, slug, at });
    }
    await env.RISK_DB.prepare("DELETE FROM posts_hidden WHERE slug=?").bind(slug).run();
    return J({ ok: true, slug });
  }
  return J({ ok: false, error: "not found" }, 404);
}
