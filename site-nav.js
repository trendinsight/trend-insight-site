/* Trend Insight — 공용 플로팅 내비게이션
   worker.js가 홈(index)을 제외한 모든 HTML 페이지 <head>에 자동 주입한다.
   우하단 ☰ 버튼 → 그룹 아코디언 패널. 각 페이지 레이아웃은 건드리지 않는다. */
(function(){
  var path=location.pathname;

  /* ── 웹 도구 ↔ 스킬 이름 매핑 (단일 원본) ──────────────────
     페이지 파일명(확장자 제외) → 그 페이지를 만들고 갱신하는 스킬 이름.
     '웹 전용' = 스킬 없이 사이트 자체 기능으로 동작하는 도구.
     새 도구를 추가하면 여기 한 줄만 넣으면 홈 메뉴·칩·카드·플로팅 메뉴에 자동 표시된다. */
  var SKILL_MAP={'gauge':'market-thermometer','macro-gauge':'macro-thermometer','money-flow':'money-flow','crowd-gauge':'crowd-thermometer','basis-gauge':'futures-basis','cash-gauge':'cash-ratio-advisor','stock-gauge':'stock-thermometer','crypto-gauge':'crypto-thermometer','bb-gauge':'bollinger-thermometer','horizon-picks':'horizon-stock-picker','volume-radar':'volume-insight','sejong-data':'sejong-data','export-pulse':'export-pulse','dividend-growth':'dividend-compounder','ltcm-board':'ltcm-convergence','ltcm-guide':'ltcm-convergence','sa-conviction':'sa-conviction','style-rotation':'style-rotation','switch-gauge':'leverage-switcher','bear-gauge':'bear-market-trader','short-radar':'short-candidate-screener','track-record':'웹 전용','korekawa-board':'korekawa-method','fisher-board':'fisher-method','philip-fisher-board':'philip-fisher-method','philip-fisher':'philip-fisher-method','trend-rider-board':'trend-rider','volume-profile-board':'volume-profile','masters':'masters-council','thesis-board':'investment-thesis','sotp-board':'sotp-valuation','decision-board':'team-leader','kongming-board':'kongming','trading-desk':'trading-desk','stock-hub':'웹 전용','timing-lens':'horizon-timing','fair-value':'fair-value-band','adjusted-value':'adjusted-fair-value','sotp':'sotp-valuation','korekawa':'korekawa-method','fisher':'fisher-method','pyramid-calc':'pyramid-calculator','pyramid-calculator':'pyramid-calculator','stock-graph':'stock-graph','volume-profile':'volume-profile','supply':'supply-demand-analyzer','sector-flow':'sector-flow','weekly-flow':'weekly-flow-radar','new-high':'new-high-radar','semicon-cycle':'semicon-cycle-map','research-digest':'research-digest','report-summary':'broker-report-digest','crypto-report':'crypto-analysis','proverb':'daily-proverb','skill-map':'skill-navigator','signal':'signal-analyzer','ichimoku':'ichimoku-analyzer','my-stocks':'웹 전용','industry-board':'industry-indicator','macro-analysis':'macro-analysis','canslim':'canslim-screener','screener':'korean-stock-screener','rsi-adr':'rsi-adr','forensic':'forensic-checklist','annual-report':'annual-report-digest','correlation':'correlation-risk','entry':'entry-timer','risk':'risk-manager','stoploss':'stop-loss-screener','journal':'trade-journal','cockpit':'stock-analysis','trend-masters':'trend-masters','vault-audit':'vault-auditor','skill-run':'all-skills-runner','receipt-upload':'receipt-ledger','ai':'웹 전용','bb-stock':'bb-stock-strategy','collect':'웹 전용','stock-flow':'stock-flow','sector-rotation':'kospi-sector-rotation','kosdaq-sector-rotation':'kospi-sector-rotation','turnaround':'turnaround-screener','memory-price':'memory-price-tracker','flow-hub':'supply-demand-analyzer · stock-flow','sector-hub':'kospi-sector-rotation · sector-flow','timing-hub':'horizon-timing','value-hub':'fair-value-band','masters-hub':'masters-council','sotp-hub':'sotp-valuation','vp-hub':'volume-profile','picks-hub':'horizon-stock-picker · weekly-top-picks','weekly-top-picks':'weekly-top-picks','ai-biz':'ai-biz-map','market-polyhedron':'industry-polyhedron','weekly-trend-trading':'weekly-trend-trading','industry-leaders':'웹 전용','etf-trend':'etf-trend'};
  window.TI_SKILL_MAP=SKILL_MAP;
  function skillOf(href){
    if(!href)return null;
    var m=String(href).split('#')[0].split('?')[0].replace(/^https?:\/\/[^\/]+/,'').replace(/^\/+/,'');
    if(!m||m.indexOf('/')>=0)return null;
    m=m.replace(/\.html$/,'');
    return SKILL_MAP.hasOwnProperty(m)?SKILL_MAP[m]:null;
  }
  window.TI_skillOf=skillOf;
  function skTag(name){
    var s=document.createElement('span');
    s.className='ti-skill';
    s.textContent='('+name+')';
    s.title=name==='웹 전용'?'스킬 없이 사이트 자체로 동작':'이 페이지를 만드는 스킬: '+name;
    return s;
  }
  (function(){
    var st=document.createElement('style');
    st.textContent='.ti-skill{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.72em;font-weight:500;color:#8a96a8;margin-left:5px;letter-spacing:0;white-space:nowrap;}'+
      '#sn-body .sn-links a .ti-skill{display:inline-block;}';
    (document.head||document.documentElement).appendChild(st);
  })();

  /* 홈(index)에서는 플로팅 메뉴 대신 기존 메뉴·칩·카드에 스킬 이름만 붙인다 */
  if(path==='/'||path==='/index.html'){
    var tagHome=function(){
      if(document.documentElement.getAttribute('data-ti-skill-tagged'))return;
      document.documentElement.setAttribute('data-ti-skill-tagged','1');
      // 1) 상단 드롭다운 메뉴
      document.querySelectorAll('#nav-menu .nav-dropdown a[href]').forEach(function(a){
        var k=skillOf(a.getAttribute('href'));if(k&&!a.querySelector('.ti-skill'))a.appendChild(skTag(k));
      });
      // 2) 종목 검색 칩 버튼
      document.querySelectorAll('button[data-href]').forEach(function(b){
        var k=skillOf(b.getAttribute('data-href'));if(k&&!b.querySelector('.ti-skill'))b.appendChild(skTag(k));
      });
      // 3) 온도계 대시 카드 제목
      document.querySelectorAll('a.dash-card[href]').forEach(function(c){
        var k=skillOf(c.getAttribute('href')),sub=c.querySelector('.sub')||c.querySelector('.t');
        if(k&&sub&&!c.querySelector('.ti-skill')){var sp=skTag(k);sp.style.display='block';sp.style.marginLeft='0';sp.style.marginBottom='2px';sub.insertBefore(sp,sub.firstChild);}
      });
      // 4) 전략 신호 카드
      document.querySelectorAll('a.sig-card[href]').forEach(function(c){
        var k=skillOf(c.getAttribute('href')),n=c.querySelector('.n');
        if(k&&n&&!n.querySelector('.ti-skill'))n.appendChild(skTag(k));
      });
    };
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',tagHome);else tagHome();
    return;
  }
  if(document.getElementById('sn-fab'))return;

  /* 2026-11-26 스킬 정리 — 겹치는 페이지는 합본(허브) 하나로. 원본 주소는 그대로 살아 있다 (tools/build_hubs.py) */
  var GROUPS=[
    ['온도계',[
      ['시장 온도계','/gauge.html'],['거시 온도계','/macro-gauge.html'],['돈의 흐름','/money-flow.html'],
      ['군중심리 온도계','/crowd-gauge.html'],['선물 온도계','/basis-gauge.html'],['예수금 온도계','/cash-gauge.html'],
      ['코인 온도계','/crypto-gauge.html'],['볼린저밴드 온도계','/bb-gauge.html']]],
    ['스크리닝·레이더',[
      ['종목선정 (기간별·주간 Top5)','/picks-hub.html'],['거래량 레이더','/volume-radar.html'],
      ['수출 펄스','/export-pulse.html'],
      ['산업별 1·2등 대표주','/industry-leaders.html'],['배당성장','/dividend-growth.html'],['LTCM 수렴','/ltcm-board.html'],
      ['SA 컨빅션','/sa-conviction.html'],['스타일 로테이션','/style-rotation.html'],
      ['레버리지 스위치','/switch-gauge.html'],['하락장 레이더','/bear-gauge.html'],
      ['숏 후보 레이더','/short-radar.html']]],
    ['전략 보드',[
      ['트랙레코드','/track-record.html'],['거장 자문단 (고레가와·켄 피셔·필립 피셔)','/masters-hub.html'],['매도 판정','/stoploss.html'],
      ['논거 보드','/thesis-board.html'],['서버 수집','/collect.html'],['결재 보드','/decision-board.html'],['공명 책략','/kongming-board.html'],
      ['트레이딩 데스크','/trading-desk.html']]],
    ['웹앱 도구',[
      ['내 종목','/my-stocks.html'],['종목 360°','/stock-hub.html'],['타이밍 렌즈 (추세·온도·볼린저)','/timing-hub.html'],
      ['산업 다면체 지도','/market-polyhedron.html'],
      ['적정주가','/value-hub.html'],['SOTP','/sotp-hub.html'],['시그널','/signal.html'],
      ['일목균형표','/ichimoku.html'],['피라미드 계산기','/pyramid-calc.html'],['ETF 7종 추세 전략','/etf-trend.html'],
      ['종목 그래프','/stock-graph.html'],['매물대','/vp-hub.html'],['종목 수급','/flow-hub.html'],
      ['업종 수급 (코스피·코스닥)','/sector-hub.html'],['주간 수급 레이더','/weekly-flow.html'],['52주 신고가 레이더','/new-high.html'],['턴어라운드 스크리너','/turnaround.html'],['반도체 사이클 고점 지도','/semicon-cycle.html'],['메모리 가격 추이','/memory-price.html'],['AI 활용 기업 지도','/ai-biz.html'],['세종기업데이터 (원장)','/sejong-data.html']]],
    ['리포트',[
      ['최신 글 (검색)','/#insights'],['리포트 요약 (데일리)','/research-digest.html'],
      ['사업보고서 요약','/annual-report.html'],['전체 스킬 3부 실행','/skill-run.html'],['크립토 리포트','/crypto-report.html'],
      ['오늘의 격언','/proverb.html']]],
    ['소개',[
      ['회사소개','/about.html'],['이용약관·정책','/terms.html'],['문의하기','/#contact'],['로그아웃','/api/auth/logout']]]
  ];


  var css=
    '#sn-fab{position:fixed;right:18px;bottom:18px;z-index:99990;width:48px;height:48px;border-radius:50%;'+
      'background:#0b1f3f;color:#fff;border:none;cursor:pointer;font-size:19px;line-height:1;'+
      'box-shadow:0 6px 20px rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center;}'+
    '#sn-fab:hover{background:#1a3a6b;}'+
    '#sn-rl{position:fixed;right:22px;bottom:76px;z-index:99990;width:40px;height:40px;border-radius:50%;'+
      'background:#fff;color:#0b1f3f;border:1px solid #d5dce8;cursor:pointer;font-size:19px;font-weight:700;line-height:1;'+
      'box-shadow:0 4px 14px rgba(0,0,0,.2);display:flex;align-items:center;justify-content:center;}'+
    '#sn-rl:hover{background:#eef3fb;}'+
    '#sn-rl.spin{animation:sn-spin .6s linear infinite;}@keyframes sn-spin{to{transform:rotate(360deg);}}'+
    '#sn-ov{position:fixed;inset:0;background:rgba(8,16,32,.55);z-index:99991;display:none;}'+
    '#sn-panel{position:fixed;top:0;right:0;bottom:0;width:min(320px,88vw);background:#fff;z-index:99992;'+
      'display:none;flex-direction:column;box-shadow:-12px 0 40px rgba(0,0,0,.25);'+
      "font-family:'Pretendard',-apple-system,BlinkMacSystemFont,'Segoe UI','Malgun Gothic',sans-serif;}"+
    '#sn-panel.on,#sn-ov.on{display:flex;}'+
    '#sn-head{display:flex;align-items:center;justify-content:space-between;padding:16px 18px;border-bottom:1px solid #e4e9f1;}'+
    '#sn-head a{font-weight:800;color:#0b1f3f;text-decoration:none;font-size:1rem;}'+
    '#sn-head a .r{color:#b22f2f;}#sn-head a .b{color:#4a7ebd;}'+
    '#sn-close{background:none;border:none;font-size:20px;cursor:pointer;color:#5b6779;padding:4px 8px;}'+
    '#sn-body{overflow-y:auto;padding:10px 12px 24px;flex:1;}'+
    '#sn-body .sn-home{display:block;padding:11px 12px;border-radius:9px;font-weight:700;color:#2e6ff2;text-decoration:none;font-size:.92rem;}'+
    '#sn-body .sn-home:hover{background:#f5f7fb;}'+
    '#sn-body details{border-bottom:1px solid #eef1f6;}'+
    '#sn-body summary{list-style:none;cursor:pointer;padding:12px;font-weight:700;color:#13294b;font-size:.92rem;'+
      'display:flex;align-items:center;justify-content:space-between;border-radius:9px;}'+
    '#sn-body summary:hover{background:#f5f7fb;}'+
    '#sn-body summary::-webkit-details-marker{display:none;}'+
    '#sn-body summary:after{content:"▾";font-size:.7rem;color:#9aa6b6;transition:transform .15s;}'+
    '#sn-body details[open] summary:after{transform:rotate(180deg);}'+
    '#sn-body .sn-links{padding:2px 0 10px 10px;}'+
    '#sn-body .sn-links a{display:block;padding:9px 12px;border-radius:8px;color:#3c4757;text-decoration:none;font-size:.88rem;font-weight:600;}'+
    '#sn-body .sn-links a:hover{background:#f5f7fb;color:#2e6ff2;}';
  var st=document.createElement('style');st.textContent=css;document.head.appendChild(st);

  function el(tag,attrs,html){
    var e=document.createElement(tag);
    for(var k in attrs)e.setAttribute(k,attrs[k]);
    if(html!=null)e.innerHTML=html;
    return e;
  }

  var fab=el('button',{id:'sn-fab',type:'button','aria-label':'전체 메뉴'},'☰');
  var ov=el('div',{id:'sn-ov'});
  var panel=el('div',{id:'sn-panel'});
  var head=el('div',{id:'sn-head'},
    '<a href="/"><span class="r">Trend</span> <span class="b">Insight</span></a>'+
    '<button id="sn-close" type="button" aria-label="닫기">✕</button>');
  var body=el('div',{id:'sn-body'});
  body.appendChild(el('a',{class:'sn-home',href:'/'},'🏠 홈 · 오늘의 계기판'));
  body.appendChild(el('a',{class:'sn-home',href:'/weekly-trend-trading.html',style:'color:#c93a3a'},'0→1 Weekly Trend Trading'));
  body.appendChild(el('a',{class:'sn-home',href:'/skill-map.html'},'🧭 스킬 맵'));
  // Trend Insight AI — 운영자 본인에게만 노출 (다른 회원 메뉴에는 나타나지 않는다)
  try{
    fetch('/api/chat/status').then(function(r){return r.json();}).then(function(s){
      if(s&&s.owner){
        var a=el('a',{class:'sn-home',href:'/ai.html'},'🤖 Trend Insight AI');
        body.insertBefore(a, body.children[2]||null);
      }
    }).catch(function(){});
  }catch(e){}
  GROUPS.forEach(function(g){
    var d=document.createElement('details');
    d.appendChild(el('summary',{},g[0]));
    var box=el('div',{class:'sn-links'});
    g[1].forEach(function(l){var a=el('a',{href:l[1]},l[0]);var k=skillOf(l[1]);if(k)a.appendChild(skTag(k));box.appendChild(a);});
    d.appendChild(box);
    body.appendChild(d);
  });
  panel.appendChild(head);panel.appendChild(body);

  function open(){ov.classList.add('on');panel.classList.add('on');}
  function close(){ov.classList.remove('on');panel.classList.remove('on');}
  fab.addEventListener('click',open);
  ov.addEventListener('click',close);
  head.querySelector('#sn-close').addEventListener('click',close);
  document.addEventListener('keydown',function(e){if(e.key==='Escape')close();});

  var rl=document.createElement('button');rl.type='button';rl.id='sn-rl';rl.title='새로 고침 (F5)';rl.setAttribute('aria-label','새로 고침');rl.textContent='↻';
  rl.addEventListener('click',function(){rl.classList.add('spin');location.reload();});
  /* 합본(허브) 페이지의 탭 안(iframe)에서는 플로팅 메뉴를 겹쳐 그리지 않는다 — 바깥 허브가 메뉴를 가진다 */
  var framed=false;try{framed=window.top!==window.self;}catch(e){framed=true;}
  function mount(){
    if(framed)return;
    document.body.appendChild(rl);
    document.body.appendChild(fab);
    document.body.appendChild(ov);
    document.body.appendChild(panel);
  }
  if(document.body)mount();
  else document.addEventListener('DOMContentLoaded',mount);

  /* ── 데이터 갱신일 배지 (좌하단) ─────────────────────────
     페이지별 데이터 JSON에서 최신 날짜를 뽑아 "마지막 갱신 N일 전"을 표시.
     3일 이내 파랑 · 4~7일 주황 · 8일+ 빨강. 클릭 시 닫힘. */
  var DATA_MAP={
    '/gauge.html':'market-gauge.json','/macro-gauge.html':'macro-gauge.json',
    '/crowd-gauge.html':'crowd-gauge.json','/cash-gauge.html':'cash-gauge.json',
    '/crypto-gauge.html':'crypto-gauge.json','/bear-gauge.html':'bear-gauge.json',
    '/switch-gauge.html':'switch-gauge.json','/style-rotation.html':'style-rotation.json',
    '/korekawa-board.html':'korekawa-board.json','/fisher-board.html':'fisher-board.json',
    '/philip-fisher-board.html':'philip-fisher-board.json','/trend-rider-board.html':'trend-rider-board.json',
    '/thesis-board.html':'thesis-board.json','/decision-board.html':'decision-board.json',
    '/kongming-board.html':'kongming-board.json','/horizon-picks.html':'horizon-picks.json',
    '/short-radar.html':'short-radar.json','/volume-radar.html':'volume-radar.json',
    '/sejong-data.html':'sejong-data.json','/export-pulse.html':'export-pulse.json',
    '/dividend-growth.html':'dividend-growth.json','/ltcm-board.html':'ltcm-board.json',
    '/industry-board.html':'industry-board.json','/research-digest.html':'research-digest.json',
    '/report-summary.html':'report-summaries.json','/proverb.html':'proverb-history.json',
    '/adjusted-value.html':'adjusted-value.json','/stock-graph.html':'stock-graph.json',
    '/supply.html':'supply-gauge.json','/macro-analysis.html':'macro-analysis.json',
    '/canslim.html':'canslim.json','/screener.html':'screener.json',
    '/rsi-adr.html':'rsi-adr.json','/forensic.html':'forensic.json','/annual-report.html':'annual-report.json',
    '/correlation.html':'correlation.json','/vault-audit.html':'vault-audit.json',
    '/crypto-report.html':'crypto-report.json','/semicon-cycle.html':'semicon-cycle-prices.json','/weekly-top-picks.html':'weekly-top-picks.json','/weekly-trend-trading.html':'weekly-trend-trading.json','/etf-trend.html':'etf-trend.json'
  };
  var _p=path.replace(/\/+$/,'');
  if(!/\.html$/.test(_p))_p+='.html';
  var df=DATA_MAP[_p];
  if(df){
    fetch('/data/'+df).then(function(r){if(!r.ok)throw 0;return r.text();}).then(function(txt){
      var today=new Date();today.setHours(0,0,0,0);
      var best=null,m,re=/20\d{2}([-.\/]?)(0[1-9]|1[0-2])\1(0[1-9]|[12]\d|3[01])/g;
      while((m=re.exec(txt))){
        var iso=m[0].replace(/[.\/]/g,'-');
        if(iso.length===8)iso=iso.slice(0,4)+'-'+iso.slice(4,6)+'-'+iso.slice(6,8);
        var d=new Date(iso+'T00:00:00');
        if(isNaN(d)||d>today||d.getFullYear()<2020)continue;
        if(!best||d>best)best=d;
      }
      if(!best)return;
      var days=Math.round((today-best)/864e5);
      var col=days<=3?'#2e6ff2':days<=7?'#e8830c':'#e5484d';
      var label='\uB9C8\uC9C0\uB9C9 \uAC31\uC2E0 '+(best.getMonth()+1)+'.'+best.getDate()+' \u00B7 '+(days===0?'\uC624\uB298':days+'\uC77C \uC804');
      var b=document.createElement('div');
      b.id='sn-fresh';
      b.style.cssText='position:fixed;left:14px;bottom:14px;z-index:99989;background:rgba(255,255,255,.96);border:1.5px solid '+col+';color:'+col+';font-weight:700;font-size:12px;padding:6px 12px;border-radius:999px;box-shadow:0 4px 14px rgba(0,0,0,.18);cursor:pointer;font-family:Pretendard,-apple-system,BlinkMacSystemFont,sans-serif;';
      b.textContent='\uD83D\uDCC5 '+label;
      b.title='\uD074\uB9AD\uD558\uBA74 \uB2EB\uD799\uB2C8\uB2E4';
      b.addEventListener('click',function(){b.remove();});
      if(document.body)document.body.appendChild(b);
      else document.addEventListener('DOMContentLoaded',function(){document.body.appendChild(b);});
    }).catch(function(){});
  }
})();
