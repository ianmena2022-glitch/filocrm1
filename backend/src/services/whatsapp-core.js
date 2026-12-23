// Antes de cargar Baileys: que libsignal no imprima sesiones con claves privadas en los logs
const _quietSignal = require('./quietSignalLogs');
_quietSignal.install();

// Baileys v7 — ESM-only, lazy dynamic import desde CJS
let _baileys = null;
async function getBaileys() {
  if (!_baileys) {
    // Ajuste para no reintentar para siempre mensajes que no se pueden descifrar (ver baileysPatch.js).
    // En producción ya viene aplicado desde el build; acá es por si no.
    try { require('./baileysPatch').applyBaileysPatch(); }
    catch (e) { console.error('[WPP] ⚠️ no se pudo aplicar el ajuste a Baileys:', e.message); }
    _baileys = await import('@whiskeysockets/baileys');
  }
  return _baileys;
}

const { Boom } = require('@hapi/boom');
const pool = require('../db/pool');

// ─── Reglas anti-baneo de envío ──────────────────────────────────────────────
// WhatsApp banea números que se comportan como bot: mensajes a desconocidos, ritmo
// constante, ráfagas, volumen alto de golpe y destinatarios que reportan o bloquean.
// TODO envío (respuestas del bot, avisos, promociones) pasa por _deliver() y estas reglas.
//
// Tipos de envío (kind):
//   reply     → respuesta a un mensaje que el cliente nos escribió
//   notify    → aviso transaccional que el cliente espera (turno, seña, fila)
//   marketing → promociones / rescates
//   cold      → primer contacto a un número que no es cliente (prospección)
const wppGuard = (() => {
  const KINDS = ['reply', 'notify', 'marketing', 'cold'];
  const envInt = (name, def) => { const n = parseInt(process.env[name]); return Number.isFinite(n) && n >= 0 ? n : def; };
  const config = () => ({
    dailyCap:        envInt('WPP_DAILY_CAP', 300),         // todos los envíos del día por número
    firstContactCap: envInt('WPP_FIRST_CONTACT_CAP', 40),  // a números sin conversación previa
    marketingCap:    envInt('WPP_MARKETING_CAP', 60),
    coldCap:         envInt('WPP_COLD_CAP', 20),
    recipientHourly: envInt('WPP_RECIPIENT_HOURLY', 6),    // a un mismo destinatario por hora
    marketingCooldownDays: envInt('WPP_MARKETING_COOLDOWN_DAYS', 7),
    // pausa (ms) entre un envío y el siguiente, con jitter aleatorio dentro del rango
    gaps: {
      chat: [envInt('WPP_GAP_CHAT_MIN_MS', 2500),  envInt('WPP_GAP_CHAT_MAX_MS', 6000)],
      bulk: [envInt('WPP_GAP_BULK_MIN_MS', 20000), envInt('WPP_GAP_BULK_MAX_MS', 45000)],
    },
  });
  // El "día" de los topes se reinicia a medianoche, hora Argentina
  const dayKey = (now = Date.now()) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date(now));

  // Freno automático: tras varios envíos fallidos seguidos se pausa el número un rato
  // en vez de seguir insistiendo (insistir con la conexión rota es una señal de bot).
  const BREAKER_FAILS = 5, BREAKER_PAUSE_MS = 30 * 60 * 1000;
  const breaker = Object.create(null);     // shop → { fails, until }
  function failed(shopId, now = Date.now()) {
    const b = breaker[shopId] || (breaker[shopId] = { fails: 0, until: 0 });
    b.fails++;
    if (b.fails >= BREAKER_FAILS) {
      b.fails = 0;
      b.until = now + BREAKER_PAUSE_MS;
      console.warn(`[WPP] shop ${shopId}: ${BREAKER_FAILS} envíos fallidos seguidos — envíos en pausa ${BREAKER_PAUSE_MS / 60000} min`);
    }
  }
  const succeeded = (shopId) => { delete breaker[shopId]; };
  const pausedUntil = (shopId, now = Date.now()) => { const b = breaker[shopId]; return b && b.until > now ? b.until : 0; };

  const counters  = Object.create(null);   // `${shop}:${day}:${bucket}` → n
  const recipient = new Map();             // `${shop}:${phone}` → [timestamps]
  const nextFree  = Object.create(null);   // `${shop}:${lane}` → ms epoch
  const lastDigits = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
  const guardError = (code, message) => { const e = new Error(message); e.code = code; return e; };

  // Lanza si el envío no corresponde. No modifica contadores (eso lo hace record()).
  function check(shopId, phone, kind, { firstContact = false, now = Date.now() } = {}) {
    if (!KINDS.includes(kind)) kind = 'notify';
    const paused = pausedUntil(shopId, now);
    if (paused)
      throw guardError('CIRCUIT_OPEN', `WhatsApp en pausa por envíos fallidos; se reintenta en ${Math.ceil((paused - now) / 60000)} min`);
    const c = config();
    const day = dayKey(now);
    const get = (b) => counters[`${shopId}:${day}:${b}`] || 0;
    if (get('total') >= c.dailyCap)
      throw guardError('DAILY_CAP', `WhatsApp: límite diario de ${c.dailyCap} mensajes alcanzado (se reinicia a medianoche)`);
    if (kind === 'marketing' && get('marketing') >= c.marketingCap)
      throw guardError('MARKETING_CAP', `WhatsApp: límite diario de ${c.marketingCap} mensajes promocionales alcanzado`);
    if (kind === 'cold' && get('cold') >= c.coldCap)
      throw guardError('COLD_CAP', `WhatsApp: límite diario de ${c.coldCap} primeros contactos alcanzado`);
    if (kind !== 'reply' && firstContact && get('first') >= c.firstContactCap)
      throw guardError('FIRST_CONTACT_CAP', `WhatsApp: límite diario de ${c.firstContactCap} mensajes a contactos nuevos alcanzado`);
    const list = (recipient.get(`${shopId}:${lastDigits(phone)}`) || []).filter(t => now - t < 3600000);
    if (list.length >= c.recipientHourly)
      throw guardError('RECIPIENT_RATE', 'WhatsApp: demasiados mensajes a este mismo número en la última hora');
  }

  function record(shopId, phone, kind, { firstContact = false, now = Date.now() } = {}) {
    if (!KINDS.includes(kind)) kind = 'notify';
    const day = dayKey(now);
    const inc = (b) => { const k = `${shopId}:${day}:${b}`; counters[k] = (counters[k] || 0) + 1; };
    inc('total');
    if (kind !== 'reply') inc('proactive');   // lo que sale sin que el cliente haya escrito recién
    if (kind === 'marketing') inc('marketing');
    if (kind === 'cold') inc('cold');
    if (kind !== 'reply' && firstContact) inc('first');
    if (onRecord) { try { onRecord(shopId, day); } catch (_) {} }
    const key = `${shopId}:${lastDigits(phone)}`;
    const list = (recipient.get(key) || []).filter(t => now - t < 3600000);
    list.push(now);
    recipient.set(key, list);
    // Limpieza ocasional de días viejos y destinatarios inactivos
    if (Math.random() < 0.02) {
      for (const k of Object.keys(counters)) if (!k.includes(`:${day}:`)) delete counters[k];
      for (const [k, v] of recipient) if (!v.length || now - v[v.length - 1] > 3600000) recipient.delete(k);
    }
  }

  const countToday = (shopId, bucket = 'total', now = Date.now()) => counters[`${shopId}:${dayKey(now)}:${bucket}`] || 0;
  // Suma 1 a un contador del día que no es un envío (ej. 'drops' = cortes de conexión)
  function note(shopId, bucket, now = Date.now()) {
    const day = dayKey(now);
    const k = `${shopId}:${day}:${bucket}`;
    counters[k] = (counters[k] || 0) + 1;
    if (onRecord) { try { onRecord(shopId, day); } catch (_) {} }
  }

  // Reserva el próximo "turno" de envío del número y devuelve cuántos ms hay que esperar.
  // Chat y promociones van por carriles separados: una tanda de promociones no demora la
  // respuesta a un cliente que acaba de escribir.
  function reserve(shopId, kind, { now = Date.now(), rand = Math.random } = {}) {
    const c = config();
    const lane = (kind === 'marketing' || kind === 'cold') ? 'bulk' : 'chat';
    const [min, max] = c.gaps[lane];
    const key = `${shopId}:${lane}`;
    const start = Math.max(now, nextFree[key] || 0);
    nextFree[key] = start + min + Math.floor(rand() * Math.max(0, max - min));
    return start - now;
  }

  // Pedidos de baja: solo frases inequívocas ("cancelar" suelto puede ser un turno)
  const normalizeText = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
  const OPT_OUT_WHOLE = /^(stop|baja|basta|parar|unsubscribe|desuscribir(me)?|darme de baja|dame de baja|dar de baja)[\s.!]*$/;
  const OPT_OUT_PHRASES = [
    /\bno (quiero|deseo|necesito) (recibir|mas mensajes|que me (escriban|manden|envien|molesten|contacten))/,
    /\b(dejen|deja|dejame|dejenme) de (escribir|escribirme|mandar|mandarme|enviar|enviarme|molestar|molestarme)/,
    /\bno me (escriban|escribas|manden|mandes|envien|envies|molesten|molestes|contacten|contactes)\b/,
    /\bsacame de (la|esta|su) (lista|base)/,
    /\bbaja de (los )?mensajes/,
    /\bno (quiero|deseo) (ser )?(contactado|contactada)/,
  ];
  function isOptOutIntent(text) {
    const t = normalizeText(text);
    if (!t || t.length > 200) return false;
    return OPT_OUT_WHOLE.test(t) || OPT_OUT_PHRASES.some(r => r.test(t));
  }

  // Persistencia (la conecta whatsapp.js): los topes del día sobreviven a un reinicio/deploy
  let onRecord = null;
  const setOnRecord = (fn) => { onRecord = fn; };
  const snapshot = (shopId, day) => {
    const out = {};
    for (const b of ['total', 'proactive', 'marketing', 'cold', 'first', 'drops']) out[b] = counters[`${shopId}:${day}:${b}`] || 0;
    return out;
  };
  // Carga un contador guardado (nunca baja lo que ya se contó en memoria)
  const seed = (shopId, day, bucket, n) => {
    const k = `${shopId}:${day}:${bucket}`;
    counters[k] = Math.max(counters[k] || 0, parseInt(n) || 0);
  };

  function __reset() {
    for (const k of Object.keys(counters)) delete counters[k];
    for (const k of Object.keys(nextFree)) delete nextFree[k];
    for (const k of Object.keys(breaker)) delete breaker[k];
    recipient.clear();
  }
  return { KINDS, config, check, record, reserve, countToday, isOptOutIntent, lastDigits, dayKey, __reset,
           failed, succeeded, pausedUntil, setOnRecord, snapshot, seed, note };
})();
const fs   = require('fs');
const os   = require('os');
const path = require('path');

// Directorio base para sesiones Baileys (override con BAILEYS_DIR)
const BAILEYS_BASE = process.env.BAILEYS_DIR || path.join(os.tmpdir(), 'filo_baileys');
try { fs.mkdirSync(BAILEYS_BASE, { recursive: true }); } catch(_){}
function baileysDir(shopId) { return path.join(BAILEYS_BASE, `shop_${shopId}`); }

// Mapa de sockets activos por shopId
const sockets  = {};
// Última actividad (ms epoch) por shopId para idle sweeper + LRU
const _lastActivity = Object.create(null);
function _touch(shopId) { _lastActivity[shopId] = Date.now(); }

// Config: idle TTL + hard cap (configurable por env, con defaults seguros).
// WPP_IDLE_TTL_MIN=0 (default) DESACTIVA el idle-sweep → sesiones hot para siempre
// mientras alcance el cap. Esto garantiza que el bot IA nunca se pierda mensajes.
// Pasá un valor >0 si querés que cierre sockets inactivos tras N minutos.
const WPP_IDLE_TTL_MS   = (parseInt(process.env.WPP_IDLE_TTL_MIN) || 0) * 60 * 1000;
const WPP_MAX_SESSIONS  = parseInt(process.env.WPP_MAX_SESSIONS) || 50;
const WPP_SWEEP_EVERY   = 5 * 60 * 1000;
const qrCodes  = {};
const statuses = {};
const decryptErrors = {};
const ciphertextLastWarning = {}; // debounce: última vez que se avisó por JID
const _cipherResetAt = new Map();  // `${shopId}:${jid}` → último reset de sesión Signal

// Backoff de QR — evita rate-limit de WhatsApp por demasiados intentos de vinculación
const qrAttempts     = {}; // shopId -> cantidad de QRs generados en la sesión actual
const qrCooldownUntil = {}; // shopId -> timestamp hasta el que no se puede generar QR
// Si nadie escanea, el QR se renueva solo unas veces (~3 min) y después se corta. No hay espera
// para volver a intentar: antes se bloqueaba 30 min y el dueño quedaba sin poder vincular.
const MAX_QR_ATTEMPTS  = 8;

// Registrar una única vez el handler de unhandledRejection para errores de conexión no fatales
if (!global.__filoWppUnhandledRejectionBound) {
  global.__filoWppUnhandledRejectionBound = true;
  process.on('unhandledRejection', (reason) => {
    if (reason?.message?.includes('Connection Closed') || reason?.output?.statusCode === 428) {
      console.log(`[WPP] Error de conexión capturado (no fatal): ${reason.message}`);
    }
  });
}

// Fix #15: limpiar entradas de ciphertextLastWarning con más de 10 minutos
const _ciphertextCleanupInterval = setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const jid of Object.keys(ciphertextLastWarning)) {
    if (ciphertextLastWarning[jid] < cutoff) delete ciphertextLastWarning[jid];
  }
}, 10 * 60 * 1000);
if (typeof _ciphertextCleanupInterval.unref === 'function') _ciphertextCleanupInterval.unref();

