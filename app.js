'use strict';
/*
 * STOCK 웹 대시보드 (조회 전용)
 * - config.json 에 적힌 GitHub 저장소의 data 브랜치에서 암호화된 snapshot.json 을 받습니다.
 * - 비밀번호 -> PBKDF2-SHA256 -> AES-256-GCM 키 (Web Crypto). 비밀번호는 어디에도 보내지 않습니다.
 * - 화면에 넣는 모든 글자는 textContent 로만 넣습니다.
 */
(() => {
  const FORMAT = 'stock-web-v1';
  const POLL_MS = 120000;
  const REMEMBER_DAYS = 30;
  const SVG = 'http://www.w3.org/2000/svg';
  const enc = new TextEncoder();

  const S = {
    cfg: null, key: null, salt: null, iv: null, data: null, lastFetch: 0,
    tab: 'home', perfMarket: 'KR', paperPick: '', paperView: 'forward',     // [12-29] 가상투자: 'forward' 실계좌와 비교 · 'accounts' 계좌 자세히
    logDate: null, logFilter: 'all', logQuery: '', tradeQuery: '',
    tradeLimit: 60, busy: false, width: 0,
    pick: null,          // 'KR:005930' - 고른 종목
    sub: 'chart',        // 차트 아래 탭: chart | rule | trade | data
    assetMode: 'bot', usAssetMode: 'bot',     // [11-03] 미국 '봇 vs S&P500'
    zoom: {},                                 // [01-02] 그래프마다 보이는 구간(확대·축소)
    perfScope: 'now',    // [11-03] 성과 탭: 'now' 지금 규칙만 · 'all' 전체
    mapScope: 'all', mapColor: 'day', mapGroup: 'sector',   // [10-16] 홈 히트맵: 범위·색·묶음
    mapOwner: 'bot',     // [12-26] 히트맵 대상: 'bot' 봇이 산 종목 · 'all' 직접 산 종목까지
    candle: 65,          // [12-23] 종목 차트에서 볼 봉 수(22 · 65 · 0 = 전체)
    shut: new Set(),     // [12-23] 기본으로 펼친 칸(넓은 화면 히트맵)을 직접 접은 것
    open: new Set(),     // [12-17 W2] 펼쳐 둔 접는 칸(시트|이름). 2분마다 다시 그려도 그대로 둡니다.
  };

  // ------------------------------------------------------------------ DOM 도우미
  const $ = (sel, root = document) => root.querySelector(sel);
  // 자식 붙이기. null·undefined·false 는 '없음' 이므로 건너뜁니다.
  //
  // DOM 의 append() 는 null 을 **문자열 "null" 로 바꿔서** 넣습니다.
  // '조건이 맞을 때만 칩을 붙인다' 같은 코드(`cond ? chip(..) : null`)가
  // 아주 흔한데, 그 null 이 그대로 append 되면 화면에 '대한항공null' 이
  // 찍힙니다. 실제로 순위표와 매도규칙 탭에서 그렇게 나왔습니다.
  // 붙이는 곳은 전부 이 함수를 거치게 해서 한 군데서 막습니다.
  function put(node, ...children) {
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'style') node.style.cssText = v;          // CSP: style 속성 대신 CSSOM
      else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    return put(node, ...children);
  }
  function svg(tag, attrs = {}, text) {
    const node = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined) continue;
      if (k === 'style') node.style.cssText = v; else node.setAttribute(k, v);
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  // ------------------------------------------------------------------ 숫자 표시
  // [10-07] 숫자 표기 하나로 통일 (PC·텔레그램의 numfmt.py 와 같은 규칙).
  //   - 양수에 '+' 를 붙이지 않습니다. 방향은 색으로 보입니다(빨강 상승 · 파랑 하락, cls()).
  //   - 음수는 '−'(U+2212) 로 씁니다. 반올림해서 0 이 되면 부호를 붙이지 않습니다.
  //   - 차이는 'N%p 높음/낮음 (봇 기준)' 처럼 기준을 적습니다(gapText).
  // 화면에 나가는 숫자는 모두 아래 fmt* 를 거칩니다. 값이 없으면 '—'.
  const MINUS = '\u2212';            // '−' (U+2212). 일반 하이픈 '-' 과 헷갈리지 않게 코드로 적습니다.
  const NONE = '—';
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const cls = (v) => (isNum(v) ? (v > 0 ? 'up' : v < 0 ? 'down' : '') : '');
  const neg = (v, text) => (v < 0 && /[1-9]/.test(text) ? MINUS : '');
  function fmtNum(v, d = 0, min = d) {
    if (!isNum(v)) return NONE;
    const text = Math.abs(v).toLocaleString('ko-KR', { minimumFractionDigits: min, maximumFractionDigits: d });
    return neg(v, text) + text;
  }
  const fmtWon = (v) => (isNum(v) ? `${fmtNum(v, 0)}원` : NONE);
  const fmtPct = (v, d = 2) => (isNum(v) ? `${fmtNum(v, d)}%` : NONE);
  const fmtPp = (v, d = 1) => (isNum(v) ? `${fmtNum(v, d)}%p` : NONE);
  function fmtUsd(v, d = 2) {
    if (!isNum(v)) return NONE;
    const text = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
    return `${neg(v, text)}$${text}`;
  }
  const fmtMoney = (v, currency) => (currency === 'USD' ? fmtUsd(v) : fmtWon(v));
  const fmtPrice = (v, market) => (market === 'US' ? fmtUsd(v) : fmtNum(v, 0));
  const fmtQty = (v) => fmtNum(v, 6, 0);                       // 1 · 0.0612 · 0.3311 (소수 끝 0 없음)
  const fmtTimes = (v, d = 1) => (isNum(v) ? `${fmtNum(v, d)}배` : NONE);
  // 차이: gapText(-10.3) -> '10.3%p 낮음 (봇 기준)'. 같으면 '같음'.
  function gapText(diff, base = '봇 기준', d = 1) {
    if (!isNum(diff)) return NONE;
    const same = Math.abs(diff) < 0.5 * Math.pow(10, -d);
    const head = same ? '같음' : `${fmtNum(Math.abs(diff), d)}%p ${diff > 0 ? '높음' : '낮음'}`;
    return base ? `${head} (${base})` : head;
  }
  // 저장 사유의 단항 숫자 부호만 표시용으로 정리합니다. 날짜·12-1·전략 결합 '+'는 보존합니다.
  // [12-28 사용자 요청] 쉬운 말: PC 프로그램이 보낸 글(매매 이유·규칙·점검 결과)을 화면에서만 바꿔 적습니다.
  //   장부·기록에 남는 원래 글은 그대로입니다(검색·집계는 원래 글로). 위에서부터 차례로 바꾸므로 긴 말이 먼저.
  const UPTREND = (n) => (String(n) === '12' ? '1년 상승률' : `${n}개월 상승률`);       // 12-1 · 9-1 · 6-1 = 최근 1달을 뺀 상승률
  const WORDS = [
    [/순위 ([\d,]+)위 · 상위 ([\d,]+)위\(([\d.]+)%\) 밖/g, '순위 $1위($2위 밖)'],
    [/월 교체 · 순위 ([\d,]+)위\(자격 (?:있는 )?상위 (\d+) 밖\)/g, '순위 $1위 · 매달 교체 대상'],
    [/국내 채점 목록에서 빠짐/g, '국내 순위 대상에서 빠짐'],
    [/([\d,]+)일선 이탈/g, '$1일선 아래로 내려감'],
    [/고점 (\$?[\d,.]+원?)\s*대비 [-−]([\d.]+)%\s*(?:<=|≤) [-−]([\d.]+)%/g, '최고가 $1보다 $2% 내림(기준 $3%)'],
    [/혼합1 자격 상위 · /g, ''],
    [/(\d+)-1개월 \+?([-−]?[\d.]+%)/g, (_, n, v) => `${UPTREND(n)} ${v}`],
    [/17점 (\d+)점/g, '차트 점수 $1/17'],
    [/\(변동성 맞춤 ×([\d.]+)\)/g, (_, v) => (Number(v) > 1 ? `(덜 흔들려 ${v}배)` : Number(v) < 1 ? `(많이 흔들려 ${v}배)` : '')],
    [/1주가 종목당보다 비싸 1주/g, '1주 값이 더 비싸 1주만 삼'],
    [/종목당 (\$?[\d,.]+원?)/g, '한 종목 몫 $1'],
    [/예수금 부족\(([\d,]+)원 < 시장가 증거금 1주 ([\d,]+)원\)/g, '돈이 모자람(가진 돈 $1원 · 1주에 $2원 필요)'],
    [/혼합1 매수 [\d,]+종목 · 살 금액 약 /g, '주식 살 돈 마련 · 필요 '],
    [/쉬는 봇 현금/g, '쉬는 현금'],
    [/(\d+)일 안 하루 급변 ([\d.]+)%(?: > [\d.]+%)?/g, '$1일 안에 하루 $2% 급등락'],
    [/토스 소수점\(금액\) 매수 안 됨/g, '토스에서 소수점 매수 안 됨'],
    [/52주 고점 [-−]([\d.]+)% 밖/g, '1년 최고가보다 $1% 넘게 낮음'],
    [/12-1 ([\d.]+)% 미만/g, '1년 상승률 $1% 아래'],
    [/A·B 해당/g, '외국인·기관이 이미 많이 거래'],
    [/새로 안 삼/g, '지금은 안 삼'],
    [/이번 주는 시장 필터로 지금은 안 삼/g, '코스피가 약해 이번 주는 안 삼'],
    [/시장 필터로/g, '코스피가 약해'],
    [/주간 점검 때 매도 대상/g, '매주 점검 때 팔 종목'],
    [/월 첫 점검 때 교체 대상/g, '매달 첫 점검 때 바꿀 종목'],
    [/자격 상위 (\d+) 밖/g, '살 수 있는 종목 중 $1위 밖'],
    [/ · 규칙 B/g, ''], [/혼합1 /g, ''],
    [/전날 VIX/g, '전날 공포지수(VIX)'],
    [/ · FIFO/g, ''],
    [/늘음/g, '증가'], [/줄음/g, '감소'], [/채점/g, '순위 계산'],
  ];
  const easy = (value) => WORDS.reduce((t, [from, to]) => t.replace(from, to), tradeReasonText(value));
  // [12-28 사용자 요청] 로그의 미국 주문·체결 줄: 무엇을 샀는지·팔았는지가 먼저 보이게(예전 형식의 줄도 화면에서만 바꿔 적음).
  //   'SELL SGOV [파킹매도] CRL 매수 자금 …' 은 CRL 을 산 것이 아니라, 살 돈을 만들려고 SGOV 를 조금 판 것.
  function logText(value) {
    const t = String(value || '');
    let m = /^(\s*)\[미국 주문\] (BUY|SELL) (\S+) \[([^\]]*)\] (.*?)(?: · 체결 확인 대기)?$/.exec(t);
    if (m) {
      const [, gap, side, sym, tag, why] = m, buy = side === 'BUY';
      if (/^파킹/.test(tag)) {
        const need = /^(\S+) (?:전환 정리 )?매수 자금.*?(\$[\d.,]+)?$/.exec(why), idle = /^쉬는 달러 (\$[\d.,]+)/.exec(why);
        return buy ? `${gap}[미국 주문] 쉬는 달러 ${idle ? idle[1] + ' ' : ''}넣기 · ${sym}(단기 국채 ETF) 사기`
          : `${gap}[미국 주문] 쉬는 달러 꺼내기 · ${sym}(단기 국채 ETF) 팔기 · ${need ? `${need[1]} 살 돈 마련(아직 ${need[1]} 산 것 아님)${need[2] ? ` · 모자란 ${need[2]}` : ''}` : easy(why)}`;
      }
      const usd = /종목당 (\$[\d.,]+)/.exec(why);
      const text = easy(why.replace(/ · 종목당 \$[\d.,]+/, '')).replace('오늘 자격 상위', '오늘 살 만한 종목');
      return `${gap}[미국 주문] ${sym} ${buy ? '사기' : '팔기'}${usd ? ' ' + usd[1] : ''} · ${tagText(tag)}${text ? ' · ' + text : ''}`;
    }
    m = /^(\s*)\[미국 체결\] (BUY|SELL) (\S+) (\S+)주 · (\S+)(?: · (.*))?$/.exec(t);
    if (m) {
      const [, gap, side, sym, qty, state, tag] = m, buy = side === 'BUY', extra = state === 'FILLED' ? '' : ` · ${state}`;
      if (!Number(qty)) return `${gap}[미국 체결] ${sym} ${buy ? '못 삼' : '못 팖'} · 체결 없음(${state})`;
      return /^파킹/.test(tag || '') ? `${gap}[미국 체결] 쉬는 달러 ${buy ? '넣음' : '꺼냄'} · ${sym} ${qty}주 ${buy ? '샀음' : '팔았음'}${extra}`
        : `${gap}[미국 체결] ${sym} ${buy ? '샀음' : '팔았음'} · ${qty}주${tag ? ' · ' + tagText(tag) : ''}${extra}`;
    }
    return t;
  }
  // 사고판 이유의 짧은 이름(장부 태그 → 화면). 없는 것은 그대로.
  const TAGS = { 혼합1매수: '순위 매수', 혼합1매도: '순위·평균선 매도', 혼합1손절: '최고가 대비 손절', 지금규칙매수: '순위 매수', 지금규칙매도: '순위·평균선 매도', 지금규칙손절: '최고가 대비 손절',
    파킹매수: '쉬는 돈 넣기', 파킹매도: '쉬는 돈 빼기', VIX계단매수: '공포지수 비중 늘림', VIX계단매도: '공포지수 비중 줄임', B정리매수: '비중 맞춤 매수', B정리매도: '비중 맞춤 매도',
    상장폐지정리: '상장폐지 정리', '직접매도(대조)': '직접 매도', 모멘텀약화: '점수 하락 매도' };
  const tagText = (tag) => TAGS[tag] || easy(tag);
  // [12-28] 파는 기준 이름: '100일선 이탈(종가)' → '100일선' · '고점 −20% 손절(종가)' → '최고가 −20%'
  const lineName = (label) => String(label || '').replace(/\s*(이탈|손절)?\s*\(종가\)$/, '').replace(/^고점/, '최고가');
  // 오늘 일정 이름
  const planText = (title) => String(title || '').replace(/^미국 채점.*/, '미국 종목 순위 계산').replace(/^국내 채점.*/, '국내 종목 순위 계산')
    .replace(/^국내 종가 매매.*/, '국내 매매 (매주 첫 거래일은 종목 교체도)').replace(/^국내 지금 규칙 순위 저장/, '국내 순위 저장');
  // 국내 규칙 한 줄(장부의 긴 글)을 쉬운 말 여러 줄로. 모르는 조각은 그대로 둡니다.
  const RULE_WORDS = [
    [/^잔차 ([\d.]+)%·변동성 나눈 ([\d.]+)% 모멘텀 ([\d.]+)% \+ 17점 점수 ([\d.]+)%$/, '순위 = 1년 동안 꾸준히 오른 힘 $3% + 차트 점수 $4%'],
    [/^새로 살 때 (\d+)일 신고가$/, '살 때: 최근 $1일 최고가를 넘은 종목만'],
    [/^새로 살 때 12-1 ([\d.]+)% 이상$/, '살 때: 1년 상승률이 $1% 이상'],
    [/^새로 살 때 52주 고점 [-−]([\d.]+)% 이내$/, '살 때: 1년 최고가에서 $1% 안쪽'],
    [/^코스피 (\d+)일선 아래 주 신규 중지$/, '코스피가 $1일선 아래인 주에는 새로 안 삼'],
    [/^주중 회복 시 채움$/, '그 주에 코스피가 회복하면 빈자리를 채움'],
    [/^VKOSPI ([\d.]+) 넘으면 필터 해제\(([\d.]+) 밑 다시(?: · 최대 (\d+)거래일)?\)?$/, '공포지수(VKOSPI)가 $1을 넘으면 코스피가 약해도 삼($2 밑으로 내려오면 끝)'],
    [/^최대 (\d+)거래일\)$/, '위 예외는 길어야 $1거래일'],
    [/^월 교체 보유 상위 (\d+)$/, '매달 첫 점검에서 $1위 밖은 교체'],
    [/^상위 ([\d.]+)% 밖 예외 없이 매도$/, '매주 첫 점검에서 순위 상위 $1% 밖이면 모두 팜'],
    [/^새로 살 때 상위 ([\d.]+)% 안$/, '살 때: 순위 상위 $1% 안인 종목만'],
    [/^변동성 맞춤 ([\d.]+)~([\d.]+)배$/, '많이 흔들리는 종목은 적게, 덜 흔들리는 종목은 많이 삼($1~$2배)'],
    [/^A·B: .*$/, '외국인·기관 거래가 이미 많은 종목은 맨 나중에 삼'],
    [/^G: .*$/, '크게 오른 종목은 손절 폭을 좁힘'],
  ];
  const ruleLines = (rule) => String(rule || '').split(' · ').filter(Boolean).map((part) => {
    const hit = RULE_WORDS.find(([from]) => from.test(part));
    return hit ? part.replace(hit[0], hit[1]) : easy(part);
  });
  function tradeReasonText(value) {
    return String(value || '').replace(/(^|[\s·:：=(\[])\+(?=\d|\$\d)/g, '$1')
      .replace(/(^|[\s·:：=(\[])-(?=\d|\$\d)/g, '$1' + MINUS).replace(/<=/g, '≤').replace(/>=/g, '≥');
  }
  // 줄인 표기(축 눈금·작은 칸). step 을 주면 눈금 간격에 맞춰 소수 자리를 정합니다(148만·148만 처럼 겹쳐 보이지 않게).
  function fmtCompact(v, currency, step = 0) {
    if (!isNum(v)) return '';
    const a = Math.abs(v);
    if (currency === 'USD') {
      const body = a >= 1000 ? `${(a / 1000).toFixed(1)}K` : a.toFixed(a < 10 ? 2 : 0);
      return `${neg(v, body)}$${body}`;
    }
    const digits = (unit) => (step > 0 && step < unit ? Math.min(2, Math.max(0, Math.ceil(Math.log10(unit / step)))) : 0);
    let body;
    if (a >= 1e8) body = `${(a / 1e8).toFixed(step ? digits(1e8) : a >= 1e9 ? 0 : 1)}억`;
    else if (a >= 1e4) body = `${(a / 1e4).toLocaleString('ko-KR', { maximumFractionDigits: digits(1e4) })}만`;
    else body = Math.round(a).toLocaleString('ko-KR');
    return neg(v, body) + body;
  }
  function kstNow() {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
    const get = (t) => parts.find((p) => p.type === t).value;
    return { date: `${get('year')}-${get('month')}-${get('day')}`, hm: `${get('hour') === '24' ? '00' : get('hour')}:${get('minute')}` };
  }
  function ago(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return { text: '시각 모름', minutes: Infinity };
    const minutes = Math.max(0, Math.round((Date.now() - t) / 60000));
    const text = minutes < 1 ? '방금' : minutes < 60 ? `${minutes}분 전` : minutes < 1440 ? `${Math.floor(minutes / 60)}시간 전` : `${Math.floor(minutes / 1440)}일 전`;
    return { text, minutes };
  }

  // ------------------------------------------------------------------ 암호
  const b64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  async function deriveKey(password, envelope) {
    const kdf = envelope.kdf || {};
    if (kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256' || !(kdf.iterations >= 100000)) throw new Error('FORMAT');
    const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: b64(kdf.salt), iterations: kdf.iterations },
      base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  }
  async function decrypt(envelope, key) {
    if (!envelope || envelope.format !== FORMAT) throw new Error('FORMAT');
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(envelope.iv), additionalData: enc.encode(FORMAT) }, key, b64(envelope.data));
    } catch (e) {
      throw new Error('KEY');
    }
    if (typeof DecompressionStream === 'undefined') throw new Error('BROWSER');
    try {
      const stream = new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'));
      return JSON.parse(await new Response(stream).text());
    } catch (e) { throw new Error('DATA'); }
  }

  // ------------------------------------------------------------------ 기억 (IndexedDB, 키는 꺼낼 수 없는 형태)
  function idb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('no idb'));
      const req = indexedDB.open('stock-web', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('keys');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbDo(mode, fn) {
    try {
      const db = await idb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('keys', mode);
        const req = fn(tx.objectStore('keys'));
        tx.oncomplete = () => resolve(req && req.result);
        tx.onerror = () => reject(tx.error);
      });
    } catch (e) {
      return undefined;
    }
  }
  const remember = (value) => idbDo('readwrite', (st) => st.put(value, 'view'));
  const recall = () => idbDo('readonly', (st) => st.get('view'));
  const forget = () => idbDo('readwrite', (st) => st.delete('view'));

  // ------------------------------------------------------------------ 자료 받기
  async function loadConfig() {
    const r = await fetch('config.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error('CONFIG');
    const cfg = await r.json();
    const ok = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(v);
    if (!ok(cfg.owner) || !ok(cfg.repo) || !ok(cfg.branch) || !/^[A-Za-z0-9._-]+$/.test(cfg.path)) throw new Error('CONFIG');
    return cfg;
  }
  async function fetchEnvelope() {
    const { owner, repo, branch, path } = S.cfg;
    const api = `https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`;
    let notFound = false;
    try {
      const r = await fetch(api, { cache: 'no-cache', headers: { Accept: 'application/vnd.github.raw+json' } });
      if (r.ok) return await r.json();
      notFound = r.status === 404;
    } catch (e) { /* 아래 예비 주소로 */ }
    const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(branch)}/${path}?t=${Date.now()}`;
    const r = await fetch(raw, { cache: 'no-store' });
    if (r.ok) return r.json();
    throw new Error(notFound || r.status === 404 ? 'NODATA' : 'NETWORK');
  }
  const errorText = (e) => ({
    DATA: '비밀번호 확인은 완료됐지만 게시 자료가 손상되었습니다. PC 프로그램에서 자료를 다시 발행해주세요.',
    KEY: '비밀번호가 틀렸습니다.',
    NODATA: '아직 올라온 자료가 없습니다. PC 프로그램의 웹 대시보드 설정에서 [지금 발행]을 눌러주세요.',
    NETWORK: '자료를 받지 못했습니다. 인터넷 연결을 확인하고 잠시 뒤 다시 시도하세요.',
    CONFIG: '페이지 설정(config.json)을 읽지 못했습니다. PC 프로그램에서 [페이지 올리기]를 다시 눌러주세요.',
    FORMAT: '자료 형식이 이 페이지와 맞지 않습니다. PC 프로그램에서 [페이지 올리기]를 다시 눌러주세요.',
    BROWSER: '이 브라우저는 압축 해제를 지원하지 않습니다. 최신 Chrome·Safari·Edge 로 열어주세요.',
  }[e && e.message] || '열지 못했습니다. 잠시 뒤 다시 시도하세요.');

  // ------------------------------------------------------------------ 로그인·잠금
  function showLogin(message = '') {
    S.key = null; S.data = null; S.iv = null;
    $('#app').hidden = true;
    $('#login').hidden = false;
    $('#cells').replaceChildren();
    $('#rowhead').replaceChildren();
    $('#login-message').textContent = message;
    $('#password').value = '';
    setTimeout(() => $('#password').focus(), 50);
  }
  async function onLogin(event) {
    event.preventDefault();
    const button = $('#login-button');
    const message = $('#login-message');
    const password = $('#password').value;
    if (!password) return;
    button.disabled = true;
    message.style.color = 'var(--ink-2)';
    message.textContent = '여는 중입니다… (처음에는 몇 초 걸립니다)';
    try {
      S.cfg = S.cfg || await loadConfig();
      const envelope = await fetchEnvelope();
      const key = await deriveKey(password, envelope);
      const data = await decrypt(envelope, key);
      S.key = key; S.salt = envelope.kdf.salt;
      if ($('#remember').checked) {
        await remember({ key, salt: S.salt, expires: Date.now() + REMEMBER_DAYS * 86400000 });
      } else {
        await forget();
      }
      $('#password').value = '';
      accept(envelope, data);
    } catch (e) {
      message.style.color = '';
      message.textContent = errorText(e);
    } finally {
      button.disabled = false;
    }
  }
  function accept(envelope, data) {
    S.iv = envelope.iv; S.data = fillNames(data); S.lastFetch = Date.now();
    $('#login').hidden = true;
    $('#app').hidden = false;
    render();
  }
  async function lock() {
    await forget();
    showLogin('잠갔습니다.');
  }
  async function refresh(force = false) {
    if (!S.key || S.busy) return;
    S.busy = true;
    $('#stamp').classList.add('loading');
    try {
      const envelope = await fetchEnvelope();
      S.lastFetch = Date.now();
      if (envelope.kdf && envelope.kdf.salt !== S.salt) {
        await forget();
        showLogin('확인용 비밀번호가 바뀌었습니다. 새 비밀번호를 입력하세요.');
        return;
      }
      if (envelope.iv !== S.iv || force) {
        const data = await decrypt(envelope, S.key);
        S.iv = envelope.iv; S.data = fillNames(data);
        render(true);
      } else {
        updateStamp();
      }
    } catch (e) {
      if (e.message === 'KEY') { await forget(); showLogin('비밀번호가 바뀌었습니다. 다시 입력하세요.'); return; }
      $('#stamp-text').textContent = '갱신 실패 · 다시 시도';
    } finally {
      S.busy = false;
      $('#stamp').classList.remove('loading');
    }
  }

  // ------------------------------------------------------------------ 공통 표시
  function updateStamp() {
    const d = S.data;
    if (!d) return;
    const { text, minutes } = ago(d.generated_at);
    const interval = Math.max(1, Math.round((d.interval_sec || 300) / 60));
    const staleAt = interval * 3;
    const stamp = $('#stamp');
    stamp.classList.toggle('stale', minutes > staleAt && minutes <= 60);
    stamp.classList.toggle('dead', minutes > 60);
    // [11-03 웹 고도화 18] 자료가 오래되면 숫자를 흐리게(띠만으로는 옛 숫자를 지금 값으로 읽기 쉬움)
    const app = $('#app');
    if (app) app.classList.toggle('is-stale', minutes > staleAt);
    const hm = (d.generated_at || '').slice(11, 16);
    $('#stamp-text').textContent = `${hm} · ${text}`;
    const banner = $('#stale');
    if (minutes > staleAt) {
      banner.hidden = false;
      banner.textContent = `마지막 자료가 ${text} 것입니다. PC 프로그램이 꺼져 있거나 인터넷·업로드가 멈췄을 수 있습니다. (평소 ${interval}분마다 갱신)`;
    } else {
      banner.hidden = true;
    }
  }
  // [10-07] 표 제목줄은 엑셀 행 한 칸 높이(틀고정 기준)라 두 줄이 되면 잘립니다.
  //   제목·부제목은 한 줄로 두고, 넘치면 부제목부터 말줄임(…)합니다(전체 글자는 title 로).
  //   휴대폰(≤560px)에서는 부제목을 제목줄 아래 따로 한 줄(.card-subline)로 보여 줘 잘리는 글자가 없습니다.
  function card(title, sub, ...body) {
    return el('article', { class: 'card' },
      el('div', { class: 'card-head' }, el('h2', { text: title, title }), sub ? el('span', { class: 'sub', text: sub, title: sub }) : null),
      sub ? el('div', { class: 'card-subline', text: sub }) : null,
      ...body);
  }
  // [12-17 W2] 긴 카드는 기본 접힘: 제목줄(+ 한 줄 요약)만 보이고 누르면 펼칩니다.
  //   card() 로 만든 카드를 그대로 받아 <details> 로 옮겨 담습니다(내용·표·차트 코드는 그대로).
  //   id 로 열림 상태를 기억합니다(S.open · restoreFolds). line 을 주면 부제목 자리에 한 줄 요약을 씁니다.
  function fold(id, node, line = null) {
    if (!node || !node.classList || !node.classList.contains('card')) return node;
    const head = node.querySelector(':scope > .card-head');
    if (!head) return node;
    const sum = put(el('summary', { class: 'card-head' }), Array.from(head.childNodes));
    if (line) {
      const old = sum.querySelector('.sub');
      if (old) { old.textContent = line; old.title = line; } else put(sum, el('span', { class: 'sub', text: line, title: line }));
    }
    return put(el('details', { class: `${node.className} fold`, 'data-fold': id }, sum),
      Array.from(node.childNodes).filter((c) => c !== head));
  }
  // 접는 칸 열림 상태 키: 시트 + (data-fold 또는 요약 글자). 다시 그린 뒤 같은 칸을 다시 엽니다.
  const foldKey = (box) => `${S.tab}|${box.dataset.fold || ((box.querySelector(':scope > summary') || {}).textContent || '')}`;
  const restored = new WeakSet();
  function restoreFolds(root) {
    root.querySelectorAll('details').forEach((box) => {
      if (!box.open && S.open.has(foldKey(box))) { restored.add(box); box.open = true; }
    });
  }
  // [10-07] 알림 띠. 'warn' = 노랑(국내 매매 꺼짐·점검), 'err' = 빨강(자료 오류).
  //   자료가 오래됐다는 안내(#stale)는 회색 띠로 따로 보입니다(style.css .stale-banner).
  function alertBox(level, title, ...lines) {
    return el('div', { class: `alert ${level}`, role: level === 'err' ? 'alert' : 'status' },
      el('span', { class: 'alert-icon', 'aria-hidden': 'true', text: '!' }),
      el('div', { class: 'alert-body' }, title ? el('div', { class: 'alert-title', text: title }) : null, ...lines));
  }
  // 진입 방식 이름에서 지지선만 뽑습니다. 어느 선을 보고 있는지가 핵심입니다.
  //   '5분봉 반등·지지 (60일선)' -> '60일선'   '20일선 회복' -> '20일선'
  //   '5분봉 반등·지지'          -> '10일선'   (기본 지지선)
  function supportChip(mode) {
    const found = /(\d+)일선/.exec(String(mode || ''));
    if (found) return `${found[1]}일선`;
    return String(mode || '').includes('5분봉') ? '10일선' : '5일선';
  }
  const empty = (text = '없음') => el('div', { class: 'empty', text });
  function tile(label, value, sub, tone = '') {
    return el('div', { class: 'tile' }, el('div', { class: 'label', text: label }), el('div', { class: `value num ${tone}`, text: value, title: value }),
      sub ? el('div', { class: 'delta muted', text: sub }) : null);
  }
  function missing(name) {
    return card(name, null, empty('이 자료를 만들지 못했습니다. 다음 갱신 때 다시 시도합니다.'));
  }

  // ------------------------------------------------------------------ 툴팁
  const tip = $('#tooltip');
  function showTip(event, strong, sub) {
    tip.replaceChildren();
    put(tip, el('strong', { class: 'num', text: strong }), sub ? el('span', { text: sub }) : null);
    tip.hidden = false;
    const x = event.clientX, y = event.clientY;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = `${Math.min(window.innerWidth - w - 8, Math.max(8, x + 12))}px`;
    tip.style.top = `${y - h - 12 < 8 ? y + 16 : y - h - 12}px`;
  }
  const hideTip = () => { tip.hidden = true; };

  // ------------------------------------------------------------------ 차트
  function niceTicks(min, max, count = 4) {
    if (min === max) { min -= 1; max += 1; }
    const span = max - min;
    const step0 = span / count;
    const mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || mag * 10;
    const lo = Math.floor(min / step) * step;
    const hi = Math.ceil(max / step) * step;
    const ticks = [];
    for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.abs(v) < step / 1e6 ? 0 : v);
    return ticks;
  }
  function chartWidth(host) {
    return Math.max(280, Math.floor(host.clientWidth || (S.width - 64) || 600));
  }
  // [12-23 전문 차트] 오른쪽 가격 축 · 월 눈금 · 끝값 딱지 · 십자선(축에 값·날짜) · 위쪽 값 줄. 손익(zero)은 0 위 빨강 · 아래 파랑.
  function lineChart(host, points, { currency, height = 220, area = true, zero = false, kind = 'series', label = '', fit = false } = {}) {
    host.replaceChildren();
    const pts = points.filter((p) => isNum(p.y));
    if (pts.length < 2) { host.append(empty('그래프를 그릴 자료가 아직 부족합니다')); return; }
    const W = chartWidth(host), H = height, L = 6, R = 58, T = 10, B = 22;
    const ys = pts.map((p) => p.y);
    let min = Math.min(...ys), max = Math.max(...ys);
    if (zero && !fit) { min = Math.min(0, min); max = Math.max(0, max); }
    const ticks = niceTicks(min, max);
    min = ticks[0]; max = ticks[ticks.length - 1];
    const last = pts.length - 1;
    const x = (i) => L + (i * (W - L - R)) / last, y = (v) => T + ((max - v) * (H - T - B)) / (max - min || 1);
    const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': label });
    const step = ticks.length > 1 ? Math.abs(ticks[1] - ticks[0]) : 0;
    const box = { W, H, L, R, T, B };
    plotGrid(root, box, ticks.map((t) => ({ y: y(t), text: fmtCompact(t, currency, step) || '0', base: zero && t === 0 })), dateTicks(pts.map((p) => String(p.x)), W - L - R).map((t) => ({ x: x(t.i), text: t.text })), y(pts[last].y));
    const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.y).toFixed(1)}`).join('');
    const base = zero ? Math.max(T, Math.min(H - B, y(0))) : H - B, fillD = `${d}L${x(last).toFixed(1)},${base}L${L},${base}Z`;
    const id = chartId();
    if (zero && kind !== 'dd') {
      // 0 기준으로 색을 나눕니다(위 = 이익 빨강 · 아래 = 손실 파랑)
      const defs = svg('defs');
      for (const [name, y0, h] of [['a', 0, Math.max(0, base)], ['b', base, Math.max(0, H - base)]]) {
        const clip = svg('clipPath', { id: `${id}${name}` }); clip.append(svg('rect', { x: 0, y: y0, width: W, height: h })); defs.append(clip);
      }
      root.append(defs);
      for (const [name, tone] of [['a', 'up'], ['b', 'down']]) {
        root.append(svg('path', { d: fillD, class: `pl-area ${tone}`, 'clip-path': `url(#${id}${name})` }), svg('path', { d, class: `pl-line ${tone}`, 'clip-path': `url(#${id}${name})` }));
      }
    } else {
      if (area) { root.append(fadeFill(id, kind === 'dd' ? 'dd' : 'main', kind === 'dd'), svg('path', { d: fillD, fill: `url(#${id})` })); }
      root.append(svg('path', { d, class: kind === 'dd' ? 'dd-line' : 'series' }));
    }
    const tone = kind === 'dd' ? 'down' : zero ? (pts[last].y < 0 ? 'down' : 'up') : 'main';
    root.append(svg('circle', { cx: x(last), cy: y(pts[last].y), r: 3.5, class: `end-dot ${tone}` }));
    axisTag(root, box, y(pts[last].y), fmtCompact(pts[last].y, currency, step / 10 || 0) || '0', tone);
    const cross = crossHair(root, box);
    const read = el('div', { class: 'readout' });
    const say = (i) => { read.replaceChildren(); put(read, el('b', { text: String(pts[i].x) }), el('span', { class: `num ${zero ? cls(pts[i].y) : ''}`, text: `${label ? `${label} ` : ''}${fmtMoney(pts[i].y, currency)}` })); };
    say(last);
    trackPointer(root, box, (px, py) => {
      if (px === null) { cross.hide(); say(last); return; }
      const i = Math.max(0, Math.min(last, Math.round(((px - L) * last) / (W - L - R))));
      const v = max - ((py - T) * (max - min)) / (H - T - B);
      cross.show(x(i), py, fmtCompact(v, currency, step / 10 || 0) || '0', String(pts[i].x).slice(5), y(pts[i].y)); say(i);
    });
    host.append(root, read);
  }
  // Keep indicator indices attached to the same candle, including missing-price filtering.
  // [11-03 웹 고도화 15] 5·20·60일 이동평균은 자르기 전 전체 일봉으로 계산합니다(예전: 폰에서 70봉으로 자른 뒤 계산해
  //   60일선이 마지막 11봉에만 그려졌음). 값이 없으면(앞쪽 일봉 부족) null.
  function chartWindow(bars, ma100 = [], hi60 = [], narrow = false) {
    let items = (bars || []).map((bar, i) => ({ bar, ma: (ma100 || [])[i], high: (hi60 || [])[i] }))
      .filter((p) => Array.isArray(p.bar) && isNum(p.bar[4]) && p.bar[4] > 0);
    const closes = items.map((p) => p.bar[4]);
    const avg = (n) => closes.map((_, i) => (i + 1 < n ? null : closes.slice(i - n + 1, i + 1).reduce((a, v) => a + v, 0) / n));
    const ma = { 5: avg(5), 20: avg(20), 60: avg(60) };
    let from = 0;
    if (narrow && items.length > 70) from = items.length - 70;
    items = items.slice(from);
    return { rows: items.map((p) => p.bar), ma100: items.map((p) => p.ma), hi60: items.map((p) => p.high),
             ma5: ma[5].slice(from), ma20: ma[20].slice(from), ma60: ma[60].slice(from) };
  }

  // ---- [12-23 전문 차트] 모든 그래프가 같이 쓰는 부품 ----
  let chartSeq = 0;
  // 선명하게: 가는 선·봉을 화면 점(픽셀)에 딱 맞춥니다. 1px 선은 점 가운데, 봉 폭은 홀수 점(심지가 한가운데).
  const dots = () => Math.max(1, (typeof window === 'object' && window.devicePixelRatio) || 1);
  const snap = (v) => Math.round(v * dots()) / dots();
  const hair = (v) => (Math.floor(v * dots()) + 0.5) / dots();
  const oddWidth = (w) => { const n = Math.max(1, Math.floor(w * dots())); return (n % 2 ? n : n - 1) / dots(); };
  const fmtVol = (v) => (v >= 1e8 ? `${fmtNum(v / 1e8, 1)}억` : v >= 1e4 ? `${fmtNum(v / 1e4, v >= 1e6 ? 0 : 1)}만` : fmtNum(v, 0));
  const chartId = () => `ch${++chartSeq}`;
  // 날짜 눈금: 달이 바뀌는 날(1월은 해) · 한 달이 안 되면 며칠 간격. 폭에 맞춰 솎아 냅니다.
  function dateTicks(days, width) {
    const n = days.length, max = Math.max(2, Math.floor(width / 58));
    if (n < 2) return [];
    let out = [];
    days.forEach((d, i) => { if (i && d.slice(0, 7) !== days[i - 1].slice(0, 7)) out.push({ i, text: d.slice(5, 7) === '01' ? `${d.slice(0, 4)}년` : `${Number(d.slice(5, 7))}월` }); });
    if (out.length < 2) {
      const every = Math.max(1, Math.ceil(n / Math.min(max, 6)));
      return days.map((d, i) => ({ i, text: d.slice(5) })).filter((_, i) => i % every === Math.floor(every / 2));
    }
    while (out.length > max) out = out.filter((_, i) => i % 2 === 0);
    return out;
  }
  // 격자 + 오른쪽 축 글자 + 아래 날짜. lastY 와 겹치는 눈금 글자는 끝값 딱지에 자리를 내줍니다.
  function plotGrid(root, { W, H, L, R, T, B }, rows, cols, ...busy) {
    for (const c of cols) {
      root.append(svg('line', { x1: hair(c.x), x2: hair(c.x), y1: T, y2: H - B, class: 'grid-line v' }));
      if (c.x > L + 12 && c.x < W - R - 8) root.append(svg('text', { x: c.x, y: H - 6, 'text-anchor': 'middle' }, c.text));
    }
    for (const r of rows) {
      root.append(svg('line', { x1: L, x2: W - R, y1: hair(r.y), y2: hair(r.y), class: r.base ? 'axis-line' : 'grid-line' }));
      if (!busy.some((b) => Math.abs(b - r.y) < 15)) root.append(svg('text', { x: W - R + 7, y: r.y + 4 }, r.text));
    }
    root.append(svg('line', { x1: hair(W - R), x2: hair(W - R), y1: T, y2: H - B, class: 'axis-line edge' }));
  }
  const fadeFill = (id, tone, flip = false) => {
    const defs = svg('defs'), g = svg('linearGradient', { id, x1: 0, x2: 0, y1: flip ? 1 : 0, y2: flip ? 0 : 1, class: `fade ${tone}` });
    g.append(svg('stop', { offset: '0%', class: 'from' }), svg('stop', { offset: '100%', class: 'to' })); defs.append(g);
    return defs;
  };
  // 오른쪽 축의 값 딱지
  function axisTag(root, { W, R }, y, text, tone) {
    root.append(svg('rect', { x: W - R + 2, y: y - 8, width: R - 3, height: 16, rx: 2, class: `tag-box ${tone}` }), svg('text', { x: W - R + 7, y: y + 4, class: `last-tag ${tone}` }, text));
  }
  // 십자선: 세로·가로 점선 + 축 위의 값·날짜 딱지 + 점
  function crossHair(root, { W, H, L, R, T, B }) {
    const hide = 'hidden', parts = {
      v: svg('line', { y1: T, y2: H - B, class: 'cross', visibility: hide }), h: svg('line', { x1: L, x2: W - R, class: 'cross', visibility: hide }),
      yb: svg('rect', { x: W - R + 2, width: R - 3, height: 16, rx: 2, class: 'cross-box', visibility: hide }), yt: svg('text', { x: W - R + 7, class: 'cross-text', visibility: hide }),
      xb: svg('rect', { y: H - B + 3, width: 46, height: 16, rx: 2, class: 'cross-box', visibility: hide }), xt: svg('text', { y: H - B + 15, 'text-anchor': 'middle', class: 'cross-text', visibility: hide }),
      dot: svg('circle', { r: 3.5, class: 'cross-dot', visibility: hide }) };
    root.append(...Object.values(parts));
    const at = (node, attrs) => { for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v); node.setAttribute('visibility', 'visible'); };
    return {
      show(x, y, yText, xText, dotY = null) {
        const yy = Math.max(T, Math.min(H - B, y)), xx = Math.max(L + 23, Math.min(W - R - 23, x));
        at(parts.v, { x1: x, x2: x }); at(parts.h, { y1: yy, y2: yy }); at(parts.yb, { y: yy - 8 }); at(parts.yt, { y: yy + 4 }); parts.yt.textContent = yText;
        at(parts.xb, { x: xx - 23 }); at(parts.xt, { x: xx }); parts.xt.textContent = xText;
        if (dotY === null) parts.dot.setAttribute('visibility', hide); else at(parts.dot, { cx: x, cy: dotY });
      },
      hide() { Object.values(parts).forEach((p) => p.setAttribute('visibility', hide)); },
    };
  }
  // 마우스·손가락 위치를 그림 좌표로. 벗어나면 null.
  function trackPointer(root, { W, H, L, R, T, B }, fn) {
    const hit = svg('rect', { x: L, y: 0, width: W - L - R, height: H, class: 'hit' });
    const move = (ev) => { const box = root.getBoundingClientRect(), k = W / box.width; fn((ev.clientX - box.left) * k, (ev.clientY - box.top) * k); };
    hit.addEventListener('pointerdown', move); hit.addEventListener('pointermove', move); hit.addEventListener('pointerleave', () => fn(null, null));
    root.append(hit);
  }

  // 일봉 캔들 + 거래량 + PC가 보낸 매매선. bars = [[날짜, 시, 고, 저, 종, 거래량], ...]
  function candleChart(host, bars, { market = 'KR', avg = null, height = 360, label = '',
    ma100 = [], hi60 = [], levels = [], since = null, markers = [], count = 0 } = {}) {
    host.replaceChildren();
    const view = chartWindow(bars, market === 'KR' ? ma100 : [], market === 'KR' ? hi60 : [], window.innerWidth < 720);
    if (count > 0 && view.rows.length > count) for (const k of Object.keys(view)) view[k] = view[k].slice(-count);     // [12-23] 보는 기간
    const rows = view.rows;
    if (rows.length < 5) { host.append(empty('차트 자료가 아직 없습니다. 순위 계산이 한 번 돌면 보입니다.')); return; }
    // 좁은 화면에서는 봉이 너무 얇아져 최근 것만 보여 줍니다(이동평균은 잘린 구간부터 계산).
    const W = chartWidth(host), H = height, L = 6, R = 60, T = 10, GAP = 16, B = 22;
    const volH = Math.round((H - T - B) * 0.2);
    const priceH = H - T - B - volH - GAP;
    const highs = rows.map((b) => b[2]).filter(isNum);
    const lows = rows.map((b) => b[3]).filter(isNum);
    // 눈금은 보기 좋은 값으로 만들되 위아래를 눈금까지 늘리지 않습니다.
    // 늘리면 캔들이 화면 가운데 작게 뭉쳐 보입니다.
    const candleLo = Math.min(...lows, ...rows.map((b) => b[4]));
    const candleHi = Math.max(...highs, ...rows.map((b) => b[4]));
    const stopLevels = market === 'KR' ? (levels || []).filter((v) => v.key === 'stop' && isNum(v.price) && v.price > 0) : [];
    const stopsInRange = stopLevels.filter((v) => v.price >= candleLo * .75 && v.price <= candleHi * 1.25);
    const curveValues = [...view.ma100, ...view.hi60, ...view.ma20, ...view.ma60].filter((v) => isNum(v) && v > 0);
    const lo = Math.min(candleLo, ...curveValues, ...stopsInRange.map((v) => v.price), ...(isNum(avg) ? [avg] : []));
    const hi = Math.max(candleHi, ...curveValues, ...stopsInRange.map((v) => v.price), ...(isNum(avg) ? [avg] : []));
    const pad = Math.max((hi - lo) * 0.04, hi * 0.001);
    const min = lo - pad, max = hi + pad;
    const ticks = niceTicks(lo, hi, 4).filter((t) => t >= min && t <= max);
    const maxVol = Math.max(...rows.map((b) => (isNum(b[5]) ? b[5] : 0)), 1);
    const span = W - L - R;
    const step = span / rows.length;
    const bodyW = oddWidth(Math.min(13, step * 0.8));
    const cx = (i) => L + step * (i + 0.5);
    const py = (v) => T + ((max - v) * priceH) / (max - min || 1);
    const vy = (v) => T + priceH + GAP + volH - (v / maxVol) * volH;
    const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': label || '일봉 차트' });
    const lastClose = rows[rows.length - 1][4];
    const axisText = (v) => (market === 'US' ? fmtNum(v, 2) : fmtNum(v, 0));
    const box = { W, H, L, R, T, B };
    plotGrid(root, box, ticks.map((t) => ({ y: py(t), text: axisText(t) })), dateTicks(rows.map((b) => String(b[0])), span).map((t) => ({ x: cx(t.i), text: t.text })), py(lastClose));
    // 거래량 칸: 나누는 선 · 이름 · 가장 큰 값
    const volTop = T + priceH + GAP / 2;
    root.append(svg('line', { x1: L, x2: W, y1: volTop, y2: volTop, class: 'axis-line edge' }), svg('text', { x: L + 2, y: volTop + 12 }, '거래량'), svg('text', { x: W - R + 7, y: volTop + 12 }, fmtVol(maxVol)));
    for (const klass of ['ma5', 'ma20', 'ma60']) {
      const pts = [];
      (view[klass] || []).forEach((v, i) => { if (isNum(v)) pts.push(`${cx(i).toFixed(1)},${py(v).toFixed(1)}`); });
      if (pts.length > 1) root.append(svg('polyline', { points: pts.join(' '), class: klass }));
    }
    const curve = (values, klass, stepped) => {
      let path = '', previous = false;
      values.forEach((v, i) => {
        if (!isNum(v) || v <= 0) { previous = false; return; }
        const xx = cx(i).toFixed(1), yy = py(v).toFixed(1);
        path += previous ? (stepped ? `H${xx}V${yy}` : `L${xx},${yy}`) : `M${xx},${yy}`;
        previous = true;
      });
      if (path) root.append(svg('path', { d: path, class: klass }));
    };
    curve(view.ma100, 'ma100', false);
    curve(view.hi60, 'hi60', true);
    const levelTags = [];
    const stopLabels = svg('g', { class: 'stop-labels', 'pointer-events': 'none' });
    for (const level of stopLevels) {
      if (since && since > rows[rows.length - 1][0]) continue;
      const first = since ? rows.findIndex((b) => b[0] >= since) : 0;
      if (first < 0) continue;
      const text = `${lineName(level.label) || '파는 기준'} ${fmtPrice(level.price, market)}`;
      if (!stopsInRange.includes(level)) {
        const last = rows[rows.length - 1][4], gap = (level.price / last - 1) * 100;
        levelTags.push(el('div', { class: 'offchart-level', text: `${text} ${gap < 0 ? '↓' : '↑'} 지금보다 ${fmtPct(Math.abs(gap), 1)} ${gap < 0 ? '아래' : '위'}` }));
        continue;
      }
      root.append(svg('line', { x1: cx(first), x2: W - R, y1: py(level.price), y2: py(level.price), class: 'stop-line' }));
      // Right-aligned inside the plot keeps the tag readable on phones.
      stopLabels.append(svg('text', { x: W - R - 24, y: Math.max(T + 12, Math.min(T + priceH - 3,
        py(level.price) + (Math.abs(py(level.price) - py(lastClose)) < 18 ? 15 : -5))),
        'text-anchor': 'end', class: 'stop-tag' }, text));
    }
    rows.forEach((b, i) => {
      const [, o, h, l, c, v] = b;
      const up = isNum(o) ? c >= o : true;
      const klass = up ? 'candle-up' : 'candle-down';
      const mid = hair(cx(i)), left = mid - bodyW / 2;
      if (isNum(h) && isNum(l)) root.append(svg('line', { x1: mid, x2: mid, y1: snap(py(h)), y2: snap(py(l)), class: `wick ${klass}` }));
      const top = snap(isNum(o) ? py(Math.max(o, c)) : py(c));
      const bottom = snap(isNum(o) ? py(Math.min(o, c)) : py(c));
      root.append(svg('rect', { x: left, y: top, width: bodyW, height: Math.max(1, bottom - top), class: klass }));
      if (isNum(v)) root.append(svg('rect', { x: left, y: snap(vy(v)), width: bodyW, height: Math.max(1, snap(T + priceH + GAP + volH) - snap(vy(v))), class: `${klass} vol` }));
    });
    // 보이는 구간의 최고·최저(가격 · 날짜)
    const hiAt = rows.reduce((a, b, i) => (isNum(b[2]) && b[2] > rows[a][2] ? i : a), 0), loAt = rows.reduce((a, b, i) => (isNum(b[3]) && b[3] < rows[a][3] ? i : a), 0);
    for (const [i, v, name, dy] of [[hiAt, rows[hiAt][2], '최고', -5], [loAt, rows[loAt][3], '최저', 13]]) {
      if (!isNum(v)) continue;
      const right = cx(i) > L + span * 0.6;
      root.append(svg('text', { x: cx(i) + (right ? 4 : -4), y: Math.max(T + 9, py(v) + dy), 'text-anchor': right ? 'end' : 'start', class: 'hilo' }, `${name} ${axisText(v)} (${String(rows[i][0]).slice(5)})`));
    }
    if (isNum(avg) && avg >= min && avg <= max) {
      root.append(svg('line', { x1: L, x2: W - R, y1: py(avg), y2: py(avg), class: 'avg-line' }));
      root.append(svg('text', { x: L + 2, y: py(avg) - 6, class: 'avg-tag' }, `평균 매수가 ${fmtPrice(avg, market)}`));
    }
    const lastRow = rows[rows.length - 1];
    const upDay = rows.length > 1 && lastRow[4] >= rows[rows.length - 2][4];
    root.append(svg('line', { x1: L, x2: W - R, y1: py(lastClose), y2: py(lastClose), class: `last-line ${upDay ? 'up' : 'down'}` }));
    axisTag(root, box, py(lastClose), axisText(lastClose), upDay ? 'up' : 'down');
    // SVG draws in append order: keep labels above candles, without intercepting chart/marker taps.
    root.append(stopLabels);
    const cross = crossHair(root, box);
    const read = el('div', { class: 'readout' });
    // 위쪽 값 줄: 고른 날(기본은 마지막 날)의 시·고·저·종 · 등락 · 거래량 · 이동평균
    const say = (i) => {
      const [day, o, h, l, c, v] = rows[i], prev = i > 0 ? rows[i - 1][4] : null;
      const chg = isNum(prev) && prev > 0 ? (c / prev - 1) * 100 : null, tone = isNum(chg) && chg < 0 ? 'down' : 'up';
      const kv = (k, t) => el('span', {}, el('i', { text: k }), ` ${t}`);
      const avgOf = (k, name, values) => (isNum(values[i]) && values[i] > 0 ? el('span', { class: `m ${k}` }, `${name} ${axisText(values[i])}`) : null);
      read.replaceChildren();
      put(read, el('b', { text: String(day).slice(2) }), kv('시', axisText(o)), kv('고', axisText(h)), kv('저', axisText(l)), kv('종', axisText(c)),
        chg === null ? null : el('span', { class: tone, text: fmtPct(chg, 2) }), isNum(v) ? kv('거래량', fmtVol(v)) : null,
        avgOf('k5', '5일', view.ma5), avgOf('k20', '20일', view.ma20), avgOf('k60', '60일', view.ma60), avgOf('k100', '100일', view.ma100));
    };
    say(rows.length - 1);
    trackPointer(root, box, (px, yy) => {
      if (px === null) { cross.hide(); say(rows.length - 1); return; }
      const i = Math.max(0, Math.min(rows.length - 1, Math.floor((px - L) / step)));
      const inPrice = yy <= T + priceH, value = inPrice ? max - ((yy - T) * (max - min)) / priceH : Math.max(0, ((T + priceH + GAP + volH - yy) / volH) * maxVol);
      cross.show(cx(i), yy, inPrice ? axisText(value) : fmtVol(value), String(rows[i][0]).slice(5)); say(i);
    });
    const markerStacks = new Map();
    for (const marker of market === 'KR' ? (markers || []) : []) {
      const i = rows.findIndex((b) => b[0] === marker.date);
      if (i < 0 || !['BUY', 'SELL'].includes(marker.side)) continue;
      const buying = marker.side === 'BUY', stackKey = `${i}:${marker.side}`;
      const stack = markerStacks.get(stackKey) || 0;
      markerStacks.set(stackKey, stack + 1);
      const value = rows[i][buying ? 3 : 2];
      const yy = py(isNum(value) && value > 0 ? value : rows[i][4]) + (buying ? 11 + stack * 18 : -11 - stack * 18);
      const title = `${buying ? '매수' : '매도'} · ${String(marker.date).slice(5)} ${marker.time || ''} · ${fmtPrice(marker.price, market)}원 × ${fmtQty(marker.qty)}주`;
      const group = svg('g', { class: `trade-marker ${buying ? 'marker-buy' : 'marker-sell'}`, role: 'button', tabindex: '0', 'aria-label': title });
      const mark = buying ? `M${cx(i)},${yy - 5}l-5,9h10Z` : `M${cx(i)},${yy + 5}l-5,-9h10Z`;
      group.append(svg('path', { d: mark }), svg('rect', { x: cx(i) - 9, y: yy - 9, width: 18, height: 18, class: 'hit' }));
      const reason = marker.reason ? easy(marker.reason) : tagText(marker.tag) || '이유 기록 없음';
      const show = (ev) => { ev.stopPropagation(); showTip(ev, title, reason); };
      group.addEventListener('pointermove', show);
      group.addEventListener('pointerdown', show);
      group.addEventListener('pointerleave', hideTip);
      group.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault(); const box = group.getBoundingClientRect();
          showTip({ clientX: box.left, clientY: box.top }, title, reason);
        }
      });
      root.append(group);
    }
    host.append(root, read);
    put(host, ...levelTags);
    const swatch = (color, text) => el('span', {}, el('i', { class: 'line', style: `background:${color}` }), ' ', text);
    host.append(el('div', { class: 'legend' },
      swatch(css('--ma5'), '5일선'), swatch(css('--ma20'), '20일선'), swatch(css('--ma60'), '60일선'),
      view.ma100.some(isNum) ? swatch(css('--ma100'), '100일선') : null,
      view.hi60.some(isNum) ? swatch(css('--hi60'), '60일 최고가') : null,
      stopLevels.length ? swatch(css('--warning'), '파는 기준') : null,
      market === 'KR' && (markers || []).some((m) => rows.some((b) => b[0] === m.date)) ? el('span', {},
        el('span', { class: 'marker-buy', text: '▲ 매수' }), ' ', el('span', { class: 'marker-sell', text: '▼ 매도' })) : null,
      el('span', { class: 'muted', text: `${rows.length}봉 · ${rows[0][0]} ~ ${lastRow[0]}` })));
  }

  // Pure calculations: 차트 계산(PC 가 보낸 값을 그대로 씀).
  //   [11-03 웹 고도화 1] 국내 bot 은 PC 가 직접매매 예산 변경·입출금을 뺀 시간가중 지수로 보냅니다(flow = 뺀 금액).
  //   옛 자료(flow 칸 없음)는 운용자산 그대로이며, 하루 10% 넘게 튄 날만 '의심' 으로 표시합니다(보정은 하지 않음).
  //   미국(봇 vs S&P500)은 봇 체결로만 계산한 지수라 입금이 섞이지 않습니다. 지수 값은 kospi 칸에 넣어 같은 계산을 씁니다.
  function comparePoints(points) {
    return (points || []).filter((p) => p && /^\d{4}-\d{2}-\d{2}$/.test(p.date)
      && isNum(p.bot) && p.bot > 0 && isNum(p.kospi) && p.kospi > 0).slice().sort((a, b) => a.date.localeCompare(b.date));
  }
  function rebase(points) {
    const data = comparePoints(points);
    if (!data.length) return [];
    const base = data[0], rule = data.find((p) => isNum(p.rule) && p.rule > 0);
    // [12-26] rule = 실계좌와 같은 규칙의 가상계좌(있는 날만). 기간 첫날에 값이 있을 때만 같은 0% 에서 시작합니다.
    return data.map((p) => ({ date: p.date, bot: p.bot / base.bot * 100, kospi: p.kospi / base.kospi * 100,
      ...(rule === base && isNum(p.rule) ? { rule: p.rule / base.rule * 100 } : {}) }));
  }
  // [01-02 사용자 요청] 가동 첫 기록(첫날)부터 쌓인 수익률(첫날 = 100) + 그날 하루 수익률(db·dk, %). 확대해도 값은 첫날 기준 그대로입니다.
  function cumulative(points) {
    return rebase(points).map((p, i, all) => ({ ...p, ...(i ? { db: (p.bot / all[i - 1].bot - 1) * 100, dk: (p.kospi / all[i - 1].kospi - 1) * 100 } : {}) }));
  }
  // 가동 뒤 가장 높았던 때보다 얼마나 내려왔나(%) — 해가 바뀌어도 새로 세지 않음
  function launchDrawdown(points) {
    let bot = 0, kospi = 0;
    return comparePoints(points).map((p) => {
      bot = Math.max(bot, p.bot); kospi = Math.max(kospi, p.kospi);
      return { date: p.date, bot: (p.bot / bot - 1) * 100, kospi: (p.kospi / kospi - 1) * 100 };
    });
  }
  function yearDrawdown(points) {
    // [01-02] 새해 첫날은 지난해 마지막 값을 기준으로 셉니다(수익률은 −5%인데 최대 하락은 2%로 나오지 않게).
    let year = '', botPeak = 0, kospiPeak = 0, before = null;
    return comparePoints(points).map((p) => {
      const next = p.date.slice(0, 4);
      if (next !== year) { year = next; botPeak = (before || p).bot; kospiPeak = (before || p).kospi; }
      before = p;
      botPeak = Math.max(botPeak, p.bot); kospiPeak = Math.max(kospiPeak, p.kospi);
      return { date: p.date, bot: (p.bot / botPeak - 1) * 100, kospi: (p.kospi / kospiPeak - 1) * 100 };
    });
  }
  // {날짜: 안내 글} · 보정한 날(flow ≠ 0) 또는 옛 자료의 의심 날
  function flowFlags(points) {
    const data = comparePoints(points), out = {};
    if (data.some((p) => 'flow' in p)) {
      data.forEach((p) => { if (isNum(p.flow) && p.flow !== 0) out[p.date] = `넣거나 뺀 돈 ${fmtWon(p.flow)} · 수익률에서 뺌`; });
      return out;
    }
    data.forEach((p, i) => {
      if (i > 0 && Math.abs((p.bot / data[i - 1].bot - 1) * 100) > 10 && Math.abs((p.kospi / data[i - 1].kospi - 1) * 100) <= 3) {
        out[p.date] = '돈을 넣거나 뺀 것 같음 — 확인 필요';
      }
    });
    return out;
  }
  // 표 맨 위 줄: 가동일부터 누적
  function totalCompare(points) {
    const data = comparePoints(points), dd = launchDrawdown(data), last = data[data.length - 1];
    const bot = (last.bot / data[0].bot - 1) * 100, kospi = (last.kospi / data[0].kospi - 1) * 100;
    return { year: '처음부터 누적', bot, kospi, gap: bot - kospi, botDD: Math.min(...dd.map((p) => p.bot)), kospiDD: Math.min(...dd.map((p) => p.kospi)), first: data[0].date, last: last.date };
  }
  function yearlyCompare(points) {
    const data = comparePoints(points), dd = yearDrawdown(data), years = [...new Set(data.map((p) => p.date.slice(0, 4)))];
    return years.map((year) => {
      const part = data.filter((p) => p.date.startsWith(year)), end = part[part.length - 1];
      const start = data.findIndex((p) => p.date === part[0].date);
      const base = start > 0 ? data[start - 1] : part[0];
      const falls = dd.filter((p) => p.date.startsWith(year));
      const bot = (end.bot / base.bot - 1) * 100, kospi = (end.kospi / base.kospi - 1) * 100;
      return { year, bot, kospi, gap: bot - kospi, botDD: Math.min(...falls.map((p) => p.bot)),
        kospiDD: Math.min(...falls.map((p) => p.kospi)), first: part[0].date, last: end.date };
    });
  }
  function compareCutoff(end, period) {
    const date = new Date(`${end}T00:00:00Z`), day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() - (period === '3m' ? 3 : 1));
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, lastDay));
    return date.toISOString().slice(0, 10);
  }
  // ------------------------------------------------------------------ [01-02 사용자 요청] 가동일부터 누적 그래프 · 확대와 축소
  // 보이는 구간을 S.zoom[key] 에 날짜로 기억합니다(5분마다 새 자료가 와도 그대로).
  //   { preset: 'all' | '3m' | '1m' } 또는 { from, to }(날짜 · 비어 있으면 첫날/마지막 날을 계속 따라감)
  const ZOOM_MIN = 5;
  const coarse = () => typeof window === 'object' && !!window.matchMedia && (window.matchMedia('(pointer: coarse)').matches || (navigator.maxTouchPoints > 0 && window.innerWidth < 700));      // 손가락으로 쓰는 기기
  function zoomClamp(n, a, b) {
    const len = Math.max(Math.min(ZOOM_MIN, n) - 1, Math.min(n - 1, Math.round(b - a)));
    const from = Math.max(0, Math.min(n - 1 - len, Math.round(a)));
    return [from, from + len];
  }
  function zoomRange(days, span) {
    const n = days.length, s = span || {};
    if (s.preset === '1m' || s.preset === '3m') {
      const first = days.findIndex((d) => d >= compareCutoff(days[n - 1], s.preset));
      return zoomClamp(n, first < 0 ? 0 : first, n - 1);
    }
    let a = s.from ? days.findIndex((d) => d >= s.from) : 0, b = s.to ? days.length - 1 : n - 1;
    if (s.to) while (b > 0 && days[b] > s.to) b -= 1;
    if (a < 0) a = n - 1;
    return zoomClamp(n, Math.min(a, b), b);
  }
  function zoomKeep(days, a, b) {
    if (a === 0 && b === days.length - 1) return { preset: 'all' };
    return { from: a === 0 ? '' : days[a], to: b === days.length - 1 ? '' : days[b] };
  }
  // times 배로 넓히거나(>1) 좁힘(<1). pivot = 제자리에 둘 지점(0 왼쪽 끝 ~ 1 오른쪽 끝)
  function zoomBy(n, a, b, times, pivot = 1) {
    let len = (b - a) * times;
    if (Math.round(len) === b - a) len = b - a + (times < 1 ? -1 : 1);       // 적어도 하루는 바뀌게
    const at = a + (b - a) * pivot;
    return zoomClamp(n, at - len * pivot, at - len * pivot + len);
  }
  // days = 날짜 목록, draw(a, b, whole) = 그 구간을 그림, mini = 아래 작은 전체 그래프의 선들 [[값…], class]
  function zoomable(key, days, draw, mini) {
    const n = days.length, L = 6, R = 58;
    const host = el('div', { class: 'zoom-host' }), nav = el('div', { class: 'zoom-nav', tabindex: '0', role: 'group',
      'aria-label': '보이는 기간. 왼쪽·오른쪽 화살표로 옮기고 더하기·빼기로 확대·축소, Home 으로 전체' });
    const bar = el('div', { class: 'zoom-bar' });
    let [a, b] = zoomRange(days, S.zoom[key]), queued = false;
    const whole = () => a === 0 && b === n - 1;
    const repaint = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; paint(); }); };
    const move = (from, to) => {
      const [x, y] = zoomClamp(n, from, to);
      if (x === a && y === b) return;
      a = x; b = y; S.zoom[key] = zoomKeep(days, a, b); repaint();
    };
    const by = (times, pivot = b === n - 1 ? 1 : 0.5) => move(...zoomBy(n, a, b, times, pivot));      // 마지막 날이 보이면 그날을 붙잡고
    const pick = (preset) => { S.zoom[key] = { preset }; [a, b] = zoomRange(days, S.zoom[key]); repaint(); };
    const button = (text, attrs, fn) => el('button', { type: 'button', text, ...attrs, onClick: fn });
    const presets = [['all', '처음부터 전체'], ['3m', '3개월'], ['1m', '1개월']].map(([name, text]) => [name, button(text, {}, () => pick(name))]);
    const plus = button('＋', { class: 'zoom-step', 'aria-label': '확대', title: '확대' }, () => by(0.6));
    const minus = button('－', { class: 'zoom-step', 'aria-label': '축소', title: '축소' }, () => by(1 / 0.6));
    put(bar, el('div', { class: 'chips asset-controls', role: 'group', 'aria-label': '그래프 기간' }, presets.map(([, node]) => node)),
      el('div', { class: 'chips asset-controls', role: 'group', 'aria-label': '확대와 축소' }, minus, plus),
      el('span', { class: 'muted zoom-hint', text: coarse() ? '두 손가락으로 벌리면 확대 · 아래 막대를 끌면 이동' : '마우스 휠 = 확대·축소 · 끌기 = 이동 · 두 번 누르기 = 전체' }));
    const frac = (clientX, box) => Math.max(0, Math.min(1, ((clientX - box.left) * (box.width ? chartWidth(host) / box.width : 1) - L) / (chartWidth(host) - L - R)));
    function paint() {
      draw(a, b, whole());
      const span = S.zoom[key] || { preset: 'all' };
      for (const [name, node] of presets) {
        const has = name === 'all' || days[0] <= compareCutoff(days[n - 1], name);
        node.disabled = !has;
        node.setAttribute('aria-pressed', String(span.preset === name || (name === 'all' && whole())));
      }
      plus.disabled = b - a <= Math.min(ZOOM_MIN, n) - 1; minus.disabled = whole();
      host.classList.toggle('zoomed', !whole());
      paintNav();
    }
    // 아래 막대: 전체 기간의 작은 그래프 + 지금 보이는 창(양쪽 손잡이로 늘이고 줄이고, 가운데를 끌어 옮김)
    const NH = 40;
    const nx = (i) => L + (i * (chartWidth(nav) - L - R)) / (n - 1);
    function paintNav() {
      const W = chartWidth(nav), root = svg('svg', { viewBox: `0 0 ${W} ${NH}`, 'aria-hidden': 'true' });
      const all = mini.flatMap(([values]) => values.filter(isNum)), lo = Math.min(...all), hi = Math.max(...all);
      const ny = (v) => 4 + ((hi - v) * (NH - 8)) / (hi - lo || 1);
      for (const [values, klass] of mini) {
        root.append(svg('path', { class: klass, d: values.map((v, i) => [v, i]).filter(([v]) => isNum(v)).map(([v, i], k) => `${k ? 'L' : 'M'}${nx(i).toFixed(1)},${ny(v).toFixed(1)}`).join('') }));
      }
      const x0 = nx(a), x1 = nx(b);
      root.append(svg('rect', { x: L, y: 0, width: Math.max(0, x0 - L), height: NH, class: 'zn-off' }), svg('rect', { x: x1, y: 0, width: Math.max(0, W - R - x1), height: NH, class: 'zn-off' }),
        svg('rect', { x: x0, y: 0.5, width: Math.max(1, x1 - x0), height: NH - 1, class: 'zn-win' }));
      for (const x of [x0, x1]) root.append(svg('rect', { x: x - 4, y: 8, width: 8, height: NH - 16, rx: 3, class: 'zn-grip' }), svg('line', { x1: x, x2: x, y1: 15, y2: NH - 15, class: 'zn-line' }));
      nav.replaceChildren(root);
    }
    let grab = null;
    nav.addEventListener('pointerdown', (ev) => {
      if (ev.button) return;
      const box = nav.getBoundingClientRect(), px = ev.clientX - box.left, x0 = nx(a), x1 = nx(b), reach = ev.pointerType === 'touch' ? 22 : 9;
      const nearL = Math.abs(px - x0), nearR = Math.abs(px - x1);
      const part = Math.min(nearL, nearR) <= reach ? (nearL < nearR || (nearL === nearR && px < x0) ? 'from' : 'to') : 'move';
      const at = frac(ev.clientX, box) * (n - 1);
      if (part === 'move' && (at < a || at > b)) move(at - (b - a) / 2, at + (b - a) / 2);      // 창 밖을 누르면 그곳으로
      grab = { part, at, a, b };
      nav.setPointerCapture(ev.pointerId); nav.focus({ preventScroll: true }); ev.preventDefault();
    });
    nav.addEventListener('pointermove', (ev) => {
      if (!grab) return;
      const at = frac(ev.clientX, nav.getBoundingClientRect()) * (n - 1), least = Math.min(ZOOM_MIN, n) - 1;
      if (grab.part === 'from') move(Math.min(at, grab.b - least), grab.b);
      else if (grab.part === 'to') move(grab.a, Math.max(at, grab.a + least));
      else move(grab.a + at - grab.at, grab.b + at - grab.at);
    });
    for (const name of ['pointerup', 'pointercancel']) nav.addEventListener(name, () => { grab = null; });
    nav.addEventListener('dblclick', () => pick('all'));
    nav.addEventListener('keydown', (ev) => {
      const step = Math.max(1, Math.round((b - a) / 5));
      const act = { ArrowLeft: () => move(a - step, b - step), ArrowRight: () => move(a + step, b + step), '+': () => by(0.6), '=': () => by(0.6), '-': () => by(1 / 0.6), Home: () => pick('all') }[ev.key];
      if (act) { ev.preventDefault(); act(); }
    });
    // 그래프 위: 휠 확대·축소 · 마우스로 끌어 이동 · 두 손가락 확대. 페이지를 굴려 내려오다 그래프가 마우스 밑에 온 것은 확대로 보지 않습니다.
    let moved = 0, drag = null, pinch = null, wheelX = 0;
    const touches = new Map(), plot = () => host.querySelector('svg');
    host.addEventListener('pointermove', (ev) => { if (ev.movementX || ev.movementY) moved = Date.now(); });
    host.addEventListener('wheel', (ev) => {
      const sv = plot();
      if (!sv || ev.ctrlKey || moved <= (S.scrolledAt || 0) || Date.now() - (S.scrolledAt || 0) < 250) return;
      const unit = ev.deltaMode === 1 ? 30 : ev.deltaMode === 2 ? 300 : 1, dx = ev.deltaX * unit, dy = ev.deltaY * unit;
      if (Math.abs(dx) > Math.abs(dy)) {
        if (whole()) return;
        ev.preventDefault(); wheelX += dx * (b - a) / 600;
        const k = Math.trunc(wheelX); if (k) { wheelX -= k; move(a + k, b + k); }
        return;
      }
      if (!dy || (dy > 0 && whole())) return;                     // 더 줄일 것이 없으면 페이지가 그대로 내려갑니다
      ev.preventDefault();
      by(Math.exp(Math.max(-120, Math.min(120, dy)) * 0.0022), frac(ev.clientX, sv.getBoundingClientRect()));
    }, { passive: false });
    const spread = () => { const [p, q] = [...touches.values()]; return { d: Math.max(24, Math.abs(p - q)), mid: (p + q) / 2 }; };
    host.addEventListener('pointerdown', (ev) => {
      if (!plot() || !ev.target.closest('svg')) return;
      if (ev.pointerType === 'touch') {
        touches.set(ev.pointerId, ev.clientX);
        if (touches.size === 2) {
          const s = spread(), f = frac(s.mid, plot().getBoundingClientRect());
          pinch = { d: s.d, len: b - a, at: a + (b - a) * f };
          for (const id of touches.keys()) { try { host.setPointerCapture(id); } catch (err) { /* 이미 뗀 손가락 */ } }
        }
      } else if (!ev.button && !whole()) {
        drag = { x: ev.clientX, a, b, k: (b - a) / Math.max(1, plot().getBoundingClientRect().width * (1 - (L + R) / chartWidth(host))) };
        host.setPointerCapture(ev.pointerId); host.classList.add('dragging');
      }
    });
    host.addEventListener('pointermove', (ev) => {
      if (touches.has(ev.pointerId)) touches.set(ev.pointerId, ev.clientX);
      if (pinch && touches.size === 2) {
        const s = spread(), f = frac(s.mid, plot().getBoundingClientRect()), len = Math.max(ZOOM_MIN - 1, Math.min(n - 1, pinch.len * pinch.d / s.d));
        move(pinch.at - len * f, pinch.at - len * f + len);
      } else if (drag) { const k = (drag.x - ev.clientX) * drag.k; move(drag.a + k, drag.b + k); }
    });
    for (const name of ['pointerup', 'pointercancel']) host.addEventListener(name, (ev) => { touches.delete(ev.pointerId); if (touches.size < 2) pinch = null; drag = null; host.classList.remove('dragging'); });
    host.addEventListener('dblclick', () => { if (!whole()) pick('all'); });
    queueMicrotask(paint);
    return { bar, host, nav };
  }
  // 금액 그래프(계좌 총액 · 평가금액 · 더한 손익)를 확대·축소할 수 있게 감쌈. also(첫날, 끝날) = 같은 기간으로 다른 그래프도 다시 그릴 때
  function zoomLine(key, points, opts, also = null) {
    const pts = (points || []).filter((p) => p && isNum(p.y));
    if (pts.length < 2) { if (also) queueMicrotask(() => also('', '9999')); return [empty('그래프를 그릴 자료가 아직 부족합니다')]; }
    const box = el('div', { class: 'chart' });
    const z = zoomable(key, pts.map((p) => String(p.x)), (a, b, whole) => {
      lineChart(box, pts.slice(a, b + 1), { ...opts, fit: !whole });
      if (also) also(String(pts[a].x), String(pts[b].x));
    }, [[pts.map((p) => p.y), 'series']]);
    put(z.host, box);
    return [z.bar, z.host, z.nav];
  }
  // fit = 확대한 상태: 0%를 억지로 넣지 않고 보이는 값에 세로 축을 맞춤
  function compareChart(host, points, flags, drawdown = false, idx = '코스피', height = 230, fit = false) {
    host.replaceChildren();
    if (points.length < 2) { host.append(empty('그래프를 그릴 자료가 아직 부족합니다')); return; }
    // [12-23 전문 차트] 첫날 = 0% 로 보고 오른쪽 축에 수익률(%)을 씁니다. 두 선 사이는 앞선 쪽 색으로 옅게 칠합니다.
    const W = chartWidth(host), H = drawdown ? 130 : height, L = 6, R = 58, T = 10, B = 22, zero = drawdown ? 0 : 100;
    const ruled = !drawdown && points.filter((p) => isNum(p.rule)).length > 1;
    const values = points.flatMap((p) => (ruled && isNum(p.rule) ? [p.bot, p.kospi, p.rule] : [p.bot, p.kospi]));
    const ticks = fit && !drawdown ? niceTicks(Math.min(...values), Math.max(...values), 4) : niceTicks(Math.min(...values, zero), Math.max(...values, zero), drawdown ? 3 : 4);
    const min = ticks[0], max = ticks[ticks.length - 1], last = points.length - 1, end = points[last];
    const x = (i) => L + i * (W - L - R) / last, y = (v) => T + (max - v) * (H - T - B) / (max - min || 1);
    const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': drawdown ? '처음부터 최고 대비 하락' : `봇 vs ${idx} · 첫날 0%` });
    const box = { W, H, L, R, T, B }, fine = ticks.length > 1 && ticks[1] - ticks[0] < 1 ? 1 : 0, pct = (v, d = fine) => fmtPct(v - zero, d);
    let tb = y(end.bot), tk = y(end.kospi);
    if (Math.abs(tb - tk) < 17) { const mid = (tb + tk) / 2, up = tb <= tk ? -8.5 : 8.5; tb = mid + up; tk = mid - up; }
    plotGrid(root, box, ticks.map((t) => ({ y: y(t), text: pct(t), base: t === zero })), dateTicks(points.map((p) => p.date), W - L - R).map((t) => ({ x: x(t.i), text: t.text })), tb, tk);
    const line = (key) => points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join('');
    const back = (key) => points.map((p, i) => `L${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).reverse().join('');
    const id = chartId();
    if (drawdown) {
      root.append(fadeFill(id, 'dd', true), svg('path', { d: `${line('bot')}L${x(last)},${y(0)}L${L},${y(0)}Z`, fill: `url(#${id})` }));
    } else {
      // 봇이 앞선 구간 = 초록 · 뒤진 구간 = 회색 (지수 선 위/아래로 잘라 칠함)
      const defs = svg('defs');
      for (const [name, edge] of [['a', 0], ['b', H]]) { const clip = svg('clipPath', { id: `${id}${name}` }); clip.append(svg('path', { d: `${line('kospi')}L${x(last)},${edge}L${L},${edge}Z` })); defs.append(clip); }
      root.append(defs, svg('path', { d: `${line('bot')}${back('kospi')}Z`, class: 'band ahead', 'clip-path': `url(#${id}a)` }), svg('path', { d: `${line('bot')}${back('kospi')}Z`, class: 'band behind', 'clip-path': `url(#${id}b)` }));
    }
    if (ruled) root.append(svg('path', { d: points.map((p, i) => [p.rule, i]).filter(([v]) => isNum(v)).map(([v, i], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(''), class: 'rule-series' }));
    root.append(svg('path', { d: line('kospi'), class: 'index-series' }), svg('path', { d: line('bot'), class: drawdown ? 'dd-line' : 'series' }));
    if (!drawdown && fit && (W - L - R) / last >= 9) points.forEach((p, i) => root.append(svg('circle', { cx: x(i), cy: y(p.kospi), r: 2, class: 'day-dot index' }), svg('circle', { cx: x(i), cy: y(p.bot), r: 2.6, class: 'day-dot' })));      // 확대하면 하루하루 점으로
    points.forEach((p, i) => { if (flags[p.date]) root.append(svg('path', { d: `M${x(i).toFixed(1)},${H - B - 7}l4,7h-8Z`, class: 'flow-flag' })); });     // 예산 변경·입출금 날은 아래 축에 작은 세모
    axisTag(root, box, tk, pct(end.kospi, 1), 'index'); axisTag(root, box, tb, pct(end.bot, 1), drawdown ? 'down' : 'main');
    const cross = crossHair(root, box), read = el('div', { class: 'readout' });
    const say = (i) => {
      const p = points[i];
      read.replaceChildren();
      put(read, el('b', { text: p.date.slice(2) }), el('span', { class: `m ${drawdown ? 'kd' : 'kbot'}`, text: `봇 ${pct(p.bot, 1)}` }), el('span', { class: 'm kidx', text: `${idx} ${pct(p.kospi, 1)}` }),
        ruled && isNum(p.rule) ? el('span', { class: 'm krule', text: `같은 규칙 가상 ${pct(p.rule, 1)}` }) : null,
        drawdown ? null : el('span', { text: `봇이 ${gapText(p.bot - p.kospi, '')}` }),
        !drawdown && isNum(p.db) ? el('span', { class: 'muted', text: `그날 봇 ${fmtPct(p.db, 1)} · ${idx} ${fmtPct(p.dk, 1)}` }) : null, flags[p.date] ? el('span', { class: 'flag-text', text: `▲ ${flags[p.date]}` }) : null);
    };
    say(last);
    trackPointer(root, box, (px, py) => {
      if (px === null) { cross.hide(); say(last); return; }
      const i = Math.max(0, Math.min(last, Math.round((px - L) * last / (W - L - R))));
      cross.show(x(i), py, pct(max - (py - T) * (max - min) / (H - T - B), 1), points[i].date.slice(5), y(points[i].bot)); say(i);
    });
    host.append(root, read);
    if (drawdown) {
      const worst = points.reduce((a, p) => p.bot < a.bot ? p : a);
      const indexWorst = points.reduce((a, p) => p.kospi < a.kospi ? p : a);
      put(host, el('div', { class: 'drawdown-caption', text: `보이는 기간 · 봇 ${fmtPct(Math.abs(worst.bot), 1)} 하락 (${worst.date.slice(5)}) · ${idx} ${fmtPct(Math.abs(indexWorst.kospi), 1)} 하락 (${indexWorst.date.slice(5)})` }));
    }
  }
  // [11-03] 봇 vs 지수 카드(국내 코스피 · 미국 S&P500 공용).
  //   o = { title, points, idx, mode: S 의 상태 이름, sub, note, other: { label, note, points, currency, label2 } }
  function compareCard(o) {
    const data = comparePoints(o.points), body = el('div', { class: 'asset-compare' });
    const article = card(o.title, o.sub, body);
    const flags = flowFlags(data);
    const draw = () => {
      body.replaceChildren();
      const mode = el('div', { class: 'chips asset-controls', role: 'group', 'aria-label': '자산 차트 종류' });
      for (const [key, name] of [['bot', o.title], ['account', o.other.label]]) {
        put(mode, el('button', { type: 'button', text: name, 'aria-pressed': String(S[o.mode] === key), onClick: () => { S[o.mode] = key; draw(); } }));
      }
      put(body, mode);
      if (S[o.mode] === 'account') {
        put(body, el('div', { class: 'chart-note', text: o.other.note }), ...zoomLine(`${o.mode}-account`, o.other.points, { currency: o.other.currency, label: o.other.label2 }));
        return;
      }
      if (data.length < 2) { put(body, empty('그래프를 그릴 자료가 아직 부족합니다')); return; }
      // [01-02 사용자 요청] 늘 가동 첫 기록부터 쌓인 수익률로 그리고, 확대·축소로 자세히 봅니다(확대해도 기준은 첫날 그대로).
      const normalized = cumulative(data), last = normalized[normalized.length - 1], falls = launchDrawdown(data);
      const ruled = isNum(last.rule);
      const host = el('div', { class: 'chart' }), ddHost = el('div', { class: 'chart' }), part = el('div', { class: 'compare-summary zoom-part' });
      const zoom = zoomable(o.mode, normalized.map((p) => p.date), (a, b, whole) => {
        const shown = normalized.slice(a, b + 1), p = shown[0], q = shown[shown.length - 1], bot = (q.bot / p.bot - 1) * 100, index = (q.kospi / p.kospi - 1) * 100;
        part.replaceChildren();
        put(part, whole ? null : el('b', { text: `보이는 기간만 ${p.date.slice(5)}~${q.date.slice(5)}` }), whole ? null : ` · 봇 ${fmtPct(bot, 1)} · ${o.idx} ${fmtPct(index, 1)} · 봇이 ${gapText(bot - index, '')}`);
        part.hidden = whole;
        compareChart(host, shown, flags, false, o.idx, 250, !whole); compareChart(ddHost, falls.slice(a, b + 1), {}, true, o.idx);
      }, [[normalized.map((p) => p.kospi), 'index-series'], [normalized.map((p) => p.bot), 'series']]);
      put(zoom.host, host);
      put(body, zoom.bar, el('div', { class: 'compare-summary' }, el('b', { text: `${o.since || data[0].date}부터 누적` }), ` · 봇 ${fmtPct(last.bot - 100, 1)} · ${o.idx} ${fmtPct(last.kospi - 100, 1)} · 봇이 ${gapText(last.bot - last.kospi, '')}`),
        ruled ? el('div', { class: 'compare-summary', text: `같은 규칙 가상계좌 ${fmtPct(last.rule - 100, 1)} · 봇이 ${gapText(last.bot - last.rule, '')}` }) : null,
        o.note ? el('div', { class: 'chart-note', text: o.note }) : null,
        ruled && o.ruleNote ? el('div', { class: 'chart-note', text: o.ruleNote }) : null,
        zoom.host, zoom.nav, part, el('div', { class: 'legend compare-legend' }, el('span', { class: 'bot-value', text: '━ 봇' }), el('span', { class: 'index-value', text: `━ ${o.idx}` }),
          ruled ? el('span', { class: 'rule-value', text: '┅ 같은 규칙 가상계좌' }) : null,
          el('span', { class: 'muted', text: '첫날 = 0%' }), Object.keys(flags).length ? el('span', { class: 'muted', text: '▲ 돈을 넣거나 뺀 날' }) : null),
        el('div', { class: 'chart-note', text: '처음부터 지금까지 가장 높았던 때보다 얼마나 내려왔나' }), ddHost,
        el('div', { class: 'yearly-compare' }, dense([
          { label: '기간', lead: true, cell: (r) => (/^\d{4}$/.test(r.year) ? `${r.year}년` : r.year) },
          { label: '봇 수익률', right: true, cell: (r) => fmtPct(r.bot, 1) },
          { label: o.idx, right: true, cell: (r) => fmtPct(r.kospi, 1) },
          { label: '차이', right: true, cell: (r) => gapText(r.gap, '') },
          { label: '봇 최대 하락', right: true, cell: (r) => `${fmtPct(Math.abs(r.botDD), 1)} 하락` },
          { label: `${o.idx} 최대 하락`, right: true, cell: (r) => `${fmtPct(Math.abs(r.kospiDD), 1)} 하락` },
        ], [totalCompare(data), ...yearlyCompare(data)])),
        el('div', { class: 'chart-note', text: `기록 기간 ${data[0].date} ~ ${data[data.length - 1].date} · 연도 줄의 최대 하락은 그 해 안에서 계산` }));
    };
    draw();
    return article;
  }
  function assetCompareCard(kr) {
    const adjusted = (kr.vs_index || []).some((p) => p && 'flow' in p);
    const first = (comparePoints(kr.vs_index)[0] || {}).date || '', ran = ((kr.equity || [])[0] || {}).date || '';
    return compareCard({ title: '봇과 코스피 비교', points: kr.vs_index, idx: '코스피', mode: 'assetMode', since: first ? `봇 몫을 기록한 첫날(${first})` : null,
      sub: adjusted ? '넣고 뺀 돈은 빼고 계산' : '입출금 자동 보정 없음',
      note: [adjusted ? '봇 수익률은 돈을 넣거나 뺀 영향을 빼고 계산합니다(▲ 표시 날)' : '',
        ran && first && ran < first ? `프로그램은 ${ran.slice(5)}부터 돌았지만, 그때는 직접 산 종목과 봇 몫을 나눠 적지 않아 ${first.slice(5)}부터 그립니다` : ''].filter(Boolean).join(' · ') || null,
      ruleNote: '가상계좌 = 봇과 같은 규칙을 1,000만원으로 돌린 계산(12-16 전은 바로 앞 규칙). 금액이 달라 봇과 똑같지는 않습니다',
      other: { label: '계좌 총액', note: '입금과 직접 산 종목까지 모두 합친 금액이라 봇 성적이 아닙니다', currency: 'KRW', label2: '계좌 자산',
        points: (kr.equity || []).map((p) => ({ x: p.date, y: p.value })) } });
  }

  // 조밀한 표. cols = [{key, label, right, lead, cell}]
  function dense(cols, rows, { onPick = null, selected = null, key = null } = {}) {
    return el('div', { class: 'table-wrap' }, el('table', { class: 'dense' },
      el('thead', {}, el('tr', {}, cols.map((c) => el('th', { class: `${c.right ? 'r' : ''}${c.lead ? ' lead' : ''}${c.wide ? ' wide-only' : ''}`, text: c.label })))),
      el('tbody', {}, rows.map((row) => {
        const id = key ? key(row) : null;
        return el('tr', {
          class: onPick ? 'pickable' : '', 'aria-selected': id && selected === id ? 'true' : null,
          onClick: onPick ? () => onPick(row) : null,
        }, cols.map((c) => {
          const value = c.cell(row);
          // [11-03] c.wide = 휴대폰(좁은 화면)에서는 숨기는 칸(예: 미국 회사 이름 — 티커로 충분)
          const node = el('td', { class: `${c.right ? 'r' : ''}${c.lead ? ' lead' : ''}${c.wide ? ' wide-only' : ''}${c.tone ? ' ' + (c.tone(row) || '') : ''}` });
          // 배열로 오는 칸(칩 + 이름 같은)에는 null 이 섞입니다. put 이 걸러 줍니다.
          put(node, Array.isArray(value) ? value : [value === null || value === undefined ? '—' : value]);
          return node;
        }));
      }))));
  }
  const chip = (text, kind = '') => (text ? el('span', { class: `chip ${kind}`, text }) : null);

  // [12-23] 작은 흐름선: 이미 발행되는 일봉(d.bars)의 종가 60개. 색은 60일 동안 오른 것(빨강) · 내린 것(파랑). 점선 = 매도선.
  const closesOf = (d, id, n = 60) => ((((d.bars || {})[id] || {}).bars) || []).slice(-n).map((r) => r[4]).filter(isNum);
  function spark(values, { w = 92, h = 20, level = null } = {}) {
    if (!values || values.length < 5) return null;
    const show = isNum(level) && level > 0;
    let min = Math.min(...values), max = Math.max(...values);
    if (show && level < min && level > min * 0.7) min = level;
    const x = (i) => 1 + (i * (w - 6)) / (values.length - 1), y = (v) => 2 + ((max - v) * (h - 4)) / (max - min || 1);
    const rate = (values[values.length - 1] / values[0] - 1) * 100, tone = rate >= 0 ? 'up' : 'down';
    const root = svg('svg', { viewBox: `0 0 ${w} ${h}`, width: w, height: h, class: `spark ${tone}`, role: 'img', 'aria-label': `최근 ${values.length}거래일 ${fmtPct(rate, 1)}` });
    if (show && level >= min && level <= max) root.append(svg('line', { x1: 0, x2: w - 4, y1: y(level), y2: y(level), class: 'spark-stop' }));
    root.append(svg('path', { d: values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('') }),
      svg('circle', { cx: x(values.length - 1), cy: y(values[values.length - 1]), r: 2 }));
    return root;
  }
  // [12-23] 이름 자리에 종목코드만 온 줄(못 산 종목 등)은 같은 자료 안의 이름으로 바꿔 보여 줍니다(발행 자료는 그대로).
  function fillNames(d) {
    const names = new Map();
    const learn = (symbol, name) => { if (symbol && name && name !== symbol && !names.has(symbol)) names.set(symbol, name); };
    for (const [id, b] of Object.entries(d.bars || {})) learn(id.split(':')[1], (b || {}).name);
    const h1 = d.kr_h1 || {}, kr = (d.rank_now || {}).kr || {};
    const lists = [h1.top, h1.buy, h1.sell, h1.left, kr.rows, kr.held, (d.kr || {}).holdings].filter(Array.isArray);
    const more = ((d.paper || {}).accounts || []).map((x) => x.holdings).concat([(((d.performance || {}).KR) || {}).trades]).filter(Array.isArray);   // 이미 판 종목 이름
    for (const rows of lists.concat(more)) for (const r of rows) if (r && typeof r === 'object') learn(r.symbol, r.name);
    const t = d.today || {};
    for (const rows of lists.concat([t.urgent, t.waiting, t.skipped].filter(Array.isArray))) {
      for (const r of rows) if (r && typeof r === 'object' && r.symbol && (!r.name || r.name === r.symbol) && names.has(r.symbol)) r.name = names.get(r.symbol);
    }
    return d;
  }
  // [12-23] 여러 계좌를 한 그래프로: 모두 있는 첫날 = 100. 색은 계좌마다 고정(순서가 바뀌어도 그대로).
  function multiChart(host, series, { height = 210, legend = true, label = '가상계좌 비교 · 처음 넣은 돈 대비', note = '처음 넣은 돈 = 0%' } = {}) {
    host.replaceChildren();
    const days = [...new Set(series.flatMap((s) => s.points.map((p) => p[0])))].sort();
    const from = series.map((s) => s.points[0][0]).sort().pop();
    const axis = days.filter((x) => x >= from);
    if (axis.length < 2) { host.append(empty('그래프를 그릴 자료가 아직 부족합니다')); return; }
    const lines = series.map((s) => {
      const at = new Map(s.points); let last = null;
      const raw = axis.map((x) => { if (isNum(at.get(x))) last = at.get(x); return last; });
      const base = isNum(s.seed) && s.seed > 0 ? s.seed : raw.find(isNum);   // 시작 자본 기준이라 표의 수익률과 끝값이 같습니다
      return { ...s, v: raw.map((q) => (isNum(q) ? (q / base) * 100 : null)) };
    });
    const W = chartWidth(host), H = height, L = 6, R = 58, T = 10, B = 22, last = axis.length - 1, box = { W, H, L, R, T, B };
    const all = lines.flatMap((s) => s.v).filter(isNum);
    const ticks = niceTicks(Math.min(...all, 100), Math.max(...all, 100)), min = ticks[0], max = ticks[ticks.length - 1];
    const x = (i) => L + (i * (W - L - R)) / last, y = (v) => T + ((max - v) * (H - T - B)) / (max - min || 1);
    const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': label });
    const ends = lines.map((s) => ({ s, y: y(s.v[last]) })).sort((a, b) => a.y - b.y);
    ends.forEach((e, i) => { if (i && e.y < ends[i - 1].y + 17) e.y = ends[i - 1].y + 17; });
    const over = ends.length ? ends[ends.length - 1].y - (H - B - 4) : 0;
    if (over > 0) ends.forEach((e) => { e.y -= over; });
    plotGrid(root, box, ticks.map((t) => ({ y: y(t), text: fmtPct(t - 100, 0), base: t === 100 })), dateTicks(axis, W - L - R).map((t) => ({ x: x(t.i), text: t.text })), ...ends.map((e) => e.y));
    lines.forEach((s) => root.append(svg('path', { d: s.v.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(''), class: `multi s${s.slot}` })));
    ends.forEach((e) => axisTag(root, box, e.y, fmtPct(e.s.v[last] - 100, 1), `s${e.s.slot}`));
    const cross = crossHair(root, box), read = el('div', { class: 'readout' });
    const say = (i) => { read.replaceChildren(); put(read, el('b', { text: axis[i].slice(2) }), lines.map((s) => el('span', { class: `m s${s.slot}`, text: `${s.name} ${fmtPct(s.v[i] - 100, 1)}` }))); };
    say(last);
    trackPointer(root, box, (px, py) => {
      if (px === null) { cross.hide(); say(last); return; }
      const i = Math.max(0, Math.min(last, Math.round(((px - L) * last) / (W - L - R))));
      cross.show(x(i), py, fmtPct(max - ((py - T) * (max - min)) / (H - T - B) - 100, 1), axis[i].slice(5)); say(i);
    });
    host.append(root, read);
    if (legend) put(host, el('div', { class: 'legend' }, lines.map((s) => el('span', {}, el('i', { class: `line s${s.slot}` }), ` ${s.name}`)), el('span', { class: 'muted', text: note })));
  }

  // [12-23] 규칙별 손익: 이름 줄과 막대 줄을 나눠 글자가 막대·숫자와 겹치지 않게 하고, 막대는 모두 왼쪽에서 시작합니다(이익 빨강 · 손실 파랑).
  function hBars(host, rows, currency) {
    host.replaceChildren();
    const data = rows.filter((r) => isNum(r.value));
    if (!data.length) { host.append(empty('확인된 손익이 있는 매도가 없습니다')); return; }
    const W = chartWidth(host), rowH = 42, T = 4, tail = 84;
    const H = T + data.length * rowH;
    const top = Math.max(...data.map((r) => Math.abs(r.value)), 1);
    const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '규칙별 손익' });
    data.forEach((r, i) => {
      const y0 = T + i * rowH, w = Math.max(2, (Math.abs(r.value) / top) * (W - tail)), bh = 12, r4 = Math.min(4, w / 2);
      const line = svg('text', { x: 0, y: y0 + 13 });
      line.append(svg('tspan', { class: 'label-ink' }, r.name.length > 14 ? r.name.slice(0, 13) + '…' : r.name), svg('tspan', { dx: 8 }, r.sub));
      root.append(line);
      root.append(svg('path', { d: `M0,${y0 + 20}h${w - r4}a${r4},${r4} 0 0 1 ${r4},${r4}v${bh - 2 * r4}a${r4},${r4} 0 0 1 -${r4},${r4}h-${w - r4}z`, class: r.value >= 0 ? 'bar-up' : 'bar-down' }));
      const full = currency === 'USD' ? fmtUsd(r.value) : fmtNum(r.value, 0);
      root.append(svg('text', { x: w + 7, y: y0 + 30, class: 'value-ink' }, full.length <= 10 ? full : fmtCompact(r.value, currency)));
      const hit = svg('rect', { x: 0, y: y0, width: W, height: rowH, class: 'hit' });
      hit.addEventListener('pointermove', (ev) => showTip(ev, fmtMoney(r.value, currency), `${r.name} · ${r.sub}`));
      hit.addEventListener('pointerleave', hideTip);
      root.append(hit);
    });
    host.append(root);
  }
  function hexToRgb(hex) {
    const m = hex.replace('#', '').match(/^([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    return m ? m.slice(1).map((h) => parseInt(h, 16)) : [128, 128, 128];
  }
  function divergingColor(value, maxAbs) {
    if (!isNum(value)) return css('--surface-2');
    const mid = hexToRgb(css('--mid'));
    const pole = hexToRgb(css(value >= 0 ? '--up' : '--down'));
    const t = maxAbs > 0 ? Math.min(1, Math.sqrt(Math.abs(value) / maxAbs)) : 0;
    const k = 0.15 + 0.85 * t;
    const mix = mid.map((c, i) => Math.round(c + (pole[i] - c) * (value === 0 ? 0 : k)));
    return `rgb(${mix.join(',')})`;
  }
  function inkOn(color) {
    const [r, g, b] = color.match(/\d+/g).map(Number);
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    return lum > 0.6 ? '#0b0b0b' : '#ffffff';
  }
  function inkOnAny(color) {
    return inkOn(color.startsWith('#') ? `rgb(${hexToRgb(color).join(',')})` : color);
  }
  function heatGrid(host, cells, { cols, rows, rowLabels = [], colLabels = [], currency, cellH = 30, showValues = false }) {
    host.replaceChildren();
    const W = chartWidth(host), L = rowLabels.length ? 26 : 0, T = colLabels.length ? 16 : 0;
    const cw = (W - L) / cols;
    const H = T + rows * cellH;
    const maxAbs = Math.max(0, ...cells.filter((c) => isNum(c.value)).map((c) => Math.abs(c.value)));
    const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '손익 달력' });
    rowLabels.forEach((t, r) => root.append(svg('text', { x: 0, y: T + r * cellH + cellH / 2 + 4 }, t)));
    colLabels.forEach((t, c) => { if (t) root.append(svg('text', { x: L + c * cw + 2, y: 11 }, t)); });
    for (const c of cells) {
      const fill = c.blank ? 'transparent' : divergingColor(c.value, maxAbs);
      const rect = svg('rect', { x: L + c.col * cw, y: T + c.row * cellH, width: Math.max(1, cw), height: cellH, rx: 4, class: 'cell', fill });
      root.append(rect);
      const ink = c.blank ? '' : `fill:${isNum(c.value) ? inkOnAny(fill) : css('--muted')}`;
      if (c.top) root.append(svg('text', { x: L + c.col * cw + 6, y: T + c.row * cellH + 14, style: ink + ';opacity:.8' }, c.top));
      if (!c.blank && showValues && isNum(c.value) && c.value !== 0) {
        const text = fmtCompact(c.value, currency);
        if (text.length * 7 + 8 < cw) root.append(svg('text', { x: L + c.col * cw + cw / 2, y: T + c.row * cellH + cellH - 9, 'text-anchor': 'middle', class: 'value-ink', style: ink }, text));
      }
      if (!c.blank) {
        rect.addEventListener('pointermove', (ev) => showTip(ev, isNum(c.value) ? fmtMoney(c.value, currency) : '매도 없음', c.label));
        rect.addEventListener('pointerleave', hideTip);
      }
    }
    host.append(root);
  }
  function rampLegend(currency) {
    const steps = [-1, -0.5, 0, 0.5, 1].map((t) => divergingColor(t, 1));
    return el('div', { class: 'legend' }, '손실', el('span', { class: 'ramp' }, steps.map((c) => el('i', { style: `background:${c}` }))), '이익',
      el('span', { text: currency === 'USD' ? '(USD)' : '(원)' }));
  }

  // ------------------------------------------------------------------ 화면: 홈
  function statusPills(d) {
    const kr = d.kr || {}, us = d.us || {}, rules = d.rules || {};
    // [09-28 화면 정리] 혼합1은 예전 국면 점수를 쓰지 않습니다.
    // [10-07] 국내도 시장 필터가 있습니다(10-01 결정: 주간 점검 날 코스피 < 60일선이면 그 주 신규 매수 멈춤).
    //   판정은 주간 점검 때 장부(kr_h1_book.json)에 남긴 값을 그대로 씁니다. 미국은 동일가중 지수 100일선 필터.
    const mk = rules.kr_h1 ? krMarket(d.kr_h1, (d.rank_now || {}).kr) : null;
    // [12-17 W1] 국내·미국 매매 켜짐/꺼짐은 맨 위 요약 바에 늘 보이므로 여기서는 시장 필터만 둡니다.
    return el('div', { class: 'pills' },
      rules.kr_h1 ? (mk ? el('span', { class: `pill ${mk.state === 'block' ? 'paused' : mk.state === 'ok' ? 'on' : ''}`, title: mk.text }, el('span', { class: 'dot' }), mk.short) : null)
        : el('span', { class: 'pill' }, `국내 국면 ${isNum(kr.regime) ? kr.regime : '?'}/3`),
      rules.us_h1 ? usMarketPill(us) : el('span', { class: 'pill' }, `미국 국면 ${isNum(us.regime) ? us.regime : '?'}/2`));
  }
  // [10-07] 국내 시장 필터 판정(주간 점검 때 장부에 남긴 값). 모르면 null.
  //   { state: 'ok' | 'block' | 'off', short: 알약 글자, text: '코스피 … → 이번 주 새로 삼', when: '10-05 점검' }
  function krMarket(plan, today = null) {
    if (!plan || !plan.week) return null;
    let when = plan.day ? `${String(plan.day).slice(5)} 점검` : '';
    if (plan.market_days === 0) return { state: 'off', short: '국내 새 매수 가능', text: '코스피와 관계없이 새로 삽니다', when };
    if (plan.market_block !== true && plan.market_block !== false) return null;     // 10-01 이전 장부
    const block = plan.market_block;
    let where = plan.market || '';
    if (isNum(plan.market_index) && isNum(plan.market_ma) && isNum(plan.market_gap)) {
      where = `코스피 ${fmtNum(plan.market_index, 0)}, ${plan.market_ma_days}일선 ${fmtNum(plan.market_ma, 0)}보다 `
        + `${fmtPct(Math.abs(plan.market_gap), 1)} ${plan.market_gap >= 0 ? '위' : '아래'}`;
    }
    // [11-04] VKOSPI 공포 구간이면 코스피가 일선 아래여도 새로 삼(필터 해제). vk = 지금 상태(다음 종가 매매 기준)
    const vk = plan.vkospi && typeof plan.vkospi === 'object' ? plan.vkospi : null;
    const released = !block && plan.market_release === true;
    // [12-22] 해제 한도(60거래일)가 지나 해제가 끝났으면: 해제로 사던 주라도 이제 새로 사지 않음
    const over = !!vk && vk.on === false && vk.expired === true;
    const ended = released && over;
    const verdict = ended ? '코스피가 약해 새로 사지 않음 (파는 것은 그대로)' : block ? (vk && vk.on === true ? '점검 때는 새로 사지 않음' : '코스피가 약해 이번 주는 새로 사지 않음 (파는 것은 그대로)')
      : released ? '코스피가 약하지만 공포지수가 높아 예외로 새로 삼' : '이번 주 새로 삼';
    // [11-03 웹 고도화 5] 점검 날 값과 함께 오늘(순위 저장 때) 값 · 막힌 주면 주중 회복 매수까지 남은 폭
    let now = '';
    const t = today || {};
    if (t.day && plan.day && t.day > plan.day && isNum(t.market_index) && isNum(t.market_ma) && isNum(t.market_gap)) {
      where = `코스피 ${fmtNum(t.market_index, 0)}, ${t.market_ma_days || plan.market_ma_days}일선 ${fmtNum(t.market_ma, 0)}보다 `      // [12-28] 점검 날 값 대신 가장 최근 값 하나만
        + `${fmtPct(Math.abs(t.market_gap), 1)} ${t.market_gap >= 0 ? '위' : '아래'}(${String(t.day).slice(5)})`;
      when = '';                                          // 가장 최근 값으로 적었으니 점검 날은 붙이지 않음
      if ((block || ended) && !(vk && vk.on)) now += t.market_gap >= 0 ? ' · 회복해서 다음 매매(15:18)부터 다시 삼'
        : ` · ${fmtPct((t.market_ma / t.market_index - 1) * 100, 1)} 더 오르면 다시 삼`;
    }
    if (vk && isNum(vk.value)) {
      const vd = vk.date ? `(${String(vk.date).slice(5)})` : '';
      now += vk.on
        ? ` · 공포지수(VKOSPI) ${fmtNum(vk.value, 1)}${vd}로 높아 예외로 삼${block ? '(다음 매매부터)' : ''}`
          + (isNum(vk.lo) ? ` · ${fmtNum(vk.lo, 0)} 밑이면 예외 끝` : '')
        : over ? ` · 공포지수(VKOSPI) ${fmtNum(vk.value, 1)}${vd}로 높지만 예외 기간 ${isNum(vk.max_days) ? fmtNum(vk.max_days, 0) : '60'}거래일이 끝남`
        : ` · 공포지수(VKOSPI) ${fmtNum(vk.value, 1)}${vd}` + (isNum(vk.hi) ? ` · ${fmtNum(vk.hi, 0)} 넘으면 예외로 삼` : '');
    }
    const open = !ended && (!block || (vk && vk.on === true));
    return { state: !open ? 'block' : 'ok',
             short: `국내 새 매수 ${ended ? '멈춤' : released || (block && open) ? '가능(공포지수 예외)' : block ? '멈춤' : '가능'}`,
             // [12-28] 멈춤이면 머리말이 이미 '새 매수 멈춤' 이라 까닭(코스피 위치)과 언제 풀리는지만
             text: !open && where ? `${where}${now} · 파는 것은 그대로` : (where ? `${where} → ${verdict}` : verdict) + now, when };
  }
  function krMarketLine(plan, today = null) {
    const mk = krMarket(plan, today);
    if (!mk) return null;
    return el('div', { class: `mline ${mk.state}` }, el('span', { class: 'dot', 'aria-hidden': 'true' }),
      el('span', {}, el('b', { text: mk.state === 'block' ? '국내 새 매수 멈춤' : '국내 새 매수 가능' }), ` · ${mk.text}`, mk.when ? [' · ', el('span', { class: 'muted nowrap', text: mk.when })] : null));
  }
  // 다음 국내 종가 매매 시각. 주말을 건너뛰고, 오늘이 휴장일인지는 PC 프로그램이 달력으로 확인한 값(openToday)을 씁니다.
  // 다음 거래일은 PC 가 캘린더로 보내 주면(kr_day) 그 날짜, 없으면 평일로 봅니다.
  function nextClose(hm, openToday = null, kd = null) {
    const now = kstNow();
    const nd = kd && kd.next_day > now.date ? new Date(`${kd.next_day}T00:00:00Z`) : null;      // [01-02] PC 가 캘린더로 안 다음 거래일
    const day = new Date(`${now.date}T00:00:00Z`);
    const wd = day.getUTCDay();
    if (wd >= 1 && wd <= 5 && now.hm < hm && openToday !== false) return `오늘 ${hm}`;
    if (nd) return `${kd.next_day.slice(5)}(${'일월화수목금토'[nd.getUTCDay()]}) ${hm}`;
    do { day.setUTCDate(day.getUTCDate() + 1); } while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
    return `${day.toISOString().slice(5, 10)}(${'일월화수목금토'[day.getUTCDay()]}) ${hm}`;
  }
  // [01-02 사용자 요청] 국내 휴장일이면 홈과 국내 시트에 '국내 휴장 · 다음 개장 …', 늦게 여는 날이면 그 시각. 오늘 보낸 자료일 때만.
  const krDay = (d) => ((d.generated_at || '').slice(0, 10) === kstNow().date ? (d.status || {}).kr_day || null : null);
  const krClosed = (d) => !!(krDay(d) || {}).closed;
  function krDayLine(d) {
    const text = (krDay(d) || {}).text;
    return text ? el('div', { class: 'mline kr-day' }, el('span', { class: 'dot', 'aria-hidden': 'true' }), el('span', { text })) : null;
  }
  const stampText = (iso, today) => (String(iso).slice(0, 10) === today ? String(iso).slice(11, 16) : `${String(iso).slice(5, 10)} ${String(iso).slice(11, 16)}`);
  // [10-07 P1] 국내 매매가 꺼져 있으면 홈 맨 위에 가장 크게 보여 줍니다(재시작 뒤 /kr_on 을 잊는 일이 잦음).
  function krOffAlert(d) {
    const st = d.status || {};
    if (st.kr_trading !== false) return null;
    const today = kstNow().date;
    const off = Date.parse(st.kr_off_since), start = Date.parse(st.started_at);
    const grace = Math.max(600, (d.interval_sec || 300) * 2) * 1000;
    let since = '';
    if (Number.isFinite(off) && Number.isFinite(start) && off - start <= grace) since = `프로그램 재시작(${stampText(st.started_at, today)}) 뒤 아직 켜지 않음`;
    else if (Number.isFinite(off)) since = `${stampText(st.kr_off_since, today)}쯤부터 꺼짐`;
    const context = [since, `다음 종가 매매 ${nextClose(st.close_time || '15:18', (d.generated_at || '').slice(0, 10) === today ? st.kr_trading_day : null, (d.generated_at || '').slice(0, 10) === today ? st.kr_day : null)}`].filter(Boolean).join(' · ');
    const us = st.us_trading ? [st.us_auto ? '미국은 켜짐(자동)' : '미국은 켜짐']
      : ['미국도 꺼짐 · ', el('kbd', { text: '/us_on' })];
    return alertBox('warn kroff', '국내 매매 꺼짐',
      el('div', { class: 'alert-line', text: context }),
      el('div', { class: 'alert-line' }, el('span', { class: 'alert-do' }, '켜기: 텔레그램 ', el('kbd', { text: '/kr_on' })), ' · ', ...us));
  }
  // [10-07 P1] 총자산 아래 '오늘' 한 줄: 계좌 vs 코스피, 오늘 실현손익, 매도·매수 건수, 비용.
  function todayLine(d) {
    const t = d.kr_today;
    if (!t || !t.date) return null;
    const trades = (t.sells || 0) + (t.buys || 0);
    const showRate = isNum(t.rate) && (isNum(t.kospi) || trades > 0);     // 휴장일엔 0% 를 굳이 보이지 않습니다
    if (!showRate && !trades) return null;
    const seg = (label, value, tone = '') => el('span', { class: 'tl-seg' }, el('span', { class: 'k', text: label }), ' ', el('b', { class: `num ${tone}`, text: value }));
    const head = el('span', { class: 'tl-head', text: t.date === kstNow().date ? '오늘' : String(t.date).slice(5) });
    const first = [];
    if (showRate) {
      // [11-03 웹 고도화 4] 계좌의 대부분은 직접 보유라, 봇(운용자산)과 계좌를 나눠 코스피와 비교합니다.
      if (isNum(t.bot_rate)) {
        first.push(seg('봇', `${fmtPct(t.bot_rate, 2)}${isNum(t.bot_change) ? ` (${fmtWon(t.bot_change)})` : ''}`, cls(t.bot_rate)));
        if (isNum(t.kospi)) first.push(seg('코스피', fmtPct(t.kospi, 2), cls(t.kospi)));
        if (isNum(t.bot_gap)) first.push(seg('코스피와 차이', gapText(t.bot_gap, ''), cls(t.bot_gap)));
        first.push(seg(t.base === 'stocks' ? '직접 산 것까지' : '직접 산 것까지', `${fmtPct(t.rate, 2)}${isNum(t.change) ? ` (${fmtWon(t.change)})` : ''}`, cls(t.rate)));
      } else {
        first.push(seg(t.base === 'stocks' ? '내 계좌' : '내 계좌', `${fmtPct(t.rate, 2)}${isNum(t.change) ? ` (${fmtWon(t.change)})` : ''}`, cls(t.rate)));
        if (isNum(t.kospi)) first.push(seg('코스피', fmtPct(t.kospi, 2), cls(t.kospi)));
        if (isNum(t.gap)) first.push(seg('코스피와 차이 (계좌 기준)', gapText(t.gap, ''), cls(t.gap)));
      }
    }
    const second = [];
    if (t.known > 0 && isNum(t.realized)) second.push(seg('오늘 판 손익', fmtWon(t.realized), cls(t.realized)));
    if (trades) second.push(seg('매매', `${fmtNum(t.sells || 0)}번 팔고 ${fmtNum(t.buys || 0)}번 삼`));
    if (isNum(t.cost) && t.cost > 0) second.push(seg('수수료·세금', fmtWon(t.cost)));
    return el('div', { class: 'today-line' }, head,
      first.length ? el('div', { class: 'tl-row' }, first) : null,
      second.length ? el('div', { class: 'tl-row' }, second) : null);
  }
  function usMarketPill(us) {
    // [09-29 로그 점검] 시장 필터를 끈 상태(US_H1_MARKET_FILTER=False)에서는 지수가 100일선 아래여도
    // 새로 삽니다. 지수 위치(market_now)만 보고 '멈춤' 이라 쓰면 틀립니다 → 계획의 실제 판정(market_ok)을 씁니다.
    const h1 = us.h1 || {};
    if (h1.market_filter === false) return el('span', { class: 'pill on', title: '미국은 시장이 약해도 새로 삽니다. 대신 공포지수(VIX)에 따라 주식 비중을 바꿉니다.' }, el('span', { class: 'dot' }), '미국 새 매수 가능');
    const ok = h1.market_ok;
    return el('span', { class: 'pill', title: h1.market_desc || '' },
      `미국 새 매수 ${ok === true ? '가능' : ok === false ? '멈춤' : '?'}`);
  }
  function itemList(rows, emptyText, limit = 8) {
    if (!rows || !rows.length) return empty(emptyText);
    const item = (r) => el('div', { class: 'item' },
      el('span', { class: `sev ${r.level}`, 'aria-label': r.level === 'urgent' ? '긴급' : r.level === 'buy' ? '매수 대기' : '확인', text: r.level === 'urgent' ? '!' : r.level === 'buy' ? '↑' : '?' }),
      el('div', {}, el('div', { class: 'title', text: `${r.name || r.symbol || r.market}` }), el('div', { class: 'detail', text: easy(`${r.title} · ${r.detail}`) })),
      el('span', { class: 'badge', text: r.market }));
    const list = el('div', { class: 'list' }, rows.slice(0, limit).map(item));
    if (rows.length <= limit) return list;
    return el('div', {}, list, el('details', {}, el('summary', { text: `${rows.length - limit}개 더 보기` }), el('div', { class: 'list' }, rows.slice(limit).map(item))));
  }
  // ------------------------------------------------------------------ 시장 지표
  const CHIP_NAME = { 변동성: '공포', Upbit: '업비트', Binance: '바이낸스' };
  const CHIP_KIND = { 지수: 'idx', 변동성: 'warn', 환율: 'fx', 원자재: '', Upbit: 'cash', Binance: 'cash' };
  function briefValue(row) {
    if (!isNum(row.price)) return NONE;
    const digits = Math.abs(row.price) >= 1000 ? 0 : 2;
    return row.currency === 'USD' ? fmtUsd(row.price, digits) : fmtNum(row.price, digits);
  }
  // [12-18] 위쪽 지표 줄을 전광판처럼 옆으로 흐르게 합니다. 같은 묶음을 두 번 이어 붙여 끊김 없이 돌고,
  //   마우스를 올리거나 눌러 초점이 가면 멈춥니다. 기기에서 '동작 줄이기'를 켜면 흐르지 않고 손으로 넘깁니다(style.css).
  //   다시 그려도(새로고침·시트 이동) 제자리에서 이어 가도록 시작 위치를 지금 시각으로 맞춥니다.
  function tickerBar(d) {
    const rows = ((d.brief || {}).items || []).filter((r) => isNum(r.price));
    if (!rows.length) return null;
    const group = (copy) => el('div', copy ? { class: 'tk-group', 'aria-hidden': 'true' } : { class: 'tk-group', role: 'list', 'aria-label': '시장 지표' },
      rows.map((r) => el('div', { class: `tk ${r.stale ? 'old' : ''}`, role: copy ? null : 'listitem', title: `${r.as_of || ''}${r.stale ? ' · 갱신 실패, 직전 값' : ''}` },
        el('b', { text: r.label }),
        el('span', { class: 'v', text: briefValue(r) }),
        el('span', { class: `c ${cls(r.change)}`, text: fmtPct(r.change, 2) }))));
    const dur = Math.max(20, rows.length * 4);                      // 지표 하나에 4초 · 최소 20초 한 바퀴
    const at = (Date.now() / 1000) % dur;
    return el('div', { class: 'ticker marquee', style: `--tk-dur: ${dur}s; --tk-delay: -${at.toFixed(2)}s` }, group(false), group(true));
  }
  function briefCard(d) {
    const brief = d.brief || {};
    const rows = brief.items || [];
    if (!rows.length) return null;
    const stale = rows.filter((r) => r.stale).length;
    return card('시장 지표', `${brief.updated_at ? brief.updated_at.slice(5, 16) : '—'} 기준${stale ? ` · ${stale}건은 이전 값` : ''}`,
      dense([
        { label: '지표', lead: true, cell: (r) => [chip(CHIP_NAME[r.chip] || r.chip, CHIP_KIND[r.chip] ?? ''), ' ', r.label === 'VIX' ? 'VIX(미국 공포지수)' : r.label] },
        { label: '현재가', right: true, cell: (r) => briefValue(r) },
        { label: '등락률', right: true, tone: (r) => cls(r.change), cell: (r) => fmtPct(r.change, 2) },
        { label: '기준', right: true, cell: (r) => (r.as_of ? r.as_of.slice(5) : '—') },
      ], rows));
  }

  // ------------------------------------------------------------------ [11-10] 시장 요약 · 주도주 후보
  // PC 프로그램이 밤 자료(KRX 일봉 표 · 투자자별 순매수 · 외국인 보유량 등)로 계산한 것을 보여 주기만 합니다. 봇 매매와 무관.
  // 금액은 억원 단위로 옵니다. 1조 이상이면 조로 줄입니다.
  const fmtEok = (v) => (!isNum(v) ? NONE : Math.abs(v) >= 10000 ? `${fmtNum(v / 10000, 2)}조` : `${fmtNum(v, 0)}억`);
  const mmdd = (day) => (day ? String(day).slice(5, 10) : NONE);
  const pctCol = (label, key, wide = false, digits = 1) => ({ label, right: true, wide, tone: (r) => cls(r[key]), cell: (r) => fmtPct(r[key], digits) });
  const eokCol = (label, key, wide = false) => ({ label, right: true, wide, tone: (r) => cls(r[key]), cell: (r) => fmtEok(r[key]) });
  function marketCard(d) {
    const m = d.market || null;
    const s = m && m.summary;
    if (!s) return null;
    const ks = (s.index || []).find((r) => r.name === '코스피') || null;
    const vk = s.vkospi || null, br = s.breadth || null, fl = s.flow || null, fo = s.foreign || null;
    const f5 = fl ? (fl.rows || []).find((r) => r.market === '코스피' && r.who === '외국인') || null : null;
    const streak = fl && fl.streak && fl.streak.days >= 2 ? `${fmtNum(fl.streak.days)}일 연속 ${fl.streak.side}` : null;
    const body = [el('div', { class: 'tiles two' },
      tile('코스피 · 1년 최고점보다', ks ? fmtPct(ks.dd, 1) : NONE, ks ? `최고점 ${mmdd(ks.peak_day)} · ${fmtNum(ks.peak, 2)}` : null, ks ? cls(ks.dd) : ''),
      tile('한국 공포지수(VKOSPI)', vk ? fmtNum(vk.value, 2) : NONE, vk ? `전날 ${fmtNum(vk.prev, 2)}${vk.release ? ' · 예외로 새로 사는 중' : ''}` : null),
      tile('외국인 5일 순매수(코스피)', f5 ? fmtEok(f5.d5) : NONE, streak || (fl ? `${mmdd(fl.day)}까지` : null), f5 ? cls(f5.d5) : ''),
      tile('오르는 흐름인 종목', br ? fmtPct(br.above20, 0) : NONE, br ? `20일선 위 · 60일 최고가 ${fmtNum(br.hi60)} · 최저가 ${fmtNum(br.lo60)}` : null))];
    if ((s.index || []).length) {
      body.push(el('h3', { class: 'minor', text: '지수' }), dense([
        { label: '지수', lead: true, cell: (r) => r.name },
        { label: '종가', right: true, cell: (r) => fmtNum(r.close, 2) },
        pctCol('등락률', 'd1'), pctCol('5일', 'd5', true), pctCol('20일', 'd20'), pctCol('최고점보다', 'dd'),
      ], s.index));
      // 이동평균선 대비 위치·올해 수익률은 칸이 좁아 글로 적습니다(홈 옆 칸 폭 430px · 휴대폰).
      s.index.forEach((r) => body.push(el('p', { class: 'muted', text: `${r.name}: 올해 ${fmtPct(r.ytd, 1)} · 평균선보다 20일 ${fmtPct(r.ma20, 1)} · 60일 ${fmtPct(r.ma60, 1)} · 200일 ${fmtPct(r.ma200, 1)}` })));
    }
    if (fl && (fl.rows || []).length) {
      body.push(el('h3', { class: 'minor', text: `누가 얼마나 샀나(순매수) · ${mmdd(fl.day)}까지` }), dense([
        { label: '투자자', lead: true, cell: (r) => `${r.market} ${r.who}` },
        eokCol('당일', 'd1'), eokCol('5일', 'd5'), eokCol('20일', 'd20'),
      ], fl.rows));
    }
    if ((s.sectors || []).length) {
      body.push(el('h3', { class: 'minor', text: '업종별 흐름 · 20일 동안 많이 오른 순' }), dense([
        { label: '업종', lead: true, cell: (r) => r.name },
        { label: '종목 수', right: true, wide: true, cell: (r) => fmtNum(r.n) },
        pctCol('5일', 'd5'), pctCol('20일', 'd20'),
        { label: '60일선 위', right: true, cell: (r) => fmtPct(r.above60, 0) },
      ], s.sectors));
    }
    const lines = [];
    if (br) lines.push(`평균선 위에 있는 종목 비율(시가총액 상위 ${fmtNum(br.n)}종목): 20일선 ${fmtPct(br.above20, 0)} · 60일선 ${fmtPct(br.above60, 0)} · 200일선 ${fmtPct(br.above200, 0)} · 가운데 종목의 20일 수익률 ${fmtPct(br.med_d20, 1)}`);
    if (fo && (fo.markets || []).length) {
      lines.push(`외국인이 가진 비율(${mmdd(fo.week)} 주): ${fo.markets.map((x) => `${x.market} ${fmtPct(x.share, 2)}${isNum(x.chg) ? ` (4주 전보다 ${gapText(x.chg, '', 2)})` : ''}`).join(' · ')}`
        + ((fo.top || []).length ? ` · ${fo.top.map((x) => `${x.name} ${fmtPct(x.share, 1)}`).join(' · ')}` : ''));
    }
    if ((m.notes || []).length) lines.push(`빠진 자료: ${m.notes.join(', ')}`);
    lines.forEach((text) => body.push(el('p', { class: 'muted', text })));
    return fold('market', card('시장 요약', `${mmdd(m.asof)} 종가 · 참고용(봇 매매와 무관)`, ...body));
  }
  // [11-12] 베어마켓 점검표 (미국 · 한국 각각). 기준을 넘은 항목에 ☑. 보여 주기만 · 봇 매매와 무관.
  function bearCard(d, market) {
    const b = d.bear || null;
    const m = b && b.markets && b.markets[market];
    if (!m || !(m.rows || []).length) return null;
    const name = market === 'US' ? '미국' : '한국';
    // [12-28] 항목 이름을 뜻이 바로 보이게(PC 자료의 이름은 그대로 두고 화면에서만). 앞 = 뜻 · 괄호 = 원래 지표
    const BEAR = [[/^모멘텀 변환/, '안전한 업종이 더 강함'], [/^장단기 금리차/, '장·단기 금리 뒤집힘'], [/^시장 폭 · 상승−하락/, '내린 종목이 더 많아짐'], [/^시장 폭 · 200일선/, '200일선 위 종목이 적음'],
      [/^신용 스프레드/, '회사채 금리 불안'], [/^금리 사이클/, '금리 인하 시작'], [/^밸류에이션/, '주가는 비싸고 실적은 감소'], [/^에너지 강세/, '에너지 업종만 강함'], [/^지수 추세/, '지수가 하락 추세'],
      [/^실업률/, '실업률 상승'], [/^선행경제지수/, '경기 앞날 지표 하락'], [/^외국인 누적/, '외국인이 계속 팜'], [/^원\/달러/, '원/달러 급등']];
    const say = (label) => (BEAR.find(([k]) => k.test(String(label || ''))) || [])[1] || label;
    // [12-17 W2] 항목마다 한 줄(체크 · 이름 · 지금 값 앞부분)만 보이고 누르면 지금 값·기준이 펼쳐집니다. 기준을 넘은 항목이 위로.
    const short = (v) => String(v || NONE).split(/ · | \(/)[0];
    const row = (r) => el('details', { class: 'bear-fold', 'data-fold': `bear-${market}-${r.label}` },
      el('summary', {},
        el('span', { class: `chk ${r.checked ? 'on' : r.checked === false ? 'off' : 'none'}`, 'aria-label': r.checked ? '하락 신호' : r.checked === false ? '신호 없음' : '자료 없음',
                     text: r.checked ? '☑' : r.checked === false ? '☐' : '—' }),
        el('span', { class: 'title' }, say(r.label), r.danger ? [' ', chip('위험', 'warn')] : null),
        el('span', { class: 'bear-now num', text: short(r.value) })),
      el('div', { class: 'detail muted', text: `지표: ${r.label}` }),
      el('div', { class: 'detail', text: `지금: ${r.value || NONE}${r.asof ? ` (${String(r.asof).slice(0, 10)})` : ''}` }),
      el('div', { class: 'detail muted', text: `기준: ${r.basis || NONE}` }));
    const rank = (r) => (r.checked === true ? 0 : r.checked === false ? 1 : 2);
    const on = (m.rows || []).filter((r) => r.checked);
    return card(`하락장 신호 · ${name}`, `${fmtNum(m.total)}개 중 ${fmtNum(m.count)}개 켜짐${m.items > m.total ? ` · 자료 없음 ${fmtNum(m.items - m.total)}` : ''} · ${b.built_at ? String(b.built_at).slice(5, 16).replace('T', ' ') : NONE}`,
      el('div', { class: 'bear-gauge', role: 'img', 'aria-label': `${fmtNum(m.total)}개 중 ${fmtNum(m.count)}개 켜짐` }, Array.from({ length: m.total || 0 }, (_, i) => el('i', { class: i < m.count ? 'on' : '' }))),
      on.length ? el('p', { class: 'muted', text: `켜진 신호: ${on.map((r) => say(r.label)).join(', ')}` }) : null,
      el('div', { class: 'list bear-list' }, m.rows.slice().sort((a, b) => rank(a) - rank(b)).map(row)),
      el('p', { class: 'muted', text: '많이 켜질수록 하락장 신호가 겹친 상태입니다. 항목을 누르면 지금 값과 기준이 보입니다. 참고용이며 봇 매매와는 관계없습니다.' }));
  }
  // [11-12] 베어마켓 점검 탭: 미국 · 한국 각각 지금 상황만 (홈에서 옮김)
  function renderBear(d) {
    const us = bearCard(d, 'US'), kr = bearCard(d, 'KR');
    if (!us && !kr) return [missing('하락장 신호')];
    return [el('div', { class: 'grid two' }, us, kr)];
  }
  // [11-28] 토스 투자자별 순매수·순매도 순위(KRX+NXT 통합 · 20시까지 바뀜) · 섹터 순위(토스 분류). ★ = 보유 종목.
  function tossCard(d) {
    const m = d.market || null;
    const t = m && m.summary && m.summary.toss;
    if (!t) return null;
    const inv = t.investor || {};
    const nm = (r) => `${r.held ? '★' : ''}${r.name || r.symbol}`;
    const list = (rows) => (rows || []).slice(0, 10).map((r) => `${nm(r)} ${fmtEok(r.amount)}`).join(' · ') || NONE;
    const block = (key, label) => {
      const b = inv[key] || {};
      if (!(b.buy || []).length && !(b.sell || []).length) return null;
      return el('div', { class: 'item' }, el('div', {},
        el('div', { class: 'title', text: label }),
        el('div', { class: 'detail', text: `많이 산 종목: ${list(b.buy)}` }),
        el('div', { class: 'detail', text: `많이 판 종목: ${list(b.sell)}` })));
    };
    const sec = t.sectors || {};
    const rate = (rows) => (rows || []).map((r) => `${r.name} ${fmtPct(r.rate, 1)}`).join(' · ') || NONE;
    const secRow = (key, label) => {
      const s = sec[key] || {};
      if (!(s.top || []).length) return null;
      return el('div', { class: 'item' }, el('div', {},
        el('div', { class: 'title', text: `업종 · ${label}` }),
        el('div', { class: 'detail', text: `강한 업종: ${rate(s.top)}` }),
        (s.bottom || []).length ? el('div', { class: 'detail', text: `약한 업종: ${rate(s.bottom)}` }) : null));
    };
    const when = String(t.fetched_at || '').slice(11, 16);
    return fold('toss', card('많이 산 종목 · 강한 업종', `${mmdd(t.day)} ${when} 기준 · ${t.final ? '확정' : '20시까지 바뀜'}`,
      el('div', { class: 'list' }, [block('frgn', '외국인'), block('inst', '기관'), block('indiv', '개인'),
        secRow('1d', '오늘'), secRow('1w', '1주'), secRow('1mo', '1개월')].filter(Boolean)),
      el('p', { class: 'muted', text: '★ = 보유 종목 · 금액은 산 것에서 판 것을 뺀 값 · 토스 자료(업종도 토스 분류) · 참고용이며 봇 매매와 무관합니다.' })));
  }

  function leadersCard(d) {
    const m = d.market || null;
    const L = m && m.leaders;
    if (!L) return null;
    const c = L.counts || {};
    // [12-28 사용자 요청] 엄격 · 늦춤 · 거의 → 주도주 · 후보 · 관찰
    const lead = (L.strict || []).length, next = (L.relaxed || []).length, watch = (L.near || []).length;
    const span = L.flow_week_end ? `${mmdd(L.flow_week)}~${mmdd(L.flow_week_end)}` : `${mmdd(L.flow_week)} 주`;
    const KIND = { 주도주: 'core', 후보: 'watch', 관찰: '' };
    const MISS = { 수급: '외국인·기관 매수', 실적: '실적 증가', 강도: '지수보다 강함' };
    // 칸이 많아 표 대신 목록으로 보여 줍니다(홈 옆 칸·휴대폰에서 옆으로 밀지 않게).
    const top = (r) => (!isNum(r.hi250) ? '' : r.hi250 > -0.5 ? ' · 지금 1년 최고가' : ` · 1년 최고가보다 ${fmtPct(Math.abs(r.hi250), 0)} 아래`);
    const line = (name, text) => el('div', { class: 'detail' }, el('b', { text: `${name} ` }), text);
    const item = (r) => el('div', { class: 'item one' },
      el('div', {},
        el('div', { class: 'title' }, r.name, r.sector ? el('span', { class: 'muted', style: 'font-weight:400;font-size:11px', text: ` ${r.sector}` }) : null),
        r.miss ? el('div', { class: 'detail' }, el('b', { text: `모자란 것: ${String(r.miss).split(/[,·]\s*/).map((x) => MISS[x.trim()] || x.trim()).join(' · ')}` })) : null,
        line('주가', `코스피보다 1개월 ${fmtPp(r.rs20, 0)} · 3개월 ${fmtPp(r.rs60, 0)} · 6개월 ${fmtPp(r.rs120, 0)} 더 오름${top(r)}`),
        line('외국인·기관', `${r.streak >= 2 ? `${fmtNum(r.streak)}주 연속 같이 삼` : `6주 중 ${fmtNum(r.wk6)}주 같이 삼`} · 4주 합계 외국인 ${fmtEok(r.f4)}, 기관 ${fmtEok(r.i4)}`),
        (isNum(r.tf) || isNum(r.ti) || (r.tsec || []).length)
          ? line(`${mmdd(L.asof)} 하루`, `외국인 ${isNum(r.tf) ? fmtEok(r.tf) : NONE}, 기관 ${isNum(r.ti) ? fmtEok(r.ti) : NONE}${(r.tsec || []).length ? ` · 강한 업종(${r.tsec.join(', ')})` : ''}`) : null,
        line('실적', easy(r.earn || NONE).replace('앞 분기', '그 전 분기는'))));
    const group = (tier, list, mean) => [el('h3', { class: 'minor lead-head' }, chip(tier, KIND[tier]), ` ${fmtNum(list.length)}종목`),
      el('p', { class: 'muted', text: mean }), list.length ? el('div', { class: 'list' }, list.map(item)) : null];
    return fold('leaders', card('주도주', `주도주 ${fmtNum(lead)} · 후보 ${fmtNum(next)} · 관찰 ${fmtNum(watch)} · ${mmdd(L.asof)} 종가`,
      ...group('주도주', L.strict || [], `지수보다 강하고, 외국인과 기관이 ${fmtNum(L.need_streak)}주 연속 같이 사고, 실적이 계속 늘어난 종목`),
      ...group('후보', L.relaxed || [], '지수보다 강하고, 요즘 외국인과 기관이 같이 사거나 하루 크게 같이 샀고, 실적이 늘어난 종목'),
      ...group('관찰', L.near || [], '지수보다 강하지만 조건 하나가 모자란 종목'),
      el('p', { class: 'muted', text: `${fmtNum(c.universe)}종목 중 지수보다 강함 ${fmtNum(c.strong)} · 외국인·기관이 같이 삼 ${fmtNum(c.flow)} · 실적 증가 ${fmtNum(c.earn)} · 외국인·기관 자료 ${span} · 실적은 ${c.dart ? '분기 실적 공시' : '연간 주당순이익'} 기준` }),
      el('p', { class: 'muted', text: '자료로 거른 참고용이며 매수 신호가 아닙니다. 봇 매매와도 관계없습니다.' })));
  }

  // ------------------------------------------------------------------ 고른 종목 상세 (차트 + 아래 탭)
  // [12-11 사용자 요청] '조건' = 국내 지금 규칙 조건 체크리스트(국내만)
  const SUBTABS = [['chart', '차트'], ['check', '조건 확인'], ['rule', '파는 기준'], ['trade', '매매 기록'], ['data', '보유 정보']];
  function pickPanel(d, tabMarket) {
    // 다른 시장 탭으로 옮기면 상세는 닫습니다(국내 탭에 미국 종목이 남아 있지 않도록).
    if (!S.pick || !S.pick.startsWith(`${tabMarket}:`)) return null;
    const [market, symbol] = S.pick.split(':');
    const tabs = market === 'KR' ? SUBTABS : SUBTABS.filter(([id]) => id !== 'check');
    const sub = tabs.some(([id]) => id === S.sub) ? S.sub : 'chart';
    const entry = (d.bars || {})[S.pick] || null;
    const own = ((market === 'US' ? (d.us || {}).holdings : (d.kr || {}).holdings) || []).find((h) => h.symbol === symbol) || null;
    const hold = own;
    const watch = (d.watchlist || []).find((w) => w.symbol === symbol) || null;
    const rank = (d.ranks || []).find((r) => r.symbol === symbol) || null;
    const cand = ((d.us || {}).candidates || []).find((c) => c.symbol === symbol) || null;
    // [12-11] 순위 표에서 고른 종목(일봉 자료가 아직 없는 후보)도 이름이 보이게
    const rkNow = ((d.rank_now || {}).kr) || {};
    const nowRow = market === 'KR' ? [...(rkNow.rows || []), ...(rkNow.held || [])].find((r) => r.symbol === symbol) || null : null;
    const name = (hold && hold.name) || (entry && entry.name) || (watch && watch.name) || (nowRow && nowRow.name) || symbol;
    const body = el('div');
    const panel = el('div', { class: 'card' },
      el('div', { class: 'pick-head' },
        el('h2', {}, chip(market === 'US' ? 'US' : 'KR', 'idx'), ' ', `${name}`,
          market === 'KR' && name !== symbol ? el('span', { class: 'muted', text: ` ${symbol}` }) : null),
        el('button', { class: 'close', type: 'button', 'aria-label': '닫기', text: '✕', onClick: () => { S.pick = null; render(true); } })),
      el('div', { class: 'subtabs', role: 'group' }, tabs.map(([id, label]) =>
        el('button', { type: 'button', 'aria-pressed': String(sub === id), text: label, onClick: () => { S.sub = id; render(true); } }))),
      body);
    const rate = hold ? (market === 'US' ? (isNum(hold.rate) ? hold.rate * 100 : null) : hold.pl_rate) : null;
    if (sub === 'chart') {
      const host = el('div', { class: 'chart' });
      put(body, el('div', { class: 'chips asset-controls', role: 'group', 'aria-label': '일봉 기간' }, [[22, '1개월'], [65, '3개월'], [0, '전체']].map(([n, text]) =>
        el('button', { type: 'button', text, 'aria-pressed': String(S.candle === n), onClick: () => { S.candle = n; render(true); } }))), host);
      queueMicrotask(() => candleChart(host, entry ? entry.bars : [], { market, count: S.candle, avg: hold ? hold.avg : null, label: `${name} 일봉`,
        ma100: entry ? entry.ma100 : [], hi60: entry ? entry.hi60 : [], markers: entry ? entry.markers : [],
        levels: hold && hold.source === 'core' ? hold.levels : [], since: hold ? hold.since : null }));
      if (market === 'KR' && hold && hold.source !== 'manual' && (hold.levels || []).length) {
        put(body, el('div', { class: 'price-levels' }, dense([
          { label: '파는 기준', lead: true, cell: (v) => lineName(v.label) },
          { label: '가격', right: true, cell: (v) => `${fmtPrice(v.price)}원` },
          { label: '지금가 대비', right: true, cell: (v) => {
            if (!isNum(v.price) || !isNum(hold.price) || hold.price <= 0) return '—';
            const gap = (v.price / hold.price - 1) * 100;
            return `지금보다 ${fmtPct(Math.abs(gap), 1)} ${gap < 0 ? '아래' : gap > 0 ? '위' : '같음'}`;
          } },
        ], hold.levels.filter((v) => isNum(v.price) && v.price > 0))));
      }
    } else if (sub === 'check') {
      put(body, checkList(d, symbol, own));
    } else if (sub === 'rule') {
      if (!hold) put(body, empty('보유 중인 종목이 아닙니다. 파는 기준은 보유할 때만 계산합니다.'));
      else if (market === 'KR') {
        put(body, el('dl', { class: 'kv' },
          el('dt', { text: '누가 샀나' }), el('dd', { text: { core: '봇(순위)', watch: '봇(눌림목)', manual: '직접', park: '봇(쉬는 현금 보관)' }[hold.source] || '—' }),
          el('dt', { text: '수익률' }), el('dd', { class: cls(rate), text: fmtPct(rate) })),
          hold.source === 'manual' ? el('div', { class: 'meter-text', text: '직접 산 종목 · 봇이 팔지 않습니다' })
            : hold.source === 'park' ? el('div', { class: 'meter-text', text: '쉬는 봇 현금을 넣어 둔 단기 금리 ETF · 주식을 살 때 필요한 만큼 팝니다' })
            : exitMeter(hold.exit),
          hold.target ? el('div', { class: 'meter-text' }, el('span', { text: `위쪽: ${hold.target.label} ${fmtPrice(hold.target.price)}` }), el('span', { class: 'num', text: fmtPct(hold.target.gap, 1) })) : null);
      } else {
        put(body, el('dl', { class: 'kv' },
          el('dt', { text: '누가 샀나' }), el('dd', { text: hold.bot ? (usPark(hold) ? '봇(쉬는 달러 보관)' : '봇(순위)') : '직접' }),
          el('dt', { text: '수익률' }), el('dd', { class: cls(rate), text: fmtPct(rate) }),
          isNum(hold.score) ? el('dt', { text: '점수' }) : null,
          isNum(hold.score) ? el('dd', { text: `${isNum(hold.entry) ? hold.entry + ' → ' : ''}${hold.score}` }) : null),
          hold.bot && isNum(hold.stop_gap) ? exitMeter({ label: hold.stop_label || '손절선', price: isNum(hold.price) ? hold.price * (1 + hold.stop_gap / 100) : null, gap: hold.stop_gap }, 'US') : null,
          hold.rules && hold.rules.length ? el('div', { class: 'rules' }, hold.rules.map((r) => el('span', { class: `rule ${r.state === 'hit' ? 'hit' : r.state === 'near' ? 'near' : ''}`, text: usRuleText(r) }))) : null);
      }
    } else if (sub === 'trade') {
      const perf = (d.performance || {})[market] || {};
      const mine = (perf.trades || []).filter((t) => t.symbol === symbol);
      body.append(mine.length ? dense([
        { label: '일시', lead: true, cell: (t) => String(t.datetime || '').slice(5, 16) },
        { label: '구분', cell: (t) => el('span', { class: t.side === 'BUY' ? 'up' : 'down', text: t.side === 'BUY' ? '매수' : '매도' }) },
        { label: '수량', right: true, cell: (t) => fmtQty(t.qty) },
        { label: '단가', right: true, cell: (t) => fmtPrice(t.price, market) },
        { label: '손익', right: true, tone: (t) => cls(t.realized), cell: (t) => (isNum(t.realized) ? fmtMoney(t.realized, perf.currency) : '') },
        { label: '이유', cell: (t) => tagText(t.tag) },
      ], mine.slice(0, 40)) : empty('이 종목을 사고판 기록이 없습니다'));
    } else {
      const facts = [];
      const push = (k, v) => { if (v !== null && v !== undefined && v !== '') facts.push(el('dt', { text: k }), el('dd', { text: v })); };
      if (hold) {
        push('현재가', fmtPrice(hold.price, market)); push('평균 매수가', fmtPrice(hold.avg, market));
        push('수량', isNum(hold.qty) ? String(hold.qty) : null);
        push('평가손익', fmtMoney(market === 'US' ? hold.pnl : hold.pl, market === 'US' ? 'USD' : 'KRW'));
      }
      if (watch) {
        push('관찰 방식', watch.mode); push('점수', watch.score); push('진입선', fmtPrice(watch.entry));
        push('전일종가', fmtPrice(watch.prev_close)); push('고점대비', fmtPct(watch.drop, 1));
        push('거래량', isNum(watch.vol) ? fmtTimes(watch.vol, 2) : null);
        push('수급', watch.supply); push('재무', watch.fund);
      }
      if (rank) { push('모멘텀 점수', rank.score); push('RSI', isNum(rank.rsi) ? fmtNum(rank.rsi, 0) : null); push('거래량비', isNum(rank.udv) ? fmtNum(rank.udv, 2) : null); }
      if (cand) { push('미국 점수', cand.score); push('RSI', isNum(cand.rsi) ? fmtNum(cand.rsi, 0) : null); push('roc_skip', fmtPct(cand.roc_skip, 1)); push('거래량', isNum(cand.vol) ? fmtTimes(cand.vol, 2) : null); }
      body.append(facts.length ? el('dl', { class: 'kv' }, facts) : empty('올라온 자료가 없습니다'));
    }
    return panel;
  }
  const usPark = (h) => h.kind === '파킹' || (h.rules || []).some((r) => r.kind === '파킹');       // 쉬는 달러를 넣어 둔 SGOV
  const usRuleText = (r) => (r.kind === '파킹' ? '쉬는 달러를 넣어 둔 단기 국채 ETF · 주식을 살 때 필요한 만큼 팖' : r.kind === '기준' ? String(r.text || '').replace('평단', '평균 매수가')
    : r.kind === '모멘텀' && /규칙 B/.test(r.text || '') ? '매달 첫 거래일에 순위를 봐서 밀렸으면 교체 · 100일선 아래로 가도 보유 · 손절 없음'
    : `${r.kind} · ${easy(r.text)}`);
  // [12-28] 조건 이름을 쉬운 말로. 숫자는 PC 가 보낸 이름에서 그대로 가져옵니다.
  const CHECK_WORDS = [
    [/^(\d+)일선 위\(매일 ([\d:]+) · 아래면 매도\)$/, '$1일선 위에 있음(매일 $2 확인 · 아래면 팜)'],
    [/^(\d+)일선 위$/, '$1일선 위에 있음'],
    [/^(\d+)일 (?:안 )?하루 급변 ([\d.]+)% 이하\(거래량 (\d+)배↑ 급등은 허용\)( · 넘으면 주간 점검 때 매도)?$/, (_, n, p, v, sell) => `최근 ${n}일에 하루 ${p}% 넘는 급등락이 없음(거래량 ${v}배로 오른 날은 괜찮음)${sell ? ' · 있으면 매주 점검 때 팜' : ''}`],
    [/^(\d+)일 (?:안 )?하루 급변 ([\d.]+)% 이하(.*)$/, '최근 $1일에 하루 $2% 넘는 급등락이 없음'],
    [/^(\d+)일 신고가\(오늘 고가 기준\)$/, '최근 $1일 최고가를 오늘 넘음'],
    [/^12-1 수익률 ([\d.]+)% 이상$/, '1년 상승률 $1% 이상(최근 1달은 빼고 셈)'],
    [/^52주 고점 대비 [-−]([\d.]+)% 이내$/, '1년 최고가에서 $1% 안쪽'],
    [/^1주 가격 ≤ 종목당 금액 × ([\d.]+)$/, '1주 값이 너무 비싸지 않음(한 종목 몫의 $1배까지)'],
    [/^A·B 아님.*$/, '외국인·기관이 이미 많이 거래하는 종목이 아님'],
    [/^시장 필터\(코스피 (\d+)일선 아래면.*$/, '코스피가 $1일선 위에 있음(아래면 그 주는 새로 안 삼)'],
    [/^순위 상위 ([\d.]+)% 안\(주간 점검\)$/, '순위 상위 $1% 안(매주 점검)'],
    [/^순위 상위 ([\d.]+)% 안\(새로 살 때\)$/, '순위 상위 $1% 안(밖이면 새로 안 삼)'],
    [/^월 첫 점검 자격 상위 (\d+) 안$/, '살 수 있는 종목 중 $1위 안(매달 첫 점검)'],
  ];
  const checkLabel = (label) => { const hit = CHECK_WORDS.find(([from]) => from.test(label || '')); return hit ? label.replace(hit[0], hit[1]) : easy(label); };
  const checkText = (x) => {
    const t = String(x.text || '');
    if (x.key === 'market') return t.replace(/ < /, '이 ').replace(/ >=? /, '이 ').replace(/([\d,.]+)이 (\d+)일선 ([\d,.]+).*$/, (_, a, n, b) => `${a} · ${n}일선 ${b}보다 ${x.ok ? '위' : '아래'}${x.ok ? '' : ' → 새 매수 멈춤'}`);
    return easy(t).replace(/^12-1 /, '').replace(/^자격 (\d+)번째/, '지금 $1번째').replace('넘을 고가', '넘어야 할 값').replace('52주 최고 ', '1년 최고가 ').replace('위까지 유지 · 밖 → 매도 대상', '위 밖이라 팔 종목').replace('위까지 유지', '위까지 보유').replace(/급변은 그날 거래량이/, '급등한 날은 거래량이').replace('배라 허용', '배라 괜찮음')
      .replace('해당 → 새로 살 때 순위 맨 뒤로(자리가 남으면 삼)', '해당 · 자리가 남을 때만 맨 나중에 삼');
  };
  // [12-11 사용자 요청] 국내 '지금 규칙' 조건 체크리스트 — 보유 종목 · 순위 상위 종목을 누르면(상세의 '조건' 칸).
  //   매수 조건 · 보유 유지 조건 판정은 PC 가 매일 15:35 순위를 저장할 때 같이 계산(kr_h1.checklist · 주간 점검과 같은 함수).
  //   보유 종목의 손절선·100일선은 지금 가격 기준(보유 표의 levels)을 맨 위에 더 붙입니다.
  function checkList(d, symbol, hold) {
    const rk = (d.rank_now || {}).kr || {};
    const row = (rk.rows || []).find((r) => r.symbol === symbol) || (rk.held || []).find((r) => r.symbol === symbol) || null;
    if (!row || !row.checks) return [empty('국내 순위 상위 종목과 봇 보유 종목만 매일 15:35에 조건을 확인합니다')];
    const c = row.checks;
    const mark = (x) => el('span', {
      class: `chk ${x.ok === true ? 'ok' : x.ok === false ? (x.soft ? 'soft' : 'no') : 'na'}`,
      title: x.ok === true ? '맞음' : x.ok === false ? '안 맞음' : '자료 없음',
      text: x.ok === true ? '✓' : x.ok === false ? (x.soft ? '△' : '✗') : '—' });
    // 휴대폰에서도 잘리지 않게 표 대신 줄 목록(조건 이름 아래에 지금 값)
    const table = (items) => el('ul', { class: 'checklist' }, items.map((x) => el('li', {}, mark(x),
      el('div', { class: 'ck-body' }, el('div', { class: 'ck-label', text: checkLabel(x.label) }),
        x.text ? el('div', { class: 'ck-text', text: checkText(x) }) : null))));
    const side = (price, line) => {
      const gap = (price / line - 1) * 100;
      return `${fmtPct(Math.abs(gap), 1)} ${gap > 0 ? '위' : gap < 0 ? '아래' : '같음'}`;
    };
    const head = [rk.day ? `${String(rk.day).slice(5)} 15:35 기준` : null,
      isNum(row.rank) ? `순위 ${fmtNum(row.rank)}위${isNum(rk.ranked) ? ` / ${fmtNum(rk.ranked)}` : ''}` : null,
      isNum(row.qual_no) ? `살 수 있는 종목 중 ${fmtNum(row.qual_no)}번째` : null,
      isNum(row.score17) ? `차트 점수 ${row.score17}/17` : null, isNum(row.mom) ? `1년 상승률 ${fmtPct(row.mom, 1)}` : null].filter(Boolean).join(' · ');
    const out = [el('p', { class: 'muted', text: head }), el('div', { class: `verdict ${c.tone || ''}`, role: 'status', text: easy(c.verdict) })];
    if (row.held) {
      const price = hold && isNum(hold.price) && hold.price > 0 ? hold.price : null;
      const live = (hold && hold.source === 'core' ? hold.levels || [] : []).filter((v) => isNum(v.price) && v.price > 0)
        .map((v) => ({ label: `${lineName(v.label)} 위에 있음 · 지금 가격`, ok: price ? price > v.price : null,
          text: price ? `지금 ${fmtPrice(price)}원 · ${fmtPrice(v.price)}원보다 ${side(price, v.price)}` : `${fmtPrice(v.price)}원` }));
      out.push(el('h3', { class: 'minor', text: '계속 들고 있을 조건' }), table([...live, ...(c.hold || [])]));
    }
    out.push(el('h3', { class: 'minor', text: row.held ? '새로 살 때 조건 (보유 중이라 참고)' : '새로 살 때 조건' }), table(c.buy || []),
      el('p', { class: 'muted', text: '✓ 맞음 · ✗ 안 맞음 · △ 안 맞아도 자리가 남으면 삼 · — 자료 없음' }));
    return out;
  }
  function pickRow(market) {
    return (row) => {
      const id = `${market}:${row.symbol}`;
      S.pick = S.pick === id ? null : id;
      render(true);
      if (S.pick && window.innerWidth < 1040) requestAnimationFrame(() => {
        const node = $('.split > .side'), view = $('#view');
        if (node && view) view.scrollTop += node.getBoundingClientRect().top - view.getBoundingClientRect().top - 22;
      });
    };
  }
  const splitWith = (side, ...main) => el('div', { class: 'split' }, el('div', { class: 'main grid' }, main), side ? el('div', { class: 'side' }, side) : null);
  // [11-03 웹 고도화 10] 넓은 화면 오른쪽 칸(430px)을 비워 두지 않습니다.
  //   종목을 골랐으면 오른쪽 = 일봉 상세(예전 그대로)이고 idle 카드는 왼쪽 아래로 · 안 골랐으면 idle 카드를 오른쪽에 둡니다.
  //   좁은 화면(1040px 미만)에서는 상세는 위, idle 카드는 아래(예전 순서와 같음).
  function layout(side, main, idle = []) {
    if (side) return [splitWith(side, ...main, ...idle)];
    if (!idle.length) return [el('div', { class: 'split solo' }, el('div', { class: 'main grid' }, main))];
    return [el('div', { class: 'split' }, el('div', { class: 'main grid' }, main), el('div', { class: 'side idle grid' }, idle))];
  }

  // [11-03 웹 고도화 3] 전체 자산 = 토스 국내(예수금 포함) + 토스 미국(평가 + 매수 가능 · 원화 환산)
  //   [12-17] 홈 카드와 요약 바(W1)가 같은 값을 쓰게 함수로 뺐습니다.
  function assetTotals(d) {
    const kr = d.kr || {}, us = d.us || {};
    const sum = kr.summary;
    const fx = usdKrw(d);
    const usTotal = isNum(us.value) ? us.value + (isNum(us.buying_power) ? us.buying_power : 0) : null;
    const parts = [];
    if (sum) parts.push({ label: '토스 국내', krw: sum.total, text: fmtWon(sum.total) });
    if (isNum(usTotal)) parts.push({ label: '토스 미국', krw: fx ? usTotal * fx : null, text: `${fmtUsd(usTotal)}${fx ? ` (${fmtCompact(usTotal * fx)}원)` : ''}` });
    const grand = parts.length > 1 && parts.every((p) => isNum(p.krw)) ? parts.reduce((a, p) => a + p.krw, 0) : null;
    return { sum, parts, grand };
  }
  // [12-17 W1] 확인할 것 목록(경고 배지): 자료 오류 · 점검 알림 · '지금 확인'. 국내 매매 꺼짐은 알약이 따로 보여 주므로 뺍니다.
  function alertItems(d) {
    const off = (d.status || {}).kr_trading === false;
    const errs = (d.errors || []).length ? [`일부 자료를 만들지 못함: ${d.errors.join(', ')}`] : [];
    const health = (d.health || []).filter((h) => !(off && h.key === 'kr_off')).map((h) => `[점검] ${easy(h.message || h.title || '')}`);
    const urgent = ((d.today || {}).urgent || []).filter((r) => !(off && r.kind === 'info' && r.market === '국내' && /매매가 꺼져/.test(r.title || '')))
      .map((r) => r.title || '');
    return errs.concat(health, urgent).filter(Boolean);
  }
  // [12-17 W1] 요약 바: 어느 시트에서든 맨 위에 핵심만(국내·미국 자동 매매 · 총자산 · 오늘 손익 · 봇 손익 · 확인할 것).
  //   지금 발행되는 값만 씁니다(자료 형식 그대로). 알약·배지를 누르면 그 시트로 한 번에 갑니다.
  function drawSummary(d) {
    const bar = $('#sumbar');
    if (!bar || !d) return;
    const st = d.status || {}, kr = d.kr || {};
    const { sum, grand } = assetTotals(d);
    const total = isNum(grand) ? grand : sum ? sum.total : null;
    const go = (tab) => () => { S.tab = tab; savePref('tab', tab); render(); $('#view').scrollTop = 0; };
    const pill = (label, on, tab) => el('button', { type: 'button', class: `sb-pill ${on === true ? 'on' : on === false ? 'off' : ''}`,
      title: `${label} 자동 매매 ${on === true ? '켜짐' : on === false ? '꺼짐' : '모름'} · 누르면 ${label} 시트`, onClick: go(tab) },
      `${label} `, el('b', { text: on === true ? 'ON' : on === false ? 'OFF' : '?' }));
    const kv = (k, v, tone = '', extra = '') => el('span', { class: `sb-kv ${extra}` }, el('span', { class: 'sb-k', text: k }), el('span', { class: `sb-v num ${tone}`, text: v }));
    const items = alertItems(d);
    bar.replaceChildren();
    put(bar,
      pill('국내', st.kr_trading === true ? true : st.kr_trading === false ? false : null, 'kr'),
      pill('미국', st.us_trading === true ? true : st.us_trading === false ? false : null, 'us'),
      kv(isNum(grand) ? '전체 자산' : '총자산', fmtWon(total)),
      sum && !(krClosed(d) && !sum.day) ? kv(krClosed(d) ? '국내 마지막 거래일' : '국내 오늘', `${fmtWon(sum.day)} ${fmtPct(sum.day_rate)}`, cls(sum.day)) : null,
      kr.bot ? kv('봇 손익', `${fmtWon(kr.bot.pl)} ${fmtPct(kr.bot.pl_rate)}`, cls(kr.bot.pl), 'sb-wide') : null,
      el('button', { type: 'button', class: `sb-badge ${items.length ? '' : 'ok'}`, title: items.length ? items.join('\n') : '확인할 것이 없습니다',
        'aria-label': items.length ? `확인할 것 ${items.length}건 · 누르면 홈` : '확인할 것 없음', onClick: go('home'),
        text: items.length ? `⚠ ${items.length}` : '확인 0' }));
    bar.hidden = false;
  }
  // [12-23] 홈의 '봇 vs 지수' 작은 그래프(국내 · 미국). 값과 계산은 국내·미국 시트의 큰 그래프와 같습니다.
  function trendCard(title, idx, points, tab) {
    const data = comparePoints(points || []).map((p) => ({ ...p, rule: null }));      // 홈의 작은 그래프는 두 선만
    if (data.length < 2) return null;
    const last = rebase(data).pop();
    const host = el('div', { class: 'chart' });
    queueMicrotask(() => compareChart(host, rebase(data), {}, false, idx, 190));
    const kpi = (k, v, tone) => el('span', { class: 'kpi' }, el('span', { class: 'k', text: k }), el('b', { class: `num ${tone}`, text: v }));
    return card(title, `${data[0].date.slice(5)}부터 누적`,
      el('div', { class: 'kpis' }, kpi('봇', fmtPct(last.bot - 100, 1), cls(last.bot - 100)), kpi(idx, fmtPct(last.kospi - 100, 1), cls(last.kospi - 100)), kpi('봇이', gapText(last.bot - last.kospi, ''), ''),
        el('button', { type: 'button', class: 'link', text: '자세히', onClick: () => { S.tab = tab; savePref('tab', tab); render(); $('#view').scrollTop = 0; } })), host);
  }
  function homeTrends(d) {
    const us = ((d.us || {}).vs_index || []).map((p) => ({ ...p, kospi: p.index }));
    const boxes = [trendCard('국내 봇과 코스피 비교', '코스피', (d.kr || {}).vs_index, 'kr'), trendCard('미국 봇과 S&P500 비교', 'S&P500', us, 'us')].filter(Boolean);
    return boxes.length > 1 ? el('div', { class: 'grid two' }, boxes) : boxes[0] || null;
  }
  // [12-26] 다음 점검 미리보기: 매매와 같은 계산을 지금 자료로 미리 돌린 것(next_check.py · 주문 없음).
  const dayText = (day) => (/^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ? `${String(day).slice(5)}(${'일월화수목금토'[new Date(`${day}T00:00:00Z`).getUTCDay()]})` : NONE);
  function nextCheckCard(d, markets) {
    const data = d.next_check || {};
    const kr = markets.includes('KR') ? data.kr : null, us = markets.includes('US') ? data.us : null;
    if (!kr && !us) return null;
    const parts = [];
    const names = (rows, name) => rows.map((r) => el('div', { class: 'nc-row' }, el('b', { text: name(r) }), el('span', { class: 'muted', text: r.note || '' })));
    const block = (label, rows, name, none) => el('div', { class: 'nc-block' }, el('h3', { class: 'minor', text: `${label} ${rows.length}` }),
      rows.length ? names(rows, name) : el('div', { class: 'muted nc-none', text: none }));
    if (kr) {
      const price = (r) => `${fmtNum(r.rank)}위 · ${fmtWon(r.price)}${isNum(r.qty) ? (r.qty > 0 ? ` · 약 ${fmtNum(r.qty)}주` : ' · 돈이 모자라 못 살 수 있음') : ''}`;
      const buy = (kr.buy || []).map((r) => ({ ...r, note: price(r) }));
      parts.push(el('div', { class: 'nc-head' }, el('b', { text: `국내 ${dayText(kr.on)} ${kr.time || '15:18'}` }), chip(kr.monthly ? '매달 점검' : '매주 점검', 'idx'), kr.block ? chip('새 매수 멈춤', 'warn') : null),
        el('div', { class: 'nc-grid' },
          block('팔 종목', (kr.sell || []).map((r) => ({ ...r, note: easy(r.why) })), (r) => r.name, '없음'),
          kr.block ? el('div', { class: 'nc-block' }, el('h3', { class: 'minor', text: '살 종목 0' }), el('div', { class: 'muted nc-none', text: '코스피가 약해 새로 사지 않음' }),
            buy.length ? el('details', { class: 'minor-more', 'data-fold': 'nc-blocked' }, el('summary', { text: `코스피가 회복하면 살 종목 ${buy.length}` }), names(buy, (r) => r.name)) : null)
            : block('살 종목', buy, (r) => r.name, '없음')),
        (kr.near || []).length ? el('div', { class: 'chart-note', text: `팔 기준에 가까움: ${kr.near.map((r) => `${r.name}(${easy(r.why)})`).join(', ')}` }) : null,
        el('div', { class: 'chart-note', text: `${mmdd(kr.day)} ${kr.price === '채점 때 가격' ? '14:40 무렵 가격으로' : '종가로'} 미리 계산 · 그날 가격에 따라 바뀝니다${kr.sure === false ? ' · 휴장일이면 다음 거래일' : ''}` }));
    }
    if (us) {
      parts.push(el('div', { class: 'nc-head' }, el('b', { text: `미국 ${dayText(us.on)} 밤` }), chip('매달 점검', 'idx')),
        el('div', { class: 'nc-grid' },
          block('팔 종목', (us.sell || []).map((r) => ({ ...r, note: easy(r.why) + (isNum(r.usd) ? ` · 약 ${fmtUsd(r.usd)}` : '') })), (r) => r.symbol, '없음'),
          block('살 종목', (us.buy || []).map((r) => ({ ...r, note: `${fmtNum(r.rank)}위 · ${r.name}${isNum(r.usd) ? (r.usd >= 1 ? ` · 약 ${fmtUsd(r.usd)}` : ' · 이번엔 돈이 모자람') : ''}` })), (r) => r.symbol, '없음')),
        isNum(us.share) && isNum(us.target) ? el('div', { class: 'chart-note', text: `주식 비중 지금 ${fmtPct(us.share, 1)} · 목표 ${fmtPct(us.target, 0)} · 목표만큼 차 있으면 판 돈만큼만 삽니다` }) : null,
        el('div', { class: 'chart-note', text: us.ahead ? `순위는 점검 날 기준 · 나머지 조건은 ${mmdd(us.day)} 종가로 미리 계산` : `${mmdd(us.day)} 종가로 미리 계산 · 그날 순위에 따라 바뀝니다` }));
    }
    const first = kr || us;
    return card('다음 매매 미리보기', kr ? `국내 ${dayText(first.on)} · 팔 ${(kr.sell || []).length} · 살 ${kr.block ? 0 : (kr.buy || []).length}` : `미국 ${dayText(first.on)}`, parts);
  }
  // [12-26] 전날 판단 다시 계산(recheck.py): 확정 자료로 다시 셈한 결과. 최신이 위 · 다른 점은 펼쳐서.
  const againText = (t) => easy(t).replace(/자료 ([\d,]+)\/\1종목 같음/, '$1종목 자료 모두 맞음').replace(/자료 ([\d,]+)\/([\d,]+)종목 같음/, '$2종목 중 $1종목 자료가 맞음')
    .replace(/ 종가 기준이면 매도\(봇이 본 가격으로는 매매 안 함\)/, ': 종가로 보면 팔 종목, 봇이 본 15:18 가격으로는 그대로 둠').replace(/ 종가 기준이면 매수\(봇이 본 가격으로는 매매 안 함\)/, ': 종가로 보면 살 종목, 봇이 본 15:18 가격으로는 안 삼')
    .replace(/ 종가 기준이면 매매 안 함\(봇이 본 가격으로는 (매수|매도)\)/, (_, side) => `: 종가로 보면 그대로 둘 종목, 봇이 본 15:18 가격으로는 ${side}`)
    .replace(/17점 점수가/, '차트 점수가').replace(/주간 점검/, '매주 점검').replace(/월 점검/, '매달 점검').replace(/매매 점검 없음/, '점검 날 아님');
  function recheckCard(d) {
    const r = d.recheck;
    if (!r) return null;
    const rows = r.rows || [], own = ((d.self_check || {}).rows || [])[0], bad = (rows.length && !rows[0].ok) || (own && !own.ok);
    const row = (x) => el('div', { class: 'rc-row' }, el('div', {}, chip(x.ok ? '맞음' : '확인 필요', x.ok ? 'cash' : 'warn'), ' ', el('span', { text: againText(x.line) })),
      (x.problems || []).length || (x.moved || []).length ? el('ul', {}, (x.problems || []).map((t) => el('li', { class: 'bad', text: againText(t) })), (x.moved || []).map((t) => el('li', { class: 'muted', text: `참고: ${againText(t)}` }))) : null);
    return card('어제 매매가 맞았는지 확인', rows.length ? (bad ? '확인 필요' : '이상 없음') : '화~토 아침',
      rows.length ? rows.slice(0, 2).map(row) : empty('아직 결과가 없습니다 · 화~토 아침 8시 5분 뒤에 나옵니다'),
      rows.length > 2 ? el('details', { class: 'minor-more', 'data-fold': 'rc-more' }, el('summary', { text: `지난 결과 ${rows.length - 2}개` }), rows.slice(2).map(row)) : null,
      selfLine(d));
  }
  // [12-31] 매일 저녁 자체 점검(self_check.py): 봇이 남긴 값끼리 맞는지. 마지막 결과 한 줄 · 어긋난 것만 아래에.
  function selfLine(d) {
    const h = ((d.self_check || {}).rows || [])[0];
    if (!h) return null;
    return el('div', { class: 'rc-row' }, el('div', {}, chip(h.ok ? '맞음' : '확인 필요', h.ok ? 'cash' : 'warn'), ' ', el('span', { text: `저녁 자체 점검 ${dayText(h.day)} ${h.at} · ${h.line}` })),
      (h.problems || []).length ? el('ul', {}, h.problems.map((t) => el('li', { class: 'bad', text: easy(t) }))) : null);
  }
  // [12-31 사용자 요청] 봇이 굴리는 돈의 투자 원금(넣은 돈 − 뺀 돈)과 원금 대비 손익(principal.py). keys 를 주면 그 시장만.
  function principalCard(d, keys = ['kr', 'us']) {
    const all = d.principal || {}, shown = keys.filter((k) => all[k]);
    if (!shown.length) return null;
    const NAME = { kr: '국내 봇', us: '미국 봇' }, money = (k, v) => (k === 'us' ? fmtUsd(v) : fmtWon(v));
    const rows = shown.map((k) => ({ k, ...all[k] })), auto = rows.some((r) => r.by !== 'user');
    const flows = rows.flatMap((r) => (r.flows || []).map((f) => ({ ...f, k: r.k }))).sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
    return card('투자 원금', rows.map((r) => `${NAME[r.k]} ${fmtPct(r.rate, 1)}`).join(' · '),
      dense([
        { label: '구분', lead: true, cell: (r) => NAME[r.k] },
        { label: '넣은 돈', right: true, cell: (r) => money(r.k, r.amount) },
        { label: '지금', right: true, cell: (r) => money(r.k, r.asset) },
        { label: '손익', right: true, tone: (r) => cls(r.pnl), cell: (r) => money(r.k, r.pnl) },
      ], rows),
      el('div', { class: 'note', text: `${rows.map((r) => `${NAME[r.k]} ${String(r.day || '').slice(5)} 기준`).join(' · ')} · 직접 산 종목은 뺌${auto ? ' · 넣은 돈은 봇이 어림한 값이라 PC 프로그램에서 고칠 수 있습니다' : ''}` }),
      flows.length ? el('details', { class: 'minor-more', 'data-fold': `principal-${shown.join('')}` }, el('summary', { text: `넣고 뺀 돈 ${flows.length}건` }),
        flows.slice(0, 30).map((f) => el('div', { class: 'rc-row' }, el('span', { class: 'muted num', text: `${String(f.day).slice(2)} ` }), `${NAME[f.k]} `,
          el('b', { class: 'num', text: `${f.amount > 0 ? '넣음' : '뺌'} ${money(f.k, Math.abs(f.amount))}` })))) : null);
  }
  // 전체 자산을 계좌별로 나눈 막대(글자 줄과 같은 순서)
  function assetBar(parts, grand) {
    return el('div', { class: 'asset-bar', role: 'img', 'aria-label': parts.map((p) => `${p.label} ${fmtPct((p.krw / grand) * 100, 0)}`).join(' · ') },
      parts.map((p, i) => el('span', { class: `s${i + 1}`, style: `flex-grow:${Math.max(0.5, (p.krw / grand) * 100).toFixed(2)}` })));
  }
  // 미국 상태 한 줄: '미국 오늘 매매 완료/조건 대기 · 규칙 B · 주식 60% (전날 VIX 15.7 · 12-23)' → 쉬운 말
  const usStatus = (t) => easy(t).replace(/^미국 /, '').replace('오늘 매매 완료/조건 대기', '오늘 할 매매 끝 · 새 조건을 기다리는 중').replace('실거래 정지', '꺼짐')
    .replace('정규장 개장 즉시~마감 1시간 전 대기', '미국장이 열리면 시작').replace('채점', '순위 계산');
  function renderHome(d) {
    const out = [];
    const kr = d.kr || {}, us = d.us || {};
    const sum = kr.summary;
    // 맨 위: 국내 매매 꺼짐(노랑, 가장 큼) → 자료 오류(빨강) → 점검(노랑, 작게). 오래된 자료 안내는 회색 띠(#stale).
    const off = krOffAlert(d);
    if (off) out.push(off);
    if (d.errors && d.errors.length) out.push(alertBox('err', '일부 자료를 만들지 못했습니다', el('div', { class: 'alert-line', text: d.errors.join(', ') })));
    (d.health || []).filter((h) => !(off && h.key === 'kr_off'))
      .forEach((h) => out.push(alertBox('warn small', null, el('div', { class: 'alert-line', text: `[점검] ${easy(h.message)}` }))));
    const today = todayLine(d);
    const { parts, grand } = assetTotals(d);
    const hero = card(isNum(grand) ? '전체 자산' : '총자산', isNum(grand) ? '토스 국내와 미국 · 현금 포함' : '국내 계좌 · 현금 포함',
      el('div', { class: 'hero num', text: isNum(grand) ? fmtWon(grand) : sum ? fmtWon(sum.total) : NONE }),
      isNum(grand) ? assetBar(parts, grand) : null,
      isNum(grand) ? el('div', { class: 'asset-parts' }, parts.map((p, i) => el('span', { class: 'part' }, el('i', { class: `sw s${i + 1}` }), el('span', { class: 'k', text: p.label }), ' ', el('b', { class: 'num', text: p.text }),
        el('span', { class: 'muted', text: ` ${fmtPct((p.krw / grand) * 100, (p.krw / grand) * 100 < 1 ? 1 : 0)}` })))) : null,
      sum ? el('div', { class: 'hero-sub' },
        el('span', { class: cls(sum.pl), text: `${isNum(grand) ? '토스 국내 ' : ''}평가손익 ${fmtWon(sum.pl)} (${fmtPct(sum.pl_rate)})` }),
        // '오늘' 한 줄이 있으면 오늘 값은 거기에만 둡니다(같은 화면에 서로 다른 '오늘' 이 둘 보이지 않게).
        today || (krClosed(d) && !sum.day) ? null : [' · ', el('span', { class: cls(sum.day), text: `${krClosed(d) ? '마지막 거래일' : '오늘'} ${fmtWon(sum.day)} (${fmtPct(sum.day_rate)})` })]) : empty('보유 조회 전입니다'),
      today,
      isNum(us.value) ? el('div', { class: 'muted', style: 'margin-top:6px' }, `${isNum(grand) ? '토스 미국 평가손익 ' : `미국 ${fmtUsd(us.value)} · 손익 `}`, el('span', { class: cls(us.pnl), text: fmtUsd(us.pnl) })) : null,
      el('div', { style: 'margin-top:10px' }, statusPills(d)), krDayLine(d),
      (d.rules || {}).kr_h1 ? krMarketLine(d.kr_h1, (d.rank_now || {}).kr) : null,
      d.status && d.status.us_status ? el('div', { class: 'muted', style: 'font-size:13px;margin:4px 0 6px', text: `미국 자동매매: ${usStatus(d.status.us_status)}` }) : null);
    out.push(hero);
    const moneyBox = principalCard(d);
    if (moneyBox) out.push(moneyBox);
    const nextBox = nextCheckCard(d, ['KR', 'US']);
    if (nextBox && S.width < 1040) out.push(nextBox);         // 휴대폰은 자산 바로 아래 · 넓은 화면은 오른쪽 맨 위
    const trends = homeTrends(d);
    if (trends) out.push(trends);
    // [12-23] 넓은 화면은 히트맵을 펼친 채로(직접 접으면 접힌 대로) — 예전엔 왼쪽 아래가 비어 있었습니다.
    if (S.width >= 1040 && !S.shut.has('home|map')) S.open.add('home|map');
    out.push(mapCard(d));                    // [10-16] 히트맵 시트를 홈으로 합침
    // 히트맵 칸을 누르면 일봉 상세를 옆(넓은 화면)·위(휴대폰)에 엽니다. 다른 탭과 같은 방식.
    const pm = S.pick ? S.pick.split(':')[0] : null;
    const idle = [];
    const wrap = () => layout(pm ? pickPanel(d, pm) : null, out, idle);
    const t = d.today;
    if (!t) { idle.push(missing('오늘 할 일')); return wrap(); }
    // 국내 매매 꺼짐은 맨 위 알림에 이미 크게 있으므로 '지금 확인' 목록에서는 뺍니다.
    const urgent = (t.urgent || []).filter((r) => !(off && r.kind === 'info' && r.market === '국내' && /매매가 꺼져/.test(r.title || '')));
    const now = kstNow();
    const sameDay = (d.generated_at || '').slice(0, 10) === now.date;
    // [11-03 웹 고도화 16] 미국 줄(end 있음)은 끝 시각까지 '진행 중' · 자정을 넘겨도(시작 23:30 · 끝 05:00) 이어서 봅니다.
    const within = (p) => (p.time <= p.end ? now.hm >= p.time && now.hm < p.end : now.hm >= p.time || now.hm < p.end);
    const plan = (t.schedule || []).map((p) => (p.end
      ? { ...p, running: sameDay ? within(p) : !!p.running, done: false }
      : { ...p, done: sameDay ? p.time <= now.hm : p.done }));
    const next = plan.find((p) => !p.done && !p.running);
    // [12-26] 빈 카드 셋(지금 확인 · 매수 대기 · 매수 안 한 이유)은 한 줄로. 내용이 있는 것만 카드로 폅니다.
    const waiting = t.waiting || [], skipped = t.skipped || [];
    if (urgent.length) idle.push(card('지금 확인', `${urgent.length}건`, itemList(urgent, '확인할 것이 없습니다')));
    if (waiting.length) idle.push(card('살 예정인 종목', `${waiting.length}종목`, itemList(waiting, '대기 종목이 없습니다')));
    if (skipped.length) idle.push(card('사려다 못 산 종목', `${skipped.length}종목`, itemList(skipped, '오늘 막힌 종목이 없습니다', 12)));
    const none = [urgent.length ? '' : '지금 확인할 것', waiting.length ? '' : '살 예정인 종목', skipped.length ? '' : '사려다 못 산 종목'].filter(Boolean);
    if (none.length) idle.push(el('div', { class: 'none-line muted', text: `${none.join(' · ')} 없음` }));
    if (nextBox && S.width >= 1040) idle.push(nextBox);
    const again = recheckCard(d);
    if (again) idle.push(again);
    const brief = briefCard(d);
    if (brief) idle.push(brief);
    const marketBox = marketCard(d);            // [11-10] 시장 요약 · 주도주 후보 (자료가 없으면 안 보임)
    if (marketBox) idle.push(marketBox);
    const leadersBox = leadersCard(d);
    if (leadersBox) idle.push(leadersBox);
    const tossBox = tossCard(d);                // [11-28] 토스 투자자별 순매수 순위 · 섹터 순위
    if (tossBox) idle.push(tossBox);
    idle.push(card('오늘 일정', next ? `다음: ${next.time} ${planText(next.title)}` : '오늘 일정 끝',
      el('div', { class: 'timeline' }, plan.map((p) => el('div', { class: p.running ? 'running' : p.done ? 'done' : p === next ? 'next' : '' },
        el('span', { class: 'num', text: p.time }), el('span', { text: planText(p.title) }))))));
    return wrap();
  }

  // ------------------------------------------------------------------ 화면: 국내
  // [10-07] 매도선(손절선)까지 남은 거리의 경고 단계. 혼합1 손절은 고점 대비 −20%.
  //   5% 안 = 'hot'(빨간 바탕) · 13% 안 = 'near'(노란 바탕). 글자색(빨강=상승)과 헷갈리지 않게 바탕색으로 표시합니다.
  const stopLevel = (gap) => (!isNum(gap) ? '' : Math.abs(gap) < 5 ? 'hot' : Math.abs(gap) < 13 ? 'near' : '');
  function stopCell(exit, unmanaged = false) {
    if (unmanaged) return el('span', { class: 'muted', text: '봇이 안 팖' });
    if (!exit || !isNum(exit.gap)) return NONE;
    const level = stopLevel(exit.gap);
    const near = Math.max(0, Math.min(1, 1 - Math.abs(exit.gap) / 20));      // 20% 넘게 남으면 빈 막대 · 닿으면 가득
    const short = lineName(exit.label);
    return [exit.label ? el('span', { class: 'gap-label', text: `${short} ` }) : null,
      el('span', { class: `gap-bar ${level}`, 'aria-hidden': 'true' }, el('i', { style: `width:${(near * 100).toFixed(0)}%` })),
      el('span', { class: `gap ${level}`, text: fmtPct(exit.gap, 1), title: `${short || '파는 기준'} ${fmtPrice(exit.price)}원`,
                         'aria-label': `${short || '파는 기준'}까지 ${fmtPct(exit.gap, 1)}${level === 'hot' ? ' · 가까움' : level === 'near' ? ' · 주의' : ''}` })];
  }
  function exitMeter(exit, market) {
    if (!exit) return null;
    const gap = exit.gap;
    const closeness = Math.max(0, Math.min(1, 1 - Math.abs(gap) / 20));
    const level = stopLevel(gap);
    return el('div', { class: 'meter' },
      el('div', { class: `meter-bar ${level}`, role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(closeness * 100), 'aria-label': '파는 기준까지 거리' },
        el('span', { style: `width:${(closeness * 100).toFixed(0)}%` })),
      el('div', { class: 'meter-text' }, el('span', { text: `${lineName(exit.label)} ${fmtPrice(exit.price, market)}` }), el('span', { class: 'num', text: `${fmtPct(gap, 1)}` })));
  }
  // [12-28 사용자 요청] 당일 등락률 = 종목 자체가 전날 종가보다 얼마나 움직였나(언제 샀는지와 무관).
  //   국내: PC 가 기준가로 계산한 chg(쉬는 현금 ETF 만 토스 하루 손익률) · 미국: chg, 옛 자료는 토스 하루 손익 ÷ 전날 평가금액.
  function dayRate(h) {
    if (isNum(h.chg)) return h.chg;
    if ('value' in h) { const prev = isNum(h.value) && isNum(h.day_pnl) ? h.value - h.day_pnl : null; return isNum(prev) && prev > 0 ? h.day_pnl / prev * 100 : null; }
    return h.source === 'park' && isNum(h.day_rate) ? h.day_rate : null;
  }
  // 휴대폰 두 줄 표시의 당일 등락률(작게)
  const dayTag = (h) => (isNum(dayRate(h)) ? el('span', { class: 'hr-day muted' }, '오늘 ', el('b', { class: `num ${cls(dayRate(h))}`, text: fmtPct(dayRate(h), 1) })) : null);
  function renderKR(d) {
    const kr = d.kr;
    if (!kr) return [missing('국내 계좌')];
    const out = [];
    const s = kr.summary;
    out.push(el('div', { class: 'tiles' },
      tile('총자산', s ? fmtWon(s.total) : '—', s ? `주식 ${fmtCompact(s.eval)} · 현금 ${fmtCompact(s.cash)}` : ''),
      tile('평가손익', s ? fmtWon(s.pl) : '—', s ? fmtPct(s.pl_rate) : '', s ? cls(s.pl) : ''),
      tile('오늘 손익', s ? fmtWon(s.day) : '—', s ? fmtPct(s.day_rate) : '', s ? cls(s.day) : ''),
      tile('봇 종목 손익', kr.bot ? fmtWon(kr.bot.pl) : '—', kr.bot ? `${fmtPct(kr.bot.pl_rate)} · 산 금액 ${fmtCompact(kr.bot.cost)}` : '봇 보유 없음', kr.bot ? cls(kr.bot.pl) : '')));
    const pick = pickRow('KR');
    const KR_LABEL = { core: '봇', watch: '눌림목', manual: '직접', park: '쉬는 현금' };
    const holds = kr.holdings || [];
    // [10-07 P1] 휴대폰(390px)에서 핵심 열이 화면 밖이던 것을 고칩니다.
    //   순서: 종목 → 매도선까지 → 수익률 → 평가손익 → 등락률 → 내 일간 → 현재가 → 평단 → 수량
    //   모든 종목이 같은 경로(예: 전부 모멘텀)면 칩은 정보가 없고 고정 첫 칸만 넓히므로 숨깁니다.
    const mixed = new Set(holds.map((h) => h.source)).size > 1;
    // [11-03 웹 고도화 12] 보유 종목의 오늘 순위와 주간 점검 매도선(상위 keep_n 위)까지 여유(순위 저장 때 값)
    const rk = (d.rank_now || {}).kr || {};
    const heldRank = new Map((rk.held || []).map((r) => [r.symbol, r]));
    const rankCell = (h) => {
      if (h.source !== 'core') return el('span', { class: 'muted', text: h.source === 'manual' ? '' : '—' });
      const r = heldRank.get(h.symbol);
      if (!r) return NONE;
      if (!r.ok) return [`${fmtNum(r.rank)}위 `, chip(easy(String(r.why || '조건 벗어남').replace(/\s*[(（].*$/, '')), 'warn')];
      if (!isNum(rk.keep_n)) return `${fmtNum(r.rank)}위`;
      const room = rk.keep_n - r.rank;
      return el('span', { title: `${fmtNum(rk.keep_n)}위 안이면 계속 보유(${String(rk.day || '').slice(5)} 순위)` },
        `${fmtNum(r.rank)}위 `, room >= 0 ? null : chip('팔 순위', 'warn'));
    };
    // [12-23] 휴대폰: 옆으로 밀어야 보이던 표 대신 한 종목 두 줄(이름 · 흐름 · 수익률 / 매도선까지 · 순위 · 손익). 넓은 화면은 표 그대로.
    const phoneRows = el('div', { class: 'hold-rows m-only' }, holds.map((h) => el('button', { type: 'button', class: 'hold-row', 'aria-pressed': S.pick === `KR:${h.symbol}` ? 'true' : null, onClick: () => pick(h) },
      el('span', { class: 'hr-name' }, el('b', { text: h.name || h.symbol }), h.half ? ' ½' : '', ...(mixed && h.source !== 'core' ? [' ', chip(KR_LABEL[h.source], h.source === 'watch' ? 'cash' : '')] : [])),
      el('span', { class: 'hr-spark' }, dayTag(h), spark(closesOf(d, `KR:${h.symbol}`), { w: 74, level: (h.exit || {}).price })),
      el('span', { class: `hr-rate num ${cls(h.pl_rate)}`, text: fmtPct(h.pl_rate) }),
      el('span', { class: 'hr-stop' }, h.source === 'park' ? el('span', { class: 'muted', text: '쉬는 현금 보관' }) : stopCell(h.source === 'manual' ? null : h.exit, h.source === 'manual'),
        ...(heldRank.size && h.source === 'core' ? [' ', el('span', { class: 'hr-rank' }, rankCell(h))] : [])),
      el('span', { class: `hr-pl num ${cls(h.pl)}`, text: fmtWon(h.pl) }))));
    out.push(card('보유 종목', `${holds.length}종목${mixed ? '' : holds.length ? ` · 전부 ${KR_LABEL[holds[0].source] || '봇'}이 산 종목` : ''} · 누르면 차트`,
      holds.length ? phoneRows : null,
      holds.length ? dense([
        { label: '종목', lead: true, cell: (h) => [el('span', { class: 'sym', text: h.name || h.symbol }), h.half ? ' ½' : '', ...(mixed && h.source !== 'core' ? [' ', chip(KR_LABEL[h.source], h.source === 'watch' ? 'cash' : '')] : [])] },
        { label: '최근 60일', cell: (h) => spark(closesOf(d, `KR:${h.symbol}`), { w: 72, level: (h.exit || {}).price }) || el('span', { class: 'muted', text: NONE }) },
        { label: '파는 기준까지', right: true, cell: (h) => (h.source === 'park' ? el('span', { class: 'muted', text: '쉬는 현금' })
          : stopCell(h.source === 'manual' ? null : h.exit, h.source === 'manual')) },
        { label: '수익률', right: true, tone: (h) => cls(h.pl_rate), cell: (h) => fmtPct(h.pl_rate) },
        heldRank.size ? { label: isNum(rk.keep_n) ? `순위(${fmtNum(rk.keep_n)}위까지 보유)` : '순위', right: true, cell: rankCell } : null,
        { label: '평가손익', right: true, tone: (h) => cls(h.pl), cell: (h) => fmtWon(h.pl) },
        // [12-28 사용자 요청] 당일 등락률(종목 자체 · 전날 종가 대비) 하나만. 내 보유분 하루 손익률(내 일간)은 뺌
        { label: '등락률', right: true, tone: (h) => cls(dayRate(h)), cell: (h) => fmtPct(dayRate(h), 1) },
        { label: '현재가', right: true, cell: (h) => fmtPrice(h.price) },
        { label: '평균 매수가', right: true, cell: (h) => fmtPrice(h.avg) },
        { label: '수량', right: true, cell: (h) => fmtQty(h.qty) },
      ].filter(Boolean), holds, { onPick: pick, selected: S.pick, key: (h) => `KR:${h.symbol}` }) : empty('보유 종목이 없습니다')));
    out.push(assetCompareCard(kr));            // [12-17 W5] 보유 표가 먼저, 봇 vs 코스피는 그 아래
    const rules = d.rules || {};
    const idle = [];
    const nextBox = nextCheckCard(d, ['KR']);
    if (nextBox) idle.push(nextBox);
    if (rules.kr_h1) idle.push(h1PlanCard(d.kr_h1, 'KR', pick, d));
    if (rules.kr_h1) idle.push(rankNowCard((d.rank_now || {}).kr, 'KR', pick,
      (krMarket(d.kr_h1, (d.rank_now || {}).kr) || {}).state === 'block'));   // [11-04] VKOSPI 해제면 막지 않음 · [12-22] 해제 한도가 지났으면 막음
    const watch = d.watchlist || [];
    if (rules.kr_watch_buy !== false) out.push(card('눌림목 관찰목록', `${watch.length}종목 · 전일 종가 기준`, watch.length ? dense([
      // 지지선이 무엇인지가 핵심입니다. 진입 방식 이름에서 선 이름만 뽑습니다.
      // (예: '5분봉 반등·지지 (60일선)' -> '60일선', '20일선 회복' -> '20일선')
      { label: '종목', lead: true, cell: (w) => [chip(supportChip(w.mode), 'idx'), ' ', el('span', { class: 'sym', text: w.name || w.symbol })] },
      { label: '점수', right: true, cell: (w) => w.score },
      { label: '진입선', right: true, cell: (w) => fmtPrice(w.entry) },
      { label: '전일종가', right: true, cell: (w) => fmtPrice(w.prev_close) },
      { label: '진입선까지', right: true, cell: (w) => fmtPct(isNum(w.entry) && isNum(w.prev_close) && w.prev_close > 0 ? (w.entry / w.prev_close - 1) * 100 : null, 1) },
      { label: '고점대비', right: true, tone: (w) => cls(w.drop), cell: (w) => fmtPct(w.drop, 1) },
      { label: '거래량', right: true, cell: (w) => fmtTimes(w.vol) },
    ], watch, { onPick: pick, selected: S.pick, key: (w) => `KR:${w.symbol}` }) : empty('관찰 종목이 없습니다')));
    const ranks = rules.kr_h1 ? [] : (d.ranks || []);
    if (ranks.length) {
      out.push(card('모멘텀 순위', `오늘 채점 상위 ${ranks.length}`, el('details', {}, el('summary', { text: '펼치기' }), dense([
        { label: '#', right: true, cell: (r) => ranks.indexOf(r) + 1 },
        { label: '종목', lead: true, cell: (r) => [el('span', { class: 'sym', text: r.name || r.symbol }), r.rsi_div ? chip('RSI 약세', 'warn') : null] },
        { label: '점수', right: true, cell: (r) => r.score },
        { label: '종가', right: true, cell: (r) => fmtPrice(r.close) },
        { label: '1일', right: true, tone: (r) => cls(r.change), cell: (r) => fmtPct(r.change, 1) },
        { label: 'RSI', right: true, cell: (r) => fmtNum(r.rsi, 0) },
        { label: '거래량비', right: true, cell: (r) => fmtNum(r.udv, 2) },
      ], ranks, { onPick: pick, selected: S.pick, key: (r) => `KR:${r.symbol}` }))));
    }
    return layout(pickPanel(d, 'KR'), out, idle);
  }

  // [09-28 화면 정리] 혼합1 이번 주 계획. 예전 점수 순위·점수 후보 대신 실제로 사고파는 목록을 보여 줍니다.
  // [10-07] 국내 규칙 문구는 PC 프로그램이 장부에 남긴 실제 규칙(plan.rule)을 씁니다(예전 문구는 '12-1개월' 뿐이었음).
  //   시장 필터 판정과, 그 때문에 사지 않은 종목(plan.buy_blocked)도 함께 보여 줍니다.
  // [10-27] 미국 규칙 B · VIX 계단 설명 한 줄
  // [11-03 웹 고도화 13] VIX 가 이 값으로 마감하면 다음 장 주식 비중(us_vix.replay 와 같은 계단 · 18 밑이면 기본으로)
  function ladderNext(l, vix) {
    if (!l || !isNum(vix) || !isNum(l.target)) return null;
    const steps = (l.steps || []).filter((s) => isNum(s[0]) && isNum(s[1])).sort((a, b) => a[0] - b[0]);
    const level = Math.max(0, ...steps.filter(([v]) => vix >= v).map(([, p]) => p));
    const target = vix < l.reset ? l.base : Math.max(l.target, level);
    const up = steps.find(([, p]) => p > target);
    return { target, up, down: target > l.base ? l.reset : null };
  }
  // [12-28] 한 줄로 길던 VIX 설명을 세 줄로: [지금 비중, 공포지수별 비중, 비중 맞추는 법]
  function usLadderRows(l, vixNow = null) {
    if (!l) return [['주식 비중', '공포지수(VIX)에 따라 바꿈']];
    const park = l.park || 'SGOV';
    // [12-29] 작은 매수에 쓸 달러(keep_cash %)를 남기는 날부터는 주식 · SGOV · 달러 셋으로 적음
    const rest = isNum(l.target) ? 100 - l.target : 0, keep = l.cash_from && isNum(l.keep_cash) ? Math.min(l.keep_cash, rest) : 0;
    let now = isNum(l.target) ? `목표 주식 ${fmtPct(l.target, 0)} · 단기 국채 ETF(${park}) ${fmtPct(rest - keep, 0)}${keep > 0 ? ` · 달러 ${fmtPct(keep, 0)}` : ''}` : '오늘 비중 아직 없음';
    if (isNum(l.vix)) now += ` · 전날 공포지수 ${fmtNum(l.vix, 1, 1)}${l.vix_day ? `(${String(l.vix_day).slice(5)})` : ''}${l.fresh === false ? ' · 최신 아님' : ''}`;
    const v = vixNow && isNum(vixNow.price) ? vixNow.price : null, n = ladderNext(l, v);
    if (n) {
      now += ` · 지금 값 ${fmtNum(v, 2, 2)}로 끝나면 다음 장은 주식 ${fmtPct(n.target, 0)}`;
      if (n.up) now += ` · ${fmtNum(n.up[0])}까지 ${fmtNum(Math.max(0, n.up[0] - v), 2, 2)} 남음`;
    }
    const steps = (l.steps || []).map(([x, p]) => `${fmtNum(x)} 이상 ${fmtPct(p, 0)}`).join(' · ');
    return [['지금 비중', now],
      ['공포지수(VIX)별 주식 비중', `평소 ${fmtPct(l.base, 0)} · ${steps} · ${fmtNum(l.reset)} 밑으로 내려오면 ${fmtPct(l.base, 0)}로 되돌림`],
      ['비중 맞추기', `목표와 ${fmtNum(l.band)}%p 넘게 벌어지면 · ${ladderHow(l)}`],
      ...(l.cash_from ? [['새 종목 살 돈', `${String(l.cash_from).slice(5)}부터 손에 든 달러로만 삼(봇 자산의 ${fmtPct(l.keep_cash, 0)}를 남겨 둠) · 주식이 목표보다 ${fmtNum(l.band)}%p 넘게 모자랄 때만 ${park}를 팔아서 삼`]] : [])];
  }

  // [12-03] 비중 맞추는 방법(줄임 lowmom·pro · 늘림 topmom·pro · 되돌림 cut). 예전 자료(trim·add 없음)는 비율대로.
  function ladderHow(l) {
    const when = l.trim_when === 'month' ? '많으면 다음 달 첫 점검 때 ' : '많으면 ';      // [12-25] 주가가 올라 넘친 것
    const down = l.trim === 'lowmom' ? `${when}순위 낮은 종목부터 줄이고` : `${when}모든 종목을 조금씩 줄이고`;
    const cap = isNum(l.add_cap) ? `(한 종목은 고르게 나눈 몫의 ${fmtNum(l.add_cap, 1, 0)}배까지)` : '';
    const up = l.add !== 'topmom' ? '모자라면 모든 종목을 조금씩 더 삼' : l.cash_from && l.short_first === 'held' ? `모자라면 순위 높은 보유 종목부터 더 삼${cap}`
      : `모자라면 빈자리를 새 종목으로 채운 뒤 순위 높은 보유 종목을 더 삼${cap}`;
    return `${down}, ${up}${l.cut === 'lowmom' ? ` · 공포지수가 내려와 되돌릴 때는 순위 낮은 종목부터 팖${l.cut_part ? '(마지막 종목은 필요한 만큼만)' : ''}` : ''}`;
  }

  // [10-28] 지금 실계좌 규칙 순위(국내 혼합1 · 미국 6-1개월). PC 프로그램 '국내 순위'·'미국 순위'와 같은 자료.
  // [11-03 웹 고도화 6] 새로 사지 않는 이유를 나눠 적습니다(예전엔 buyable=false 면 모두 '신고가 아님').
  //   block = 이번 주 국내 시장 필터로 신규 매수를 멈춘 주(주간 점검 장부) · floor = 새로 살 때 12-1 하한(%)
  function nowState(r, block = false, floor = null) {
    if (r.held) return ['보유', 'core'];
    if (!r.ok) return [/^토스 소수점/.test(r.why || '') ? '소수점 매수 안 됨' : easy(String(r.why || '조건 안 맞음').replace(/\s*[(（].*$/, '')), ''];      // 괄호 속 가격은 빼고 짧게
    if (r.buyable === false) {
      if (r.new_high === false) return ['60일 최고가 아님', 'warn'];
      if (r.mom_low === true || (isNum(floor) && isNum(r.mom) && r.mom < floor)) return [`1년 상승률 ${fmtPct(isNum(floor) ? floor : 0, 0)} 아래`, 'warn'];
      // 조건 확인(checks)에 이유가 있으면 그 이유를 적습니다(예전엔 모두 '새로 안 삼')
      const why = String(((r.checks || {}).verdict) || '').split(' · ')[1];
      return [why ? easy(why) : '지금은 안 삼', 'warn'];
    }
    if (block) return ['코스피 약세로 보류', 'warn'];
    return ['살 수 있음', 'idx'];
  }
  function rankNowCard(v, market, pick, block = false) {
    const rows = (v && v.rows) || [];
    // [11-16] 미국 순위 기간 이름은 PC 가 보낸 label(지금 '9-1')
    const usLabel = (v && v.label) || '순위';
    const rise = UPTREND(market === 'US' ? String(usLabel).split('-')[0] : 12);
    const title = market === 'US' ? '미국 종목 순위' : '국내 종목 순위';
    if (!rows.length) return card(title, market === 'US' ? '아침에 하루 한 번 계산' : '거래일 15:35 뒤 하루 한 번 계산', empty('아직 순위가 없습니다'));
    // [12-11 사용자 요청] 국내는 상위 밖 보유 종목도 아래에 붙이고(PC 순위 표와 같음), 누르면 상세 '조건' 칸(체크리스트)으로
    const shown = new Set(rows.map((r) => r.symbol));
    const extra = market === 'KR' ? ((v && v.held) || []).filter((r) => !shown.has(r.symbol)) : [];
    const sub = [v.day ? String(v.day).slice(5) : null, isNum(v.ranked) ? `${fmtNum(v.ranked)}종목 중 ${rows.length}위까지` : null,
      extra.length ? `그 밖의 보유 ${extra.length}` : null,
      isNum(v.keep_n) ? `${fmtNum(v.keep_n)}위 안이면 계속 보유` : null, market === 'KR' ? '누르면 조건 확인' : null].filter(Boolean).join(' · ');
    const onPick = market === 'KR' ? (r) => { S.sub = 'check'; pick(r); } : pick;
    const cols = [
      { label: '순위', right: true, cell: (r) => r.rank },
      { label: '종목', lead: true, cell: (r) => el('span', { class: 'sym', text: market === 'US' ? r.symbol : (r.name || r.symbol) }) },
      { label: '상태', cell: (r) => { const [t, k] = nowState(r, block, v.min_mom); return chip(t, k); } },
      { label: rise, right: true, tone: (r) => cls(r.mom), cell: (r) => fmtPct(r.mom, 1) },
      market === 'KR' ? { label: '종합(100)', right: true, cell: (r) => fmtNum(r.rank_pct, 1, 1) } : null,
      market === 'KR' ? { label: '차트(17)', right: true, cell: (r) => (isNum(r.score17) ? r.score17 : NONE) } : null,
    ].filter(Boolean);
    return card(title, sub, el('p', { class: 'muted', text: market === 'KR'
      ? '순위 = 1년 동안 꾸준히 오른 힘 절반과 차트 점수(17점 만점) 절반을 합친 종합 점수 순. 1년 상승률은 최근 1달을 뺀 값입니다.'
      : `순위 = ${rise} 순(최근 1달은 뺀 값)` }),
      el('details', {}, el('summary', { text: '펼치기' }),
        dense(cols, rows.concat(extra), { onPick, selected: S.pick, key: (r) => `${market}:${r.symbol}` })));
  }

  function h1PlanCard(plan, market, pick, d = {}) {
    const cur = market === 'US' ? 'USD' : 'KRW';
    const isB = market === 'US' && !!plan && plan.rule === 'B';
    const usLabel = ((((d || {}).rank_now || {}).us || {}).label) || '순위';     // [11-16] 지금 '9-1'
    const rise = UPTREND(market === 'US' ? String(usLabel).split('-')[0] : 12);
    const title = market === 'US' ? `미국 이번 ${isB ? '달' : '주'} 매매 계획` : '국내 이번 주 매매 계획';
    if (!plan || !plan.week) return card(title, '아직 정하기 전', empty('그 주(미국은 그 달) 첫 거래일에 계획을 세웁니다'));
    // [11-03 웹 고도화 8] 미국은 티커로(보유 표·순위 표와 같은 이름) · 회사 이름은 넓은 화면에서만
    const name = (r) => (market === 'US'
      ? [el('span', { class: 'sym', text: r.symbol }), ...(r.held ? [' ', chip('보유', 'core')] : []), r.name && r.name !== r.symbol ? el('span', { class: 'muted wide-only', text: ` ${r.name}` }) : null]
      : [el('span', { class: 'sym', text: r.name || r.symbol }), ...(r.held ? [' ', chip('보유', 'core')] : [])]);
    const sub = `${plan.day ? String(plan.day).slice(5) : plan.week}에 정함 · 한 종목에 ${fmtMoney(plan.slot, cur)}`
      + (isNum(plan.ranked) ? ` · ${fmtNum(plan.ranked)}종목 순위 기준` : '');
    const list = (rows, extra) => dense([
      { label: '종목', lead: true, cell: (r) => name(r) },
      rows.some((r) => isNum(r.mom)) ? { label: rise, right: true, tone: (r) => cls(r.mom), cell: (r) => fmtPct(r.mom, 1) } : null,
      ...(extra || []),
    ].filter(Boolean), rows, { onPick: pick, selected: S.pick, key: (r) => `${market}:${r.symbol}` });
    const sell = plan.sell || [], buy = plan.buy || [], left = plan.left || [], blocked = plan.buy_blocked || [];
    const lowMom = plan.low_mom || [], notHigh = plan.not_high || [];
    // [11-03 웹 고도화 7] 미국 계획 옆 실제 체결(계획한 날부터 봇 체결 합)
    const results = plan.results || null;
    const filled = (r, side) => { const x = results && results[r.symbol]; return x && x[side] > 0 ? fmtUsd(x[side]) : null; };
    const unbought = results ? buy.filter((r) => !filled(r, 'buy')) : [];
    // [12-26] 국내도 계획 옆에 실제 결과(그 주 봇 체결 · 못 산 이유). 옛 자료(done 없음)는 예전처럼.
    const done = market === 'KR' && plan.done ? plan.done : null;
    const count = (r, side) => ((done || {})[r.symbol] || {})[side] || 0;
    const krMissed = done ? buy.filter((r) => !count(r, 'buy')) : [];
    const doneText = done && (sell.length || buy.length) ? ` → 실제로 ${sell.filter((r) => count(r, 'sell')).length}종목 팔고 ${buy.length - krMissed.length}종목 삼` : '';
    // 손절은 늘 '고점 대비 하락' 이라 설정 부호(−20 / 20)와 관계없이 −로 씁니다.
    const stop = isNum(plan.stop) && plan.stop !== 0 ? `산 뒤 최고가보다 ${fmtPct(Math.abs(plan.stop), 0)} 내리면 팖` : '손절 없음';
    const keep = isNum(plan.keep) ? fmtPct(plan.keep, 0) : NONE;
    const rules = isB
      ? [['순위', `${rise} 순(최근 1달은 뺀 값)`],
         ['살 때', '100일선 위에 있고, 최근 90일에 하루 15% 넘게 급등락한 날이 없는 종목(거래량이 크게 늘며 움직인 날은 괜찮음) · 최대 10종목'],
         ['팔 때', `매달 첫 거래일에 살 수 있는 종목 중 10위 밖이거나 전체 순위 상위 ${keep} 밖이면 교체 · 100일선 아래로 가도 보유 · ${stop}`],
         ...usLadderRows(plan.ladder, (((d.brief || {}).items) || []).find((r) => r.label === 'VIX') || null)]
      : market === 'US'
      ? [['순위', `${rise} 순(최근 1달은 뺀 값)`],
         ['매주 첫 장', `조건에서 벗어나거나 순위 상위 ${keep} 밖이면 팖 · 매달 첫 점검은 10위 밖 교체 · ${stop}(장중)`
           + (plan.market_filter === true ? ' · 시장이 100일선 아래면 새로 안 삼' : '')]]
      : [['순위와 살 때 조건', plan.rule ? el('ul', { class: 'rule-lines' }, ruleLines(plan.rule).map((t) => el('li', { text: t }))) : '1년 상승률 순'],
         ['매일 15:18', `${stop}${isNum(plan.g_stop) && plan.g_stop !== 0 ? `(산 값보다 ${fmtNum(plan.g_gain, 1, 0)}% 넘게 올랐던 종목은 ${fmtPct(Math.abs(plan.g_stop), 1)})` : ''}${plan.daily_ma ? ' · 100일선 아래로 내려가면 팖' : ''}`
           + (plan.score_drop ? ` · 차트 점수가 산 날보다 ${fmtNum(plan.score_drop)}점 넘게 내려가면 팖` : '')
           + (plan.open_exit ? ' · 15:18에 정하고 다음 거래일 시작 가격에 팖' : '')],
         ...((plan.open_exits || []).length
           ? [['내일 시작 가격에 팔 종목', plan.open_exits.map((r) => `${r.name || r.symbol} ${mmdd(r.sell_on)} (${easy(r.label || '매도')})`).join(' · ')]]
           : []),
         ['매주 첫 거래일', `순위 상위 ${keep} 밖이거나 조건에서 벗어나면 팖 · 매달 첫 점검은 ${fmtNum(plan.monthly_keep || plan.slots || 10)}위 밖도 교체`
           + (isNum(plan.share_limit) ? ` · 1주 값이 한 종목 몫의 ${fmtNum(plan.share_limit, 1, 0)}배까지면 1주만 삼` : '')]];
    let unboughtNote = null;
    if (unbought.length) {
      const l = plan.ladder || {};
      const full = isB && isNum(l.share) && isNum(l.target) && l.share >= l.target - 1;
      unboughtNote = el('div', { class: 'chart-note', text: `못 산 종목 ${unbought.map((r) => r.symbol).join(', ')}`
        + (full ? ` · 주식 비중이 ${fmtPct(l.share, 1)}로 목표(${fmtPct(l.target, 0)})에 닿아 살 돈이 남지 않음` : '')
        + (isB ? ' · 빈자리는 다음 날부터 그날 순위로 채움' : '') });
    }
    // [12-17 W2] 규칙 설명은 접어 두고(한 줄 요약), 시장 필터·목록은 그대로 보입니다.
    return card(title, sub,
      el('details', { class: 'rule-more', 'data-fold': `rules-${market}` },
        el('summary', { text: '사고파는 규칙 보기' }),
        el('dl', { class: 'rulebox' }, rules.flatMap(([k, v]) => [el('dt', { text: k }), v instanceof Node ? el('dd', {}, v) : el('dd', { text: v })]))),
      market === 'KR' ? krDayLine(d) : null, market === 'KR' ? krMarketLine(plan, (d.rank_now || {}).kr) : null,
      el('h3', { class: 'minor', text: `들고 갈 종목 ${(plan.top || []).length} (살 수 있는 종목 중 순위 순)` }),
      (plan.top || []).length ? list(plan.top) : empty('조건에 맞는 종목이 없습니다'),
      el('h3', { class: 'minor', text: `팔 종목 ${sell.length} · 살 종목 ${buy.length}${left.length ? ` · 다시 살 종목 ${left.length}` : ''}${blocked.length ? ` · 코스피 약세로 보류 ${blocked.length}` : ''}${doneText}` }),
      sell.length ? list(sell, [done ? { label: '결과', right: true, cell: (r) => (count(r, 'sell') ? `${fmtNum(count(r, 'sell'))}주 팖` : chip('못 팖', 'warn')) } : null,
        { label: '이유', cell: (r) => easy(r.why) },
        results ? { label: '실제', right: true, cell: (r) => filled(r, 'sell') || '안 팜' } : null].filter(Boolean)) : null,
      buy.length ? list(buy, [results ? { label: '실제', right: true, cell: (r) => filled(r, 'buy') || '안 삼' }
        : done ? { label: '결과', right: true, cell: (r) => (count(r, 'buy') ? `${fmtNum(count(r, 'buy'))}주 삼` : chip('못 삼', 'warn')) }
        : { label: '구분', cell: () => '매수' }]) : null,
      krMissed.length ? el('div', { class: 'chart-note' }, krMissed.map((r) => el('div', { text: `${r.name || r.symbol} 못 산 이유 · ${easy((plan.missed || {})[r.symbol] || '기록 없음')}` }))) : null,
      unboughtNote,
      left.length ? list(left, [{ label: '구분', cell: () => '다음 거래일 15:18에 다시 삼' }]) : null,
      blocked.length ? list(blocked, [{ label: '구분', cell: () => '코스피가 약해 이번 주 안 삼' }]) : null,
      !sell.length && !buy.length && !left.length && !blocked.length ? empty(isB ? '이번 달 매도·매수 없음' : '이번 주 매도·매수 없음') : null,
      // [11-03 웹 고도화 6] 순위·자격은 됐지만 새로 사지 않은 종목(보유 종목은 그대로 둠)
      lowMom.length || notHigh.length ? el('details', { class: 'minor-more', 'data-fold': `nobuy-${market}` },
        el('summary', { text: `순위는 되지만 안 산 종목 ${lowMom.length + notHigh.length}` }),
        lowMom.length ? list(lowMom, [{ label: '이유', cell: () => `1년 상승률이 ${fmtPct(isNum(plan.min_mom) ? plan.min_mom : 0, 0)} 아래` }]) : null,
        notHigh.length ? list(notHigh, [{ label: '이유', cell: () => '최근 60일 최고가를 못 넘음' }]) : null) : null);
  }

  // ------------------------------------------------------------------ 화면: 미국
  // [12-24] 해외주식 양도세 어림(토스 + 12-24까지의 신한 체결 기록 · us_tax.py). 산 값을 선입선출 / 이동평균 두 가지로 계산해 나란히.
  function usTaxCard(t) {
    if (!t || !t.fifo || !t.avg) return null;
    const man = (v) => `${fmtNum(v / 1e4, 0)}만원`;
    const span = (k) => { const [a, b] = [t.fifo[k], t.avg[k]].sort((x, y) => x - y); return b - a < 5e4 ? man((a + b) / 2) : `${man(a)} ~ ${man(b)}`; };
    const unknown = t.unknown || [];
    const pick = (k) => (row) => man(row[k]);
    const rows = [
      { label: '올해 판 손익', fifo: t.fifo.profit, avg: t.avg.profit, tone: true },
      ...Object.entries(t.by || {}).map(([k, v]) => ({ label: `└ ${k} ${fmtNum(v.count)}건`, fifo: v.fifo, avg: v.avg, tone: true })),
      { label: '세금', fifo: t.fifo.tax, avg: t.avg.tax },
      { label: '더 벌어도 세금 없는 금액', fifo: Math.max(0, t.fifo.room), avg: Math.max(0, t.avg.room) },
    ];
    return fold('us-tax', card('해외주식 양도세(예상)', `${t.year}년 · ${(t.sources || ['토스']).length > 1 ? '토스 + 지난 신한 매매' : '토스만'}`,
      dense([
        { label: '계산 방법', lead: true, cell: (row) => row.label },
        { label: '선입선출', right: true, tone: (row) => (row.tone ? cls(row.fifo) : ''), cell: pick('fifo') },
        { label: '이동평균', right: true, tone: (row) => (row.tone ? cls(row.avg) : ''), cell: pick('avg') },
      ], rows),
      unknown.length ? el('div', { class: 'note', text: `산 값을 모르는 매도 ${man(t.unknown_krw)}어치는 빼고 계산 · 여기서 난 손익만큼 세금이 달라짐: ${unknown.slice(0, 8).map((u) => `${u.src} ${u.symbol}`).join(' · ')}${unknown.length > 8 ? ` 외 ${unknown.length - 8}` : ''}` }) : null,
      el('div', { class: 'note', text: `${t.year}년 몫은 미국 현지 ${(t.last_trade || '').slice(5)}에 판 것까지 · 세금 = 이익에서 250만원을 뺀 뒤 22% · 예상값이라 신고는 증권사 자료로 하세요` })),
    `${t.year}년 판 손익 ${span('profit')} · 세금 ${span('tax')}`);
  }
  function renderUS(d) {
    const us = d.us;
    if (!us) return [missing('미국 계좌')];
    const out = [];
    out.push(el('div', { class: 'tiles' },
      tile('평가금액', fmtUsd(us.value), us.updated_at ? `${ago(us.updated_at).text} 확인` : ''),
      tile('평가손익', fmtUsd(us.pnl), '', cls(us.pnl)),
      tile('오늘 손익', fmtUsd(us.day_pnl), '', cls(us.day_pnl)),
      tile('남은 달러', fmtUsd(us.buying_power), `순위 계산 ${(us.scan_date || '—').slice(5)}`)));
    if (us.status) out.push(el('div', { class: 'card muted', style: 'font-size:13px', text: `미국 자동매매: ${usStatus(us.status)}` }));
    const valuePoints = (us.history || []).map((p) => ({ x: p.date, y: p.value }));
    const charts = [];                          // [12-17 W5] 보유 표 아래에 붙입니다
    if (comparePoints((us.vs_index || []).map((p) => ({ ...p, kospi: p.index }))).length >= 2) {
      // [11-03 웹 고도화 14] 봇 체결만으로 계산한 수익률 vs S&P500(입금·직접 매매가 섞이지 않음) · 평가금액 추이는 두 번째 단추
      charts.push(compareCard({ title: '봇과 S&P500 비교', points: us.vs_index.map((p) => ({ ...p, kospi: p.index })), idx: 'S&P500', mode: 'usAssetMode',
        since: us.vs_index[1] ? `첫 매수(${us.vs_index[1].date})` : null,
        sub: '넣고 뺀 돈은 빼고 계산 · 뉴욕 날짜',
        note: '봇이 산 종목과 단기 국채 ETF(SGOV)의 수익률입니다. 직접 산 종목과 남은 달러는 넣지 않습니다',
        other: { label: '평가금액', note: '가진 주식의 금액입니다. 돈을 더 넣어 사도 늘어나므로 봇 성적이 아닙니다', currency: 'USD', label2: '미국 평가금액', points: valuePoints } }));
    } else {
      charts.push(card('미국 계좌 금액 흐름', '달러 · 뉴욕 날짜', ...zoomLine('us-value', valuePoints, { currency: 'USD', label: '미국 평가금액' })));
    }
    const pick = pickRow('US');
    const holds = us.holdings || [];
    // [11-03 웹 고도화 8] 휴대폰에서 손익·수익률이 화면 밖이던 것: 티커 → 수익률 → 손익 순, 회사 이름은 넓은 화면에서만.
    const phoneRows = el('div', { class: 'hold-rows m-only' }, holds.map((h) => el('button', { type: 'button', class: 'hold-row', 'aria-pressed': S.pick === `US:${h.symbol}` ? 'true' : null, onClick: () => pick(h) },
      el('span', { class: 'hr-name' }, el('b', { text: h.symbol }), ...(h.bot && !usPark(h) && (h.kind || '모멘텀') === '모멘텀' ? [] : [' ', chip(!h.bot ? '직접' : usPark(h) ? '쉬는 달러' : h.kind, '')])),
      el('span', { class: 'hr-spark' }, dayTag(h), spark(closesOf(d, `US:${h.symbol}`), { w: 74 })),
      el('span', { class: `hr-rate num ${cls(h.rate)}`, text: fmtPct(isNum(h.rate) ? h.rate * 100 : null) }),
      el('span', { class: 'hr-stop' }, `${h.name || ''} · ${fmtUsd(h.price)}`),
      el('span', { class: `hr-pl num ${cls(h.pnl)}`, text: fmtUsd(h.pnl) }))));
    out.push(card('보유 종목', `${holds.length}종목 · 누르면 차트`, holds.length ? phoneRows : null, holds.length ? dense([
      { label: '티커', lead: true, cell: (h) => [el('span', { class: 'sym', text: h.symbol }), ...(h.bot && !usPark(h) && (h.kind || '모멘텀') === '모멘텀' ? [] : [' ', chip(!h.bot ? '직접' : usPark(h) ? '쉬는 달러' : h.kind, '')])] },
      { label: '최근 60일', cell: (h) => spark(closesOf(d, `US:${h.symbol}`)) || el('span', { class: 'muted', text: NONE }) },
      { label: '수익률', right: true, tone: (h) => cls(h.rate), cell: (h) => fmtPct(isNum(h.rate) ? h.rate * 100 : null) },
      { label: '평가손익', right: true, tone: (h) => cls(h.pnl), cell: (h) => fmtUsd(h.pnl) },
      { label: '등락률', right: true, tone: (h) => cls(dayRate(h)), cell: (h) => fmtPct(dayRate(h), 1) },
      { label: '종목', wide: true, cell: (h) => h.name || '' },
      { label: '현재가', right: true, cell: (h) => fmtUsd(h.price) },
      { label: '평균 매수가', right: true, cell: (h) => fmtUsd(h.avg) },
      { label: '수량', right: true, cell: (h) => fmtQty(h.qty) },
      (d.rules || {}).us_h1 && !holds.some((h) => isNum(h.score)) ? null
        : { label: '점수', right: true, cell: (h) => (isNum(h.score) ? `${isNum(h.entry) ? h.entry + '→' : ''}${h.score}` : '—') },
      // [12-28] 지금 규칙은 손절이 없어 모두 '손절 없음' 이던 열은, 손절선이 있는 종목이 있을 때만 보입니다.
      holds.some((h) => isNum(h.stop_gap)) ? { label: '손절까지', right: true, cell: (h) => (h.bot ? (isNum(h.stop_gap) ? fmtPct(h.stop_gap, 1) : '손절 없음') : '봇이 안 팖') } : null,
    ].filter(Boolean), holds, { onPick: pick, selected: S.pick, key: (h) => `US:${h.symbol}` }) : empty('보유 종목이 없습니다')));
    out.push(...charts);
    const taxCard = usTaxCard(d.us_tax);
    if (taxCard) out.push(taxCard);
    if ((d.rules || {}).us_h1) {
      return layout(pickPanel(d, 'US'), out, [h1PlanCard(us.h1, 'US', pick, d), rankNowCard((d.rank_now || {}).us, 'US', pick)]);
    }
    const cand = us.candidates || [];
    out.push(card('모멘텀 매수 후보', `15점 이상 · RSI·roc_skip·거래량 조건 통과 ${cand.length}종목`, cand.length ? dense([
      { label: '티커', lead: true, cell: (c) => el('span', { class: 'sym', text: c.symbol }) },
      { label: '종목', cell: (c) => c.name || '' },
      { label: '점수', right: true, cell: (c) => c.score },
      { label: '종가', right: true, cell: (c) => fmtUsd(c.close) },
      { label: 'RSI', right: true, cell: (c) => fmtNum(c.rsi, 0) },
      { label: 'roc_skip', right: true, tone: (c) => cls(c.roc_skip), cell: (c) => fmtPct(c.roc_skip, 1) },
      { label: '거래량', right: true, cell: (c) => fmtTimes(c.vol) },
    ], cand, { onPick: pick, selected: S.pick, key: (c) => `US:${c.symbol}` }) : empty('조건을 통과한 후보가 없습니다')));
    return layout(pickPanel(d, 'US'), out);
  }

  // ------------------------------------------------------------------ 홈: 보유 종목 히트맵
  // [10-16] 토스 계좌 보유 종목을 한 장으로 봅니다(조회 전용, 매매 규칙과 무관).
  //   네모 크기 = 평가금액 비중 · 색 = 오늘 등락률(또는 수익률) · 업종(WICS·GICS) 또는 계좌별로 묶음.
  //   미국은 시장 지표의 달러/원으로 원화로 바꿔 크기를 맞춥니다. 시세가 없는 종목은 0원으로 그리지 않고 따로 적습니다.
  //   색은 고정 기준: 오늘 ±3%, 수익률 ±20%에서 가장 진합니다. 한국식(빨강 상승 · 파랑 하락), 0 근처는 회색.
  const MAP_SCALE = { day: 3, pl: 20 };
  const MAP_COLOR = { day: '하루 등락률', pl: '수익률' };
  function usdKrw(d) {
    const row = (((d.brief || {}).items) || []).find((r) => r.label === '달러/원');
    return row && isNum(row.price) && row.price > 0 ? row.price : null;
  }
  function mapItems(d, fx) {
    const items = [], noPrice = [];
    for (const h of ((d.kr || {}).holdings || [])) {
      if (!isNum(h.eval) || h.eval <= 0 || !isNum(h.price) || h.price <= 0) { noPrice.push(h.name || h.symbol); continue; }
      items.push({ id: `KR:${h.symbol}`, market: 'KR', symbol: h.symbol, name: h.name || h.symbol, label: h.name || h.symbol,
        krw: h.eval, money: h.eval, currency: 'KRW', day: dayRate(h),
        pl: isNum(h.pl_rate) ? h.pl_rate : null,
        account: h.source === 'manual' ? '국내 직접' : '국내 봇', sector: h.sector || '업종 모름' });
    }
    for (const h of ((d.us || {}).holdings || [])) {
      if (!isNum(h.value) || h.value <= 0 || !isNum(h.price) || h.price <= 0) { noPrice.push(h.symbol); continue; }
      items.push({ id: `US:${h.symbol}`, market: 'US', symbol: h.symbol, name: h.name || h.symbol, label: h.symbol,
        krw: fx ? h.value * fx : null, money: h.value, currency: 'USD',
        day: dayRate(h), pl: isNum(h.rate) ? h.rate * 100 : null,
        account: h.bot ? '미국 봇' : '미국 직접', sector: h.sector || '업종 모름' });
    }
    return { items, noPrice };
  }
  // 정사각형에 가까운 칸으로 나누는 트리맵(squarified). 큰 값부터 한 줄씩 채우고,
  // 다음 값을 넣었을 때 칸이 더 길쭉해지면 그 줄을 닫고 남은 자리에서 새 줄을 시작합니다.
  function squarify(values, x, y, w, h) {
    const out = values.map(() => ({ x, y, w: 0, h: 0 }));
    const total = values.reduce((a, v) => a + (v > 0 ? v : 0), 0);
    if (!(total > 0) || !(w > 0) || !(h > 0)) return out;
    const scale = (w * h) / total;
    const order = values.map((v, i) => [Math.max(0, v) * scale, i]).filter(([a]) => a > 0).sort((a, b) => b[0] - a[0]);
    const worst = (r, side) => {
      let s = 0, mx = 0, mn = Infinity;
      for (const [a] of r) { s += a; mx = Math.max(mx, a); mn = Math.min(mn, a); }
      return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn));
    };
    const place = (r) => {
      const s = r.reduce((a, [v]) => a + v, 0);
      if (w >= h) {
        const cw = h > 0 ? s / h : 0;
        let yy = y;
        for (const [a, i] of r) { const hh = cw > 0 ? a / cw : 0; out[i] = { x, y: yy, w: cw, h: hh }; yy += hh; }
        x += cw; w -= cw;
      } else {
        const rh = w > 0 ? s / w : 0;
        let xx = x;
        for (const [a, i] of r) { const ww = rh > 0 ? a / rh : 0; out[i] = { x: xx, y, w: ww, h: rh }; xx += ww; }
        y += rh; h -= rh;
      }
    };
    let row = [];
    for (const item of order) {
      const side = Math.min(w, h);
      if (!row.length || worst([...row, item], side) <= worst(row, side)) row.push(item);
      else { place(row); row = [item]; }
    }
    if (row.length) place(row);
    return out;
  }
  // 굵은 글자 폭 어림(한글 1.1em, 영문·숫자 0.7em). 넘치면 칸 안에서 말줄임(…)합니다.
  const textEm = (text) => [...String(text)].reduce((a, ch) => a + (ch.charCodeAt(0) > 0x2e80 ? 1.1 : 0.7), 0);
  function treemap(host, groups, total, { colorKey, selected, onPick }) {
    host.replaceChildren();
    // 카드 안쪽 여백(padding)을 뺀 실제 그릴 폭. clientWidth 에는 여백이 들어 있어 그대로 쓰면 오른쪽 끝 칸이 잘립니다.
    const pad = getComputedStyle(host);
    const inner = Math.floor((host.clientWidth || 0) - (parseFloat(pad.paddingLeft) || 0) - (parseFloat(pad.paddingRight) || 0));
    const W = inner > 0 ? Math.max(240, inner) : chartWidth(host);
    const narrow = W < 560;
    const H = Math.round(Math.max(narrow ? 330 : 360, Math.min(narrow ? W * 1.0 : W * 0.5, 600)));   // 홈에 들어가므로 조금 낮게
    const scale = MAP_SCALE[colorKey];
    const box = el('div', { class: 'tm', style: `width:${W}px;height:${H}px` });
    const grects = squarify(groups.map((g) => g.size), 0, 0, W, H);
    groups.forEach((g, gi) => {
      const r = grects[gi];
      if (!(r.w >= 2 && r.h >= 2)) return;
      const head = r.h >= 46 && r.w >= 56 ? 17 : 0;
      const gbox = el('div', { class: 'tm-group', style: `left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px` });
      if (head) put(gbox, el('div', { class: 'tm-ghead', text: `${g.name} · 비중 ${fmtPct((g.size / total) * 100, 1)}`, title: `${g.name} · ${g.items.length}종목` }));
      const rects = squarify(g.items.map((it) => it.size), 1, head + 1, r.w - 2, r.h - head - 2);
      g.items.forEach((it, i) => {
        const t = rects[i];
        if (!(t.w >= 2 && t.h >= 2)) return;
        const w = Math.max(0, t.w - 2), h = Math.max(0, t.h - 2);
        const v = it[colorKey];
        const fill = divergingColor(v, scale);
        const ink = isNum(v) ? inkOn(fill) : css('--ink-2');
        const share = (it.size / total) * 100;
        const desc = `${it.name} · 비중 ${fmtPct(share, 1)} · 등락률 ${fmtPct(it.day, 2)} · 수익률 ${fmtPct(it.pl, 2)}`;
        const tile = el('button', { type: 'button', class: `tm-tile${selected === it.id ? ' on' : ''}`, 'aria-label': desc,
          style: `left:${t.x + 1}px;top:${t.y + 1}px;width:${w}px;height:${h}px;background:${fill};color:${ink}`,
          onClick: () => onPick(it) });
        // 글자 크기: 이름이 칸 너비에 들어가는 크기(최대 24px). 너무 작아지면 10px 로 두고 말줄임.
        //   작은 칸(30×24px 미만)은 글자 없이 색만 — 누르거나 올리면 툴팁·상세가 열립니다.
        const fs = Math.max(10, Math.min(24, (w - 12) / Math.max(2, textEm(it.label)), h / 3.2));
        const weight = `비중 ${fmtPct(share, 1)}`;
        const pfs = Math.max(10, fs * 0.78);
        if (w >= 30 && h >= 24) {
          put(tile, el('span', { class: 'tm-name', text: it.label, style: `font-size:${fs.toFixed(1)}px` }),
            h >= fs * 1.2 + pfs * 1.2 + 6 && textEm(weight) * pfs * 0.9 <= w - 6
              ? el('span', { class: 'tm-val num', text: weight, style: `font-size:${pfs.toFixed(1)}px` }) : null);
        }
        tile.addEventListener('pointermove', (ev) => showTip(ev, `${it.name} ${fmtPct(v, 2)}`,
          `${MAP_COLOR[colorKey]} · 비중 ${fmtPct(share, 1)} · 평가 ${fmtMoney(it.money, it.currency)} · ${colorKey === 'day' ? `수익률 ${fmtPct(it.pl, 1)}` : `등락률 ${fmtPct(it.day, 2)}`} · ${it.sector} · ${it.account}`));
        tile.addEventListener('pointerleave', hideTip);
        put(gbox, tile);
      });
      put(box, gbox);
    });
    put(host, box);
  }
  function mapLegend(colorKey) {
    const m = MAP_SCALE[colorKey];
    const steps = [-1, -2 / 3, -1 / 3, 0, 1 / 3, 2 / 3, 1].map((k) => k * m);
    return el('div', { class: 'tm-legend' },
      el('span', { class: 'muted', text: `색 = ${MAP_COLOR[colorKey]}` }),
      el('span', { class: 'tm-scale', role: 'img', 'aria-label': `${MAP_COLOR[colorKey]} 색 기준: 파랑 하락, 빨강 상승, ±${m}%에서 가장 진함` },
        steps.map((v) => { const c = divergingColor(v, m); return el('i', { style: `background:${c};color:${inkOn(c)}`, text: fmtPct(v, 0) }); })),
      el('span', { class: 'muted', text: '칸 크기 = 금액이 클수록 큼(현금 제외)' }));
  }
  // [10-16] 홈 화면 안의 보유 종목 히트맵 카드(예전 '히트맵' 시트를 홈으로 합침).
  //   버튼(범위·색·묶음)은 카드 안에, 요약은 한 줄로, 비중 순 표는 접어 둡니다(홈이 길어지지 않게).
  function mapCard(d) {
    const fx = usdKrw(d);
    const { items: every, noPrice } = mapItems(d, fx);
    const mine = every.filter((it) => /봇$/.test(it.account));
    const owner = S.mapOwner === 'bot' && mine.length ? 'bot' : 'all', all = owner === 'bot' ? mine : every;
    const scope = S.mapScope, colorKey = S.mapColor, by = S.mapGroup;
    const seg = (label, key, options) => el('div', { class: 'seg', role: 'group', 'aria-label': label },
      options.map(([k, text]) => el('button', { type: 'button', 'aria-pressed': String(S[key] === k), text,
        onClick: () => { S[key] = k; render(true); } })));
    const controls = el('div', { class: 'controls tm-controls' },
      mine.length && mine.length < every.length ? seg('대상', 'mapOwner', [['bot', '봇 종목'], ['all', '직접 산 것까지']]) : null,
      seg('범위', 'mapScope', [['all', '전체'], ['KR', '국내'], ['US', '미국']]),
      seg('색', 'mapColor', [['day', '하루 등락률'], ['pl', '수익률']]),
      seg('묶음', 'mapGroup', [['sector', '업종'], ['account', '계좌']]));
    let items = all.filter((it) => (scope === 'all' ? isNum(it.krw) : it.market === scope))
      .map((it) => ({ ...it, size: scope === 'US' ? it.money : it.krw }))
      .filter((it) => isNum(it.size) && it.size > 0)
      .sort((a, b) => b.size - a.size);
    // [11-03 웹 고도화 9] 업종으로 볼 때는 같은 종목(예: 봇과 직접 둘 다 가진 종목)을 한 칸으로 합칩니다.
    //   오늘·수익률은 금액 비중으로 가중 평균 · 칸을 누르면 큰 쪽 계좌의 상세 · 계좌로 볼 때는 따로.
    if (by === 'sector') {
      const merged = new Map();
      const wavg = (a, wa, b, wb) => (isNum(a) && isNum(b) ? (a * wa + b * wb) / (wa + wb) : isNum(a) ? a : b);
      for (const it of items) {
        const k = `${it.market}:${it.symbol}`, m = merged.get(k);
        if (!m) { merged.set(k, { ...it, accounts: [it.account] }); continue; }
        m.day = wavg(m.day, m.size, it.day, it.size);
        m.pl = wavg(m.pl, m.size, it.pl, it.size);
        if (isNum(m.money) && isNum(it.money) && m.currency === it.currency) m.money += it.money;
        if (isNum(m.krw) && isNum(it.krw)) m.krw += it.krw;
        m.size += it.size;
        if (!m.accounts.includes(it.account)) m.accounts.push(it.account);
        m.account = m.accounts.join('+');
      }
      items = [...merged.values()].sort((a, b) => b.size - a.size);
    }
    const currency = scope === 'US' ? 'USD' : 'KRW';
    if (!items.length) {
      return card('보유 종목 한눈에 보기', null, controls,
        empty(scope === 'all' && !fx ? '환율을 받지 못해 전체 지도를 그릴 수 없습니다. 국내·미국을 따로 보세요.' : '보유 종목이 없습니다'));
    }
    const total = items.reduce((a, it) => a + it.size, 0);
    const groupsMap = new Map();
    for (const it of items) {
      const name = by === 'sector' ? it.sector : it.account;
      if (!groupsMap.has(name)) groupsMap.set(name, { name, items: [], size: 0 });
      const g = groupsMap.get(name);
      g.items.push(it); g.size += it.size;
    }
    const groups = [...groupsMap.values()].sort((a, b) => b.size - a.size);
    // 오늘 비중 가중 등락률 = 오늘 늘어난 금액 합 ÷ 어제 금액 합
    let dayAmt = 0, prevAmt = 0;
    for (const it of items) {
      if (!isNum(it.day)) continue;
      const prev = it.size / (1 + it.day / 100);
      dayAmt += it.size - prev; prevAmt += prev;
    }
    const dayAll = prevAmt > 0 ? (dayAmt / prevAmt) * 100 : null;
    const top = items[0], top3 = items.slice(0, 3).reduce((a, it) => a + it.size, 0);
    const summary = el('div', { class: 'tm-summary' },
      el('span', {}, `${items.length}종목 `, el('b', { class: 'num', text: currency === 'USD' ? fmtUsd(total) : fmtWon(total) })),
      el('span', {}, '오늘 전체 ', el('b', { class: `num ${cls(dayAll)}`, text: fmtPct(dayAll, 2) })),
      el('span', {}, `가장 큰 종목 ${top.name} `, el('b', { class: 'num', text: fmtPct((top.size / total) * 100, 1) }),
        el('span', { class: 'muted', text: ` · 큰 3종목 합 ${fmtPct((top3 / total) * 100, 1)}` })),
      el('span', {}, `가장 큰 ${by === 'sector' ? '업종' : '계좌'} ${groups[0].name} `, el('b', { class: 'num', text: fmtPct((groups[0].size / total) * 100, 1) })));
    const host = el('div', { class: 'chart tm-host' });
    const pick = (it) => pickRow(it.market)(it);
    const selId = S.pick || null;
    const notes = [];
    if (scope !== 'KR' && all.some((it) => it.market === 'US')) {
      notes.push(scope === 'all' && fx ? `미국은 1달러 ${fmtNum(fx, 1)}원으로 바꿔 크기를 맞췄습니다 · 미국 등락률은 마지막 미국 장 기준` : '미국 등락률은 마지막 미국 장 기준');
    }
    if (scope === 'all' && !fx && all.some((it) => it.market === 'US')) notes.push('환율을 받지 못해 미국 종목은 빠졌습니다');
    if (owner === 'bot' && mine.length < every.length) notes.push(`직접 산 ${every.length - mine.length}종목은 뺐습니다('직접 산 것까지' 를 누르면 보임)`);
    if (noPrice.length) notes.push(`가격을 몰라 뺀 종목: ${noPrice.join(', ')}`);
    queueMicrotask(() => treemap(host, groups, total, { colorKey, selected: selId, onPick: pick }));
    // [11-03 웹 고도화 9] 안내가 폰에서 10줄 넘던 것: 첫 줄만 보이고 나머지는 펼치기
    // [12-17 W2] 접힘: 제목줄에 종목 수·금액·오늘 한 줄(펼치면 지도·표)
    return fold('map', card('보유 종목 한눈에 보기', `${by === 'sector' ? '업종별' : '계좌별'} · 칸을 누르면 차트`, controls, summary, host, mapLegend(colorKey),
      notes.length ? el('div', { class: 'chart-note', text: notes[0] }) : null,
      notes.length > 1 ? el('details', { class: 'note-more' }, el('summary', { text: `안내 ${notes.length - 1}개 더` }),
        el('ul', {}, notes.slice(1).map((n) => el('li', { text: n })))) : null,
      el('details', { class: 'tm-table' }, el('summary', { text: `표로 보기(${items.length}종목)` }), dense([
        { label: '종목', lead: true, cell: (it) => [chip(it.market, it.market === 'US' ? '' : 'idx'), ' ', el('span', { class: 'sym', text: it.market === 'US' ? it.symbol : it.name })] },
        { label: '비중', right: true, cell: (it) => fmtPct((it.size / total) * 100, 1) },
        { label: '등락률', right: true, tone: (it) => cls(it.day), cell: (it) => fmtPct(it.day, 2) },
        { label: '수익률', right: true, tone: (it) => cls(it.pl), cell: (it) => fmtPct(it.pl, 1) },
        { label: '평가금액', right: true, cell: (it) => fmtMoney(it.money, it.currency) },
        { label: '업종', cell: (it) => it.sector },
        { label: '계좌', cell: (it) => it.account },
      ], items, { onPick: pick, selected: selId, key: (it) => it.id }))),
      summary ? Array.from(summary.children).slice(0, 2).map((c) => c.textContent.replace(/\s+/g, ' ').trim()).join(' · ') : null);
  }

  // ------------------------------------------------------------------ 화면: 성과
  function renderPerf(d) {
    // [11-03 웹 고도화 11] '지금 규칙만'(혼합1·규칙 B·파킹 체결) / '전체'(예전 규칙 포함). 옛 자료는 전체만.
    const all = d.performance || {};
    const hasNow = !!all[`${S.perfMarket}_now`];
    const nowOnly = hasNow && S.perfScope === 'now';
    const perf = all[nowOnly ? `${S.perfMarket}_now` : S.perfMarket];
    const nowTags = (all.now_tags || []).map(String);
    const seg = el('div', { class: 'controls' }, el('div', { class: 'seg', role: 'group', 'aria-label': '시장' },
      [['KR', '국내(원)'], ['US', '미국(달러)']].map(([k, label]) => el('button', { type: 'button', 'aria-pressed': String(S.perfMarket === k), text: label, onClick: () => { S.perfMarket = k; S.tradeLimit = 60; render(); } }))),
      hasNow ? el('div', { class: 'seg', role: 'group', 'aria-label': '규칙' },
        [['now', '지금 규칙'], ['all', '예전 규칙까지']].map(([k, label]) => el('button', { type: 'button', 'aria-pressed': String(S.perfScope === k), text: label, onClick: () => { S.perfScope = k; S.tradeLimit = 60; render(); } }))) : null);
    if (!perf) return [seg, missing('성과')];
    const cur = perf.currency;
    const total = perf.total || {};
    const curve = perf.curve || {};
    const out = [seg];
    const spent = perf.costs || {};
    out.push(el('div', { class: 'tiles' },
      tile('판 종목 손익', total.known ? fmtMoney(total.total, cur) : '—',
        isNum(spent.total) && spent.total > 0 ? `수수료·세금 ${fmtMoney(spent.total, cur)} 뺀 값` : `산 값을 모르는 ${total.unknown || 0}건은 뺌`,
        cls(total.total)),
      tile('이익 본 비율(승률)', fmtPct(total.win_rate, 0), `${total.count || 0}번 팔고 ${perf.buys || 0}번 삼`),
      tile('한 번 팔 때 평균', isNum(total.avg) ? fmtMoney(total.avg, cur) : '—', isNum(total.profit_factor) ? `1을 잃을 때 ${fmtNum(total.profit_factor, 2)} 벎` : '', cls(total.avg)),
      tile('가장 많이 줄었을 때', isNum(curve.max_drawdown) && curve.max_drawdown < 0 ? fmtMoney(curve.max_drawdown, cur) : '없음',
        curve.peak_date && curve.trough_date ? `${String(curve.peak_date).slice(5)} → ${String(curve.trough_date).slice(5)}` : '판 손익을 더한 값 기준', curve.max_drawdown < 0 ? 'down' : '')));

    // [12-26] 쉬는 돈(CD ETF · SGOV) 매매는 승률·손익·그래프에서 빼고 여기 한 줄로만
    const idleTrades = perf.idle || {};
    if ((idleTrades.sells || 0) + (idleTrades.buys || 0) > 0) out.push(el('div', { class: 'note-bar', text: `쉬는 ${cur === 'USD' ? '달러를 넣어 둔 ETF(SGOV)' : '현금을 넣어 둔 ETF(CD금리)'} 매매 ${(idleTrades.sells || 0) + (idleTrades.buys || 0)}건(손익 ${fmtMoney(idleTrades.total || 0, cur)})은 뺀 값입니다.` }));
    if (spent.before) out.push(el('div', { class: 'note-bar', text: `손익은 수수료와 세금을 뺀 값입니다. 처음에 판 ${spent.before}건만 빼지 않은 값입니다.` }));
    const barsHost = el('div', { class: 'chart' });
    const tags = (perf.by_tag || []).slice().sort((a, b) => (b.total || 0) - (a.total || 0));
    const ruleCards = [card('왜 팔았나 · 이유별 손익', '막대 = 손익 합계', barsHost)];
    out.push(el('div', { class: 'grid two' }, ruleCards));
    const rulePair = out[out.length - 1];
    queueMicrotask(() => hBars(barsHost, tags.map((g) => ({ name: tagText(g.name), value: g.known ? g.total : null, sub: `${g.count}건 · 승률 ${fmtPct(g.win_rate, 0)}` })), cur));

    // 매수 규칙별 · 매수일 거래량별: 팔린 매수분을 선입선출로 이어 붙여 집계한 값
    const entrySub = (g) => `${g.count}건 · 승률 ${fmtPct(g.win_rate, 0)}`
      + (isNum(g.avg_pct) ? ` · 수익률 ${fmtPct(g.avg_pct, 1)}` : '')
      + (isNum(g.hold) ? ` · ${fmtNum(g.hold, 0)}일 보유` : '');
    [['by_rule', '왜 샀나 · 이유별 손익', '막대 = 손익 합계', false],
     ['by_volume', '산 날 거래량별 손익', '평소(20일 평균)보다 거래량이 몇 배였나', true]].forEach(([key, title, note, folded]) => {
      const rows = (perf[key] || []).slice().sort((a, b) => (b.total || 0) - (a.total || 0));
      if (!rows.length) return;
      const skipped = rows.reduce((n, g) => n + (g.known ? 0 : g.count || 0), 0);
      const host = el('div', { class: 'chart' });
      // [11-03 웹 고도화 11] 거래량별은 지금 규칙에 쓰지 않아 접어 둡니다(펼치면 그림).
      if (folded) {
        const box = el('details', {}, el('summary', { text: '펼치기' }), host);
        box.addEventListener('toggle', () => { if (box.open && !host.childNodes.length) hBars(host, rows.map((g) => ({ name: tagText(g.name), value: g.known ? g.total : null, sub: entrySub(g) })), cur); });
        out.push(card(title, skipped ? `${note} · 산 값을 모르는 ${skipped}건은 뺌` : note, box));
        return;
      }
      rulePair.append(card(title, skipped ? `${note} · 산 값을 모르는 ${skipped}건은 뺌` : note, host));
      queueMicrotask(() => hBars(host, rows.map((g) => ({ name: tagText(g.name), value: g.known ? g.total : null, sub: entrySub(g) })), cur));
    });

    const monthHost = el('div', { class: 'chart' });
    const dayHost = el('div', { class: 'chart' });
    out.push(el('div', { class: 'grid two' }, card('월별 손익', '판 종목 기준 · 최근 12개월', monthHost, rampLegend(cur)), card('날짜별 손익', '판 종목 기준 · 최근 12주', dayHost, rampLegend(cur))));
    queueMicrotask(() => {
      const monthly = perf.monthly || {};
      const now = kstNow().date;
      let y = Number(now.slice(0, 4)), m = Number(now.slice(5, 7));
      const months = [];
      for (let i = 0; i < 12; i++) { months.unshift(`${y}-${String(m).padStart(2, '0')}`); m -= 1; if (m === 0) { m = 12; y -= 1; } }
      heatGrid(monthHost, months.map((key, i) => ({
        row: Math.floor(i / 4), col: i % 4, top: `${Number(key.slice(5))}월`,
        value: key in monthly ? monthly[key] : null, label: `${key}${key in monthly ? '' : ' · 매도 없음'}`,
      })), { cols: 4, rows: 3, currency: cur, cellH: 52, showValues: true });

      const daily = perf.daily || {};
      const base = Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5, 7)) - 1, Number(now.slice(8, 10)));
      const DAY = 86400000;
      const monday = base - ((new Date(base).getUTCDay() + 6) % 7) * DAY;
      const iso = (t) => new Date(t).toISOString().slice(0, 10);
      const dcells = [];
      const colLabels = [];
      for (let w = 0; w < 12; w++) {
        const weekStart = monday - (11 - w) * 7 * DAY;
        const ws = iso(weekStart);
        colLabels.push(w % 3 === 0 ? `${Number(ws.slice(5, 7))}/${Number(ws.slice(8, 10))}` : '');
        for (let r = 0; r < 5; r++) {
          const day = iso(weekStart + r * DAY);
          dcells.push({ row: r, col: w, blank: day > now, value: day in daily ? daily[day] : null, label: `${day}${day in daily ? '' : ' · 매도 없음'}` });
        }
      }
      heatGrid(dayHost, dcells, { cols: 12, rows: 5, rowLabels: ['월', '화', '수', '목', '금'], colLabels, currency: cur, cellH: 26 });
    });

    const ddHost = el('div', { class: 'chart' });
    const cumView = zoomLine(`perf-${S.perfMarket}-${nowOnly ? 'now' : 'all'}`, (curve.points || []).map(([x, y]) => ({ x, y })), { currency: cur, zero: true, label: '더한 손익' },
      (from, to) => lineChart(ddHost, (curve.underwater || []).filter(([x]) => String(x) >= from && String(x) <= to).map(([x, y]) => ({ x, y })), { currency: cur, zero: true, kind: 'dd', label: '가장 좋았을 때보다' }));
    out.push(el('div', { class: 'grid two' },
      card('손익을 계속 더한 값', '판 종목 기준', ...cumView),
      card('가장 좋았을 때보다 줄어든 금액', '0원이면 가장 좋은 상태', ddHost)));

    // 지금 규칙만 볼 때 체결 목록은 전체 목록에서 같은 기준(사유 앞글자)으로 거릅니다(자료 크기 때문에 따로 안 보냄).
    const trades = (nowOnly ? ((all[S.perfMarket] || {}).trades || []).filter((t) => nowTags.some((p) => String(t.tag || '').startsWith(p)))
      : (perf.trades || [])).filter((t) => !perf.idle || !/^파킹/.test(String(t.tag || '')));
    const search = el('input', { class: 'search', type: 'search', placeholder: '종목·이유 검색', value: S.tradeQuery, 'aria-label': '체결 검색' });
    const body = el('tbody');
    const more = el('button', { type: 'button', class: 'small-button', text: '더 보기' });
    const fill = () => {
      const q = S.tradeQuery.trim().toLowerCase();
      const rows = trades.filter((t) => !q || [t.name, t.symbol, t.tag, t.reason, t.source, tagText(t.tag), easy(t.reason)].join(' ').toLowerCase().includes(q));
      body.replaceChildren(...rows.slice(0, S.tradeLimit).map((t) => el('tr', {},
        el('td', { class: 'num', text: String(t.datetime || '').slice(5, 16) }),
        el('td', { text: t.name || t.symbol }),
        el('td', { class: t.side === 'BUY' ? 'up' : 'down', text: t.side === 'BUY' ? '매수' : '매도' }),
        el('td', { class: 'r', text: fmtQty(t.qty) }),
        el('td', { class: 'r', text: fmtPrice(t.price, S.perfMarket) }),
        el('td', { class: `r ${cls(t.realized)}`, text: isNum(t.realized) ? fmtMoney(t.realized, cur) : '' }),
        el('td', { class: 'wrap' }, el('b', { text: tagText(t.tag) }), t.reason ? ` · ${easy(t.reason)}` : ''))));
      more.hidden = rows.length <= S.tradeLimit;
    };
    search.addEventListener('input', () => { S.tradeQuery = search.value; S.tradeLimit = 60; fill(); });
    more.addEventListener('click', () => { S.tradeLimit += 100; fill(); });
    fill();
    out.push(card('사고판 내역', `최근 ${trades.length}건`, el('div', { class: 'controls', style: 'margin-bottom:8px' }, search),
      el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, el('tr', {}, ['일시', '종목', '구분', '수량', '가격', '손익', '이유'].map((h, i) => el('th', { class: i >= 3 && i <= 5 ? 'r' : '', text: h })))), body)), more));
    return out;
  }

  // ------------------------------------------------------------------ 화면: 가상투자
  // [12-28] 계좌 이름을 뜻이 보이게(장부 이름은 그대로). 실계좌 규칙이 바뀐 순서: 11월까지 → 12-01 → 12-16(지금)
  const PAPER_NAMES = { KR52_10M: '봇과 같은 규칙', KR35_10M: '시험: 100일선·35일 둘 다 깨지면 매도', KRABG_10M: '12월 초까지 쓰던 규칙', KRNOW_10M: '11월까지 쓰던 규칙', KRMA_10M: '시험: 운용사가 많이 가진 저평가 종목 먼저' };
  const seedText = (a) => (a.currency === 'USD' ? `$${fmtNum(a.seed, 0)}` : a.seed >= 1e8 ? `${fmtNum(a.seed / 1e8, 1, 0)}억원` : `${fmtNum(a.seed / 1e4, 0)}만원`);
  const paperName = (a) => (PAPER_NAMES[a.key] || String(a.label || '').replace(/ [\d,]+(만|억)?원$| \$[\d,]+$/, '').replace('기존점수', '옛 점수 규칙').replace('혼합1(6-1)', '6개월 상승률 규칙'));
  const paperLabel = (a) => `${paperName(a)} · ${seedText(a)}`;
  // [12-29 사용자 요청] 실계좌와 비교: 가상계좌를 실제로 앞으로 돌린 기간만(지난 자료로 채운 기간은 뺌) + 체결 차이.
  const FORWARD_NAMES = { REAL: '실제 계좌(봇)', KOSPI: '코스피', ...PAPER_NAMES };
  const FORWARD_LINES = ['REAL', 'KR52_10M', 'KRNOW_10M', 'KOSPI'];     // 그래프는 4개만(나머지는 표에) · 색은 이 순서로 고정
  const badText = (v, dp = 2) => (isNum(v) ? (Math.abs(v) < 0.005 ? '같음' : `${fmtNum(Math.abs(v), dp)}% ${v > 0 ? '불리' : '유리'}`) : NONE);
  function renderForward(d) {
    const f = d.forward || {}, out = [], rows = f.rows || [], by = (k) => rows.find((r) => r.key === k);
    const mine = by('REAL'), same = by('KR52_10M');
    if (mine && same && (f.lines || []).length) {
      const have = ((d.kr || {}).holdings || []).filter((h) => h.source === 'core').map((h) => h.symbol);
      const paper = (((d.paper || {}).accounts || []).find((a) => a.key === 'KR52_10M') || {}).holdings || [];
      const both = paper.filter((h) => have.includes(h.symbol)).length;
      const early = f.days < f.need;
      out.push(el('div', { class: 'tiles' },
        tile('실제 계좌(봇)', fmtPct(mine.ret, 1), `최대 하락 ${fmtPct(Math.abs(mine.mdd), 1)}`, cls(mine.ret)),
        tile('같은 규칙 가상계좌', fmtPct(same.ret, 1), `최대 하락 ${fmtPct(Math.abs(same.mdd), 1)}`, cls(same.ret)),
        tile('실제 계좌가', gapText(same.gap, ''), have.length && paper.length ? `겹치는 종목 ${both}개(${have.length}개 중)` : '')));
      const box = el('div', { class: 'chart' }), fall = el('div', { class: 'chart' });
      const pick = FORWARD_LINES.map((key, i) => ({ key, slot: i + 1, line: f.lines.find((l) => l.key === key) })).filter((x) => x.line && (x.line.points || []).length > 1);
      const make = (field) => pick.map((x) => ({ name: FORWARD_NAMES[x.key], seed: 100, slot: x.slot, points: x.line[field] }));
      out.push(card('실제 계좌와 가상계좌', `${f.base.slice(2)} 종가 = 0% · ${fmtNum(f.days)}거래일째`,
        early ? el('div', { class: 'chart-note', text: `아직 판단하기 이릅니다. 약 1년(${fmtNum(f.need)}거래일)은 지나야 우연과 규칙 차이를 가릴 수 있습니다` }) : null,
        box, el('div', { class: 'chart-note', text: '가장 높았던 때보다 얼마나 내려왔나' }), fall));
      queueMicrotask(() => {
        multiChart(box, make('points'), { label: '실제 계좌와 가상계좌 수익률', note: `${f.base.slice(5)} 종가 = 0%` });
        multiChart(fall, make('fall'), { height: 150, legend: false, label: '실제 계좌와 가상계좌 하락' });
      });
      out.push(card('숫자로 비교', `${f.base.slice(5)} ~ ${String(f.last || '').slice(5)}`, dense([
        { label: '계좌', lead: true, cell: (r) => FORWARD_NAMES[r.key] || r.key },
        { label: '수익률', right: true, tone: (r) => cls(r.ret), cell: (r) => fmtPct(r.ret, 1) },
        { label: '최대 하락', right: true, cell: (r) => fmtPct(Math.abs(r.mdd), 1) },
        { label: '실제 계좌가', right: true, cell: (r) => (isNum(r.gap) ? gapText(r.gap, '') : NONE) },
      ], rows)));
    } else out.push(card('실제 계좌와 가상계좌', '', empty('비교할 자료가 아직 부족합니다')));
    const kr = (f.fills || {}).kr, us = (f.fills || {}).us;
    if (kr && kr.close) {
      const line = (name, part, assume) => ({ name, n: part.n, mean: part.mean, se: part.se, assume });
      const facts = [line('국내 · 15:18에 본 값보다', kr.est.all, kr.assume), line('국내 · 그날 종가보다', kr.close.all, kr.assume)];
      if (us && us.open) facts.push(line(`미국 · 그날 시가보다`, us.open.all, us.assume));
      const verdict = (r) => (!r.n ? '기록 없음' : r.n < 20 || !isNum(r.se) ? '건수가 적어 아직 모름' : r.se > r.assume / 2 ? '들쭉날쭉해 아직 모름' : r.mean - 2 * r.se > r.assume ? '가정보다 나쁨' : r.mean + 2 * r.se <= r.assume ? '가정 안' : '가정과 비슷');
      out.push(card('체결 차이', '본 값과 실제로 사고판 값', dense([
        { label: '무엇과 비교', lead: true, cell: (r) => r.name },
        { label: '건수', right: true, cell: (r) => `${fmtNum(r.n)}건` },
        { label: '평균', right: true, cell: (r) => badText(r.mean) },
        { label: '오차', right: true, cell: (r) => (isNum(r.se) ? `±${fmtNum(2 * r.se, 2)}%p` : NONE) },
        { label: '백테스트 가정', right: true, cell: (r) => `${fmtNum(r.assume, 2)}% 불리` },
        { label: '판단', cell: verdict },
      ], facts), el('div', { class: 'chart-note', text: '불리 = 비싸게 샀거나 싸게 팔았다는 뜻입니다. 백테스트는 살 때마다, 팔 때마다 이만큼 손해 본다고 보고 계산했습니다' })));
      if ((kr.recent || []).length) out.push(fold('forward-fills', card('국내 최근 체결', `${kr.recent.length}건`, dense([
        { label: '날짜', lead: true, cell: (r) => String(r.date || '').slice(5) },
        { label: '종목', cell: (r) => el('span', { class: 'sym', text: r.name || r.symbol }) },
        { label: '구분', cell: (r) => (r.side === 'BUY' ? '매수' : '매도') },
        { label: '15:18에 본 값', right: true, cell: (r) => (isNum(r.est) ? fmtPrice(r.est, 'KR') : NONE) },
        { label: '체결가', right: true, cell: (r) => fmtPrice(r.fill, 'KR') },
        { label: '그날 종가', right: true, cell: (r) => (isNum(r.close) ? fmtPrice(r.close, 'KR') : NONE) },
        { label: '본 값보다', right: true, cell: (r) => badText(r.by_est) },
        { label: '종가보다', right: true, cell: (r) => badText(r.by_close) },
      ], kr.recent))));
    }
    out.push(fold('forward-help', card('읽는 법', '왜 11-24부터인가', el('div', { class: 'note' },
      el('p', { text: '가상계좌의 11-24까지 수익률은 지난 자료로 한꺼번에 계산해 채운 값입니다. 그 뒤로는 매일 실제로 돌렸기 때문에, 규칙이 앞으로도 통하는지는 11-25부터의 성적만 봐야 합니다.' }),
      el('p', { text: '같은 규칙 가상계좌는 1,000만원이라 9종목을 고루 사지만, 실제 계좌는 돈이 적어 비싼 주식을 못 사거나 한 주만 살 때가 있습니다. 산 날이 달라 담은 종목도 조금 다릅니다. 그래서 짧은 기간에는 몇 %p씩 벌어질 수 있습니다.' }),
      el('p', { text: '12-16 전의 같은 규칙 가상계좌는 12월 초까지 쓰던 규칙으로 돌았습니다. 미국은 같은 규칙으로 돌리는 가상계좌가 없어 체결 차이만 봅니다.' }),
      el('p', { text: '100일선·35일 시험 계좌는 100일선 아래로 내려가고 최근 35거래일 수익률도 0% 이하일 때만 팝니다. 12-30까지는 봇과 같은 규칙 계좌를 그대로 복사했으니, 2027-01-04부터 벌어지는 차이만 보면 됩니다.' }),
      el('p', { class: 'muted', text: '15:18에 본 값은 12-30부터 빠짐없이 기록합니다. 그 전은 로그에 남아 있던 것만 옮겼습니다.' })))));
    return out;
  }
  function renderPaper(d) {
    const p = d.paper;
    if (!p || !(p.accounts || []).length) return [missing('가상투자')];
    const views = el('div', { class: 'chips view-switch', role: 'group', 'aria-label': '가상투자 보기' });
    for (const [key, name] of [['forward', '실제 계좌와 비교'], ['accounts', '가상계좌 자세히']]) {
      put(views, el('button', { type: 'button', text: name, 'aria-pressed': String((S.paperView === 'accounts' || !d.forward ? 'accounts' : 'forward') === key),
        disabled: key === 'forward' && !d.forward, onClick: () => { S.paperView = key; render(true); } }));
    }
    if (d.forward && S.paperView !== 'accounts') return [views, ...renderForward(d)];
    // [12-17 W5] 지금 실계좌 규칙(새 규칙 · 지금 규칙) 계좌를 먼저, 옛 규칙(기존점수 · 혼합1 6-1) 계좌는 접어서 아래에
    const age = (a) => (/새 규칙/.test(a.label || '') ? 0 : /지금 규칙/.test(a.label || '') ? 1 : 2);
    const accts = p.accounts.slice().sort((a, b) => age(a) - age(b));
    const out = [views];
    const pick = accts.find((a) => a.key === S.paperPick) || accts[0];
    const fm = (a, v) => fmtMoney(v, a.currency);
    const nowAccts = accts.filter((a) => age(a) < 2), oldAccts = accts.filter((a) => age(a) === 2);
    const acctTable = (rows) => dense([
        { label: '계좌', lead: true, cell: (a) => paperLabel(a) },
        { label: '수익률', right: true, tone: (a) => cls(a.pl_rate), cell: (a) => fmtPct(a.pl_rate) },
        { label: '손익', right: true, tone: (a) => cls(a.pl), cell: (a) => fm(a, a.pl) },
        { label: '자산', right: true, cell: (a) => fm(a, a.value) },
        { label: '현금', right: true, cell: (a) => fmtPct(a.cash_rate, 0) },
        { label: '보유', right: true, cell: (a) => `${fmtNum(a.count)}종목` },
        { label: '매매', right: true, cell: (a) => (isNum(a.trades) ? `${fmtNum(a.trades)}건` : NONE) },
      ], rows, { onPick: (a) => { S.paperPick = a.key; render(true); }, selected: pick.key, key: (a) => a.key });
    out.push(card('규칙별 가상계좌', '실제 돈이 아닌 연습 계좌 · 누르면 아래에 자세히',
      acctTable(nowAccts.length ? nowAccts : accts),
      nowAccts.length && oldAccts.length ? el('details', { class: 'minor-more', 'data-fold': 'paper-old' },
        el('summary', { text: `지금은 안 쓰는 규칙 계좌 ${oldAccts.length}개` }), acctTable(oldAccts)) : null));

    // [12-23] 지금 규칙 계좌끼리 한 그래프로 비교(시작 자본 대비 %). 색은 계좌마다 고정.
    // [12-30] 계좌가 5개가 됨. 구분되는 색이 4개뿐이라 '12월 초까지 쓰던 규칙'은 위 표에만 둡니다(그 자리 = 새 시험 계좌).
    const slots = ['KR52_10M', 'KR35_10M', 'KRMA_10M', 'KRNOW_10M'];
    const shortName = paperName;
    const cmp = nowAccts.filter((a) => (a.equity || []).length > 1 && slots.includes(a.key))
      .map((a) => ({ name: shortName(a), seed: a.seed, slot: slots.indexOf(a.key) + 1, points: a.equity.filter((p) => Array.isArray(p) && isNum(p[1])) })).filter((s) => s.points.length > 1);
    if (cmp.length > 1) {
      const box = el('div', { class: 'chart' });
      out.push(card('규칙끼리 비교', '처음 넣은 돈보다 얼마나 늘었나', box));
      queueMicrotask(() => multiChart(box, cmp));
    }
    out.push(el('div', { class: 'tiles' },
      tile('가장 높은 수익률', fmtPct(Math.max(...accts.map((a) => a.pl_rate))),
        paperLabel(accts.slice().sort((a, b) => b.pl_rate - a.pl_rate)[0])),
      tile('가장 낮은 수익률', fmtPct(Math.min(...accts.map((a) => a.pl_rate))),
        paperLabel(accts.slice().sort((a, b) => a.pl_rate - b.pl_rate)[0])),
      tile('시작일', p.started || '—', accts[0].day ? `최근 ${accts[0].day}` : '')));

    out.push(card(`${paperName(pick)} · 금액 흐름`, `${seedText(pick)}으로 시작`,
    // [10-07 P1] 자료는 [날짜, 자산] 쌍이고 lineChart 는 {x, y} 를 받습니다(예전엔 쌍을 그대로 넘겨 늘 '자료 부족').
      ...zoomLine(`paper-${pick.key || paperName(pick)}`, (pick.equity || []).filter((pt) => Array.isArray(pt)).map(([date, v]) => ({ x: date, y: v })),
        { currency: pick.currency, height: 180, label: paperName(pick) })));

    // [10-28] 종목마다 모멘텀·눌림목 칩을 늘 붙입니다(예전엔 섞여 있을 때만).
    const stratChip = (r) => chip(String(r.strategy || (r.source === 'watch' ? '눌림목' : '모멘텀')).replace('모멘텀', '순위'), r.source === 'watch' || /눌림목/.test(r.strategy || '') ? 'watch' : 'core');
    out.push(card(`${paperName(pick)} · 보유 종목`, `${fmtNum(pick.count)}종목 · 현금 ${fm(pick, pick.cash)}`,
      (pick.holdings || []).length ? dense([
        { label: '종목', lead: true, cell: (h) => [stratChip(h), ' ', el('span', { class: 'sym', text: h.name || h.symbol })] },
        { label: '수량', right: true, cell: (h) => fmtNum(h.qty, 4, 0) },
        { label: '현재가', right: true, cell: (h) => fmtPrice(h.price, pick.market) },
        { label: '평균 매수가', right: true, cell: (h) => fmtPrice(h.avg, pick.market) },
        { label: '평가금액', right: true, cell: (h) => fmtCompact(h.value, pick.currency) },
        { label: '수익률', right: true, tone: (h) => cls(h.pl_rate), cell: (h) => fmtPct(h.pl_rate) },
        { label: '비중', right: true, cell: (h) => (pick.value > 0 ? fmtPct(h.value / pick.value * 100, 1) : NONE) },
      ], pick.holdings) : empty('아직 담은 종목이 없습니다')));

    const recent = pick.recent || [];
    out.push(fold('paper-recent', card(`${paperName(pick)} · 최근 매매`, `${recent.length}건`,
      recent.length ? dense([
        { label: '날짜', lead: true, cell: (r) => String(r.date || '').slice(5) },
        { label: '종목', cell: (r) => [stratChip(r), ' ', el('span', { class: 'sym', text: r.name || r.symbol })] },
        { label: '구분', cell: (r) => (r.side === 'BUY' ? '매수' : r.side === 'SELL' ? '매도' : r.side || '') },
        { label: '가격', right: true, cell: (r) => fmtPrice(r.price, pick.market) },
        { label: '수익률', right: true, tone: (r) => cls(r.realized_pct), cell: (r) => (isNum(r.realized_pct) ? fmtPct(r.realized_pct, 1) : NONE) },
        { label: '이유', cell: (r) => tagText(r.tag) },
      ], recent) : empty('아직 매매가 없습니다'))));

    out.push(fold('paper-skip', card(`${paperName(pick)} · 사려다 안 산 종목`, `${(pick.skipped || []).length}건`,
      (pick.skipped || []).length ? dense([
        { label: '종목', lead: true, cell: (r) => r.name || r.symbol || '—' },
        { label: '단계', cell: (r) => r.stage || '' },
        { label: '이유', cell: (r) => r.why || '' },
      ], pick.skipped) : empty('막힌 종목이 없습니다'))));

    out.push(fold('paper-help', card('읽는 법', '계좌마다 무엇이 다른가', el('div', { class: 'note' },
      el('p', { text: '봇과 같은 규칙 = 지금 실제 계좌가 쓰는 규칙(1년 최고가에서 7% 안쪽인 종목만 삼). 12월 초까지 쓰던 규칙 = 그 조건이 없음. 11월까지 쓰던 규칙 = 외국인·기관 거래가 많은 종목을 나중에 사는 조건도 없음.' }),
      el('p', { text: '시험 계좌 = 12월 초 규칙에, 자산운용사가 5% 넘게 가졌고 자산보다 싼(PBR 0.5배 아래) 종목을 먼저 사는 것을 더함. 옛 점수 규칙 · 6개월 상승률 규칙 = 지금은 안 쓰는 규칙.' }),
      el('p', { class: 'muted', text: '하루 한 번 종가로 계산한 값이라 실제로 사고판 것과 조금 다릅니다.' })))));
    return out;
  }

  // ------------------------------------------------------------------ 화면: 로그
  const LOG_FILTERS = [
    ['all', '전체', () => true],
    ['trade', '매매', (s) => /매수|매도|익절|손절|체결|주문/.test(s)],
    ['exit', '손절·이익 실현', (s) => /손절|익절|트레일링|모멘텀약화/.test(s)],
    ['warn', '경고·오류', (s) => /실패|오류|중단|보류|경고|안전 정지|예외|불가|한도/.test(s)],
    ['us', '미국', (s) => /\[미국/.test(s)],
    ['sys', '프로그램', (s) => /\[(시스템|재시작|코드 변경|설정|토큰|웹 대시보드|캘린더|파일)/.test(s)],
  ];
  function lineClass(s) {
    if (/실패|오류|안전 정지|예외/.test(s)) return 'warn';
    if (/\[(신규매수|눌림목매수|추가매수|눌림목돌파매수)|매수\]|BUY|\[미국 (주문|체결)\] .*(사기|샀음)/.test(s)) return 'buy';
    if (/(손절|익절|매도)\]|SELL|전량 매도|절반 1주 매도|\[미국 (주문|체결)\] .*(팔기|팔았음)/.test(s)) return 'sell';
    if (/^\S+ \S+ \[(시스템|재시작|코드 변경|설정)/.test(s)) return 'sys';
    return '';
  }
  function renderLogs(d) {
    const logs = d.logs || [];
    if (!logs.length) return [missing('실행 로그')];
    if (!logs.some((l) => l.date === S.logDate)) S.logDate = logs[0].date;
    const current = logs.find((l) => l.date === S.logDate);
    const select = el('select', { 'aria-label': '날짜' }, logs.map((l) => el('option', { value: l.date, text: l.date, selected: l.date === S.logDate })));
    const search = el('input', { class: 'search', type: 'search', placeholder: '종목 이름이나 글자 검색', value: S.logQuery, 'aria-label': '로그 검색' });
    const chips = el('div', { class: 'chips', role: 'group', 'aria-label': '로그 종류' });
    const box = el('div', { class: 'log', tabindex: '0' });
    const count = el('span', { class: 'muted', style: 'font-size:13px' });
    const draw = (scroll) => {
      const filter = (LOG_FILTERS.find((f) => f[0] === S.logFilter) || LOG_FILTERS[0])[2];
      const q = S.logQuery.trim();
      const plain = (line) => { const m = line.match(/^((?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2})(.*)$/); return m ? m[1] + logText(m[2]) : line; };
      const lines = current.lines.filter((line) => filter(line) && (!q || (line + plain(line)).toLowerCase().includes(q.toLowerCase())));
      box.replaceChildren(...lines.map((line) => {
        const row = el('div', { class: lineClass(line) });
        const m = line.match(/^(\d{4}-\d{2}-\d{2} )?(\d{2}:\d{2}:\d{2})(.*)$/);
        const whole = m ? logText(m[3]) : line, long = whole.length > 420 && !q;      // [12-26] 아주 긴 줄(설정 목록 등)은 앞부분만 · 누르면 전부
        const text = long ? `${whole.slice(0, 160)}…` : whole;
        if (m) row.append(el('span', { class: 't', text: m[2] }));
        if (q) {
          const lower = text.toLowerCase(), ql = q.toLowerCase();
          let pos = 0, hit;
          while ((hit = lower.indexOf(ql, pos)) !== -1) {
            row.append(text.slice(pos, hit), el('mark', { text: text.slice(hit, hit + q.length) }));
            pos = hit + q.length;
          }
          row.append(text.slice(pos));
        } else {
          const tag = /^(\s*)(\[[^\]]{1,20}\])/.exec(text);        // [12-23] 머리말만 색을 달리해 훑어보기 쉽게
          if (tag) row.append(tag[1], el('span', { class: 'tag', text: tag[2] }), text.slice(tag[0].length)); else row.append(text);
        }
        if (long) row.append(' ', el('button', { type: 'button', class: 'link', text: `${fmtNum(whole.length - 160)}자 더`, onClick: (e) => { e.target.replaceWith(whole.slice(160)); } }));
        return row;
      }));
      if (!lines.length) box.append(el('div', { class: 'empty', text: '맞는 줄이 없습니다' }));
      count.textContent = `${fmtNum(lines.length, 0)}줄${current.truncated ? ' · 앞부분 생략' : ''}`;
      chips.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.key === S.logFilter)));
      if (scroll) requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
    };
    LOG_FILTERS.forEach(([key, label]) => chips.append(el('button', { type: 'button', 'data-key': key, text: label, onClick: () => { S.logFilter = key; savePref('logFilter', key); draw(true); } })));
    select.addEventListener('change', () => { S.logDate = select.value; render(); });
    let timer;
    search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { S.logQuery = search.value; draw(true); }, 200); });
    const bottom = el('button', { type: 'button', class: 'small-button', text: '맨 아래로', onClick: () => { box.scrollTop = box.scrollHeight; } });
    draw(true);
    return [el('div', { class: 'controls' }, select, search), el('div', { class: 'controls' }, chips), el('div', { class: 'controls' }, count, el('span', { style: 'margin-left:auto' }, bottom)), box];
  }

  // ------------------------------------------------------------------ 시트 머리글 (열 글자 · 행 번호)
  const COL_LETTERS = (() => {
    const out = [];
    for (let i = 0; i < 26; i++) out.push(String.fromCharCode(65 + i));
    for (let i = 0; i < 26; i++) for (let j = 0; j < 26; j++) out.push(String.fromCharCode(65 + i) + String.fromCharCode(65 + j));
    return out;
  })();
  // 틀고정: 가로로 넘치는 표만 자체 스크롤 상자로 바꿉니다.
  //
  // 표 상자에 overflow 를 걸면 그 상자가 스크롤 컨테이너가 되어(한 축만
  // auto 로 둬도 나머지 축이 따라옵니다) 안쪽 sticky 가 시트가 아니라
  // 그 상자에 붙습니다. 그러면 열 이름줄이 아무 데도 고정되지 않습니다.
  // 그래서 넘치지 않는 표는 상자를 만들지 않고 시트 스크롤에 직접
  // 붙이고, 넘치는 표만 .wide 로 바꿔 상자 안에서 고정합니다.
  function markWideTables() {
    for (const wrap of $('#cells').querySelectorAll('.table-wrap')) {
      const table = wrap.firstElementChild;
      if (!table) continue;
      // .wide 가 붙어 있으면 이미 잘린 상태라 폭을 그대로 믿을 수 없습니다.
      // 표 자체 폭과 상자 폭을 비교하므로 클래스를 떼지 않고도 잽니다.
      const over = Math.round(table.scrollWidth) > Math.round(wrap.clientWidth) + 1;
      wrap.classList.toggle('wide', over);
      // 잘라낼 높이는 시트에 실제로 보이는 높이에서 잽니다. 화면 크기로
      // 계산하면 리본이 숨는 좁은 화면에서 어긋납니다.
      wrap.style.maxHeight = over ? Math.max(220, ($('#view').clientHeight || 600) - 64) + 'px' : '';
    }
  }

  function fillHeads() {
    const cells = $('#cells'), view = $('#view');
    if (!cells) return;
    markWideTables();
    const unit = (name, fallback) => parseFloat(css(name)) || fallback;
    const colW = unit('--col-w', 92), cellH = unit('--cell-h', 22);
    const cols = Math.min(COL_LETTERS.length, Math.max(1, Math.floor((cells.clientWidth || view.clientWidth || 900) / colW)));
    const head = $('#colhead');
    if (head.childElementCount !== cols + 1) {
      head.replaceChildren(
        ...COL_LETTERS.slice(0, cols).map((c, i) => el('span', { class: i === 0 ? 'on' : '', text: c })),
        el('span', { class: 'tail', text: COL_LETTERS[cols] || '' }));
    }
    const tall = Math.max(cells.scrollHeight || 0, cells.clientHeight || 0, view.clientHeight || 0);
    const need = Math.min(600, Math.ceil(tall / cellH) + 1);
    const gut = $('#rowhead');
    if (gut.childElementCount !== need) {
      const frag = document.createDocumentFragment();
      for (let i = 1; i <= need; i++) frag.append(el('span', { text: String(i) }));
      gut.replaceChildren(frag);
    }
  }

  // ------------------------------------------------------------------ 수식 입력줄 글자
  const SHEETS = {
    home: ['A1', '=STOCK.BRIEF(오늘)', '홈'],
    kr: ['A1', '=HOLDINGS("국내")', '국내'],
    us: ['A1', '=HOLDINGS("미국")', '미국'],
    perf: ['A1', '=SUMMARY(성과,세후)', '성과'],
    paper: ['A1', '=PAPER.COMPARE(자본금)', '가상'],
    logs: ['A1', '=LOG.TEXT(오늘)', '로그'],
    bear: ['A1', '=BEAR.CHECK(미국,한국)', '베어마켓'],
  };
  // [12-23] 휴대폰은 아래 상태 줄을 없애고 갱신 시각을 제목줄로 옮깁니다(같은 단추를 옮길 뿐 동작은 그대로).
  function placeStamp() {
    const stamp = $('#stamp'), home = window.innerWidth <= 560 ? $('.titlebar-right') : $('.statusbar');
    if (!stamp || !home || stamp.parentNode === home) return;
    if (home.classList.contains('titlebar-right')) home.prepend(stamp); else home.insertBefore(stamp, home.querySelector('.zoom'));
  }
  function setFormulaBar() {
    placeStamp();
    const [name, formula, sheet] = SHEETS[S.tab] || SHEETS.home;
    $('#namebox').textContent = name;
    $('#formula').textContent = formula;
    $('#doc-title').textContent = 'stock_brief.xlsx';
    const n = S.data && S.data.generated_at ? (S.data.generated_at || '').slice(0, 10) : '';
    $('#status-left').textContent = n ? `준비   ${sheet} · ${n}` : '준비';
  }

  // ------------------------------------------------------------------ 렌더
  function render(keepScroll = false) {
    if (!S.data) return;
    const view = $('#view');
    const cells = $('#cells');
    const y = view.scrollTop;
    const logBox = cells.querySelector('.log');
    const logScroll = logBox ? logBox.scrollTop : null;
    const logAtBottom = logBox ? logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 30 : true;
    S.width = cells.clientWidth || window.innerWidth;
    document.querySelectorAll('.sheet-tabs button').forEach((b) => (b.dataset.tab === S.tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
    const parts = { home: renderHome, kr: renderKR, us: renderUS, bear: renderBear, perf: renderPerf, paper: renderPaper, logs: renderLogs }[S.tab](S.data);
    const ticker = tickerBar(S.data);   // [12-18] 홈에도 맨 위에 흐르는 지표 줄(사용자 요청 · 아래 시장 지표 표는 그대로)
    cells.replaceChildren(...(ticker ? [ticker] : []), ...parts);
    restoreFolds(cells);
    drawSummary(S.data);
    setFormulaBar();
    updateStamp();
    hideTip();
    requestAnimationFrame(fillHeads);
    if (keepScroll) {
      view.scrollTop = y;
      const box = cells.querySelector('.log');
      if (box && logScroll !== null && !logAtBottom) requestAnimationFrame(() => { box.scrollTop = logScroll; });
    }
  }

  // ------------------------------------------------------------------ 시작
  // [12-17 W6] 테마: 엑셀 밝게 → 엑셀 어둡게 → 터미널(트레이딩뷰풍 · 엑셀 장식 숨김) 차례로. 저장 안 했으면 기기 설정(밝게/어둡게).
  const THEMES = ['light', 'dark', 'terminal'];
  const THEME_NAME = { light: '엑셀 밝게', dark: '엑셀 블랙', terminal: '터미널' };
  // [12-23 사용자 결정] 기본 화면 = 엑셀 블랙 모드. 예전에 골라 둔 것은 한 번만 블랙으로 바꾸고, 그 뒤 ◐ 로 고른 것은 그대로 기억합니다.
  const THEME_VERSION = '2';
  function applyTheme(theme) {
    const now = THEMES.includes(theme) ? theme : 'dark';
    document.documentElement.dataset.theme = now;
    document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute('content', { light: '#217346', dark: '#0f0f0f', terminal: '#131722' }[now]));
    const next = THEMES[(THEMES.indexOf(now) + 1) % THEMES.length];
    const b = $('#theme');
    if (b) { b.title = `화면: ${THEME_NAME[now]} · 누르면 ${THEME_NAME[next]}`; b.setAttribute('aria-label', b.title); }
  }
  // [12-17 W4] 마지막으로 본 시트·로그 필터를 이 기기에 기억합니다(편의용 · 저장이 막혀도 그대로 동작).
  function loadPref(name) { try { return localStorage.getItem(`pref.${name}`); } catch (e) { return null; } }
  function savePref(name, value) { try { localStorage.setItem(`pref.${name}`, String(value)); } catch (e) { /* 무시 */ } }
  async function start() {
    try { applyTheme(loadPref('themeV') === THEME_VERSION ? localStorage.getItem('theme') : null); savePref('themeV', THEME_VERSION); } catch (e) { applyTheme(null); }
    const lastTab = loadPref('tab');
    if (lastTab && SHEETS[lastTab]) S.tab = lastTab;
    const lastLog = loadPref('logFilter');
    if (lastLog && LOG_FILTERS.some((f) => f[0] === lastLog)) S.logFilter = lastLog;
    // 접는 칸을 열고 닫으면 기억합니다(다시 그린 뒤 같은 칸을 엶). 다시 그릴 때 연 것은 세지 않습니다.
    $('#cells').addEventListener('toggle', (event) => {
      const box = event.target;
      if (!(box instanceof HTMLDetailsElement)) return;
      if (restored.has(box)) { restored.delete(box); return; }
      const key = foldKey(box);
      if (box.open) { S.open.add(key); S.shut.delete(key); } else { S.open.delete(key); S.shut.add(key); }
      // 접혀 있던 칸 안의 차트·지도는 폭이 0 이라 펼칠 때 다시 그립니다.
      if (box.open && box.querySelector('.chart, .tm-host')) render(true); else requestAnimationFrame(fillHeads);
    }, true);
    $('#login-form').addEventListener('submit', onLogin);
    $('#lock').addEventListener('click', lock);
    $('#stamp').addEventListener('click', () => refresh(true));
    $('#theme').addEventListener('click', () => {
      const next = THEMES[(THEMES.indexOf(document.documentElement.dataset.theme || 'dark') + 1) % THEMES.length];
      applyTheme(next);
      try { localStorage.setItem('theme', next); } catch (e) { /* 무시 */ }
      render(true);
    });
    document.querySelectorAll('.sheet-tabs button').forEach((b) => b.addEventListener('click', () => {
      S.tab = b.dataset.tab; savePref('tab', S.tab); render(); $('#view').scrollTop = 0;
    }));
    document.addEventListener('scroll', () => { S.scrolledAt = Date.now(); }, { capture: true, passive: true });      // 페이지를 굴리는 중엔 그래프를 확대하지 않음
    let resizeTimer, lastW = window.innerWidth;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (Math.abs(window.innerWidth - lastW) > 40) { lastW = window.innerWidth; render(true); } else fillHeads();
      }, 200);
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - S.lastFetch > 60000) refresh(); });
    setInterval(() => {
      if (document.visibilityState !== 'visible' || !S.key) return;
      if (Date.now() - S.lastFetch >= POLL_MS) refresh(); else updateStamp();
    }, 30000);

    if (!window.crypto || !crypto.subtle) { showLogin('이 브라우저는 암호 기능(Web Crypto)을 지원하지 않습니다. https 주소로 열었는지 확인하세요.'); return; }
    try {
      S.cfg = await loadConfig();
    } catch (e) {
      showLogin(errorText(e)); return;
    }
    const saved = await recall();
    if (saved && saved.key && saved.expires > Date.now()) {
      try {
        const envelope = await fetchEnvelope();
        if (envelope.kdf && envelope.kdf.salt === saved.salt) {
          const data = await decrypt(envelope, saved.key);
          S.key = saved.key; S.salt = saved.salt;
          accept(envelope, data);
          return;
        }
        await forget();
        showLogin('확인용 비밀번호가 바뀌었습니다. 새 비밀번호를 입력하세요.');
        return;
      } catch (e) {
        if (e.message === 'KEY') await forget();
        showLogin(e.message === 'KEY' ? '비밀번호가 바뀌었습니다. 다시 입력하세요.' : errorText(e));
        return;
      }
    } else if (saved) {
      await forget();
    }
    showLogin();
  }
  start();
})();
