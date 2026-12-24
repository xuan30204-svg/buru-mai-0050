'use strict';

/**
 * Core Financial Comparison Engine v3:
 * - FIFO + Equivalent-Cash Benchmark (0050 / 006208 / VOO / etc.)
 * - XIRR (Annualized Internal Rate of Return) for Portfolio & Benchmark
 * - Daily Continuous Equity Curve & Max Drawdown
 * - Deep Analytics: Monthly/Yearly Matrix, Strategy Tag Attribution,
 *   Allocation & Concentration Risk, Trading Quality Metrics (Profit Factor, Win/Loss Holding Days, Best/Worst Trade)
 */

function daysBetween(dateStrA, dateStrB) {
  const a = new Date(`${dateStrA}T00:00:00Z`);
  const b = new Date(`${dateStrB}T00:00:00Z`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return 0;
  return Math.max(0, Math.round((b - a) / (1000 * 60 * 60 * 24)));
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function round4(n) {
  return Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
}

function sortTransactions(transactions) {
  const typeOrder = { BUY: 1, DIVIDEND: 2, SELL: 3 };
  return [...transactions].sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    const oa = typeOrder[a.type] || 9;
    const ob = typeOrder[b.type] || 9;
    if (oa !== ob) return oa - ob;
    return (a.id || 0) - (b.id || 0);
  });
}

function calculateXIRR(cashflows) {
  const valid = cashflows
    .filter((cf) => cf && cf.date && Number.isFinite(cf.amount) && Math.abs(cf.amount) > 1e-6)
    .sort((a, b) => a.date.localeCompare(b.date));

  if (valid.length < 2) return null;

  const hasNeg = valid.some((c) => c.amount < 0);
  const hasPos = valid.some((c) => c.amount > 0);
  if (!hasNeg || !hasPos) return null;

  const t0 = new Date(`${valid[0].date}T00:00:00Z`).getTime();
  const tLast = new Date(`${valid[valid.length - 1].date}T00:00:00Z`).getTime();
  const totalDays = (tLast - t0) / 86400000;
  if (totalDays < 7) return null;

  const flows = valid.map((c) => ({
    amount: c.amount,
    years: (new Date(`${c.date}T00:00:00Z`).getTime() - t0) / (365 * 86400000)
  }));

  const npv = (r) => {
    let sum = 0;
    const base = 1 + r;
    if (base <= 0) return Number.NaN;
    for (const f of flows) {
      sum += f.amount / Math.pow(base, f.years);
    }
    return sum;
  };

  let lo = -0.99;
  let hi = 10.0;
  let fLo = npv(lo);
  let fHi = npv(hi);

  while (Number.isFinite(fHi) && fLo * fHi > 0 && hi < 500) {
    hi *= 2;
    fHi = npv(hi);
  }
  if (!Number.isFinite(fLo) || !Number.isFinite(fHi) || fLo * fHi > 0) {
    return null;
  }

  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const fMid = npv(mid);
    if (!Number.isFinite(fMid)) break;
    if (Math.abs(fMid) < 1e-6 || Math.abs(hi - lo) < 1e-7) {
      return round2(mid * 100);
    }
    if (fLo * fMid <= 0) {
      hi = mid;
      fHi = fMid;
    } else {
      lo = mid;
      fLo = fMid;
    }
  }
  return round2(((lo + hi) / 2) * 100);
}

function estimateStockFee(amount, settings) {
  if (!settings.include_fees || amount <= 0) return 0;
  const raw = amount * Number(settings.fee_rate || 0) * Number(settings.fee_discount ?? 1);
  const minFee = Number(settings.min_fee || 0);
  return Math.floor(Math.max(minFee, raw));
}

function estimateStockTax(amount, settings, isEtf = false) {
  if (!settings.include_fees || amount <= 0) return 0;
  const rate = isEtf ? Number(settings.etf_tax_rate || 0.001) : Number(settings.stock_tax_rate || 0.003);
  return Math.floor(amount * rate);
}

function computeHoldingsBeforeDate(transactions, targetDate, settings = {}) {
  const filtered = transactions.filter((t) => t.date < targetDate);
  const res = computePortfolio(filtered, {}, settings);
  const bySymbol = {};
  let totalBenchmarkShares = 0;
  for (const p of res.openPositions) {
    bySymbol[p.symbol] = p.shares;
    totalBenchmarkShares += p.benchmarkShares;
  }
  return { bySymbol, totalBenchmarkShares: round4(totalBenchmarkShares) };
}

