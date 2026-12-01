// Plantillas de WhatsApp oficial que FILO crea en la cuenta de cada barbería al conectarla.
// Meta exige plantillas aprobadas para escribirle a un cliente que no habló en las últimas 24 h.
// Categoría UTILITY (avisos de un turno ya pedido): son las más baratas y no son publicidad.
const pool = require('../db/pool');
const wa = require('./waOfficial');

const LANG = 'es_AR';
const TEMPLATES = {
  filo_recordatorio_turno: {
    text: 'Hola {{1}}, te recordamos tu turno en {{2}} {{3}} a las {{4}}. Si no podés venir, respondé este mensaje para avisarnos.',
    example: ['Martín', 'Barbería El Faro', 'mañana', '10:30'],
  },
  filo_reserva_recibida: {
    text: 'Hola {{1}}, tu turno en {{2}} quedó reservado para el {{3}} a las {{4}}. Te vamos a mandar un recordatorio antes del turno.',
    example: ['Martín', 'Barbería El Faro', 'martes 9 de diciembre', '10:30'],
  },
  filo_reserva_sena: {
    text: 'Hola {{1}}, tu turno en {{2}} del {{3}} a las {{4}} está pendiente de seña. Para confirmarlo, transferí {{5}} al alias {{6}} dentro de los próximos 60 minutos.',
    example: ['Martín', 'Barbería El Faro', 'martes 9 de diciembre', '10:30', '$5.000', 'barberia.elfaro'],
  },
  filo_turno_confirmado: {
    text: 'Hola {{1}}, tu turno en {{2}} quedó confirmado para el {{3}} a las {{4}}. Cualquier cambio, respondé este mensaje.',
    example: ['Martín', 'Barbería El Faro', 'martes 9 de diciembre', '10:30'],
  },
  filo_fila_tu_turno: {
    text: 'Hola {{1}}, ya es tu turno en {{2}}. Acercate al local, te estamos esperando.',
    example: ['Martín', 'Barbería El Faro'],
  },
  filo_gracias_visita: {
    text: 'Gracias por venir a {{1}}, {{2}}. Con esta visita sumaste {{3}} puntos y ya tenés {{4}} en total.',
    example: ['Barbería El Faro', 'Martín', '120', '480'],
  },
};

async function saveStatus(wabaId, name, status, reason) {
  await pool.query(
    `INSERT INTO wa_official_templates (waba_id, name, language, status, reason, updated_at) VALUES ($1,$2,$3,$4,$5,NOW())
     ON CONFLICT (waba_id, name, language) DO UPDATE SET status=EXCLUDED.status, reason=EXCLUDED.reason, updated_at=NOW()`,
    [String(wabaId), name, LANG, String(status || 'PENDING').toUpperCase(), reason || null]);
}

// Crea en la cuenta de la barbería las plantillas que falten y guarda el estado de todas
async function ensureTemplates(wabaId, token) {
  const existing = await wa.graph('GET', `/${wabaId}/message_templates`, { token, query: { fields: 'name,status,language,rejected_reason', limit: 200 } });
  const have = new Map((existing.data || []).filter(t => t.language === LANG).map(t => [t.name, t]));
  const out = [];
  for (const [name, t] of Object.entries(TEMPLATES)) {
    if (have.has(name)) {
      const cur = have.get(name);
      await saveStatus(wabaId, name, cur.status, cur.rejected_reason && cur.rejected_reason !== 'NONE' ? cur.rejected_reason : null);
      out.push({ name, status: cur.status });
      continue;
    }
    try {
      const r = await wa.graph('POST', `/${wabaId}/message_templates`, { token, body: {
        name, language: LANG, category: 'UTILITY',
        components: [{ type: 'BODY', text: t.text, example: { body_text: [t.example] } }],
      } });
      await saveStatus(wabaId, name, r.status || 'PENDING', null);
      out.push({ name, status: r.status || 'PENDING' });
    } catch (e) {
      await saveStatus(wabaId, name, 'ERROR', e.message);
      out.push({ name, status: 'ERROR', error: e.message });
    }
  }
  return out;
}

async function statusFor(wabaId) {
  if (!wabaId) return [];
  const r = await pool.query(`SELECT name, status, reason FROM wa_official_templates WHERE waba_id=$1 AND language=$2`, [String(wabaId), LANG]);
  return Object.keys(TEMPLATES).map(name => {
    const row = r.rows.find(x => x.name === name);
    return { name, status: row ? row.status : 'MISSING', reason: row ? row.reason : null };
  });
}

module.exports = { LANG, TEMPLATES, ensureTemplates, saveStatus, statusFor };
