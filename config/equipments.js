'use strict';

// Hệ thống 6 phẩm chất trang bị: Phàm -> Linh -> Huyền -> Địa -> Thiên -> Thần (Độc quyền Boss Thế Giới)
const RARITIES = Object.freeze({
  pham: Object.freeze({ id: 'pham', name: 'Phàm Phẩm', color: '#94a3b8', price: 10000, minLevel: 1, minRealmName: 'Luyện Khí' }),
  linh: Object.freeze({ id: 'linh', name: 'Linh Phẩm', color: '#38bdf8', price: 50000, minLevel: 10, minRealmName: 'Trúc Cơ' }),
  huyen: Object.freeze({ id: 'huyen', name: 'Huyền Phẩm', color: '#c084fc', price: 200000, minLevel: 20, minRealmName: 'Kim Đan' }),
  dia: Object.freeze({ id: 'dia', name: 'Địa Phẩm', color: '#facc15', price: 1000000, minLevel: 30, minRealmName: 'Nguyên Anh' }),
  thien: Object.freeze({ id: 'thien', name: 'Thiên Phẩm', color: '#ef4444', price: 10000000, minLevel: 40, minRealmName: 'Hóa Thần' }),
  than: Object.freeze({ id: 'than', name: 'Thần Phẩm', color: '#ff453a', price: 50000000, minLevel: 1, minRealmName: 'Boss Thế Giới' }),
});

