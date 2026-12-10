#!/usr/bin/env python3
"""산업별 1·2등 대표주 수집기 (Trend Insight industry-leaders.html 용)

네이버 증권 업종(79개) → 업종별 시가총액 1·2위(우선주·스팩 제외)
→ 종목별 시세·밸류(PER/PBR/EPS/BPS/배당)·연간 실적(3년 실적 + 올해 컨센서스) 수집
→ data/industry-leaders.json 저장.

사용:  python tools/industry_leaders_collect.py [--out data/industry-leaders.json]
"""
import argparse, json, re, time, datetime, concurrent.futures as cf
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="data/industry-leaders.json")
    a = ap.parse_args()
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
    out = {"updated": kst.strftime("%Y-%m-%d %H:%M"), "source": "네이버 증권 업종 분류(WICS 기반)·종목 지표·연간 실적",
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