// Health check: cada 2 min verifica que el socket siga vivo con el mismo ping que usa
// WhatsApp Web. Antes se mandaba presencia 'available', lo que dejaba el número "en línea"
// las 24 hs (señal fuerte de bot y el celular del dueño deja de recibir notificaciones).
// Si falla 2 veces consecutivas, marcamos wpp_connected=FALSE y lanzamos reconexión.
// Esto detecta sockets zombies (WS muerto sin disparar connection.close) que normalmente
// hacían que sendText se cuelgue 30s.
// De paso, cada 10 min guarda la sesión en la DB: si el servicio se cae de golpe, al volver
// restaura claves recientes y no una copia vieja (que provoca "Bad MAC" con los contactos).
const healthIntervals = {};
const healthFailures = {};
const healthTicks = {};
function _pingWA(sock) {
  if (!sock.ws?.isOpen) return Promise.reject(new Error('ws_closed'));
  return sock.query({
    tag: 'iq',
    attrs: { id: sock.generateMessageTag(), to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' },
    content: [{ tag: 'ping', attrs: {} }],
  });
}
function startHealthCheck(shopId) {
  stopHealthCheck(shopId);
  healthFailures[shopId] = 0;
  healthTicks[shopId] = 0;
  const h = setInterval(async () => {
    const sock = sockets[shopId];
    if (!sock || statuses[shopId] !== 'connected') { stopHealthCheck(shopId); return; }
    try {
      // Timeout agresivo para detectar zombies
      await Promise.race([
        _pingWA(sock),
        new Promise((_, rej) => setTimeout(() => rej(new Error('health_timeout')), 10000))
      ]);
      healthFailures[shopId] = 0;
      healthTicks[shopId] = (healthTicks[shopId] || 0) + 1;
      if (healthTicks[shopId] % 5 === 0) await saveSessionToDB(shopId);
      if (healthTicks[shopId] % 15 === 0) _checkDeaf(shopId).catch(() => {});
      if (healthTicks[shopId] % 5 === 0) _checkUnreadable(shopId).catch(() => {});
    } catch (e) {
      healthFailures[shopId] = (healthFailures[shopId] || 0) + 1;
      console.warn(`[WPP health] shop ${shopId} fallo ${healthFailures[shopId]}/2: ${e.message}`);
      if (healthFailures[shopId] >= 2) {
        console.warn(`[WPP health] shop ${shopId} zombie detectado — forzando reconexión`);
        statuses[shopId] = 'disconnected';
        try { sock.end?.(new Error('zombie detected')); } catch(_){}
        delete sockets[shopId];
        stopHealthCheck(shopId);
        reconnectAfterDrop(shopId);
      }
    }
  }, 2 * 60 * 1000);
  if (typeof h.unref === 'function') h.unref();
  healthIntervals[shopId] = h;
}
function stopHealthCheck(shopId) {
  if (healthIntervals[shopId]) { clearInterval(healthIntervals[shopId]); delete healthIntervals[shopId]; }
  delete healthFailures[shopId];
  delete healthTicks[shopId];
}

// Dedup de mensajes entrantes por shopId:msgId
const processedMsgIds = new Set();

const { normalizePhoneAR, renderTemplate, varyGreeting } = require('./wppText');

// Simula escritura humana antes de mandar: presence 'composing' + delay según largo del msg.
// Reduce señales que WhatsApp usa para detectar bots.
async function simulateTyping(sock, jid, messageLength = 100) {
  if (!sock || !jid) return;
  try {
    // Delay base: ~1.2s por 100 chars + jitter aleatorio (±500ms), capeado en 4s
    const base = Math.min(1200 + Math.round(messageLength * 12), 4000);
    const jitter = Math.round(Math.random() * 1000) - 500;
    const delayMs = Math.max(800, base + jitter);
    try { await sock.presenceSubscribe(jid); } catch(_) {}
    try { await sock.sendPresenceUpdate('composing', jid); } catch(_) {}
    await new Promise(r => setTimeout(r, delayMs));
    try { await sock.sendPresenceUpdate('paused', jid); } catch(_) {}
    // Volver a "ausente": si el servidor queda como dispositivo activo, el celular del dueño
    // deja de mostrar las notificaciones de WhatsApp (cree que lo está usando en otro lado).
    try { await sock.sendPresenceUpdate('unavailable'); } catch(_) {}
  } catch(e) {
    // No bloquear el envío si falla el presence update
    console.warn('[WPP] simulateTyping error (no-fatal):', e.message);
  }
}

// Topes diarios guardados en la base: si el servidor se reinicia (deploy), el conteo del día
// sigue donde estaba en vez de volver a cero.
let _wppCountersReady = null;
function _ensureWppCounters() {
  if (!_wppCountersReady) {
    _wppCountersReady = pool.query(`CREATE TABLE IF NOT EXISTS wpp_daily_counters (
        shop_id INTEGER NOT NULL, day DATE NOT NULL, bucket VARCHAR(20) NOT NULL, n INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (shop_id, day, bucket))`)
      .then(async () => {
        const today = wppGuard.dayKey();
        const r = await pool.query('SELECT shop_id, bucket, n FROM wpp_daily_counters WHERE day=$1', [today]);
        r.rows.forEach(row => wppGuard.seed(row.shop_id, today, row.bucket, row.n));
        pool.query(`DELETE FROM wpp_daily_counters WHERE day < CURRENT_DATE - 7`).catch(() => {});
      })
      .catch(e => { _wppCountersReady = null; console.warn('[WPP] contadores diarios:', e.message); });
  }
  return _wppCountersReady;
}
const _wppFlushTimers = {};
wppGuard.setOnRecord((shopId, day) => {
  const key = `${shopId}:${day}`;
  if (_wppFlushTimers[key]) return;
  _wppFlushTimers[key] = setTimeout(async () => {
    delete _wppFlushTimers[key];
    try {
      await _ensureWppCounters();
      const snap = wppGuard.snapshot(shopId, day);
      for (const [bucket, n] of Object.entries(snap)) {
        if (!n) continue;
        await pool.query(
          `INSERT INTO wpp_daily_counters (shop_id, day, bucket, n) VALUES ($1,$2,$3,$4)
           ON CONFLICT (shop_id, day, bucket) DO UPDATE SET n = GREATEST(wpp_daily_counters.n, EXCLUDED.n)`,
          [parseInt(shopId), day, bucket, n]);
      }
    } catch (e) { console.warn('[WPP] no se pudo guardar el contador:', e.message); }
  }, 3000);
  if (typeof _wppFlushTimers[key].unref === 'function') _wppFlushTimers[key].unref();
});
if (process.env.NODE_ENV !== 'test') setTimeout(() => { _ensureWppCounters(); }, 5000).unref?.();

// Reconexiones automáticas. WhatsApp corta la conexión sola más o menos una vez por hora (error
// de stream sin código: en Baileys < 7.2 llega como 500) y WhatsApp Web se reconecta enseguida.
// Esperar minutos en ese caso dejaba al número sin bot y sin envíos. Ahora el primer corte se
// reconecta a los ~5 s; si se corta varias veces seguidas (últimos 20 min), se espera cada vez
// más (con algo de azar), para no insistir como un bot con una conexión rota.
const DROP_WINDOW_MS = 20 * 60 * 1000;
const _recentDrops = Object.create(null);   // shopId → [timestamps de cortes de la última hora]
function recordDrop(shopId, now = Date.now()) {
  const list = (_recentDrops[shopId] || []).filter(t => now - t < DROP_WINDOW_MS);
  list.push(now);
  _recentDrops[shopId] = list;
  wppGuard.note(shopId, 'drops', now);  // para la salud del número en el admin
  return list.length;
}
function recentDrops(shopId, now = Date.now()) {
  return (_recentDrops[shopId] || []).filter(t => now - t < DROP_WINDOW_MS).length;
}
// drops: cortes en los últimos 20 min (incluido este) · attempt: intentos seguidos sin conectar
function reconnectDelayMs(drops, attempt = 1, rand = Math.random) {
  // 1 corte: ~5 s · 2: ~30 s · 3: ~2 min · 4: ~10 min · 5 o más: ~30 min
  const byDrops = [5000, 30000, 2 * 60000, 10 * 60000, 30 * 60000][Math.min(Math.max(drops, 1), 5) - 1];
  // intentos fallidos seguidos: 5 s, 15 s, 45 s, 2¼ min… hasta 30 min
  const byAttempt = Math.min(5000 * 3 ** Math.max(0, attempt - 1), 30 * 60000);
  const base = Math.max(byDrops, byAttempt);
  return Math.round(base * (0.8 + rand() * 0.4));  // ±20 %
}
// Programa la reconexión después de un corte y devuelve cuánto se espera
function reconnectAfterDrop(shopId, attempt = 1) {
  const drops = recordDrop(shopId);
  const delay = reconnectDelayMs(drops, attempt);
  console.log(`[WPP] Shop ${shopId}: ${drops} corte(s) en los últimos 20 min — reconectando en ${Math.round(delay / 1000)}s`);
  scheduleReconnect(shopId, delay);
  return delay;
}

// Handles de setTimeout de reconexión por shop (para cancelar en clearSession)
const reconnectTimers = {};
function scheduleReconnect(shopId, delay) {
  if (reconnectTimers[shopId]) clearTimeout(reconnectTimers[shopId]);
  reconnectTimers[shopId] = setTimeout(() => {
    delete reconnectTimers[shopId];
    connect(shopId, null, null, null).catch(e => console.error(`[WPP] reconnect ${shopId}:`, e.message));
  }, delay);
  if (typeof reconnectTimers[shopId].unref === 'function') reconnectTimers[shopId].unref();
}
function cancelReconnect(shopId) {
  if (reconnectTimers[shopId]) {
    clearTimeout(reconnectTimers[shopId]);
    delete reconnectTimers[shopId];
  }
}

// Limpiar sesión completamente (tmp + DB)
async function clearSession(shopId) {
  try {
    cancelReconnect(shopId);
    stopHealthCheck(shopId);
    const dir = baileysDir(shopId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log(`Baileys: sesion limpiada en ${dir} para shop ${shopId}`);
    }
    await pool.query('UPDATE shops SET wpp_connected=FALSE, wpp_session=NULL WHERE id=$1', [shopId]);
    console.log(`Baileys: sesion limpiada en DB para shop ${shopId}`);
    // Cerrar la conexión que hubiera (por ejemplo, una que todavía muestra QR). Si solo se la
    // sacaba de la lista seguía viva, y al llegar a su límite de QRs borraba la conexión nueva.
    const old = sockets[shopId];
    delete sockets[shopId];
    if (old) { try { old.end?.(undefined); } catch (_) {} }
    delete statuses[shopId];
    delete decryptErrors[shopId];
    delete _connectedAt[shopId];
    delete _lastTraffic[shopId];
    delete _deafAlertAt[shopId];
    delete _lastRead[shopId];
    delete _unreadable[shopId];
    // Reset backoff al limpiar manualmente
    delete qrAttempts[shopId];
    delete qrCooldownUntil[shopId];
  } catch (e) {
    console.error('clearSession error:', e.message);
  }
}

// Limpiar sesión Signal de un JID específico (para resetear cifrado con ese contacto)
async function clearJidSession(shopId, jid, resolvedPhone) {
  try {
    const dir = authDir(shopId);
    const user = jid.split('@')[0];
    const phoneClean = (resolvedPhone || '').replace(/\D/g, '');
    // fs.promises evita bloquear el event loop en shops con muchos contactos
    const files = await fs.promises.readdir(dir);
    const sessionFiles = files.filter(f => f.startsWith('session-'));
    let removed = 0;
    const unlinks = [];
    for (const f of sessionFiles) {
      const base = f.replace(/^session-/, '').replace(/\.json$/, '');
      const fileUser = base.replace(/_\d+(\.\d+)*$/, '');
      if (fileUser === user || (phoneClean && fileUser === phoneClean)) {
        unlinks.push(fs.promises.unlink(path.join(dir, f)).then(() => removed++).catch(()=>{}));
      }
    }
    await Promise.all(unlinks);
    if (removed === 0) {
      console.log(`[WPP] clearJidSession: sin match para "${user}" / "${phoneClean}". Archivos: ${sessionFiles.slice(0,10).join(', ')}`);
    } else {
      console.log(`[WPP] clearJidSession: ${removed} sesión(es) eliminada(s) para ${jid}`);
      await saveSessionToDB(shopId);
    }
  } catch(e) {
    console.error('clearJidSession error:', e.message);
  }
}

// Limpiar solo las session keys de Signal (no las credenciales principales)
async function clearSignalKeys(shopId) {
  try {
    const dir = baileysDir(shopId);
    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir);
      let removed = 0;
      for (const f of files) {
        if (f.startsWith('session-') || f.includes('pre-key') || f.includes('sender-key')) {
          fs.unlinkSync(path.join(dir, f));
          removed++;
        }
      }
      console.log(`[WPP] ${removed} keys Signal limpiadas para shop ${shopId}`);
    }
  } catch (e) {
    console.error('clearSignalKeys error:', e.message);
  }
}

function authDir(shopId) {
  const dir = baileysDir(shopId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Número vinculado en un creds.json (sin el sufijo de dispositivo), o null
function _credsOwner(creds) {
  const id = creds?.me?.id;
  return id ? String(id).split(':')[0].split('@')[0] : null;
}

// De los mensajes que llegaron en cola tras un corte ("append"), los que el bot debe atender:
// de un cliente (no nuestros), de los últimos OFFLINE_REPLY_MAX_MIN minutos, y sin una respuesta
// del local más nueva en el mismo chat (si ya contestó a mano, el bot no se mete).
const OFFLINE_REPLY_MAX_MIN = 15;
const _tsSec = (t) => (t && typeof t === 'object' && typeof t.toNumber === 'function') ? t.toNumber() : Number(t || 0);
function offlineToAnswer(messages, nowMs = Date.now()) {
  const lastFromMe = {};
  for (const m of messages) {
    if (!m?.key?.fromMe) continue;
    const jid = m.key.remoteJid; const ts = _tsSec(m.messageTimestamp);
    if (ts > (lastFromMe[jid] || 0)) lastFromMe[jid] = ts;
  }
  return messages.filter(m => {
    if (!m?.key || m.key.fromMe) return false;
    const ts = _tsSec(m.messageTimestamp);
    if (!ts || nowMs / 1000 - ts > OFFLINE_REPLY_MAX_MIN * 60) return false;
    return !(lastFromMe[m.key.remoteJid] >= ts);
  });
}

// Restaurar sesión desde PostgreSQL — todos los archivos de auth.
// La copia de la DB se guarda cada tanto (hasta 10 min de atraso) y las claves de cifrado de cada
// chat cambian con cada mensaje. Si en este servidor ya están los archivos de la sesión (cortes
// normales: la conexión se cae y se reconecta sin reiniciar el servicio), esos son los más nuevos
// y NO se pisan: volver a una copia vieja dejaba las claves atrasadas y los mensajes que entraban
// al reconectar fallaban con "Bad MAC" (el bot no los leía). La DB se usa solo si no hay archivos
// locales (servicio recién arrancado) o si son de otro número.
async function restoreSessionFromDB(shopId) {
  try {
    const result = await pool.query(
      'SELECT wpp_session FROM shops WHERE id=$1',
      [shopId]
    );
    const sessionData = result.rows[0]?.wpp_session;
    if (!sessionData) return false;

    const dir = authDir(shopId);
    const parsed = JSON.parse(sessionData);

    const credsPath = path.join(dir, 'creds.json');
    if (fs.existsSync(credsPath)) {
      let localOwner = null;
      try { localOwner = _credsOwner(JSON.parse(fs.readFileSync(credsPath, 'utf8'))); } catch (_) {}
      const dbOwner = _credsOwner(parsed['creds.json']);
      if (localOwner && localOwner === dbOwner) {
        console.log(`Baileys: sesion local vigente para shop ${shopId}, no se pisa con la copia de la DB`);
        return true;
      }
      // Archivos de otro número (o ilegibles): se borran para no mezclar claves
      for (const f of fs.readdirSync(dir)) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} }
    }

    for (const [filename, content] of Object.entries(parsed)) {
      if (isGroupKeyFile(filename)) continue;   // claves de grupos: no se usan (grupos ignorados)
      fs.writeFileSync(path.join(dir, filename), JSON.stringify(content));
    }
    console.log(`Baileys: sesion restaurada para shop ${shopId} (${Object.keys(parsed).length} archivos)`);
    return true;
  } catch (e) {
    console.error('Error restaurando sesion:', e.message);
    return false;
  }
}

// Guardar sesión en PostgreSQL — todos los archivos de auth
// Guardar la sesión en la DB. La sesión de un número con mucho movimiento pesa varios MB y los
// avisos de cambio llegan en ráfagas: antes se lanzaban varios UPDATE de 10 MB a la vez sobre la
// misma fila, que se bloqueaban entre sí y vencían por tiempo. Ahora: uno por vez por local (si
// llega otro pedido mientras guarda, se hace uno más al terminar), no se reescribe si no cambió
// nada, y no se guardan las claves de grupos (se ignoran desde shouldIgnoreJid: no sirven).
const _saveState = {};   // shopId → { running: Promise|null, again: bool, hash: string }
const isGroupKeyFile = (f) => f.includes('@g.us');

