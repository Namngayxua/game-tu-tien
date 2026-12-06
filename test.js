'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const sqlite3 = require('sqlite3');
const { io: createClient } = require('socket.io-client');
const {
  REALMS,
  MAX_REALM_LEVEL,
  MAX_CONG_PHAP,
  getRequiredTuVi,
  getRealm,
  getRealmTotalStats,
  getTuViPerSec,
  getCongPhapUpgradeCost,
  getTuKhiDanGain,
} = require('./config/realms');
const {
  RARITIES,
  EQUIPMENTS,
  EQUIPMENT_LIST,
  SHOP_EQUIPMENT_LIST,
  DIVINE_BOSS_EQUIP_IDS,
  getEquipmentBonuses,
} = require('./config/equipments');
const {
  MAPS,
  MAP_ZONES,
  MAP_WIDTH,
  MAP_HEIGHT,
  MAP_CENTER,
  BOSS_MAP_WIDTH,
  BOSS_MAP_HEIGHT,
  CELL_SIZE,
  GRID_COLS,
  GRID_ROWS,
  PLAYER_SPEED,
  GROUND_ITEM_TYPES,
  MONSTER_ATTACK_RANGE,
  WORLD_BOSS_MAX_HP,
  WORLD_BOSS_RESPAWN_MS,
  WORLD_BOSS_ATTACK_RANGE,
  FOUR_BEASTS_ATTACK_RANGE,
  AREA_BOSSES_CONFIG,
  getBossTierDamageProfile,
  BOSS_TOP1_EQUIP_WEIGHTS,
  POW_MAX_ENERGY,
  POW_HIT_GAIN,
  POW_KILL_GAIN,
  POW_RADIUS,
  REALM_SKILLS,
  getRealmSkillByLevel,
  SWORD_AURA_RADIUS,
  SWORD_AURA_ATK_RATIO,
  ANTI_HEAL_DURATION_MS,
  calcHpRegen,
  applyAntiHealReduction,
  calcMobTuViDrop,
  calcMobLinhThachDrop,
  calcBossRewardLinhThach,
  rollTop1BossEquipment,
  rollDivineBossEquipment,
} = require('./mapEngine');

const TEST_PORT = 3456;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const TEST_DB = path.join(os.tmpdir(), `tutien-test-${Date.now()}.db`);
process.env.DB_PATH = TEST_DB;

const db = require('./db');
const { BACKUP_INTERVAL_MS, createCleanBackupZip, extractSingleFileZip } = require('./backup');
const zlib = require('zlib');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return res.json();
    } catch (_e) {}
    await sleep(150);
  }
  throw new Error('Server không phản hồi /health đúng hạn');
}

function runDb(sql, params = []) {
  return new Promise((resolve, reject) => {
    const conn = new sqlite3.Database(TEST_DB, (err) => {
      if (err) return reject(err);
      conn.run(sql, params, (runErr) => {
        conn.close(() => (runErr ? reject(runErr) : resolve()));
      });
    });
  });
}

function queryDbRow(sql, params = []) {
  return new Promise((resolve, reject) => {
    const conn = new sqlite3.Database(TEST_DB, (err) => {
      if (err) return reject(err);
      conn.get(sql, params, (getErr, row) => {
        conn.close(() => (getErr ? reject(getErr) : resolve(row)));
      });
    });
  });
}

function queryDbAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    const conn = new sqlite3.Database(TEST_DB, (err) => {
      if (err) return reject(err);
      conn.all(sql, params, (getErr, rows) => {
        conn.close(() => (getErr ? reject(getErr) : resolve(rows)));
      });
    });
  });
}

