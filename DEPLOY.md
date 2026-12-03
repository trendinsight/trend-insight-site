# 배포 규칙 (DEPLOY.md)

## 원칙 — 배포는 커밋으로만

이 저장소는 Cloudflare Workers Builds에 연결되어 있다.
**main 브랜치에 푸시하면 자동으로 빌드·배포된다 (약 1분).**
그 외의 배포 경로는 전부 금지다.

| 하는 것 | 안 하는 것 |
|---|---|
| GitHub Contents/Git Data API로 파일 커밋 | 루트에서 `wrangler deploy` |
| 대시보드에서 버전 롤백 (사고 복구 시) | `wrangler deploy --name trend-insight-site` |
| 하위 사이트는 각자 폴더의 `wrangler.jsonc`로 | 임시 폴더에 파일 몇 개만 두고 배포 |

## 왜 위험한가

루트 `wrangler.jsonc` 의 `assets.directory` 는 `"."` 이다.
`wrangler deploy` 는 **실행 시점의 그 디렉터리에 실제로 있는 파일**만 애셋 번들로 올린다.
저장소 전체가 없는 곳에서 실행하면:

- 번들에 없는 페이지 → 전부 **빈 본문 404** (브라우저는 자체 오류 페이지를 띄움)
- `worker.js` 가 빠지면 → `/api/*`, KV 기반 `/data/*.json` 까지 전부 죽음
- 홈(`/`)만 엣지 캐시로 잠시 살아 있어 **겉보기엔 멀쩡해 보인다** → 발견이 늦어짐

## 사고 이력

**2026-07-31 ~ 08-01 (약 20시간)**

- 원인: 저장소 전체가 없는 디렉터리에서 `wrangler deploy` 1회 실행 →
  수동 버전 `d69c28a8` 이 프로덕션 트래픽 100% 를 가져감
- 증상: `gauge.html` 등 전 페이지, 모든 `/api/*`, `/data/market-gauge.json` 이 빈 404.
  홈만 캐시로 7월 중순 모습 표시. GitHub 빌드는 409건 전부 성공 상태였음
- 복구: 대시보드 > Workers > trend-insight-site > 배포 > 버전 기록에서
  직전 main 빌드(`b10a2683`) `···` > **롤백**

**2026-11-26 밤 ~ 11-27 새벽**

- 증상: 홈만 열리고 `gauge.html`·`login.html`·`site-nav.js`·`/api/*`·`/data/market-gauge.json` 전부 404
  (시장 온도계 앱 바로가기 `/gauge` 가 안 열려 발견). 마지막 main 커밋은 정상(산업 다면체 데이터 3개)
- 원인 추정: 저장소 전체가 없는 곳에서 수동 배포 1회 (같은 유형 재발)
- 복구: main 에 새 커밋 푸시 → Workers Builds 전체 재배포

**2026-12-03 저녁**

- 증상: 홈만 옛날 모습으로 열리고 `sw.js`·`site-nav.js`·`gauge.html`·`/data/*.json` 전부 404 (세 번째 같은 유형)
- 마지막 main 커밋은 정상(`c16deab` digest-index). 17:58 KST Wrangler 수동 배포(`92afa9dc`)가 main 빌드를 덮음
- **원인 확정**: PC 예약 작업 `kospi-kosdaq-golden-cross-screen`(주간 골든크로스) 7-5단계가 바탕화면 옛 폴더 `trend-insight-deploy`(파일 61개)에서 `npx wrangler deploy` 실행. 10/8부터 매주 반복, 11/26 사고도 동일
- 조치: 옛 폴더 `wrangler.toml` 제거(→ `.DISABLED-20261203`), 예약 작업 7-5를 GitHub 커밋 게시로 교체
- 복구: main 에 새 커밋 푸시(서비스워커 캐시 버전 올림 포함) → Workers Builds 전체 재배포

## 사고 시 복구 절차

1. Cloudflare 대시보드 > Compute(Workers) > `trend-insight-site` > **배포** 탭
2. **활성 배포**의 버전이 "수동으로 배포됨 / Wrangler" 이면 이 사고다
3. 버전 기록에서 가장 최근 `main` 빌드 버전의 `···` > **롤백** > 확인
4. 검증: `/`, `/gauge.html`, `/data/market-gauge.json`, `/api/risk/rules` 가 모두 200인지 확인

## 하위 사이트

`character-insight/`, `family-album/`, `cat-meow/` 는 각자 별도 Worker이며
자체 `wrangler.jsonc` 를 갖고 있다. 루트 `.assetsignore` 에 등록되어 있으니 건드리지 말 것.
이들도 배포는 마찬가지로 main 커밋으로만 한다.