function computePortfolio(transactions, latestPricesMap = {}, settings = {}) {
  const cfg = {
    fee_rate: 0.001425,
    fee_discount: 0.6,
    stock_tax_rate: 0.003,
    etf_tax_rate: 0.001,
    min_fee: 20,
    include_fees: true,
    benchmark_symbol: '0050',
    ...settings
  };

  const effectiveFeeRate = Number(cfg.fee_rate) * Number(cfg.fee_discount);
  const etfTaxRate = Number(cfg.etf_tax_rate);
  const benchSym = String(cfg.benchmark_symbol || '0050').trim().toUpperCase();

  const sorted = sortTransactions(transactions);

  const openLotsBySymbol = {};
  const symbolNames = {};
  const lastTxPriceBySymbol = {};
  let lastBenchmarkPrice = 0;

  const closedTrades = [];
  const dividendRecords = [];
  const warnings = [];
  const timelineEvents = [];

  const stockCashflows = [];
  const benchCashflows = [];

  let cumRealizedStockProfit = 0;
  let cumRealizedBenchmarkProfit = 0;
  let totalBuyCashInvested = 0;

  for (const tx of sorted) {
    const symbol = String(tx.symbol || '').trim().toUpperCase();
    if (tx.name) symbolNames[symbol] = tx.name;
    const benchPrice = Number(tx.benchmark_price || 0);
    if (benchPrice > 0) lastBenchmarkPrice = benchPrice;

    if (tx.type === 'BUY') {
      const shares = Number(tx.shares || 0);
      const price = Number(tx.price || 0);
      if (shares <= 0 || price <= 0) continue;

      lastTxPriceBySymbol[symbol] = price;
      const principal = shares * price;
      const fee = cfg.include_fees ? Number(tx.fee || 0) : 0;
      const buyCost = principal + fee;
      totalBuyCashInvested += buyCost;

      stockCashflows.push({ date: tx.date, amount: -buyCost });
      if (benchPrice > 0) {
        benchCashflows.push({ date: tx.date, amount: -buyCost });
      } else {
        warnings.push(`交易 #${tx.id} (${tx.date} 買入 ${symbol}) 缺少當日 ${benchSym} 價格，無法計算同期份額。`);
      }

      let etfBuyFee = 0;
      let etfNetInvested = buyCost;
      if (cfg.include_fees && benchPrice > 0) {
        const rawEtfFee = (buyCost / (1 + effectiveFeeRate)) * effectiveFeeRate;
        etfBuyFee = Math.min(buyCost * 0.5, Math.floor(Math.max(Number(cfg.min_fee || 0), rawEtfFee)));
        etfNetInvested = Math.max(0, buyCost - etfBuyFee);
      }
      const etfShares = benchPrice > 0 ? etfNetInvested / benchPrice : 0;

      if (!openLotsBySymbol[symbol]) openLotsBySymbol[symbol] = [];
      openLotsBySymbol[symbol].push({
        txId: tx.id,
        date: tx.date,
        symbol,
        name: symbolNames[symbol] || symbol,
        originalShares: shares,
        remainingShares: shares,
        buyPrice: price,
        totalBuyCost: buyCost,
        remainingBuyCost: buyCost,
        benchmarkBuyPrice: benchPrice,
        originalBenchmarkShares: etfShares,
        remainingBenchmarkShares: etfShares,
        tag: String(tx.tag || '').trim(),
        note: tx.note || ''
      });
    } else if (tx.type === 'SELL') {
      const sellShares = Number(tx.shares || 0);
      const sellPrice = Number(tx.price || 0);
      if (sellShares <= 0 || sellPrice <= 0) continue;

      lastTxPriceBySymbol[symbol] = sellPrice;
      const grossProceeds = sellShares * sellPrice;
      const fee = cfg.include_fees ? Number(tx.fee || 0) : 0;
      const tax = cfg.include_fees ? Number(tx.tax || 0) : 0;
      const netProceeds = grossProceeds - fee - tax;

      const lots = openLotsBySymbol[symbol] || [];
      let remainingToMatch = sellShares;

      let matchedTotalShares = 0;
      let matchedCostBasis = 0;
      let matchedStockProceeds = 0;
      let matchedBenchmarkShares = 0;
      let matchedBenchmarkGross = 0;
      let matchedBenchmarkBuyWeighted = 0;
      let weightedHoldingDays = 0;
      let earliestBuyDate = null;
      let inheritedTag = '';
      const lotMatches = [];

      while (remainingToMatch > 1e-8 && lots.length > 0) {
        const lot = lots[0];
        const take = Math.min(remainingToMatch, lot.remainingShares);
        const lotRatio = take / lot.remainingShares;
        const sellRatio = take / sellShares;

        const costSlice = lot.remainingBuyCost * lotRatio;
        const stockProceedsSlice = netProceeds * sellRatio;
        const benchSharesSlice = lot.remainingBenchmarkShares * lotRatio;
        const benchGrossSlice = benchPrice > 0 ? benchSharesSlice * benchPrice : 0;
        const holdDays = daysBetween(lot.date, tx.date);

        if (!earliestBuyDate || lot.date < earliestBuyDate) earliestBuyDate = lot.date;
        if (!inheritedTag && lot.tag) inheritedTag = lot.tag;

        matchedTotalShares += take;
        matchedCostBasis += costSlice;
        matchedStockProceeds += stockProceedsSlice;
        matchedBenchmarkShares += benchSharesSlice;
        matchedBenchmarkGross += benchGrossSlice;
        matchedBenchmarkBuyWeighted += benchSharesSlice * lot.benchmarkBuyPrice;
        weightedHoldingDays += holdDays * take;

        lotMatches.push({
          buyTxId: lot.txId,
          buyDate: lot.date,
          shares: round4(take),
          buyPrice: lot.buyPrice,
          costBasis: round2(costSlice),
          benchmarkBuyPrice: lot.benchmarkBuyPrice,
          benchmarkShares: round4(benchSharesSlice),
          holdingDays: holdDays,
          tag: lot.tag
        });

        lot.remainingShares -= take;
        lot.remainingBuyCost -= costSlice;
        lot.remainingBenchmarkShares -= benchSharesSlice;
        remainingToMatch -= take;

        if (lot.remainingShares <= 1e-8) {
          lots.shift();
        }
      }

      if (remainingToMatch > 1e-6) {
        warnings.push(
          `交易 #${tx.id} (${tx.date} 賣出 ${symbol} ${sellShares} 股) 超過可賣庫存，有 ${round4(remainingToMatch)} 股無對應買入紀錄。`
        );
      }

      if (matchedTotalShares > 0) {
        const etfSellFee = cfg.include_fees && matchedBenchmarkGross > 0
          ? Math.floor(Math.max(Number(cfg.min_fee || 0), matchedBenchmarkGross * effectiveFeeRate))
          : 0;
        const etfSellTax = cfg.include_fees && matchedBenchmarkGross > 0
          ? Math.floor(matchedBenchmarkGross * etfTaxRate)
          : 0;
        const benchNetProceeds = benchPrice > 0
          ? matchedBenchmarkGross - etfSellFee - etfSellTax
          : 0;

        stockCashflows.push({ date: tx.date, amount: matchedStockProceeds });
        if (benchPrice > 0) {
          benchCashflows.push({ date: tx.date, amount: benchNetProceeds });
        }

        const stockProfit = matchedStockProceeds - matchedCostBasis;
        const stockReturnPct = matchedCostBasis > 0 ? (stockProfit / matchedCostBasis) * 100 : 0;
        const benchProfit = benchPrice > 0 ? benchNetProceeds - matchedCostBasis : 0;
        const benchReturnPct = matchedCostBasis > 0 && benchPrice > 0 ? (benchProfit / matchedCostBasis) * 100 : 0;
        const alphaAmount = stockProfit - benchProfit;
        const alphaPct = stockReturnPct - benchReturnPct;
        const avgHoldingDays = Math.round(weightedHoldingDays / matchedTotalShares);
        const avgBenchmarkBuyPrice = matchedBenchmarkShares > 0
          ? matchedBenchmarkBuyWeighted / matchedBenchmarkShares
          : 0;

        const stockAnnualizedPct =
          avgHoldingDays >= 7 && matchedCostBasis > 0 && matchedStockProceeds > 0
            ? round2((Math.pow(matchedStockProceeds / matchedCostBasis, 365 / avgHoldingDays) - 1) * 100)
            : null;
        const benchAnnualizedPct =
          avgHoldingDays >= 7 && matchedCostBasis > 0 && benchNetProceeds > 0
            ? round2((Math.pow(benchNetProceeds / matchedCostBasis, 365 / avgHoldingDays) - 1) * 100)
            : null;

        closedTrades.push({
          sellTxId: tx.id,
          symbol,
          name: symbolNames[symbol] || symbol,
          buyDate: earliestBuyDate,
          sellDate: tx.date,
          holdingDays: avgHoldingDays,
          shares: round4(matchedTotalShares),
          avgBuyPrice: round2(matchedCostBasis / matchedTotalShares),
          sellPrice,
          costBasis: round2(matchedCostBasis),
          stockProceeds: round2(matchedStockProceeds),
          stockProfit: round2(stockProfit),
          stockReturnPct: round2(stockReturnPct),
          stockAnnualizedPct,
          benchmarkAvgBuyPrice: round2(avgBenchmarkBuyPrice),
          benchmarkSellPrice: benchPrice,
          benchmarkShares: round4(matchedBenchmarkShares),
          benchmarkProceeds: round2(benchNetProceeds),
          benchmarkProfit: round2(benchProfit),
          benchmarkReturnPct: round2(benchReturnPct),
          benchAnnualizedPct,
          alphaAmount: round2(alphaAmount),
          alphaPct: round2(alphaPct),
          beatBenchmark: stockProfit > benchProfit,
          tag: String(tx.tag || '').trim() || inheritedTag || '未分類',
          note: tx.note || '',
          lots: lotMatches
        });

        cumRealizedStockProfit += stockProfit;
        cumRealizedBenchmarkProfit += benchProfit;
        timelineEvents.push({
          date: tx.date,
          label: `賣出 ${symbol} ${symbolNames[symbol] || ''}`.trim(),
          symbol,
          cumStockProfit: round2(cumRealizedStockProfit),
          cumBenchmarkProfit: round2(cumRealizedBenchmarkProfit),
          cumAlpha: round2(cumRealizedStockProfit - cumRealizedBenchmarkProfit)
        });
      }
    } else if (tx.type === 'DIVIDEND') {
      const cash = Number(tx.price || 0);
      const benchCash = Number(tx.benchmark_dividend || 0);
      if (cash > 0) stockCashflows.push({ date: tx.date, amount: cash });
      if (benchCash > 0) benchCashflows.push({ date: tx.date, amount: benchCash });

      dividendRecords.push({
        txId: tx.id,
        date: tx.date,
        symbol,
        name: symbolNames[symbol] || symbol,
        stockDividend: round2(cash),
        benchmarkDividend: round2(benchCash),
        alphaDividend: round2(cash - benchCash),
        note: tx.note || ''
      });
      cumRealizedStockProfit += cash;
      cumRealizedBenchmarkProfit += benchCash;
      timelineEvents.push({
        date: tx.date,
        label: `配息 ${symbol} ${symbolNames[symbol] || ''}`.trim(),
        symbol,
        cumStockProfit: round2(cumRealizedStockProfit),
        cumBenchmarkProfit: round2(cumRealizedBenchmarkProfit),
        cumAlpha: round2(cumRealizedStockProfit - cumRealizedBenchmarkProfit)
      });
    }
  }

  // --- Current Benchmark Price ---
  const latestBenchEntry = latestPricesMap[benchSym];
  const currentBenchmarkPrice =
    (latestBenchEntry && Number(latestBenchEntry.price) > 0 ? Number(latestBenchEntry.price) : 0) ||
    lastBenchmarkPrice;

  // --- Aggregate Open Positions ---
  const openPositions = [];
  let totalOpenCost = 0;
  let totalOpenStockValue = 0;
  let totalOpenBenchmarkValue = 0;
  let totalOpenBenchmarkShares = 0;

  for (const [symbol, lots] of Object.entries(openLotsBySymbol)) {
    if (!lots || lots.length === 0) continue;

    let shares = 0;
    let costBasis = 0;
    let benchmarkShares = 0;
    let benchmarkBuyWeighted = 0;
    let earliestBuyDate = lots[0].date;
    let primaryTag = '';

    for (const lot of lots) {
      shares += lot.remainingShares;
      costBasis += lot.remainingBuyCost;
      benchmarkShares += lot.remainingBenchmarkShares;
      benchmarkBuyWeighted += lot.remainingBenchmarkShares * lot.benchmarkBuyPrice;
      if (lot.date < earliestBuyDate) earliestBuyDate = lot.date;
      if (!primaryTag && lot.tag) primaryTag = lot.tag;
    }

    const latestEntry = latestPricesMap[symbol];
    const currentPrice =
      (latestEntry && Number(latestEntry.price) > 0 ? Number(latestEntry.price) : 0) ||
      lastTxPriceBySymbol[symbol] ||
      0;
    const priceSource = latestEntry && Number(latestEntry.price) > 0 ? latestEntry.source : 'last_tx';

    const grossStockVal = shares * currentPrice;
    const estStockSellFee = cfg.include_fees && grossStockVal > 0
      ? Math.min(grossStockVal * 0.5, Math.floor(Math.max(Number(cfg.min_fee || 0), grossStockVal * effectiveFeeRate)))
      : 0;
    const estStockSellTax = cfg.include_fees && grossStockVal > 0
      ? Math.floor(grossStockVal * Number(cfg.stock_tax_rate || 0.003))
      : 0;
    const netStockVal = Math.max(0, grossStockVal - estStockSellFee - estStockSellTax);

    const grossBenchVal = benchmarkShares * currentBenchmarkPrice;
    const estBenchSellFee = cfg.include_fees && grossBenchVal > 0
      ? Math.min(grossBenchVal * 0.5, Math.floor(Math.max(Number(cfg.min_fee || 0), grossBenchVal * effectiveFeeRate)))
      : 0;
    const estBenchSellTax = cfg.include_fees && grossBenchVal > 0
      ? Math.floor(grossBenchVal * etfTaxRate)
      : 0;
    const netBenchVal = currentBenchmarkPrice > 0 ? Math.max(0, grossBenchVal - estBenchSellFee - estBenchSellTax) : 0;

    const stockProfit = netStockVal - costBasis;
    const stockReturnPct = costBasis > 0 ? (stockProfit / costBasis) * 100 : 0;
    const benchProfit = currentBenchmarkPrice > 0 ? netBenchVal - costBasis : 0;
    const benchReturnPct = costBasis > 0 && currentBenchmarkPrice > 0 ? (benchProfit / costBasis) * 100 : 0;
    const alphaAmount = stockProfit - benchProfit;
    const alphaPct = stockReturnPct - benchReturnPct;

    totalOpenCost += costBasis;
    totalOpenStockValue += netStockVal;
    totalOpenBenchmarkValue += netBenchVal;
    totalOpenBenchmarkShares += benchmarkShares;

    openPositions.push({
      symbol,
      name: symbolNames[symbol] || (latestEntry && latestEntry.name) || symbol,
      earliestBuyDate,
      shares: round4(shares),
      avgBuyPrice: round2(costBasis / shares),
      currentPrice: round2(currentPrice),
      priceSource,
      costBasis: round2(costBasis),
      marketValue: round2(netStockVal),
      grossMarketValue: round2(grossStockVal),
      stockProfit: round2(stockProfit),
      stockReturnPct: round2(stockReturnPct),
      benchmarkShares: round4(benchmarkShares),
      benchmarkAvgBuyPrice: round2(benchmarkShares > 0 ? benchmarkBuyWeighted / benchmarkShares : 0),
      currentBenchmarkPrice: round2(currentBenchmarkPrice),
      benchmarkValue: round2(netBenchVal),
      benchmarkProfit: round2(benchProfit),
      benchmarkReturnPct: round2(benchReturnPct),
      alphaAmount: round2(alphaAmount),
      alphaPct: round2(alphaPct),
      beatBenchmark: stockProfit > benchProfit,
      tag: primaryTag || '未分類',
      lotCount: lots.length
    });
  }

  // Allocation Weights
  const allocation = openPositions
    .map((p) => ({
      symbol: p.symbol,
      name: p.name,
      marketValue: p.marketValue,
      costBasis: p.costBasis,
      weightPct: totalOpenStockValue > 0 ? round2((p.marketValue / totalOpenStockValue) * 100) : 0
    }))
    .sort((a, b) => b.marketValue - a.marketValue);

  // Terminal open valuation for XIRR
  const todayStr = new Date().toISOString().slice(0, 10);
  if (totalOpenStockValue > 0) stockCashflows.push({ date: todayStr, amount: totalOpenStockValue });
  if (totalOpenBenchmarkValue > 0) benchCashflows.push({ date: todayStr, amount: totalOpenBenchmarkValue });

  const stockXirrPct = calculateXIRR(stockCashflows);
  const benchmarkXirrPct = calculateXIRR(benchCashflows);
  const xirrAlphaPct =
    stockXirrPct != null && benchmarkXirrPct != null ? round2(stockXirrPct - benchmarkXirrPct) : null;

  // --- Per-Symbol Summary ---
  const bySymbolMap = {};
  const ensureSym = (sym, name) => {
    if (!bySymbolMap[sym]) {
      bySymbolMap[sym] = {
        symbol: sym,
        name: name || symbolNames[sym] || sym,
        totalInvested: 0,
        realizedStockProfit: 0,
        realizedBenchmarkProfit: 0,
        unrealizedStockProfit: 0,
        unrealizedBenchmarkProfit: 0,
        dividendStock: 0,
        dividendBenchmark: 0,
        closedCount: 0,
        winCount: 0,
        openShares: 0
      };
    }
    return bySymbolMap[sym];
  };

  for (const t of closedTrades) {
    const s = ensureSym(t.symbol, t.name);
    s.totalInvested += t.costBasis;
    s.realizedStockProfit += t.stockProfit;
    s.realizedBenchmarkProfit += t.benchmarkProfit;
    s.closedCount += 1;
    if (t.beatBenchmark) s.winCount += 1;
  }
  for (const d of dividendRecords) {
    if (d.symbol === benchSym && d.stockDividend === 0) continue;
    const s = ensureSym(d.symbol, d.name);
    s.dividendStock += d.stockDividend;
    s.dividendBenchmark += d.benchmarkDividend;
  }
  for (const p of openPositions) {
    const s = ensureSym(p.symbol, p.name);
    s.totalInvested += p.costBasis;
    s.unrealizedStockProfit += p.stockProfit;
    s.unrealizedBenchmarkProfit += p.benchmarkProfit;
    s.openShares = p.shares;
  }

  const symbolBreakdown = Object.values(bySymbolMap)
    .map((s) => {
      const totalStockProfit = s.realizedStockProfit + s.unrealizedStockProfit + s.dividendStock;
      const totalBenchmarkProfit = s.realizedBenchmarkProfit + s.unrealizedBenchmarkProfit + s.dividendBenchmark;
      const totalAlpha = totalStockProfit - totalBenchmarkProfit;
      return {
        ...s,
        totalInvested: round2(s.totalInvested),
        realizedStockProfit: round2(s.realizedStockProfit),
        realizedBenchmarkProfit: round2(s.realizedBenchmarkProfit),
        unrealizedStockProfit: round2(s.unrealizedStockProfit),
        unrealizedBenchmarkProfit: round2(s.unrealizedBenchmarkProfit),
        totalStockProfit: round2(totalStockProfit),
        totalBenchmarkProfit: round2(totalBenchmarkProfit),
        totalAlpha: round2(totalAlpha),
        stockReturnPct: s.totalInvested > 0 ? round2((totalStockProfit / s.totalInvested) * 100) : 0,
        benchmarkReturnPct: s.totalInvested > 0 ? round2((totalBenchmarkProfit / s.totalInvested) * 100) : 0,
        alphaPct: s.totalInvested > 0 ? round2((totalAlpha / s.totalInvested) * 100) : 0,
        beatBenchmark: totalStockProfit > totalBenchmarkProfit
      };
    })
    .sort((a, b) => b.totalAlpha - a.totalAlpha);

  // --- Monthly & Yearly Realized Breakdown ---
  const monthlyMap = {};
  const yearlyMap = {};
  const addPeriod = (map, key, stockP, benchP, isClosed, isWin) => {
    if (!map[key]) {
      map[key] = { period: key, stockProfit: 0, benchmarkProfit: 0, alpha: 0, closedCount: 0, winCount: 0 };
    }
    map[key].stockProfit += stockP;
    map[key].benchmarkProfit += benchP;
    map[key].alpha += stockP - benchP;
    if (isClosed) {
      map[key].closedCount += 1;
      if (isWin) map[key].winCount += 1;
    }
  };

  for (const t of closedTrades) {
    addPeriod(monthlyMap, t.sellDate.slice(0, 7), t.stockProfit, t.benchmarkProfit, true, t.beatBenchmark);
    addPeriod(yearlyMap, t.sellDate.slice(0, 4), t.stockProfit, t.benchmarkProfit, true, t.beatBenchmark);
  }
  for (const d of dividendRecords) {
    addPeriod(monthlyMap, d.date.slice(0, 7), d.stockDividend, d.benchmarkDividend, false, false);
    addPeriod(yearlyMap, d.date.slice(0, 4), d.stockDividend, d.benchmarkDividend, false, false);
  }

  const finalizePeriodMap = (map) =>
    Object.values(map)
      .map((x) => ({
        ...x,
        stockProfit: round2(x.stockProfit),
        benchmarkProfit: round2(x.benchmarkProfit),
        alpha: round2(x.alpha),
        beatBenchmark: x.alpha >= 0
      }))
      .sort((a, b) => b.period.localeCompare(a.period));

  const monthlyBreakdown = finalizePeriodMap(monthlyMap);
  const yearlyBreakdown = finalizePeriodMap(yearlyMap);

  // --- Strategy Tag Attribution ---
  const tagMap = {};
  const ensureTag = (tag) => {
    const k = tag || '未分類';
    if (!tagMap[k]) {
      tagMap[k] = {
        tag: k,
        tradesCount: 0,
        winCount: 0,
        totalInvested: 0,
        totalStockProfit: 0,
        totalBenchmarkProfit: 0,
        totalAlpha: 0
      };
    }
    return tagMap[k];
  };
  for (const t of closedTrades) {
    const g = ensureTag(t.tag);
    g.tradesCount += 1;
    if (t.beatBenchmark) g.winCount += 1;
    g.totalInvested += t.costBasis;
    g.totalStockProfit += t.stockProfit;
    g.totalBenchmarkProfit += t.benchmarkProfit;
    g.totalAlpha += t.alphaAmount;
  }
  for (const p of openPositions) {
    const g = ensureTag(p.tag);
    g.totalInvested += p.costBasis;
    g.totalStockProfit += p.stockProfit;
    g.totalBenchmarkProfit += p.benchmarkProfit;
    g.totalAlpha += p.alphaAmount;
  }
  const tagBreakdown = Object.values(tagMap)
    .map((g) => ({
      ...g,
      totalInvested: round2(g.totalInvested),
      totalStockProfit: round2(g.totalStockProfit),
      totalBenchmarkProfit: round2(g.totalBenchmarkProfit),
      totalAlpha: round2(g.totalAlpha),
      winRatePct: g.tradesCount > 0 ? round2((g.winCount / g.tradesCount) * 100) : null,
      beatBenchmark: g.totalAlpha >= 0
    }))
    .sort((a, b) => b.totalAlpha - a.totalAlpha);

  // --- Trading Quality Metrics ---
  const wins = closedTrades.filter((t) => t.beatBenchmark);
  const losses = closedTrades.filter((t) => !t.beatBenchmark);
  const sumWinAlpha = wins.reduce((acc, t) => acc + Math.max(0, t.alphaAmount), 0);
  const sumLoseAlpha = losses.reduce((acc, t) => acc + Math.abs(Math.min(0, t.alphaAmount)), 0);

  let bestTrade = null;
  let worstTrade = null;
  for (const t of closedTrades) {
    if (!bestTrade || t.alphaAmount > bestTrade.alphaAmount) bestTrade = t;
    if (!worstTrade || t.alphaAmount < worstTrade.alphaAmount) worstTrade = t;
  }

  const qualityMetrics = {
    avgWinAlphaAmount: wins.length > 0 ? round2(sumWinAlpha / wins.length) : 0,
    avgLoseAlphaAmount: losses.length > 0 ? round2(-sumLoseAlpha / losses.length) : 0,
    alphaProfitFactor:
      sumLoseAlpha > 0 ? round2(sumWinAlpha / sumLoseAlpha) : sumWinAlpha > 0 ? 99.9 : 0,
    avgHoldingDays:
      closedTrades.length > 0
        ? Math.round(closedTrades.reduce((a, t) => a + t.holdingDays, 0) / closedTrades.length)
        : 0,
    avgWinHoldingDays:
      wins.length > 0 ? Math.round(wins.reduce((a, t) => a + t.holdingDays, 0) / wins.length) : 0,
    avgLoseHoldingDays:
      losses.length > 0 ? Math.round(losses.reduce((a, t) => a + t.holdingDays, 0) / losses.length) : 0,
    bestTrade: bestTrade
      ? {
          symbol: bestTrade.symbol,
          name: bestTrade.name,
          sellDate: bestTrade.sellDate,
          alphaAmount: bestTrade.alphaAmount,
          alphaPct: bestTrade.alphaPct
        }
      : null,
    worstTrade: worstTrade
      ? {
          symbol: worstTrade.symbol,
          name: worstTrade.name,
          sellDate: worstTrade.sellDate,
          alphaAmount: worstTrade.alphaAmount,
          alphaPct: worstTrade.alphaPct
        }
      : null,
    maxPositionWeightPct: allocation.length > 0 ? allocation[0].weightPct : 0,
    topPositionSymbol: allocation.length > 0 ? `${allocation[0].symbol} ${allocation[0].name}` : ''
  };

  // --- Portfolio Totals ---
  const realizedStockProfit =
    closedTrades.reduce((acc, t) => acc + t.stockProfit, 0) +
    dividendRecords.reduce((acc, d) => acc + d.stockDividend, 0);
  const realizedBenchmarkProfit =
    closedTrades.reduce((acc, t) => acc + t.benchmarkProfit, 0) +
    dividendRecords.reduce((acc, d) => acc + d.benchmarkDividend, 0);
  const realizedCostBasis = closedTrades.reduce((acc, t) => acc + t.costBasis, 0);

  const unrealizedStockProfit = totalOpenStockValue - totalOpenCost;
  const unrealizedBenchmarkProfit = currentBenchmarkPrice > 0 ? totalOpenBenchmarkValue - totalOpenCost : 0;

  const totalStockProfit = realizedStockProfit + unrealizedStockProfit;
  const totalBenchmarkProfit = realizedBenchmarkProfit + unrealizedBenchmarkProfit;
  const totalAlpha = totalStockProfit - totalBenchmarkProfit;

  const winTrades = wins.length;
  const winRatePct = closedTrades.length > 0 ? (winTrades / closedTrades.length) * 100 : 0;

  const chartTimeline = [...timelineEvents];
  if (openPositions.length > 0) {
    chartTimeline.push({
      date: todayStr,
      label: '目前持倉含未實現',
      symbol: 'ALL',
      cumStockProfit: round2(totalStockProfit),
      cumBenchmarkProfit: round2(totalBenchmarkProfit),
      cumAlpha: round2(totalAlpha)
    });
  }

  // Attach post-sell hindsight check ("賣飛 / 逃頂檢查") to each closed trade using latest market price
  const enrichedClosedTrades = closedTrades.map((t) => {
    const latest = latestPricesMap[t.symbol];
    const curP = latest && Number(latest.price) > 0 ? Number(latest.price) : null;
    let postSellChangePct = null;
    let hindsightLabel = '';
    if (curP != null && t.sellPrice > 0) {
      postSellChangePct = round2(((curP - t.sellPrice) / t.sellPrice) * 100);
      if (postSellChangePct >= 5) hindsightLabel = '賣飛了';
      else if (postSellChangePct <= -5) hindsightLabel = '成功逃頂';
      else hindsightLabel = '區間震盪';
    }
    return {
      ...t,
      currentPriceAfterSell: curP != null ? round2(curP) : null,
      postSellChangePct,
      hindsightLabel
    };
  });

  return {
    settings: cfg,
    benchmarkSymbol: benchSym,
    currentBenchmarkPrice: round2(currentBenchmarkPrice),
    summary: {
      totalBuyCashInvested: round2(totalBuyCashInvested),
      openCostBasis: round2(totalOpenCost),
      openStockValue: round2(totalOpenStockValue),
      openBenchmarkValue: round2(totalOpenBenchmarkValue),
      openBenchmarkShares: round4(totalOpenBenchmarkShares),
      unrealizedStockProfit: round2(unrealizedStockProfit),
      unrealizedStockReturnPct: totalOpenCost > 0 ? round2((unrealizedStockProfit / totalOpenCost) * 100) : 0,
      unrealizedBenchmarkProfit: round2(unrealizedBenchmarkProfit),
      unrealizedBenchmarkReturnPct: totalOpenCost > 0 ? round2((unrealizedBenchmarkProfit / totalOpenCost) * 100) : 0,
      unrealizedAlpha: round2(unrealizedStockProfit - unrealizedBenchmarkProfit),
      realizedCostBasis: round2(realizedCostBasis),
      realizedStockProfit: round2(realizedStockProfit),
      realizedStockReturnPct: realizedCostBasis > 0 ? round2((realizedStockProfit / realizedCostBasis) * 100) : 0,
      realizedBenchmarkProfit: round2(realizedBenchmarkProfit),
      realizedBenchmarkReturnPct: realizedCostBasis > 0 ? round2((realizedBenchmarkProfit / realizedCostBasis) * 100) : 0,
      realizedAlpha: round2(realizedStockProfit - realizedBenchmarkProfit),
      totalStockProfit: round2(totalStockProfit),
      totalBenchmarkProfit: round2(totalBenchmarkProfit),
      totalAlpha: round2(totalAlpha),
      totalStockReturnPct: totalBuyCashInvested > 0 ? round2((totalStockProfit / totalBuyCashInvested) * 100) : 0,
      totalBenchmarkReturnPct: totalBuyCashInvested > 0 ? round2((totalBenchmarkProfit / totalBuyCashInvested) * 100) : 0,
      totalAlphaPct: totalBuyCashInvested > 0 ? round2((totalAlpha / totalBuyCashInvested) * 100) : 0,
      stockXirrPct,
      benchmarkXirrPct,
      xirrAlphaPct,
      beatBenchmark: totalStockProfit > totalBenchmarkProfit,
      closedTradesCount: closedTrades.length,
      winTradesCount: winTrades,
      winRatePct: round2(winRatePct),
      openPositionsCount: openPositions.length
    },
    openPositions,
    closedTrades: enrichedClosedTrades.reverse(),
    dividendRecords: dividendRecords.reverse(),
    symbolBreakdown,
    monthlyBreakdown,
    yearlyBreakdown,
    tagBreakdown,
    allocation,
    qualityMetrics,
    timeline: chartTimeline,
    warnings
  };
}