function saveSessionToDB(shopId) {
  const st = _saveState[shopId] || (_saveState[shopId] = { running: null, again: false, hash: null });
  if (st.running) { st.again = true; return st.running; }
  st.running = (async () => {
    try {
      do {
        st.again = false;
        await _saveSessionOnce(shopId, st);
      } while (st.again);
    } finally {
      st.running = null;
    }
  })();
  return st.running;
}

async function _saveSessionOnce(shopId, st) {
  try {
    const dir = authDir(shopId);
    if (!fs.existsSync(dir)) return;

    const credsPath = path.join(dir, 'creds.json');
    if (!fs.existsSync(credsPath)) return;

    const sessionData = {};
    const files = fs.readdirSync(dir);
    for (const file of files) {
      if (isGroupKeyFile(file)) {
        try { fs.unlinkSync(path.join(dir, file)); } catch (_) {}
        continue;
      }
      try {
        const raw = fs.readFileSync(path.join(dir, file), 'utf8');
        sessionData[file] = JSON.parse(raw);
      } catch(e) {
        // ignorar archivos no JSON
      }
    }

    const json = JSON.stringify(sessionData);
    const hash = require('crypto').createHash('sha1').update(json).digest('hex');
    if (hash === st.hash) return;   // nada cambió desde el último guardado
    await pool.query('UPDATE shops SET wpp_session=$1 WHERE id=$2', [json, shopId]);
    st.hash = hash;
    console.log(`Baileys: sesion guardada en DB para shop ${shopId} (${Object.keys(sessionData).length} archivos, ${Math.round(json.length / 1024)} kB)`);
  } catch (e) {
    console.error('Error guardando sesion:', e.message);
  }
}

