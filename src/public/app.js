'use strict';

const state = {
  data: null,
  equityCurve: null,
  curveMode: 'profit', // 'profit' | 'pct'
  periodMode: 'monthly', // 'monthly' | 'yearly'
  btMode: 'lump', // 'lump' | 'dca'
  etfArenaRange: '1y',
  etfArenaMode: 'top20', // 'top20' | 'custom' | 'all'
  etfArenaCat: 'all',
  etfArenaData: null,
  etfPickerSelected: new Set(),
  activeTab: 'overview',
  popularStocks: {},
  stockDirectory: [],
  privacyMode: false,
  parsedCsvRows: [],
  autoDivSyncedThisSession: false
};

function refreshIcons() {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
  }
}

// --- Formatting Helpers ---
function fmtMoney(n, showSign = false) {
  const num = Number(n || 0);
  const abs = Math.round(Math.abs(num)).toLocaleString('zh-TW');
  if (num > 0) return `${showSign ? '+' : ''}NT$${abs}`;
  if (num < 0) return `\u2212NT$${abs}`;
  return `NT$0`;
}

function fmtPct(n, showSign = true) {
  const num = Number(n || 0);
  const fixed = Math.abs(num).toFixed(2);
  if (num > 0) return `${showSign ? '+' : ''}${fixed}%`;
  if (num < 0) return `-${fixed}%`;
  return `0.00%`;
}

function fmtNum(n, maxDec = 2) {
  return Number(n || 0).toLocaleString('zh-TW', { maximumFractionDigits: maxDec });
}

function valClass(n) {
  const num = Number(n || 0);
  if (num > 0) return 'val-up';
  if (num < 0) return 'val-down';
  return '';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function todayYMD() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseFlexibleDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let y, m, d;
  const sep = s.match(/^(\d{2,4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (sep) {
    y = Number(sep[1]);
    m = Number(sep[2]);
    d = Number(sep[3]);
    if (y < 1000) y += 1911; // 民國年自動轉西元年
  } else if (/^\d{8}$/.test(s)) {
    y = Number(s.slice(0, 4));
    m = Number(s.slice(4, 6));
    d = Number(s.slice(6, 8));
  } else if (/^\d{7}$/.test(s)) {
    y = Number(s.slice(0, 3)) + 1911;
    m = Number(s.slice(3, 5));
    d = Number(s.slice(5, 7));
  } else {
    return s;
  }
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return s;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) return s;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function getBenchSym() {
  return (state.data && state.data.benchmarkSymbol) || '0050';
}

let toastTimer = null;
function showToast(msg, duration = 3500) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
}

// --- Per-Browser Workspace Isolation (Share with Friends Without Leaking Owner Data) ---
const workspaceState = (() => {
  const params = new URLSearchParams(window.location.search);
  const urlOwner = (params.get('owner') || '').trim();
  const forceGuest = params.get('share') === '1' || params.get('guest') === '1';

  if (urlOwner && !forceGuest) {
    try {
      localStorage.setItem('sv50_owner_token', urlOwner);
      params.delete('owner');
      const cleanQs = params.toString();
      window.history.replaceState({}, '', `${window.location.pathname}${cleanQs ? `?${cleanQs}` : ''}${window.location.hash}`);
    } catch {
      // ignore storage/history restrictions
    }
  }

  let wsId = '';
  try {
    wsId = localStorage.getItem('sv50_workspace_id') || '';
    if (!/^ws_[a-zA-Z0-9_-]{8,40}$/.test(wsId)) {
      const bytes = new Uint8Array(12);
      if (window.crypto && window.crypto.getRandomValues) {
        window.crypto.getRandomValues(bytes);
      } else {
        for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
      }
      wsId = 'ws_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem('sv50_workspace_id', wsId);
    }
  } catch {
    wsId = 'ws_' + Math.random().toString(16).slice(2, 18);
  }

  let ownerToken = '';
  try {
    ownerToken = localStorage.getItem('sv50_owner_token') || '';
  } catch {
    ownerToken = urlOwner;
  }

  return { wsId, ownerToken, forceGuest };
})();

function getWorkspaceHeaders() {
  const h = { 'X-Workspace-Id': workspaceState.wsId };
  if (workspaceState.forceGuest) {
    h['X-Force-Guest'] = '1';
  } else if (workspaceState.ownerToken) {
    h['X-Owner-Token'] = workspaceState.ownerToken;
  }
  return h;
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...getWorkspaceHeaders(), ...(options.headers || {}) }
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `請求失敗 (${res.status})`);
  return json;
}

// --- CountUp.js Smooth Financial Number Animation ---
const prefersReducedMotion = () =>
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const lastAnimatedValues = {};
function animateMoneyEl(el, value, showSign = true) {
  if (!el) return;
  const num = Math.round(Number(value || 0));
  const id = el.id;
  const prev = lastAnimatedValues[id] ?? 0;
  lastAnimatedValues[id] = num;

  if (!prefersReducedMotion() && window.countUp && window.countUp.CountUp && prev !== num) {
    const abs = Math.abs(num);
    const prefix = num > 0 ? (showSign ? '+NT$' : 'NT$') : num < 0 ? '\u2212NT$' : 'NT$';
    try {
      const cu = new window.countUp.CountUp(el, abs, {
        startVal: Math.abs(prev),
        duration: 0.65,
        prefix,
        separator: ',',
        useEasing: true
      });
      if (!cu.error) {
        cu.start();
        return;
      }
    } catch {
      // fallback below
    }
  }
  el.textContent = fmtMoney(num, showSign);
}

function animatePctEl(el, value, showSign = true) {
  if (!el) return;
  const num = Number(value || 0);
  const id = el.id;
  const prev = lastAnimatedValues[id] ?? 0;
  lastAnimatedValues[id] = num;

  if (!prefersReducedMotion() && window.countUp && window.countUp.CountUp && prev !== num) {
    const abs = Math.abs(num);
    const prefix = num > 0 ? (showSign ? '+' : '') : num < 0 ? '\u2212' : '';
    try {
      const cu = new window.countUp.CountUp(el, abs, {
        startVal: Math.abs(prev),
        duration: 0.65,
        decimalPlaces: 2,
        prefix,
        suffix: '%',
        useEasing: true
      });
      if (!cu.error) {
        cu.start();
        return;
      }
    } catch {
      // fallback below
    }
  }
  el.textContent = fmtPct(num, showSign);
}

// --- AutoAnimate Attachment ---
function initAutoAnimate() {
  if (typeof window.autoAnimate !== 'function' || prefersReducedMotion()) return;
  const targets = [
    'openPositionsBody',
    'closedTradesBody',
    'ledgerBody',
    'tagBreakdownBody',
    'periodBreakdownBody',
    'leaderboardBody',
    'warningsBanner'
  ];
  for (const id of targets) {
    const el = document.getElementById(id);
    if (el && !el.dataset.aaBound) {
      window.autoAnimate(el, { duration: 220, easing: 'ease-out' });
      el.dataset.aaBound = '1';
    }
  }
}

// --- Sliding Tab Indicator ---
function updateTabIndicator() {
  const indicator = document.getElementById('tabIndicator');
  const activeTab = document.querySelector('#mainTabs .tab.active');
  if (!indicator || !activeTab) return;
  indicator.style.width = `${activeTab.offsetWidth}px`;
  indicator.style.transform = `translateX(${activeTab.offsetLeft}px)`;
}

// --- Theme & Privacy (Single Focused Dark Graphite Theme) ---
function applyColorScheme(scheme) {
  document.body.classList.toggle('scheme-us', scheme === 'us');
  document.body.classList.toggle('scheme-tw', scheme !== 'us');
}

function togglePrivacyMode() {
  state.privacyMode = !state.privacyMode;
  document.body.classList.toggle('privacy-mode', state.privacyMode);
  const icon = document.getElementById('privacyIcon');
  if (icon) {
    icon.setAttribute('data-lucide', state.privacyMode ? 'eye-off' : 'eye');
    refreshIcons();
  }
  showToast(state.privacyMode ? '已開啟隱私模式（金額已模糊，移上滑鼠可暫看）' : '已關閉隱私模式');
}

// --- Load Full Stock Directory (3,199+ TWSE/TPEx Stocks & ETFs) with Instant Built-in Fallback ---
const BUILTIN_FALLBACK_STOCKS = [
  { symbol: '0050', name: '元大台灣50', market: 'twse' },
  { symbol: '006208', name: '富邦台50', market: 'twse' },
  { symbol: '0056', name: '元大高股息', market: 'twse' },
  { symbol: '00878', name: '國泰永續高股息', market: 'twse' },
  { symbol: '00919', name: '群益台灣精選高息', market: 'twse' },
  { symbol: '00929', name: '復華台灣科技優息', market: 'twse' },
  { symbol: '00713', name: '元大台灣高息低波', market: 'twse' },
  { symbol: '00915', name: '凱基優選高股息30', market: 'twse' },
  { symbol: '00918', name: '大華優利高填息30', market: 'twse' },
  { symbol: '00940', name: '元大台灣價值高息', market: 'twse' },
  { symbol: '00922', name: '國泰台灣領袖50', market: 'twse' },
  { symbol: '00923', name: '群益台ESG低碳50', market: 'twse' },
  { symbol: '0052', name: '富邦科技', market: 'twse' },
  { symbol: '00881', name: '國泰台灣5G+', market: 'twse' },
  { symbol: '00891', name: '中信關鍵半導體', market: 'twse' },
  { symbol: '00757', name: '統一FANG+', market: 'twse' },
  { symbol: '00662', name: '富邦NASDAQ', market: 'twse' },
  { symbol: '00646', name: '元大S&P500', market: 'twse' },
  { symbol: '00980A', name: '主動野村臺灣優選', market: 'twse' },
  { symbol: '00981A', name: '主動統一台股增長', market: 'twse' },
  { symbol: '00982A', name: '主動群益台灣強棒', market: 'twse' },
  { symbol: '2330', name: '台積電', market: 'twse' },
  { symbol: '2317', name: '鴻海', market: 'twse' },
  { symbol: '2454', name: '聯發科', market: 'twse' },
  { symbol: '2382', name: '廣達', market: 'twse' },
  { symbol: '2308', name: '台達電', market: 'twse' },
  { symbol: '2303', name: '聯電', market: 'twse' },
  { symbol: '2881', name: '富邦金', market: 'twse' },
  { symbol: '2882', name: '國泰金', market: 'twse' },
  { symbol: '2884', name: '玉山金', market: 'twse' },
  { symbol: '2891', name: '中信金', market: 'twse' },
  { symbol: '2603', name: '長榮', market: 'twse' },
  { symbol: '3231', name: '緯創', market: 'twse' },
  { symbol: '6669', name: '緯穎', market: 'twse' },
  { symbol: '6770', name: '力積電', market: 'twse' }
];
state.stockDirectory = [...BUILTIN_FALLBACK_STOCKS];
state.popularStocks = Object.fromEntries(BUILTIN_FALLBACK_STOCKS.map((s) => [s.symbol, s.name]));

let dirLoadPromise = null;
async function loadStockDirectory(force = false) {
  if (!force && state.stockDirectory.length >= 500) return state.stockDirectory;
  if (dirLoadPromise) return dirLoadPromise;
  dirLoadPromise = (async () => {
    try {
      const res = await api('/api/stocks/directory');
      if (res && Array.isArray(res.stocks) && res.stocks.length > 0) {
        state.stockDirectory = res.stocks;
        const map = { ...state.popularStocks };
        for (const s of res.stocks) {
          if (s.symbol && s.name) map[s.symbol] = s.name;
        }
        state.popularStocks = map;
      }
    } catch {
      // keep fallback directory
    } finally {
      dirLoadPromise = null;
    }
    return state.stockDirectory;
  })();
  return dirLoadPromise;
}

function isSubsequence(needle, haystack) {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) ni++;
  }
  return ni === needle.length;
}

function searchStocks(query, limit = 16) {
  const q = String(query || '').trim().toUpperCase().replace(/\s+/g, '');
  const dir = state.stockDirectory && state.stockDirectory.length > 0 ? state.stockDirectory : BUILTIN_FALLBACK_STOCKS;
  if (!q) {
    const defaults = ['2330', '0050', '0056', '00878', '00919', '00929', '2317', '2454', '2382', '2881', '2603', '006208'];
    const found = defaults.map((sym) => dir.find((x) => x.symbol === sym)).filter(Boolean);
    return found.length > 0 ? found : dir.slice(0, limit);
  }

  const exact = [];
  const prefix = [];
  const contains = [];
  const fuzzy = [];
  for (let i = 0; i < dir.length; i++) {
    const item = dir[i];
    if (!item || !item.symbol) continue;
    const sym = String(item.symbol).toUpperCase();
    const nameUp = String(item.name || '').toUpperCase();
    if (sym === q || nameUp === q) {
      exact.push(item);
    } else if (sym.startsWith(q) || nameUp.startsWith(q)) {
      prefix.push(item);
    } else if (sym.includes(q) || nameUp.includes(q)) {
      contains.push(item);
    } else if (q.length >= 2 && (isSubsequence(q, nameUp) || isSubsequence(q, sym))) {
      fuzzy.push(item);
    }
  }
  return [...exact, ...prefix, ...contains, ...fuzzy].slice(0, limit);
}

function attachStockCombobox(inputEl, dropdownEl, onSelect) {
  if (!inputEl || !dropdownEl) return;
  let activeIdx = -1;
  let currentMatches = [];

  const marketLabel = (m) => (m === 'twse' ? '上市' : m === 'tpex' ? '上櫃' : m === 'us' ? '美股' : m === 'emerging' ? '興櫃' : '台股');

  const renderDropdown = () => {
    // Auto-retry loading full 3,199+ stock directory if still on small fallback list
    if (state.stockDirectory.length < 500) {
      loadStockDirectory().then(() => {
        if (!dropdownEl.classList.contains('hidden')) renderDropdown();
      });
    }
    const q = inputEl.value;
    currentMatches = searchStocks(q, 16);
    activeIdx = -1;

    if (currentMatches.length === 0) {
      dropdownEl.innerHTML = `<div class="stock-dropdown-header">找不到符合「${escapeHtml(q)}」的標的（仍可手動輸入代號）</div>`;
      dropdownEl.classList.remove('hidden');
      return;
    }

    const totalCount = state.stockDirectory.length.toLocaleString('zh-TW');
    const headerText = q.trim()
      ? `符合結果（共內建 ${totalCount} 檔上市櫃個股與 ETF）`
      : `熱門標的（已內建全市場 ${totalCount} 檔，輸入代號或中文名搜尋）`;

    dropdownEl.innerHTML =
      `<div class="stock-dropdown-header">${headerText}</div>` +
      currentMatches
        .map(
          (item, idx) => `
          <div class="stock-opt" data-idx="${idx}">
            <div class="stock-opt-left">
              <span class="stock-opt-sym">${escapeHtml(item.symbol)}</span>
              <span class="stock-opt-name">${escapeHtml(item.name)}</span>
            </div>
            <span class="market-tag">${marketLabel(item.market)}</span>
          </div>
        `
        )
        .join('');
    dropdownEl.classList.remove('hidden');
  };

  const selectItem = (item) => {
    if (!item) return;
    inputEl.value = item.symbol;
    dropdownEl.classList.add('hidden');
    if (typeof onSelect === 'function') onSelect(item);
  };

  inputEl.addEventListener('focus', renderDropdown);
  inputEl.addEventListener('input', renderDropdown);

  inputEl.addEventListener('keydown', (e) => {
    if (dropdownEl.classList.contains('hidden')) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIdx = Math.min(currentMatches.length - 1, activeIdx + 1);
      dropdownEl.querySelectorAll('.stock-opt').forEach((el, i) => el.classList.toggle('active', i === activeIdx));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIdx = Math.max(0, activeIdx - 1);
      dropdownEl.querySelectorAll('.stock-opt').forEach((el, i) => el.classList.toggle('active', i === activeIdx));
    } else if (e.key === 'Enter' && activeIdx >= 0 && currentMatches[activeIdx]) {
      e.preventDefault();
      selectItem(currentMatches[activeIdx]);
    } else if (e.key === 'Escape') {
      dropdownEl.classList.add('hidden');
    }
  });

  dropdownEl.addEventListener('mousedown', (e) => {
    const opt = e.target.closest('.stock-opt');
    if (!opt) return;
    e.preventDefault();
    const idx = Number(opt.dataset.idx);
    selectItem(currentMatches[idx]);
  });

  document.addEventListener('click', (e) => {
    if (!inputEl.contains(e.target) && !dropdownEl.contains(e.target)) {
      dropdownEl.classList.add('hidden');
    }
  });
}

// --- Live Market Ticker Strip (Bloomberg / 鉅亨網 Style) ---
async function loadMarketTicker(force = false) {
  const track = document.getElementById('marketTickerTrack');
  if (!track) return;
  try {
    const res = await api(`/api/market/ticker${force ? '?force=1' : ''}`);
    const items = (res && res.items) || [];
    if (items.length === 0) {
      track.innerHTML = '<span class="ticker-brand">LIVE MARKET</span><span class="muted-text">離線模式（點擊「更新行情」重試）</span>';
      return;
    }
    track.innerHTML =
      '<span class="ticker-brand">LIVE MARKET</span>' +
      items
        .map((it) => {
          const symLabel = it.symbol === '^TWII' ? '加權指數' : it.symbol;
          const nameLabel = it.symbol === '^TWII' ? '' : it.name;
          const cls = valClass(it.change);
          const arrow = it.change > 0 ? '▲' : it.change < 0 ? '▼' : '–';
          const pctStr = `${it.changePct > 0 ? '+' : ''}${it.changePct.toFixed(2)}%`;
          return `
            <span class="ticker-item">
              <span class="ticker-sym">${escapeHtml(symLabel)}</span>
              ${nameLabel ? `<span class="ticker-name">${escapeHtml(nameLabel)}</span>` : ''}
              <span class="ticker-price">${fmtNum(it.price)}</span>
              <span class="ticker-chg ${cls}">${arrow} ${pctStr}</span>
            </span>
          `;
        })
        .join('');
  } catch {
    track.innerHTML = '<span class="ticker-brand">LIVE MARKET</span><span class="muted-text">目前無法連線取得即時報價</span>';
  }
}

