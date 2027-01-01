// ETF 7종 추세 전략 (2027-01-02) — 월말 종가 vs 10개월 평균
//  · 평일 16:35 KST 크론(0,35 7 * * * 의 35분 실행)에서 etfTrendDaily 1회. 서브요청: 네이버 일봉 7 + KV.
//  · 확정 신호: 그달 마지막 거래일 종가로 1회. 마지막 거래일을 놓치면 다음 달 첫 실행에서 확정한다.
//  · 텔레그램은 확정 신호가 직전 확정과 달라졌을 때만. 발송 실패 시 상태를 바꾸지 않아 다음 실행에서 다시 보낸다.
//  · 수동 실행: POST /api/board/etf-trend/daily (Bearer git_token), ?test=1 은 현재 상태 1통 발송
export const ET_NAME = "etf-trend";
export const ET_LIST = [
  { code: "069500", asset: "코스피200", name: "KODEX 200" },
  { code: "143850", asset: "S&P500", name: "TIGER 미국S&P500선물(H)" },
  { code: "148070", asset: "국고채 10년", name: "KIWOOM 국고채10년" },
  { code: "132030", asset: "금", name: "KODEX 골드선물(H)" },
  { code: "130680", asset: "원유", name: "TIGER 원유선물Enhanced(H)" },
  { code: "138230", asset: "달러", name: "KIWOOM 미국달러선물" },
  { code: "138920", asset: "콩", name: "KODEX 콩선물(H)" },
];
const MA_N = 10, KEEP = 11;
const URL_PAGE = "https://trend-insight-site.sungsangkyung77.workers.dev/etf-trend.html";

const kst = (ms = Date.now()) => new Date(ms + 9 * 3600e3);
const ymdOf = d => d.toISOString().slice(0, 10).replace(/-/g, "");

// 그달의 마지막 평일(12월 31일은 증시 휴장). 월말 임시휴장은 '다음 달 첫 실행' 규칙이 보완한다.
export function lastTradingDay(ym) {
  const y = +ym.slice(0, 4), m = +ym.slice(4, 6);
  const d = new Date(Date.UTC(y, m, 0));
  if (m === 12) d.setUTCDate(30);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return ymdOf(d);
}

// rows: [{date:"YYYYMMDD", close}] 오름차순 → 월말 종가·10개월 평균·신호
export function monthly(rows) {
  const last = new Map();
  for (const r of rows) last.set(r.date.slice(0, 6), r);
  const ms = [...last.values()];
  return ms.map((r, i) => {
    if (i < MA_N - 1) return null;
    const ma = ms.slice(i - MA_N + 1, i + 1).reduce((a, x) => a + x.close, 0) / MA_N;
    return { ym: r.date.slice(0, 6), date: r.date, close: r.close, ma: Math.round(ma),
      gap: Math.round((r.close / ma - 1) * 1000) / 10, hold: r.close > ma };
  }).filter(Boolean);
}

export async function compute(fetchRows, nowMs = Date.now()) {
  const now = kst(nowMs), today = ymdOf(now), cur = today.slice(0, 6);
  const closed = now.getUTCHours() * 100 + now.getUTCMinutes() >= 1540;
  const got = await Promise.all(ET_LIST.map(e => fetchRows(e.code)));   // 하나라도 실패하면 전체 중단(섞인 기준일 방지)
  const all = got.map(monthly);
  const asof = got.map(r => r[r.length - 1].date).sort()[0];
  const newest = got.map(r => r[r.length - 1].date).sort().pop();
  if (asof !== newest) throw new Error(`종목별 기준일이 다름 ${asof}~${newest}`);
  // 오늘이 이달 마지막 거래일이고 장이 끝났으면 이달 확정, 아니면 직전 달까지 확정
  const doneThis = asof.slice(0, 6) < cur || (asof === today && closed && today === lastTradingDay(cur));
  const conf = all[0].filter(x => x.ym < cur || (x.ym === cur && doneThis)).pop().ym;
  const items = ET_LIST.map((e, i) => {
    const h = all[i], c = h.find(x => x.ym === conf), n = h[h.length - 1];
    if (!c) throw new Error(`${e.code} ${conf} 월말 값 없음`);
    return { ...e, price: n.close, ma: n.ma, gap: n.gap, now_hold: n.hold,
      confirmed: { date: c.date, close: c.close, ma: c.ma, gap: c.gap, hold: c.hold },
      history: h.filter(x => x.ym <= conf).slice(-KEEP).map(x => [x.ym, x.hold ? 1 : 0, x.gap]) };
  });
  const after = new Date(Date.UTC(+conf.slice(0, 4), +conf.slice(4, 6), 1));
  return { asof, confirmed_month: conf, confirmed_date: items[0].confirmed.date,
    next_check: lastTradingDay(ymdOf(after).slice(0, 6)), items };
}

