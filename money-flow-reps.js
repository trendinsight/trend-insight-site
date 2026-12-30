/* 돈의 흐름 지도 — ② 업종 행방 표의 업종명 아래에 대표 종목(시가총액 상위 2~3개)을 붙인다.
   목록: /data/sector-reps.json. 페이지(money-flow.html)가 새로 게시돼도 서버가 이 파일을 주입하므로 유지된다. */
(function(){
  var box=document.getElementById('equity');if(!box)return;
  var st=document.createElement('style');
  st.textContent='.sec-reps{display:block;margin-top:2px;font-size:14px;font-weight:500;line-height:1.5;color:#5b6779;white-space:normal;min-width:190px;max-width:330px;word-break:keep-all}'
    +'.sec-reps a{color:inherit;text-decoration:none;white-space:nowrap}.sec-reps a:hover{color:#2e6ff2;text-decoration:underline}'
    +'.sec-reps-note{font-size:14px;color:#5b6779;margin:8px 0 0}';
  document.head.appendChild(st);
  var norm=function(s){return String(s||'').replace(/[\s\/·,]/g,'');};
  function add(R){
    var on=box.querySelector('.eq-tg [data-m].on'),mk=on&&R.markets[on.getAttribute('data-m')];if(!mk)return;
    [].forEach.call(box.querySelectorAll('table'),function(t){
      var th=t.querySelector('thead th');if(!th||th.textContent.trim()!=='업종'||t.getAttribute('data-reps'))return;
      t.setAttribute('data-reps','1');
      [].forEach.call(t.querySelectorAll('tbody tr'),function(tr){
        var td=tr.cells[0],b=td&&td.querySelector('b'),L=b&&mk[norm(b.textContent)];if(!L||!L.length)return;
        var s=document.createElement('span');s.className='sec-reps';
        L.forEach(function(x,i){
          if(i)s.appendChild(document.createTextNode(' · '));
          var a=document.createElement('a');a.href='/stock-hub.html?code='+encodeURIComponent(x.c)+'&name='+encodeURIComponent(x.n);
          a.textContent=x.n;a.title=x.n+' 종목 360° 보기';s.appendChild(a);
        });
        td.appendChild(s);
      });
      var p=document.createElement('p');p.className='sec-reps-note';
      p.textContent='업종 아래 종목은 시가총액 상위 대표 종목입니다('+R.asof+' 기준). 해당 업종의 수급을 주도했다는 뜻은 아닙니다.';
      (t.parentNode||box).insertAdjacentElement('afterend',p);
    });
  }
  fetch('/data/sector-reps.json').then(function(r){if(!r.ok)throw 0;return r.json();}).then(function(R){
    add(R);new MutationObserver(function(){add(R);}).observe(box,{childList:true});
  }).catch(function(){});
})();
