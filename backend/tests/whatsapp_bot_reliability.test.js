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

test('chat atendido a mano: el bot no responde por 1 h, aunque escriban por @lid o por número', () => {
  const now = Date.now();
  T._noteHuman(1, '123456789@lid', '5491155550000', now - 30 * 60000);
  assert.ok(T.humanHandledFor(1, '123456789@lid', null, now));
  assert.ok(T.humanHandledFor(1, '5491155550000@s.whatsapp.net', '5491155550000', now));
  assert.equal(T.humanHandledFor(1, '999@lid', '5491100000000', now), 0);       // otro chat
  assert.equal(T.humanHandledFor(2, '123456789@lid', null, now), 0);            // otro negocio
  assert.equal(T.humanHandledFor(1, '123456789@lid', null, now + 61 * 60000), 0);   // pasó la hora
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

// ─── Gemini primero, Groq de respaldo ─────────────────────────────────────
const resp = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body, text: async () => JSON.stringify(body),
});
const chatOk = (content) => resp(200, { choices: [{ message: { content }, finish_reason: 'stop' }] });

test('IA: elige el Flash-Lite estable más nuevo', () => {
  assert.equal(ai.pickGeminiModel(['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview-06', 'gemini-3.1-flash-lite-tts']), 'gemini-3.1-flash-lite');
  assert.equal(ai.pickGeminiModel(['gemini-3.5-flash-lite-preview']), 'gemini-3.5-flash-lite-preview');
  assert.equal(ai.pickGeminiModel(['gemini-2.5-pro']), null);
});

test('IA: usa Gemini y, si se queda sin cupo, contesta Groq', async () => {
  process.env.GEMINI_API_KEY = 'g'; process.env.GROQ_API_KEY = 'q'; process.env.GEMINI_MODEL = 'gemini-test-flash-lite';
  const realFetch = global.fetch; const calls = [];
  try {
    global.fetch = async (url) => { calls.push(new URL(url).host); return /googleapis/.test(url) ? chatOk('desde gemini') : chatOk('desde groq'); };
    let r = await ai.llmChat({ messages: [{ role: 'user', content: 'hola' }], max_tokens: 50 });
    assert.equal(r.provider, 'gemini');
    assert.equal((await r.json()).choices[0].message.content, 'desde gemini');

    calls.length = 0;
    global.fetch = async (url) => /googleapis/.test(url)
      ? resp(429, { error: 'quota' }, { 'retry-after': '3600' })
      : chatOk('desde groq');
    r = await ai.llmChat({ messages: [{ role: 'user', content: 'hola' }] });
    assert.equal(r.provider, 'groq');
    // Gemini queda en pausa: la próxima va directo a Groq
    calls.length = 0;
    global.fetch = async (url) => { calls.push(new URL(url).host); return chatOk('desde groq'); };
    r = await ai.llmChat({ messages: [{ role: 'user', content: 'hola' }] });
    assert.equal(r.provider, 'groq');
    assert.deepEqual(calls, ['api.groq.com']);
  } finally {
    global.fetch = realFetch; delete process.env.GEMINI_API_KEY; delete process.env.GEMINI_MODEL; process.env.GROQ_API_KEY = 'test';
  }
});

test('IA: respuesta vacía de uno → prueba con el otro; si fallan los dos, ok=false', async () => {
  process.env.GEMINI_API_KEY = 'g2'; process.env.GROQ_API_KEY = 'q'; process.env.GEMINI_MODEL = 'x'; process.env.AI_PROVIDERS = 'groq,gemini';
  const realFetch = global.fetch;
  ai._testReset();
  try {
    global.fetch = async (url) => /groq/.test(url) ? chatOk('') : chatOk('gemini salva');
    let r = await ai.llmChat({ messages: [{ role: 'user', content: 'hola' }] });
    assert.equal(r.provider, 'gemini');
    global.fetch = async () => resp(500, { error: 'down' });
    r = await ai.llmChat({ messages: [{ role: 'user', content: 'hola' }] });
    assert.equal(r.ok, false);
  } finally {
    global.fetch = realFetch; delete process.env.GEMINI_API_KEY; delete process.env.GEMINI_MODEL; delete process.env.AI_PROVIDERS; process.env.GROQ_API_KEY = 'test';
  }
});

// ─── Vincular de nuevo: una conexión vieja que sigue mostrando QR no borra la nueva ──
test('QR: tras volver a vincular, la conexión vieja no pisa ni borra a la nueva', async () => {
  const EventEmitter = require('node:events');
  const made = [];
  const fakeBaileys = {
    default: () => {
      const ev = new EventEmitter();
      const sock = { ev: { on: (n, f) => ev.on(n, f) }, emit: (n, d) => ev.emit(n, d), ended: false,
        end() { this.ended = true; }, sendPresenceUpdate: async () => {}, user: { id: '5491100000000:1@s.whatsapp.net' } };
      made.push(sock); return sock;
    },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
    useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
    Browsers: { ubuntu: () => ['Ubuntu', 'Chrome', '1'] },
    makeCacheableSignalKeyStore: (k) => k,
  };
  const realQuery = pool.query;
  pool.query = async () => ({ rows: [], rowCount: 0 });
  T._setBaileys(fakeBaileys);
  const SHOP = 777001;
  try {
    const until = async (f) => { for (let i = 0; i < 100 && !f(); i++) await new Promise(r => setTimeout(r, 10)); };
    const p1 = core.startSession(SHOP).catch(() => {});
    await until(() => made.length === 1);
    const a = made[0];
    a.emit('connection.update', { qr: 'qr-a' });            // el dueño ve el primer QR…
    await p1;
    const p2 = core.startSession(SHOP).catch(() => {});      // …y toca "conectar" de nuevo
    await until(() => made.length === 2);
    assert.equal(a.ended, true, 'la conexión vieja se cierra al volver a vincular');
    const b = made[1];
    assert.notEqual(a, b);
    await new Promise(r => { b.emit('connection.update', { connection: 'open' }); setTimeout(r, 30); });
    assert.equal(T.statuses[SHOP], 'connected');
    for (let i = 0; i < 8; i++) a.emit('connection.update', { qr: 'qr-viejo-' + i }); // la vieja sigue tirando QR
    await new Promise(r => setTimeout(r, 30));
    assert.equal(T.sockets[SHOP], b, 'la conexión nueva sigue registrada');
    assert.equal(T.statuses[SHOP], 'connected', 'no queda en límite de QR');
    assert.equal(T.qrAttempts[SHOP] || 0, 0, 'los QR viejos no cuentan');
  } finally {
    pool.query = realQuery;
    T._setBaileys(null);
    for (const k of Object.keys(T.sockets)) if (String(k) === String(SHOP)) delete T.sockets[k];
  }
});