// 5 Trang Phục (robe_1..robe_5) tăng mạnh max_hp & def; 5 Vũ Khí (sword_1..sword_5) tăng mạnh atk & chí mạng
const EQUIPMENTS = Object.freeze({
  robe_1: Object.freeze({
    id: 'robe_1',
    slot: 'robe',
    name: 'Thanh Bố Đạo Bào',
    rarity: 'pham',
    price: 10000,
    minLevel: 1,
    minRealmName: 'Luyện Khí',
    max_hp: 150,
    def: 12,
    atk: 0,
    crit: 0,
    crit_rate: 0,
    crit_damage: 0,
    icon: '/assets/equips/robe_1.png',
    desc: 'Đạo bào vải thô giản dị của tán tu sơ nhập tiên đồ.',
  }),
  robe_2: Object.freeze({
    id: 'robe_2',
    slot: 'robe',
    name: 'Lam Ngọc Pháp Y',
    rarity: 'linh',
    price: 50000,
    minLevel: 10,
    minRealmName: 'Trúc Cơ',
    max_hp: 600,
    def: 45,
    atk: 0,
    crit: 0,
    crit_rate: 0,
    crit_damage: 0,
    icon: '/assets/equips/robe_2.png',
    desc: 'Pháp y dệt từ linh ti lam ngọc, khắc trận pháp hộ thể.',
  }),
  robe_3: Object.freeze({
    id: 'robe_3',
    slot: 'robe',
    name: 'Tử Hà Tiên Bào',
    rarity: 'huyen',
    price: 200000,
    minLevel: 20,
    minRealmName: 'Kim Đan',
    max_hp: 2400,
    def: 160,
    atk: 0,
    crit: 0,
    crit_rate: 0,
    crit_damage: 0,
    icon: '/assets/equips/robe_3.png',
    desc: 'Tiên bào tử khí lượn quanh, chống chịu công kích mạnh mẽ.',
  }),
  robe_4: Object.freeze({
    id: 'robe_4',
    slot: 'robe',
    name: 'Hoàng Kim Long Giáp',
    rarity: 'dia',
    price: 1000000,
    minLevel: 30,
    minRealmName: 'Nguyên Anh',
    max_hp: 9500,
    def: 580,
    atk: 0,
    crit: 0,
    crit_rate: 0,
    crit_damage: 0,
    icon: '/assets/equips/robe_4.png',
    desc: 'Chiến giáp rồng vàng rèn từ tinh thiết địa tâm, phòng ngự kiên cố.',
  }),
  robe_5: Object.freeze({
    id: 'robe_5',
    slot: 'robe',
    name: 'Thái Cổ Đế Vương Bào',
    rarity: 'thien',
    price: 10000000,
    minLevel: 40,
    minRealmName: 'Hóa Thần',
    max_hp: 38000,
    def: 2200,
    atk: 0,
    crit: 0,
    crit_rate: 0,
    crit_damage: 0,
    icon: '/assets/equips/robe_5.png',
    desc: 'Thiên phẩm đạo bào mang hào quang tiên đế, sinh lực và hộ thể tuyệt đỉnh.',
  }),
  sword_1: Object.freeze({
    id: 'sword_1',
    slot: 'sword',
    name: 'Thanh Thiết Kiếm',
    rarity: 'pham',
    price: 10000,
    minLevel: 1,
    minRealmName: 'Luyện Khí',
    max_hp: 0,
    def: 0,
    atk: 45,
    crit: 3,
    crit_rate: 0.03,
    crit_damage: 0.15,
    icon: '/assets/equips/sword_1.png',
    desc: 'Thiết kiếm tầm thường nhưng sắc bén, phù hợp bước đầu luyện kiếm.',
  }),
  sword_2: Object.freeze({
    id: 'sword_2',
    slot: 'sword',
    name: 'Hàn Băng Linh Kiếm',
    rarity: 'linh',
    price: 50000,
    minLevel: 10,
    minRealmName: 'Trúc Cơ',
    max_hp: 0,
    def: 0,
    atk: 180,
    crit: 6,
    crit_rate: 0.06,
    crit_damage: 0.3,
    icon: '/assets/equips/sword_2.png',
    desc: 'Linh kiếm khắc phù văn hàn băng, tăng mạnh lực công kích.',
  }),
  sword_3: Object.freeze({
    id: 'sword_3',
    slot: 'sword',
    name: 'Tử Tinh Huyền Kiếm',
    rarity: 'huyen',
    price: 200000,
    minLevel: 20,
    minRealmName: 'Kim Đan',
    max_hp: 0,
    def: 0,
    atk: 750,
    crit: 10,
    crit_rate: 0.1,
    crit_damage: 0.5,
    icon: '/assets/equips/sword_3.png',
    desc: 'Huyền kiếm kết tinh từ tử tinh thạch, kiếm khí chí mạng sắc lạnh.',
  }),
  sword_4: Object.freeze({
    id: 'sword_4',
    slot: 'sword',
    name: 'Hoàng Kim Long Kiếm',
    rarity: 'dia',
    price: 1000000,
    minLevel: 30,
    minRealmName: 'Nguyên Anh',
    max_hp: 0,
    def: 0,
    atk: 2800,
    crit: 15,
    crit_rate: 0.15,
    crit_damage: 0.8,
    icon: '/assets/equips/sword_4.png',
    desc: 'Cự kiếm chạm rồng vàng kim, uy lực khai sơn phá thạch.',
  }),
  sword_5: Object.freeze({
    id: 'sword_5',
    slot: 'sword',
    name: 'Phần Thiên Phượng Kiếm',
    rarity: 'thien',
    price: 10000000,
    minLevel: 40,
    minRealmName: 'Hóa Thần',
    max_hp: 0,
    def: 0,
    atk: 9500,
    crit: 22,
    crit_rate: 0.22,
    crit_damage: 1.25,
    icon: '/assets/equips/sword_5.png',
    desc: 'Thiên phẩm thần kiếm bùng cháy chân hỏa phượng hoàng, sát thương chí mạng hủy diệt.',
  }),

  // 3 Thần Vật "Thần Phẩm" độc quyền rơi khi tung đòn kết liễu (Last-Hit) Boss Thế Giới
  than_kiem_6: Object.freeze({
    id: 'than_kiem_6',
    slot: 'sword',
    name: 'Thái Sơ Trảm Thần Kiếm',
    rarity: 'than',
    bossOnly: true,
    price: 50000000,
    minLevel: 1,
    minRealmName: 'Boss Thế Giới',
    max_hp: 0,
    def: 0,
    atk: 28000,
    crit: 35,
    crit_rate: 0.35,
    crit_damage: 1.5,
    bossDamageBonus: 0.15,
    icon: '/items/than_kiem_6.png',
    desc: 'Thần kiếm đỏ-vàng lôi điện hoành tráng. Nội tại: +15% sát thương Boss Thế Giới; Aura Kiếm Khí 180px gây 10% tổng ATK mỗi giây.',
  }),
  dao_bao_6: Object.freeze({
    id: 'dao_bao_6',
    slot: 'robe',
    name: 'Hồng Mông Bất Diệt Bào',
    rarity: 'than',
    bossOnly: true,
    price: 50000000,
    minLevel: 1,
    minRealmName: 'Boss Thế Giới',
    max_hp: 110000,
    def: 6500,
    atk: 0,
    crit: 0,
    crit_rate: 0,
    crit_damage: 0,
    hpRegenPct: 0.02,
    icon: '/items/dao_bao_6.png',
    desc: 'Thần giáp hoàng kim có dải lụa bay. Nội tại: Hồi +2% HP/s; phản ấn giảm 50% hồi máu trong 10s lên kẻ đánh trúng.',
  }),
  pet_than_long: Object.freeze({
    id: 'pet_than_long',
    slot: 'pet',
    name: 'Thái Cổ Thần Long',
    rarity: 'than',
    bossOnly: true,
    price: 50000000,
    minLevel: 1,
    minRealmName: 'Boss Thế Giới',
    max_hp: 0,
    def: 0,
    atk: 0,
    crit: 0,
    crit_rate: 0,
    crit_damage: 0,
    atkPct: 0.15,
    defPct: 0.15,
    tuViPct: 0.2,
    autoPickupRadius: 220,
    icon: '/items/pet_than_long.png',
    desc: 'Linh Thú Thần Phẩm tự nhặt đồ 220px, đổi Avatar Đầu Rồng. Nội tại: +15% ATK, +15% DEF, +20% Tu Vi/s.',
  }),
});

