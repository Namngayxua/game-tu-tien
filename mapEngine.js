'use strict';

const { ITEMS } = require('./config/items');
const {
  RARITIES,
  EQUIPMENTS,
  DIVINE_BOSS_EQUIP_IDS,
  parseOwnedEquips,
  getEquipmentBonuses,
} = require('./config/equipments');

const MAP_WIDTH = 8000;
const MAP_HEIGHT = 8000;
const MAP_CENTER = 4000;
const BOSS_MAP_WIDTH = 3400;
const BOSS_MAP_HEIGHT = 3400;
const BOSS_MAP_CENTER = 1700;
const BOSS_WORLD_POS_X = 1700;
const BOSS_WORLD_POS_Y = 1550;
const CELL_SIZE = 800;
const GRID_COLS = Math.ceil(MAP_WIDTH / CELL_SIZE); // 10
const GRID_ROWS = Math.ceil(MAP_HEIGHT / CELL_SIZE); // 10
const TOTAL_CELLS = GRID_COLS * GRID_ROWS; // 100

const PHYSICS_TICK_MS = 66; // ~15Hz
const MAX_DT_SECONDS = 0.2;
const PLAYER_SPEED = 240; // px/giây (server-authoritative)
const SHIELD_SPEED_BONUS = 0.45;
const SPEED_SCROLL_BONUS = 0.4; // +40% tốc chạy trong 10s
const SPEED_SCROLL_DURATION_MS = 10_000;
const ATK_PILL_BONUS = 0.3; // +30% ATK trong 12s
const ATK_PILL_DURATION_MS = 12_000;
const HEAL_ORB_RATIO = 0.35; // +35% HP tối đa
const SWORD_AURA_RADIUS = 180; // Bán kính Aura Kiếm Khí của Thái Sơ Trảm Thần Kiếm (than_kiem_6)
const SWORD_AURA_TICK_MS = 1000; // Chu kỳ quét sát thương Aura Kiếm Thần (1s)
const SWORD_AURA_ATK_RATIO = 0.1; // Sát thương Aura = 10% tổng ATK hiện tại
const ANTI_HEAL_DURATION_MS = 10_000; // Thời gian debuff giảm 50% hồi máu từ Hồng Mông Bất Diệt Bào (dao_bao_6)
const ANTI_HEAL_MULTIPLIER = 0.5;

const MONSTER_RESPAWN_MS = 15_000;
const MONSTER_ATTACK_RANGE = 120;
const WORLD_BOSS_RESPAWN_MS = 60_000; // Hồi sinh sau 60 giây
const WORLD_BOSS_SYNC_MS = 1000; // Đồng bộ HP Boss & Top 5 sát thương mỗi giây
const WORLD_BOSS_ATTACK_RANGE = 280;
const FOUR_BEASTS_ATTACK_RANGE = WORLD_BOSS_ATTACK_RANGE * 3; // Tầm đánh cực đại x3 (840px) cho Tứ Linh Boss
const WORLD_BOSS_AOE_RADIUS = WORLD_BOSS_ATTACK_RANGE;
const WORLD_BOSS_ATTACK_INTERVAL_MS = 2500; // Đòn Boss mỗi 2.5 giây
const BOSS_TELEGRAPH_LEAD_MS = 700; // Cảnh báo vòng tròn đỏ gắt co bóp 0.7s trước khi Boss ra chiêu
const WORLD_BOSS_MAX_HP = 10_000_000;
const WORLD_BOSS_TOP_REWARD_LIMIT = 100;

// Phân tầng gánh sát thương theo Xếp Hạng Dame: Top 1 = 100%, Top 2-10 = 75%, Top 11+ / mới vào = 50%
function getBossTierDamageProfile(dameRank) {
  if (dameRank === 1) {
    return { multiplier: 1.0, role: 'top1', tierLabel: 'Gánh Top 1' };
  }
  if (dameRank >= 2 && dameRank <= 10) {
    return { multiplier: 0.75, role: 'top2_10', tierLabel: `Top ${dameRank} Đỡ 75%` };
  }
  return {
    multiplier: 0.5,
    role: 'top11_plus',
    tierLabel: dameRank && dameRank > 10 ? `Top ${dameRank} Gánh 50%` : 'Gánh 50%',
  };
}

// Bảng tỷ lệ rớt trang bị độc quyền cho Top 1 hạ Boss Thế Giới (tổng đúng 100%)
const BOSS_TOP1_EQUIP_WEIGHTS = Object.freeze([
  Object.freeze({ id: 'robe_1', weight: 22.5 }),
  Object.freeze({ id: 'sword_1', weight: 22.5 }),
  Object.freeze({ id: 'robe_2', weight: 13.5 }),
  Object.freeze({ id: 'sword_2', weight: 13.5 }),
  Object.freeze({ id: 'robe_3', weight: 8.0 }),
  Object.freeze({ id: 'sword_3', weight: 8.0 }),
  Object.freeze({ id: 'robe_4', weight: 4.5 }),
  Object.freeze({ id: 'sword_4', weight: 4.5 }),
  Object.freeze({ id: 'robe_5', weight: 1.5 }),
  Object.freeze({ id: 'sword_5', weight: 1.5 }),
]);

function calcHpRegen(player) {
  const maxHp = Number(player?.max_hp) || 100;
  const canhGioi = Number(player?.canh_gioi) || 1;
  const tuVi = Number(player?.tu_vi) || 0;
  const baseRegen = Math.floor(maxHp * 0.015 + canhGioi * 25 + Math.log10(Math.max(10, tuVi)) * 10);
  const bonus = getEquipmentBonuses(player?.equipped_robe, player?.equipped_sword, player?.equipped_pet);
  const extraRegen = bonus.hpRegenPct > 0 ? Math.floor(maxHp * bonus.hpRegenPct) : 0;
  return baseRegen + extraRegen;
}

// Giảm 50% mọi nguồn hồi máu khi đang chịu debuff từ Hồng Mông Bất Diệt Bào (dao_bao_6)
function applyAntiHealReduction(player, rawHeal, now = Date.now()) {
  const amt = Math.max(0, Math.floor(Number(rawHeal) || 0));
  if (amt <= 0) return 0;
  if (player && (player.antiHealUntil || 0) > now) {
    return Math.floor(amt * ANTI_HEAL_MULTIPLIER);
  }
  return amt;
}

// Công thức cân bằng Tu Vi & Linh Thạch rơi từ quái thường theo cấp độ mobLevel
function calcMobTuViDrop(mobLevel) {
  const lv = Math.max(1, Number(mobLevel) || 1);
  return Math.floor(12 + lv * 18 + Math.pow(lv, 1.55) * 1.2);
}

function calcMobLinhThachDrop(mobLevel) {
  const lv = Math.max(1, Number(mobLevel) || 1);
  return Math.floor(15 + lv * 25 + Math.pow(lv, 1.6) * 2.5);
}

function calcBossRewardLinhThach(rank, baseTop1 = 50000) {
  const r = Math.max(1, Number(rank) || 1);
  const minFloor = Math.max(200, Math.round(baseTop1 * 0.01));
  return Math.max(minFloor, Math.floor(baseTop1 * Math.pow(0.955, r - 1)));
}

function rollBossEquipment(pool = BOSS_TOP1_EQUIP_WEIGHTS, rng = Math.random) {
  const totalWeight = pool.reduce((sum, item) => sum + item.weight, 0);
  const roll = rng() * totalWeight;
  let acc = 0;
  for (let i = 0; i < pool.length; i++) {
    acc += pool[i].weight;
    if (roll < acc) {
      return EQUIPMENTS[pool[i].id];
    }
  }
  return EQUIPMENTS[pool[0]?.id || 'robe_1'];
}

function rollTop1BossEquipment(rng = Math.random) {
  return rollBossEquipment(BOSS_TOP1_EQUIP_WEIGHTS, rng);
}

// Quay ngẫu nhiên 1 trong 3 Thần Vật độc quyền cho đòn Kết Liễu Boss Thế Giới (33.3% mỗi món)
function rollDivineBossEquipment(rng = Math.random) {
  const idx = Math.min(
    DIVINE_BOSS_EQUIP_IDS.length - 1,
    Math.max(0, Math.floor(rng() * DIVINE_BOSS_EQUIP_IDS.length))
  );
  return EQUIPMENTS[DIVINE_BOSS_EQUIP_IDS[idx]];
}

// Cấu hình Boss khu vực cho Huyết Sát Bí Cảnh (4 Boss thường cũ) và Tầng Boss Thế Giới (4 Tứ Linh Boss ở 4 góc)
const AREA_BOSSES_CONFIG = Object.freeze({
  huyet_sat_bi_canh: Object.freeze([
    Object.freeze({
      id: 'boss_hs_1',
      zone: 1,
      zoneLabel: 'Hóa Thần',
      locationLabel: 'Khu 1 · Hóa Thần',
      tag: 'Lv.45',
      level: 45,
      name: '[BOSS] U Minh Huyết Xà Vương',
      x: 4000,
      y: 700,
      maxHp: 350_000,
      atk: 2500,
      def: 75,
      speed: 130,
      attackRange: 200,
      aggroRadius: 520,
      leashRadius: 460,
      respawnMs: 45_000,
      baseRewardLT: 12_000,
      tuViGain: 4500,
      equipPool: Object.freeze([
        { id: 'robe_1', weight: 10 },
        { id: 'sword_1', weight: 10 },
        { id: 'robe_2', weight: 22.5 },
        { id: 'sword_2', weight: 22.5 },
        { id: 'robe_3', weight: 17.5 },
        { id: 'sword_3', weight: 17.5 },
      ]),
    }),
    Object.freeze({
      id: 'boss_hs_2',
      zone: 2,
      zoneLabel: 'Luyện Hư',
      locationLabel: 'Khu 2 · Luyện Hư',
      tag: 'Lv.54',
      level: 54,
      name: '[BOSS] Huyền Thiết Ma Hùng Tôn',
      x: 6350,
      y: 4000,
      maxHp: 1_200_000,
      atk: 4200,
      def: 105,
      speed: 132,
      attackRange: 220,
      aggroRadius: 540,
      leashRadius: 460,
      respawnMs: 50_000,
      baseRewardLT: 22_000,
      tuViGain: 7500,
      equipPool: Object.freeze([
        { id: 'robe_2', weight: 15 },
        { id: 'sword_2', weight: 15 },
        { id: 'robe_3', weight: 22.5 },
        { id: 'sword_3', weight: 22.5 },
        { id: 'robe_4', weight: 12.5 },
        { id: 'sword_4', weight: 12.5 },
      ]),
    }),
    Object.freeze({
      id: 'boss_hs_3',
      zone: 3,
      zoneLabel: 'Hợp Thể',
      locationLabel: 'Khu 3 · Hợp Thể',
      tag: 'Lv.63',
      level: 63,
      name: '[BOSS] Xích Viêm Hỏa Kỳ Lân',
      x: 4000,
      y: 5400,
      maxHp: 3_500_000,
      atk: 6500,
      def: 135,
      speed: 138,
      attackRange: 240,
      aggroRadius: 560,
      leashRadius: 460,
      respawnMs: 55_000,
      baseRewardLT: 35_000,
      tuViGain: 11000,
      equipPool: Object.freeze([
        { id: 'robe_3', weight: 22.5 },
        { id: 'sword_3', weight: 22.5 },
        { id: 'robe_4', weight: 20 },
        { id: 'sword_4', weight: 20 },
        { id: 'robe_5', weight: 7.5 },
        { id: 'sword_5', weight: 7.5 },
      ]),
    }),
    Object.freeze({
      id: 'boss_hs_4',
      zone: 4,
      zoneLabel: 'Đại Thừa / Độ Kiếp',
      locationLabel: 'Khu 4 · Đại Thừa',
      tag: 'Lv.81',
      level: 81,
      name: '[BOSS] Cửu Thiên Ma Long Đế',
      x: 3380,
      y: 4000,
      maxHp: 7_500_000,
      atk: 8500,
      def: 165,
      speed: 142,
      attackRange: 260,
      aggroRadius: 580,
      leashRadius: 440,
      respawnMs: 60_000,
      baseRewardLT: 45_000,
      tuViGain: 14000,
      equipPool: Object.freeze([
        { id: 'robe_3', weight: 12.5 },
        { id: 'sword_3', weight: 12.5 },
        { id: 'robe_4', weight: 25 },
        { id: 'sword_4', weight: 25 },
        { id: 'robe_5', weight: 12.5 },
        { id: 'sword_5', weight: 12.5 },
      ]),
    }),
  ]),
  tang_boss_the_gioi: Object.freeze([
    Object.freeze({
      id: 'boss_quy',
      bossStyle: 'quy',
      isFourBeast: true,
      zone: 1,
      zoneLabel: 'Góc Tây Bắc',
      locationLabel: 'Góc Tây Bắc',
      tag: 'DEF x4',
      level: 85,
      name: '[BOSS] Huyền Vũ Bảo Quy',
      subtitle: 'Quy - Siêu Thủ (DEF x4)',
      x: 580,
      y: 580,
      maxHp: 10_000_000,
      atk: 6500,
      def: 600,
      speed: 120,
      attackRange: FOUR_BEASTS_ATTACK_RANGE,
      aggroRadius: 960,
      leashRadius: 420,
      respawnMs: 50_000,
      baseRewardLT: 28_000,
      tuViGain: 6000,
      equipPool: Object.freeze([
        { id: 'robe_2', weight: 20 },
        { id: 'sword_2', weight: 20 },
        { id: 'robe_3', weight: 22.5 },
        { id: 'sword_3', weight: 22.5 },
        { id: 'robe_4', weight: 7.5 },
        { id: 'sword_4', weight: 7.5 },
      ]),
    }),
    Object.freeze({
      id: 'boss_ly',
      bossStyle: 'ly',
      isFourBeast: true,
      zone: 2,
      zoneLabel: 'Góc Đông Bắc',
      locationLabel: 'Góc Đông Bắc',
      tag: 'ATK x4',
      level: 88,
      name: '[BOSS] Hỏa Lân Đế Ly',
      subtitle: 'Ly - Siêu Công (ATK x4)',
      x: 2820,
      y: 580,
      maxHp: 10_000_000,
      atk: 20_000,
      def: 150,
      speed: 138,
      attackRange: FOUR_BEASTS_ATTACK_RANGE,
      aggroRadius: 960,
      leashRadius: 420,
      respawnMs: 55_000,
      baseRewardLT: 36_000,
      tuViGain: 8500,
      equipPool: Object.freeze([
        { id: 'robe_2', weight: 12.5 },
        { id: 'sword_2', weight: 12.5 },
        { id: 'robe_3', weight: 22.5 },
        { id: 'sword_3', weight: 22.5 },
        { id: 'robe_4', weight: 15 },
        { id: 'sword_4', weight: 15 },
      ]),
    }),
    Object.freeze({
      id: 'boss_phuong',
      bossStyle: 'phuong',
      isFourBeast: true,
      zone: 3,
      zoneLabel: 'Góc Tây Nam',
      locationLabel: 'Góc Tây Nam',
      tag: 'HP x4',
      level: 92,
      name: '[BOSS] Chu Tước Thần Phượng',
      subtitle: 'Phượng - Siêu Máu (HP x4)',
      x: 580,
      y: 2820,
      maxHp: 40_000_000,
      atk: 9500,
      def: 150,
      speed: 142,
      attackRange: FOUR_BEASTS_ATTACK_RANGE,
      aggroRadius: 960,
      leashRadius: 420,
      respawnMs: 60_000,
      baseRewardLT: 45_000,
      tuViGain: 12000,
      equipPool: Object.freeze([
        { id: 'robe_3', weight: 20 },
        { id: 'sword_3', weight: 20 },
        { id: 'robe_4', weight: 22.5 },
        { id: 'sword_4', weight: 22.5 },
        { id: 'robe_5', weight: 7.5 },
        { id: 'sword_5', weight: 7.5 },
      ]),
    }),
    Object.freeze({
      id: 'boss_long',
      bossStyle: 'long',
      isFourBeast: true,
      zone: 4,
      zoneLabel: 'Góc Đông Nam',
      locationLabel: 'Góc Đông Nam',
      tag: 'ALL x3',
      level: 96,
      name: '[BOSS] Thái Cổ Thần Long',
      subtitle: 'Long - Thần Thoại (All x3)',
      x: 2820,
      y: 2820,
      maxHp: 30_000_000,
      atk: 16_000,
      def: 450,
      speed: 146,
      attackRange: FOUR_BEASTS_ATTACK_RANGE,
      aggroRadius: 960,
      leashRadius: 420,
      respawnMs: 65_000,
      baseRewardLT: 60_000,
      tuViGain: 16000,
      equipPool: Object.freeze([
        { id: 'robe_3', weight: 10 },
        { id: 'sword_3', weight: 10 },
        { id: 'robe_4', weight: 25 },
        { id: 'sword_4', weight: 25 },
        { id: 'robe_5', weight: 15 },
        { id: 'sword_5', weight: 15 },
      ]),
    }),
  ]),
});

const POW_MAX_ENERGY = 100;
const POW_HIT_GAIN = 6;
const POW_KILL_GAIN = 12;
const POW_ATK_MULT = 5.0; // 500% ATK + xuyên giáp
const POW_RADIUS = 350;
const POW_RANGE = 450;

const HERB_RESPAWN_MS = 20_000;
const GATHER_DURATION_MS = 2000;
const GATHER_RANGE = 100;
const PLAYER_RESPAWN_MS = 5000;
const GROUND_ITEM_TTL_MS = 45_000; // Tự biến mất sau 45 giây nếu không ai nhặt
const GROUND_ITEM_PICKUP_RADIUS = 60; // Tự hút khi bán kính < 60px

const MONSTERS_PER_COMBAT_MAP = 80;
const HERBS_PER_COMBAT_MAP = 50;

const GROUND_ITEM_TYPES = Object.freeze({
  heal_orb: Object.freeze({ id: 'heal_orb', name: 'Huyết Linh Châu' }),
  speed_scroll: Object.freeze({ id: 'speed_scroll', name: 'Thần Hành Phù' }),
  atk_pill: Object.freeze({ id: 'atk_pill', name: 'Cuồng Bạo Đan' }),
  linh_thach: Object.freeze({ id: 'linh_thach', name: 'Túi Linh Thạch' }),
});

const GROUND_LOOT_POOL = ['heal_orb', 'speed_scroll', 'atk_pill', 'linh_thach'];

const SKILLS = Object.freeze({
  1: Object.freeze({
    id: 1,
    name: 'Ngự Kiếm Thuật',
    cooldownMs: 800,
    range: 360,
    atkMult: 1.15,
    aoeRadius: 0,
  }),
  2: Object.freeze({
    id: 2,
    name: 'Vạn Kiếm Quy Tông',
    cooldownMs: 5000,
    range: 380,
    atkMult: 1.55,
    aoeRadius: 165,
  }),
  3: Object.freeze({
    id: 3,
    name: 'Linh Thuẫn Hộ Thể',
    cooldownMs: 12000,
    durationMs: 3000,
    shieldHpRatio: 0.45,
  }),
});

// 6 Bậc Tuyệt Kỹ [F] biến hóa theo Cảnh Giới (Lv.1 -> Lv.82+)
const REALM_SKILLS = Object.freeze([
  Object.freeze({
    tier: 1,
    id: 'realm_1',
    minLevel: 1,
    maxLevel: 9,
    name: 'Linh Khí Bộc Phát',
    cooldownMs: 6000,
    range: 380,
    aoeRadius: 85,
    atkMult: 1.6,
    singleFocused: true,
  }),
  Object.freeze({
    tier: 2,
    id: 'realm_2',
    minLevel: 10,
    maxLevel: 27,
    name: 'Thanh Liên Kiếm Vực',
    cooldownMs: 8000,
    range: 380,
    aoeRadius: 175,
    atkMult: 2.2,
    slowRatio: 0.3,
    slowMs: 3000,
  }),
  Object.freeze({
    tier: 3,
    id: 'realm_3',
    minLevel: 28,
    maxLevel: 45,
    name: 'Phần Thiên Hỏa Hải',
    cooldownMs: 10000,
    range: 390,
    aoeRadius: 195,
    atkMult: 1.8,
    burnAtkRatio: 0.6,
    burnTicks: 4,
  }),
  Object.freeze({
    tier: 4,
    id: 'realm_4',
    minLevel: 46,
    maxLevel: 63,
    name: 'Hư Không Đoạt Hồn',
    cooldownMs: 11000,
    range: 400,
    aoeRadius: 215,
    atkMult: 2.8,
    pullToCenter: true,
    lifestealRatio: 0.08,
  }),
  Object.freeze({
    tier: 5,
    id: 'realm_5',
    minLevel: 64,
    maxLevel: 81,
    name: 'Cửu Tiêu Thần Lôi',
    cooldownMs: 12000,
    range: 410,
    aoeRadius: 225,
    atkMult: 3.6,
    armorPenRatio: 0.3,
    stunMs: 1500,
  }),
  Object.freeze({
    tier: 6,
    id: 'realm_6',
    minLevel: 82,
    maxLevel: Infinity,
    name: 'Hồng Mông Khai Thiên',
    cooldownMs: 14000,
    range: 440,
    aoeRadius: 255,
    atkMult: 4.5,
    trueDamage: true,
    critBuffBonus: 0.2,
    critBuffMs: 5000,
  }),
]);

