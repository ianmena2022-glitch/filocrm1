// Envío por WhatsApp oficial (Cloud API de Meta) para las barberías que conectaron su número.
// Reglas de Meta:
//  · si el cliente le escribió a la barbería en las últimas 24 h, se puede mandar el texto tal cual;
//  · si no, hace falta una plantilla aprobada (opts.template = { name, params }).
//  · los mensajes promocionales (kind: 'marketing') necesitan plantillas de marketing: por ahora no se mandan.
const pool = require('../db/pool');
const wa = require('./waOfficial');
const tpl = require('./waOfficialTemplates');
const { normalizePhoneAR } = require('./wppText');

function err(code, msg) { const e = new Error(msg); e.code = code; return e; }

// Conexión oficial de la barbería (null si no tiene)
async function officialFor(shopId) {
  try {
    const r = await pool.query(
      `SELECT wa_official_phone_id AS phone_id, wa_official_waba_id AS waba_id, wa_official_token_enc AS token_enc
         FROM shops WHERE id=$1 AND wa_official_phone_id IS NOT NULL AND wa_official_token_enc IS NOT NULL`, [shopId]);
    return r.rows[0] || null;
  } catch (_) { return null; }   // antes de la migración: no hay vía oficial
}

async function inWindow(phoneId, waId) {
  const r = await pool.query(
    `SELECT 1 FROM wa_official_contacts WHERE phone_number_id=$1 AND wa_id=$2 AND last_inbound_at > NOW() - INTERVAL '24 hours'`,
    [phoneId, waId]);
  return r.rows.length > 0;
}

async function approved(wabaId, name) {
  const r = await pool.query(`SELECT status FROM wa_official_templates WHERE waba_id=$1 AND name=$2 AND language=$3`, [wabaId, name, tpl.LANG]);
  return r.rows[0]?.status === 'APPROVED';
}

// Devuelve { handled:false } si la barbería no usa la vía oficial (sigue por QR como siempre).
async function route(shopId, phone, message, opts = {}) {
  const o = await officialFor(shopId);
  if (!o) return { handled: false };
  const to = normalizePhoneAR(phone);
  if (!to) throw err('INVALID_PHONE', 'Teléfono inválido');
  if (opts.kind === 'marketing') throw err('OFFICIAL_MARKETING', 'Los mensajes promocionales todavía no salen por WhatsApp oficial');
  const token = wa.decrypt(o.token_enc);

  if (message && await inWindow(o.phone_id, to)) {
    const r = await wa.graph('POST', `/${o.phone_id}/messages`, { token, body: {
      messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body: String(message).slice(0, 4096) },
    } });
    return { handled: true, via: 'text', id: r.messages?.[0]?.id || null };
  }
  const t = opts.template;
  if (!t || !tpl.TEMPLATES[t.name]) throw err('OFFICIAL_OUTSIDE_WINDOW', 'El cliente no escribió en las últimas 24 h y este aviso no tiene plantilla');
  if (!(await approved(o.waba_id, t.name))) throw err('OFFICIAL_TEMPLATE_PENDING', `La plantilla ${t.name} todavía no está aprobada por Meta`);
  const params = (t.params || []).map(v => ({ type: 'text', text: String(v == null || v === '' ? '-' : v).replace(/\s*\n+\s*/g, ' ').slice(0, 1000) }));
  const r = await wa.graph('POST', `/${o.phone_id}/messages`, { token, body: {
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template',
    template: { name: t.name, language: { code: tpl.LANG }, components: params.length ? [{ type: 'body', parameters: params }] : [] },
  } });
  return { handled: true, via: 'template', template: t.name, id: r.messages?.[0]?.id || null };
}

async function isConnected(shopId) { return !!(await officialFor(shopId)); }

// ── Respuestas automáticas: lo mismo que hace la vinculación por QR, por la vía oficial ──
// Pedidos de baja: las mismas frases inequívocas que usa el QR (whatsapp-core.js)
const normalizeText = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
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

// Texto de un mensaje entrante (texto, botones, listas, caption de una foto)
function inboundText(m) {
  if (m.type === 'text') return m.text?.body || '';
  if (m.type === 'button') return m.button?.text || '';
  if (m.type === 'interactive') return m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
  if (m.type === 'image' || m.type === 'document' || m.type === 'video') return m[m.type]?.caption || '';
  return '';
}

