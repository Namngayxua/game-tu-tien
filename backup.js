'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const db = require('./db');

const BACKUP_INTERVAL_MS = 10 * 60 * 1000; // Tự động sao lưu mỗi 10 phút
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

// Bảng CRC-32 chuẩn IEEE 802.3 cho định dạng PKZIP 2.0 (không cần thư viện ngoài)
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildSingleFileZip(entryName, dataBuffer, now = new Date()) {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const compBuf = zlib.deflateRawSync(dataBuffer, { level: 6 });
  const checksum = crc32(dataBuffer);
  const { dosTime, dosDate } = toDosDateTime(now);

  // Local File Header (30 bytes + name)
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4); // version needed
  localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
  localHeader.writeUInt16LE(8, 8); // Deflate
  localHeader.writeUInt16LE(dosTime, 10);
  localHeader.writeUInt16LE(dosDate, 12);
  localHeader.writeUInt32LE(checksum, 14);
  localHeader.writeUInt32LE(compBuf.length, 18);
  localHeader.writeUInt32LE(dataBuffer.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);

  const centralOffset = localHeader.length + nameBuf.length + compBuf.length;

  // Central Directory Header (46 bytes + name)
  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4); // version made by
  centralHeader.writeUInt16LE(20, 6); // version needed
  centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
  centralHeader.writeUInt16LE(8, 10); // Deflate
  centralHeader.writeUInt16LE(dosTime, 12);
  centralHeader.writeUInt16LE(dosDate, 14);
  centralHeader.writeUInt32LE(checksum, 16);
  centralHeader.writeUInt32LE(compBuf.length, 20);
  centralHeader.writeUInt32LE(dataBuffer.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(0, 42); // offset of local header

  const centralSize = centralHeader.length + nameBuf.length;

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, nameBuf, compBuf, centralHeader, nameBuf, eocd]);
}

// Giải nén file đầu tiên trong gói PKZIP 2.0 (hỗ trợ Store=0 và Deflate=8) dùng cho khôi phục tutien.db
function extractSingleFileZip(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 30) {
    throw new Error('Dữ liệu ZIP không hợp lệ');
  }
  if (zipBuffer.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Thiếu chữ ký PKZIP (PK\\x03\\x04)');
  }
  const method = zipBuffer.readUInt16LE(8);
  const expectedCrc = zipBuffer.readUInt32LE(14);
  let compSize = zipBuffer.readUInt32LE(18);
  const nameLen = zipBuffer.readUInt16LE(26);
  const extraLen = zipBuffer.readUInt16LE(28);
  const dataStart = 30 + nameLen + extraLen;

  // Hỗ trợ trường hợp ZIP đặt kích thước nén ở Central Directory
  if (compSize === 0) {
    const cdOffset = zipBuffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), dataStart);
    if (cdOffset > dataStart) compSize = cdOffset - dataStart;
  }

  const compSlice = zipBuffer.subarray(dataStart, dataStart + compSize);
  const raw =
    method === 0
      ? Buffer.from(compSlice)
      : method === 8
        ? zlib.inflateRawSync(compSlice)
        : null;
  if (!raw) {
    throw new Error(`Không hỗ trợ phương thức nén ZIP: ${method}`);
  }
  if (expectedCrc && crc32(raw) !== expectedCrc) {
    throw new Error('Sai mã kiểm tra CRC-32 khi giải nén bản sao lưu');
  }
  return raw;
}

function isValidSqliteBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 100 && buf.subarray(0, 16).equals(SQLITE_MAGIC);
}

function formatStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours()
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function createCleanBackupZip() {
  const now = new Date();
  const stamp = formatStamp(now);
  const tmpDbPath = path.join(os.tmpdir(), `tutien-vacuum-${stamp}-${process.pid}.db`);

  try {
    await db.vacuumInto(tmpDbPath);
    const dbBuffer = fs.readFileSync(tmpDbPath);
    const zipBuffer = buildSingleFileZip('tutien.db', dbBuffer, now);
    return {
      zipBuffer,
      zipFileName: `tutien-backup-${stamp}.zip`,
      rawSize: dbBuffer.length,
      zipSize: zipBuffer.length,
      createdAt: now,
    };
  } finally {
    if (fs.existsSync(tmpDbPath)) {
      fs.unlinkSync(tmpDbPath);
    }
  }
}

// Tự động tải bản sao lưu tutien.db mới nhất từ Telegram Bot khi server khởi động (trước khi mở SQLite)
async function restoreLatestBackupFromTelegram() {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();

  if (!botToken || !chatId) {
    return { ok: false, skipped: true, reason: 'Chưa cấu hình TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID' };
  }

  try {
    let targetDoc = null;

    // 1. Ưu tiên đọc tin nhắn đã ghim (pinned_message) do chính Bot gửi và tự ghim mỗi 10 phút
    const chatRes = await fetch(
      `https://api.telegram.org/bot${botToken}/getChat?chat_id=${encodeURIComponent(chatId)}`
    );
    const chatData = await chatRes.json().catch(() => ({}));
    const pinnedDoc = chatData?.result?.pinned_message?.document;
    if (pinnedDoc?.file_id) {
      targetDoc = pinnedDoc;
    }

    // 2. Dự phòng: kiểm tra các tin nhắn gần nhất trong getUpdates nếu chưa có tin nhắn ghim
    if (!targetDoc) {
      const updRes = await fetch(
        `https://api.telegram.org/bot${botToken}/getUpdates?limit=50&allowed_updates=${encodeURIComponent(
          JSON.stringify(['message', 'channel_post'])
        )}`
      );
      const updData = await updRes.json().catch(() => ({}));
      const updates = Array.isArray(updData?.result) ? updData.result : [];
      for (let i = updates.length - 1; i >= 0; i--) {
        const msg = updates[i].message || updates[i].channel_post;
        if (!msg || String(msg.chat?.id) !== String(chatId)) continue;
        const doc = msg.document;
        const fname = String(doc?.file_name || '').toLowerCase();
        if (doc?.file_id && (fname.endsWith('.zip') || fname.endsWith('.db'))) {
          targetDoc = doc;
          break;
        }
      }
    }

    if (!targetDoc) {
      console.log('[RESTORE] Chưa tìm thấy bản sao lưu nào trên Telegram — khởi tạo/dùng DB cục bộ.');
      return { ok: false, skipped: true, reason: 'Chưa có bản sao lưu trên Telegram' };
    }

    const fileMetaRes = await fetch(
      `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(targetDoc.file_id)}`
    );
    const fileMeta = await fileMetaRes.json().catch(() => ({}));
    const filePath = fileMeta?.result?.file_path;
    if (!fileMeta?.ok || !filePath) {
      throw new Error(`Không lấy được file_path từ Telegram: ${fileMeta?.description || 'Không rõ'}`);
    }

    const dlRes = await fetch(`https://api.telegram.org/file/bot${botToken}/${filePath}`);
    if (!dlRes.ok) {
      throw new Error(`Tải bản sao lưu thất bại (HTTP ${dlRes.status})`);
    }
    const downloaded = Buffer.from(await dlRes.arrayBuffer());
    const dbBuffer =
      downloaded.length >= 4 && downloaded.readUInt32LE(0) === 0x04034b50
        ? extractSingleFileZip(downloaded)
        : downloaded;

    if (!isValidSqliteBuffer(dbBuffer)) {
      throw new Error('File tải về từ Telegram không phải cơ sở dữ liệu SQLite hợp lệ');
    }

    fs.mkdirSync(path.dirname(db.DB_PATH), { recursive: true });
    // Xóa file WAL/SHM cũ (nếu có) trước khi ghi đè file chính để SQLite không đọc dữ liệu cũ bị lệch
    for (const suffix of ['-wal', '-shm']) {
      const sideFile = `${db.DB_PATH}${suffix}`;
      if (fs.existsSync(sideFile)) fs.unlinkSync(sideFile);
    }
    fs.writeFileSync(db.DB_PATH, dbBuffer);

    console.log(
      `[RESTORE] Đã khôi phục ${targetDoc.file_name || 'tutien.db'} (${(dbBuffer.length / 1024).toFixed(
        1
      )} KB) từ Telegram về ${db.DB_PATH}.`
    );
    return { ok: true, fileName: targetDoc.file_name, bytes: dbBuffer.length };
  } catch (err) {
    console.error('[RESTORE] Lỗi khôi phục SQLite từ Telegram (tiếp tục dùng DB hiện có):', err.message || err);
    return { ok: false, error: err.message || String(err) };
  }
}