const EQUIPMENT_LIST = Object.freeze(Object.values(EQUIPMENTS));
const SHOP_EQUIPMENT_LIST = Object.freeze(EQUIPMENT_LIST.filter((e) => !e.bossOnly));
const DIVINE_BOSS_EQUIP_IDS = Object.freeze(['than_kiem_6', 'dao_bao_6', 'pet_than_long']);

function getEquipment(equipId) {
  if (typeof equipId !== 'string') return null;
  return EQUIPMENTS[equipId] || null;
}

function parseOwnedEquips(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.filter((id) => Boolean(EQUIPMENTS[id])))];
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return [...new Set(parsed.filter((id) => Boolean(EQUIPMENTS[id])))];
      }
    } catch (_err) {}
  }
  return [];
}

function getEquipmentBonuses(equippedRobeId, equippedSwordId, equippedPetId = null) {
  const robe = getEquipment(equippedRobeId);
  const sword = getEquipment(equippedSwordId);
  const pet = getEquipment(equippedPetId);
  const critRate = Number(((robe?.crit_rate || 0) + (sword?.crit_rate || 0) + (pet?.crit_rate || 0)).toFixed(3));
  return {
    max_hp: (robe?.max_hp || 0) + (sword?.max_hp || 0) + (pet?.max_hp || 0),
    def: (robe?.def || 0) + (sword?.def || 0) + (pet?.def || 0),
    atk: (robe?.atk || 0) + (sword?.atk || 0) + (pet?.atk || 0),
    crit: Math.round(critRate * 100),
    crit_rate: critRate,
    crit_damage: Number(((robe?.crit_damage || 0) + (sword?.crit_damage || 0) + (pet?.crit_damage || 0)).toFixed(3)),
    bossDamageBonus: (sword?.bossDamageBonus || 0) + (robe?.bossDamageBonus || 0) + (pet?.bossDamageBonus || 0),
    hpRegenPct: (robe?.hpRegenPct || 0) + (sword?.hpRegenPct || 0) + (pet?.hpRegenPct || 0),
    atkPct: (pet?.atkPct || 0) + (robe?.atkPct || 0) + (sword?.atkPct || 0),
    defPct: (pet?.defPct || 0) + (robe?.defPct || 0) + (sword?.defPct || 0),
    tuViPct: (pet?.tuViPct || 0) + (robe?.tuViPct || 0) + (sword?.tuViPct || 0),
    autoPickupRadius: Math.max(0, pet?.autoPickupRadius || 0),
  };
}

module.exports = {
  RARITIES,
  EQUIPMENTS,
  EQUIPMENT_LIST,
  SHOP_EQUIPMENT_LIST,
  DIVINE_BOSS_EQUIP_IDS,
  getEquipment,
  parseOwnedEquips,
  getEquipmentBonuses,
};
