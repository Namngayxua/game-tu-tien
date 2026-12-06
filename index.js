'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const http = require('http');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');

const pkg = require('./package.json');
const db = require('./db');
const {
  MAX_CONG_PHAP,
  getRequiredTuVi,
  getRealm,
  getRealmTotalStats,
  normalizeCongPhapLv,
  getTuViPerSec,
  getCongPhapUpgradeCost,
  getTuKhiDanGain,
} = require('./config/realms');
const { ITEMS, ALCHEMY_RECIPES } = require('./config/items');
const {
  RARITIES,
  EQUIPMENT_LIST,
  SHOP_EQUIPMENT_LIST,
  getEquipment,
  parseOwnedEquips,
  getEquipmentBonuses,
} = require('./config/equipments');
const {
  MAPS,
  DEFAULT_MAP_ID,
  calcHpRegen,
  applyAntiHealReduction,
  createMapEngine,
} = require('./mapEngine');
const { createHttpRateLimiter, createSocketGuard } = require('./rateLimit');
const {
  restoreLatestBackupFromTelegram,
  runTelegramBackup,
  startBackupSchedule,
} = require('./backup');

const APP_VERSION = pkg.version;
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_KEY = process.env.ADMIN_KEY || 'nnx_admin_2026';

if (!JWT_SECRET) {
  console.error('[FATAL] Thiếu biến môi trường JWT_SECRET trong file .env');
  process.exit(1);
}

const TICK_INTERVAL_MS = 1000; // Cộng Tu Vi mỗi 1 giây cho người đang online
const BATCH_SAVE_INTERVAL_MS = 3 * 60 * 1000; // Lưu lô xuống SQLite mỗi 3 phút
const LEADERBOARD_INTERVAL_MS = 3 * 1000; // Cập nhật Thiên Kiêu Bảng Online mỗi 3 giây
const MAX_CHAT_LENGTH = 300;
const JWT_EXPIRES_IN = '7d';

// Mở CORS cho phép mọi tên miền online truy cập (tương thích Render.com + credentials)
const corsOptions = {
  origin: true,
  credentials: true,
};

// RAM-First store: userId -> player state
const activePlayers = new Map();
const pendingDisconnects = new Map();

// Cache Thiên Kiêu Bảng Online (cập nhật mỗi 3 giây và khi vào/thoát/đổi map/đột phá)
let leaderboardCache = [];
let leaderboardTop10 = [];
let leaderboardRanksMap = {};
let leaderboardTotalOnline = 0;
let leaderboardUpdatedAt = 0;

function getEffectiveTuViPerSec(player) {
  const base = getTuViPerSec(player.cong_phap_lv);
  const bonus = getEquipmentBonuses(player.equipped_robe, player.equipped_sword, player.equipped_pet);
  return Math.round(base * (1 + (bonus.tuViPct || 0)));
}

function serializePlayer(p) {
  const realm = getRealm(p.canh_gioi);
  const congPhapLv = normalizeCongPhapLv(p.cong_phap_lv);
  const bonus = Number(p.breakthrough_bonus) || 0;
  const effectiveRate =
    realm.requiredTuVi == null ? 0 : Number(Math.min(0.98, realm.breakthroughRate + bonus).toFixed(3));
  const equippedRobe = p.equipped_robe || null;
  const equippedSword = p.equipped_sword || null;
  const equippedPet = p.equipped_pet || null;
  const equipBonuses = getEquipmentBonuses(equippedRobe, equippedSword, equippedPet);
  const now = Date.now();
  const antiHealUntil = (p.antiHealUntil || 0) > now ? p.antiHealUntil : 0;

  return {
    id: p.id,
    username: p.username,
    canh_gioi: p.canh_gioi,
    realm_name: realm.name,
    major_realm: realm.majorName,
    realm_tier: realm.tier,
    required_tu_vi: realm.requiredTuVi,
    breakthrough_rate: effectiveRate,
    base_breakthrough_rate: realm.breakthroughRate,
    breakthrough_bonus: bonus,
    tu_vi: p.tu_vi,
    tu_vi_per_sec: getEffectiveTuViPerSec(p),
    linh_thach: p.linh_thach,
    cong_phap_lv: congPhapLv,
    max_cong_phap: MAX_CONG_PHAP,
    cong_phap_upgrade_cost: getCongPhapUpgradeCost(congPhapLv),
    hp: p.hp,
    max_hp: p.max_hp,
    hp_regen: applyAntiHealReduction(p, calcHpRegen(p), now),
    antiHealUntil,
    pk_mode: Boolean(p.pkMode),
    atk: p.atk,
    def: p.def,
    crit_rate: equipBonuses.crit_rate,
    crit_damage: equipBonuses.crit_damage,
    boss_damage_bonus: equipBonuses.bossDamageBonus,
    hp_regen_pct: equipBonuses.hpRegenPct,
    pet_pickup_radius: equipBonuses.autoPickupRadius,
    equipped_robe: equippedRobe,
    equipped_sword: equippedSword,
    equipped_pet: equippedPet,
    owned_equips: parseOwnedEquips(p.owned_equips),
    pow_energy: Number(p.pow_energy) || 0,
    max_pow: 100,
    map_id: p.map_id,
    map: MAPS[p.map_id] || MAPS[DEFAULT_MAP_ID],
    pos_x: Math.round(p.pos_x),
    pos_y: Math.round(p.pos_y),
    inventory: { ...(p.inventory || {}) },
    last_online: p.last_online,
    created_at: p.created_at,
  };
}

// Tính lại tổng chỉ số Cảnh Giới + Trang Bị + Bổ trợ Linh Thú (% ATK, % DEF) khi thay/tháo đồ
function recalcPlayerEquipmentStats(player) {
  const base = getRealmTotalStats(player.canh_gioi);
  const equipBonus = getEquipmentBonuses(
    player.equipped_robe,
    player.equipped_sword,
    player.equipped_pet
  );
  const prevMaxHp = player.max_hp || base.max_hp;
  const nextMaxHp = base.max_hp + equipBonus.max_hp;
  const hpDelta = nextMaxHp - prevMaxHp;

  player.max_hp = nextMaxHp;
  player.atk = Math.round((base.atk + equipBonus.atk) * (1 + (equipBonus.atkPct || 0)));
  player.def = Math.round((base.def + equipBonus.def) * (1 + (equipBonus.defPct || 0)));
  player.hp = Math.max(1, Math.min(nextMaxHp, (player.hp || nextMaxHp) + (hpDelta > 0 ? hpDelta : 0)));
}

async function buyEquipmentForPlayer(player, equipId) {
  const equip = getEquipment(equipId);
  if (!equip) {
    return { ok: false, status: 400, error: 'Trang bị không tồn tại trong Cửa Hàng' };
  }
  if (equip.bossOnly) {
    return {
      ok: false,
      status: 403,
      error: 'Vật phẩm Thần Phẩm độc quyền, chỉ rơi khi kết liễu Boss Thế Giới!',
    };
  }

  const owned = parseOwnedEquips(player.owned_equips);
  if (owned.includes(equip.id)) {
    return { ok: false, status: 409, error: `Bạn đã sở hữu ${equip.name} rồi` };
  }

  const minLv = Number(equip.minLevel) || 1;
  if ((Number(player.canh_gioi) || 1) < minLv) {
    return {
      ok: false,
      status: 403,
      error: `Chưa đủ cảnh giới! Cần đạt Cấp ${minLv} để sử dụng trang bị này.`,
    };
  }

  if (player.linh_thach < equip.price) {
    return {
      ok: false,
      status: 400,
      error: `Không đủ Linh Thạch (cần ${equip.price.toLocaleString('en-US')}, hiện có ${player.linh_thach.toLocaleString('en-US')})`,
    };
  }

  player.linh_thach -= equip.price;
  owned.push(equip.id);
  player.owned_equips = owned;
  player.last_online = Date.now();
  await db.savePlayer(player);
  player.dirty = false;

  return {
    ok: true,
    status: 200,
    equipId: equip.id,
    equipment: equip,
    message: `Mua thành công ${equip.name}!`,
    player: serializePlayer(player),
  };
}

