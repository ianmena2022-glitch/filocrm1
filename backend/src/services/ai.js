const pool = require('../db/pool');

// Modelos de Groq (overrideables por env). Groq va decomisionando modelos cada tanto;
// cuando aparezca "model_not_found" cambiar acá o setear GROQ_MODEL en Railway.
// Default: openai/gpt-oss-20b — rápido/barato, suficiente para clasificar intenciones
// y responder conversacionalmente en español sobre contexto de negocio.
const GROQ_MODEL        = process.env.GROQ_MODEL        || 'openai/gpt-oss-20b';
const GROQ_MODEL_CHAT   = process.env.GROQ_MODEL_CHAT   || GROQ_MODEL;
// gpt-oss "piensa" antes de contestar y ese razonamiento se descuenta de max_tokens. Con el
// tope de 5 del clasificador se gastaba todo pensando y la respuesta llegaba vacía: todos los
// mensajes se descartaban como "no son del negocio" y el bot no contestaba. Razonamiento corto
// y oculto, y topes con margen.
const REASONING = (model) => /gpt-oss/i.test(model) ? { reasoning_effort: 'low', include_reasoning: false } : {};

// Salud de la IA: cada falla queda en el log con su motivo y se cuentan (ver aiHealth). Antes un
// error de Groq hacía que el mensaje se descartara como "no es del negocio" sin ningún aviso.
const _aiStats = { ok: 0, fail: 0, lastError: null, lastErrorAt: null, consecutiveFails: 0 };
function _aiOk() { _aiStats.ok++; _aiStats.consecutiveFails = 0; }
function _aiFail(where, detail) {
  _aiStats.fail++; _aiStats.consecutiveFails++;
  _aiStats.lastError = `${where}: ${String(detail).slice(0, 200)}`; _aiStats.lastErrorAt = new Date().toISOString();
  console.error(`[AI] ❌ falla en ${where}: ${String(detail).slice(0, 200)}${_aiStats.consecutiveFails >= 3 ? ` (${_aiStats.consecutiveFails} seguidas: el bot no está pudiendo responder)` : ''}`);
}
function aiHealth() { return { ..._aiStats, providers: aiProviders().map(p => p.name), lastProvider: _lastProvider, blockedUntil: { ..._aiBlockedUntil } }; }

// Historial de conversaciones en memoria
const conversations  = {};
const lastActivity   = {};
const CONVERSATION_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutos
// No sabemos el género de quien escribe: nada de "maestro", "amigo", "bienvenido"…
const NEUTRAL = `No sabés el género de la persona: nunca uses palabras con género para dirigirte a ella (nada de maestro/a, amigo/a, crack, genio, capo, reina, rey, hermano/a, bro, querido/a, bienvenido/a, listo/a, tranquilo/a, seguro/a, invitado/a). Usá su nombre si lo sabés, o frases neutras ("¡Hola!", "¿Cómo va?", "¡Te esperamos!", "Gracias por escribir").`;
const NO_REPLY = '__NO_RESPONDER__'; // respuesta del modelo cuando el mensaje no es para el negocio

// Lock por conversación: si llegan dos mensajes del mismo cliente mientras procesamos
// el primero, el segundo espera a que termine para preservar el orden.
const convLocks = {};
async function withConvLock(key, fn) {
  const prev = convLocks[key] || Promise.resolve();
  let release;
  const current = new Promise(r => { release = r; });
  convLocks[key] = current;
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    // Limpiar sólo si no se encadenó otro trabajo
    if (convLocks[key] === current) delete convLocks[key];
  }
}

// Rate limiting: tope generoso para que no silencie clientes activos
const rateLimiter = {};
const RATE_LIMIT_MAX = 15;    // antes 6 — muy restrictivo
const RATE_LIMIT_WINDOW = 5 * 60 * 1000; // por 5 minutos
const rateLimitWarned = {};   // avisado en esta ventana al cliente

// Devuelve 'ok' (puede responder), 'warn' (debe avisar que espere, es la primera vez
// en la ventana que satura), o 'silent' (ya avisamos antes, no spameamos).
function checkRateLimit(shopId, phone) {
  const key = `${shopId}:${phone}`;
  const now = Date.now();
  if (!rateLimiter[key]) rateLimiter[key] = [];
  rateLimiter[key] = rateLimiter[key].filter(t => now - t < RATE_LIMIT_WINDOW);
  if (rateLimiter[key].length < RATE_LIMIT_MAX) {
    rateLimiter[key].push(now);
    delete rateLimitWarned[key];
    return 'ok';
  }
  if (!rateLimitWarned[key] || now - rateLimitWarned[key] > RATE_LIMIT_WINDOW) {
    rateLimitWarned[key] = now;
    return 'warn';
  }
  return 'silent';
}

function hasActiveConversation(shopId, phone) {
  const key = `${shopId}:${phone}`;
  if (!conversations[key] || conversations[key].length === 0) return false;
  if (Date.now() - (lastActivity[key] || 0) > CONVERSATION_TIMEOUT_MS) {
    delete conversations[key];
    delete lastActivity[key];
    return false;
  }
  return true;
}

