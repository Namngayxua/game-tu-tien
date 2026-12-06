'use strict';

const MAJOR_REALMS = [
  { name: 'Luyện Khí', baseTuVi: 100, baseRate: 0.90, hpStep: 25, atkStep: 5, defStep: 3 },
  { name: 'Trúc Cơ', baseTuVi: 1200, baseRate: 0.80, hpStep: 60, atkStep: 12, defStep: 7 },
  { name: 'Kim Đan', baseTuVi: 6000, baseRate: 0.70, hpStep: 140, atkStep: 28, defStep: 16 },
  { name: 'Nguyên Anh', baseTuVi: 25000, baseRate: 0.60, hpStep: 320, atkStep: 64, defStep: 36 },
  { name: 'Hóa Thần', baseTuVi: 100000, baseRate: 0.52, hpStep: 720, atkStep: 145, defStep: 80 },
  { name: 'Luyện Hư', baseTuVi: 380000, baseRate: 0.45, hpStep: 1600, atkStep: 320, defStep: 180 },
  { name: 'Hợp Thể', baseTuVi: 1400000, baseRate: 0.38, hpStep: 3500, atkStep: 700, defStep: 390 },
  { name: 'Đại Thừa', baseTuVi: 5000000, baseRate: 0.32, hpStep: 7600, atkStep: 1500, defStep: 850 },
  { name: 'Độ Kiếp', baseTuVi: 18000000, baseRate: 0.25, hpStep: 16000, atkStep: 3200, defStep: 1800 },
];

const TIERS_PER_MAJOR = 9;
const BASE_MAX_REALM_LEVEL = MAJOR_REALMS.length * TIERS_PER_MAJOR; // 81 (Độ Kiếp Tầng 9)
const MAX_REALM_LEVEL = BASE_MAX_REALM_LEVEL; // Giữ export tương thích ngược (mốc nền 81, cấp >= 82 vô hạn)
const MAX_CONG_PHAP = 100;

// Chỉ số cộng thêm mỗi cấp từ Cấp 82 trở đi (Hóa Thần +X)
const INFINITE_REALM_HP_STEP = 5000;
const INFINITE_REALM_ATK_STEP = 1000;
const INFINITE_REALM_DEF_STEP = 500;
const INFINITE_REALM_BASE_TUVI_81 = 204840;
const INFINITE_REALM_TUVI_STEP = 1_000_000;

const BASE_STATS = Object.freeze({
  hp: 100,
  max_hp: 100,
  atk: 15,
  def: 10,
});

// Công thức Tu Vi cần để đột phá từ canh_gioi lên canh_gioi + 1 (vô hạn)
function getRequiredTuVi(canhGioi) {
  const lv = Math.max(1, Math.floor(Number(canhGioi) || 1));
  if (lv <= BASE_MAX_REALM_LEVEL) {
    return Math.floor(100 * Math.pow(1.1, lv - 1));
  }
  return INFINITE_REALM_BASE_TUVI_81 + (lv - BASE_MAX_REALM_LEVEL) * INFINITE_REALM_TUVI_STEP;
}

// Xây dựng đầy đủ 81 cấp nền (9 đại cảnh giới x 9 tầng)
const REALMS = [];
for (let m = 0; m < MAJOR_REALMS.length; m++) {
  const major = MAJOR_REALMS[m];
  for (let tier = 1; tier <= TIERS_PER_MAJOR; tier++) {
    const level = m * TIERS_PER_MAJOR + tier;
    const isPeakTier = tier === TIERS_PER_MAJOR;

    const requiredTuVi = getRequiredTuVi(level);

    // Tỷ lệ đột phá thành công cơ bản (đột phá đại cảnh giới khó hơn 15%, tối thiểu 10%)
    const rawRate = major.baseRate - (tier - 1) * 0.015 - (isPeakTier ? 0.15 : 0);
    const breakthroughRate = Number(Math.max(0.1, rawRate).toFixed(3));

    // Chỉ số HP/ATK/DEF cộng thêm khi đạt cấp này (cấp 1 dùng BASE_STATS)
    const tierStatMult = 1 + (tier - 1) * 0.15;
    const hpBonus = level === 1 ? 0 : Math.round(major.hpStep * tierStatMult);
    const atkBonus = level === 1 ? 0 : Math.round(major.atkStep * tierStatMult);
    const defBonus = level === 1 ? 0 : Math.round(major.defStep * tierStatMult);

    REALMS.push(Object.freeze({
      level,
      majorIndex: m + 1,
      majorName: major.name,
      tier,
      name: `${major.name} Tầng ${tier}`,
      requiredTuVi,
      breakthroughRate,
      hpBonus,
      atkBonus,
      defBonus,
    }));
  }
}

