// Bot de WhatsApp: chats atendidos a mano, contexto del chat, números que no reciben nada y
// respuesta de respaldo si la IA falla. Correr: `node --test backend/tests/whatsapp_bot_reliability.test.js`
const test   = require('node:test');
const assert = require('node:assert/strict');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://dummy@localhost:1/x';
process.env.NODE_ENV = 'test';

const pool = require('../src/db/pool');
const core = require('../src/services/whatsapp-core');
const ai   = require('../src/services/ai');
const T = core.__test;

test('chat atendido a mano: el bot no responde por 6 h, aunque escriban por @lid o por número', () => {
  const now = Date.now();
  T._noteHuman(1, '123456789@lid', '5491155550000', now - 30 * 60000);
  assert.ok(T.humanHandledFor(1, '123456789@lid', null, now));
  assert.ok(T.humanHandledFor(1, '5491155550000@s.whatsapp.net', '5491155550000', now));
  assert.equal(T.humanHandledFor(1, '999@lid', '5491100000000', now), 0);       // otro chat
  assert.equal(T.humanHandledFor(2, '123456789@lid', null, now), 0);            // otro negocio
  assert.equal(T.humanHandledFor(1, '123456789@lid', null, now + 7 * 3600000), 0); // pasaron 6 h
});

test('mensajes propios: lo que manda FILO no cuenta como escrito a mano', () => {
  T._markOwnId(1, 'ABC123');
  assert.equal(T._isOwnId(1, 'ABC123'), true);
  assert.equal(T._isOwnId(1, 'OTRO'), false);
});

test('contexto del chat: guarda los últimos mensajes y se lo pasa al filtro', () => {
  T._noteChat(3, '77@lid', null, 'cliente', 'Te extraño mucho');
  T._noteChat(3, '77@lid', null, 'negocio', 'Yo también, nos vemos a la noche');
  const h = T.chatHistory(3, '77@lid', null);
  assert.equal(h.length, 2);
  const prompt = ai._withHistory('Sí amor, cortás muy bien el pelo', h);
  assert.match(prompt, /Mensajes anteriores del chat/);
  assert.match(prompt, /Contacto: "Te extraño mucho"/);
  assert.match(prompt, /Negocio: "Yo también/);
  assert.equal(ai._withHistory('hola', []), 'Mensaje: "hola"');
});

test('número "sordo": conectado 24 h sin recibir nada se detecta; con tráfico no', () => {
  const now = Date.now();
  T.statuses[5] = 'connected';
  T._connectedAt[5] = now - 25 * 3600000;
  assert.ok(T.deafFor(5, now) > 0);
  T._lastTraffic[5] = now - 3600000;
  assert.equal(T.deafFor(5, now), 0);
  T.statuses[5] = 'disconnected';
  T._lastTraffic[5] = 0;
  assert.equal(T.deafFor(5, now), 0);   // desconectado: no aplica
});

test('IA caída con una consulta del negocio: respuesta de respaldo con el link, una vez por hora', async () => {
  process.env.GROQ_API_KEY = 'test';
  pool.query = async (sql) => {
    if (/FROM shops WHERE id/.test(sql)) return { rows: [{ name: 'Barber Test', city: null, address: null, phone: null, booking_slug: 'barber-test-1' }] };
    return { rows: [] };
  };
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 503, text: async () => 'service unavailable', json: async () => ({}) });
  try {
    ai._testReset();
    const r1 = await ai.getAIResponse(9, '5491100001111', 'quiero sacar un turno para mañana');
    assert.match(r1, /Barber Test/);
    assert.match(r1, /reservar\/barber-test-1/);
    const r2 = await ai.getAIResponse(9, '5491100001111', 'quiero sacar un turno para mañana');
    assert.equal(r2, null);   // no repite el respaldo
    assert.ok(ai.aiHealth().fail >= 1);
  } finally { global.fetch = realFetch; }
});