function getRealmSkillByLevel(level) {
  const lv = Math.max(1, Number(level) || 1);
  for (let i = REALM_SKILLS.length - 1; i >= 0; i--) {
    if (lv >= REALM_SKILLS[i].minLevel) return REALM_SKILLS[i];
  }
  return REALM_SKILLS[0];
}

const MAPS = Object.freeze({
  thanh_van_mon: Object.freeze({
    id: 'thanh_van_mon',
    name: 'Thanh Vân Môn',
    safeZone: true,
    allowPk: false,
    description: 'Khu an toàn, cấm PK',
    width: MAP_WIDTH,
    height: MAP_HEIGHT,
    spawnX: MAP_CENTER,
    spawnY: MAP_CENTER,
  }),
  van_thu_son: Object.freeze({
    id: 'van_thu_son',
    name: 'Vạn Thú Sơn Mạch',
    safeZone: false,
    allowPk: false,
    description: 'Bãi luyện cấp Yêu Thú & hái Linh Thảo',
    width: MAP_WIDTH,
    height: MAP_HEIGHT,
    spawnX: MAP_CENTER,
    spawnY: MAP_CENTER,
  }),
  huyet_sat_bi_canh: Object.freeze({
    id: 'huyet_sat_bi_canh',
    name: 'Huyết Sát Bí Cảnh',
    safeZone: false,
    allowPk: true,
    description: 'Cảnh giới 37–81, PK tự do, rớt nguyên liệu hiếm',
    width: MAP_WIDTH,
    height: MAP_HEIGHT,
    spawnX: MAP_CENTER,
    spawnY: MAP_CENTER,
  }),
  tang_boss_the_gioi: Object.freeze({
    id: 'tang_boss_the_gioi',
    name: 'Tầng Boss Thế Giới',
    safeZone: false,
    allowPk: false,
    isBossMap: true,
    description: 'Đấu trường 3400x3400: Boss Thế Giới trung tâm & Tứ Linh Boss 4 góc (hỗ trợ bật PK Đồ Sát)',
    width: BOSS_MAP_WIDTH,
    height: BOSS_MAP_HEIGHT,
    spawnX: 1700,
    spawnY: 2050,
  }),
});

const DEFAULT_MAP_ID = 'thanh_van_mon';

// Chia 4 khu vực đồng tâm từ ngoài rìa vào trung tâm cho từng bản đồ luyện cấp
const MAP_ZONES = Object.freeze({
  van_thu_son: Object.freeze([
    Object.freeze({
      zone: 1,
      label: 'Luyện Khí',
      minLv: 1,
      maxLv: 9,
      minR: 2850,
      maxR: 3800,
      count: 22,
      baseName: 'Thanh Lang Yêu',
      hpMin: 140,
      hpMax: 240,
      atkMin: 14,
      atkMax: 22,
      defMin: 4,
      defMax: 8,
      speed: 115,
      tuViMin: 30,
      tuViMax: 65,
      ltMin: 12,
      ltMax: 22,
      herbId: 'linh_thao',
      herbQtyMin: 1,
      herbQtyMax: 1,
    }),
    Object.freeze({
      zone: 2,
      label: 'Trúc Cơ',
      minLv: 10,
      maxLv: 18,
      minR: 1850,
      maxR: 2850,
      count: 22,
      baseName: 'Thiết Giáp Hùng',
      hpMin: 280,
      hpMax: 440,
      atkMin: 26,
      atkMax: 38,
      defMin: 10,
      defMax: 16,
      speed: 112,
      tuViMin: 75,
      tuViMax: 135,
      ltMin: 26,
      ltMax: 44,
      herbId: 'linh_thao',
      herbQtyMin: 1,
      herbQtyMax: 2,
    }),
    Object.freeze({
      zone: 3,
      label: 'Kim Đan',
      minLv: 19,
      maxLv: 27,
      minR: 950,
      maxR: 1850,
      count: 20,
      baseName: 'Huyền Xà Tinh',
      hpMin: 480,
      hpMax: 700,
      atkMin: 42,
      atkMax: 58,
      defMin: 18,
      defMax: 26,
      speed: 126,
      tuViMin: 155,
      tuViMax: 255,
      ltMin: 58,
      ltMax: 96, // Rớt nhiều Linh Thạch
      herbId: 'linh_thao',
      herbQtyMin: 1,
      herbQtyMax: 2,
    }),
    Object.freeze({
      zone: 4,
      label: 'Nguyên Anh',
      minLv: 28,
      maxLv: 36,
      minR: 240,
      maxR: 950,
      count: 16,
      baseName: 'Hỏa Kỳ Lân',
      hpMin: 740,
      hpMax: 980,
      atkMin: 62,
      atkMax: 82,
      defMin: 28,
      defMax: 38,
      speed: 132,
      tuViMin: 280,
      tuViMax: 430,
      ltMin: 78,
      ltMax: 126,
      herbId: 'linh_thao',
      herbQtyMin: 1,
      herbQtyMax: 2,
      rareHerbId: 'huyet_linh_chi', // Tinh anh vùng lõi rớt dược thảo hiếm
      rareHerbQty: 1,
    }),
  ]),
  huyet_sat_bi_canh: Object.freeze([
    Object.freeze({
      zone: 1,
      label: 'Hóa Thần',
      minLv: 37,
      maxLv: 45,
      minR: 2850,
      maxR: 3800,
      count: 22,
      baseName: 'Huyết Ma Lang',
      hpMin: 1200,
      hpMax: 1650,
      atkMin: 95,
      atkMax: 125,
      defMin: 40,
      defMax: 55,
      speed: 126,
      tuViMin: 460,
      tuViMax: 660,
      ltMin: 110,
      ltMax: 165,
      herbId: 'huyet_linh_chi',
      herbQtyMin: 1,
      herbQtyMax: 2,
    }),
    Object.freeze({
      zone: 2,
      label: 'Luyện Hư',
      minLv: 46,
      maxLv: 54,
      minR: 1850,
      maxR: 2850,
      count: 22,
      baseName: 'Âm Sát Thiết Hùng',
      hpMin: 1850,
      hpMax: 2500,
      atkMin: 135,
      atkMax: 175,
      defMin: 58,
      defMax: 78,
      speed: 128,
      tuViMin: 720,
      tuViMax: 1080,
      ltMin: 170,
      ltMax: 250,
      herbId: 'huyet_linh_chi',
      herbQtyMin: 1,
      herbQtyMax: 2,
    }),
    Object.freeze({
      zone: 3,
      label: 'Hợp Thể',
      minLv: 55,
      maxLv: 63,
      minR: 950,
      maxR: 1850,
      count: 20,
      baseName: 'Huyết Xà Yêu Vương',
      hpMin: 2800,
      hpMax: 3800,
      atkMin: 190,
      atkMax: 245,
      defMin: 85,
      defMax: 115,
      speed: 136,
      tuViMin: 1200,
      tuViMax: 1750,
      ltMin: 265,
      ltMax: 390,
      herbId: 'huyet_linh_chi',
      herbQtyMin: 2,
      herbQtyMax: 3,
    }),
    Object.freeze({
      zone: 4,
      label: 'Đại Thừa / Độ Kiếp',
      minLv: 64,
      maxLv: 81,
      minR: 240,
      maxR: 950,
      count: 16,
      baseName: 'Thái Cổ Hỏa Kỳ Lân',
      hpMin: 4200,
      hpMax: 6200,
      atkMin: 265,
      atkMax: 360,
      defMin: 120,
      defMax: 170,
      speed: 142,
      tuViMin: 2000,
      tuViMax: 3200,
      ltMin: 410,
      ltMax: 640,
      herbId: 'huyet_linh_chi',
      herbQtyMin: 2,
      herbQtyMax: 4,
      rareHerbId: 'truc_co_dan',
      rareHerbQty: 1,
    }),
  ]),
});

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function randInt(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function lerpRound(min, max, ratio) {
  return Math.round(min + (max - min) * clamp(ratio, 0, 1));
}

function buildNeighborTable(cols, rows) {
  const total = cols * rows;
  return Array.from({ length: total }, (_, idx) => {
    const cx = idx % cols;
    const cy = Math.floor(idx / cols);
    const neighbors = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx >= 0 && nx < cols && ny >= 0 && ny < rows) {
          neighbors.push(ny * cols + nx);
        }
      }
    }
    return Object.freeze(neighbors);
  });
}

function getCellCoords(x, y, cols = GRID_COLS, rows = GRID_ROWS) {
  const cx = clamp(Math.floor(x / CELL_SIZE), 0, cols - 1);
  const cy = clamp(Math.floor(y / CELL_SIZE), 0, rows - 1);
  return { cx, cy, index: cy * cols + cx };
}

function getCellCoordsForMap(mapInstance, x, y) {
  return getCellCoords(x, y, mapInstance.cols, mapInstance.rows);
}

// Bảng láng giềng 3x3 mặc định cho bản đồ 8000x8000
const NEIGHBOR_CELLS = buildNeighborTable(GRID_COLS, GRID_ROWS);

// Nén thực thể người chơi 12 phần tử: [id, username, canh_gioi, x, y, hp, maxHp, isMoving, equipped_robe, equipped_sword, equipped_pet, pkMode]
function packPlayer(p) {
  return [
    p.id,
    p.username,
    p.canh_gioi,
    Math.round(p.pos_x),
    Math.round(p.pos_y),
    p.hp,
    p.max_hp,
    Boolean(p.isMoving),
    p.equipped_robe || null,
    p.equipped_sword || null,
    p.equipped_pet || null,
    p.pkMode ? 1 : 0,
  ];
}

// Nén Yêu Thú 8 phần tử: [id, name, x, y, hp, maxHp, stateCode (0=patrol,1=chase,2=dead), attackRange]
function packMonster(m) {
  const stateCode = m.state === 'dead' ? 2 : m.state === 'chase' ? 1 : 0;
  return [
    m.id,
    m.name,
    Math.round(m.x),
    Math.round(m.y),
    m.hp,
    m.maxHp,
    stateCode,
    m.attackRange || MONSTER_ATTACK_RANGE,
  ];
}

// Nén Linh Thảo 5 phần tử: [id, itemId, x, y, alive]
function packHerb(h) {
  return [h.id, h.itemId, Math.round(h.x), Math.round(h.y), Boolean(h.alive)];
}

// Nén vật phẩm rơi trên đất 5 phần tử: [id, type, x, y, value]
function packGroundItem(g) {
  return [g.id, g.type, Math.round(g.x), Math.round(g.y), g.value];
}

function calcDamage(atk, def, mult = 1) {
  const raw = atk * mult - def * 0.45;
  const variance = 0.92 + Math.random() * 0.16;
  return Math.max(5, Math.round(raw * variance));
}

// Công thức sát thương chuyên biệt cho Boss (xuyên giáp nhẹ, giữ mức sát thương ổn định ~10k cho Boss Thế Giới)
function calcBossDamage(bossAtk, targetDef, mult = 1.05) {
  const mitigated = bossAtk * mult - targetDef * 0.08;
  const base = Math.max(bossAtk * 0.85, mitigated);
  const variance = 0.94 + Math.random() * 0.12;
  return Math.max(50, Math.round(base * variance));
}

// Áp dụng nội tại Thần Kiếm (+15% sát thương lên Boss Thế Giới) & chí mạng từ Vũ Khí trang bị
function rollWeaponCrit(player, baseDmg, target = null) {
  const bonus = getEquipmentBonuses(player.equipped_robe, player.equipped_sword, player.equipped_pet);
  let dmgAfterPassive = baseDmg;
  if (target?.isWorldBoss && bonus.bossDamageBonus > 0) {
    dmgAfterPassive = Math.round(dmgAfterPassive * (1 + bonus.bossDamageBonus));
  }
  const extraCrit = Date.now() < (player.critBuffUntil || 0) ? player.critBuffBonus || 0.2 : 0;
  const critRate = Math.min(1, (bonus.crit_rate || 0) + extraCrit);
  if (critRate > 0 && Math.random() < critRate) {
    const mult = 1.5 + (bonus.crit_damage || 0);
    return { damage: Math.max(dmgAfterPassive + 1, Math.round(dmgAfterPassive * mult)), isCrit: true };
  }
  return { damage: dmgAfterPassive, isCrit: false };
}
// Sát thương xuyên giáp cho chiêu đặc biệt Pow (500% ATK, bỏ qua toàn bộ DEF + cộng thưởng xuyên giáp)
function calcPowDamage(atk, def) {
  const raw = atk * POW_ATK_MULT + Math.round(def * 0.5);
  const variance = 0.95 + Math.random() * 0.1;
  return Math.max(25, Math.round(raw * variance));
}

function addInventoryItem(player, itemId, qty) {
  if (!player.inventory) player.inventory = {};
  player.inventory[itemId] = (player.inventory[itemId] || 0) + qty;
}

