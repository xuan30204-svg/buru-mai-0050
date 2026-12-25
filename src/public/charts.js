'use strict';

/**
 * Chart Renderer v3:
 * - Theme-aware TradingView Lightweight Charts v5 (Daily Equity Curve + K-Line B/S Markers)
 * - High-DPI Canvas Per-Stock Alpha Bar Chart
 * - High-DPI Canvas Portfolio Allocation Donut Chart
 */
(function (global) {
  let equityChart = null;
  let equityResizeObserver = null;
  let klineChart = null;
  let klineResizeObserver = null;

  const DONUT_PALETTE = [
    '#3b82f6', '#8b5cf6', '#f59e0b', '#10b981', '#ec4899',
    '#06b6d4', '#f97316', '#84cc16', '#6366f1', '#14b8a6'
  ];

  function formatMoneyShort(v) {
    const num = Number(v || 0);
    const sign = num > 0 ? '+' : num < 0 ? '\u2212' : '';
    return `${sign}NT$${Math.round(Math.abs(num)).toLocaleString('zh-TW')}`;
  }

  function formatCompactNT(v) {
    const abs = Math.abs(v);
    const sign = v < 0 ? '-' : '';
    if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(1)}M`;
    if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(abs >= 1e4 ? 0 : 1)}k`;
    return `${sign}${Math.round(abs)}`;
  }

  function formatCrosshairTime(time) {
    if (typeof time === 'string') return time;
    if (time && typeof time === 'object' && time.year) {
      return `${time.year}-${String(time.month).padStart(2, '0')}-${String(time.day).padStart(2, '0')}`;
    }
    return String(time || '');
  }

  const CHART_LOCALIZATION = {
    locale: 'zh-TW',
    dateFormat: 'yyyy-MM-dd',
    timeFormatter: formatCrosshairTime
  };

  function getThemeColors() {
    const rootStyle = getComputedStyle(document.documentElement);
    const bodyStyle = getComputedStyle(document.body);
    const isLight = rootStyle.getPropertyValue('--is-light').trim() === '1';
    return {
      isLight,
      text: rootStyle.getPropertyValue('--text').trim() || (isLight ? '#1c1917' : '#ededef'),
      muted: rootStyle.getPropertyValue('--text-muted').trim() || (isLight ? '#6b655c' : '#8b8f9c'),
      grid: isLight ? 'rgba(28, 25, 23, 0.07)' : 'rgba(255, 255, 255, 0.07)',
      border: rootStyle.getPropertyValue('--border-strong').trim() || (isLight ? 'rgba(28, 25, 23, 0.16)' : 'rgba(255, 255, 255, 0.16)'),
      up: bodyStyle.getPropertyValue('--up').trim() || '#ef5366',
      down: bodyStyle.getPropertyValue('--down').trim() || '#2eb886'
    };
  }

  function renderEquityCurveChart(container, points, mode = 'profit', benchSymbol = '0050') {
    const emptyEl = document.getElementById('timelineEmpty');
    const tooltipEl = document.getElementById('equityTooltip');

    if (equityResizeObserver) {
      equityResizeObserver.disconnect();
      equityResizeObserver = null;
    }
    if (equityChart) {
      equityChart.remove();
      equityChart = null;
    }

    if (!points || points.length === 0 || !global.LightweightCharts) {
      if (emptyEl) emptyEl.classList.remove('hidden');
      if (tooltipEl) tooltipEl.textContent = '新增交易後將顯示每日連續績效對決曲線';
      return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');

    const byDate = new Map();
    for (const p of points) {
      if (p.date && /^\d{4}-\d{2}-\d{2}$/.test(p.date)) {
        byDate.set(p.date, p);
      }
    }
    const sorted = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    if (sorted.length === 0) {
      if (emptyEl) emptyEl.classList.remove('hidden');
      return;
    }

    const theme = getThemeColors();
    const rect = container.getBoundingClientRect();
    equityChart = global.LightweightCharts.createChart(container, {
      width: Math.max(300, Math.floor(rect.width)),
      height: Math.max(240, Math.floor(rect.height)),
      layout: {
        background: { type: 'solid', color: 'transparent' },
        textColor: theme.muted,
        fontFamily: '"Inter", -apple-system, BlinkMacSystemFont, "Microsoft JhengHei", sans-serif',
        attributionLogo: false
      },
      grid: {
        vertLines: { color: theme.grid },
        horzLines: { color: theme.grid }
      },
      rightPriceScale: { borderColor: theme.border },
      timeScale: { borderColor: theme.border, timeVisible: false, minBarSpacing: 0.05 },
      localization: CHART_LOCALIZATION,
      crosshair: { mode: 1 }
    });

    const isPct = mode === 'pct';
    const priceFormat = isPct
      ? { type: 'custom', formatter: (v) => `${v >= 0 ? '+' : ''}${Number(v).toFixed(2)}%` }
      : { type: 'custom', formatter: (v) => formatCompactNT(v) };

    const benchSeries = equityChart.addSeries(global.LightweightCharts.LineSeries, {
      color: '#f59e0b',
      lineWidth: 2,
      lineStyle: 2, // subtle dashed benchmark reference line
      priceFormat,
      title: benchSymbol
    });

    const stockSeries = equityChart.addSeries(global.LightweightCharts.AreaSeries, {
      lineColor: '#3b82f6',
      topColor: 'rgba(59, 130, 246, 0.24)',
      bottomColor: 'rgba(59, 130, 246, 0.0)',
      lineWidth: 2.4,
      priceFormat,
      title: '我的個股'
    });

    benchSeries.setData(
      sorted.map((p) => ({
        time: p.date,
        value: isPct ? Number(p.benchmarkReturnPct || 0) : Number(p.benchmarkProfit ?? p.cumBenchmarkProfit ?? 0)
      }))
    );
    stockSeries.setData(
      sorted.map((p) => ({
        time: p.date,
        value: isPct ? Number(p.stockReturnPct || 0) : Number(p.stockProfit ?? p.cumStockProfit ?? 0)
      }))
    );
    equityChart.timeScale().fitContent();

    const updateTooltip = (dateStr) => {
      if (!tooltipEl) return;
      const item = byDate.get(dateStr) || sorted[sorted.length - 1];
      if (!item) return;
      const sp = Number(item.stockProfit ?? item.cumStockProfit ?? 0);
      const bp = Number(item.benchmarkProfit ?? item.cumBenchmarkProfit ?? 0);
      const al = sp - bp;
      const sPct = item.stockReturnPct != null ? ` (${item.stockReturnPct >= 0 ? '+' : ''}${item.stockReturnPct.toFixed(2)}%)` : '';
      const bPct = item.benchmarkReturnPct != null ? ` (${item.benchmarkReturnPct >= 0 ? '+' : ''}${item.benchmarkReturnPct.toFixed(2)}%)` : '';
      tooltipEl.innerHTML =
        `<strong>${item.date}</strong> ｜ ` +
        `<span style="color:#3b82f6">我的個股：<span class="money-sensitive">${formatMoneyShort(sp)}</span>${sPct}</span> ｜ ` +
        `<span style="color:#f59e0b">同期 ${benchSymbol}：<span class="money-sensitive">${formatMoneyShort(bp)}</span>${bPct}</span> ｜ ` +
        `超額：<strong class="money-sensitive">${formatMoneyShort(al)}</strong>`;
    };

    updateTooltip(sorted[sorted.length - 1].date);

    equityChart.subscribeCrosshairMove((param) => {
      if (!param || !param.time) {
        updateTooltip(sorted[sorted.length - 1].date);
        return;
      }
      if (typeof param.time === 'string' && byDate.has(param.time)) {
        updateTooltip(param.time);
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      let lastW = Math.floor(container.clientWidth);
      let lastH = Math.floor(container.clientHeight);
      equityResizeObserver = new ResizeObserver(() => {
        if (!equityChart) return;
        const w = Math.floor(container.clientWidth);
        const h = Math.floor(container.clientHeight);
        if (w > 50 && h > 50 && (Math.abs(w - lastW) > 1 || Math.abs(h - lastH) > 1)) {
          lastW = w;
          lastH = h;
          equityChart.applyOptions({ width: w, height: h });
        }
      });
      equityResizeObserver.observe(container);
    }
  }

  function renderStockKlineChart(container, bars, markers) {
    const emptyEl = document.getElementById('stockKlineEmpty');
    const tooltipEl = document.getElementById('stockChartTooltip');

    if (klineResizeObserver) {
      klineResizeObserver.disconnect();
      klineResizeObserver = null;
    }
    if (klineChart) {
      klineChart.remove();
      klineChart = null;
    }

    if (!bars || bars.length === 0 || !global.LightweightCharts) {
      if (emptyEl) emptyEl.classList.remove('hidden');
      if (tooltipEl) tooltipEl.textContent = '目前無法取得此股票歷史 K 線資料';
      return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');

    const theme = getThemeColors();
    const byDate = new Map();
    for (const b of bars) {
      if (b.date && b.close > 0) {
        byDate.set(b.date, {
          time: b.date,
          open: Number(b.open ?? b.close),
          high: Number(b.high ?? b.close),
          low: Number(b.low ?? b.close),
          close: Number(b.close)
        });
      }
    }
    const sortedBars = [...byDate.values()].sort((a, b) => a.time.localeCompare(b.time));
    const rect = container.getBoundingClientRect();

    klineChart = global.LightweightCharts.createChart(container, {
      width: Math.max(320, Math.floor(rect.width)),
      height: Math.max(320, Math.floor(rect.height)),
      layout: {
        background: { type: 'solid', color: 'transparent' },
        textColor: theme.muted,
        fontFamily: '"Inter", -apple-system, BlinkMacSystemFont, "Microsoft JhengHei", sans-serif',
        attributionLogo: false
      },
      grid: { vertLines: { color: theme.grid }, horzLines: { color: theme.grid } },
      rightPriceScale: { borderColor: theme.border },
      timeScale: { borderColor: theme.border, minBarSpacing: 0.05 },
      localization: CHART_LOCALIZATION
    });

    const candleSeries = klineChart.addSeries(global.LightweightCharts.CandlestickSeries, {
      upColor: theme.up,
      downColor: theme.down,
      borderVisible: false,
      wickUpColor: theme.up,
      wickDownColor: theme.down
    });

    candleSeries.setData(sortedBars);

    if (Array.isArray(markers) && markers.length > 0 && global.LightweightCharts.createSeriesMarkers) {
      const barDates = sortedBars.map((b) => b.time);
      const tvMarkers = [];
      for (const m of markers) {
        let matchedTime = m.date;
        if (!byDate.has(matchedTime)) {
          const prev = [...barDates].reverse().find((d) => d <= m.date);
          matchedTime = prev || barDates[0];
        }
        const isBuy = m.type === 'BUY';
        tvMarkers.push({
          time: matchedTime,
          position: isBuy ? 'belowBar' : 'aboveBar',
          color: isBuy ? '#3b82f6' : '#f59e0b',
          shape: isBuy ? 'arrowUp' : 'arrowDown',
          text: `${isBuy ? '買' : '賣'} $${m.price} (${m.shares}股)`
        });
      }
      tvMarkers.sort((a, b) => a.time.localeCompare(b.time));
      global.LightweightCharts.createSeriesMarkers(candleSeries, tvMarkers);
    }

    klineChart.timeScale().fitContent();

    const updateBarTooltip = (dateStr) => {
      if (!tooltipEl) return;
      const b = byDate.get(dateStr) || sortedBars[sortedBars.length - 1];
      if (!b) return;
      tooltipEl.innerHTML =
        `<strong>${b.time}</strong> ｜ 開：$${b.open} ｜ 高：$${b.high} ｜ 低：$${b.low} ｜ 收：<strong>$${b.close}</strong>`;
    };
    updateBarTooltip(sortedBars[sortedBars.length - 1].time);

    klineChart.subscribeCrosshairMove((param) => {
      if (!param || !param.time) {
        updateBarTooltip(sortedBars[sortedBars.length - 1].time);
        return;
      }
      if (typeof param.time === 'string' && byDate.has(param.time)) {
        updateBarTooltip(param.time);
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      let lastW = Math.floor(container.clientWidth);
      let lastH = Math.floor(container.clientHeight);
      klineResizeObserver = new ResizeObserver(() => {
        if (!klineChart) return;
        const w = Math.floor(container.clientWidth);
        const h = Math.floor(container.clientHeight);
        if (w > 50 && h > 50 && (Math.abs(w - lastW) > 1 || Math.abs(h - lastH) > 1)) {
          lastW = w;
          lastH = h;
          klineChart.applyOptions({ width: w, height: h });
        }
      });
      klineResizeObserver.observe(container);
    }
  }

  function renderAlphaBarChart(canvas, symbolBreakdown) {
    const emptyEl = document.getElementById('alphaBarEmpty');
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(300, Math.floor(rect.width));
    const height = Math.max(240, Math.floor(rect.height));
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (!symbolBreakdown || symbolBreakdown.length === 0) {
      if (emptyEl) emptyEl.classList.remove('hidden');
      return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');

    const items = symbolBreakdown.slice(0, 8);
    const theme = getThemeColors();

    const pad = { top: 14, right: 76, bottom: 20, left: 104 };
    const plotW = Math.max(80, width - pad.left - pad.right);
    const plotH = height - pad.top - pad.bottom;

    const maxAbs = Math.max(1000, ...items.map((x) => Math.abs(x.totalAlpha)));
    const zeroX = pad.left + plotW / 2;

    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(zeroX, pad.top);
    ctx.lineTo(zeroX, height - pad.bottom);
    ctx.stroke();

    const rowH = plotH / items.length;
    const barH = Math.min(22, rowH * 0.54);

    items.forEach((item, idx) => {
      const cy = pad.top + rowH * idx + rowH / 2;
      const barW = (Math.abs(item.totalAlpha) / maxAbs) * (plotW / 2 - 4);
      const isWin = item.totalAlpha >= 0;

      // Left column: Stock symbol + short name (never overlaps bar!)
      ctx.font = '12px "Fira Sans", -apple-system, BlinkMacSystemFont, "Microsoft JhengHei", sans-serif';
      ctx.fillStyle = theme.text;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const shortName = item.name && item.name !== item.symbol ? item.name.slice(0, 3) : '';
      const label = `${item.symbol}${shortName ? ' ' + shortName : ''}`;
      ctx.fillText(label, pad.left - 10, cy);

      // Center diverging bar
      ctx.fillStyle = isWin ? theme.up : theme.down;
      const x = isWin ? zeroX : zeroX - barW;
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(x, cy - barH / 2, Math.max(3, barW), barH, 4);
      } else {
        ctx.rect(x, cy - barH / 2, Math.max(3, barW), barH);
      }
      ctx.fill();

      // Right dedicated column: Value text (zero overlap at 375px & 1440px!)
      ctx.font = '600 11.5px "Fira Code", monospace';
      ctx.fillStyle = isWin ? theme.up : theme.down;
      ctx.textAlign = 'right';
      const valText = `${isWin ? '+' : '\u2212'}${formatCompactNT(Math.abs(item.totalAlpha))}`;
      ctx.fillText(valText, width - 8, cy);
    });
  }

  function renderAllocationDonut(canvas, legendEl, allocation) {
    const emptyEl = document.getElementById('allocationEmpty');
    const dpr = window.devicePixelRatio || 1;
    const size = 210;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    if (!allocation || allocation.length === 0) {
      if (emptyEl) emptyEl.classList.remove('hidden');
      if (legendEl) legendEl.innerHTML = '';
      return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');

    const theme = getThemeColors();
    const cx = size / 2;
    const cy = size / 2;
    const outerR = 88;
    const innerR = 58;

    let startAngle = -Math.PI / 2;
    allocation.forEach((item, idx) => {
      const slice = (item.weightPct / 100) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(cx, cy, outerR, startAngle, startAngle + slice);
      ctx.arc(cx, cy, innerR, startAngle + slice, startAngle, true);
      ctx.closePath();
      ctx.fillStyle = DONUT_PALETTE[idx % DONUT_PALETTE.length];
      ctx.fill();
      startAngle += slice;
    });

    // Center text
    ctx.fillStyle = theme.muted;
    ctx.font = '11px "Inter", "Microsoft JhengHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('持股檔數', cx, cy - 10);

    ctx.fillStyle = theme.text;
    ctx.font = 'bold 20px "Inter", sans-serif';
    ctx.fillText(`${allocation.length} 檔`, cx, cy + 12);

    if (legendEl) {
      legendEl.innerHTML = allocation
        .map((item, idx) => {
          const color = DONUT_PALETTE[idx % DONUT_PALETTE.length];
          return `
            <div class="donut-legend-row">
              <div class="donut-legend-left">
                <i class="dot" style="background:${color}"></i>
                <strong>${item.symbol}</strong>
                <span class="muted-text">${item.name !== item.symbol ? item.name : ''}</span>
              </div>
              <div>
                <strong>${item.weightPct.toFixed(1)}%</strong>
                <span class="muted-text money-sensitive"> (${formatCompactNT(item.marketValue)})</span>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  let backtestChart = null;
  let backtestResizeObserver = null;

  function renderBacktestChart(container, series, stockLabel, benchLabel, stock2Label = '') {
    if (backtestResizeObserver) {
      backtestResizeObserver.disconnect();
      backtestResizeObserver = null;
    }
    if (backtestChart) {
      backtestChart.remove();
      backtestChart = null;
    }
    if (!container || !series || series.length < 2 || !global.LightweightCharts) return;

    const theme = getThemeColors();
    const initW = Math.max(280, Math.floor(container.clientWidth || container.getBoundingClientRect().width));
    const initH = 320;
    backtestChart = global.LightweightCharts.createChart(container, {
      width: initW,
      height: initH,
      layout: {
        background: { type: 'solid', color: 'transparent' },
        textColor: theme.muted,
        fontFamily: '"Fira Sans", -apple-system, BlinkMacSystemFont, "Microsoft JhengHei", sans-serif',
        attributionLogo: false
      },
      grid: { vertLines: { color: theme.grid }, horzLines: { color: theme.grid } },
      rightPriceScale: { borderColor: theme.border, scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: { borderColor: theme.border, timeVisible: false, minBarSpacing: 0.05, rightOffset: 4 },
      localization: CHART_LOCALIZATION
    });

    const pctFmt = { type: 'custom', formatter: (v) => `${v >= 0 ? '+' : ''}${Number(v).toFixed(1)}%` };
    const benchS = backtestChart.addSeries(global.LightweightCharts.LineSeries, {
      color: '#f59e0b',
      lineWidth: 2,
      lineStyle: 2,
      priceFormat: pctFmt,
      title: benchLabel
    });
    const stockS = backtestChart.addSeries(global.LightweightCharts.LineSeries, {
      color: '#8b5cf6',
      lineWidth: 2.6,
      priceFormat: pctFmt,
      title: stockLabel
    });

    benchS.setData(series.map((p) => ({ time: p.date, value: Number(p.benchReturnPct || 0) })));
    stockS.setData(series.map((p) => ({ time: p.date, value: Number(p.stockReturnPct || 0) })));

    if (stock2Label && series.some((p) => p.stock2ReturnPct !== undefined)) {
      const stock2S = backtestChart.addSeries(global.LightweightCharts.LineSeries, {
        color: '#06b6d4',
        lineWidth: 2.4,
        priceFormat: pctFmt,
        title: stock2Label
      });
      stock2S.setData(series.map((p) => ({ time: p.date, value: Number(p.stock2ReturnPct || 0) })));
    }

    backtestChart.timeScale().fitContent();

    if (typeof ResizeObserver !== 'undefined') {
      let lastW = initW;
      backtestResizeObserver = new ResizeObserver(() => {
        if (!backtestChart) return;
        const w = Math.floor(container.clientWidth);
        if (w > 100 && Math.abs(w - lastW) > 2) {
          lastW = w;
          backtestChart.applyOptions({ width: w, height: initH });
        }
      });
      backtestResizeObserver.observe(container);
    }
  }

  function renderCohortHistogram(canvas, cohort) {
    if (!canvas || !cohort || !Array.isArray(cohort.bins) || cohort.bins.length === 0) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(300, Math.floor(rect.width));
    const height = Math.max(200, Math.floor(rect.height));
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const theme = getThemeColors();
    const bins = cohort.bins;
    const maxCount = Math.max(10, ...bins.map((b) => b.count));

    const pad = { top: 28, right: 16, bottom: 32, left: 36 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    const barGap = 4;
    const barW = Math.max(8, (plotW - barGap * (bins.length - 1)) / bins.length);

    // Subtle horizontal grid
    ctx.strokeStyle = theme.grid;
    ctx.lineWidth = 1;
    for (let i = 0; i <= 3; i++) {
      const y = pad.top + (plotH * i) / 3;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(width - pad.right, y);
      ctx.stroke();
    }

    // Draw bars
    bins.forEach((b, idx) => {
      const x = pad.left + idx * (barW + barGap);
      const h = (b.count / maxCount) * plotH;
      const y = pad.top + plotH - h;

      let fill = b.from >= 0 ? 'rgba(239, 83, 102, 0.32)' : 'rgba(46, 184, 134, 0.28)';
      if (b.isUserBin) fill = '#3b82f6';

      ctx.fillStyle = fill;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, barW, Math.max(2, h), [4, 4, 0, 0]);
      else ctx.rect(x, y, barW, Math.max(2, h));
      ctx.fill();

      // Highlight user pin above bar
      if (b.isUserBin) {
        ctx.fillStyle = '#60a5fa';
        ctx.font = 'bold 11px "IBM Plex Sans", "Microsoft JhengHei", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(`你在這裡 (${cohort.userAlphaPct >= 0 ? '+' : ''}${cohort.userAlphaPct}%)`, x + barW / 2, Math.max(12, y - 8));
      }

      // X axis labels (every 2nd bin)
      if (idx % 2 === 0) {
        ctx.fillStyle = theme.muted;
        ctx.font = '10.5px "IBM Plex Mono", monospace';
        ctx.textAlign = 'center';
        ctx.fillText(b.label, x + barW / 2, height - 10);
      }
    });

    // Zero line (0050 benchmark = 0% alpha)
    const zeroIdx = bins.findIndex((b) => b.from === 0);
    if (zeroIdx >= 0) {
      const zx = pad.left + zeroIdx * (barW + barGap) - barGap / 2;
      ctx.strokeStyle = '#d99b26';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(zx, pad.top - 4);
      ctx.lineTo(zx, pad.top + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = '#d99b26';
      ctx.font = 'bold 10.5px "IBM Plex Sans", sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('0050 基準(0%)', zx + 4, pad.top + 8);
    }
  }

  function renderShareCardPng(d, hideAmounts = false, diagnosisText = '') {
    const W = 1080;
    const H = 640;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    const s = d.summary || {};
    const bench = d.benchmarkSymbol || '0050';
    const win = Number(s.totalAlpha || 0) >= 0;
    const accentColor = win ? '#f43f5e' : '#10b981';

    // Deep Amethyst Obsidian background
    const bgGrad = ctx.createLinearGradient(0, 0, W, H);
    bgGrad.addColorStop(0, '#07080f');
    bgGrad.addColorStop(0.55, '#101322');
    bgGrad.addColorStop(1, '#090b12');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    // Subtle top ambient glow
    const rad = ctx.createRadialGradient(W * 0.5, 0, 20, W * 0.5, 0, 560);
    rad.addColorStop(0, win ? 'rgba(244, 63, 94, 0.22)' : 'rgba(124, 58, 237, 0.24)');
    rad.addColorStop(1, 'transparent');
    ctx.fillStyle = rad;
    ctx.fillRect(0, 0, W, H);

    // Outer frame border
    ctx.strokeStyle = 'rgba(196, 181, 253, 0.22)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(24, 24, W - 48, H - 48, 24);
    ctx.stroke();

    // Header brand & date
    ctx.fillStyle = '#ddd6fe';
    ctx.font = 'bold 26px "Fira Sans", "Microsoft JhengHei", sans-serif';
    ctx.fillText(`不如買 ${bench}？`, 64, 86);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '500 18px "Fira Code", monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`實測戰績報告 · ${new Date().toISOString().slice(0, 10)}`, W - 64, 84);
    ctx.textAlign = 'left';

    // Verdict badge pill
    const badgeText = win ? `▲ 選股成功打敗 ${bench}` : `▼ 落後大盤 · 不如買 ${bench}`;
    ctx.fillStyle = win ? 'rgba(244, 63, 94, 0.16)' : 'rgba(16, 185, 129, 0.16)';
    ctx.strokeStyle = win ? 'rgba(244, 63, 94, 0.5)' : 'rgba(16, 185, 129, 0.45)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(64, 126, 330, 44, 22);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = accentColor;
    ctx.font = 'bold 20px "Fira Sans", "Microsoft JhengHei", sans-serif';
    ctx.fillText(badgeText, 86, 155);

    // Main Giant Alpha Number
    const fmtPctLocal = (v) => `${Number(v) >= 0 ? '+' : '-'}${Math.abs(Number(v || 0)).toFixed(2)}%`;
    const fmtMoneyLocal = (v) => `${Number(v) >= 0 ? '+' : '\u2212'}NT$${Math.round(Math.abs(Number(v || 0))).toLocaleString('zh-TW')}`;

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 34px "Fira Sans", "Microsoft JhengHei", sans-serif';
    ctx.fillText(win ? `我的選股領先 ${bench}` : `我的選股落後 ${bench}`, 64, 232);

    ctx.fillStyle = accentColor;
    ctx.font = 'bold 68px "Fira Code", monospace';
    const heroNum = hideAmounts ? fmtPctLocal(s.totalAlphaPct) : `${fmtMoneyLocal(s.totalAlpha)} (${fmtPctLocal(s.totalAlphaPct)})`;
    ctx.fillText(heroNum, 64, 316);

    // 3 Stat Cards at bottom
    const cards = [
      {
        label: '我的個股總報酬',
        val: fmtPctLocal(s.totalStockReturnPct),
        sub: hideAmounts ? '（已隱藏真實金額）' : `總損益 ${fmtMoneyLocal(s.totalStockProfit)}`,
        color: Number(s.totalStockReturnPct || 0) >= 0 ? '#f43f5e' : '#10b981'
      },
      {
        label: `同期買 ${bench} 總報酬`,
        val: fmtPctLocal(s.totalBenchmarkReturnPct),
        sub: hideAmounts ? '等額同日投入模擬' : `同期損益 ${fmtMoneyLocal(s.totalBenchmarkProfit)}`,
        color: Number(s.totalBenchmarkReturnPct || 0) >= 0 ? '#f43f5e' : '#10b981'
      },
      {
        label: '王牌持股 / 勝率',
        val:
          d.symbolBreakdown && d.symbolBreakdown.length > 0
            ? `${d.symbolBreakdown[0].symbol} ${d.symbolBreakdown[0].name}`
            : '--',
        sub: s.closedTradesCount > 0 ? `已結清勝率 ${s.winRatePct}%` : `目前持有 ${s.openPositionsCount || 0} 檔標的`,
        color: '#ddd6fe'
      }
    ];

    const cardW = (W - 128 - 40) / 3;
    cards.forEach((c, idx) => {
      const cx = 64 + idx * (cardW + 20);
      const cy = 376;
      ctx.fillStyle = 'rgba(22, 26, 40, 0.92)';
      ctx.strokeStyle = 'rgba(196, 181, 253, 0.18)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(cx, cy, cardW, 176, 16);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 18px "Fira Sans", "Microsoft JhengHei", sans-serif';
      ctx.fillText(c.label, cx + 22, cy + 42);

      ctx.fillStyle = c.color;
      ctx.font = idx === 2 ? 'bold 26px "Fira Sans", "Microsoft JhengHei", sans-serif' : 'bold 38px "Fira Code", monospace';
      ctx.fillText(String(c.val).slice(0, 12), cx + 22, cy + 104);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '500 16px "Fira Sans", "Microsoft JhengHei", sans-serif';
      ctx.fillText(c.sub, cx + 22, cy + 146);
    });

    // Footer diagnosis & watermark
    if (diagnosisText) {
      ctx.fillStyle = '#ddd6fe';
      ctx.font = '600 18px "Fira Sans", "Microsoft JhengHei", sans-serif';
      ctx.fillText(`診斷評語：${String(diagnosisText).slice(0, 44)}`, 64, H - 62);
    }
    ctx.fillStyle = '#64748b';
    ctx.font = '500 15px "Fira Sans", "Microsoft JhengHei", sans-serif';
    ctx.fillText('由「不如買 0050？」台股報酬參照系統自動生成（含除息配息與手續費）', 64, H - 34);

    return canvas.toDataURL('image/png');
  }

  function renderMonthlyDividendChart(canvas, dividendRecords) {
    const emptyEl = document.getElementById('dividendMonthlyEmpty');
    if (!canvas) return;
    const records = Array.isArray(dividendRecords) ? dividendRecords : [];
    const stockByM = new Array(12).fill(0);
    const benchByM = new Array(12).fill(0);
    let totalAny = 0;
    for (const d of records) {
      const m = Number(String(d.date || '').slice(5, 7)) - 1;
      if (m >= 0 && m < 12) {
        const s = Number(d.stockDividend || 0);
        const b = Number(d.benchmarkDividend || 0);
        stockByM[m] += s;
        benchByM[m] += b;
        totalAny += s + b;
      }
    }

    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(300, Math.floor(rect.width));
    const height = Math.max(180, Math.floor(rect.height));
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    if (totalAny <= 0) {
      if (emptyEl) emptyEl.classList.remove('hidden');
      return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');

    const theme = getThemeColors();
    const pad = { top: 24, right: 14, bottom: 28, left: 14 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    const maxVal = Math.max(1, ...stockByM, ...benchByM);
    const groupW = plotW / 12;
    const barW = Math.max(5, Math.min(16, groupW * 0.34));

    ctx.strokeStyle = theme.grid;
    ctx.lineWidth = 1;
    for (let g = 0; g <= 3; g++) {
      const y = pad.top + (plotH * g) / 3;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(width - pad.right, y);
      ctx.stroke();
    }

    for (let m = 0; m < 12; m++) {
      const cx = pad.left + m * groupW + groupW / 2;
      const sH = (stockByM[m] / maxVal) * plotH;
      const bH = (benchByM[m] / maxVal) * plotH;

      if (sH > 0) {
        ctx.fillStyle = '#8b5cf6';
        ctx.beginPath();
        ctx.roundRect(cx - barW - 1.5, pad.top + plotH - sH, barW, Math.max(2, sH), [3, 3, 0, 0]);
        ctx.fill();
      }
      if (bH > 0) {
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.roundRect(cx + 1.5, pad.top + plotH - bH, barW, Math.max(2, bH), [3, 3, 0, 0]);
        ctx.fill();
      }

      const topVal = Math.max(stockByM[m], benchByM[m]);
      if (topVal > 0) {
        ctx.fillStyle = theme.muted;
        ctx.font = '600 9.5px "Fira Code", monospace';
        ctx.textAlign = 'center';
        const lbl = topVal >= 1000 ? `${(topVal / 1000).toFixed(1)}k` : `${Math.round(topVal)}`;
        ctx.fillText(lbl, cx, pad.top + plotH - Math.max(sH, bH) - 5);
      }

      ctx.fillStyle = theme.muted;
      ctx.font = '500 10.5px "Fira Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`${m + 1}月`, cx, height - 8);
    }
  }

  global.StockCharts = {
    renderEquityCurveChart,
    renderStockKlineChart,
    renderAlphaBarChart,
    renderAllocationDonut,
    renderBacktestChart,
    renderCohortHistogram,
    renderShareCardPng,
    renderMonthlyDividendChart
  };
})(window);