// Descargar media usando API de Baileys v7
async function downloadMediaBuffer(mediaMessage, mediaType) {
  const { downloadContentFromMessage } = await getBaileys();
  const stream = await downloadContentFromMessage(mediaMessage, mediaType);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// Extraer texto de cualquier tipo de mensaje de Baileys
function extractTextFromMessage(msgContent) {
  if (!msgContent) return null;

  if (msgContent.conversation) return msgContent.conversation;
  if (msgContent.extendedTextMessage?.text) return msgContent.extendedTextMessage.text;

  if (msgContent.ephemeralMessage?.message) {
    return extractTextFromMessage(msgContent.ephemeralMessage.message);
  }
  if (msgContent.viewOnceMessage?.message) {
    return extractTextFromMessage(msgContent.viewOnceMessage.message);
  }
  if (msgContent.viewOnceMessageV2?.message) {
    return extractTextFromMessage(msgContent.viewOnceMessageV2.message);
  }
  if (msgContent.documentWithCaptionMessage?.message) {
    return extractTextFromMessage(msgContent.documentWithCaptionMessage.message);
  }
  if (msgContent.editedMessage?.message) {
    return extractTextFromMessage(msgContent.editedMessage.message);
  }

  if (msgContent.imageMessage?.caption) return msgContent.imageMessage.caption;
  if (msgContent.videoMessage?.caption) return msgContent.videoMessage.caption;
  if (msgContent.documentMessage?.caption) return msgContent.documentMessage.caption;

  if (msgContent.buttonsResponseMessage?.selectedDisplayText) return msgContent.buttonsResponseMessage.selectedDisplayText;
  if (msgContent.listResponseMessage?.title) return msgContent.listResponseMessage.title;
  if (msgContent.templateButtonReplyMessage?.selectedDisplayText) return msgContent.templateButtonReplyMessage.selectedDisplayText;

  return null;
}

// Extraer imageMessage o documentMessage desenrollando wrappers de WPP (viewOnce, ephemeral, etc.)
// Devuelve { mediaType: 'image'|'pdf', mediaMsg: <imageMessage|documentMessage> } o null
function extractMediaFromMessage(msgContent) {
  if (!msgContent) return null;

  // Imagen directa
  if (msgContent.imageMessage) return { mediaType: 'image', mediaMsg: msgContent.imageMessage };

  // Documento (PDF u otro)
  if (msgContent.documentMessage) {
    const mime = msgContent.documentMessage.mimetype || '';
    const name = msgContent.documentMessage.fileName || '';
    if (mime.includes('pdf') || name.toLowerCase().endsWith('.pdf')) {
      return { mediaType: 'pdf', mediaMsg: msgContent.documentMessage };
    }
    return null;
  }

  // Desenrollar wrappers comunes
  const inner =
    msgContent.viewOnceMessage?.message ||
    msgContent.viewOnceMessageV2?.message ||
    msgContent.ephemeralMessage?.message ||
    msgContent.documentWithCaptionMessage?.message ||
    msgContent.editedMessage?.message ||
    null;

  if (inner) return extractMediaFromMessage(inner);

  return null;
}

// Buscar pago pendiente (seña o membresía) exactamente si es 1 solo cliente
// Retorna resultado solo si hay exactamente 1 pendiente — evita notificar a múltiples clientes
// Incluye sucursales del enterprise (shops con parent_enterprise_id = shopId)
async function findAnyPendingPayment(shopId) {
  try {
    const senaRes = await pool.query(
      `SELECT a.id, a.sena_amount, s.sena_cbu, c.phone AS client_phone
       FROM appointments a JOIN shops s ON s.id = a.shop_id JOIN clients c ON c.id = a.client_id
       WHERE (a.shop_id=$1 OR s.parent_enterprise_id=$1)
         AND a.status='waiting_sena' AND a.sena_comprobante_status IS NULL
         AND (a.sena_expires_at IS NULL OR a.sena_expires_at > NOW())
         AND c.phone IS NOT NULL AND c.phone != ''
       LIMIT 1`,
      [shopId]
    );
    if (senaRes.rows.length) {
      const r = senaRes.rows[0];
      return { type: 'sena', id: r.id, amount: parseFloat(r.sena_amount), cbu: r.sena_cbu, clientPhone: r.client_phone };
    }

    const memRes = await pool.query(
      `SELECT m.id, m.price_monthly AS price, s.sena_cbu, c.phone AS client_phone
       FROM memberships m JOIN shops s ON s.id = m.shop_id JOIN clients c ON c.id = m.client_id
       WHERE (m.shop_id=$1 OR s.parent_enterprise_id=$1)
         AND m.payment_status IS DISTINCT FROM 'paid'
         AND (m.comprobante_status IS NULL OR m.comprobante_status = 'rejected')
         AND c.phone IS NOT NULL AND c.phone != ''
       ORDER BY m.created_at DESC LIMIT 1`,
      [shopId]
    );
    if (memRes.rows.length) {
      const r = memRes.rows[0];
      return { type: 'membership', id: r.id, amount: parseFloat(r.price), cbu: r.sena_cbu, clientPhone: r.client_phone };
    }

    return null;
  } catch (e) {
    console.error('[WPP] findAnyPendingPayment error:', e.message);
    return null;
  }
}

// Buscar pago pendiente para un teléfono específico (seña o membresía)
// Incluye sucursales del enterprise (shops con parent_enterprise_id = shopId)
async function findPendingPayment(shopId, phone) {
  try {
    const phoneDigits = phone.replace(/[^0-9]/g, '');
    // Usamos SIEMPRE los últimos 10 dígitos como match: para AR es área+número y
    // es estable sin importar si viene con 54, 549, @lid con sufijo, etc.
    // (El fix previo asumía que todo número de 14 que termina en 0 era @lid, lo
    // que corrompía matching de números reales que terminan en 0.)
    const phoneSuffix = phoneDigits.slice(-10);

    const senaRes = await pool.query(
      `SELECT a.id, a.sena_amount, s.sena_cbu
       FROM appointments a
       JOIN shops s ON s.id = a.shop_id
       WHERE (a.shop_id = $1 OR s.parent_enterprise_id = $1)
         AND a.status = 'waiting_sena'
         AND a.sena_comprobante_status IS NULL
         -- Seña vencida: el horario ya se liberó, un comprobante tardío no la confirma sola
         AND (a.sena_expires_at IS NULL OR a.sena_expires_at > NOW())
         AND EXISTS (
           SELECT 1 FROM clients c
           WHERE c.id = a.client_id
             AND regexp_replace(c.phone, '[^0-9]', '', 'g') LIKE $2
         )
       LIMIT 1`,
      [shopId, '%' + phoneSuffix]
    );
    if (senaRes.rows.length) {
      return { type: 'sena', id: senaRes.rows[0].id, amount: parseFloat(senaRes.rows[0].sena_amount), cbu: senaRes.rows[0].sena_cbu };
    }

    const memRes = await pool.query(
      `SELECT m.id, m.price_monthly AS price, s.sena_cbu
       FROM memberships m
       JOIN shops s ON s.id = m.shop_id
       JOIN clients c ON c.id = m.client_id
       WHERE (m.shop_id = $1 OR s.parent_enterprise_id = $1)
         AND m.payment_status IS DISTINCT FROM 'paid'
         AND (m.comprobante_status IS NULL OR m.comprobante_status = 'rejected')
         AND regexp_replace(c.phone, '[^0-9]', '', 'g') LIKE $2
       ORDER BY m.created_at DESC
       LIMIT 1`,
      [shopId, '%' + phoneSuffix]
    );
    if (memRes.rows.length) {
      return { type: 'membership', id: memRes.rows[0].id, amount: parseFloat(memRes.rows[0].price), cbu: memRes.rows[0].sena_cbu };
    }

    return null;
  } catch (e) {
    console.error('[WPP] findPendingPayment error:', e.message);
    return null;
  }
}

// Verificar y procesar comprobante recibido (imagen o PDF)
// mediaMsg = el objeto imageMessage o documentMessage ya desenvuelto
async function handleComprobanteMedia(shopId, phone, remoteJid, sock, mediaType, mediaMsg) {
  try {
    let pending = await findPendingPayment(shopId, phone);
    console.log(`[WPP] findPendingPayment(${phone}): ${pending ? `${pending.type} #${pending.id}` : 'null'}`);
    // Solo usar fallback sin phone cuando no tenemos teléfono del cliente
    if (!pending && !phone) {
      pending = await findAnyPendingPayment(shopId);
      console.log(`[WPP] findAnyPendingPayment fallback: ${pending ? `${pending.type} #${pending.id} clientPhone=${pending.clientPhone}` : 'null'}`);
    }
    if (!pending) return false;

    console.log(`[WPP] Comprobante ${mediaType} de ${phone} para ${pending.type} #${pending.id}`);

    const { verifyComprobante, verifyComprobanteFromText } = require('./ai');
    let result = null;

    if (mediaType === 'image') {
      const buffer = await downloadMediaBuffer(mediaMsg, 'image');
      const base64 = buffer.toString('base64');
      const mime = mediaMsg?.mimetype || 'image/jpeg';
      result = await verifyComprobante(base64, mime, pending);
    } else if (mediaType === 'pdf') {
      const buffer = await downloadMediaBuffer(mediaMsg, 'document');
      try {
        const pdfParse = require('pdf-parse');
        // Timeout 8s para pdf-parse (bloquea event loop si es muy grande)
        const pdfData = await Promise.race([
          pdfParse(buffer),
          new Promise((_, rej) => setTimeout(() => rej(new Error('pdf_parse_timeout_8s')), 8000))
        ]);
        if (!pdfData.text?.trim()) {
          await _say(shopId, sock, remoteJid, phone, 'El PDF no tiene texto legible. Por favor mandá una foto del comprobante.');
          return true;
        }
        result = await verifyComprobanteFromText(pdfData.text, pending);
      } catch (pdfErr) {
        console.error('[WPP] pdf-parse error:', pdfErr.message);
        await _say(shopId, sock, remoteJid, phone, 'No pudimos leer el PDF. Por favor mandá una foto del comprobante.');
        return true;
      }
    }

    if (!result) {
      await _say(shopId, sock, remoteJid, phone, 'No pudimos verificar el comprobante. Intentá de nuevo o contactá al profesional.');
      return true;
    }

    // Fix #9: usar UTC para comparación de fechas — el servidor corre en UTC
    // Aceptar ayer, hoy y mañana para cubrir diferencias de timezone (AR = UTC-3)
    const AR_OFFSET_MS = 3 * 60 * 60 * 1000;
    const nowAR = new Date(Date.now() - AR_OFFSET_MS);
    const todayAR = new Date(nowAR.toISOString().split('T')[0] + 'T00:00:00.000Z');
    const yesterdayAR = new Date(todayAR.getTime() - 86400000);
    const tomorrowAR  = new Date(todayAR.getTime() + 86400000);
    const comprobanteDate = result.date ? new Date(result.date + 'T00:00:00.000Z') : null;

    const amountOk = result.amount && Math.abs(result.amount - pending.amount) / pending.amount <= 0.02;
    const dateOk = comprobanteDate && (
      comprobanteDate.getTime() === todayAR.getTime() ||
      comprobanteDate.getTime() === yesterdayAR.getTime() ||
      comprobanteDate.getTime() === tomorrowAR.getTime()
    );
    // Verificar CBU/CVU: comparar los últimos 10 dígitos para tolerar diferencias de formato
    const cbuOk = !pending.cbu || (() => {
      const expectedCbu = (pending.cbu || '').replace(/\D/g, '');
      const receivedCbu = (result.cbu_cvu || '').replace(/\D/g, '');
      if (!receivedCbu || !expectedCbu) return !expectedCbu; // si no hay CBU en el comprobante y tampoco está configurado, ok
      return expectedCbu.slice(-10) === receivedCbu.slice(-10);
    })();

    const verified = result.valid && amountOk && dateOk && cbuOk;
    const status = verified ? 'verified' : 'rejected';
    const dataJson = JSON.stringify(result);

    if (pending.type === 'sena') {
      await pool.query(
        `UPDATE appointments SET sena_comprobante_status=$1, sena_comprobante_data=$2 WHERE id=$3`,
        [status, dataJson, pending.id]
      );
      if (verified) {
        const senaUpd = await pool.query(`UPDATE appointments SET status='pending', sena_status='confirmed' WHERE id=$1 AND status='waiting_sena' RETURNING id`, [pending.id]);
        // Registrar seña en caja (igual que confirmación manual) — solo si recién se confirmó (evita duplicar)
        if (pending.amount > 0 && senaUpd.rows.length) {
          try {
            const apptRow = await pool.query('SELECT shop_id, client_name FROM appointments WHERE id=$1', [pending.id]);
            if (apptRow.rows.length) {
              const { getShopTz, shopDate } = require('../db/shopTz');
              const today = shopDate(await getShopTz(apptRow.rows[0].shop_id));
              const shopCfg = await pool.query('SELECT sena_payment_method FROM shops WHERE id=$1', [apptRow.rows[0].shop_id]);
              const senaPayMethod = shopCfg.rows[0]?.sena_payment_method || 'transfer';
              await pool.query(
                `INSERT INTO expenses (shop_id, amount, category, description, date, is_income, source_type, source_id, payment_method)
                 VALUES ($1, $2, 'otros', $3, $4, TRUE, 'sena', $5, $6)
                 ON CONFLICT DO NOTHING`,
                [apptRow.rows[0].shop_id, pending.amount,
                 `Seña - ${apptRow.rows[0].client_name || 'Sin nombre'}`,
                 today, pending.id, senaPayMethod]
              );
            }
          } catch (cajaErr) {
            console.error('[SENA] Error registrando en caja:', cajaErr.message);
          }
        }
        await _say(shopId, sock, remoteJid, phone, '✅ Comprobante verificado. Tu seña fue confirmada y el turno está reservado.');
      } else {
        const reasons = [];
        if (!amountOk) reasons.push(`monto incorrecto (esperado $${pending.amount})`);
        if (!dateOk) reasons.push('la fecha no corresponde a hoy o ayer');
        if (!cbuOk) reasons.push('el CBU/CVU del destinatario no coincide');
        await _say(shopId, sock, remoteJid, phone, `❌ No pudimos verificar el comprobante: ${reasons.join(', ')}. Por favor verificá y volvé a intentarlo.`);
      }
    } else if (pending.type === 'membership') {
      await pool.query(
        `UPDATE memberships SET comprobante_status=$1, comprobante_data=$2 WHERE id=$3`,
        [status, dataJson, pending.id]
      );
      if (verified) {
        await pool.query(`UPDATE memberships SET payment_status='paid', last_payment_at=NOW() WHERE id=$1`, [pending.id]);
        await _say(shopId, sock, remoteJid, phone, '✅ Pago de membresía verificado. ¡Ya tenés tus créditos activos!');
        try {
          const sse = require('./sse');
          sse.emit(pending.shop_id, 'membership.verified', { id: pending.id, client_name: pending.client_name || null });
        } catch(_) {}
        try {
          const notif = require('./notifications');
          await notif.create({
            shopId: pending.shop_id, recipientShopId: pending.shop_id,
            type: 'membership.verified',
            title: 'Membresía verificada',
            body:  `${pending.client_name || 'Cliente'} · $${pending.amount || ''}`,
            icon:  '✅', link: '/app#membresias',
          });
        } catch(_) {}
      } else {
        const reasons = [];
        if (!amountOk) reasons.push(`monto incorrecto (esperado $${pending.amount})`);
        if (!dateOk) reasons.push('la fecha no corresponde a hoy o ayer');
        if (!cbuOk) reasons.push('el CBU/CVU del destinatario no coincide');
        await _say(shopId, sock, remoteJid, phone, `❌ No pudimos verificar el comprobante: ${reasons.join(', ')}. Por favor verificá y volvé a intentarlo.`);
      }
    }

    return true;
  } catch (e) {
    console.error('[WPP] handleComprobanteMedia error:', e.message);
    return false;
  }
}

// Conectar o reconectar WhatsApp
// Todo lo que pase dentro de la conexión (incluidos los mensajes de la librería de cifrado)
// queda asociado a este negocio, para poder decir en los logs de qué negocio vienen.
// Conexiones que se están armando (todavía sin socket): para no abrir una segunda en paralelo
const _connectingNow = Object.create(null);
function connect(shopId, onQR, onConnected, onDisconnected) {
  _connectingNow[shopId] = true;
  return _quietSignal.shopContext.run({ shopId }, () => _connect(shopId, onQR, onConnected, onDisconnected))
    .finally(() => { delete _connectingNow[shopId]; });
}

// Versión de WhatsApp Web: se consulta como mucho cada 12 h. Antes se pedía a internet en cada
// reconexión; si esa consulta tardaba o fallaba, la reconexión se demoraba o se caía.
let _waVer = null;
async function _waVersion(fetchLatest) {
  if (_waVer && Date.now() - _waVer.at < 12 * 3600 * 1000) return _waVer.version;
  try {
    const r = await Promise.race([fetchLatest(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))]);
    if (r?.version) _waVer = { version: r.version, at: Date.now() };
  } catch (e) { console.warn('[WPP] no se pudo consultar la versión de WhatsApp Web:', e.message); }
  return _waVer?.version;   // undefined → Baileys usa la que trae incluida
}

async function _connect(shopId, onQR, onConnected, onDisconnected) {
  // Cargar Baileys v7 (ESM)
  const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, Browsers } = await getBaileys();

  await restoreSessionFromDB(shopId);

  const dir = authDir(shopId);
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const version = await _waVersion(fetchLatestBaileysVersion);

  // Si quedó una conexión anterior de este número, se cierra antes de abrir otra: dos conexiones
  // a la vez con las mismas claves se pisan (440) y rompen el cifrado (Bad MAC).
  const prev = sockets[shopId];
  if (prev) {
    delete sockets[shopId];
    try { prev.end?.(undefined); } catch (_) {}
  }

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 30000,
    keepAliveIntervalMs: 30000, // igual que WhatsApp Web (antes 15 s: el doble de pings que un cliente oficial)
    syncFullHistory: false,
    markOnlineOnConnect: false,
    retryRequestDelayMs: 500,
    maxMsgRetryCount: 3,
    fireInitQueries: true,
    logger: { level: 'silent', log: () => {}, info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, child: () => ({ level: 'silent', log: () => {}, info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {} }) },
    // Cuando un contacto no pudo descifrar un mensaje NUESTRO, su WhatsApp pide que se lo
    // reenviemos: hay que devolver exactamente ese mensaje. Antes se devolvía el último texto
    // del cliente o uno vacío (inconsistencia que un cliente oficial nunca tiene). Si ya no lo
    // tenemos, undefined: no se reenvía nada.
    getMessage: async (key) => _getSent(shopId, key?.id),
    // Antes de pedir el reenvío de un mensaje que no se pudo descifrar: ¿vale la pena o se da por
    // recibido para que WhatsApp deje de mandarlo? (ver baileysPatch.js)
    filoGiveUpDecrypt: async (msg) => _giveUpDecrypt(shopId, msg),
    shouldIgnoreJid: (jid) => {
      if (jid === 'status@broadcast') return true;
      if (jid.endsWith('@newsletter')) return true;
      if (jid.endsWith('@broadcast')) return true;
      // Grupos: el bot no los usa y descifrarlos genera "Bad MAC" + pedidos de reenvío
      // (tráfico raro para el número) y llena la sesión de claves de grupo.
      if (jid.endsWith('@g.us')) return true;
      return false;
    },
    cachedGroupMetadata: async () => null,
  });

  sockets[shopId]  = sock;
  _touch(shopId);
  statuses[shopId] = 'connecting';

  sock.ev.on('CB:receipt', () => {});

  sock.ev.on('creds.update', async () => {
    await saveCreds();
    // Solo guardar en DB si ya está autenticado (evita guardar sesión incompleta del QR)
    if (statuses[shopId] === 'connected') {
      await saveSessionToDB(shopId);
    }
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // Eventos de una conexión que ya no es la actual (reemplazada o cerrada): no tocan nada.
    if (sockets[shopId] !== sock) {
      if (qr) { try { sock.end?.(undefined); } catch (_) {} }
      if (qr || connection === 'open') {
        console.warn(`[WPP] shop ${shopId}: evento de una conexión vieja (${qr ? 'QR' : connection}) — se ignora`);
        return;
      }
    }

    if (qr) {
      // Backoff: contar QRs generados sin escanear
      qrAttempts[shopId] = (qrAttempts[shopId] || 0) + 1;
      console.log(`Baileys QR generado para shop ${shopId} (intento ${qrAttempts[shopId]}/${MAX_QR_ATTEMPTS})`);

      if (qrAttempts[shopId] > MAX_QR_ATTEMPTS) {
        console.warn(`[WPP] Shop ${shopId}: venció el QR sin escanear (${MAX_QR_ATTEMPTS} renovaciones) — se puede volver a tocar Conectar`);
        statuses[shopId] = 'qr_expired';
        qrCodes[shopId]  = null;
        try { sock.end(); } catch(e) {}
        delete sockets[shopId];
        return;
      }

      qrCodes[shopId]  = qr;
      statuses[shopId] = 'qr';
      if (onQR) onQR(qr);
    }

    if (connection === 'open') {
      console.log(`Baileys conectado para shop ${shopId}`);
      statuses[shopId] = 'connected';
      if (!_connectedAt[shopId]) _connectedAt[shopId] = Date.now();
      qrCodes[shopId]  = null;
      delete qrAttempts[shopId];
      delete qrCooldownUntil[shopId];
      delete statuses[`${shopId}_reconnect`];
      await pool.query('UPDATE shops SET wpp_connected=TRUE WHERE id=$1', [shopId]);
      // Avisarle a WhatsApp que este dispositivo vinculado está "ausente": así el celular del
      // dueño sigue mostrando las notificaciones (como cuando WhatsApp Web queda en segundo plano).
      try { await sock.sendPresenceUpdate('unavailable'); } catch (_) {}
      if (statuses[`${shopId}_fresh`]) {
        delete statuses[`${shopId}_fresh`];
        try {
          await ensureWppSafetyCols();
          await pool.query('UPDATE shops SET wpp_linked_at = NOW() WHERE id=$1', [shopId]);
          _safetyCache.delete(String(shopId));
          console.log(`[WPP] Shop ${shopId}: número recién vinculado — arranque gradual por ${WARMUP_DAYS} días`);
        } catch (_) {}
      }
      // Si este número había sido bloqueado, arranca en modo cuidado: 21 días, o 45 si ya lo
      // bloquearon 2 veces o más
      try {
        await ensureWppSafetyCols();
        const days = carefulDaysFor((await banHold(shopId)).count);
        await pool.query(
          `UPDATE shops SET wpp_careful_until = GREATEST(COALESCE(wpp_careful_until, NOW()), NOW() + ($2::int || ' days')::interval),
                            wpp_banned_at = NULL
            WHERE id=$1 AND wpp_banned_at IS NOT NULL`, [shopId, days]);
        _safetyCache.delete(String(shopId));
      } catch (_) {}
      await saveSessionToDB(shopId);
      startHealthCheck(shopId);
      if (onConnected) onConnected();
    }

    if (connection === 'close') {
      // Una conexión que ya fue reemplazada o cerrada a propósito (zombie, límite de QR, apagado
      // del servidor, desconexión manual): su cierre no debe disparar otra reconexión. Antes
      // esto generaba reconexiones dobles y que se siguieran pidiendo QR después del límite.
      if (sockets[shopId] !== sock) {
        console.log(`[WPP] shop ${shopId}: se cerró una conexión vieja (ya reemplazada o cerrada a propósito)`);
        return;
      }
      const code = lastDisconnect?.error?.output?.statusCode;
      // Motivo del corte (solo el texto y la etiqueta del error de WhatsApp, nunca claves)
      const errMsg = String(lastDisconnect?.error?.message || '').slice(0, 80);
      const errTag = lastDisconnect?.error?.data?.content?.[0]?.tag || lastDisconnect?.error?.data?.tag || '';
      console.log(`Baileys desconectado para shop ${shopId}, código: ${code}${errMsg ? ` (${errMsg}${errTag ? `, ${errTag}` : ''})` : ''}`);
      statuses[shopId] = 'disconnected';

      // 403 = WhatsApp bloqueó el número. Insistir con la sesión bloqueada (antes: 10 reintentos
      // y una restauración por cada mensaje) se ve como un bot y puede alargar la sanción.
      // Se frena todo, se borra la sesión y se avisa al local y al admin.
      if (code === 403 || code === DisconnectReason.forbidden) {
        await markBanned(shopId);
        if (onDisconnected) onDisconnected();
      // 401 = sesión inválida/revocada por WhatsApp → limpiar sesión y pedir nuevo QR
      } else if (code === DisconnectReason.loggedOut || code === 401) {
        console.log(`[WPP] Shop ${shopId}: sesión inválida (${code}), limpiando sesión guardada`);
        await pool.query('UPDATE shops SET wpp_connected=FALSE, wpp_session=NULL WHERE id=$1', [shopId]);
        delete sockets[shopId];
        delete statuses[`${shopId}_reconnect`];
        delete statuses[`${shopId}_440_count`];
        delete statuses[`${shopId}_440_firstAt`];
        if (onDisconnected) onDisconnected();
      } else if (code === 440 || code === DisconnectReason.connectionReplaced) {
        // 440 = "Session replaced" → otro dispositivo tomó la sesión.
        // Reconectar genera un loop infinito (ambos clientes se pisan).
        // Cortamos después de 3 ocurrencias en 2 minutos y pedimos acción manual.
        const now = Date.now();
        const firstAt = statuses[`${shopId}_440_firstAt`] || now;
        const windowMs = 2 * 60 * 1000;
        if (now - firstAt > windowMs) {
          statuses[`${shopId}_440_count`] = 1;
          statuses[`${shopId}_440_firstAt`] = now;
        } else {
          statuses[`${shopId}_440_count`] = (statuses[`${shopId}_440_count`] || 0) + 1;
          if (!statuses[`${shopId}_440_firstAt`]) statuses[`${shopId}_440_firstAt`] = now;
        }
        const count440 = statuses[`${shopId}_440_count`];
        if (count440 >= 3) {
          console.log(`[WPP] Shop ${shopId}: ⚠️ ${count440} desconexiones 440 (sesión reemplazada) en ventana corta. Deteniendo reconexión — hay otro dispositivo usando esta sesión de WhatsApp. El cliente debe cerrar WhatsApp Web en otros dispositivos (Celular → Dispositivos vinculados) y reconectar manualmente desde Configuración.`);
          await pool.query('UPDATE shops SET wpp_connected=FALSE WHERE id=$1', [shopId]);
          delete sockets[shopId];
          delete statuses[`${shopId}_reconnect`];
          delete statuses[`${shopId}_440_count`];
          delete statuses[`${shopId}_440_firstAt`];
          if (onDisconnected) onDisconnected();
        } else {
          const delay = 30 * 1000;
          console.log(`[WPP] Shop ${shopId}: desconexión 440 ${count440}/3 — reintentando en ${delay/1000}s (si sigue, el cliente tiene otro dispositivo con esta sesión)`);
          scheduleReconnect(shopId, delay);
        }
      } else if (code === DisconnectReason.restartRequired || code === 515) {
        // 515 = WhatsApp pide reiniciar la conexión justo después de escanear el QR: es parte de
        // la vinculación, se reconecta enseguida y no cuenta como corte.
        scheduleReconnect(shopId, 2000);
      } else {
        // Otros cortes (428, 503, 408…): esperar más cuantos más cortes hubo en la última hora
        const attempt = (statuses[`${shopId}_reconnect`] || 0) + 1;
        statuses[`${shopId}_reconnect`] = attempt;
        if (attempt <= 10) {
          reconnectAfterDrop(shopId, attempt);
        } else {
          console.log(`[WPP] Shop ${shopId}: demasiados intentos de reconexión, abortando`);
          await pool.query('UPDATE shops SET wpp_connected=FALSE WHERE id=$1', [shopId]);
          delete sockets[shopId];
          delete statuses[`${shopId}_reconnect`];
        }
      }
    }
  });

  // Errores de descifrado — v7 los reporta acá
  // NOTA: el evento 'messages.decrypt-fail' existía en Baileys ≤ rc9 pero fue
  // removido en rc10+. En las versiones actuales los mensajes que no descifran
  // llegan como messages.upsert con message vacío o messageStubType=CIPHERTEXT,
  // que ya manejamos abajo con clearJidSession por-JID (más granular).

  // Escuchar mensajes entrantes
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    _touch(shopId); // mantiene viva la sesión mientras llegue tráfico
    const firstJid = messages[0]?.key?.remoteJid || 'unknown';
    const fromMe = messages[0]?.key?.fromMe;
    console.log(`[WPP] upsert shop=${shopId} type=${type} count=${messages.length} fromMe=${fromMe} jid=${firstJid}`);
    _lastTraffic[shopId] = Date.now();
    // Mensajes de clientes que se pudieron leer (para la alerta de "recibe pero no puede leer")
    for (const m of messages) {
      const rj = m?.key?.remoteJid || '';
      if (!m?.key?.fromMe && m.message && !m.messageStubType && (rj.endsWith('@s.whatsapp.net') || rj.endsWith('@lid'))) {
        _lastRead[shopId] = Date.now();
        break;
      }
    }
    // Lo que el dueño escribe a mano desde el celular (no lo mandó FILO): ese chat lo atiende él
    for (const m of messages) {
      try {
        if (!m?.key?.fromMe || _isOwnId(shopId, m.key.id)) continue;
        const rj = m.key.remoteJid || '';
        if (!(rj.endsWith('@s.whatsapp.net') || rj.endsWith('@lid'))) continue;
        const at = (_tsSec(m.messageTimestamp) * 1000) || Date.now();
        if (Date.now() - at > HUMAN_PAUSE_MS) continue;   // historial viejo
        let pn = null;
        if (rj.endsWith('@lid')) { try { pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(rj); } catch (_) {} }
        // Solo lo que llega en vivo ("notify") es seguro que lo escribió el dueño: en la cola de
        // una reconexión ("append") también vienen mensajes que mandó FILO antes de reiniciarse.
        if (type === 'notify') _noteHuman(shopId, rj, pn ? String(pn).split('@')[0].split(':')[0] : null, at);
        const t = m.message ? extractTextFromMessage(m.message) : null;
        if (t) _noteChat(shopId, rj, pn ? String(pn).split('@')[0].split(':')[0] : null, 'negocio', t, at);
      } catch (_) {}
    }
    if (type === 'append') {
      // Mensajes que WhatsApp tenía en cola mientras la conexión estaba caída (se corta cerca de
      // una vez por hora y tarda 1-2 min en volver): llegan como "append" y antes se ignoraban,
      // así que el bot no contestaba a quien escribía en ese rato. Se atienden solo los recientes
      // y si el local no le contestó a mano después.
      messages = offlineToAnswer(messages);
      if (!messages.length) return;
      console.log(`[WPP] shop=${shopId}: ${messages.length} mensaje(s) recibidos durante el corte, se atienden`);
    } else if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        if (msg.key.fromMe) continue;

        const jid = msg.key.remoteJid || '';

        const isIndividual = jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
        if (!isIndividual) continue;

        // Dedup: si vemos el mismo msg.key.id dos veces (common en Baileys), ignoramos
        const msgId = msg.key?.id;
        if (msgId) {
          const dedupKey = `${shopId}:${msgId}`;
          if (processedMsgIds.has(dedupKey)) {
            console.log(`[WPP] dedup: msg ${msgId} ya procesado`);
            continue;
          }
          processedMsgIds.add(dedupKey);
          // Limpiar set si pasa 500 entradas (evita memory bloat)
          if (processedMsgIds.size > 500) {
            const toDelete = Array.from(processedMsgIds).slice(0, 250);
            toDelete.forEach(k => processedMsgIds.delete(k));
          }
        }

        // Ignorar mensajes de status/broadcast
        if (jid === 'status@broadcast') continue;

        const phoneRaw = jid.replace('@s.whatsapp.net', '').replace('@lid', '');
        if (!/^\d+$/.test(phoneRaw)) continue;

        // Ignorar reacciones, stickers, protocolMessages y eventos de sistema
        const stubType = msg.messageStubType;
        if (stubType && stubType !== 2) {
          console.log(`[WPP] Ignorando messageStubType=${stubType} de ${phoneRaw}`);
          continue;
        }
        const rawKeys = msg.message ? Object.keys(msg.message) : [];
        if (rawKeys.includes('reactionMessage') || rawKeys.includes('stickerMessage') || rawKeys.includes('protocolMessage')) {
          console.log(`[WPP] Ignorando ${rawKeys[0]} de ${phoneRaw}`);
          continue;
        }

        // Resolver phone desde @lid — v7 provee senderPn nativo
        let phone = phoneRaw;
        if (jid.endsWith('@lid')) {
          if (msg.senderPn) {
            // senderPn puede ser "5491135899641:0@s.whatsapp.net" — strip device suffix antes de digits
            phone = msg.senderPn.split(':')[0].split('@')[0].replace(/\D/g, '');
          } else {
            // Intentar via signalRepository de v7 (nativo)
            try {
              const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(jid);
              if (pn) phone = pn.replace('@s.whatsapp.net', '').replace(/\D/g, '');
            } catch(e) {}
          }
          console.log(`[WPP] @lid ${phoneRaw} → phone resuelto: ${phone}`);
        }

        // messageStubType 2 = CIPHERTEXT — descifrado fallido
        if (msg.messageStubType === 2) {
          const phoneJid = phone && phone.length >= 10 ? `${phone}@s.whatsapp.net` : null;
          // Resetear la sesión Signal como mucho 1 vez cada 10 min por contacto: pedir claves
          // nuevas a la fuerza por cada mensaje que falla es tráfico raro para WhatsApp.
          const resetKey = `${shopId}:${jid}`;
          if (Date.now() - (_cipherResetAt.get(resetKey) || 0) >= 10 * 60 * 1000) {
            _cipherResetAt.set(resetKey, Date.now());
            if (_cipherResetAt.size > 2000) _cipherResetAt.clear();
            console.log(`[WPP] CIPHERTEXT (stub=2) de ${phoneRaw} — reseteando sesión Signal`);
            // 1) Limpiar archivo de sesión
            await clearJidSession(shopId, jid, phone);
            // 2) assertSessions solo con el JID original (para no mezclar con phone JID que puede ser incorrecto)
            try {
              await sock.assertSessions([jid], true);
              console.log(`[WPP] CIPHERTEXT: assertSessions OK para ${jid}`);
            } catch(e) {
              console.log(`[WPP] CIPHERTEXT: assertSessions error: ${e.message}`);
            }
          } else {
            console.log(`[WPP] CIPHERTEXT (stub=2) de ${phoneRaw} — sesión ya reseteada hace poco, no se repite`);
          }
          // 3) Enviar aviso SOLO si el contacto tiene un pago pendiente (seña o membresía)
          // Si no tiene pago pendiente, no tiene sentido avisarle — era un mensaje normal que falló al descifrar
          const hasPending = phone ? await findPendingPayment(shopId, phone) : null;
          if (!hasPending) {
            console.log(`[WPP] CIPHERTEXT: sin pago pendiente para ${phoneRaw} — omitiendo aviso`);
            continue;
          }
          // Debounce: máx 1 aviso por JID cada 2 min
          const now = Date.now();
          const lastWarn = ciphertextLastWarning[jid] || 0;
          if (now - lastWarn < 2 * 60 * 1000) {
            console.log(`[WPP] CIPHERTEXT: aviso omitido (debounce) para ${phoneRaw}`);
            continue;
          }
          ciphertextLastWarning[jid] = now;
          const warning = '⚠️ Hubo un error al recibir tu mensaje. Por favor reenviálo nuevamente y lo veremos.';
          // Enviar usando el JID original (@lid o phone) — usa la sesión que acaba de establecer assertSessions
          const sendJid = jid.endsWith('@lid') ? jid : (phoneJid || null);
          if (sendJid) {
            try {
              _rememberSent(shopId, await _sendOwn(shopId, sock, sendJid, { text: warning }));
              console.log(`[WPP] CIPHERTEXT: aviso enviado a ${sendJid}`);
            } catch(e) {
              console.error('[WPP] CIPHERTEXT sock.sendMessage error:', e.message);
              // Fallback a sendText si falla
              if (phoneJid) {
                try { await sendText(shopId, phone, warning); } catch(e2) {}
              }
            }
          } else {
            // NO hacer fallback a "primer pago pendiente del shop" porque podría
            // mandarle el aviso al cliente equivocado. Preferimos no avisar.
            console.log('[WPP] CIPHERTEXT: no se pudo resolver JID, no se envía aviso (anti-cross-user)');
          }
          continue;
        }

        let msgContent = msg.message;
        if ((!msgContent || Object.keys(msgContent).length === 0) && msg.message?.message) {
          msgContent = msg.message.message;
        }

        const msgKeys = msgContent ? Object.keys(msgContent) : [];
        console.log(`[WPP] shop=${shopId} Mensaje de ${phone} - keys: ${msgKeys.join(', ')}`);

        if (msgKeys.length === 0) {
          console.log(`[WPP] Mensaje vacío de ${phone} — ignorando`);
          continue;
        }

        // Interceptar imágenes y PDFs como posibles comprobantes (desenvuelve viewOnce, ephemeral, etc.)
        const extracted = extractMediaFromMessage(msgContent);
        if (extracted) {
          console.log(`[WPP] Media detectada tipo=${extracted.mediaType} de ${phone}`);
          const handled = await handleComprobanteMedia(shopId, phone, msg.key.remoteJid, sock, extracted.mediaType, extracted.mediaMsg);
          if (handled) continue;
        }

        const text = extractTextFromMessage(msgContent);

        if (!text || !text.trim()) {
          console.log(`[WPP] Mensaje sin texto de ${phone} (tipo no soportado o media sin caption)`);
          continue;
        }

        console.log(`[WPP] shop=${shopId}: texto de ${phone} (${text.length} caracteres)`);

        _markKnown(shopId, phone); // nos escribió: es un contacto con conversación

        // Pedido de baja: se registra y se confirma una sola vez. No pasa por la IA.
        if (wppGuard.isOptOutIntent(text)) {
          await addOptOut(shopId, phone);
          await _say(shopId, sock, msg.key.remoteJid, phone,
            'Listo, no te vamos a enviar más mensajes por este medio. Si necesitás algo, escribinos cuando quieras. 🙌');
          continue;
        }

        const history = chatHistory(shopId, jid, phone);
        _noteChat(shopId, jid, phone, 'cliente', text);

        const handMs = humanHandledFor(shopId, jid, phone);
        if (handMs) {
          console.log(`[WPP] shop=${shopId}: chat atendido a mano por el negocio (último mensaje hace ${Math.round(handMs / 60000)} min) — el bot no responde`);
          continue;
        }

        const { getAIResponse } = require('./ai');
        const reply = await getAIResponse(shopId, phone, text, { history });

        if (reply) {
          console.log(`[WPP] shop=${shopId}: respondiendo a ${phone}`);
          // Normalizar senderPn: puede venir como "5491135899641:0@s.whatsapp.net"
          // (con device suffix) → quedarnos con "5491135899641@s.whatsapp.net"
          let sendJid = msg.key.remoteJid;
          if (jid.endsWith('@lid') && msg.senderPn) {
            const cleanPn = String(msg.senderPn).split(':')[0];
            if (cleanPn.includes('@')) sendJid = cleanPn;
            else sendJid = cleanPn + '@s.whatsapp.net';
          }
          // Respuesta "humana": leído → escribiendo → mensaje, con pacing y topes (no instantánea)
          try {
            await _deliver(shopId, sock, sendJid, phone, reply, 'reply', { readKey: msg.key });
          } catch (e) {
            console.warn(`[WPP] respuesta del bot omitida (${e.code || 'error'}): ${e.message}`);
          }
        } else {
          console.log(`[WPP] shop=${shopId}: el bot no respondió (no es consulta del negocio o sin contexto)`);
        }
      } catch (e) {
        console.error('[WPP] Error procesando mensaje entrante:', e.message);
      }
    }
  });

  return sock;
}