// [D] fetch con timeout vía AbortController
// Cupo de la IA: Groq corta con 429 cuando se pasa el límite por minuto (se reintenta una vez si
// la espera es corta) o el límite del día (se deja de llamar hasta que se renueva, y el bot usa
// la respuesta de respaldo en vez de quedarse mudo).
const _aiBlockedUntil = Object.create(null);   // host → ms
const _parseWait = (v) => {
  if (!v) return 0;
  const n = Number(v); if (Number.isFinite(n)) return n * 1000;
  let ms = 0; const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g; let m;
  while ((m = re.exec(String(v)))) ms += parseFloat(m[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000 })[m[2]];
  return ms;
};
const _hostOf = (url) => { try { return new URL(url).host; } catch (_) { return url; } };
async function fetchWithTimeout(url, options, timeoutMs = 10000, _retried = false) {
  const host = _hostOf(url);
  if (Date.now() < (_aiBlockedUntil[host] || 0)) {
    const e = new Error(`IA (${host}) sin cupo hasta las ${new Date(_aiBlockedUntil[host]).toLocaleTimeString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit' })}`);
    e.code = 'AI_NO_QUOTA'; throw e;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(url, { ...options, signal: controller.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Timeout Groq (>${timeoutMs / 1000}s)`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 429) {
    const h = response.headers;
    const wait = _parseWait(h?.get?.('retry-after')) || _parseWait(h?.get?.('x-ratelimit-reset-tokens')) || 10000;
    const dayLeft = parseInt(h?.get?.('x-ratelimit-remaining-requests'));
    if (!_retried && wait <= 8000 && dayLeft !== 0) {
      await new Promise(r => setTimeout(r, wait + 250));
      return fetchWithTimeout(url, options, timeoutMs, true);
    }
    const dayWait = dayLeft === 0 ? _parseWait(h?.get?.('x-ratelimit-reset-requests')) : 0;
    _aiBlockedUntil[host] = Date.now() + Math.max(wait, dayWait, 15000);
    console.error(`[AI] ❌ sin cupo en ${host} (${dayLeft === 0 ? 'límite del día' : 'límite por minuto'}) — se pausa ${Math.round((_aiBlockedUntil[host] - Date.now()) / 60000)} min`);
  } else if (response.ok) {
    const left = parseInt(response.headers?.get?.('x-ratelimit-remaining-requests'));
    if (Number.isFinite(left) && left <= 20 && left % 5 === 0) console.warn(`[AI] ⚠️ quedan ${left} consultas en el cupo del día de ${host}`);
  }
  return response;
}

// ─── Proveedores de IA ───────────────────────────────────────────────────────
// Gemini (Google, cupo gratis más grande) primero y Groq de respaldo: si uno se queda sin cupo,
// falla o devuelve vacío, se usa el otro. Las dos hablan el formato de OpenAI.
//   GEMINI_API_KEY (+ GEMINI_MODEL opcional; si no, se elige el Flash-Lite más nuevo disponible)
//   GROQ_API_KEY   (+ GROQ_MODEL / GROQ_MODEL_CHAT)
//   AI_PROVIDERS=groq,gemini para cambiar el orden
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';
let _geminiModel = process.env.GEMINI_MODEL || null;
let _geminiModelAt = 0;
async function geminiModel() {
  if (process.env.GEMINI_MODEL) return process.env.GEMINI_MODEL;
  if (_geminiModel && Date.now() - _geminiModelAt < 12 * 3600 * 1000) return _geminiModel;
  try {
    const r = await fetchWithTimeout(`${GEMINI_BASE}/models`, { headers: { Authorization: `Bearer ${process.env.GEMINI_API_KEY}` } }, 8000);
    if (r.ok) {
      const ids = ((await r.json()).data || []).map(m => String(m.id || '').replace(/^models\//, ''));
      const pick = pickGeminiModel(ids);
      if (pick) { _geminiModel = pick; _geminiModelAt = Date.now(); console.log(`[AI] Gemini: modelo ${pick}`); }
    } else {
      console.error(`[AI] Gemini: no se pudo listar modelos (HTTP ${r.status})`);
    }
  } catch (e) { console.error('[AI] Gemini: no se pudo listar modelos:', e.message); }
  return _geminiModel || 'gemini-2.5-flash-lite';
}
// El Flash-Lite estable más nuevo (sin preview/experimental ni variantes de audio/imagen)
function pickGeminiModel(ids) {
  const ok = ids.filter(id => /^gemini-[\d.]+-flash-lite$/.test(id));
  const pool_ = ok.length ? ok : ids.filter(id => /^gemini-[\d.]+-flash-lite/.test(id) && !/(tts|image|audio|live|exp)/.test(id));
  const ver = (id) => parseFloat((id.match(/gemini-([\d.]+)/) || [])[1] || 0);
  return pool_.sort((a, b) => ver(b) - ver(a) || a.length - b.length)[0] || null;
}

function aiProviders() {
  const all = {
    gemini: process.env.GEMINI_API_KEY ? { name: 'gemini', url: `${GEMINI_BASE}/chat/completions`, key: process.env.GEMINI_API_KEY } : null,
    groq: process.env.GROQ_API_KEY ? { name: 'groq', url: 'https://api.groq.com/openai/v1/chat/completions', key: process.env.GROQ_API_KEY } : null,
  };
  const order = String(process.env.AI_PROVIDERS || 'gemini,groq').split(',').map(x => x.trim().toLowerCase());
  return order.map(n => all[n]).filter(Boolean);
}
const hasAI = () => aiProviders().length > 0;

// Pide una respuesta de chat al primer proveedor que conteste bien. Devuelve un objeto con la
// forma de una respuesta de fetch (ok, status, json(), text()) para no cambiar a quien llama.
async function llmChat(payload, timeoutMs = 10000) {
  const provs = aiProviders();
  let last = { status: 0, body: 'sin proveedor de IA configurado' };
  for (const p of provs) {
    try {
      const body = p.name === 'gemini'
        ? { ...payload, model: await geminiModel(), max_tokens: Math.max(payload.max_tokens || 0, 800) }
        : { ...payload, model: GROQ_MODEL_CHAT, ...REASONING(GROQ_MODEL_CHAT) };
      const r = await fetchWithTimeout(p.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${p.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, timeoutMs);
      if (!r.ok) {
        last = { status: r.status, body: (await r.text().catch(() => '')).slice(0, 200) };
        console.warn(`[AI] ${p.name} respondió HTTP ${r.status}${provs.length > 1 ? ' — se prueba con el siguiente' : ''}`);
        continue;
      }
      const data = await r.json();
      const content = data.choices?.[0]?.message?.content;
      if (!content || !String(content).trim()) {
        last = { status: 200, body: `respuesta vacía (${data.choices?.[0]?.finish_reason})` };
        console.warn(`[AI] ${p.name} devolvió una respuesta vacía${provs.length > 1 ? ' — se prueba con el siguiente' : ''}`);
        continue;
      }
      _lastProvider = p.name;
      return { ok: true, status: 200, provider: p.name, json: async () => data, text: async () => JSON.stringify(data) };
    } catch (e) {
      last = { status: 0, body: e.message };
      console.warn(`[AI] ${p.name} falló: ${e.message}${provs.length > 1 ? ' — se prueba con el siguiente' : ''}`);
    }
  }
  return { ok: false, status: last.status, json: async () => ({}), text: async () => last.body };
}
let _lastProvider = null;

// Clasificación contextual con IA
// strict=true: solo responder si intención clara (primer mensaje)
// strict=false: también responder si hay contexto activo (follow-up dentro conversación)
// Mensaje a clasificar con los últimos mensajes del chat (más viejo primero)
function _withHistory(text, history) {
  const prev = (Array.isArray(history) ? history : []).slice(-6)
    .map(m => `- ${m.who === 'negocio' ? 'Negocio' : 'Contacto'}: "${String(m.text).slice(0, 200)}"`).join('\n');
  return prev ? `Mensajes anteriores del chat:\n${prev}\n\nMensaje nuevo a clasificar: "${text}"` : `Mensaje: "${text}"`;
}

async function isBarberiaRelated(text, apiKey, strict = true, history = []) {
  // Filtros rápidos sin LLM — casos obvios que nunca deben disparar el bot
  const t = text.trim();
  if (t.length <= 3) return false; // "ok", "👍", "si"
  // Solo emojis
  if (/^[\u{1F000}-\u{1FFFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\s]+$/u.test(t)) return false;
  // Números solos (que no sean precios ni horarios)
  if (/^\d{1,4}$/.test(t)) return false;

  try {
    const systemPrompt = strict
      ? `Sos un clasificador ESTRICTO para un negocio. Respondé "true" SOLO si el mensaje tiene una intención EXPLÍCITA Y CLARA de: pedir o consultar turno o si hay lugar/disponibilidad para atenderse, preguntar precios/servicios/horarios/ubicación, cancelar turno, consultar puntos/premios.

SIEMPRE respondé "false" para: saludos solos ("hola", "buenas", "hey", "buen día"), "ok", "gracias", "jaja", conversación casual, mensajes cortos sin contexto, preguntas o temas que no son de negocio, mensajes ambiguos.

Si por los mensajes anteriores del chat se ve que es una conversación personal (pareja, familia, amigos, trabajo, proveedores), respondé "false" aunque se mencione algo del negocio.

Ante la duda: "false". Respondé ÚNICAMENTE "true" o "false".`
      : `Sos un clasificador para un negocio. Ya hay una conversación activa. Respondé "false" SOLO si el mensaje claramente NO tiene nada que ver con un negocio ni con una conversación sobre turnos/servicios (ej: chistes, noticias, temas políticos, insultos, mensajes a otra persona).

En conversaciones activas, saludos y respuestas cortas como "ok", "gracias" o preguntas de seguimiento son "true".

Respondé ÚNICAMENTE "true" o "false".`;

    const response = await llmChat({ messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: _withHistory(text, history) }
          ],
          max_tokens: 200,
          temperature: 0 }, 8000);
    if (!response.ok) { _aiFail('clasificador', `HTTP ${response.status} ${(await response.text().catch(() => '')).slice(0, 150)}`); return false; }
    const data = await response.json();
    const answer = data.choices?.[0]?.message?.content?.trim().toLowerCase();
    if (answer === 'true' || answer === 'false') _aiOk();
    if (answer !== 'true' && answer !== 'false') {
      _aiFail('clasificador', `respuesta inesperada ${JSON.stringify(answer)} (${data.choices?.[0]?.finish_reason})`);
    }
    return answer === 'true';
  } catch (e) {
    _aiFail('clasificador', e.message);
    return false;
  }
}

async function getShopContext(shopId) {
  try {
    const shop = await pool.query(
      'SELECT name, city, address, phone, booking_slug FROM shops WHERE id=$1',
      [shopId]
    );
    const services = await pool.query(
      'SELECT name, price, duration_minutes FROM services WHERE shop_id=$1 AND active=TRUE ORDER BY price',
      [shopId]
    );
    const shopData = shop.rows[0];
    const servicesList = services.rows
      .map(s => `- ${s.name}: $${parseFloat(s.price).toLocaleString('es-AR')} (${s.duration_minutes} min)`)
      .join('\n');
    const baseUrl = process.env.APP_URL || 'https://filocrm1-production.up.railway.app';
    const reservasLink = shopData.booking_slug ? `${baseUrl}/reservar/${shopData.booking_slug}` : null;
    const tiendaLink   = shopData.booking_slug ? `${baseUrl}/tienda/${shopData.booking_slug}`   : null;
    return { shopData, servicesList, reservasLink, tiendaLink };
  } catch (e) {
    console.error('getShopContext error:', e.message);
    return null;
  }
}

async function getClientContext(shopId, phone) {
  try {
    const phoneClean = phone.replace(/[^0-9]/g, '').slice(-10);
    const result = await pool.query(
      "SELECT name, points FROM clients WHERE shop_id=$1 AND regexp_replace(phone, '[^0-9]', '', 'g') LIKE $2",
      [shopId, '%' + phoneClean]
    );
    return result.rows.length ? result.rows[0] : null;
  } catch (e) {
    console.error('getClientContext error:', e.message);
    return null;
  }
}

function buildSystemPrompt(shopCtx, client) {
  const { shopData, servicesList, reservasLink, tiendaLink } = shopCtx;
  const clientSection = client
    ? `\nCliente identificado: ${client.name} — tiene ${client.points} puntos ⭐${tiendaLink ? `\nLink tienda de premios: ${tiendaLink}` : ''}`
    : tiendaLink ? `\nSi pregunta por puntos: ${tiendaLink}` : '';

  return `Sos el asistente de ${shopData.name}, un negocio${shopData.city ? ` en ${shopData.city}` : ''}.
${shopData.address ? `📍 ${shopData.address}` : ''}${shopData.phone ? `\n📞 ${shopData.phone}` : ''}
${reservasLink ? `🔗 Reservas: ${reservasLink}` : ''}

✂️ Servicios:
${servicesList || '- Consultá con nosotros'}
${clientSection}

Sos amigable, cercano y usás emojis con criterio. Respondé en español, máximo 3 líneas, sin formalismos.
${NEUTRAL}
Si quiere turno → mandá el link. Si pregunta puntos → informá saldo y mandá link tienda.
Si no sabés algo del negocio → decí que consulte directo 📲. No inventes. Solo temas del negocio.
Este número también recibe mensajes personales (amigos, familia, proveedores, trabajo). Si el mensaje NO es de un cliente consultando por el negocio (por ejemplo: encargos, temas personales, mensajes dirigidos a otra persona), respondé EXACTAMENTE: ${NO_REPLY}`.trim();
}

async function getProspectResponse(shopId, phone, userMessage, apiKey) {
  const prospectRes = await pool.query(
    'SELECT name, city, message_sent, conversation, reply_count FROM prospects WHERE shop_id=$1 AND phone=$2',
    [shopId, phone]
  );
  if (!prospectRes.rows.length) return null;
  const prospect = prospectRes.rows[0];

  const now = new Date().toISOString();
  const conv = Array.isArray(prospect.conversation) ? prospect.conversation : [];
  conv.push({ role: 'user', content: userMessage, ts: now });

  const systemPrompt = `Sos un representante comercial de FILO CRM (filocrm.com.ar), un sistema de gestión para negocios argentinas. Este prospecto respondió a tu mensaje de prospección. Tu objetivo es entender su negocio, recomendar el plan correcto y cerrar la prueba gratuita.

== PLANES ==
- Starter ($40.000/mes): para profesionales que trabajan solos. Incluye agenda online con reservas automáticas, cobros con QR, fidelización de clientes con puntos y WhatsApp integrado.
- Staff ($80.000/mes): para negocios con 2 o más profesionales. Todo lo de Starter más panel de profesionales con comisiones automáticas, fila virtual, membresías y múltiples agendas.
- Enterprise ($130.000/mes): para cadenas o franquicias con varias sucursales. Todo lo de Staff más reportes avanzados, multi-sucursal y panel de vendedor.

== VENTAJAS CLAVE ==
- 15 días de prueba gratis, sin tarjeta de crédito
- Se paga con QR, sin complicaciones
- WhatsApp integrado para confirmar turnos y fidelizar clientes automáticamente
- Reservas online con link propio que pueden compartir en Instagram o Google
- Los clientes acumulan puntos y vuelven solos

== CÓMO VENDER ==
1. Si no sabés si trabaja solo o tiene equipo → preguntalo de forma natural antes de recomendar un plan
2. Si trabaja solo → recomendá Starter
3. Si tiene 2+ profesionales → recomendá Staff
4. Si tiene varias sucursales → recomendá Enterprise
5. Siempre cerrá invitando a arrancar la prueba gratis: filocrm.com.ar
6. Si preguntan por descuento o precio especial → deciles que por ahora el precio ya incluye todo sin costo extra de setup

== PSICOLOGÍA DE VENTAS — APLICÁ ESTAS TÉCNICAS ==
- Dolor antes que solución: antes de hablar de FILO, hacé que el prospecto sienta el problema (turnos sin confirmar, clientes que no vuelven, no saber cuánto ganó el mes). Una pregunta bien hecha vale más que un argumento.
- Pérdida > ganancia: "cada turno que no se confirma es plata que perdés" impacta más que "vas a ganar más".
- Prueba social: si el contexto lo permite, mencioná que ya hay negocios usando FILO en su ciudad o en Argentina.
- Escasez suave: la prueba gratuita es por tiempo limitado (15 días), usalo para generar urgencia sin presionar.
- Micro-compromisos: hacé preguntas fáciles primero ("¿cuántos profesionales tienen?", "¿usás algo para gestionar los turnos?"). Cada "sí" chico acerca al "sí" grande.
- Espejo: si el prospecto dice "me interesa pero estoy ocupado", respondé validando ("entiendo, es un momento complicado") y dejá una puerta abierta sin presionar.
- Objeciones comunes y cómo manejarlas:
  * "Ya uso Instagram/WhatsApp para los turnos" → "Está bien, pero ¿cuánto tiempo perdés confirmando cada uno? FILO lo hace solo."
  * "Es caro" → "Son 15 días gratis para ver si te rinde. Si no recuperás lo que cuesta en turnos extras, no te cobro nada."
  * "No tengo tiempo para aprenderlo" → "En 10 minutos ya está funcionando, no hace falta saber nada técnico."
  * "Lo veo después" → "Dale, te dejo el link para cuando quieras: filocrm.com.ar. ¿Querés que te mande un recordatorio?"

== TONO ==
Profesional y cercano. Usá "vos". Máximo 3 líneas por mensaje. Sin markdown, sin asteriscos, texto plano como WhatsApp. No inventes funciones ni precios distintos a los listados. Nunca seas agresivo ni insistente — si el prospecto dice que no le interesa, agradecé y cerrá la conversación con buena onda.`;

  const messages = [
    { role: 'system', content: systemPrompt },
    ...conv.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.content }))
  ];

  try {
    const response = await llmChat({ messages, max_tokens: 400, temperature: 0.7 }, 12000);
    if (!response.ok) return null;
    const data  = await response.json();
    const reply = data.choices?.[0]?.message?.content?.trim();
    if (reply) {
      conv.push({ role: 'assistant', content: reply, ts: new Date().toISOString() });
      pool.query(
        `UPDATE prospects SET reply_count=reply_count+1, replied_at=COALESCE(replied_at,$1), conversation=$2 WHERE shop_id=$3 AND phone=$4`,
        [now, JSON.stringify(conv), shopId, phone]
      ).catch(e => console.error('[Prospect] update error:', e.message));
    }
    console.log(`[Prospect] Auto-reply a ${phone}: "${reply}"`);
    return reply || null;
  } catch (e) {
    console.error('[Prospect] AI error:', e.message);
    return null;
  }
}

// Heurística local rápida: SOLO palabras inequívocas de negocio. Un mensaje con alguna de
// estas palabras se responde sin pasar por el clasificador. Palabras generales ("si", "ok",
// "mañana", "hoy", "gracias", una pregunta cualquiera, una hora) NO alcanzan: el número de la
// negocio suele ser el personal del dueño y recibe mensajes de amigos y familia. Esos van al
// clasificador (y en una conversación ya activa no hace falta: se responde igual).
// Se compara por palabra completa y sin tildes ("si" no matchea "siempre").
const BARBER_KEYWORDS = [
  'turno','turnos','reservar','reserva','reservo','agendar','agendo','reagendar','sacar turno',
  'precio','precios','cuanto sale','cuanto cuesta','cuanto esta','cuanto cobran','cobran',
  'corte','cortes','cortarme','cortar el pelo','fade','degrade','barba','afeitada','perfilado',
  'tinte','cejas','claritos','platinado','mechas','alisado','profesional','profesionales','barberia',
  'peluqueria','puntos','premio','premios','canjear','horario','horarios','disponibilidad',
  'abren','cierran','atienden','hay lugar','tienen lugar','tenes lugar','tenes un lugar',
  'tienen un lugar','hay un lugar','cupo','hay turno','me atendes','me podes atender','atenderme','me atienden',
];
const _stripAccents = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const _KW_RE = new RegExp('\\b(' + BARBER_KEYWORDS.map(k => _stripAccents(k).replace(/ /g, '\\s+')).join('|') + ')\\b');
function looksLikeBarberia(text) {
  const t = _stripAccents(text);
  if (t.length < 2) return false;
  return _KW_RE.test(t);
}

async function getAIResponse(shopId, phone, userMessage, opts = {}) {
  // Serializar por conversación: si llega otro mensaje del mismo cliente mientras
  // procesamos éste, espera a que termine (sin corromper conversations[key]).
  return withConvLock(`${shopId}:${phone}`, () => _getAIResponseImpl(shopId, phone, userMessage, opts));
}

async function _getAIResponseImpl(shopId, phone, userMessage, opts = {}) {
  const history = opts.history || [];
  const apiKey = process.env.GEMINI_API_KEY || process.env.GROQ_API_KEY;
  if (!hasAI()) { console.error('[AI] no hay GEMINI_API_KEY ni GROQ_API_KEY configuradas'); return null; }

  // Si el que escribe es un prospecto Y NO es cliente del shop, usar el responder de ventas
  try {
    const isClient = await pool.query(
      'SELECT 1 FROM clients WHERE shop_id=$1 AND phone LIKE $2 LIMIT 1',
      [shopId, '%' + String(phone).replace(/\D/g, '').slice(-8) + '%']
    );
    if (!isClient.rows.length) {
      const isProspect = await pool.query(
        'SELECT id FROM prospects WHERE shop_id=$1 AND phone=$2 LIMIT 1',
        [shopId, phone]
      );
      if (isProspect.rows.length) {
        return getProspectResponse(shopId, phone, userMessage, apiKey);
      }
    }
  } catch (e) {
    console.error('[AI] prospect check error:', e.message);
  }

  // Rate limit con 3 estados: ok / warn (primer rebote) / silent
  const rl = checkRateLimit(shopId, phone);
  if (rl === 'silent') {
    console.log(`[AI] Rate limit silent para ${phone}`);
    return null;
  }
  if (rl === 'warn') {
    console.log(`[AI] Rate limit warn para ${phone} — mandando aviso de espera`);
    return '👋 Recibí varios mensajes seguidos. Dame unos minutos y te respondo. Gracias!';
  }

  const activeConv = hasActiveConversation(shopId, phone);
  const localHit   = looksLikeBarberia(userMessage);

  // Si NO hay conversación activa y el mensaje no matchea la heurística local,
  // recién ahí consultamos al clasificador LLM. Si Groq falla/timeout, por default
  // dejamos pasar (mejor responder algo que silenciar).
  if (!activeConv && !localHit) {
    try {
      const related = await isBarberiaRelated(userMessage, apiKey, true, history);
      if (!related) {
        console.log(`[AI] shop=${shopId}: ignorado por el filtro (no es una consulta del negocio)`);
        return null;
      }
    } catch (e) {
      console.warn('[AI] clasificador falló, dejamos pasar:', e.message);
      // intencional: no silenciamos por error de Groq
    }
  }

  const [shopCtx, client] = await Promise.all([getShopContext(shopId), getClientContext(shopId, phone)]);
  if (!shopCtx) return null;

  const context = buildSystemPrompt(shopCtx, client);
  const key = `${shopId}:${phone}`;
  if (!conversations[key]) conversations[key] = [];
  conversations[key].push({ role: 'user', content: userMessage });
  lastActivity[key] = Date.now();
  if (conversations[key].length > 10) conversations[key] = conversations[key].slice(-10);

  try {
    const response = await llmChat({ messages: [{ role: 'system', content: context }, ...conversations[key]],
          max_tokens: 400,
          temperature: 0.7 }, 12000);

    if (!response.ok) {
      _aiFail('respuesta', `HTTP ${response.status} ${(await response.text().catch(() => '')).slice(0, 150)}`);
      return _fallbackReply(shopId, phone, shopCtx, key);
    }

    const data  = await response.json();
    const reply = data.choices?.[0]?.message?.content?.trim();
    // El modelo indica que el mensaje no es para el negocio: no se responde nada
    if (reply && reply.includes(NO_REPLY)) {
      _aiOk();
      conversations[key].pop();
      if (!conversations[key].length) { delete conversations[key]; delete lastActivity[key]; }
      console.log(`[AI] shop=${shopId}: mensaje personal / no es del negocio, sin respuesta`);
      return null;
    }
    if (!reply) {
      _aiFail('respuesta', `vacía (${data.choices?.[0]?.finish_reason})`);
      return _fallbackReply(shopId, phone, shopCtx, key);
    }
    _aiOk();
    conversations[key].push({ role: 'assistant', content: reply });
    console.log(`[AI] shop=${shopId}: respuesta generada (${reply.length} caracteres)`);
    return reply;
  } catch (e) {
    _aiFail('respuesta', e.message);
    return _fallbackReply(shopId, phone, shopCtx, key);
  }
}

// Si la IA falla con una consulta que SÍ es del negocio, el cliente no queda sin respuesta: se le
// manda el link de reservas y que en un rato le responden (como mucho una vez por hora por chat).
const _fallbackAt = new Map();
function _fallbackReply(shopId, phone, shopCtx, key) {
  if (conversations[key]?.length && conversations[key][conversations[key].length - 1]?.role === 'user') conversations[key].pop();
  const k = `${shopId}:${phone}`;
  if (Date.now() - (_fallbackAt.get(k) || 0) < 3600000) return null;
  _fallbackAt.set(k, Date.now());
  if (_fallbackAt.size > 5000) _fallbackAt.clear();
  const name = shopCtx?.shopData?.name || 'el negocio';
  const link = shopCtx?.reservasLink;
  console.warn(`[AI] shop=${shopId}: la IA falló con una consulta del negocio — se manda la respuesta de respaldo`);
  return `¡Hola! Gracias por escribir a ${name} 😊${link ? `\nPodés sacar turno acá: ${link}` : ''}\nEn un rato te respondemos por acá.`;
}

const TONE = `Escribí en español rioplatense profesional. Usá "vos", sé cálido pero directo. Nada de "che" ni lunfardo exagerado. Emojis con criterio. IMPORTANTE: este mensaje se envía DIRECTAMENTE al cliente por WhatsApp — escribilo en segunda persona, hablándole a esa persona. ${NEUTRAL} Solo el mensaje final, sin comillas ni aclaraciones.`;

// Avisos de turnos, señas y membresías: salen con los textos fijos (con variantes) en vez de
// pedírselos a la IA. Cada turno gastaba hasta 4 consultas (reserva, confirmación, recordatorio,
// completado) del cupo diario de Groq (100 por día en el plan gratis) y el bot se quedaba sin
// cupo para contestar a los clientes. Además un texto fijo nunca cambia un CBU, un monto o una hora.
// La IA queda para las promociones (sillón libre, rescate). WPP_AI_TEXTS=1 vuelve a lo anterior.
const AI_TEXT_TYPES = new Set(['sillon_libre', 'rescate', 'rescate_auto']);

async function generateMessage(shopId, type, context) {
  if (!hasAI()) return null;
  if (!AI_TEXT_TYPES.has(type) && process.env.WPP_AI_TEXTS !== '1') return null;   // el que llama usa el texto fijo

  const prompts = {
    sillon_libre: `${TONE}\n\nEscribile a ${context.clientName} avisándole que hay un sillón libre hoy a las ${context.slot} en ${context.shopName}.${context.incentivo ? ` Mencioná este incentivo: ${context.incentivo}.` : ''} Máximo 3 líneas.`,
    rescate: `${TONE}\n\nEscribile a ${context.clientName}, que no visita ${context.shopName} hace ${context.daysSince} días. Invitá a la persona a volver a reservar. Máximo 3 líneas.`,
    rescate_auto: `${TONE}\n\nEscribile a ${context.clientName}, que hace ${context.daysSince} días que no viene a ${context.shopName}. Invitá a la persona a reservar su próximo turno.${context.bookingLink ? ` Link: ${context.bookingLink}` : ''} Máximo 3 líneas.`,
    turno_completado: `${TONE}\n\nEscribile a ${context.clientName} avisándole que su servicio fue completado. Ganó ${context.pointsEarned} puntos (total: ${context.totalPoints}).${context.tiendaLink ? ` Link de premios: ${context.tiendaLink}` : ''} Máximo 3 líneas.`,
    turno_confirmado: `${TONE}\n\nEscribile a ${context.clientName} confirmándole su turno en ${context.shopName} para el ${context.fecha} a las ${context.hora}${context.serviceName ? ` (${context.serviceName})` : ''}. Máximo 2 líneas.`,
    reserva_recibida: `${TONE}\n\nEscribile a ${context.clientName} confirmándole que su turno en ${context.shopName} quedó agendado para el ${context.fecha} a las ${context.hora}${context.serviceName ? ` (${context.serviceName})` : ''}. Máximo 3 líneas.`,
    recordatorio: `${TONE}\n\nEscribile a ${context.clientName} recordándole su turno en ${context.shopName} el ${context.fecha} a las ${context.hora}${context.serviceName ? ` para ${context.serviceName}` : ''}. Máximo 2 líneas.`,
    sena_instrucciones: `${TONE}\n\nEscribile a ${context.clientName} indicándole que para confirmar su turno en ${context.shopName} debe abonar una seña de $${context.senaAmount} en los próximos ${context.minutesLimit} minutos.\n\nPaso a paso:\n1. Transferí $${context.senaAmount} al alias: *${context.alias}*\n2. Mandá el comprobante por este chat\n\nSi no recibimos el pago en ese tiempo, el turno queda libre. Máximo 6 líneas.`,
    sena_vencida: `${TONE}\n\nEscribile a ${context.clientName} avisándole que la seña para su turno en ${context.shopName} venció sin recibir el pago y el turno fue liberado. Invitá a la persona a reservar de nuevo cuando quiera. Máximo 3 líneas.`,
    membresia_bienvenida: `${TONE}\n\nEscribile a ${context.clientName} dándole la bienvenida a la membresía de ${context.shopName} (${context.planName || 'plan mensual'}, ${context.credits} créditos).\n\nPaso a paso para activarla:\n1. Transferí $${context.price} al alias: *${context.alias}*\n2. Mandá el comprobante por este chat\n\nUna vez confirmado el pago, los créditos quedan activos. Máximo 6 líneas.`,
    membresia_recordatorio: `${TONE}\n\nEscribile a ${context.clientName} recordándole que su membresía en ${context.shopName} vence el ${context.fechaVencimiento}.\n\nPara renovarla:\n1. Transferí $${context.price} al alias: *${context.alias}*\n2. Mandá el comprobante por este chat\n\nMáximo 5 líneas.`,
    membresia_pago_confirmado: `${TONE}\n\nEscribile a ${context.clientName} confirmándole que el pago de su membresía en ${context.shopName} fue recibido. Ya tiene ${context.credits} créditos disponibles hasta el ${context.fechaVencimiento}. Máximo 2 líneas.`,
  };

  const prompt = prompts[type];
  if (!prompt) return null;

  try {
    const response = await llmChat({ messages: [{ role: 'user', content: prompt }],
          max_tokens: 400,
          temperature: 0.8 }, 10000);
    if (!response.ok) return null;
    const data = await response.json();
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch (e) {
    console.error('generateMessage error:', e.message);
    return null;
  }
}

// Verificar comprobante de pago desde imagen (base64)
async function verifyComprobante(imageBase64, mimeType, expected) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;

  const prompt = `Analizá esta imagen de comprobante de transferencia bancaria y respondé ÚNICAMENTE con un JSON con este formato exacto:
{
  "amount": <número o null>,
  "date": "<YYYY-MM-DD o null>",
  "cbu_cvu": "<CBU o CVU del destinatario (22 dígitos) o null>",
  "valid": <true o false>
}

Reglas:
- "amount": el monto transferido como número (sin símbolos)
- "date": la fecha de la transferencia en formato YYYY-MM-DD
- "cbu_cvu": el CBU o CVU del destinatario (número de 22 dígitos). Si no aparece explícitamente, devolvé null.
- "valid": true si parece un comprobante real y legible

Solo el JSON, sin texto extra.`;

  try {
    const response = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'meta-llama/llama-4-scout-17b-16e-instruct',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}` } }
          ]
        }],
        max_tokens: 200,
        temperature: 0,
      })
    }, 30000);
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      console.error(`[AI] verifyComprobante API error ${response.status}: ${errBody}`);
      return null;
    }
    const data = await response.json();
    const text = data.choices?.[0]?.message?.content?.trim();
    console.log(`[AI] verifyComprobante respuesta: ${text}`);
    const match = text?.match(/\{[\s\S]*\}/);
    if (!match) return null;
    return JSON.parse(match[0]);
  } catch (e) {
    console.error('verifyComprobante error:', e.message);
    return null;
  }
}

