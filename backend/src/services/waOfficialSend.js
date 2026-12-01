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
    }
  }
  if (change.field === 'message_template_status_update' && v.message_template_name) {
    if ((v.message_template_language || tpl.LANG) === tpl.LANG)
      await tpl.saveStatus(entryId, v.message_template_name, v.event, v.reason && v.reason !== 'NONE' ? v.reason : null);
  }
}

module.exports = { route, isConnected, handleWebhookChange };