// Iniciar sesión (devuelve QR como base64 o status connected)
async function startSession(shopId) {
  // Verificar cooldown por demasiados intentos fallidos
  const cooldownUntil = qrCooldownUntil[shopId];
  if (cooldownUntil && Date.now() < cooldownUntil) {
    const minutesLeft = Math.ceil((cooldownUntil - Date.now()) / 60000);
    throw new Error(`Demasiados intentos fallidos. Esperá ${minutesLeft} minuto${minutesLeft !== 1 ? 's' : ''} antes de volver a vincular WhatsApp.`);
  }
  // Número bloqueado hace poco: no dejar vincularlo hasta que pase la espera
  const hold = await banHold(shopId);
  if (hold.until) throw banHoldError(hold);

  // Reset contador al iniciar sesión nueva manualmente
  delete qrAttempts[shopId];
  // Vinculación nueva: al conectar se guarda la fecha para el arranque gradual
  statuses[`${shopId}_fresh`] = true;

  await clearSession(shopId);
  if (sockets[shopId]) {
    try { sockets[shopId].end(); } catch(e) {}
    delete sockets[shopId];
  }

  return new Promise(async (resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('Timeout esperando QR de WhatsApp'));
    }, 60000);

    try {
      await connect(
        shopId,
        (qr) => {
          clearTimeout(timeout);
          resolve({ qrcode: qr, type: 'raw' });
        },
        () => {
          clearTimeout(timeout);
          resolve({ status: 'CONNECTED' });
        },
        null
      );
    } catch (e) {
      clearTimeout(timeout);
      reject(e);
    }
  });
}

// Verificar estado
async function getStatus(shopId) {
  const status = statuses[shopId];
  const connected = status === 'connected';
  const cooldownUntil = qrCooldownUntil[shopId];
  const inCooldown = cooldownUntil && Date.now() < cooldownUntil;
  const paused = wppGuard.pausedUntil(shopId);
  return {
    connected,
    status: inCooldown ? 'qr_limit' : (status || 'disconnected'),
    cooldownMinutes: inCooldown ? Math.ceil((cooldownUntil - Date.now()) / 60000) : null,
    paused: !!paused,
    pausedMinutes: paused ? Math.ceil((paused - Date.now()) / 60000) : null
  };
}

// Fix #7: resolver shopId real para WPP — si la sucursal no tiene socket, usar enterprise owner
// Desde qué WhatsApp sale un mensaje de una sucursal:
//   1) el suyo, si está conectado;
//   2) el del dueño enterprise, si el dueño eligió "WhatsApp compartido" o si la sucursal no tiene
//      uno propio (y el del dueño está conectado o tiene sesión guardada);
//   3) si no, el suyo (se intenta restaurar su sesión guardada).
// Antes, cuando la sucursal no estaba conectada en ese instante, se mandaba siempre desde el del
// dueño, aunque el dueño no tuviera WhatsApp (pasa al pasar de Staff a Enterprise: la sede
// principal se queda con su WhatsApp y la cuenta nueva del dueño no tiene ninguno).
async function resolveWppShopId(shopId) {
  if (sockets[shopId] && statuses[shopId] === 'connected') return shopId;
  try {
    const r = await pool.query(
      `SELECT s.parent_enterprise_id, (s.wpp_session IS NOT NULL) AS own_session,
              p.enterprise_shared_wpp AS shared, (p.wpp_session IS NOT NULL) AS parent_session
         FROM shops s LEFT JOIN shops p ON p.id = s.parent_enterprise_id
        WHERE s.id=$1`, [shopId]);
    const x = r.rows[0];
    const parentId = x?.parent_enterprise_id;
    if (parentId) {
      const parentUsable = (sockets[parentId] && statuses[parentId] === 'connected') || x.parent_session;
      if (parentUsable && (x.shared || !x.own_session)) {
        console.log(`[WPP] resolveWppShopId: shop ${shopId} → usando el WhatsApp del enterprise ${parentId}`);
        return parentId;
      }
    }
  } catch(e) { /* fallback al shopId original */ }
  return shopId;
}