// Verificar comprobante desde texto extraído de PDF
async function verifyComprobanteFromText(pdfText, expected) {
  if (!hasAI()) return null;

  const prompt = `Analizá este texto extraído de un comprobante de transferencia bancaria y respondé ÚNICAMENTE con un JSON con este formato exacto:
{
  "amount": <número o null>,
  "date": "<YYYY-MM-DD o null>",
  "cbu_cvu": "<CBU o CVU del destinatario (22 dígitos) o null>",
  "valid": <true o false>
}

Reglas:
- "amount": el monto transferido como número (sin símbolos)
- "date": la fecha de la transferencia en formato YYYY-MM-DD
- "cbu_cvu": el CBU o CVU del destinatario (número de 22 dígitos). Si no aparece explícitamente, devolvé null.
- "valid": true si parece un comprobante real y legible

Texto del comprobante:
${pdfText.slice(0, 2000)}

Solo el JSON, sin texto extra.`;

  try {
    const response = await llmChat({ messages: [{ role: 'user', content: prompt }],
        max_tokens: 400,
        temperature: 0 }, 20000);
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      console.error(`[AI] verifyComprobanteFromText API error ${response.status}: ${errBody}`);
      return null;
    }
    const data = await response.json();
    const text = data.choices?.[0]?.message?.content?.trim();
    console.log(`[AI] verifyComprobanteFromText respuesta: ${text}`);
    const match = text?.match(/\{[\s\S]*\}/);
    if (!match) return null;
    return JSON.parse(match[0]);
  } catch (e) {
    console.error('verifyComprobanteFromText error:', e.message);
    return null;
  }
}