async function wearEquipmentForPlayer(player, equipId, slotOverride = null) {
  const owned = parseOwnedEquips(player.owned_equips);
  player.owned_equips = owned;

  if (equipId === null || equipId === '') {
    if (slotOverride !== 'robe' && slotOverride !== 'sword' && slotOverride !== 'pet') {
      return { ok: false, error: 'Thiếu vị trí trang bị cần tháo (robe, sword hoặc pet)' };
    }
    if (slotOverride === 'robe') player.equipped_robe = null;
    else if (slotOverride === 'sword') player.equipped_sword = null;
    else player.equipped_pet = null;
  } else {
    const equip = getEquipment(equipId);
    if (!equip) {
      return { ok: false, error: 'Trang bị không tồn tại' };
    }
    if (!owned.includes(equip.id)) {
      return { ok: false, error: `Bạn chưa sở hữu ${equip.name}` };
    }
    const minLv = Number(equip.minLevel) || 1;
    if ((Number(player.canh_gioi) || 1) < minLv) {
      return {
        ok: false,
        error: `Chưa đủ cảnh giới! Cần đạt Cấp ${minLv} để sử dụng trang bị này.`,
      };
    }
    if (equip.slot === 'robe') player.equipped_robe = equip.id;
    else if (equip.slot === 'sword') player.equipped_sword = equip.id;
    else if (equip.slot === 'pet') player.equipped_pet = equip.id;
  }

  recalcPlayerEquipmentStats(player);
  player.last_online = Date.now();
  mapEngine.markDirty(player);
  await db.savePlayer(player);
  player.dirty = false;

  const worn = getEquipment(equipId);
  return {
    ok: true,
    equipId: worn ? worn.id : null,
    message: worn ? `Đã trang bị ${worn.name}!` : 'Đã tháo trang bị!',
    player: serializePlayer(player),
  };
}

function authenticateHttpRequest(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (!token) {
    return res.status(401).json({ ok: false, error: 'Thiếu JWT token xác thực' });
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = { id: payload.id, username: payload.username };
    return next();
  } catch (_err) {
    return res.status(401).json({ ok: false, error: 'JWT token không hợp lệ hoặc đã hết hạn' });
  }
}

function authenticateAdminRequest(req, res, next) {
  const provided = typeof req.headers['x-admin-key'] === 'string' ? req.headers['x-admin-key'].trim() : '';
  if (!provided || provided !== ADMIN_KEY) {
    return res.status(403).json({
      ok: false,
      error: 'Sai mật khẩu Tiên Đế Lệnh (403 Forbidden)',
    });
  }
  return next();
}

function formatAdminUserRow(p, online) {
  const realm = getRealm(p.canh_gioi);
  return {
    id: p.id,
    username: p.username,
    online: Boolean(online),
    level: Math.max(1, Number(p.canh_gioi) || 1),
    realm_name: realm.name,
    linhThach: Math.max(0, Number(p.linh_thach) || 0),
    tu_vi: Math.max(0, Number(p.tu_vi) || 0),
    cong_phap_lv: normalizeCongPhapLv(p.cong_phap_lv),
    map_id: p.map_id || DEFAULT_MAP_ID,
    inventory: { ...(p.inventory || {}) },
    owned_equips: parseOwnedEquips(p.owned_equips),
    equipped: {
      robe: p.equipped_robe || null,
      sword: p.equipped_sword || null,
      pet: p.equipped_pet || null,
    },
  };
}

function triggerAdminTelegramBackup() {
  runTelegramBackup({
    version: APP_VERSION,
    onlineCount: activePlayers.size,
    flushBeforeBackup: flushDirtyPlayers,
  }).catch((err) => {
    console.error('[ADMIN BACKUP] Lỗi sao lưu Telegram sau chỉnh sửa Admin:', err.message || err);
  });
}

async function loadPlayerForAdmin(userId) {
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) return null;
  const onlinePlayer = activePlayers.get(uid);
  if (onlinePlayer) {
    return { player: onlinePlayer, isOnline: true };
  }
  const user = await db.getUserById(uid);
  if (!user) return null;
  const inventory = await db.getUserInventory(uid);
  return {
    player: {
      ...user,
      owned_equips: parseOwnedEquips(user.owned_equips),
      inventory,
    },
    isOnline: false,
  };
}

function broadcastOnlinePlayerAdminSync(player, message) {
  mapEngine.markDirty(player);
  refreshLeaderboard(true);
  if (player.socketId) {
    io.to(player.socketId).emit('admin_player_sync', {
      player: serializePlayer(player),
      message: message || 'Tiên Đế đã cập nhật dữ liệu tu sĩ của bạn!',
    });
  }
}

function signToken(user) {
  return jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, {
    expiresIn: JWT_EXPIRES_IN,
  });
}

function validateCredentials(username, password) {
  if (typeof username !== 'string' || typeof password !== 'string') {
    return 'Thiếu đạo hiệu hoặc mật khẩu';
  }
  const cleanName = username.trim();
  if (cleanName.length < 3 || cleanName.length > 24) {
    return 'Đạo hiệu phải từ 3 đến 24 ký tự';
  }
  if (/[\x00-\x1F\x7F]/.test(cleanName)) {
    return 'Đạo hiệu chứa ký tự không hợp lệ';
  }
  if (password.length < 6 || password.length > 128) {
    return 'Mật khẩu phải từ 6 đến 128 ký tự';
  }
  return null;
}

// Thiên Kiêu Bảng Online: sắp xếp toàn bộ activePlayers trên RAM -> xuất top10 + ranksMap đầy đủ
function buildLeaderboardPayload() {
  return {
    updatedAt: leaderboardUpdatedAt,
    totalOnline: leaderboardTotalOnline,
    top10: leaderboardTop10,
    ranksMap: leaderboardRanksMap,
    players: leaderboardCache,
  };
}

function refreshLeaderboard(broadcast = false) {
  const sortedAll = [...activePlayers.values()].sort(
    (a, b) => b.canh_gioi - a.canh_gioi || b.tu_vi - a.tu_vi || a.id - b.id
  );

  const ranksMap = {};
  for (let i = 0; i < sortedAll.length; i++) {
    ranksMap[sortedAll[i].id] = i + 1;
  }

  const mappedTop20 = sortedAll.slice(0, 20).map((p, idx) => ({
    rank: idx + 1,
    id: p.id,
    username: p.username,
    canh_gioi: p.canh_gioi,
    realm_name: getRealm(p.canh_gioi).name,
    tu_vi: p.tu_vi,
    map_id: p.map_id,
    map_name: (MAPS[p.map_id] || MAPS[DEFAULT_MAP_ID]).name,
    online: true,
  }));

  leaderboardTotalOnline = sortedAll.length;
  leaderboardRanksMap = ranksMap;
  leaderboardCache = mappedTop20;
  leaderboardTop10 = mappedTop20.slice(0, 10);
  leaderboardUpdatedAt = Date.now();

  if (broadcast && activePlayers.size > 0) {
    const payload = buildLeaderboardPayload();
    io.emit('leaderboard_update', payload);
    io.emit('leaderboard_data', payload);
  }
}

const app = express();
app.set('trust proxy', 1);
app.use(cors(corsOptions));
app.use(express.json({ limit: '16kb' }));

