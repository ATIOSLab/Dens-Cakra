#!/usr/bin/env node
/**
 * Baileys workaround — WhiskeySockets/Baileys#2858 / PR #2883 (belum di-merge).
 *
 * WhatsApp mengirim update status/story kontak ke sebagian akun sebagai stanza
 * top-level `<status>` (bukan `<message from="status@broadcast">`). Baileys tidak
 * mendaftarkan handler untuk stanza itu, sehingga tidak pernah di-ack; ±50 menit
 * kemudian server menutup stream dengan:
 *
 *   <stream:error><ack class="status"/></stream:error>
 *
 * Karena alasan `ack` tidak ada di CODE_MAP, Baileys memetakannya ke badSession
 * (500) dan aplikasi melihatnya sebagai "sesi rusak / butuh QR baru" ⇒ kanal
 * WhatsApp putus-nyambung setiap ±50 menit.
 *
 * Skrip ini menyisipkan handler `CB:status` (memanggil sendMessageAck) ke
 * node_modules/@whiskeysockets/baileys/lib/Socket/messages-recv.js saat build.
 * Idempoten: aman dijalankan berulang, dan otomatis tidak melakukan apa-apa
 * kalau versi baileys yang terpasang sudah memuat fix-nya.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ANCHOR =
  "    ws.on('CB:ack,class:message', (node) => {\n" +
  "        handleBadAck(node).catch(error => onUnexpectedError(error, 'handling bad ack'));\n" +
  '    });\n';

const INSERT =
  "    // WhatsApp delivers contacts' statuses to some accounts as a top-level <status> stanza\n" +
  '    // instead of <message from="status@broadcast">. Baileys registers no handler for it, so it\n' +
  '    // is never acked and the server ends the stream ~50 minutes later with\n' +
  '    // <stream:error><ack class="status"/></stream:error> (mapped to badSession/500).\n' +
  '    // Upstream: WhiskeySockets/Baileys#2858, PR #2883 (unmerged in 7.0.0).\n' +
  '    // Applied by apps/be/scripts/patch-baileys-status-ack.mjs during build.\n' +
  "    ws.on('CB:status', (node) => {\n" +
  "        sendMessageAck(node).catch(error => onUnexpectedError(error, 'acking status stanza'));\n" +
  '    });\n';

let baileysVersion = 'unknown';
let target;
try {
  const baileysPkg = require.resolve('@whiskeysockets/baileys/package.json', {
    paths: [packageRoot],
  });
  baileysVersion = JSON.parse(readFileSync(baileysPkg, 'utf8')).version;
  target = path.join(path.dirname(baileysPkg), 'lib', 'Socket', 'messages-recv.js');
} catch (error) {
  console.error(`[patch-baileys] FATAL: @whiskeysockets/baileys tidak ditemukan — ${error.message}`);
  process.exit(1);
}

if (!existsSync(target)) {
  console.error(`[patch-baileys] FATAL: file target tidak ada: ${target}`);
  process.exit(1);
}

const source = readFileSync(target, 'utf8');

if (source.includes("CB:status")) {
  console.log(`[patch-baileys] baileys ${baileysVersion}: sudah memuat handler CB:status — tidak ada perubahan.`);
  process.exit(0);
}

if (!source.includes(ANCHOR)) {
  console.error(
    `[patch-baileys] FATAL: anchor registrasi CB:ack,class:message tidak ditemukan di baileys ${baileysVersion}.\n` +
      `                 Format internal berubah — perbarui ANCHOR di skrip ini (hilangnya ack <status> bikin\n` +
      `                 kanal WhatsApp putus-nyambung tiap ~50 menit, lihat Baileys#2858).`,
  );
  process.exit(1);
}

writeFileSync(target, source.replace(ANCHOR, ANCHOR + INSERT), 'utf8');
console.log(`[patch-baileys] baileys ${baileysVersion}: handler CB:status disisipkan (Baileys#2858).`);