// --- Hands-Free Automatic Dividend Detection ---
async function autoSyncDividendsIfNeeded() {
  if (state.autoDivSyncedThisSession || !state.data || state.data.transactions.length === 0) return;
  const lastSync = state.data.settings && state.data.settings.last_dividend_sync;
  const hoursSince = lastSync ? (Date.now() - new Date(lastSync).getTime()) / 3600000 : 999;
  state.autoDivSyncedThisSession = true;
  if (hoursSince < 6) return;

  try {
    const res = await api('/api/dividends/sync', { method: 'POST' });
    if (res && res.addedCount > 0) {
      showToast(`系統已自動偵測並補齊 ${res.addedCount} 筆持有期間歷史配息！`, 4500);
      await loadPortfolio(true);
    }
  } catch {
    // silent background check
  }
}

// --- Popular Taiwan ETFs vs 0050 Arena ---
function fmtVolumeLots(lots) {
  const n = Number(lots || 0);
  if (n <= 0) return '';
  if (n >= 10000) return `月量 ${(n / 10000).toFixed(1)} 萬張`;
  return `月量 ${n.toLocaleString('zh-TW')} 張`;
}

async function loadEtfArena(range = state.etfArenaRange, mode = state.etfArenaMode, force = false) {
  state.etfArenaRange = range;
  state.etfArenaMode = mode;
  document.querySelectorAll('#etfArenaModeToggle .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.arenaMode === mode);
  });

  const tbody = document.getElementById('etfArenaBody');
  if (tbody) {
    const skelRow = `
      <tr>
        <td><span class="skeleton-bar" style="width:110px;"></span></td>
        <td><span class="skeleton-bar" style="width:54px;"></span></td>
        <td class="num"><span class="skeleton-bar" style="width:72px;"></span></td>
        <td class="num"><span class="skeleton-bar" style="width:58px;"></span></td>
        <td><span class="skeleton-bar" style="width:100%; height:14px;"></span></td>
        <td class="center"><span class="skeleton-bar" style="width:84px;"></span></td>
      </tr>
    `;
    tbody.innerHTML = skelRow.repeat(6);
  }
  try {
    const data = await api(
      `/api/etf-arena?range=${encodeURIComponent(range)}&mode=${encodeURIComponent(mode)}${force ? '&force=1' : ''}`
    );
    state.etfArenaData = data;
    renderEtfArena();
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">載入失敗：${escapeHtml(err.message)}</td></tr>`;
    }
  }
}