const authRateLimiter = createHttpRateLimiter({
  windowMs: 60 * 1000,
  max: 15,
  message: 'Quá nhiều yêu cầu đăng nhập/đăng ký, vui lòng thử lại sau ít phút',
});

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    version: APP_VERSION,
    online: activePlayers.size,
    maps: mapEngine.getStats(),
    world: mapEngine.getWorldCounts(),
    worldBoss: mapEngine.getWorldBossStatus(),
  });
});

app.get('/api/leaderboard', (_req, res) => {
  refreshLeaderboard(false);
  res.json(buildLeaderboardPayload());
});

app.get('/api/shop/equipments', (_req, res) => {
  res.json({
    rarities: RARITIES,
    equipments: SHOP_EQUIPMENT_LIST,
  });
});

const shopRateLimiter = createHttpRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  message: 'Thao tác mua trang bị quá nhanh, vui lòng thử lại sau',
});

app.post('/api/shop/buy', shopRateLimiter, authenticateHttpRequest, async (req, res) => {
  try {
    const equipId = typeof req.body?.equipId === 'string' ? req.body.equipId.trim() : '';
    const userId = req.user.id;

    let player = activePlayers.get(userId);
    const isOnline = Boolean(player);
    if (!player) {
      const user = await db.getUserById(userId);
      if (!user) {
        return res.status(404).json({ ok: false, error: 'Không tìm thấy nhân vật' });
      }
      const inventory = await db.getUserInventory(userId);
      player = {
        ...user,
        owned_equips: parseOwnedEquips(user.owned_equips),
        inventory,
      };
    }

    const result = await buyEquipmentForPlayer(player, equipId);
    if (!result.ok) {
      return res.status(result.status || 400).json({ ok: false, error: result.error });
    }

    if (isOnline && player.socketId) {
      io.to(player.socketId).emit('buy_equip_result', result);
    }

    return res.json(result);
  } catch (err) {
    console.error('[SHOP] Lỗi mua trang bị:', err);
    return res.status(500).json({ ok: false, error: 'Lỗi máy chủ khi mua trang bị' });
  }
});

// ================= BẢNG QUẢN TRỊ ADMIN (TIÊN ĐẾ LỆNH) =================
app.get('/api/admin/users', authenticateAdminRequest, async (_req, res) => {
  try {
    const [dbUsers, invMap] = await Promise.all([db.getAllUsers(), db.getAllInventories()]);
    const users = dbUsers.map((row) => {
      const onlinePlayer = activePlayers.get(row.id);
      if (onlinePlayer) {
        return formatAdminUserRow(onlinePlayer, true);
      }
      return formatAdminUserRow(
        {
          ...row,
          owned_equips: parseOwnedEquips(row.owned_equips),
          inventory: invMap.get(row.id) || {},
        },
        false
      );
    });
    // Đưa người chơi đang Online lên đầu danh sách để dễ tìm
    users.sort((a, b) => Number(b.online) - Number(a.online) || b.level - a.level || a.id - b.id);
    return res.json({ ok: true, users });
  } catch (err) {
    console.error('[ADMIN] Lỗi lấy danh sách users:', err);
    return res.status(500).json({ ok: false, error: 'Lỗi máy chủ khi tải danh sách tu sĩ' });
  }
});

app.post('/api/admin/update-inventory', authenticateAdminRequest, async (req, res) => {
  try {
    const { userId, action, itemId, quantity } = req.body || {};
    const act = typeof action === 'string' ? action.trim().toLowerCase() : '';
    const cleanItemId = typeof itemId === 'string' ? itemId.trim() : '';
    if (!['add', 'set', 'remove'].includes(act)) {
      return res.status(400).json({ ok: false, error: 'Hành động không hợp lệ (chỉ chấp nhận add, set, remove)' });
    }

    const isConsumable = Boolean(ITEMS[cleanItemId]);
    const isEquip = Boolean(getEquipment(cleanItemId));
    if (!isConsumable && !isEquip) {
      return res.status(400).json({ ok: false, error: `Vật phẩm "${cleanItemId}" không tồn tại trong hệ thống` });
    }

    const loaded = await loadPlayerForAdmin(userId);
    if (!loaded) {
      return res.status(404).json({ ok: false, error: 'Không tìm thấy tài khoản người chơi' });
    }
    const { player, isOnline } = loaded;
    const qty = Math.max(0, Math.floor(Number(quantity ?? (act === 'add' ? 1 : 0)) || 0));

    let labelName = cleanItemId;
    if (isConsumable) {
      labelName = ITEMS[cleanItemId].name;
      if (!player.inventory) player.inventory = {};
      const cur = Math.max(0, Number(player.inventory[cleanItemId]) || 0);
      if (act === 'add') {
        const delta = Math.max(1, qty);
        player.inventory[cleanItemId] = cur + delta;
      } else if (act === 'set') {
        if (qty <= 0) delete player.inventory[cleanItemId];
        else player.inventory[cleanItemId] = qty;
      } else if (act === 'remove') {
        delete player.inventory[cleanItemId];
      }
    } else {
      const equip = getEquipment(cleanItemId);
      labelName = equip.name;
      const owned = parseOwnedEquips(player.owned_equips);
      if (act === 'add' || (act === 'set' && qty > 0)) {
        if (!owned.includes(equip.id)) owned.push(equip.id);
        player.owned_equips = owned;
      } else {
        player.owned_equips = owned.filter((id) => id !== equip.id);
        let unequipped = false;
        if (player.equipped_robe === equip.id) {
          player.equipped_robe = null;
          unequipped = true;
        }
        if (player.equipped_sword === equip.id) {
          player.equipped_sword = null;
          unequipped = true;
        }
        if (player.equipped_pet === equip.id) {
          player.equipped_pet = null;
          unequipped = true;
        }
        if (unequipped) {
          recalcPlayerEquipmentStats(player);
        }
      }
    }

    player.last_online = Date.now();
    await db.savePlayer(player);
    player.dirty = false;

    if (isOnline) {
      broadcastOnlinePlayerAdminSync(player, `Tiên Đế vừa cập nhật vật phẩm: ${labelName}!`);
    }
    triggerAdminTelegramBackup();

    return res.json({
      ok: true,
      message: `Đã cập nhật ${labelName} cho ${player.username}!`,
      user: formatAdminUserRow(player, isOnline),
    });
  } catch (err) {
    console.error('[ADMIN] Lỗi cập nhật túi đồ:', err);
    return res.status(500).json({ ok: false, error: 'Lỗi máy chủ khi cập nhật túi đồ' });
  }
});

