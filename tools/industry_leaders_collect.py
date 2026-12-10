#!/usr/bin/env python3
"""산업별 1·2등 대표주 수집기 (Trend Insight industry-leaders.html 용)

네이버 증권 업종(79개) → 업종별 시가총액 1·2위(우선주·스팩 제외)
→ 종목별 시세·밸류(PER/PBR/EPS/BPS/배당)·연간 실적(3년 실적 + 올해 컨센서스) 수집
→ data/industry-leaders.json 저장.

사용:
  python tools/industry_leaders_collect.py                 # 분기 1회: 재무·1·2등 재선정 (업종 히스토리는 기존 파일에서 이어받음)
  python tools/industry_leaders_collect.py --backfill 130  # 업종 일별 등락(시총가중)·상승비율 히스토리 백필
  python tools/industry_leaders_collect.py --daily         # 매 거래일: 현재가·등락률·시총·업종 히스토리만 갱신(요청 3회)
결과 파일을 main 에 커밋하면 사이트에 반영된다.
"""
import argparse, json, os, re, time, datetime, concurrent.futures as cf
import urllib.request

UA = {"User-Agent": "Mozilla/5.0", "Referer": "https://m.stock.naver.com/"}
SKIP_GROUPS = {"기타"}  # 1,500여 종목 잡군 — 업종 대표성 없음

# 79개 네이버 업종 → 11개 대분류
SECTOR = {
  "IT·반도체": ["반도체와반도체장비","디스플레이패널","디스플레이장비및부품","전자장비와기기","전자제품","컴퓨터와주변기기","사무용전자제품","핸드셋","통신장비","소프트웨어","IT서비스","전기제품"],
  "커뮤니케이션·미디어": ["양방향미디어와서비스","게임엔터테인먼트","방송과엔터테인먼트","광고","출판","무선통신서비스","다각화된통신서비스"],
  "헬스케어": ["제약","생물공학","생명과학도구및서비스","건강관리장비와용품","건강관리업체및서비스","건강관리기술"],
  "필수소비재": ["식품","음료","담배","식품과기본식료품소매","화장품","가정용품","가정용기기와용품"],
  "경기소비재": ["자동차","자동차부품","섬유,의류,신발,호화품","레저용장비와제품","호텔,레스토랑,레저","교육서비스","다각화된소비자서비스","백화점과일반상점","인터넷과카탈로그소매","전문소매","판매업체","가구","문구류"],
  "산업재": ["조선","기계","전기장비","우주항공과국방","건설","건축제품","건축자재","복합기업","상업서비스와공급품","무역회사와판매업체"],
  "운송": ["항공사","해운사","항공화물운송과물류","도로와철도운송","운송인프라"],
  "소재": ["화학","철강","비철금속","포장재","종이와목재"],
  "에너지·유틸리티": ["석유와가스","에너지장비및서비스","전기유틸리티","가스유틸리티","복합유틸리티"],
  "금융": ["은행","증권","생명보험","손해보험","카드","기타금융","창업투자"],
  "부동산": ["부동산"],
}
G2S = {g: s for s, gs in SECTOR.items() for g in gs}


def get(url, tries=3):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.loads(r.read().decode("utf-8"))
        except Exception as e:  # noqa
            if i == tries - 1:
                raise
            time.sleep(1.5 * (i + 1))


def num(s):
    if s is None:
        return None
    s = str(s).replace(",", "").replace("배", "").replace("원", "").replace("%", "").strip()
    if s in ("", "-", "N/A"):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def is_common(name):
    if "스팩" in name or re.search(r"(우|우B|우C|\d우B?|우\(전환\))$", name):
        return False
    return True


def group_stocks(no):
    out, page = [], 1
    while True:
        j = get(f"https://m.stock.naver.com/api/stocks/industry/{no}?page={page}&pageSize=100")
        st = j.get("stocks", [])
        out += st
        if len(st) < 100:
            break
        page += 1
    return out


def stock_detail(code):
    integ = get(f"https://m.stock.naver.com/api/stock/{code}/integration")
    ti = {t["code"]: t["value"] for t in integ.get("totalInfos", [])}
    fin = get(f"https://m.stock.naver.com/api/stock/{code}/finance/annual")
    fi = (fin or {}).get("financeInfo") or {}
    periods = fi.get("trTitleList", [])
    rows = {r["title"]: r["columns"] for r in fi.get("rowList", [])}

    def series(title):
        cols = rows.get(title, {})
        return [{"p": p["title"].rstrip("."), "est": p["isConsensus"] == "Y",
                 "v": num((cols.get(p["key"]) or {}).get("value"))} for p in periods]

    cons = integ.get("consensusInfo") or {}
    return {
        "per": num(ti.get("per")), "eps": num(ti.get("eps")),
        "fper": num(ti.get("cnsPer")), "feps": num(ti.get("cnsEps")),
        "pbr": num(ti.get("pbr")), "bps": num(ti.get("bps")),
        "dy": num(ti.get("dividendYieldRatio")), "dps": num(ti.get("dividend")),
        "hi52": num(ti.get("highPriceOf52Weeks")), "lo52": num(ti.get("lowPriceOf52Weeks")),
        "frgn": num(ti.get("foreignRate")),
        "target": num(cons.get("priceTargetMean")), "recomm": num(cons.get("recommMean")),
        "fin": {k: series(k) for k in ["매출액", "영업이익", "당기순이익", "영업이익률", "순이익률", "ROE", "부채비율"]},
        "desc": (integ.get("description") or "")[:160],
    }