// Tổng chỉ số gốc tích lũy đến Cấp 81 (cache sẵn 1 lần để tính nhanh cho cấp >= 82)
const REALM_81_TOTAL_STATS = (() => {
  let max_hp = BASE_STATS.max_hp;
  let atk = BASE_STATS.atk;
  let def = BASE_STATS.def;
  for (let i = 0; i < BASE_MAX_REALM_LEVEL; i++) {
    max_hp += REALMS[i].hpBonus;
    atk += REALMS[i].atkBonus;
    def += REALMS[i].defBonus;
  }
  return Object.freeze({ max_hp, atk, def });
})();

function getRealm(level) {
  const lv = Math.max(1, Math.floor(Number(level) || 1));
  if (lv <= BASE_MAX_REALM_LEVEL) {
    return REALMS[lv - 1];
  }
  const extraLevels = lv - BASE_MAX_REALM_LEVEL;
  return Object.freeze({
    level: lv,
    majorIndex: 10,
    majorName: 'Hóa Thần',
    tier: extraLevels,
    extraLevels,
    name: `Hóa Thần +${extraLevels}`,
    requiredTuVi: getRequiredTuVi(lv),
    breakthroughRate: 0.1,
    hpBonus: INFINITE_REALM_HP_STEP,
    atkBonus: INFINITE_REALM_ATK_STEP,
    defBonus: INFINITE_REALM_DEF_STEP,
  });
}

// Tính tổng chỉ số gốc tích lũy theo Cảnh Giới (cấp 1..81 giữ nguyên, cấp >= 82 cộng thêm theo extraLevels)
function getRealmTotalStats(level) {
  const lv = Math.max(1, Math.floor(Number(level) || 1));
  if (lv <= BASE_MAX_REALM_LEVEL) {
    let max_hp = BASE_STATS.max_hp;
    let atk = BASE_STATS.atk;
    let def = BASE_STATS.def;
    for (let i = 0; i < lv; i++) {
      max_hp += REALMS[i].hpBonus;
      atk += REALMS[i].atkBonus;
      def += REALMS[i].defBonus;
    }
    return { max_hp, atk, def };
  }

  const extraLevels = lv - BASE_MAX_REALM_LEVEL;
  return {
    max_hp: REALM_81_TOTAL_STATS.max_hp + INFINITE_REALM_HP_STEP * extraLevels,
    atk: REALM_81_TOTAL_STATS.atk + INFINITE_REALM_ATK_STEP * extraLevels,
    def: REALM_81_TOTAL_STATS.def + INFINITE_REALM_DEF_STEP * extraLevels,
  };
}

// Chuẩn hóa Công Pháp về [1..100]
function normalizeCongPhapLv(congPhapLv) {
  return Math.min(MAX_CONG_PHAP, Math.max(1, Math.floor(Number(congPhapLv) || 1)));
}

// Tốc độ tự cộng Tu Vi/giây: Tầng 1 = 5/s -> Max Tầng 100 = 670/s
function getTuViPerSec(congPhapLv) {
  const lv = normalizeCongPhapLv(congPhapLv);
  return Math.round(5 + 665 * Math.pow((lv - 1) / 99, 1.8));
}

// Chi phí Linh Thạch nâng từ tầng lv lên lv + 1 (null khi đã đạt Max 100)
function getCongPhapUpgradeCost(congPhapLv) {
  const lv = normalizeCongPhapLv(congPhapLv);
  if (lv >= MAX_CONG_PHAP) return null;
  return Math.floor(200 + 15 * Math.pow(lv, 2.5));
}

// Lượng Tu Vi Tụ Khí Đan cộng theo Cảnh Giới: 10% Tu Vi đột phá, kẹp trong [100, 150,000]
function getTuKhiDanGain(canhGioi) {
  return Math.min(150000, Math.max(100, Math.floor(getRequiredTuVi(canhGioi) * 0.1)));
}

module.exports = {
  MAJOR_REALMS,
  TIERS_PER_MAJOR,
  BASE_MAX_REALM_LEVEL,
  MAX_REALM_LEVEL,
  MAX_CONG_PHAP,
  INFINITE_REALM_HP_STEP,
  INFINITE_REALM_ATK_STEP,
  INFINITE_REALM_DEF_STEP,
  BASE_STATS,
  REALMS,
  REALM_81_TOTAL_STATS,
  getRequiredTuVi,
  getRealm,
  getRealmTotalStats,
  normalizeCongPhapLv,
  getTuViPerSec,
  getCongPhapUpgradeCost,
  getTuKhiDanGain,
};
