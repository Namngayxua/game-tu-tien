'use strict';

const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3');
const { BASE_STATS } = require('./config/realms');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'tutien.db');

let db = null;
// Hàng đợi tuần tự hóa các giao dịch ghi để tránh xung đột transaction SQLite
let writeQueue = Promise.resolve();

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) return reject(err);
      resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row || null);
    });
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows || []);
    });
  });
}

function enqueueWrite(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

async function initDb() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

  await new Promise((resolve, reject) => {
    db = new sqlite3.Database(DB_PATH, (err) => (err ? reject(err) : resolve()));
  });

  await run('PRAGMA journal_mode = WAL');
  await run('PRAGMA synchronous = NORMAL');
  await run('PRAGMA busy_timeout = 5000');
  await run('PRAGMA foreign_keys = ON');

  await run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      canh_gioi INTEGER NOT NULL DEFAULT 1,
      tu_vi INTEGER NOT NULL DEFAULT 0,
      linh_thach INTEGER NOT NULL DEFAULT 100,
      cong_phap_lv INTEGER NOT NULL DEFAULT 1,
      hp INTEGER NOT NULL DEFAULT ${BASE_STATS.hp},
      max_hp INTEGER NOT NULL DEFAULT ${BASE_STATS.max_hp},
      atk INTEGER NOT NULL DEFAULT ${BASE_STATS.atk},
      def INTEGER NOT NULL DEFAULT ${BASE_STATS.def},
      map_id TEXT NOT NULL DEFAULT 'thanh_van_mon',
      pos_x INTEGER NOT NULL DEFAULT 4000,
      pos_y INTEGER NOT NULL DEFAULT 4000,
      equipped_robe TEXT DEFAULT NULL,
      equipped_sword TEXT DEFAULT NULL,
      equipped_pet TEXT DEFAULT NULL,
      owned_equips TEXT NOT NULL DEFAULT '[]',
      last_online INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);

  // Tự động migrate bảng users cũ: chỉ ALTER TABLE khi chưa có cột để giữ nguyên dữ liệu cũ
  const userCols = await all('PRAGMA table_info(users)');
  const colNames = new Set(userCols.map((c) => c.name));
  if (!colNames.has('equipped_robe')) {
    await run('ALTER TABLE users ADD COLUMN equipped_robe TEXT DEFAULT NULL');
  }
  if (!colNames.has('equipped_sword')) {
    await run('ALTER TABLE users ADD COLUMN equipped_sword TEXT DEFAULT NULL');
  }
  if (!colNames.has('equipped_pet')) {
    await run('ALTER TABLE users ADD COLUMN equipped_pet TEXT DEFAULT NULL');
  }
  if (!colNames.has('owned_equips')) {
    await run("ALTER TABLE users ADD COLUMN owned_equips TEXT NOT NULL DEFAULT '[]'");
  }

  await run(`
    CREATE TABLE IF NOT EXISTS inventory (
      user_id INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, item_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  return db;
}

async function createUser(username, passwordHash) {
  const now = Date.now();
  const result = await enqueueWrite(() =>
    run(
      `INSERT INTO users (
        username, password_hash, canh_gioi, tu_vi, linh_thach, cong_phap_lv,
        hp, max_hp, atk, def, map_id, pos_x, pos_y, last_online, created_at
      ) VALUES (?, ?, 1, 0, 100, 1, ?, ?, ?, ?, 'thanh_van_mon', 4000, 4000, ?, ?)`,
      [
        username,
        passwordHash,
        BASE_STATS.hp,
        BASE_STATS.max_hp,
        BASE_STATS.atk,
        BASE_STATS.def,
        now,
        now,
      ]
    )
  );
  return getUserById(result.lastID);
}

function getUserByUsername(username) {
  return get('SELECT * FROM users WHERE username = ?', [username]);
}

function getUserById(id) {
  return get('SELECT * FROM users WHERE id = ?', [id]);
}

function getAllUsers() {
  return all('SELECT * FROM users ORDER BY canh_gioi DESC, tu_vi DESC, id ASC');
}

function getAllInventories() {
  return all('SELECT user_id, item_id, quantity FROM inventory WHERE quantity > 0').then((rows) => {
    const byUser = new Map();
    for (const row of rows) {
      let inv = byUser.get(row.user_id);
      if (!inv) {
        inv = {};
        byUser.set(row.user_id, inv);
      }
      inv[row.item_id] = row.quantity;
    }
    return byUser;
  });
}

function getUserInventory(userId) {
  return all(
    'SELECT item_id, quantity FROM inventory WHERE user_id = ? AND quantity > 0',
    [userId]
  ).then((rows) => {
    const inv = {};
    for (const row of rows) {
      inv[row.item_id] = row.quantity;
    }
    return inv;
  });
}

const UPDATE_PLAYER_SQL = `
  UPDATE users
  SET canh_gioi = ?, tu_vi = ?, linh_thach = ?, cong_phap_lv = ?,
      hp = ?, max_hp = ?, atk = ?, def = ?,
      map_id = ?, pos_x = ?, pos_y = ?,
      equipped_robe = ?, equipped_sword = ?, equipped_pet = ?, owned_equips = ?,
      last_online = ?
  WHERE id = ?
`;

const UPSERT_INVENTORY_SQL = `
  INSERT INTO inventory (user_id, item_id, quantity)
  VALUES (?, ?, ?)
  ON CONFLICT(user_id, item_id) DO UPDATE SET quantity = excluded.quantity
`;

function serializeOwnedEquips(owned) {
  if (typeof owned === 'string') return owned;
  if (Array.isArray(owned)) return JSON.stringify(owned);
  return '[]';
}

function safeInt(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function playerUpdateParams(p) {
  return [
    Math.max(1, safeInt(p.canh_gioi, 1)),
    Math.max(0, safeInt(p.tu_vi, 0)),
    Math.max(0, safeInt(p.linh_thach, 0)),
    Math.max(1, safeInt(p.cong_phap_lv, 1)),
    Math.max(0, safeInt(p.hp, BASE_STATS.hp)),
    Math.max(1, safeInt(p.max_hp, BASE_STATS.max_hp)),
    Math.max(1, safeInt(p.atk, BASE_STATS.atk)),
    Math.max(0, safeInt(p.def, BASE_STATS.def)),
    String(p.map_id || 'thanh_van_mon'),
    safeInt(p.pos_x, 4000),
    safeInt(p.pos_y, 4000),
    p.equipped_robe || null,
    p.equipped_sword || null,
    p.equipped_pet || null,
    serializeOwnedEquips(p.owned_equips),
    safeInt(p.last_online, Date.now()),
    p.id,
  ];
}

function snapshotInventory(p) {
  if (!p.inventory) return null;
  return Object.entries(p.inventory).map(([itemId, qty]) => [
    p.id,
    itemId,
    Math.max(0, Math.floor(Number(qty) || 0)),
  ]);
}

async function writeInventoryEntries(userId, entries) {
  if (!entries) return;
  await run('DELETE FROM inventory WHERE user_id = ?', [userId]);
  for (const [uid, itemId, qty] of entries) {
    if (qty > 0) {
      await run(UPSERT_INVENTORY_SQL, [uid, itemId, qty]);
    }
  }
}

function savePlayer(player) {
  const params = playerUpdateParams(player);
  const invEntries = snapshotInventory(player);
  const userId = player.id;

  return enqueueWrite(async () => {
    await run('BEGIN IMMEDIATE TRANSACTION');
    try {
      await run(UPDATE_PLAYER_SQL, params);
      await writeInventoryEntries(userId, invEntries);
      await run('COMMIT');
    } catch (err) {
      await run('ROLLBACK').catch(() => {});
      throw err;
    }
  });
}

function savePlayersBatch(players) {
  if (!players || players.length === 0) return Promise.resolve(0);
  const snapshots = players.map((p) => ({
    userId: p.id,
    params: playerUpdateParams(p),
    invEntries: snapshotInventory(p),
  }));

  return enqueueWrite(async () => {
    await run('BEGIN IMMEDIATE TRANSACTION');
    try {
      for (const snap of snapshots) {
        await run(UPDATE_PLAYER_SQL, snap.params);
        await writeInventoryEntries(snap.userId, snap.invEntries);
      }
      await run('COMMIT');
      return snapshots.length;
    } catch (err) {
      await run('ROLLBACK').catch(() => {});
      throw err;
    }
  });
}

function vacuumInto(destPath) {
  const escaped = destPath.replace(/'/g, "''");
  return enqueueWrite(async () => {
    if (fs.existsSync(destPath)) {
      fs.unlinkSync(destPath);
    }
    await run(`VACUUM INTO '${escaped}'`);
    return destPath;
  });
}

async function closeDb() {
  await writeQueue;
  if (!db) return;
  const currentDb = db;
  db = null;
  await new Promise((resolve, reject) => {
    currentDb.close((err) => (err ? reject(err) : resolve()));
  });
}

module.exports = {
  DB_PATH,
  initDb,
  createUser,
  getUserByUsername,
  getUserById,
  getAllUsers,
  getAllInventories,
  getUserInventory,
  savePlayer,
  savePlayersBatch,
  vacuumInto,
  closeDb,
};