def chart(code, n):
    req = urllib.request.Request(f"https://fchart.stock.naver.com/sise.nhn?symbol={code}&timeframe=day&count={n}&requestType=0", headers=UA)
    with urllib.request.urlopen(req, timeout=20) as r:
        t = r.read().decode("euc-kr", "ignore")
    return [(m[0], float(m[1])) for m in re.findall(r'data="(\d{8})\|[^|]*\|[^|]*\|[^|]*\|([^|]+)\|', t)]


def backfill(groups, days):
    """업종별 일별 시총가중 등락률·상승종목비율 — 네이버 업종 등락률(시총가중)과 같은 정의"""
    cons, mvnow = {}, {}
    with cf.ThreadPoolExecutor(4) as ex:
        for g, st in zip(groups, ex.map(lambda g: group_stocks(g["no"]), groups)):
            cons[g["name"]] = [s["itemCode"] for s in st if s.get("stockEndType") == "stock"]
            for s in st:
                mvnow[s["itemCode"]] = float(s.get("marketValueRaw") or 0)
    codes = sorted({c for v in cons.values() for c in v})
    with cf.ThreadPoolExecutor(8) as ex:
        ch = dict(zip(codes, ex.map(lambda c: _safe(chart, c, days + 2), codes)))
    alld = sorted({d for v in ch.values() if isinstance(v, list) for d, _ in v})[-days:]
    hist = {}
    for name, cs in cons.items():
        rows = []
        for i, d in enumerate(alld):
            if i == 0:
                continue
            pd = alld[i - 1]; rs = []; ws = []
            for c in cs:
                v = ch.get(c)
                if not isinstance(v, list) or not v:
                    continue
                m = dict(v); last = v[-1][1]
                if d in m and pd in m and m[pd] > 0 and last > 0:
                    rs.append(m[d] / m[pd] - 1)
                    ws.append(mvnow.get(c, 0) * m[pd] / last)   # 전일 시총 가중(네이버 업종 등락률과 같은 시총가중)
            if rs and sum(ws) > 0:
                cw = sum(r * w for r, w in zip(rs, ws)) / sum(ws)
                rows.append([d, round(cw * 100, 2), round(sum(1 for x in rs if x > 0) / len(rs), 3)])
        hist[name] = rows
    print(f"backfill: {len(codes)} stocks, {len(alld)-1} days")
    return hist


