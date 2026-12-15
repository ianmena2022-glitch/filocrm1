// Al reconectar no se pisa la sesión local (claves al día) con la copia de la DB (atrasada).
// Correr: `node --test backend/tests/whatsapp_restore.test.js`
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://dummy@localhost:1/x';
process.env.NODE_ENV = 'test';
process.env.BAILEYS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'filo-restore-test-'));

const pool = require('../src/db/pool');
const core = require('../src/services/whatsapp-core');
const { restoreSessionFromDB } = core.__test;

const dir = (id) => path.join(process.env.BAILEYS_DIR, `shop_${id}`);
const write = (id, file, obj) => { fs.mkdirSync(dir(id), { recursive: true }); fs.writeFileSync(path.join(dir(id), file), JSON.stringify(obj)); };
const read = (id, file) => JSON.parse(fs.readFileSync(path.join(dir(id), file), 'utf8'));
function dbHas(session) {
  pool.query = async () => ({ rows: [{ wpp_session: session ? JSON.stringify(session) : null }] });
}

const creds = (num) => ({ me: { id: `${num}:12@s.whatsapp.net` } });

test('corte normal: la sesión local del mismo número no se pisa con la copia vieja', async () => {
  write(1, 'creds.json', creds('5491100000001'));
  write(1, 'session-a.json', { v: 'nueva' });
  dbHas({ 'creds.json': creds('5491100000001'), 'session-a.json': { v: 'vieja' } });
  assert.equal(await restoreSessionFromDB(1), true);
  assert.equal(read(1, 'session-a.json').v, 'nueva');
});

test('servicio recién arrancado (sin archivos locales): se restaura de la DB', async () => {
  dbHas({ 'creds.json': creds('5491100000002'), 'session-a.json': { v: 'db' } });
  assert.equal(await restoreSessionFromDB(2), true);
  assert.equal(read(2, 'session-a.json').v, 'db');
});

test('archivos locales de otro número: se borran y se usa la DB', async () => {
  write(3, 'creds.json', creds('5491100000099'));
  write(3, 'session-viejo.json', { v: 'otro número' });
  dbHas({ 'creds.json': creds('5491100000003'), 'session-a.json': { v: 'db' } });
  assert.equal(await restoreSessionFromDB(3), true);
  assert.equal(read(3, 'session-a.json').v, 'db');
  assert.equal(fs.existsSync(path.join(dir(3), 'session-viejo.json')), false);
});

test('sin sesión en la DB (desvinculado): no hay nada que restaurar', async () => {
  write(4, 'creds.json', creds('5491100000004'));
  dbHas(null);
  assert.equal(await restoreSessionFromDB(4), false);
});

// Mensajes que llegaron en cola durante un corte ("append")
const { offlineToAnswer } = core.__test;
const NOW = Date.UTC(2026, 11, 15, 18, 0, 0);
const msg = (jid, fromMe, minAgo) => ({ key: { remoteJid: jid, fromMe, id: `${jid}-${minAgo}` }, messageTimestamp: Math.floor(NOW / 1000) - minAgo * 60 });

test('cola del corte: se atienden los mensajes recientes de clientes', () => {
  const out = offlineToAnswer([msg('a@lid', false, 2), msg('b@lid', false, 40), msg('c@lid', true, 1)], NOW);
  assert.deepEqual(out.map(m => m.key.remoteJid), ['a@lid']);
});

test('cola del corte: si el local ya contestó a mano después, el bot no se mete', () => {
  const out = offlineToAnswer([msg('a@lid', false, 5), msg('a@lid', true, 3), msg('b@lid', true, 6), msg('b@lid', false, 4)], NOW);
  assert.deepEqual(out.map(m => m.key.remoteJid), ['b@lid']);
});

test('cola del corte: acepta la hora como Long de protobuf', () => {
  const m = msg('a@lid', false, 1); const ts = m.messageTimestamp;
  m.messageTimestamp = { toNumber: () => ts };
  assert.equal(offlineToAnswer([m], NOW).length, 1);
});
