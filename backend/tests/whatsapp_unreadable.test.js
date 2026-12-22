// Mensajes que no se pueden descifrar: el ajuste a Baileys, cuándo se dan por recibidos y la alerta
// de "recibe pero no puede leer". Correr: `node --test backend/tests/whatsapp_unreadable.test.js`
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://dummy@localhost:1/x';
process.env.NODE_ENV = 'test';

const patch = require('../src/services/baileysPatch');
const core  = require('../src/services/whatsapp-core');
const T = core.__test;

const msg = (id, { ageMin = 0, fromMe = false, jid = '111@lid' } = {}) => ({
  key: { id, fromMe, remoteJid: jid },
  messageTimestamp: Math.floor((Date.now() - ageMin * 60000) / 1000),
});

test('ajuste a Baileys: se aplica una vez y avisa si no encuentra el código', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-'));
  const f = path.join(dir, 'messages-recv.js');
  fs.writeFileSync(f, `antes\n${patch.ANCHOR}\ndespues\n`);
  assert.equal(patch.applyBaileysPatch(f), 'applied');
  const out = fs.readFileSync(f, 'utf8');
  assert.ok(out.includes(patch.MARK));
  assert.ok(out.includes('config.filoGiveUpDecrypt'));
  assert.ok(out.includes('return sendMessageAck(node);'));
  assert.equal(patch.applyBaileysPatch(f), 'already');
  fs.writeFileSync(f, 'otra version de baileys\n');
  assert.throws(() => patch.applyBaileysPatch(f), /no se encontró/);
});

test('ajuste a Baileys: la versión instalada lo acepta y sigue cargando', async () => {
  patch.applyBaileysPatch();               // idempotente
  assert.ok(patch.isPatched());
  const b = await import('@whiskeysockets/baileys');
  assert.equal(typeof b.default, 'function');
});

test('mensaje reciente ilegible: se reintenta dos veces y a la tercera se da por recibido', () => {
  const m = msg('REC1');
  assert.equal(T._giveUpDecrypt(10, m), false);
  assert.equal(T._giveUpDecrypt(10, m), false);
  assert.equal(T._giveUpDecrypt(10, m), true);
  assert.equal(T._giveUpDecrypt(11, msg('REC1')), false);   // otro negocio, mismo id: cuenta aparte
});

test('mensaje viejo ilegible (la cola que WhatsApp reenvía): se da por recibido de entrada', () => {
  assert.equal(T._giveUpDecrypt(12, msg('OLD1', { ageMin: 90 })), true);
  assert.equal(T._giveUpDecrypt(12, msg('NEW1', { ageMin: 30 })), false);
});

test('alerta: varios mensajes recientes de clientes ilegibles y ninguno leído', () => {
  const S = 20;
  T.statuses[S] = 'connected';
  for (let i = 0; i < 5; i++) T._giveUpDecrypt(S, msg(`A${i}`, { jid: i % 2 ? '1@lid' : '2@s.whatsapp.net' }));
  assert.equal(T.unreadableFor(S), 5);
  T._lastRead[S] = Date.now() - 10 * 60000;    // se leyó uno hace 10 min: el número anda
  assert.equal(T.unreadableFor(S), 0);
  T._lastRead[S] = 0;
  T.statuses[S] = 'disconnected';
  assert.equal(T.unreadableFor(S), 0);         // desconectado: no aplica
});

test('alerta: no salta por un solo chat roto, la cola vieja ni los mensajes propios', () => {
  const S = 21;
  T.statuses[S] = 'connected';
  for (let i = 0; i < 6; i++) T._giveUpDecrypt(S, msg(`B${i}`, { jid: 'solo@lid' }));
  assert.equal(T.unreadableFor(S), 0);         // todos del mismo chat
  const S2 = 22;
  T.statuses[S2] = 'connected';
  for (let i = 0; i < 6; i++) T._giveUpDecrypt(S2, msg(`C${i}`, { ageMin: 180, jid: `${i}@lid` }));
  for (let i = 0; i < 6; i++) T._giveUpDecrypt(S2, msg(`D${i}`, { fromMe: true, jid: `${i}@lid` }));
  assert.equal(T.unreadableFor(S2), 0);        // cola vieja (3 h) y mensajes del propio celular
  // Reintentos del mismo mensaje cuentan una sola vez
  const S3 = 23;
  T.statuses[S3] = 'connected';
  for (let r = 0; r < 3; r++) for (let i = 0; i < 2; i++) T._giveUpDecrypt(S3, msg(`E${i}`, { jid: `${i}@lid` }));
  assert.equal(T.unreadableFor(S3), 0);        // 2 mensajes distintos, no 6
});
