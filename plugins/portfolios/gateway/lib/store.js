import { mkdirSync } from "fs";
import { dirname } from "path";

// Portfolio ledger. Positions are never stored — they are replayed from the
// append-only trades table, so a voided trade simply drops out of the math.

const stores = new Map();

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS portfolios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_key TEXT NOT NULL,
    platform TEXT NOT NULL,
    workspace TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    owner_name TEXT,
    name TEXT NOT NULL COLLATE NOCASE,
    kind TEXT NOT NULL CHECK (kind IN ('paper', 'real')),
    visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
    shared_users TEXT NOT NULL DEFAULT '[]',
    shared_channels TEXT NOT NULL DEFAULT '[]',
    is_default INTEGER NOT NULL DEFAULT 0,
    starting_cash REAL,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    archived_at TEXT,
    UNIQUE (owner_key, name)
  );
  CREATE INDEX IF NOT EXISTS idx_portfolios_owner ON portfolios(owner_key);
  CREATE INDEX IF NOT EXISTS idx_portfolios_scope ON portfolios(platform, workspace);

  CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
    strategy_id TEXT,
    strategy_label TEXT,
    action TEXT NOT NULL CHECK (action IN ('buy', 'sell')),
    asset_type TEXT NOT NULL CHECK (asset_type IN ('stock', 'etf', 'option', 'crypto', 'fund', 'other')),
    symbol TEXT NOT NULL,
    option_right TEXT CHECK (option_right IN ('call', 'put')),
    strike REAL,
    expiry TEXT,
    multiplier REAL NOT NULL DEFAULT 1,
    quantity REAL NOT NULL CHECK (quantity > 0),
    price REAL NOT NULL CHECK (price >= 0),
    price_source TEXT NOT NULL DEFAULT 'user',
    quote_detail TEXT,
    fees REAL NOT NULL DEFAULT 0,
    executed_at TEXT NOT NULL,
    note TEXT,
    raw_text TEXT,
    logged_by_user_id TEXT,
    channel_id TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    voided_at TEXT,
    void_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_trades_portfolio ON trades(portfolio_id, executed_at);
  CREATE INDEX IF NOT EXISTS idx_trades_symbol ON trades(symbol);

  CREATE TABLE IF NOT EXISTS owner_settings (
    owner_key TEXT PRIMARY KEY,
    default_group TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
`;

export function openStore({ Database, dbPath }) {
  if (!dbPath) throw new Error("portfolios db path is not configured");
  if (!stores.has(dbPath)) {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.exec(SCHEMA);
    const columns = db.prepare("PRAGMA table_info(portfolios)").all().map((c) => c.name);
    if (!columns.includes("account_type")) db.exec("ALTER TABLE portfolios ADD COLUMN account_type TEXT");
    if (!columns.includes("groups")) db.exec("ALTER TABLE portfolios ADD COLUMN groups TEXT NOT NULL DEFAULT '[]'");
    stores.set(dbPath, db);
  }
  return stores.get(dbPath);
}

export function closeStore(dbPath) {
  const db = stores.get(dbPath);
  if (db) db.close();
  stores.delete(dbPath);
}

export const ACCOUNT_TYPES = ["taxable", "traditional_ira", "roth_ira", "401k", "hsa", "trust", "other"];

// ─── Identity + access ───

// With linkPeople, a speaker the deployment resolved to a configured person
// (admin-curated Slack ids/emails) owns one book across workspaces and agents
// sharing this DB. Person ids must mean the same human in every deployment
// that links them.
export function viewerFromContext(context = {}, { linkPeople = false } = {}) {
  if (!context.userId) return null;
  const platform = String(context.platform || "unknown");
  const workspace = String(context.workspace || "default");
  const workspaceKey = `${platform}:${workspace}:${context.userId}`;
  const personKey = linkPeople && context.personId ? `person:${context.personId}` : null;
  return {
    key: personKey || workspaceKey,
    ...(personKey ? { legacyKey: workspaceKey } : {}),
    platform,
    workspace,
    userId: String(context.userId),
    userName: context.userName || null,
    channelId: context.channelId || null,
  };
}

function parseList(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function hydratePortfolio(row) {
  if (!row) return null;
  return {
    ...row,
    is_default: Boolean(row.is_default),
    shared_users: parseList(row.shared_users),
    shared_channels: parseList(row.shared_channels),
    groups: parseList(row.groups),
  };
}

export function normalizeGroupName(name) {
  const clean = String(name || "").trim().replace(/\s+/g, " ");
  if (!clean || clean.length > 40) throw new Error("Group names must be 1-40 characters.");
  return clean;
}

export function inGroup(portfolio, group) {
  const needle = String(group).trim().toLowerCase();
  return portfolio.groups.some((g) => g.toLowerCase() === needle);
}

export function getOwnerSettings(db, ownerKey) {
  return db.prepare("SELECT * FROM owner_settings WHERE owner_key = ?").get(ownerKey) || { owner_key: ownerKey, default_group: null };
}

export function setDefaultGroup(db, ownerKey, group) {
  db.prepare(
    `INSERT INTO owner_settings (owner_key, default_group) VALUES (?, ?)
     ON CONFLICT(owner_key) DO UPDATE SET default_group = excluded.default_group, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  ).run(ownerKey, group);
}