async function runTelegramBackup({ version = '', onlineCount = 0, flushBeforeBackup } = {}) {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();

  if (!botToken || !chatId) {
    return { ok: false, skipped: true, reason: 'Chưa cấu hình TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID' };
  }

  if (typeof flushBeforeBackup === 'function') {
    await flushBeforeBackup();
  }

  const backup = await createCleanBackupZip();
  const form = new FormData();
  form.append('chat_id', chatId);
  form.append(
    'caption',
    `[Tu Tiên v${version}] Sao lưu SQLite tự động\n` +
      `Thời gian: ${backup.createdAt.toLocaleString('vi-VN')}\n` +
      `Online: ${onlineCount} tu sĩ | Gốc: ${(backup.rawSize / 1024).toFixed(1)} KB -> ZIP: ${(
        backup.zipSize / 1024
      ).toFixed(1)} KB`
  );
  form.append(
    'document',
    new Blob([backup.zipBuffer], { type: 'application/zip' }),
    backup.zipFileName
  );

  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
    method: 'POST',
    body: form,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(`Telegram API trả lỗi (${res.status}): ${data.description || 'Không rõ'}`);
  }

  // Tự động ghim bản sao lưu mới nhất để lần Render restart tiếp theo tự tìm & khôi phục qua getChat
  const sentMessageId = data?.result?.message_id;
  if (sentMessageId) {
    fetch(`https://api.telegram.org/bot${botToken}/pinChatMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: sentMessageId,
        disable_notification: true,
      }),
    }).catch(() => {});
  }

  console.log(
    `[BACKUP] Đã gửi ${backup.zipFileName} (${(backup.zipSize / 1024).toFixed(1)} KB) về Telegram.`
  );
  return { ok: true, fileName: backup.zipFileName, zipSize: backup.zipSize, messageId: sentMessageId };
}

function startBackupSchedule(getMeta) {
  const hasConfig = Boolean(
    (process.env.TELEGRAM_BOT_TOKEN || '').trim() && (process.env.TELEGRAM_CHAT_ID || '').trim()
  );

  if (!hasConfig) {
    console.log('[BACKUP] Chưa điền TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID trong .env — bỏ qua gửi Telegram.');
  } else {
    console.log('[BACKUP] Đã kích hoạt lịch sao lưu tutien.db (.zip) về Telegram mỗi 10 phút.');
  }

  const timer = setInterval(async () => {
    try {
      const meta = typeof getMeta === 'function' ? getMeta() : {};
      await runTelegramBackup(meta);
    } catch (err) {
      console.error('[BACKUP] Lỗi sao lưu tự động về Telegram:', err.message || err);
    }
  }, BACKUP_INTERVAL_MS);

  return () => clearInterval(timer);
}

module.exports = {
  BACKUP_INTERVAL_MS,
  buildSingleFileZip,
  extractSingleFileZip,
  createCleanBackupZip,
  restoreLatestBackupFromTelegram,
  runTelegramBackup,
  startBackupSchedule,
};