app.post('/api/admin/update-player', authenticateAdminRequest, async (req, res) => {
  try {
    const { userId, level, linhThach } = req.body || {};
    const loaded = await loadPlayerForAdmin(userId);
    if (!loaded) {
      return res.status(404).json({ ok: false, error: 'Không tìm thấy tài khoản người chơi' });
    }
    const { player, isOnline } = loaded;

    if (level !== undefined && level !== null && level !== '') {
      const nextLv = Math.max(1, Math.floor(Number(level)));
      if (!Number.isFinite(nextLv) || nextLv < 1) {
        return res.status(400).json({ ok: false, error: 'Cấp độ (level) không hợp lệ' });
      }
      const prevLv = Number(player.canh_gioi) || 1;
      player.canh_gioi = nextLv;
      const reqTuVi = getRequiredTuVi(nextLv);
      if (player.tu_vi > reqTuVi) player.tu_vi = reqTuVi;
      recalcPlayerEquipmentStats(player);
      if (nextLv > prevLv) {
        player.hp = player.max_hp;
      }
    }

    if (linhThach !== undefined && linhThach !== null && linhThach !== '') {
      const nextLt = Math.max(0, Math.floor(Number(linhThach)));
      if (!Number.isFinite(nextLt) || nextLt < 0) {
        return res.status(400).json({ ok: false, error: 'Số Linh Thạch không hợp lệ' });
      }
      player.linh_thach = nextLt;
    }

    player.last_online = Date.now();
    await db.savePlayer(player);
    player.dirty = false;

    if (isOnline) {
      broadcastOnlinePlayerAdminSync(player, 'Tiên Đế vừa điều chỉnh cảnh giới / Linh Thạch của bạn!');
    }
    triggerAdminTelegramBackup();

    return res.json({
      ok: true,
      message: `Đã lưu thông số mới cho ${player.username} (Lv.${player.canh_gioi} · ${player.linh_thach.toLocaleString('en-US')} LT)!`,
      user: formatAdminUserRow(player, isOnline),
    });
  } catch (err) {
    console.error('[ADMIN] Lỗi cập nhật thông số tu sĩ:', err);
    return res.status(500).json({ ok: false, error: 'Lỗi máy chủ khi cập nhật thông số tu sĩ' });
  }
});

app.post('/api/auth/register', authRateLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const validationError = validateCredentials(username, password);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const cleanName = username.trim();
    const passwordHash = await bcrypt.hash(password, 10);
    const user = await db.createUser(cleanName, passwordHash);

    return res.status(201).json({
      token: signToken(user),
      player: serializePlayer({ ...user, inventory: {} }),
    });
  } catch (err) {
    if (err && err.code === 'SQLITE_CONSTRAINT') {
      return res.status(409).json({ error: 'Đạo hiệu đã tồn tại' });
    }
    console.error('[AUTH] Lỗi đăng ký:', err);
    return res.status(500).json({ error: 'Lỗi máy chủ khi đăng ký' });
  }
});

app.post('/api/auth/login', authRateLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Thiếu đạo hiệu hoặc mật khẩu' });
    }

    const user = await db.getUserByUsername(username.trim());
    if (!user) {
      return res.status(401).json({ error: 'Sai đạo hiệu hoặc mật khẩu' });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Sai đạo hiệu hoặc mật khẩu' });
    }

    const onlineState = activePlayers.get(user.id);
    const latestState = onlineState || {
      ...user,
      cong_phap_lv: normalizeCongPhapLv(user.cong_phap_lv),
      tu_vi: Math.min(Number(user.tu_vi) || 0, getRequiredTuVi(user.canh_gioi)),
      inventory: await db.getUserInventory(user.id),
    };

    return res.json({
      token: signToken(user),
      player: serializePlayer(latestState),
    });
  } catch (err) {
    console.error('[AUTH] Lỗi đăng nhập:', err);
    return res.status(500).json({ error: 'Lỗi máy chủ khi đăng nhập' });
  }
});

// Phục vụ giao diện web tĩnh ./public trên cùng 1 cổng (triển khai trọn gói trên Render.com)
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR, { maxAge: '1h', index: 'index.html' }));
  app.get('*', (req, res, next) => {
    if (
      req.path.startsWith('/api/') ||
      req.path.startsWith('/socket.io/') ||
      req.path === '/health'
    ) {
      return next();
    }
    const indexHtml = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(indexHtml)) {
      return res.sendFile(indexHtml);
    }
    return next();
  });
}

// Trả lỗi JSON gọn gàng khi CORS từ chối domain không hợp lệ
app.use((err, _req, res, next) => {
  if (err && typeof err.message === 'string' && err.message.includes('CORS')) {
    return res.status(403).json({ error: err.message });
  }
  return next(err);
});

const httpServer = http.createServer(app);
const io = new Server(httpServer, {
  cors: corsOptions,
  pingInterval: 25000,
  pingTimeout: 20000,
});
const mapEngine = createMapEngine(io, { activePlayers, db });

io.use((socket, next) => {
  const authHeader = socket.handshake.headers?.authorization;
  const bearerToken =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : null;
  const token = socket.handshake.auth?.token || bearerToken || socket.handshake.query?.token;

  if (!token || typeof token !== 'string') {
    return next(new Error('Thiếu JWT token xác thực'));
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    socket.user = { id: payload.id, username: payload.username };
    return next();
  } catch (_err) {
    return next(new Error('JWT token không hợp lệ hoặc đã hết hạn'));
  }
});

function replyEvent(socket, eventName, ack, payload) {
  if (typeof ack === 'function') ack(payload);
  socket.emit(eventName, payload);
}

