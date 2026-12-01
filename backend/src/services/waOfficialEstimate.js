// Cuánto le costaría a una barbería mandar sus avisos por WhatsApp oficial (Meta cobra por mensaje).
// Se calcula con lo que la barbería realmente mandó por la vinculación con QR (contadores diarios);
// si no tiene historial por QR, con la actividad de su agenda y su fila del último mes.
const pool = require('../db/pool');

// Tarifas de Meta para Argentina, en dólares por mensaje entregado (tabla vigente desde el 1/10/2026).
// Desde esa fecha Meta cobra cada plantilla aunque el cliente haya escrito en las últimas 24 h, y las
// respuestas libres (las del bot) son gratis hasta 1.000 por mes por número.
const PRICES = {
  utility: Number(process.env.WA_PRICE_UTILITY_USD) || 0.026,     // recordatorios, confirmaciones, avisos
  marketing: Number(process.env.WA_PRICE_MARKETING_USD) || 0.0618, // promociones
  service: Number(process.env.WA_PRICE_SERVICE_USD) || 0.026,      // respuestas libres pasadas las 1.000 gratis
  freeService: 1000,
};
const DAYS = 30;

async function fromWhatsApp(shopId) {
  try {
    const r = await pool.query(
      `SELECT bucket, SUM(n)::int AS n, (CURRENT_DATE - MIN(day))::int AS span
         FROM wpp_daily_counters
        WHERE shop_id=$1 AND day < CURRENT_DATE AND day >= CURRENT_DATE - $2::int
        GROUP BY bucket`, [shopId, DAYS]);
    const b = {}; let span = 0;
    r.rows.forEach(x => { b[x.bucket] = x.n; span = Math.max(span, x.span); });
    if (!b.total || span < 3) return null;   // muy poco historial para proyectar
    const k = DAYS / span;
    const promos = (b.marketing || 0) + (b.cold || 0);
    return {
      source: 'whatsapp', days: span,
      utility: Math.round(Math.max(0, (b.proactive || 0) - promos) * k),
      marketing: Math.round(promos * k),
      service: Math.round(Math.max(0, b.total - (b.proactive || 0)) * k),
    };
  } catch (_) { return null; }   // la tabla se crea al primer envío por QR
}

async function fromAgenda(shopId, prefs) {
  const on = (k) => prefs[k] !== false;
  const a = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE a.status <> 'cancelled')::int AS turnos,
            COUNT(*) FILTER (WHERE a.status = 'completed')::int AS cobrados
       FROM appointments a JOIN clients c ON c.id = a.client_id
      WHERE a.shop_id=$1 AND a.date >= CURRENT_DATE - $2::int AND a.date < CURRENT_DATE
        AND COALESCE(c.phone, '') <> ''`, [shopId, DAYS]);
  const q = await pool.query(
    `SELECT COUNT(*)::int AS n FROM queue_entries
      WHERE shop_id=$1 AND called_at >= NOW() - ($2::int || ' days')::interval AND COALESCE(client_phone, '') <> ''`,
    [shopId, DAYS]).catch(() => ({ rows: [{ n: 0 }] }));
  const t = a.rows[0] || {};
  const lines = {
    reminders: on('reminders') ? t.turnos || 0 : 0,
    thanks: on('thanks') ? t.cobrados || 0 : 0,
    queue_call: on('queue_call') ? q.rows[0].n || 0 : 0,
  };
  return { source: 'agenda', days: DAYS, lines, utility: lines.reminders + lines.thanks + lines.queue_call, marketing: 0, service: 0 };
}

const usd = (n) => Math.round(n * 100) / 100;

async function estimate(shopId, { wppShopId = shopId, prefs = {} } = {}) {
  const base = (await fromWhatsApp(wppShopId)) || (await fromAgenda(shopId, prefs));
  const serviceCharged = Math.max(0, base.service - PRICES.freeService);
  const cost = {
    utility: usd(base.utility * PRICES.utility),
    service: usd(serviceCharged * PRICES.service),
    marketing: usd(base.marketing * PRICES.marketing),
  };
  return {
    ...base,
    shared: wppShopId !== shopId,   // usa el WhatsApp del enterprise: los números son de todas las sucursales
    prices: PRICES,
    cost,
    monthly: usd(cost.utility + cost.service),                 // sin promociones (todavía no salen por la vía oficial)
    monthlyWithPromos: usd(cost.utility + cost.service + cost.marketing),
  };
}

module.exports = { estimate, PRICES };
