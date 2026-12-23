// Desconectar WhatsApp desde el panel: desvincula el número, borra la sesión y no se reconecta solo.
// Correr: `node --test backend/tests/whatsapp_disconnect.test.js`
const test   = require('node:test');
const assert = require('node:assert/strict');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://dummy@localhost:1/x';
process.env.NODE_ENV = 'test';

const pool = require('../src/db/pool');
const core = require('../src/services/whatsapp-core');
const T = core.__test;

test('desconectar: avisa a WhatsApp, cierra la conexión y borra la sesión guardada', async () => {
  const queries = [];
  pool.query = async (sql, params) => { queries.push([sql, params]); return { rows: [] }; };
  const calls = [];
  const sock = { logout: async () => { calls.push('logout'); }, end: () => calls.push('end') };
  T.sockets[9001] = sock; T.statuses[9001] = 'connected';
  assert.equal(await core.closeSession(9001), true);
  assert.deepEqual(calls, ['logout', 'end']);
  assert.equal(T.sockets[9001], undefined);
  assert.equal(T.statuses[9001], undefined);
  assert.ok(queries.some(([sql, p]) => /wpp_connected=FALSE, wpp_session=NULL/.test(sql) && p[0] === 9001));
});

test('desconectar: si WhatsApp no responde, igual borra la sesión', async () => {
  const queries = [];
  pool.query = async (sql) => { queries.push(sql); return { rows: [] }; };
  const sock = { logout: async () => { throw new Error('Connection Closed'); }, end: () => {} };
  T.sockets[9002] = sock;
  assert.equal(await core.closeSession(9002), true);
  assert.equal(T.sockets[9002], undefined);
  assert.ok(queries.some(sql => /wpp_session=NULL/.test(sql)));
});

test('desconectar sin conexión abierta: igual deja el número desconectado', async () => {
  const queries = [];
  pool.query = async (sql) => { queries.push(sql); return { rows: [] }; };
  assert.equal(await core.closeSession(9003), true);
  assert.ok(queries.some(sql => /wpp_connected=FALSE/.test(sql)));
});
