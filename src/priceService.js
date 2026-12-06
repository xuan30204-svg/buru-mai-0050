'use strict';

/**
 * Enhanced Taiwan & US Stock Data Service (v2)
 * - Uses `yahoo-finance2` (v4) for reliable historical OHLC, latest prices & dividends
 * - Uses FinMind Open API (`api.finmindtrade.com`) for full TWSE/TPEx stock directory
 *   and official Taiwan stock / ETF cash dividends
 * - Falls back gracefully to SQLite cache or manual entry if offline
 */

let yfClient = null;
try {
  const YahooFinance = require('yahoo-finance2').default;
  yfClient = new YahooFinance({ suppressNotices: ['yahooSurvey', 'ripHistorical'] });
} catch {
  yfClient = null;
}

const fs = require('node:fs');
const path = require('node:path');

let BUNDLED_TW_STOCKS = [];
const BUNDLED_MAP = {};
try {
  const raw = fs.readFileSync(path.join(__dirname, 'data', 'tw_stocks.json'), 'utf8');
  BUNDLED_TW_STOCKS = JSON.parse(raw);
  for (const item of BUNDLED_TW_STOCKS) {
    if (item && item.symbol && item.name) {
      BUNDLED_MAP[item.symbol] = item.name;
    }
  }
} catch {
  BUNDLED_TW_STOCKS = [];
}

const POPULAR_TW_STOCKS = {
  '0050': '元大台灣50',
  '0056': '元大高股息',
  '006208': '富邦台50',
  '00878': '國泰永續高股息',
  '00919': '群益台灣精選高息',
  '00929': '復華台灣科技優息',
  '00713': '元大台灣高息低波',
  'VOO': 'Vanguard S&P 500 ETF',
  'QQQ': 'Invesco Nasdaq 100 ETF',
  '2330': '台積電',
  '2317': '鴻海',
  '2454': '聯發科',
  '2308': '台達電',
  '2382': '廣達',
  '2881': '富邦金',
  '2882': '國泰金',
  '2891': '中信金',
  '2886': '兆豐金',
  '2884': '玉山金',
  '2885': '元大金',
  '2892': '第一金',
  '2880': '華南金',
  '2303': '聯電',
  '3711': '日月光投控',
  '2412': '中華電',
  '3045': '台灣大',
  '4904': '遠傳',
  '2603': '長榮',
  '2609': '陽明',
  '2615': '萬海',
  '3231': '緯創',
  '6669': '緯穎',
  '2357': '華碩',
  '2376': '技嘉',
  '2345': '智邦',
  '3008': '大立光',
  '2327': '國巨',
  '1216': '統一',
  '2912': '統一超',
  '1301': '台塑',
  '1303': '南亞',
  '2002': '中鋼',
  '3034': '聯詠',
  '2379': '瑞昱',
  '3017': '奇鋐',
  '2301': '光寶科',
  '2395': '研華',
  '5880': '合庫金',
  '2887': '台新金',
  '2890': '永豐金',
  '2356': '英業達',
  '2324': '仁寶',
  '2353': '宏碁'
};

function normalizeSymbol(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\.TW$/i, '')
    .replace(/\.TWO$/i, '');
}

function isTaiwanCode(symbol) {
  return /^\d{4,6}[A-Z]?$/.test(normalizeSymbol(symbol));
}

function toYahooCandidates(symbol) {
  const clean = normalizeSymbol(symbol);
  if (isTaiwanCode(clean)) {
    return [`${clean}.TW`, `${clean}.TWO`];
  }
  return [clean];
}

