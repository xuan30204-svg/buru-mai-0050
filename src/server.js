'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PortfolioDB } = require('./db');
const {
  computePortfolio,
  computeDailyEquityCurve,
  computeHoldingsBeforeDate,
  estimateStockFee,
  estimateStockTax
} = require('./calculator');
const { PriceService, normalizeSymbol } = require('./priceService');

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'X-DNS-Prefetch-Control': 'off'
};

function safeTokenEqual(a, b) {
  if (!a || !b) return false;
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        aborted = true;
        req.destroy();
        reject(new Error('請求內容超過安全上限 (2MB)'));
      }
    });
    req.on('end', () => {
      if (aborted) return;
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('無效的 JSON 格式'));
      }
    });
    req.on('error', reject);
  });
}

function isValidCalendarDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const y = Number(dateStr.slice(0, 4));
  const m = Number(dateStr.slice(5, 7));
  const d = Number(dateStr.slice(8, 10));
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

function checkChronologicalInventory(txList, targetSymbol) {
  const relevant = txList
    .filter((t) => normalizeSymbol(t.symbol) === targetSymbol && (t.type === 'BUY' || t.type === 'SELL'))
    .sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      const rank = (t) => (t.type === 'BUY' ? 0 : 1);
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      return (a.id || 0) - (b.id || 0);
    });
  let held = 0;
  for (const t of relevant) {
    if (t.type === 'BUY') {
      held += Number(t.shares || 0);
    } else if (t.type === 'SELL') {
      const s = Number(t.shares || 0);
      if (s > held + 1e-6) {
        return `${targetSymbol} 在 ${t.date} 前的可賣庫存為 ${Math.max(0, Math.round(held * 10000) / 10000)} 股，無法賣出 ${s} 股`;
      }
      held -= s;
    }
  }
  return null;
}

function validateTransactionPayload(body, db, excludeTxId = null) {
  const type = String(body.type || '').toUpperCase();
  if (!['BUY', 'SELL', 'DIVIDEND'].includes(type)) {
    return '交易類型必須為 BUY、SELL 或 DIVIDEND';
  }
  const date = String(body.date || '').trim();
  if (!isValidCalendarDate(date)) {
    return '請輸入有效的真實日期 (YYYY-MM-DD)';
  }
  const symbol = normalizeSymbol(body.symbol);
  if (!symbol) {
    return '請輸入股票代號（例如 2330）';
  }

  const fee = Number(body.fee || 0);
  const tax = Number(body.tax || 0);
  if (!Number.isFinite(fee) || fee < 0) return '手續費不可為負數';
  if (!Number.isFinite(tax) || tax < 0) return '證交稅不可為負數';

  if (type === 'BUY' || type === 'SELL') {
    const shares = Number(body.shares);
    const price = Number(body.price);
    const benchPrice = Number(body.benchmark_price);
    if (!Number.isFinite(shares) || shares <= 0) return '股數必須大於 0';
    if (!Number.isFinite(price) || price <= 0) return '成交價格必須大於 0';
    if (!Number.isFinite(benchPrice) || benchPrice <= 0) return '請輸入該交易日基準 ETF 的價格（大於 0）';
  } else if (type === 'DIVIDEND') {
    const cash = Number(body.price || 0);
    const benchDiv = Number(body.benchmark_dividend || 0);
    if (!Number.isFinite(cash) || cash < 0) return '配息金額不可為負數';
    if (!Number.isFinite(benchDiv) || benchDiv < 0) return '基準配息不可為負數';
  }

  // Chronological inventory check for BOTH BUY edits and SELL adds/edits (prevents retroactive oversells!)
  if (type === 'BUY' || type === 'SELL') {
    const existingAll = db.listTransactions();
    const oldTx = excludeTxId != null ? existingAll.find((t) => t.id === excludeTxId) : null;
    const simulated = existingAll.filter((t) => t.id !== excludeTxId);
    simulated.push({
      id: excludeTxId != null ? excludeTxId : Number.MAX_SAFE_INTEGER,
      type,
      date,
      symbol,
      shares: Number(body.shares)
    });

    const errNew = checkChronologicalInventory(simulated, symbol);
    if (errNew) return errNew;

    // If editing changed the symbol of a BUY, verify the old symbol's remaining timeline doesn't oversell
    if (oldTx && normalizeSymbol(oldTx.symbol) !== symbol) {
      const errOld = checkChronologicalInventory(simulated, normalizeSymbol(oldTx.symbol));
      if (errOld) return `修改標的代號會導致原標的超賣：${errOld}`;
    }
  }

  return null;
}