/**
 * Optimized Single-Pass O(days + txs) Daily Continuous Equity Curve & Max Drawdown
 * Eliminates redundant full-portfolio recalculations & XIRR iterations per day (>20x faster).
 */
function computeDailyEquityCurve(transactions, dailyPriceSeriesMap = {}, settings = {}) {
  if (!transactions || transactions.length === 0) {
    return { points: [], stockMaxDrawdownPct: 0, benchmarkMaxDrawdownPct: 0 };
  }

  const cfg = {
    fee_rate: 0.001425,
    fee_discount: 0.6,
    stock_tax_rate: 0.003,
    etf_tax_rate: 0.001,
    min_fee: 20,
    include_fees: true,
    benchmark_symbol: '0050',
    ...settings
  };
  const effectiveFeeRate = Number(cfg.fee_rate) * Number(cfg.fee_discount);
  const etfTaxRate = Number(cfg.etf_tax_rate);
  const stockTaxRate = Number(cfg.stock_tax_rate);
  const minFee = Number(cfg.min_fee || 0);
  const benchSym = String(cfg.benchmark_symbol || '0050').trim().toUpperCase();

  const sorted = sortTransactions(transactions);
  const startDate = sorted[0].date;

  const dateSet = new Set();
  for (const tx of sorted) dateSet.add(tx.date);
  for (const bars of Object.values(dailyPriceSeriesMap)) {
    for (const b of bars || []) {
      if (b.date && b.date >= startDate) dateSet.add(b.date);
    }
  }
  const allDates = [...dateSet].sort();

  const priceLookup = {};
  for (const [sym, bars] of Object.entries(dailyPriceSeriesMap)) {
    const m = new Map();
    for (const b of bars || []) {
      if (b.date && b.close > 0) m.set(b.date, Number(b.close));
    }
    priceLookup[sym] = m;
  }

  // Incremental FIFO state
  const openLots = {};
  const lastPrice = {};
  let totalBuyCashInvested = 0;
  let realizedStockProfit = 0;
  let realizedBenchProfit = 0;

  let txIdx = 0;
  const points = [];
  let peakStockVal = 0;
  let peakBenchVal = 0;
  let maxStockDD = 0;
  let maxBenchDD = 0;

  for (const date of allDates) {
    while (txIdx < sorted.length && sorted[txIdx].date <= date) {
      const tx = sorted[txIdx++];
      const sym = String(tx.symbol || '').trim().toUpperCase();
      const benchP = Number(tx.benchmark_price || 0);
      if (benchP > 0) lastPrice[benchSym] = benchP;

      if (tx.type === 'BUY') {
        const sh = Number(tx.shares || 0);
        const pr = Number(tx.price || 0);
        if (sh <= 0 || pr <= 0) continue;
        lastPrice[sym] = pr;
        const buyCost = sh * pr + (cfg.include_fees ? Number(tx.fee || 0) : 0);
        totalBuyCashInvested += buyCost;

        let etfNet = buyCost;
        if (cfg.include_fees && benchP > 0) {
          const rawFee = (buyCost / (1 + effectiveFeeRate)) * effectiveFeeRate;
          const etfFee = Math.min(buyCost * 0.5, Math.floor(Math.max(minFee, rawFee)));
          etfNet = Math.max(0, buyCost - etfFee);
        }
        const etfSh = benchP > 0 ? etfNet / benchP : 0;
        if (!openLots[sym]) openLots[sym] = [];
        openLots[sym].push({ remSh: sh, remCost: buyCost, remBenchSh: etfSh });
      } else if (tx.type === 'SELL') {
        const sellSh = Number(tx.shares || 0);
        const sellPr = Number(tx.price || 0);
        if (sellSh <= 0 || sellPr <= 0) continue;
        lastPrice[sym] = sellPr;
        const netProc = sellSh * sellPr - (cfg.include_fees ? Number(tx.fee || 0) + Number(tx.tax || 0) : 0);
        const lots = openLots[sym] || [];
        let rem = sellSh;
        let mCost = 0;
        let mProc = 0;
        let mBenchGross = 0;

        while (rem > 1e-8 && lots.length > 0) {
          const lot = lots[0];
          const take = Math.min(rem, lot.remSh);
          const ratio = take / lot.remSh;
          const costSlice = lot.remCost * ratio;
          const benchSlice = lot.remBenchSh * ratio;
          mCost += costSlice;
          mProc += netProc * (take / sellSh);
          mBenchGross += benchP > 0 ? benchSlice * benchP : 0;
          lot.remSh -= take;
          lot.remCost -= costSlice;
          lot.remBenchSh -= benchSlice;
          rem -= take;
          if (lot.remSh <= 1e-8) lots.shift();
        }
        if (mCost > 0) {
          realizedStockProfit += mProc - mCost;
          if (benchP > 0) {
            const bFee = cfg.include_fees && mBenchGross > 0
              ? Math.min(mBenchGross * 0.5, Math.floor(Math.max(minFee, mBenchGross * effectiveFeeRate)))
              : 0;
            const bTax = cfg.include_fees && mBenchGross > 0 ? Math.floor(mBenchGross * etfTaxRate) : 0;
            realizedBenchProfit += (mBenchGross - bFee - bTax) - mCost;
          }
        }
      } else if (tx.type === 'DIVIDEND') {
        realizedStockProfit += Number(tx.price || 0);
        realizedBenchProfit += Number(tx.benchmark_dividend || 0);
      }
    }

    // Update latest daily closing prices
    for (const [sym, m] of Object.entries(priceLookup)) {
      if (m.has(date)) lastPrice[sym] = m.get(date);
    }

    // Value all open lots incrementally
    const curBenchP = lastPrice[benchSym] || 0;
    let openCost = 0;
    let openStockVal = 0;
    let openBenchVal = 0;

    for (const [sym, lots] of Object.entries(openLots)) {
      if (!lots || lots.length === 0) continue;
      let sh = 0;
      let cost = 0;
      let bSh = 0;
      for (const l of lots) {
        sh += l.remSh;
        cost += l.remCost;
        bSh += l.remBenchSh;
      }
      const p = lastPrice[sym] || 0;
      const gS = sh * p;
      const sFee = cfg.include_fees && gS > 0 ? Math.min(gS * 0.5, Math.floor(Math.max(minFee, gS * effectiveFeeRate))) : 0;
      const sTax = cfg.include_fees && gS > 0 ? Math.floor(gS * stockTaxRate) : 0;
      openStockVal += Math.max(0, gS - sFee - sTax);

      if (curBenchP > 0) {
        const gB = bSh * curBenchP;
        const bFee = cfg.include_fees && gB > 0 ? Math.min(gB * 0.5, Math.floor(Math.max(minFee, gB * effectiveFeeRate))) : 0;
        const bTax = cfg.include_fees && gB > 0 ? Math.floor(gB * etfTaxRate) : 0;
        openBenchVal += Math.max(0, gB - bFee - bTax);
      }
      openCost += cost;
    }

    const totalStockProfit = realizedStockProfit + (openStockVal - openCost);
    const totalBenchProfit = realizedBenchProfit + (curBenchP > 0 ? openBenchVal - openCost : 0);
    const totalAlpha = totalStockProfit - totalBenchProfit;
    const invested = Math.max(1, totalBuyCashInvested);

    const stockWealth = invested + totalStockProfit;
    const benchWealth = invested + totalBenchProfit;
    if (stockWealth > peakStockVal) peakStockVal = stockWealth;
    if (benchWealth > peakBenchVal) peakBenchVal = benchWealth;

    if (peakStockVal > 0) {
      const dd = ((peakStockVal - stockWealth) / peakStockVal) * 100;
      if (dd > maxStockDD) maxStockDD = dd;
    }
    if (peakBenchVal > 0) {
      const dd = ((peakBenchVal - benchWealth) / peakBenchVal) * 100;
      if (dd > maxBenchDD) maxBenchDD = dd;
    }

    points.push({
      date,
      stockProfit: round2(totalStockProfit),
      benchmarkProfit: round2(totalBenchProfit),
      alpha: round2(totalAlpha),
      stockReturnPct: totalBuyCashInvested > 0 ? round2((totalStockProfit / totalBuyCashInvested) * 100) : 0,
      benchmarkReturnPct: totalBuyCashInvested > 0 ? round2((totalBenchProfit / totalBuyCashInvested) * 100) : 0
    });
  }

  // Compute Annualized Volatility & Sharpe Ratio (risk-free rate = 1.5% TW)
  let stockVolatilityPct = null;
  let benchmarkVolatilityPct = null;
  let stockSharpe = null;
  let benchmarkSharpe = null;
  if (points.length >= 10) {
    const sRets = [];
    const bRets = [];
    for (let i = 1; i < points.length; i++) {
      const prevS = 100 + points[i - 1].stockReturnPct;
      const curS = 100 + points[i].stockReturnPct;
      const prevB = 100 + points[i - 1].benchmarkReturnPct;
      const curB = 100 + points[i].benchmarkReturnPct;
      if (prevS > 0 && prevB > 0) {
        sRets.push((curS - prevS) / prevS);
        bRets.push((curB - prevB) / prevB);
      }
    }
    const calcStats = (arr) => {
      if (arr.length < 5) return { vol: null, sharpe: null };
      const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
      const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (arr.length - 1);
      const dailyStd = Math.sqrt(Math.max(0, variance));
      const annVol = dailyStd * Math.sqrt(252) * 100;
      const annRet = mean * 252 * 100;
      const sharpe = annVol > 0.1 ? (annRet - 1.5) / annVol : null;
      return { vol: round2(annVol), sharpe: sharpe != null ? round2(sharpe) : null };
    };
    const sStat = calcStats(sRets);
    const bStat = calcStats(bRets);
    stockVolatilityPct = sStat.vol;
    benchmarkVolatilityPct = bStat.vol;
    stockSharpe = sStat.sharpe;
    benchmarkSharpe = bStat.sharpe;
  }

  return {
    points,
    stockMaxDrawdownPct: round2(maxStockDD),
    benchmarkMaxDrawdownPct: round2(maxBenchDD),
    stockVolatilityPct,
    benchmarkVolatilityPct,
    stockSharpe,
    benchmarkSharpe
  };
}

module.exports = {
  computePortfolio,
  computeDailyEquityCurve,
  computeHoldingsBeforeDate,
  calculateXIRR,
  estimateStockFee,
  estimateStockTax,
  daysBetween
};