const won = v => Math.round(v).toLocaleString("ko-KR");
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const md = d => `${+d.slice(4, 6)}/${+d.slice(6, 8)}`;

export function message(d, buys, sells, test) {
  const row = x => `· <b>${esc(x.asset)}</b> ${esc(x.name)} (${x.code})\n   종가 ${won(x.confirmed.close)}원, 10개월 평균 ${won(x.confirmed.ma)}원 (${x.confirmed.gap > 0 ? "+" : ""}${x.confirmed.gap}%)`;
  const held = d.items.filter(x => x.confirmed.hold);
  const L = [test ? "🔔 <b>ETF 7종 추세 — 알림 연결 확인</b>" : "🔔 <b>ETF 7종 추세 — 신호가 바뀌었습니다</b>",
    `${md(d.confirmed_date)} 월말 종가 확정`,
    "", "⚠️ 규칙 계산 결과이며 상승 예측이나 매수 추천이 아닙니다. 산 뒤 다음 달에 바로 반대 신호가 날 수도 있습니다."];
  if (buys.length) L.push("", "🔴 <b>매수 (현금 → 보유)</b>", ...buys.map(row), "→ 다음 거래일에 전략 총액의 7분의 1만큼 매수");
  if (sells.length) L.push("", "🔵 <b>매도 (보유 → 현금)</b>", ...sells.map(row), "→ 다음 거래일에 이 전략 몫을 매도");
  if (buys.concat(sells).some(x => x.code === "138920")) L.push("※ 콩 ETF는 거래가 매우 적어 반드시 지정가로 주문");
  L.push("", `현재 보유 신호 ${held.length}개: ${held.map(x => esc(x.asset)).join(", ") || "없음"} · 나머지 ${7 - held.length}몫은 현금`,
    `다음 확정일: ${md(d.next_check)}`,
    "", "👶 <b>쉽게:</b> 요즘 10달 평균 키보다 지금 키가 크면 계속 데리고 가고, 작아지면 잠깐 쉬게 하는 놀이예요. 한 달에 한 번만 키를 재요.",
    "", URL_PAGE);
  return L.join("\n");
}

// deps: { fetchRows(code), loadState(), saveState(s), saveBoard(obj), telegram(text) }
export async function etfTrendDaily(deps, { nowMs = Date.now(), test = false } = {}) {
  const d = await compute(deps.fetchRows, nowMs);
  const st = await deps.loadState();
  const sig = Object.fromEntries(d.items.map(x => [x.code, x.confirmed.hold ? 1 : 0]));
  const at = kst(nowMs).toISOString().slice(0, 16).replace("T", " ") + " KST";
  let buys = [], sells = [], sent = null;
  if (st && st.sig && d.confirmed_month > st.month) {
    buys = d.items.filter(x => sig[x.code] && !st.sig[x.code]);
    sells = d.items.filter(x => !sig[x.code] && st.sig[x.code]);
  }
  if (buys.length || sells.length || test) sent = !!(await deps.telegram(message(d, buys, sells, test && !buys.length && !sells.length)));
  // 첫 실행은 기준만 저장. 신호 변경 알림이 실패하면 상태를 그대로 두어 다음 실행에서 재발송
  const advance = !st || (d.confirmed_month > st.month && (!(buys.length || sells.length) || sent));
  if (advance) await deps.saveState({ month: d.confirmed_month, sig, at });
  await deps.saveBoard({ updated: at, ...d });
  return { ok: true, asof: d.asof, confirmed_month: d.confirmed_month, next_check: d.next_check,
    hold: d.items.filter(x => x.confirmed.hold).map(x => x.asset), buys: buys.map(x => x.asset), sells: sells.map(x => x.asset), telegram: sent };
}
