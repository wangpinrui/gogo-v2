// Source: Google Maps Platform Code Assist (adapted for daily itinerary route embeds)
const MAPS_EMBED_BASE = 'https://www.google.com/maps/embed/v1';
const CLOUD_LIVE_URL = 'https://japan-trip27.cloud.run';
const TAIWAN_STOP_RE = /(高鐵左營|左營站|桃園機場|桃園國際機場|桃園\s*T2|機場捷運)/i;

let cachedApiKey = '';
let configLoaded = false;
let configFailed = false;
let activeDayIdx = 0;
let activeMode = 'driving'; // 'driving' | 'walking'
let focusedStopIdx = -1;
let transitLegIdx = -1;
let lastIframeSrc = '';

function escapeHtmlSafe(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showMapAlert(msg) {
  const el = document.getElementById('day-map-alert');
  if (!el) return;
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.classList.remove('hidden');
}

function extractStopsForDay(dayIdx) {
  const data = typeof window.getDayMapStops === 'function' ? window.getDayMapStops(dayIdx) : null;
  const raw = Array.isArray(data?.events) ? data.events : [];
  const stops = [];
  raw.forEach((ev) => {
    const q = String(ev?.mapQuery || ev?.title || '').trim();
    if (!q || /^https?:\/\//i.test(q)) return;
    // 跳過跨海國際線起點（例如台灣高鐵／桃園機場），專注顯示日本境內動線
    if (TAIWAN_STOP_RE.test(q) && /→|➔/.test(String(ev?.title || ''))) {
      // 若當日事件本身含日本目的地（如中部機場／那霸機場），保留對應機場查詢
      if (/中部國際機場|中部機場/i.test(String(ev?.title || ''))) {
        stops.push({ title: '中部國際機場', time: ev.time || '', query: '中部国際空港', rawTitle: ev.title || '' });
      } else if (/那霸機場/i.test(String(ev?.title || ''))) {
        stops.push({ title: '那霸機場', time: ev.time || '', query: '那覇空港', rawTitle: ev.title || '' });
      }
      return;
    }
    if (TAIWAN_STOP_RE.test(q)) return;
    if (stops.length && stops[stops.length - 1].query === q) return;
    stops.push({
      title: String(ev.title || q).split(/[（(]/)[0].trim().slice(0, 26),
      time: String(ev.time || ''),
      query: q,
      rawTitle: String(ev.title || q)
    });
  });
  return { dayInfo: data, stops };
}

function buildEmbedUrl(modeName, paramsObj) {
  const params = new URLSearchParams({
    key: cachedApiKey,
    language: 'zh-TW',
    region: 'JP',
    ...paramsObj
  });
  return `${MAPS_EMBED_BASE}/${modeName}?${params.toString()}`;
}

function mountEmbedIframe(src) {
  const container = document.getElementById('day-map-canvas');
  if (!container) return;
  if (lastIframeSrc === src && container.querySelector('iframe')) return;
  lastIframeSrc = src;

  const iframe = document.createElement('iframe');
  iframe.width = '100%';
  iframe.height = '340';
  iframe.style.border = '0';
  iframe.style.width = '100%';
  iframe.style.height = '340px';
  iframe.style.display = 'block';
  iframe.loading = 'lazy';
  iframe.allowFullscreen = true;
  iframe.referrerPolicy = 'strict-origin-when-cross-origin';
  iframe.title = `Day ${activeDayIdx + 1} 互動路線地圖`;
  iframe.src = src;

  container.innerHTML = '';
  container.appendChild(iframe);
}

function updateModePillsUI() {
  const fullBtn = document.getElementById('map-mode-drive');
  const walkBtn = document.getElementById('map-mode-walk');
  const isFull = focusedStopIdx < 0 && transitLegIdx < 0;
  if (fullBtn) {
    fullBtn.className = `px-2.5 py-1 rounded-full text-[11px] font-black transition active:scale-95 ${isFull && activeMode === 'driving' ? 'bg-coral text-white shadow-sm' : 'liquid-glass'}`;
  }
  if (walkBtn) {
    walkBtn.className = `px-2.5 py-1 rounded-full text-[11px] font-black transition active:scale-95 ${isFull && activeMode === 'walking' ? 'bg-coral text-white shadow-sm' : 'liquid-glass'}`;
  }
}

function renderChipsAndActions(stops) {
  const chipsEl = document.getElementById('day-map-chips');
  const summaryEl = document.getElementById('day-map-summary');
  const countPill = document.getElementById('day-map-count-pill');

  if (countPill) countPill.textContent = stops.length ? `${stops.length} 站` : '';

  if (summaryEl) {
    if (focusedStopIdx >= 0 && stops[focusedStopIdx]) {
      const s = stops[focusedStopIdx];
      summaryEl.textContent = `📍 第 ${focusedStopIdx + 1} 站：${s.title}`;
    } else if (transitLegIdx > 0 && stops[transitLegIdx] && stops[transitLegIdx - 1]) {
      summaryEl.textContent = `🚇 ${stops[transitLegIdx - 1].title} ➔ ${stops[transitLegIdx].title}`;
    } else if (stops.length >= 2) {
      summaryEl.textContent = `共 ${stops.length} 站（${activeMode === 'walking' ? '步行路線' : '車行路線'}）`;
    } else if (stops.length === 1) {
      summaryEl.textContent = `📍 當日焦點：${stops[0].title}`;
    } else {
      summaryEl.textContent = '今日無日本地面路線站點';
    }
  }

  const actionsEl = document.getElementById('day-map-actions');
  if (actionsEl) {
    const actionParts = [];
    if (focusedStopIdx >= 0 || transitLegIdx > 0) {
      actionParts.push(`<button type="button" onclick="window.gogoDayMap && window.gogoDayMap.showFullRoute()" class="px-2.5 py-1 rounded-full bg-sky-500 text-white text-[11px] font-black active:scale-95 transition">🗺️ 回全日路線</button>`);
    }
    if (focusedStopIdx > 0 && stops[focusedStopIdx]) {
      actionParts.push(`<button type="button" onclick="window.gogoDayMap && window.gogoDayMap.showLegTransit(${focusedStopIdx})" class="px-2.5 py-1 rounded-full bg-emerald-500 text-white text-[11px] font-black active:scale-95 transition">🚇 前一站到此站轉乘</button>`);
    }
    if (focusedStopIdx >= 0 && stops[focusedStopIdx]) {
      const qUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(stops[focusedStopIdx].query)}`;
      actionParts.push(`<a href="${escapeHtmlSafe(qUrl)}" target="_blank" rel="noopener noreferrer" class="native-ext-link px-2.5 py-1 rounded-full bg-amber-400 text-slate-900 text-[11px] font-black">🧭 開啟 Maps</a>`);
    }
    actionsEl.innerHTML = actionParts.join('');
  }

  if (!chipsEl) return;
  const parts = [];
  stops.forEach((s, idx) => {
    const isSel = focusedStopIdx === idx;
    parts.push(`<button type="button" onclick="window.gogoDayMap && window.gogoDayMap.focusStop(${idx})" class="shrink-0 px-2.5 py-1.5 rounded-full text-[11px] font-bold transition active:scale-95 ${isSel ? 'bg-coral text-white font-black shadow-sm' : 'liquid-glass'}">${idx + 1}. ${escapeHtmlSafe(s.title)}</button>`);
  });
  chipsEl.innerHTML = parts.join('');
}

async function ensureMapsConfig() {
  if (configLoaded) return Boolean(cachedApiKey);
  configLoaded = true;
  try {
    const resp = await fetch('/api/maps-config', { cache: 'no-store' });
    if (!resp.ok) {
      configFailed = true;
      return false;
    }
    const data = await resp.json().catch(() => ({}));
    cachedApiKey = String(data?.apiKey || '').trim();
    if (!cachedApiKey) configFailed = true;
    return Boolean(cachedApiKey);
  } catch {
    configFailed = true;
    return false;
  }
}

async function renderCurrentDayMap() {
  const details = document.getElementById('day-route-map-details');
  const { dayInfo, stops } = extractStopsForDay(activeDayIdx);
  renderChipsAndActions(stops);
  updateModePillsUI();

  if (!details || !details.open) return;

  const ok = await ensureMapsConfig();
  if (!ok || configFailed) {
    showMapAlert(`互動路線地圖需透過正式站連線載入，請前往 ${CLOUD_LIVE_URL} 開啟查看（目前仍可使用每站的 Google Maps 導航按鈕）。`);
    const container = document.getElementById('day-map-canvas');
    if (container && !container.querySelector('iframe')) {
      container.innerHTML = `<div class="h-full w-full flex flex-col items-center justify-center p-5 text-center gap-2 text-xs text-slate-600 dark:text-slate-300"><div class="text-2xl">🗺️</div><div class="font-black">請由正式網址開啟互動路線地圖</div><a href="${CLOUD_LIVE_URL}" target="_blank" rel="noopener noreferrer" class="native-ext-link px-3.5 py-2 rounded-xl bg-sky-500 text-white font-black shadow">開啟正式站</a></div>`;
    }
    return;
  }

  showMapAlert('');

  let src = '';
  if (focusedStopIdx >= 0 && stops[focusedStopIdx]) {
    src = buildEmbedUrl('place', { q: stops[focusedStopIdx].query, zoom: '15' });
  } else if (transitLegIdx > 0 && stops[transitLegIdx] && stops[transitLegIdx - 1]) {
    src = buildEmbedUrl('directions', {
      origin: stops[transitLegIdx - 1].query,
      destination: stops[transitLegIdx].query,
      mode: 'transit'
    });
  } else if (stops.length >= 2) {
    const mid = stops.slice(1, -1).slice(0, 8).map((s) => s.query);
    const params = {
      origin: stops[0].query,
      destination: stops[stops.length - 1].query,
      mode: activeMode
    };
    if (mid.length) params.waypoints = mid.join('|');
    src = buildEmbedUrl('directions', params);
  } else if (stops.length === 1) {
    src = buildEmbedUrl('place', { q: stops[0].query, zoom: '14' });
  } else if (dayInfo?.coords) {
    src = buildEmbedUrl('view', { center: `${dayInfo.coords.lat},${dayInfo.coords.lng}`, zoom: '11' });
  } else {
    showMapAlert('今日行程暫無可定位站點。');
    return;
  }

  mountEmbedIframe(src);
}

window.gogoDayMap = {
  onDayChanged(dayIdx) {
    if (dayIdx !== activeDayIdx) {
      activeDayIdx = dayIdx;
      focusedStopIdx = -1;
      transitLegIdx = -1;
    }
    renderCurrentDayMap();
  },
  setMode(mode) {
    activeMode = mode === 'walking' ? 'walking' : 'driving';
    focusedStopIdx = -1;
    transitLegIdx = -1;
    renderCurrentDayMap();
  },
  focusStop(idx) {
    focusedStopIdx = idx;
    transitLegIdx = -1;
    renderCurrentDayMap();
  },
  showLegTransit(idx) {
    transitLegIdx = idx;
    focusedStopIdx = -1;
    renderCurrentDayMap();
  },
  showFullRoute() {
    focusedStopIdx = -1;
    transitLegIdx = -1;
    renderCurrentDayMap();
  }
};
