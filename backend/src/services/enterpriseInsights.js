// KPIs del panel enterprise: totales de la red, por sucursal, por profesional y el perfil
// de cada profesional. La plata (facturado, ganancia) sale de dailySeries, la misma cuenta
// que la caja de cada sucursal; los conteos (cortes, clientes, ausentismo) salen de turnos.
const pool = require('../db/pool');
const { dailySeries } = require('./cashMath');

const DAY = 864e5;
const iso = (dt) => dt.toISOString().slice(0, 10);
const at = (s) => new Date(s + 'T12:00:00Z');
const addDays = (s, n) => iso(new Date(at(s).getTime() + n * DAY));
const lastOfMonth = (y, m) => iso(new Date(Date.UTC(y, m + 1, 0, 12))); // m: 0-11
const n = (v) => parseFloat(v || 0) || 0;
const i = (v) => parseInt(v || 0, 10) || 0;

const PERIODS = ['today', '7d', 'month', 'last_month', '30d', '90d'];

// Rango del período y el período anterior de igual largo (para las variaciones)
function periodRange(period, today) {
  const p = PERIODS.includes(period) ? period : 'month';
  const [y, m, d] = today.split('-').map(Number);
  let from, to, pfrom, pto;
  if (p === 'today') {
    from = to = today; pfrom = pto = addDays(today, -7);          // mismo día de la semana pasada
  } else if (p === '7d' || p === '30d' || p === '90d') {
    const len = p === '7d' ? 7 : p === '30d' ? 30 : 90;
    to = today; from = addDays(today, -(len - 1));
    pto = addDays(from, -1); pfrom = addDays(pto, -(len - 1));
  } else if (p === 'last_month') {
    const py = m === 1 ? y - 1 : y, pm = m === 1 ? 11 : m - 2;       // mes pasado (0-11)
    from = iso(new Date(Date.UTC(py, pm, 1, 12))); to = lastOfMonth(py, pm);
    const ppy = pm === 0 ? py - 1 : py, ppm = pm === 0 ? 11 : pm - 1;
    pfrom = iso(new Date(Date.UTC(ppy, ppm, 1, 12))); pto = lastOfMonth(ppy, ppm);
  } else {                                                          // mes en curso vs. mismos días del mes pasado
    from = today.slice(0, 8) + '01'; to = today;
    const py = m === 1 ? y - 1 : y, pm = m === 1 ? 11 : m - 2;
    pfrom = iso(new Date(Date.UTC(py, pm, 1, 12)));
    const plast = lastOfMonth(py, pm);
    const same = iso(new Date(Date.UTC(py, pm, d, 12)));
    pto = same > plast ? plast : same;
  }
  return { period: p, from, to, prev_from: pfrom, prev_to: pto, days: Math.round((at(to) - at(from)) / DAY) + 1 };
}

function sumSeries(rows) {
  const s = { facturado: 0, ingresos: 0, gastos: 0, net: 0, commissions: 0, op_expenses: 0, tips: 0, cuts: 0, price_all: 0 };
  for (const r of rows) for (const k of Object.keys(s)) s[k] += r[k] || 0;
  return s;
}

// Clave de cada profesional: "b<id>" = profesional del equipo; "s<id>" = la cuenta de la sucursal
// (turnos sin profesional asignado, los atiende el dueño o encargado de ese local).
const proKey = (shopId, barberId) => (barberId ? 'b' + barberId : 's' + shopId);

