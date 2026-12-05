'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_SETTINGS = {
  fee_rate: 0.001425,
  fee_discount: 0.6,
  stock_tax_rate: 0.003,
  etf_tax_rate: 0.001,
  min_fee: 20,
  include_fees: true,
  benchmark_symbol: '0050',
  color_scheme: 'tw', // 'tw' = 紅漲綠跌, 'us' = 綠漲紅跌
  theme: 'graphite',  // 'graphite' | 'editorial' | 'mocha' | 'latte' | 'nord' | 'emerald'
  gemini_api_key: '',
  last_dividend_sync: '',
  etf_arena_mode: 'top20',
  custom_etf_list: []
};

class PortfolioDB {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.init();
  }

  hasColumn(tableName, colName) {
    const cols = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    return cols.some((c) => c.name === colName);
  }

  init() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL CHECK(type IN ('BUY', 'SELL', 'DIVIDEND')),
        date TEXT NOT NULL,
        symbol TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        shares REAL NOT NULL DEFAULT 0,
        price REAL NOT NULL DEFAULT 0,
        fee REAL NOT NULL DEFAULT 0,
        tax REAL NOT NULL DEFAULT 0,
        benchmark_price REAL NOT NULL DEFAULT 0,
        benchmark_dividend REAL NOT NULL DEFAULT 0,
        tag TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        source_key TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE INDEX IF NOT EXISTS idx_tx_date_id ON transactions(date, id);
      CREATE INDEX IF NOT EXISTS idx_tx_symbol ON transactions(symbol);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS price_cache (
        symbol TEXT NOT NULL,
        date TEXT NOT NULL,
        price REAL NOT NULL,
        open REAL DEFAULT NULL,
        high REAL DEFAULT NULL,
        low REAL DEFAULT NULL,
        adj_close REAL DEFAULT NULL,
        name TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'manual',
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        PRIMARY KEY (symbol, date)
      );

      CREATE TABLE IF NOT EXISTS latest_prices (
        symbol TEXT PRIMARY KEY,
        price REAL NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        market_date TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'manual',
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS stock_directory (
        symbol TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        market TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
    `);

    // Safe schema migrations for existing v1/v2 databases
    const txMigrations = [
      ['source_key', `ALTER TABLE transactions ADD COLUMN source_key TEXT NOT NULL DEFAULT ''`],
      ['tag', `ALTER TABLE transactions ADD COLUMN tag TEXT NOT NULL DEFAULT ''`]
    ];
    for (const [col, sql] of txMigrations) {
      if (!this.hasColumn('transactions', col)) this.db.exec(sql);
    }

    const cacheMigrations = [
      ['open', `ALTER TABLE price_cache ADD COLUMN open REAL DEFAULT NULL`],
      ['high', `ALTER TABLE price_cache ADD COLUMN high REAL DEFAULT NULL`],
      ['low', `ALTER TABLE price_cache ADD COLUMN low REAL DEFAULT NULL`],
      ['adj_close', `ALTER TABLE price_cache ADD COLUMN adj_close REAL DEFAULT NULL`]
    ];
    for (const [col, sql] of cacheMigrations) {
      if (!this.hasColumn('price_cache', col)) this.db.exec(sql);
    }

    const insertSetting = this.db.prepare(
      'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
    );
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      insertSetting.run(k, JSON.stringify(v));
    }
  }

  close() {
    this.db.close();
  }

  // --- Rolling Local Auto-Backup (keeps last 14 snapshots) ---
  createAutoBackup() {
    if (this.dbPath === ':memory:') return null;
    try {
      const backupDir = path.join(path.dirname(this.dbPath), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const dateStamp = new Date().toISOString().slice(0, 10);
      const filePath = path.join(backupDir, `auto-backup-${dateStamp}.json`);
      const payload = {
        exportedAt: new Date().toISOString(),
        version: 3,
        settings: this.getSettings(),
        transactions: this.listTransactions(),
        latestPrices: Object.values(this.getLatestPrices())
      };
      fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');

      // Prune old backups beyond 14 days
      const files = fs
        .readdirSync(backupDir)
        .filter((f) => f.startsWith('auto-backup-') && f.endsWith('.json'))
        .sort();
      while (files.length > 14) {
        const oldest = files.shift();
        try {
          fs.unlinkSync(path.join(backupDir, oldest));
        } catch {
          // ignore
        }
      }
      return filePath;
    } catch {
      return null;
    }
  }

  listAutoBackups() {
    if (this.dbPath === ':memory:') return [];
    const backupDir = path.join(path.dirname(this.dbPath), 'backups');
    if (!fs.existsSync(backupDir)) return [];
    return fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith('auto-backup-') && f.endsWith('.json'))
      .sort()
      .reverse();
  }

  // --- Settings ---
  getSettings() {
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    const result = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      try {
        result[row.key] = JSON.parse(row.value);
      } catch {
        result[row.key] = row.value;
      }
    }
    return result;
  }

  updateSettings(patch) {
    const stmt = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
    for (const [k, v] of Object.entries(patch)) {
      if (k in DEFAULT_SETTINGS) {
        stmt.run(k, JSON.stringify(v));
      }
    }
    return this.getSettings();
  }

  // --- Transactions ---
  listTransactions() {
    return this.db
      .prepare(
        `SELECT * FROM transactions
         ORDER BY date ASC,
           CASE type WHEN 'BUY' THEN 1 WHEN 'DIVIDEND' THEN 2 WHEN 'SELL' THEN 3 END ASC,
           id ASC`
      )
      .all();
  }

  getTransaction(id) {
    return this.db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
  }

  getTransactionBySourceKey(sourceKey) {
    if (!sourceKey) return null;
    return this.db.prepare('SELECT * FROM transactions WHERE source_key = ?').get(sourceKey);
  }

  addTransaction(tx, skipBackup = false) {
    const stmt = this.db.prepare(`
      INSERT INTO transactions
        (type, date, symbol, name, shares, price, fee, tax, benchmark_price, benchmark_dividend, tag, note, source_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      tx.type,
      tx.date,
      String(tx.symbol).trim().toUpperCase(),
      String(tx.name || '').trim(),
      Number(tx.shares || 0),
      Number(tx.price || 0),
      Number(tx.fee || 0),
      Number(tx.tax || 0),
      Number(tx.benchmark_price || 0),
      Number(tx.benchmark_dividend || 0),
      String(tx.tag || '').trim(),
      String(tx.note || '').trim(),
      String(tx.source_key || '').trim()
    );
    if (!skipBackup) this.createAutoBackup();
    return this.getTransaction(Number(info.lastInsertRowid));
  }

  updateTransaction(id, tx) {
    const existing = this.getTransaction(id);
    if (!existing) return null;
    const stmt = this.db.prepare(`
      UPDATE transactions
      SET type = ?, date = ?, symbol = ?, name = ?, shares = ?, price = ?,
          fee = ?, tax = ?, benchmark_price = ?, benchmark_dividend = ?, tag = ?, note = ?, source_key = ?
      WHERE id = ?
    `);
    stmt.run(
      tx.type ?? existing.type,
      tx.date ?? existing.date,
      String(tx.symbol ?? existing.symbol).trim().toUpperCase(),
      String(tx.name ?? existing.name).trim(),
      Number(tx.shares ?? existing.shares),
      Number(tx.price ?? existing.price),
      Number(tx.fee ?? existing.fee),
      Number(tx.tax ?? existing.tax),
      Number(tx.benchmark_price ?? existing.benchmark_price),
      Number(tx.benchmark_dividend ?? existing.benchmark_dividend),
      String(tx.tag ?? existing.tag ?? '').trim(),
      String(tx.note ?? existing.note).trim(),
      String(tx.source_key ?? existing.source_key).trim(),
      id
    );
    this.createAutoBackup();
    return this.getTransaction(id);
  }

  updateTransactionBenchmarkPrice(id, benchmarkPrice) {
    this.db
      .prepare('UPDATE transactions SET benchmark_price = ? WHERE id = ?')
      .run(Number(benchmarkPrice), id);
  }

  deleteTransaction(id) {
    const info = this.db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
    if (info.changes > 0) this.createAutoBackup();
    return info.changes > 0;
  }

  deleteBySourceKeyPrefix(prefix) {
    const info = this.db.prepare('DELETE FROM transactions WHERE source_key LIKE ?').run(`${prefix}%`);
    return info.changes;
  }

  replaceAllData({ transactions = [], settings = null, latestPrices = [] }) {
    this.db.exec('BEGIN TRANSACTION');
    try {
      this.db.exec('DELETE FROM transactions');
      const insertTx = this.db.prepare(`
        INSERT INTO transactions
          (type, date, symbol, name, shares, price, fee, tax, benchmark_price, benchmark_dividend, tag, note, source_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const tx of transactions) {
        insertTx.run(
          tx.type,
          tx.date,
          String(tx.symbol).trim().toUpperCase(),
          String(tx.name || '').trim(),
          Number(tx.shares || 0),
          Number(tx.price || 0),
          Number(tx.fee || 0),
          Number(tx.tax || 0),
          Number(tx.benchmark_price || 0),
          Number(tx.benchmark_dividend || 0),
          String(tx.tag || '').trim(),
          String(tx.note || '').trim(),
          String(tx.source_key || '').trim()
        );
      }
      if (settings && typeof settings === 'object') {
        this.updateSettings(settings);
      }
      if (Array.isArray(latestPrices)) {
        for (const p of latestPrices) {
          if (p && p.symbol && Number(p.price) > 0) {
            this.upsertLatestPrice(p.symbol, Number(p.price), p.name || '', p.market_date || '', p.source || 'import');
          }
        }
      }
      this.db.exec('COMMIT');
      this.createAutoBackup();
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Historical Prices & OHLC Cache ---
  getCachedPrice(symbol, date) {
    return this.db
      .prepare('SELECT * FROM price_cache WHERE symbol = ? AND date = ?')
      .get(String(symbol).trim().toUpperCase(), date);
  }

  getCachedSeries(symbol, startDate, endDate) {
    return this.db
      .prepare(
        `SELECT date, price AS close, open, high, low, adj_close AS adjClose
         FROM price_cache
         WHERE symbol = ? AND date >= ? AND date <= ?
         ORDER BY date ASC`
      )
      .all(String(symbol).trim().toUpperCase(), startDate, endDate);
  }

  setCachedPrice(symbol, date, price, name = '', source = 'api', ohlc = null) {
    this.db
      .prepare(`
        INSERT INTO price_cache (symbol, date, price, open, high, low, adj_close, name, source, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
        ON CONFLICT(symbol, date) DO UPDATE SET
          price = excluded.price,
          open = COALESCE(excluded.open, price_cache.open),
          high = COALESCE(excluded.high, price_cache.high),
          low = COALESCE(excluded.low, price_cache.low),
          adj_close = COALESCE(excluded.adj_close, price_cache.adj_close),
          name = CASE WHEN excluded.name != '' THEN excluded.name ELSE price_cache.name END,
          source = excluded.source,
          updated_at = datetime('now', 'localtime')
      `)
      .run(
        String(symbol).trim().toUpperCase(),
        date,
        Number(price),
        ohlc && ohlc.open != null ? Number(ohlc.open) : null,
        ohlc && ohlc.high != null ? Number(ohlc.high) : null,
        ohlc && ohlc.low != null ? Number(ohlc.low) : null,
        ohlc && ohlc.adjClose != null ? Number(ohlc.adjClose) : null,
        name,
        source
      );
  }

  setCachedSeriesBatch(symbol, bars, name = '', source = 'yahoo') {
    const sym = String(symbol).trim().toUpperCase();
    const stmt = this.db.prepare(`
      INSERT INTO price_cache (symbol, date, price, open, high, low, adj_close, name, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
      ON CONFLICT(symbol, date) DO UPDATE SET
        price = excluded.price,
        open = COALESCE(excluded.open, price_cache.open),
        high = COALESCE(excluded.high, price_cache.high),
        low = COALESCE(excluded.low, price_cache.low),
        adj_close = COALESCE(excluded.adj_close, price_cache.adj_close),
        name = CASE WHEN excluded.name != '' THEN excluded.name ELSE price_cache.name END,
        source = excluded.source,
        updated_at = datetime('now', 'localtime')
    `);
    this.db.exec('BEGIN TRANSACTION');
    try {
      for (const b of bars) {
        if (!b.date || !(b.close > 0)) continue;
        stmt.run(
          sym,
          b.date,
          Number(b.close),
          b.open != null ? Number(b.open) : null,
          b.high != null ? Number(b.high) : null,
          b.low != null ? Number(b.low) : null,
          b.adjClose != null ? Number(b.adjClose) : null,
          name,
          source
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Latest Prices ---
  getLatestPrices() {
    const rows = this.db.prepare('SELECT * FROM latest_prices').all();
    const map = {};
    for (const r of rows) {
      map[r.symbol] = r;
    }
    return map;
  }

  upsertLatestPrice(symbol, price, name = '', marketDate = '', source = 'api') {
    const sym = String(symbol).trim().toUpperCase();
    this.db
      .prepare(`
        INSERT INTO latest_prices (symbol, price, name, market_date, source, updated_at)
        VALUES (?, ?, ?, ?, ?, datetime('now', 'localtime'))
        ON CONFLICT(symbol) DO UPDATE SET
          price = excluded.price,
          name = CASE WHEN excluded.name != '' THEN excluded.name ELSE latest_prices.name END,
          market_date = CASE WHEN excluded.market_date != '' THEN excluded.market_date ELSE latest_prices.market_date END,
          source = excluded.source,
          updated_at = datetime('now', 'localtime')
      `)
      .run(sym, Number(price), name, marketDate, source);
  }

  // --- Stock Directory ---
  getStockDirectoryList() {
    return this.db
      .prepare('SELECT symbol, name, market FROM stock_directory ORDER BY symbol ASC')
      .all();
  }

  getStockDirectoryMap() {
    const rows = this.db.prepare('SELECT symbol, name FROM stock_directory').all();
    const map = {};
    for (const r of rows) {
      map[r.symbol] = r.name;
    }
    return map;
  }

  getStockDirectoryCount() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM stock_directory').get();
    return row ? Number(row.cnt) : 0;
  }

  upsertStockDirectoryBatch(entries) {
    const stmt = this.db.prepare(`
      INSERT INTO stock_directory (symbol, name, market, updated_at)
      VALUES (?, ?, ?, datetime('now', 'localtime'))
      ON CONFLICT(symbol) DO UPDATE SET
        name = excluded.name,
        market = excluded.market,
        updated_at = datetime('now', 'localtime')
    `);
    this.db.exec('BEGIN TRANSACTION');
    try {
      for (const e of entries) {
        if (!e.symbol || !e.name) continue;
        stmt.run(String(e.symbol).trim().toUpperCase(), String(e.name).trim(), String(e.market || ''));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

module.exports = { PortfolioDB, DEFAULT_SETTINGS };