function createMapEngine(io, options = {}) {
  const activePlayers = options.activePlayers || null;
  const dbStore = options.db || null;
  const instances = new Map();
  let nextMonsterId = 1;
  let nextHerbId = 1;
  let nextGroundItemId = 1;

  function pickPointInRing(centerX, centerY, minR, maxR, width, height) {
    const angle = Math.random() * Math.PI * 2;
    const dist = minR + Math.random() * Math.max(1, maxR - minR);
    return {
      x: clamp(Math.round(centerX + Math.cos(angle) * dist), 160, width - 160),
      y: clamp(Math.round(centerY + Math.sin(angle) * dist), 160, height - 160),
    };
  }

  for (const mapMeta of Object.values(MAPS)) {
    const cols = Math.ceil(mapMeta.width / CELL_SIZE);
    const rows = Math.ceil(mapMeta.height / CELL_SIZE);
    const totalCells = cols * rows;
    const neighborCells =
      cols === GRID_COLS && rows === GRID_ROWS ? NEIGHBOR_CELLS : buildNeighborTable(cols, rows);

    const inst = {
      meta: mapMeta,
      cols,
      rows,
      totalCells,
      neighborCells,
      players: new Set(),
      cells: Array.from({ length: totalCells }, () => new Set()),
      monsters: new Map(),
      monsterCells: Array.from({ length: totalCells }, () => new Set()),
      herbs: new Map(),
      herbCells: Array.from({ length: totalCells }, () => new Set()),
      groundItems: [],
      groundItemCells: Array.from({ length: totalCells }, () => new Set()),
      bossId: null,
      bossDamageMap: mapMeta.isBossMap ? new Map() : null,
      bossDisqualifiedPlayers: mapMeta.isBossMap ? new Set() : null,
      lastTopDamagers: [],
      lastBossBroadcastAt: 0,
    };

    const now = Date.now();

    // Sinh 80 Yêu Thú chia 4 khu vực cố định + 50 bụi Linh Thảo cho van_thu_son & huyet_sat_bi_canh
    if (MAP_ZONES[mapMeta.id]) {
      const zones = MAP_ZONES[mapMeta.id];
      const cx = mapMeta.width / 2;
      const cy = mapMeta.height / 2;

      for (const z of zones) {
        for (let i = 0; i < z.count; i++) {
          let pt;
          // 6 quái đầu của Khu 4 (vùng lõi) đặt gần trung tâm (250..340px) để gặp ngay khi bước vào bản đồ
          if (z.zone === 4 && i < 6) {
            const angle = (i / 6) * Math.PI * 2 + 0.35;
            const dist = 250 + (i % 3) * 38;
            pt = {
              x: clamp(Math.round(cx + Math.cos(angle) * dist), 160, mapMeta.width - 160),
              y: clamp(Math.round(cy + Math.sin(angle) * dist), 160, mapMeta.height - 160),
            };
          } else {
            pt = pickPointInRing(cx, cy, z.minR, z.maxR, mapMeta.width, mapMeta.height);
          }

          const level = randInt(z.minLv, z.maxLv);
          const lvRatio = (level - z.minLv) / Math.max(1, z.maxLv - z.minLv);
          const maxHp = lerpRound(z.hpMin, z.hpMax, lvRatio);
          const atk = lerpRound(z.atkMin, z.atkMax, lvRatio);
          const def = lerpRound(z.defMin, z.defMax, lvRatio);
          const tuViGain = lerpRound(z.tuViMin, z.tuViMax, lvRatio);
          const ltMin = lerpRound(z.ltMin, Math.round(z.ltMin * 1.15), lvRatio);
          const ltMax = lerpRound(z.ltMax, Math.round(z.ltMax * 1.15), lvRatio);
          const { index: cellIndex } = getCellCoordsForMap(inst, pt.x, pt.y);

          const monster = {
            id: `m_${nextMonsterId++}`,
            mapId: mapMeta.id,
            zone: z.zone,
            zoneLabel: z.label,
            zoneMinR: z.minR,
            zoneMaxR: z.maxR,
            tier: z.zone,
            level,
            name: `[Lv.${level}] ${z.baseName}`,
            homeX: pt.x,
            homeY: pt.y,
            x: pt.x,
            y: pt.y,
            targetX: pt.x,
            targetY: pt.y,
            hp: maxHp,
            maxHp,
            atk,
            def,
            speed: z.speed,
            attackRange: MONSTER_ATTACK_RANGE,
            tuViGain,
            ltMin,
            ltMax,
            herbId: z.herbId,
            herbQtyMin: z.herbQtyMin || 1,
            herbQtyMax: z.herbQtyMax || 2,
            rareHerbId: z.rareHerbId || null,
            rareHerbQty: z.rareHerbQty || 0,
            isBoss: false,
            isWorldBoss: false,
            state: 'patrol',
            aggroTargetId: null,
            nextPatrolAt: now + randInt(1500, 4500),
            lastAttackAt: 0,
            respawnAt: 0,
            cellIndex,
            aoiDirty: false,
          };
          inst.monsters.set(monster.id, monster);
          inst.monsterCells[cellIndex].add(monster);
        }
      }

      const herbItemId = mapMeta.id === 'van_thu_son' ? 'linh_thao' : 'huyet_linh_chi';
      for (let i = 0; i < HERBS_PER_COMBAT_MAP; i++) {
        let pt;
        if (i < 5) {
          const angle = (i / 5) * Math.PI * 2 + 0.6;
          const dist = 260 + (i % 2) * 85;
          pt = {
            x: clamp(Math.round(cx + Math.cos(angle) * dist), 160, mapMeta.width - 160),
            y: clamp(Math.round(cy + Math.sin(angle) * dist), 160, mapMeta.height - 160),
          };
        } else {
          const zonePick = zones[i % zones.length];
          pt = pickPointInRing(cx, cy, zonePick.minR, zonePick.maxR, mapMeta.width, mapMeta.height);
        }
        const { index: cellIndex } = getCellCoordsForMap(inst, pt.x, pt.y);
        const herb = {
          id: `h_${nextHerbId++}`,
          mapId: mapMeta.id,
          itemId: herbItemId,
          x: pt.x,
          y: pt.y,
          alive: true,
          respawnAt: 0,
          cellIndex,
        };
        inst.herbs.set(herb.id, herb);
        inst.herbCells[cellIndex].add(herb);
      }

      // Sinh thêm các Boss Đại Yêu theo từng khu vực (từ Hóa Thần đến Đại Thừa / Độ Kiếp)
      const areaBossDefs = AREA_BOSSES_CONFIG[mapMeta.id] || [];
      for (const def of areaBossDefs) {
        const { index: cellIndex } = getCellCoordsForMap(inst, def.x, def.y);
        const areaBoss = {
          id: def.id,
          bossStyle: def.bossStyle || null,
          isFourBeast: Boolean(def.isFourBeast),
          subtitle: def.subtitle || '',
          locationLabel: def.locationLabel || def.zoneLabel || '',
          tag: def.tag || '',
          mapId: mapMeta.id,
          zone: def.zone,
          zoneLabel: def.zoneLabel,
          zoneMinR: null,
          zoneMaxR: null,
          tier: 4 + def.zone,
          level: def.level,
          name: def.name,
          homeX: def.x,
          homeY: def.y,
          x: def.x,
          y: def.y,
          targetX: def.x,
          targetY: def.y,
          hp: def.maxHp,
          maxHp: def.maxHp,
          atk: def.atk,
          def: def.def,
          speed: def.speed,
          attackRange: def.attackRange,
          aggroRadius: def.aggroRadius,
          leashRadius: def.leashRadius,
          respawnMs: def.respawnMs,
          baseRewardLT: def.baseRewardLT,
          equipPool: def.equipPool,
          tuViGain: def.tuViGain,
          ltMin: 400,
          ltMax: 800,
          herbId: 'huyet_linh_chi',
          isBoss: true,
          isWorldBoss: false,
          damageMap: new Map(),
          disqualifiedPlayers: new Set(),
          state: 'patrol',
          aggroTargetId: null,
          nextPatrolAt: now + 3000,
          lastAttackAt: 0,
          telegraphedForAt: 0,
          respawnAt: 0,
          cellIndex,
          aoiDirty: false,
        };
        inst.monsters.set(areaBoss.id, areaBoss);
        inst.monsterCells[cellIndex].add(areaBoss);
      }
    }

    // Sinh 5 Boss trên Tầng Boss Thế Giới (3400x3400): 1 Boss Thế Giới chính ở trung tâm (1700, 1550) + 4 Tứ Linh Boss ở 4 góc
    if (mapMeta.isBossMap) {
      const bx = BOSS_WORLD_POS_X;
      const by = BOSS_WORLD_POS_Y;
      const { index: cellIndex } = getCellCoordsForMap(inst, bx, by);
      const boss = {
        id: 'boss_world_1',
        mapId: mapMeta.id,
        zone: 4,
        zoneLabel: 'Trung Tâm',
        locationLabel: 'Trung Tâm',
        tag: 'BOSS TG',
        zoneMinR: 0,
        zoneMaxR: 520,
        tier: 9,
        level: 99,
        name: '[BOSS] Thái Cổ Hỗn Độn Ma Long',
        homeX: bx,
        homeY: by,
        x: bx,
        y: by,
        targetX: bx,
        targetY: by,
        hp: WORLD_BOSS_MAX_HP,
        maxHp: WORLD_BOSS_MAX_HP,
        atk: 10000,
        def: 150,
        speed: 135,
        attackRange: WORLD_BOSS_ATTACK_RANGE,
        aggroRadius: 460,
        leashRadius: 360,
        respawnMs: WORLD_BOSS_RESPAWN_MS,
        baseRewardLT: 50000,
        equipPool: BOSS_TOP1_EQUIP_WEIGHTS,
        tuViGain: 15000,
        ltMin: 800,
        ltMax: 1500,
        herbId: 'huyet_linh_chi',
        isBoss: true,
        isWorldBoss: true,
        damageMap: inst.bossDamageMap,
        disqualifiedPlayers: inst.bossDisqualifiedPlayers,
        state: 'patrol',
        aggroTargetId: null,
        nextPatrolAt: now + 3000,
        lastAttackAt: 0,
        telegraphedForAt: 0,
        respawnAt: 0,
        cellIndex,
        aoiDirty: false,
      };
      inst.bossId = boss.id;
      inst.monsters.set(boss.id, boss);
      inst.monsterCells[cellIndex].add(boss);

      const cornerBossDefs = AREA_BOSSES_CONFIG[mapMeta.id] || [];
      for (const def of cornerBossDefs) {
        const { index: cCell } = getCellCoordsForMap(inst, def.x, def.y);
        const cornerBoss = {
          id: def.id,
          bossStyle: def.bossStyle || null,
          isFourBeast: Boolean(def.isFourBeast),
          subtitle: def.subtitle || '',
          locationLabel: def.locationLabel || def.zoneLabel || '',
          tag: def.tag || '',
          mapId: mapMeta.id,
          zone: def.zone,
          zoneLabel: def.zoneLabel,
          zoneMinR: null,
          zoneMaxR: null,
          tier: 5 + def.zone,
          level: def.level,
          name: def.name,
          homeX: def.x,
          homeY: def.y,
          x: def.x,
          y: def.y,
          targetX: def.x,
          targetY: def.y,
          hp: def.maxHp,
          maxHp: def.maxHp,
          atk: def.atk,
          def: def.def,
          speed: def.speed,
          attackRange: def.attackRange,
          aggroRadius: def.aggroRadius,
          leashRadius: def.leashRadius,
          respawnMs: def.respawnMs,
          baseRewardLT: def.baseRewardLT,
          equipPool: def.equipPool,
          tuViGain: def.tuViGain,
          ltMin: 500,
          ltMax: 950,
          herbId: 'huyet_linh_chi',
          isBoss: true,
          isWorldBoss: false,
          damageMap: new Map(),
          disqualifiedPlayers: new Set(),
          lastTopDamagers: [],
          state: 'patrol',
          aggroTargetId: null,
          nextPatrolAt: now + 3000,
          lastAttackAt: 0,
          telegraphedForAt: 0,
          respawnAt: 0,
          cellIndex: cCell,
          aoiDirty: false,
        };
        inst.monsters.set(cornerBoss.id, cornerBoss);
        inst.monsterCells[cCell].add(cornerBoss);
      }
    }

    instances.set(mapMeta.id, inst);
  }

  let physicsTimer = null;
  let lastTickAt = Date.now();

  function getMapInstance(mapId) {
    return instances.get(mapId) || instances.get(DEFAULT_MAP_ID);
  }

  function forEachPlayerInAOI(mapInstance, cellIndex, fn) {
    if (!mapInstance || cellIndex == null) return;
    const neighborIndices = mapInstance.neighborCells[cellIndex];
    if (!neighborIndices) return;
    for (let i = 0; i < neighborIndices.length; i++) {
      for (const other of mapInstance.cells[neighborIndices[i]]) {
        fn(other);
      }
    }
  }

  function forEachMonsterInAOI(mapInstance, cellIndex, fn) {
    if (!mapInstance || cellIndex == null) return;
    const neighborIndices = mapInstance.neighborCells[cellIndex];
    if (!neighborIndices) return;
    for (let i = 0; i < neighborIndices.length; i++) {
      for (const monster of mapInstance.monsterCells[neighborIndices[i]]) {
        fn(monster);
      }
    }
  }

  function forEachHerbInAOI(mapInstance, cellIndex, fn) {
    if (!mapInstance || cellIndex == null) return;
    const neighborIndices = mapInstance.neighborCells[cellIndex];
    if (!neighborIndices) return;
    for (let i = 0; i < neighborIndices.length; i++) {
      for (const herb of mapInstance.herbCells[neighborIndices[i]]) {
        fn(herb);
      }
    }
  }

  function forEachGroundItemInAOI(mapInstance, cellIndex, fn) {
    if (!mapInstance || cellIndex == null) return;
    const neighborIndices = mapInstance.neighborCells[cellIndex];
    if (!neighborIndices) return;
    for (let i = 0; i < neighborIndices.length; i++) {
      for (const g of mapInstance.groundItemCells[neighborIndices[i]]) {
        fn(g);
      }
    }
  }

  function findPlayerByIdOnMap(mapInstance, playerId) {
    for (const p of mapInstance.players) {
      if (p.id === playerId) return p;
    }
    return null;
  }

  function emitToAOIAtCell(mapInstance, cellIndex, eventName, payload, excludePlayerId = null) {
    forEachPlayerInAOI(mapInstance, cellIndex, (other) => {
      if (!other.socketId) return;
      if (excludePlayerId !== null && other.id === excludePlayerId) return;
      io.to(other.socketId).emit(eventName, payload);
    });
  }

  function emitToAOI(player, eventName, payload, includeSelf = true) {
    if (!player || player.cellIndex == null) return;
    const mapInstance = instances.get(player.map_id);
    if (!mapInstance) return;
    emitToAOIAtCell(
      mapInstance,
      player.cellIndex,
      eventName,
      payload,
      includeSelf ? null : player.id
    );
  }

  function cancelGathering(player, reason) {
    if (!player.gathering) return;
    const prev = player.gathering;
    player.gathering = null;
    if (reason) {
      io.to(player.socketId).emit('gather_cancelled', { herbId: prev.herbId, reason });
    }
  }

  function buildBossHudPayload(boss, now, fallbackLastTop = []) {
    if (!boss) return null;
    const dmgMap = boss.damageMap;
    const entries = dmgMap ? [...dmgMap.values()].filter((e) => e.damage > 0) : [];
    entries.sort((a, b) => b.damage - a.damage || a.id - b.id);
    const totalDamage = entries.reduce((sum, e) => sum + e.damage, 0);
    const ranksMap = {};
    for (let i = 0; i < entries.length; i++) {
      ranksMap[entries[i].id] = i + 1;
    }

    const topDamagers =
      entries.length > 0
        ? entries.slice(0, 12).map((e, idx) => {
            const rank = idx + 1;
            const tier = getBossTierDamageProfile(rank);
            return {
              rank,
              id: e.id,
              username: e.username,
              damage: e.damage,
              percent: totalDamage > 0 ? Number(((e.damage / totalDamage) * 100).toFixed(2)) : 0,
              tierPct: Math.round(tier.multiplier * 100),
            };
          })
        : boss.state === 'dead'
          ? fallbackLastTop
          : [];

    return {
      boss: {
        id: boss.id,
        name: boss.name,
        subtitle: boss.subtitle || '',
        bossStyle: boss.bossStyle || (boss.isWorldBoss ? 'world' : 'area'),
        isWorldBoss: Boolean(boss.isWorldBoss),
        isFourBeast: Boolean(boss.isFourBeast),
        hp: boss.hp,
        maxHp: boss.maxHp,
        alive: boss.state !== 'dead',
        x: Math.round(boss.x),
        y: Math.round(boss.y),
        attackRange: boss.attackRange || WORLD_BOSS_ATTACK_RANGE,
        respawnInMs: boss.state === 'dead' ? Math.max(0, boss.respawnAt - now) : 0,
      },
      totalDamage,
      topDamagers,
      ranksMap,
      timestamp: now,
    };
  }

  function getWorldBossPayload(mapInstance, now) {
    if (!mapInstance || !mapInstance.meta.isBossMap || !mapInstance.bossId) return null;
    const boss = mapInstance.monsters.get(mapInstance.bossId);
    return buildBossHudPayload(boss, now, mapInstance.lastTopDamagers || []);
  }

  function buildMapBossesList(mapInstance, now) {
    if (!mapInstance) return [];
    const order =
      mapInstance.meta.isBossMap
        ? ['boss_world_1', 'boss_quy', 'boss_ly', 'boss_phuong', 'boss_long']
        : mapInstance.meta.id === 'huyet_sat_bi_canh'
          ? ['boss_hs_1', 'boss_hs_2', 'boss_hs_3', 'boss_hs_4']
          : [];
    const list = [];
    for (const id of order) {
      const b = mapInstance.monsters.get(id);
      if (!b) continue;
      const alive = b.state !== 'dead' && b.hp > 0;
      list.push({
        id: b.id,
        name: b.isWorldBoss ? 'Boss Thế Giới' : b.name.replace(/^\[BOSS\]\s*/, ''),
        fullName: b.name,
        isWorldBoss: Boolean(b.isWorldBoss),
        isFourBeast: Boolean(b.isFourBeast),
        bossStyle: b.bossStyle || (b.isWorldBoss ? 'world' : 'area'),
        locationLabel: b.locationLabel || b.zoneLabel || '',
        tag: b.tag || (b.isWorldBoss ? 'BOSS TG' : `Lv.${b.level}`),
        x: Math.round(b.x),
        y: Math.round(b.y),
        hp: alive ? b.hp : 0,
        maxHp: b.maxHp,
        alive,
        respawnInMs: alive ? 0 : Math.max(0, (b.respawnAt || 0) - now),
        attackRange: b.attackRange || WORLD_BOSS_ATTACK_RANGE,
      });
    }
    return list;
  }

  function broadcastMapBossesList(mapInstance, now, singleSocketId = null) {
    if (!mapInstance) return;
    const bosses = buildMapBossesList(mapInstance, now);
    if (bosses.length === 0) return;
    const payload = { mapId: mapInstance.meta.id, bosses, timestamp: now };
    if (singleSocketId) {
      io.to(singleSocketId).emit('map_bosses_update', payload);
      io.to(singleSocketId).emit('four_beasts_update', payload);
      return;
    }
    for (const p of mapInstance.players) {
      if (p.socketId) {
        io.to(p.socketId).emit('map_bosses_update', payload);
        io.to(p.socketId).emit('four_beasts_update', payload);
      }
    }
  }

  function broadcastWorldBossState(mapInstance, now, singleSocketId = null) {
    if (!mapInstance || !mapInstance.meta.isBossMap || !mapInstance.bossId) return;
    const mainBoss = mapInstance.monsters.get(mapInstance.bossId);
    if (!mainBoss) return;

    if (singleSocketId) {
      const mainPayload = buildBossHudPayload(mainBoss, now, mapInstance.lastTopDamagers || []);
      io.to(singleSocketId).emit('world_boss_update', mainPayload);
      broadcastMapBossesList(mapInstance, now, singleSocketId);
      return;
    }

    broadcastMapBossesList(mapInstance, now);

    const allBosses = [];
    for (const m of mapInstance.monsters.values()) {
      if (m.isBoss) allBosses.push(m);
    }
    const payloadCache = new Map();

    for (const p of mapInstance.players) {
      if (!p.socketId) continue;
      // Chọn Boss gần/đang giao chiến nhất trên map Boss TG (ưu tiên 4 Boss góc nếu người chơi đứng gần góc đó, mặc định Boss TG trung tâm)
      let focused = mainBoss;
      const distMain = Math.hypot(p.pos_x - mainBoss.x, p.pos_y - mainBoss.y);
      let bestDist = distMain;
      for (const b of allBosses) {
        if (b.id === mainBoss.id) continue;
        const d = Math.hypot(p.pos_x - b.x, p.pos_y - b.y);
        const engageR = (b.attackRange || FOUR_BEASTS_ATTACK_RANGE) + 260;
        const hasDmg = Boolean(b.damageMap && b.damageMap.has(p.id));
        if ((d <= engageR || hasDmg) && d < bestDist) {
          bestDist = d;
          focused = b;
        }
      }
      let payload = payloadCache.get(focused.id);
      if (!payload) {
        const fallback = focused.isWorldBoss ? mapInstance.lastTopDamagers || [] : focused.lastTopDamagers || [];
        payload = buildBossHudPayload(focused, now, fallback);
        payloadCache.set(focused.id, payload);
      }
      io.to(p.socketId).emit('world_boss_update', payload);
    }
  }

  function broadcastAreaBossStates(mapInstance, now) {
    if (!mapInstance || mapInstance.meta.isBossMap || mapInstance.players.size === 0) return;
    const areaBosses = [];
    for (const m of mapInstance.monsters.values()) {
      if (m.isBoss && !m.isWorldBoss) areaBosses.push(m);
    }
    if (areaBosses.length === 0) return;

    if (mapInstance.meta.id === 'huyet_sat_bi_canh') {
      broadcastMapBossesList(mapInstance, now);
    }

    const payloadCache = new Map();
    for (const p of mapInstance.players) {
      if (!p.socketId) continue;
      let nearest = null;
      let bestDist = Infinity;
      for (const b of areaBosses) {
        const d = Math.hypot(p.pos_x - b.x, p.pos_y - b.y);
        const engageRadius = (b.attackRange || 260) + 460;
        const hasDmg = Boolean(b.damageMap && b.damageMap.has(p.id));
        if ((d <= engageRadius || (hasDmg && d <= 1650)) && d < bestDist) {
          bestDist = d;
          nearest = b;
        }
      }
      if (!nearest) {
        if (p._lastAreaBossHudId) {
          p._lastAreaBossHudId = null;
          io.to(p.socketId).emit('area_boss_update', null);
        }
        continue;
      }
      p._lastAreaBossHudId = nearest.id;
      let payload = payloadCache.get(nearest.id);
      if (!payload) {
        payload = buildBossHudPayload(nearest, now);
        payloadCache.set(nearest.id, payload);
      }
      io.to(p.socketId).emit('area_boss_update', payload);
    }
  }

  function addPowEnergy(player, delta) {
    if (!player || delta <= 0) return player ? player.pow_energy || 0 : 0;
    const prev = Number(player.pow_energy) || 0;
    const next = clamp(prev + delta, 0, POW_MAX_ENERGY);
    player.pow_energy = next;
    if (next !== prev && player.socketId) {
      io.to(player.socketId).emit('pow_update', {
        pow_energy: next,
        max_pow: POW_MAX_ENERGY,
        gain: next - prev,
      });
    }
    return next;
  }

  function recordBossDamage(mapInstance, boss, player, dealtDamage) {
    const dmgMap = boss?.damageMap || mapInstance.bossDamageMap;
    if (!dmgMap || !player || dealtDamage <= 0) return;
    // Người chơi đã bị đồ sát tại Boss Thế Giới trong lượt Boss này bị tước quyền ghi BXH và nhận thưởng
    if (
      mapInstance.meta.isBossMap &&
      (boss?.disqualifiedPlayers?.has(player.id) ||
        (boss?.isWorldBoss && mapInstance.bossDisqualifiedPlayers?.has(player.id)))
    ) {
      return;
    }
    let entry = dmgMap.get(player.id);
    if (!entry) {
      entry = { id: player.id, username: player.username, damage: 0, player };
      dmgMap.set(player.id, entry);
    }
    entry.damage += dealtDamage;
    entry.username = player.username;
    entry.player = player;
  }

  function sendSnapshot(player) {
    const mapInstance = getMapInstance(player.map_id);
    if (player.cellIndex == null) return;

    const nearbyPlayers = [];
    const nearbyMonsters = [];
    const nearbyHerbs = [];
    const nearbyGroundItems = [];

    forEachPlayerInAOI(mapInstance, player.cellIndex, (other) => {
      nearbyPlayers.push(packPlayer(other));
    });
    forEachMonsterInAOI(mapInstance, player.cellIndex, (m) => {
      nearbyMonsters.push(packMonster(m));
    });
    forEachHerbInAOI(mapInstance, player.cellIndex, (h) => {
      nearbyHerbs.push(packHerb(h));
    });
    forEachGroundItemInAOI(mapInstance, player.cellIndex, (g) => {
      nearbyGroundItems.push(packGroundItem(g));
    });

    io.to(player.socketId).emit('aoi_snapshot', {
      map_id: mapInstance.meta.id,
      map: mapInstance.meta,
      zones: MAP_ZONES[mapInstance.meta.id] || null,
      players: nearbyPlayers,
      monsters: nearbyMonsters,
      herbs: nearbyHerbs,
      groundItems: nearbyGroundItems,
    });

    if (mapInstance.meta.isBossMap) {
      broadcastWorldBossState(mapInstance, Date.now(), player.socketId);
    } else if (mapInstance.meta.id === 'huyet_sat_bi_canh') {
      broadcastMapBossesList(mapInstance, Date.now(), player.socketId);
    }
  }

  function canPvpHit(mapInstance, attacker, victim) {
    if (!mapInstance || !attacker || !victim || attacker.id === victim.id) return false;
    const mapAllowsPvp = Boolean(mapInstance.meta.allowPk || mapInstance.meta.isBossMap);
    if (!mapAllowsPvp) return false;
    // Bắt buộc người tấn công phải đang Bật PK (pkMode === true); Hòa Bình chặn toàn bộ sát thương PvP (kể cả AoE & Aura)
    return Boolean(attacker.pkMode);
  }

  function setPkMode(player, enabled) {
    if (!player) return { ok: false, error: 'Người chơi không hợp lệ' };
    const mapInstance = instances.get(player.map_id);
    if (!mapInstance || (!mapInstance.meta.isBossMap && !mapInstance.meta.allowPk)) {
      return { ok: false, error: 'Khu vực này cấm PK! Chỉ có thể Bật/Tắt PK tại Huyết Sát Bí Cảnh hoặc Boss Thế Giới.' };
    }
    if (player.deadUntil && Date.now() < player.deadUntil) {
      return { ok: false, error: 'Đang trọng thương, không thể đổi trạng thái PK' };
    }
    player.pkMode = enabled === undefined ? !player.pkMode : Boolean(enabled);
    player.aoiDirty = true;
    if (player.cellIndex != null) {
      emitToAOIAtCell(mapInstance, player.cellIndex, 'aoi_sync', [packPlayer(player)]);
    }
    return { ok: true, pk_mode: player.pkMode };
  }

  function addPlayer(player) {
    const mapInstance = getMapInstance(player.map_id);
    player.map_id = mapInstance.meta.id;
    player.pos_x = clamp(Number(player.pos_x) || mapInstance.meta.spawnX, 0, mapInstance.meta.width);
    player.pos_y = clamp(Number(player.pos_y) || mapInstance.meta.spawnY, 0, mapInstance.meta.height);
    if (mapInstance.meta.allowPk) {
      if (player.pkMode === undefined) player.pkMode = true;
    } else if (!mapInstance.meta.isBossMap) {
      player.pkMode = false;
    } else if (player.pkMode === undefined) {
      player.pkMode = false;
    }
    player.targetX = player.pos_x;
    player.targetY = player.pos_y;
    player.isMoving = false;
    player.aoiDirty = false;
    player.cooldowns = player.cooldowns || {};
    player.shieldHp = player.shieldHp || 0;
    player.buffUntil = player.buffUntil || 0;
    player.speedBuffUntil = player.speedBuffUntil || 0;
    player.atkBuffUntil = player.atkBuffUntil || 0;
    player.deadUntil = player.deadUntil || 0;
    player.pow_energy = clamp(Number(player.pow_energy) || 0, 0, POW_MAX_ENERGY);
    player.gathering = null;

    const { index } = getCellCoordsForMap(mapInstance, player.pos_x, player.pos_y);
    player.cellIndex = index;

    mapInstance.players.add(player);
    mapInstance.cells[index].add(player);

    const packedSelf = [packPlayer(player)];
    emitToAOIAtCell(mapInstance, index, 'aoi_sync', packedSelf, player.id);
    sendSnapshot(player);
  }

  function removePlayer(player) {
    if (!player || player.cellIndex == null) return;
    cancelGathering(player);
    const mapInstance = instances.get(player.map_id);
    if (!mapInstance) return;

    const oldCellIndex = player.cellIndex;
    mapInstance.cells[oldCellIndex].delete(player);
    mapInstance.players.delete(player);
    player.cellIndex = null;
    player.isMoving = false;
    player.aoiDirty = false;

    emitToAOIAtCell(mapInstance, oldCellIndex, 'aoi_leave', [player.id]);
  }

  function setMoveTarget(player, targetX, targetY) {
    if (player.deadUntil && Date.now() < player.deadUntil) {
      return { ok: false, error: 'Đang trọng thương, chờ hồi sinh' };
    }
    const x = Number(targetX);
    const y = Number(targetY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { ok: false, error: 'Tọa độ di chuyển không hợp lệ' };
    }

    const mapInstance = getMapInstance(player.map_id);
    const clampedX = clamp(x, 0, mapInstance.meta.width);
    const clampedY = clamp(y, 0, mapInstance.meta.height);
    player.targetX = clampedX;
    player.targetY = clampedY;

    const dist = Math.hypot(clampedX - player.pos_x, clampedY - player.pos_y);
    if (dist > 1) {
      cancelGathering(player, 'Đã di chuyển nên hủy thu thập Linh Thảo');
      player.isMoving = true;
      player.aoiDirty = true;
    } else if (player.isMoving) {
      player.isMoving = false;
      player.aoiDirty = true;
    }

    return {
      ok: true,
      targetX: Math.round(clampedX),
      targetY: Math.round(clampedY),
    };
  }

  function changeMap(player, targetMapId, forceRespawn = false) {
    if (!forceRespawn && player.deadUntil && Date.now() < player.deadUntil) {
      return { ok: false, error: 'Đang trọng thương, không thể truyền tống' };
    }
    const nextMeta = MAPS[targetMapId];
    if (!nextMeta) {
      return { ok: false, error: 'Bản đồ không tồn tại' };
    }

    removePlayer(player);

    player.map_id = nextMeta.id;
    player.pos_x = nextMeta.spawnX;
    player.pos_y = nextMeta.spawnY;
    player.pkMode = Boolean(nextMeta.allowPk);
    player.last_online = Date.now();
    player.dirty = true;

    addPlayer(player);

    return {
      ok: true,
      map: nextMeta,
      map_id: nextMeta.id,
      pk_mode: Boolean(player.pkMode),
      pos_x: player.pos_x,
      pos_y: player.pos_y,
    };
  }

  function markDirty(player) {
    if (player && player.cellIndex != null) {
      player.aoiDirty = true;
    }
  }

  function startGatherHerb(player, herbId) {
    const now = Date.now();
    if (player.deadUntil && now < player.deadUntil) {
      return { ok: false, error: 'Đang trọng thương, không thể thu thập' };
    }
    const mapInstance = instances.get(player.map_id);
    if (!mapInstance) return { ok: false, error: 'Không tìm thấy bản đồ' };

    const herb = mapInstance.herbs.get(herbId);
    if (!herb || !herb.alive) {
      return { ok: false, error: 'Linh Thảo đã bị hái mất' };
    }

    const dist = Math.hypot(herb.x - player.pos_x, herb.y - player.pos_y);
    if (dist > GATHER_RANGE) {
      return { ok: false, error: 'Cần tiến lại gần Linh Thảo hơn để thu thập' };
    }

    player.isMoving = false;
    player.targetX = player.pos_x;
    player.targetY = player.pos_y;
    player.aoiDirty = true;

    player.gathering = {
      herbId: herb.id,
      itemId: herb.itemId,
      startedAt: now,
      endsAt: now + GATHER_DURATION_MS,
    };

    return {
      ok: true,
      herbId: herb.id,
      itemName: ITEMS[herb.itemId]?.name || herb.itemId,
      durationMs: GATHER_DURATION_MS,
    };
  }

  function applyAntiHealReflect(attacker, victim, now) {
    if (!attacker || !victim || attacker.id === victim.id) return;
    if (victim.equipped_robe !== 'dao_bao_6') return;
    if (attacker.deadUntil && now < attacker.deadUntil) return;
    attacker.antiHealUntil = now + ANTI_HEAL_DURATION_MS;
    if (attacker.socketId) {
      io.to(attacker.socketId).emit('anti_heal_debuff', {
        antiHealUntil: attacker.antiHealUntil,
        durationMs: ANTI_HEAL_DURATION_MS,
        sourceId: victim.id,
        sourceName: victim.username,
      });
    }
  }

  function applyDamageToPlayer(victim, rawDamage, killerName, now, attackerPlayer = null) {
    cancelGathering(victim, 'Bị tấn công làm gián đoạn vận công');

    let absorbed = 0;
    let remaining = rawDamage;
    if (victim.shieldHp > 0 && now < victim.buffUntil) {
      absorbed = Math.min(victim.shieldHp, remaining);
      victim.shieldHp -= absorbed;
      remaining -= absorbed;
    } else if (victim.shieldHp > 0 && now >= victim.buffUntil) {
      victim.shieldHp = 0;
    }

    victim.hp = Math.max(0, victim.hp - remaining);
    victim.last_online = now;
    victim.dirty = true;
    victim.aoiDirty = true;

    if (attackerPlayer && (remaining > 0 || absorbed > 0)) {
      applyAntiHealReflect(attackerPlayer, victim, now);
    }

    let killed = false;
    let disqualifiedFromBoss = false;
    if (victim.hp <= 0 && (!victim.deadUntil || now >= victim.deadUntil)) {
      killed = true;
      victim.hp = 0;
      victim.isMoving = false;
      victim.shieldHp = 0;
      victim.buffUntil = 0;
      victim.speedBuffUntil = 0;
      victim.atkBuffUntil = 0;
      victim.antiHealUntil = 0;
      victim.pkMode = false;
      victim.deadUntil = now + PLAYER_RESPAWN_MS;

      // Đồ sát người chơi trên bản đồ Boss Thế Giới: xóa sạch BXH & tước toàn bộ thưởng của cả 5 Boss lượt hiện tại
      if (attackerPlayer && attackerPlayer.id !== victim.id) {
        const deathMap = instances.get(victim.map_id);
        if (deathMap && deathMap.meta.isBossMap) {
          disqualifiedFromBoss = true;
          if (deathMap.bossDamageMap) deathMap.bossDamageMap.delete(victim.id);
          if (deathMap.bossDisqualifiedPlayers) deathMap.bossDisqualifiedPlayers.add(victim.id);
          for (const m of deathMap.monsters.values()) {
            if (!m.isBoss) continue;
            if (m.damageMap) m.damageMap.delete(victim.id);
            if (m.disqualifiedPlayers) m.disqualifiedPlayers.add(victim.id);
          }
          broadcastWorldBossState(deathMap, now);

          const pkMsg = `⚔️ ${attackerPlayer.username} đã đồ sát ${victim.username} tại Boss Thế Giới! ${victim.username} bị xóa khỏi BXH và mất toàn bộ phần thưởng!`;
          io.emit('world_chat', {
            userId: 0,
            username: 'Thiên Đạo Thông Báo',
            canh_gioi: 81,
            realmName: 'ĐỒ SÁT BOSS TG',
            sender: '[ĐỒ SÁT BOSS TG] Thiên Đạo Thông Báo',
            message: pkMsg,
            isSystem: true,
            isDivineAnnouncement: true,
            isBossPkKill: true,
            timestamp: now,
          });
          for (const p of deathMap.players) {
            if (p.socketId) {
              io.to(p.socketId).emit('boss_pk_alert', {
                message: pkMsg,
                killerId: attackerPlayer.id,
                killerName: attackerPlayer.username,
                victimId: victim.id,
                victimName: victim.username,
                timestamp: now,
              });
            }
          }
        }
      }

      io.to(victim.socketId).emit('player_died', {
        killerName,
        respawnInMs: PLAYER_RESPAWN_MS,
        respawnMapId: DEFAULT_MAP_ID,
        disqualifiedFromBoss,
      });
    }

    return { damage: remaining, absorbed, killed, disqualifiedFromBoss };
  }

  // Sinh 1-2 vật phẩm cường hóa / linh thạch rơi trên mặt đất quanh xác quái (biến mất sau 45s)
  function spawnGroundDrops(mapInstance, monster, now) {
    const dropCount = randInt(1, 2);
    const spawnedPacked = [];

    for (let i = 0; i < dropCount; i++) {
      const type = GROUND_LOOT_POOL[Math.floor(Math.random() * GROUND_LOOT_POOL.length)];
      const angle = Math.random() * Math.PI * 2;
      const dist = 24 + Math.random() * 34;
      const gx = clamp(Math.round(monster.x + Math.cos(angle) * dist), 80, mapInstance.meta.width - 80);
      const gy = clamp(Math.round(monster.y + Math.sin(angle) * dist), 80, mapInstance.meta.height - 80);
      const { index: cellIndex } = getCellCoordsForMap(mapInstance, gx, gy);

      const value =
        type === 'linh_thach'
          ? calcMobLinhThachDrop(monster.level)
          : type === 'heal_orb'
            ? Math.round(HEAL_ORB_RATIO * 100)
            : type === 'speed_scroll'
              ? Math.round(SPEED_SCROLL_BONUS * 100)
              : Math.round(ATK_PILL_BONUS * 100);

      const gItem = {
        id: `g_${nextGroundItemId++}`,
        type,
        x: gx,
        y: gy,
        value,
        cellIndex,
        createdAt: now,
        expiresAt: now + GROUND_ITEM_TTL_MS,
      };

      mapInstance.groundItems.push(gItem);
      mapInstance.groundItemCells[cellIndex].add(gItem);
      spawnedPacked.push(packGroundItem(gItem));
    }

    if (spawnedPacked.length > 0) {
      emitToAOIAtCell(mapInstance, monster.cellIndex, 'aoi_ground_items_sync', spawnedPacked);
    }
  }

  function handleBossKilled(mapInstance, boss, killer, now) {
    const respawnMs = boss.respawnMs || WORLD_BOSS_RESPAWN_MS;
    const baseTop1LT = boss.baseRewardLT || 50000;
    const dmgMap = boss.damageMap || mapInstance.bossDamageMap;

    boss.state = 'dead';
    boss.hp = 0;
    boss.aggroTargetId = null;
    boss.respawnAt = now + respawnMs;
    boss.aoiDirty = true;

    const disqualifiedSet =
      mapInstance.meta.isBossMap ? boss.disqualifiedPlayers || mapInstance.bossDisqualifiedPlayers : null;
    const allContributors = dmgMap
      ? [...dmgMap.values()].filter((e) => e.damage >= 1 && (!disqualifiedSet || !disqualifiedSet.has(e.id)))
      : [];
    allContributors.sort((a, b) => b.damage - a.damage || a.id - b.id);
    const totalDamage = allContributors.reduce((sum, e) => sum + e.damage, 0);
    const rewardedList = allContributors.slice(0, WORLD_BOSS_TOP_REWARD_LIMIT);

    const topDamagers = allContributors.slice(0, 5).map((e, idx) => ({
      rank: idx + 1,
      id: e.id,
      username: e.username,
      damage: e.damage,
      percent: totalDamage > 0 ? Number(((e.damage / totalDamage) * 100).toFixed(2)) : 0,
    }));
    if (boss.isWorldBoss) {
      mapInstance.lastTopDamagers = topDamagers;
    } else if (mapInstance.meta.isBossMap) {
      boss.lastTopDamagers = topDamagers;
    }

    // Boss Thế Giới: Đòn Kết Liễu (Last-Hit) chắc chắn nhận 1 trong 3 Thần Phẩm (33.3% mỗi món) trừ người bị tước thưởng PK; người khác nhận thưởng thường.
    // Boss Đại Yêu khu vực: giữ cơ chế thưởng Top 1 theo pool thường.
    const killerId = killer?.id || null;
    const killerName = killer?.username || 'Ẩn Danh';
    const killerEligible = Boolean(killerId && (!disqualifiedSet || !disqualifiedSet.has(killerId)));
    const rolledDivineEquip = boss.isWorldBoss && killerEligible ? rollDivineBossEquipment() : null;
    const rolledTop1Equip =
      !boss.isWorldBoss && rewardedList.length > 0
        ? rollBossEquipment(boss.equipPool || BOSS_TOP1_EQUIP_WEIGHTS)
        : null;
    const rewardSummaries = [];
    const offlineTasks = [];
    let top1EquipOutcome = null;
    let killerDivineGranted = false;

    const grantEquipToOnlinePlayer = (targetPlayer, equipObj) => {
      const owned = parseOwnedEquips(targetPlayer.owned_equips);
      if (owned.includes(equipObj.id)) {
        const convertedLt = equipObj.bossOnly
          ? Math.floor(equipObj.price * 0.1)
          : Math.floor(equipObj.price * 0.5);
        targetPlayer.owned_equips = [...new Set(owned)];
        return {
          convertedLt,
          grant: {
            equipId: equipObj.id,
            equipName: equipObj.name,
            rarity: equipObj.rarity,
            rarityName: RARITIES[equipObj.rarity]?.name || equipObj.rarity,
            isDivineLastHit: Boolean(equipObj.bossOnly),
            duplicateConverted: true,
            convertedLinhThach: convertedLt,
          },
        };
      }
      owned.push(equipObj.id);
      targetPlayer.owned_equips = [...new Set(owned)];
      return {
        convertedLt: 0,
        grant: {
          equipId: equipObj.id,
          equipName: equipObj.name,
          rarity: equipObj.rarity,
          rarityName: RARITIES[equipObj.rarity]?.name || equipObj.rarity,
          isDivineLastHit: Boolean(equipObj.bossOnly),
          duplicateConverted: false,
          convertedLinhThach: 0,
        },
      };
    };

    for (let idx = 0; idx < rewardedList.length; idx++) {
      const entry = rewardedList[idx];
      const rank = idx + 1;
      const share = totalDamage > 0 ? entry.damage / totalDamage : 0;
      const baseRewardLT = calcBossRewardLinhThach(rank, baseTop1LT);
      const tienNguyenQty = Math.max(1, Math.round(share * (boss.isWorldBoss ? 8 : 4)) + (rank <= 3 ? 4 - rank : 0));
      const trucCoQty = Math.max(1, Math.round(share * (boss.isWorldBoss ? 6 : 3)) + (rank === 1 ? 2 : 0));
      const tuKhiQty = Math.max(1, Math.round(share * (boss.isWorldBoss ? 10 : 5)));

      const onlinePlayer = activePlayers ? activePlayers.get(entry.id) : entry.player;
      const isOnline = Boolean(onlinePlayer && (!activePlayers || activePlayers.has(entry.id)));
      const equipForThisEntry = boss.isWorldBoss
        ? entry.id === killerId
          ? rolledDivineEquip
          : null
        : rank === 1
          ? rolledTop1Equip
          : null;

      if (isOnline && onlinePlayer) {
        let totalLtGain = baseRewardLT;
        let equipGrant = null;

        if (equipForThisEntry) {
          const outcome = grantEquipToOnlinePlayer(onlinePlayer, equipForThisEntry);
          totalLtGain += outcome.convertedLt;
          equipGrant = outcome.grant;
          top1EquipOutcome = { playerId: entry.id, username: entry.username, ...equipGrant };
          if (boss.isWorldBoss && entry.id === killerId) killerDivineGranted = true;
        }

        onlinePlayer.linh_thach += totalLtGain;
        addInventoryItem(onlinePlayer, 'tien_nguyen_dan', tienNguyenQty);
        addInventoryItem(onlinePlayer, 'truc_co_dan', trucCoQty);
        addInventoryItem(onlinePlayer, 'tu_khi_dan', tuKhiQty);
        onlinePlayer.last_online = now;
        onlinePlayer.dirty = true;

        if (dbStore) {
          dbStore
            .savePlayer(onlinePlayer)
            .then(() => {
              onlinePlayer.dirty = false;
            })
            .catch((err) => {
              console.error(`[BOSS REWARD] Lỗi lưu thưởng SQLite cho #${entry.id}:`, err);
            });
        }

        const summaryRow = {
          rank,
          id: entry.id,
          username: entry.username,
          damage: entry.damage,
          sharePercent: Number((share * 100).toFixed(2)),
          rewardLT: totalLtGain,
          baseRewardLT,
          equipReward: equipGrant,
          isKiller: entry.id === killerId,
          online: true,
        };
        rewardSummaries.push(summaryRow);

        if (onlinePlayer.socketId) {
          io.to(onlinePlayer.socketId).emit('world_boss_reward', {
            bossId: boss.id,
            bossName: boss.name,
            rank,
            damage: entry.damage,
            sharePercent: summaryRow.sharePercent,
            linh_thach_gain: totalLtGain,
            linh_thach: onlinePlayer.linh_thach,
            owned_equips: parseOwnedEquips(onlinePlayer.owned_equips),
            equipReward: equipGrant,
            items: [
              { itemId: 'tien_nguyen_dan', name: ITEMS.tien_nguyen_dan.name, qty: tienNguyenQty },
              { itemId: 'truc_co_dan', name: ITEMS.truc_co_dan.name, qty: trucCoQty },
              { itemId: 'tu_khi_dan', name: ITEMS.tu_khi_dan.name, qty: tuKhiQty },
            ],
            inventory: { ...onlinePlayer.inventory },
          });
        }
      } else {
        // Người chơi đánh Boss xong vừa thoát game: cộng thưởng thẳng vào SQLite (tự chuyển hóa nếu đã sở hữu)
        const summaryRow = {
          rank,
          id: entry.id,
          username: entry.username,
          damage: entry.damage,
          sharePercent: Number((share * 100).toFixed(2)),
          rewardLT: baseRewardLT,
          baseRewardLT,
          equipReward: equipForThisEntry
            ? {
                equipId: equipForThisEntry.id,
                equipName: equipForThisEntry.name,
                rarity: equipForThisEntry.rarity,
                rarityName: RARITIES[equipForThisEntry.rarity]?.name || equipForThisEntry.rarity,
                isDivineLastHit: Boolean(equipForThisEntry.bossOnly),
                duplicateConverted: false,
                convertedLinhThach: 0,
              }
            : null,
          isKiller: entry.id === killerId,
          online: false,
        };
        if (summaryRow.equipReward) {
          top1EquipOutcome = { playerId: entry.id, username: entry.username, ...summaryRow.equipReward };
          if (boss.isWorldBoss && entry.id === killerId) killerDivineGranted = true;
        }
        rewardSummaries.push(summaryRow);

        if (dbStore) {
          offlineTasks.push(
            (async () => {
              const user = await dbStore.getUserById(entry.id);
              if (!user) return;
              const inv = await dbStore.getUserInventory(entry.id);
              const offlinePlayer = {
                ...user,
                owned_equips: parseOwnedEquips(user.owned_equips),
                inventory: inv,
              };
              let totalLtGain = baseRewardLT;
              if (equipForThisEntry) {
                if (offlinePlayer.owned_equips.includes(equipForThisEntry.id)) {
                  totalLtGain += equipForThisEntry.bossOnly
                    ? Math.floor(equipForThisEntry.price * 0.1)
                    : Math.floor(equipForThisEntry.price * 0.5);
                } else {
                  offlinePlayer.owned_equips.push(equipForThisEntry.id);
                }
              }
              offlinePlayer.linh_thach += totalLtGain;
              addInventoryItem(offlinePlayer, 'tien_nguyen_dan', tienNguyenQty);
              addInventoryItem(offlinePlayer, 'truc_co_dan', trucCoQty);
              addInventoryItem(offlinePlayer, 'tu_khi_dan', tuKhiQty);
              offlinePlayer.last_online = now;
              await dbStore.savePlayer(offlinePlayer);
            })().catch((err) => {
              console.error(`[BOSS REWARD] Lỗi cộng thưởng offline SQLite cho #${entry.id}:`, err);
            })
          );
        }
      }
    }

    // Đảm bảo người tung đòn Kết Liễu Boss Thế Giới luôn nhận Thần Phẩm kể cả khi nằm ngoài Top 100 sát thương
    if (boss.isWorldBoss && rolledDivineEquip && killerId && !killerDivineGranted) {
      const killerOnline = (activePlayers && activePlayers.get(killerId)) || killer;
      if (killerOnline) {
        const outcome = grantEquipToOnlinePlayer(killerOnline, rolledDivineEquip);
        const bonusLt = outcome.convertedLt + 1000;
        killerOnline.linh_thach += bonusLt;
        addInventoryItem(killerOnline, 'tien_nguyen_dan', 2);
        killerOnline.last_online = now;
        killerOnline.dirty = true;
        if (dbStore) {
          dbStore.savePlayer(killerOnline).then(() => { killerOnline.dirty = false; }).catch(() => {});
        }
        top1EquipOutcome = { playerId: killerId, username: killerName, ...outcome.grant };
        if (killerOnline.socketId) {
          io.to(killerOnline.socketId).emit('world_boss_reward', {
            bossId: boss.id,
            bossName: boss.name,
            rank: rewardedList.length + 1,
            damage: 0,
            sharePercent: 0,
            linh_thach_gain: bonusLt,
            linh_thach: killerOnline.linh_thach,
            owned_equips: parseOwnedEquips(killerOnline.owned_equips),
            equipReward: outcome.grant,
            items: [{ itemId: 'tien_nguyen_dan', name: ITEMS.tien_nguyen_dan.name, qty: 2 }],
            inventory: { ...killerOnline.inventory },
          });
        }
      }
    }

    if (offlineTasks.length > 0) {
      Promise.allSettled(offlineTasks);
    }

    if (dmgMap) {
      dmgMap.clear();
    }

    const defeatedPayload = {
      bossId: boss.id,
      bossName: boss.name,
      killerId: killer?.id || null,
      killerName: killer?.username || 'Ẩn Danh',
      totalDamage,
      topDamagers,
      top1EquipReward: top1EquipOutcome,
      respawnInMs: respawnMs,
      timestamp: now,
    };

    const rewardsBroadcast = {
      bossId: boss.id,
      bossName: boss.name,
      killerId: killer?.id || null,
      killerName: killer?.username || 'Ẩn Danh',
      totalDamage,
      top1EquipReward: top1EquipOutcome,
      rewards: rewardSummaries,
      respawnInMs: respawnMs,
      timestamp: now,
    };

    const notifiedSockets = new Set();
    if (boss.isWorldBoss) {
      for (const p of mapInstance.players) {
        io.to(p.socketId).emit('world_boss_defeated', defeatedPayload);
        io.to(p.socketId).emit('boss_killed_rewards', rewardsBroadcast);
        notifiedSockets.add(p.socketId);
      }
    } else {
      forEachPlayerInAOI(mapInstance, boss.cellIndex, (p) => {
        io.to(p.socketId).emit('world_boss_defeated', defeatedPayload);
        io.to(p.socketId).emit('boss_killed_rewards', rewardsBroadcast);
        notifiedSockets.add(p.socketId);
      });
    }
    if (activePlayers) {
      for (const row of rewardSummaries) {
        const p = activePlayers.get(row.id);
        if (p && p.socketId && !notifiedSockets.has(p.socketId)) {
          io.to(p.socketId).emit('boss_killed_rewards', rewardsBroadcast);
        }
      }
    }

    // Cập nhật ngay trạng thái hồi sinh danh sách Boss cho người chơi trên map
    if (mapInstance.meta.isBossMap || mapInstance.meta.id === 'huyet_sat_bi_canh') {
      broadcastMapBossesList(mapInstance, now);
    }

    // Gửi thông báo toàn Server: Boss Thế Giới vinh danh đòn Kết Liễu nhận Thần Phẩm (World Chat đỏ rực + Banner toàn server)
    if (boss.isWorldBoss && top1EquipOutcome) {
      const divineMessage = `⚡ CHÚC MỪNG ${top1EquipOutcome.username} đã tung đòn KẾT LIỄU Boss Thế Giới, nhận được Thần Vật độc quyền: ${top1EquipOutcome.equipName}! ⚡`;
      io.emit('world_chat', {
        userId: 0,
        username: 'Thiên Đạo Thông Báo',
        canh_gioi: 81,
        realmName: 'THẦN VẬT XUẤT THẾ',
        sender: '[THẦN VẬT ĐỘC QUYỀN] Thiên Đạo Thông Báo',
        message: divineMessage,
        isSystem: true,
        isDivineAnnouncement: true,
        equipId: top1EquipOutcome.equipId,
        timestamp: now,
      });
      io.emit('divine_boss_announcement', {
        message: divineMessage,
        bossName: boss.name,
        killerId,
        killerName: top1EquipOutcome.username,
        equipId: top1EquipOutcome.equipId,
        equipName: top1EquipOutcome.equipName,
        rarity: top1EquipOutcome.rarity,
        rarityName: top1EquipOutcome.rarityName,
        timestamp: now,
      });
    } else if (top1EquipOutcome) {
      const top1Row = rewardSummaries[0];
      const equipNotice = top1EquipOutcome.duplicateConverted
        ? `[${top1EquipOutcome.rarityName}] ${top1EquipOutcome.equipName} (đã sở hữu, quy đổi +${top1EquipOutcome.convertedLinhThach.toLocaleString('en-US')} Linh Thạch)`
        : `[${top1EquipOutcome.rarityName}] ${top1EquipOutcome.equipName}`;
      io.emit('world_chat', {
        userId: 0,
        username: 'Thiên Đạo Thông Báo',
        canh_gioi: 81,
        realmName: `BOSS ${boss.zoneLabel.toUpperCase()}`,
        sender: '[ĐẠI YÊU BOSS] Thiên Đạo Thông Báo',
        message: `${boss.name} đã bị hạ gục! Quán quân ${top1EquipOutcome.username} nhận ${top1Row.rewardLT.toLocaleString('en-US')} Linh Thạch và chiến lợi phẩm ${equipNotice}!`,
        isSystem: true,
        timestamp: now,
      });
    }

    if (boss.isWorldBoss) {
      broadcastWorldBossState(mapInstance, now);
    }
  }

  function handleMonsterKilled(mapInstance, monster, killer, now) {
    if (monster.isBoss) {
      handleBossKilled(mapInstance, monster, killer, now);
      return;
    }

    monster.state = 'dead';
    monster.hp = 0;
    monster.aggroTargetId = null;
    monster.respawnAt = now + MONSTER_RESPAWN_MS;
    monster.aoiDirty = true;

    const linhThachGain = calcMobLinhThachDrop(monster.level);
    const tuViGain = calcMobTuViDrop(monster.level);
    const herbQty = randInt(monster.herbQtyMin || 1, monster.herbQtyMax || 2);

    killer.linh_thach += linhThachGain;
    killer.tu_vi += tuViGain;
    addInventoryItem(killer, monster.herbId, herbQty);

    const droppedItems = [
      {
        itemId: monster.herbId,
        name: ITEMS[monster.herbId]?.name || monster.herbId,
        qty: herbQty,
      },
    ];

    // Tinh anh vùng lõi (Khu 4) rớt thêm dược thảo / đan dược hiếm
    if (monster.rareHerbId && monster.rareHerbQty > 0) {
      addInventoryItem(killer, monster.rareHerbId, monster.rareHerbQty);
      droppedItems.push({
        itemId: monster.rareHerbId,
        name: ITEMS[monster.rareHerbId]?.name || monster.rareHerbId,
        qty: monster.rareHerbQty,
      });
    }

    killer.last_online = now;
    killer.dirty = true;

    io.to(killer.socketId).emit('loot_drop', {
      monsterId: monster.id,
      monsterName: monster.name,
      zone: monster.zone,
      level: monster.level,
      linh_thach_gain: linhThachGain,
      linh_thach: killer.linh_thach,
      tu_vi_gain: tuViGain,
      tu_vi: killer.tu_vi,
      items: droppedItems,
      inventory: { ...killer.inventory },
    });

    spawnGroundDrops(mapInstance, monster, now);
  }

  function castSkill(player, payload = {}) {
    const now = Date.now();
    if (player.deadUntil && now < player.deadUntil) {
      return { ok: false, error: 'Đang trọng thương, chờ hồi sinh' };
    }

    const skillId = Number(payload.skillId);
    const skill = SKILLS[skillId];
    if (!skill) {
      return { ok: false, error: 'Chiêu thức không tồn tại' };
    }

    player.cooldowns = player.cooldowns || {};
    const readyAt = player.cooldowns[skillId] || 0;
    if (now < readyAt) {
      return {
        ok: false,
        error: `${skill.name} đang hồi chiêu`,
        remainingMs: readyAt - now,
      };
    }

    const mapInstance = instances.get(player.map_id);
    if (!mapInstance || player.cellIndex == null) return { ok: false, error: 'Bản đồ không hợp lệ' };

    cancelGathering(player, 'Đã thi triển công pháp nên hủy thu thập');

    // Kỹ năng 3: Linh Thuẫn Hộ Thể
    if (skillId === 3) {
      player.cooldowns[3] = now + skill.cooldownMs;
      player.shieldHp = Math.round(player.max_hp * skill.shieldHpRatio);
      player.buffUntil = now + skill.durationMs;
      player.aoiDirty = true;

      emitToAOIAtCell(mapInstance, player.cellIndex, 'aoi_combat', {
        skillId: 3,
        attackerId: player.id,
        fromX: Math.round(player.pos_x),
        fromY: Math.round(player.pos_y),
        toX: Math.round(player.pos_x),
        toY: Math.round(player.pos_y),
        durationMs: skill.durationMs,
        shieldHp: player.shieldHp,
        hits: [],
        timestamp: now,
      });

      return {
        ok: true,
        skillId: 3,
        cooldownMs: skill.cooldownMs,
        shieldHp: player.shieldHp,
        durationMs: skill.durationMs,
      };
    }

    // Kỹ năng 1 & 2: Kiểm tra mục tiêu, bộ lọc (mob/boss/player) & luật Hòa Bình / Bật PK
    const targetFilter =
      payload.targetFilter === 'mob' || payload.targetFilter === 'boss' || payload.targetFilter === 'player'
        ? payload.targetFilter
        : null;
    if (payload.targetType === 'player' && !mapInstance.meta.allowPk && !mapInstance.meta.isBossMap) {
      return { ok: false, error: 'Khu vực này cấm PK! Chỉ có thể giao chiến tại Huyết Sát Bí Cảnh hoặc Boss Thế Giới.' };
    }
    if ((payload.targetType === 'player' || targetFilter === 'player') && !player.pkMode) {
      return { ok: false, error: 'Đang ở trạng thái Hòa Bình, chỉ có thể đánh Quái hoặc Boss!' };
    }

    let aimX = Number.isFinite(Number(payload.targetX)) ? Number(payload.targetX) : player.pos_x;
    let aimY = Number.isFinite(Number(payload.targetY)) ? Number(payload.targetY) : player.pos_y;
    let singleTarget = null;

    if (payload.targetType === 'monster' && payload.targetId && targetFilter !== 'player') {
      const m = mapInstance.monsters.get(payload.targetId);
      const matchesFilter =
        !targetFilter || (targetFilter === 'boss' ? Boolean(m?.isBoss) : !m?.isBoss);
      if (m && m.state !== 'dead' && matchesFilter) {
        const dist = Math.hypot(m.x - player.pos_x, m.y - player.pos_y);
        if (dist > skill.range) {
          return { ok: false, error: 'Mục tiêu vượt quá tầm thi triển' };
        }
        singleTarget = { type: 'monster', entity: m };
        aimX = m.x;
        aimY = m.y;
      }
    } else if (
      payload.targetType === 'player' &&
      payload.targetId &&
      (mapInstance.meta.allowPk || mapInstance.meta.isBossMap)
    ) {
      const targetPlayer = findPlayerByIdOnMap(mapInstance, Number(payload.targetId));
      if (targetPlayer && targetPlayer.id !== player.id) {
        if (!canPvpHit(mapInstance, player, targetPlayer)) {
          return {
            ok: false,
            error: 'Đang ở trạng thái Hòa Bình, chỉ có thể đánh Quái hoặc Boss!',
          };
        }
        if (targetPlayer.deadUntil && now < targetPlayer.deadUntil) {
          return { ok: false, error: 'Mục tiêu đang trọng thương, chờ hồi sinh' };
        }
        const dist = Math.hypot(targetPlayer.pos_x - player.pos_x, targetPlayer.pos_y - player.pos_y);
        if (dist > skill.range) {
          return { ok: false, error: 'Mục tiêu vượt quá tầm thi triển' };
        }
        singleTarget = { type: 'player', entity: targetPlayer };
        aimX = targetPlayer.pos_x;
        aimY = targetPlayer.pos_y;
      }
    }

    if (skillId === 1 && !singleTarget) {
      let bestDist = skill.range;
      if (targetFilter !== 'player') {
        forEachMonsterInAOI(mapInstance, player.cellIndex, (m) => {
          if (m.state === 'dead') return;
          if (targetFilter === 'mob' && m.isBoss) return;
          if (targetFilter === 'boss' && !m.isBoss) return;
          const d = Math.hypot(m.x - player.pos_x, m.y - player.pos_y);
          if (d <= bestDist) {
            bestDist = d;
            singleTarget = { type: 'monster', entity: m };
          }
        });
      }
      if (
        !singleTarget &&
        targetFilter !== 'mob' &&
        targetFilter !== 'boss' &&
        (mapInstance.meta.allowPk || mapInstance.meta.isBossMap)
      ) {
        forEachPlayerInAOI(mapInstance, player.cellIndex, (other) => {
          if (other.id === player.id || (other.deadUntil && now < other.deadUntil)) return;
          if (!canPvpHit(mapInstance, player, other)) return;
          const d = Math.hypot(other.pos_x - player.pos_x, other.pos_y - player.pos_y);
          if (d <= bestDist) {
            bestDist = d;
            singleTarget = { type: 'player', entity: other };
          }
        });
      }
      if (!singleTarget) {
        const emptyMsg =
          targetFilter === 'boss'
            ? 'Không có Boss trong tầm Ngự Kiếm'
            : targetFilter === 'player'
              ? 'Không có đối thủ trong tầm Ngự Kiếm'
              : 'Không có mục tiêu trong tầm Ngự Kiếm';
        return { ok: false, error: emptyMsg };
      }
      aimX = singleTarget.type === 'monster' ? singleTarget.entity.x : singleTarget.entity.pos_x;
      aimY = singleTarget.type === 'monster' ? singleTarget.entity.y : singleTarget.entity.pos_y;
    }

    if (skillId === 2) {
      const distToAim = Math.hypot(aimX - player.pos_x, aimY - player.pos_y);
      if (distToAim > skill.range) {
        const ratio = skill.range / distToAim;
        aimX = player.pos_x + (aimX - player.pos_x) * ratio;
        aimY = player.pos_y + (aimY - player.pos_y) * ratio;
      }
    }

    player.cooldowns[skillId] = now + skill.cooldownMs;

    // Áp dụng buff Cuồng Bạo Đan (+30% ATK trong 12 giây)
    const effectiveAtk =
      now < (player.atkBuffUntil || 0)
        ? Math.round(player.atk * (1 + ATK_PILL_BONUS))
        : player.atk;

    const hits = [];
    let powGainTotal = 0;

    if (skillId === 1 && singleTarget) {
      if (singleTarget.type === 'monster') {
        const m = singleTarget.entity;
        const baseDmg = calcDamage(effectiveAtk, m.def, skill.atkMult);
        const { damage: dmg, isCrit } = rollWeaponCrit(player, baseDmg, m);
        const actualDmg = Math.min(m.hp, dmg);
        m.hp = Math.max(0, m.hp - dmg);
        m.aoiDirty = true;
        if (m.isBoss) recordBossDamage(mapInstance, m, player, actualDmg);

        powGainTotal += POW_HIT_GAIN;
        let killed = false;
        if (m.hp <= 0) {
          killed = true;
          powGainTotal += POW_KILL_GAIN;
          handleMonsterKilled(mapInstance, m, player, now);
        } else {
          m.state = 'chase';
          m.aggroTargetId = player.id;
        }
        hits.push({
          targetType: 'monster',
          targetId: m.id,
          x: Math.round(m.x),
          y: Math.round(m.y),
          damage: dmg,
          isCrit,
          absorbed: 0,
          killed,
        });
      } else {
        const victim = singleTarget.entity;
        const baseRaw = calcDamage(effectiveAtk, victim.def, skill.atkMult);
        const { damage: raw, isCrit } = rollWeaponCrit(player, baseRaw);
        const res = applyDamageToPlayer(victim, raw, player.username, now, player);
        hits.push({
          targetType: 'player',
          targetId: victim.id,
          x: Math.round(victim.pos_x),
          y: Math.round(victim.pos_y),
          damage: res.damage,
          isCrit,
          absorbed: res.absorbed,
          killed: res.killed,
        });
      }
    } else if (skillId === 2) {
      const { index: aimCell } = getCellCoordsForMap(mapInstance, aimX, aimY);
      forEachMonsterInAOI(mapInstance, aimCell, (m) => {
        if (m.state === 'dead') return;
        if (Math.hypot(m.x - aimX, m.y - aimY) > skill.aoeRadius) return;
        const baseDmg = calcDamage(effectiveAtk, m.def, skill.atkMult);
        const { damage: dmg, isCrit } = rollWeaponCrit(player, baseDmg, m);
        const actualDmg = Math.min(m.hp, dmg);
        m.hp = Math.max(0, m.hp - dmg);
        m.aoiDirty = true;
        if (m.isBoss) recordBossDamage(mapInstance, m, player, actualDmg);

        powGainTotal += POW_HIT_GAIN;
        let killed = false;
        if (m.hp <= 0) {
          killed = true;
          powGainTotal += POW_KILL_GAIN;
          handleMonsterKilled(mapInstance, m, player, now);
        } else {
          m.state = 'chase';
          m.aggroTargetId = player.id;
        }
        hits.push({
          targetType: 'monster',
          targetId: m.id,
          x: Math.round(m.x),
          y: Math.round(m.y),
          damage: dmg,
          isCrit,
          absorbed: 0,
          killed,
        });
      });

      if (mapInstance.meta.allowPk || mapInstance.meta.isBossMap) {
        forEachPlayerInAOI(mapInstance, aimCell, (other) => {
          if (other.id === player.id || (other.deadUntil && now < other.deadUntil)) return;
          if (!canPvpHit(mapInstance, player, other)) return;
          if (Math.hypot(other.pos_x - aimX, other.pos_y - aimY) > skill.aoeRadius) return;
          const raw = calcDamage(effectiveAtk, other.def, skill.atkMult);
          const res = applyDamageToPlayer(other, raw, player.username, now, player);
          hits.push({
            targetType: 'player',
            targetId: other.id,
            x: Math.round(other.pos_x),
            y: Math.round(other.pos_y),
            damage: res.damage,
            absorbed: res.absorbed,
            killed: res.killed,
          });
        });
      }
    }

    if (powGainTotal > 0) {
      addPowEnergy(player, powGainTotal);
    }

    emitToAOIAtCell(mapInstance, player.cellIndex, 'aoi_combat', {
      skillId,
      attackerId: player.id,
      fromX: Math.round(player.pos_x),
      fromY: Math.round(player.pos_y),
      toX: Math.round(aimX),
      toY: Math.round(aimY),
      aoeRadius: skill.aoeRadius,
      hits,
      timestamp: now,
    });

    return {
      ok: true,
      skillId,
      cooldownMs: skill.cooldownMs,
      pow_energy: player.pow_energy || 0,
      hits,
    };
  }

  // Chiêu thức đặc biệt Pow [R]: tiêu hao 100 Nộ, gây 500% ATK xuyên giáp bán kính 350px & phát pow_dragon_strike
  function usePow(player, payload = {}) {
    const now = Date.now();
    if (player.deadUntil && now < player.deadUntil) {
      return { ok: false, error: 'Đang trọng thương, chờ hồi sinh' };
    }

    const currentPow = Number(player.pow_energy) || 0;
    if (currentPow < POW_MAX_ENERGY) {
      return {
        ok: false,
        error: `Chưa đủ Nộ khí để thi triển Pow (${currentPow}/${POW_MAX_ENERGY})`,
        pow_energy: currentPow,
      };
    }

    const mapInstance = instances.get(player.map_id);
    if (!mapInstance || player.cellIndex == null) {
      return { ok: false, error: 'Bản đồ không hợp lệ' };
    }

    cancelGathering(player, 'Đã thi triển tuyệt kỹ Pow nên hủy thu thập');

    let aimX = Number.isFinite(Number(payload.targetX)) ? Number(payload.targetX) : null;
    let aimY = Number.isFinite(Number(payload.targetY)) ? Number(payload.targetY) : null;

    if (payload.targetType === 'player' && payload.targetId) {
      const targetPlayer = findPlayerByIdOnMap(mapInstance, Number(payload.targetId));
      if (targetPlayer && canPvpHit(mapInstance, player, targetPlayer)) {
        aimX = targetPlayer.pos_x;
        aimY = targetPlayer.pos_y;
      }
    } else if (payload.targetId) {
      const targetMonster = mapInstance.monsters.get(payload.targetId);
      if (targetMonster && targetMonster.state !== 'dead') {
        aimX = targetMonster.x;
        aimY = targetMonster.y;
      }
    }

    if (aimX === null || aimY === null) {
      let nearest = null;
      let bestDist = POW_RANGE;
      const powFilter = payload.targetFilter;
      if (powFilter === 'player') {
        forEachPlayerInAOI(mapInstance, player.cellIndex, (other) => {
          if (other.id === player.id || other.hp <= 0 || (other.deadUntil && now < other.deadUntil)) return;
          if (!canPvpHit(mapInstance, player, other)) return;
          const d = Math.hypot(other.pos_x - player.pos_x, other.pos_y - player.pos_y);
          if (d <= bestDist) {
            bestDist = d;
            nearest = { x: other.pos_x, y: other.pos_y };
          }
        });
      } else {
        forEachMonsterInAOI(mapInstance, player.cellIndex, (m) => {
          if (m.state === 'dead') return;
          if (powFilter === 'mob' && m.isBoss) return;
          if (powFilter === 'boss' && !m.isBoss) return;
          const d = Math.hypot(m.x - player.pos_x, m.y - player.pos_y);
          if (d <= bestDist) {
            bestDist = d;
            nearest = m;
          }
        });
      }
      aimX = nearest ? nearest.x : player.pos_x;
      aimY = nearest ? nearest.y : player.pos_y;
    }

    const distToAim = Math.hypot(aimX - player.pos_x, aimY - player.pos_y);
    if (distToAim > POW_RANGE) {
      const ratio = POW_RANGE / distToAim;
      aimX = player.pos_x + (aimX - player.pos_x) * ratio;
      aimY = player.pos_y + (aimY - player.pos_y) * ratio;
    }
    aimX = clamp(aimX, 0, mapInstance.meta.width);
    aimY = clamp(aimY, 0, mapInstance.meta.height);

    // Đặt lại pow_energy = 0 ngay khi kích hoạt
    player.pow_energy = 0;
    io.to(player.socketId).emit('pow_update', {
      pow_energy: 0,
      max_pow: POW_MAX_ENERGY,
      gain: -POW_MAX_ENERGY,
    });

    const effectiveAtk =
      now < (player.atkBuffUntil || 0)
        ? Math.round(player.atk * (1 + ATK_PILL_BONUS))
        : player.atk;

    const hits = [];
    const { index: aimCell } = getCellCoordsForMap(mapInstance, aimX, aimY);
    forEachMonsterInAOI(mapInstance, aimCell, (m) => {
      if (m.state === 'dead') return;
      if (Math.hypot(m.x - aimX, m.y - aimY) > POW_RADIUS) return;

      let dmg = calcPowDamage(effectiveAtk, m.def);
      if (m.isWorldBoss) {
        const powBonus = getEquipmentBonuses(player.equipped_robe, player.equipped_sword, player.equipped_pet);
        if (powBonus.bossDamageBonus > 0) {
          dmg = Math.round(dmg * (1 + powBonus.bossDamageBonus));
        }
      }
      const actualDmg = Math.min(m.hp, dmg);
      m.hp = Math.max(0, m.hp - dmg);
      m.aoiDirty = true;
      if (m.isBoss) recordBossDamage(mapInstance, m, player, actualDmg);

      let killed = false;
      if (m.hp <= 0) {
        killed = true;
        handleMonsterKilled(mapInstance, m, player, now);
      } else {
        m.state = 'chase';
        m.aggroTargetId = player.id;
      }

      hits.push({
        targetType: 'monster',
        targetId: m.id,
        x: Math.round(m.x),
        y: Math.round(m.y),
        damage: dmg,
        armorPiercing: true,
        killed,
      });
    });

    if (mapInstance.meta.allowPk || mapInstance.meta.isBossMap) {
      forEachPlayerInAOI(mapInstance, aimCell, (other) => {
        if (other.id === player.id || other.hp <= 0 || (other.deadUntil && now < other.deadUntil)) return;
        if (!canPvpHit(mapInstance, player, other)) return;
        if (Math.hypot(other.pos_x - aimX, other.pos_y - aimY) > POW_RADIUS) return;
        const dmg = calcPowDamage(effectiveAtk, other.def);
        const res = applyDamageToPlayer(other, dmg, player.username, now, player);
        hits.push({
          targetType: 'player',
          targetId: other.id,
          x: Math.round(other.pos_x),
          y: Math.round(other.pos_y),
          damage: res.damage,
          absorbed: res.absorbed,
          armorPiercing: true,
          killed: res.killed,
        });
      });
    }

    const strikePacket = {
      attackerId: player.id,
      attackerName: player.username,
      attackerLevel: player.canh_gioi || 1,
      fromX: Math.round(player.pos_x),
      fromY: Math.round(player.pos_y),
      toX: Math.round(aimX),
      toY: Math.round(aimY),
      radius: POW_RADIUS,
      hits,
      timestamp: now,
    };

    // Phát sóng hiệu ứng Rồng (pow_dragon_strike) tới vùng lưới 3x3
    emitToAOIAtCell(mapInstance, player.cellIndex, 'pow_dragon_strike', strikePacket);

    return {
      ok: true,
      pow_energy: 0,
      radius: POW_RADIUS,
      hits,
    };
  }

  // Tuyệt Kỹ [F] biến hóa theo 6 bậc Cảnh Giới (Lv.1 -> Lv.82+)
  function useRealmSkill(player, payload = {}) {
    const now = Date.now();
    if (player.deadUntil && now < player.deadUntil) {
      return { ok: false, error: 'Đang trọng thương, chờ hồi sinh' };
    }
    if (player.stunUntil && now < player.stunUntil) {
      return { ok: false, error: 'Đang bị choáng, chưa thể thi triển tuyệt kỹ' };
    }

    const rSkill = getRealmSkillByLevel(player.canh_gioi);
    player.cooldowns = player.cooldowns || {};
    const readyAt = player.cooldowns.realm || 0;
    if (now < readyAt) {
      return {
        ok: false,
        error: `${rSkill.name} đang hồi chiêu`,
        remainingMs: readyAt - now,
      };
    }

    const mapInstance = instances.get(player.map_id);
    if (!mapInstance || player.cellIndex == null) {
      return { ok: false, error: 'Bản đồ không hợp lệ' };
    }

    const targetFilter =
      payload.targetFilter === 'mob' || payload.targetFilter === 'boss' || payload.targetFilter === 'player'
        ? payload.targetFilter
        : null;
    if ((payload.targetType === 'player' || targetFilter === 'player') && !player.pkMode) {
      return { ok: false, error: 'Đang ở trạng thái Hòa Bình, chỉ có thể đánh Quái hoặc Boss!' };
    }

    cancelGathering(player, 'Đã thi triển tuyệt kỹ Cảnh Giới nên hủy thu thập');

    let aimX = Number.isFinite(Number(payload.targetX)) ? Number(payload.targetX) : null;
    let aimY = Number.isFinite(Number(payload.targetY)) ? Number(payload.targetY) : null;
    let lockedSingle = null;

    if (payload.targetType === 'player' && payload.targetId) {
      const tp = findPlayerByIdOnMap(mapInstance, Number(payload.targetId));
      if (tp && canPvpHit(mapInstance, player, tp) && (!tp.deadUntil || now >= tp.deadUntil)) {
        aimX = tp.pos_x;
        aimY = tp.pos_y;
        lockedSingle = { type: 'player', entity: tp };
      }
    } else if (payload.targetId && targetFilter !== 'player') {
      const tm = mapInstance.monsters.get(payload.targetId);
      const okFilter = !targetFilter || (targetFilter === 'boss' ? Boolean(tm?.isBoss) : !tm?.isBoss);
      if (tm && tm.state !== 'dead' && okFilter) {
        aimX = tm.x;
        aimY = tm.y;
        lockedSingle = { type: 'monster', entity: tm };
      }
    }

    if (aimX === null || aimY === null) {
      let bestDist = rSkill.range;
      if (targetFilter === 'player') {
        forEachPlayerInAOI(mapInstance, player.cellIndex, (other) => {
          if (other.id === player.id || other.hp <= 0 || (other.deadUntil && now < other.deadUntil)) return;
          if (!canPvpHit(mapInstance, player, other)) return;
          const d = Math.hypot(other.pos_x - player.pos_x, other.pos_y - player.pos_y);
          if (d <= bestDist) {
            bestDist = d;
            lockedSingle = { type: 'player', entity: other };
          }
        });
      } else {
        forEachMonsterInAOI(mapInstance, player.cellIndex, (m) => {
          if (m.state === 'dead') return;
          if (targetFilter === 'mob' && m.isBoss) return;
          if (targetFilter === 'boss' && !m.isBoss) return;
          const d = Math.hypot(m.x - player.pos_x, m.y - player.pos_y);
          if (d <= bestDist) {
            bestDist = d;
            lockedSingle = { type: 'monster', entity: m };
          }
        });
      }
      aimX = lockedSingle
        ? lockedSingle.type === 'monster'
          ? lockedSingle.entity.x
          : lockedSingle.entity.pos_x
        : player.pos_x;
      aimY = lockedSingle
        ? lockedSingle.type === 'monster'
          ? lockedSingle.entity.y
          : lockedSingle.entity.pos_y
        : player.pos_y;
    }

    const distToAim = Math.hypot(aimX - player.pos_x, aimY - player.pos_y);
    if (distToAim > rSkill.range) {
      const ratio = rSkill.range / distToAim;
      aimX = player.pos_x + (aimX - player.pos_x) * ratio;
      aimY = player.pos_y + (aimY - player.pos_y) * ratio;
    }
    aimX = clamp(aimX, 0, mapInstance.meta.width);
    aimY = clamp(aimY, 0, mapInstance.meta.height);

    player.cooldowns.realm = now + rSkill.cooldownMs;

    const effectiveAtk =
      now < (player.atkBuffUntil || 0)
        ? Math.round(player.atk * (1 + ATK_PILL_BONUS))
        : player.atk;

    // Bậc 6 (Hồng Mông Khai Thiên): kích hoạt buff +20% Chí Mạng trong 5s trước khi tính sát thương
    let critBuffDurationMs = 0;
    if (rSkill.critBuffBonus && rSkill.critBuffMs) {
      player.critBuffBonus = rSkill.critBuffBonus;
      player.critBuffUntil = now + rSkill.critBuffMs;
      critBuffDurationMs = rSkill.critBuffMs;
    }

    const computeRealmHitDamage = (targetDef, targetObj = null) => {
      let base;
      if (rSkill.trueDamage) {
        base = Math.max(10, Math.round(effectiveAtk * rSkill.atkMult));
      } else {
        const effDef = rSkill.armorPenRatio
          ? Math.round((Number(targetDef) || 0) * (1 - rSkill.armorPenRatio))
          : Number(targetDef) || 0;
        base = calcDamage(effectiveAtk, effDef, rSkill.atkMult);
      }
      return rollWeaponCrit(player, base, targetObj);
    };

    const hits = [];
    let totalDamageDealt = 0;
    let powGainTotal = 0;
    const { index: aimCell } = getCellCoordsForMap(mapInstance, aimX, aimY);

    const hitMonster = (m) => {
      if (!m || m.state === 'dead' || m.hp <= 0) return;
      // Bậc 4 (Hư Không Đoạt Hồn): hút kéo quái thường về gần tâm vết nứt
      if (rSkill.pullToCenter && !m.isBoss) {
        const pdx = aimX - m.x;
        const pdy = aimY - m.y;
        const pd = Math.hypot(pdx, pdy);
        if (pd > 28) {
          const pull = Math.min(pd - 24, 150);
          m.x = clamp(m.x + (pdx / pd) * pull, 40, mapInstance.meta.width - 40);
          m.y = clamp(m.y + (pdy / pd) * pull, 40, mapInstance.meta.height - 40);
          const { index: newCell } = getCellCoordsForMap(mapInstance, m.x, m.y);
          if (newCell !== m.cellIndex) {
            handleMonsterCellTransition(mapInstance, m, m.cellIndex, newCell);
          }
        }
      }
      if (rSkill.slowMs) {
        m.slowUntil = Math.max(m.slowUntil || 0, now + rSkill.slowMs);
        m.slowRatio = rSkill.slowRatio || 0.3;
      }
      if (rSkill.stunMs && !m.isBoss) {
        m.stunUntil = Math.max(m.stunUntil || 0, now + rSkill.stunMs);
      }
      if (rSkill.burnTicks && rSkill.burnAtkRatio) {
        m.burn = {
          attackerId: player.id,
          attackerName: player.username,
          dmgPerTick: Math.max(5, Math.round(effectiveAtk * rSkill.burnAtkRatio)),
          ticksLeft: rSkill.burnTicks,
          nextTickAt: now + 1000,
        };
      }

      const { damage: dmg, isCrit } = computeRealmHitDamage(m.def, m);
      const actualDmg = Math.min(m.hp, dmg);
      m.hp = Math.max(0, m.hp - dmg);
      m.aoiDirty = true;
      totalDamageDealt += actualDmg;
      if (m.isBoss) recordBossDamage(mapInstance, m, player, actualDmg);

      powGainTotal += POW_HIT_GAIN;
      let killed = false;
      if (m.hp <= 0) {
        killed = true;
        powGainTotal += POW_KILL_GAIN;
        handleMonsterKilled(mapInstance, m, player, now);
      } else {
        m.state = 'chase';
        m.aggroTargetId = player.id;
      }
      hits.push({
        targetType: 'monster',
        targetId: m.id,
        x: Math.round(m.x),
        y: Math.round(m.y),
        damage: dmg,
        isCrit,
        trueDamage: Boolean(rSkill.trueDamage),
        stunned: Boolean(rSkill.stunMs && !m.isBoss),
        slowed: Boolean(rSkill.slowMs),
        burning: Boolean(rSkill.burnTicks),
        killed,
      });
    };

    const hitPlayer = (other) => {
      if (!other || other.id === player.id || other.hp <= 0 || (other.deadUntil && now < other.deadUntil)) return;
      if (!canPvpHit(mapInstance, player, other)) return;
      if (rSkill.pullToCenter) {
        const pdx = aimX - other.pos_x;
        const pdy = aimY - other.pos_y;
        const pd = Math.hypot(pdx, pdy);
        if (pd > 28) {
          const pull = Math.min(pd - 24, 130);
          other.pos_x = clamp(other.pos_x + (pdx / pd) * pull, 40, mapInstance.meta.width - 40);
          other.pos_y = clamp(other.pos_y + (pdy / pd) * pull, 40, mapInstance.meta.height - 40);
          other.isMoving = false;
          other.aoiDirty = true;
        }
      }
      if (rSkill.slowMs) {
        other.slowUntil = Math.max(other.slowUntil || 0, now + rSkill.slowMs);
        other.slowRatio = rSkill.slowRatio || 0.3;
      }
      if (rSkill.stunMs) {
        other.stunUntil = Math.max(other.stunUntil || 0, now + rSkill.stunMs);
        other.isMoving = false;
      }
      if (rSkill.burnTicks && rSkill.burnAtkRatio) {
        other.burn = {
          attackerId: player.id,
          attackerName: player.username,
          dmgPerTick: Math.max(5, Math.round(effectiveAtk * rSkill.burnAtkRatio)),
          ticksLeft: rSkill.burnTicks,
          nextTickAt: now + 1000,
        };
      }
      const { damage: raw, isCrit } = computeRealmHitDamage(other.def, null);
      const res = applyDamageToPlayer(other, raw, player.username, now, player);
      totalDamageDealt += res.damage;
      hits.push({
        targetType: 'player',
        targetId: other.id,
        x: Math.round(other.pos_x),
        y: Math.round(other.pos_y),
        damage: res.damage,
        isCrit,
        absorbed: res.absorbed,
        trueDamage: Boolean(rSkill.trueDamage),
        stunned: Boolean(rSkill.stunMs),
        slowed: Boolean(rSkill.slowMs),
        burning: Boolean(rSkill.burnTicks),
        killed: res.killed,
      });
    };

    if (rSkill.singleFocused && lockedSingle) {
      if (lockedSingle.type === 'monster') hitMonster(lockedSingle.entity);
      else hitPlayer(lockedSingle.entity);
    } else {
      if (targetFilter !== 'player') {
        forEachMonsterInAOI(mapInstance, aimCell, (m) => {
          if (m.state === 'dead' || m.hp <= 0) return;
          if (targetFilter === 'mob' && m.isBoss) return;
          if (targetFilter === 'boss' && !m.isBoss) return;
          if (Math.hypot(m.x - aimX, m.y - aimY) > rSkill.aoeRadius) return;
          hitMonster(m);
        });
      }
      if (mapInstance.meta.allowPk || mapInstance.meta.isBossMap) {
        forEachPlayerInAOI(mapInstance, aimCell, (other) => {
          if (Math.hypot(other.pos_x - aimX, other.pos_y - aimY) > rSkill.aoeRadius) return;
          hitPlayer(other);
        });
      }
    }

    // Bậc 4 (Hư Không Đoạt Hồn): hồi HP bằng 8% tổng sát thương gây ra (áp dụng anti-heal nếu có)
    let healAmt = 0;
    if (rSkill.lifestealRatio && totalDamageDealt > 0 && player.hp > 0) {
      const rawHeal = Math.max(1, Math.round(totalDamageDealt * rSkill.lifestealRatio));
      healAmt = applyAntiHealReduction(player, rawHeal, now);
      if (healAmt > 0) {
        player.hp = Math.min(player.max_hp, player.hp + healAmt);
        player.aoiDirty = true;
        player.dirty = true;
      }
    }

    if (powGainTotal > 0) {
      addPowEnergy(player, powGainTotal);
    }

    const vfxPacket = {
      realmTier: rSkill.tier,
      skillId: rSkill.id,
      skillName: rSkill.name,
      attackerId: player.id,
      attackerName: player.username,
      attackerLevel: player.canh_gioi || 1,
      fromX: Math.round(player.pos_x),
      fromY: Math.round(player.pos_y),
      toX: Math.round(aimX),
      toY: Math.round(aimY),
      radius: rSkill.aoeRadius,
      hits,
      healAmt,
      critBuffDurationMs,
      timestamp: now,
    };

    // Phát sự kiện tuyệt kỹ Cảnh Giới tới toàn bộ người chơi trong cùng bản đồ
    for (const p of mapInstance.players) {
      if (p.socketId) {
        io.to(p.socketId).emit('realm_skill_vfx', vfxPacket);
      }
    }

    return {
      ok: true,
      realmTier: rSkill.tier,
      skillId: rSkill.id,
      skillName: rSkill.name,
      cooldownMs: rSkill.cooldownMs,
      pow_energy: player.pow_energy || 0,
      hp: player.hp,
      max_hp: player.max_hp,
      healAmt,
      critBuffDurationMs,
      hits,
    };
  }

  function handlePlayerCellTransition(mapInstance, player, oldCellIndex, newCellIndex) {
    if (!mapInstance || newCellIndex == null || !mapInstance.cells[newCellIndex]) return;
    if (oldCellIndex != null && mapInstance.cells[oldCellIndex]) {
      mapInstance.cells[oldCellIndex].delete(player);
    }
    mapInstance.cells[newCellIndex].add(player);
    player.cellIndex = newCellIndex;

    const oldNeighbors = (oldCellIndex != null && mapInstance.neighborCells[oldCellIndex]) || [];
    const newNeighbors = mapInstance.neighborCells[newCellIndex] || [];

    const leftPlayerIds = [];
    const leftMonsterIds = [];
    const leftHerbIds = [];
    const leftGroundIds = [];
    const leaveSelf = [player.id];

    for (let i = 0; i < oldNeighbors.length; i++) {
      const cellIdx = oldNeighbors[i];
      if (!newNeighbors.includes(cellIdx)) {
        for (const other of mapInstance.cells[cellIdx]) {
          if (other.id === player.id) continue;
          leftPlayerIds.push(other.id);
          io.to(other.socketId).emit('aoi_leave', leaveSelf);
        }
        for (const m of mapInstance.monsterCells[cellIdx]) leftMonsterIds.push(m.id);
        for (const h of mapInstance.herbCells[cellIdx]) leftHerbIds.push(h.id);
        for (const g of mapInstance.groundItemCells[cellIdx]) leftGroundIds.push(g.id);
      }
    }
    if (leftPlayerIds.length > 0) io.to(player.socketId).emit('aoi_leave', leftPlayerIds);
    if (leftMonsterIds.length > 0) io.to(player.socketId).emit('aoi_monsters_leave', leftMonsterIds);
    if (leftHerbIds.length > 0) io.to(player.socketId).emit('aoi_herbs_leave', leftHerbIds);
    if (leftGroundIds.length > 0) io.to(player.socketId).emit('aoi_ground_items_leave', leftGroundIds);

    const enteredPlayers = [];
    const enteredMonsters = [];
    const enteredHerbs = [];
    const enteredGround = [];

    for (let i = 0; i < newNeighbors.length; i++) {
      const cellIdx = newNeighbors[i];
      if (!oldNeighbors.includes(cellIdx)) {
        for (const other of mapInstance.cells[cellIdx]) {
          if (other.id === player.id) continue;
          enteredPlayers.push(packPlayer(other));
        }
        for (const m of mapInstance.monsterCells[cellIdx]) enteredMonsters.push(packMonster(m));
        for (const h of mapInstance.herbCells[cellIdx]) enteredHerbs.push(packHerb(h));
        for (const g of mapInstance.groundItemCells[cellIdx]) enteredGround.push(packGroundItem(g));
      }
    }
    if (enteredPlayers.length > 0) io.to(player.socketId).emit('aoi_sync', enteredPlayers);
    if (enteredMonsters.length > 0) io.to(player.socketId).emit('aoi_monsters_sync', enteredMonsters);
    if (enteredHerbs.length > 0) io.to(player.socketId).emit('aoi_herbs_sync', enteredHerbs);
    if (enteredGround.length > 0) io.to(player.socketId).emit('aoi_ground_items_sync', enteredGround);
  }

  function handleMonsterCellTransition(mapInstance, monster, oldCellIndex, newCellIndex) {
    if (!mapInstance || newCellIndex == null || !mapInstance.monsterCells[newCellIndex]) return;
    if (oldCellIndex != null && mapInstance.monsterCells[oldCellIndex]) {
      mapInstance.monsterCells[oldCellIndex].delete(monster);
    }
    mapInstance.monsterCells[newCellIndex].add(monster);
    monster.cellIndex = newCellIndex;

    const oldNeighbors = (oldCellIndex != null && mapInstance.neighborCells[oldCellIndex]) || [];
    const newNeighbors = mapInstance.neighborCells[newCellIndex] || [];
    const leaveId = [monster.id];

    for (let i = 0; i < oldNeighbors.length; i++) {
      const cellIdx = oldNeighbors[i];
      if (!newNeighbors.includes(cellIdx)) {
        for (const p of mapInstance.cells[cellIdx]) {
          io.to(p.socketId).emit('aoi_monsters_leave', leaveId);
        }
      }
    }
  }

  function stepMonsters(mapInstance, dt, now) {
    const dirtyMonsters = [];
    const mapW = mapInstance.meta.width;
    const mapH = mapInstance.meta.height;
    const mapCx = mapW / 2;
    const mapCy = mapH / 2;

    for (const m of mapInstance.monsters.values()) {
      if (m.state !== 'dead' && m.burn && m.burn.ticksLeft > 0 && now >= m.burn.nextTickAt) {
        m.burn.ticksLeft -= 1;
        m.burn.nextTickAt = now + 1000;
        const burnDmg = m.burn.dmgPerTick;
        const actualBurn = Math.min(m.hp, burnDmg);
        m.hp = Math.max(0, m.hp - burnDmg);
        m.aoiDirty = true;
        const burnAttacker = (activePlayers && activePlayers.get(m.burn.attackerId)) || null;
        if (m.isBoss && burnAttacker) recordBossDamage(mapInstance, m, burnAttacker, actualBurn);
        if (m.hp <= 0) {
          m.burn = null;
          handleMonsterKilled(mapInstance, m, burnAttacker, now);
        }
        emitToAOIAtCell(mapInstance, m.cellIndex, 'realm_skill_burn_tick', {
          targetType: 'monster',
          targetId: m.id,
          x: Math.round(m.x),
          y: Math.round(m.y),
          damage: burnDmg,
          timestamp: now,
        });
        if (m.state === 'dead') {
          dirtyMonsters.push(m);
          continue;
        }
      }

      if (m.state === 'dead') {
        if (now >= m.respawnAt) {
          m.state = 'patrol';
          m.hp = m.maxHp;
          m.x = m.homeX;
          m.y = m.homeY;
          m.targetX = m.homeX;
          m.targetY = m.homeY;
          m.aggroTargetId = null;
          m.nextPatrolAt = now + randInt(2000, 4500);
          if (m.isBoss) {
            if (m.damageMap) m.damageMap.clear();
            if (m.disqualifiedPlayers) m.disqualifiedPlayers.clear();
            if (m.lastTopDamagers) m.lastTopDamagers = [];
            if (m.isWorldBoss) {
              mapInstance.lastTopDamagers = [];
              if (mapInstance.bossDamageMap) mapInstance.bossDamageMap.clear();
              if (mapInstance.bossDisqualifiedPlayers) mapInstance.bossDisqualifiedPlayers.clear();
            }
          }
          const { index: homeCell } = getCellCoordsForMap(mapInstance, m.x, m.y);
          if (homeCell !== m.cellIndex) {
            handleMonsterCellTransition(mapInstance, m, m.cellIndex, homeCell);
          }
          m.aoiDirty = true;
          if (mapInstance.meta.isBossMap) {
            broadcastWorldBossState(mapInstance, now);
          } else if (m.isBoss && mapInstance.meta.id === 'huyet_sat_bi_canh') {
            broadcastMapBossesList(mapInstance, now);
          }
        }
      } else if (m.isBoss) {
        // AI Boss (Boss Thế Giới trung tâm, 4 Tứ Linh Boss ở 4 góc & 4 Boss Đại Yêu Huyết Sát):
        // - CHỈ gây sát thương cho người chơi đứng TRONG vòng tầm đánh (dist <= attackRange)
        // - Kể cả Top 1 sát thương nếu đã rời ra NGOÀI vòng attackRange thì KHÔNG bị sát thương nữa
        const aggroLim = m.aggroRadius || 540;
        const leashLim = m.leashRadius || 420;
        const aliveCandidates = [];
        for (const p of mapInstance.players) {
          if (p.hp <= 0 || (p.deadUntil && now < p.deadUntil)) continue;
          const dHome = Math.hypot(p.pos_x - m.homeX, p.pos_y - m.homeY);
          const dBoss = Math.hypot(p.pos_x - m.x, p.pos_y - m.y);
          const hasDamaged = Boolean(m.damageMap && m.damageMap.has(p.id));
          if (dBoss <= aggroLim || dHome <= aggroLim || (m.isWorldBoss && hasDamaged && dHome <= 950)) {
            aliveCandidates.push(p);
          }
        }

        if (aliveCandidates.length > 0) {
          const getDmg = (p) => m.damageMap?.get(p.id)?.damage || 0;
          aliveCandidates.sort(
            (a, b) =>
              getDmg(b) - getDmg(a) ||
              Math.hypot(a.pos_x - m.x, a.pos_y - m.y) - Math.hypot(b.pos_x - m.x, b.pos_y - m.y) ||
              a.id - b.id
          );

          const chaseTarget = aliveCandidates[0];
          const distToChase = Math.hypot(chaseTarget.pos_x - m.x, chaseTarget.pos_y - m.y);
          m.state = 'chase';
          m.aggroTargetId = chaseTarget.id;

          if (distToChase > 150 && Math.hypot(m.x - m.homeX, m.y - m.homeY) < leashLim) {
            const dx = chaseTarget.pos_x - m.x;
            const dy = chaseTarget.pos_y - m.y;
            const step = m.speed * dt;
            const ratio = Math.min(1, step / distToChase);
            m.x = clamp(m.x + dx * ratio, 200, mapW - 200);
            m.y = clamp(m.y + dy * ratio, 200, mapH - 200);
            m.aoiDirty = true;
            const { index: newCell } = getCellCoordsForMap(mapInstance, m.x, m.y);
            if (newCell !== m.cellIndex) {
              handleMonsterCellTransition(mapInstance, m, m.cellIndex, newCell);
            }
          }

          const atkRange = m.attackRange || WORLD_BOSS_ATTACK_RANGE;
          const timeSinceLastAtk = now - m.lastAttackAt;

          // Cảnh báo vòng tròn đỏ gắt co bóp 0.7s trước khi Boss ra chiêu diện rộng
          if (
            m.lastAttackAt > 0 &&
            timeSinceLastAtk >= WORLD_BOSS_ATTACK_INTERVAL_MS - BOSS_TELEGRAPH_LEAD_MS &&
            timeSinceLastAtk < WORLD_BOSS_ATTACK_INTERVAL_MS &&
            m.telegraphedForAt !== m.lastAttackAt
          ) {
            const hasAnyInRange = aliveCandidates.some(
              (p) => Math.hypot(p.pos_x - m.x, p.pos_y - m.y) <= atkRange
            );
            if (hasAnyInRange) {
              m.telegraphedForAt = m.lastAttackAt;
              const telegraphPacket = {
                bossId: m.id,
                bossStyle: m.bossStyle || (m.isWorldBoss ? 'world' : 'area'),
                bossX: Math.round(m.x),
                bossY: Math.round(m.y),
                attackRange: atkRange,
                strikeAt: m.lastAttackAt + WORLD_BOSS_ATTACK_INTERVAL_MS,
              };
              if (m.isWorldBoss) {
                for (const p of mapInstance.players) {
                  io.to(p.socketId).emit('boss_telegraph', telegraphPacket);
                }
              } else {
                emitToAOIAtCell(mapInstance, m.cellIndex, 'boss_telegraph', telegraphPacket);
              }
            }
          }

          if (timeSinceLastAtk >= WORLD_BOSS_ATTACK_INTERVAL_MS) {
            // Quét toàn bộ người chơi tham chiến: ngoài vòng an toàn (Né), trong vòng chịu sát thương phân tầng Top Dame
            const inRangePlayers = [];
            const dodged = [];
            for (const p of aliveCandidates) {
              const distP = Math.hypot(p.pos_x - m.x, p.pos_y - m.y);
              if (distP <= atkRange) {
                inRangePlayers.push(p);
              } else if (
                (m.damageMap && m.damageMap.has(p.id)) ||
                distP <= atkRange + 380
              ) {
                dodged.push({
                  targetId: p.id,
                  x: Math.round(p.pos_x),
                  y: Math.round(p.pos_y),
                  label: 'Né - Ngoài tầm',
                });
              }
            }

            if (inRangePlayers.length > 0) {
              m.lastAttackAt = now;
              // Xếp hạng sát thương toàn bộ người chơi đã gây dame lên Boss
              const dmgSorted = m.damageMap
                ? [...m.damageMap.values()].filter((e) => e.damage > 0)
                : [];
              dmgSorted.sort((a, b) => b.damage - a.damage || a.id - b.id);
              const rankByUserId = new Map();
              for (let r = 0; r < dmgSorted.length; r++) {
                rankByUserId.set(dmgSorted[r].id, r + 1);
              }

              const primaryTarget = inRangePlayers[0];
              const hits = [];

              for (let idx = 0; idx < inRangePlayers.length; idx++) {
                const p = inRangePlayers[idx];
                // Boss Tứ Linh: xếp hạng theo tổng dame toàn trận (Top 1=100%, Top 2-10=75%, Top 11+=50%)
                // Boss Thế Giới: xếp hạng trên người đứng trong vòng (đảm bảo khi Top 1 ra ngoài, người kế tiếp gánh 100%)
                const dameRank = m.isFourBeast ? (rankByUserId.get(p.id) || null) : idx + 1;
                const tier = getBossTierDamageProfile(dameRank);
                const rawFull = calcBossDamage(m.atk, p.def, 1.05);
                const rawFinal = Math.max(1, Math.round(rawFull * tier.multiplier));
                const res = applyDamageToPlayer(p, rawFinal, m.name, now);
                hits.push({
                  targetType: 'player',
                  targetId: p.id,
                  rank: dameRank,
                  role: tier.role,
                  multiplier: tier.multiplier,
                  tierLabel: tier.tierLabel,
                  x: Math.round(p.pos_x),
                  y: Math.round(p.pos_y),
                  damage: res.damage,
                  absorbed: res.absorbed,
                  killed: res.killed,
                });
              }

              const vfxPacket = {
                bossId: m.id,
                bossStyle: m.bossStyle || (m.isWorldBoss ? 'world' : 'area'),
                bossName: m.name,
                bossX: Math.round(m.x),
                bossY: Math.round(m.y),
                attackRange: atkRange,
                top1Id: primaryTarget.id,
                top1Name: primaryTarget.username,
                top1X: Math.round(primaryTarget.pos_x),
                top1Y: Math.round(primaryTarget.pos_y),
                hits,
                dodged,
                timestamp: now,
              };

              if (m.isWorldBoss) {
                for (const p of mapInstance.players) {
                  io.to(p.socketId).emit('boss_attack_vfx', vfxPacket);
                }
              } else {
                emitToAOIAtCell(mapInstance, m.cellIndex, 'boss_attack_vfx', vfxPacket);
              }

              emitToAOIAtCell(mapInstance, m.cellIndex, 'aoi_combat', {
                skillId: 0,
                isBossAoe: true,
                attackerId: m.id,
                fromX: Math.round(m.x),
                fromY: Math.round(m.y),
                toX: Math.round(primaryTarget.pos_x),
                toY: Math.round(primaryTarget.pos_y),
                aoeRadius: atkRange,
                top1Id: primaryTarget.id,
                hits,
                timestamp: now,
              });
            }
          }
        } else if (Math.hypot(m.x - m.homeX, m.y - m.homeY) > 6) {
          m.state = 'patrol';
          m.aggroTargetId = null;
          const dx = m.homeX - m.x;
          const dy = m.homeY - m.y;
          const dist = Math.hypot(dx, dy);
          const step = m.speed * 0.6 * dt;
          if (dist <= step) {
            m.x = m.homeX;
            m.y = m.homeY;
          } else {
            m.x += (dx / dist) * step;
            m.y += (dy / dist) * step;
          }
          m.aoiDirty = true;
          const { index: newCell } = getCellCoordsForMap(mapInstance, m.x, m.y);
          if (newCell !== m.cellIndex) {
            handleMonsterCellTransition(mapInstance, m, m.cellIndex, newCell);
          }
        } else {
          m.state = 'patrol';
          m.aggroTargetId = null;
        }
      } else if (m.state === 'chase') {
        if (m.stunUntil && now < m.stunUntil) {
          if (m.aoiDirty) {
            dirtyMonsters.push(m);
            m.aoiDirty = false;
          }
          continue;
        }
        const target = findPlayerByIdOnMap(mapInstance, m.aggroTargetId);
        const targetDead = !target || (target.deadUntil && now < target.deadUntil);
        const distFromHome = Math.hypot(m.x - m.homeX, m.y - m.homeY);
        const distFromCenter = Math.hypot(m.x - mapCx, m.y - mapCy);
        const outOfZone =
          m.zoneMinR != null &&
          (distFromCenter < m.zoneMinR - 180 || distFromCenter > m.zoneMaxR + 180);

        if (targetDead || distFromHome > 580 || outOfZone) {
          m.state = 'patrol';
          m.aggroTargetId = null;
          m.targetX = m.homeX;
          m.targetY = m.homeY;
          m.hp = m.maxHp;
          m.aoiDirty = true;
        } else {
          const dx = target.pos_x - m.x;
          const dy = target.pos_y - m.y;
          const dist = Math.hypot(dx, dy);

          if (dist <= (m.attackRange || MONSTER_ATTACK_RANGE)) {
            if (now - m.lastAttackAt >= 1350) {
              m.lastAttackAt = now;
              const raw = calcDamage(m.atk, target.def, 1);
              const res = applyDamageToPlayer(target, raw, m.name, now);
              emitToAOIAtCell(mapInstance, m.cellIndex, 'aoi_combat', {
                skillId: 0,
                attackerId: m.id,
                fromX: Math.round(m.x),
                fromY: Math.round(m.y),
                toX: Math.round(target.pos_x),
                toY: Math.round(target.pos_y),
                hits: [
                  {
                    targetType: 'player',
                    targetId: target.id,
                    x: Math.round(target.pos_x),
                    y: Math.round(target.pos_y),
                    damage: res.damage,
                    absorbed: res.absorbed,
                    killed: res.killed,
                  },
                ],
                timestamp: now,
              });
            }
          } else {
            const slowMult = m.slowUntil && now < m.slowUntil ? 1 - (m.slowRatio || 0.3) : 1;
            const step = m.speed * slowMult * dt;
            const ratio = Math.min(1, step / dist);
            m.x = clamp(m.x + dx * ratio, 0, mapW);
            m.y = clamp(m.y + dy * ratio, 0, mapH);
            m.aoiDirty = true;
            const { index: newCell } = getCellCoordsForMap(mapInstance, m.x, m.y);
            if (newCell !== m.cellIndex) {
              handleMonsterCellTransition(mapInstance, m, m.cellIndex, newCell);
            }
          }
        }
      } else {
        const dx = m.targetX - m.x;
        const dy = m.targetY - m.y;
        const dist = Math.hypot(dx, dy);

        if (dist > 3) {
          const step = m.speed * 0.42 * dt;
          if (dist <= step) {
            m.x = m.targetX;
            m.y = m.targetY;
          } else {
            m.x = clamp(m.x + (dx / dist) * step, 0, mapW);
            m.y = clamp(m.y + (dy / dist) * step, 0, mapH);
          }
          m.aoiDirty = true;
          const { index: newCell } = getCellCoordsForMap(mapInstance, m.x, m.y);
          if (newCell !== m.cellIndex) {
            handleMonsterCellTransition(mapInstance, m, m.cellIndex, newCell);
          }
        } else if (now >= m.nextPatrolAt) {
          // Tuần tra cố định bên trong ranh giới khu vực [zoneMinR, zoneMaxR] của quái
          const angle = Math.random() * Math.PI * 2;
          const r = 55 + Math.random() * 140;
          let tx = clamp(m.homeX + Math.cos(angle) * r, 120, mapW - 120);
          let ty = clamp(m.homeY + Math.sin(angle) * r, 120, mapH - 120);
          if (m.zoneMinR != null && m.zoneMaxR != null) {
            const dCenter = Math.hypot(tx - mapCx, ty - mapCy);
            if (dCenter < m.zoneMinR || dCenter > m.zoneMaxR) {
              const clampedR = clamp(dCenter, m.zoneMinR, m.zoneMaxR);
              const angC = Math.atan2(ty - mapCy, tx - mapCx);
              tx = clamp(mapCx + Math.cos(angC) * clampedR, 120, mapW - 120);
              ty = clamp(mapCy + Math.sin(angC) * clampedR, 120, mapH - 120);
            }
          }
          m.targetX = tx;
          m.targetY = ty;
          m.nextPatrolAt = now + randInt(3500, 7000);
        }
      }

      if (m.aoiDirty) {
        dirtyMonsters.push(m);
        m.aoiDirty = false;
      }
    }

    if (dirtyMonsters.length === 0 || mapInstance.players.size === 0) return;

    const buckets = new Map();
    for (let i = 0; i < dirtyMonsters.length; i++) {
      const m = dirtyMonsters[i];
      const packed = packMonster(m);
      forEachPlayerInAOI(mapInstance, m.cellIndex, (recipient) => {
        let bucket = buckets.get(recipient.socketId);
        if (!bucket) {
          bucket = [];
          buckets.set(recipient.socketId, bucket);
        }
        bucket.push(packed);
      });
    }
    for (const [socketId, updates] of buckets) {
      io.to(socketId).emit('aoi_monsters_sync', updates);
    }
  }

  function stepHerbs(mapInstance, now) {
    const respawnedHerbs = [];
    for (const h of mapInstance.herbs.values()) {
      if (!h.alive && now >= h.respawnAt) {
        h.alive = true;
        respawnedHerbs.push(h);
      }
    }
    if (respawnedHerbs.length === 0 || mapInstance.players.size === 0) return;
    for (const h of respawnedHerbs) {
      emitToAOIAtCell(mapInstance, h.cellIndex, 'aoi_herbs_sync', [packHerb(h)]);
    }
  }

  function consumeGroundItemForPlayer(mapInstance, g, idx, picker, now) {
    mapInstance.groundItems.splice(idx, 1);
    mapInstance.groundItemCells[g.cellIndex].delete(g);

    let label = '';
    let durationMs = 0;

    if (g.type === 'heal_orb') {
      const rawHeal = Math.round(picker.max_hp * HEAL_ORB_RATIO);
      const healAmt = applyAntiHealReduction(picker, rawHeal, now);
      picker.hp = Math.min(picker.max_hp, picker.hp + healAmt);
      picker.aoiDirty = true;
      picker.dirty = true;
      label = (picker.antiHealUntil || 0) > now ? '+17.5% Sinh Lực (-50% Hồi Máu)' : '+35% Sinh Lực';
    } else if (g.type === 'speed_scroll') {
      picker.speedBuffUntil = now + SPEED_SCROLL_DURATION_MS;
      durationMs = SPEED_SCROLL_DURATION_MS;
      label = '+40% Tốc Chạy';
    } else if (g.type === 'atk_pill') {
      picker.atkBuffUntil = now + ATK_PILL_DURATION_MS;
      durationMs = ATK_PILL_DURATION_MS;
      label = '+30% Công Kích';
    } else if (g.type === 'linh_thach') {
      picker.linh_thach += g.value;
      picker.dirty = true;
      label = `+${g.value} Linh Thạch`;
    }

    picker.last_online = now;
    emitToAOIAtCell(mapInstance, g.cellIndex, 'aoi_ground_items_leave', [g.id]);
    emitToAOIAtCell(mapInstance, g.cellIndex, 'aoi_item_pickup', {
      itemId: g.id,
      type: g.type,
      itemName: GROUND_ITEM_TYPES[g.type]?.name || g.type,
      fromX: Math.round(g.x),
      fromY: Math.round(g.y),
      playerId: picker.id,
      playerX: Math.round(picker.pos_x),
      playerY: Math.round(picker.pos_y),
      value: g.value,
      label,
      durationMs,
      hp: picker.hp,
      max_hp: picker.max_hp,
      linh_thach: picker.linh_thach,
    });
    return { ok: true, itemId: g.id, type: g.type, label, linh_thach: picker.linh_thach };
  }

  function pickupGroundItem(player, itemId) {
    const mapInstance = instances.get(player.map_id);
    if (!mapInstance || !itemId) return { ok: false, error: 'Vật phẩm không tồn tại' };
    const now = Date.now();
    if (player.deadUntil && now < player.deadUntil) {
      return { ok: false, error: 'Đang chờ hồi sinh' };
    }
    const idx = mapInstance.groundItems.findIndex((g) => g.id === itemId);
    if (idx < 0) return { ok: false, error: 'Vật phẩm đã được nhặt hoặc biến mất' };

    const g = mapInstance.groundItems[idx];
    const bonus = getEquipmentBonuses(player.equipped_robe, player.equipped_sword, player.equipped_pet);
    const maxPickupRadius = Math.max(GROUND_ITEM_PICKUP_RADIUS, bonus.autoPickupRadius || 0) + 25;
    const dist = Math.hypot(player.pos_x - g.x, player.pos_y - g.y);
    if (dist > maxPickupRadius) {
      return { ok: false, error: 'Vật phẩm ở quá xa tầm nhặt' };
    }
    return consumeGroundItemForPlayer(mapInstance, g, idx, player, now);
  }

  // Tự động xóa vật phẩm quá 45s và tự động hút (60px thường, 220px khi đeo Thái Cổ Thần Long)
  function stepGroundItems(mapInstance, now) {
    const items = mapInstance.groundItems;
    if (items.length === 0) return;

    for (let i = items.length - 1; i >= 0; i--) {
      const g = items[i];

      // 1. Hết hạn 45 giây
      if (now >= g.expiresAt) {
        items.splice(i, 1);
        mapInstance.groundItemCells[g.cellIndex].delete(g);
        if (mapInstance.players.size > 0) {
          emitToAOIAtCell(mapInstance, g.cellIndex, 'aoi_ground_items_leave', [g.id]);
        }
        continue;
      }

      if (mapInstance.players.size === 0) continue;

      // 2. Kiểm tra người chơi trong vùng 3x3 đứng trong tầm hút (60px thường, 220px khi đeo Thái Cổ Thần Long)
      let picker = null;
      let bestDist = Infinity;
      forEachPlayerInAOI(mapInstance, g.cellIndex, (p) => {
        if (p.deadUntil && now < p.deadUntil) return;
        const pBonus = getEquipmentBonuses(p.equipped_robe, p.equipped_sword, p.equipped_pet);
        const radius = Math.max(GROUND_ITEM_PICKUP_RADIUS, pBonus.autoPickupRadius || 0);
        const d = Math.hypot(p.pos_x - g.x, p.pos_y - g.y);
        if (d <= radius && d < bestDist) {
          bestDist = d;
          picker = p;
        }
      });

      if (!picker) continue;
      consumeGroundItemForPlayer(mapInstance, g, i, picker, now);
    }
  }

  function stepPhysics() {
    try {
      const now = Date.now();
      const dt = clamp((now - lastTickAt) / 1000, 0.001, MAX_DT_SECONDS);
      lastTickAt = now;

      const respawnQueue = [];

      for (const mapInstance of instances.values()) {
        try {
          const dirtyPlayers = [];

          for (const player of mapInstance.players) {
            if (player.deadUntil) {
              if (now >= player.deadUntil) {
                respawnQueue.push(player);
              }
              continue;
            }

            if (player.shieldHp > 0 && now >= player.buffUntil) {
              player.shieldHp = 0;
            }

            // Aura Kiếm Khí 180px của Thái Sơ Trảm Thần Kiếm (than_kiem_6): mỗi 1s gây 10% tổng ATK
            if (
              player.equipped_sword === 'than_kiem_6' &&
              player.hp > 0 &&
              player.cellIndex != null &&
              now - (player.lastSwordAuraAt || 0) >= SWORD_AURA_TICK_MS
            ) {
              player.lastSwordAuraAt = now;
              const totalAtk =
                now < (player.atkBuffUntil || 0)
                  ? Math.round(player.atk * (1 + ATK_PILL_BONUS))
                  : player.atk;
              const auraDmg = Math.max(1, Math.round(totalAtk * SWORD_AURA_ATK_RATIO));
              const auraHits = [];

              forEachMonsterInAOI(mapInstance, player.cellIndex, (m) => {
                if (m.state === 'dead' || m.hp <= 0) return;
                if (Math.hypot(m.x - player.pos_x, m.y - player.pos_y) > SWORD_AURA_RADIUS) return;
                const actualDmg = Math.min(m.hp, auraDmg);
                m.hp = Math.max(0, m.hp - auraDmg);
                m.aoiDirty = true;
                if (m.isBoss) recordBossDamage(mapInstance, m, player, actualDmg);

                let killed = false;
                if (m.hp <= 0) {
                  killed = true;
                  handleMonsterKilled(mapInstance, m, player, now);
                } else {
                  m.state = 'chase';
                  m.aggroTargetId = player.id;
                }
                auraHits.push({
                  targetType: 'monster',
                  targetId: m.id,
                  x: Math.round(m.x),
                  y: Math.round(m.y),
                  damage: auraDmg,
                  isAura: true,
                  killed,
                });
              });

              if (mapInstance.meta.allowPk || mapInstance.meta.isBossMap) {
                forEachPlayerInAOI(mapInstance, player.cellIndex, (other) => {
                  if (other.id === player.id || other.hp <= 0 || (other.deadUntil && now < other.deadUntil)) {
                    return;
                  }
                  if (!canPvpHit(mapInstance, player, other)) return;
                  if (Math.hypot(other.pos_x - player.pos_x, other.pos_y - player.pos_y) > SWORD_AURA_RADIUS) {
                    return;
                  }
                  const res = applyDamageToPlayer(other, auraDmg, player.username, now, player);
                  auraHits.push({
                    targetType: 'player',
                    targetId: other.id,
                    x: Math.round(other.pos_x),
                    y: Math.round(other.pos_y),
                    damage: res.damage,
                    absorbed: res.absorbed,
                    isAura: true,
                    killed: res.killed,
                  });
                });
              }

              if (auraHits.length > 0) {
                emitToAOIAtCell(mapInstance, player.cellIndex, 'sword_aura_vfx', {
                  attackerId: player.id,
                  x: Math.round(player.pos_x),
                  y: Math.round(player.pos_y),
                  radius: SWORD_AURA_RADIUS,
                  hits: auraHits,
                  timestamp: now,
                });
              }
            }

            if (player.gathering && now >= player.gathering.endsAt) {
              const g = player.gathering;
              player.gathering = null;
              const herb = mapInstance.herbs.get(g.herbId);
              if (herb && herb.alive && Math.hypot(herb.x - player.pos_x, herb.y - player.pos_y) <= GATHER_RANGE + 20) {
                herb.alive = false;
                herb.respawnAt = now + HERB_RESPAWN_MS;
                const qty = randInt(1, 2);
                addInventoryItem(player, herb.itemId, qty);
                player.last_online = now;
                player.dirty = true;

                emitToAOIAtCell(mapInstance, herb.cellIndex, 'aoi_herbs_sync', [packHerb(herb)]);
                if (player.socketId) {
                  io.to(player.socketId).emit('gather_complete', {
                    ok: true,
                    herbId: herb.id,
                    itemId: herb.itemId,
                    itemName: ITEMS[herb.itemId]?.name || herb.itemId,
                    qty,
                    inventory: { ...player.inventory },
                  });
                }
              } else if (player.socketId) {
                io.to(player.socketId).emit('gather_cancelled', {
                  herbId: g.herbId,
                  reason: 'Linh Thảo đã bị người khác hái mất',
                });
              }
            }

            if (player.burn && player.burn.ticksLeft > 0 && now >= player.burn.nextTickAt) {
              player.burn.ticksLeft -= 1;
              player.burn.nextTickAt = now + 1000;
              const burnAttacker = (activePlayers && activePlayers.get(player.burn.attackerId)) || null;
              const burnRes = applyDamageToPlayer(player, player.burn.dmgPerTick, player.burn.attackerName || 'Hỏa Hải', now, burnAttacker);
              if (burnRes.killed) player.burn = null;
              emitToAOIAtCell(mapInstance, player.cellIndex, 'realm_skill_burn_tick', {
                targetType: 'player',
                targetId: player.id,
                x: Math.round(player.pos_x),
                y: Math.round(player.pos_y),
                damage: burnRes.damage,
                timestamp: now,
              });
              if (burnRes.killed) continue;
            }

            if (player.isMoving && !(player.stunUntil && now < player.stunUntil)) {
              let speedMult = 1;
              if (now < (player.buffUntil || 0)) speedMult += SHIELD_SPEED_BONUS;
              if (now < (player.speedBuffUntil || 0)) speedMult += SPEED_SCROLL_BONUS;
              if (now < (player.slowUntil || 0)) speedMult *= 1 - (player.slowRatio || 0.3);
              const maxStep = PLAYER_SPEED * speedMult * dt;

              const dx = player.targetX - player.pos_x;
              const dy = player.targetY - player.pos_y;
              const dist = Math.hypot(dx, dy);

              if (dist <= maxStep) {
                player.pos_x = player.targetX;
                player.pos_y = player.targetY;
                player.isMoving = false;
              } else {
                const ratio = maxStep / dist;
                player.pos_x = clamp(player.pos_x + dx * ratio, 0, mapInstance.meta.width);
                player.pos_y = clamp(player.pos_y + dy * ratio, 0, mapInstance.meta.height);
              }

              player.last_online = now;
              player.dirty = true;
              player.aoiDirty = true;

              const { index: newCellIndex } = getCellCoordsForMap(
                mapInstance,
                player.pos_x,
                player.pos_y
              );
              if (newCellIndex !== player.cellIndex) {
                handlePlayerCellTransition(mapInstance, player, player.cellIndex, newCellIndex);
              }
            }

            if (player.aoiDirty) {
              dirtyPlayers.push(player);
              player.aoiDirty = false;
            }
          }

          if (dirtyPlayers.length > 0) {
            const recipientBuckets = new Map();
            for (let i = 0; i < dirtyPlayers.length; i++) {
              const p = dirtyPlayers[i];
              const packed = packPlayer(p);
              forEachPlayerInAOI(mapInstance, p.cellIndex, (recipient) => {
                if (!recipient.socketId) return;
                let bucket = recipientBuckets.get(recipient.socketId);
                if (!bucket) {
                  bucket = [];
                  recipientBuckets.set(recipient.socketId, bucket);
                }
                bucket.push(packed);
              });
            }
            for (const [socketId, updates] of recipientBuckets) {
              io.to(socketId).emit('aoi_sync', updates);
            }
          }

          if (mapInstance.monsters.size > 0) {
            stepMonsters(mapInstance, dt, now);
          }
          if (mapInstance.herbs.size > 0) {
            stepHerbs(mapInstance, now);
          }
          if (mapInstance.groundItems.length > 0) {
            stepGroundItems(mapInstance, now);
          }

          // Đồng bộ thanh máu Boss & BXH Dame mỗi giây (Boss Thế Giới + 4 Tứ Linh Boss Huyết Sát)
          if (
            mapInstance.players.size > 0 &&
            now - mapInstance.lastBossBroadcastAt >= WORLD_BOSS_SYNC_MS
          ) {
            mapInstance.lastBossBroadcastAt = now;
            if (mapInstance.meta.isBossMap) {
              broadcastWorldBossState(mapInstance, now);
            } else {
              broadcastAreaBossStates(mapInstance, now);
            }
          }
        } catch (mapErr) {
          console.error(`[PHYSICS] Lỗi trên bản đồ ${mapInstance.meta.id}:`, mapErr);
        }
      }

      for (let i = 0; i < respawnQueue.length; i++) {
        const p = respawnQueue[i];
        if (!p || p.cellIndex == null) continue;
        p.deadUntil = 0;
        p.antiHealUntil = 0;
        p.pkMode = false;
        p.hp = p.max_hp;
        changeMap(p, DEFAULT_MAP_ID, true);
        if (p.socketId) {
          io.to(p.socketId).emit('player_respawned', {
            map_id: DEFAULT_MAP_ID,
            hp: p.hp,
            max_hp: p.max_hp,
            antiHealUntil: 0,
            pk_mode: false,
            pos_x: p.pos_x,
            pos_y: p.pos_y,
          });
        }
      }
    } catch (err) {
      console.error('[PHYSICS] Lỗi vòng lặp vật lý:', err);
    }
  }

  function start() {
    if (physicsTimer) return;
    lastTickAt = Date.now();
    physicsTimer = setInterval(stepPhysics, PHYSICS_TICK_MS);
  }

  function stop() {
    if (!physicsTimer) return;
    clearInterval(physicsTimer);
    physicsTimer = null;
  }

  function getStats() {
    const counts = {};
    for (const [id, inst] of instances) {
      counts[id] = inst.players.size;
    }
    return counts;
  }

  function getWorldCounts() {
    let monsters = 0;
    let herbs = 0;
    let groundItems = 0;
    for (const inst of instances.values()) {
      monsters += inst.monsters.size;
      herbs += inst.herbs.size;
      groundItems += inst.groundItems.length;
    }
    return { monsters, herbs, groundItems };
  }

  return {
    start,
    stop,
    addPlayer,
    removePlayer,
    sendSnapshot,
    setMoveTarget,
    changeMap,
    setPkMode,
    startGatherHerb,
    pickupGroundItem,
    castSkill,
    usePow,
    useRealmSkill,
    markDirty,
    emitToAOI,
    getStats,
    getWorldCounts,
    getWorldBossStatus: () => getWorldBossPayload(instances.get('tang_boss_the_gioi'), Date.now()),
  };
}