io.on('connection', async (socket) => {
  const userId = socket.user.id;
  const allowSocketEvent = createSocketGuard();

  function checkRate(eventName, ack, resultEvent) {
    const verdict = allowSocketEvent(eventName);
    if (!verdict.ok) {
      if (resultEvent) {
        replyEvent(socket, resultEvent, ack, { ok: false, error: verdict.error });
      } else if (typeof ack === 'function') {
        ack({ ok: false, error: verdict.error });
      }
      return false;
    }
    return true;
  }

  try {
    if (pendingDisconnects.has(userId)) {
      await pendingDisconnects.get(userId);
    }
    if (!socket.connected) return;

    let player = activePlayers.get(userId);
    let isNewSession = false;

    if (player) {
      const oldSocket = io.sockets.sockets.get(player.socketId);
      player.socketId = socket.id;
      if (oldSocket && oldSocket.id !== socket.id) {
        oldSocket.emit('session_replaced', { message: 'Tài khoản đã đăng nhập ở nơi khác' });
        oldSocket.disconnect(true);
      }
    } else {
      const user = await db.getUserById(userId);
      if (!socket.connected) return;
      if (!user) {
        socket.emit('error_message', { error: 'Không tìm thấy nhân vật' });
        socket.disconnect(true);
        return;
      }
      const inventory = await db.getUserInventory(userId);
      if (!socket.connected) return;

      const existing = activePlayers.get(userId);
      if (existing) {
        const oldSocket = io.sockets.sockets.get(existing.socketId);
        existing.socketId = socket.id;
        if (oldSocket && oldSocket.id !== socket.id) {
          oldSocket.emit('session_replaced', { message: 'Tài khoản đã đăng nhập ở nơi khác' });
          oldSocket.disconnect(true);
        }
        player = existing;
      } else {
        const now = Date.now();
        // Không cộng Tu Vi ngoại tuyến; tự chuẩn hóa Công Pháp <= 100 và giới hạn Tu Vi <= mốc đột phá hiện tại
        const wasDead = user.hp <= 0;
        const normalizedCongPhap = normalizeCongPhapLv(user.cong_phap_lv);
        const maxTuViCap = getRequiredTuVi(user.canh_gioi);
        const cappedTuVi = Math.min(Number(user.tu_vi) || 0, maxTuViCap);
        const needsNormalize =
          wasDead ||
          normalizedCongPhap !== user.cong_phap_lv ||
          cappedTuVi !== user.tu_vi;
        const startHp = wasDead ? user.max_hp : user.hp;
        const startMap = wasDead ? DEFAULT_MAP_ID : user.map_id;
        const startX = wasDead ? 4000 : user.pos_x;
        const startY = wasDead ? 4000 : user.pos_y;

        player = {
          id: user.id,
          username: user.username,
          canh_gioi: Math.max(1, Number(user.canh_gioi) || 1),
          tu_vi: cappedTuVi,
          linh_thach: user.linh_thach,
          cong_phap_lv: normalizedCongPhap,
          hp: startHp,
          max_hp: user.max_hp,
          atk: user.atk,
          def: user.def,
          pow_energy: 0,
          map_id: startMap,
          pos_x: startX,
          pos_y: startY,
          equipped_robe: user.equipped_robe || null,
          equipped_sword: user.equipped_sword || null,
          equipped_pet: user.equipped_pet || null,
          owned_equips: parseOwnedEquips(user.owned_equips),
          inventory,
          breakthrough_bonus: 0,
          last_online: now,
          created_at: user.created_at,
          socketId: socket.id,
          dirty: needsNormalize,
          breakingThrough: false,
        };
        activePlayers.set(userId, player);
        isNewSession = true;
      }
    }

    socket.emit('player_init', {
      player: serializePlayer(player),
    });

    if (isNewSession) {
      mapEngine.addPlayer(player);
      refreshLeaderboard(true);
    } else {
      mapEngine.sendSnapshot(player);
    }
  } catch (err) {
    console.error(`[SOCKET] Lỗi tải người chơi #${userId}:`, err);
    socket.emit('error_message', { error: 'Không thể tải dữ liệu nhân vật' });
    socket.disconnect(true);
    return;
  }

  // Nâng cấp Công Pháp bằng Linh Thạch (tối đa Tầng 100)
  socket.on('upgrade_cong_phap', (ack) => {
    if (!checkRate('upgrade_cong_phap', ack, 'upgrade_cong_phap_result')) return;
    const player = activePlayers.get(userId);
    if (!player || player.socketId !== socket.id) return;

    player.cong_phap_lv = normalizeCongPhapLv(player.cong_phap_lv);
    if (player.cong_phap_lv >= MAX_CONG_PHAP) {
      return replyEvent(socket, 'upgrade_cong_phap_result', ack, {
        ok: false,
        error: `Công Pháp đã đạt tối đa (${MAX_CONG_PHAP}/${MAX_CONG_PHAP})`,
        cong_phap_lv: player.cong_phap_lv,
        max_cong_phap: MAX_CONG_PHAP,
        next_cost: null,
      });
    }

    const cost = getCongPhapUpgradeCost(player.cong_phap_lv);
    if (player.linh_thach < cost) {
      return replyEvent(socket, 'upgrade_cong_phap_result', ack, {
        ok: false,
        error: `Không đủ Linh Thạch (cần ${cost.toLocaleString('en-US')}, hiện có ${player.linh_thach.toLocaleString('en-US')})`,
        required_linh_thach: cost,
        linh_thach: player.linh_thach,
      });
    }

    player.linh_thach -= cost;
    player.cong_phap_lv = Math.min(MAX_CONG_PHAP, player.cong_phap_lv + 1);
    player.last_online = Date.now();
    player.dirty = true;

    return replyEvent(socket, 'upgrade_cong_phap_result', ack, {
      ok: true,
      cost,
      cong_phap_lv: player.cong_phap_lv,
      max_cong_phap: MAX_CONG_PHAP,
      linh_thach: player.linh_thach,
      tu_vi_per_sec: getEffectiveTuViPerSec(player),
      next_cost: getCongPhapUpgradeCost(player.cong_phap_lv),
    });
  });

  // Đột phá cảnh giới vô hạn (hỗ trợ Trúc Cơ Đan +15% tỷ lệ, lưu DB ngay)
  socket.on('dot_pha', async (ack) => {
    if (!checkRate('dot_pha', ack, 'dot_pha_result')) return;
    const player = activePlayers.get(userId);
    if (!player || player.socketId !== socket.id) return;
    if (player.breakingThrough) {
      return replyEvent(socket, 'dot_pha_result', ack, {
        ok: false,
        error: 'Đang trong quá trình đột phá, vui lòng chờ',
      });
    }

    const currentRealm = getRealm(player.canh_gioi);
    const requiredTuVi = currentRealm.requiredTuVi;
    // Giới hạn Tu Vi tối đa bằng mốc hiện tại để tránh nhảy vọt nhiều cấp một lúc từ dữ liệu cũ
    if (player.tu_vi > requiredTuVi) {
      player.tu_vi = requiredTuVi;
    }

    if (player.tu_vi < requiredTuVi) {
      return replyEvent(socket, 'dot_pha_result', ack, {
        ok: false,
        error: `Chưa đủ Tu Vi (cần ${requiredTuVi.toLocaleString('en-US')}, hiện có ${player.tu_vi.toLocaleString('en-US')})`,
        required_tu_vi: requiredTuVi,
        tu_vi: player.tu_vi,
      });
    }

    player.breakingThrough = true;
    try {
      const effectiveRate = Math.min(0.98, currentRealm.breakthroughRate + (player.breakthrough_bonus || 0));
      player.breakthrough_bonus = 0; // Tiêu hao hiệu lực Trúc Cơ Đan sau lần đột phá

      const success = Math.random() < effectiveRate;
      let resultPayload;

      if (success) {
        player.tu_vi = Math.max(0, player.tu_vi - requiredTuVi);
        player.canh_gioi += 1;
        const nextRealm = getRealm(player.canh_gioi);
        // Đồng bộ chuẩn chỉ số nền (1..81 giữ nguyên, >=82 cộng +5000 HP / +1000 ATK / +500 DEF mỗi cấp) + trang bị
        recalcPlayerEquipmentStats(player);
        player.hp = player.max_hp;
        mapEngine.markDirty(player);

        resultPayload = {
          ok: true,
          success: true,
          message: `Đột phá thành công lên ${nextRealm.name}!`,
          player: serializePlayer(player),
        };
      } else {
        const lostTuVi = Math.floor(player.tu_vi * 0.2);
        player.tu_vi = Math.max(0, player.tu_vi - lostTuVi);

        resultPayload = {
          ok: true,
          success: false,
          lost_tu_vi: lostTuVi,
          message: `Đột phá thất bại! Hao tổn ${lostTuVi.toLocaleString('en-US')} Tu Vi.`,
          player: serializePlayer(player),
        };
      }

      player.last_online = Date.now();
      await db.savePlayer(player);
      player.dirty = false;

      if (success) {
        refreshLeaderboard(true);
      }

      return replyEvent(socket, 'dot_pha_result', ack, resultPayload);
    } catch (err) {
      console.error(`[DOT_PHA] Lỗi lưu DB cho người chơi #${userId}:`, err);
      player.dirty = true;
      return replyEvent(socket, 'dot_pha_result', ack, {
        ok: false,
        error: 'Lỗi lưu dữ liệu khi đột phá',
      });
    } finally {
      player.breakingThrough = false;
    }
  });

  // Luyện Đan: Dùng Linh Thạch + Dược Thảo luyện 1 mẻ, nhiều mẻ (quantity) hoặc tối đa (craftAll: true)
  socket.on('craft_pill', async (payload, ack) => {
    if (!checkRate('craft_pill', ack, 'craft_pill_result')) return;
    const player = activePlayers.get(userId);
    if (!player || player.socketId !== socket.id) return;

    const recipeId = typeof payload === 'string' ? payload : payload?.recipeId;
    const craftAll = typeof payload === 'object' && Boolean(payload?.craftAll);
    const rawQty = typeof payload === 'object' && payload?.quantity != null ? Number(payload.quantity) : 1;
    const recipe = ALCHEMY_RECIPES[recipeId];
    if (!recipe) {
      return replyEvent(socket, 'craft_pill_result', ack, {
        ok: false,
        error: 'Đan phương không tồn tại',
      });
    }

    if (player.linh_thach < recipe.linhThachCost) {
      return replyEvent(socket, 'craft_pill_result', ack, {
        ok: false,
        error: `Không đủ Linh Thạch (cần ${recipe.linhThachCost})`,
      });
    }

    for (const ing of recipe.ingredients) {
      const owned = player.inventory[ing.itemId] || 0;
      if (owned < ing.qty) {
        const itemName = ITEMS[ing.itemId]?.name || ing.itemId;
        return replyEvent(socket, 'craft_pill_result', ack, {
          ok: false,
          error: `Thiếu ${itemName} (cần ${ing.qty}, hiện có ${owned})`,
        });
      }
    }

    const maxByLt =
      recipe.linhThachCost > 0 ? Math.floor(player.linh_thach / recipe.linhThachCost) : Number.MAX_SAFE_INTEGER;
    const maxByIngs = recipe.ingredients.map((ing) =>
      Math.floor((player.inventory[ing.itemId] || 0) / ing.qty)
    );
    const maxBatches = Math.max(1, Math.min(maxByLt, ...maxByIngs));
    const batches = craftAll
      ? maxBatches
      : Math.max(1, Math.min(maxBatches, Math.floor(Number.isFinite(rawQty) ? rawQty : 1)));

    const totalCostLt = recipe.linhThachCost * batches;
    const totalOutputQty = recipe.outputQty * batches;

    player.linh_thach -= totalCostLt;
    for (const ing of recipe.ingredients) {
      player.inventory[ing.itemId] -= ing.qty * batches;
      if (player.inventory[ing.itemId] <= 0) delete player.inventory[ing.itemId];
    }
    player.inventory[recipe.outputItemId] =
      (player.inventory[recipe.outputItemId] || 0) + totalOutputQty;
    player.last_online = Date.now();
    player.dirty = true;

    const outItem = ITEMS[recipe.outputItemId];
    return replyEvent(socket, 'craft_pill_result', ack, {
      ok: true,
      itemId: recipe.outputItemId,
      itemName: outItem.name,
      batches,
      quantity: totalOutputQty,
      message:
        totalOutputQty > 1
          ? `Luyện thành công x${totalOutputQty.toLocaleString('en-US')} ${outItem.name}!`
          : `Luyện thành công 1 viên ${outItem.name}!`,
      linh_thach: player.linh_thach,
      inventory: { ...player.inventory },
    });
  });

  // Phục dụng Đan Dược từ Túi Đồ (hỗ trợ quantity >= 1 an toàn, không vượt quá số lượng đang có)
  socket.on('use_item', (payload, ack) => {
    if (!checkRate('use_item', ack, 'use_item_result')) return;
    const player = activePlayers.get(userId);
    if (!player || player.socketId !== socket.id) return;

    const itemId = typeof payload === 'string' ? payload : payload?.itemId;
    const requestedQty = Math.max(
      1,
      Math.floor(Number(typeof payload === 'object' ? payload?.quantity : 1) || 1)
    );
    const item = ITEMS[itemId];
    if (!item || item.type !== 'pill') {
      return replyEvent(socket, 'use_item_result', ack, {
        ok: false,
        error: 'Vật phẩm này không thể phục dụng trực tiếp',
      });
    }

    const ownedQty = player.inventory[itemId] || 0;
    if (ownedQty < 1) {
      return replyEvent(socket, 'use_item_result', ack, {
        ok: false,
        error: `Không có ${item.name} trong túi đồ`,
      });
    }

    let qtyToUse = Math.min(ownedQty, requestedQty, 50);
    let message = '';
    let atkBuffDurationMs = 0;

    if (itemId === 'tu_khi_dan') {
      const totalTuViGain = getTuKhiDanGain(player.canh_gioi) * qtyToUse;
      player.tu_vi += totalTuViGain;
      message = `Phục dụng ${qtyToUse > 1 ? `x${qtyToUse} ` : ''}${item.name}, nhận ngay +${totalTuViGain.toLocaleString('en-US')} Tu Vi!`;
    } else if (item.tuViGain) {
      const totalTuViGain = item.tuViGain * qtyToUse;
      player.tu_vi += totalTuViGain;
      message = `Phục dụng ${qtyToUse > 1 ? `x${qtyToUse} ` : ''}${item.name}, nhận ngay +${totalTuViGain.toLocaleString('en-US')} Tu Vi!`;
    } else if (item.healRatio) {
      const now = Date.now();
      const baseHealPerPill = Math.max(1, Math.round(player.max_hp * item.healRatio));
      const isAntiHealed = (player.antiHealUntil || 0) > now;
      const healPerPill = applyAntiHealReduction(player, baseHealPerPill, now);
      const missingHp = Math.max(0, player.max_hp - player.hp);
      if (qtyToUse > 1) {
        qtyToUse =
          missingHp > 0
            ? Math.min(qtyToUse, Math.max(1, Math.ceil(missingHp / Math.max(1, healPerPill))))
            : 1;
      }
      const totalHeal = healPerPill * qtyToUse;
      player.hp = Math.min(player.max_hp, player.hp + totalHeal);
      mapEngine.markDirty(player);
      message = `Phục dụng ${qtyToUse > 1 ? `x${qtyToUse} ` : ''}${item.name}, hồi ngay +${totalHeal.toLocaleString('en-US')} Sinh Lực${isAntiHealed ? ' (Giảm 50% Hồi Máu)' : ''}!`;
    } else if (item.atkBonusDurationMs) {
      const now = Date.now();
      const baseEnd = Math.max(now, player.atkBuffUntil || 0);
      const nextEnd = Math.min(now + 300_000, baseEnd + item.atkBonusDurationMs * qtyToUse);
      player.atkBuffUntil = nextEnd;
      atkBuffDurationMs = Math.max(item.atkBonusDurationMs, nextEnd - now);
      message = `Phục dụng ${qtyToUse > 1 ? `x${qtyToUse} ` : ''}${item.name}, tăng +30% Công Kích trong ${Math.round(atkBuffDurationMs / 1000)} giây!`;
    } else if (itemId === 'truc_co_dan') {
      if ((player.breakthrough_bonus || 0) >= item.breakthroughBonus) {
        return replyEvent(socket, 'use_item_result', ack, {
          ok: false,
          error: 'Dược lực Trúc Cơ Đan (+15% Đột Phá) vẫn đang hiệu lực',
        });
      }
      qtyToUse = 1;
      player.breakthrough_bonus = item.breakthroughBonus;
      message = `Phục dụng ${item.name}, lần Đột Phá kế tiếp tăng +15% tỷ lệ thành công!`;
    }

    player.inventory[itemId] -= qtyToUse;
    if (player.inventory[itemId] <= 0) delete player.inventory[itemId];
    player.last_online = Date.now();
    player.dirty = true;

    return replyEvent(socket, 'use_item_result', ack, {
      ok: true,
      itemId,
      usedQty: qtyToUse,
      message,
      atkBuffDurationMs,
      player: serializePlayer(player),
    });
  });

  // Mua trang bị trong Cửa Hàng (trừ Linh Thạch, thêm vào owned_equips & lưu ngay SQLite)
  socket.on('buy_equip', async (payload, ack) => {
    if (!checkRate('buy_equip', ack, 'buy_equip_result')) return;
    const player = activePlayers.get(userId);
    if (!player || player.socketId !== socket.id) return;

    const equipId = typeof payload === 'string' ? payload : payload?.equipId;
    try {
      const result = await buyEquipmentForPlayer(player, equipId);
      return replyEvent(socket, 'buy_equip_result', ack, {
        ok: result.ok,
        error: result.error,
        equipId: result.equipId,
        equipment: result.equipment,
        message: result.message,
        player: result.player,
      });
    } catch (err) {
      console.error(`[SHOP] Lỗi mua trang bị cho #${userId}:`, err);
      return replyEvent(socket, 'buy_equip_result', ack, {
        ok: false,
        error: 'Lỗi lưu dữ liệu khi mua trang bị',
      });
    }
  });

  // Mặc hoặc tháo trang bị (tính lại max_hp/atk/def, đồng bộ AOI 10 phần tử & lưu SQLite)
  socket.on('wear_equip', async (payload, ack) => {
    if (!checkRate('wear_equip', ack, 'wear_equip_result')) return;
    const player = activePlayers.get(userId);
    if (!player || player.socketId !== socket.id) return;

    const equipId = typeof payload === 'string' ? payload : payload?.equipId;
    const slot = typeof payload === 'object' && payload ? payload.slot : null;
    try {
      const result = await wearEquipmentForPlayer(player, equipId, slot);
      return replyEvent(socket, 'wear_equip_result', ack, result);
    } catch (err) {
      console.error(`[EQUIP] Lỗi trang bị cho #${userId}:`, err);
      return replyEvent(socket, 'wear_equip_result', ack, {
        ok: false,
        error: 'Lỗi lưu dữ liệu khi đổi trang bị',
      });
    }
  });

  // Lấy Thiên Kiêu Bảng Online (top10 + ranksMap + players Top 20) từ RAM
  socket.on('get_leaderboard', (ack) => {
    if (!checkRate('get_leaderboard', ack)) return;
    refreshLeaderboard(false);
    const payload = buildLeaderboardPayload();
    socket.emit('leaderboard_update', payload);
    return replyEvent(socket, 'leaderboard_data', ack, payload);
  });

  // Di chuyển trên bản đồ 2D
  socket.on('move_to', (payload, ack) => {
    try {
      if (!checkRate('move_to', ack)) return;
      const player = activePlayers.get(userId);
      if (!player || player.socketId !== socket.id) return;

      const targetX = Array.isArray(payload) ? payload[0] : payload?.x;
      const targetY = Array.isArray(payload) ? payload[1] : payload?.y;
      const res = mapEngine.setMoveTarget(player, targetX, targetY);

      if (typeof ack === 'function') {
        ack(res);
      } else if (!res.ok) {
        socket.emit('error_message', { error: res.error });
      }
    } catch (err) {
      console.error(`[MOVE] Lỗi xử lý move_to cho #${userId}:`, err);
    }
  });

  // Dịch chuyển giữa các bản đồ
  socket.on('change_map', (payload, ack) => {
    try {
      if (!checkRate('change_map', ack, 'change_map_result')) return;
      const player = activePlayers.get(userId);
      if (!player || player.socketId !== socket.id) return;

      const targetMapId = typeof payload === 'string' ? payload : payload?.map_id;
      const res = mapEngine.changeMap(player, targetMapId);
      if (res.ok) refreshLeaderboard(true);
      return replyEvent(socket, 'change_map_result', ack, res);
    } catch (err) {
      console.error(`[MAP] Lỗi xử lý change_map cho #${userId}:`, err);
      return replyEvent(socket, 'change_map_result', ack, { ok: false, error: 'Lỗi chuyển bản đồ' });
    }
  });

  // Bật/Tắt chế độ PK (Đồ Sát) tại bản đồ Boss Thế Giới
  socket.on('toggle_pk', (payload, ack) => {
    try {
      const cb = typeof payload === 'function' ? payload : ack;
      if (!checkRate('toggle_pk', cb, 'pk_mode_updated')) return;
      const player = activePlayers.get(userId);
      if (!player || player.socketId !== socket.id) return;

      const enabled =
        typeof payload === 'boolean'
          ? payload
          : payload && typeof payload === 'object' && payload.enabled !== undefined
            ? Boolean(payload.enabled)
            : undefined;
      const res = mapEngine.setPkMode(player, enabled);
      return replyEvent(socket, 'pk_mode_updated', cb, res);
    } catch (err) {
      console.error(`[PK] Lỗi bật/tắt chế độ PK cho #${userId}:`, err);
      return replyEvent(socket, 'pk_mode_updated', typeof payload === 'function' ? payload : ack, {
        ok: false,
        error: 'Lỗi chuyển trạng thái PK',
      });
    }
  });

  // Tự động nhặt vật phẩm rơi trên đất (đặc biệt khi Pet Thái Cổ Thần Long hút đồ <= 220px)
  socket.on('pickup_item', (payload, ack) => {
    try {
      if (!checkRate('pickup_item', ack)) return;
      const player = activePlayers.get(userId);
      if (!player || player.socketId !== socket.id) return;

      const itemId = typeof payload === 'string' ? payload : payload?.itemId;
      const res = mapEngine.pickupGroundItem(player, itemId);
      if (typeof ack === 'function') ack(res);
    } catch (err) {
      console.error(`[PICKUP] Lỗi nhặt đồ cho #${userId}:`, err);
    }
  });

  // Thu thập Linh Thảo (2 giây vận công)
  socket.on('gather_herb', (payload, ack) => {
    try {
      if (!checkRate('gather_herb', ack, 'gather_started')) return;
      const player = activePlayers.get(userId);
      if (!player || player.socketId !== socket.id) return;

      const herbId = typeof payload === 'string' ? payload : payload?.herbId;
      const res = mapEngine.startGatherHerb(player, herbId);
      return replyEvent(socket, 'gather_started', ack, res);
    } catch (err) {
      console.error(`[GATHER] Lỗi thu thập cho #${userId}:`, err);
      return replyEvent(socket, 'gather_started', ack, { ok: false, error: 'Lỗi thu thập Linh Thảo' });
    }
  });

  // Thi triển 3 chiêu thức (Đánh Yêu Thú, Boss Thế Giới hoặc PK tại Huyết Sát Bí Cảnh)
  socket.on('cast_skill', (payload, ack) => {
    try {
      if (!checkRate('cast_skill', ack, 'cast_skill_result')) return;
      const player = activePlayers.get(userId);
      if (!player || player.socketId !== socket.id) return;

      const res = mapEngine.castSkill(player, payload || {});
      return replyEvent(socket, 'cast_skill_result', ack, res);
    } catch (err) {
      console.error(`[SKILL] Lỗi thi triển kỹ năng cho #${userId}:`, err);
      return replyEvent(socket, 'cast_skill_result', ack, { ok: false, error: 'Lỗi thi triển công pháp' });
    }
  });

  // Tuyệt kỹ đặc biệt Pow [R]: tiêu hao 100 Nộ gây 500% ATK xuyên giáp diện rộng (bán kính 350px)
  socket.on('use_pow', (payload, ack) => {
    try {
      if (!checkRate('use_pow', ack, 'use_pow_result')) return;
      const player = activePlayers.get(userId);
      if (!player || player.socketId !== socket.id) return;

      const res = mapEngine.usePow(player, payload || {});
      return replyEvent(socket, 'use_pow_result', ack, res);
    } catch (err) {
      console.error(`[POW] Lỗi thi triển tuyệt kỹ Pow cho #${userId}:`, err);
      return replyEvent(socket, 'use_pow_result', ack, { ok: false, error: 'Lỗi thi triển tuyệt kỹ' });
    }
  });

  // Tuyệt kỹ Cảnh Giới [F] biến hóa theo 6 bậc cấp độ (Lv.1 -> Lv.82+)
  socket.on('use_realm_skill', (payload, ack) => {
    try {
      const cb = typeof payload === 'function' ? payload : ack;
      if (!checkRate('use_realm_skill', cb, 'realm_skill_result')) return;
      const player = activePlayers.get(userId);
      if (!player || player.socketId !== socket.id) return;

      const res = mapEngine.useRealmSkill(player, typeof payload === 'object' && payload ? payload : {});
      return replyEvent(socket, 'realm_skill_result', cb, res);
    } catch (err) {
      console.error(`[REALM SKILL] Lỗi thi triển tuyệt kỹ [F] cho #${userId}:`, err);
      return replyEvent(socket, 'realm_skill_result', typeof payload === 'function' ? payload : ack, {
        ok: false,
        error: 'Lỗi thi triển tuyệt kỹ Cảnh Giới',
      });
    }
  });

  // Kênh Chat Thế Giới realtime kèm danh hiệu cảnh giới
  socket.on('world_chat', (payload, ack) => {
    if (!checkRate('world_chat', ack)) return;
    const player = activePlayers.get(userId);
    if (!player || player.socketId !== socket.id) return;

    const rawText = typeof payload === 'string' ? payload : payload?.message;
    if (typeof rawText !== 'string') {
      if (typeof ack === 'function') ack({ ok: false, error: 'Tin nhắn không hợp lệ' });
      return;
    }

    const message = rawText.trim();
    if (!message) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Tin nhắn không được để trống' });
      return;
    }
    if (message.length > MAX_CHAT_LENGTH) {
      if (typeof ack === 'function') {
        ack({ ok: false, error: `Tin nhắn tối đa ${MAX_CHAT_LENGTH} ký tự` });
      }
      return;
    }

    const now = Date.now();
    const realm = getRealm(player.canh_gioi);
    const chatPacket = {
      userId: player.id,
      username: player.username,
      canh_gioi: player.canh_gioi,
      realmName: realm.name,
      sender: `[${realm.name}] ${player.username}`,
      message,
      timestamp: now,
    };

    io.emit('world_chat', chatPacket);
    if (typeof ack === 'function') ack({ ok: true });
  });

  // Lưu ngay lập tức khi thoát game và giải phóng RAM
  socket.on('disconnect', () => {
    if (isShuttingDown) return;
    const player = activePlayers.get(userId);
    if (!player || player.socketId !== socket.id) return;

    player.last_online = Date.now();
    mapEngine.removePlayer(player);
    activePlayers.delete(userId);
    refreshLeaderboard(true);

    const savePromise = db
      .savePlayer(player)
      .catch((err) => {
        console.error(`[DISCONNECT] Lỗi lưu dữ liệu người chơi #${userId}:`, err);
      })
      .finally(() => {
        if (pendingDisconnects.get(userId) === savePromise) {
          pendingDisconnects.delete(userId);
        }
      });

    pendingDisconnects.set(userId, savePromise);
  });
});