// ¿Este local tiene algún WhatsApp desde el que mandar (propio o el del enterprise)?
async function hasWhatsApp(shopId) {
  const id = await resolveWppShopId(shopId);
  if (sockets[id] && statuses[id] === 'connected') return true;
  try {
    const r = await pool.query('SELECT wpp_connected, (wpp_session IS NOT NULL) AS has_session FROM shops WHERE id=$1', [id]);
    return !!(r.rows[0]?.wpp_connected || r.rows[0]?.has_session);
  } catch (_) { return false; }
}

// ─── Seguridad del número: bloqueo, modo cuidado y mensajes automáticos por local ───
let _safetyCols = null;
function ensureWppSafetyCols() {
  if (!_safetyCols) {
    _safetyCols = (async () => {
      await pool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS wpp_banned_at TIMESTAMPTZ');
      await pool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS wpp_careful_until TIMESTAMPTZ');
      await pool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS wpp_auto_prefs JSONB');
      // Historial de bloqueos: wpp_banned_at se borra al reconectar; estos quedan
      await pool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS wpp_ban_count INTEGER NOT NULL DEFAULT 0');
      await pool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS wpp_last_ban_at TIMESTAMPTZ');
      // Si soporte FILO libera la espera (ej. van a conectar otro número)
      await pool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS wpp_hold_lifted_at TIMESTAMPTZ');
      // Cuándo se vinculó el número por última vez con QR (arranque gradual)
      await pool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS wpp_linked_at TIMESTAMPTZ');
    })().catch(e => { _safetyCols = null; console.warn('[WPP] columnas de seguridad:', e.message); });
  }
  return _safetyCols;
}

// Qué mensajes automáticos manda cada local (se apagan desde Configuración → WhatsApp)
const AUTO_DEFAULTS = {
  reminders: true,        // recordatorio antes del turno
  booking_confirm: true,  // "tu reserva quedó confirmada" (reserva online)
  confirm: true,          // aviso al confirmar un turno desde la agenda
  thanks: true,           // "gracias + puntos" después de cobrar
  queue_call: true,       // "es tu turno" al llamar de la fila
  owner_notice: false,    // aviso de nueva reserva al teléfono del local (ya llega como notificación en FILO)
};
const _safetyCache = new Map(); // shopId → { at, prefs, carefulUntil }
async function _safety(shopId) {
  const k = String(shopId);
  const c = _safetyCache.get(k);
  if (c && Date.now() - c.at < 60000) return c;
  await ensureWppSafetyCols();
  let row = {};
  try { row = (await pool.query(`SELECT wpp_auto_prefs, wpp_careful_until, to_jsonb(shops)->>'wpp_linked_at' AS linked_at FROM shops WHERE id=$1`, [shopId])).rows[0] || {}; } catch (_) {}
  let bans = 0;
  if (row.wpp_careful_until) { try { bans = (await banHold(shopId)).count; } catch (_) {} }
  const v = { at: Date.now(), prefs: { ...AUTO_DEFAULTS, ...(row.wpp_auto_prefs || {}) }, carefulUntil: row.wpp_careful_until ? new Date(row.wpp_careful_until) : null, strict: bans >= 2,
             linkedAt: row.linked_at ? new Date(row.linked_at) : null };
  _safetyCache.set(k, v);
  return v;
}
async function autoEnabled(shopId, key) {
  try { return !!(await _safety(shopId)).prefs[key]; } catch (_) { return AUTO_DEFAULTS[key] !== false; }
}
async function getAutoPrefs(shopId) { return { ...(await _safety(shopId)).prefs }; }
async function setAutoPrefs(shopId, prefs) {
  await ensureWppSafetyCols();
  const clean = {};
  for (const key of Object.keys(AUTO_DEFAULTS)) if (key in (prefs || {})) clean[key] = !!prefs[key];
  await pool.query(`UPDATE shops SET wpp_auto_prefs = COALESCE(wpp_auto_prefs, '{}'::jsonb) || $1::jsonb WHERE id=$2`, [JSON.stringify(clean), shopId]);
  _safetyCache.delete(String(shopId));
  return getAutoPrefs(shopId);
}
async function setCareful(shopId, days) {
  await ensureWppSafetyCols();
  await pool.query(`UPDATE shops SET wpp_careful_until = ${days > 0 ? `NOW() + ($2::int || ' days')::interval` : 'NULL'} WHERE id=$1`,
    days > 0 ? [shopId, parseInt(days)] : [shopId]);
  _safetyCache.delete(String(shopId));
}
// En modo cuidado solo sale lo que el cliente espera, a quien ya habló con el número, y poco
const CAREFUL_DAILY_CAP = 40;
const CAREFUL_BLOCKED = new Set(['thanks', 'queue_call', 'owner_notice']);
// Número bloqueado 2 veces o más: modo cuidado estricto (solo recordatorios de turno y
// mensajes que manda el local a mano, pocos por día, por más tiempo)
const STRICT_DAILY_CAP = 15;
const STRICT_ALLOWED = new Set(['reminders']);
const carefulDaysFor = (bans) => (bans >= 2 ? 45 : 21);
// Arranque gradual: un número recién vinculado que sale mandando de golpe es de lo que más
// dispara el primer bloqueo. Las primeras 2 semanas el tope sube de a poco y no salen promociones.
// (Las respuestas a quien escribe no cuentan.)
const WARMUP_DAYS = 14;
function warmupFor(linkedAt, now = Date.now()) {
  if (!linkedAt) return null;              // vinculados antes de esto: sin arranque gradual
  const days = Math.floor((now - new Date(linkedAt).getTime()) / 86400000);
  if (days < 0 || days >= WARMUP_DAYS) return null;
  return days < 7
    ? { day: days + 1, cap: 20, firstCap: 8 }
    : { day: days + 1, cap: 60, firstCap: 20 };
}
function warmupBlock(w, kind, { proactiveToday = 0, firstToday = 0, firstContact = false } = {}) {
  if (!w || kind === 'reply') return null;
  if (kind === 'marketing' || kind === 'cold') return 'promociones (número recién conectado)';
  if (proactiveToday >= w.cap) return `más de ${w.cap} mensajes por día (día ${w.day} de ${WARMUP_DAYS} del arranque gradual)`;
  if (firstContact && firstToday >= w.firstCap) return `más de ${w.firstCap} contactos nuevos por día (día ${w.day} de ${WARMUP_DAYS} del arranque gradual)`;
  return null;
}

// Espera obligatoria antes de volver a conectar un número bloqueado
const holdDaysFor = (bans) => (bans <= 0 ? 0 : bans === 1 ? 7 : bans === 2 ? 14 : 30);

// Cuántas veces bloquearon el número de este local y hasta cuándo no se puede reconectar.
// Los bloqueos anteriores a wpp_ban_count se cuentan por las notificaciones "wpp.banned".
async function banHold(shopId, now = new Date()) {
  await ensureWppSafetyCols();
  const r = await pool.query(
    `SELECT s.wpp_ban_count, s.wpp_last_ban_at, s.wpp_banned_at, s.wpp_hold_lifted_at, s.wpp_linked_at,
            n.cnt AS notif_count, n.last AS notif_last
       FROM shops s
       LEFT JOIN LATERAL (SELECT COUNT(*)::int AS cnt, MAX(created_at) AS last
                            FROM notifications WHERE recipient_shop_id = s.id AND type = 'wpp.banned') n ON TRUE
      WHERE s.id = $1`, [shopId]);
  const x = r.rows[0] || {};
  const count = Math.max(parseInt(x.wpp_ban_count) || 0, parseInt(x.notif_count) || 0);
  const dates = [x.wpp_last_ban_at, x.wpp_banned_at, x.notif_last].filter(Boolean).map(d => new Date(d));
  const lastBanAt = dates.length ? new Date(Math.max(...dates)) : null;
  const holdDays = holdDaysFor(count);
  let until = lastBanAt && holdDays ? new Date(lastBanAt.getTime() + holdDays * 86400000) : null;
  const lifted = x.wpp_hold_lifted_at ? new Date(x.wpp_hold_lifted_at) : null;
  if (until && (until <= now || (lifted && lastBanAt && lifted > lastBanAt))) until = null;
  return {
    count, lastBanAt, until, holdDays,
    strict: count >= 2,
    carefulCap: count >= 2 ? STRICT_DAILY_CAP : CAREFUL_DAILY_CAP,
    carefulDays: carefulDaysFor(count),
    warmup: warmupFor(x.wpp_linked_at, now.getTime()),
    warmupDays: WARMUP_DAYS,
  };
}
// Soporte FILO libera la espera (solo si van a conectar un número distinto al bloqueado)
async function liftBanHold(shopId) {
  await ensureWppSafetyCols();
  await pool.query('UPDATE shops SET wpp_hold_lifted_at = NOW() WHERE id=$1', [shopId]);
  return banHold(shopId);
}
const fmtDay = (d) => new Date(d).toLocaleDateString('es-AR', { day: 'numeric', month: 'long', timeZone: 'America/Argentina/Buenos_Aires' });
function banHoldError(h) {
  const veces = h.count === 1 ? 'bloqueó este número' : `bloqueó este número ${h.count} veces`;
  const e = new Error(
    `WhatsApp ${veces} (el último bloqueo fue el ${fmtDay(h.lastBanAt)}). Si se reconecta tan rápido, ` +
    `WhatsApp lo vuelve a bloquear y puede ser para siempre. Vas a poder reconectarlo desde el ${fmtDay(h.until)}. ` +
    `Mientras tanto recuperalo desde la app de WhatsApp del celular. Si querés conectar un número distinto, escribinos y te lo habilitamos.`);
  e.code = 'WPP_BAN_HOLD';
  e.until = h.until;
  return e;
}

// WhatsApp bloqueó el número: frenar todo y avisar (sin reintentos ni restauraciones)
async function markBanned(shopId) {
  console.warn(`[WPP] Shop ${shopId}: ⛔ WhatsApp BLOQUEÓ el número (403). Sin reintentos; se borra la sesión.`);
  try { sockets[shopId]?.end?.(new Error('banned')); } catch (_) {}
  delete sockets[shopId];
  statuses[shopId] = 'disconnected';
  delete statuses[`${shopId}_reconnect`];
  delete statuses[`${shopId}_440_count`];
  delete statuses[`${shopId}_440_firstAt`];
  try { if (reconnectTimers[shopId]) { clearTimeout(reconnectTimers[shopId]); delete reconnectTimers[shopId]; } } catch (_) {}
  try { fs.rmSync(authDir(shopId), { recursive: true, force: true }); } catch (_) {}
  await ensureWppSafetyCols();
  await pool.query(
    `UPDATE shops SET wpp_connected=FALSE, wpp_session=NULL, wpp_banned_at=NOW(),
                      wpp_ban_count = COALESCE(wpp_ban_count, 0) + 1, wpp_last_ban_at = NOW()
      WHERE id=$1`, [shopId]).catch(() => {});
  delete _recentDrops[shopId];
  await notifyBanned(shopId).catch(() => {});
}

async function notifyBanned(shopId) {
  try {
    await require('./notifications').create({
      shopId, recipientShopId: shopId, type: 'wpp.banned', icon: '⛔',
      title: 'WhatsApp bloqueó el número del negocio',
      body: 'FILO dejó de usarlo para no empeorar el bloqueo. Recuperalo desde la app de WhatsApp y esperá unos días antes de volver a conectarlo.',
      link: '/app#configuracion',
    });
  } catch (_) {}
  try {
    const r = await pool.query('SELECT name FROM shops WHERE id=$1', [shopId]);
    require('./push').sendToAdmins({
      title: '⛔ WhatsApp bloqueado', body: `${r.rows[0]?.name || 'Shop ' + shopId}: WhatsApp bloqueó el número`,
      icon: '/favicon.ico', data: { url: '/admin', type: 'wpp.banned', shopId },
    }).catch(() => {});
  } catch (_) {}
}