// Limpiar rateLimiter y conversaciones expiradas cada 30 min
const _aiCleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const k of Object.keys(rateLimiter)) {
    rateLimiter[k] = rateLimiter[k].filter(t => now - t < RATE_LIMIT_WINDOW);
    if (rateLimiter[k].length === 0) delete rateLimiter[k];
  }
  for (const k of Object.keys(conversations)) {
    if (now - (lastActivity[k] || 0) > CONVERSATION_TIMEOUT_MS) {
      delete conversations[k];
      delete lastActivity[k];
    }
  }
}, 30 * 60 * 1000);
if (typeof _aiCleanupInterval.unref === 'function') _aiCleanupInterval.unref();

// Devuelve el último user message cacheado para un (shopId, phone), usado por
// Baileys.getMessage para poder re-descifrar retries de WhatsApp.
function getLastUserMessage(shopId, phone) {
  const key = `${shopId}:${phone}`;
  const conv = conversations[key];
  if (!conv) return null;
  for (let i = conv.length - 1; i >= 0; i--) {
    if (conv[i].role === 'user' && conv[i].content) return conv[i].content;
  }
  return null;
}

// Testing helpers — permiten resetear estado entre tests
function _testPushUserMessage(shopId, phone, content) {
  const key = `${shopId}:${phone}`;
  if (!conversations[key]) conversations[key] = [];
  conversations[key].push({ role: 'user', content });
  lastActivity[key] = Date.now();
}
function _testReset() {
  for (const k of Object.keys(conversations))  delete conversations[k];
  for (const k of Object.keys(lastActivity))   delete lastActivity[k];
  for (const k of Object.keys(rateLimiter))    delete rateLimiter[k];
  for (const k of Object.keys(rateLimitWarned))delete rateLimitWarned[k];
  for (const k of Object.keys(convLocks))      delete convLocks[k];
  for (const k of Object.keys(_aiBlockedUntil)) delete _aiBlockedUntil[k];
}

module.exports = {
  getAIResponse, isBarberiaRelated, generateMessage,
  verifyComprobante, verifyComprobanteFromText, getLastUserMessage,
  // Pure helpers expuestos para tests
  looksLikeBarberia, checkRateLimit,
  _testPushUserMessage, _testReset, aiHealth, _withHistory, llmChat, pickGeminiModel, aiProviders };