async function registerUser(username, password = 'password123') {
  const res = await fetch(`${BASE_URL}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.strictEqual(res.status, 201);
  return res.json();
}

async function connectSocket(token) {
  const socket = createClient(BASE_URL, { auth: { token }, reconnection: false });
  const [initData, snapData] = await Promise.all([
    new Promise((resolve, reject) => {
      socket.once('player_init', resolve);
      socket.once('connect_error', reject);
    }),
    new Promise((resolve) => socket.once('aoi_snapshot', resolve)),
  ]);
  return { socket, initData, snapData };
}

async function runTests() {
  // 1. Cấu hình 81 cảnh giới, 4 bản đồ & 4 khu vực mỗi map luyện cấp
  assert.strictEqual(REALMS.length, 81);
  assert.strictEqual(MAX_REALM_LEVEL, 81);
  assert.strictEqual(getRealm(1).name, 'Luyện Khí Tầng 1');
  assert.strictEqual(getRealm(81).name, 'Độ Kiếp Tầng 9');
  assert.strictEqual(Object.keys(MAPS).length, 4);
  assert.strictEqual(MAP_WIDTH, 8000);
  assert.strictEqual(MAP_HEIGHT, 8000);
  assert.strictEqual(BOSS_MAP_WIDTH, 3400);
  assert.strictEqual(BOSS_MAP_HEIGHT, 3400);
  assert.strictEqual(MAPS.tang_boss_the_gioi.spawnX, 1700);
  assert.strictEqual(MAPS.tang_boss_the_gioi.spawnY, 2050);
  assert.strictEqual(MAPS.tang_boss_the_gioi.allowPk, false);
  assert.strictEqual(MAP_ZONES.van_thu_son.length, 4);
  assert.strictEqual(MAP_ZONES.huyet_sat_bi_canh.length, 4);
  assert.strictEqual(
    MAP_ZONES.van_thu_son.reduce((s, z) => s + z.count, 0),
    80,
    'Tổng 4 khu Vạn Thú Sơn phải đúng 80 quái'
  );
  assert.strictEqual(
    MAP_ZONES.huyet_sat_bi_canh.reduce((s, z) => s + z.count, 0),
    80,
    'Tổng 4 khu Huyết Sát Bí Cảnh phải đúng 80 quái'
  );
  assert.strictEqual(CELL_SIZE, 800);
  assert.strictEqual(GRID_COLS, 10);
  assert.strictEqual(GRID_ROWS, 10);
  assert.strictEqual(EQUIPMENT_LIST.length, 13, 'Phải có đủ 13 trang bị (5 robe + 5 sword + 3 Thần Phẩm)');
  assert.strictEqual(SHOP_EQUIPMENT_LIST.length, 10, 'Tiên Bảo Các phải có đúng 10 trang bị mua bán');
  assert.strictEqual(FOUR_BEASTS_ATTACK_RANGE, WORLD_BOSS_ATTACK_RANGE * 3, 'Tầm đánh Tứ Linh Boss phải đúng x3 Boss Thế Giới (840px)');
  assert.deepStrictEqual(
    AREA_BOSSES_CONFIG.tang_boss_the_gioi.map((b) => [b.id, b.x, b.y, b.attackRange]),
    [
      ['boss_quy', 580, 580, FOUR_BEASTS_ATTACK_RANGE],
      ['boss_ly', 2820, 580, FOUR_BEASTS_ATTACK_RANGE],
      ['boss_phuong', 580, 2820, FOUR_BEASTS_ATTACK_RANGE],
      ['boss_long', 2820, 2820, FOUR_BEASTS_ATTACK_RANGE],
    ]
  );
  assert.deepStrictEqual(
    AREA_BOSSES_CONFIG.huyet_sat_bi_canh.map((b) => [b.id, b.attackRange]),
    [
      ['boss_hs_1', 200],
      ['boss_hs_2', 220],
      ['boss_hs_3', 240],
      ['boss_hs_4', 260],
    ]
  );
  assert.deepStrictEqual(getBossTierDamageProfile(1), { multiplier: 1.0, role: 'top1', tierLabel: 'Gánh Top 1' });
  assert.deepStrictEqual(getBossTierDamageProfile(5), { multiplier: 0.75, role: 'top2_10', tierLabel: 'Top 5 Đỡ 75%' });
  assert.deepStrictEqual(getBossTierDamageProfile(12), { multiplier: 0.5, role: 'top11_plus', tierLabel: 'Top 12 Gánh 50%' });
  assert.deepStrictEqual(getBossTierDamageProfile(null), { multiplier: 0.5, role: 'top11_plus', tierLabel: 'Gánh 50%' });
  assert.strictEqual(rollDivineBossEquipment(() => 0.1).id, 'than_kiem_6');
  assert.strictEqual(rollDivineBossEquipment(() => 0.5).id, 'dao_bao_6');
  assert.strictEqual(rollDivineBossEquipment(() => 0.9).id, 'pet_than_long');
  assert.strictEqual(RARITIES.pham.price, 10000);
  assert.strictEqual(RARITIES.linh.price, 50000);
  assert.strictEqual(RARITIES.huyen.price, 200000);
  assert.strictEqual(RARITIES.dia.price, 1000000);
  assert.strictEqual(RARITIES.thien.price, 10000000);
  assert.deepStrictEqual(
    ['robe_1', 'robe_2', 'robe_3', 'robe_4', 'robe_5'].map((id) => EQUIPMENTS[id].minLevel),
    [1, 10, 20, 30, 40]
  );
  assert.deepStrictEqual(
    ['sword_1', 'sword_2', 'sword_3', 'sword_4', 'sword_5'].map((id) => [
      EQUIPMENTS[id].atk,
      EQUIPMENTS[id].crit,
      EQUIPMENTS[id].crit_rate,
      EQUIPMENTS[id].price,
      EQUIPMENTS[id].minLevel,
    ]),
    [
      [45, 3, 0.03, 10000, 1],
      [180, 6, 0.06, 50000, 10],
      [750, 10, 0.1, 200000, 20],
      [2800, 15, 0.15, 1000000, 30],
      [9500, 22, 0.22, 10000000, 40],
    ]
  );

  // Kiểm tra công thức Hồi HP/s theo Tu Vi, công thức chia thưởng Top 1-100 & bảng xác suất rớt trang bị Top 1
  assert.strictEqual(
    calcHpRegen({ max_hp: 10000, canh_gioi: 20, tu_vi: 100000 }),
    Math.floor(10000 * 0.015 + 20 * 25 + Math.log10(100000) * 10)
  );
  assert.strictEqual(calcBossRewardLinhThach(1), 50000);
  assert.strictEqual(calcBossRewardLinhThach(10), Math.floor(50000 * Math.pow(0.955, 9)));
  assert.strictEqual(calcBossRewardLinhThach(50), Math.floor(50000 * Math.pow(0.955, 49)));
  assert.strictEqual(calcBossRewardLinhThach(100), Math.floor(50000 * Math.pow(0.955, 99)));
  assert.strictEqual(calcBossRewardLinhThach(150), 500);
  const weightSum = BOSS_TOP1_EQUIP_WEIGHTS.reduce((s, w) => s + w.weight, 0);
  assert.strictEqual(Number(weightSum.toFixed(2)), 100, 'Tổng xác suất rớt trang bị Top 1 phải bằng 100%');
  assert.strictEqual(rollTop1BossEquipment(() => 0.01).id, 'robe_1');
  assert.strictEqual(rollTop1BossEquipment(() => 0.999).id, 'sword_5');

  // Kiểm tra hệ thống Cảnh Giới Vô Hạn (Hóa Thần +X), Công Pháp Max 100, rơi đồ quái & Tụ Khí Đan
  assert.strictEqual(getRequiredTuVi(1), 100);
  assert.strictEqual(getRequiredTuVi(81), 204840, 'Cấp 81 phải cần đúng 204,840 Tu Vi');
  assert.strictEqual(getRequiredTuVi(82), 1204840, 'Cấp 82 phải cần đúng 1,204,840 Tu Vi');
  assert.strictEqual(getRequiredTuVi(83), 2204840, 'Cấp 83 phải cần đúng 2,204,840 Tu Vi');
  assert.strictEqual(getRequiredTuVi(381), 300204840, 'Hóa Thần +300 (Cấp 381) phải cần 300,204,840 Tu Vi');
  assert.strictEqual(getRealm(81).name, 'Độ Kiếp Tầng 9');
  assert.strictEqual(getRealm(82).name, 'Hóa Thần +1');
  assert.strictEqual(getRealm(83).name, 'Hóa Thần +2');
  assert.strictEqual(getRealm(381).name, 'Hóa Thần +300');
  const s81 = getRealmTotalStats(81);
  const s82 = getRealmTotalStats(82);
  const s83 = getRealmTotalStats(83);
  assert.strictEqual(s82.max_hp - s81.max_hp, 5000);
  assert.strictEqual(s82.atk - s81.atk, 1000);
  assert.strictEqual(s82.def - s81.def, 500);
  assert.strictEqual(s83.max_hp - s81.max_hp, 10000);
  assert.strictEqual(s83.atk - s81.atk, 2000);
  assert.strictEqual(s83.def - s81.def, 1000);
  assert.strictEqual(MAX_CONG_PHAP, 100);
  assert.strictEqual(getTuViPerSec(1), 5, 'Công Pháp Tầng 1 phải cộng 5 Tu Vi/s');
  assert.strictEqual(getTuViPerSec(100), 670, 'Công Pháp Tầng 100 phải cộng 670 Tu Vi/s');
  assert.strictEqual(getTuViPerSec(150), 670, 'Công Pháp > 100 phải kẹp ở 670 Tu Vi/s');
  assert.strictEqual(getCongPhapUpgradeCost(1), 215);
  assert.strictEqual(getCongPhapUpgradeCost(100), null);
  let totalCpCost = 0;
  for (let lv = 1; lv < 100; lv++) totalCpCost += getCongPhapUpgradeCost(lv);
  assert.ok(
    totalCpCost >= 42_000_000 && totalCpCost <= 44_000_000,
    `Tổng chi phí Công Pháp 1->100 phải khoảng 42.85M LT (thực tế: ${totalCpCost})`
  );
  assert.strictEqual(calcMobTuViDrop(1), Math.floor(12 + 18 + 1.2));
  assert.strictEqual(calcMobLinhThachDrop(81), Math.floor(15 + 81 * 25 + Math.pow(81, 1.6) * 2.5));
  assert.strictEqual(getTuKhiDanGain(1), 100);
  assert.strictEqual(getTuKhiDanGain(81), 20484);
  assert.strictEqual(getTuKhiDanGain(82), 120484);
  assert.strictEqual(getTuKhiDanGain(83), 150000);

  const serverProc = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    env: { ...process.env, PORT: String(TEST_PORT), DB_PATH: TEST_DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  serverProc.stderr.on('data', (d) => (stderr += d.toString()));

  const sockets = [];
  try {
    // 2. Kiểm tra /health: version 1.22.0, đúng 169 Yêu Thú (80x2 + 4 Boss Huyết Sát + 1 Boss TG + 4 Tứ Linh Boss) & 100 Linh Thảo (50x2)
    const health = await waitForHealth();
    assert.strictEqual(health.status, 'ok');
    assert.strictEqual(health.version, '1.22.0');
    // Kiểm tra phục vụ tĩnh giao diện web ./public trên cùng 1 cổng (Render.com)
    const webHomeRes = await fetch(`${BASE_URL}/`);
    assert.strictEqual(webHomeRes.status, 200, 'Backend phải phục vụ trực tiếp ./public/index.html trên cùng 1 cổng');
    const webHomeHtml = await webHomeRes.text();
    assert.ok(webHomeHtml.toLowerCase().includes('<html'), 'Trang chủ phải trả về HTML hợp lệ');
    assert.strictEqual(
      health.world.monsters,
      169,
      'Phải sinh đủ 80x2 quái thường + 4 Boss Huyết Sát + 1 Boss Thế Giới + 4 Tứ Linh Boss (169)'
    );
    assert.strictEqual(health.world.herbs, 100, 'Phải sinh đủ 50 bụi Linh Thảo mỗi map chiến đấu (100)');
    assert.strictEqual(health.worldBoss.boss.maxHp, WORLD_BOSS_MAX_HP);
    assert.strictEqual(health.worldBoss.boss.alive, true);

    // 2b. Kiểm tra CORS mở cho phép mọi tên miền online (Render.com)
    const okCors = await fetch(`${BASE_URL}/health`, {
      headers: { Origin: 'https://game-tu-tien.onrender.com' },
    });
    assert.strictEqual(okCors.status, 200);
    assert.strictEqual(
      okCors.headers.get('access-control-allow-origin'),
      'https://game-tu-tien.onrender.com'
    );

    // 3. Đăng ký 3 tài khoản (HanLap mạnh để test đánh quái & PK, NearPlayer & FarPlayer)
    const regA = await registerUser('HanLap');
    const regNear = await registerUser('NearPlayer');
    const regFar = await registerUser('FarPlayer');

    await runDb(
      'UPDATE users SET last_online = ?, atk = 6500, max_hp = 50000, hp = 40000, linh_thach = 500, canh_gioi = 10 WHERE username = ?',
      [Date.now() - 15 * 3600 * 1000, 'HanLap']
    );
    await runDb('UPDATE users SET pos_x = 4300, pos_y = 4300 WHERE username = ?', ['NearPlayer']);
    await runDb('UPDATE users SET pos_x = 200, pos_y = 200 WHERE username = ?', ['FarPlayer']);

    const { socket: socketA, initData } = await connectSocket(regA.token);
    const { socket: socketNear } = await connectSocket(regNear.token);
    const { socket: socketFar } = await connectSocket(regFar.token);
    sockets.push(socketA, socketNear, socketFar);

    // Không cộng Tu Vi ngoại tuyến dù last_online cách 15 tiếng + pow_energy mặc định 0
    assert.strictEqual(initData.offlineGain, undefined, 'Phải tắt hoàn toàn Tu luyện ngoại tuyến');
    assert.strictEqual(initData.player.tu_vi, 0, 'Tài khoản offline không được cộng dồn Tu Vi');
    assert.strictEqual(initData.player.pow_energy, 0, 'pow_energy mặc định phải là 0');

    // Khi chưa đủ 100 Nộ, use_pow phải bị từ chối
    const earlyPow = await new Promise((r) => socketA.emit('use_pow', {}, r));
    assert.strictEqual(earlyPow.ok, false, 'Chưa đủ 100 điểm Nộ không được phép thi triển Pow');

    // Kiểm tra hp_regen trả về trong player_init & tự hồi máu sau 1 giây cho người đang online
    const expectedRegen = calcHpRegen(initData.player);
    assert.strictEqual(initData.player.hp_regen, expectedRegen, 'player_init phải gửi kèm hp_regen đúng công thức');
    assert.ok(expectedRegen > 0);

    // Chỉ người đang online mới được cộng Tu Vi & hồi HP mỗi giây
    const firstTick = await new Promise((r) => socketA.once('tu_vi_tick', r));
    assert.strictEqual(firstTick.tu_vi, getTuViPerSec(1), 'Online 1 giây phải cộng đúng Tu Vi/s');
    assert.ok(firstTick.hp > 40000 && firstTick.hp <= 50000, 'Sau 1 giây phải tự động hồi HP theo hp_regen');
    assert.ok(firstTick.hp_regen >= expectedRegen);

    // 4. Kiểm tra cô lập AOI 3x3 & chống hack tốc độ 15Hz
    const nearUpdatesForA = [];
    const farUpdatesForA = [];
    socketNear.on('aoi_sync', (batch) => {
      for (const e of batch) if (e[0] === regA.player.id) nearUpdatesForA.push(e);
    });
    socketFar.on('aoi_sync', (batch) => {
      for (const e of batch) if (e[0] === regA.player.id) farUpdatesForA.push(e);
    });

    await new Promise((r) => socketA.emit('move_to', { x: 6500, y: 4000 }, r));
    await sleep(300);
    assert.ok(nearUpdatesForA.length >= 2);
    assert.strictEqual(farUpdatesForA.length, 0);
    const latestTuple = nearUpdatesForA[nearUpdatesForA.length - 1];
    assert.strictEqual(latestTuple.length, 12, 'Gói tin rút gọn người chơi phải mở rộng thành 12 phần tử');
    assert.strictEqual(latestTuple[8], null, 'equipped_robe mặc định phải là null');
    assert.strictEqual(latestTuple[9], null, 'equipped_sword mặc định phải là null');
    assert.strictEqual(latestTuple[10], null, 'equipped_pet mặc định phải là null');
    assert.strictEqual(latestTuple[11], 0, 'pkMode mặc định phải là 0');
    assert.ok(latestTuple[3] > MAP_CENTER && latestTuple[3] < MAP_CENTER + PLAYER_SPEED * 0.8);

    // 5. Kiểm tra CẤM PK ở Thanh Vân Môn
    const forbiddenPk = await new Promise((r) =>
      socketA.emit('cast_skill', { skillId: 1, targetType: 'player', targetId: regNear.player.id }, r)
    );
    assert.strictEqual(forbiddenPk.ok, false, 'Cấm PK ở khu an toàn');

    // 6. Chuyển sang Vạn Thú Sơn Mạch: đánh Yêu Thú bằng Kỹ năng 1, 2, 3 & kiểm tra rớt đồ + AOI 3x3
    const vanThuSnapPromise = new Promise((r) => socketA.once('aoi_snapshot', r));
    const changeToVanThu = await new Promise((r) =>
      socketA.emit('change_map', { map_id: 'van_thu_son' }, r)
    );
    assert.strictEqual(changeToVanThu.ok, true);
    const vanThuSnap = await vanThuSnapPromise;
    assert.ok(vanThuSnap.monsters.length > 0, 'Vạn Thú Sơn phải có Yêu Thú trong vùng AOI gần trung tâm');
    assert.ok(vanThuSnap.herbs.length > 0, 'Vạn Thú Sơn phải có Linh Thảo trong vùng AOI gần trung tâm');

    // Kỹ năng 3: Linh Thuẫn Hộ Thể (đợi qua cửa sổ rate-limit 200ms sau lệnh cast_skill trước)
    await sleep(220);
    const skill3Res = await new Promise((r) => socketA.emit('cast_skill', { skillId: 3 }, r));
    assert.strictEqual(skill3Res.ok, true);
    assert.ok(skill3Res.shieldHp > 0);
    // Hồi chiêu / rate-limit phải chặn bấm lại ngay
    const skill3Cd = await new Promise((r) => socketA.emit('cast_skill', { skillId: 3 }, r));
    assert.strictEqual(skill3Cd.ok, false);

    // Kỹ năng 1 (Ngự Kiếm Thuật): tiêu diệt Yêu Thú gần nhất & kiểm tra rớt Ground Loot + tự hút (< 60px)
    await sleep(220);
    const targetMonster = vanThuSnap.monsters.find(
      (m) => Math.hypot(m[2] - MAP_CENTER, m[3] - MAP_CENTER) <= 355
    );
    assert.ok(targetMonster, 'Phải có Yêu Thú trong tầm Ngự Kiếm');
    assert.strictEqual(
      targetMonster[7],
      MONSTER_ATTACK_RANGE,
      'Gói tin quái thường phải gửi kèm attackRange = 120px'
    );
    assert.ok(
      /^\[Lv\.\d+\]\s+/.test(targetMonster[1]),
      `Tên quái phải kèm cấp độ [Lv.XX], nhận được: ${targetMonster[1]}`
    );

    const lootPromise = new Promise((r) => socketA.once('loot_drop', r));
    const groundDropPromise = new Promise((r) => socketA.once('aoi_ground_items_sync', r));
    const combatPromise = new Promise((r) => socketA.once('aoi_combat', r));
    const skill1Res = await new Promise((r) =>
      socketA.emit(
        'cast_skill',
        { skillId: 1, targetType: 'monster', targetId: targetMonster[0] },
        r
      )
    );
    assert.strictEqual(skill1Res.ok, true);
    assert.strictEqual(skill1Res.hits[0].killed, true, 'HanLap phải hạ gục Yêu Thú Khu 4 Vạn Thú Sơn');
    assert.strictEqual(
      skill1Res.pow_energy,
      POW_HIT_GAIN + POW_KILL_GAIN,
      'Đánh trúng (+6) và hạ gục (+12) phải cộng đúng +18 điểm Nộ'
    );
    const combatFx = await combatPromise;
    assert.strictEqual(combatFx.skillId, 1);
    const loot = await lootPromise;
    assert.strictEqual(
      loot.linh_thach_gain,
      calcMobLinhThachDrop(loot.level),
      'Linh Thạch rơi từ quái phải khớp công thức cân bằng theo mobLevel'
    );
    assert.strictEqual(
      loot.tu_vi_gain,
      calcMobTuViDrop(loot.level),
      'Tu Vi rơi từ quái phải khớp công thức cân bằng theo mobLevel'
    );
    assert.ok((loot.inventory.linh_thao || 0) >= 1, 'Phải rớt Thanh Linh Thảo vào túi đồ');
    assert.ok(
      (loot.inventory.huyet_linh_chi || 0) >= 1,
      'Hạ tinh anh Khu 4 Vạn Thú Sơn phải rớt dược thảo hiếm Huyết Linh Chi'
    );

    // Kiểm tra rớt 1-2 vật phẩm cường hóa trên mặt đất & tự động hút khi đi vào bán kính < 60px
    const droppedGround = await groundDropPromise;
    assert.ok(droppedGround.length >= 1 && droppedGround.length <= 2, 'Quái chết phải rớt 1-2 vật phẩm trên mặt đất');
    const firstGround = droppedGround[0];
    assert.ok(GROUND_ITEM_TYPES[firstGround[1]], 'Loại vật phẩm rơi phải hợp lệ');

    const pickupPromise = new Promise((r) => socketA.once('aoi_item_pickup', r));
    const groundLeavePromise = new Promise((r) => socketA.once('aoi_ground_items_leave', r));
    await new Promise((r) => socketA.emit('move_to', { x: firstGround[2], y: firstGround[3] }, r));
    const pickupEvt = await pickupPromise;
    assert.strictEqual(pickupEvt.playerId, regA.player.id);
    assert.ok(typeof pickupEvt.label === 'string' && pickupEvt.label.length > 0);
    const leftGroundIds = await groundLeavePromise;
    assert.ok(leftGroundIds.includes(pickupEvt.itemId), 'Vật phẩm đã nhặt phải bị xóa khỏi map');

    // Kỹ năng 2 (Vạn Kiếm Quy Tông AoE)
    await sleep(220);
    const skill2Res = await new Promise((r) =>
      socketA.emit('cast_skill', { skillId: 2, targetX: MAP_CENTER, targetY: MAP_CENTER }, r)
    );
    assert.strictEqual(skill2Res.ok, true);

    // 7. Thu thập Linh Thảo (vận công 2 giây) — chọn bụi Linh Thảo gần vị trí hiện tại nhất rồi di chuyển tới hái
    const curX = firstGround[2];
    const curY = firstGround[3];
    const targetHerb = [...vanThuSnap.herbs].sort(
      (a, b) => Math.hypot(a[2] - curX, a[3] - curY) - Math.hypot(b[2] - curX, b[3] - curY)
    )[0];
    await new Promise((r) => socketA.emit('move_to', { x: targetHerb[2], y: targetHerb[3] }, r));
    const distToHerb = Math.hypot(targetHerb[2] - curX, targetHerb[3] - curY);
    await sleep(Math.min(2600, Math.max(400, Math.ceil((distToHerb / 220) * 1000))));
    const gatherCompletePromise = new Promise((r) => socketA.once('gather_complete', r));
    const gatherStart = await new Promise((r) =>
      socketA.emit('gather_herb', { herbId: targetHerb[0] }, r)
    );
    assert.strictEqual(gatherStart.ok, true, `Thu thập thất bại: ${gatherStart.error}`);
    assert.strictEqual(gatherStart.durationMs, 2000);
    const gatherDone = await gatherCompletePromise;
    assert.strictEqual(gatherDone.ok, true);
    assert.ok((gatherDone.inventory.linh_thao || 0) >= 2, 'Sau khi hái phải đủ >= 2 Thanh Linh Thảo');

    // 8. Luyện Đan (Tụ Khí Đan) & Phục Dụng (+500 Tu Vi)
    const craftRes = await new Promise((r) =>
      socketA.emit('craft_pill', { recipeId: 'tu_khi_dan' }, r)
    );
    assert.strictEqual(craftRes.ok, true, `Luyện đan thất bại: ${craftRes.error}`);
    assert.strictEqual(craftRes.inventory.tu_khi_dan, 1);

    const tuViBeforeUse = (await new Promise((r) => socketA.once('tu_vi_tick', r))).tu_vi;
    const useRes = await new Promise((r) =>
      socketA.emit('use_item', { itemId: 'tu_khi_dan' }, r)
    );
    assert.strictEqual(useRes.ok, true);
    const expectedTuKhiGain = getTuKhiDanGain(useRes.player.canh_gioi);
    assert.ok(
      useRes.player.tu_vi >= tuViBeforeUse + expectedTuKhiGain,
      `Tụ Khí Đan phải cộng đúng ${expectedTuKhiGain} Tu Vi theo cảnh giới`
    );

    // Kiểm tra thêm 2 vật phẩm Quick-Use mới: Huyết Khí Đan (hồi HP) & Cuồng Bạo Đan (+30% ATK)
    // Nếu chưa còn Thanh Linh Thảo, hái thêm 1 bụi thảo gần nhất (đảm bảo 100% không phụ thuộc tỷ lệ rơi ngẫu nhiên của quái)
    if ((useRes.player.inventory.linh_thao || 0) < 1) {
      const nextHerb = [...vanThuSnap.herbs]
        .filter((h) => h[0] !== targetHerb[0])
        .sort(
          (a, b) =>
            Math.hypot(a[2] - targetHerb[2], a[3] - targetHerb[3]) -
            Math.hypot(b[2] - targetHerb[2], b[3] - targetHerb[3])
        )[0];
      if (nextHerb) {
        const dHerb = Math.hypot(nextHerb[2] - targetHerb[2], nextHerb[3] - targetHerb[3]);
        await new Promise((r) => socketA.emit('move_to', { x: nextHerb[2], y: nextHerb[3] }, r));
        await sleep(Math.max(400, Math.ceil((dHerb / 220) * 1000) + 150));
        const gatherDone2 = new Promise((r) => socketA.once('gather_complete', r));
        const g2 = await new Promise((r) =>
          socketA.emit('gather_herb', { herbId: nextHerb[0] }, r)
        );
        if (g2.ok) await gatherDone2;
      }
    }

    await sleep(320);
    const craftHk = await new Promise((r) =>
      socketA.emit('craft_pill', { recipeId: 'huyet_khi_dan' }, r)
    );
    assert.strictEqual(craftHk.ok, true, `Luyện Huyết Khí Đan thất bại: ${craftHk.error}`);
    await sleep(320);
    const useHk = await new Promise((r) =>
      socketA.emit('use_item', { itemId: 'huyet_khi_dan' }, r)
    );
    assert.strictEqual(useHk.ok, true, 'Dùng nhanh Huyết Khí Đan phải thành công');

    await sleep(320);
    const craftCb = await new Promise((r) =>
      socketA.emit('craft_pill', { recipeId: 'cuong_bao_dan' }, r)
    );
    assert.strictEqual(craftCb.ok, true, `Luyện Cuồng Bạo Đan thất bại: ${craftCb.error}`);
    await sleep(320);
    const useCb = await new Promise((r) =>
      socketA.emit('use_item', { itemId: 'cuong_bao_dan' }, r)
    );
    assert.strictEqual(useCb.ok, true, 'Dùng nhanh Cuồng Bạo Đan phải thành công');
    assert.ok(useCb.atkBuffDurationMs >= 12000, 'Cuồng Bạo Đan phải kích hoạt/cộng dồn buff tối thiểu 12s');

    // 8b. Kiểm tra Luyện Đan tối đa (craftAll: true) & Phục Dụng hàng loạt (quantity >= 1, nhịp 180ms không bị rate-limit)
    const regDan = await registerUser('DanSu');
    await runDb('UPDATE users SET linh_thach = 1000, canh_gioi = 1 WHERE id = ?', [regDan.player.id]);
    await runDb('INSERT INTO inventory (user_id, item_id, quantity) VALUES (?, ?, ?)', [
      regDan.player.id,
      'linh_thao',
      53,
    ]);
    const { socket: socketDan } = await connectSocket(regDan.token);
    sockets.push(socketDan);

    const craftAllRes = await new Promise((r) =>
      socketDan.emit('craft_pill', { recipeId: 'tu_khi_dan', craftAll: true }, r)
    );
    assert.strictEqual(craftAllRes.ok, true, `Luyện tối đa thất bại: ${craftAllRes.error}`);
    assert.strictEqual(craftAllRes.quantity, 26, '53 Thanh Linh Thảo + 1000 LT phải luyện được đúng 26 Tụ Khí Đan');
    assert.strictEqual(craftAllRes.message, 'Luyện thành công x26 Tụ Khí Đan!');
    assert.strictEqual(craftAllRes.linh_thach, 220, 'Phải trừ đúng 26*30 = 780 LT, còn lại 220 LT');
    assert.strictEqual(craftAllRes.inventory.linh_thao, 1, 'Phải còn dư đúng 1 Thanh Linh Thảo');
    assert.strictEqual(craftAllRes.inventory.tu_khi_dan, 26);

    const bulkUse1 = await new Promise((r) =>
      socketDan.emit('use_item', { itemId: 'tu_khi_dan', quantity: 5 }, r)
    );
    assert.strictEqual(bulkUse1.ok, true, `Phục dụng x5 thất bại: ${bulkUse1.error}`);
    assert.strictEqual(bulkUse1.usedQty, 5);
    assert.strictEqual(bulkUse1.player.inventory.tu_khi_dan, 21);

    // Gọi nhịp kế tiếp sau 180ms với quantity vượt quá tồn kho -> không bị rate-limit và kẹp đúng 21 viên còn lại
    await sleep(180);
    const bulkUse2 = await new Promise((r) =>
      socketDan.emit('use_item', { itemId: 'tu_khi_dan', quantity: 999 }, r)
    );
    assert.strictEqual(bulkUse2.ok, true, `Phục dụng nhịp 180ms thất bại: ${bulkUse2.error}`);
    assert.strictEqual(bulkUse2.usedQty, 21, 'Phải kẹp an toàn về đúng 21 viên đang có');
    assert.strictEqual(bulkUse2.player.inventory.tu_khi_dan || 0, 0);
    socketDan.disconnect();
    await sleep(200);

    // 9. PK Thời Gian Thực tại Huyết Sát Bí Cảnh & Hồi Sinh về Thanh Vân Môn sau 5 giây
    await new Promise((r) => socketA.emit('change_map', { map_id: 'huyet_sat_bi_canh' }, r));
    await new Promise((r) => socketNear.emit('change_map', { map_id: 'huyet_sat_bi_canh' }, r));
    await sleep(200);

    const diedPromise = new Promise((r) => socketNear.once('player_died', r));
    const respawnPromise = new Promise((r) => socketNear.once('player_respawned', r));

    const pkRes = await new Promise((r) =>
      socketA.emit(
        'cast_skill',
        { skillId: 1, targetType: 'player', targetId: regNear.player.id },
        r
      )
    );
    assert.strictEqual(pkRes.ok, true, `PK thất bại: ${pkRes.error}`);
    assert.strictEqual(pkRes.hits[0].killed, true, 'HanLap phải hạ gục NearPlayer trong PK');

    const diedEvent = await diedPromise;
    assert.strictEqual(diedEvent.killerName, 'HanLap');
    assert.strictEqual(diedEvent.respawnInMs, 5000);

    const respawned = await respawnPromise;
    assert.strictEqual(respawned.map_id, 'thanh_van_mon', 'Sau 5s phải hồi sinh về Thanh Vân Môn');
    assert.strictEqual(respawned.hp, respawned.max_hp, 'Hồi sinh phải đầy máu');

    // 10. Thiên Kiêu Bảng Online (top10 + ranksMap đầy đủ & cập nhật realtime leaderboard_update)
    const lbRes = await new Promise((r) => socketA.emit('get_leaderboard', r));
    assert.strictEqual(lbRes.totalOnline, 3, 'totalOnline phải đúng 3 người đang online');
    assert.strictEqual(lbRes.top10.length, 3, 'top10 phải có đúng 3 người đang online');
    assert.strictEqual(lbRes.players.length, 3, 'BXH Online phải hiển thị đúng 3 người đang online');
    assert.strictEqual(lbRes.top10[0].username, 'HanLap', 'HanLap cảnh giới cao nhất phải hạng 1');
    assert.strictEqual(lbRes.ranksMap[regA.player.id], 1, 'ranksMap phải trả hạng #1 cho HanLap');
    assert.ok(lbRes.ranksMap[regNear.player.id] >= 2 && lbRes.ranksMap[regNear.player.id] <= 3);
    assert.ok(lbRes.ranksMap[regFar.player.id] >= 2 && lbRes.ranksMap[regFar.player.id] <= 3);
    assert.strictEqual(lbRes.top10[0].map_id, 'huyet_sat_bi_canh');
    assert.strictEqual(lbRes.top10[0].map_name, 'Huyết Sát Bí Cảnh');
    assert.strictEqual(lbRes.top10[0].online, true);

    const lbHttp = await (await fetch(`${BASE_URL}/api/leaderboard`)).json();
    assert.strictEqual(lbHttp.top10.length, 3);
    assert.strictEqual(lbHttp.ranksMap[regA.player.id], 1);

    // 10b. Kiểm tra Tầng Boss Thế Giới (4000x4000, cấm PK, BXH sát thương, Tích Nộ 100 -> Pow Dragon Strike & Chia thưởng Boss)
    const regBossKiller = await registerUser('ThienTon');
    await runDb(
      'UPDATE users SET atk = 2500000, max_hp = 500000, hp = 500000, canh_gioi = 81 WHERE username = ?',
      ['ThienTon']
    );
    const { socket: socketBoss } = await connectSocket(regBossKiller.token);
    sockets.push(socketBoss);

    // Chuyển cả HanLap và ThienTon sang tang_boss_the_gioi
    const bossInitUpdateA = new Promise((r) => socketA.once('world_boss_update', r));
    const enterBossA = await new Promise((r) =>
      socketA.emit('change_map', { map_id: 'tang_boss_the_gioi' }, r)
    );
    assert.strictEqual(enterBossA.ok, true);
    assert.strictEqual(enterBossA.map.width, 3400);
    assert.strictEqual(enterBossA.map.height, 3400);
    assert.strictEqual(enterBossA.pos_x, 1700);
    assert.strictEqual(enterBossA.pos_y, 2050);
    const bossState0 = await bossInitUpdateA;
    assert.strictEqual(bossState0.boss.maxHp, WORLD_BOSS_MAX_HP);
    assert.strictEqual(bossState0.boss.name, '[BOSS] Thái Cổ Hỗn Độn Ma Long');
    assert.strictEqual(bossState0.boss.attackRange, WORLD_BOSS_ATTACK_RANGE, 'Boss phải có attackRange = 280px');

    // Tạo thêm người chơi thứ 3 (BossSafe) đứng NGOÀI vòng 280px để kiểm chứng miễn nhiễm + thưởng offline SQLite
    const regBossSafe = await registerUser('BossSafe');
    await runDb(
      'UPDATE users SET atk = 500, max_hp = 50000, hp = 50000, linh_thach = 100, canh_gioi = 15 WHERE username = ?',
      ['BossSafe']
    );
    const { socket: socketBossSafe } = await connectSocket(regBossSafe.token);
    sockets.push(socketBossSafe);

    await new Promise((r) => socketBoss.emit('change_map', { map_id: 'tang_boss_the_gioi' }, r));
    await new Promise((r) => socketBossSafe.emit('change_map', { map_id: 'tang_boss_the_gioi' }, r));
    await sleep(200);

    // Kiểm tra CẤM PK trong tầng Boss Thế Giới khi chưa bật pkMode
    const noPkInBoss = await new Promise((r) =>
      socketA.emit('cast_skill', { skillId: 1, targetType: 'player', targetId: regBossKiller.player.id }, r)
    );
    assert.strictEqual(noPkInBoss.ok, false, 'Tầng Boss Thế Giới phải cấm PK khi chưa bật chế độ Đồ Sát');

    // Di chuyển 3 người chơi từ điểm hồi sinh an toàn (1700, 2050) tiến vào tầm giao chiến quanh Boss trung tâm (1700, 1550)
    await new Promise((r) => socketA.emit('move_to', { x: 1700, y: 1730 }, r));
    await new Promise((r) => socketBoss.emit('move_to', { x: 1700, y: 1850 }, r));
    await new Promise((r) => socketBossSafe.emit('move_to', { x: 1700, y: 1860 }, r));
    await sleep(1500);

    const safeHitBoss = await new Promise((r) =>
      socketBossSafe.emit('cast_skill', { skillId: 1, targetType: 'monster', targetId: 'boss_world_1' }, r)
    );
    assert.strictEqual(safeHitBoss.ok, true, 'BossSafe đánh Boss 1 đòn để ghi nhận trên bossDamageMap');
    await new Promise((r) => socketBossSafe.emit('move_to', { x: 1700, y: 2500 }, r));

    // HanLap đánh Boss 1 chiêu để có tên trên bossDamageMap (hạng 2)
    await sleep(850);
    const hitBossA = await new Promise((r) =>
      socketA.emit('cast_skill', { skillId: 1, targetType: 'monster', targetId: 'boss_world_1' }, r)
    );
    assert.strictEqual(hitBossA.ok, true, `HanLap đánh Boss thất bại: ${hitBossA.error}`);
    assert.ok(hitBossA.hits.length === 1 && hitBossA.hits[0].damage > 0);

    // ThienTon đánh Boss bằng Q (kỹ năng 2) thành Top 1 sát thương, rồi lùi ra NGOÀI vòng 280px để kiểm chứng Top 1 đứng ngoài vòng KHÔNG bị sát thương nữa
    const hitBossQ = await new Promise((r) =>
      socketBoss.emit('cast_skill', { skillId: 2, targetType: 'monster', targetId: 'boss_world_1' }, r)
    );
    assert.strictEqual(hitBossQ.ok, true);
    assert.strictEqual(hitBossQ.pow_energy, POW_HIT_GAIN, 'Đánh trúng Boss phải cộng +6 Nộ');
    await new Promise((r) => socketBoss.emit('move_to', { x: 1700, y: 2400 }, r));

    // Chờ đủ để ThienTon & BossSafe ra ngoài vòng 280px (kể cả khi Boss chạy tới giới hạn leash y=1910) và Boss tung đòn vào HanLap
    await sleep(2200);
    const bossVfxEvt = await new Promise((r) => socketA.once('boss_attack_vfx', r));
    assert.strictEqual(bossVfxEvt.attackRange, 280);
    assert.strictEqual(
      bossVfxEvt.top1Id,
      regA.player.id,
      'Khi Top 1 chạy ra ngoài vòng 280px, Boss phải chuyển đòn chính sang người đứng trong vòng (HanLap)'
    );
    const top1OutHit = bossVfxEvt.hits.find((h) => h.targetId === regBossKiller.player.id);
    const inRangeHit = bossVfxEvt.hits.find((h) => h.targetId === regA.player.id);
    const safeHit = bossVfxEvt.hits.find((h) => h.targetId === regBossSafe.player.id);
    assert.strictEqual(
      top1OutHit,
      undefined,
      'Top 1 sát thương đứng NGOÀI vòng 280px tuyệt đối không được nhận sát thương nữa'
    );
    assert.ok(
      inRangeHit && inRangeHit.role === 'top1' && inRangeHit.multiplier === 1,
      'Người đứng trong vòng 280px phải chịu đòn chính của Boss'
    );
    assert.ok(
      inRangeHit.damage >= 8000 && inRangeHit.damage <= 12500,
      `Sát thương Boss Thế Giới phải đạt tầm ~10,000 dame (thực tế: ${inRangeHit.damage})`
    );
    assert.strictEqual(safeHit, undefined, 'Người đứng ngoài vòng 280px phải miễn nhiễm hoàn toàn');

    // Cho HanLap lùi ra ngoài vòng 280px (y=1890, vẫn trong tầm Ngự Kiếm 360px) để tích Nộ an toàn không bị Boss giết
    await new Promise((r) => socketA.emit('move_to', { x: 1700, y: 1890 }, r));

    // Cho BossSafe thoát game TRƯỚC KHI Boss chết để kiểm chứng cộng thưởng offline thẳng vào SQLite
    socketBossSafe.disconnect();
    await sleep(250);

    // Đợi bản đồng bộ world_boss_update xác nhận Top sát thương có đủ cả 3 người trong bossDamageMap
    const bossUpdateTick = await new Promise((r) => socketA.once('world_boss_update', r));
    assert.ok(bossUpdateTick.boss.hp < WORLD_BOSS_MAX_HP, 'Máu Boss phải giảm sau khi bị tấn công');
    assert.strictEqual(bossUpdateTick.topDamagers.length, 3, 'Top sát thương phải có đúng 3 người đã góp sát thương');
    assert.strictEqual(bossUpdateTick.topDamagers[0].username, 'ThienTon', 'ThienTon phải hạng 1 sát thương');
    assert.strictEqual(bossUpdateTick.topDamagers[1].username, 'HanLap', 'HanLap phải hạng 2 sát thương');

    // Kéo ThienTon quay lại tầm đánh Boss để chuẩn bị dứt điểm sau khi HanLap test Pow
    await new Promise((r) => socketBoss.emit('move_to', { x: 1700, y: 1820 }, r));

    // Kiểm tra tích đủ 100 điểm Nộ (HanLap chuyển tạm về Vạn Thú Sơn dùng kỹ năng 1 + 2 hoặc đánh tiếp cho đủ 100)
    // Dùng ThienTon? ThienTon có ATK=2.5M sẽ giết Boss trong 3 hit thường; ta cho HanLap (ATK=6500) tích đủ 100 Nộ trên Boss (cần tối đa ~14 hit) hoặc dùng 1 vòng đánh nhanh:
    // Để test nhanh gọn: cho HanLap đã có >=24 Nộ từ Vạn Thú Sơn + 6 từ Boss (=30), đánh thêm cho đủ 100 Nộ
    let curPowA = hitBossA.pow_energy;
    while (curPowA < POW_MAX_ENERGY) {
      await sleep(820);
      const rHit = await new Promise((r) =>
        socketA.emit('cast_skill', { skillId: 1, targetType: 'monster', targetId: 'boss_world_1' }, r)
      );
      if (rHit.ok) curPowA = rHit.pow_energy;
    }
    assert.strictEqual(curPowA, POW_MAX_ENERGY, 'Phải tích đủ 100 điểm Nộ');

    // Kích hoạt tuyệt kỹ Pow [R] -> kiểm tra reset pow_energy=0 & phát sóng pow_dragon_strike tới lưới 3x3 (socketBoss cũng nhận!)
    const dragonStrikePeerPromise = new Promise((r) => socketBoss.once('pow_dragon_strike', r));
    const powRes = await new Promise((r) =>
      socketA.emit('use_pow', { targetId: 'boss_world_1' }, r)
    );
    assert.strictEqual(powRes.ok, true, `Thi triển Pow thất bại: ${powRes.error}`);
    assert.strictEqual(powRes.pow_energy, 0, 'Sau khi dùng Pow, pow_energy phải reset về 0');
    assert.strictEqual(powRes.radius, POW_RADIUS);
    assert.strictEqual(powRes.hits.length, 1);
    assert.strictEqual(powRes.hits[0].armorPiercing, true);
    assert.ok(powRes.hits[0].damage >= 6500 * 4.5, 'Pow phải gây sát thương ~500% ATK xuyên giáp');

    const dragonStrikeEvt = await dragonStrikePeerPromise;
    assert.strictEqual(dragonStrikeEvt.attackerId, regA.player.id);
    assert.strictEqual(dragonStrikeEvt.radius, 350);
    assert.strictEqual(dragonStrikeEvt.hits.length, 1);

    // 10b. Kiểm tra Bật/Tắt PK tại Boss Thế Giới: đồ sát xóa sạch BXH & tước toàn bộ thưởng lượt Boss hiện tại
    const nearWbInitPromise = new Promise((r) => socketNear.once('world_boss_update', r));
    await new Promise((r) => socketNear.emit('change_map', { map_id: 'tang_boss_the_gioi' }, r));
    const nearWbInit = await nearWbInitPromise;
    // Đứng cách Boss đúng 325px (> 280px vòng sát thương Boss & < 360px tầm Ngự Kiếm) để không bị Boss đánh chết nhầm
    const safeNearY = Math.round((nearWbInit.boss?.y || 1680) + 325);
    await new Promise((r) => socketNear.emit('move_to', { x: 1700, y: safeNearY }, r));
    await new Promise((r) => socketBoss.emit('move_to', { x: 1700, y: safeNearY - 120 }, r));
    await sleep(1100);
    const nearHitBoss = await new Promise((r) =>
      socketNear.emit('cast_skill', { skillId: 1, targetType: 'monster', targetId: 'boss_world_1' }, r)
    );
    assert.strictEqual(nearHitBoss.ok, true, `NearPlayer phải đánh trúng Boss Thế Giới để lên BXH: ${nearHitBoss.error}`);

    // Khi cả 2 đều TẮT PK, không được tấn công người chơi khác trên map Boss Thế Giới
    const blockedBossPk = await new Promise((r) =>
      socketBoss.emit('cast_skill', { skillId: 1, targetType: 'player', targetId: regNear.player.id }, r)
    );
    assert.strictEqual(blockedBossPk.ok, false, 'Khi chưa bật PK không được tấn công người chơi ở Boss Thế Giới');

    // ThienTon bật PK (Đồ Sát) -> kiểm tra đồng bộ pkMode=1 và đồ sát NearPlayer
    const pkOnRes = await new Promise((r) => socketBoss.emit('toggle_pk', { enabled: true }, r));
    assert.strictEqual(pkOnRes.ok, true);
    assert.strictEqual(pkOnRes.pk_mode, true);

    const nearDiedBossPromise = new Promise((r) => socketNear.once('player_died', r));
    const nearRespawnBossPromise = new Promise((r) => socketNear.once('player_respawned', r));
    const bossPkAlertPromise = new Promise((r) => socketA.once('boss_pk_alert', r));
    const bossPkChatPromise = new Promise((resolve) => {
      function onPkChat(msg) {
        if (msg.isBossPkKill && String(msg.message || '').includes('NearPlayer')) {
          socketA.off('world_chat', onPkChat);
          resolve(msg);
        }
      }
      socketA.on('world_chat', onPkChat);
    });
    const wbAfterPkPromise = new Promise((resolve) => {
      function onWb(pkt) {
        if (pkt?.topDamagers && !pkt.topDamagers.some((e) => e.id === regNear.player.id)) {
          socketA.off('world_boss_update', onWb);
          resolve(pkt);
        }
      }
      socketA.on('world_boss_update', onWb);
    });

    await sleep(220);
    const killNearBossRes = await new Promise((r) =>
      socketBoss.emit('cast_skill', { skillId: 1, targetType: 'player', targetId: regNear.player.id }, r)
    );
    assert.strictEqual(killNearBossRes.ok, true, `Đồ sát trên Boss TG thất bại: ${killNearBossRes.error}`);
    assert.strictEqual(killNearBossRes.hits[0]?.killed, true);

    const [nearDiedBossEvt, bossPkAlertEvt, bossPkChatEvt, wbAfterPk] = await Promise.all([
      nearDiedBossPromise,
      bossPkAlertPromise,
      bossPkChatPromise,
      wbAfterPkPromise,
    ]);
    const expectedPkMsg =
      '⚔️ ThienTon đã đồ sát NearPlayer tại Boss Thế Giới! NearPlayer bị xóa khỏi BXH và mất toàn bộ phần thưởng!';
    assert.strictEqual(nearDiedBossEvt.disqualifiedFromBoss, true);
    assert.strictEqual(bossPkAlertEvt.message, expectedPkMsg);
    assert.strictEqual(bossPkChatEvt.message, expectedPkMsg);
    assert.ok(
      !wbAfterPk.topDamagers.some((e) => e.id === regNear.player.id),
      'Nạn nhân bị đồ sát phải bị xóa ngay khỏi BXH Boss Thế Giới'
    );

    // Tắt PK lại trước khi dứt điểm Boss; NearPlayer (bị tước thưởng) không được có mặt trong killedRewardsEvt
    await sleep(320);
    const pkOffRes = await new Promise((r) => socketBoss.emit('toggle_pk', { enabled: false }, r));
    assert.strictEqual(pkOffRes.ok, true);
    assert.strictEqual(pkOffRes.pk_mode, false);

    // ThienTon (ATK=2.5M) dứt điểm Boss Thế Giới -> kiểm tra Last-Hit rơi Thần Phẩm, Banner/Chat đỏ rực toàn server & người khác không nhận Thần Phẩm
    const rewardAPromise = new Promise((r) => socketA.once('world_boss_reward', r));
    const rewardBossPromise = new Promise((r) => socketBoss.once('world_boss_reward', r));
    const defeatedPromise = new Promise((r) => socketA.once('world_boss_defeated', r));
    const killedRewardsPromise = new Promise((r) => socketA.once('boss_killed_rewards', r));
    const divineBannerPromise = new Promise((r) => socketA.once('divine_boss_announcement', r));
    const systemChatPromise = new Promise((resolve) => {
      function onChat(msg) {
        if (msg.isSystem && msg.isDivineAnnouncement && String(msg.message || '').includes('ThienTon')) {
          socketA.off('world_chat', onChat);
          resolve(msg);
        }
      }
      socketA.on('world_chat', onChat);
    });

    let bossKilled = false;
    for (let k = 0; k < 6 && !bossKilled; k++) {
      await sleep(820);
      const rFin = await new Promise((r) =>
        socketBoss.emit('cast_skill', { skillId: 1, targetType: 'monster', targetId: 'boss_world_1' }, r)
      );
      if (rFin.ok && rFin.hits[0]?.killed) bossKilled = true;
    }
    assert.strictEqual(bossKilled, true, 'ThienTon phải tiêu diệt được Siêu Boss Thế Giới');

    const [rewardA, rewardBoss, defeatedEvt, killedRewardsEvt, divineBannerEvt, sysChat] = await Promise.all([
      rewardAPromise,
      rewardBossPromise,
      defeatedPromise,
      killedRewardsPromise,
      divineBannerPromise,
      systemChatPromise,
    ]);
    assert.strictEqual(defeatedEvt.respawnInMs, WORLD_BOSS_RESPAWN_MS, 'Boss phải đặt hồi sinh sau 60 giây');
    assert.strictEqual(rewardBoss.linh_thach_gain, 50000, 'Top 1 (chưa trùng đồ) phải nhận đúng 50,000 Linh Thạch');
    assert.strictEqual(rewardA.linh_thach_gain, calcBossRewardLinhThach(2), 'Top 2 phải nhận đúng công thức giảm dần');
    assert.strictEqual(rewardA.equipReward, null, 'Người tham gia KHÔNG tung đòn kết liễu tuyệt đối không được nhận Thần Phẩm');
    assert.ok(
      rewardBoss.equipReward && DIVINE_BOSS_EQUIP_IDS.includes(rewardBoss.equipReward.equipId),
      `Người kết liễu Boss Thế Giới phải chắc chắn nhận 1 trong 3 Thần Phẩm (thực tế: ${rewardBoss.equipReward?.equipId})`
    );
    assert.strictEqual(rewardBoss.equipReward.rarity, 'than');
    assert.ok(
      rewardBoss.owned_equips.includes(rewardBoss.equipReward.equipId),
      'Thần Phẩm trúng thưởng phải được thêm vào owned_equips của người kết liễu'
    );
    const expectedDivineMsg = `⚡ CHÚC MỪNG ThienTon đã tung đòn KẾT LIỄU Boss Thế Giới, nhận được Thần Vật độc quyền: ${rewardBoss.equipReward.equipName}! ⚡`;
    assert.strictEqual(sysChat.message, expectedDivineMsg);
    assert.strictEqual(divineBannerEvt.message, expectedDivineMsg);

    // Xác minh người kết liễu mặc được NGAY món Thần Phẩm vừa rớt từ Boss
    const wearBossDrop = await new Promise((r) =>
      socketBoss.emit('wear_equip', { equipId: rewardBoss.equipReward.equipId }, r)
    );
    assert.strictEqual(
      wearBossDrop.ok,
      true,
      `Phải mặc được ngay Thần Phẩm rớt từ Boss (${rewardBoss.equipReward.equipId}): ${wearBossDrop.error}`
    );
    assert.strictEqual(killedRewardsEvt.rewards.length, 3, 'boss_killed_rewards phải ghi nhận đủ cả 3 người tham chiến hợp lệ (loại NearPlayer bị đồ sát)');
    assert.ok(
      !killedRewardsEvt.rewards.some((r) => r.id === regNear.player.id),
      'Người bị đồ sát tại Boss Thế Giới tuyệt đối không được nhận thưởng'
    );
    assert.ok((rewardA.inventory.tien_nguyen_dan || 0) >= 1, 'Người tham chiến phải nhận Tiên Nguyên Đan');
    assert.ok((rewardBoss.inventory.truc_co_dan || 0) >= 1, 'Người tham chiến phải nhận Trúc Cơ Đan');

    // Xác minh BossSafe (đã thoát game trước khi Boss chết) vẫn được cộng thẳng Linh Thạch hạng 3 vào SQLite!
    await sleep(350);
    const offlineSafeRow = await queryDbRow('SELECT linh_thach FROM users WHERE id = ?', [
      regBossSafe.player.id,
    ]);
    assert.strictEqual(
      offlineSafeRow.linh_thach,
      100 + calcBossRewardLinhThach(3),
      'Người chơi đã thoát game sau khi đánh Boss vẫn phải được cộng thưởng Linh Thạch vào SQLite'
    );

    // Đảm bảo NearPlayer đã hồi sinh về Thanh Vân Môn trước các bài test kế tiếp
    await nearRespawnBossPromise;

    // Phục dụng thử Tiên Nguyên Đan (+5000 Tu Vi)
    const useTnd = await new Promise((r) =>
      socketA.emit('use_item', { itemId: 'tien_nguyen_dan' }, r)
    );
    assert.strictEqual(useTnd.ok, true, 'Phải phục dụng được Tiên Nguyên Đan rớt từ Boss');

    // Rút ThienTon để kiểm tra số lượng BXH ở bước 11 giữ gọn
    socketBoss.disconnect();
    await sleep(250);

    // 10c. Kiểm tra Cửa Hàng & Trang Bị (POST /api/shop/buy, socket buy_equip/wear_equip, cộng dồn chỉ số & đồng bộ AOI 10 phần tử)
    const shopList = await (await fetch(`${BASE_URL}/api/shop/equipments`)).json();
    assert.strictEqual(shopList.equipments.length, 10, 'API /api/shop/equipments phải trả đủ 10 món');

    const regShop = await registerUser('KiemKhach');
    // Kiểm tra chặn mua & chặn mặc khi chưa đủ cảnh giới (Cấp 10 vs robe_3 Cấp 20 & sword_4 Cấp 30)
    await runDb(
      'UPDATE users SET linh_thach = 1500000, canh_gioi = 10, owned_equips = ?, pos_x = 4050, pos_y = 4050 WHERE username = ?',
      [JSON.stringify(['sword_4']), 'KiemKhach']
    );
    const { socket: socketShopLow } = await connectSocket(regShop.token);
    sockets.push(socketShopLow);

    const lowLevelBuy = await fetch(`${BASE_URL}/api/shop/buy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regShop.token}`,
      },
      body: JSON.stringify({ equipId: 'robe_3' }),
    });
    assert.strictEqual(lowLevelBuy.status, 403, 'Chưa đủ cảnh giới phải bị chặn mua (403)');
    const lowLevelBuyJson = await lowLevelBuy.json();
    assert.strictEqual(
      lowLevelBuyJson.error,
      'Chưa đủ cảnh giới! Cần đạt Cấp 20 để sử dụng trang bị này.'
    );

    const lowLevelWear = await new Promise((r) =>
      socketShopLow.emit('wear_equip', { equipId: 'sword_4' }, r)
    );
    assert.strictEqual(lowLevelWear.ok, false, 'Chưa đủ cảnh giới phải bị chặn mặc trang bị');
    assert.strictEqual(
      lowLevelWear.error,
      'Chưa đủ cảnh giới! Cần đạt Cấp 30 để sử dụng trang bị này.'
    );
    socketShopLow.disconnect();
    await sleep(250);

    // Nâng KiemKhach lên Cấp 30 (Nguyên Anh) với 1,500,000 LT để kiểm tra mua/mặc chuẩn
    await runDb(
      'UPDATE users SET linh_thach = 1500000, canh_gioi = 30, owned_equips = ?, pos_x = 4050, pos_y = 4050 WHERE username = ?',
      ['[]', 'KiemKhach']
    );
    const { socket: socketShop, initData: shopInit } = await connectSocket(regShop.token);
    sockets.push(socketShop);
    assert.strictEqual(shopInit.player.equipped_robe, null);
    assert.strictEqual(shopInit.player.equipped_sword, null);
    assert.deepStrictEqual(shopInit.player.owned_equips, []);

    // Chưa đủ Cấp 40 phải chặn mua robe_5 (ưu tiên kiểm tra cảnh giới trước Linh Thạch)
    const lockTier5Buy = await fetch(`${BASE_URL}/api/shop/buy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regShop.token}`,
      },
      body: JSON.stringify({ equipId: 'robe_5' }),
    });
    assert.strictEqual(lockTier5Buy.status, 403, 'Chưa đủ Cấp 40 phải bị chặn mua bậc 5');
    const lockTier5Json = await lockTier5Buy.json();
    assert.strictEqual(
      lockTier5Json.error,
      'Chưa đủ cảnh giới! Cần đạt Cấp 40 để sử dụng trang bị này.'
    );

    // Mua robe_3 (200,000 LT, Cấp 20) qua HTTP POST /api/shop/buy
    const httpBuyRes = await fetch(`${BASE_URL}/api/shop/buy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regShop.token}`,
      },
      body: JSON.stringify({ equipId: 'robe_3' }),
    });
    assert.strictEqual(httpBuyRes.status, 200);
    const httpBuyJson = await httpBuyRes.json();
    assert.strictEqual(httpBuyJson.ok, true);
    assert.strictEqual(httpBuyJson.player.linh_thach, 1300000);
    assert.ok(httpBuyJson.player.owned_equips.includes('robe_3'));

    // Mua sword_4 (1,000,000 LT, Cấp 30) qua Socket buy_equip
    const sockBuyRes = await new Promise((r) =>
      socketShop.emit('buy_equip', { equipId: 'sword_4' }, r)
    );
    assert.strictEqual(sockBuyRes.ok, true, `Socket buy_equip thất bại: ${sockBuyRes.error}`);
    assert.strictEqual(sockBuyRes.player.linh_thach, 300000);
    assert.ok(sockBuyRes.player.owned_equips.includes('sword_4'));

    // Từ chối mua khi đủ cảnh giới nhưng không đủ Linh Thạch (robe_4 giá 1,000,000 > 300,000)
    const poorBuy = await fetch(`${BASE_URL}/api/shop/buy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regShop.token}`,
      },
      body: JSON.stringify({ equipId: 'robe_4' }),
    });
    assert.strictEqual(poorBuy.status, 400, 'Không đủ Linh Thạch phải từ chối mua trang bị');

    // Từ chối mặc món chưa sở hữu
    const invalidWear = await new Promise((r) =>
      socketShop.emit('wear_equip', { equipId: 'sword_5' }, r)
    );
    assert.strictEqual(invalidWear.ok, false, 'Không được mặc trang bị chưa mua');

    // Mặc robe_3 & sword_4 -> kiểm tra tính lại tổng chỉ số (Cảnh Giới + Trang Bị) và đồng bộ AOI 10 phần tử tới socketNear
    await sleep(280);
    const wearRobeRes = await new Promise((r) =>
      socketShop.emit('wear_equip', { equipId: 'robe_3' }, r)
    );
    assert.strictEqual(wearRobeRes.ok, true, `Mặc robe_3 thất bại: ${wearRobeRes.error}`);

    // NearPlayer đang đứng ở Thanh Vân Môn (4000,4000 sau khi hồi sinh) -> lắng nghe aoi_sync khi KiemKhach đổi kiếm
    const aoiEquipSyncPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Không nhận được aoi_sync ngoại trang mới')), 3000);
      function onSync(batch) {
        for (const t of batch) {
          if (t[0] === regShop.player.id && t[8] === 'robe_3' && t[9] === 'sword_4') {
            clearTimeout(timer);
            socketNear.off('aoi_sync', onSync);
            resolve(t);
            return;
          }
        }
      }
      socketNear.on('aoi_sync', onSync);
    });

    await sleep(280);
    const wearSwordRes = await new Promise((r) =>
      socketShop.emit('wear_equip', { equipId: 'sword_4' }, r)
    );
    assert.strictEqual(wearSwordRes.ok, true, `Mặc sword_4 thất bại: ${wearSwordRes.error}`);

    const expectedBase = getRealmTotalStats(30);
    const expectedBonus = getEquipmentBonuses('robe_3', 'sword_4');
    assert.strictEqual(expectedBonus.atk, 2800);
    assert.strictEqual(expectedBonus.crit_rate, 0.15);
    assert.strictEqual(
      wearSwordRes.player.max_hp,
      expectedBase.max_hp + expectedBonus.max_hp,
      'max_hp phải bằng Cảnh Giới + Trang Bị'
    );
    assert.strictEqual(
      wearSwordRes.player.def,
      expectedBase.def + expectedBonus.def,
      'def phải bằng Cảnh Giới + Trang Bị'
    );
    assert.strictEqual(
      wearSwordRes.player.atk,
      expectedBase.atk + expectedBonus.atk,
      'atk phải bằng Cảnh Giới + Trang Bị'
    );
    assert.strictEqual(wearSwordRes.player.crit_rate, EQUIPMENTS.sword_4.crit_rate);
    assert.strictEqual(wearSwordRes.player.crit_damage, EQUIPMENTS.sword_4.crit_damage);

    const aoiEquipTuple = await aoiEquipSyncPromise;
    assert.strictEqual(aoiEquipTuple.length, 12);
    assert.strictEqual(aoiEquipTuple[8], 'robe_3');
    assert.strictEqual(aoiEquipTuple[9], 'sword_4');
    assert.strictEqual(aoiEquipTuple[10], null);
    assert.strictEqual(aoiEquipTuple[11], 0);

    // Chặn mua Thần Phẩm độc quyền trong Tiên Bảo Các (403)
    const buyDivineBlocked = await fetch(`${BASE_URL}/api/shop/buy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regShop.token}`,
      },
      body: JSON.stringify({ equipId: 'than_kiem_6' }),
    });
    assert.strictEqual(buyDivineBlocked.status, 403, 'Không được phép mua Thần Phẩm độc quyền Boss Thế Giới');

    // Kiểm tra lưu bền vững 4 cột trang bị (gồm equipped_pet) xuống SQLite
    const savedShopRow = await queryDbRow(
      'SELECT equipped_robe, equipped_sword, equipped_pet, owned_equips, linh_thach FROM users WHERE id = ?',
      [regShop.player.id]
    );
    assert.strictEqual(savedShopRow.equipped_robe, 'robe_3');
    assert.strictEqual(savedShopRow.equipped_sword, 'sword_4');
    assert.strictEqual(savedShopRow.equipped_pet, null);
    assert.deepStrictEqual(JSON.parse(savedShopRow.owned_equips), ['robe_3', 'sword_4']);
    assert.strictEqual(savedShopRow.linh_thach, 300000);

    socketShop.disconnect();
    await sleep(250);

    // 10c-2. Kiểm tra đầy đủ chỉ số & nội tại của cả 3 Thần Phẩm (than_kiem_6, dao_bao_6, pet_than_long)
    const regDivine = await registerUser('ThanLongDe');
    await runDb(
      'UPDATE users SET canh_gioi = 10, cong_phap_lv = 1, owned_equips = ? WHERE id = ?',
      [JSON.stringify(['than_kiem_6', 'dao_bao_6', 'pet_than_long']), regDivine.player.id]
    );
    const { socket: socketDiv } = await connectSocket(regDivine.token);
    sockets.push(socketDiv);
    await sleep(260);
    const wRobe6 = await new Promise((r) => socketDiv.emit('wear_equip', { equipId: 'dao_bao_6' }, r));
    assert.strictEqual(wRobe6.ok, true);
    await sleep(260);
    const wSword6 = await new Promise((r) => socketDiv.emit('wear_equip', { equipId: 'than_kiem_6' }, r));
    assert.strictEqual(wSword6.ok, true);
    await sleep(260);
    const wPet6 = await new Promise((r) => socketDiv.emit('wear_equip', { equipId: 'pet_than_long' }, r));
    assert.strictEqual(wPet6.ok, true);

    const divBase = getRealmTotalStats(10);
    assert.strictEqual(wPet6.player.max_hp, divBase.max_hp + 110000, 'Hồng Mông Bất Diệt Bào phải cộng +110,000 HP');
    assert.strictEqual(
      wPet6.player.atk,
      Math.round((divBase.atk + 28000) * 1.15),
      'Thái Sơ Trảm Thần Kiếm (+28,000 ATK) + Thái Cổ Thần Long (+15% tổng ATK) phải khớp chính xác'
    );
    assert.strictEqual(
      wPet6.player.def,
      Math.round((divBase.def + 6500) * 1.15),
      'Hồng Mông Bất Diệt Bào (+6,500 DEF) + Thái Cổ Thần Long (+15% tổng DEF) phải khớp chính xác'
    );
    assert.strictEqual(wPet6.player.crit_rate, 0.35, 'Thái Sơ Trảm Thần Kiếm phải cộng +35% Chí Mạng');
    assert.strictEqual(wPet6.player.boss_damage_bonus, 0.15, 'Nội tại +15% sát thương lên Boss Thế Giới');
    assert.strictEqual(wPet6.player.hp_regen_pct, 0.02, 'Nội tại hồi +2% HP tối đa/s');
    assert.strictEqual(wPet6.player.pet_pickup_radius, 220, 'Thái Cổ Thần Long phải mở bán kính tự nhặt 220px');
    assert.strictEqual(
      wPet6.player.tu_vi_per_sec,
      Math.round(getTuViPerSec(1) * 1.2),
      'Thái Cổ Thần Long phải cộng +20% Tu Vi/s'
    );
    assert.strictEqual(wPet6.player.equipped_pet, 'pet_than_long');
    const savedDivRow = await queryDbRow(
      'SELECT equipped_robe, equipped_sword, equipped_pet FROM users WHERE id = ?',
      [regDivine.player.id]
    );
    assert.strictEqual(savedDivRow.equipped_robe, 'dao_bao_6');
    assert.strictEqual(savedDivRow.equipped_sword, 'than_kiem_6');
    assert.strictEqual(savedDivRow.equipped_pet, 'pet_than_long');
    socketDiv.disconnect();
    await sleep(200);

    // 10d. Kiểm tra chuẩn hóa Công Pháp Max 100, giới hạn Tu Vi dữ liệu cũ & Đột Phá Vô Hạn Hóa Thần +1, +2
    const regInf = await registerUser('HoaThanCap81');
    await runDb(
      'UPDATE users SET canh_gioi = 81, tu_vi = 9999999, cong_phap_lv = 120, linh_thach = 5000000 WHERE username = ?',
      ['HoaThanCap81']
    );
    const { socket: socketInf, initData: infInit } = await connectSocket(regInf.token);
    sockets.push(socketInf);
    assert.strictEqual(infInit.player.cong_phap_lv, 100, 'Công Pháp > 100 từ DB cũ phải tự chuẩn hóa về 100');
    assert.strictEqual(infInit.player.tu_vi_per_sec, 670, 'Công Pháp Tầng 100 phải cộng 670 Tu Vi/s');
    assert.strictEqual(infInit.player.cong_phap_upgrade_cost, null, 'Công Pháp 100 không còn chi phí nâng cấp');
    assert.strictEqual(
      infInit.player.tu_vi,
      getRequiredTuVi(81),
      'Khi đăng nhập với Tu Vi vượt trần cũ phải tự kẹp về đúng getRequiredTuVi(81)'
    );

    const cpOverMax = await new Promise((r) => socketInf.emit('upgrade_cong_phap', r));
    assert.strictEqual(cpOverMax.ok, false, 'Công Pháp đạt 100/100 phải từ chối nâng cấp tiếp');

    // Kiểm tra nâng Công Pháp từ 99 -> 100 và dùng Tụ Khí Đan ở Cấp 82 (Hóa Thần +1)
    const regCp99 = await registerUser('HoaThanCap82');
    await runDb(
      'UPDATE users SET canh_gioi = 82, tu_vi = 5000000, cong_phap_lv = 99, linh_thach = 5000000 WHERE username = ?',
      ['HoaThanCap82']
    );
    await runDb(
      'INSERT INTO inventory (user_id, item_id, quantity) VALUES (?, ?, ?)',
      [regCp99.player.id, 'tu_khi_dan', 1]
    );
    const { socket: socketCp99, initData: cp99Init } = await connectSocket(regCp99.token);
    sockets.push(socketCp99);
    assert.strictEqual(cp99Init.player.realm_name, 'Hóa Thần +1', 'Cấp 82 phải hiển thị Hóa Thần +1');
    assert.strictEqual(cp99Init.player.required_tu_vi, 1204840, 'Cấp 82 phải yêu cầu 1,204,840 Tu Vi');
    assert.strictEqual(cp99Init.player.tu_vi, 1204840, 'Tu Vi Cấp 82 phải được kẹp ở 1,204,840 khi đăng nhập');

    const up99 = await new Promise((r) => socketCp99.emit('upgrade_cong_phap', r));
    assert.strictEqual(up99.ok, true, `Nâng Công Pháp 99->100 thất bại: ${up99.error}`);
    assert.strictEqual(up99.cong_phap_lv, 100);
    assert.strictEqual(up99.tu_vi_per_sec, 670);
    assert.strictEqual(up99.next_cost, null);
    assert.strictEqual(up99.cost, getCongPhapUpgradeCost(99));

    const useTk82 = await new Promise((r) => socketCp99.emit('use_item', { itemId: 'tu_khi_dan' }, r));
    assert.strictEqual(useTk82.ok, true);
    assert.ok(
      useTk82.player.tu_vi >= 1204840 + getTuKhiDanGain(82),
      'Tụ Khí Đan ở Cấp 82 phải cộng đúng 120,484 Tu Vi'
    );

    // Gọi đột phá thử ở Cấp 81 -> xác minh kẹp Tu Vi không nhảy vọt & chỉ số chuẩn nếu thành công
    const dp81 = await new Promise((r) => socketInf.emit('dot_pha', r));
    assert.strictEqual(dp81.ok, true, 'Đột phá từ Cấp 81 (Độ Kiếp Tầng 9) phải được mở khóa vô hạn');
    if (dp81.success) {
      assert.strictEqual(dp81.player.canh_gioi, 82);
      assert.strictEqual(dp81.player.realm_name, 'Hóa Thần +1');
      assert.strictEqual(dp81.player.tu_vi, 0, 'Đột phá sau khi kẹp Tu Vi không được nhảy vọt dư Tu Vi');
      assert.strictEqual(dp81.player.max_hp, getRealmTotalStats(82).max_hp);
      assert.strictEqual(dp81.player.atk, getRealmTotalStats(82).atk);
      assert.strictEqual(dp81.player.def, getRealmTotalStats(82).def);
    } else {
      assert.strictEqual(dp81.lost_tu_vi, Math.floor(getRequiredTuVi(81) * 0.2));
    }

    socketInf.disconnect();
    socketCp99.disconnect();
    await sleep(250);

    // 11. Lưu túi đồ vào SQLite bảng inventory khi ngắt kết nối
    // Hạ thêm 1 quái ở Huyết Sát Bí Cảnh để chắc chắn có Huyết Linh Chi trong inventory
    await sleep(850);
    const huyetSnap = await new Promise((r) => {
      socketA.once('aoi_snapshot', r);
      socketA.emit('change_map', { map_id: 'huyet_sat_bi_canh' });
    });
    const hsCoreBoss = huyetSnap.monsters.find((m) => m[0] === 'boss_hs_4');
    assert.ok(hsCoreBoss, 'Huyết Sát Bí Cảnh vùng lõi phải giữ nguyên Boss thường Cửu Thiên Ma Long Đế (boss_hs_4)');
    assert.strictEqual(hsCoreBoss[7], 260, 'boss_hs_4 phải giữ nguyên attackRange = 260px');

    const hsMonster = huyetSnap.monsters.find(
      (m) => !String(m[0]).startsWith('boss_') && Math.hypot(m[2] - MAP_CENTER, m[3] - MAP_CENTER) <= 355
    );
    if (hsMonster) {
      const hsLoot = new Promise((r) => socketA.once('loot_drop', r));
      await new Promise((r) =>
        socketA.emit('cast_skill', { skillId: 1, targetType: 'monster', targetId: hsMonster[0] }, r)
      );
      await hsLoot;
    }

    socketA.disconnect();
    await sleep(350);
    const savedInv = await queryDbAll('SELECT * FROM inventory WHERE user_id = ?', [regA.player.id]);
    assert.ok(savedInv.length >= 1, 'Bảng inventory SQLite phải lưu vật phẩm của người chơi');

    // Kiểm tra sau khi HanLap thoát game, Thiên Kiêu Bảng Online lập tức chỉ còn 2 người đang online
    const lbAfterLeave = await (await fetch(`${BASE_URL}/api/leaderboard`)).json();
    assert.strictEqual(lbAfterLeave.players.length, 2, 'Thoát game phải lập tức rời khỏi Thiên Kiêu Bảng Online');
    assert.ok(
      !lbAfterLeave.players.some((p) => p.username === 'HanLap'),
      'Người chơi đã offline tuyệt đối không được xuất hiện trên BXH Online'
    );

    // 11b. Kiểm tra Bảng Quản Trị Admin (Tiên Đế Lệnh): 403 sai key, GET users, update-inventory, update-player & realtime admin_player_sync
    const badAdminRes = await fetch(`${BASE_URL}/api/admin/users`, {
      headers: { 'x-admin-key': 'sai_mat_khau' },
    });
    assert.strictEqual(badAdminRes.status, 403, 'Sai x-admin-key phải trả về 403');

    const adminKey = process.env.ADMIN_KEY || 'nnx_admin_2026';
    const adminUsersRes = await fetch(`${BASE_URL}/api/admin/users`, {
      headers: { 'x-admin-key': adminKey },
    });
    assert.strictEqual(adminUsersRes.status, 200);
    const adminUsersJson = await adminUsersRes.json();
    assert.strictEqual(adminUsersJson.ok, true);
    const farAdminRow = adminUsersJson.users.find((u) => u.id === regFar.player.id);
    assert.ok(farAdminRow && farAdminRow.online === true, 'FarPlayer đang online phải hiện trạng thái online=true');
    const hanLapAdminRow = adminUsersJson.users.find((u) => u.id === regA.player.id);
    assert.ok(hanLapAdminRow && hanLapAdminRow.online === false, 'HanLap đã thoát phải hiện trạng thái online=false');

    // Cấp vật phẩm tiêu hao (add x25 tu_khi_dan) & Thần Vật (pet_than_long) cho FarPlayer đang online -> kiểm tra admin_player_sync realtime
    const syncPillPromise = new Promise((r) => socketFar.once('admin_player_sync', r));
    const addPillRes = await fetch(`${BASE_URL}/api/admin/update-inventory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': adminKey },
      body: JSON.stringify({ userId: regFar.player.id, action: 'add', itemId: 'tu_khi_dan', quantity: 25 }),
    });
    assert.strictEqual(addPillRes.status, 200);
    const syncPillEvt = await syncPillPromise;
    assert.strictEqual(syncPillEvt.player.inventory.tu_khi_dan, 25);

    const syncPetPromise = new Promise((r) => socketFar.once('admin_player_sync', r));
    const addPetRes = await fetch(`${BASE_URL}/api/admin/update-inventory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': adminKey },
      body: JSON.stringify({ userId: regFar.player.id, action: 'add', itemId: 'pet_than_long', quantity: 1 }),
    });
    assert.strictEqual(addPetRes.status, 200);
    const syncPetEvt = await syncPetPromise;
    assert.ok(syncPetEvt.player.owned_equips.includes('pet_than_long'));

    // Đặt số lượng tu_khi_dan = 10 & xóa pet_than_long (đợi luôn sự kiện admin_player_sync tương ứng)
    const syncSetPromise = new Promise((r) => socketFar.once('admin_player_sync', r));
    const setPillRes = await (
      await fetch(`${BASE_URL}/api/admin/update-inventory`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-key': adminKey },
        body: JSON.stringify({ userId: regFar.player.id, action: 'set', itemId: 'tu_khi_dan', quantity: 10 }),
      })
    ).json();
    assert.strictEqual(setPillRes.ok, true);
    assert.strictEqual(setPillRes.user.inventory.tu_khi_dan, 10);
    assert.strictEqual((await syncSetPromise).player.inventory.tu_khi_dan, 10);

    const syncRemovePromise = new Promise((r) => socketFar.once('admin_player_sync', r));
    const removePetRes = await (
      await fetch(`${BASE_URL}/api/admin/update-inventory`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-key': adminKey },
        body: JSON.stringify({ userId: regFar.player.id, action: 'remove', itemId: 'pet_than_long' }),
      })
    ).json();
    assert.strictEqual(removePetRes.ok, true);
    assert.ok(!removePetRes.user.owned_equips.includes('pet_than_long'));
    assert.ok(!(await syncRemovePromise).player.owned_equips.includes('pet_than_long'));

    // Cập nhật nhanh level & linhThach -> kiểm tra đồng bộ realtime & SQLite
    const syncPlayerPromise = new Promise((r) => socketFar.once('admin_player_sync', r));
    const updPlayerRes = await fetch(`${BASE_URL}/api/admin/update-player`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': adminKey },
      body: JSON.stringify({ userId: regFar.player.id, level: 50, linhThach: 999999 }),
    });
    assert.strictEqual(updPlayerRes.status, 200);
    const syncPlayerEvt = await syncPlayerPromise;
    assert.strictEqual(syncPlayerEvt.player.canh_gioi, 50);
    assert.strictEqual(syncPlayerEvt.player.linh_thach, 999999);
    const savedFarAdminRow = await queryDbRow('SELECT canh_gioi, linh_thach FROM users WHERE id = ?', [
      regFar.player.id,
    ]);
    assert.strictEqual(savedFarAdminRow.canh_gioi, 50);
    assert.strictEqual(savedFarAdminRow.linh_thach, 999999);

    // 11c. Kiểm tra Tứ Linh Boss (boss_quy ở Góc Tây Bắc map Boss Thế Giới) tầm đánh x3 (840px), BXH độc lập & phân tầng sát thương
    // Tái sử dụng 4 tài khoản đã offline (regA, regDan, regShop, regDivine) để không vượt ngưỡng authRateLimiter 15 req/phút
    const regQ1 = regA;
    const regQ2 = regDan;
    const regQ3 = regShop;
    const regQOut = regDivine;
    await runDb(
      "UPDATE users SET canh_gioi = 81, hp = 500000, max_hp = 500000, atk = 50000, def = 500, map_id = 'tang_boss_the_gioi', pos_x = 580, pos_y = 780 WHERE id = ?",
      [regQ1.player.id]
    );
    await runDb(
      "UPDATE users SET canh_gioi = 81, hp = 500000, max_hp = 500000, atk = 15000, def = 500, map_id = 'tang_boss_the_gioi', pos_x = 580, pos_y = 830 WHERE id = ?",
      [regQ2.player.id]
    );
    await runDb(
      "UPDATE users SET canh_gioi = 81, hp = 500000, max_hp = 500000, atk = 5000, def = 500, map_id = 'tang_boss_the_gioi', pos_x = 580, pos_y = 880 WHERE id = ?",
      [regQ3.player.id]
    );
    await runDb(
      "UPDATE users SET canh_gioi = 81, hp = 500000, max_hp = 500000, atk = 5000, def = 500, map_id = 'tang_boss_the_gioi', pos_x = 580, pos_y = 1600 WHERE id = ?",
      [regQOut.player.id]
    );
    const { socket: sQ1 } = await connectSocket(regQ1.token);
    const { socket: sQ2 } = await connectSocket(regQ2.token);
    const { socket: sQ3 } = await connectSocket(regQ3.token);
    const { socket: sQOut } = await connectSocket(regQOut.token);
    sockets.push(sQ1, sQ2, sQ3, sQOut);

    // Top1 gây nhiều dame hơn Top2 lên boss_quy (tại Góc Tây Bắc 580, 580), còn Q3 chưa đánh (mới vào) và QOut đứng cách 1020px (> 840px)
    const rQ1 = await new Promise((r) =>
      sQ1.emit('cast_skill', { skillId: 1, targetType: 'monster', targetId: 'boss_quy' }, r)
    );
    assert.strictEqual(rQ1.ok, true, `sQ1 đánh boss_quy thất bại: ${rQ1.error}`);
    const rQ2 = await new Promise((r) =>
      sQ2.emit('cast_skill', { skillId: 1, targetType: 'monster', targetId: 'boss_quy' }, r)
    );
    assert.strictEqual(rQ2.ok, true, `sQ2 đánh boss_quy thất bại: ${rQ2.error}`);

    const quyVfxPromise = new Promise((resolve, reject) => {
      const tmr = setTimeout(() => reject(new Error('Timeout chờ boss_attack_vfx của boss_quy')), 8000);
      function onVfx(pkt) {
        if (pkt?.bossId === 'boss_quy') {
          clearTimeout(tmr);
          sQ1.off('boss_attack_vfx', onVfx);
          resolve(pkt);
        }
      }
      sQ1.on('boss_attack_vfx', onVfx);
    });
    const quyHudPromise = new Promise((resolve, reject) => {
      const tmr = setTimeout(() => reject(new Error('Timeout chờ world_boss_update của boss_quy')), 8000);
      function onHud(pkt) {
        if (pkt?.boss?.id === 'boss_quy' && pkt.topDamagers.length >= 2) {
          clearTimeout(tmr);
          sQ1.off('world_boss_update', onHud);
          resolve(pkt);
        }
      }
      sQ1.on('world_boss_update', onHud);
    });

    const [quyVfx, quyHud] = await Promise.all([quyVfxPromise, quyHudPromise]);
    assert.strictEqual(quyVfx.attackRange, FOUR_BEASTS_ATTACK_RANGE, 'Tầm đánh boss_quy phải đúng 840px (x3)');
    assert.strictEqual(quyHud.boss.isFourBeast, true);
    assert.strictEqual(quyHud.topDamagers[0].id, regQ1.player.id);
    assert.strictEqual(quyHud.topDamagers[0].tierPct, 100);
    assert.strictEqual(quyHud.topDamagers[1].id, regQ2.player.id);
    assert.strictEqual(quyHud.topDamagers[1].tierPct, 75);

    const hitQ1 = quyVfx.hits.find((h) => h.targetId === regQ1.player.id);
    const hitQ2 = quyVfx.hits.find((h) => h.targetId === regQ2.player.id);
    const hitQ3 = quyVfx.hits.find((h) => h.targetId === regQ3.player.id);
    const hitQOut = quyVfx.hits.find((h) => h.targetId === regQOut.player.id);
    assert.ok(hitQ1 && hitQ1.multiplier === 1 && hitQ1.tierLabel === 'Gánh Top 1', 'Top 1 phải chịu 100% dame');
    assert.ok(hitQ2 && hitQ2.multiplier === 0.75 && hitQ2.tierLabel === 'Top 2 Đỡ 75%', 'Top 2 phải chịu 75% dame');
    assert.ok(hitQ3 && hitQ3.multiplier === 0.5 && hitQ3.tierLabel === 'Gánh 50%', 'Người mới vào phải chịu 50% dame');
    assert.strictEqual(hitQOut, undefined, 'Người đứng ngoài vòng 840px tuyệt đối không bị sát thương');

    sQ1.disconnect();
    sQ2.disconnect();
    sQ3.disconnect();
    sQOut.disconnect();
    await sleep(200);

    // 11d. Kiểm tra cơ chế đặc biệt 3 Thần Phẩm: Aura Kiếm Thần 10% ATK (180px) & Giảm 50% hồi máu 10s của Áo Thần
    assert.strictEqual(SWORD_AURA_RADIUS, 180);
    assert.strictEqual(SWORD_AURA_ATK_RATIO, 0.1);
    assert.strictEqual(ANTI_HEAL_DURATION_MS, 10000);
    assert.strictEqual(applyAntiHealReduction({ antiHealUntil: 0 }, 1000, Date.now()), 1000);
    assert.strictEqual(applyAntiHealReduction({ antiHealUntil: Date.now() + 5000 }, 1001, Date.now()), 500);

    await runDb(
      `UPDATE users SET map_id = 'huyet_sat_bi_canh', pos_x = 1200, pos_y = 6800,
       max_hp = 100000, hp = 20000, atk = 40000, def = 500, canh_gioi = 40,
       equipped_sword = 'than_kiem_6', equipped_robe = NULL, equipped_pet = 'pet_than_long' WHERE id = ?`,
      [regQ1.player.id]
    );
    await runDb(
      'INSERT OR REPLACE INTO inventory (user_id, item_id, quantity) VALUES (?, ?, ?)',
      [regQ1.player.id, 'huyet_khi_dan', 3]
    );
    await runDb(
      `UPDATE users SET map_id = 'huyet_sat_bi_canh', pos_x = 1320, pos_y = 6800,
       max_hp = 200000, hp = 200000, atk = 500, def = 500, canh_gioi = 40,
       equipped_sword = NULL, equipped_robe = 'dao_bao_6', equipped_pet = NULL WHERE id = ?`,
      [regQ2.player.id]
    );
    await runDb(
      `UPDATE users SET map_id = 'huyet_sat_bi_canh', pos_x = 1520, pos_y = 6800,
       max_hp = 200000, hp = 200000, atk = 500, def = 500, canh_gioi = 40,
       equipped_sword = NULL, equipped_robe = NULL, equipped_pet = NULL WHERE id = ?`,
      [regQ3.player.id]
    );

    const { socket: sDivineAtk, initData: divineInit } = await connectSocket(regQ1.token);
    const { socket: sDivineDef } = await connectSocket(regQ2.token);
    const { socket: sDivineFar } = await connectSocket(regQ3.token);
    sockets.push(sDivineAtk, sDivineDef, sDivineFar);
    assert.strictEqual(divineInit.player.equipped_pet, 'pet_than_long');

    const auraVfxPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout chờ sword_aura_vfx của than_kiem_6')), 4000);
      function onAura(pkt) {
        if (pkt?.attackerId === regQ1.player.id && pkt.hits?.some((h) => h.targetId === regQ2.player.id)) {
          clearTimeout(timer);
          sDivineAtk.off('sword_aura_vfx', onAura);
          resolve(pkt);
        }
      }
      sDivineAtk.on('sword_aura_vfx', onAura);
    });

    const antiHealPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout chờ anti_heal_debuff của dao_bao_6')), 4000);
      sDivineAtk.once('anti_heal_debuff', (pkt) => {
        clearTimeout(timer);
        resolve(pkt);
      });
    });

    const [auraPkt, antiHealPkt] = await Promise.all([auraVfxPromise, antiHealPromise]);
    assert.strictEqual(auraPkt.radius, 180, 'Aura Kiếm Thần phải có bán kính 180px');
    const auraHitDef = auraPkt.hits.find((h) => h.targetId === regQ2.player.id);
    const auraHitFar = auraPkt.hits.find((h) => h.targetId === regQ3.player.id);
    assert.strictEqual(auraHitDef.damage, 4000, 'Aura than_kiem_6 phải gây đúng 10% tổng ATK (4000)');
    assert.strictEqual(auraHitFar, undefined, 'Mục tiêu cách 320px (> 180px) không được dính Aura');
    assert.ok(antiHealPkt.antiHealUntil > Date.now() + 5000, 'Đánh trúng dao_bao_6 phải nhận debuff giảm hồi máu 10s');

    // Kiểm tra hồi máu tự nhiên (tu_vi_tick) & Huyết Khí Đan đều bị giảm 50% trong thời gian dính antiHealUntil
    const baseRegenAtk = calcHpRegen(divineInit.player);
    const debuffedTick = await new Promise((r) => sDivineAtk.once('tu_vi_tick', r));
    assert.strictEqual(
      debuffedTick.hp_regen,
      Math.floor(baseRegenAtk * 0.5),
      'Hồi máu tự nhiên/s phải bị giảm đúng 50% khi dính debuff Áo Thần'
    );
    assert.ok(debuffedTick.antiHealUntil > Date.now(), 'tu_vi_tick phải đồng bộ antiHealUntil về client');

    const hpBeforePill = debuffedTick.hp;
    const debuffedPill = await new Promise((r) =>
      sDivineAtk.emit('use_item', { itemId: 'huyet_khi_dan', quantity: 1 }, r)
    );
    assert.strictEqual(debuffedPill.ok, true);
    const expectedReducedPillHeal = Math.floor(Math.round(100000 * 0.4) * 0.5);
    assert.strictEqual(
      debuffedPill.player.hp - hpBeforePill,
      expectedReducedPillHeal,
      'Huyết Khí Đan khi đang dính antiHealUntil phải bị giảm đúng 50% lượng hồi'
    );

    sDivineAtk.disconnect();
    sDivineDef.disconnect();
    sDivineFar.disconnect();
    await sleep(200);

    // 11e. Kiểm tra map_bosses_update trả đủ 5 Boss (1 trung tâm + 4 Tứ Linh góc) ở Boss TG & 4 Boss thường ở Huyết Sát Bí Cảnh
    const bossMapListPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout chờ map_bosses_update trên Boss TG')), 4000);
      socketFar.once('map_bosses_update', (pkt) => {
        clearTimeout(timer);
        resolve(pkt);
      });
    });
    const enterBossForList = await new Promise((r) =>
      socketFar.emit('change_map', { map_id: 'tang_boss_the_gioi' }, r)
    );
    assert.strictEqual(enterBossForList.ok, true);
    const bossMapListPkt = await bossMapListPromise;
    assert.strictEqual(bossMapListPkt.bosses.length, 5, 'Map Boss Thế Giới phải trả đủ 5 Boss (1 chính + 4 Tứ Linh góc)');
    assert.deepStrictEqual(
      bossMapListPkt.bosses.map((b) => [b.id, b.locationLabel, b.tag]),
      [
        ['boss_world_1', 'Trung Tâm', 'BOSS TG'],
        ['boss_quy', 'Góc Tây Bắc', 'DEF x4'],
        ['boss_ly', 'Góc Đông Bắc', 'ATK x4'],
        ['boss_phuong', 'Góc Tây Nam', 'HP x4'],
        ['boss_long', 'Góc Đông Nam', 'ALL x3'],
      ]
    );

    await sleep(450);
    const hsBossListPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout chờ map_bosses_update trên Huyết Sát')), 4000);
      socketFar.once('map_bosses_update', (pkt) => {
        clearTimeout(timer);
        resolve(pkt);
      });
    });
    const enterHsForList = await new Promise((r) =>
      socketFar.emit('change_map', { map_id: 'huyet_sat_bi_canh' }, r)
    );
    assert.strictEqual(enterHsForList.ok, true);
    const hsBossListPkt = await hsBossListPromise;
    assert.strictEqual(hsBossListPkt.bosses.length, 4, 'Huyết Sát Bí Cảnh phải giữ nguyên đủ 4 Boss thường cũ');
    assert.deepStrictEqual(
      hsBossListPkt.bosses.map((b) => b.id),
      ['boss_hs_1', 'boss_hs_2', 'boss_hs_3', 'boss_hs_4']
    );
    // Kiểm tra bật/tắt Hòa Bình <-> PK tại Huyết Sát Bí Cảnh & chặn tuyệt đối PvP khi attacker ở trạng thái Hòa Bình
    assert.strictEqual(enterHsForList.pk_mode, true, 'Vào Huyết Sát Bí Cảnh mặc định bật PK');
    const hsPeaceRes = await new Promise((r) => socketFar.emit('toggle_pk', { enabled: false }, r));
    assert.strictEqual(hsPeaceRes.ok, true);
    assert.strictEqual(hsPeaceRes.pk_mode, false);

    // Ở trạng thái Hòa Bình (pkMode=false), targetFilter='player' phải bị từ chối với đúng thông báo Hòa Bình
    const blockedPlayerFilter = await new Promise((r) =>
      socketFar.emit('cast_skill', { skillId: 1, targetFilter: 'player' }, r)
    );
    assert.strictEqual(blockedPlayerFilter.ok, false);
    assert.ok(blockedPlayerFilter.error.includes('Hòa Bình'));

    // Kiểm tra 6 bậc Tuyệt Kỹ Cảnh Giới [F] (getRealmSkillByLevel + socket use_realm_skill + realm_skill_vfx)
    assert.strictEqual(REALM_SKILLS.length, 6, 'Phải có đủ 6 bậc Tuyệt Kỹ Cảnh Giới [F]');
    assert.deepStrictEqual(
      [1, 10, 28, 46, 64, 82].map((lv) => [getRealmSkillByLevel(lv).tier, getRealmSkillByLevel(lv).name]),
      [
        [1, 'Linh Khí Bộc Phát'],
        [2, 'Thanh Liên Kiếm Vực'],
        [3, 'Phần Thiên Hỏa Hải'],
        [4, 'Hư Không Đoạt Hồn'],
        [5, 'Cửu Tiêu Thần Lôi'],
        [6, 'Hồng Mông Khai Thiên'],
      ]
    );
    const regRealm = await registerUser('KhaiThienTest');
    await runDb(
      'UPDATE users SET canh_gioi = 82, atk = 50000, max_hp = 200000, hp = 150000, map_id = ?, pos_x = 1700, pos_y = 1950 WHERE username = ?',
      ['tang_boss_the_gioi', 'KhaiThienTest']
    );
    const { socket: socketRealm } = await connectSocket(regRealm.token);
    sockets.push(socketRealm);
    const realmVfxPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout chờ realm_skill_vfx')), 4000);
      socketRealm.once('realm_skill_vfx', (pkt) => {
        clearTimeout(timer);
        resolve(pkt);
      });
    });
    const realmRes = await new Promise((r) =>
      socketRealm.emit('use_realm_skill', { targetFilter: 'boss', targetX: 1700, targetY: 1550 }, r)
    );
    assert.strictEqual(realmRes.ok, true, `Thi triển Tuyệt Kỹ [F] thất bại: ${realmRes.error}`);
    assert.strictEqual(realmRes.realmTier, 6, 'Lv.82+ phải thi triển bậc 6 (Hồng Mông Khai Thiên)');
    assert.strictEqual(realmRes.skillName, 'Hồng Mông Khai Thiên');
    assert.strictEqual(realmRes.critBuffDurationMs, 5000, 'Bậc 6 phải cấp buff +20% Chí Mạng trong 5s');
    const realmVfx = await realmVfxPromise;
    assert.strictEqual(realmVfx.realmTier, 6);
    assert.strictEqual(realmVfx.critBuffDurationMs, 5000);
    assert.strictEqual(realmVfx.attackerId, regRealm.player.id);
    // Kiểm tra chặn spam hồi chiêu
    await sleep(450);
    const realmCdRes = await new Promise((r) =>
      socketRealm.emit('use_realm_skill', { targetFilter: 'boss', targetX: 1700, targetY: 1550 }, r)
    );
    assert.strictEqual(realmCdRes.ok, false, 'Tuyệt Kỹ [F] đang hồi chiêu phải bị chặn');
    socketRealm.disconnect();

    // Kiểm tra cấm bật PK tại khu an toàn Thanh Vân Môn
    await sleep(450);
    await new Promise((r) => socketFar.emit('change_map', { map_id: 'thanh_van_mon' }, r));
    await sleep(320);
    const invalidPkRes = await new Promise((r) => socketFar.emit('toggle_pk', { enabled: true }, r));
    assert.strictEqual(invalidPkRes.ok, false, 'Khu an toàn Thanh Vân Môn không được phép bật PK');

    // 12. Kiểm tra Socket rate-limit (chống spam world_chat liên tiếp trong < 1s)
    const chat1 = await new Promise((r) => socketFar.emit('world_chat', { message: 'Tin 1' }, r));
    assert.strictEqual(chat1.ok, true);
    const chat2 = await new Promise((r) => socketFar.emit('world_chat', { message: 'Tin 2 spam' }, r));
    assert.strictEqual(chat2.ok, false, 'Rate-limit socket phải chặn spam chat quá nhanh');

    // 13. Kiểm tra HTTP rate-limit cho /api/auth/login (vượt 15 req/phút trả HTTP 429)
    let got429 = false;
    for (let i = 0; i < 18; i++) {
      const r = await fetch(`${BASE_URL}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'NonExistent', password: 'wrongpassword' }),
      });
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.strictEqual(got429, true, 'HTTP rate-limit phải trả 429 khi spam auth API');

    // 14. Kiểm tra lịch sao lưu 10 phút + nén/giải nén PKZIP khôi phục SQLite
    assert.strictEqual(BACKUP_INTERVAL_MS, 10 * 60 * 1000, 'Chu kỳ sao lưu Telegram phải đúng 10 phút');
    await db.initDb();
    const zipResult = await createCleanBackupZip();
    await db.closeDb();
    assert.strictEqual(zipResult.zipBuffer.readUInt32LE(0), 0x04034b50, 'Phải đúng chữ ký PKZIP');
    const extracted = extractSingleFileZip(zipResult.zipBuffer);
    assert.strictEqual(
      extracted.subarray(0, 16).toString('utf8'),
      'SQLite format 3\0',
      'File giải nén từ ZIP để khôi phục phải là SQLite database hợp lệ'
    );
    assert.strictEqual(extracted.length, zipResult.rawSize, 'Kích thước giải nén phải khớp bản gốc 100%');

    console.log(
      '[TEST] Toàn bộ kiểm thử (4 Khu Vực Quái, Boss Thế Giới, Pow Dragon Strike, Cửa Hàng & Trang Bị, CORS, Rate-Limit, ZIP Backup) ĐẠT!'
    );
  } finally {
    for (const s of sockets) s.disconnect();
    serverProc.kill('SIGTERM');
    await sleep(400);
    for (const suffix of ['', '-wal', '-shm']) {
      const f = `${TEST_DB}${suffix}`;
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    if (stderr.trim()) {
      console.error('[SERVER STDERR]', stderr);
    }
  }
}

runTests().catch((err) => {
  console.error('[TEST FAILED]', err);
  process.exit(1);
});