// The one place visibility is decided. Owner always; others only inside the
// same platform+workspace and only when the owner opened it up.
export function canView(portfolio, viewer) {
  if (!portfolio || !viewer) return false;
  if (portfolio.owner_key === viewer.key) return true;
  if (portfolio.platform !== viewer.platform || portfolio.workspace !== viewer.workspace) return false;
  if (portfolio.visibility === "public") return true;
  if (portfolio.shared_users.includes(viewer.userId)) return true;
  if (viewer.channelId && portfolio.shared_channels.includes(viewer.channelId)) return true;
  return false;
}

// ─── Portfolios ───

// Move portfolios and settings from a per-workspace key to the person key the
// first time that person is seen. Name clashes get the workspace appended.
export function adoptLegacyOwner(db, viewer) {
  if (!viewer.legacyKey) return 0;
  const rows = db.prepare("SELECT id, name, workspace FROM portfolios WHERE owner_key = ?").all(viewer.legacyKey);
  if (!rows.length) return 0;
  const taken = new Set(db.prepare("SELECT lower(name) AS n FROM portfolios WHERE owner_key = ?").all(viewer.key).map((r) => r.n));
  const hasDefault = Boolean(db.prepare("SELECT 1 FROM portfolios WHERE owner_key = ? AND is_default = 1").get(viewer.key));
  db.transaction(() => {
    for (const row of rows) {
      let name = row.name;
      if (taken.has(name.toLowerCase())) name = `${row.name} (${row.workspace})`;
      taken.add(name.toLowerCase());
      db.prepare(`UPDATE portfolios SET owner_key = ?, name = ?${hasDefault ? ", is_default = 0" : ""} WHERE id = ?`).run(viewer.key, name, row.id);
    }
    const legacy = db.prepare("SELECT default_group FROM owner_settings WHERE owner_key = ?").get(viewer.legacyKey);
    const current = db.prepare("SELECT default_group FROM owner_settings WHERE owner_key = ?").get(viewer.key);
    if (legacy && !current?.default_group) setDefaultGroup(db, viewer.key, legacy.default_group);
    db.prepare("DELETE FROM owner_settings WHERE owner_key = ?").run(viewer.legacyKey);
  })();
  return rows.length;
}

export function touchOwnerName(db, viewer) {
  if (!viewer.userName) return;
  db.prepare("UPDATE portfolios SET owner_name = ? WHERE owner_key = ? AND (owner_name IS NULL OR owner_name != ?)")
    .run(viewer.userName, viewer.key, viewer.userName);
}

export function listOwnPortfolios(db, viewer, { includeArchived = false } = {}) {
  const rows = db.prepare(
    `SELECT * FROM portfolios WHERE owner_key = ? ${includeArchived ? "" : "AND archived_at IS NULL"} ORDER BY is_default DESC, id`,
  ).all(viewer.key);
  return rows.map(hydratePortfolio);
}

export function listVisiblePortfolios(db, viewer) {
  const rows = db.prepare(
    "SELECT * FROM portfolios WHERE platform = ? AND workspace = ? AND archived_at IS NULL ORDER BY owner_name, id",
  ).all(viewer.platform, viewer.workspace);
  return rows.map(hydratePortfolio).filter((p) => canView(p, viewer));
}

