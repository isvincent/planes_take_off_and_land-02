/**
 * 松山機場（TSA / RCSS）即時資料服務模組
 * 1. 地面風向：Open-Meteo（免金鑰）→ 推算 10 / 28 跑道
 * 2. 當日航班：交通部 TDX 航空 FIDS
 *    - 未填金鑰：TDX 訪客模式（每個 IP 每日上限 20 次）
 *    - 已填金鑰：會員模式（可較頻繁更新）
 */
window.TSAApiService = (function () {
  'use strict';

  const TDX_FIDS_URL = 'https://tdx.transportdata.tw/api/basic/v2/Air/FIDS/Airport/TSA?$format=JSON';
  const TDX_TOKEN_URL = 'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';
  const TIMEOUT_MS = 12000;

  /** 具逾時機制的 fetch，避免現場訊號不良時無限等待 */
  async function fetchWithTimeout(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /* ---------- 風向與跑道 ---------- */

  const COMPASS = ['北', '東北偏北', '東北', '東北偏東', '東', '東南偏東', '東南', '東南偏南', '南', '西南偏南', '西南', '西南偏西', '西', '西北偏西', '西北', '西北偏北'];

  function degreeToCompass(deg) {
    return COMPASS[Math.round((deg % 360) / 22.5) % 16];
  }

  /** 指定跑道的風分量：headwind 正值為逆風、負值為順風；crosswind 正值為右側風 */
  function getWindComponents(windDirDeg, windSpeedKt, runwayId) {
    const heading = runwayId === '28' ? 280 : 100;
    const rad = ((windDirDeg - heading) * Math.PI) / 180;
    return {
      headwind: windSpeedKt * Math.cos(rad),
      crosswind: windSpeedKt * Math.sin(rad)
    };
  }

  /** 飛機逆風起降；微風或正側風時以 10 跑道為預設 */
  function calculateActiveRunway(windDirDeg, windSpeedKt) {
    if (windSpeedKt < 3) {
      return { activeRunway: '10', reason: '地面微風（< 3 kt），以 10 跑道為預設推估' };
    }
    const { headwind } = getWindComponents(windDirDeg, windSpeedKt, '10');
    const activeRunway = headwind >= -1 ? '10' : '28';
    const kt = Math.max(0, Math.round(Math.abs(headwind)));
    const wind = `地面吹${degreeToCompass(windDirDeg)}風（${Math.round(windDirDeg)}°）`;
    return { activeRunway, reason: `${wind}，${activeRunway} 跑道約有 ${headwind < 0 && activeRunway === '10' ? 0 : kt} kt 逆風` };
  }

  const WEATHER_TEXT = {
    0: '晴朗', 1: '大致晴朗', 2: '局部多雲', 3: '陰天',
    45: '有霧', 48: '霧淞', 51: '毛毛雨', 53: '毛毛雨', 55: '較密毛毛雨',
    61: '小雨', 63: '中雨', 65: '大雨', 80: '陣雨', 81: '陣雨', 82: '強陣雨',
    95: '雷雨', 96: '雷雨夾冰雹', 99: '強雷雨夾冰雹'
  };

  async function fetchAirportWeather() {
    const { lat, lon } = window.TSA_CONFIG;
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      '&current=temperature_2m,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m' +
      '&wind_speed_unit=kn&timezone=Asia%2FTaipei';

    const res = await fetchWithTimeout(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`氣象連線異常 (${res.status})`);
    const cur = (await res.json()).current;
    if (!cur || !Number.isFinite(cur.wind_direction_10m) || !Number.isFinite(cur.wind_speed_10m)) {
      throw new Error('氣象資料不完整');
    }

    return {
      tempC: Math.round(cur.temperature_2m),
      weatherText: WEATHER_TEXT[cur.weather_code] || '—',
      windDirDeg: Math.round(cur.wind_direction_10m),
      windCompass: degreeToCompass(cur.wind_direction_10m),
      windSpeedKt: Math.round(cur.wind_speed_10m),
      rawWind: { dir: cur.wind_direction_10m, speed: cur.wind_speed_10m },
      windGustKt: Math.round(cur.wind_gusts_10m),
      ...calculateActiveRunway(cur.wind_direction_10m, cur.wind_speed_10m)
    };
  }

  /* ---------- 航班資料 ---------- */

  function describeFlight({ code, airportId }) {
    const airlineId = code.slice(0, 2);
    const airport = window.TSA_AIRPORTS[airportId];
    return {
      flightNo: `${airlineId}-${code.slice(2)}`,
      airline: window.TSA_AIRLINES[airlineId] || airlineId,
      route: airport ? `${airport[0]} (${airportId})` : airportId,
      isDomestic: Boolean(airport && airport[1])
    };
  }

  /** 'HH:MM' 或 'YYYY-MM-DDTHH:MM' → 相對於 baseDate 00:00 的秒數（可處理延誤跨日） */
  function toSeconds(value, baseDate) {
    const [date, time] = value.includes('T') ? value.split('T') : [baseDate, value];
    const [h, m] = time.split(':').map(Number);
    const dayOffset = Math.round((Date.parse(date) - Date.parse(baseDate)) / 86400000);
    return dayOffset * 86400 + h * 3600 + m * 60;
  }

  /** 離線備援班表：取得指定星期的航班 */
  function getScheduledFlights(dayOfWeek) {
    return window.TSA_SCHEDULE.map((row) => row.split('|'))
      .filter(([, , , , days]) => days.includes(String(dayOfWeek)))
      .map(([time, dir, code, airportId, , shares]) => ({
        ...describeFlight({ code, airportId }),
        type: dir === 'A' ? 'ARR' : 'DEP',
        time,
        estTime: time,
        seconds: toSeconds(time, '2000-01-01'),
        codeShares: shares ? shares.split(',') : [],
        aircraft: '',
        remark: '',
        status: 'scheduled'
      }));
  }

  function getStatus(remark) {
    if (/取消/.test(remark)) return 'cancelled';
    if (/^(抵達|已到|已飛|出發|離站|起飛)/.test(remark)) return 'done';
    return 'scheduled';
  }

  /** 將 TDX FIDS 單筆資料轉為畫面使用的格式 */
  function normalizeFids(item, type, today) {
    const key = type === 'ARR' ? 'Arrival' : 'Departure';
    const scheduled = item[`Schedule${key}Time`];
    if (!scheduled || scheduled.slice(0, 10) !== today) return null;

    const effective = item[`Actual${key}Time`] || item[`Estimated${key}Time`] || scheduled;
    const airportId = type === 'ARR' ? item.DepartureAirportID : item.ArrivalAirportID;
    const code = `${item.AirlineID || ''}${item.FlightNumber || ''}`;
    const remark = (item[`${key}Remark`] || '').trim();

    return {
      ...describeFlight({ code, airportId }),
      code,
      type,
      time: scheduled.slice(11, 16),
      estTime: effective.slice(11, 16),
      seconds: toSeconds(effective.slice(0, 16), today),
      codeShares: [],
      aircraft: item.AcType || '',
      remark,
      status: getStatus(remark)
    };
  }

  /**
   * TDX 會把共掛班號列成多筆（例：CI223 與 JL5041 是同一架飛機），合併為一筆。
   * 主班號以班表中的實際營運班號為準；查不到時取數字最小者。
   */
  function mergeCodeShares(flights) {
    const operating = new Set(window.TSA_SCHEDULE.map((row) => row.split('|')[2]));
    const rank = (f) => (operating.has(f.code) ? 0 : 100000) + Number(f.code.slice(2).replace(/\D/g, ''));
    const groups = new Map();

    flights.forEach((f) => {
      const key = f.isDomestic ? `${f.type}${f.code}${f.time}` : `${f.type}${f.route}${f.time}${f.estTime}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    });

    return [...groups.values()].map((group) => {
      const [main, ...others] = group.sort((a, b) => rank(a) - rank(b));
      return { ...main, codeShares: others.map((f) => f.code) };
    });
  }

  let tokenCache = null;

  async function getTdxToken(clientId, clientSecret) {
    if (tokenCache && tokenCache.id === clientId && tokenCache.secret === clientSecret && tokenCache.expiresAt > Date.now()) {
      return tokenCache.token;
    }
    const res = await fetchWithTimeout(TDX_TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret
      })
    });
    if (!res.ok) throw new Error('TDX 金鑰驗證失敗，請確認 Client ID 與 Client Secret');
    const json = await res.json();
    tokenCache = {
      id: clientId,
      secret: clientSecret,
      token: json.access_token,
      expiresAt: Date.now() + ((json.expires_in || 3600) - 60) * 1000
    };
    return tokenCache.token;
  }

  /** 取得松山機場當日即時航班；credentials 省略時使用訪客模式 */
  async function fetchLiveFlights(today, credentials) {
    const headers = {};
    if (credentials) {
      headers.Authorization = `Bearer ${await getTdxToken(credentials.id, credentials.secret)}`;
    }
    const res = await fetchWithTimeout(TDX_FIDS_URL, { headers, cache: 'no-store' });
    if (res.status === 429 || res.status === 401 || res.status === 403) {
      throw new Error('TDX 使用次數已達上限或未獲授權');
    }
    if (!res.ok) throw new Error(`TDX 航班資料讀取失敗 (${res.status})`);

    const data = await res.json();
    const airports = Array.isArray(data) ? data : [data];
    const flights = airports.flatMap((airport) => [
      ...(airport.FIDSArrival || []).map((item) => normalizeFids(item, 'ARR', today)),
      ...(airport.FIDSDeparture || []).map((item) => normalizeFids(item, 'DEP', today))
    ]).filter(Boolean);
    if (flights.length === 0) throw new Error('TDX 目前沒有今日航班資料');

    return mergeCodeShares(flights).sort((a, b) => a.seconds - b.seconds);
  }

  return {
    calculateActiveRunway,
    getWindComponents,
    fetchAirportWeather,
    getScheduledFlights,
    fetchLiveFlights
  };
})();