def daily(out):
    """기존 파일을 읽어 1·2등 시세·시총·밸류 재계산 + 업종 히스토리 1일 추가(같은 날짜면 덮어쓰기)"""
    base = json.load(open(out, encoding="utf-8"))
    G = {g["name"]: g for g in get("https://m.stock.naver.com/api/stocks/industry?page=1&pageSize=100")["groups"]}
    codes = [l["code"] for i in base["industries"] for l in i["leaders"]]
    Q = {}
    for k in range(0, len(codes), 80):
        for d in get("https://polling.finance.naver.com/api/realtime/domestic/stock/" + ",".join(codes[k:k + 80])).get("datas", []):
            Q[d["itemCode"]] = d
    ymd, n = None, 0
    for ind in base["industries"]:
        old = sum(l.get("mcap") or 0 for l in ind["leaders"])
        for l in ind["leaders"]:
            d = Q.get(l["code"])
            price = num(d.get("closePriceRaw") or d.get("closePrice")) if d else None
            if not price:
                continue
            cr = num(d.get("fluctuationsRatioRaw") or d.get("fluctuationsRatio"))
            neg = str((d.get("compareToPreviousPrice") or {}).get("code")) in ("4", "5")
            l["price"] = price
            l["chg"] = None if cr is None else (-abs(cr) if neg else abs(cr))
            mv = num(d.get("marketValueFullRaw"))
            if mv:
                l["mcap"] = mv
            if (l.get("eps") or 0) > 0: l["per"] = round(price / l["eps"], 2)
            if (l.get("feps") or 0) > 0: l["fper"] = round(price / l["feps"], 2)
            if (l.get("bps") or 0) > 0: l["pbr"] = round(price / l["bps"], 2)
            if (l.get("dps") or 0) > 0: l["dy"] = round(l["dps"] / price * 100, 2)
            if l.get("hi52") is not None and price > l["hi52"]: l["hi52"] = price
            if l.get("lo52") is not None and price < l["lo52"]: l["lo52"] = price
            t = str(d.get("localTradedAt") or "")[:10].replace("-", "")
            if re.fullmatch(r"\d{8}", t) and (ymd is None or t > ymd):
                ymd = t
            n += 1
        g = G.get(ind["name"])
        new = sum(l.get("mcap") or 0 for l in ind["leaders"])
        if g:
            cr = num(g.get("changeRate")) or 0
            ind["mcap_total"] = new + max(0, (ind.get("mcap_total") or 0) - old) * (1 + cr / 100)
            ind["count"] = g.get("totalCount") or ind.get("count")
            ind["_t"] = [cr, round(g["riseCount"] / g["totalCount"], 3) if g.get("totalCount") else None]
        for l in ind["leaders"]:
            if ind.get("mcap_total"):
                l["share"] = round(l["mcap"] / ind["mcap_total"] * 100, 1)
    if not n:
        raise SystemExit("시세 수신 0건")
    for ind in base["industries"]:
        t = ind.pop("_t", None)
        if not t or not ymd:
            continue
        h = ind.setdefault("h", [])
        row = [ymd, t[0], t[1]]
        if h and h[-1][0] == ymd:
            h[-1] = row
        elif not h or h[-1][0] < ymd:
            h.append(row)
        del h[:-130]
    kst = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9)))
    base["price_updated"] = kst.strftime("%Y-%m-%d %H:%M")
    base["price_date"] = ymd
    with open(out, "w", encoding="utf-8") as f:
        json.dump(base, f, ensure_ascii=False, separators=(",", ":"))
    print(f"daily: quotes={n} trade_date={ymd} -> {out}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="data/industry-leaders.json")
    ap.add_argument("--backfill", type=int, default=0, help="업종 히스토리 백필 일수(0=기존 파일에서 이어받음)")
    ap.add_argument("--daily", action="store_true", help="시세·업종 히스토리만 갱신(재무 유지)")
    a = ap.parse_args()
    if a.daily:
        daily(a.out)
        return
    groups = get("https://m.stock.naver.com/api/stocks/industry?page=1&pageSize=100")["groups"]
    groups = [g for g in groups if g["name"] not in SKIP_GROUPS]

    def pick(g):
        st = [s for s in group_stocks(g["no"]) if s.get("stockEndType") == "stock" and is_common(s["stockName"])]
        st.sort(key=lambda s: float(s.get("marketValueRaw") or 0), reverse=True)
        total = sum(float(s.get("marketValueRaw") or 0) for s in st)
        return g, st[:2], total, len(st)

    with cf.ThreadPoolExecutor(4) as ex:
        picked = list(ex.map(pick, groups))

    jobs = {}
    for g, top, _, _ in picked:
        for s in top:
            jobs[s["itemCode"]] = s
    with cf.ThreadPoolExecutor(4) as ex:
        det = dict(zip(jobs, ex.map(lambda c: _safe(stock_detail, c), jobs)))

    inds = []
    for g, top, total, n in picked:
        leaders = []
        for rank, s in enumerate(top, 1):
            mv = float(s.get("marketValueRaw") or 0)
            leaders.append({
                "rank": rank, "code": s["itemCode"], "name": s["stockName"],
                "market": s["stockExchangeType"]["nameKor"],
                "price": num(s.get("closePriceRaw") or s.get("closePrice")),
                "chg": num(s.get("fluctuationsRatio")),
                "mcap": mv, "share": round(mv / total * 100, 1) if total else None,
                **(det.get(s["itemCode"]) or {}),
            })
        inds.append({"no": g["no"], "name": g["name"], "sector": G2S.get(g["name"], "기타"),
                     "count": n, "mcap_total": total, "leaders": leaders})
    order = list(SECTOR)
    inds.sort(key=lambda x: (order.index(x["sector"]) if x["sector"] in order else 99, -x["mcap_total"]))
    kst = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9)))
    if a.backfill:
        hist = backfill(groups, a.backfill)
    else:
        lb = json.load(open(a.out, encoding="utf-8")) if os.path.exists(a.out) else {}
        hist = {i["name"]: i.get("h", []) for i in lb.get("industries", [])}
    for ind in inds:
        ind["h"] = hist.get(ind["name"], [])[-130:]
    out = {"updated": kst.strftime("%Y-%m-%d %H:%M"), "price_updated": kst.strftime("%Y-%m-%d %H:%M"), "source": "네이버 증권 업종 분류(WICS 기반)·종목 지표·연간 실적",
           "sectors": order, "industries": inds}
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print(f"industries={len(inds)} stocks={len(jobs)} -> {a.out}")


def _safe(fn, *args):
    try:
        return fn(*args)
    except Exception as e:  # noqa
        return {"err": str(e)[:120]}


if __name__ == "__main__":
    main()