async function buildInsights(shops, period, today) {
  const ids = shops.map((s) => s.id);
  const r = periodRange(period, today);
  if (!ids.length) return { range: r, totals: null, prev: null, branches: [], pros: [], series: [], heatmap: [], services: [], payments: [] };
  const lo = r.prev_from < r.from ? r.prev_from : r.from;

  const [curSeries, prevSeries, countsQ, firstsQ, proQ, loyalQ, barbersQ, heatQ, svcQ, payQ, riskQ] = await Promise.all([
    Promise.all(ids.map((id) => dailySeries(id, r.from, r.to))),
    Promise.all(ids.map((id) => dailySeries(id, r.prev_from, r.prev_to))),
    pool.query(
      `SELECT shop_id,
         COUNT(*) FILTER (WHERE status='completed' AND date BETWEEN $2 AND $3)                  AS cuts,
         COUNT(*) FILTER (WHERE status='noshow'    AND date BETWEEN $2 AND $3)                  AS noshow,
         COUNT(*) FILTER (WHERE status='cancelled' AND date BETWEEN $2 AND $3)                  AS cancelled,
         COUNT(DISTINCT client_id) FILTER (WHERE status='completed' AND date BETWEEN $2 AND $3) AS clients,
         COUNT(*) FILTER (WHERE status='completed' AND date BETWEEN $4 AND $5)                  AS cuts_p,
         COUNT(*) FILTER (WHERE status='noshow'    AND date BETWEEN $4 AND $5)                  AS noshow_p,
         COUNT(DISTINCT client_id) FILTER (WHERE status='completed' AND date BETWEEN $4 AND $5) AS clients_p
       FROM appointments WHERE shop_id = ANY($1) AND date BETWEEN $6 AND $3
       GROUP BY shop_id`,
      [ids, r.from, r.to, r.prev_from, r.prev_to, lo]),
    // Primera visita de cada cliente en cada local (para "nuevos" y quién lo captó)
    pool.query(
      `WITH f AS (
         SELECT DISTINCT ON (shop_id, client_id) shop_id, client_id, date, barber_id
           FROM appointments
          WHERE shop_id = ANY($1) AND status='completed' AND client_id IS NOT NULL
          ORDER BY shop_id, client_id, date, time_start)
       SELECT shop_id, barber_id,
              COUNT(*) FILTER (WHERE date BETWEEN $2 AND $3) AS new_c,
              COUNT(*) FILTER (WHERE date BETWEEN $4 AND $5) AS new_p
         FROM f GROUP BY shop_id, barber_id`,
      [ids, r.from, r.to, r.prev_from, r.prev_to]),
    pool.query(
      `SELECT shop_id, barber_id,
         COUNT(*) FILTER (WHERE status='completed' AND date BETWEEN $2 AND $3)                          AS cuts,
         COALESCE(SUM(price) FILTER (WHERE status='completed' AND date BETWEEN $2 AND $3),0)            AS revenue,
         COALESCE(SUM(tip) FILTER (WHERE status='completed' AND date BETWEEN $2 AND $3),0)              AS tips,
         COALESCE(SUM(price*COALESCE(commission_pct,0)/100.0)
                  FILTER (WHERE status='completed' AND date BETWEEN $2 AND $3),0)                       AS commission,
         COUNT(DISTINCT client_id) FILTER (WHERE status='completed' AND date BETWEEN $2 AND $3)         AS clients,
         COUNT(*) FILTER (WHERE status='noshow' AND date BETWEEN $2 AND $3)                             AS noshow,
         COUNT(DISTINCT date) FILTER (WHERE status='completed' AND date BETWEEN $2 AND $3)              AS days_worked,
         COUNT(*) FILTER (WHERE status='completed' AND date BETWEEN $4 AND $5)                          AS cuts_p,
         COALESCE(SUM(price) FILTER (WHERE status='completed' AND date BETWEEN $4 AND $5),0)            AS revenue_p
       FROM appointments WHERE shop_id = ANY($1) AND date BETWEEN $6 AND $3
       GROUP BY shop_id, barber_id`,
      [ids, r.from, r.to, r.prev_from, r.prev_to, lo]),
    // Fidelización: clientes del período que ya se habían atendido antes con el mismo profesional
    pool.query(
      `SELECT a.shop_id, a.barber_id, COUNT(DISTINCT a.client_id) AS loyal
         FROM appointments a
        WHERE a.shop_id = ANY($1) AND a.status='completed' AND a.date BETWEEN $2 AND $3 AND a.client_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM appointments b
                       WHERE b.shop_id=a.shop_id AND b.client_id=a.client_id AND b.status='completed'
                         AND b.date < $2 AND b.barber_id IS NOT DISTINCT FROM a.barber_id)
        GROUP BY a.shop_id, a.barber_id`,
      [ids, r.from, r.to]),
    pool.query(
      `SELECT id, name, barber_color, profile_photo_url, parent_shop_id, barber_commission_pct
         FROM shops WHERE is_barber = TRUE AND parent_shop_id = ANY($1) ORDER BY name`,
      [ids]),
    pool.query(
      `SELECT EXTRACT(DOW FROM date)::int AS dow, EXTRACT(HOUR FROM time_start)::int AS h, COUNT(*) AS c
         FROM appointments
        WHERE shop_id = ANY($1) AND status='completed' AND date BETWEEN $2 AND $3 AND time_start IS NOT NULL
        GROUP BY 1, 2`,
      [ids, r.from, r.to]),
    pool.query(
      `SELECT COALESCE(NULLIF(TRIM(service_name),''),'Sin servicio') AS name, COUNT(*) AS c, COALESCE(SUM(price),0) AS revenue
         FROM appointments
        WHERE shop_id = ANY($1) AND status='completed' AND date BETWEEN $2 AND $3
        GROUP BY 1 ORDER BY 2 DESC LIMIT 8`,
      [ids, r.from, r.to]),
    pool.query(
      `SELECT COALESCE(payment_method,'none') AS m, COUNT(*) AS c, COALESCE(SUM(price),0) AS amount
         FROM appointments
        WHERE shop_id = ANY($1) AND status='completed' AND date BETWEEN $2 AND $3
        GROUP BY 1 ORDER BY 3 DESC`,
      [ids, r.from, r.to]),
    // Clientes para recuperar: su última visita pasó el plazo de "inactivo" del local (hasta 120 días)
    pool.query(
      `WITH last AS (
         SELECT a.shop_id, a.client_id, MAX(a.date) AS last_date
           FROM appointments a
          WHERE a.shop_id = ANY($1) AND a.status='completed' AND a.client_id IS NOT NULL
          GROUP BY 1, 2)
       SELECT l.shop_id, COUNT(*) AS at_risk
         FROM last l JOIN shops s ON s.id = l.shop_id
        WHERE l.last_date <  $2::date - (COALESCE(NULLIF(s.churn_days,0),30) || ' days')::interval
          AND l.last_date >= $2::date - INTERVAL '120 days'
        GROUP BY 1`,
      [ids, today]),
  ]);

  const counts = Object.fromEntries(countsQ.rows.map((x) => [x.shop_id, x]));
  const newBy = {}; const newByPro = {};
  for (const x of firstsQ.rows) {
    newBy[x.shop_id] = newBy[x.shop_id] || { c: 0, p: 0 };
    newBy[x.shop_id].c += i(x.new_c); newBy[x.shop_id].p += i(x.new_p);
    newByPro[proKey(x.shop_id, x.barber_id)] = (newByPro[proKey(x.shop_id, x.barber_id)] || 0) + i(x.new_c);
  }
  const risk = Object.fromEntries(riskQ.rows.map((x) => [x.shop_id, i(x.at_risk)]));

  // ── Por sucursal ──
  const branches = shops.map((s, idx) => {
    const cur = sumSeries(curSeries[idx]), prev = sumSeries(prevSeries[idx]);
    const c = counts[s.id] || {};
    const cuts = i(c.cuts), noshow = i(c.noshow), clients = i(c.clients);
    const nw = newBy[s.id] || { c: 0, p: 0 };
    return {
      id: s.id, name: s.name, branch_label: s.branch_label, city: s.city, is_main: !!s.is_main,
      subscription_status: s.subscription_status, wpp_connected: s.wpp_connected,
      facturado: cur.facturado, ingresos: cur.ingresos, gastos: cur.gastos, net: cur.net,
      commissions: cur.commissions, tips: cur.tips, cuts,
      avg_ticket: cuts ? cur.price_all / cuts : 0,
      clients, new_clients: nw.c, returning: Math.max(0, clients - nw.c),
      noshow, cancelled: i(c.cancelled), noshow_rate: cuts + noshow ? noshow / (cuts + noshow) : 0,
      at_risk: risk[s.id] || 0,
      prev: {
        facturado: prev.facturado, net: prev.net, cuts: i(c.cuts_p),
        avg_ticket: i(c.cuts_p) ? prev.price_all / i(c.cuts_p) : 0,
        clients: i(c.clients_p), new_clients: nw.p,
        noshow_rate: i(c.cuts_p) + i(c.noshow_p) ? i(c.noshow_p) / (i(c.cuts_p) + i(c.noshow_p)) : 0,
      },
    };
  });

  // ── Totales de la red ──
  const tot = (k, src = branches) => src.reduce((a, b) => a + (b[k] || 0), 0);
  const totPrev = (k) => branches.reduce((a, b) => a + (b.prev[k] || 0), 0);
  const allPrice = curSeries.flat().reduce((a, d) => a + d.price_all, 0);
  const allPricePrev = prevSeries.flat().reduce((a, d) => a + d.price_all, 0);
  const cutsT = tot('cuts'), noshowT = tot('noshow'), clientsT = tot('clients'), newT = tot('new_clients');
  const prevNoshow = countsQ.rows.reduce((a, x) => a + i(x.noshow_p), 0);
  const totals = {
    facturado: tot('facturado'), ingresos: tot('ingresos'), gastos: tot('gastos'), net: tot('net'),
    commissions: tot('commissions'), tips: tot('tips'), cuts: cutsT,
    avg_ticket: cutsT ? allPrice / cutsT : 0,
    clients: clientsT, new_clients: newT, returning: Math.max(0, clientsT - newT),
    return_rate: clientsT ? (clientsT - newT) / clientsT : 0,
    noshow: noshowT, noshow_rate: cutsT + noshowT ? noshowT / (cutsT + noshowT) : 0,
    cancelled: tot('cancelled'), at_risk: tot('at_risk'),
    margin: tot('ingresos') ? tot('net') / tot('ingresos') : 0,
    cuts_per_day: r.days ? cutsT / r.days : 0,
  };
  const pc = totPrev('cuts'), pcl = totPrev('clients'), pnw = totPrev('new_clients');
  const prev = {
    facturado: totPrev('facturado'), net: totPrev('net'), cuts: pc,
    avg_ticket: pc ? allPricePrev / pc : 0,
    clients: pcl, new_clients: pnw, return_rate: pcl ? (pcl - pnw) / pcl : 0,
    noshow_rate: pc + prevNoshow ? prevNoshow / (pc + prevNoshow) : 0,
  };

  // ── Serie diaria de la red ──
  const byDate = {};
  for (const list of curSeries) for (const d of list) {
    const x = (byDate[d.date] = byDate[d.date] || { date: d.date, facturado: 0, cuts: 0, net: 0 });
    x.facturado += d.facturado; x.cuts += d.cuts; x.net += d.net;
  }
  const series = Object.values(byDate).sort((a, b) => (a.date < b.date ? -1 : 1));

  // ── Por profesional ──
  const shopName = Object.fromEntries(shops.map((s) => [s.id, s.branch_label || s.name]));
  const loyal = {};
  for (const x of loyalQ.rows) loyal[proKey(x.shop_id, x.barber_id)] = i(x.loyal);
  const pros = {};
  const blank = () => ({ cuts: 0, revenue: 0, tips: 0, commission: 0, clients: 0, noshow: 0, days_worked: 0, cuts_p: 0, revenue_p: 0 });
  for (const b of barbersQ.rows) {
    pros['b' + b.id] = { key: 'b' + b.id, kind: 'barber', id: b.id, name: b.name, color: b.barber_color, photo: b.profile_photo_url,
      shop_id: b.parent_shop_id, branch: shopName[b.parent_shop_id] || '', commission_pct: n(b.barber_commission_pct), ...blank() };
  }
  for (const x of proQ.rows) {
    const k = proKey(x.shop_id, x.barber_id);
    if (!pros[k]) {
      if (x.barber_id) continue;                                     // profesional de otra red o borrado
      pros[k] = { key: k, kind: 'shop', id: x.shop_id, name: shopName[x.shop_id] + ' (cuenta del local)', color: null, photo: null,
        shop_id: x.shop_id, branch: shopName[x.shop_id] || '', commission_pct: 0, ...blank() };
    }
    const p = pros[k];
    p.cuts += i(x.cuts); p.revenue += n(x.revenue); p.tips += n(x.tips); p.commission += n(x.commission);
    p.clients += i(x.clients); p.noshow += i(x.noshow); p.days_worked += i(x.days_worked);
    p.cuts_p += i(x.cuts_p); p.revenue_p += n(x.revenue_p);
  }
  const proList = Object.values(pros)
    .filter((p) => p.kind === 'barber' || p.cuts || p.cuts_p || p.noshow)
    .map((p) => ({
      ...p,
      avg_ticket: p.cuts ? p.revenue / p.cuts : 0,
      new_clients: newByPro[p.key] || 0,
      loyal: loyal[p.key] || 0,
      loyal_rate: p.clients ? (loyal[p.key] || 0) / p.clients : 0,
      noshow_rate: p.cuts + p.noshow ? p.noshow / (p.cuts + p.noshow) : 0,
      cuts_per_day: p.days_worked ? p.cuts / p.days_worked : 0,
      share: totals.cuts ? p.cuts / totals.cuts : 0,
    }))
    .sort((a, b) => b.revenue - a.revenue || b.cuts - a.cuts);

  return {
    range: r, totals, prev, branches, pros: proList, series,
    heatmap: heatQ.rows.map((x) => ({ dow: x.dow, h: x.h, c: i(x.c) })),
    services: svcQ.rows.map((x) => ({ name: x.name, c: i(x.c), revenue: n(x.revenue) })),
    payments: payQ.rows.map((x) => ({ m: x.m, c: i(x.c), amount: n(x.amount) })),
  };
}

