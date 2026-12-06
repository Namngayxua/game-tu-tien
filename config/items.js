'use strict';

const ITEMS = Object.freeze({
  linh_thao: Object.freeze({
    id: 'linh_thao',
    name: 'Thanh Linh Thảo',
    type: 'herb',
    desc: 'Linh thảo sinh trưởng tại Vạn Thú Sơn Mạch, dùng để luyện đan.',
  }),
  huyet_linh_chi: Object.freeze({
    id: 'huyet_linh_chi',
    name: 'Huyết Linh Chi',
    type: 'herb',
    desc: 'Dược thảo quý hiếm tại Huyết Sát Bí Cảnh, ẩn chứa sát khí tinh thuần.',
  }),
  huyet_khi_dan: Object.freeze({
    id: 'huyet_khi_dan',
    name: 'Huyết Khí Đan',
    type: 'pill',
    healRatio: 0.4,
    desc: 'Phục dụng hồi ngay 40% Sinh Lực tối đa.',
  }),
  tu_khi_dan: Object.freeze({
    id: 'tu_khi_dan',
    name: 'Tụ Khí Đan',
    type: 'pill',
    tuViRatio: 0.1,
    desc: 'Phục dụng tăng 10% Tu Vi đột phá hiện tại (tối thiểu 100, tối đa 150,000 Tu Vi).',
  }),
  truc_co_dan: Object.freeze({
    id: 'truc_co_dan',
    name: 'Trúc Cơ Đan',
    type: 'pill',
    breakthroughBonus: 0.15,
    desc: 'Phục dụng tăng +15% tỷ lệ Đột Phá thành công cho lần đột phá kế tiếp.',
  }),
  cuong_bao_dan: Object.freeze({
    id: 'cuong_bao_dan',
    name: 'Cuồng Bạo Đan',
    type: 'pill',
    atkBonusDurationMs: 12_000,
    desc: 'Phục dụng tăng +30% Công Kích (ATK) trong 12 giây.',
  }),
  tien_nguyen_dan: Object.freeze({
    id: 'tien_nguyen_dan',
    name: 'Tiên Nguyên Đan',
    type: 'pill',
    tuViGain: 5000,
    desc: 'Đan dược thượng phẩm rớt từ Boss Thế Giới, phục dụng tăng ngay 5.000 Tu Vi.',
  }),
});

const ALCHEMY_RECIPES = Object.freeze({
  huyet_khi_dan: Object.freeze({
    id: 'huyet_khi_dan',
    outputItemId: 'huyet_khi_dan',
    outputQty: 2,
    linhThachCost: 20,
    ingredients: Object.freeze([
      Object.freeze({ itemId: 'linh_thao', qty: 1 }),
    ]),
  }),
  tu_khi_dan: Object.freeze({
    id: 'tu_khi_dan',
    outputItemId: 'tu_khi_dan',
    outputQty: 1,
    linhThachCost: 30,
    ingredients: Object.freeze([
      Object.freeze({ itemId: 'linh_thao', qty: 2 }),
    ]),
  }),
  truc_co_dan: Object.freeze({
    id: 'truc_co_dan',
    outputItemId: 'truc_co_dan',
    outputQty: 1,
    linhThachCost: 80,
    ingredients: Object.freeze([
      Object.freeze({ itemId: 'linh_thao', qty: 3 }),
      Object.freeze({ itemId: 'huyet_linh_chi', qty: 1 }),
    ]),
  }),
  cuong_bao_dan: Object.freeze({
    id: 'cuong_bao_dan',
    outputItemId: 'cuong_bao_dan',
    outputQty: 1,
    linhThachCost: 40,
    ingredients: Object.freeze([
      Object.freeze({ itemId: 'huyet_linh_chi', qty: 1 }),
    ]),
  }),
});

module.exports = {
  ITEMS,
  ALCHEMY_RECIPES,
};