function escapeCsvCell(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function createAppServer(options = {}) {
  const defaultDataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const dbPath = options.dbPath || path.join(defaultDataDir, 'portfolio.db');
  const ownerDb = new PortfolioDB(dbPath);
  const priceService = new PriceService(ownerDb);

  // Persistent secret owner token so the owner can access their own portfolio remotely,
  // while anyone else opening the shared link automatically gets a fresh isolated workspace.
  let ownerToken = options.ownerToken || '';
  if (!ownerToken) {
    if (dbPath !== ':memory:') {
      const tokenPath = path.join(path.dirname(dbPath), 'owner_token.txt');
      try {
        if (fs.existsSync(tokenPath)) {
          ownerToken = fs.readFileSync(tokenPath, 'utf8').trim();
        }
        if (!ownerToken) {
          ownerToken = crypto.randomBytes(12).toString('hex');
          fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
          fs.writeFileSync(tokenPath, ownerToken, 'utf8');
        }
      } catch {
        ownerToken = crypto.randomBytes(12).toString('hex');
      }
    } else {
      ownerToken = crypto.randomBytes(12).toString('hex');
    }
  }

  // Per-browser isolated guest workspace DB handles (LRU capped at 60)
  const workspaceCache = new Map();
  function isTrueLocalhost(req) {
    const host = String(req.headers.host || '').toLowerCase();
    const isLocalHostHeader =
      host.startsWith('127.0.0.1') || host.startsWith('localhost') || host.startsWith('[::1]');
    const hasProxyHeaders = Boolean(
      req.headers['cf-connecting-ip'] ||
        req.headers['cf-ray'] ||
        req.headers['x-forwarded-for'] ||
        req.headers['x-forwarded-host']
    );
    const remote = String(req.socket?.remoteAddress || '');
    const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    return isLocalHostHeader && !hasProxyHeaders && isLoopback;
  }

  function getWorkspaceContext(req, url) {
    const forceGuest =
      req.headers['x-force-guest'] === '1' ||
      url.searchParams.get('share') === '1' ||
      url.searchParams.get('guest') === '1';
    const providedOwnerToken = String(
      req.headers['x-owner-token'] || url.searchParams.get('owner') || ''
    ).trim();

    if (!forceGuest && (isTrueLocalhost(req) || safeTokenEqual(providedOwnerToken, ownerToken))) {
      return { db: ownerDb, isOwner: true, workspaceId: 'owner' };
    }

    const rawWsId = String(req.headers['x-workspace-id'] || url.searchParams.get('ws') || '').trim();
    const wsId = /^ws_[a-zA-Z0-9_-]{8,40}$/.test(rawWsId) ? rawWsId : 'ws_public_default';

    let wsDb = workspaceCache.get(wsId);
    if (!wsDb) {
      if (workspaceCache.size >= 60) {
        const oldestKey = workspaceCache.keys().next().value;
        const oldestDb = workspaceCache.get(oldestKey);
        workspaceCache.delete(oldestKey);
        try {
          oldestDb.close();
        } catch {
          // ignore
        }
      }
      const wsDbPath =
        dbPath === ':memory:'
          ? ':memory:'
          : path.join(path.dirname(dbPath), 'workspaces', `${wsId}.db`);
      wsDb = new PortfolioDB(wsDbPath);
      workspaceCache.set(wsId, wsDb);
    }
    return { db: wsDb, isOwner: false, workspaceId: wsId };
  }

  function getMergedLatestPrices(targetDb, allowedSymbols = null) {
    if (targetDb === ownerDb) return ownerDb.getLatestPrices();
    const shared = ownerDb.getLatestPrices();
    const local = targetDb.getLatestPrices();
    if (!allowedSymbols) return { ...shared, ...local };
    // Privacy protection: guests only see market prices for their own symbols + benchmark (never leak owner's holdings!)
    const allowed = new Set(allowedSymbols.map(normalizeSymbol));
    const filtered = {};
    for (const [sym, val] of Object.entries(shared)) {
      if (allowed.has(sym)) filtered[sym] = val;
    }
    return { ...filtered, ...local };
  }

  // Sliding-window IP rate limiter (180 API requests/min per IP in production)
  const ipRateMap = new Map();
  function checkRateLimit(req) {
    if (options.dbPath === ':memory:') return true;
    const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
    const now = Date.now();
    const entry = ipRateMap.get(ip);
    if (!entry || now - entry.windowStart > 60000) {
      if (ipRateMap.size > 5000) ipRateMap.clear();
      ipRateMap.set(ip, { windowStart: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= 180;
  }

  // 3-minute in-memory cache for top market ticker strip
  let tickerCache = { ts: 0, items: [] };
  // 15-minute in-memory cache for ETF vs 0050 Arena rankings (keyed by range)
  const etfArenaCache = new Map();

  const ETF_ARENA_LIST = [
    // 主動型 ETF (10)
    { symbol: '00980A', name: '主動野村臺灣優選', category: '主動型' },
    { symbol: '00981A', name: '主動統一台股增長', category: '主動型' },
    { symbol: '00982A', name: '主動群益台灣強棒', category: '主動型' },
    { symbol: '00983A', name: '主動中信ARK創新', category: '主動型' },
    { symbol: '00984A', name: '主動安聯台灣高息', category: '主動型' },
    { symbol: '00985A', name: '主動野村台灣50', category: '主動型' },
    { symbol: '00990A', name: '主動元大AI新經濟', category: '主動型' },
    { symbol: '00991A', name: '主動復華未來50', category: '主動型' },
    { symbol: '00992A', name: '主動群益科技創新', category: '主動型' },
    { symbol: '00995A', name: '主動中信台灣卓越', category: '主動型' },
    // 市值大盤 (8)
    { symbol: '006208', name: '富邦台50', category: '市值大盤' },
    { symbol: '00922', name: '國泰台灣領袖50', category: '市值大盤' },
    { symbol: '00923', name: '群益台ESG低碳50', category: '市值大盤' },
    { symbol: '00850', name: '元大臺灣ESG永續', category: '市值大盤' },
    { symbol: '00692', name: '富邦公司治理', category: '市值大盤' },
    { symbol: '00905', name: 'FT臺灣Smart', category: '市值大盤' },
    { symbol: '00733', name: '富邦臺灣中小', category: '市值大盤' },
    { symbol: '0051', name: '元大中型100', category: '市值大盤' },
    // 科技半導體 (9)
    { symbol: '0052', name: '富邦科技', category: '科技半導體' },
    { symbol: '00881', name: '國泰台灣5G+', category: '科技半導體' },
    { symbol: '00891', name: '中信關鍵半導體', category: '科技半導體' },
    { symbol: '00892', name: '富邦台灣半導體', category: '科技半導體' },
    { symbol: '00927', name: '群益半導體收益', category: '科技半導體' },
    { symbol: '00935', name: '野村臺灣新科技50', category: '科技半導體' },
    { symbol: '00947', name: '台新臺灣IC設計', category: '科技半導體' },
    { symbol: '0053', name: '元大電子', category: '科技半導體' },
    { symbol: '00894', name: '中信小資高價30', category: '科技半導體' },
    // 高股息 (11)
    { symbol: '0056', name: '元大高股息', category: '高股息' },
    { symbol: '00878', name: '國泰永續高股息', category: '高股息' },
    { symbol: '00919', name: '群益台灣精選高息', category: '高股息' },
    { symbol: '00929', name: '復華台灣科技優息', category: '高股息' },
    { symbol: '00713', name: '元大台灣高息低波', category: '高股息' },
    { symbol: '00915', name: '凱基優選高股息30', category: '高股息' },
    { symbol: '00918', name: '大華優利高填息30', category: '高股息' },
    { symbol: '00940', name: '元大台灣價值高息', category: '高股息' },
    { symbol: '00939', name: '統一台灣高息動能', category: '高股息' },
    { symbol: '00900', name: '富邦特選高股息30', category: '高股息' },
    { symbol: '00934', name: '中信成長高股息', category: '高股息' },
    // 美股海外 (7)
    { symbol: '00757', name: '統一FANG+', category: '美股海外' },
    { symbol: '00662', name: '富邦NASDAQ', category: '美股海外' },
    { symbol: '00646', name: '元大S&P500', category: '美股海外' },
    { symbol: '00830', name: '國泰費城半導體', category: '美股海外' },
    { symbol: '00924', name: '復華S&P500成長', category: '美股海外' },
    { symbol: '00893', name: '國泰智能電動車', category: '美股海外' },
    { symbol: '00762', name: '元大全球AI', category: '美股海外' },
    // 債券型 (5)
    { symbol: '00679B', name: '元大美債20年', category: '債券型' },
    { symbol: '00687B', name: '國泰20年美債', category: '債券型' },
    { symbol: '00937B', name: '群益ESG投等債20+', category: '債券型' },
    { symbol: '00720B', name: '元大投資級公司債', category: '債券型' },
    { symbol: '00772B', name: '中信高評級公司債', category: '債券型' }
  ];

  async function runAutoDividendSync(targetDb) {
    // Never auto-generate real dividend ledger entries for DEMO sample trades
    const transactions = targetDb
      .listTransactions()
      .filter((t) => !String(t.source_key || '').startsWith('DEMO:'));
    const settings = targetDb.getSettings();
    const benchSym = normalizeSymbol(settings.benchmark_symbol || '0050');
    if (transactions.length === 0) return { addedCount: 0, details: [] };

    const today = new Date().toISOString().slice(0, 10);
    const firstDateBySymbol = {};
    let earliestOverall = today;
    for (const t of transactions) {
      if (t.type !== 'BUY') continue;
      if (!firstDateBySymbol[t.symbol] || t.date < firstDateBySymbol[t.symbol]) {
        firstDateBySymbol[t.symbol] = t.date;
      }
      if (t.date < earliestOverall) earliestOverall = t.date;
    }

    let addedCount = 0;
    const details = [];

    for (const [sym, startDate] of Object.entries(firstDateBySymbol)) {
      const divs = await priceService.fetchDividendsInRange(sym, startDate, today);
      for (const d of divs) {
        const sourceKey = `AUTO_DIV:${sym}:${d.date}`;
        if (targetDb.getTransactionBySourceKey(sourceKey)) continue;
        const held = computeHoldingsBeforeDate(transactions, d.date, settings);
        const shares = held.bySymbol[sym] || 0;
        if (shares > 0) {
          const cash = Math.round(shares * d.cashPerShare);
          if (cash > 0) {
            targetDb.addTransaction({
              type: 'DIVIDEND',
              date: d.date,
              symbol: sym,
              name: priceService.getKnownName(sym) || sym,
              shares: 0,
              price: cash,
              benchmark_dividend: 0,
              tag: '自動配息',
              note: `自動偵測配息 (${d.cashPerShare}元/股 × ${Math.round(shares)}股, ${d.source})`,
              source_key: sourceKey
            }, true);
            addedCount++;
            details.push(`${d.date} ${sym} 配息 NT$${cash}`);
          }
        }
      }
    }

    const benchDivs = await priceService.fetchDividendsInRange(benchSym, earliestOverall, today);
    for (const d of benchDivs) {
      const sourceKey = `AUTO_BENCH_DIV:${benchSym}:${d.date}`;
      if (targetDb.getTransactionBySourceKey(sourceKey)) continue;
      const held = computeHoldingsBeforeDate(transactions, d.date, settings);
      if (held.totalBenchmarkShares > 0) {
        const benchCash = Math.round(held.totalBenchmarkShares * d.cashPerShare);
        if (benchCash > 0) {
          targetDb.addTransaction({
            type: 'DIVIDEND',
            date: d.date,
            symbol: benchSym,
            name: priceService.getKnownName(benchSym) || benchSym,
            shares: 0,
            price: 0,
            benchmark_dividend: benchCash,
            tag: '自動配息',
            note: `自動偵測基準 ${benchSym} 配息 (${d.cashPerShare}元/股 × ${held.totalBenchmarkShares.toFixed(2)}股, ${d.source})`,
            source_key: sourceKey
          }, true);
          addedCount++;
          details.push(`${d.date} 基準 ${benchSym} 配息 NT$${benchCash}`);
        }
      }
    }

    targetDb.updateSettings({ last_dividend_sync: new Date().toISOString() });
    if (addedCount > 0) targetDb.createAutoBackup();
    return { addedCount, details };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = req.method;

      // Lightweight health check endpoint for UptimeRobot / Render keep-alive (exempt from rate limit)
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, { ok: true, service: 'buru-mai-0050', ts: Date.now() });
      }

      if (pathname.startsWith('/api/') && !checkRateLimit(req)) {
        return sendJson(res, 429, { error: '請求過於頻繁，請稍候再試' });
      }
      const { db, isOwner } = getWorkspaceContext(req, url);

      // --- Popular Taiwan ETFs vs 0050 Arena (Top-20 Monthly Volume Default + User Custom Checklist + Active ETFs) ---
      if (pathname === '/api/etf-arena' && method === 'GET') {
        const range = String(url.searchParams.get('range') || '1y').toLowerCase();
        const settings = db.getSettings();
        const mode = String(url.searchParams.get('mode') || settings.etf_arena_mode || 'top20').toLowerCase();
        const force = url.searchParams.get('force') === '1';
        const customSyms = Array.isArray(settings.custom_etf_list) ? settings.custom_etf_list.map(normalizeSymbol).filter(Boolean) : [];
        const cacheKey = `${range}:${mode}:${mode === 'custom' ? customSyms.join(',') : ''}`;
        const nowMs = Date.now();
        const cachedEntry = etfArenaCache.get(cacheKey);
        if (!force && cachedEntry && nowMs - cachedEntry.ts < 15 * 60 * 1000) {
          return sendJson(res, 200, { ...cachedEntry.data, catalog: ETF_ARENA_LIST, customList: customSyms, cached: true });
        }

        const end = new Date();
        const start = new Date(end);
        if (range === '3m') start.setMonth(start.getMonth() - 3);
        else if (range === '6m') start.setMonth(start.getMonth() - 6);
        else if (range === 'ytd') start.setMonth(0, 1);
        else if (range === '3y') start.setFullYear(start.getFullYear() - 3);
        else start.setFullYear(start.getFullYear() - 1);

        const toYMD = (d) =>
          `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const startDate = toYMD(start);
        const endDate = toYMD(end);

        // Fetch 1-month volume via raw Yahoo chart (20 trading days) for Top-20 monthly volume ranking
        const calcTotalReturn = async (sym) => {
          const [hist, divs, volChart] = await Promise.all([
            priceService.fetchDailyHistory(sym, startDate, endDate),
            priceService.fetchDividendsInRange(sym, startDate, endDate),
            priceService._fetchYahooChart(`${sym}.TW`, {
              period1: new Date(Date.now() - 32 * 86400 * 1000),
              period2: new Date(),
              interval: '1d'
            }).then((r) =>
              r ||
              priceService._fetchYahooChart(`${sym}.TWO`, {
                period1: new Date(Date.now() - 32 * 86400 * 1000),
                period2: new Date(),
                interval: '1d'
              })
            )
          ]);
          const bars = (hist && hist.bars) || [];
          if (bars.length < 2) return null;

          let monthlyVolumeShares = 0;
          if (volChart && Array.isArray(volChart.quotes)) {
            for (const q of volChart.quotes.slice(-22)) {
              monthlyVolumeShares += Number(q.volume || 0);
            }
          }
          const monthlyVolumeLots = Math.round(monthlyVolumeShares / 1000); // 張

          // Detect unadjusted Taiwan ETF stock splits (impossible >40% 1-day drop given TW ±10% daily limit)
          let splitFactor = 1;
          for (let i = 1; i < bars.length; i++) {
            const ratio = bars[i].close / bars[i - 1].close;
            if (ratio > 0 && ratio < 0.58) {
              const estSplit = Math.round(bars[i - 1].close / bars[i].close);
              if (estSplit >= 2 && estSplit <= 20) splitFactor *= estSplit;
            }
          }

          const first = bars[0];
          const last = bars[bars.length - 1];
          const adjFirstClose = first.close / splitFactor;
          const divSum = (divs || [])
            .filter((d) => d.date > first.date && d.date <= last.date)
            .reduce((acc, d) => acc + Number(d.cashPerShare || 0), 0);
          const priceRet = ((last.close - adjFirstClose) / adjFirstClose) * 100;
          const divRet = (divSum / adjFirstClose) * 100;
          const totalRet = priceRet + divRet;
          return {
            startDate: first.date,
            endDate: last.date,
            startPrice: Math.round(adjFirstClose * 100) / 100,
            endPrice: last.close,
            divSum: Math.round(divSum * 100) / 100,
            priceReturnPct: Math.round(priceRet * 100) / 100,
            divReturnPct: Math.round(divRet * 100) / 100,
            totalReturnPct: Math.round(totalRet * 100) / 100,
            monthlyVolumeLots
          };
        };

        const benchStats = await calcTotalReturn('0050');
        if (!benchStats) {
          return sendJson(res, 503, { error: '目前無法取得 0050 歷史報價，請稍後再試' });
        }

        // Determine target ETF list based on mode
        const catalogMap = new Map(ETF_ARENA_LIST.map((x) => [x.symbol, x]));
        let targetList = ETF_ARENA_LIST;
        if (mode === 'custom' && customSyms.length > 0) {
          targetList = customSyms
            .filter((s) => s !== '0050')
            .map((s) => {
              if (catalogMap.has(s)) return catalogMap.get(s);
              const knownName = priceService.getKnownName(s) || s;
              const cat = /A$/.test(s) || knownName.includes('主動') ? '主動型' : /B$/.test(s) ? '債券型' : '自選';
              return { symbol: s, name: knownName, category: cat };
            });
        }

        // Fetch in batches of 10
        const results = [];
        for (let i = 0; i < targetList.length; i += 10) {
          const chunk = targetList.slice(i, i + 10);
          const chunkRes = await Promise.all(
            chunk.map(async (item) => {
              const st = await calcTotalReturn(item.symbol);
              if (!st) return null;
              const diffStartDays =
                (new Date(`${st.startDate}T00:00:00Z`) - new Date(`${benchStats.startDate}T00:00:00Z`)) / 86400000;
              const alphaPct = Math.round((st.totalReturnPct - benchStats.totalReturnPct) * 100) / 100;
              return {
                symbol: item.symbol,
                name: item.name,
                category: item.category,
                ...st,
                partialPeriod: diffStartDays > 25,
                alphaPct,
                beat0050: alphaPct > 0
              };
            })
          );
          results.push(...chunkRes);
        }

        let items = results.filter(Boolean);
        // In default 'top20' mode, select the Top 20 by monthly trading volume first, then sort by Alpha vs 0050!
        if (mode === 'top20' && items.length > 20) {
          items.sort((a, b) => (b.monthlyVolumeLots || 0) - (a.monthlyVolumeLots || 0));
          items = items.slice(0, 20);
        }
        items.sort((a, b) => b.alphaPct - a.alphaPct);

        const winCount = items.filter((x) => x.beat0050).length;
        const loseCount = items.length - winCount;

        const payload = {
          range,
          mode,
          startDate: benchStats.startDate,
          endDate: benchStats.endDate,
          benchmark: { symbol: '0050', name: '元大台灣50', ...benchStats },
          winCount,
          loseCount,
          items,
          catalog: ETF_ARENA_LIST,
          customList: customSyms
        };
        etfArenaCache.set(cacheKey, { ts: nowMs, data: payload });
        return sendJson(res, 200, { ...payload, cached: false });
      }

      // --- Live Market Ticker Strip (Bloomberg / Yahoo Finance / 鉅亨網 Style) ---
      if (pathname === '/api/market/ticker' && method === 'GET') {
        const now = Date.now();
        const force = url.searchParams.get('force') === '1';
        if (!force && now - tickerCache.ts < 180000 && tickerCache.items.length > 0) {
          return sendJson(res, 200, { items: tickerCache.items, cached: true });
        }

        const settings = db.getSettings();
        const benchSym = normalizeSymbol(settings.benchmark_symbol || '0050');
        // Keep top ticker clean & privacy-safe: only TAIEX + active benchmark ETF
        const targetSyms = [...new Set(['^TWII', benchSym])];

        const items = await Promise.all(
          targetSyms.map(async (sym) => {
            const label = sym === '^TWII' ? '台灣加權' : priceService.getKnownName(sym) || sym;
            const end = new Date().toISOString().slice(0, 10);
            const start = new Date(Date.now() - 12 * 86400 * 1000).toISOString().slice(0, 10);
            const hist = await priceService.fetchDailyHistory(sym, start, end);
            const bars = (hist && hist.bars) || [];
            if (bars.length >= 2) {
              const last = bars[bars.length - 1];
              const prev = bars[bars.length - 2];
              const diff = Math.round((last.close - prev.close) * 100) / 100;
              const pct = prev.close > 0 ? Math.round((diff / prev.close) * 10000) / 100 : 0;
              if (sym === benchSym && last.close > 0) {
                ownerDb.upsertLatestPrice(sym, last.close, label, last.date, 'yahoo');
              }
              return { symbol: sym, name: label, price: last.close, change: diff, changePct: pct };
            }
            const latest = getMergedLatestPrices(db)[sym];
            return {
              symbol: sym,
              name: label,
              price: latest ? Number(latest.price) : 0,
              change: 0,
              changePct: 0
            };
          })
        );

        const validItems = items.filter((x) => x.price > 0);
        tickerCache = { ts: now, items: validItems };
        return sendJson(res, 200, { items: validItems, cached: false });
      }

      // --- Full Taiwan Stock & ETF Directory (3,199+ tickers) ---
      if (pathname === '/api/stocks/directory' && method === 'GET') {
        if (options.dbPath !== ':memory:' && priceService.getFullStockDirectory().length < 500) {
          await priceService.ensureFullDirectoryAsync();
        }
        const list = priceService.getFullStockDirectory();
        return sendJson(res, 200, { count: list.length, stocks: list });
      }

      // --- Portfolio Overview ---
      if (pathname === '/api/portfolio' && method === 'GET') {
        const transactions = db.listTransactions();
        const settings = db.getSettings();
        const benchSym = normalizeSymbol(settings.benchmark_symbol || '0050');
        const guestSymbols = [benchSym, ...transactions.map((t) => t.symbol)];
        const latestPrices = isOwner ? getMergedLatestPrices(db) : getMergedLatestPrices(db, guestSymbols);
        const portfolio = computePortfolio(transactions, latestPrices, settings);
        const hasDemoData = transactions.some((t) => String(t.source_key || '').startsWith('DEMO:'));
        return sendJson(res, 200, {
          ...portfolio,
          transactions: [...transactions].reverse(),
          latestPrices,
          directoryCount: priceService.getFullStockDirectory().length,
          autoBackupsCount: db.listAutoBackups().length,
          hasDemoData,
          workspaceMode: isOwner ? 'owner' : 'guest'
        });
      }

      // --- Transactions CRUD ---
      if (pathname === '/api/transactions' && method === 'POST') {
        const body = await readJsonBody(req);
        const err = validateTransactionPayload(body, db);
        if (err) return sendJson(res, 400, { error: err });

        const symbol = normalizeSymbol(body.symbol);
        const name = String(body.name || '').trim() || priceService.getKnownName(symbol) || symbol;
        const created = db.addTransaction({ ...body, symbol, name });

        // Hands-free background dividend detection if buying/selling historical dates
        if ((created.type === 'BUY' || created.type === 'SELL') && options.dbPath !== ':memory:') {
          runAutoDividendSync(db).catch(() => {});
        }
        return sendJson(res, 201, created);
      }

      // --- Batch CSV Import (with Auto Benchmark Price Lookup) ---
      if (pathname === '/api/transactions/batch' && method === 'POST') {
        const body = await readJsonBody(req);
        const rows = Array.isArray(body.rows) ? body.rows : [];
        if (rows.length === 0) {
          return sendJson(res, 400, { error: '沒有可匯入的交易資料' });
        }

        const settings = db.getSettings();
        const benchSym = normalizeSymbol(settings.benchmark_symbol || '0050');

        // Sort chronologically so BUY happens before SELL
        const sortedRows = [...rows].sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
        let imported = 0;
        const errors = [];

        for (let i = 0; i < sortedRows.length; i++) {
          const r = sortedRows[i];
          const typeRaw = String(r.type || 'BUY').trim().toUpperCase();
          const type =
            typeRaw === '買入' || typeRaw === '買' ? 'BUY'
            : typeRaw === '賣出' || typeRaw === '賣' ? 'SELL'
            : typeRaw === '配息' ? 'DIVIDEND'
            : typeRaw;
          const date = String(r.date || '').trim().replace(/\//g, '-');
          const symbol = normalizeSymbol(r.symbol);
          const shares = Number(r.shares || 0);
          const price = Number(r.price || 0);
          let benchPrice = Number(r.benchmark_price || 0);

          if ((type === 'BUY' || type === 'SELL') && benchPrice <= 0 && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
            const looked = await priceService.fetchHistoricalPrice(benchSym, date);
            if (looked.ok && looked.price > 0) benchPrice = looked.price;
          }

          const amount = shares * price;
          const fee = r.fee !== undefined && r.fee !== '' ? Number(r.fee) : (type === 'DIVIDEND' ? 0 : estimateStockFee(amount, settings));
          const tax = r.tax !== undefined && r.tax !== '' ? Number(r.tax) : (type === 'SELL' ? estimateStockTax(amount, settings, symbol.startsWith('00')) : 0);

          const candidate = {
            type,
            date,
            symbol,
            name: String(r.name || '').trim() || priceService.getKnownName(symbol) || symbol,
            shares,
            price,
            fee,
            tax,
            benchmark_price: benchPrice,
            benchmark_dividend: Number(r.benchmark_dividend || 0),
            tag: String(r.tag || '').trim(),
            note: String(r.note || '').trim()
          };

          const err = validateTransactionPayload(candidate, db);
          if (err) {
            errors.push(`第 ${i + 1} 筆 (${date} ${symbol}): ${err}`);
            continue;
          }
          db.addTransaction(candidate, true);
          imported++;
        }

        if (imported > 0) {
          db.createAutoBackup();
          if (options.dbPath !== ':memory:') {
            runAutoDividendSync(db).catch(() => {});
          }
        }
        return sendJson(res, 200, { imported, failed: errors.length, errors: errors.slice(0, 10) });
      }

      if (pathname === '/api/import/csv-template' && method === 'GET') {
        const headers = ['date', 'type', 'symbol', 'name', 'shares', 'price', 'benchmark_price', 'tag', 'note'];
        const sample = [
          ['2025-01-10', 'BUY', '2330', '台積電', '1000', '1080', '', 'AI題材', '留白基準價會自動查詢當日0050'],
          ['2025-03-15', 'SELL', '2330', '台積電', '500', '1150', '', 'AI題材', '部分獲利了結']
        ];
        const csv = '\uFEFF' + [headers, ...sample].map((r) => r.map(escapeCsvCell).join(',')).join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="stock-vs-0050-import-template.csv"'
        });
        return res.end(csv);
      }

      const txIdMatch = pathname.match(/^\/api\/transactions\/(\d+)$/);
      if (txIdMatch) {
        const id = Number(txIdMatch[1]);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const err = validateTransactionPayload(body, db, id);
          if (err) return sendJson(res, 400, { error: err });
          const symbol = normalizeSymbol(body.symbol);
          const name = String(body.name || '').trim() || priceService.getKnownName(symbol) || symbol;
          const updated = db.updateTransaction(id, { ...body, symbol, name });
          if (!updated) return sendJson(res, 404, { error: '找不到該筆交易紀錄' });
          return sendJson(res, 200, updated);
        }
        if (method === 'DELETE') {
          const allTx = db.listTransactions();
          const target = allTx.find((t) => t.id === id);
          if (!target) return sendJson(res, 404, { error: '找不到該筆交易紀錄' });
          if (target.type === 'BUY') {
            const remaining = allTx.filter((t) => t.id !== id);
            const invErr = checkChronologicalInventory(remaining, normalizeSymbol(target.symbol));
            if (invErr) {
              return sendJson(res, 400, { error: `無法刪除此買入紀錄，因為後續已有賣出紀錄依賴此庫存（${invErr}）` });
            }
          }
          const ok = db.deleteTransaction(id);
          if (!ok) return sendJson(res, 404, { error: '找不到該筆交易紀錄' });
          return sendJson(res, 200, { deleted: true, id });
        }
      }

      // --- What-If Historical Backtester (Lump Sum / Monthly DCA / Dip-Buying + Optional DRIP + Optional 2nd Symbol PK) ---
      if (pathname === '/api/backtest' && method === 'GET') {
        const symbol = normalizeSymbol(url.searchParams.get('symbol') || '2330');
        const symbol2Raw = normalizeSymbol(url.searchParams.get('symbol2') || '');
        const symbol2 = symbol2Raw && symbol2Raw !== symbol ? symbol2Raw : '';
        const startDate = String(url.searchParams.get('startDate') || '2025-01-02').trim();
        const today = new Date().toISOString().slice(0, 10);
        const endDate = String(url.searchParams.get('endDate') || today).trim() || today;
        const amount = Math.max(1000, Number(url.searchParams.get('amount') || 100000));
        const modeRaw = String(url.searchParams.get('mode') || 'lump').toLowerCase();
        const mode = modeRaw === 'dca' ? 'dca' : modeRaw === 'dip' ? 'dip' : 'lump';
        const dcaDay = Math.min(28, Math.max(1, Math.floor(Number(url.searchParams.get('dcaDay') || 6))));
        const dipPct = Math.min(40, Math.max(3, Number(url.searchParams.get('dipPct') || 10)));
        const reinvest = url.searchParams.get('reinvest') === '1' || url.searchParams.get('reinvest') === 'true';
        const settings = db.getSettings();
        const benchSym = normalizeSymbol(settings.benchmark_symbol || '0050');

        if (!isValidCalendarDate(startDate) || !isValidCalendarDate(endDate)) {
          return sendJson(res, 400, { error: '請提供有效的開始與結束日期 (YYYY-MM-DD)' });
        }
        if (startDate >= endDate) {
          return sendJson(res, 400, { error: '結束日期必須晚於買入日期' });
        }

        const fetches = [
          priceService.fetchDailyHistory(symbol, startDate, endDate),
          priceService.fetchDailyHistory(benchSym, startDate, endDate),
          priceService.fetchDividendsInRange(symbol, startDate, endDate),
          priceService.fetchDividendsInRange(benchSym, startDate, endDate)
        ];
        if (symbol2) {
          fetches.push(
            priceService.fetchDailyHistory(symbol2, startDate, endDate),
            priceService.fetchDividendsInRange(symbol2, startDate, endDate)
          );
        }
        const [stockHist, benchHist, stockDivs, benchDivs, stock2Hist, stock2Divs] = await Promise.all(fetches);

        const sBars = (stockHist && stockHist.bars) || [];
        const bBars = (benchHist && benchHist.bars) || [];
        const s2Bars = symbol2 ? ((stock2Hist && stock2Hist.bars) || []) : [];
        if (sBars.length < 2 || bBars.length < 2) {
          return sendJson(res, 400, {
            error: `無法取得 ${symbol} 或 ${benchSym} 在 ${startDate} 至 ${endDate} 的完整區間行情，請嘗試調整日期範圍。`
          });
        }
        if (symbol2 && s2Bars.length < 2) {
          return sendJson(res, 400, {
            error: `無法取得第 2 檔標的 ${symbol2} 在此區間的行情，請確認代號或日期範圍。`
          });
        }

        let effectiveStart = sBars[0].date > bBars[0].date ? sBars[0].date : bBars[0].date;
        if (symbol2 && s2Bars[0].date > effectiveStart) effectiveStart = s2Bars[0].date;

        const sFiltered = sBars.filter((b) => b.date >= effectiveStart);
        const bFiltered = bBars.filter((b) => b.date >= effectiveStart);
        const s2Filtered = symbol2 ? s2Bars.filter((b) => b.date >= effectiveStart) : [];
        if (sFiltered.length < 2 || bFiltered.length < 2 || (symbol2 && s2Filtered.length < 2)) {
          return sendJson(res, 400, {
            error: `無法取得重疊區間行情，請調整日期範圍。`
          });
        }

        const sStart = sFiltered[0];
        const sEnd = sFiltered[sFiltered.length - 1];
        const bStart = bFiltered[0];
        const bEnd = bFiltered[bFiltered.length - 1];
        const s2Start = symbol2 ? s2Filtered[0] : null;
        const s2End = symbol2 ? s2Filtered[s2Filtered.length - 1] : null;

        const sMap = new Map(sFiltered.map((b) => [b.date, b.close]));
        const bMap = new Map(bFiltered.map((b) => [b.date, b.close]));
        const s2Map = symbol2 ? new Map(s2Filtered.map((b) => [b.date, b.close])) : null;
        const sDivMap = new Map(stockDivs.filter((d) => d.date >= effectiveStart).map((d) => [d.date, d.cashPerShare]));
        const bDivMap = new Map(benchDivs.filter((d) => d.date >= effectiveStart).map((d) => [d.date, d.cashPerShare]));
        const s2DivMap = symbol2
          ? new Map((stock2Divs || []).filter((d) => d.date >= effectiveStart).map((d) => [d.date, d.cashPerShare]))
          : null;
        const dates = [...new Set([...sMap.keys(), ...bMap.keys(), ...(s2Map ? s2Map.keys() : [])])].sort();

        let totalInvested = 0;
        let stockShares = 0;
        let benchShares = 0;
        let stock2Shares = 0;
        let stockDivTotal = 0;
        let benchDivTotal = 0;
        let stock2DivTotal = 0;
        let stockDivCash = 0;
        let benchDivCash = 0;
        let stock2DivCash = 0;
        // Dip-buying strategy state (monthly reserve cash deployed when price drops >= dipPct% from running peak)
        let stockCashPool = 0;
        let benchCashPool = 0;
        let stock2CashPool = 0;
        let stockPeak = sStart.close;
        let benchPeak = bStart.close;
        let stock2Peak = s2Start ? s2Start.close : 0;
        let stockDipBuys = 0;
        let benchDipBuys = 0;
        let stock2DipBuys = 0;

        let contributionCount = 0;
        let lastContribMonth = '';
        let lastS = sStart.close;
        let lastB = bStart.close;
        let lastS2 = s2Start ? s2Start.close : 0;
        const series = [];
        const dipFactor = 1 - dipPct / 100;

        for (let i = 0; i < dates.length; i++) {
          const dt = dates[i];
          if (sMap.has(dt)) lastS = sMap.get(dt);
          if (bMap.has(dt)) lastB = bMap.get(dt);
          if (s2Map && s2Map.has(dt)) lastS2 = s2Map.get(dt);

          // Credit dividends strictly for shares held BEFORE ex-dividend date (cash OR DRIP compound)
          if (sDivMap.has(dt) && stockShares > 0) {
            const divCash = stockShares * sDivMap.get(dt);
            stockDivTotal += divCash;
            if (reinvest && lastS > 0) stockShares += divCash / lastS;
            else stockDivCash += divCash;
          }
          if (bDivMap.has(dt) && benchShares > 0) {
            const divCash = benchShares * bDivMap.get(dt);
            benchDivTotal += divCash;
            if (reinvest && lastB > 0) benchShares += divCash / lastB;
            else benchDivCash += divCash;
          }
          if (s2DivMap && s2DivMap.has(dt) && stock2Shares > 0) {
            const divCash = stock2Shares * s2DivMap.get(dt);
            stock2DivTotal += divCash;
            if (reinvest && lastS2 > 0) stock2Shares += divCash / lastS2;
            else stock2DivCash += divCash;
          }

          // Invest cash: Lump sum invests once on first trading day;
          // DCA invests on the first trading day of each month on or after dcaDay (1-28),
          // or falls back to the last trading day of that month if dcaDay falls on a month-end weekend/holiday.
          // Dip mode deposits monthly cash into reserve pool and buys whenever price drops >= dipPct% from peak.
          const ym = dt.slice(0, 7);
          const dayOfMonth = Number(dt.slice(8, 10));
          const isLastTradingDayOfMonth = i === dates.length - 1 || dates[i + 1].slice(0, 7) !== ym;
          const isMonthlyDepositDay = ym !== lastContribMonth && (dayOfMonth >= dcaDay || isLastTradingDayOfMonth);

          if (mode === 'lump' && i === 0) {
            lastContribMonth = ym;
            totalInvested += amount;
            stockShares += amount / lastS;
            benchShares += amount / lastB;
            if (symbol2 && lastS2 > 0) stock2Shares += amount / lastS2;
            contributionCount++;
          } else if (mode === 'dca' && isMonthlyDepositDay) {
            lastContribMonth = ym;
            totalInvested += amount;
            stockShares += amount / lastS;
            benchShares += amount / lastB;
            if (symbol2 && lastS2 > 0) stock2Shares += amount / lastS2;
            contributionCount++;
          } else if (mode === 'dip') {
            if (isMonthlyDepositDay) {
              lastContribMonth = ym;
              totalInvested += amount;
              stockCashPool += amount;
              benchCashPool += amount;
              if (symbol2) stock2CashPool += amount;
              contributionCount++;
            }
            if (lastS > stockPeak) stockPeak = lastS;
            if (lastB > benchPeak) benchPeak = lastB;
            if (symbol2 && lastS2 > stock2Peak) stock2Peak = lastS2;

            if (stockCashPool > 0 && lastS > 0 && lastS <= stockPeak * dipFactor) {
              stockShares += stockCashPool / lastS;
              stockCashPool = 0;
              stockPeak = lastS;
              stockDipBuys++;
            }
            if (benchCashPool > 0 && lastB > 0 && lastB <= benchPeak * dipFactor) {
              benchShares += benchCashPool / lastB;
              benchCashPool = 0;
              benchPeak = lastB;
              benchDipBuys++;
            }
            if (symbol2 && stock2CashPool > 0 && lastS2 > 0 && lastS2 <= stock2Peak * dipFactor) {
              stock2Shares += stock2CashPool / lastS2;
              stock2CashPool = 0;
              stock2Peak = lastS2;
              stock2DipBuys++;
            }
          }

          if (totalInvested > 0) {
            const sVal = stockShares * lastS + stockDivCash + stockCashPool;
            const bVal = benchShares * lastB + benchDivCash + benchCashPool;
            const pt = {
              date: dt,
              stockReturnPct: Math.round(((sVal / totalInvested - 1) * 100) * 100) / 100,
              benchReturnPct: Math.round(((bVal / totalInvested - 1) * 100) * 100) / 100
            };
            if (symbol2) {
              const s2Val = stock2Shares * lastS2 + stock2DivCash + stock2CashPool;
              pt.stock2ReturnPct = Math.round(((s2Val / totalInvested - 1) * 100) * 100) / 100;
            }
            series.push(pt);
          }
        }

        const stockEndVal = stockShares * sEnd.close + stockDivCash + stockCashPool;
        const benchEndVal = benchShares * bEnd.close + benchDivCash + benchCashPool;
        const stockProfit = stockEndVal - totalInvested;
        const benchProfit = benchEndVal - totalInvested;
        const stockReturnPct = totalInvested > 0 ? (stockProfit / totalInvested) * 100 : 0;
        const benchReturnPct = totalInvested > 0 ? (benchProfit / totalInvested) * 100 : 0;
        const alphaAmount = stockProfit - benchProfit;
        const alphaPct = stockReturnPct - benchReturnPct;

        // Compute Max Drawdown (MDD) & Annualized Sharpe Ratio from series
        const calcRiskFromSeries = (key) => {
          let peak = 100;
          let maxDD = 0;
          const rets = [];
          let prevW = null;
          for (const pt of series) {
            const w = 100 + Number(pt[key] || 0);
            if (w > peak) peak = w;
            if (peak > 0) {
              const dd = ((peak - w) / peak) * 100;
              if (dd > maxDD) maxDD = dd;
            }
            if (prevW != null && prevW > 0 && w > 0) {
              rets.push((w - prevW) / prevW);
            }
            prevW = w;
          }
          let sharpe = null;
          if (rets.length >= 10) {
            const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
            const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
            const annVol = Math.sqrt(Math.max(0, variance)) * Math.sqrt(252) * 100;
            const annRet = mean * 252 * 100;
            if (annVol > 0.1) sharpe = Math.round(((annRet - 1.5) / annVol) * 100) / 100;
          }
          return { mdd: Math.round(maxDD * 100) / 100, sharpe };
        };
        const sRisk = calcRiskFromSeries('stockReturnPct');
        const bRisk = calcRiskFromSeries('benchReturnPct');
        const s2Risk = symbol2 ? calcRiskFromSeries('stock2ReturnPct') : null;

        let stock2Summary = null;
        if (symbol2 && s2Start && s2End) {
          const s2EndVal = stock2Shares * s2End.close + stock2DivCash + stock2CashPool;
          const s2Profit = s2EndVal - totalInvested;
          const s2ReturnPct = totalInvested > 0 ? (s2Profit / totalInvested) * 100 : 0;
          stock2Summary = {
            symbol: symbol2,
            name: (stock2Hist && stock2Hist.name) || priceService.getKnownName(symbol2) || symbol2,
            startPrice: s2Start.close,
            endPrice: s2End.close,
            shares: Math.round(stock2Shares * 1000) / 1000,
            divTotal: Math.round(stock2DivTotal),
            endVal: Math.round(s2EndVal),
            profit: Math.round(s2Profit),
            returnPct: Math.round(s2ReturnPct * 100) / 100,
            maxDrawdownPct: s2Risk ? s2Risk.mdd : 0,
            sharpe: s2Risk ? s2Risk.sharpe : null,
            dipBuys: stock2DipBuys,
            idleCash: Math.round(stock2CashPool),
            alphaAmount: Math.round(s2Profit - benchProfit),
            alphaPct: Math.round((s2ReturnPct - benchReturnPct) * 100) / 100,
            beatBenchmark: s2Profit > benchProfit
          };
        }

        return sendJson(res, 200, {
          mode,
          dcaDay,
          dipPct,
          reinvest,
          contributionCount,
          symbol,
          name: stockHist.name || priceService.getKnownName(symbol) || symbol,
          stock2: stock2Summary,
          benchmarkSymbol: benchSym,
          startDate: sStart.date,
          endDate: sEnd.date,
          amount,
          totalInvested: Math.round(totalInvested),
          stockStartPrice: sStart.close,
          stockEndPrice: sEnd.close,
          stockShares: Math.round(stockShares * 1000) / 1000,
          stockDivTotal: Math.round(stockDivTotal),
          stockEndVal: Math.round(stockEndVal),
          stockProfit: Math.round(stockProfit),
          stockReturnPct: Math.round(stockReturnPct * 100) / 100,
          stockMaxDrawdownPct: sRisk.mdd,
          stockSharpe: sRisk.sharpe,
          stockDipBuys,
          stockIdleCash: Math.round(stockCashPool),
          benchStartPrice: bStart.close,
          benchEndPrice: bEnd.close,
          benchMaxDrawdownPct: bRisk.mdd,
          benchSharpe: bRisk.sharpe,
          benchDipBuys,
          benchIdleCash: Math.round(benchCashPool),
          benchShares: Math.round(benchShares * 1000) / 1000,
          benchDivTotal: Math.round(benchDivTotal),
          benchEndVal: Math.round(benchEndVal),
          benchProfit: Math.round(benchProfit),
          benchReturnPct: Math.round(benchReturnPct * 100) / 100,
          alphaAmount: Math.round(alphaAmount),
          alphaPct: Math.round(alphaPct * 100) / 100,
          beatBenchmark: stockProfit > benchProfit,
          series
        });
      }

      // --- Demo Data Load / Clear ---
      if (pathname === '/api/demo/load' && method === 'POST') {
        db.deleteBySourceKeyPrefix('DEMO:');
        const demoTxs = [
          { type: 'BUY', date: '2025-01-06', symbol: '2330', name: '台積電', shares: 1000, price: 1095, fee: 936, tax: 0, benchmark_price: 75.5, tag: '核心持股', note: '範例：AI 晶片龍頭長抱', source_key: 'DEMO:1' },
          { type: 'BUY', date: '2025-01-15', symbol: '2317', name: '鴻海', shares: 2000, price: 175, fee: 299, tax: 0, benchmark_price: 73.8, tag: 'AI題材', note: '範例：伺服器組裝波段', source_key: 'DEMO:2' },
          { type: 'BUY', date: '2025-02-10', symbol: '2454', name: '聯發科', shares: 300, price: 1480, fee: 379, tax: 0, benchmark_price: 76.4, tag: '波段操作', note: '範例：旗艦晶片發表前布局', source_key: 'DEMO:3' },
          { type: 'SELL', date: '2025-04-18', symbol: '2317', name: '鴻海', shares: 1000, price: 158, fee: 135, tax: 474, benchmark_price: 71.0, tag: 'AI題材', note: '範例：部分停損控制風險', source_key: 'DEMO:4' },
          { type: 'SELL', date: '2025-05-22', symbol: '2454', name: '聯發科', shares: 300, price: 1620, fee: 415, tax: 1458, benchmark_price: 75.0, tag: '波段操作', note: '範例：達標停利出場', source_key: 'DEMO:5' },
          { type: 'BUY', date: '2025-06-05', symbol: '2382', name: '廣達', shares: 1000, price: 278, fee: 237, tax: 0, benchmark_price: 76.2, tag: 'AI題材', note: '範例：AI 伺服器拉回買進', source_key: 'DEMO:6' },
          { type: 'DIVIDEND', date: '2025-06-18', symbol: '2330', name: '台積電', shares: 0, price: 4500, fee: 0, tax: 0, benchmark_price: 0, benchmark_dividend: 2800, tag: '核心持股', note: '範例：除息現金股利', source_key: 'DEMO:7' },
          { type: 'SELL', date: '2025-08-20', symbol: '2330', name: '台積電', shares: 500, price: 1210, fee: 517, tax: 1815, benchmark_price: 80.5, tag: '核心持股', note: '範例：高檔調節一半鎖住獲利', source_key: 'DEMO:8' }
        ];
        for (const tx of demoTxs) {
          db.addTransaction(tx, true);
        }
        // Only seed fallback demo stock prices when no live price exists; NEVER overwrite live 0050 price!
        const today = new Date().toISOString().slice(0, 10);
        const existingPrices = getMergedLatestPrices(db);
        const demoFallbacks = [
          ['2330', 1245, '台積電'],
          ['2317', 189, '鴻海'],
          ['2382', 312, '廣達']
        ];
        for (const [sym, pr, nm] of demoFallbacks) {
          if (!existingPrices[sym]) db.upsertLatestPrice(sym, pr, nm, today, 'demo');
        }
        return sendJson(res, 200, { ok: true, count: demoTxs.length });
      }

      if (pathname === '/api/demo/clear' && method === 'POST') {
        let deleted = db.deleteBySourceKeyPrefix('DEMO:');
        // Also clean up any orphaned AUTO_DIV / AUTO_BENCH_DIV rows left over from demo holdings
        const remainingBuys = db.listTransactions().filter((t) => t.type === 'BUY');
        if (remainingBuys.length === 0) {
          deleted += db.deleteBySourceKeyPrefix('AUTO_DIV:');
          deleted += db.deleteBySourceKeyPrefix('AUTO_BENCH_DIV:');
        }
        try {
          db.db.prepare(`DELETE FROM latest_prices WHERE source = 'demo'`).run();
        } catch {
          // ignore
        }
        return sendJson(res, 200, { ok: true, deleted });
      }

      if (pathname === '/api/transactions/clear-all' && method === 'POST') {
        const resDel = db.db.prepare('DELETE FROM transactions').run();
        try {
          db.db.prepare(`DELETE FROM latest_prices WHERE source = 'demo'`).run();
        } catch {
          // ignore
        }
        return sendJson(res, 200, { ok: true, deleted: Number(resDel.changes || 0) });
      }

      // --- Price Lookup & Refresh ---
      if (pathname === '/api/price/lookup' && method === 'GET') {
        const symbol = url.searchParams.get('symbol') || '';
        const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
        const settings = db.getSettings();
        const result = await priceService.lookupPairOnDate(symbol, date, settings.benchmark_symbol);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/prices/refresh' && method === 'POST') {
        const transactions = db.listTransactions();
        const settings = db.getSettings();
        const benchSym = normalizeSymbol(settings.benchmark_symbol || '0050');
        const allowed = [benchSym, ...transactions.map((t) => t.symbol)];
        const portfolio = computePortfolio(transactions, isOwner ? getMergedLatestPrices(db) : getMergedLatestPrices(db, allowed), settings);
        const closedSyms = [...new Set(portfolio.closedTrades.map((t) => t.symbol))].slice(0, 12);
        const symbols = [
          ...new Set([
            benchSym,
            ...portfolio.openPositions.map((p) => p.symbol),
            ...closedSyms
          ])
        ];
        const results = await priceService.refreshSymbols(symbols);
        return sendJson(res, 200, { results, latestPrices: isOwner ? getMergedLatestPrices(db) : getMergedLatestPrices(db, allowed) });
      }

      if (pathname === '/api/prices/manual' && method === 'POST') {
        if (!isOwner) return sendJson(res, 403, { error: '此操作僅限管理者使用' });
        const body = await readJsonBody(req);
        const symbol = normalizeSymbol(body.symbol);
        const price = Number(body.price);
        if (!symbol || !Number.isFinite(price) || price <= 0) {
          return sendJson(res, 400, { error: '請提供有效的股票代號與現價' });
        }
        const name = String(body.name || '').trim() || priceService.getKnownName(symbol) || symbol;
        const today = new Date().toISOString().slice(0, 10);
        db.upsertLatestPrice(symbol, price, name, today, 'manual');
        return sendJson(res, 200, { ok: true, symbol, price, name, marketDate: today });
      }

      // --- Daily Continuous Equity Curve ---
      if (pathname === '/api/equity-curve' && method === 'GET') {
        const transactions = db.listTransactions();
        const settings = db.getSettings();
        if (transactions.length === 0) {
          return sendJson(res, 200, { points: [], stockMaxDrawdownPct: 0, benchmarkMaxDrawdownPct: 0 });
        }

        const benchSym = normalizeSymbol(settings.benchmark_symbol || '0050');
        const startDate = transactions[0].date;
        const today = new Date().toISOString().slice(0, 10);
        const symbols = [...new Set([benchSym, ...transactions.filter((t) => t.type === 'BUY').map((t) => t.symbol)])];

        const histories = await Promise.all(
          symbols.map((sym) => priceService.fetchDailyHistory(sym, startDate, today))
        );
        const seriesMap = {};
        for (const h of histories) {
          if (h && h.bars && h.bars.length > 0) {
            seriesMap[h.symbol] = h.bars;
          }
        }
        const curve = computeDailyEquityCurve(transactions, seriesMap, settings);
        return sendJson(res, 200, curve);
      }

      // --- Individual Stock K-Line Chart + Buy/Sell Markers ---
      const stockChartMatch = pathname.match(/^\/api\/stock-chart\/([^/]+)$/);
      if (stockChartMatch && method === 'GET') {
        const symbol = normalizeSymbol(decodeURIComponent(stockChartMatch[1]));
        const allTx = db.listTransactions().filter((t) => t.symbol === symbol && (t.type === 'BUY' || t.type === 'SELL'));
        const today = new Date().toISOString().slice(0, 10);
        const defaultStart = new Date(Date.now() - 180 * 86400 * 1000).toISOString().slice(0, 10);
        let startDate = defaultStart;
        if (allTx.length > 0 && allTx[0].date < startDate) {
          const d = new Date(`${allTx[0].date}T00:00:00Z`);
          d.setUTCDate(d.getUTCDate() - 15);
          startDate = d.toISOString().slice(0, 10);
        }
        const hist = await priceService.fetchDailyHistory(symbol, startDate, today);
        const markers = allTx.map((t) => ({
          id: t.id,
          date: t.date,
          type: t.type,
          shares: t.shares,
          price: t.price,
          note: t.note
        }));
        return sendJson(res, 200, {
          symbol,
          name: priceService.getKnownName(symbol) || hist.name || symbol,
          bars: hist.bars || [],
          markers
        });
      }

      // --- FinMind + Yahoo Auto-Dividend Sync ---
      if (pathname === '/api/dividends/sync' && method === 'POST') {
        const result = await runAutoDividendSync(db);
        return sendJson(res, 200, result);
      }

      // --- Upcoming Ex-Dividend & Payout Forecast for Current Holdings ---
      if (pathname === '/api/dividends/forecast' && method === 'GET') {
        const transactions = db.listTransactions();
        const settings = db.getSettings();
        const benchSym = normalizeSymbol(settings.benchmark_symbol || '0050');
        const allowed = [benchSym, ...transactions.map((t) => t.symbol)];
        const latestPrices = isOwner ? getMergedLatestPrices(db) : getMergedLatestPrices(db, allowed);
        const portfolio = computePortfolio(transactions, latestPrices, settings);
        const openPos = (portfolio.openPositions || []).slice(0, 20);
        if (openPos.length === 0) {
          return sendJson(res, 200, { items: [], estimatedAnnualCash: 0 });
        }

        const now = new Date();
        const todayStr = now.toISOString().slice(0, 10);
        const startStr = new Date(now.getTime() - 400 * 86400 * 1000).toISOString().slice(0, 10);
        const endStr = new Date(now.getTime() + 90 * 86400 * 1000).toISOString().slice(0, 10);
        const cutoff365 = new Date(now.getTime() - 365 * 86400 * 1000).toISOString().slice(0, 10);

        const items = await Promise.all(
          openPos.map(async (p) => {
            const divs = (await priceService.fetchDividendsInRange(p.symbol, startStr, endStr)) || [];
            const sorted = [...divs].sort((a, b) => a.date.localeCompare(b.date));
            const upcoming = sorted.find((d) => d.date >= todayStr);
            const past = sorted.filter((d) => d.date < todayStr);
            const lastDiv = past.length > 0 ? past[past.length - 1] : null;
            const past12m = past.filter((d) => d.date >= cutoff365);
            const annualPerShare = past12m.reduce((acc, d) => acc + Number(d.cashPerShare || 0), 0);
            const count12m = past12m.length;

            let freqLabel = '近期無配息';
            let intervalDays = 365;
            if (count12m >= 10) {
              freqLabel = '月配';
              intervalDays = 30;
            } else if (count12m >= 3) {
              freqLabel = '季配';
              intervalDays = 91;
            } else if (count12m === 2) {
              freqLabel = '半年配';
              intervalDays = 182;
            } else if (count12m === 1) {
              freqLabel = '年配';
              intervalDays = 365;
            }

            let nextExDate = null;
            let isConfirmed = false;
            let nextPerShare = 0;
            if (upcoming) {
              nextExDate = upcoming.date;
              isConfirmed = true;
              nextPerShare = Number(upcoming.cashPerShare || 0);
            } else if (lastDiv) {
              let dt = new Date(`${lastDiv.date}T00:00:00Z`);
              while (dt.toISOString().slice(0, 10) < todayStr) {
                dt = new Date(dt.getTime() + intervalDays * 86400 * 1000);
              }
              nextExDate = dt.toISOString().slice(0, 10);
              nextPerShare = Number(lastDiv.cashPerShare || 0);
            }

            const estNextCash = Math.round(p.shares * nextPerShare);
            const estAnnualCash = Math.round(p.shares * annualPerShare);
            const yieldPct = p.currentPrice > 0 ? Math.round((annualPerShare / p.currentPrice) * 10000) / 100 : 0;

            return {
              symbol: p.symbol,
              name: p.name,
              shares: p.shares,
              frequencyLabel: freqLabel,
              lastExDate: lastDiv ? lastDiv.date : null,
              lastCashPerShare: lastDiv ? Number(lastDiv.cashPerShare || 0) : 0,
              nextExDate,
              isConfirmed,
              nextPerShare: Math.round(nextPerShare * 1000) / 1000,
              estNextCash,
              estAnnualCash,
              yieldPct
            };
          })
        );

        items.sort((a, b) => {
          if (!a.nextExDate && !b.nextExDate) return 0;
          if (!a.nextExDate) return 1;
          if (!b.nextExDate) return -1;
          return a.nextExDate.localeCompare(b.nextExDate);
        });

        const estimatedAnnualCash = items.reduce((s, x) => s + x.estAnnualCash, 0);
        return sendJson(res, 200, { items, estimatedAnnualCash });
      }

      // --- FinMind Directory Sync ---
      if (pathname === '/api/directory/sync' && method === 'POST') {
        if (!isOwner) return sendJson(res, 403, { error: '此操作僅限管理者使用' });
        const result = await priceService.syncFinMindStockDirectory();
        return sendJson(res, 200, result);
      }

      // --- Benchmark Reprice ---
      if (pathname === '/api/benchmark/reprice' && method === 'POST') {
        const body = await readJsonBody(req);
        const newBench = normalizeSymbol(body.benchmark_symbol || db.getSettings().benchmark_symbol || '0050');
        db.updateSettings({ benchmark_symbol: newBench });

        const transactions = db.listTransactions().filter((t) => t.type === 'BUY' || t.type === 'SELL');
        let updatedCount = 0;
        let failedCount = 0;
        for (const tx of transactions) {
          const resPrice = await priceService.fetchHistoricalPrice(newBench, tx.date);
          if (resPrice.ok && resPrice.price > 0) {
            db.updateTransactionBenchmarkPrice(tx.id, resPrice.price);
            updatedCount++;
          } else {
            failedCount++;
          }
        }
        await priceService.fetchLatestPrice(newBench);
        db.createAutoBackup();
        return sendJson(res, 200, { benchmark_symbol: newBench, updatedCount, failedCount });
      }

      // --- Settings ---
      if (pathname === '/api/settings' && method === 'GET') {
        return sendJson(res, 200, db.getSettings());
      }

      if (pathname === '/api/settings' && method === 'PUT') {
        const body = await readJsonBody(req);
        if (body.benchmark_symbol) body.benchmark_symbol = normalizeSymbol(body.benchmark_symbol);
        const updated = db.updateSettings(body);
        return sendJson(res, 200, updated);
      }

      // --- Backup & Export ---
      if (pathname === '/api/export/json' && method === 'GET') {
        const payload = {
          exportedAt: new Date().toISOString(),
          version: 3,
          settings: db.getSettings(),
          transactions: db.listTransactions(),
          latestPrices: Object.values(db.getLatestPrices())
        };
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="stock-vs-0050-backup-${new Date().toISOString().slice(0, 10)}.json"`
        });
        return res.end(JSON.stringify(payload, null, 2));
      }

      if (pathname === '/api/import/json' && method === 'POST') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.transactions)) {
          return sendJson(res, 400, { error: '備份檔格式錯誤：缺少 transactions 陣列' });
        }
        db.replaceAllData({
          transactions: body.transactions,
          settings: body.settings,
          latestPrices: body.latestPrices
        });
        return sendJson(res, 200, { ok: true, count: body.transactions.length });
      }

      if (pathname === '/api/export/csv' && method === 'GET') {
        const transactions = db.listTransactions();
        const latestPrices = getMergedLatestPrices(db);
        const settings = db.getSettings();
        const portfolio = computePortfolio(transactions, latestPrices, settings);
        const benchSym = portfolio.benchmarkSymbol;

        const headers = [
          '買入日', '賣出日', '持有天數', '股票代號', '股票名稱', '策略標籤', '股數',
          '買入均價', '賣出價', '投入成本', '個股損益', '個股報酬率(%)', '個股年化(%)',
          `${benchSym}買價`, `${benchSym}賣價`, `${benchSym}損益`, `${benchSym}報酬率(%)`,
          '超額損益(元)', '超額報酬(%)', `勝過${benchSym}`, '備註'
        ];
        const rows = portfolio.closedTrades.map((t) => [
          t.buyDate, t.sellDate, t.holdingDays, t.symbol, t.name, t.tag, t.shares,
          t.avgBuyPrice, t.sellPrice, t.costBasis, t.stockProfit, t.stockReturnPct,
          t.stockAnnualizedPct ?? '',
          t.benchmarkAvgBuyPrice, t.benchmarkSellPrice, t.benchmarkProfit, t.benchmarkReturnPct,
          t.alphaAmount, t.alphaPct, t.beatBenchmark ? '勝' : '負', t.note
        ]);
        const csv = '\uFEFF' + [headers, ...rows].map((r) => r.map(escapeCsvCell).join(',')).join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="stock-vs-${benchSym}-closed-${new Date().toISOString().slice(0, 10)}.csv"`
        });
        return res.end(csv);
      }

      // --- Static Files ---
      let relPath = pathname === '/' ? '/index.html' : pathname;
      relPath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
      const resolvedPublic = path.resolve(PUBLIC_DIR);
      const filePath = path.resolve(path.join(PUBLIC_DIR, relPath));
      if (!filePath.startsWith(resolvedPublic + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      console.error('[Server Error]', err);
      sendJson(res, 500, { error: err.message || '伺服器內部錯誤' });
    }
  });

  server.on('close', () => {
    for (const wsDb of workspaceCache.values()) {
      try {
        wsDb.close();
      } catch {
        // ignore
      }
    }
    workspaceCache.clear();
    try {
      ownerDb.close();
    } catch {
      // ignore
    }
  });

  return { server, db: ownerDb, priceService, ownerToken };
}

if (require.main === module) {
  const os = require('node:os');
  const port = Number(process.env.PORT || 3456);
  const { server } = createAppServer();
  server.listen(port, '0.0.0.0', () => {
    const nets = os.networkInterfaces();
    const lanIps = [];
    for (const ifaces of Object.values(nets)) {
      for (const info of ifaces || []) {
        if (info.family === 'IPv4' && !info.internal) {
          lanIps.push(info.address);
        }
      }
    }
    console.log(`==============================================`);
    console.log(`  台股 vs 0050 報酬比較追蹤系統 v5.0 已啟動！`);
    console.log(`  電腦開啟：http://127.0.0.1:${port}`);
    for (const ip of lanIps) {
      console.log(`  手機開啟（同 Wi-Fi）：http://${ip}:${port}`);
    }
    console.log(`==============================================`);
  });
}

module.exports = { createAppServer };
