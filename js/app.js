/**
 * 松山機場看飛機追蹤器（TSA / RCSS Spotter）主程式
 */
(function () {
  'use strict';

  const STORAGE_KEYS = {
    theme: 'tsa_spotter_theme',
    tdxId: 'tsa_spotter_tdx_id',
    tdxSecret: 'tsa_spotter_tdx_secret',
    flights: 'tsa_spotter_flights',
    guestCalls: 'tsa_spotter_guest_calls'
  };

  const MINUTE = 60 * 1000;
  const WEATHER_INTERVAL = 10 * MINUTE;
  const GUEST_INTERVAL = 30 * MINUTE;
  const MEMBER_INTERVAL = 5 * MINUTE;
  const RETRY_INTERVAL = 5 * MINUTE;
  // TDX 訪客模式每日 20 次；自動更新最多用 16 次，其餘留給手動更新
  const GUEST_AUTO_LIMIT = 16;
  // 起降時間過後仍保留為「下一班」的秒數
  const GRACE_SECONDS = 180;

  const api = window.TSAApiService;
  const $ = (id) => document.getElementById(id);

  /** 部分瀏覽器的隱私模式會封鎖 localStorage，失敗時不影響主要功能 */
  const storage = {
    get(key) {
      try { return localStorage.getItem(key); } catch (_) { return null; }
    },
    set(key, value) {
      try { localStorage.setItem(key, value); return true; } catch (_) { return false; }
    },
    remove(key) {
      try { localStorage.removeItem(key); } catch (_) { /* 略過 */ }
    },
    getJson(key) {
      try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; }
    }
  };

  const state = {
    runwayMode: 'auto', // 'auto' | '10' | '28'
    weather: null,
    weatherAt: 0,
    weatherFailed: false,
    filter: 'all', // 'all' | 'ARR' | 'DEP' | 'intl' | 'dom'
    showAllDay: false,
    query: '',
    live: null, // { date, fetchedAt, flights }
    lastAttemptAt: 0,
    loadingFlights: false,
    flightError: '',
    installPrompt: null
  };

  const el = {};
  [
    'currentDateText', 'liveClock', 'themeToggleBtn', 'themeToggleIcon', 'themeToggleLabel', 'metaThemeColor',
    'installPwaBtn', 'offlineBanner', 'runwaySection', 'weatherLiveDot', 'runwayModeTag', 'runwayVerb',
    'activeRunwayBadge', 'runwayReasonText', 'windDirVal', 'windSpeedVal', 'windCompVal', 'tempWeatherVal',
    'svgWindCaption', 'svgWindCaptionCompact', 'arrCompassText', 'arrDirectionTitle', 'arrApproachFrom',
    'arrTouchdown', 'arrHighlight', 'depCompassText', 'depDirectionTitle', 'depRollFrom', 'depClimbTo',
    'depHighlight', 'nextArrCountdown', 'nextArrBody', 'nextDepCountdown', 'nextDepBody',
    'scheduleSourceNotice', 'refreshFlightsBtn', 'statRemArr', 'statRemDep', 'showAllDayCheckbox',
    'flightSearchInput', 'fidsTableBody', 'spotsRwyLabel', 'spotsGrid', 'apiConfigBtn', 'apiConfigDialog',
    'apiConfigForm', 'closeDialogBtn', 'tdxClientId', 'tdxClientSecret', 'tdxFeedbackText', 'clearTdxBtn',
    'saveTdxBtn', 'iosInstallDialog', 'closeIosDialogBtn'
  ].forEach((id) => { el[id] = $(id); });
  const rwyModeBtns = document.querySelectorAll('.rwy-mode-btn');
  const filterTabs = document.querySelectorAll('.filter-tab');
  const windArrows = document.querySelectorAll('.js-wind-arrow');

  /* ---------- 共用工具 ---------- */

  const taipeiFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });

  /** 取得臺北時間；無論裝置位於哪個時區結果都一致 */
  function getTaipeiTime(ms = Date.now()) {
    const p = {};
    taipeiFormatter.formatToParts(ms).forEach(({ type, value }) => { p[type] = value; });
    const date = `${p.year}-${p.month}-${p.day}`;
    const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
    return {
      date,
      dayOfWeek,
      dateText: `${p.year}年${p.month}月${p.day}日（週${'日一二三四五六'[dayOfWeek]}）`,
      clock: `${p.hour}:${p.minute}:${p.second}`,
      seconds: Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second)
    };
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  }

  function formatCountdown(seconds) {
    if (seconds <= 0) return '即將起降';
    const pad = (n) => String(n).padStart(2, '0');
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    return h > 0 ? `${h}時 ${pad(m)}分 ${pad(s)}秒` : `${pad(m)}分 ${pad(s)}秒`;
  }

  function setPressed(buttons, active) {
    buttons.forEach((btn) => {
      const on = btn === active;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
  }

  /* ---------- 資料存取 ---------- */

  function getRunway() {
    if (state.runwayMode !== 'auto') return state.runwayMode;
    return state.weather ? state.weather.activeRunway : '10';
  }

  function getCredentials() {
    const id = storage.get(STORAGE_KEYS.tdxId);
    const secret = storage.get(STORAGE_KEYS.tdxSecret);
    return id && secret ? { id, secret } : null;
  }

  let scheduleCache = { day: null, flights: [] };

  /** 今日航班：優先使用 TDX 即時資料，否則使用離線備援班表 */
  function getTodayFlights(now) {
    if (state.live && state.live.date === now.date) return state.live.flights;
    if (scheduleCache.day !== now.dayOfWeek) {
      scheduleCache = { day: now.dayOfWeek, flights: api.getScheduledFlights(now.dayOfWeek) };
    }
    return scheduleCache.flights;
  }

  function isFinished(flight, now) {
    if (flight.status === 'done') return true;
    return flight.seconds < now.seconds - GRACE_SECONDS;
  }

  function findNext(flights, type, now) {
    return flights.find((f) => f.type === type && f.status === 'scheduled' && !isFinished(f, now));
  }

  /* ---------- 跑道與賞機點 ---------- */

  function renderRunway() {
    const rwy = getRunway();
    const info = window.TSA_CONFIG.runways[rwy];
    const w = state.weather;
    const isAuto = state.runwayMode === 'auto';

    el.runwaySection.dataset.rwy = rwy;
    el.activeRunwayBadge.textContent = `RWY ${rwy}`;
    el.weatherLiveDot.classList.toggle('is-manual', !isAuto || !w);

    if (!isAuto) {
      el.runwayVerb.textContent = '預覽';
      el.runwayModeTag.textContent = '手動預覽';
      el.runwayReasonText.textContent = info.windCondition;
    } else if (w) {
      el.runwayVerb.textContent = '推估使用';
      el.runwayModeTag.textContent = '依目前風向推估';
      el.runwayReasonText.textContent = w.reason;
    } else {
      el.runwayVerb.textContent = '預設顯示';
      el.runwayModeTag.textContent = state.weatherFailed ? '無法取得風向' : '讀取風向中';
      el.runwayReasonText.textContent = state.weatherFailed
        ? '目前沒有風向資料，先顯示較常使用的 10 跑道。'
        : '正在讀取松山機場地面風向…';
    }

    if (w) {
      const { headwind, crosswind } = api.getWindComponents(w.rawWind.dir, w.rawWind.speed, rwy);
      const head = `${headwind < 0 ? '順風' : '逆風'} ${Math.abs(Math.round(headwind))}`;
      const cross = Math.abs(crosswind) < 1 ? '' : `・${crosswind > 0 ? '右' : '左'}側 ${Math.abs(Math.round(crosswind))}`;
      el.windDirVal.textContent = `${String(w.windDirDeg).padStart(3, '0')}° ${w.windCompass}`;
      el.windSpeedVal.textContent = `${w.windSpeedKt} / ${w.windGustKt} kt`;
      el.windCompVal.textContent = `${head}${cross} kt`;
      el.tempWeatherVal.textContent = `${w.weatherText} ${w.tempC}°C`;
    } else if (state.weatherFailed) {
      el.windCompVal.textContent = '無資料';
    }

    // 風向為「吹來的方向」，箭頭指向風吹去的方向
    windArrows.forEach((arrow) => {
      arrow.style.display = w ? '' : 'none';
      if (w) arrow.setAttribute('transform', `rotate(${(w.windDirDeg + 180) % 360})`);
    });
    const caption = w ? `${w.windCompass}風 ${w.windDirDeg}°・${w.windSpeedKt} kt` : '尚無風向資料';
    el.svgWindCaption.textContent = caption;
    el.svgWindCaptionCompact.textContent = caption;

    el.arrCompassText.textContent = info.landing.compassArrow;
    el.arrDirectionTitle.textContent = info.landing.directionShort;
    el.arrApproachFrom.textContent = info.landing.approachFrom;
    el.arrTouchdown.textContent = info.landing.touchdownZone;
    el.arrHighlight.textContent = info.landing.highlight;
    el.depCompassText.textContent = info.takeoff.compassArrow;
    el.depDirectionTitle.textContent = info.takeoff.directionShort;
    el.depRollFrom.textContent = info.takeoff.rollFrom;
    el.depClimbTo.textContent = info.takeoff.climbTo;
    el.depHighlight.textContent = info.takeoff.highlight;

    renderSpots(rwy);
    renderFlights();
  }

  function renderSpots(rwy) {
    el.spotsRwyLabel.textContent = `RWY ${rwy}`;
    el.spotsGrid.innerHTML = window.TSA_CONFIG.spottingLocations.map((spot) => {
      const isBest = spot[`rwy${rwy}Badge`] === 'best';
      return `
        <article class="spot-card ${isBest ? 'is-best' : ''}">
          <div class="spot-top">
            <div>
              <h3>${escapeHtml(spot.name)}</h3>
              <span class="spot-pos">${escapeHtml(spot.positionTag)}</span>
            </div>
            ${isBest ? '<span class="spot-badge best">此方向首選</span>' : ''}
          </div>
          <p class="spot-rating-line">${escapeHtml(spot[`rwy${rwy}Rating`])}</p>
          <p class="spot-tip">${escapeHtml(spot.tips)}</p>
          <a class="spot-link" href="${escapeHtml(spot.mapUrl)}" target="_blank" rel="noopener noreferrer"
             aria-label="在 Google 地圖開啟${escapeHtml(spot.name)}">在 Google 地圖開啟</a>
        </article>`;
    }).join('');
  }

  const DIRECTIONS = {
    10: {
      ARR: ['由西向東降落', '自圓山方向進場，低空飛越飛機巷'],
      DEP: ['由西向東起飛', '自飛機巷側起跑，朝內湖方向爬升']
    },
    28: {
      ARR: ['由東向西降落', '自內湖方向進場，於撫遠街側觸地'],
      DEP: ['由東向西起飛', '自撫遠街側起跑，於飛機巷上空爬升']
    }
  };

  /* ---------- 下一班倒數 ---------- */

  const nextCards = {
    ARR: { countdown: el.nextArrCountdown, body: el.nextArrBody, key: null },
    DEP: { countdown: el.nextDepCountdown, body: el.nextDepBody, key: null }
  };

  function renderNextCard(type, flights, now) {
    const card = nextCards[type];
    const flight = findNext(flights, type, now);
    const rwy = getRunway();

    card.countdown.textContent = flight ? formatCountdown(flight.seconds - now.seconds) : '今日已結束';

    // 內容只在航班或跑道改變時重繪，倒數每秒只更新文字
    const key = flight
      ? [flight.flightNo, flight.time, flight.estTime, flight.remark, rwy].join('|')
      : `none|${now.date}`;
    if (key === card.key) return;
    card.key = key;

    if (!flight) {
      const first = api.getScheduledFlights((now.dayOfWeek + 1) % 7).find((f) => f.type === type);
      card.body.innerHTML = `<p class="next-empty">今日${type === 'ARR' ? '降落' : '起飛'}航班已結束。${
        first ? `明日首班表定 ${escapeHtml(first.time)}，${escapeHtml(first.flightNo)} ${escapeHtml(first.route)}。` : ''
      }</p>`;
      return;
    }

    const [primary, sub] = DIRECTIONS[rwy][type];
    const isChanged = flight.estTime !== flight.time;
    card.body.innerHTML = `
      <div class="next-flight-main">
        <span class="next-flight-id">${escapeHtml(flight.flightNo)}</span>
        <span class="next-flight-time">${isChanged ? `預計 ${escapeHtml(flight.estTime)}（表定 ${escapeHtml(flight.time)}）` : `表定 ${escapeHtml(flight.time)}`}</span>
      </div>
      <div class="next-flight-sub">${escapeHtml(flight.airline)}・${type === 'ARR' ? '來自' : '飛往'} <strong>${escapeHtml(flight.route)}</strong></div>
      <div class="next-flight-dir">${primary}，${sub}</div>`;
  }

  function tick() {
    const now = getTaipeiTime();
    el.currentDateText.textContent = now.dateText;
    el.liveClock.textContent = now.clock;
    const flights = getTodayFlights(now);
    renderNextCard('ARR', flights, now);
    renderNextCard('DEP', flights, now);
  }

  /* ---------- 時刻表 ---------- */

  function getFlightStatus(flight, now) {
    if (flight.status === 'cancelled') return { text: '取消', row: 'is-past is-cancelled', cls: 'is-cancelled' };
    if (isFinished(flight, now)) {
      return { text: flight.status === 'done' ? flight.remark : '已過預定時間', row: 'is-past', cls: '' };
    }
    const minutes = Math.round((flight.seconds - now.seconds) / 60);
    const soonCls = flight.type === 'ARR' ? 'is-soon' : 'is-soon-dep';
    const rowCls = flight.type === 'ARR' ? 'is-imminent' : 'is-imminent-dep';
    if (minutes <= 1) return { text: '即將起降', row: rowCls, cls: soonCls };
    if (minutes <= 20) return { text: `${minutes} 分鐘後`, row: rowCls, cls: soonCls };
    if (minutes < 60) return { text: `${minutes} 分鐘後`, row: '', cls: '' };
    return { text: `${Math.floor(minutes / 60)} 小時 ${minutes % 60} 分後`, row: '', cls: '' };
  }

  function matchesFilter(flight) {
    switch (state.filter) {
      case 'ARR':
      case 'DEP': return flight.type === state.filter;
      case 'intl': return !flight.isDomestic;
      case 'dom': return flight.isDomestic;
      default: return true;
    }
  }

  function matchesQuery(flight) {
    // 忽略空白與連字號，讓「BR192」「BR-192」「br 192」都能找到
    const normalize = (s) => s.toLowerCase().replace(/[\s-]/g, '');
    const query = normalize(state.query);
    return !query || normalize([flight.flightNo, ...flight.codeShares, flight.airline, flight.route, flight.aircraft].join('|')).includes(query);
  }

  function renderFlights() {
    tick();
    renderSourceNotice();

    const now = getTaipeiTime();
    const today = getTodayFlights(now);
    const rwy = getRunway();

    const remaining = today.filter((f) => f.status === 'scheduled' && !isFinished(f, now));
    el.statRemArr.textContent = remaining.filter((f) => f.type === 'ARR').length;
    el.statRemDep.textContent = remaining.filter((f) => f.type === 'DEP').length;

    // 預設保留最近 20 分鐘內起降的航班
    const visible = today.filter((f) =>
      (state.showAllDay || f.seconds >= now.seconds - 1200) && matchesFilter(f) && matchesQuery(f));

    if (visible.length === 0) {
      el.fidsTableBody.innerHTML = `<div class="fids-empty" role="listitem">${
        state.showAllDay ? '沒有符合條件的航班。' : '接下來沒有符合條件的航班，可勾選「顯示已起降航班」查看全天。'
      }</div>`;
      return;
    }

    el.fidsTableBody.innerHTML = visible.map((f) => {
      const status = getFlightStatus(f, now);
      const [primary, sub] = DIRECTIONS[rwy][f.type];
      const isArr = f.type === 'ARR';
      const isChanged = f.estTime !== f.time;
      // 已結束的航班不顯示方向，避免以目前風向誤植過去的跑道
      const showDirection = !status.row.includes('is-past');
      return `
        <div class="fids-row ${status.row}" role="listitem">
          <div class="cell-time">
            <span class="time-main">${escapeHtml(f.estTime)}</span>
            ${isChanged ? `<span class="time-sched">表定 ${escapeHtml(f.time)}</span>` : ''}
          </div>
          <div class="cell-action"><span class="badge-type ${isArr ? 'badge-arr' : 'badge-dep'}">${isArr ? '降落' : '起飛'}</span></div>
          <div class="cell-flight">
            <span class="flight-no">${escapeHtml(f.flightNo)}</span>
            <span class="flight-airline">${escapeHtml(f.airline)}${f.aircraft ? `・${escapeHtml(f.aircraft)}` : ''}</span>
            ${f.codeShares.length ? `<span class="flight-share">共掛 ${escapeHtml(f.codeShares.join('、'))}</span>` : ''}
          </div>
          <div class="cell-route">${isArr ? '自' : '往'} ${escapeHtml(f.route)}</div>
          <div class="cell-status"><span class="time-rel ${status.cls}">${escapeHtml(status.text)}</span></div>
          ${showDirection ? `<div class="cell-direction">
            <span class="dir-primary-line">${primary}</span>
            <span class="dir-sub-line">${sub}</span>
          </div>` : ''}
        </div>`;
    }).join('');
  }

  function renderSourceNotice() {
    const now = getTaipeiTime();
    let text;
    if (state.live && state.live.date === now.date) {
      const at = getTaipeiTime(state.live.fetchedAt).clock.slice(0, 5);
      text = `TDX 即時航班，${at} 更新`;
      if (state.flightError) text += `（最近一次更新失敗：${state.flightError}）`;
    } else if (state.loadingFlights) {
      text = '正在讀取 TDX 即時航班，先顯示離線班表…';
    } else {
      text = `離線班表（${window.TSA_SCHEDULE_DATE} 擷取），不含延誤與取消`;
      if (state.flightError) text += `。${state.flightError}`;
    }
    if (el.scheduleSourceNotice.textContent !== text) el.scheduleSourceNotice.textContent = text;
    el.refreshFlightsBtn.disabled = state.loadingFlights;
    el.refreshFlightsBtn.textContent = state.loadingFlights ? '更新中…' : '更新航班';
  }

  /* ---------- 資料更新 ---------- */

  async function refreshWeather() {
    state.weatherAt = Date.now();
    try {
      state.weather = await api.fetchAirportWeather();
      state.weatherFailed = false;
    } catch (_) {
      // 超過 1 小時的風向不再用來推估跑道
      state.weatherFailed = true;
      if (state.weather && Date.now() - state.weather.fetchedAt > 60 * MINUTE) state.weather = null;
    }
    if (state.weather && !state.weatherFailed) state.weather.fetchedAt = Date.now();
    renderRunway();
  }

  function getGuestCalls(date) {
    const saved = storage.getJson(STORAGE_KEYS.guestCalls);
    return saved && saved.date === date ? saved.count : 0;
  }

  function saveLiveFlights(date, flights) {
    state.live = { date, fetchedAt: Date.now(), flights };
    state.flightError = '';
    storage.set(STORAGE_KEYS.flights, JSON.stringify(state.live));
  }

  async function refreshFlights() {
    if (state.loadingFlights) return;
    const { date } = getTaipeiTime();
    const credentials = getCredentials();

    state.loadingFlights = true;
    state.lastAttemptAt = Date.now();
    renderSourceNotice();
    if (!credentials) {
      storage.set(STORAGE_KEYS.guestCalls, JSON.stringify({ date, count: getGuestCalls(date) + 1 }));
    }
    try {
      saveLiveFlights(date, await api.fetchLiveFlights(date, credentials));
    } catch (err) {
      state.flightError = err.message.startsWith('TDX') ? err.message : '無法連線至 TDX';
    }
    state.loadingFlights = false;
    renderFlights();
  }

  /** 依更新間隔決定是否需要重新讀取；頁面在背景或離線時不更新 */
  function refreshIfStale() {
    if (document.hidden || !navigator.onLine) return;
    const nowMs = Date.now();
    if (nowMs - state.weatherAt >= WEATHER_INTERVAL) refreshWeather();

    const { date } = getTaipeiTime();
    const isMember = Boolean(getCredentials());
    const hasToday = state.live && state.live.date === date;
    const interval = isMember ? MEMBER_INTERVAL : GUEST_INTERVAL;
    const isStale = !hasToday || nowMs - state.live.fetchedAt >= interval;
    const canRetry = nowMs - state.lastAttemptAt >= RETRY_INTERVAL;
    const withinQuota = isMember || getGuestCalls(date) < GUEST_AUTO_LIMIT;
    if (isStale && canRetry && withinQuota) refreshFlights();
  }

  /* ---------- 主題、PWA、事件 ---------- */

  function applyTheme(theme) {
    const isDaylight = theme === 'daylight';
    document.documentElement.dataset.theme = isDaylight ? 'daylight' : 'night';
    el.themeToggleIcon.textContent = isDaylight ? '☾' : '☀';
    el.themeToggleLabel.textContent = isDaylight ? '深色' : '戶外';
    el.themeToggleBtn.setAttribute('aria-label', isDaylight ? '切換為深色模式' : '切換為戶外高對比模式');
    el.metaThemeColor.setAttribute('content', isDaylight ? '#FFFFFF' : '#0D131A');
  }

  function setupPwa() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch((err) => {
        console.warn('Service Worker 註冊失敗，離線功能無法使用：', err);
      });
    }

    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isInstalled = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    if (isIos && !isInstalled) el.installPwaBtn.hidden = false;

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.installPrompt = e;
      el.installPwaBtn.hidden = false;
    });

    el.installPwaBtn.addEventListener('click', () => {
      if (state.installPrompt) {
        state.installPrompt.prompt();
        state.installPrompt = null;
        el.installPwaBtn.hidden = true;
      } else {
        el.iosInstallDialog.showModal();
      }
    });

    window.addEventListener('appinstalled', () => { el.installPwaBtn.hidden = true; });

    const updateOnlineStatus = () => { el.offlineBanner.hidden = navigator.onLine; };
    window.addEventListener('offline', updateOnlineStatus);
    window.addEventListener('online', () => {
      updateOnlineStatus();
      state.weatherAt = 0;
      state.lastAttemptAt = 0;
      refreshIfStale();
    });
    updateOnlineStatus();
  }

  function showFeedback(text) {
    el.tdxFeedbackText.hidden = !text;
    el.tdxFeedbackText.textContent = text;
  }

  async function saveCredentials(event) {
    event.preventDefault();
    const id = el.tdxClientId.value.trim();
    const secret = el.tdxClientSecret.value.trim();
    if (!id || !secret) {
      showFeedback('請填入 Client ID 與 Client Secret。');
      return;
    }
    showFeedback('正在連線 TDX…');
    el.saveTdxBtn.disabled = true;
    try {
      const { date } = getTaipeiTime();
      saveLiveFlights(date, await api.fetchLiveFlights(date, { id, secret }));
      renderFlights();
      const saved = storage.set(STORAGE_KEYS.tdxId, id) && storage.set(STORAGE_KEYS.tdxSecret, secret);
      if (saved) el.apiConfigDialog.close();
      else showFeedback('連線成功，但瀏覽器停用了儲存空間，金鑰無法保存。');
    } catch (err) {
      showFeedback(err.message.startsWith('TDX') ? err.message : '無法連線至 TDX，請稍後再試。');
    } finally {
      el.saveTdxBtn.disabled = false;
    }
  }

  function bindEvents() {
    el.themeToggleBtn.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'daylight' ? 'night' : 'daylight';
      applyTheme(next);
      storage.set(STORAGE_KEYS.theme, next);
    });

    rwyModeBtns.forEach((btn) => btn.addEventListener('click', () => {
      setPressed(rwyModeBtns, btn);
      state.runwayMode = btn.dataset.rwyMode;
      renderRunway();
    }));

    filterTabs.forEach((btn) => btn.addEventListener('click', () => {
      setPressed(filterTabs, btn);
      state.filter = btn.dataset.filter;
      renderFlights();
    }));

    el.showAllDayCheckbox.addEventListener('change', () => {
      state.showAllDay = el.showAllDayCheckbox.checked;
      renderFlights();
    });
    el.flightSearchInput.addEventListener('input', () => {
      state.query = el.flightSearchInput.value;
      renderFlights();
    });
    el.refreshFlightsBtn.addEventListener('click', refreshFlights);

    el.apiConfigBtn.addEventListener('click', () => {
      el.tdxClientId.value = storage.get(STORAGE_KEYS.tdxId) || '';
      el.tdxClientSecret.value = storage.get(STORAGE_KEYS.tdxSecret) || '';
      showFeedback('');
      el.apiConfigDialog.showModal();
    });
    el.closeDialogBtn.addEventListener('click', () => el.apiConfigDialog.close());
    el.closeIosDialogBtn.addEventListener('click', () => el.iosInstallDialog.close());
    [el.apiConfigDialog, el.iosInstallDialog].forEach((dialog) => {
      dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
    });
    el.apiConfigForm.addEventListener('submit', saveCredentials);
    el.clearTdxBtn.addEventListener('click', () => {
      storage.remove(STORAGE_KEYS.tdxId);
      storage.remove(STORAGE_KEYS.tdxSecret);
      el.apiConfigDialog.close();
    });

    // 從背景切回時立即補上最新時間與資料
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      renderFlights();
      refreshIfStale();
    });
  }

  function init() {
    applyTheme(storage.get(STORAGE_KEYS.theme));
    const cached = storage.getJson(STORAGE_KEYS.flights);
    if (cached && cached.date === getTaipeiTime().date && Array.isArray(cached.flights)) state.live = cached;

    bindEvents();
    setupPwa();
    state.weatherFailed = !navigator.onLine;
    renderRunway();
    refreshIfStale();

    setInterval(() => { if (!document.hidden) tick(); }, 1000);
    setInterval(() => {
      if (document.hidden) return;
      renderFlights();
      refreshIfStale();
    }, MINUTE);
  }

  init();
})();