let tickTimer = null;
let batchSaveTimer = null;
let leaderboardTimer = null;
let stopBackupSchedule = null;
let isShuttingDown = false;

async function flushDirtyPlayers() {
  const dirtyPlayers = [];
  for (const player of activePlayers.values()) {
    if (player.dirty) dirtyPlayers.push(player);
  }
  if (dirtyPlayers.length === 0) return 0;

  const savedCount = await db.savePlayersBatch(dirtyPlayers);
  for (const p of dirtyPlayers) p.dirty = false;
  return savedCount;
}

function startLoops() {
  mapEngine.start();

  tickTimer = setInterval(() => {
    try {
      if (activePlayers.size === 0) return;
      const now = Date.now();

      for (const player of activePlayers.values()) {
        const gain = getEffectiveTuViPerSec(player);
        player.tu_vi += gain;
        player.last_online = now;
        player.dirty = true;

        const hpRegen = applyAntiHealReduction(player, calcHpRegen(player), now);
        const antiHealUntil = (player.antiHealUntil || 0) > now ? player.antiHealUntil : 0;
        const isAlive = player.hp > 0 && !(player.deadUntil && now < player.deadUntil);
        if (isAlive && player.hp < player.max_hp && hpRegen > 0) {
          player.hp = Math.min(player.max_hp, player.hp + hpRegen);
          mapEngine.markDirty(player);
        }

        if (player.socketId) {
          io.to(player.socketId).emit('tu_vi_tick', {
            tu_vi: player.tu_vi,
            gain,
            canh_gioi: player.canh_gioi,
            hp: player.hp,
            max_hp: player.max_hp,
            hp_regen: hpRegen,
            antiHealUntil,
            pow_energy: player.pow_energy || 0,
          });
        }
      }
    } catch (err) {
      console.error('[TICK] Lỗi vòng lặp Tu Vi / Hồi HP:', err);
    }
  }, TICK_INTERVAL_MS);

  batchSaveTimer = setInterval(async () => {
    try {
      const savedCount = await flushDirtyPlayers();
      if (savedCount > 0) {
        console.log(`[BATCH SAVE] Đã lưu ${savedCount} người chơi xuống SQLite.`);
      }
    } catch (err) {
      console.error('[BATCH SAVE] Lỗi lưu lô xuống SQLite:', err);
    }
  }, BATCH_SAVE_INTERVAL_MS);

  leaderboardTimer = setInterval(() => {
    try {
      refreshLeaderboard(true);
    } catch (err) {
      console.error('[LEADERBOARD] Lỗi cập nhật Thiên Kiêu Bảng:', err);
    }
  }, LEADERBOARD_INTERVAL_MS);

  stopBackupSchedule = startBackupSchedule(() => ({
    version: APP_VERSION,
    onlineCount: activePlayers.size,
    flushBeforeBackup: flushDirtyPlayers,
  }));
}