## 보드 데이터 동적 레이어 (2026-10-02~)

보드형 페이지의 데이터(`data/{board}.json`)는 **재배포 없이** API로 갱신할 수 있다.

- 게시: `python tools/ti_board.py push thesis-board board.json --skill investment-thesis`
  (인증 = config.json의 `git_token`. 클라우드 세션처럼 GitHub가 막힌 곳에서도 동작)
- 조회: `GET /data/{board}.json` → KV 게시본이 있으면 그것(`x-board-source: kv`), 없으면 저장소 정적 파일
- 되돌리기: `ti_board.py rollback {board}` (직전 본) / `ti_board.py reset {board}` (저장소 정적 파일로)
- 목록·이력: `GET /api/board/` , D1 `ti-brain.board_log`
- **섞어 써도 안전**: KV 게시 뒤에 git 커밋으로 정적 파일이 바뀌면 정적 쪽이 더 최신으로 판정되어
  자동으로 정적을 서빙한다(KV 본은 `:prev`로 보관). 항상 "마지막에 올린 것"이 보인다.
- 페이지 HTML 자체를 바꿀 때는 여전히 git 커밋(위 원칙) 경로를 쓴다.

## 서버 자동 수집 (2026-10-02~)

- 평일 18:00~18:56 KST, 8분 간격 크론(`*/8 9 * * 1-5`)이 `collectStep`을 단계별로 실행한다
  (0단계: 대상 종목 확정 + DART 당일 공시 → 종목 10개씩 → 정기보고서 실적 → 결과 저장·ti-brain·텔레그램).
- 대상: 논거 보드 + ti-brain 관심(watch) + 회원 관심종목 + 보유 상위(운영자만 열람) + 매물대 보드, 최대 50종목.
- 출처: 네이버(일봉·밸류·컨센서스·수급), 야후(종가 교차검증), DART(공시·실적). 키움 REST는 IP 등록 제한으로
  서버에서 불가(로컬 스킬 전용). KIS는 D1 `app_config`에 `kis_app_key`·`kis_app_secret`을 넣으면 자동 사용.
- 결과: `collect.html`(로그인 필요), `/api/collect/latest|day/YYYYMMDD|status`.
- 수동: `POST /api/collect/run` (Bearer git_token) 한 단계 실행, `?reset=1` 처음부터, `?clear=1` 오늘 상태 삭제.

## 3단계 — 서버 계산·조회 API와 회원 기능 (2026-10-02~)

| API | 로그인 | 내용 | 캐시 |
|---|---|---|---|
| `GET /api/vp/{code}?lookback=750` | 불필요 | 매물대 서버 계산(볼륨 프로파일). volume-profile.html 계산 규격 블록을 그대로 이식(`VPCALC`) | KV 장중 15분 / 그 외 12시간 |
| `GET /api/stock/{code}[?fresh=1]` | 필요 | 종목 즉석 조회: 시세·이평·52주·밸류·컨센서스·수급 5일·매물대 판정·최근 30일 DART 공시·논거 보드·서버수집 여부·메모 수 | KV 장중 10분 / 그 외 6시간 |
| `GET/PUT/DELETE /api/user/sotp[/{code}]` | 필요 | SOTP 부품표 계정 저장(계정당 100종목, 200KB) — D1 `risk-manager.site_sotp` | — |
| `GET/POST /api/comments`, `DELETE /api/comments/{id}` | 필요 | 메모/댓글. target = `stock:005930` · `page:thesis-board` · `board:xxx`. 본인·운영자 삭제, 10분 15개 제한, 비운영자 글은 운영자 텔레그램 알림 — D1 `site_comments` | — |

- 공용 위젯 `ti-widgets.js`: 워커가 홈·로그인 화면을 뺀 모든 페이지 `<head>`에 자동 주입한다.
  페이지 하단 '이 페이지 메모', 매물대·SOTP 페이지에서는 종목이 바뀔 때마다 '종목 패널(즉석 조회 + 종목 메모)'.
  sotp.html·collect.html은 초기 실행에 필요해서 `<script src="/ti-widgets.js">`로 직접 넣었다(중복 로드 방지됨).
- 매물대 계산 규격을 바꿀 때는 volume-profile.html · scripts/volume_profile.py · worker.js의 `VPCALC` 세 곳을 함께 고친다.
- 호출 제한: 종목 즉석 조회 회원당 10분 40건(캐시 적중은 제외·운영자 무제한), 매물대 API IP당 10분 40건(캐시 적중 제외).
- 서버 자동 수집(2단계) 카드에도 매물대 판정이 함께 실린다.