function formatDateYMD(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  // Convert to Asia/Taipei date (UTC+8)
  const tw = new Date(d.getTime() + 8 * 3600 * 1000);
  const y = tw.getUTCFullYear();
  const m = String(tw.getUTCMonth() + 1).padStart(2, '0');
  const day = String(tw.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

async function fetchJsonWithTimeout(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

class PriceService {
  constructor(db) {
    this.db = db;
    this.ensureDirectorySeeded();
  }

  ensureDirectorySeeded() {
    try {
      if (BUNDLED_TW_STOCKS.length > 0 && this.db.getStockDirectoryCount() < BUNDLED_TW_STOCKS.length) {
        this.db.upsertStockDirectoryBatch(BUNDLED_TW_STOCKS);
      }
    } catch {
      // ignore if memory or read-only
    }
  }

  getKnownName(symbol) {
    const clean = normalizeSymbol(symbol);
    if (POPULAR_TW_STOCKS[clean]) return POPULAR_TW_STOCKS[clean];
    if (BUNDLED_MAP[clean]) return BUNDLED_MAP[clean];
    const dir = this.db.getStockDirectoryMap();
    return dir[clean] || '';
  }

  getAllKnownStocks() {
    const dir = this.db.getStockDirectoryMap();
    return { ...BUNDLED_MAP, ...dir, ...POPULAR_TW_STOCKS };
  }

  getFullStockDirectory() {
    const list = this.db.getStockDirectoryList();
    if (list.length > 0) return list;
    if (BUNDLED_TW_STOCKS.length > 0) return BUNDLED_TW_STOCKS;
    return Object.entries(POPULAR_TW_STOCKS).map(([symbol, name]) => ({ symbol, name, market: 'twse' }));
  }

  async ensureFullDirectoryAsync() {
    if (this.db.getStockDirectoryCount() >= 500) return;
    if (!this._dirSyncPromise) {
      this._dirSyncPromise = this.syncFinMindStockDirectory()
        .catch(() => ({ ok: false, count: 0 }))
        .finally(() => {
          this._dirSyncPromise = null;
        });
    }
    await this._dirSyncPromise;
  }

  // --- FinMind: Sync Full Taiwan Stock Directory ---
  async syncFinMindStockDirectory() {
    const url = 'https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInfo';
    const json = await fetchJsonWithTimeout(url, 10000);
    if (!json || json.status !== 200 || !Array.isArray(json.data)) {
      return { ok: false, count: this.db.getStockDirectoryCount() };
    }
    const entries = json.data
      .filter((r) => r.stock_id && r.stock_name)
      .map((r) => ({
        symbol: String(r.stock_id).trim().toUpperCase(),
        name: String(r.stock_name).trim(),
        market: String(r.type || '')
      }));
    this.db.upsertStockDirectoryBatch(entries);
    return { ok: true, count: entries.length };
  }

  // --- Yahoo Finance2 v4 chart wrapper ---
  async _fetchYahooChart(yahooTicker, queryOptions) {
    if (yfClient) {
      try {
        const res = await yfClient.chart(yahooTicker, queryOptions);
        if (res && res.meta) return res;
      } catch {
        // fall through to raw fetch
      }
    }
    // Raw HTTP fallback
    const url = new URL(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooTicker)}`);
    url.searchParams.set('interval', queryOptions.interval || '1d');
    if (queryOptions.period1) {
      const p1 = queryOptions.period1 instanceof Date
        ? Math.floor(queryOptions.period1.getTime() / 1000)
        : Math.floor(new Date(queryOptions.period1).getTime() / 1000);
      url.searchParams.set('period1', String(p1));
    }
    if (queryOptions.period2) {
      const p2 = queryOptions.period2 instanceof Date
        ? Math.floor(queryOptions.period2.getTime() / 1000)
        : Math.floor(new Date(queryOptions.period2).getTime() / 1000);
      url.searchParams.set('period2', String(p2));
    }
    if (queryOptions.events) {
      url.searchParams.set('events', queryOptions.events);
    }
    const json = await fetchJsonWithTimeout(url.toString(), 8000);
    const result = json && json.chart && json.chart.result && json.chart.result[0];
    if (!result || !result.meta) return null;

    // Normalize raw chart format to match yahoo-finance2 shape
    const timestamps = result.timestamp || [];
    const q = (result.indicators && result.indicators.quote && result.indicators.quote[0]) || {};
    const adj = (result.indicators && result.indicators.adjclose && result.indicators.adjclose[0]) || {};
    const quotes = timestamps.map((ts, i) => ({
      date: new Date(ts * 1000),
      open: q.open ? q.open[i] : null,
      high: q.high ? q.high[i] : null,
      low: q.low ? q.low[i] : null,
      close: q.close ? q.close[i] : null,
      adjclose: adj.adjclose ? adj.adjclose[i] : null
    }));

    const divObj = result.events && result.events.dividends ? result.events.dividends : {};
    const dividends = Object.values(divObj).map((d) => ({
      date: new Date(d.date * 1000),
      amount: Number(d.amount || 0)
    }));

    return {
      meta: result.meta,
      quotes,
      events: { dividends }
    };
  }

  // --- Latest Price ---
  async fetchLatestPrice(symbol) {
    const clean = normalizeSymbol(symbol);
    const knownName = this.getKnownName(clean);
    const now = new Date();
    const weekAgo = new Date(now.getTime() - 10 * 86400 * 1000);

    for (const ticker of toYahooCandidates(clean)) {
      const result = await this._fetchYahooChart(ticker, {
        period1: weekAgo,
        period2: now,
        interval: '1d'
      });
      if (!result) continue;

      const meta = result.meta || {};
      let price = Number(meta.regularMarketPrice || 0);
      let marketDate = meta.regularMarketTime ? formatDateYMD(meta.regularMarketTime) : '';

      const quotes = result.quotes || [];
      if ((!price || Number.isNaN(price)) && quotes.length > 0) {
        for (let i = quotes.length - 1; i >= 0; i--) {
          if (quotes[i].close != null && Number(quotes[i].close) > 0) {
            price = Number(quotes[i].close);
            marketDate = formatDateYMD(quotes[i].date);
            break;
          }
        }
      }

      if (price > 0) {
        const rounded = round2(price);
        const name = knownName || meta.shortName || meta.longName || clean;
        this.db.upsertLatestPrice(clean, rounded, name, marketDate, 'yahoo-finance2');
        return {
          ok: true,
          symbol: clean,
          name,
          price: rounded,
          marketDate,
          source: 'yahoo-finance2'
        };
      }
    }

    const cached = this.db.getLatestPrices()[clean];
    if (cached && Number(cached.price) > 0) {
      return {
        ok: true,
        symbol: clean,
        name: cached.name || knownName || clean,
        price: Number(cached.price),
        marketDate: cached.market_date || '',
        source: 'cache'
      };
    }

    return {
      ok: false,
      symbol: clean,
      name: knownName,
      price: null,
      error: '無法連線取得股價，請手動輸入成交價'
    };
  }

  // --- Historical Single-Day Price ---
  async fetchHistoricalPrice(symbol, dateStr) {
    const clean = normalizeSymbol(symbol);
    const knownName = this.getKnownName(clean);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return { ok: false, symbol: clean, name: knownName, price: null, error: '日期格式錯誤' };
    }

    const cached = this.db.getCachedPrice(clean, dateStr);
    if (cached && Number(cached.price) > 0 && cached.high != null && cached.low != null) {
      return {
        ok: true,
        symbol: clean,
        name: cached.name || knownName || clean,
        price: Number(cached.price),
        open: cached.open != null ? Number(cached.open) : Number(cached.price),
        high: Number(cached.high),
        low: Number(cached.low),
        matchedDate: dateStr,
        source: cached.source || 'cache'
      };
    }

    const targetMs = new Date(`${dateStr}T12:00:00Z`).getTime();
    const period1 = new Date(targetMs - 10 * 86400 * 1000);
    const period2 = new Date(targetMs + 3 * 86400 * 1000);

    for (const ticker of toYahooCandidates(clean)) {
      const result = await this._fetchYahooChart(ticker, { period1, period2, interval: '1d' });
      if (!result || !Array.isArray(result.quotes) || result.quotes.length === 0) continue;

      const name = knownName || (result.meta && (result.meta.shortName || result.meta.longName)) || clean;
      let bestBar = null;
      for (const q of result.quotes) {
        if (q.close == null || Number(q.close) <= 0) continue;
        const dStr = formatDateYMD(q.date);
        if (dStr && dStr <= dateStr) {
          bestBar = {
            date: dStr,
            close: round2(q.close),
            open: q.open != null ? round2(q.open) : null,
            high: q.high != null ? round2(q.high) : null,
            low: q.low != null ? round2(q.low) : null,
            adjClose: q.adjclose != null ? round2(q.adjclose) : null
          };
        }
      }

      if (bestBar) {
        this.db.setCachedPrice(clean, dateStr, bestBar.close, name, 'yahoo-finance2', bestBar);
        return {
          ok: true,
          symbol: clean,
          name,
          price: bestBar.close,
          open: bestBar.open != null ? bestBar.open : bestBar.close,
          high: bestBar.high != null ? bestBar.high : bestBar.close,
          low: bestBar.low != null ? bestBar.low : bestBar.close,
          matchedDate: bestBar.date,
          source: 'yahoo-finance2'
        };
      }
    }

    if (cached && Number(cached.price) > 0) {
      const p = Number(cached.price);
      return {
        ok: true,
        symbol: clean,
        name: cached.name || knownName || clean,
        price: p,
        open: p,
        high: null,
        low: null,
        matchedDate: dateStr,
        source: cached.source || 'cache'
      };
    }

    return {
      ok: false,
      symbol: clean,
      name: knownName,
      price: null,
      error: '查無該日期歷史股價（可能為假日或離線），請手動輸入'
    };
  }

  // --- Full Daily OHLC History (for Daily Equity Curve & TradingView K-Line Chart) ---
  async fetchDailyHistory(symbol, startDate, endDate) {
    const clean = normalizeSymbol(symbol);
    const knownName = this.getKnownName(clean);
    const end = endDate || formatDateYMD(new Date());
    const start = startDate || formatDateYMD(new Date(Date.now() - 180 * 86400 * 1000));

    // Check cache coverage on BOTH start and end boundaries!
    const cached = this.db.getCachedSeries(clean, start, end);
    const hasOhlc = cached.length > 0 && cached[cached.length - 1].open != null;
    const firstCachedDate = cached.length > 0 ? cached[0].date : '';
    const lastCachedDate = cached.length > 0 ? cached[cached.length - 1].date : '';
    const daysAfterStart = firstCachedDate
      ? (new Date(`${firstCachedDate}T00:00:00Z`) - new Date(`${start}T00:00:00Z`)) / 86400000
      : 999;
    const daysBeforeEnd = lastCachedDate
      ? (new Date(`${end}T00:00:00Z`) - new Date(`${lastCachedDate}T00:00:00Z`)) / 86400000
      : 999;

    // Only serve from cache if BOTH the start date and end date are covered (allowing up to 10 days for Lunar New Year / weekends)
    if (cached.length >= 2 && hasOhlc && daysAfterStart <= 10 && daysBeforeEnd <= 3) {
      return { ok: true, symbol: clean, name: knownName || clean, bars: cached, source: 'cache' };
    }

    const p1 = new Date(new Date(`${start}T00:00:00Z`).getTime() - 7 * 86400 * 1000);
    const endMs = new Date(`${end}T00:00:00Z`).getTime() + 2 * 86400 * 1000;
    const p2 = new Date(Math.min(endMs, Date.now() + 86400 * 1000));

    for (const ticker of toYahooCandidates(clean)) {
      const result = await this._fetchYahooChart(ticker, { period1: p1, period2: p2, interval: '1d' });
      if (!result || !Array.isArray(result.quotes) || result.quotes.length === 0) continue;

      const name = knownName || (result.meta && (result.meta.shortName || result.meta.longName)) || clean;
      const byDate = new Map();
      for (const q of result.quotes) {
        if (q.close == null || Number(q.close) <= 0) continue;
        const dStr = formatDateYMD(q.date);
        if (!dStr) continue;
        byDate.set(dStr, {
          date: dStr,
          open: q.open != null ? round2(q.open) : round2(q.close),
          high: q.high != null ? round2(q.high) : round2(q.close),
          low: q.low != null ? round2(q.low) : round2(q.close),
          close: round2(q.close),
          adjClose: q.adjclose != null ? round2(q.adjclose) : round2(q.close)
        });
      }
      const bars = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
      if (bars.length > 0) {
        this.db.setCachedSeriesBatch(clean, bars, name, 'yahoo-finance2');
        const filtered = bars.filter((b) => b.date >= start && b.date <= end);
        return { ok: true, symbol: clean, name, bars: filtered, source: 'yahoo-finance2' };
      }
    }

    return { ok: cached.length > 0, symbol: clean, name: knownName || clean, bars: cached, source: 'cache' };
  }

  // --- Dividends: FinMind (Taiwan official) + Yahoo Finance2 fallback ---
  async fetchDividendsInRange(symbol, startDate, endDate) {
    const clean = normalizeSymbol(symbol);
    const end = endDate || formatDateYMD(new Date());

    // 1. Try FinMind for Taiwan stocks/ETFs
    if (isTaiwanCode(clean)) {
      const url =
        `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockDividend` +
        `&data_id=${encodeURIComponent(clean)}&start_date=${encodeURIComponent(startDate)}`;
      const json = await fetchJsonWithTimeout(url, 8000);
      if (json && json.status === 200 && Array.isArray(json.data) && json.data.length > 0) {
        const list = [];
        for (const row of json.data) {
          const exDate = String(row.CashExDividendTradingDate || row.date || '').trim();
          const cash = Number(row.CashEarningsDistribution || 0) + Number(row.CashStatutorySurplus || 0);
          if (/^\d{4}-\d{2}-\d{2}$/.test(exDate) && exDate >= startDate && exDate <= end && cash > 0) {
            list.push({ date: exDate, cashPerShare: Math.round(cash * 10000) / 10000, source: 'finmind' });
          }
        }
        if (list.length > 0) return list;
      }
    }

    // 2. Fallback to Yahoo Finance2 dividend events (also works for VOO / QQQ / TW ETFs)
    const p1 = new Date(`${startDate}T00:00:00Z`);
    const p2 = new Date(new Date(`${end}T00:00:00Z`).getTime() + 2 * 86400 * 1000);
    for (const ticker of toYahooCandidates(clean)) {
      const result = await this._fetchYahooChart(ticker, {
        period1: p1,
        period2: p2,
        interval: '1d',
        events: 'dividends'
      });
      const divs = result && result.events && Array.isArray(result.events.dividends)
        ? result.events.dividends
        : [];
      if (divs.length > 0) {
        const list = divs
          .map((d) => ({
            date: formatDateYMD(d.date),
            cashPerShare: Math.round(Number(d.amount || 0) * 10000) / 10000,
            source: 'yahoo-finance2'
          }))
          .filter((d) => d.date >= startDate && d.date <= end && d.cashPerShare > 0);
        if (list.length > 0) return list;
      }
    }

    return [];
  }

  async lookupPairOnDate(symbol, dateStr, benchmarkSymbol = '0050') {
    const clean = normalizeSymbol(symbol);
    const bench = normalizeSymbol(benchmarkSymbol || '0050');
    const [stockRes, benchRes] = await Promise.all([
      clean ? this.fetchHistoricalPrice(clean, dateStr) : Promise.resolve(null),
      this.fetchHistoricalPrice(bench, dateStr)
    ]);
    return {
      date: dateStr,
      stock: stockRes,
      benchmark: benchRes
    };
  }

  async refreshSymbols(symbols) {
    const unique = [...new Set(symbols.map(normalizeSymbol).filter(Boolean))];
    return Promise.all(unique.map((sym) => this.fetchLatestPrice(sym)));
  }
}

module.exports = { PriceService, POPULAR_TW_STOCKS, normalizeSymbol, isTaiwanCode };