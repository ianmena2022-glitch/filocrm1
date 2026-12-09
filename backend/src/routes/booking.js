const router    = require('express').Router();
const rateLimit = require('express-rate-limit');
const pool      = require('../db/pool');
const wpp       = require('../services/whatsapp');
const { phoneKey, phoneMatchSql, clientsByPhone, whoIsResponse, readChoice } = require('../services/phoneMatch');
const { shopHasAccess, INACTIVE_MSG } = require('../services/shopAccess');
const crypto    = require('crypto');
const { getShopTz, shopDate, shopTime } = require('../db/shopTz');

const toMin = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
// Ningún cliente puede tener más de estos turnos por venir en un mismo local (evita que alguien llene la agenda)
const MAX_UPCOMING_PER_PHONE = 3;
const ACTIVE_APPT_SQL = `(a.status IN ('pending','confirmed') OR (a.status = 'waiting_sena' AND (a.sena_expires_at IS NULL OR a.sena_expires_at > NOW())))`;

// Link para que el cliente vea o cancele su turno: id + firma (no se puede adivinar el de otro turno)
// Servicios pedidos en la reserva: hasta 3, sin repetir. Acepta service_ids (array o "1,2,3") o el viejo service_id.
const MAX_BOOKING_SERVICES = 3;
function requestedServiceIds(src) {
  let raw = src.service_ids;
  if (typeof raw === 'string') raw = raw.split(',');
  if (!Array.isArray(raw) || !raw.length) raw = src.service_id ? [src.service_id] : [];
  const ids = [];
  for (const v of raw) {
    const id = parseInt(v);
    if (id > 0 && !ids.includes(id)) ids.push(id);
  }
  return ids.slice(0, MAX_BOOKING_SERVICES);
}
// Trae los servicios del local en el orden en que los eligió el cliente (ignora los que no son del local)
async function loadShopServices(db, ids, shopId) {
  if (!ids.length) return [];
  const r = await db.query('SELECT * FROM services WHERE id = ANY($1::int[]) AND shop_id=$2', [ids, shopId]);
  return ids.map(id => r.rows.find(x => x.id === id)).filter(Boolean);
}

function manageToken(apptId) {
  const sig = crypto.createHmac('sha256', `${process.env.JWT_SECRET || 'filo'}:turno`).update(String(apptId)).digest('hex').slice(0, 20);
  return `${apptId}-${sig}`;
}
function parseManageToken(token) {
  const m = /^(\d{1,10})-([0-9a-f]{20})$/.exec(String(token || ''));
  if (!m) return null;
  return crypto.timingSafeEqual(Buffer.from(manageToken(m[1])), Buffer.from(m[0])) ? parseInt(m[1]) : null;
}
const manageUrl = (slug, apptId) => `${process.env.APP_URL || 'https://filocrm.com.ar'}/reservar/${slug}?turno=${manageToken(apptId)}`;
const firstName = n => String(n || '').trim().split(/\s+/)[0] || '';

// Franjas de atención del local para un día (en minutos). null = el local no atiende ese día
// Horario especial de una fecha (reemplaza al semanal ese día). null = esa fecha no tiene horario especial.
function specialDayRanges(specialRaw, date) {
  let sp = specialRaw;
  if (typeof sp === 'string') { try { sp = JSON.parse(sp); } catch { sp = null; } }
  const day = sp && typeof sp === 'object' ? sp[date] : null;
  if (!Array.isArray(day) || !day.length) return null;
  const ranges = day.filter(r => r && r.start && r.end).map(r => ({ from: toMin(r.start), to: toMin(r.end) })).filter(r => r.to > r.from);
  return ranges.length ? ranges : null;
}

function shopDayRanges(scheduleRaw, date, specialRaw) {
  const special = specialDayRanges(specialRaw, date);
  if (special) return special;
  const schedule = scheduleRaw ? (() => { try { return JSON.parse(scheduleRaw); } catch { return null; } })() : null;
  if (!schedule) return [{ from: 9 * 60, to: 20 * 60 }];
  const dayKey = ['domingo','lunes','martes','miercoles','jueves','viernes','sabado'][new Date(date + 'T12:00:00').getDay()];
  const day = schedule[dayKey];
  if (!day || !day.active) return null;
  const ranges = Array.isArray(day.ranges) ? day.ranges : [{ start: day.start || '09:00', end: day.end || '20:00' }];
  return ranges.map(r => ({ from: toMin(r.start || '09:00'), to: toMin(r.end || '20:00') }));
}

// De qué cuenta salen los profesionales de una página de reservas. Los profesionales de una sucursal
// están cargados en la sucursal; solo si la sucursal no tiene ninguno se usan los del dueño
// enterprise. (Antes las sucursales siempre buscaban en el enterprise, que no tiene profesionales:
// la página no mostraba el equipo, no se podía elegir profesional ni se asignaba ninguno.)
async function barberOwnerId(db, shop) {
  if (!(shop.is_branch && shop.parent_enterprise_id)) return shop.id;
  const own = await db.query('SELECT 1 FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE LIMIT 1', [shop.id]);
  return own.rows.length ? shop.id : shop.parent_enterprise_id;
}

// Rate limits para endpoints públicos sin auth (bots scraping / abuso)
const publicGetLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,                 // 60 lecturas/min por IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas solicitudes. Esperá un momento.' },
});

// Helper: verificar si un profesional trabaja en una fecha+hora dada
// barberSchedule: null = sin restricciones (siempre disponible)
// date: 'YYYY-MM-DD', timeStart/timeEnd: 'HH:MM' (el turno tiene que terminar antes de que se vaya)
function isBarberAvailable(barberSchedule, date, timeStart, timeEnd) {
  if (!barberSchedule) return true;
  const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const d = new Date(date + 'T12:00:00');
  const dayKey = DAY_KEYS[d.getDay()];
  const dayCfg = barberSchedule[dayKey];
  if (!dayCfg || !dayCfg.active) return false;
  if (!timeStart || !dayCfg.from || !dayCfg.to) return true;
  if (timeEnd && toMin(timeEnd) > toMin(dayCfg.to)) return false;
  return toMin(timeStart) >= toMin(dayCfg.from) && toMin(timeStart) < toMin(dayCfg.to);
}

const parseJ = (v) => { if (typeof v === 'string') { try { return JSON.parse(v); } catch { return null; } } return v || null; };
// Lo que atiende un profesional en una fecha, teniendo en cuenta los días libres y horarios especiales
// que el dueño le cargó a ese profesional: false = no atiende; [{from,to}] = franjas en minutos; null = sin límite
function barberDayRanges(barber, date, shopRow) {
  const off = parseJ(shopRow && shopRow.barber_closed_days) || {};
  if (Array.isArray(off[date]) && off[date].map(Number).includes(Number(barber.id))) return false;
  const sp = ((parseJ(shopRow && shopRow.barber_special_hours) || {})[date] || {})[String(barber.id)];
  if (Array.isArray(sp) && sp.length) return sp.map(r => ({ from: toMin(r.start), to: toMin(r.end) }));
  const sched = barber.barber_schedule;
  if (!sched) return null;
  const cfg = sched[['sun','mon','tue','wed','thu','fri','sat'][new Date(date + 'T12:00:00').getDay()]];
  if (!cfg || !cfg.active) return false;
  if (!cfg.from || !cfg.to) return null;
  return [{ from: toMin(cfg.from), to: toMin(cfg.to) }];
}
// ¿El profesional puede atender de startMin a endMin? (el turno tiene que entrar entero en una franja)
function barberFreeAt(ranges, startMin, endMin) {
  if (ranges === false) return false;
  if (ranges === null) return true;
  return ranges.some(r => startMin >= r.from && endMin <= r.to);
}
// Franjas de horarios especiales de profesionales para una fecha (abren horarios aunque el local esté cerrado ese día)
function barberSpecialRanges(shopRow, date) {
  const byBarber = (parseJ(shopRow && shopRow.barber_special_hours) || {})[date] || {};
  const out = [];
  for (const ranges of Object.values(byBarber)) for (const r of (ranges || [])) out.push({ from: toMin(r.start), to: toMin(r.end) });
  return out;
}
const hasBarberSpecial = (shopRow, barberId, date) => !!(((parseJ(shopRow && shopRow.barber_special_hours) || {})[date] || {})[String(barberId)]);
// ¿El local cierra ese día por su horario semanal? (sin horario especial propio)
function shopClosedByWeek(shopRow, date) {
  if (!shopRow || !shopRow.schedule || specialDayRanges(shopRow.special_hours, date)) return false;
  const sc = parseJ(shopRow.schedule) || {};
  return !(sc[['domingo','lunes','martes','miercoles','jueves','viernes','sabado'][new Date(date + 'T12:00:00').getDay()]] || {}).active;
}
// ── CATEGORÍAS DE SERVICIOS Y RESERVA COMBINADA ───────────────────────────────
// Un servicio sin categoría es de "General" (nombre, color, horario y profesionales en shops.general_category).
const GENERAL_COLOR = '#FFD100';
async function loadCategories(db, shopId) {
  const [cats, sh] = await Promise.all([
    db.query('SELECT id, name, color, schedule, barber_ids, sort_order FROM service_categories WHERE shop_id=$1 AND active=TRUE ORDER BY sort_order NULLS LAST, id', [shopId]).catch(() => ({ rows: [] })),
    db.query('SELECT general_category FROM shops WHERE id=$1', [shopId]).catch(() => ({ rows: [{}] })),
  ]);
  const g = parseJ(sh.rows[0] && sh.rows[0].general_category) || {};
  const general = { id: null, name: g.name || 'General', color: g.color || GENERAL_COLOR, schedule: g.schedule || null, barber_ids: Array.isArray(g.barber_ids) ? g.barber_ids : [] };
  const byId = {};
  for (const c of cats.rows) byId[c.id] = { id: c.id, name: c.name, color: c.color, schedule: parseJ(c.schedule), barber_ids: c.barber_ids || [] };
  return { general, list: cats.rows.map(c => byId[c.id]), get: (id) => (id && byId[id]) || general };
}
const catAllows = (cat, barberId) => !cat || !cat.barber_ids || !cat.barber_ids.length || cat.barber_ids.map(Number).includes(Number(barberId));
// Franjas de una categoría ese día: su horario semanal o, si no tiene, el del local (un horario especial del local para esa fecha manda)
function catDayRanges(cat, shopRow, date) {
  if (cat && cat.schedule && !specialDayRanges(shopRow.special_hours, date)) return shopDayRanges(JSON.stringify(cat.schedule), date, null);
  return shopDayRanges(shopRow.schedule, date, shopRow.special_hours);
}
// Tramos de la reserva en el orden que eligió el cliente: servicios seguidos de la misma categoría van en un mismo turno
function buildSegments(svcRows, cats) {
  const segs = [];
  for (const sv of svcRows) {
    const cat = cats.get(sv.category_id);
    const last = segs[segs.length - 1];
    if (last && last.cat === cat) last.services.push(sv); else segs.push({ cat, services: [sv] });
  }
  for (const g of segs) g.duration = g.services.reduce((t, x) => t + (parseInt(x.duration_minutes) || 30), 0);
  return segs;
}
// Se usa la lógica por categorías si hay más de un tramo o si la categoría limita horario o profesionales
// (los negocios sin categorías siguen con el cálculo de siempre)
const needsChain = (segs) => segs.length > 1 || segs.some(g => g.cat.id !== null || g.cat.schedule || (g.cat.barber_ids && g.cat.barber_ids.length));
async function chainContext(db, { shopId, barberShopId, date, excludeIds }) {
  const barbers = (await db.query('SELECT id, name, barber_schedule, barber_commission_pct FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE ORDER BY id', [barberShopId])).rows;
  const appts = (await db.query(
    `SELECT barber_id, time_start, time_end FROM appointments
      WHERE shop_id=$1 AND date=$2 AND NOT (id = ANY($3::int[]))
        AND status NOT IN ('cancelled','noshow')
        AND NOT (status = 'waiting_sena' AND sena_expires_at IS NOT NULL AND sena_expires_at < NOW())`,
    [shopId, date, excludeIds || []])).rows;
  const rng = (a) => { const f = toMin(String(a.time_start)); const e = a.time_end ? toMin(String(a.time_end)) : 0; return { from: f, to: e > 0 ? e : f + 30 }; };
  const busy = {}, unassigned = [];
  for (const a of appts) { if (a.barber_id) (busy[a.barber_id] = busy[a.barber_id] || []).push(rng(a)); else unassigned.push(rng(a)); }
  return { barbers, busy, unassigned };
}
// Arma la cadena empezando en startMin: cada tramo arranca cuando termina el anterior, con un profesional de su
// categoría libre y dentro del horario de la categoría. Devuelve [{ barber, from, to, seg }] o null si no entra.
// opts.fixed: id del profesional elegido por el cliente (para los tramos de categorías que atiende)
function planChain(ctx, segments, startMin, shopRow, date, opts = {}) {
  const overlaps = (list, f, t) => (list || []).some(o => f < o.to && t > o.from);
  const closedWeek = shopClosedByWeek(shopRow, date);
  let cur = startMin;
  const picks = [];
  for (const seg of segments) {
    const from = cur, to = cur + seg.duration;
    const catR = catDayRanges(seg.cat, shopRow, date) || [];
    const inCat = catR.some(r => from >= r.from && to <= r.to);
    if (!ctx.barbers.length) {
      // Local sin profesionales cargados: atiende de a un turno por vez
      if (!inCat || overlaps(ctx.unassigned, from, to)) return null;
      picks.push({ barber: null, from, to, seg });
      cur = to; continue;
    }
    const catHasOwnSchedule = !!(seg.cat && seg.cat.schedule);
    let cands = ctx.barbers.filter(b => {
      if (!catAllows(seg.cat, b.id)) return false;
      const special = hasBarberSpecial(shopRow, b.id, date);
      const dr = barberDayRanges(b, date, shopRow);
      if (special) { if (!barberFreeAt(dr, from, to)) return false; }
      else {
        if (!inCat || !barberFreeAt(dr ?? catR, from, to)) return false;
        if (closedWeek && !catHasOwnSchedule) return false;
      }
      if (overlaps(ctx.busy[b.id], from, to)) return false;
      return !picks.some(p => p.barber && p.barber.id === b.id && from < p.to && to > p.from);
    });
    const unassignedHere = ctx.unassigned.filter(o => from < o.to && to > o.from).length;
    if (cands.length <= unassignedHere) return null;
    if (opts.fixed && catAllows(seg.cat, opts.fixed)) {
      cands = cands.filter(b => Number(b.id) === Number(opts.fixed));
      if (!cands.length) return null;
    }
    // Mismo profesional que el tramo anterior si puede; si no, el menos cargado del día
    const prev = picks.length ? picks[picks.length - 1].barber : null;
    let pick = prev && cands.find(b => b.id === prev.id);
    if (!pick) {
      const load = (b) => (ctx.busy[b.id] || []).length + picks.filter(p => p.barber && p.barber.id === b.id).length;
      pick = cands.slice().sort((a, b) => load(a) - load(b))[0];
    }
    picks.push({ barber: pick, from, to, seg });
    cur = to;
  }
  return picks;
}
// Horarios de inicio posibles para la cadena
function chainStarts(segments, shopRow, date, slotInterval) {
  const ranges = (catDayRanges(segments[0].cat, shopRow, date) || []).concat(barberSpecialRanges(shopRow, date));
  const set = new Set();
  for (const r of ranges) for (let t = r.from; t < r.to; t += slotInterval) set.add(t);
  return [...set].sort((a, b) => a - b);
}
const hhmmOf = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// Para la página: los cambios de cada profesional de hoy en adelante → { fecha: false | [{start,end}] }
function barberDateOverrides(barberId, shopRow, today) {
  const out = {};
  const off = parseJ(shopRow && shopRow.barber_closed_days) || {};
  const sp = parseJ(shopRow && shopRow.barber_special_hours) || {};
  for (const [d, byBarber] of Object.entries(sp)) if (d >= today && byBarber && byBarber[String(barberId)]) out[d] = byBarber[String(barberId)];
  for (const [d, ids] of Object.entries(off)) if (d >= today && Array.isArray(ids) && ids.map(Number).includes(Number(barberId))) out[d] = false;
  return out;
}