// Perfil de un profesional (o de la cuenta de una sucursal) dentro de la red del dueño
async function buildProProfile(shops, key, period, today) {
  const ids = shops.map((s) => s.id);
  const m = /^([bs])(\d+)$/.exec(String(key || ''));
  if (!m) return null;
  const kind = m[1] === 'b' ? 'barber' : 'shop';
  const id = parseInt(m[2], 10);
  let meta;
  if (kind === 'barber') {
    const q = await pool.query(
      `SELECT id, name, barber_color, profile_photo_url, parent_shop_id, barber_commission_pct, created_at
         FROM shops WHERE id=$1 AND is_barber=TRUE AND parent_shop_id = ANY($2)`, [id, ids]);
    if (!q.rows.length) return null;
    meta = q.rows[0];
  } else {
    if (!ids.includes(id)) return null;
    const s = shops.find((x) => x.id === id);
    meta = { id, name: (s.branch_label || s.name) + ' (cuenta del local)', parent_shop_id: id, barber_color: null, profile_photo_url: null, barber_commission_pct: 0 };
  }
  const shop = shops.find((s) => s.id === meta.parent_shop_id) || {};
  const r = periodRange(period, today);
  const lo = r.prev_from < r.from ? r.prev_from : r.from;
  // Turnos de este profesional: por profesional asignado, o sin profesional en ese local
  const cond = kind === 'barber' ? 'a.shop_id = ANY($1) AND a.barber_id = $2' : 'a.shop_id = $2 AND a.barber_id IS NULL AND $1::int[] IS NOT NULL';
  const P = [ids, id];
  const sixAgo = (() => { const [y, mo] = today.split('-').map(Number); return iso(new Date(Date.UTC(y, mo - 6, 1, 12))); })();

  const [tilesQ, newQ, loyalQ, seriesQ, monthsQ, svcQ, dowQ, hourQ, clientsQ, netQ] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE a.status='completed' AND a.date BETWEEN $3 AND $4)                       AS cuts,
         COALESCE(SUM(a.price) FILTER (WHERE a.status='completed' AND a.date BETWEEN $3 AND $4),0)       AS revenue,
         COALESCE(SUM(a.tip) FILTER (WHERE a.status='completed' AND a.date BETWEEN $3 AND $4),0)         AS tips,
         COALESCE(SUM(a.price*COALESCE(a.commission_pct,0)/100.0)
                  FILTER (WHERE a.status='completed' AND a.date BETWEEN $3 AND $4),0)                    AS commission,
         COUNT(DISTINCT a.client_id) FILTER (WHERE a.status='completed' AND a.date BETWEEN $3 AND $4)    AS clients,
         COUNT(*) FILTER (WHERE a.status='noshow' AND a.date BETWEEN $3 AND $4)                          AS noshow,
         COUNT(*) FILTER (WHERE a.status='cancelled' AND a.date BETWEEN $3 AND $4)                       AS cancelled,
         COUNT(DISTINCT a.date) FILTER (WHERE a.status='completed' AND a.date BETWEEN $3 AND $4)         AS days_worked,
         COUNT(*) FILTER (WHERE a.status='completed' AND a.date BETWEEN $5 AND $6)                       AS cuts_p,
         COALESCE(SUM(a.price) FILTER (WHERE a.status='completed' AND a.date BETWEEN $5 AND $6),0)       AS revenue_p,
         COALESCE(SUM(a.tip) FILTER (WHERE a.status='completed' AND a.date BETWEEN $5 AND $6),0)         AS tips_p,
         COUNT(DISTINCT a.client_id) FILTER (WHERE a.status='completed' AND a.date BETWEEN $5 AND $6)    AS clients_p,
         COUNT(*) FILTER (WHERE a.status='noshow' AND a.date BETWEEN $5 AND $6)                          AS noshow_p,
         MIN(a.date) FILTER (WHERE a.status='completed')::text                                           AS first_cut
       FROM appointments a WHERE ${cond}`,
      [...P, r.from, r.to, r.prev_from, r.prev_to]),
    pool.query(
      `WITH f AS (
         SELECT DISTINCT ON (shop_id, client_id) shop_id, client_id, date, barber_id
           FROM appointments WHERE shop_id = ANY($1) AND status='completed' AND client_id IS NOT NULL
          ORDER BY shop_id, client_id, date, time_start)
       SELECT COUNT(*) FILTER (WHERE a.date BETWEEN $3 AND $4) AS new_c,
              COUNT(*) FILTER (WHERE a.date BETWEEN $5 AND $6) AS new_p
         FROM f a WHERE ${cond}`,
      [...P, r.from, r.to, r.prev_from, r.prev_to]),
    pool.query(
      `SELECT COUNT(DISTINCT a.client_id) AS loyal FROM appointments a
        WHERE ${cond} AND a.status='completed' AND a.date BETWEEN $3 AND $4 AND a.client_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM appointments b WHERE b.shop_id=a.shop_id AND b.client_id=a.client_id
                       AND b.status='completed' AND b.date < $3 AND b.barber_id IS NOT DISTINCT FROM a.barber_id)`,
      [...P, r.from, r.to]),
    pool.query(
      `SELECT d::date::text AS date,
              COUNT(a.id) AS cuts, COALESCE(SUM(a.price),0) AS revenue
         FROM generate_series($3::date, $4::date, INTERVAL '1 day') d
         LEFT JOIN appointments a ON a.date = d::date AND a.status='completed' AND ${cond}
        GROUP BY 1 ORDER BY 1`,
      [...P, r.from, r.to]),
    pool.query(
      `SELECT to_char(date_trunc('month', a.date), 'YYYY-MM') AS month, COUNT(*) AS cuts, COALESCE(SUM(a.price),0) AS revenue
         FROM appointments a WHERE ${cond} AND a.status='completed' AND a.date >= $3 AND a.date <= $4
        GROUP BY 1 ORDER BY 1`,
      [...P, sixAgo, today]),
    pool.query(
      `SELECT COALESCE(NULLIF(TRIM(a.service_name),''),'Sin servicio') AS name, COUNT(*) AS c, COALESCE(SUM(a.price),0) AS revenue
         FROM appointments a WHERE ${cond} AND a.status='completed' AND a.date BETWEEN $3 AND $4
        GROUP BY 1 ORDER BY 2 DESC LIMIT 6`,
      [...P, r.from, r.to]),
    pool.query(
      `SELECT EXTRACT(DOW FROM a.date)::int AS dow, COUNT(*) AS c FROM appointments a
        WHERE ${cond} AND a.status='completed' AND a.date BETWEEN $3 AND $4 GROUP BY 1`,
      [...P, r.from, r.to]),
    pool.query(
      `SELECT EXTRACT(HOUR FROM a.time_start)::int AS h, COUNT(*) AS c FROM appointments a
        WHERE ${cond} AND a.status='completed' AND a.date BETWEEN $3 AND $4 AND a.time_start IS NOT NULL GROUP BY 1`,
      [...P, r.from, r.to]),
    pool.query(
      `SELECT COALESCE(c.name, a.client_name, 'Cliente') AS name, COUNT(*) AS visits,
              COALESCE(SUM(a.price),0) AS spent, MAX(a.date)::text AS last_date
         FROM appointments a LEFT JOIN clients c ON c.id = a.client_id
        WHERE ${cond} AND a.status='completed' AND a.date BETWEEN $3 AND $4
        GROUP BY COALESCE(a.client_id::text, a.client_name), COALESCE(c.name, a.client_name, 'Cliente')
        ORDER BY 3 DESC, 2 DESC LIMIT 6`,
      [...P, r.from, r.to]),
    // Promedios de la red en el mismo período, para comparar
    pool.query(
      `SELECT COUNT(*) AS cuts, COALESCE(SUM(price),0) AS revenue,
              COUNT(DISTINCT COALESCE('b'||barber_id::text, 's'||shop_id::text)) AS pros
         FROM appointments WHERE shop_id = ANY($1) AND status='completed' AND date BETWEEN $2 AND $3`,
      [ids, r.from, r.to]),
  ]);

  const t = tilesQ.rows[0] || {};
  const cuts = i(t.cuts), noshow = i(t.noshow), clients = i(t.clients);
  const cutsP = i(t.cuts_p), noshowP = i(t.noshow_p);
  const lq = i(loyalQ.rows[0]?.loyal);
  const net = netQ.rows[0] || {};
  const netCuts = i(net.cuts), netPros = Math.max(1, i(net.pros));
  return {
    range: r,
    pro: {
      key: (kind === 'barber' ? 'b' : 's') + id, kind, id, name: meta.name, color: meta.barber_color,
      photo: meta.profile_photo_url, branch: shop.branch_label || shop.name || '', shop_id: meta.parent_shop_id,
      commission_pct: n(meta.barber_commission_pct), first_cut: t.first_cut || null,
    },
    cur: {
      cuts, revenue: n(t.revenue), tips: n(t.tips), commission: n(t.commission), clients,
      new_clients: i(newQ.rows[0]?.new_c), loyal: lq, loyal_rate: clients ? lq / clients : 0,
      noshow, cancelled: i(t.cancelled), noshow_rate: cuts + noshow ? noshow / (cuts + noshow) : 0,
      days_worked: i(t.days_worked), cuts_per_day: i(t.days_worked) ? cuts / i(t.days_worked) : 0,
      avg_ticket: cuts ? n(t.revenue) / cuts : 0,
    },
    prev: {
      cuts: cutsP, revenue: n(t.revenue_p), tips: n(t.tips_p), clients: i(t.clients_p),
      new_clients: i(newQ.rows[0]?.new_p), avg_ticket: cutsP ? n(t.revenue_p) / cutsP : 0,
      noshow_rate: cutsP + noshowP ? noshowP / (cutsP + noshowP) : 0,
    },
    network: {
      avg_ticket: netCuts ? n(net.revenue) / netCuts : 0,
      cuts_per_pro: netCuts / netPros,
      revenue_per_pro: n(net.revenue) / netPros,
      share: netCuts ? cuts / netCuts : 0,
    },
    series: seriesQ.rows.map((x) => ({ date: x.date, cuts: i(x.cuts), revenue: n(x.revenue) })),
    months: monthsQ.rows.map((x) => ({ month: x.month, cuts: i(x.cuts), revenue: n(x.revenue) })),
    services: svcQ.rows.map((x) => ({ name: x.name, c: i(x.c), revenue: n(x.revenue) })),
    by_dow: dowQ.rows.map((x) => ({ dow: x.dow, c: i(x.c) })),
    by_hour: hourQ.rows.map((x) => ({ h: x.h, c: i(x.c) })),
    top_clients: clientsQ.rows.map((x) => ({ name: x.name, visits: i(x.visits), spent: n(x.spent), last_date: x.last_date })),
  };
}

module.exports = { periodRange, buildInsights, buildProProfile, PERIODS };