// ─── Bajas (opt-out) ─────────────────────────────────────────────────────────
// Un cliente que pide que no le escriban más NO recibe más mensajes proactivos.
// Es la principal defensa contra reportes ("spam") que terminan en baneo.
const _optOutSets = Object.create(null);   // shopId → Set(últimos 10 dígitos)
const _optOutLoaded = Object.create(null);
let _optOutTableReady = false;
async function _ensureOptOutTable() {
  if (_optOutTableReady) return;
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS wpp_optouts (
      shop_id INT NOT NULL, phone VARCHAR(30) NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (shop_id, phone))`);
    _optOutTableReady = true;
  } catch (e) { console.warn('[WPP] no se pudo preparar wpp_optouts:', e.message); }
}
async function _loadOptOuts(shopId) {
  if (_optOutLoaded[shopId]) return _optOutSets[shopId];
  _optOutSets[shopId] = _optOutSets[shopId] || new Set();
  await _ensureOptOutTable();
  try {
    const r = await pool.query('SELECT phone FROM wpp_optouts WHERE shop_id=$1', [shopId]);
    for (const row of r.rows) _optOutSets[shopId].add(wppGuard.lastDigits(row.phone));
    _optOutLoaded[shopId] = true;
  } catch (e) { console.warn('[WPP] no se pudieron leer bajas:', e.message); }
  return _optOutSets[shopId];
}
async function isOptedOut(shopId, phone) {
  const set = await _loadOptOuts(shopId);
  return set.has(wppGuard.lastDigits(phone));
}
async function addOptOut(shopId, phone) {
  const set = await _loadOptOuts(shopId);
  const key = wppGuard.lastDigits(phone);
  set.add(key);
  try {
    await pool.query('INSERT INTO wpp_optouts (shop_id, phone) VALUES ($1,$2) ON CONFLICT DO NOTHING', [shopId, key]);
  } catch (e) { console.warn('[WPP] no se pudo guardar la baja:', e.message); }
  console.log(`[WPP] baja registrada: shop ${shopId} · ${key}`);
}

// ─── Contactos conocidos / número registrado en WhatsApp ─────────────────────
const _knownInbound = new Set();           // `${shopId}:${últimos10}` — nos escribieron
function _markKnown(shopId, phone) { _knownInbound.add(`${shopId}:${wppGuard.lastDigits(phone)}`); }
async function _isKnownContact(shopId, phone) {
  const key = `${shopId}:${wppGuard.lastDigits(phone)}`;
  if (_knownInbound.has(key)) return true;
  try {
    const r = await pool.query(
      `SELECT 1 FROM clients WHERE shop_id=$1 AND phone LIKE $2
         AND (last_visit IS NOT NULL OR COALESCE(total_visits,0) > 0) LIMIT 1`,
      [shopId, '%' + wppGuard.lastDigits(phone).slice(-8)]
    );
    if (r.rows.length) { _knownInbound.add(key); return true; }
  } catch (_) { /* sin dato: se trata como contacto nuevo (más estricto) */ }
  return false;
}

// ─── Chats: quién está atendiendo y contexto ─────────────────────────────────
// Mensajes que manda FILO (bot y avisos): se registran ANTES de enviarlos, con un id propio,
// para distinguirlos de lo que el dueño escribe a mano desde el celular.
const _ownIds = new Map();                 // `${shopId}:${msgId}` → ms
function _markOwnId(shopId, id) {
  _ownIds.set(`${shopId}:${id}`, Date.now());
  if (_ownIds.size > 5000) for (const k of Array.from(_ownIds.keys()).slice(0, 2000)) _ownIds.delete(k);
}
const _isOwnId = (shopId, id) => _ownIds.has(`${shopId}:${id}`) || !!_getSent(shopId, id);

// Si el dueño le escribió a mano a alguien (desde el celular), el bot no se mete en ese chat por
// una hora: lo está atendiendo una persona, o es un chat personal (pareja, familia, amigos).
// Pasada la hora el bot vuelve a contestar; en los chats personales lo frena el filtro de la IA.
const HUMAN_PAUSE_MS = (parseInt(process.env.WPP_HUMAN_PAUSE_MIN) || 60) * 60 * 1000;
const _humanAt = new Map();                // `${shopId}:${clave del chat}` → ms del último mensaje a mano
const _chatKeys = (jid, phone) => {
  const keys = new Set();
  const user = String(jid || '').split('@')[0].split(':')[0];
  if (user) keys.add(user);
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length >= 8) keys.add(wppGuard.lastDigits(d));
  return [...keys];
};
function _noteHuman(shopId, jid, phone, atMs) {
  for (const k of _chatKeys(jid, phone)) {
    const key = `${shopId}:${k}`;
    if ((_humanAt.get(key) || 0) < atMs) _humanAt.set(key, atMs);
  }
  if (_humanAt.size > 20000) _humanAt.clear();
}
function humanHandledFor(shopId, jid, phone, now = Date.now()) {
  let last = 0;
  for (const k of _chatKeys(jid, phone)) last = Math.max(last, _humanAt.get(`${shopId}:${k}`) || 0);
  return last && now - last < HUMAN_PAUSE_MS ? now - last : 0;   // ms desde el último mensaje a mano
}

// Últimos mensajes de cada chat (solo memoria), para que el filtro de la IA vea el contexto:
// "Sí amor, cortás muy bien el pelo" en un chat de pareja no es una consulta del negocio.
const _chatLog = new Map();                // `${shopId}:${clave}` → [{ who, text, at }]
function _noteChat(shopId, jid, phone, who, text, at = Date.now()) {
  if (!text) return;
  const t = String(text).slice(0, 300);
  for (const k of _chatKeys(jid, phone)) {
    const key = `${shopId}:${k}`;
    const list = (_chatLog.get(key) || []).filter(m => at - m.at < 24 * 3600 * 1000);
    list.push({ who, text: t, at });
    _chatLog.set(key, list.slice(-8));
  }
  if (_chatLog.size > 20000) _chatLog.clear();
}
function chatHistory(shopId, jid, phone) {
  let best = [];
  for (const k of _chatKeys(jid, phone)) { const l = _chatLog.get(`${shopId}:${k}`) || []; if (l.length > best.length) best = l; }
  return best;
}

// Tráfico por número: si un número figura conectado pero no le llega NADA (ni de clientes ni lo
// que el dueño manda desde el celular) durante mucho tiempo, WhatsApp dejó de pasarle los mensajes
// a FILO (le cerraron el dispositivo vinculado). Se avisa al negocio y a FILO para que lo vuelvan
// a vincular, en vez de que el bot quede mudo sin que nadie se entere.
const DEAF_AFTER_MS = (parseInt(process.env.WPP_DEAF_HOURS) || 24) * 3600 * 1000;
const _lastTraffic = Object.create(null);  // shopId → ms del último mensaje recibido (cualquiera)
const _connectedAt = Object.create(null);  // shopId → ms desde que está conectado sin cortes largos
const _deafAlertAt = Object.create(null);
function deafFor(shopId, now = Date.now()) {
  if (statuses[shopId] !== 'connected') return 0;
  const since = Math.max(_lastTraffic[shopId] || 0, _connectedAt[shopId] || now);
  return now - since >= DEAF_AFTER_MS ? now - since : 0;
}
async function _checkDeaf(shopId) {
  const ms = deafFor(shopId);
  if (!ms) return;
  if (Date.now() - (_deafAlertAt[shopId] || 0) < 24 * 3600 * 1000) return;
  _deafAlertAt[shopId] = Date.now();
  const hours = Math.round(ms / 3600000);
  console.warn(`[WPP] ⚠️ shop ${shopId}: conectado pero sin recibir ningún mensaje hace ${hours} h — WhatsApp probablemente le cerró el dispositivo vinculado. Hay que volver a vincularlo.`);
  try {
    await require('./notifications').create({
      shopId, recipientShopId: shopId, type: 'wpp.deaf', icon: '⚠️',
      title: 'WhatsApp no le está pasando los mensajes a FILO',
      body: `Hace ${hours} h que no llega ningún mensaje, así que el bot no puede contestar. Entrá a Configuración → WhatsApp, desconectalo y volvé a escanear el QR con el celular del negocio.`,
      link: '/app#configuracion',
    });
  } catch (_) {}
  try {
    const r = await pool.query('SELECT name FROM shops WHERE id=$1', [shopId]);
    require('./push').sendToAdmins({
      title: '⚠️ WhatsApp sin mensajes', body: `${r.rows[0]?.name || 'Shop ' + shopId}: conectado pero no recibe nada hace ${hours} h`,
      icon: '/favicon.ico', data: { url: '/admin', type: 'wpp.deaf', shopId },
    }).catch(() => {});
  } catch (_) {}
}

// ─── Mensajes que no se pueden descifrar ─────────────────────────────────────
// Si las claves de un chat quedan desincronizadas, sus mensajes llegan pero no se pueden leer
// ("Bad MAC"). Baileys pide el reenvío y le dice a WhatsApp que no lo procesó, así que WhatsApp lo
// vuelve a mandar en cada reconexión, sin fin. Con el ajuste de baileysPatch.js, antes de reintentar
// se pregunta acá: un mensaje viejo o ya reintentado varias veces se da por recibido y WhatsApp deja
// de mandarlo. Los recientes se reintentan (así se arreglan las claves de ese chat solas).
const UNREADABLE_MAX_AGE_MS = 60 * 60 * 1000;   // más viejo que 1 h: no se reintenta
const UNREADABLE_MAX_TRIES = 3;                 // a la tercera vez que llega ilegible, se da por recibido
const _decryptTries = new Map();                // `${shopId}:${msgId}` → veces que llegó ilegible
const _gaveUp = Object.create(null);            // shopId → cuántos se dieron por recibidos (para el log)
let _gaveUpTimer = null;
function _giveUpDecrypt(shopId, msg, now = Date.now()) {
  const id = msg?.key?.id;
  if (!id) return false;
  const k = `${shopId}:${id}`;
  const n = (_decryptTries.get(k) || 0) + 1;
  _decryptTries.delete(k); _decryptTries.set(k, n);   // al final: los más viejos se borran primero
  if (_decryptTries.size > 20000) {
    let drop = 5000;
    for (const key of _decryptTries.keys()) { _decryptTries.delete(key); if (--drop <= 0) break; }
  }
  const ts = _tsSec(msg.messageTimestamp) * 1000;
  if (n === 1 && !msg.key.fromMe) _noteUnreadable(shopId, msg.key.remoteJid, ts || now, now);
  const giveUp = (ts > 0 && now - ts > UNREADABLE_MAX_AGE_MS) || n >= UNREADABLE_MAX_TRIES;
  if (giveUp) {
    _gaveUp[shopId] = (_gaveUp[shopId] || 0) + 1;
    if (!_gaveUpTimer) {
      _gaveUpTimer = setTimeout(() => {
        _gaveUpTimer = null;
        for (const [s, c] of Object.entries(_gaveUp)) {
          console.log(`[WPP] shop=${s}: ${c} mensaje(s) que no se pueden descifrar se dieron por recibidos (WhatsApp deja de reenviarlos)`);
          delete _gaveUp[s];
        }
      }, 60 * 1000);
      if (_gaveUpTimer.unref) _gaveUpTimer.unref();
    }
  }
  return giveUp;
}

// Alerta: un número que recibe mensajes de clientes pero no puede leer ninguno. La de arriba
// ("sin recibir nada") no lo detectaba: estos números reciben mucho, solo que ilegible.
const UNREADABLE_WINDOW_MS = 2 * 3600 * 1000;
const UNREADABLE_ALERT_MIN = 5;                 // mensajes ilegibles de clientes en la ventana
const _unreadable = Object.create(null);        // shopId → [{ at (hora del mensaje), jid }]
const _lastRead = Object.create(null);          // shopId → ms del último mensaje de un cliente leído
const _unreadableAlertAt = Object.create(null);
function _noteUnreadable(shopId, jid, at, now = Date.now()) {
  if (now - at > UNREADABLE_WINDOW_MS) return;  // solo cuentan los mensajes recientes (no la cola vieja)
  const arr = _unreadable[shopId] || (_unreadable[shopId] = []);
  arr.push({ at, jid: jid || '' });
  if (arr.length > 500) arr.splice(0, arr.length - 500);
}
// Cantidad de mensajes recientes de clientes que no se pudieron leer, si en la ventana no se leyó
// ninguno y vienen de al menos 2 chats (uno solo puede ser un chat roto, no el número). Si no, 0.
function unreadableFor(shopId, now = Date.now()) {
  if (statuses[shopId] !== 'connected') return 0;
  const arr = (_unreadable[shopId] || []).filter(e => now - e.at <= UNREADABLE_WINDOW_MS);
  _unreadable[shopId] = arr;
  if (arr.length < UNREADABLE_ALERT_MIN) return 0;
  if (now - (_lastRead[shopId] || 0) < UNREADABLE_WINDOW_MS) return 0;
  if (new Set(arr.map(e => e.jid)).size < 2) return 0;
  return arr.length;
}
async function _checkUnreadable(shopId) {
  const n = unreadableFor(shopId);
  if (!n) return;
  if (Date.now() - (_unreadableAlertAt[shopId] || 0) < 24 * 3600 * 1000) return;
  _unreadableAlertAt[shopId] = Date.now();
  console.warn(`[WPP] ⚠️ shop ${shopId}: ${n} mensajes de clientes en las últimas 2 h que no se pudieron leer y ninguno leído — las claves quedaron desincronizadas. Hay que volver a vincularlo.`);
  try {
    await require('./notifications').create({
      shopId, recipientShopId: shopId, type: 'wpp.unreadable', icon: '⚠️',
      title: 'El bot no puede leer los mensajes de WhatsApp',
      body: `En las últimas 2 h llegaron ${n} mensajes de clientes que FILO no pudo leer, así que el bot no los contesta. Entrá a Configuración → WhatsApp, desconectalo y volvé a escanear el QR con el celular del negocio.`,
      link: '/app#configuracion',
    });
  } catch (_) {}
  try {
    const r = await pool.query('SELECT name FROM shops WHERE id=$1', [shopId]);
    require('./push').sendToAdmins({
      title: '⚠️ WhatsApp no puede leer mensajes', body: `${r.rows[0]?.name || 'Shop ' + shopId}: ${n} mensajes de clientes ilegibles en 2 h y ninguno leído. Hay que volver a vincular.`,
      icon: '/favicon.ico', data: { url: '/admin', type: 'wpp.unreadable', shopId },
    }).catch(() => {});
  } catch (_) {}
}

// Mensajes enviados recientes, para poder reenviarlos idénticos si el destinatario lo pide
// (ver getMessage en makeWASocket). Solo memoria: 24 hs, hasta 3000 mensajes.
const _sentMsgs = new Map();               // `${shopId}:${msgId}` → { message, at }
const SENT_TTL_MS = 24 * 3600 * 1000;
function _rememberSent(shopId, result) {
  const id = result?.key?.id;
  if (!id || !result.message) return;
  _sentMsgs.set(`${shopId}:${id}`, { message: result.message, at: Date.now() });
  if (_sentMsgs.size > 3000) {
    for (const k of Array.from(_sentMsgs.keys()).slice(0, 1000)) _sentMsgs.delete(k);
  }
}
function _getSent(shopId, id) {
  if (!id) return undefined;
  const hit = _sentMsgs.get(`${shopId}:${id}`);
  if (!hit || Date.now() - hit.at > SENT_TTL_MS) return undefined;
  return hit.message;
}

const _waExists = new Map();               // jid → { exists, at }
async function _ensureOnWhatsApp(sock, jid) {
  const hit = _waExists.get(jid);
  // 7 días: cada consulta de "¿este número tiene WhatsApp?" es tráfico que WhatsApp mira
  if (hit && Date.now() - hit.at < 7 * 24 * 3600 * 1000) {
    if (hit.exists === false) { const e = new Error('El número no tiene WhatsApp'); e.code = 'NOT_ON_WHATSAPP'; throw e; }
    return;
  }
  let exists;
  try {
    const r = await Promise.race([
      sock.onWhatsApp(jid),
      new Promise((_, rej) => setTimeout(() => rej(new Error('onWhatsApp_timeout')), 6000))
    ]);
    exists = Array.isArray(r) && r.length ? r[0]?.exists : undefined;
  } catch (_) { return; }                  // si no se puede verificar, no bloquear
  if (exists === undefined) return;
  _waExists.set(jid, { exists: !!exists, at: Date.now() });
  if (_waExists.size > 5000) _waExists.clear();
  if (!exists) { const e = new Error('El número no tiene WhatsApp'); e.code = 'NOT_ON_WHATSAPP'; throw e; }
}

const MARKETING_LOG_TYPES = ['sillon_libre', 'churn_rescue', 'rescate', 'rescate_auto', 'birthday', 'cumpleanos', 'promo'];
async function _marketingCooldownHit(shopId, phone) {
  const days = wppGuard.config().marketingCooldownDays;
  if (!days) return false;
  try {
    const r = await pool.query(
      `SELECT 1 FROM whatsapp_logs WHERE shop_id=$1 AND phone LIKE $2 AND type = ANY($3)
         AND sent_at > NOW() - ($4 || ' days')::interval LIMIT 1`,
      [shopId, '%' + wppGuard.lastDigits(phone).slice(-8), MARKETING_LOG_TYPES, String(days)]
    );
    return r.rows.length > 0;
  } catch (_) { return false; }
}

// Manda un mensaje con un id generado acá y registrado antes de enviar (ver _ownIds)
async function _sendOwn(shopId, sock, jid, content) {
  let messageId;
  try { const { generateMessageIDV2 } = await getBaileys(); messageId = generateMessageIDV2?.(sock.user?.id); } catch (_) {}
  if (messageId) _markOwnId(shopId, messageId);
  const result = await sock.sendMessage(jid, content, messageId ? { messageId } : undefined);
  if (result?.key?.id) _markOwnId(shopId, result.key.id);
  return result;
}

// Envío "humano": respeta límites, espacia los mensajes con jitter, marca como leído
// (si es respuesta), simula escritura y recién ahí manda. TODO envío pasa por acá.
async function _deliver(wppShopId, sock, jid, phone, text, kind, opts = {}) {
  const firstContact = !!opts.firstContact;
  wppGuard.check(wppShopId, phone, kind, { firstContact });
  const wait = wppGuard.reserve(wppShopId, kind);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  if (opts.readKey) { try { await sock.readMessages([opts.readKey]); } catch (_) {} }
  await simulateTyping(sock, jid, (text || '').length);

  // Timeout corto: si el socket es zombie, no colgamos el request HTTP del CRM 30s.
  // Marcamos el socket como caído y disparamos reconexión en background.
  const result = await Promise.race([
    _sendOwn(wppShopId, sock, jid, { text }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('sendText_timeout_8s')), 12000))
  ]).catch(err => {
    if (err.message === 'sendText_timeout_8s') {
      console.warn(`[WPP] sendText timeout en shop ${wppShopId} — marcando zombie`);
      statuses[wppShopId] = 'disconnected';
      try { sock.end?.(new Error('sendText timeout')); } catch(_){}
      delete sockets[wppShopId];
      reconnectAfterDrop(wppShopId);
    }
    wppGuard.failed(wppShopId);
    throw err;
  });
  _rememberSent(wppShopId, result);
  _noteChat(wppShopId, jid, phone, 'negocio', text);
  wppGuard.succeeded(wppShopId);
  wppGuard.record(wppShopId, phone, kind, { firstContact });
  return result;
}

// Responder dentro de una conversación (comprobantes, avisos al cliente que escribió)
async function _say(shopId, sock, jid, phone, text) {
  try {
    return await _deliver(shopId, sock, jid, phone, text, 'reply');
  } catch (e) {
    console.warn(`[WPP] respuesta omitida (${e.code || 'error'}): ${e.message}`);
  }
}

// Espera (hasta ms) a que el número quede conectado. No abre conexiones.
async function _waitConnected(shopId, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (sockets[shopId] && statuses[shopId] === 'connected') return true;
    // nada en curso ni programado: no tiene sentido esperar
    if (!sockets[shopId] && !reconnectTimers[shopId] && !_connectingNow[shopId]) return false;
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

// Enviar mensaje de texto.  opts.kind: 'notify' (default) | 'marketing' | 'cold'
async function sendText(shopId, phone, message, opts = {}) {
  const kind = ['notify', 'marketing', 'cold', 'reply'].includes(opts.kind) ? opts.kind : 'notify';
  // opts.category: qué mensaje automático es (reminders, booking_confirm, confirm, thanks, queue_call,
  // owner_notice). Si el local lo apagó, no sale.
  if (opts.category && !(await autoEnabled(shopId, opts.category))) {
    const e = new Error(`Mensaje automático "${opts.category}" desactivado por el local`); e.code = 'AUTO_DISABLED'; throw e;
  }
  // Auto-resolver enterprise owner si la sucursal no tiene socket activo
  const wppShopId = await resolveWppShopId(shopId);
  let sock = sockets[wppShopId];

  // Conexión en curso (arranque o reconexión de pocos segundos): esperarla en vez de abrir otra.
  // Antes se abría una segunda conexión del mismo número, que se pisaba con la primera.
  if (_connectingNow[wppShopId] || (sock && statuses[wppShopId] === 'connecting')) {
    await _waitConnected(wppShopId, 30000);
    sock = sockets[wppShopId];
  }
  if ((!sock || statuses[wppShopId] !== 'connected') && reconnectTimers[wppShopId] && recentDrops(wppShopId) <= 1) {
    // Corte normal: la reconexión sale en segundos, se espera
    await _waitConnected(wppShopId, 30000);
    sock = sockets[wppShopId];
  }
  if (!sock || statuses[wppShopId] !== 'connected') {
    // Si la conexión se viene cortando seguido, no forzar otra reconexión por cada mensaje:
    // se espera la reconexión ya programada.
    if (reconnectTimers[wppShopId] && recentDrops(wppShopId) >= 3) {
      const e = new Error('WhatsApp se cortó varias veces seguidas y se está reconectando despacio. Probá de nuevo en unos minutos.');
      e.code = 'WPP_RECONNECTING'; throw e;
    }
    cancelReconnect(wppShopId); // evita que después se abra una segunda conexión (440)
    console.log(`Baileys: no hay socket activo para shop ${wppShopId}, intentando restaurar...`);
    const restored = await restoreSessionFromDB(wppShopId);
    if (!restored) throw new Error('WhatsApp no está conectado. Conectalo desde Configuración.');

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timeout reconectando WhatsApp')), 30000);
      connect(
        wppShopId,
        null,
        () => { clearTimeout(timeout); resolve(); },
        null
      ).catch(e => { clearTimeout(timeout); reject(e); });
    });

    sock = sockets[wppShopId];
    if (!sock) throw new Error('No se pudo reconectar WhatsApp');
  }

  const phoneClean = normalizePhoneAR(phone);
  const jid = `${phoneClean}@s.whatsapp.net`;

  // Quien pidió la baja no recibe nada proactivo
  if (kind !== 'reply' && await isOptedOut(wppShopId, phoneClean)) {
    const e = new Error('El cliente pidió no recibir más mensajes'); e.code = 'OPTED_OUT'; throw e;
  }
  const firstContact = kind === 'reply' ? false : !(await _isKnownContact(wppShopId, phoneClean));
  // Modo cuidado (número que fue bloqueado hace poco): solo respuestas y avisos esperados a
  // clientes que ya hablaron con el número, como máximo CAREFUL_DAILY_CAP por día.
  const safety = await _safety(wppShopId).catch(() => null);
  if (safety?.carefulUntil && safety.carefulUntil > new Date() && kind !== 'reply') {
    const cap = safety.strict ? STRICT_DAILY_CAP : CAREFUL_DAILY_CAP;
    const why = (kind === 'marketing' || kind === 'cold') ? 'promociones'
      : CAREFUL_BLOCKED.has(opts.category) ? `"${opts.category}"`
      : (safety.strict && opts.category && !STRICT_ALLOWED.has(opts.category)) ? `"${opts.category}" (número bloqueado más de una vez: solo recordatorios)`
      : firstContact ? 'contactos nuevos'
      : wppGuard.countToday(wppShopId) >= cap ? `más de ${cap} por día` : null;
    if (why) { const e = new Error(`WhatsApp en modo cuidado: no se envían ${why}`); e.code = 'CAREFUL_MODE'; throw e; }
  }
  const warmWhy = warmupBlock(warmupFor(safety?.linkedAt), kind, {
    proactiveToday: wppGuard.countToday(wppShopId, 'proactive'),
    firstToday: wppGuard.countToday(wppShopId, 'first'),
    firstContact,
  });
  if (warmWhy) { const e = new Error(`WhatsApp recién conectado: todavía no se envían ${warmWhy}`); e.code = 'WARMUP'; throw e; }
  if (kind === 'marketing' && await _marketingCooldownHit(wppShopId, phoneClean)) {
    const e = new Error('Ya se le envió una promoción hace poco'); e.code = 'MARKETING_COOLDOWN'; throw e;
  }
  // A un número que nunca nos escribió: antes de mandar, verificar que tenga WhatsApp
  if (firstContact) await _ensureOnWhatsApp(sock, jid);

  console.log(`Baileys sendText → ${jid} (shop ${wppShopId}, ${kind}${firstContact ? ', contacto nuevo' : ''})`);
  _touch(wppShopId);

  // Mensajes automáticos: saludo variado para que no salgan todos idénticos
  if (kind !== 'reply') message = varyGreeting(message);
  const result = await _deliver(wppShopId, sock, jid, phoneClean, message, kind, { firstContact });
  console.log(`Baileys sendText OK → ${result?.key?.id}`);
  return result;
}

// Cerrar sesión
async function closeSession(shopId) {
  // Desconexión pedida por el negocio: se desvincula FILO del celular (como cerrar sesión en
  // WhatsApp Web) y se borra la sesión guardada. Se saca la conexión de la lista antes de cerrarla
  // para que su cierre no dispare una reconexión.
  const sock = sockets[shopId];
  delete sockets[shopId];
  if (sock) {
    try {
      await Promise.race([
        Promise.resolve().then(() => sock.logout()),
        new Promise((_, rej) => setTimeout(() => rej(new Error('logout timeout')), 8000)),
      ]);
    } catch (e) {
      console.log(`[WPP] shop ${shopId}: no se pudo avisar la desvinculación a WhatsApp (${String(e.message || e).slice(0, 60)})`);
    }
    try { sock.end?.(undefined); } catch (_) {}
  }
  await clearSession(shopId);
  console.log(`[WPP] shop ${shopId}: WhatsApp desconectado por el negocio`);
  return true;
}

// Al iniciar el servidor, reconectar shops que tenían WhatsApp conectado.
// Limita concurrencia y stagger entre arranques para evitar rate-limit de WhatsApp.
async function reconnectAllShops() {
  const CONCURRENCY = 3;
  const STAGGER_MS  = 1500;
  try {
    // Cap al nivel del cap de sesiones. Si hay más shops conectados que cap,
    // priorizamos las últimas creadas (proxy de más activas). El resto arranca
    // cold y se reconecta on-demand en la próxima sendText.
    const result = await pool.query(
      `SELECT id FROM shops
         WHERE wpp_connected=TRUE AND wpp_session IS NOT NULL
           AND (to_jsonb(shops)->>'wpp_banned_at') IS NULL
         ORDER BY id DESC
         LIMIT $1`,
      [WPP_MAX_SESSIONS]
    );
    const queue = result.rows.map(r => r.id);
    console.log(`Baileys: reconectando ${queue.length} shop(s) con concurrencia=${CONCURRENCY} (cap=${WPP_MAX_SESSIONS})`);

    async function worker() {
      while (queue.length) {
        const shopId = queue.shift();
        // Si ya hay socket conectado para este shop (p.ej. restoreSessionFromDB
        // disparado por un sendText temprano), no abrimos otro para evitar 440.
        if (sockets[shopId] && (statuses[shopId] === 'connected' || statuses[shopId] === 'connecting')) {
          console.log(`Baileys: shop ${shopId} ya conectado, skip`);
          continue;
        }
        try {
          console.log(`Baileys: reconectando shop ${shopId}...`);
          await connect(shopId, null, null, null);
        } catch (e) {
          console.error(`Error reconectando shop ${shopId}:`, e.message);
        }
        await new Promise(r => setTimeout(r, STAGGER_MS));
      }
    }
    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker);
    await Promise.all(workers);
  } catch (e) {
    console.error('reconnectAllShops error:', e.message);
  }
}

// ── Idle sweeper + LRU cap ──────────────────────────────────────────────────
// Pensado para escalar: un negocio que no envía/recibe hace ≥90min baja a cold.
// La próxima llamada a sendText la reconecta on-demand (ya existe esa lógica).
// Las entrantes se pierden mientras está cold — por eso TTL amplio (90m default).
async function _closeIdleSock(shopId, reason) {
  const sock = sockets[shopId];
  if (!sock) return;
  try {
    console.log(`[WPP sweep] shop ${shopId} cold-down (${reason})`);
    stopHealthCheck?.(shopId);
    cancelReconnect?.(shopId);
    try { sock.end?.(new Error(reason)); } catch(_) {}
    delete sockets[shopId];
    statuses[shopId] = 'disconnected';
    delete _lastActivity[shopId];
  } catch(e) { console.warn('[WPP sweep] close error:', e.message); }
}

async function sweepIdle() {
  try {
    const now = Date.now();
    const activeIds = Object.keys(sockets);

    // 1) Cerrar sesiones idle > TTL (solo si WPP_IDLE_TTL_MIN > 0).
    //    Con default 0 nunca se cold-ea por idle — el bot IA nunca pierde msgs.
    if (WPP_IDLE_TTL_MS > 0) {
      for (const id of activeIds) {
        const last = _lastActivity[id] || 0;
        if (now - last > WPP_IDLE_TTL_MS) {
          await _closeIdleSock(id, `idle>${Math.round(WPP_IDLE_TTL_MS/60000)}min`);
        }
      }
    }

    // 2) Hard cap LRU: si quedan más de MAX, cerrar las más viejas
    const remaining = Object.keys(sockets);
    if (remaining.length > WPP_MAX_SESSIONS) {
      const excess = remaining.length - WPP_MAX_SESSIONS;
      const sorted = remaining
        .map(id => ({ id, last: _lastActivity[id] || 0 }))
        .sort((a,b) => a.last - b.last);
      for (let i = 0; i < excess; i++) {
        await _closeIdleSock(sorted[i].id, `LRU cap ${WPP_MAX_SESSIONS}`);
      }
    }
  } catch(e) { console.error('[WPP sweep] error:', e.message); }
}

// Arrancar el sweeper una sola vez
if (!global.__wppSweeperStarted) {
  global.__wppSweeperStarted = true;
  const h = setInterval(sweepIdle, WPP_SWEEP_EVERY);
  if (typeof h.unref === 'function') h.unref();
  const ttlMsg = WPP_IDLE_TTL_MS > 0 ? `${WPP_IDLE_TTL_MS/60000}min` : 'OFF (always-hot)';
  console.log(`⏰ [WPP] sweeper iniciado — idle TTL=${ttlMsg}, cap=${WPP_MAX_SESSIONS}`);
}

// Cierre ordenado (deploy / reinicio): guarda cada sesión y cierra la conexión SIN desvincular el
// dispositivo. Así el servidor nuevo retoma la misma sesión y nunca hay dos conexiones del mismo
// número a la vez (eso rompe el cifrado y es una señal de cuenta manipulada para WhatsApp).
async function shutdownAll() {
  const ids = Object.keys(sockets);
  for (const id of ids) {
    const wasConnected = statuses[id] === 'connected';
    const sock = sockets[id];
    delete sockets[id];
    statuses[id] = 'disconnected';
    stopHealthCheck(id);
    // Primero se cierra (no entran más mensajes que cambien claves) y después se guarda
    try { sock?.end?.(undefined); } catch (_) {}
    try { if (wasConnected) { await new Promise(r => setTimeout(r, 300)); await saveSessionToDB(id); } } catch (_) {}
  }
  for (const k of Object.keys(reconnectTimers)) { try { clearTimeout(reconnectTimers[k]); } catch (_) {} }
  if (ids.length) console.log(`[WPP] cierre ordenado: ${ids.length} sesión(es) guardada(s) y cerrada(s)`);
}

// Stats para admin / debugging
function wppStats() {
  const now = Date.now();
  const today = new Date().toISOString().slice(0,10);
  const active = Object.keys(sockets).map(id => ({
    shopId: parseInt(id),
    status: statuses[id] || 'unknown',
    last_activity_min: _lastActivity[id] ? Math.round((now - _lastActivity[id]) / 60000) : null,
    last_inbound_min: _lastTraffic[id] ? Math.round((now - _lastTraffic[id]) / 60000) : null,
    no_inbound_hours: deafFor(id, now) ? Math.round(deafFor(id, now) / 3600000) : 0,
    unreadable_msgs: unreadableFor(id, now),
    sent_today: wppGuard.countToday(id)
  })).sort((a,b) => (a.last_activity_min||0) - (b.last_activity_min||0));
  return {
    active_sessions: active.length,
    max_sessions: WPP_MAX_SESSIONS,
    idle_ttl_min: Math.round(WPP_IDLE_TTL_MS/60000),
    min_gap_ms: wppGuard.config().gaps.chat[0],
    daily_cap: wppGuard.config().dailyCap,
    ai: (() => { try { return require('./ai').aiHealth(); } catch (_) { return null; } })(),
    sessions: active
  };
}

module.exports = { __test: { _setBaileys: (b) => { _baileys = b; }, sockets, statuses, qrAttempts, guard: wppGuard, markBanned, saveSessionToDB, restoreSessionFromDB, offlineToAnswer, humanHandledFor, _noteHuman, _noteChat, chatHistory, deafFor, _lastTraffic, _connectedAt, _giveUpDecrypt, unreadableFor, _lastRead, _unreadable, _decryptTries, _markOwnId, _isOwnId, reconnectDelayMs, holdDaysFor, carefulDaysFor, warmupFor, warmupBlock }, shutdownAll, banHold, liftBanHold, AUTO_DEFAULTS, autoEnabled, getAutoPrefs, setAutoPrefs, setCareful, ensureWppSafetyCols, resolveWppShopId, hasWhatsApp, startSession, getStatus, sendText, isOptedOut, addOptOut, closeSession, clearSession, reconnectAllShops, qrCodes, renderTemplate, normalizePhoneAR, wppStats, sweepIdle };