async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n[SHUTDOWN] Nhận tín hiệu ${signal}. Đang lưu dữ liệu RAM xuống SQLite...`);

  if (tickTimer) clearInterval(tickTimer);
  if (batchSaveTimer) clearInterval(batchSaveTimer);
  if (leaderboardTimer) clearInterval(leaderboardTimer);
  if (stopBackupSchedule) stopBackupSchedule();
  mapEngine.stop();

  try {
    const now = Date.now();
    const onlinePlayers = [];
    for (const player of activePlayers.values()) {
      player.last_online = now;
      onlinePlayers.push(player);
    }

    if (onlinePlayers.length > 0) {
      const saved = await db.savePlayersBatch(onlinePlayers);
      console.log(`[SHUTDOWN] Đã lưu ${saved} người chơi đang online.`);
    }

    if (pendingDisconnects.size > 0) {
      await Promise.allSettled([...pendingDisconnects.values()]);
    }

    // Sao lưu khẩn cấp 1 bản cuối lên Telegram trước khi Render tắt container (giới hạn chờ 8 giây)
    try {
      await Promise.race([
        runTelegramBackup({
          version: APP_VERSION,
          onlineCount: activePlayers.size,
        }),
        new Promise((r) => setTimeout(r, 8000)),
      ]);
    } catch (bkErr) {
      console.error('[SHUTDOWN] Không thể gửi bản sao lưu cuối về Telegram:', bkErr.message || bkErr);
    }

    await new Promise((resolve) => io.close(() => resolve()));
    if (httpServer.listening) {
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
    await db.closeDb();

    console.log('[SHUTDOWN] Đã đóng server và SQLite an toàn.');
    process.exit(0);
  } catch (err) {
    console.error('[SHUTDOWN] Lỗi khi tắt server:', err);
    process.exit(1);
  }
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION] Đã chặn sập server:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION] Đã chặn sập server:', reason);
});

async function start() {
  // Tự động tải bản sao lưu tutien.db mới nhất từ Telegram trước khi mở SQLite (nếu có cấu hình Bot)
  await restoreLatestBackupFromTelegram();
  await db.initDb();
  refreshLeaderboard(false);
  startLoops();

  httpServer.listen(PORT, HOST, () => {
    console.log(`[SERVER] Tu Tiên Backend v${APP_VERSION} đang chạy tại http://${HOST}:${PORT}`);
    console.log(`[DB] SQLite sẵn sàng tại ${db.DB_PATH}`);
  });
}

start().catch((err) => {
  console.error('[FATAL] Không thể khởi động server:', err);
  process.exit(1);
});