function renderEtfArena() {
  const data = state.etfArenaData;
  if (!data) return;

  const bench = data.benchmark;
  const modeLabel =
    data.mode === 'top20'
      ? '本月成交量前 20 名'
      : data.mode === 'custom'
        ? `我的自選清單 (${data.items.length} 檔)`
        : `全部熱門清單 (${data.items.length} 檔)`;
  document.getElementById('etfArenaPeriodDesc').textContent =
    `${modeLabel} ｜ 真實統計區間：${data.startDate} → ${data.endDate}（已含期間現金配息，依超額報酬排序）`;

  const bEl = document.getElementById('arenaBenchRet');
  bEl.textContent = fmtPct(bench.totalReturnPct);
  bEl.className = `mini-stat-val ${valClass(bench.totalReturnPct)}`;
  document.getElementById('arenaBenchSub').textContent =
    `價差 ${fmtPct(bench.priceReturnPct)} ＋ 配息貢獻 +${bench.divReturnPct.toFixed(2)}%（$${bench.startPrice} → $${bench.endPrice}）`;

  document.getElementById('arenaWinCount').textContent = `${data.winCount} 檔`;
  document.getElementById('arenaLoseCount').textContent = `${data.loseCount} 檔`;

  const outcome = document.getElementById('etfArenaOutcomeFilter').value;
  const searchQ = (document.getElementById('etfArenaSearch').value || '').trim().toUpperCase();
  const list = (data.items || []).filter((it) => {
    if (state.etfArenaCat !== 'all' && it.category !== state.etfArenaCat) return false;
    if (outcome === 'win' && !it.beat0050) return false;
    if (outcome === 'lose' && it.beat0050) return false;
    if (searchQ && !`${it.symbol} ${it.name}`.toUpperCase().includes(searchQ)) return false;
    return true;
  });

  const tbody = document.getElementById('etfArenaBody');
  if (list.length === 0) {
    tbody.innerHTML =
      data.mode === 'custom' && (!data.customList || data.customList.length === 0)
        ? '<tr><td colspan="6" class="empty-cell">您尚未勾選自選 ETF，請點擊右上方「勾選 ETF」挑選想比較的標的！</td></tr>'
        : '<tr><td colspan="6" class="empty-cell">此篩選條件下沒有符合的 ETF</td></tr>';
    return;
  }

  const maxAbsAlpha = Math.max(10, ...list.map((x) => Math.abs(x.alphaPct)));

  tbody.innerHTML = list
    .map((it, idx) => {
      const pctWidth = Math.min(48, Math.max(3, (Math.abs(it.alphaPct) / maxAbsAlpha) * 48));
      const badgeCls = it.beat0050 ? 'badge-win' : 'badge-lose';
      const badgeTxt = it.beat0050 ? '▲ 贏過 0050' : '▼ 輸給 0050';
      const volText = fmtVolumeLots(it.monthlyVolumeLots);
      const partialNote = it.partialPeriod ? ` · 上市 ${it.startDate}` : '';
      return `
        <tr>
          <td>
            <div class="stock-cell">
              <span class="stock-sym">#${idx + 1} ${escapeHtml(it.symbol)}</span>
              <span class="stock-name">${escapeHtml(it.name)}</span>
              ${volText ? `<span class="sub-val">${volText}${partialNote}</span>` : ''}
            </div>
          </td>
          <td><span class="tag-pill">${escapeHtml(it.category)}</span></td>
          <td class="num ${valClass(it.totalReturnPct)}">
            <strong>${fmtPct(it.totalReturnPct)}</strong>
            <span class="sub-val">價差 ${fmtPct(it.priceReturnPct)} ＋ 配息 +${it.divReturnPct.toFixed(1)}%</span>
          </td>
          <td class="num ${valClass(it.alphaPct)}">
            <strong>${fmtPct(it.alphaPct)}</strong>
          </td>
          <td>
            <div class="diverge-track" title="中線為 0050 基準（0%）">
              <div class="diverge-mid"></div>
              <div class="diverge-bar ${it.beat0050 ? 'win' : 'lose'}" style="width:${pctWidth.toFixed(1)}%"></div>
            </div>
          </td>
          <td class="center">
            <div class="action-group">
              <span class="badge ${badgeCls}">${badgeTxt}</span>
              <button type="button" class="btn btn-secondary btn-xs" data-action="jump-backtest" data-symbol="${escapeHtml(it.symbol)}" data-start="${escapeHtml(data.startDate)}">回測</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderEtfPickerModal() {
  const catalog = (state.etfArenaData && state.etfArenaData.catalog) || [];
  const container = document.getElementById('etfPickerGroups');
  const groups = new Map();
  for (const item of catalog) {
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category).push(item);
  }
  // Include any user-added custom symbols not in default catalog
  const catSyms = new Set(catalog.map((x) => x.symbol));
  const extraSyms = [...state.etfPickerSelected].filter((s) => !catSyms.has(s));
  if (extraSyms.length > 0) {
    groups.set(
      '手動新增標的',
      extraSyms.map((s) => ({ symbol: s, name: state.popularStocks[s] || s, category: '手動新增標的' }))
    );
  }

  container.innerHTML = [...groups.entries()]
    .map(
      ([cat, list]) => `
      <div>
        <div class="etf-picker-group-title">
          <span>${escapeHtml(cat)}（${list.length} 檔）</span>
          <button type="button" class="chip" data-pick-cat-all="${escapeHtml(cat)}">全選此類</button>
        </div>
        <div class="etf-picker-grid">
          ${list
            .map(
              (it) => `
              <label class="etf-check-card">
                <input type="checkbox" value="${escapeHtml(it.symbol)}" ${state.etfPickerSelected.has(it.symbol) ? 'checked' : ''} />
                <span class="etf-check-sym">${escapeHtml(it.symbol)}</span>
                <span class="etf-check-name">${escapeHtml(it.name)}</span>
              </label>
            `
            )
            .join('')}
        </div>
      </div>
    `
    )
    .join('');

  document.getElementById('etfPickerCountText').textContent = `已勾選 ${state.etfPickerSelected.size} 檔`;
}

// --- Cloud Persistence Backup (Protects Render Free Tier Guest Data Across Container Restarts) ---
const CLOUD_BACKUP_KEY = `sv50_cloud_backup_${workspaceState.wsId}`;
let cloudRestoreAttempted = false;

function saveBrowserBackupSnapshot(data) {
  if (!data || data.workspaceMode !== 'guest' || data.hasDemoData) return;
  try {
    const realTxs = (data.transactions || []).filter((t) => !String(t.source_key || '').startsWith('DEMO:'));
    if (realTxs.length > 0) {
      localStorage.setItem(
        CLOUD_BACKUP_KEY,
        JSON.stringify({
          savedAt: new Date().toISOString(),
          settings: data.settings || {},
          transactions: [...realTxs].reverse()
        })
      );
    }
  } catch {
    // ignore storage quota errors
  }
}

function clearBrowserBackupSnapshot() {
  try {
    localStorage.removeItem(CLOUD_BACKUP_KEY);
  } catch {
    // ignore
  }
}

// --- Load & Render ---
async function loadPortfolio(alsoLoadCurve = true) {
  try {
    const data = await api('/api/portfolio');

    // If Render free tier restarted and wiped ephemeral SQLite, seamlessly restore from browser localStorage
    if (data.workspaceMode === 'guest' && (!data.transactions || data.transactions.length === 0) && !cloudRestoreAttempted) {
      cloudRestoreAttempted = true;
      try {
        const raw = localStorage.getItem(CLOUD_BACKUP_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.transactions) && parsed.transactions.length > 0) {
            await api('/api/import/json', { method: 'POST', body: JSON.stringify(parsed) });
            const restored = await api('/api/portfolio');
            state.data = restored;
            applyColorScheme(restored.settings && restored.settings.color_scheme);
            renderAll();
            if (alsoLoadCurve) loadEquityCurve();
            showToast(`已自動從本機瀏覽器還原您的 ${parsed.transactions.length} 筆紀錄（雲端重啟不遺失）`, 4500);
            return;
          }
        }
      } catch {
        // ignore restore error
      }
    }

    state.data = data;
    saveBrowserBackupSnapshot(data);
    applyColorScheme(data.settings && data.settings.color_scheme);
    renderAll();
    if (alsoLoadCurve) loadEquityCurve();
    autoSyncDividendsIfNeeded();
  } catch (err) {
    showToast(`載入資料失敗：${err.message}`, 5000);
  }
}

async function loadEquityCurve() {
  if (!state.data || state.data.transactions.length === 0) {
    state.equityCurve = { points: [], stockMaxDrawdownPct: 0, benchmarkMaxDrawdownPct: 0 };
    renderCharts(state.data);
    return;
  }
  try {
    state.equityCurve = await api('/api/equity-curve');
    renderCharts(state.data);
    renderDiagnosis(state.data, state.equityCurve);
  } catch {
    state.equityCurve = null;
    renderCharts(state.data);
    renderDiagnosis(state.data, null);
  }
}

// Stock directory comboboxes replace native datalist

function updateBenchmarkLabels(bench) {
  document.title = `不如買 ${bench}？｜測測看你到底有沒有贏大盤`;
  document.getElementById('appMainTitle').textContent = `不如買 ${bench}？`;
  const mobTitle = document.getElementById('mobileAppTitle');
  if (mobTitle) mobTitle.textContent = `不如買 ${bench}？`;
  const subTitle = document.getElementById('appSubTitle');
  if (subTitle) subTitle.textContent = '你真的有贏大盤嗎？';
  document.getElementById('benchPillLabel').textContent = `${bench} 現價`;
  document.getElementById('kpiAlphaLabel').textContent = `總超額報酬 (個股 − ${bench})`;
  document.getElementById('legendBenchName').textContent = `同期 ${bench}`;
  document.getElementById('openTableTitle').textContent = `目前持倉與 ${bench} 即時比較`;
  document.getElementById('thOpenBench').textContent = `同期 ${bench} 損益`;
  document.getElementById('thOpenAlpha').textContent = `領先 / 落後 ${bench}`;
  document.getElementById('thClosedBench').textContent = `同期 ${bench} 報酬`;
  document.getElementById('thLeadBench').textContent = `同期 ${bench} 總損益`;
  document.getElementById('thLedgerBench').textContent = `當日 ${bench} 價`;
  document.getElementById('lblBenchPrice').innerHTML = `當日 ${escapeHtml(bench)} 價格 <span class="req">*</span>`;
}

function renderAll() {
  const d = state.data;
  if (!d) return;
  const bench = d.benchmarkSymbol || '0050';
  updateBenchmarkLabels(bench);

  const benchText = d.currentBenchmarkPrice > 0 ? `$${fmtNum(d.currentBenchmarkPrice)}` : '未設定';
  document.getElementById('benchPriceValue').textContent = benchText;
  const mobBench = document.getElementById('mobileBenchInline');
  if (mobBench) mobBench.textContent = benchText;

  document.getElementById('demoBanner').classList.toggle('hidden', !d.hasDemoData);
  document.getElementById('btnLoadDemo').classList.toggle('hidden', d.transactions.length > 0);

  // Update hands-free dividend status pill
  const divCount = (d.dividendRecords || []).length;
  const autoDivEl = document.getElementById('autoDivText');
  if (autoDivEl) {
    autoDivEl.textContent = divCount > 0 ? `已自動計入 ${divCount} 筆歷史配息` : '配息自動偵測已啟用';
  }

  const guestBadge = document.getElementById('guestWorkspaceBadge');
  if (guestBadge) {
    guestBadge.classList.toggle('hidden', d.workspaceMode !== 'guest');
  }

  const warnEl = document.getElementById('warningsBanner');
  if (d.warnings && d.warnings.length > 0) {
    warnEl.innerHTML = d.warnings.map((w) => `<div>⚠️ ${escapeHtml(w)}</div>`).join('');
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }

  renderHero(d, bench);
  renderKpis(d, bench);
  renderOpenPositions(d, bench);
  renderAnalytics(d, bench);
  renderClosedTrades(d, bench);
  renderLeaderboard(d, bench);
  renderLedger(d);
  renderCharts(d);

  document.getElementById('closedCountBadge').textContent = d.closedTrades.length;
  document.getElementById('txCountBadge').textContent = d.transactions.length;
  refreshIcons();
}

function renderHero(d, bench) {
  const s = d.summary;
  const hero = document.getElementById('heroVerdict');
  const badge = document.getElementById('heroBadge');
  const title = document.getElementById('heroTitle');
  const desc = document.getElementById('heroDesc');

  hero.classList.remove('state-win', 'state-lose');

  if (d.transactions.length === 0) {
    badge.textContent = '尚未開始對決';
    title.textContent = `開始記錄您的第一筆買入，立即對決 ${bench}`;
    desc.textContent =
      `輸入買入股票與金額後，系統會在同一天用完全相同的資金模擬買入 ${bench}；賣出時同步賣出對應份額。也可以點右側「載入範例體驗」先看看完整效果！`;
    return;
  }

  const win = s.totalAlpha >= 0;
  hero.classList.add(win ? 'state-win' : 'state-lose');
  badge.textContent = win ? `▲ 整體績效領先 ${bench}` : `▼ 整體績效落後 ${bench}`;
  title.innerHTML = win
    ? `您的選股目前贏過 ${escapeHtml(bench)} <span class="val-up money-sensitive">${fmtMoney(s.totalAlpha, true)}</span> <span class="val-up">(${fmtPct(s.totalAlphaPct)})</span>`
    : `您的選股目前落後 ${escapeHtml(bench)} <span class="val-down money-sensitive">${fmtMoney(s.totalAlpha, true)}</span> <span class="val-down">(${fmtPct(s.totalAlphaPct)})</span>`;

  desc.innerHTML =
    `累計投入 <span class="money-sensitive">${fmtMoney(s.totalBuyCashInvested)}</span> ｜ ` +
    `我的個股總損益 <span class="money-sensitive">${fmtMoney(s.totalStockProfit, true)}</span> (${fmtPct(s.totalStockReturnPct)})` +
    ` vs 同期買 ${escapeHtml(bench)} 總損益 <span class="money-sensitive">${fmtMoney(s.totalBenchmarkProfit, true)}</span> (${fmtPct(s.totalBenchmarkReturnPct)})`;
}

function renderKpis(d, bench) {
  const s = d.summary;

  const alphaEl = document.getElementById('kpiTotalAlpha');
  alphaEl.className = `kpi-value money-sensitive ${valClass(s.totalAlpha)}`;
  animateMoneyEl(alphaEl, s.totalAlpha, true);
  document.getElementById('kpiTotalCompare').textContent =
    `個股 ${fmtMoney(s.totalStockProfit, true)} vs ${bench} ${fmtMoney(s.totalBenchmarkProfit, true)}`;

  const xirrEl = document.getElementById('kpiXirr');
  const xirrSub = document.getElementById('kpiXirrSub');
  const buyDates = (d.transactions || []).filter((t) => t.type === 'BUY' && t.date).map((t) => t.date).sort();
  const holdingDays = buyDates.length > 0
    ? Math.max(0, Math.floor((Date.now() - new Date(`${buyDates[0]}T00:00:00Z`).getTime()) / 86400000))
    : 0;
  if (s.stockXirrPct != null && (holdingDays >= 30 || Math.abs(s.stockXirrPct) <= 100)) {
    xirrEl.className = `kpi-value ${valClass(s.stockXirrPct)}`;
    animatePctEl(xirrEl, s.stockXirrPct, true);
    const benchXirrText = s.benchmarkXirrPct != null ? fmtPct(s.benchmarkXirrPct) : '--';
    const diffText = s.xirrAlphaPct != null ? `（年化差 ${fmtPct(s.xirrAlphaPct)}）` : '';
    xirrSub.textContent = `同期 ${bench} 年化：${benchXirrText}${diffText}`;
  } else if (buyDates.length > 0 && holdingDays < 30) {
    xirrEl.className = `kpi-value ${valClass(s.totalStockReturnPct)}`;
    animatePctEl(xirrEl, s.totalStockReturnPct, true);
    xirrSub.textContent = `短期累積報酬（持有 ${holdingDays} 天，滿 30 天後顯示年化以防失真）`;
  } else {
    xirrEl.textContent = '--';
    xirrEl.className = 'kpi-value';
    xirrSub.textContent = '持有滿 30 天以上將自動計算年化';
  }

  const unEl = document.getElementById('kpiUnrealizedStock');
  unEl.className = `kpi-value money-sensitive ${valClass(s.unrealizedStockProfit)}`;
  animateMoneyEl(unEl, s.unrealizedStockProfit, true);
  document.getElementById('kpiUnrealizedCompare').textContent =
    `同期 ${bench}：${fmtMoney(s.unrealizedBenchmarkProfit, true)}（差額 ${fmtMoney(s.unrealizedAlpha, true)}）`;

  const reEl = document.getElementById('kpiRealizedStock');
  reEl.className = `kpi-value money-sensitive ${valClass(s.realizedStockProfit)}`;
  animateMoneyEl(reEl, s.realizedStockProfit, true);
  document.getElementById('kpiRealizedCompare').textContent =
    `同期 ${bench}：${fmtMoney(s.realizedBenchmarkProfit, true)}（差額 ${fmtMoney(s.realizedAlpha, true)}）`;

  const wrEl = document.getElementById('kpiWinRate');
  if (s.closedTradesCount > 0) {
    wrEl.className = `kpi-value ${s.winRatePct >= 50 ? 'val-up' : 'val-down'}`;
    animatePctEl(wrEl, s.winRatePct, false);
    document.getElementById('kpiWinSub').textContent =
      `已結清 ${s.closedTradesCount} 筆中，有 ${s.winTradesCount} 筆打敗 ${bench}`;
  } else {
    wrEl.textContent = '--';
    wrEl.className = 'kpi-value';
    document.getElementById('kpiWinSub').textContent = '賣出持股結清後將自動計算勝率';
  }
}

function renderOpenPositions(d, bench) {
  const tbody = document.getElementById('openPositionsBody');
  const summaryEl = document.getElementById('openCostSummary');

  if (!d.openPositions || d.openPositions.length === 0) {
    summaryEl.textContent = '';
    tbody.innerHTML =
      '<tr><td colspan="8" class="empty-cell">目前沒有持有中的股票，點擊上方「記錄買入」開始追蹤！</td></tr>';
    return;
  }

  summaryEl.textContent = `目前持倉成本 ${fmtMoney(d.summary.openCostBasis)} ｜ 對應模擬持有 ${bench}：${fmtNum(d.summary.openBenchmarkShares, 3)} 股`;

  tbody.innerHTML = d.openPositions
    .map((p) => {
      const alphaCls = valClass(p.alphaAmount);
      const badgeCls = p.beatBenchmark ? 'badge-win' : 'badge-lose';
      const badgeText = p.beatBenchmark ? `▲ 領先 ${bench}` : `▼ 落後 ${bench}`;
      const tagHtml = p.tag && p.tag !== '未分類' ? `<span class="tag-pill">${escapeHtml(p.tag)}</span>` : '';
      return `
        <tr>
          <td>
            <div class="stock-cell stock-link" data-action="open-kline" data-symbol="${escapeHtml(p.symbol)}" title="點擊查看 TradingView K 線與買賣點">
              <span class="stock-sym">${escapeHtml(p.symbol)}</span>
              <span class="stock-name">${escapeHtml(p.name)}</span>
              ${tagHtml}
            </div>
          </td>
          <td class="num">
            ${fmtNum(p.shares, 4)} 股
            <span class="sub-val">對應 ${escapeHtml(bench)}: ${fmtNum(p.benchmarkShares, 3)} 股</span>
          </td>
          <td class="num">
            $${fmtNum(p.avgBuyPrice)} → <strong>$${fmtNum(p.currentPrice)}</strong>
            <span class="sub-val">${escapeHtml(bench)} 均價 $${fmtNum(p.benchmarkAvgBuyPrice)}</span>
          </td>
          <td class="num">
            <span class="money-sensitive">${fmtMoney(p.costBasis)}</span>
            <span class="sub-val money-sensitive">市值 ${fmtMoney(p.marketValue)}</span>
          </td>
          <td class="num ${valClass(p.stockProfit)}">
            <strong class="money-sensitive">${fmtMoney(p.stockProfit, true)}</strong>
            <span class="sub-val ${valClass(p.stockReturnPct)}">${fmtPct(p.stockReturnPct)}</span>
          </td>
          <td class="num ${valClass(p.benchmarkProfit)}">
            <strong class="money-sensitive">${fmtMoney(p.benchmarkProfit, true)}</strong>
            <span class="sub-val ${valClass(p.benchmarkReturnPct)}">${fmtPct(p.benchmarkReturnPct)}</span>
          </td>
          <td class="num ${alphaCls}">
            <strong class="money-sensitive">${fmtMoney(p.alphaAmount, true)}</strong>
            <span class="sub-val"><span class="badge ${badgeCls}">${escapeHtml(badgeText)} ${fmtPct(p.alphaPct)}</span></span>
          </td>
          <td class="center">
            <div class="action-group">
              <button class="btn btn-secondary btn-xs" data-action="open-kline" data-symbol="${escapeHtml(p.symbol)}">K線</button>
              <button class="btn btn-secondary btn-xs" data-action="buy-more" data-symbol="${escapeHtml(p.symbol)}" data-name="${escapeHtml(p.name)}" data-price="${p.currentPrice}">加碼</button>
              <button class="btn btn-danger-outline btn-xs" data-action="sell-pos" data-symbol="${escapeHtml(p.symbol)}" data-name="${escapeHtml(p.name)}" data-shares="${p.shares}" data-price="${p.currentPrice}">賣出</button>
              <button class="btn btn-secondary btn-xs" data-action="edit-holding" data-symbol="${escapeHtml(p.symbol)}" data-name="${escapeHtml(p.name)}" title="修改買進價格、股數、日期或刪除錯誤紀錄">編輯</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function getHumorousDiagnosis(d, curve) {
  const bench = (d && d.benchmarkSymbol) || '0050';
  if (!d || !d.transactions || d.transactions.length === 0) {
    return {
      headline: `新增交易後自動產生「選股健檢評語」與風險指標`,
      body: `系統將依您的超額報酬、勝率、波動度與夏普值，客觀分析您的選股實力是否真的贏過 ${bench}。`
    };
  }
  const s = d.summary || {};
  const alphaPct = Number(s.totalAlphaPct || 0);
  const winRate = Number(s.winRatePct || 0);
  const closed = Number(s.closedTradesCount || 0);
  const openCnt = Number(s.openPositionsCount || 0);
  const sSharpe = curve && curve.stockSharpe != null ? Number(curve.stockSharpe) : null;
  const bSharpe = curve && curve.benchmarkSharpe != null ? Number(curve.benchmarkSharpe) : null;
  const sVol = curve && curve.stockVolatilityPct != null ? Number(curve.stockVolatilityPct) : null;
  const bVol = curve && curve.benchmarkVolatilityPct != null ? Number(curve.benchmarkVolatilityPct) : null;

  if (alphaPct >= 15) {
    return {
      headline: `台股選股戰神：狠甩 ${bench} +${alphaPct.toFixed(1)}%，建議準備開課！`,
      body: `不只報酬大幅領先大盤${sSharpe != null && bSharpe != null && sSharpe > bSharpe ? '，連風險調整後的夏普值也全面壓制' : ''}，您是真的不需要只買 ${bench} 的天選之人。`
    };
  }
  if (alphaPct >= 3) {
    const highVol = sVol != null && bVol != null && sVol > bVol * 1.4;
    return {
      headline: highVol
        ? `高波動衝浪手：暫時贏過 ${bench} +${alphaPct.toFixed(1)}%，心臟要夠強！`
        : `穩健贏盤派：選股紮實領先 ${bench} +${alphaPct.toFixed(1)}%`,
      body: highVol
        ? `目前績效領先大盤，但年化波動度（${sVol}%）明顯高於 ${bench}（${bVol}%），記得控管單一持股部位風險。`
        : `您的選股眼光與紀律都優於大盤平均${closed > 0 ? `，已結清對決勝率 ${winRate}%` : ''}，請繼續保持！`
    };
  }
  if (alphaPct >= -3) {
    return {
      headline: `大盤雙胞胎：跟 ${bench} 幾乎打平（差 ${fmtPct(alphaPct)}）`,
      body: `花時間研究選股、盯盤的結果跟直接躺平買 ${bench} 差不多，建議評估把時間拿去睡覺或陪伴家人是否更划算！`
    };
  }
  if (alphaPct <= -15) {
    return {
      headline: `誠心建議直接買 ${bench}：已落後大盤 ${fmtPct(alphaPct)}`,
      body: `忙進忙出貢獻了不少手續費與心神，結果還是被 ${bench} 狠狠拉開差距——是時候承認「不如買 ${bench} 就好了」！`
    };
  }
  return {
    headline: `暫時落後 ${bench}（${fmtPct(alphaPct)}），再不逆轉就要加入大盤教囉`,
    body: openCnt <= 2
      ? `目前持股高度集中在 ${openCnt} 檔標的，單一標的表現將決定勝負；若長期無法超車，分批轉進 ${bench} 是最穩妥的選擇。`
      : `目前整體績效小幅落後大盤，建議打開「各股排行」檢視拖累績效的標的並汰弱留強。`
  };
}

function renderDiagnosis(d, curve) {
  const headEl = document.getElementById('diagHeadline');
  const bodyEl = document.getElementById('diagBody');
  if (!headEl || !bodyEl) return;
  const bench = (d && d.benchmarkSymbol) || '0050';
  const diag = getHumorousDiagnosis(d, curve);
  headEl.textContent = diag.headline;
  bodyEl.textContent = diag.body;

  const volEl = document.getElementById('diagVolVal');
  const volSub = document.getElementById('diagVolSub');
  const shEl = document.getElementById('diagSharpeVal');
  const shSub = document.getElementById('diagSharpeSub');
  if (curve && curve.stockVolatilityPct != null) {
    volEl.textContent = `${curve.stockVolatilityPct}%`;
    volSub.textContent = `同期 ${bench}：${curve.benchmarkVolatilityPct != null ? `${curve.benchmarkVolatilityPct}%` : '--'}`;
  } else {
    volEl.textContent = '--';
    volSub.textContent = `累積滿 10 個交易日自動計算`;
  }
  if (curve && curve.stockSharpe != null) {
    shEl.textContent = curve.stockSharpe.toFixed(2);
    shEl.className = curve.stockSharpe >= (curve.benchmarkSharpe || 0) ? 'val-up' : 'val-down';
    shSub.textContent = `同期 ${bench}：${curve.benchmarkSharpe != null ? curve.benchmarkSharpe.toFixed(2) : '--'}`;
  } else {
    shEl.textContent = '--';
    shEl.className = '';
    shSub.textContent = `同期 ${bench}：--`;
  }
}

let forecastLoadedKey = '';
async function loadDividendForecast(force = false) {
  const tbody = document.getElementById('dividendForecastBody');
  const sumEl = document.getElementById('dividendForecastSummary');
  if (!tbody) return;
  const openPos = (state.data && state.data.openPositions) || [];
  if (openPos.length === 0) {
    if (sumEl) sumEl.textContent = '';
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">目前無持有部位，新增買入後將自動推估近期除權息與領息預告</td></tr>';
    forecastLoadedKey = '';
    return;
  }
  const key = openPos.map((p) => `${p.symbol}:${p.shares}`).sort().join(',');
  if (!force && key === forecastLoadedKey) return;
  forecastLoadedKey = key;

  tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">正在查詢目前持股的除權息紀錄與配息頻率...</td></tr>';
  try {
    const res = await api('/api/dividends/forecast');
    const items = (res && res.items) || [];
    if (items.length === 0) {
      if (sumEl) sumEl.textContent = '';
      tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">尚無持股配息資料</td></tr>';
      return;
    }
    if (sumEl) {
      sumEl.textContent = `依目前股數推估年領現金股息：${fmtMoney(res.estimatedAnnualCash || 0)}`;
    }
    tbody.innerHTML = items
      .map((x) => {
        const dateBadge = x.nextExDate
          ? x.isConfirmed
            ? `<span class="badge badge-win">已公告 ${escapeHtml(x.nextExDate)}</span>`
            : `<span class="tag-pill">預估 ${escapeHtml(x.nextExDate.slice(0, 7))}</span>`
          : '<span class="muted-text">尚無紀錄</span>';
        return `
          <tr>
            <td>
              <div class="stock-cell stock-link" data-action="open-kline" data-symbol="${escapeHtml(x.symbol)}">
                <span class="stock-sym">${escapeHtml(x.symbol)}</span>
                <span class="stock-name">${escapeHtml(x.name)}</span>
              </div>
            </td>
            <td><span class="tag-pill">${escapeHtml(x.frequencyLabel)}</span></td>
            <td>
              ${dateBadge}
              ${x.lastExDate ? `<span class="sub-val">上次除息 ${escapeHtml(x.lastExDate)}</span>` : ''}
            </td>
            <td class="num">${x.nextPerShare > 0 ? `$${fmtNum(x.nextPerShare, 3)}` : '-'}</td>
            <td class="num money-sensitive ${x.estNextCash > 0 ? 'val-up' : ''}">
              <strong>${x.estNextCash > 0 ? fmtMoney(x.estNextCash) : '-'}</strong>
              <span class="sub-val">持股 ${fmtNum(x.shares, 2)} 股</span>
            </td>
            <td class="num money-sensitive">
              <strong>${x.estAnnualCash > 0 ? fmtMoney(x.estAnnualCash) : '-'}</strong>
              <span class="sub-val">${x.yieldPct > 0 ? `近1年殖利率約 ${x.yieldPct}%` : '近期無配息'}</span>
            </td>
          </tr>
        `;
      })
      .join('');
  } catch (err) {
    forecastLoadedKey = '';
    tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">載入除息預告失敗：${escapeHtml(err.message)}</td></tr>`;
  }
}

function renderAnalytics(d, bench) {
  renderDiagnosis(d, state.equityCurve);
  if (state.overviewSub === 'analytics') loadDividendForecast();
  const q = d.qualityMetrics || {};

  // Quality Metrics Strip
  const pfEl = document.getElementById('statProfitFactor');
  pfEl.textContent = d.closedTrades.length > 0 ? (q.alphaProfitFactor >= 99 ? '∞' : q.alphaProfitFactor.toFixed(2)) : '--';
  pfEl.className = `mini-stat-val ${q.alphaProfitFactor >= 1 ? 'val-up' : d.closedTrades.length > 0 ? 'val-down' : ''}`;
  document.getElementById('statAvgAlphaPair').innerHTML =
    d.closedTrades.length > 0
      ? `贏時平均 <span class="money-sensitive">${fmtMoney(q.avgWinAlphaAmount, true)}</span> / 輸時 <span class="money-sensitive">${fmtMoney(q.avgLoseAlphaAmount, true)}</span>`
      : '已結清後自動分析超額盈虧比';

  document.getElementById('statAvgDays').textContent = d.closedTrades.length > 0 ? `${q.avgHoldingDays} 天` : '--';
  document.getElementById('statWinLoseDays').textContent =
    d.closedTrades.length > 0
      ? `贏過 ${bench} 平均抱 ${q.avgWinHoldingDays} 天 ｜ 輸給 ${bench} 平均抱 ${q.avgLoseHoldingDays} 天`
      : '比較贏盤與輸盤的抱股天數差異';

  if (q.bestTrade) {
    document.getElementById('statBestTrade').textContent = `${q.bestTrade.symbol} ${q.bestTrade.name}`;
    document.getElementById('statBestTradeSub').textContent =
      `超額 ${fmtMoney(q.bestTrade.alphaAmount, true)} (${fmtPct(q.bestTrade.alphaPct)}) · ${q.bestTrade.sellDate}`;
  } else {
    document.getElementById('statBestTrade').textContent = '--';
    document.getElementById('statBestTradeSub').textContent = '尚無已結清交易';
  }

  if (q.worstTrade) {
    document.getElementById('statWorstTrade').textContent = `${q.worstTrade.symbol} ${q.worstTrade.name}`;
    document.getElementById('statWorstTradeSub').textContent =
      `超額 ${fmtMoney(q.worstTrade.alphaAmount, true)} (${fmtPct(q.worstTrade.alphaPct)}) · ${q.worstTrade.sellDate}`;
  } else {
    document.getElementById('statWorstTrade').textContent = '--';
    document.getElementById('statWorstTradeSub').textContent = '尚無已結清交易';
  }

  // Concentration & Sector Risk Health Check (#10)
  const concEl = document.getElementById('concentrationHint');
  const riskBadge = document.getElementById('riskHealthBadge');
  const sectorPanel = document.getElementById('sectorRiskPanel');
  const openPos = d.openPositions || [];
  const totalMv = openPos.reduce((s, p) => s + Number(p.marketValue || 0), 0);

  const classifySector = (sym, name) => {
    const s = String(sym || '').toUpperCase();
    const n = String(name || '');
    if (/^00(50|6208|850|922|923|692|905|733|51|57)$/.test(s)) return '市值大盤 ETF';
    if (/^00(56|878|919|929|713|915|918|940|939|900|934|936|946|878)$/.test(s) || n.includes('高股息') || n.includes('高息')) return '高股息 ETF';
    if (/^00.*A$/.test(s) || n.includes('主動')) return '主動型 ETF';
    if (/^00.*B$/.test(s) || n.includes('債')) return '債券防禦';
    if (/^(00757|00662|00646|00830|00924|00893|00762|VOO|QQQ|NVDA|AAPL|TSLA|SPY)$/i.test(s) || n.includes('美股') || n.includes('S&P') || n.includes('NASDAQ')) return '美股／海外';
    if (/^(28|58)\d{2}$/.test(s) || /[金銀保證]$/.test(n) || n.includes('金控')) return '金融保險';
    if (/^(23|24|30|32|34|35|36|37|49|52|53|54|61|62|64|65|66|67|80|82)\d{2}$/.test(s) || /^00(52|53|881|891|892|927|935|947|894)$/.test(s) || /半導體|電子|科技|積電|光|晶|電腦|AI/.test(n)) return '科技／半導體';
    return '傳產／其他';
  };

  if (totalMv > 0 && openPos.length > 0) {
    const sortedPos = [...openPos].sort((a, b) => Number(b.marketValue || 0) - Number(a.marketValue || 0));
    const top1Pct = Math.round((Number(sortedPos[0].marketValue || 0) / totalMv) * 1000) / 10;
    const top3Pct = Math.round((sortedPos.slice(0, 3).reduce((s, p) => s + Number(p.marketValue || 0), 0) / totalMv) * 1000) / 10;
    const sectorMap = {};
    for (const p of openPos) {
      const sec = classifySector(p.symbol, p.name);
      sectorMap[sec] = (sectorMap[sec] || 0) + Number(p.marketValue || 0);
    }
    const sectors = Object.entries(sectorMap)
      .map(([name, val]) => ({ name, pct: Math.round((val / totalMv) * 1000) / 10 }))
      .sort((a, b) => b.pct - a.pct);
    const topSector = sectors[0];

    const isHeavy = top1Pct >= 50 || (topSector && topSector.pct >= 75);
    const isMedium = !isHeavy && (top1Pct >= 30 || (topSector && topSector.pct >= 55));
    if (riskBadge) {
      riskBadge.className = `badge ${isHeavy ? 'badge-lose' : isMedium ? 'tag-pill' : 'badge-win'}`;
      riskBadge.textContent = isHeavy ? '高度重壓' : isMedium ? '中度集中' : '分散健康';
    }
    if (concEl) {
      concEl.innerHTML = isHeavy
        ? `集中度提醒：<strong>${escapeHtml(sortedPos[0].symbol)} ${escapeHtml(sortedPos[0].name)}</strong> 佔總市值 <strong>${top1Pct}%</strong>，單一部位偏重`
        : `最大單一持股：${escapeHtml(sortedPos[0].symbol)}（${top1Pct}%）｜ 前 3 大合計 ${top3Pct}%`;
    }
    if (sectorPanel) {
      const tip = isHeavy
        ? `體檢提醒：您目前有 ${topSector.pct}% 資金集中在「${topSector.name}」，單一持股最高達 ${top1Pct}%，遇到產業修正時波動會遠高於 0050。`
        : isMedium
          ? `體檢提醒：「${topSector.name}」佔比 ${topSector.pct}%，屬於中度集中配置，可視風險承受度適度搭配市值型 ETF 平衡波動。`
          : `體檢結果：持股與產業配置相對分散（最大類型「${topSector.name}」佔 ${topSector.pct}%），風險結構健康。`;
      sectorPanel.innerHTML = `
        <div class="sector-risk-summary">
          <span>持倉檔數：<strong>${openPos.length} 檔</strong></span>
          <span>最大單股：<strong>${top1Pct}%</strong></span>
          <span>前 3 大集中度：<strong>${top3Pct}%</strong></span>
        </div>
        <div class="sector-bars">
          ${sectors.map((s) => `
            <div class="sector-bar-row">
              <span class="sector-bar-label">${escapeHtml(s.name)}</span>
              <div class="sector-bar-track"><div class="sector-bar-fill" style="width:${Math.min(100, s.pct)}%"></div></div>
              <span class="sector-bar-pct">${s.pct}%</span>
            </div>`).join('')}
        </div>
        <div class="sector-risk-tip">${escapeHtml(tip)}</div>
      `;
      sectorPanel.classList.remove('hidden');
    }
  } else {
    if (riskBadge) {
      riskBadge.className = 'badge tag-pill';
      riskBadge.textContent = '尚無持倉';
    }
    if (concEl) concEl.textContent = '顯示各持股佔目前總市值比重';
    if (sectorPanel) sectorPanel.classList.add('hidden');
  }

  // Strategy & Mindset Tag Attribution Table (#6)
  const tagBody = document.getElementById('tagBreakdownBody');
  const tagInsight = document.getElementById('tagInsightBanner');
  const tags = d.tagBreakdown || [];
  if (tags.length === 0) {
    if (tagInsight) tagInsight.classList.add('hidden');
    tagBody.innerHTML = '<tr><td colspan="5" class="empty-cell">尚無策略或心態標籤資料（新增或編輯交易時可點選心態標籤）</td></tr>';
  } else {
    if (tagInsight) {
      const labeled = tags.filter((g) => g.tag && g.tag !== '未分類' && g.tag !== '自動配息');
      if (labeled.length >= 1) {
        const sortedByAlpha = [...labeled].sort((a, b) => Number(b.totalAlpha || 0) - Number(a.totalAlpha || 0));
        const best = sortedByAlpha[0];
        const worst = sortedByAlpha[sortedByAlpha.length - 1];
        let msg = `最賺心態／策略：「<strong>${escapeHtml(best.tag)}</strong>」超額 <strong class="${valClass(best.totalAlpha)} money-sensitive">${fmtMoney(best.totalAlpha, true)}</strong>`;
        if (labeled.length >= 2 && worst.tag !== best.tag && Number(worst.totalAlpha) < 0) {
          msg += ` ｜ 最常繳學費：「<strong>${escapeHtml(worst.tag)}</strong>」落後大盤 <strong class="val-down money-sensitive">${fmtMoney(worst.totalAlpha, true)}</strong>（建議復盤戒掉！）`;
        }
        tagInsight.innerHTML = msg;
        tagInsight.classList.remove('hidden');
      } else {
        tagInsight.classList.add('hidden');
      }
    }
    tagBody.innerHTML = tags
      .map((g) => {
        const badgeCls = g.beatBenchmark ? 'badge-win' : 'badge-lose';
        const wrText = g.winRatePct != null ? `${g.winRatePct.toFixed(0)}% (${g.winCount}/${g.tradesCount})` : '持倉中';
        return `
          <tr>
            <td><span class="tag-pill">${escapeHtml(g.tag)}</span></td>
            <td class="num">${wrText}</td>
            <td class="num money-sensitive ${valClass(g.totalStockProfit)}">${fmtMoney(g.totalStockProfit, true)}</td>
            <td class="num money-sensitive ${valClass(g.totalAlpha)}"><strong>${fmtMoney(g.totalAlpha, true)}</strong></td>
            <td class="center"><span class="badge ${badgeCls}">${g.beatBenchmark ? '有效策略' : '不如大盤'}</span></td>
          </tr>
        `;
      })
      .join('');
  }

  // Monthly / Yearly Breakdown Table
  const periodBody = document.getElementById('periodBreakdownBody');
  const rows = state.periodMode === 'yearly' ? (d.yearlyBreakdown || []) : (d.monthlyBreakdown || []);
  if (rows.length === 0) {
    periodBody.innerHTML = '<tr><td colspan="6" class="empty-cell">賣出持股或領取配息後將自動產生月度與年度報表</td></tr>';
  } else {
    periodBody.innerHTML = rows
      .map((r) => {
        const badgeCls = r.beatBenchmark ? 'badge-win' : 'badge-lose';
        return `
          <tr>
            <td><strong>${escapeHtml(r.period)}</strong></td>
            <td class="num">${r.closedCount > 0 ? `${r.closedCount} 筆（勝 ${r.winCount}）` : '僅配息'}</td>
            <td class="num money-sensitive ${valClass(r.stockProfit)}">${fmtMoney(r.stockProfit, true)}</td>
            <td class="num money-sensitive ${valClass(r.benchmarkProfit)}">${fmtMoney(r.benchmarkProfit, true)}</td>
            <td class="num money-sensitive ${valClass(r.alpha)}"><strong>${fmtMoney(r.alpha, true)}</strong></td>
            <td class="center"><span class="badge ${badgeCls}">${r.beatBenchmark ? `贏過 ${bench}` : `落後 ${bench}`}</span></td>
          </tr>
        `;
      })
      .join('');
  }

  // Auto-Detected Dividends Ledger
  const divBody = document.getElementById('dividendLedgerBody');
  const divTotalsEl = document.getElementById('dividendTotalsSummary');
  const divs = d.dividendRecords || [];
  if (divs.length === 0) {
    if (divTotalsEl) divTotalsEl.textContent = '';
    if (divBody) {
      divBody.innerHTML = '<tr><td colspan="5" class="empty-cell">持有期間遇到除息日時，系統會自動從 FinMind 與 Yahoo 偵測並入帳</td></tr>';
    }
  } else {
    const sumStockDiv = divs.reduce((s, x) => s + Number(x.stockDividend || 0), 0);
    const sumBenchDiv = divs.reduce((s, x) => s + Number(x.benchmarkDividend || 0), 0);
    if (divTotalsEl) {
      divTotalsEl.textContent = `累計個股股息 ${fmtMoney(sumStockDiv)} ｜ 同期 ${bench} 股息 ${fmtMoney(sumBenchDiv)}`;
    }
    if (divBody) {
      divBody.innerHTML = divs
        .map(
          (x) => `
          <tr>
            <td>${escapeHtml(x.date)}</td>
            <td><strong>${escapeHtml(x.symbol)}</strong> <span class="muted-text">${escapeHtml(x.name !== x.symbol ? x.name : '')}</span></td>
            <td class="num money-sensitive ${x.stockDividend > 0 ? 'val-up' : ''}">${x.stockDividend > 0 ? fmtMoney(x.stockDividend, true) : '-'}</td>
            <td class="num money-sensitive">${x.benchmarkDividend > 0 ? fmtMoney(x.benchmarkDividend, true) : '-'}</td>
            <td class="muted-text">${escapeHtml(x.note || '')}</td>
          </tr>
        `
        )
        .join('');
    }
  }
}

function renderClosedTrades(d, bench) {
  const tbody = document.getElementById('closedTradesBody');
  const q = (document.getElementById('closedSearchInput').value || '').trim().toUpperCase();
  const filter = document.getElementById('closedFilterSelect').value;

  const list = (d.closedTrades || []).filter((t) => {
    if (filter === 'win' && !t.beatBenchmark) return false;
    if (filter === 'lose' && t.beatBenchmark) return false;
    if (q) {
      const hay = `${t.symbol} ${t.name} ${t.tag} ${t.note}`.toUpperCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">尚無符合條件的已結清交易紀錄</td></tr>';
    return;
  }

  tbody.innerHTML = list
    .map((t) => {
      const badgeCls = t.beatBenchmark ? 'badge-win' : 'badge-lose';
      const badgeText = t.beatBenchmark ? `▲ 贏過 ${bench}` : `▼ 落後 ${bench}`;
      const annStock = t.stockAnnualizedPct != null ? ` ｜ 年化 ${fmtPct(t.stockAnnualizedPct)}` : '';
      const annBench = t.benchAnnualizedPct != null ? ` ｜ 年化 ${fmtPct(t.benchAnnualizedPct)}` : '';
      const tagHtml = t.tag && t.tag !== '未分類' ? `<span class="tag-pill">${escapeHtml(t.tag)}</span>` : '';
      let hindsightHtml = '<span class="muted-text">--</span>';
      if (t.currentPriceAfterSell != null && t.postSellChangePct != null) {
        const hsCls = t.postSellChangePct >= 5 ? 'badge-win' : t.postSellChangePct <= -5 ? 'badge-lose' : 'tag-pill';
        hindsightHtml = `
          <div><span class="badge ${hsCls}">${escapeHtml(t.hindsightLabel)} ${fmtPct(t.postSellChangePct)}</span></div>
          <span class="sub-val">現價 $${fmtNum(t.currentPriceAfterSell)}</span>
        `;
      }
      return `
        <tr>
          <td>
            <div>${escapeHtml(t.buyDate)} → ${escapeHtml(t.sellDate)}</div>
            <span class="sub-val">持有 ${t.holdingDays} 天</span>
          </td>
          <td>
            <div class="stock-cell stock-link" data-action="open-kline" data-symbol="${escapeHtml(t.symbol)}">
              <span class="stock-sym">${escapeHtml(t.symbol)}</span>
              <span class="stock-name">${escapeHtml(t.name)}</span>
              ${tagHtml}
            </div>
          </td>
          <td class="num">
            ${fmtNum(t.shares, 4)} 股
            <span class="sub-val money-sensitive">成本 ${fmtMoney(t.costBasis)}</span>
          </td>
          <td class="num">
            $${fmtNum(t.avgBuyPrice)} → $${fmtNum(t.sellPrice)}
            <span class="sub-val">${escapeHtml(bench)}: $${fmtNum(t.benchmarkAvgBuyPrice)} → $${fmtNum(t.benchmarkSellPrice)}</span>
          </td>
          <td class="num ${valClass(t.stockProfit)}">
            <strong class="money-sensitive">${fmtMoney(t.stockProfit, true)}</strong>
            <span class="sub-val ${valClass(t.stockReturnPct)}">${fmtPct(t.stockReturnPct)}${annStock}</span>
          </td>
          <td class="num ${valClass(t.benchmarkProfit)}">
            <strong class="money-sensitive">${fmtMoney(t.benchmarkProfit, true)}</strong>
            <span class="sub-val ${valClass(t.benchmarkReturnPct)}">${fmtPct(t.benchmarkReturnPct)}${annBench}</span>
          </td>
          <td class="num ${valClass(t.alphaAmount)}">
            <strong class="money-sensitive">${fmtMoney(t.alphaAmount, true)}</strong>
            <span class="sub-val ${valClass(t.alphaPct)}">${fmtPct(t.alphaPct)}</span>
          </td>
          <td class="center">${hindsightHtml}</td>
          <td class="center">
            <div class="action-group">
              <span class="badge ${badgeCls}">${escapeHtml(badgeText)}</span>
              <button class="btn btn-secondary btn-xs" data-action="lot-detail" data-txid="${t.sellTxId}">明細</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderLeaderboard(d, bench) {
  const tbody = document.getElementById('leaderboardBody');
  const list = d.symbolBreakdown || [];
  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">尚無個股統計資料</td></tr>';
    return;
  }

  tbody.innerHTML = list
    .map((s) => {
      const badgeCls = s.beatBenchmark ? 'badge-win' : 'badge-lose';
      const badgeText = s.beatBenchmark ? `打敗 ${bench}` : `不如 ${bench}`;
      return `
        <tr>
          <td>
            <div class="stock-cell stock-link" data-action="open-kline" data-symbol="${escapeHtml(s.symbol)}">
              <span class="stock-sym">${escapeHtml(s.symbol)}</span>
              <span class="stock-name">${escapeHtml(s.name)}</span>
            </div>
          </td>
          <td class="num money-sensitive">${fmtMoney(s.totalInvested)}</td>
          <td class="num">${s.openShares > 0 ? `${fmtNum(s.openShares, 4)} 股` : '<span class="muted-text">已出清</span>'}</td>
          <td class="num">${s.closedCount > 0 ? `${s.winCount} / ${s.closedCount} 筆` : '-'}</td>
          <td class="num ${valClass(s.totalStockProfit)}">
            <strong class="money-sensitive">${fmtMoney(s.totalStockProfit, true)}</strong>
            <span class="sub-val">${fmtPct(s.stockReturnPct)}</span>
          </td>
          <td class="num ${valClass(s.totalBenchmarkProfit)}">
            <strong class="money-sensitive">${fmtMoney(s.totalBenchmarkProfit, true)}</strong>
            <span class="sub-val">${fmtPct(s.benchmarkReturnPct)}</span>
          </td>
          <td class="num ${valClass(s.totalAlpha)}">
            <strong class="money-sensitive">${fmtMoney(s.totalAlpha, true)}</strong>
            <span class="sub-val">${fmtPct(s.alphaPct)}</span>
          </td>
          <td class="center">
            <div class="action-group">
              <button class="btn btn-secondary btn-xs" data-action="open-kline" data-symbol="${escapeHtml(s.symbol)}">K線</button>
              <span class="badge ${badgeCls}">${escapeHtml(badgeText)}</span>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderLedger(d) {
  const tbody = document.getElementById('ledgerBody');
  const q = (document.getElementById('ledgerSearchInput').value || '').trim().toUpperCase();
  const typeFilter = document.getElementById('ledgerTypeFilter').value;

  const list = (d.transactions || []).filter((t) => {
    if (typeFilter !== 'all' && t.type !== typeFilter) return false;
    if (q) {
      const hay = `${t.symbol} ${t.name} ${t.tag || ''} ${t.note} ${t.date}`.toUpperCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">尚無符合條件的交易紀錄</td></tr>';
    return;
  }

  const typeLabels = {
    BUY: '<span class="badge badge-buy">買入</span>',
    SELL: '<span class="badge badge-sell">賣出</span>',
    DIVIDEND: '<span class="badge badge-div">配息</span>'
  };

  tbody.innerHTML = list
    .map((t) => {
      const isDiv = t.type === 'DIVIDEND';
      const tagHtml = t.tag ? `<span class="tag-pill">${escapeHtml(t.tag)}</span> ` : '';
      return `
        <tr>
          <td>${escapeHtml(t.date)}</td>
          <td>${typeLabels[t.type] || t.type}</td>
          <td>
            <div class="stock-cell">
              <span class="stock-sym">${escapeHtml(t.symbol)}</span>
              <span class="stock-name">${escapeHtml(t.name)}</span>
            </div>
          </td>
          <td class="num">${isDiv ? '-' : fmtNum(t.shares, 4)}</td>
          <td class="num money-sensitive">${isDiv ? fmtMoney(t.price) : `$${fmtNum(t.price)}`}</td>
          <td class="num money-sensitive">${isDiv ? '-' : `${fmtMoney(t.fee)} / ${fmtMoney(t.tax)}`}</td>
          <td class="num">${isDiv ? (t.benchmark_dividend > 0 ? fmtMoney(t.benchmark_dividend) : '-') : `$${fmtNum(t.benchmark_price)}`}</td>
          <td>${tagHtml}${escapeHtml(t.note || '')}</td>
          <td class="center">
            <div class="action-group">
              <button class="btn btn-secondary btn-xs" data-action="edit-tx" data-id="${t.id}">編輯</button>
              <button class="btn btn-danger-outline btn-xs" data-action="delete-tx" data-id="${t.id}">刪除</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderCharts(d) {
  if (!window.StockCharts || !d) return;
  const bench = d.benchmarkSymbol || '0050';

  const eqHost = document.getElementById('equityChartContainer');
  const ddPill = document.getElementById('drawdownPill');
  if (eqHost && eqHost.offsetParent !== null) {
    const curvePoints =
      state.equityCurve && state.equityCurve.points && state.equityCurve.points.length > 0
        ? state.equityCurve.points
        : d.timeline;

    if (state.equityCurve && state.equityCurve.points && state.equityCurve.points.length > 1) {
      ddPill.textContent = `最大回撤：個股 -${state.equityCurve.stockMaxDrawdownPct}% vs ${bench} -${state.equityCurve.benchmarkMaxDrawdownPct}%`;
      ddPill.classList.remove('hidden');
    } else {
      ddPill.classList.add('hidden');
    }
    window.StockCharts.renderEquityCurveChart(eqHost, curvePoints, state.curveMode, bench);
  }

  const barCanvas = document.getElementById('alphaBarChart');
  if (barCanvas && barCanvas.offsetParent !== null) {
    window.StockCharts.renderAlphaBarChart(barCanvas, d.symbolBreakdown);
  }

  const donutCanvas = document.getElementById('allocationDonut');
  const donutLegend = document.getElementById('allocationLegend');
  if (donutCanvas && donutCanvas.offsetParent !== null) {
    window.StockCharts.renderAllocationDonut(donutCanvas, donutLegend, d.allocation);
  }

  const divMonthCanvas = document.getElementById('dividendMonthlyChart');
  if (divMonthCanvas && divMonthCanvas.offsetParent !== null && window.StockCharts.renderMonthlyDividendChart) {
    window.StockCharts.renderMonthlyDividendChart(divMonthCanvas, d.dividendRecords);
  }
}

// --- FIFO Lot Detail Modal ---
function openLotDetailModal(sellTxId) {
  const trade = state.data && state.data.closedTrades.find((t) => t.sellTxId === sellTxId);
  if (!trade) return;
  const bench = getBenchSym();
  document.getElementById('lotDetailTitle').textContent = `${trade.symbol} ${trade.name} — FIFO 結算明細 (${trade.sellDate})`;
  const body = document.getElementById('lotDetailBody');
  const lotRows = (trade.lots || [])
    .map(
      (l) => `
      <tr>
        <td>${escapeHtml(l.buyDate)}</td>
        <td class="num">${fmtNum(l.shares, 4)} 股</td>
        <td class="num">$${fmtNum(l.buyPrice)}</td>
        <td class="num money-sensitive">${fmtMoney(l.costBasis)}</td>
        <td class="num">${fmtNum(l.benchmarkShares, 4)} 股 ($${fmtNum(l.benchmarkBuyPrice)})</td>
        <td class="num">${l.holdingDays} 天</td>
      </tr>
    `
    )
    .join('');

  body.innerHTML = `
    <div class="preview-box" style="margin-top:0; margin-bottom:14px;">
      <strong>賣出摘要：</strong>以 $${fmtNum(trade.sellPrice)} 賣出 ${fmtNum(trade.shares, 4)} 股（淨回收 <span class="money-sensitive">${fmtMoney(trade.stockProceeds)}</span>）<br/>
      <strong>同期 ${escapeHtml(bench)}：</strong>以 $${fmtNum(trade.benchmarkSellPrice)} 賣出對應 ${fmtNum(trade.benchmarkShares, 4)} 股（淨回收 <span class="money-sensitive">${fmtMoney(trade.benchmarkProceeds)}</span>）<br/>
      <strong>最終對決：</strong>個股 <strong class="${valClass(trade.stockProfit)} money-sensitive">${fmtMoney(trade.stockProfit, true)} (${fmtPct(trade.stockReturnPct)})</strong>
      vs ${escapeHtml(bench)} <strong class="${valClass(trade.benchmarkProfit)} money-sensitive">${fmtMoney(trade.benchmarkProfit, true)} (${fmtPct(trade.benchmarkReturnPct)})</strong>
      → 超額 <strong class="${valClass(trade.alphaAmount)} money-sensitive">${fmtMoney(trade.alphaAmount, true)} (${fmtPct(trade.alphaPct)})</strong>
    </div>
    <h4 class="section-subtitle">FIFO 對應買入批次</h4>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>買入日</th>
            <th class="num">沖銷股數</th>
            <th class="num">買入價</th>
            <th class="num">成本</th>
            <th class="num">對應 ${escapeHtml(bench)} 份額</th>
            <th class="num">持有天數</th>
          </tr>
        </thead>
        <tbody>${lotRows}</tbody>
      </table>
    </div>
  `;
  document.getElementById('lotDetailModal').classList.remove('hidden');
}

// --- TradingView Individual Stock K-Line Modal ---
async function openStockKlineModal(symbol) {
  const modal = document.getElementById('stockChartModal');
  const titleEl = document.getElementById('stockChartTitle');
  const tooltipEl = document.getElementById('stockChartTooltip');
  const host = document.getElementById('stockKlineHost');

  const knownName = state.popularStocks[symbol] || '';
  titleEl.textContent = `${symbol} ${knownName} — TradingView K 線與買賣點標記`;
  tooltipEl.textContent = '正在透過 yahoo-finance2 載入歷史 K 線資料...';
  modal.classList.remove('hidden');

  try {
    const data = await api(`/api/stock-chart/${encodeURIComponent(symbol)}`);
    titleEl.textContent = `${data.symbol} ${data.name !== data.symbol ? data.name : ''} — TradingView K 線與買賣點標記`;
    window.StockCharts.renderStockKlineChart(host, data.bars, data.markers);
  } catch (err) {
    tooltipEl.textContent = `載入失敗：${err.message}`;
  }
}

// --- Transaction Modal Logic ---
const txModal = document.getElementById('txModal');
const txForm = document.getElementById('txForm');

function getHeldSharesForSymbol(symbol) {
  if (!state.data || !state.data.openPositions) return 0;
  const clean = String(symbol || '').trim().toUpperCase();
  const pos = state.data.openPositions.find((p) => p.symbol === clean);
  return pos ? pos.shares : 0;
}

function updateTxFormMode() {
  const type = document.getElementById('txType').value;
  const isDiv = type === 'DIVIDEND';
  const isSell = type === 'SELL';

  document.getElementById('tradeFieldsGroup').classList.toggle('hidden', isDiv);
  document.getElementById('dividendFieldsGroup').classList.toggle('hidden', !isDiv);
  document.getElementById('lookupBar').classList.toggle('hidden', isDiv);
  document.getElementById('taxFieldWrap').classList.toggle('hidden', !isSell);
  document.getElementById('shareQuickChips').classList.toggle('hidden', isSell);
  document.getElementById('sellQuickChips').classList.toggle('hidden', !isSell);

  if (isSell) {
    const sym = document.getElementById('txSymbol').value;
    const avail = getHeldSharesForSymbol(sym);
    document.getElementById('sellAvailHint').textContent =
      avail > 0 ? `目前持有 ${fmtNum(avail, 4)} 股` : '（此代號目前無庫存）';
  }
  recalcFeesAndPreview(false);
}

function autoCalcFeeTax() {
  if (!state.data || !state.data.settings) return;
  const cfg = state.data.settings;
  const type = document.getElementById('txType').value;
  const shares = Number(document.getElementById('txShares').value || 0);
  const price = Number(document.getElementById('txPrice').value || 0);
  const amount = shares * price;

  if (!cfg.include_fees || amount <= 0) {
    document.getElementById('txFee').value = 0;
    document.getElementById('txTax').value = 0;
    return;
  }
  const fee = Math.floor(Math.max(Number(cfg.min_fee || 0), amount * Number(cfg.fee_rate) * Number(cfg.fee_discount)));
  document.getElementById('txFee').value = fee;
  if (type === 'SELL') {
    const sym = document.getElementById('txSymbol').value.trim().toUpperCase();
    const isEtf = sym.startsWith('00');
    const taxRate = isEtf ? Number(cfg.etf_tax_rate || 0.001) : Number(cfg.stock_tax_rate || 0.003);
    document.getElementById('txTax').value = Math.floor(amount * taxRate);
  } else {
    document.getElementById('txTax').value = 0;
  }
}

function recalcFeesAndPreview(shouldAutoFee = true) {
  if (shouldAutoFee) autoCalcFeeTax();
  const type = document.getElementById('txType').value;
  const preview = document.getElementById('txPreviewBox');
  const bench = getBenchSym();

  if (type === 'DIVIDEND') {
    const cash = Number(document.getElementById('txDivCash').value || 0);
    const benchDiv = Number(document.getElementById('txBenchDiv').value || 0);
    preview.innerHTML = `將計入個股配息 <strong>${fmtMoney(cash)}</strong>，同期 ${escapeHtml(bench)} 配息 <strong>${fmtMoney(benchDiv)}</strong>。`;
    return;
  }

  const shares = Number(document.getElementById('txShares').value || 0);
  const price = Number(document.getElementById('txPrice').value || 0);
  const benchPrice = Number(document.getElementById('txBenchmarkPrice').value || 0);
  const fee = Number(document.getElementById('txFee').value || 0);
  const tax = Number(document.getElementById('txTax').value || 0);
  const includeFees = state.data && state.data.settings ? state.data.settings.include_fees : true;

  if (shares <= 0 || price <= 0 || benchPrice <= 0) {
    preview.textContent = `請填寫股數、個股成交價與當日 ${bench} 價格以預覽模擬對比`;
    return;
  }

  if (type === 'BUY') {
    const totalCost = shares * price + (includeFees ? fee : 0);
    const estBenchShares = totalCost / benchPrice;
    preview.innerHTML =
      `投入總資金 <strong>${fmtMoney(totalCost)}</strong>（含手續費 ${fmtMoney(includeFees ? fee : 0)}）<br/>` +
      `系統將在同日以同等資金模擬買入約 <strong>${fmtNum(estBenchShares, 4)} 股 ${escapeHtml(bench)}</strong>（單價 $${fmtNum(benchPrice)}）`;
  } else {
    const netProceeds = shares * price - (includeFees ? fee + tax : 0);
    const sym = document.getElementById('txSymbol').value.trim().toUpperCase();
    const pos = state.data && state.data.openPositions.find((p) => p.symbol === sym);
    let extra = '';
    if (pos && pos.shares > 0) {
      const ratio = Math.min(1, shares / pos.shares);
      const benchSold = pos.benchmarkShares * ratio;
      extra = `<br/>系統將依先進先出同步賣出對應約 <strong>${fmtNum(benchSold, 4)} 股 ${escapeHtml(bench)}</strong>（賣價 $${fmtNum(benchPrice)}）並結算勝負！`;
    }
    preview.innerHTML =
      `個股預計回收淨額 <strong>${fmtMoney(netProceeds)}</strong>（已扣手續費 ${fmtMoney(fee)} 與稅 ${fmtMoney(tax)}）${extra}`;
  }
}

function openTxModal(mode = 'BUY', preset = {}) {
  document.getElementById('txFormError').classList.add('hidden');
  document.getElementById('lookupStatus').textContent = '查詢後仍可手動修改為您的實際成交價';

  const isEdit = Boolean(preset.id);
  document.getElementById('txId').value = preset.id || '';
  document.getElementById('txType').value = preset.type || mode;
  const initDate = preset.date || todayYMD();
  document.getElementById('txDate').value = initDate;
  const txPicker = document.getElementById('txDatePicker');
  if (txPicker) txPicker.value = initDate;
  document.getElementById('txSymbol').value = preset.symbol || '';
  document.getElementById('txName').value = preset.name || '';
  document.getElementById('txShares').value = preset.shares || '';
  const priceInputEl = document.getElementById('txPrice');
  priceInputEl.value = preset.type === 'DIVIDEND' ? '' : (preset.price || '');
  priceInputEl.dataset.autofilled = '0';
  priceInputEl.classList.remove('input-invalid');
  currentPriceBounds = null;
  const guardHint = document.getElementById('txPriceGuardHint');
  if (guardHint) guardHint.classList.add('hidden');
  document.getElementById('txBenchmarkPrice').value =
    preset.benchmark_price || (state.data && state.data.currentBenchmarkPrice > 0 ? state.data.currentBenchmarkPrice : '');
  document.getElementById('txFee').value = preset.fee ?? 0;
  document.getElementById('txTax').value = preset.tax ?? 0;
  document.getElementById('txDivCash').value = preset.type === 'DIVIDEND' ? (preset.price || '') : '';
  document.getElementById('txBenchDiv').value = preset.benchmark_dividend ?? 0;
  document.getElementById('txTag').value = preset.tag || '';
  document.getElementById('txNote').value = preset.note || '';

  const titles = { BUY: '記錄買入交易', SELL: '記錄賣出交易', DIVIDEND: '記錄現金配息' };
  document.getElementById('txModalTitle').textContent = isEdit ? '編輯交易紀錄' : titles[preset.type || mode];

  updateTxFormMode();
  if (!isEdit && preset.shares && preset.price) recalcFeesAndPreview(true);
  txModal.classList.remove('hidden');
}

function closeAllModals() {
  ['txModal', 'etfPickerModal', 'csvModal', 'lotDetailModal', 'stockChartModal', 'shareCardModal', 'switchBenchModal', 'welcomeModal', 'settingsModal'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  });
}

let autoLookupTimer = null;
let autoLookupSeq = 0;
let currentPriceBounds = null; // { symbol, date, matchedDate, low, high, close }

function getReasonableBounds(stockRes) {
  if (!stockRes || !stockRes.ok || !(Number(stockRes.price) > 0)) return null;
  const close = Number(stockRes.price);
  const rawLow = stockRes.low != null && Number(stockRes.low) > 0 ? Number(stockRes.low) : null;
  const rawHigh = stockRes.high != null && Number(stockRes.high) > 0 ? Number(stockRes.high) : null;
  const displayLow = rawLow != null ? Math.min(rawLow, close) : Math.round(close * 0.9 * 100) / 100;
  const displayHigh = rawHigh != null ? Math.max(rawHigh, close) : Math.round(close * 1.1 * 100) / 100;
  // Allow 1% tolerance around daily low/high for odd-lot / after-hours ticks
  const minAllowed = Math.round(displayLow * 0.99 * 100) / 100;
  const maxAllowed = Math.round(displayHigh * 1.01 * 100) / 100;
  return {
    symbol: stockRes.symbol,
    matchedDate: stockRes.matchedDate || '',
    close,
    displayLow,
    displayHigh,
    minAllowed,
    maxAllowed,
    hasExactRange: rawLow != null && rawHigh != null
  };
}

function validateTxPriceRange() {
  const priceInput = document.getElementById('txPrice');
  const hintEl = document.getElementById('txPriceGuardHint');
  if (!priceInput || !hintEl) return { ok: true };

  const type = document.getElementById('txType').value;
  if (type === 'DIVIDEND') {
    priceInput.classList.remove('input-invalid');
    hintEl.classList.add('hidden');
    return { ok: true };
  }

  const sym = document.getElementById('txSymbol').value.trim().toUpperCase();
  const date = parseFlexibleDate(document.getElementById('txDate').value);
  const val = Number(priceInput.value || 0);

  if (!currentPriceBounds || currentPriceBounds.symbol !== sym || currentPriceBounds.date !== date) {
    priceInput.classList.remove('input-invalid');
    hintEl.classList.add('hidden');
    return { ok: true };
  }

  const b = currentPriceBounds;
  const rangeLabel = `$${fmtNum(b.displayLow)} ～ $${fmtNum(b.displayHigh)}（收盤 $${fmtNum(b.close)}）`;
  if (!(val > 0)) {
    priceInput.classList.remove('input-invalid');
    hintEl.className = 'price-guard-hint ok';
    hintEl.textContent = `${b.matchedDate || date} 合理價位：${rangeLabel}`;
    hintEl.classList.remove('hidden');
    return { ok: true };
  }

  if (val < b.minAllowed || val > b.maxAllowed) {
    const msg = `超出 ${b.matchedDate || date} 當日合理區間 ${rangeLabel}，您輸入 $${fmtNum(val)}，請確認是否打錯價格！`;
    priceInput.classList.add('input-invalid');
    hintEl.className = 'price-guard-hint err';
    hintEl.textContent = msg;
    hintEl.classList.remove('hidden');
    return { ok: false, message: msg };
  }

  priceInput.classList.remove('input-invalid');
  hintEl.className = 'price-guard-hint ok';
  hintEl.textContent = `✓ 符合 ${b.matchedDate || date} 當日合理區間 ${rangeLabel}`;
  hintEl.classList.remove('hidden');
  return { ok: true };
}

function scheduleAutoLookup(silent = true) {
  clearTimeout(autoLookupTimer);
  autoLookupTimer = setTimeout(() => {
    const type = document.getElementById('txType').value;
    if (type === 'DIVIDEND') return;
    const normDate = parseFlexibleDate(document.getElementById('txDate').value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(normDate)) return;
    lookupPricesForForm({ silent, keepManualStockPrice: true });
  }, 260);
}

async function lookupPricesForForm(opts = {}) {
  const { silent = false, keepManualStockPrice = false } = opts && opts.target ? {} : (opts || {});
  const symbol = document.getElementById('txSymbol').value.trim().toUpperCase();
  const rawDate = document.getElementById('txDate').value;
  const date = parseFlexibleDate(rawDate);
  if (date && date !== rawDate) {
    document.getElementById('txDate').value = date;
    const txPicker = document.getElementById('txDatePicker');
    if (txPicker && /^\d{4}-\d{2}-\d{2}$/.test(date)) txPicker.value = date;
  }
  const statusEl = document.getElementById('lookupStatus');
  const btn = document.getElementById('btnLookupPrices');
  const bench = getBenchSym();

  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    if (!silent) statusEl.textContent = '請先輸入正確的交易日期（如 2025-03-15）';
    return;
  }

  const seq = ++autoLookupSeq;
  if (!silent) btn.disabled = true;
  statusEl.textContent = `正在自動查詢 ${date} 收盤價...`;
  try {
    const res = await api(`/api/price/lookup?symbol=${encodeURIComponent(symbol)}&date=${encodeURIComponent(date)}`);
    if (seq !== autoLookupSeq) return;
    const msgs = [];
    const priceInput = document.getElementById('txPrice');
    if (res.stock && res.stock.ok) {
      const bounds = getReasonableBounds(res.stock);
      currentPriceBounds = bounds ? { ...bounds, date } : null;
      const isEmptyOrAuto = !priceInput.value || priceInput.dataset.autofilled === '1';
      if (!keepManualStockPrice || isEmptyOrAuto) {
        priceInput.value = res.stock.price;
        priceInput.dataset.autofilled = '1';
      }
      if (res.stock.name && !document.getElementById('txName').value.trim()) {
        document.getElementById('txName').value = res.stock.name;
      }
      const rangeTxt = bounds && bounds.hasExactRange ? ` [當日 $${bounds.displayLow}～$${bounds.displayHigh}]` : '';
      msgs.push(`${res.stock.symbol} 收盤 $${res.stock.price}${rangeTxt} (${res.stock.matchedDate})`);
    } else if (symbol) {
      currentPriceBounds = null;
      msgs.push(`${symbol} 查無價（請手動填）`);
    }

    if (res.benchmark && res.benchmark.ok) {
      document.getElementById('txBenchmarkPrice').value = res.benchmark.price;
      msgs.push(`${bench} 收盤 $${res.benchmark.price} (${res.benchmark.matchedDate})`);
    } else {
      msgs.push(`${bench} 查無價（請手動填）`);
    }

    statusEl.textContent = msgs.join(' ｜ ');
    validateTxPriceRange();
    recalcFeesAndPreview(true);
  } catch (err) {
    if (seq === autoLookupSeq) statusEl.textContent = `查詢失敗：${err.message}`;
  } finally {
    if (!silent) btn.disabled = false;
  }
}

function openSettingsModal() {
  const cfg = (state.data && state.data.settings) || {};
  const bench = (cfg.benchmark_symbol || '0050').toUpperCase();
  const presets = ['0050', '006208', '0056', '00878', 'VOO', 'QQQ'];
  document.getElementById('setBenchmarkSelect').value = presets.includes(bench) ? bench : 'CUSTOM';
  document.getElementById('setBenchmarkCustom').value = bench;
  document.getElementById('setIncludeFees').checked = Boolean(cfg.include_fees);
  document.getElementById('setFeeDiscount').value = cfg.fee_discount ?? 0.6;
  document.getElementById('setMinFee').value = cfg.min_fee ?? 20;
  document.getElementById('setColorScheme').value = cfg.color_scheme || 'tw';

  const dirCount = (state.data && state.data.directoryCount) || 0;
  document.getElementById('directoryStatusText').textContent =
    dirCount > 0
      ? `目前已快取 FinMind ${dirCount.toLocaleString('zh-TW')} 檔台股名稱於本機資料庫。`
      : '目前內建常見台股，可從 FinMind 同步全市場 1,800+ 檔上市櫃股票名稱。';

  const bkpCount = (state.data && state.data.autoBackupsCount) || 0;
  document.getElementById('backupStatusText').textContent =
    `所有資料已永久儲存在本機 SQLite 資料庫中，目前共有 ${bkpCount} 份自動快照位於 data/backups/。`;

  document.getElementById('settingsModal').classList.remove('hidden');
}

// --- Event Wiring ---
function bindEvents() {
  // Streamlined 3-Tab Switcher + Overview Sub-Drawer (Records / Deep Analytics)
  function setOverviewSubDrawer(mode) {
    state.overviewSub = mode;
    document.querySelectorAll('#overviewSubToggle .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.sub === mode);
    });
    const isOverview = state.activeTab === 'overview';
    const analyticsPanel = document.getElementById('tab-analytics');
    const closedPanel = document.getElementById('tab-closed');
    const ledgerPanel = document.getElementById('tab-ledger');
    if (analyticsPanel) analyticsPanel.classList.toggle('active', isOverview && mode === 'analytics');
    if (closedPanel) closedPanel.classList.toggle('active', isOverview && mode === 'records');
    if (ledgerPanel) ledgerPanel.classList.toggle('active', isOverview && mode === 'records');
    if (isOverview && mode === 'analytics') {
      requestAnimationFrame(() => {
        renderCharts(state.data);
        loadDividendForecast();
      });
    }
  }

  document.querySelectorAll('#overviewSubToggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => setOverviewSubDrawer(btn.dataset.sub));
  });

  function switchTab(tabId) {
    // Map legacy hashes (#analytics, #closed, #ledger) into streamlined overview sub-drawer
    if (tabId === 'analytics') {
      switchTab('overview');
      setOverviewSubDrawer('analytics');
      return;
    }
    if (tabId === 'closed' || tabId === 'ledger') {
      switchTab('overview');
      setOverviewSubDrawer('records');
      return;
    }
    if (!document.getElementById(`tab-${tabId}`)) return;
    document.querySelectorAll('.tab').forEach((b) => {
      const isAct = b.dataset.tab === tabId;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-selected', String(isAct));
    });
    document.querySelectorAll('.mob-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabId);
    });
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    document.getElementById(`tab-${tabId}`).classList.add('active');
    state.activeTab = tabId;
    if (tabId === 'overview') {
      setOverviewSubDrawer(state.overviewSub || 'none');
    }
    try {
      history.replaceState(null, '', `#${tabId}`);
    } catch {
      // ignore
    }
    if (tabId === 'overview') renderCharts(state.data);
    if (tabId === 'etf-arena' && !state.etfArenaData) {
      const savedMode = (state.data && state.data.settings && state.data.settings.etf_arena_mode) || 'top20';
      loadEtfArena(state.etfArenaRange, savedMode);
    }
  }

  document.querySelectorAll('.tab, .mob-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Welcome Onboarding Popup (shows automatically on first visit, or anytime via 介紹 button)
  function openWelcomeModal() {
    const modal = document.getElementById('welcomeModal');
    if (modal) modal.classList.remove('hidden');
  }
  function dismissWelcomeModal() {
    const chk = document.getElementById('welcomeDontShowAgain');
    if (chk && chk.checked) {
      try {
        localStorage.setItem('sv50_welcome_seen', '1');
      } catch {
        // ignore
      }
    }
    const modal = document.getElementById('welcomeModal');
    if (modal) modal.classList.add('hidden');
  }
  const btnOpenWelcome = document.getElementById('btnOpenWelcome');
  if (btnOpenWelcome) btnOpenWelcome.addEventListener('click', openWelcomeModal);
  const mobBtnWelcome = document.getElementById('mobBtnWelcome');
  if (mobBtnWelcome) mobBtnWelcome.addEventListener('click', openWelcomeModal);
  const btnWelcomeStart = document.getElementById('btnWelcomeStart');
  if (btnWelcomeStart) btnWelcomeStart.addEventListener('click', dismissWelcomeModal);
  const btnWelcomeExplore = document.getElementById('btnWelcomeExplore');
  if (btnWelcomeExplore) {
    btnWelcomeExplore.addEventListener('click', () => {
      dismissWelcomeModal();
      switchTab('etf-arena');
    });
  }
  try {
    if (!localStorage.getItem('sv50_welcome_seen')) {
      openWelcomeModal();
    }
  } catch {
    // ignore
  }

  // Mobile Header utility buttons
  const mobPriv = document.getElementById('mobBtnPrivacy');
  if (mobPriv) mobPriv.addEventListener('click', togglePrivacyMode);
  const mobSet = document.getElementById('mobBtnSettings');
  if (mobSet) mobSet.addEventListener('click', openSettingsModal);
  const mobBenchBtn = document.getElementById('mobileBenchInline');
  if (mobBenchBtn) {
    mobBenchBtn.style.cursor = 'pointer';
    mobBenchBtn.title = '點擊立即自動同步最新行情';
    mobBenchBtn.addEventListener('click', () => {
      const btn = document.getElementById('btnRefreshPrices');
      if (btn && !btn.disabled) btn.click();
    });
  }

  // Restore initial tab from URL hash if present
  const initHash = (window.location.hash || '').replace('#', '');
  if (initHash && document.getElementById(`tab-${initHash}`)) {
    requestAnimationFrame(() => switchTab(initHash));
  }

  // ETF Arena Mode, Range, Category, Outcome & Custom Picker
  document.querySelectorAll('#etfArenaModeToggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const newMode = btn.dataset.arenaMode;
      loadEtfArena(state.etfArenaRange, newMode);
      try {
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ etf_arena_mode: newMode }) });
      } catch {
        // ignore
      }
    });
  });

  document.querySelectorAll('#etfArenaRangeToggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#etfArenaRangeToggle .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      loadEtfArena(btn.dataset.arenaRange, state.etfArenaMode);
    });
  });

  document.getElementById('btnOpenEtfPicker').addEventListener('click', async () => {
    if (!state.etfArenaData) await loadEtfArena(state.etfArenaRange, state.etfArenaMode);
    const saved = (state.etfArenaData && state.etfArenaData.customList) || [];
    state.etfPickerSelected = new Set(saved);
    renderEtfPickerModal();
    document.getElementById('etfPickerModal').classList.remove('hidden');
  });
  document.getElementById('etfPickerClose').addEventListener('click', closeAllModals);
  document.getElementById('etfPickerCancelBtn').addEventListener('click', closeAllModals);
  document.getElementById('etfPickerClearBtn').addEventListener('click', () => {
    state.etfPickerSelected.clear();
    renderEtfPickerModal();
  });

  document.getElementById('etfPickerGroups').addEventListener('change', (e) => {
    if (e.target.type !== 'checkbox') return;
    const sym = e.target.value;
    if (e.target.checked) state.etfPickerSelected.add(sym);
    else state.etfPickerSelected.delete(sym);
    document.getElementById('etfPickerCountText').textContent = `已勾選 ${state.etfPickerSelected.size} 檔`;
  });

  document.getElementById('etfPickerGroups').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pick-cat-all]');
    if (!btn) return;
    const cat = btn.dataset.pickCatAll;
    const catalog = (state.etfArenaData && state.etfArenaData.catalog) || [];
    for (const it of catalog) {
      if (it.category === cat) state.etfPickerSelected.add(it.symbol);
    }
    renderEtfPickerModal();
  });

  document.getElementById('btnAddCustomEtfCode').addEventListener('click', () => {
    const input = document.getElementById('etfCustomAddInput');
    const sym = input.value.trim().toUpperCase().replace(/\.TW$/i, '').replace(/\.TWO$/i, '');
    if (!sym) return;
    state.etfPickerSelected.add(sym);
    input.value = '';
    renderEtfPickerModal();
  });

  document.getElementById('etfPickerSaveBtn').addEventListener('click', async () => {
    const customList = [...state.etfPickerSelected];
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          custom_etf_list: customList,
          etf_arena_mode: customList.length > 0 ? 'custom' : 'top20'
        })
      });
      closeAllModals();
      showToast(customList.length > 0 ? `已儲存 ${customList.length} 檔自選 ETF 清單！` : '已切回本月成交量前 20 名');
      loadEtfArena(state.etfArenaRange, customList.length > 0 ? 'custom' : 'top20', true);
    } catch (err) {
      showToast(`儲存失敗：${err.message}`);
    }
  });

  document.querySelectorAll('#etfArenaCatFilter .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#etfArenaCatFilter .chip').forEach((c) => c.classList.remove('active-chip'));
      chip.classList.add('active-chip');
      state.etfArenaCat = chip.dataset.cat;
      renderEtfArena();
    });
  });

  document.getElementById('etfArenaOutcomeFilter').addEventListener('change', renderEtfArena);
  document.getElementById('etfArenaSearch').addEventListener('input', renderEtfArena);

  // Curve Mode Toggle
  document.querySelectorAll('#curveModeToggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#curveModeToggle .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.curveMode = btn.dataset.mode;
      renderCharts(state.data);
    });
  });

  // Monthly / Yearly Toggle
  document.querySelectorAll('#periodModeToggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#periodModeToggle .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.periodMode = btn.dataset.period;
      renderAnalytics(state.data, getBenchSym());
    });
  });

  // Topbar & Hero Controls
  document.getElementById('btnPrivacyToggle').addEventListener('click', togglePrivacyMode);

  document.getElementById('btnAddBuy').addEventListener('click', () => openTxModal('BUY'));
  document.getElementById('btnAddSell').addEventListener('click', () => openTxModal('SELL'));
  document.getElementById('btnSettings').addEventListener('click', openSettingsModal);

  document.getElementById('btnLoadDemo').addEventListener('click', async () => {
    try {
      await api('/api/demo/load', { method: 'POST' });
      showToast('已載入範例投資組合！您可盡情體驗所有圖表與分析功能');
      await loadPortfolio(true);
    } catch (err) {
      showToast(`載入失敗：${err.message}`);
    }
  });

  document.getElementById('btnClearDemo').addEventListener('click', async () => {
    try {
      await api('/api/demo/clear', { method: 'POST' });
      showToast('已清除範例資料，現在可以開始記錄您的真實投資！');
      await loadPortfolio(true);
      api('/api/prices/refresh', { method: 'POST' }).then(() => loadPortfolio(false)).catch(() => {});
    } catch (err) {
      showToast(`清除失敗：${err.message}`);
    }
  });

  async function handleClearAllTransactions() {
    if (!confirm('確定要一鍵清空目前空間的「所有交易紀錄」嗎？\n清空後將恢復成全新空白狀態（此動作無法復原）。')) return;
    try {
      const res = await api('/api/transactions/clear-all', { method: 'POST' });
      clearBrowserBackupSnapshot();
      closeAllModals();
      showToast(`已清空全部 ${res.deleted || 0} 筆紀錄，恢復為全新空白空間！`);
      await loadPortfolio(true);
      api('/api/prices/refresh', { method: 'POST' }).then(() => loadPortfolio(false)).catch(() => {});
    } catch (err) {
      showToast(`清空失敗：${err.message}`);
    }
  }
  const btnClearAllSettings = document.getElementById('btnClearAllData');
  if (btnClearAllSettings) btnClearAllSettings.addEventListener('click', handleClearAllTransactions);
  const btnLedgerClearAll = document.getElementById('btnLedgerClearAll');
  if (btnLedgerClearAll) btnLedgerClearAll.addEventListener('click', handleClearAllTransactions);

  document.getElementById('benchPricePill').addEventListener('click', () => {
    const btn = document.getElementById('btnRefreshPrices');
    if (btn && !btn.disabled) btn.click();
  });

  document.getElementById('btnRefreshPrices').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const mobBtn = document.getElementById('mobBtnRefresh');
    btn.disabled = true;
    btn.classList.add('is-spinning');
    if (mobBtn) mobBtn.classList.add('is-spinning');
    try {
      const [priceRes, divRes] = await Promise.all([
        api('/api/prices/refresh', { method: 'POST' }),
        api('/api/dividends/sync', { method: 'POST' }).catch(() => ({ addedCount: 0 }))
      ]);
      const okCount = (priceRes.results || []).filter((r) => r.ok).length;
      const total = (priceRes.results || []).length;
      await loadPortfolio(true);
      loadMarketTicker(true);
      const divMsg = divRes && divRes.addedCount > 0 ? `，並自動補齊 ${divRes.addedCount} 筆配息` : '';
      showToast(okCount > 0 ? `已更新 ${okCount}/${total} 檔最新行情${divMsg}` : '目前無法連線取得股價，可點擊價格手動更新');
    } catch (err) {
      showToast(`更新失敗：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.classList.remove('is-spinning');
      if (mobBtn) mobBtn.classList.remove('is-spinning');
    }
  });

  // Batch CSV Import Modal (opened from Settings)
  document.getElementById('btnOpenCsvModal').addEventListener('click', () => {
    closeAllModals();
    state.parsedCsvRows = [];
    document.getElementById('csvConfirmBtn').disabled = true;
    document.getElementById('csvPreviewBox').textContent =
      '尚未選擇檔案。欄位格式：date, type (BUY/SELL), symbol, name, shares, price, benchmark_price, tag, note';
    document.getElementById('csvModal').classList.remove('hidden');
  });
  document.getElementById('csvModalClose').addEventListener('click', closeAllModals);
  document.getElementById('csvCancelBtn').addEventListener('click', closeAllModals);

  document.getElementById('csvFileInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file || !window.Papa) return;
    window.Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: (results) => {
        state.parsedCsvRows = results.data || [];
        const box = document.getElementById('csvPreviewBox');
        if (state.parsedCsvRows.length === 0) {
          box.textContent = '檔案內沒有讀取到有效資料列，請確認 CSV 格式。';
          document.getElementById('csvConfirmBtn').disabled = true;
          return;
        }
        const sample = state.parsedCsvRows.slice(0, 3).map((r) => `${r.date} ${r.type || 'BUY'} ${r.symbol} ${r.shares}股 @$${r.price}`).join('<br/>');
        box.innerHTML = `✅ 已解析 <strong>${state.parsedCsvRows.length} 筆</strong>交易紀錄！<br/>預覽前幾筆：<br/>${sample}`;
        document.getElementById('csvConfirmBtn').disabled = false;
      }
    });
    e.target.value = '';
  });

  document.getElementById('csvConfirmBtn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '匯入並補查基準價中...';
    try {
      const res = await api('/api/transactions/batch', {
        method: 'POST',
        body: JSON.stringify({ rows: state.parsedCsvRows })
      });
      closeAllModals();
      await loadPortfolio(true);
      // Automatically fetch latest market/closing price for newly added or edited symbols
      api('/api/prices/refresh', { method: 'POST' })
        .then(() => loadPortfolio(false))
        .catch(() => {});
      showToast(`批次匯入完成：成功 ${res.imported} 筆${res.failed > 0 ? `，略過 ${res.failed} 筆` : ''}`, 4500);
    } catch (err) {
      showToast(`匯入失敗：${err.message}`, 4500);
    } finally {
      btn.disabled = false;
      btn.textContent = '確認批次匯入';
    }
  });

  // Mobile Bottom Bar buttons
  document.getElementById('mobBtnBuy').addEventListener('click', () => openTxModal('BUY'));
  document.getElementById('mobBtnSell').addEventListener('click', () => openTxModal('SELL'));
  document.getElementById('mobBtnRefresh').addEventListener('click', () => {
    document.getElementById('btnRefreshPrices').click();
  });

  // Custom-Range Backtester Mode Toggle (Lump Sum vs Monthly DCA vs Dip-Buying)
  document.querySelectorAll('#btModeToggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#btModeToggle .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.btMode = btn.dataset.btMode;
      const lbl = document.getElementById('btAmountLabel');
      const amtInput = document.getElementById('btAmount');
      const dcaGroup = document.getElementById('btDcaDayGroup');
      const dipGroup = document.getElementById('btDipPctGroup');
      if (state.btMode === 'dca') {
        lbl.textContent = '每月扣款金額 (NT$)';
        if (dcaGroup) dcaGroup.classList.remove('hidden');
        if (dipGroup) dipGroup.classList.add('hidden');
        if (Number(amtInput.value) === 100000) amtInput.value = 10000;
      } else if (state.btMode === 'dip') {
        lbl.textContent = '每月存入備用金 (NT$)';
        if (dcaGroup) dcaGroup.classList.remove('hidden');
        if (dipGroup) dipGroup.classList.remove('hidden');
        if (Number(amtInput.value) === 100000) amtInput.value = 10000;
      } else {
        lbl.textContent = '單筆投入金額 (NT$)';
        if (dcaGroup) dcaGroup.classList.add('hidden');
        if (dipGroup) dipGroup.classList.add('hidden');
        if (Number(amtInput.value) === 10000) amtInput.value = 100000;
      }
    });
  });

  document.querySelectorAll('#btDipPctChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#btDipPctChips .chip').forEach((c) => c.classList.remove('active-chip'));
      chip.classList.add('active-chip');
      const inp = document.getElementById('btDipPct');
      if (inp) inp.value = chip.dataset.dip;
    });
  });

  // Backtest Quick Amount & Monthly DCA Day Chips
  document.querySelectorAll('#btAmountChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.getElementById('btAmount').value = chip.dataset.amt;
    });
  });
  document.querySelectorAll('#btDcaDayChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.getElementById('btDcaDay').value = chip.dataset.day;
      document.querySelectorAll('#btDcaDayChips .chip').forEach((c) => c.classList.remove('active-chip'));
      chip.classList.add('active-chip');
    });
  });
  const btDcaSel = document.getElementById('btDcaDay');
  if (btDcaSel) {
    btDcaSel.addEventListener('change', () => {
      document.querySelectorAll('#btDcaDayChips .chip').forEach((c) => {
        c.classList.toggle('active-chip', c.dataset.day === btDcaSel.value);
      });
    });
  }
  function updateBtSelectedBanner(sym, knownName) {
    const clean = String(sym || '').trim().toUpperCase();
    const symEl = document.getElementById('btSelectedSym');
    const nameEl = document.getElementById('btSelectedName');
    if (symEl) symEl.textContent = clean || '--';
    if (nameEl) nameEl.textContent = knownName || state.popularStocks[clean] || (clean ? '輸入完整代號查詢' : '未選擇標的');
  }

  const btSymInput = document.getElementById('btSymbol');
  if (btSymInput) {
    btSymInput.addEventListener('input', () => {
      updateBtSelectedBanner(btSymInput.value);
    });
  }
  const btSym2Input = document.getElementById('btSymbol2');
  if (btSym2Input) {
    btSym2Input.addEventListener('input', () => {
      const clean = btSym2Input.value.trim().toUpperCase();
      const pill2 = document.getElementById('btSelectedName2');
      if (!pill2) return;
      if (!clean) {
        pill2.classList.add('hidden');
        pill2.textContent = '';
      } else {
        pill2.textContent = state.popularStocks[clean] || clean;
        pill2.classList.remove('hidden');
      }
    });
  }

  // Switch All Open Holdings to 0050 Calculator Modal
  const btnSwitchBench = document.getElementById('btnSwitchBenchCalc');
  if (btnSwitchBench) {
    btnSwitchBench.addEventListener('click', () => {
      const d = state.data;
      if (!d || !d.openPositions || d.openPositions.length === 0) {
        return showToast('目前沒有持有中的股票可試算！');
      }
      const bench = getBenchSym();
      const benchPrice = Number(d.currentBenchmarkPrice || 0);
      if (!(benchPrice > 0)) return showToast(`尚未取得 ${bench} 最新現價，請先點「更新行情」`);
      const s = d.summary || {};
      const cfg = d.settings || {};
      const netLiquidation = Number(s.openStockValue || 0);
      const effFeeRate = Number(cfg.fee_rate || 0.001425) * Number(cfg.fee_discount || 0.6);
      const minFee = Number(cfg.min_fee || 20);
      const buyBenchFee = cfg.include_fees !== false ? Math.floor(Math.max(minFee, netLiquidation * effFeeRate)) : 0;
      const investableCash = Math.max(0, netLiquidation - buyBenchFee);
      const canBuyShares = investableCash / benchPrice;
      const wholeLots = Math.floor(canBuyShares / 1000);
      const remShares = Math.floor(canBuyShares % 1000);
      const origBenchShares = Number(s.openBenchmarkShares || 0);
      const diffShares = canBuyShares - origBenchShares;
      const diffCls = diffShares >= 0 ? 'val-up' : 'val-down';

      document.getElementById('switchBenchTitle').textContent = `現在全部換成 ${bench} 試算`;
      document.getElementById('switchBenchBody').innerHTML = `
        <div class="preview-box" style="margin-top:0; margin-bottom:14px;">
          若現在把帳上 <strong>${d.openPositions.length} 檔持股</strong>全數依現價賣出（已扣預估賣出手續費與證交稅）：<br/>
          可回收淨現金 <strong class="money-sensitive">${fmtMoney(netLiquidation)}</strong> → 扣除改買 ${escapeHtml(bench)} 手續費 ${fmtMoney(buyBenchFee)} 後，實質可投入 <strong class="money-sensitive">${fmtMoney(investableCash)}</strong>。
        </div>
        <div class="bt-grid" style="margin-bottom:14px;">
          <div class="bt-box">
            <div class="kpi-label">現在改買 ${escapeHtml(bench)}（現價 $${fmtNum(benchPrice)}）</div>
            <div class="kpi-value" style="color:#ddd6fe;">${wholeLots} 張 ${remShares} 股</div>
            <div class="kpi-sub">合計約 ${fmtNum(canBuyShares, 2)} 股 ${escapeHtml(bench)}</div>
          </div>
          <div class="bt-box">
            <div class="kpi-label">如果當初直接買 ${escapeHtml(bench)}</div>
            <div class="kpi-value">${fmtNum(origBenchShares, 2)} 股</div>
            <div class="kpi-sub ${diffCls}">現在換股等於 <strong>${diffShares >= 0 ? '多賺' : '少拿'} ${fmtNum(Math.abs(diffShares), 2)} 股 ${escapeHtml(bench)}</strong></div>
          </div>
        </div>
        <p class="card-desc">※ 以上為即時試算，不會異動您目前的任何交易紀錄。</p>
      `;
      document.getElementById('switchBenchModal').classList.remove('hidden');
    });
  }

  // Shareable PNG Report Card Modal
  let latestShareCardUrl = '';
  function refreshShareCardPreview() {
    if (!state.data || !window.StockCharts || !window.StockCharts.renderShareCardPng) return;
    const hideAmt = Boolean(document.getElementById('shareHideAmounts') && document.getElementById('shareHideAmounts').checked);
    const diag = getHumorousDiagnosis(state.data, state.equityCurve);
    latestShareCardUrl = window.StockCharts.renderShareCardPng(state.data, hideAmt, diag.headline);
    const img = document.getElementById('shareCardImg');
    if (img) img.src = latestShareCardUrl;
  }
  const btnShareCard = document.getElementById('btnShareCard');
  if (btnShareCard) {
    btnShareCard.addEventListener('click', () => {
      if (!state.data || state.data.transactions.length === 0) {
        return showToast('請先新增至少一筆交易紀錄，再產生戰績分享卡！');
      }
      const chk = document.getElementById('shareHideAmounts');
      if (chk) chk.checked = Boolean(state.privacyMode);
      refreshShareCardPreview();
      document.getElementById('shareCardModal').classList.remove('hidden');
    });
  }
  const shareHideChk = document.getElementById('shareHideAmounts');
  if (shareHideChk) shareHideChk.addEventListener('change', refreshShareCardPreview);
  const btnDlShare = document.getElementById('btnDownloadShareCard');
  if (btnDlShare) {
    btnDlShare.addEventListener('click', () => {
      if (!latestShareCardUrl) refreshShareCardPreview();
      const a = document.createElement('a');
      a.href = latestShareCardUrl;
      a.download = `buru-mai-0050-${todayYMD()}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast('已下載 PNG 戰績分享卡！');
    });
  }

  // Custom-Range Backtester Presets (default 5Y, supports up to 10Y) & Submit
  const initEnd = new Date();
  const initStart5Y = new Date(initEnd);
  initStart5Y.setFullYear(initStart5Y.getFullYear() - 5);
  const toYMDLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  document.getElementById('btStartDate').value = toYMDLocal(initStart5Y);
  document.getElementById('btEndDate').value = todayYMD();
  document.querySelectorAll('#btRangePresets .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#btRangePresets .chip').forEach((c) => c.classList.remove('active-chip'));
      chip.classList.add('active-chip');
      const end = new Date();
      const start = new Date(end);
      const r = chip.dataset.range;
      if (r === '3m') start.setMonth(start.getMonth() - 3);
      else if (r === '6m') start.setMonth(start.getMonth() - 6);
      else if (r === 'ytd') start.setMonth(0, 1);
      else if (r === '1y') start.setFullYear(start.getFullYear() - 1);
      else if (r === '2y') start.setFullYear(start.getFullYear() - 2);
      else if (r === '3y') start.setFullYear(start.getFullYear() - 3);
      else if (r === '5y') start.setFullYear(start.getFullYear() - 5);
      else if (r === '10y') start.setFullYear(start.getFullYear() - 10);

      document.getElementById('btStartDate').value = toYMDLocal(start);
      document.getElementById('btEndDate').value = toYMDLocal(end);
    });
  });

  document.getElementById('backtestForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnRunBacktest');
    if (btn.disabled) return;
    const box = document.getElementById('backtestResultBox');
    const symbol = document.getElementById('btSymbol').value.trim().toUpperCase();
    const symbol2 = (document.getElementById('btSymbol2') && document.getElementById('btSymbol2').value.trim().toUpperCase()) || '';
    const startDate = document.getElementById('btStartDate').value;
    const endDate = document.getElementById('btEndDate').value || todayYMD();
    const amount = Number(document.getElementById('btAmount').value || 100000);
    const dcaDay = Number((document.getElementById('btDcaDay') && document.getElementById('btDcaDay').value) || 6);
    const dipPct = Number((document.getElementById('btDipPct') && document.getElementById('btDipPct').value) || 10);
    const reinvest = Boolean(document.getElementById('btReinvest') && document.getElementById('btReinvest').checked);

    btn.disabled = true;
    box.classList.remove('hidden');
    box.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:12px;">
        <span class="skeleton-bar" style="width:70%; height:56px; border-radius:10px;"></span>
        <span class="skeleton-bar" style="width:100%; height:320px; border-radius:10px;"></span>
        <div class="bt-grid">
          <div class="bt-box"><span class="skeleton-bar" style="width:140px; height:28px;"></span></div>
          <div class="bt-box"><span class="skeleton-bar" style="width:140px; height:28px;"></span></div>
        </div>
      </div>
    `;

    try {
      const qs = new URLSearchParams({
        symbol,
        startDate,
        endDate,
        amount: String(amount),
        mode: state.btMode,
        dcaDay: String(dcaDay),
        dipPct: String(dipPct),
        reinvest: reinvest ? '1' : '0'
      });
      if (symbol2 && symbol2 !== symbol) qs.set('symbol2', symbol2);
      const r = await api(`/api/backtest?${qs.toString()}`);
      const symEl = document.getElementById('btSelectedSym');
      const nameEl = document.getElementById('btSelectedName');
      if (symEl && r.symbol) symEl.textContent = r.symbol;
      if (nameEl && r.name) nameEl.textContent = r.name;
      const pill2 = document.getElementById('btSelectedName2');
      if (pill2 && r.stock2) {
        pill2.textContent = r.stock2.name;
        pill2.classList.remove('hidden');
      }
      const winCls = r.beatBenchmark ? 'badge-win' : 'badge-lose';
      const bannerCls = r.beatBenchmark ? 'is-win' : 'is-lose';
      const dripTag = r.reinvest ? '股息自動再投入複利' : '現金股息不投入';
      const modeDesc =
        r.mode === 'dca'
          ? `每月 ${r.dcaDay || dcaDay} 日定期定額 ${fmtMoney(r.amount)}（共 ${r.contributionCount} 期，總投入 ${fmtMoney(r.totalInvested)} · ${dripTag}）`
          : r.mode === 'dip'
            ? `逢低加碼（每月存 ${fmtMoney(r.amount)}，回檔 -${r.dipPct || dipPct}% 才全數買進｜總備用金 ${fmtMoney(r.totalInvested)} · ${dripTag}）`
            : `單筆投入 ${fmtMoney(r.totalInvested || r.amount)}（${dripTag}）`;
      const verdict = r.beatBenchmark
        ? `▲ 買 ${r.symbol} ${r.name} 贏過 ${r.benchmarkSymbol} ${fmtMoney(r.alphaAmount, true)} (${fmtPct(r.alphaPct)})`
        : `▼ 買 ${r.symbol} ${r.name} 落後 ${r.benchmarkSymbol} ${fmtMoney(r.alphaAmount, true)} (${fmtPct(r.alphaPct)})`;

      const fmtRiskLine = (mdd, sharpe) => {
        const mddTxt = mdd != null ? `最大回撤 -${Number(mdd).toFixed(1)}%` : '最大回撤 --';
        const shTxt = sharpe != null ? `夏普值 ${Number(sharpe).toFixed(2)}` : '夏普值 --';
        return `${mddTxt} ｜ ${shTxt}`;
      };
      const fmtDipLine = (buys, idleCash) =>
        r.mode === 'dip'
          ? `<div class="kpi-sub">逢低出手 <strong>${buys || 0} 次</strong> ｜ 期末待命現金 ${fmtMoney(idleCash || 0)}</div>`
          : '';

      const stock2CardHtml = r.stock2
        ? `
          <div class="bt-box">
            <div class="kpi-label" style="color:#22d3ee;">PK：${escapeHtml(r.stock2.symbol)} ${escapeHtml(r.stock2.name)}</div>
            <div class="kpi-value ${valClass(r.stock2.profit)}">${fmtMoney(r.stock2.profit, true)}</div>
            <div class="kpi-sub">含息總報酬 <strong>${fmtPct(r.stock2.returnPct)}</strong> ｜ 期末總值 ${fmtMoney(r.stock2.endVal)}</div>
            <div class="kpi-sub">價差 $${r.stock2.startPrice} → $${r.stock2.endPrice} ｜ 期間配息 ${fmtMoney(r.stock2.divTotal)}</div>
            <div class="kpi-sub">${fmtRiskLine(r.stock2.maxDrawdownPct, r.stock2.sharpe)}</div>
            ${fmtDipLine(r.stock2.dipBuys, r.stock2.idleCash)}
          </div>`
        : '';

      box.innerHTML = `
        <div class="bt-verdict-banner ${bannerCls}">
          <div><span class="badge ${winCls}">${r.beatBenchmark ? `勝過 ${escapeHtml(r.benchmarkSymbol)}` : `落後 ${escapeHtml(r.benchmarkSymbol)}`}</span></div>
          <div class="bt-verdict-title ${r.beatBenchmark ? 'val-up' : 'val-down'}">${escapeHtml(verdict)}</div>
          <div class="muted-text">回測區間：${escapeHtml(r.startDate)} → ${escapeHtml(r.endDate)} ｜ ${modeDesc}</div>
        </div>
        <div class="bt-chart-wrap" id="btChartHost"></div>
        <div class="bt-grid">
          <div class="bt-box">
            <div class="kpi-label" style="color:#a78bfa;">${escapeHtml(r.symbol)} ${escapeHtml(r.name)}</div>
            <div class="kpi-value ${valClass(r.stockProfit)}">${fmtMoney(r.stockProfit, true)}</div>
            <div class="kpi-sub">含息總報酬 <strong>${fmtPct(r.stockReturnPct)}</strong> ｜ 期末總值 ${fmtMoney(r.stockEndVal)}</div>
            <div class="kpi-sub">價差 $${r.stockStartPrice} → $${r.stockEndPrice} ｜ 期間配息 ${fmtMoney(r.stockDivTotal)}</div>
            <div class="kpi-sub">${fmtRiskLine(r.stockMaxDrawdownPct, r.stockSharpe)}</div>
            ${fmtDipLine(r.stockDipBuys, r.stockIdleCash)}
          </div>
          ${stock2CardHtml}
          <div class="bt-box">
            <div class="kpi-label" style="color:#f59e0b;">同期投入 ${escapeHtml(r.benchmarkSymbol)}</div>
            <div class="kpi-value ${valClass(r.benchProfit)}">${fmtMoney(r.benchProfit, true)}</div>
            <div class="kpi-sub">含息總報酬 <strong>${fmtPct(r.benchReturnPct)}</strong> ｜ 期末總值 ${fmtMoney(r.benchEndVal)}</div>
            <div class="kpi-sub">價差 $${r.benchStartPrice} → $${r.benchEndPrice} ｜ 期間配息 ${fmtMoney(r.benchDivTotal)}</div>
            <div class="kpi-sub">${fmtRiskLine(r.benchMaxDrawdownPct, r.benchSharpe)}</div>
            ${fmtDipLine(r.benchDipBuys, r.benchIdleCash)}
          </div>
        </div>
      `;

      if (r.series && r.series.length >= 2 && window.StockCharts && window.StockCharts.renderBacktestChart) {
        requestAnimationFrame(() => {
          window.StockCharts.renderBacktestChart(
            document.getElementById('btChartHost'),
            r.series,
            `${r.symbol} ${r.name}`,
            r.benchmarkSymbol,
            r.stock2 ? `${r.stock2.symbol} ${r.stock2.name}` : ''
          );
        });
      }
    } catch (err) {
      box.innerHTML = `<div class="form-error">${escapeHtml(err.message)}</div>`;
    } finally {
      btn.disabled = false;
    }
  });

  // Delegated table actions
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === 'open-kline') {
      openStockKlineModal(btn.dataset.symbol);
    } else if (action === 'jump-backtest') {
      document.getElementById('btSymbol').value = btn.dataset.symbol;
      if (btn.dataset.start) document.getElementById('btStartDate').value = btn.dataset.start;
      document.getElementById('btEndDate').value = todayYMD();
      const btTab = document.querySelector('.tab[data-tab="backtest"]');
      if (btTab) btTab.click();
      document.getElementById('backtestForm').dispatchEvent(new Event('submit', { cancelable: true }));
    } else if (action === 'buy-more') {
      openTxModal('BUY', {
        symbol: btn.dataset.symbol,
        name: btn.dataset.name,
        price: Number(btn.dataset.price)
      });
    } else if (action === 'lot-detail') {
      openLotDetailModal(Number(btn.dataset.txid));
    } else if (action === 'sell-pos') {
      openTxModal('SELL', {
        symbol: btn.dataset.symbol,
        name: btn.dataset.name,
        shares: Number(btn.dataset.shares),
        price: Number(btn.dataset.price)
      });
    } else if (action === 'edit-holding') {
      const sym = btn.dataset.symbol;
      const buyTxs = (state.data && state.data.transactions || []).filter((t) => t.symbol === sym && t.type === 'BUY');
      if (buyTxs.length === 1) {
        openTxModal(buyTxs[0].type, buyTxs[0]);
      } else if (buyTxs.length > 1) {
        const bench = getBenchSym();
        document.getElementById('lotDetailTitle').textContent = `${sym} ${btn.dataset.name || ''} — 選擇要修改的買入紀錄`;
        const rows = buyTxs
          .map(
            (t) => `
            <tr>
              <td>${escapeHtml(t.date)}</td>
              <td class="num">${fmtNum(t.shares, 4)} 股</td>
              <td class="num">$${fmtNum(t.price)}</td>
              <td class="num">$${fmtNum(t.benchmark_price)}</td>
              <td class="center">
                <div class="action-group">
                  <button class="btn btn-secondary btn-xs" data-action="edit-tx" data-id="${t.id}">編輯</button>
                  <button class="btn btn-danger-outline btn-xs" data-action="delete-tx" data-id="${t.id}">刪除</button>
                </div>
              </td>
            </tr>`
          )
          .join('');
        document.getElementById('lotDetailBody').innerHTML = `
          <p class="card-desc" style="margin-bottom:12px;">此標的共有 ${buyTxs.length} 筆買入紀錄，點擊任一筆即可修改成交價、股數（張數）或日期：</p>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>交易日</th>
                  <th class="num">股數</th>
                  <th class="num">買入價</th>
                  <th class="num">當日 ${escapeHtml(bench)}</th>
                  <th class="center">操作</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>`;
        document.getElementById('lotDetailModal').classList.remove('hidden');
      }
    } else if (action === 'edit-tx') {
      const id = Number(btn.dataset.id);
      const tx = state.data && state.data.transactions.find((t) => t.id === id);
      if (tx) {
        closeAllModals();
        openTxModal(tx.type, tx);
      }
    } else if (action === 'delete-tx') {
      const id = Number(btn.dataset.id);
      if (!confirm('確定要刪除這筆交易紀錄嗎？刪除後系統會重新計算所有比較結果。')) return;
      try {
        await api(`/api/transactions/${id}`, { method: 'DELETE' });
        closeAllModals();
        showToast('已刪除交易紀錄');
        await loadPortfolio(true);
      } catch (err) {
        showToast(`刪除失敗：${err.message}`);
      }
    }
  });

  // Modal Close buttons
  ['txModalClose', 'txCancelBtn', 'lotDetailClose', 'stockChartClose', 'shareCardClose', 'shareCardCancel', 'switchBenchClose', 'settingsModalClose'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', closeAllModals);
  });

  // Filters
  document.getElementById('closedSearchInput').addEventListener('input', () => renderClosedTrades(state.data, getBenchSym()));
  document.getElementById('closedFilterSelect').addEventListener('change', () => renderClosedTrades(state.data, getBenchSym()));
  document.getElementById('ledgerSearchInput').addEventListener('input', () => renderLedger(state.data));
  document.getElementById('ledgerTypeFilter').addEventListener('change', () => renderLedger(state.data));

  // Tx Form interactions
  document.getElementById('txType').addEventListener('change', updateTxFormMode);
  document.getElementById('btnLookupPrices').addEventListener('click', lookupPricesForForm);

  document.getElementById('txSymbol').addEventListener('input', (e) => {
    const sym = e.target.value.trim().toUpperCase();
    if (state.popularStocks[sym]) document.getElementById('txName').value = state.popularStocks[sym];
    if (document.getElementById('txType').value === 'SELL') updateTxFormMode();
  });

  ['txShares', 'txPrice', 'txBenchmarkPrice'].forEach((id) => {
    document.getElementById(id).addEventListener('input', () => recalcFeesAndPreview(true));
  });
  ['txFee', 'txTax', 'txDivCash', 'txBenchDiv'].forEach((id) => {
    document.getElementById(id).addEventListener('input', () => recalcFeesAndPreview(false));
  });

  document.querySelectorAll('#shareQuickChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.getElementById('txShares').value = chip.dataset.shares;
      recalcFeesAndPreview(true);
    });
  });

  document.querySelectorAll('#tagQuickChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.getElementById('txTag').value = chip.dataset.tag;
    });
  });

  document.getElementById('chipSellHalf').addEventListener('click', () => {
    const avail = getHeldSharesForSymbol(document.getElementById('txSymbol').value);
    if (avail > 0) {
      document.getElementById('txShares').value = Math.round((avail / 2) * 10000) / 10000;
      recalcFeesAndPreview(true);
    }
  });

  document.getElementById('chipSellAll').addEventListener('click', () => {
    const avail = getHeldSharesForSymbol(document.getElementById('txSymbol').value);
    if (avail > 0) {
      document.getElementById('txShares').value = avail;
      recalcFeesAndPreview(true);
    }
  });

  const txDateEl = document.getElementById('txDate');
  const txDatePickerEl = document.getElementById('txDatePicker');
  const btnTxDatePicker = document.getElementById('btnTxDatePicker');
  const txPriceEl = document.getElementById('txPrice');
  if (txPriceEl) {
    txPriceEl.addEventListener('input', () => {
      txPriceEl.dataset.autofilled = '0';
      validateTxPriceRange();
    });
  }
  if (txDateEl) {
    txDateEl.addEventListener('blur', () => {
      const norm = parseFlexibleDate(txDateEl.value);
      if (norm) {
        txDateEl.value = norm;
        if (txDatePickerEl && /^\d{4}-\d{2}-\d{2}$/.test(norm)) txDatePickerEl.value = norm;
        scheduleAutoLookup(true);
      }
    });
  }
  if (txDatePickerEl) {
    const syncPickerFromText = () => {
      const norm = parseFlexibleDate(txDateEl.value);
      if (/^\d{4}-\d{2}-\d{2}$/.test(norm)) txDatePickerEl.value = norm;
    };
    txDatePickerEl.addEventListener('pointerdown', syncPickerFromText);
    txDatePickerEl.addEventListener('focus', syncPickerFromText);
    const applyPickerValue = () => {
      if (txDatePickerEl.value) {
        txDateEl.value = txDatePickerEl.value;
        scheduleAutoLookup(true);
      }
    };
    txDatePickerEl.addEventListener('change', applyPickerValue);
    txDatePickerEl.addEventListener('input', applyPickerValue);
  }

  // Workspace-aware JSON / CSV download (preserves X-Workspace-Id & X-Owner-Token headers)
  document.querySelectorAll('a[href^="/api/export/"]').forEach((link) => {
    link.addEventListener('click', async (e) => {
      e.preventDefault();
      const href = link.getAttribute('href');
      try {
        const res = await fetch(href, { headers: getWorkspaceHeaders() });
        if (!res.ok) throw new Error(`匯出失敗 (${res.status})`);
        const blob = await res.blob();
        const disp = res.headers.get('Content-Disposition') || '';
        const match = disp.match(/filename="([^"]+)"/);
        const filename = match ? match[1] : href.endsWith('json') ? 'stock-vs-0050-backup.json' : 'stock-vs-0050-export.csv';
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
      } catch (err) {
        showToast(err.message || '匯出失敗');
      }
    });
  });

  const btnCopyShare = document.getElementById('btnCopyShareLink');
  if (btnCopyShare) {
    btnCopyShare.addEventListener('click', async () => {
      const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(window.location.hostname);
      const shareUrl = isLocal ? `${window.location.origin}/?share=1` : `${window.location.origin}/`;
      try {
        await navigator.clipboard.writeText(shareUrl);
        showToast(isLocal ? '已複製預覽連結（分享給外網朋友請用 HTTPS 通道網址）' : '已複製朋友專屬分享連結（對方打開為全新空白空間）！');
      } catch {
        prompt('請複製以下朋友分享連結：', shareUrl);
      }
    });
  }

  txForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('txFormError');
    errEl.classList.add('hidden');

    const id = document.getElementById('txId').value;
    const type = document.getElementById('txType').value;
    const bench = getBenchSym();
    const normalizedDate = parseFlexibleDate(document.getElementById('txDate').value);
    document.getElementById('txDate').value = normalizedDate;
    const symClean = document.getElementById('txSymbol').value.trim().toUpperCase();

    // Price Range Guardrail: ensure entered BUY/SELL price falls within that day's real market range
    if ((type === 'BUY' || type === 'SELL') && symClean && /^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
      if (!currentPriceBounds || currentPriceBounds.symbol !== symClean || currentPriceBounds.date !== normalizedDate) {
        try {
          const checkRes = await api(
            `/api/price/lookup?symbol=${encodeURIComponent(symClean)}&date=${encodeURIComponent(normalizedDate)}`
          );
          const bounds = getReasonableBounds(checkRes.stock);
          currentPriceBounds = bounds ? { ...bounds, date: normalizedDate } : null;
        } catch {
          // offline fallback: skip range block
        }
      }
      const guard = validateTxPriceRange();
      if (!guard.ok) {
        errEl.textContent = guard.message;
        errEl.classList.remove('hidden');
        document.getElementById('txPrice').focus();
        return;
      }
    }

    const payload = {
      type,
      date: normalizedDate,
      symbol: symClean,
      name: document.getElementById('txName').value.trim(),
      shares: type === 'DIVIDEND' ? 0 : Number(document.getElementById('txShares').value || 0),
      price: type === 'DIVIDEND'
        ? Number(document.getElementById('txDivCash').value || 0)
        : Number(document.getElementById('txPrice').value || 0),
      fee: type === 'DIVIDEND' ? 0 : Number(document.getElementById('txFee').value || 0),
      tax: type === 'SELL' ? Number(document.getElementById('txTax').value || 0) : 0,
      benchmark_price: type === 'DIVIDEND' ? 0 : Number(document.getElementById('txBenchmarkPrice').value || 0),
      benchmark_dividend: type === 'DIVIDEND' ? Number(document.getElementById('txBenchDiv').value || 0) : 0,
      tag: document.getElementById('txTag').value.trim(),
      note: document.getElementById('txNote').value.trim()
    };

    try {
      if (id) {
        await api(`/api/transactions/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
        showToast('已更新交易紀錄');
      } else {
        await api('/api/transactions', { method: 'POST', body: JSON.stringify(payload) });
        showToast(type === 'BUY' ? `已記錄買入並同步買入等值 ${bench}！` : type === 'SELL' ? `已記錄賣出並結算 ${bench} 對決結果！` : '已記錄配息！');
      }
      closeAllModals();
      await loadPortfolio(true);
      // Automatically fetch latest market/closing price for newly added or edited symbols
      api('/api/prices/refresh', { method: 'POST' })
        .then(() => loadPortfolio(false))
        .catch(() => {});
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  // Settings Modal interactions
  document.getElementById('setBenchmarkSelect').addEventListener('change', (e) => {
    if (e.target.value !== 'CUSTOM') document.getElementById('setBenchmarkCustom').value = e.target.value;
  });

  document.getElementById('btnRepriceBenchmark').addEventListener('click', async (e) => {
    const newBench = document.getElementById('setBenchmarkCustom').value.trim().toUpperCase();
    if (!newBench) return showToast('請輸入基準代號');
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api('/api/benchmark/reprice', {
        method: 'POST',
        body: JSON.stringify({ benchmark_symbol: newBench })
      });
      closeAllModals();
      await loadPortfolio(true);
      // Automatically fetch latest market/closing price for newly added or edited symbols
      api('/api/prices/refresh', { method: 'POST' })
        .then(() => loadPortfolio(false))
        .catch(() => {});
      showToast(`已切換基準為 ${res.benchmark_symbol}（已重抓 ${res.updatedCount} 筆歷史基準價）`, 4500);
    } catch (err) {
      showToast(`切換失敗：${err.message}`, 4500);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btnSyncDirectory').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api('/api/directory/sync', { method: 'POST' });
      if (res.ok) {
        await loadStockDirectory();
        await loadPortfolio(false);
        document.getElementById('directoryStatusText').textContent =
          `目前已快取 FinMind ${res.count.toLocaleString('zh-TW')} 檔台股名稱於本機資料庫。`;
        showToast(`已同步 ${res.count} 檔上市櫃台股清單！`);
      } else {
        showToast('無法連線至 FinMind，請稍後再試');
      }
    } catch (err) {
      showToast(`同步失敗：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      benchmark_symbol: document.getElementById('setBenchmarkCustom').value.trim().toUpperCase() || '0050',
      include_fees: document.getElementById('setIncludeFees').checked,
      fee_discount: Number(document.getElementById('setFeeDiscount').value),
      min_fee: Number(document.getElementById('setMinFee').value),
      color_scheme: document.getElementById('setColorScheme').value
    };
    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
      closeAllModals();
      showToast('設定已儲存並重新計算所有績效');
      await loadPortfolio(true);
    } catch (err) {
      showToast(`儲存失敗：${err.message}`);
    }
  });

  document.getElementById('importJsonInput').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (!confirm('還原備份將會覆蓋目前的資料庫紀錄，確定要繼續嗎？')) {
      e.target.value = '';
      return;
    }
    try {
      const parsed = JSON.parse(await file.text());
      const res = await api('/api/import/json', { method: 'POST', body: JSON.stringify(parsed) });
      closeAllModals();
      showToast(`已成功還原 ${res.count} 筆交易紀錄！`);
      await loadPortfolio(true);
    } catch (err) {
      showToast(`還原失敗：${err.message}`, 5000);
    } finally {
      e.target.value = '';
    }
  });

  // Keyboard Shortcuts (B = Buy, S = Sell, H = Privacy, Esc = Close Modal)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAllModals();
      return;
    }
    const tag = (e.target && e.target.tagName) || '';
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'b') openTxModal('BUY');
    else if (k === 's') openTxModal('SELL');
    else if (k === 'h') togglePrivacyMode();
  });

  window.addEventListener('resize', () => {
    updateTabIndicator();
    if ((state.activeTab === 'overview' || state.activeTab === 'analytics') && state.data) {
      renderCharts(state.data);
    }
  });
}

bindEvents();
attachStockCombobox(
  document.getElementById('txSymbol'),
  document.getElementById('txSymbolDropdown'),
  (item) => {
    document.getElementById('txName').value = item.name;
    if (document.getElementById('txType').value === 'SELL') updateTxFormMode();
    scheduleAutoLookup(true);
  }
);
attachStockCombobox(
  document.getElementById('btSymbol'),
  document.getElementById('btSymbolDropdown'),
  (item) => {
    const symEl = document.getElementById('btSelectedSym');
    const nameEl = document.getElementById('btSelectedName');
    if (symEl) symEl.textContent = item.symbol;
    if (nameEl) nameEl.textContent = item.name;
  }
);
attachStockCombobox(
  document.getElementById('btSymbol2'),
  document.getElementById('btSymbol2Dropdown'),
  (item) => {
    const pill2 = document.getElementById('btSelectedName2');
    if (pill2) {
      pill2.textContent = item.name;
      pill2.classList.remove('hidden');
    }
  }
);
refreshIcons();
initAutoAnimate();
window.addEventListener('autoanimate:ready', initAutoAnimate);
requestAnimationFrame(updateTabIndicator);
loadMarketTicker();
loadStockDirectory().then(async () => {
  await loadPortfolio(true);
  // Silently auto-sync latest 0050 & open holdings prices on startup so prices are always live
  api('/api/prices/refresh', { method: 'POST' })
    .then(() => loadPortfolio(false))
    .catch(() => {});
});