export function matchByName(portfolios, name) {
  if (!name) return { match: null, candidates: portfolios };
  const needle = String(name).trim().toLowerCase();
  const exact = portfolios.filter((p) => p.name.toLowerCase() === needle);
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  const partial = portfolios.filter((p) => p.name.toLowerCase().includes(needle));
  if (partial.length === 1) return { match: partial[0], candidates: partial };
  return { match: null, candidates: partial.length ? partial : portfolios };
}

export function createPortfolio(db, viewer, { name, kind, visibility = "private", startingCash = null, notes = null, accountType = null }) {
  const cleanName = String(name || "").trim();
  if (!cleanName || cleanName.length > 60) throw new Error("Portfolio name must be 1-60 characters.");
  if (!["paper", "real"].includes(kind)) throw new Error('kind must be "paper" or "real".');
  if (accountType && !ACCOUNT_TYPES.includes(accountType)) throw new Error(`account_type must be one of ${ACCOUNT_TYPES.join(", ")}.`);
  const existing = listOwnPortfolios(db, viewer, { includeArchived: true });
  if (existing.some((p) => p.name.toLowerCase() === cleanName.toLowerCase())) {
    throw new Error(`You already have a portfolio named "${cleanName}".`);
  }
  const isDefault = !existing.some((p) => p.is_default && !p.archived_at);
  const create = db.transaction(() => {
    if (isDefault) db.prepare("UPDATE portfolios SET is_default = 0 WHERE owner_key = ?").run(viewer.key);
    const info = db.prepare(
      `INSERT INTO portfolios (owner_key, platform, workspace, owner_user_id, owner_name, name, kind, visibility, is_default, starting_cash, notes, account_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(viewer.key, viewer.platform, viewer.workspace, viewer.userId, viewer.userName, cleanName, kind, visibility, isDefault ? 1 : 0, startingCash, notes, accountType);
    return info.lastInsertRowid;
  });
  return getPortfolio(db, create());
}

export function getPortfolio(db, id) {
  return hydratePortfolio(db.prepare("SELECT * FROM portfolios WHERE id = ?").get(id));
}

export function updatePortfolio(db, portfolio, fields) {
  const allowed = ["name", "visibility", "shared_users", "shared_channels", "starting_cash", "notes", "archived_at", "kind", "account_type", "groups"];
  const sets = [];
  const values = [];
  for (const [key, value] of Object.entries(fields)) {
    if (!allowed.includes(key)) continue;
    sets.push(`${key} = ?`);
    values.push(Array.isArray(value) ? JSON.stringify(value) : value);
  }
  if (!sets.length) return portfolio;
  sets.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
  db.prepare(`UPDATE portfolios SET ${sets.join(", ")} WHERE id = ?`).run(...values, portfolio.id);
  return getPortfolio(db, portfolio.id);
}

export function setDefaultPortfolio(db, viewer, portfolio) {
  db.transaction(() => {
    db.prepare("UPDATE portfolios SET is_default = 0 WHERE owner_key = ?").run(viewer.key);
    db.prepare("UPDATE portfolios SET is_default = 1 WHERE id = ?").run(portfolio.id);
  })();
  return getPortfolio(db, portfolio.id);
}

// Owners known in this workspace whose name or user id matches the query.
export function findOwners(db, viewer, query) {
  const q = String(query || "").trim().replace(/^@/, "");
  if (!q) return [];
  const rows = db.prepare(
    `SELECT DISTINCT owner_key, owner_user_id, owner_name FROM portfolios
     WHERE platform = ? AND workspace = ? AND (owner_user_id = ? OR lower(owner_name) LIKE ?)`,
  ).all(viewer.platform, viewer.workspace, q, `%${q.toLowerCase()}%`);
  return rows;
}

// ─── Trades ───

export function normalizeSymbol(symbol) {
  const s = String(symbol || "").trim().toUpperCase().replace(/^\$/, "");
  if (!/^[A-Z0-9.^=/-]{1,15}$/.test(s)) throw new Error(`Invalid symbol "${symbol}".`);
  return s;
}

export function normalizeLeg(leg) {
  const assetType = leg.asset_type || (leg.option_right || leg.strike || leg.expiry ? "option" : "stock");
  const out = {
    action: leg.action,
    asset_type: assetType,
    symbol: normalizeSymbol(leg.symbol),
    option_right: null,
    strike: null,
    expiry: null,
    multiplier: 1,
    quantity: Number(leg.quantity),
  };
  if (!["buy", "sell"].includes(out.action)) throw new Error('Each leg needs action "buy" or "sell".');
  if (!(out.quantity > 0)) throw new Error("Quantity must be a positive number (use action to say buy or sell).");
  if (assetType === "option") {
    if (!["call", "put"].includes(leg.option_right)) throw new Error(`Option leg on ${out.symbol} needs option_right "call" or "put".`);
    if (!(Number(leg.strike) > 0)) throw new Error(`Option leg on ${out.symbol} needs a strike.`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(leg.expiry || ""))) throw new Error(`Option leg on ${out.symbol} needs expiry as YYYY-MM-DD.`);
    out.option_right = leg.option_right;
    out.strike = Number(leg.strike);
    out.expiry = leg.expiry;
    out.multiplier = Number(leg.multiplier) > 0 ? Number(leg.multiplier) : 100;
  } else if (Number(leg.multiplier) > 0) {
    out.multiplier = Number(leg.multiplier);
  }
  return out;
}

export function insertTrades(db, portfolio, legs, meta = {}) {
  const stmt = db.prepare(
    `INSERT INTO trades (portfolio_id, strategy_id, strategy_label, action, asset_type, symbol, option_right, strike, expiry,
       multiplier, quantity, price, price_source, quote_detail, fees, executed_at, note, raw_text, logged_by_user_id, channel_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertAll = db.transaction(() => legs.map((leg) => {
    const info = stmt.run(
      portfolio.id, meta.strategyId || null, meta.strategyLabel || null, leg.action, leg.asset_type, leg.symbol,
      leg.option_right, leg.strike, leg.expiry, leg.multiplier, leg.quantity, leg.price, leg.price_source || "user",
      leg.quote_detail ? JSON.stringify(leg.quote_detail) : null, Number(leg.fees) || 0, meta.executedAt,
      meta.note || null, meta.rawText || null, meta.loggedBy || null, meta.channelId || null,
    );
    return info.lastInsertRowid;
  }));
  return insertAll();
}

export function listTrades(db, portfolioIds, { symbol, includeVoided = false, limit } = {}) {
  if (!portfolioIds.length) return [];
  const where = [`portfolio_id IN (${portfolioIds.map(() => "?").join(",")})`];
  const values = [...portfolioIds];
  if (!includeVoided) where.push("voided_at IS NULL");
  if (symbol) {
    where.push("symbol = ?");
    values.push(normalizeSymbol(symbol));
  }
  const order = limit ? "ORDER BY executed_at DESC, id DESC LIMIT ?" : "ORDER BY executed_at, id";
  if (limit) values.push(limit);
  return db.prepare(`SELECT * FROM trades WHERE ${where.join(" AND ")} ${order}`).all(...values);
}

export function voidTrades(db, viewer, { tradeIds = [], strategyId, reason }) {
  const own = new Set(listOwnPortfolios(db, viewer, { includeArchived: true }).map((p) => p.id));
  const rows = strategyId
    ? db.prepare("SELECT * FROM trades WHERE strategy_id = ? AND voided_at IS NULL").all(strategyId)
    : tradeIds.map((id) => db.prepare("SELECT * FROM trades WHERE id = ? AND voided_at IS NULL").get(id)).filter(Boolean);
  const mine = rows.filter((t) => own.has(t.portfolio_id));
  const stmt = db.prepare("UPDATE trades SET voided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), void_reason = ? WHERE id = ?");
  db.transaction(() => mine.forEach((t) => stmt.run(reason || null, t.id)))();
  return mine;
}

// ─── Positions ───

export function positionKey(t) {
  return t.asset_type === "option"
    ? `${t.symbol}|${t.option_right}|${t.strike}|${t.expiry}`
    : `${t.symbol}|${t.asset_type}`;
}

// Average-cost replay. qty is signed (negative = short). Reducing trades
// realize P&L against the running average; a trade that crosses zero opens
// the remainder at its own price.
export function computePositions(trades) {
  const positions = new Map();
  let cashFlow = 0;
  let fees = 0;
  for (const t of trades) {
    const signed = t.action === "buy" ? t.quantity : -t.quantity;
    const mult = t.multiplier || 1;
    cashFlow -= signed * t.price * mult;
    fees += t.fees || 0;
    const key = positionKey(t);
    let p = positions.get(key);
    if (!p) {
      p = {
        key, symbol: t.symbol, asset_type: t.asset_type, option_right: t.option_right, strike: t.strike,
        expiry: t.expiry, multiplier: mult, qty: 0, avg_price: 0, realized_pnl: 0, fees: 0,
        opened_at: null, strategies: [], trade_ids: [], basis_unknown: false,
      };
      positions.set(key, p);
    }
    p.trade_ids.push(t.id);
    if (t.price_source === "snapshot") p.basis_unknown = true;
    p.fees += t.fees || 0;
    if (t.strategy_label && !p.strategies.includes(t.strategy_label)) p.strategies.push(t.strategy_label);
    if (p.qty === 0 || Math.sign(p.qty) === Math.sign(signed)) {
      const total = Math.abs(p.qty) + Math.abs(signed);
      p.avg_price = (p.avg_price * Math.abs(p.qty) + t.price * Math.abs(signed)) / total;
      if (p.qty === 0) p.opened_at = t.executed_at;
      p.qty += signed;
    } else {
      const closing = Math.min(Math.abs(signed), Math.abs(p.qty));
      p.realized_pnl += (t.price - p.avg_price) * closing * Math.sign(p.qty) * mult;
      const remainder = Math.abs(signed) - closing;
      p.qty += Math.sign(signed) * closing;
      if (remainder > 0) {
        p.qty = Math.sign(signed) * remainder;
        p.avg_price = t.price;
        p.opened_at = t.executed_at;
      } else if (Math.abs(p.qty) < 1e-9) {
        p.qty = 0;
        p.avg_price = 0;
        p.basis_unknown = false;
      }
    }
  }
  const all = [...positions.values()].map((p) => ({ ...p, realized_pnl: round(p.realized_pnl), avg_price: round(p.avg_price, 4) }));
  return {
    open: all.filter((p) => p.qty !== 0),
    closed: all.filter((p) => p.qty === 0),
    cash_flow: round(cashFlow),
    fees: round(fees),
  };
}

export function round(value, places = 2) {
  if (value == null || Number.isNaN(value)) return value;
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

export function daysUntil(expiry, now = new Date()) {
  if (!expiry) return null;
  const end = Date.parse(`${expiry}T20:00:00Z`);
  return Math.ceil((end - now.getTime()) / 86400000);
}

// Load existing holdings as opening trades. mode: "new" (portfolio must be
// empty), "add", or "replace" (voids every active trade first). Rows without
// avg_cost must carry a snapshot price and are flagged basis-unknown.
export function importPositions(db, portfolio, rows, { asOf, mode = "new", note, loggedBy, channelId } = {}) {
  const active = listTrades(db, [portfolio.id]);
  if (mode === "new" && active.length) {
    throw new Error(`"${portfolio.name}" already has ${active.length} trades. Use mode "add" to append or "replace" to start it over from these holdings.`);
  }
  const legs = rows.map((row) => {
    const qty = Number(row.quantity);
    if (!qty) throw new Error(`Quantity for ${row.symbol} must be non-zero (negative for short positions).`);
    const leg = normalizeLeg({ ...row, action: qty > 0 ? "buy" : "sell", quantity: Math.abs(qty) });
    if (row.avg_cost != null) {
      leg.price = Number(row.avg_cost);
      leg.price_source = "import";
    } else if (row.snapshot_price != null) {
      leg.price = Number(row.snapshot_price);
      leg.price_source = "snapshot";
    } else {
      throw new Error(`${row.symbol} needs avg_cost or a snapshot price.`);
    }
    if (!(leg.price >= 0)) throw new Error(`Bad price for ${row.symbol}.`);
    leg.note = row.note;
    return leg;
  });
  return db.transaction(() => {
    let voided = 0;
    if (mode === "replace" && active.length) {
      const stmt = db.prepare("UPDATE trades SET voided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), void_reason = ? WHERE id = ?");
      for (const t of active) stmt.run(`replaced by holdings import as of ${asOf.slice(0, 10)}`, t.id);
      voided = active.length;
    }
    const ids = legs.map((leg) => insertTrades(db, portfolio, [leg], {
      strategyLabel: "opening position", executedAt: asOf, note: [note, leg.note].filter(Boolean).join(" — ") || null,
      loggedBy, channelId,
    })[0]);
    return { ids, legs, voided };
  })();
}
