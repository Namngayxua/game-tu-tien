'use strict';

// Bộ giới hạn tần suất nhẹ trên RAM (không cần thư viện ngoài) để bảo vệ 2 vCPU khỏi spam/auto-click

function createHttpRateLimiter({ windowMs = 60_000, max = 15, message } = {}) {
  const hits = new Map();
  let lastCleanup = Date.now();

  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    if (now - lastCleanup > windowMs) {
      lastCleanup = now;
      for (const [k, entry] of hits) {
        if (now >= entry.resetAt) hits.delete(k);
      }
    }

    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    let entry = hits.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;
    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: message || `Thao tác quá nhanh, vui lòng thử lại sau ${retryAfterSec} giây`,
      });
    }

    return next();
  };
}

// Khoảng cách tối thiểu (ms) giữa các lần gọi cùng một sự kiện Socket.io
const SOCKET_EVENT_INTERVALS = Object.freeze({
  world_chat: 1000,
  cast_skill: 200,
  use_pow: 500,
  use_realm_skill: 400,
  dot_pha: 1000,
  move_to: 60,
  pickup_item: 80,
  gather_herb: 300,
  change_map: 400,
  toggle_pk: 300,
  upgrade_cong_phap: 250,
  craft_pill: 300,
  use_item: 120,
  buy_equip: 300,
  wear_equip: 250,
  get_leaderboard: 2000,
});

const MAX_EVENTS_PER_SECOND = 45;

function createSocketGuard() {
  const lastEventAt = new Map();
  let secWindowStart = Date.now();
  let secCount = 0;

  return function allowEvent(eventName) {
    const now = Date.now();

    if (now - secWindowStart >= 1000) {
      secWindowStart = now;
      secCount = 0;
    }
    secCount += 1;
    if (secCount > MAX_EVENTS_PER_SECOND) {
      return { ok: false, error: 'Gửi quá nhiều yêu cầu, vui lòng chậm lại!' };
    }

    const minGap = SOCKET_EVENT_INTERVALS[eventName] || 0;
    if (minGap > 0) {
      const prev = lastEventAt.get(eventName) || 0;
      if (now - prev < minGap) {
        return { ok: false, error: 'Thao tác quá nhanh, vui lòng chậm lại!' };
      }
      lastEventAt.set(eventName, now);
    }

    return { ok: true };
  };
}

module.exports = {
  createHttpRateLimiter,
  createSocketGuard,
  SOCKET_EVENT_INTERVALS,
  MAX_EVENTS_PER_SECOND,
};