// GET /api/booking/:slug — info pública del negocio para el formulario
router.get('/:slug', publicGetLimiter, async (req, res) => {
  try {
    const shop = await pool.query(
      `SELECT id, name, city, address, phone, wpp_connected, schedule, home_service, allow_barber_choice, filo_plan, closed_days, special_hours, barber_closed_days, barber_special_hours, is_enterprise_owner, enterprise_shared_wpp, sena_enabled, sena_pct, sena_alias, sena_cbu, is_branch, parent_enterprise_id, profile_photo_url, banner_photo_url, social_links, timezone
       FROM shops WHERE booking_slug = $1
        AND NOT (COALESCE(is_branch, FALSE) AND subscription_status = 'cancelled')`,
      [req.params.slug]
    );
    if (!shop.rows.length) return res.status(404).json({ error: 'Negocio no encontrada' });
    const shopData = shop.rows[0];
    // Cuenta vencida: la página no toma turnos
    if (!(await shopHasAccess(shopData.id))) return res.status(403).json({ error: INACTIVE_MSG, code: 'SHOP_INACTIVE' });

    // Si es enterprise owner con WPP compartido → devolver lista de sucursales para que el cliente elija
    if (shopData.is_enterprise_owner && shopData.enterprise_shared_wpp) {
      const branches = await pool.query(
        `SELECT id, name, branch_label, city, address, booking_slug
         FROM shops WHERE parent_enterprise_id=$1 AND is_branch=TRUE
           AND subscription_status IS DISTINCT FROM 'cancelled'
         ORDER BY name`,
        [shopData.id]
      );
      return res.json({
        is_enterprise: true,
        enterprise: { name: shopData.name },
        branches: branches.rows
      });
    }

    const services = await pool.query(
      `SELECT id, name, price, duration_minutes, category_id
       FROM services WHERE shop_id = $1 AND active = TRUE ORDER BY sort_order NULLS LAST, name`,
      [shopData.id]
    );

    // Si tiene eleccion de profesional activa, incluir lista de profesionales con sus horarios
    // Para sucursales, heredar allow_barber_choice y profesionales del enterprise owner
    const barberShopId = await barberOwnerId(pool, shopData);
    if (!shopData.allow_barber_choice && shopData.is_branch && shopData.parent_enterprise_id) {
      const ownerChoice = await pool.query(
        'SELECT allow_barber_choice FROM shops WHERE id=$1', [shopData.parent_enterprise_id]
      );
      if (ownerChoice.rows[0]?.allow_barber_choice) shopData.allow_barber_choice = true;
    }

    let barbers = [];
    if (shopData.allow_barber_choice) {
      const barbersQ = await pool.query(
        'SELECT id, name, barber_color, barber_schedule, profile_photo_url FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE ORDER BY name',
        [barberShopId]
      );
      const todayB = shopDate(await getShopTz(shopData.id));
      barbers = barbersQ.rows.map(b => ({ ...b, date_overrides: barberDateOverrides(b.id, shopData, todayB) }));
    }
    // Fechas en que algún profesional tiene horario especial (la página las habilita aunque el local cierre ese día)
    shopData.barber_special_dates = Object.keys(parseJ(shopData.barber_special_hours) || {});
    delete shopData.barber_closed_days; delete shopData.barber_special_hours;

    // Si es sucursal sin seña propia, heredar sena_* del enterprise owner
    if (shopData.is_branch && shopData.parent_enterprise_id && !shopData.sena_enabled) {
      const ownerQ = await pool.query(
        'SELECT sena_enabled, sena_pct, sena_alias, sena_cbu FROM shops WHERE id=$1',
        [shopData.parent_enterprise_id]
      );
      if (ownerQ.rows.length && ownerQ.rows[0].sena_enabled) {
        shopData.sena_enabled = ownerQ.rows[0].sena_enabled;
        shopData.sena_pct     = ownerQ.rows[0].sena_pct;
        shopData.sena_alias   = ownerQ.rows[0].sena_alias;
        shopData.sena_cbu     = ownerQ.rows[0].sena_cbu;
      }
    }

    // Bonus de puntos por elegir "cualquier profesional" (solo si el cliente puede elegir profesional)
    try {
      const cfg = await require('../services/anyBarberBonus').getBonusConfig(shopData.id);
      shopData.any_barber_bonus_pct = (cfg.enabled && shopData.allow_barber_choice && barbers && barbers.length > 1) ? cfg.pct : 0;
    } catch (_) { shopData.any_barber_bonus_pct = 0; }
    // Botón "Ver mis puntos": solo si el negocio tiene premios cargados en su tienda
    const pts = await pool.query('SELECT EXISTS (SELECT 1 FROM points_store WHERE shop_id=$1 AND active=TRUE) AS on', [shopData.id]).catch(() => ({ rows: [{}] }));
    shopData.points_enabled = !!pts.rows[0].on;
    // Categorías (separadores y colores en la página; qué profesionales atienden cada una)
    const catsAll = await loadCategories(pool, shopData.id);
    const categories = [catsAll.general, ...catsAll.list].map(c => ({ id: c.id, name: c.name, color: c.color, barber_ids: c.barber_ids || [], schedule: c.schedule || null }));
    res.json({ shop: shopData, services: services.rows, barbers, categories });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/booking/:slug/team — lista pública de profesionales con sus fotos
router.get('/:slug/team', publicGetLimiter, async (req, res) => {
  try {
    const shop = await pool.query(
      `SELECT id, is_branch, parent_enterprise_id
         FROM shops WHERE booking_slug=$1`,
      [req.params.slug]
    );
    if (!shop.rows.length) return res.status(404).json({ error: 'Negocio no encontrada' });
    const shopData = shop.rows[0];
    const barberShopId = await barberOwnerId(pool, shopData);
    const q = await pool.query(
      `SELECT id, name, barber_color, profile_photo_url, work_photos
         FROM shops
        WHERE parent_shop_id=$1 AND is_barber=TRUE
        ORDER BY name`,
      [barberShopId]
    );
    res.json({ barbers: q.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/booking/:slug/member-verify?phone=XXX — verifica membresía activa
router.get('/:slug/member-verify', publicGetLimiter, async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'Teléfono requerido' });

  try {
    const shop = await pool.query('SELECT id FROM shops WHERE booking_slug=$1', [req.params.slug]);
    if (!shop.rows.length) return res.status(404).json({ error: 'Negocio no encontrada' });
    const shopId = shop.rows[0].id;

    const key = phoneKey(phone);
    const client = key ? await pool.query(
      `SELECT id, name, phone FROM clients WHERE shop_id=$1 AND ${phoneMatchSql('phone', '$2')}
        ORDER BY total_visits DESC NULLS LAST, id LIMIT 1`,
      [shopId, key]
    ) : { rows: [] };
    if (!client.rows.length) return res.status(404).json({ error: 'No se encontró un cliente con ese número' });
    const clientData = client.rows[0];

    const memQ = await pool.query(
      `SELECT id, plan, credits_total, credits_used, active, renews_at
       FROM memberships WHERE shop_id=$1 AND client_id=$2 AND active=TRUE
       ORDER BY created_at DESC LIMIT 1`,
      [shopId, clientData.id]
    );
    if (!memQ.rows.length) {
      return res.status(404).json({ error: 'No tenés una membresía activa en este negocio' });
    }
    const mem = memQ.rows[0];

    if (mem.plan === 'basic' && mem.credits_used >= mem.credits_total) {
      return res.status(400).json({ error: `Ya usaste todos tus créditos de este mes (${mem.credits_used}/${mem.credits_total})` });
    }

    // Solo el nombre de pila: con un número ajeno no se tiene que poder ver el nombre completo del cliente
    res.json({ client: { id: clientData.id, name: firstName(clientData.name), phone: clientData.phone }, membership: mem });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET /api/booking/:slug/available?date=YYYY-MM-DD&service_ids=X,Y (o service_id=X)
// Devuelve los slots disponibles para una fecha y los servicios elegidos (la duración es la suma)
router.get('/:slug/available', publicGetLimiter, (req, res) => availableHandler(req, res));
async function availableHandler(req, res) {
  const { date } = req.query;
  let serviceIds = requestedServiceIds(req.query);
  // Si el cliente ya eligió con quién atenderse, solo los horarios de ese profesional
  let onlyBarberId = parseInt(req.query.barber_id) || null;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Fecha requerida' });
  // Reagendar (?turno=<link del cliente>): mismos servicios y mismo profesional del turno, y el propio
  // turno no cuenta como ocupado (así puede moverlo a un horario que se pisa con el actual)
  let excludeId = null, excludeIds = [];
  if (req.query.turno) {
    const own = await loadManagedAppt(req.params.slug, String(req.query.turno)).catch(() => null);
    if (!own) return res.status(404).json({ error: 'No encontramos ese turno.' });
    excludeId = own.id; excludeIds = [own.id];
    serviceIds = Array.isArray(own.service_ids) && own.service_ids.length ? own.service_ids.slice(0, MAX_BOOKING_SERVICES) : (own.service_id ? [own.service_id] : []);
    onlyBarberId = own.barber_id || null;
    // Reserva combinada: se mueve toda la cadena, en el mismo orden
    if (own.chain_id) {
      const ch = await pool.query('SELECT id, service_id, service_ids FROM appointments WHERE chain_id=$1 AND shop_id=$2 ORDER BY chain_pos', [own.chain_id, own.shop_id]);
      excludeIds = ch.rows.map(r => r.id);
      serviceIds = ch.rows.flatMap(r => Array.isArray(r.service_ids) && r.service_ids.length ? r.service_ids : (r.service_id ? [r.service_id] : []));
      onlyBarberId = null;
    }
  }

  try {
    const shop = await pool.query(
      'SELECT id FROM shops WHERE booking_slug = $1',
      [req.params.slug]
    );
    if (!shop.rows.length) return res.status(404).json({ error: 'Negocio no encontrada' });
    const shopId = shop.rows[0].id;
    // "Hoy" y "ahora" según la zona horaria del local
    const tz = await getShopTz(shopId);
    const todayLocal = shopDate(tz);
    if (date < todayLocal) return res.json({ slots: [], duration: 30, past: true });

    // Duración: la suma de los servicios elegidos
    let duration = 30;
    const svcs = await loadShopServices(pool, serviceIds, shopId);
    if (svcs.length) duration = svcs.reduce((t, x) => t + (parseInt(x.duration_minutes) || 30), 0);

    // Generar slots según horario configurado
    const shopFull = await pool.query(
      'SELECT schedule, closed_days, special_hours, barber_closed_days, barber_special_hours, allow_barber_choice, is_branch, parent_enterprise_id, slot_interval_minutes FROM shops WHERE id=$1',
      [shopId]
    );
    const slotInterval = parseInt(shopFull.rows[0]?.slot_interval_minutes) || 30;
    const scheduleRaw = shopFull.rows[0]?.schedule;
    const schedule = scheduleRaw ? (() => { try { return JSON.parse(scheduleRaw); } catch { return null; } })() : null;

    // Verificar si el día es un día cerrado extraordinario
    const closedDaysRaw = shopFull.rows[0]?.closed_days;
    const closedDays = closedDaysRaw ? (() => { try { return JSON.parse(closedDaysRaw); } catch { return []; } })() : [];
    if (closedDays.includes(date)) {
      return res.json({ slots: [], duration, closed: true, closed_extraordinary: true });
    }

    // Servicios con categorías (horario y profesionales propios) o de varias categorías: cálculo en cadena
    {
      const cats = await loadCategories(pool, shopId);
      const segments = buildSegments(svcs, cats);
      if (svcs.length && needsChain(segments)) {
        const shopRow = shopFull.rows[0];
        const barberShopId = await barberOwnerId(pool, { id: shopId, is_branch: shopRow.is_branch, parent_enterprise_id: shopRow.parent_enterprise_id });
        const ctx = await chainContext(pool, { shopId, barberShopId, date, excludeIds });
        if (onlyBarberId && !ctx.barbers.some(b => b.id === onlyBarberId)) return res.status(400).json({ error: 'Profesional inválido' });
        const nowM = date === todayLocal ? toMin(shopTime(tz)) : -1;
        const slots = [];
        let planAt = null;
        for (const t of chainStarts(segments, shopRow, date, slotInterval)) {
          if (t <= nowM) continue;
          const plan = planChain(ctx, segments, t, shopRow, date, { fixed: onlyBarberId });
          if (!plan) continue;
          slots.push(hhmmOf(t));
          if (req.query._plan_time === hhmmOf(t)) planAt = plan;
        }
        const out = { slots, duration, segments: segments.map(g => ({ category: g.cat.name, color: g.cat.color, duration: g.duration })) };
        if (onlyBarberId && !slots.length) out.barber_off = true;
        if (planAt) out._plan = planAt.map(p => ({ barber_id: p.barber ? p.barber.id : null, barber_name: p.barber ? p.barber.name : null, commission: p.barber ? p.barber.barber_commission_pct : null, time_start: hhmmOf(p.from), time_end: hhmmOf(p.to), category_id: p.seg.cat.id }));
        return res.json(out);
      }
    }

    // Día de la semana (0=domingo, 1=lunes... 6=sábado)
    const dayOfWeek = new Date(date + 'T12:00:00').getDay();
    const dayNames = ['domingo','lunes','martes','miercoles','jueves','viernes','sabado'];
    const dayKey = dayNames[dayOfWeek];

    // Si hay horario configurado, verificar si ese día trabajan
    // workRanges: array de {from, to} en minutos — soporta franjas múltiples por día
    let workRanges = [{ from: 9 * 60, to: 20 * 60 }];

    // Horario especial para esta fecha: reemplaza al semanal (aunque ese día de la semana esté cerrado)
    const specialRanges = specialDayRanges(shopFull.rows[0]?.special_hours, date);
    const barberExtra = barberSpecialRanges(shopFull.rows[0], date);
    let onlySpecialBarbers = false;
    if (specialRanges) {
      workRanges = specialRanges;
    } else if (schedule) {
      const daySchedule = schedule[dayKey];
      if (!daySchedule || !daySchedule.active) {
        if (!barberExtra.length) return res.json({ slots: [], duration, closed: true });
        workRanges = [];
        onlySpecialBarbers = true; // el local cierra: solo atienden los profesionales con horario especial
      } else {
      // Normalizar: formato viejo {start, end} → nuevo {ranges:[...]}
      const ranges = daySchedule.ranges && Array.isArray(daySchedule.ranges)
        ? daySchedule.ranges
        : [{ start: daySchedule.start || '09:00', end: daySchedule.end || '20:00' }];
      workRanges = ranges.map(r => {
        const [sh, sm] = (r.start || '09:00').split(':').map(Number);
        const [eh, em] = (r.end   || '20:00').split(':').map(Number);
        return { from: sh * 60 + sm, to: eh * 60 + em };
      });
      }
    }
    // Un profesional con horario especial ese día puede atender fuera del horario del local
    // (los demás siguen limitados al horario del local)
    const shopOwnRanges = workRanges;
    workRanges = workRanges.concat(barberExtra);

    // Cargar profesionales (para cálculo de disponibilidad por profesional)
    const shopRow = shopFull.rows[0];
    let allowBarberChoice = shopRow.allow_barber_choice;
    const barberShopId = await barberOwnerId(pool, { id: shopId, is_branch: shopRow.is_branch, parent_enterprise_id: shopRow.parent_enterprise_id });
    if (!allowBarberChoice && shopRow.is_branch && shopRow.parent_enterprise_id) {
      const ownerChoice = await pool.query('SELECT allow_barber_choice FROM shops WHERE id=$1', [shopRow.parent_enterprise_id]);
      allowBarberChoice = ownerChoice.rows[0]?.allow_barber_choice || false;
    }

    let barberMap = null; // { barberId -> [occupiedRanges] }
    let unassignedRanges = [];
    // Con profesionales, la disponibilidad es por profesional aunque el cliente no pueda elegir:
    // cada profesional libre puede tomar un turno en el mismo horario (antes era 1 por horario en todo el local)
    {
      const barbersQ = await pool.query(
        'SELECT id, barber_schedule FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE',
        [barberShopId]
      );
      if (barbersQ.rows.length) {
        // Solo profesionales que trabajan este día/hora (se filtrará por slot abajo)
        const DAY_KEYS = ['sun','mon','tue','wed','thu','fri','sat'];
        const bsDayKey = DAY_KEYS[dayOfWeek];

        barberMap = {};
        // El profesional elegido tiene que ser de este local; si no trabaja ese día, no hay horarios
        if (onlyBarberId && !barbersQ.rows.some(b => b.id === onlyBarberId)) {
          return res.status(400).json({ error: 'Profesional inválido' });
        }
        for (const b of barbersQ.rows) {
          // Su horario de ese día (semanal, o el día libre / horario especial que le cargó el dueño)
          const dayRanges = barberDayRanges(b, date, shopRow) ?? shopOwnRanges;
          if (dayRanges === false) continue; // no trabaja este día
          if (onlySpecialBarbers && !hasBarberSpecial(shopRow, b.id, date)) continue;
          barberMap[b.id] = { dayRanges, ranges: [] };
        }

        if (Object.keys(barberMap).length > 0) {
          // Turnos ocupados por profesional ese día
          const occupiedByBarber = await pool.query(
            `SELECT barber_id, time_start, time_end FROM appointments
             WHERE shop_id=$1 AND date=$2 AND barber_id IS NOT NULL AND id IS DISTINCT FROM $3::int
               AND status NOT IN ('cancelled','noshow')
               AND NOT (status = 'waiting_sena' AND sena_expires_at IS NOT NULL AND sena_expires_at < NOW())`,
            [shopId, date, excludeId]
          );
          // Turnos sin profesional asignado (p.ej. los atiende el dueño): ocupan un lugar cada uno
          const unassignedQ = await pool.query(
            `SELECT time_start, time_end FROM appointments
             WHERE shop_id=$1 AND date=$2 AND barber_id IS NULL AND id IS DISTINCT FROM $3::int
               AND status NOT IN ('cancelled','noshow')
               AND NOT (status = 'waiting_sena' AND sena_expires_at IS NOT NULL AND sena_expires_at < NOW())`,
            [shopId, date, excludeId]
          );
          unassignedRanges = unassignedQ.rows.map(a => {
            const [sh, sm] = String(a.time_start).split(':').map(Number);
            const [eh, em] = String(a.time_end || '00:00').split(':').map(Number);
            const endMin = eh * 60 + em;
            return { from: sh * 60 + sm, to: endMin > 0 ? endMin : sh * 60 + sm + 30 };
          });
          for (const a of occupiedByBarber.rows) {
            if (!barberMap[a.barber_id]) continue;
            const [sh, sm] = String(a.time_start).split(':').map(Number);
            const [eh, em] = String(a.time_end || '00:00').split(':').map(Number);
            const endMin = eh * 60 + em;
            barberMap[a.barber_id].ranges.push({ from: sh * 60 + sm, to: endMin > 0 ? endMin : sh * 60 + sm + 30 });
          }
        } else if (onlyBarberId) {
          return res.json({ slots: [], duration, barber_off: true }); // ese profesional no trabaja este día
        } else {
          barberMap = null; // sin profesionales disponibles este día → usar lógica normal
        }
        if (onlyBarberId && barberMap && !barberMap[onlyBarberId]) {
          return res.json({ slots: [], duration, barber_off: true });
        }
      }
    }

    // Si no hay barberMap, usar la lógica original (turnos globales del shop)
    let occupiedRanges = [];
    if (!barberMap) {
      const occupied = await pool.query(
        `SELECT time_start, time_end FROM appointments
         WHERE shop_id=$1 AND date=$2 AND id IS DISTINCT FROM $3::int
           AND status NOT IN ('cancelled','noshow')
           AND NOT (status = 'waiting_sena' AND sena_expires_at IS NOT NULL AND sena_expires_at < NOW())`,
        [shopId, date, excludeId]
      );
      occupiedRanges = occupied.rows.map(a => {
        const [sh, sm] = String(a.time_start).split(':').map(Number);
        const [eh, em] = String(a.time_end || '00:00').split(':').map(Number);
        const endMin = eh * 60 + em;
        return { from: sh * 60 + sm, to: endMin > 0 ? endMin : sh * 60 + sm + 30 };
      });
    }

    const slots = [];
    const nowMinsLocal = toMin(shopTime(tz));

    // Construir lista de slots válidos a partir de todas las franjas horarias
    const validSet = new Set();
    for (const range of workRanges) {
      for (let t = range.from; t + duration <= range.to; t += slotInterval) {
        validSet.add(t);
      }
    }
    const validTimes = [...validSet].sort((a, b) => a - b);

    for (const t of validTimes) {
      if (date === todayLocal && t <= nowMinsLocal) continue;

      let available;
      if (barberMap) {
        // Con profesionales: slot disponible si al menos 1 profesional que trabaja ese horario tiene el slot libre
        const DAY_KEYS = ['sun','mon','tue','wed','thu','fri','sat'];
        const bsDayKey = DAY_KEYS[dayOfWeek];
        const slotHH = String(Math.floor(t / 60)).padStart(2, '0');
        const slotMM = String(t % 60).padStart(2, '0');
        const slotTime = `${slotHH}:${slotMM}`;
        const isFree = (b) => {
          // El profesional trabaja en ese horario y el servicio termina antes de que se vaya
          if (!barberFreeAt(b.dayRanges, t, t + duration)) return false;
          return !b.ranges.some(o => t < o.to && t + duration > o.from);
        };
        const freeCount = Object.values(barberMap).filter(isFree).length;
        const unassignedHere = unassignedRanges.filter(o => t < o.to && t + duration > o.from).length;
        // Con profesional elegido: él tiene que estar libre (y quedar lugar para los turnos sin profesional)
        available = freeCount > unassignedHere && (!onlyBarberId || isFree(barberMap[onlyBarberId]));
      } else {
        available = !occupiedRanges.some(o => t < o.to && t + duration > o.from);
      }

      if (available) {
        const hh = String(Math.floor(t / 60)).padStart(2, '0');
        const mm = String(t % 60).padStart(2, '0');
        slots.push(`${hh}:${mm}`);
      }
    }

    res.json({ slots, duration });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// GET /api/booking/:slug/barber-busy?date=YYYY-MM-DD&time=HH:MM&duration=30
// Devuelve los IDs de profesionales que ya tienen turno en ese slot
router.get('/:slug/barber-busy', publicGetLimiter, async (req, res) => {
  const { date, time, duration } = req.query;
  if (!date || !time) return res.status(400).json({ error: 'Faltan parámetros' });
  try {
    const shop = await pool.query('SELECT id FROM shops WHERE booking_slug=$1', [req.params.slug]);
    if (!shop.rows.length) return res.status(404).json({ error: 'Negocio no encontrada' });
    const shopId = shop.rows[0].id;

    const dur = parseInt(duration) || 30;
    const [sh, sm] = time.split(':').map(Number);
    const slotFrom = sh * 60 + sm;
    const slotTo   = slotFrom + dur;

    const result = await pool.query(
      `SELECT DISTINCT barber_id FROM appointments
       WHERE shop_id=$1 AND date=$2 AND barber_id IS NOT NULL
         AND status NOT IN ('cancelled','noshow')
         AND NOT (status='waiting_sena' AND sena_expires_at IS NOT NULL AND sena_expires_at < NOW())
         AND (
           (EXTRACT(HOUR FROM time_start::time)*60 + EXTRACT(MINUTE FROM time_start::time)) < $4
           AND
           (EXTRACT(HOUR FROM COALESCE(time_end,time_start)::time)*60 + EXTRACT(MINUTE FROM COALESCE(time_end,time_start)::time) + CASE WHEN time_end IS NULL THEN 30 ELSE 0 END) > $3
         )`,
      [shopId, date, slotFrom, slotTo]
    );
    res.json({ busy: result.rows.map(r => r.barber_id) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET /api/booking/:slug/barber-counts?date=YYYY-MM-DD
// Devuelve cuántos turnos tiene cada profesional ese día (para elegir el menos cargado)
router.get('/:slug/barber-counts', publicGetLimiter, async (req, res) => {
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: 'Falta date' });
  try {
    const shop = await pool.query('SELECT id FROM shops WHERE booking_slug=$1', [req.params.slug]);
    if (!shop.rows.length) return res.status(404).json({ error: 'Negocio no encontrada' });
    const shopId = shop.rows[0].id;
    const result = await pool.query(
      `SELECT barber_id, COUNT(*) as count FROM appointments
       WHERE shop_id=$1 AND date=$2 AND barber_id IS NOT NULL
         AND status NOT IN ('cancelled','noshow')
       GROUP BY barber_id`,
      [shopId, date]
    );
    const counts = {};
    for (const row of result.rows) counts[row.barber_id] = parseInt(row.count);
    res.json(counts);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Rate limit por IP+slug para /reserve: máx 10 reservas / 10 min
const _reserveAttempts = new Map();
const _reserveCleanup = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of _reserveAttempts) if (now > v.resetAt) _reserveAttempts.delete(k);
}, 15 * 60 * 1000);
if (typeof _reserveCleanup.unref === 'function') _reserveCleanup.unref();
function reserveRateLimit(req, res, next) {
  // req.ip respeta 'trust proxy' y no se puede falsificar con un header X-Forwarded-For propio
  const ip = (req.ip || 'unknown').toString();
  const key = `${ip}:${req.params.slug}`;
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const MAX = 10;
  let e = _reserveAttempts.get(key);
  if (!e || now > e.resetAt) e = { count: 0, resetAt: now + windowMs };
  e.count++;
  _reserveAttempts.set(key, e);
  if (e.count > MAX) {
    res.set('Retry-After', String(Math.ceil((e.resetAt - now) / 1000)));
    return res.status(429).json({ error: 'Demasiadas reservas. Esperá unos minutos.' });
  }
  next();
}

// POST /api/booking/:slug/reserve — crear reserva
router.post('/:slug/reserve', reserveRateLimit, async (req, res) => {
  const { date, time_start, redeem_item_id, chosen_barber_id, is_member_booking, membership_id } = req.body;
  // Servicios elegidos (hasta 3). Con membresía se reserva uno solo, como siempre.
  let serviceIds = requestedServiceIds(req.body);
  if (is_member_booking) serviceIds = serviceIds.slice(0, 1);
  const service_id = serviceIds[0] || null;
  // El cliente eligió "cualquier profesional": lo asigna el sistema (al menos cargado) y puede sumar bonus
  const anyBarber = req.body.any_barber === true;
  // Datos públicos: sin < > (evita HTML inyectado en el CRM del dueño) y con largo acotado
  const cleanTxt = (v, n) => (v == null ? '' : String(v)).replace(/[<>]/g, '').trim().slice(0, n);
  const client_name    = cleanTxt(req.body.client_name, 100);
  const client_phone   = cleanTxt(req.body.client_phone, 30);
  const client_address = cleanTxt(req.body.client_address, 200);
  console.log(`[booking POST] slug=${req.params.slug} client=${client_name} date=${date} time=${time_start} phone=${client_phone||'null'}`);

  if (!client_name || !date || !time_start) {
    return res.status(400).json({ error: 'Nombre, fecha y hora son requeridos' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Formato de fecha inválido (YYYY-MM-DD)' });
  }
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(time_start)) {
    return res.status(400).json({ error: 'Formato de hora inválido (HH:MM)' });
  }

  // Fix #14: si viene redeem pero no hay teléfono, no se puede asociar cliente
  if (redeem_item_id && !client_phone) {
    return res.status(400).json({ error: 'Para canjear puntos necesitás ingresar tu número de WhatsApp.' });
  }
  // Turno "de membresía" (sin cargo y sin seña) solo con una membresía que se valida abajo
  if (is_member_booking && !membership_id) {
    return res.status(400).json({ error: 'Para reservar con membresía primero verificá tu número.' });
  }
  // El WhatsApp es obligatorio: sin él no hay a quién confirmarle el turno ni ficha de cliente
  if (!phoneKey(client_phone)) {
    return res.status(400).json({ error: 'Ingresá un número de WhatsApp válido.' });
  }

  try {
    const shop = await pool.query(
      // Una sucursal desactivada no toma turnos (aunque alguien llame directo a la API)
      `SELECT * FROM shops WHERE booking_slug = $1
         AND NOT (COALESCE(is_branch, FALSE) AND subscription_status = 'cancelled')`,
      [req.params.slug]
    );
    if (!shop.rows.length) return res.status(404).json({ error: 'Negocio no encontrada' });
    if (!(await shopHasAccess(shop.rows[0].id))) return res.status(403).json({ error: INACTIVE_MSG, code: 'SHOP_INACTIVE' });
    const shopData = shop.rows[0];
    // Sucursal: hereda la elección de profesional del dueño enterprise (igual que la página de reserva)
    if (!shopData.allow_barber_choice && shopData.is_branch && shopData.parent_enterprise_id) {
      const oc = await pool.query('SELECT allow_barber_choice FROM shops WHERE id=$1', [shopData.parent_enterprise_id]);
      if (oc.rows[0]?.allow_barber_choice) shopData.allow_barber_choice = true;
    }

    // No se puede reservar en un día que ya pasó (según la zona horaria del local)
    const shopTz = await getShopTz(shopData.id);
    const todayLocal = shopDate(shopTz);
    if (date < todayLocal) {
      return res.status(400).json({ error: 'No se puede reservar en una fecha pasada.' });
    }

    // Tope de turnos por venir por cliente
    {
      const upcoming = await pool.query(
        `SELECT COUNT(*)::int AS n FROM appointments a JOIN clients c ON c.id = a.client_id
          WHERE a.shop_id=$1 AND a.date >= $3::date AND ${ACTIVE_APPT_SQL}
            AND ${phoneMatchSql('c.phone', '$2')}`,
        [shopData.id, phoneKey(client_phone), todayLocal]
      );
      if (upcoming.rows[0].n >= MAX_UPCOMING_PER_PHONE) {
        return res.status(429).json({ error: `Ya tenés ${upcoming.rows[0].n} turnos reservados en ${shopData.name}. Si necesitás otro, escribile al local.` });
      }
    }

    // Si es sucursal sin seña propia, heredar sena_* del enterprise owner
    if (shopData.is_branch && shopData.parent_enterprise_id && !shopData.sena_enabled) {
      const ownerQ = await pool.query(
        'SELECT sena_enabled, sena_pct, sena_alias, sena_cbu FROM shops WHERE id=$1',
        [shopData.parent_enterprise_id]
      );
      if (ownerQ.rows.length && ownerQ.rows[0].sena_enabled) {
        shopData.sena_enabled = ownerQ.rows[0].sena_enabled;
        shopData.sena_pct     = ownerQ.rows[0].sena_pct;
        shopData.sena_alias   = ownerQ.rows[0].sena_alias;
        shopData.sena_cbu     = ownerQ.rows[0].sena_cbu;
      }
    }

    // Verificar día cerrado extraordinario
    if (shopData.closed_days) {
      const closedDays = (() => { try { return JSON.parse(shopData.closed_days); } catch { return []; } })();
      if (closedDays.includes(date)) {
        return res.status(400).json({ error: 'El negocio no atiende ese día (día no laborable).' });
      }
    }

    // Verificar que el día esté habilitado en el horario (un horario especial de esa fecha lo habilita)
    if (shopData.schedule && !specialDayRanges(shopData.special_hours, date) && !barberSpecialRanges(shopData, date).length) {
      const schedule = (() => { try { return JSON.parse(shopData.schedule); } catch { return {}; } })();
      const dayNames = ['domingo','lunes','martes','miercoles','jueves','viernes','sabado'];
      const dayKey = dayNames[new Date(date + 'T12:00:00').getDay()];
      if (!schedule[dayKey]?.active) {
        return res.status(400).json({ error: 'El negocio no atiende ese día.' });
      }
    }

    // Validar membresía activa + que el teléfono del body sea el dueño de la membresía
    let memberClientId = null;
    if (is_member_booking && membership_id) {
      if (!client_phone) return res.status(400).json({ error: 'Para reservar con membresía necesitás tu número.' });
      const normPhone = String(client_phone).replace(/\D/g, '').slice(-10);
      const mem = await pool.query(
        `SELECT m.id, m.client_id, m.credits_total, m.credits_used, m.active, c.phone
         FROM memberships m
         JOIN clients c ON c.id = m.client_id
         WHERE m.id=$1 AND c.shop_id=$2`,
        [parseInt(membership_id), shopData.id]
      );
      if (!mem.rows.length || !mem.rows[0].active) {
        return res.status(400).json({ error: 'La membresía no está activa.' });
      }
      const m = mem.rows[0];
      const memPhone = String(m.phone || '').replace(/\D/g, '').slice(-10);
      if (!memPhone || memPhone !== normPhone) {
        return res.status(403).json({ error: 'Esta membresía no te pertenece.' });
      }
      const remaining = m.credits_total !== null ? (parseInt(m.credits_total) - parseInt(m.credits_used || 0)) : null;
      if (remaining !== null && remaining <= 0) {
        return res.status(400).json({ error: 'Sin créditos disponibles en la membresía.' });
      }
      memberClientId = m.client_id;
    }

    // ¿De quién es el turno? Un número lo pueden compartir varias personas (papá e hijo): si ya hay
    // fichas con ese número, la página pregunta "¿quién sos?" y vuelve a mandar con client_choice
    // (una de esas fichas, o 'new' = otra persona con ficha nueva). Con membresía es la del socio.
    let chosenClientId = memberClientId;
    if (!chosenClientId) {
      const rows = await clientsByPhone(pool, shopData.id, client_phone);
      const choice = readChoice(rows, req.body.client_choice);
      if (choice.pending) return res.status(409).json(whoIsResponse(rows));
      chosenClientId = choice.client ? choice.client.id : null;
    }

    // Resolver servicios: un solo turno con los nombres unidos ("Corte + Barba"), precios, costos y duraciones sumados
    let svcName = null, svcPrice = 0, svcCost = 0, duration = 30;
    let svcCommissionPct = null; // comisión custom del servicio (null = usar la del profesional)
    const svcRows = await loadShopServices(pool, serviceIds, shopData.id);
    if (svcRows.length) {
      svcName  = svcRows.map(x => x.name).join(' + ');
      svcPrice = is_member_booking ? 0 : svcRows.reduce((t, x) => t + (parseFloat(x.price) || 0), 0); // membresía = sin cargo
      svcCost  = svcRows.reduce((t, x) => t + (parseFloat(x.cost) || 0), 0);
      duration = svcRows.reduce((t, x) => t + (parseInt(x.duration_minutes) || 30), 0);
      if (svcRows.length === 1 && svcRows[0].commission_pct !== null && svcRows[0].commission_pct !== undefined) {
        svcCommissionPct = parseInt(svcRows[0].commission_pct);
      }
    }
    // Con varios servicios, la comisión se pondera por precio: cada servicio usa la suya o, si no tiene, la del profesional
    const blendCommission = (barberPct) => {
      if (svcRows.length < 2 || !svcRows.some(x => x.commission_pct !== null && x.commission_pct !== undefined)) return null;
      const total = svcRows.reduce((t, x) => t + (parseFloat(x.price) || 0), 0);
      if (!(total > 0)) return null;
      const amount = svcRows.reduce((t, x) => {
        const pct = (x.commission_pct !== null && x.commission_pct !== undefined) ? parseInt(x.commission_pct) : barberPct;
        return t + (parseFloat(x.price) || 0) * pct / 100;
      }, 0);
      return Math.round(amount / total * 100);
    };

    // Categorías: ¿la reserva se arma por categorías (horario/profesionales propios o varias categorías)?
    const svcCats = await loadCategories(pool, shopData.id);
    const segments = buildSegments(svcRows, svcCats);
    const useChain = svcRows.length > 0 && needsChain(segments);
    let chainPlan = null;

    // Calcular time_end
    const [h, m] = time_start.split(':').map(Number);
    const end = new Date(2000, 0, 1, h, m + duration);
    let time_end = `${String(end.getHours()).padStart(2,'0')}:${String(end.getMinutes()).padStart(2,'0')}`;

    // El turno tiene que caer dentro del horario del local y no puede ser una hora que ya pasó
    {
      const startMin = toMin(time_start);
      const ranges = (shopDayRanges(shopData.schedule, date, shopData.special_hours) || []).concat(barberSpecialRanges(shopData, date));
      // Con categorías el horario lo valida la cadena (cada categoría tiene el suyo)
      if (!useChain && !ranges.some(r => startMin >= r.from && startMin + duration <= r.to)) {
        return res.status(400).json({ error: 'Ese horario está fuera del horario de atención. Elegí otro.' });
      }
      if (date === todayLocal && startMin <= toMin(shopTime(shopTz))) {
        return res.status(400).json({ error: 'Ese horario ya pasó. Elegí otro.' });
      }
    }

    // Determinar si se requiere seña
    const senaCbu = shopData.sena_cbu || shopData.sena_alias;
    const requiresSena = !is_member_booking && shopData.sena_enabled && svcPrice > 0 && senaCbu;
    const senaPct = (shopData.sena_pct !== null && shopData.sena_pct !== undefined) ? parseFloat(shopData.sena_pct) : 30;
    const senaAmount = requiresSena ? Math.ceil(svcPrice * senaPct / 100) : 0;
    const senaExpiresAt = requiresSena ? new Date(Date.now() + 60 * 60 * 1000).toISOString() : null;
    const apptStatus = requiresSena ? 'waiting_sena' : 'pending';

    // Fix #1 + #2 + #6: todo dentro de una transacción con advisory lock por shop+fecha
    // para prevenir double-booking y double-redeem concurrente
    if (anyBarber) await require('../services/anyBarberBonus').ensureBonusSchema();
    const pgClient = await pool.connect();
    let appt;
    let redeemInfo = null;
    let redeemItemId = null;
    let redeemPointsCost = 0;

    try {
      await pgClient.query('BEGIN');

      // Advisory lock por shop+date: serializa reservas concurrentes del mismo slot.
      // Usamos hash estable (sin colisión por fechas) basado en md5 → int32
      const dateHash = parseInt(require('crypto').createHash('md5').update(date).digest('hex').slice(0, 8), 16) & 0x7fffffff;
      await pgClient.query('SELECT pg_advisory_xact_lock($1, $2)', [shopData.id, dateHash]);

      // Verificar que el slot sigue disponible (dentro de la transacción con lock)
      // Si se eligió un profesional específico, solo verificar conflicto para ese profesional
      // "Cualquier profesional" con profesionales en el local: el choque se revisa por profesional más abajo
      // (antes un solo profesional ocupado bloqueaba el horario aunque otros estuvieran libres)
      const wantsAny = !chosen_barber_id || anyBarber;
      let skipGlobalConflict = false;
      if (wantsAny) {
        const bsId = await barberOwnerId(pgClient, shopData);
        const nb = await pgClient.query('SELECT COUNT(*)::int AS n FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE', [bsId]);
        skipGlobalConflict = nb.rows[0].n > 0;
      }
      const conflictQuery = (chosen_barber_id && !anyBarber)
        ? `SELECT id FROM appointments
           WHERE shop_id=$1 AND date=$2
             AND barber_id=$5
             AND status NOT IN ('cancelled','noshow')
             AND NOT (status = 'waiting_sena' AND sena_expires_at IS NOT NULL AND sena_expires_at < NOW())
             AND time_start < $3 AND time_end > $4`
        : `SELECT id FROM appointments
           WHERE shop_id=$1 AND date=$2
             AND status NOT IN ('cancelled','noshow')
             AND NOT (status = 'waiting_sena' AND sena_expires_at IS NOT NULL AND sena_expires_at < NOW())
             AND time_start < $3 AND time_end > $4`;
      const conflictParams = (chosen_barber_id && !anyBarber)
        ? [shopData.id, date, time_end, time_start, parseInt(chosen_barber_id)]
        : [shopData.id, date, time_end, time_start];
      const conflict = (skipGlobalConflict || useChain) ? { rows: [] } : await pgClient.query(conflictQuery, conflictParams);
      if (conflict.rows.length) {
        await pgClient.query('ROLLBACK');
        pgClient.release();
        return res.status(409).json({ error: 'Ese horario ya no está disponible. Por favor elegí otro.' });
      }

      // Ficha elegida arriba ("¿quién sos?"), o una nueva con ese número si es otra persona
      let clientId = null;
      if (client_phone) {
        if (chosenClientId) {
          clientId = chosenClientId;
          if (client_address) {
            await pgClient.query('UPDATE clients SET address=$1 WHERE id=$2', [client_address.trim(), clientId]);
          }
        } else {
          const newClient = await pgClient.query(
            'INSERT INTO clients (shop_id, name, phone, address) VALUES ($1,$2,$3,$4) RETURNING id',
            [shopData.id, client_name.trim(), client_phone.trim(), client_address?.trim() || null]
          );
          clientId = newClient.rows[0].id;
        }
      }

      // Fix #2 + #6: descontar puntos ANTES del INSERT del turno (atómico, dentro de transacción)
      if (redeem_item_id && clientId) {
        const item = await pgClient.query(
          'SELECT * FROM points_store WHERE id=$1 AND shop_id=$2 AND active=TRUE',
          [redeem_item_id, shopData.id]
        );
        if (item.rows.length) {
          const cost = item.rows[0].points_cost;
          const deducted = await pgClient.query(
            'UPDATE clients SET points = points - $1 WHERE id=$2 AND points >= $1 RETURNING points',
            [cost, clientId]
          );
          if (deducted.rows.length) {
            redeemInfo = item.rows[0].name;
            redeemItemId = item.rows[0].id;
            redeemPointsCost = cost;
          }
        }
      }

      // Asignar profesional
      let assignedBarberId = null;
      let assignedBarberCommission = 0;
      if (useChain) {
        // Reserva por categorías: se arma la cadena completa dentro del lock (cada tramo con su profesional)
        const bsId = await barberOwnerId(pgClient, shopData);
        const ctx = await chainContext(pgClient, { shopId: shopData.id, barberShopId: bsId, date, excludeIds: [] });
        const fixed = (chosen_barber_id && !anyBarber) ? parseInt(chosen_barber_id) : null;
        chainPlan = planChain(ctx, segments, toMin(time_start), shopData, date, { fixed });
        if (!chainPlan) {
          await pgClient.query('ROLLBACK');
          pgClient.release();
          return res.status(409).json({ error: 'Ese horario ya no está disponible. Por favor elegí otro.' });
        }
        const first = chainPlan[0];
        const segPrice = (g) => is_member_booking ? 0 : g.services.reduce((t, x) => t + (parseFloat(x.price) || 0), 0);
        const segCommission = (g, b) => (g.services.length === 1 && g.services[0].commission_pct !== null && g.services[0].commission_pct !== undefined)
          ? parseInt(g.services[0].commission_pct) : (b ? (parseInt(b.barber_commission_pct) || 50) : 0);
        chainPlan.forEach(p => { p.price = segPrice(p.seg); p.cost = p.seg.services.reduce((t, x) => t + (parseFloat(x.cost) || 0), 0); p.commission = segCommission(p.seg, p.barber); });
        // El primer turno usa el flujo normal (seña sobre el total, canjes, mensajes); el resto se crea después
        assignedBarberId = first.barber ? first.barber.id : null;
        assignedBarberCommission = first.commission;
        svcName = first.seg.services.map(x => x.name).join(' + ');
        svcPrice = first.price; svcCost = first.cost;
        time_end = hhmmOf(first.to);
        svcCommissionPct = null;
      }
      if (!useChain) try {
        // Profesionales de la sucursal (o del enterprise si la sucursal no tiene propios)
        const barberShopId = await barberOwnerId(pgClient, shopData);

        if (chosen_barber_id && shopData.allow_barber_choice && !anyBarber) {
          // Elección manual: validar que el profesional trabaja en esa fecha/hora
          const chosenId = parseInt(chosen_barber_id);
          if (Number.isNaN(chosenId)) {
            await pgClient.query('ROLLBACK');
            pgClient.release();
            return res.status(400).json({ error: 'ID de profesional inválido' });
          }
          const barberData = await pgClient.query(
            'SELECT id, barber_commission_pct, barber_schedule FROM shops WHERE id=$1 AND parent_shop_id=$2 AND is_barber=TRUE',
            [chosenId, barberShopId]
          );
          if (!barberData.rows.length) {
            await pgClient.query('ROLLBACK');
            pgClient.release();
            return res.status(400).json({ error: 'Profesional no encontrado' });
          }
          const chosenBarber = barberData.rows[0];
          if (!barberFreeAt(barberDayRanges(chosenBarber, date, shopData) ?? (shopDayRanges(shopData.schedule, date, shopData.special_hours) || []), toMin(time_start), toMin(time_end))
              || (shopClosedByWeek(shopData, date) && !hasBarberSpecial(shopData, chosenBarber.id, date))) {
            await pgClient.query('ROLLBACK');
            pgClient.release();
            return res.status(400).json({ error: 'El profesional seleccionado no trabaja en esa fecha/horario' });
          }
          assignedBarberId = chosenId;
          assignedBarberCommission = parseInt(chosenBarber.barber_commission_pct) || 50;
        } else {
          // Auto-assign: solo profesionales que trabajan en esa fecha/hora Y están libres en ese slot
          const barbers = await pgClient.query(
            'SELECT id, barber_commission_pct, barber_schedule FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE',
            [barberShopId]
          );
          const closedWeek = shopClosedByWeek(shopData, date);
          const availableBarbers = barbers.rows.filter(b =>
            barberFreeAt(barberDayRanges(b, date, shopData) ?? (shopDayRanges(shopData.schedule, date, shopData.special_hours) || []), toMin(time_start), toMin(time_end))
            && (!closedWeek || hasBarberSpecial(shopData, b.id, date))
          );
          if (availableBarbers.length) {
            // Filtrar los que YA tienen un turno pisándose en ese horario (anti double-booking)
            const busy = await pgClient.query(
              `SELECT DISTINCT barber_id FROM appointments
                WHERE shop_id=$1 AND date=$2 AND barber_id IS NOT NULL
                  AND status NOT IN ('cancelled','noshow')
                  AND NOT (status = 'waiting_sena' AND sena_expires_at IS NOT NULL AND sena_expires_at < NOW())
                  AND time_start < $3 AND time_end > $4`,
              [shopData.id, date, time_end, time_start]
            );
            const busySet = new Set(busy.rows.map(r => r.barber_id));
            const freeBarbers = availableBarbers.filter(b => !busySet.has(b.id));
            const unassignedQ = await pgClient.query(
              `SELECT COUNT(*)::int AS n FROM appointments
                WHERE shop_id=$1 AND date=$2 AND barber_id IS NULL
                  AND status NOT IN ('cancelled','noshow')
                  AND NOT (status = 'waiting_sena' AND sena_expires_at IS NOT NULL AND sena_expires_at < NOW())
                  AND time_start < $3 AND time_end > $4`,
              [shopData.id, date, time_end, time_start]
            );
            if (freeBarbers.length <= unassignedQ.rows[0].n) {
              await pgClient.query('ROLLBACK');
              pgClient.release();
              return res.status(409).json({ error: 'Ningún profesional está libre en ese horario. Elegí otro.' });
            }
            // El profesional libre con menos trabajo ese día (sin contar cancelados / no vino).
            // Empate: el que tiene menos en la semana; si siguen empatados, al azar (no siempre el mismo).
            const counts = await pgClient.query(
              `SELECT barber_id,
                      COUNT(*) FILTER (WHERE date = $2::date) AS day_total,
                      COUNT(*) AS week_total
                 FROM appointments
                WHERE shop_id=$1 AND barber_id IS NOT NULL
                  AND status NOT IN ('cancelled','noshow')
                  AND date BETWEEN $2::date - 6 AND $2::date
                GROUP BY barber_id`,
              [shopData.id, date]
            );
            const dayMap = {}, weekMap = {};
            counts.rows.forEach(r => { dayMap[r.barber_id] = parseInt(r.day_total); weekMap[r.barber_id] = parseInt(r.week_total); });
            const load = (b) => [dayMap[b.id] || 0, weekMap[b.id] || 0];
            const minDay  = Math.min(...freeBarbers.map(b => load(b)[0]));
            const byDay   = freeBarbers.filter(b => load(b)[0] === minDay);
            const minWeek = Math.min(...byDay.map(b => load(b)[1]));
            const least   = byDay.filter(b => load(b)[1] === minWeek);
            // Si la página ya le mostró al cliente uno de los menos cargados, se respeta ese
            const shown = anyBarber && chosen_barber_id ? least.find(b => b.id === parseInt(chosen_barber_id)) : null;
            const pick = shown || least[Math.floor(Math.random() * least.length)];
            assignedBarberId = pick.id;
            assignedBarberCommission = parseInt(pick.barber_commission_pct) || 50;
          }
        }
      } catch(e) { console.error('autoAssign booking error:', e.message); }

      // Sin choque global ("cualquiera" con profesionales), el turno tiene que quedar con un profesional libre
      if (skipGlobalConflict && !assignedBarberId && !useChain) {
        await pgClient.query('ROLLBACK');
        pgClient.release();
        return res.status(409).json({ error: 'Ningún profesional está libre en ese horario. Elegí otro.' });
      }

      // Prioridad comisión: servicio custom > profesional > 0 (sin profesional asignado)
      if (assignedBarberId && svcCommissionPct !== null) {
        assignedBarberCommission = svcCommissionPct;
      }
      if (assignedBarberId && !useChain) {
        const blended = blendCommission(assignedBarberCommission);
        if (blended !== null) assignedBarberCommission = blended;
      }

      // Crear turno (con redeemInfo ya calculado)
      const apptResult = await pgClient.query(
        `INSERT INTO appointments
           (shop_id, client_id, client_name, service_id, service_name, price, cost, date, time_start, time_end, status, redeem_info, barber_id, commission_pct, member_booking, membership_id, payment_method, sena_amount, sena_status, sena_expires_at, barber_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
                 (SELECT name FROM shops WHERE id = $13::int))   -- nombre del profesional asignado (antes quedaba vacío)
         RETURNING *`,
        [shopData.id, clientId, client_name.trim(), useChain ? chainPlan[0].seg.services[0].id : (service_id||null), svcName,
         svcPrice, svcCost, date, time_start, time_end, apptStatus, redeemInfo,
         assignedBarberId, assignedBarberCommission,
         is_member_booking ? true : false,
         (is_member_booking && membership_id) ? parseInt(membership_id) : null,
         is_member_booking ? 'membership' : null,
         senaAmount, requiresSena ? 'pending' : null, senaExpiresAt]
      );
      appt = apptResult;
      // Reserva por categorías: categoría del primer turno y los demás tramos, enlazados en orden
      if (useChain) {
        const firstSvcs = chainPlan[0].seg.services;
        const chainId = chainPlan.length > 1 ? crypto.randomUUID() : null;
        await pgClient.query('UPDATE appointments SET category_id=$2, chain_id=$3, chain_pos=$4, service_ids=$5 WHERE id=$1',
          [appt.rows[0].id, chainPlan[0].seg.cat.id, chainId, chainId ? 0 : null, firstSvcs.length > 1 ? firstSvcs.map(x => x.id) : null]);
        Object.assign(appt.rows[0], { category_id: chainPlan[0].seg.cat.id, chain_id: chainId, chain_pos: chainId ? 0 : null });
        for (let i = 1; i < chainPlan.length; i++) {
          const p = chainPlan[i];
          await pgClient.query(
            `INSERT INTO appointments
               (shop_id, client_id, client_name, service_id, service_ids, service_name, price, cost, date, time_start, time_end, status,
                barber_id, commission_pct, barber_name, member_booking, membership_id, category_id, chain_id, chain_pos)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,(SELECT name FROM shops WHERE id = $13::int),$15,$16,$17,$18,$19)`,
            [shopData.id, clientId, client_name.trim(), p.seg.services[0].id, p.seg.services.length > 1 ? p.seg.services.map(x => x.id) : null,
             p.seg.services.map(x => x.name).join(' + '), p.price, p.cost, date, hhmmOf(p.from), hhmmOf(p.to),
             'pending', p.barber ? p.barber.id : null, p.commission,
             is_member_booking ? true : false, (is_member_booking && membership_id) ? parseInt(membership_id) : null,
             p.seg.cat.id, chainId, i]);
        }
      }
      // Turno con varios servicios: se guardan todos (los insumos fijados de cada uno se suman al cobrarlo)
      if (svcRows.length > 1 && !useChain) {
        await pgClient.query('UPDATE appointments SET service_ids=$1 WHERE id=$2', [svcRows.map(x => x.id), appt.rows[0].id]);
        appt.rows[0].service_ids = svcRows.map(x => x.id);
      }
      // Marcar el turno pedido con "cualquier profesional" (suma el bonus de puntos al cobrarlo)
      if (anyBarber && shopData.allow_barber_choice && assignedBarberId) {
        await pgClient.query('UPDATE appointments SET any_barber=TRUE WHERE id=$1', [appt.rows[0].id]);
        appt.rows[0].any_barber = true;
      }

      // Fix #20: registrar canje dentro de la transacción con ON CONFLICT para idempotencia.
      // Link al appointment para rollback automático si se cancela.
      if (redeemInfo && redeemItemId && clientId) {
        await pgClient.query(
          `INSERT INTO points_redemptions (shop_id, client_id, item_id, item_name, points_used, status, appointment_id)
           VALUES ($1,$2,$3,$4,$5,'pending',$6)
           ON CONFLICT DO NOTHING`,
          [shopData.id, clientId, redeemItemId, redeemInfo, redeemPointsCost, appt.rows[0].id]
        );
      }

      await pgClient.query('COMMIT');
    } catch(txErr) {
      await pgClient.query('ROLLBACK');
      pgClient.release();
      throw txErr;
    }
    pgClient.release();

    const _apptRow = appt.rows[0] || {};
    const _barberId = _apptRow.barber_id || null;

    // Emitir evento SSE en vivo: dueño/sucursal + enterprise owner ven la reserva al toque
    try {
      const sse = require('../services/sse');
      sse.emitWithParent(shopData.id, shopData.parent_enterprise_id, 'appointment.created', {
        id: _apptRow.id,
        shop_id: shopData.id,
        client_name,
        service_name: svcName,
        date, time_start, time_end,
        barber_id: _barberId,
        status: apptStatus,
        source: 'online',
      });
    } catch(sseErr) { console.warn('[booking] sse err:', sseErr.message); }

    // Notificación in-app: dueño + profesional asignado (si hay)
    try {
      const notif = require('../services/notifications');
      const recipients = [shopData.id];
      if (_barberId) recipients.push(_barberId);
      const timeStr = (time_start || '').slice(0,5);
      console.log(`[booking] disparando notif a recipients=${JSON.stringify(recipients)}`);
      await notif.createMany(recipients, {
        shopId: shopData.id,
        type: 'appointment.created',
        title: 'Nueva reserva online',
        body:  [client_name, svcName, `${date} ${timeStr}`].filter(Boolean).join(' · '),
        icon:  '📅',
        link:  '/app#agenda',
      });
    } catch(notifErr) {
      console.error('[booking] notif error:', notifErr.message, notifErr.stack);
    }

    const dateFormatted = new Date(date + 'T12:00:00').toLocaleDateString('es-AR', { weekday:'long', day:'numeric', month:'long' });

    // Notificar por WhatsApp — fire-and-forget para no bloquear la respuesta HTTP
    // Sale del WhatsApp del local; si es una sucursal sin WhatsApp propio (o con WhatsApp
    // compartido), sendText usa el del dueño enterprise
    const wpp = require('../services/whatsapp');
    const wppShopId = shopData.id;
    // Link para que el cliente vea o cancele su turno (va en la pantalla final y en el WhatsApp)
    const cancelLink = manageUrl(req.params.slug, _apptRow.id);
    const cancelLine = `

¿No podés venir? Cancelá tu turno acá: ${cancelLink}`;
    console.log(`[booking] turno creado id=${appt.rows[0]?.id} requiresSena=${!!requiresSena} senaCbu=${senaCbu||'null'} wpp_connected=${shopData.wpp_connected} wppShopId=${wppShopId} client_phone=${client_phone||'null'}`);

    if (requiresSena) {
      if (client_phone) {
        (async () => {
          try {
            const { generateMessage } = require('../services/ai');
            let msgCliente = await generateMessage(shopData.id, 'sena_instrucciones', {
              clientName: client_name,
              shopName: shopData.name,
              senaAmount,
              alias: senaCbu,
              minutesLimit: 60,
            });
            if (!msgCliente) msgCliente = `✂️ *${shopData.name}* — Reserva recibida\n\n👤 Hola ${client_name}! Tu turno del ${dateFormatted} a las *${time_start}* quedó *pendiente de seña*.\n\n💸 Para confirmar, enviá una seña de *$${senaAmount.toLocaleString('es-AR')}* al CVU/CBU:\n\n📲 *${senaCbu}*\n\n⏰ Tenés *60 minutos*. Si no se recibe, el turno queda libre.`;
            await wpp.sendText(wppShopId, client_phone, msgCliente + cancelLine, {
              template: { name: 'filo_reserva_sena', params: [client_name, shopData.name, dateFormatted, time_start, '$' + Number(senaAmount || 0).toLocaleString('es-AR'), senaCbu] } });
            console.log(`[booking] WPP seña enviada OK a ${client_phone} via shop ${wppShopId}`);
          } catch(e) { console.error('[booking] WPP seña error:', e.message); }
        })();
      } else {
        console.log(`[booking] sin client_phone — no se envía WPP seña`);
      }
    } else {
      // Notificaciones por WhatsApp en segundo plano: con el ritmo anti-baneo cada envío
      // espera su turno, y el cliente que reserva no tiene que esperarlo.
      (async () => {
      // Notificar al profesional
      if (shopData.phone) {
        const msg = `🔔 *Nueva reserva online*\n\n👤 ${client_name}${client_phone ? '\n📱 ' + client_phone : ''}\n✂️ ${svcName || 'Sin servicio'}\n📅 ${dateFormatted} a las *${time_start}*`;
        // Apagado por defecto: suele ser el mismo número conectado (mensaje a sí mismo) y la reserva
        // ya llega como notificación en FILO. Se puede activar en Configuración → WhatsApp.
        try { await wpp.sendText(wppShopId, shopData.phone, msg, { category: 'owner_notice' }); } catch(e) { if (e.code !== 'AUTO_DISABLED') console.error('Error notificando al profesional:', e.message); }
      }
      // Notificar al cliente que su reserva fue recibida
      if (client_phone) {
        try {
          const { generateMessage } = require('../services/ai');
          let msg = await generateMessage(shopData.id, 'reserva_recibida', {
            clientName: client_name,
            shopName: shopData.name,
            fecha: dateFormatted,
            hora: time_start,
            serviceName: svcName || null,
          });
          if (!msg) msg = require('../services/msgVariants').bookingText({ nombre: client_name, shop: shopData.name, fecha: dateFormatted, hora: time_start, servicio: svcName || null });
          await wpp.sendText(wppShopId, client_phone, msg + cancelLine, { category: 'booking_confirm',
            template: { name: 'filo_reserva_recibida', params: [client_name, shopData.name, dateFormatted, time_start] } });
        } catch (e) {
          if (e.code !== 'AUTO_DISABLED') console.error('Error notificando al cliente:', e.message);
        }
      }
      })().catch(() => {});
    }

    const dateLabel = new Date(date + 'T12:00:00').toLocaleDateString('es-AR', { weekday:'long', day:'numeric', month:'long' });
    const barberName = _barberId
      ? (await pool.query('SELECT name FROM shops WHERE id=$1', [_barberId]).catch(() => ({ rows: [] }))).rows[0]?.name || null
      : null;
    const chainOut = (chainPlan && chainPlan.length > 1)
      ? chainPlan.map(p => ({ service_name: p.seg.services.map(x => x.name).join(' + '), category: p.seg.cat.name, color: p.seg.cat.color, time_start: hhmmOf(p.from), time_end: hhmmOf(p.to), barber_name: p.barber ? p.barber.name : null }))
      : null;
    res.status(201).json({
      chain: chainOut,
      ok: true,
      redeem: redeemInfo,
      // Pidió canjear un premio pero no se pudo (ya no le alcanzan los puntos o el premio no existe)
      redeem_failed: !!redeem_item_id && !redeemInfo,
      barber_name: barberName,
      manage_token: manageToken(_apptRow.id),
      timezone: shopTz,
      requires_sena: !!requiresSena,
      sena_amount: requiresSena ? senaAmount : null,
      sena_alias: requiresSena ? senaCbu : null,
      message: requiresSena
        ? `Tu reserva fue recibida. Para confirmarla, enviá una seña de $${senaAmount.toLocaleString('es-AR')} al CBU/CVU ${senaCbu} en los próximos 60 minutos.`
        : `Te esperamos el ${dateLabel} a las ${time_start} en ${shopData.name}.`,
      appointment: appt.rows[0]
    });
  } catch (e) {
    console.error('Booking error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Ver / cancelar un turno desde el link que recibe el cliente ──────────────
async function loadManagedAppt(slug, token) {
  const apptId = parseManageToken(token);
  if (!apptId) return null;
  const q = await pool.query(
    `SELECT a.id, a.shop_id, a.client_id, a.service_id, a.service_ids, a.service_name, a.chain_id, a.date::text AS date, a.time_start, a.time_end, a.status, a.barber_id,
            b.name AS barber_name, s.name AS shop_name, s.address AS shop_address, s.parent_enterprise_id
       FROM appointments a
       JOIN shops s ON s.id = a.shop_id
       LEFT JOIN shops b ON b.id = a.barber_id
      WHERE a.id=$1 AND s.booking_slug=$2`,
    [apptId, slug]
  );
  return q.rows[0] || null;
}
async function canCancel(appt) {
  if (!['pending', 'confirmed', 'waiting_sena'].includes(appt.status)) return false;
  const tz = await getShopTz(appt.shop_id);
  const today = shopDate(tz);
  if (appt.date !== today) return appt.date > today;
  return toMin(appt.time_start) > toMin(shopTime(tz));
}
const publicAppt = (a, cancellable) => ({
  service_name: a.service_name, date: a.date, time_start: String(a.time_start).slice(0, 5), time_end: a.time_end ? String(a.time_end).slice(0, 5) : null,
  status: a.status, barber_name: a.barber_name, shop_name: a.shop_name, shop_address: a.shop_address, can_cancel: cancellable,
});

// GET /api/booking/:slug/turno/:token — datos del turno para el link del cliente
router.get('/:slug/turno/:token', publicGetLimiter, async (req, res) => {
  try {
    const appt = await loadManagedAppt(req.params.slug, req.params.token);
    if (!appt) return res.status(404).json({ error: 'No encontramos ese turno.' });
    res.json({ appointment: publicAppt(appt, await canCancel(appt)) });
  } catch (e) {
    console.error('[booking turno]', e.message);
    res.status(500).json({ error: 'No se pudo cargar el turno.' });
  }
});

// POST /api/booking/:slug/turno/:token/cancel — el cliente cancela su turno
router.post('/:slug/turno/:token/cancel', reserveRateLimit, async (req, res) => {
  try {
    const appt = await loadManagedAppt(req.params.slug, req.params.token);
    if (!appt) return res.status(404).json({ error: 'No encontramos ese turno.' });
    if (!(await canCancel(appt))) {
      return res.status(409).json({ error: appt.status === 'cancelled' ? 'Este turno ya estaba cancelado.' : 'Este turno ya no se puede cancelar. Escribile al local.' });
    }
    const upd = await pool.query(
      `UPDATE appointments SET status='cancelled'
        WHERE (id=$1 OR ($2::text IS NOT NULL AND chain_id=$2 AND shop_id=$3)) AND status IN ('pending','confirmed','waiting_sena') RETURNING id`,
      [appt.id, appt.chain_id || null, appt.shop_id]
    );
    if (!upd.rows.length) return res.status(409).json({ error: 'Este turno ya estaba cancelado.' });

    // Devolver el premio canjeado (puntos y stock), igual que cuando lo cancela el local
    try {
      const redQ = await pool.query(
        `SELECT id, client_id, item_id, points_used FROM points_redemptions WHERE appointment_id=$1 AND shop_id=$2 AND status='pending'`,
        [appt.id, appt.shop_id]
      );
      for (const red of redQ.rows) {
        if (red.client_id) await pool.query('UPDATE clients SET points = points + $1 WHERE id=$2 AND shop_id=$3', [red.points_used, red.client_id, appt.shop_id]);
        if (red.item_id) await pool.query('UPDATE points_store SET stock = stock + 1 WHERE id=$1 AND shop_id=$2 AND stock IS NOT NULL', [red.item_id, appt.shop_id]);
        await pool.query(`UPDATE points_redemptions SET status='cancelled' WHERE id=$1`, [red.id]);
      }
    } catch (e) { console.error('[booking cancel] devolución de canje:', e.message); }

    // Avisar al local y al profesional
    try {
      require('../services/sse').emitWithParent(appt.shop_id, appt.parent_enterprise_id, 'appointment.updated', {
        id: appt.id, shop_id: appt.shop_id, status: 'cancelled', date: appt.date, time_start: appt.time_start, barber_id: appt.barber_id,
      });
    } catch (_) {}
    try {
      const recipients = [appt.shop_id];
      if (appt.barber_id) recipients.push(appt.barber_id);
      await require('../services/notifications').createMany(recipients, {
        shopId: appt.shop_id,
        type: 'appointment.cancelled',
        title: 'Turno cancelado por el cliente',
        body: [appt.service_name, `${appt.date} ${String(appt.time_start).slice(0, 5)}`].filter(Boolean).join(' · '),
        icon: '❌',
        link: '/app#agenda',
      });
    } catch (e) { console.error('[booking cancel] notif:', e.message); }

    res.json({ ok: true, appointment: publicAppt({ ...appt, status: 'cancelled' }, false) });
  } catch (e) {
    console.error('[booking cancel]', e.message);
    res.status(500).json({ error: 'No se pudo cancelar el turno.' });
  }
});

// GET /api/booking/:slug/mis-turnos?phone=... — "¿Querés modificar un turno?": los próximos turnos
// de ese número en este local, con el link para cambiarlos o cancelarlos (sin el nombre del cliente)
// Hasta 8 búsquedas cada 10 minutos por IP y local (para que no se puedan probar números en masa)
const _myTurnsAttempts = new Map();
function myTurnsRateLimit(req, res, next) {
  const key = `${(req.ip || 'unknown')}:${req.params.slug}`, now = Date.now();
  let e = _myTurnsAttempts.get(key);
  if (!e || now > e.resetAt) e = { count: 0, resetAt: now + 10 * 60 * 1000 };
  e.count++; _myTurnsAttempts.set(key, e);
  if (_myTurnsAttempts.size > 5000) for (const [k, v] of _myTurnsAttempts) if (now > v.resetAt) _myTurnsAttempts.delete(k);
  if (e.count > 8) { res.set('Retry-After', String(Math.ceil((e.resetAt - now) / 1000))); return res.status(429).json({ error: 'Demasiadas búsquedas. Esperá unos minutos.' }); }
  next();
}
router.get('/:slug/mis-turnos', myTurnsRateLimit, async (req, res) => {
  try {
    const key = phoneKey(req.query.phone);
    if (!key) return res.status(400).json({ error: 'Ingresá un número de WhatsApp válido' });
    const shop = await pool.query('SELECT id FROM shops WHERE booking_slug=$1', [req.params.slug]);
    if (!shop.rows.length) return res.status(404).json({ error: 'Negocio no encontrada' });
    const shopId = shop.rows[0].id;
    const today = shopDate(await getShopTz(shopId));
    const q = await pool.query(
      `SELECT a.id, a.shop_id, a.service_name, a.date::text AS date, a.time_start, a.time_end, a.status, a.barber_id,
              b.name AS barber_name, s.name AS shop_name, s.address AS shop_address
         FROM appointments a
         JOIN clients c ON c.id = a.client_id
         JOIN shops s ON s.id = a.shop_id
         LEFT JOIN shops b ON b.id = a.barber_id
        WHERE a.shop_id=$1 AND c.shop_id=$1 AND ${phoneMatchSql('c.phone', '$2')}
          AND a.date >= $3::date AND a.status IN ('pending','confirmed','waiting_sena')
        ORDER BY a.date, a.time_start
        LIMIT 10`,
      [shopId, key, today]);
    const list = [];
    for (const a of q.rows) {
      const ok = await canCancel(a);
      if (!ok) continue;   // de hoy pero ya empezó
      list.push({ token: manageToken(a.id), ...publicAppt(a, ok) });
    }
    res.json({ appointments: list });
  } catch (e) {
    console.error('[booking mis-turnos]', e.message);
    res.status(500).json({ error: 'No se pudieron buscar tus turnos.' });
  }
});

// POST /api/booking/:slug/turno/:token/reschedule { date, time_start } — el cliente mueve su turno
router.post('/:slug/turno/:token/reschedule', reserveRateLimit, async (req, res) => {
  try {
    const appt = await loadManagedAppt(req.params.slug, req.params.token);
    if (!appt) return res.status(404).json({ error: 'No encontramos ese turno.' });
    if (!(await canCancel(appt))) {
      return res.status(409).json({ error: appt.status === 'cancelled' ? 'Este turno está cancelado. Reservá uno nuevo.' : 'Este turno ya no se puede cambiar. Escribile al local.' });
    }
    const date = String(req.body?.date || ''), time = String(req.body?.time_start || '').slice(0, 5);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return res.status(400).json({ error: 'Elegí día y horario.' });
    if (date === appt.date && time === String(appt.time_start).slice(0, 5)) return res.status(400).json({ error: 'Es el mismo horario que ya tenés.' });

    // Mismo cálculo de horarios libres que ve el cliente (sin contar su propio turno)
    let avail = null, code = 200;
    await availableHandler(
      { params: { slug: req.params.slug }, query: { date, turno: req.params.token, _plan_time: time } },
      { status(c) { code = c; return this; }, json(b) { avail = b; return this; } });
    if (code !== 200 || !avail || !Array.isArray(avail.slots)) return res.status(code === 200 ? 500 : code).json({ error: avail?.error || 'No se pudieron revisar los horarios.' });
    if (!avail.slots.includes(time)) return res.status(409).json({ error: 'Ese horario ya no está disponible. Elegí otro.' });

    const end = toMin(time) + (parseInt(avail.duration) || 30);
    const timeEnd = `${String(Math.floor(end / 60) % 24).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
    // Reserva combinada: se mueve cada tramo (puede cambiar el profesional de cada uno)
    if (appt.chain_id && Array.isArray(avail._plan)) {
      const ch = await pool.query(`SELECT id FROM appointments WHERE chain_id=$1 AND shop_id=$2 AND status IN ('pending','confirmed','waiting_sena') ORDER BY chain_pos`, [appt.chain_id, appt.shop_id]);
      for (let i = 0; i < ch.rows.length && i < avail._plan.length; i++) {
        const p = avail._plan[i];
        await pool.query(
          `UPDATE appointments SET date=$2, time_start=$3, time_end=$4, barber_id=$5, barber_name=(SELECT name FROM shops WHERE id=$5::int), reminder_sent_at=NULL WHERE id=$1`,
          [ch.rows[i].id, date, p.time_start, p.time_end, p.barber_id]);
      }
    }
    const upd = appt.chain_id && Array.isArray(avail._plan) ? { rows: [{ id: appt.id }] } : await pool.query(
      `UPDATE appointments SET date=$2, time_start=$3, time_end=$4, reminder_sent_at=NULL
        WHERE id=$1 AND status IN ('pending','confirmed','waiting_sena') RETURNING id`,
      [appt.id, date, time, timeEnd]);
    if (!upd.rows.length) return res.status(409).json({ error: 'Este turno ya no se puede cambiar. Escribile al local.' });

    const before = `${appt.date} ${String(appt.time_start).slice(0, 5)}`;
    try {
      require('../services/sse').emitWithParent(appt.shop_id, appt.parent_enterprise_id, 'appointment.updated', {
        id: appt.id, shop_id: appt.shop_id, status: appt.status, date, time_start: time, barber_id: appt.barber_id,
      });
    } catch (_) {}
    try {
      const recipients = [appt.shop_id];
      if (appt.barber_id) recipients.push(appt.barber_id);
      await require('../services/notifications').createMany(recipients, {
        shopId: appt.shop_id,
        type: 'appointment.rescheduled',
        title: 'Turno reagendado por el cliente',
        body: [appt.service_name, `${before} → ${date} ${time}`].filter(Boolean).join(' · '),
        icon: '🔁',
        link: '/app#agenda',
      });
    } catch (e) { console.error('[booking reschedule] notif:', e.message); }

    res.json({ ok: true, appointment: publicAppt({ ...appt, date, time_start: time, time_end: timeEnd }, true) });
  } catch (e) {
    console.error('[booking reschedule]', e.message);
    res.status(500).json({ error: 'No se pudo cambiar el turno.' });
  }
});

module.exports = router;