module.exports = {
  MAPS,
  MAP_ZONES,
  AREA_BOSSES_CONFIG,
  SKILLS,
  REALM_SKILLS,
  getRealmSkillByLevel,
  GROUND_ITEM_TYPES,
  DEFAULT_MAP_ID,
  MAP_WIDTH,
  MAP_HEIGHT,
  MAP_CENTER,
  BOSS_MAP_WIDTH,
  BOSS_MAP_HEIGHT,
  BOSS_MAP_CENTER,
  CELL_SIZE,
  GRID_COLS,
  GRID_ROWS,
  MONSTERS_PER_COMBAT_MAP,
  HERBS_PER_COMBAT_MAP,
  GROUND_ITEM_TTL_MS,
  GROUND_ITEM_PICKUP_RADIUS,
  PHYSICS_TICK_MS,
  PLAYER_SPEED,
  MONSTER_RESPAWN_MS,
  MONSTER_ATTACK_RANGE,
  WORLD_BOSS_RESPAWN_MS,
  WORLD_BOSS_MAX_HP,
  WORLD_BOSS_ATTACK_RANGE,
  FOUR_BEASTS_ATTACK_RANGE,
  WORLD_BOSS_AOE_RADIUS,
  WORLD_BOSS_ATTACK_INTERVAL_MS,
  getBossTierDamageProfile,
  BOSS_TOP1_EQUIP_WEIGHTS,
  POW_MAX_ENERGY,
  POW_HIT_GAIN,
  POW_KILL_GAIN,
  POW_ATK_MULT,
  POW_RADIUS,
  GATHER_DURATION_MS,
  PLAYER_RESPAWN_MS,
  SWORD_AURA_RADIUS,
  SWORD_AURA_TICK_MS,
  SWORD_AURA_ATK_RATIO,
  ANTI_HEAL_DURATION_MS,
  ANTI_HEAL_MULTIPLIER,
  calcHpRegen,
  applyAntiHealReduction,
  calcMobTuViDrop,
  calcMobLinhThachDrop,
  calcBossRewardLinhThach,
  rollBossEquipment,
  rollTop1BossEquipment,
  rollDivineBossEquipment,
  getCellCoords,
  packPlayer,
  packMonster,
  packHerb,
  packGroundItem,
  createMapEngine,
};