const _seen = new Set();   // mensajes ya atendidos (Meta a veces reenvía el mismo aviso)
async function replyText(o, to, text) {
  const token = wa.decrypt(o.token_enc);
  return wa.graph('POST', `/${o.phone_id}/messages`, { token, body: {
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body: String(text).slice(0, 4096) },
  } });
}

async function handleInbound(phoneId, m) {
  if (!m?.id || _seen.has(m.id)) return;
  _seen.add(m.id); if (_seen.size > 2000) _seen.clear();
  // Mensajes viejos (Meta reintenta avisos atrasados): no se responden
  if (m.timestamp && Date.now() - parseInt(m.timestamp) * 1000 > 10 * 60 * 1000) return;
  const r = await pool.query(`SELECT id, wa_official_phone_id AS phone_id, wa_official_token_enc AS token_enc FROM shops WHERE wa_official_phone_id=$1 AND wa_official_token_enc IS NOT NULL LIMIT 1`, [phoneId]);
  const o = r.rows[0]; if (!o) return;
  const shopId = o.id;
  const phone = normalizePhoneAR(m.from) || m.from;
  const text = inboundText(m).trim();
  console.log(`[whatsapp-oficial] mensaje de ${phone} a la barbería ${shopId}: tipo=${m.type}${text ? ` "${text.slice(0, 60)}"` : ''}`);
  if (!text) return;   // fotos/comprobantes sin texto, audios, stickers: por ahora no se responden

  // Leído + "escribiendo…" solo cuando se va a responder (como el QR): si el bot no contesta,
  // el mensaje queda sin leer para que el barbero lo vea y responda él.
  const markRead = async () => {
    try { await wa.graph('POST', `/${o.phone_id}/messages`, { token: wa.decrypt(o.token_enc), body: { messaging_product: 'whatsapp', status: 'read', message_id: m.id, typing_indicator: { type: 'text' } } }); }
    catch (e) { console.warn('[whatsapp-oficial] leído:', e.message); }
  };

  // Pedido de baja: se registra y se confirma una sola vez. No pasa por la IA.
  if (isOptOutIntent(text)) {
    try { await require('./whatsapp').addOptOut(shopId, phone); } catch (e) { console.warn('[whatsapp-oficial] baja:', e.message); }
    await markRead();
    await replyText(o, phone, 'Listo, no te vamos a enviar más mensajes por este medio. Si necesitás algo, escribinos cuando quieras. 🙌');
    return;
  }

  const { getAIResponse } = require('./ai');
  const reply = await getAIResponse(shopId, phone, text);
  if (!reply) { console.log('[whatsapp-oficial] el bot no respondió (fuera de tema o sin contexto)'); return; }
  await markRead();
  await new Promise(r => setTimeout(r, Math.min(4000, 800 + String(reply).length * 15)));   // "escribiendo…" un instante, como una persona
  await replyText(o, phone, reply);
  console.log(`[whatsapp-oficial] respuesta enviada a ${phone}`);
}

// Lo que llega por el webhook: mensajes de clientes (abren la ventana de 24 h) y estado de las plantillas
async function handleWebhookChange(entryId, change) {
  const v = change.value || {};
  if (change.field === 'messages' && Array.isArray(v.messages)) {
    const phoneId = v.metadata?.phone_number_id;
    for (const m of v.messages) {
      if (!phoneId || !m.from) continue;
      const name = (v.contacts || []).find(c => c.wa_id === m.from)?.profile?.name || null;
      const at = m.timestamp ? new Date(parseInt(m.timestamp) * 1000) : new Date();
      await pool.query(
        `INSERT INTO wa_official_contacts (phone_number_id, wa_id, name, last_inbound_at) VALUES ($1,$2,$3,$4)
         ON CONFLICT (phone_number_id, wa_id) DO UPDATE SET last_inbound_at=GREATEST(wa_official_contacts.last_inbound_at, EXCLUDED.last_inbound_at), name=COALESCE(EXCLUDED.name, wa_official_contacts.name)`,
        [phoneId, normalizePhoneAR(m.from) || m.from, name, at]);
      try { await handleInbound(phoneId, m); }
      catch (e) { console.error('[whatsapp-oficial] respuesta automática:', e.message); }
    }
  }
  if (change.field === 'message_template_status_update' && v.message_template_name) {
    if ((v.message_template_language || tpl.LANG) === tpl.LANG)
      await tpl.saveStatus(entryId, v.message_template_name, v.event, v.reason && v.reason !== 'NONE' ? v.reason : null);
  }
}

module.exports = { route, isConnected, handleWebhookChange, handleInbound, isOptOutIntent };
