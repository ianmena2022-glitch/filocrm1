const express = require('express');
const router  = express.Router();
const pool    = require('../db/pool');
const auth    = require('../middleware/auth');
const { getShopTz, shopDate, shopTime } = require('../db/shopTz');
const { normalizeDebtMethod } = require('../services/cashMath');
const crypto  = require('crypto');
const rateLimit = require('express-rate-limit');

// La fila pública no tiene login: se limita cuántas veces se puede anotar una misma conexión
// (evita que alguien llene la fila con nombres falsos y teléfonos ajenos).
const joinLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !!req._totemOk,
  message: { error: 'Demasiados intentos de anotarse. Esperá unos minutos.' },
});
const MAX_WAITING_PER_SHOP = 80;

// ─── Modo tótem: una tablet del local donde la gente se anota al entrar ─────────
// El link del tótem lleva una clave propia del local (?totem=...). Con ella la tablet puede ver la
// lista de espera (solo nombre + inicial del apellido) y anotar a muchas personas seguidas sin
// chocar con el límite por conexión, que está pensado para celulares.
let _totemCol = null;
function ensureTotemColumn() {
  if (!_totemCol) {
    _totemCol = pool.query(`ALTER TABLE shops ADD COLUMN IF NOT EXISTS queue_totem_key VARCHAR(40);
                            ALTER TABLE shops ADD COLUMN IF NOT EXISTS queue_totem_pin VARCHAR(100)`)
      .catch(e => { _totemCol = null; console.warn('[QUEUE] queue_totem_key:', e.message); });
  }
  return _totemCol;
}
// Varios profesionales elegidos: barber_ids (2 o más). Con uno solo se usa barber_id como siempre.
let _multiCol = null;
function ensureMultiBarberColumn() {
  if (!_multiCol) {
    _multiCol = pool.query('ALTER TABLE queue_entries ADD COLUMN IF NOT EXISTS barber_ids INT[]')
      .catch(e => { _multiCol = null; console.warn('[QUEUE] barber_ids:', e.message); });
  }
  return _multiCol;
}
// Profesionales válidos del local a partir de lo que manda la página (barber_ids o barber_id)
async function cleanBarberChoice(shopId, body) {
  const raw = Array.isArray(body.barber_ids) ? body.barber_ids : (body.barber_id ? [body.barber_id] : []);
  const want = [...new Set(raw.map(x => parseInt(x)).filter(x => x > 0))].slice(0, 20);
  if (!want.length) return { barber_id: null, barber_ids: null };
  const r = await pool.query('SELECT id FROM shops WHERE id = ANY($1) AND parent_shop_id=$2 AND is_barber=TRUE', [want, shopId]);
  const ok = want.filter(id => r.rows.some(x => x.id === id));
  if (ok.length === 1) return { barber_id: ok[0], barber_ids: null };
  if (ok.length > 1)  return { barber_id: null, barber_ids: ok };
  return { barber_id: null, barber_ids: null };
}
// PIN del personal para editar desde el tótem (se guarda con hash, nunca el número)
const hashPin = (shopId, pin) => 'sha256:' + crypto.createHash('sha256').update(`filo-totem:${shopId}:${pin}`).digest('hex');
const totemPinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,           // solo cuentan los PIN incorrectos
  keyGenerator: (req) => 'totempin:' + req.params.slug,
  message: { error: 'Demasiados intentos con PIN incorrecto. Esperá 15 minutos.' },
});
async function totemStaff(req, res) {
  const shop = await totemShop(req.params.slug, req.body?.k);
  if (!shop) { res.status(403).json({ error: 'Link de tótem inválido' }); return null; }
  const pin = String(req.body?.pin || '').trim();
  if (!shop.queue_totem_pin) { res.status(409).json({ error: 'Falta configurar el PIN del personal en FILO → Fila → Tótem', code: 'NO_PIN' }); return null; }
  if (!/^\d{4,8}$/.test(pin) || !sameKey(shop.queue_totem_pin, hashPin(shop.id, pin))) {
    res.status(401).json({ error: 'PIN incorrecto', code: 'BAD_PIN' }); return null;
  }
  return shop;
}
const sameKey = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
};
// Devuelve el local si la clave del tótem es la suya; si no, null
async function totemShop(slug, key) {
  if (typeof key !== 'string' || key.length < 16 || key.length > 40) return null;
  await ensureTotemColumn();
  const r = await pool.query(
    `SELECT id, name, queue_paused, queue_totem_key, queue_totem_pin FROM shops WHERE booking_slug=$1
       AND NOT (COALESCE(is_branch, FALSE) AND subscription_status = 'cancelled')`, [slug]);
  const shop = r.rows[0];
  return shop && sameKey(shop.queue_totem_key, key) ? shop : null;
}
// "Lucas García" → "Lucas G." (la lista del tótem se ve en el local, no muestra apellidos completos)
function shortName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Cliente';
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.` : parts[0];
}
// Marca req._totemOk antes de los límites de /join
async function checkTotem(req, res, next) {
  try { req._totemOk = !!(req.body?.totem && await totemShop(req.params.slug, req.body.totem)); }
  catch (_) { req._totemOk = false; }
  next();
}
// El tótem tiene su propio límite, por local: alcanza para un local lleno y frena un abuso
const totemJoinLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !req._totemOk,
  keyGenerator: (req) => 'totem:' + req.params.slug,
  message: { error: 'Se anotaron demasiadas personas seguidas. Esperá unos minutos.' },
});

// Cada lugar en la fila tiene una clave privada que solo conoce el celular que se anotó:
// sin ella no se puede ver el nombre ni sacar a nadie de la fila.
let _queueTokenCol = null;
function ensureQueueTokenColumn() {
  if (!_queueTokenCol) {
    _queueTokenCol = pool.query('ALTER TABLE queue_entries ADD COLUMN IF NOT EXISTS public_token VARCHAR(40)')
      .catch(e => { _queueTokenCol = null; console.warn('[QUEUE] public_token:', e.message); });
  }
  return _queueTokenCol;
}
const tokenOk = (entryToken, given) => !entryToken || (typeof given === 'string' && given === entryToken);

// El vínculo cliente de la fila → turno se crea solo si la columna todavía no existe (idempotente)
let _queueApptCol = null;
function ensureQueueApptColumn() {
  if (!_queueApptCol) {
    _queueApptCol = pool.query('ALTER TABLE queue_entries ADD COLUMN IF NOT EXISTS appointment_id INT REFERENCES appointments(id) ON DELETE SET NULL')
      .catch(e => { _queueApptCol = null; console.warn('[QUEUE] appointment_id:', e.message); });
  }
  return _queueApptCol;
}

// Al llamar a un cliente de la fila se crea su turno (confirmado, "fila virtual") para que
// aparezca en la agenda del dueño/cajera y se pueda cobrar desde ahí. El profesional puede
// seguir cobrándolo desde su pantalla: /complete reutiliza este mismo turno.
async function createQueueAppointment(shopId, entry, barberId) {
  const tz = await getShopTz(shopId);
  const localDate = shopDate(tz);
  const localTime = shopTime(tz);
  const finalBarberId = barberId || entry.barber_id || null;

  let barberName = null, barberPct = null;
  if (finalBarberId) {
    const b = await pool.query('SELECT name, barber_commission_pct FROM shops WHERE id=$1', [finalBarberId]);
    barberName = b.rows[0]?.name || null;
    barberPct  = b.rows[0]?.barber_commission_pct != null ? parseInt(b.rows[0].barber_commission_pct) : null;
  }

  let svc = null;
  if (entry.service_name) {
    const r = await pool.query(
      'SELECT id, cost, commission_pct, duration_minutes FROM services WHERE shop_id=$1 AND LOWER(name)=LOWER($2) LIMIT 1',
      [shopId, entry.service_name]
    );
    svc = r.rows[0] || null;
  }
  const pct = !finalBarberId ? 0
    : (svc && svc.commission_pct !== null && svc.commission_pct !== undefined) ? parseInt(svc.commission_pct)
    : (barberPct != null ? barberPct : 50);

  const [h, m] = localTime.split(':').map(Number);
  const end = new Date(2000, 0, 1, h, m + ((svc && svc.duration_minutes) || 30));
  const timeEnd = `${String(end.getHours()).padStart(2, '0')}:${String(end.getMinutes()).padStart(2, '0')}`;

  const ins = await pool.query(
    `INSERT INTO appointments
       (shop_id, client_id, client_name, service_id, service_name, price, cost, date, time_start, time_end,
        barber_id, barber_name, commission_pct, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE((SELECT name FROM shops WHERE id = $11::int), $12),$13,'confirmed')
     RETURNING id`,
    [shopId, entry.client_id || null, entry.client_name, svc ? svc.id : null, entry.service_name || 'Fila virtual',
     parseFloat(entry.price) || 0, svc ? (parseFloat(svc.cost) || 0) : 0, localDate, localTime, timeEnd,
     finalBarberId, barberName, pct]
  );
  const apptId = ins.rows[0].id;
  await pool.query('UPDATE queue_entries SET appointment_id=$1 WHERE id=$2', [apptId, entry.id]);
  if (entry.any_barber) {
    await pool.query('UPDATE appointments SET any_barber=TRUE WHERE id=$1', [apptId]).catch(() => {});
  }
  try {
    require('../services/sse').emitShop(shopId, 'appointment.updated', { id: apptId, shop_id: shopId, status: 'confirmed', date: localDate, time_start: localTime, barber_id: finalBarberId }).catch(() => {});
  } catch (_) {}
  return apptId;
}

// ─── Cálculo de la espera de un cliente de la fila ───────────────────────────
// Simula a cada profesional con lo que ya tiene: el cliente que está atendiendo, sus turnos
// agendados de hoy y la gente de la fila que le toca antes. Así, si elegí a un profesional que
// está atendiendo y tiene un turno después, no me dice "sos el siguiente".
const toMin = (hhmm) => { const [h, m] = String(hhmm || '00:00').split(':').map(Number); return h * 60 + (m || 0); };

async function computeWaitInfo(shopId, entry) {
  const tz = await getShopTz(shopId);
  const today = shopDate(tz);
  const now = toMin(shopTime(tz));

  await ensureMultiBarberColumn();
  const [barbersQ, aheadQ, calledQ, apptQ, avgQ] = await Promise.all([
    pool.query('SELECT id FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE', [shopId]),
    pool.query(`SELECT id, barber_id, barber_ids FROM queue_entries WHERE shop_id=$1 AND status='waiting' AND id < $2 ORDER BY id`, [shopId, entry.id]),
    pool.query(`SELECT barber_id, called_at FROM queue_entries WHERE shop_id=$1 AND status='called'`, [shopId]),
    // Turnos agendados de hoy sin cobrar (los de la fila ya están contados como "llamados")
    pool.query(
      `SELECT a.barber_id, a.time_start::text AS ts, a.time_end::text AS te FROM appointments a
        WHERE a.shop_id=$1 AND a.date=$2::date AND a.status IN ('pending','confirmed')
          AND NOT EXISTS (SELECT 1 FROM queue_entries q WHERE q.appointment_id = a.id)
        ORDER BY a.time_start`, [shopId, today]).catch(() => ({ rows: [] })),
    pool.query(
      `SELECT AVG(EXTRACT(EPOCH FROM (served_at - called_at))/60) AS avg_min FROM queue_entries
        WHERE shop_id=$1 AND status='served' AND called_at IS NOT NULL AND served_at > NOW() - INTERVAL '4 hours'`, [shopId]),
  ]);

  // Duración de cada atención: lo que vienen tardando hoy (entre 10 y 60 min); si no hay datos, 25
  const obs = avgQ.rows[0]?.avg_min != null ? parseFloat(avgQ.rows[0].avg_min) : null;
  const dur = obs && obs > 0 ? Math.min(Math.max(Math.round(obs), 10), 60) : 25;

  // Un "carril" por profesional (sin profesionales: uno solo, el del local)
  const lanes = {};
  const ids = barbersQ.rows.map(r => r.id);
  const keyOf = (barberId) => (ids.length ? barberId : 'local');
  (ids.length ? ids : ['local']).forEach(id => { lanes[id] = { free: now, appts: [] }; });

  // Quien está en el sillón
  for (const c of calledQ.rows) {
    const lane = lanes[keyOf(c.barber_id)];
    if (!lane) continue;
    let calledMin = now;
    if (c.called_at) {
      const t = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(c.called_at));
      calledMin = toMin(t);
    }
    lane.free = Math.max(lane.free, calledMin + dur, now + 5);
  }
  // Trabajo acumulado de cada profesional (turnos del día y de la semana, sin cancelados): un turno
  // sin profesional asignado se le suma al que menos trabajo tiene, igual que "cualquier profesional"
  const load = {};
  if (ids.length) {
    const lq = await pool.query(
      `SELECT barber_id, COUNT(*) FILTER (WHERE date = $2::date) AS d, COUNT(*) AS w
         FROM appointments
        WHERE shop_id=$1 AND barber_id IS NOT NULL AND status NOT IN ('cancelled','noshow')
          AND date BETWEEN $2::date - 6 AND $2::date
        GROUP BY barber_id`, [shopId, today]).catch(() => ({ rows: [] }));
    ids.forEach(id => { load[id] = { d: 0, w: 0 }; });
    lq.rows.forEach(r => { if (load[r.barber_id]) load[r.barber_id] = { d: parseInt(r.d), w: parseInt(r.w) }; });
  }
  const leastLoaded = () => ids.slice().sort((x, y) => (load[x].d - load[y].d) || (load[x].w - load[y].w) || (x - y))[0];

  // Turnos agendados
  for (const a of apptQ.rows) {
    let lane = lanes[keyOf(a.barber_id)];
    if (!lane && ids.length && !a.barber_id) {
      const who = leastLoaded();
      lane = lanes[who];
      load[who].d++; load[who].w++;
    }
    if (!lane) continue;
    const s = toMin(a.ts), e = a.te ? toMin(a.te) : s + 30;
    if (e <= now) continue;                       // ya pasó (no vino / quedó sin cobrar)
    if (s <= now) { lane.free = Math.max(lane.free, e); continue; } // lo está atendiendo ahora
    lane.appts.push({ s, e, used: false });
  }

  // Ubicar una atención en un carril: los turnos agendados que se pisan van primero
  const place = (lane, commit) => {
    let start = lane.free, apptsBefore = 0;
    const used = [];
    for (const a of lane.appts) {
      if (a.used) continue;
      if (a.s < start + dur) { start = Math.max(start, a.s) + (a.e - a.s); apptsBefore++; used.push(a); }
    }
    if (commit) { used.forEach(a => { a.used = true; }); lane.free = start + dur; }
    return { start, apptsBefore };
  };
  // barberId: uno elegido · set: varios elegidos (el que se libere primero) · nada: cualquiera
  const bestLane = (barberId, set) => {
    if (barberId && lanes[keyOf(barberId)]) return lanes[keyOf(barberId)];
    const pool_ = (Array.isArray(set) && set.length ? set.map(id => lanes[keyOf(id)]).filter(Boolean) : []);
    let best = null, bestStart = Infinity;
    for (const lane of (pool_.length ? pool_ : Object.values(lanes))) {
      const { start } = place(lane, false);
      if (start < bestStart) { bestStart = start; best = lane; }
    }
    return best;
  };

  // Los que están antes en la fila. Si elegí a un profesional, solo me demoran los suyos
  // (el profesional llama primero a los que lo eligieron a él).
  // Con varios elegidos, me demoran los que eligieron a alguno de ellos (solo o entre varios).
  const mine = entry.barber_id && lanes[keyOf(entry.barber_id)];
  const mySet = !mine && Array.isArray(entry.barber_ids) && entry.barber_ids.length ? entry.barber_ids : null;
  const picks = (r) => (r.barber_id ? [r.barber_id] : (Array.isArray(r.barber_ids) ? r.barber_ids : []));
  const relevant = mine ? aheadQ.rows.filter(r => picks(r).includes(entry.barber_id))
                 : mySet ? aheadQ.rows.filter(r => picks(r).some(id => mySet.includes(id)))
                 : aheadQ.rows;
  const starts = [];
  for (const r of relevant) {
    const lane = bestLane(r.barber_id, r.barber_ids);
    const res = place(lane, true);
    lane.apptsServed = (lane.apptsServed || 0) + res.apptsBefore;
    starts.push(res.start);
  }
  const finalLane = bestLane(mine ? entry.barber_id : null, mySet);
  const me = place(finalLane, false);
  // Turnos agendados que ese profesional atiende antes que yo
  const apptsAhead = (finalLane.apptsServed || 0) + me.apptsBefore;

  // Gente de la fila que se atiende antes que yo (con "cualquiera", los que esperan a otro
  // profesional que se libera después no cuentan)
  const queueAhead = starts.filter(t => t <= me.start).length;
  return {
    position: queueAhead + apptsAhead,
    people_ahead: queueAhead + apptsAhead,
    queue_ahead: queueAhead,
    appointments_ahead: apptsAhead,
    estimated_wait_min: Math.max(0, Math.round(me.start - now)),
  };
}

// ─── PUBLIC: join queue ──────────────────────────────────────────────────────
router.post('/:slug/join', checkTotem, joinLimiter, totemJoinLimiter, async (req, res) => {
  try {
    const { slug } = req.params;
    const { service_name } = req.body;
    // Datos públicos: sin < > y con largo acotado
    const cleanTxt = (v, n) => (v == null ? '' : String(v)).replace(/[<>]/g, '').trim().slice(0, n);
    const name  = cleanTxt(req.body.name, 100);
    const phone = cleanTxt(req.body.phone, 30);

    if (!name) {
      return res.status(400).json({ error: 'El nombre es obligatorio' });
    }

    // Find shop
    const shopRes = await pool.query(
      `SELECT id, name, booking_slug, queue_paused FROM shops WHERE booking_slug=$1
         AND NOT (COALESCE(is_branch, FALSE) AND subscription_status = 'cancelled')`,
      [slug]
    );
    if (!shopRes.rows.length) {
      return res.status(404).json({ error: 'Negocio no encontrada' });
    }
    const shop = shopRes.rows[0];

    // Check paused (una cuenta vencida tampoco toma gente en la fila)
    const { shopHasAccess } = require('../services/shopAccess');
    if (shop.queue_paused || !(await shopHasAccess(shop.id))) {
      return res.status(423).json({ error: 'La fila está pausada', paused: true });
    }

    // Fila llena
    const waitingCnt = await pool.query(`SELECT COUNT(*)::int AS n FROM queue_entries WHERE shop_id=$1 AND status='waiting'`, [shop.id]);
    if (waitingCnt.rows[0].n >= MAX_WAITING_PER_SHOP) {
      return res.status(429).json({ error: 'La fila está completa en este momento. Probá en un rato.' });
    }

    // Ficha del cliente por número (aunque esté escrito distinto: con 54, 9, guiones…).
    // Un número lo pueden compartir varias personas (papá e hijo): si ya hay fichas con ese número,
    // la página pregunta "¿quién sos?" y vuelve a mandar el pedido con client_choice.
    let clientId = null;
    let resolvedName = name.trim();
    if (phone) {
      const phoneClean = phone.trim();
      const { clientsByPhone, whoIsResponse, readChoice, sameName } = require('../services/phoneMatch');
      const rows = await clientsByPhone(pool, shop.id, phoneClean);
      const choice = readChoice(rows, req.body.client_choice);
      if (choice.pending) return res.status(409).json(whoIsResponse(rows));

      // Misma persona anotada dos veces (el papá y el hijo sí pueden estar a la vez con el mismo número)
      const active = await pool.query(
        `SELECT client_id, client_name FROM queue_entries WHERE shop_id=$1 AND status IN ('waiting','called')
           AND regexp_replace(client_phone, '[^0-9]', '', 'g') = regexp_replace($2, '[^0-9]', '', 'g')`,
        [shop.id, phoneClean]
      );
      const already = choice.client
        ? active.rows.some(e => e.client_id === choice.client.id)
        : active.rows.some(e => sameName(e.client_name, resolvedName));
      if (already) return res.status(409).json({ error: 'Ya estás anotado en la fila.' });

      if (choice.client) {
        clientId    = choice.client.id;
        resolvedName = choice.client.name; // use the stored name for known clients
      } else {
        // Cliente nuevo — crear en la base para que gane puntos y quede en el CRM
        try {
          const created = await pool.query(
            `INSERT INTO clients (shop_id, name, phone, notes)
             VALUES ($1, $2, $3, 'Alta automática desde fila virtual')
             RETURNING id`,
            [shop.id, resolvedName, phoneClean]
          );
          clientId = created.rows[0].id;
          console.log(`[QUEUE] cliente nuevo auto-creado shop=${shop.id} id=${clientId} phone=${phoneClean}`);
        } catch (createErr) {
          // No bloquear el join si falla el alta del cliente (ej: unique constraint race)
          console.error('[QUEUE] no se pudo crear cliente auto:', createErr.message);
        }
      }
    }

    // Profesionales elegidos (ninguno = cualquiera, uno, o varios: lo atiende el primero que se libere)
    await ensureMultiBarberColumn();
    const choice = await cleanBarberChoice(shop.id, req.body);
    const validBarberId = choice.barber_id;

    // Insert entry (con servicio y profesional opcional). Precio no puede ser negativo.
    // El servicio y su precio salen de la lista del local (no del precio que manda la página pública).
    // Si no coincide con ninguno se guarda sin precio y se completa al cobrar.
    let svcName = cleanTxt(service_name, 120) || null;
    let safePrice = 0;
    if (svcName) {
      const svc = await pool.query(
        'SELECT name, price FROM services WHERE shop_id=$1 AND active=TRUE AND lower(name)=lower($2) LIMIT 1',
        [shop.id, svcName]
      );
      if (svc.rows.length) { svcName = svc.rows[0].name; safePrice = Math.max(0, parseFloat(svc.rows[0].price) || 0); }
    }
    await ensureQueueTokenColumn();
    const publicToken = crypto.randomBytes(16).toString('hex');
    const insertRes = await pool.query(
      `INSERT INTO queue_entries (shop_id, client_name, client_phone, client_id, status, service_name, price, barber_id, barber_ids, public_token)
       VALUES ($1, $2, $3, $4, 'waiting', $5, $6, $7, $8, $9) RETURNING id`,
      [shop.id, resolvedName, phone || null, clientId, svcName, safePrice, validBarberId, choice.barber_ids, publicToken]
    );
    const entry_id = insertRes.rows[0].id;
    // Eligió "cualquier profesional" pudiendo elegir (hay 2+ profesionales): puede sumar el bonus de puntos
    if (!validBarberId && !choice.barber_ids) {
      try {
        const nb = await pool.query('SELECT COUNT(*)::int AS n FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE', [shop.id]);
        if (nb.rows[0].n > 1) {
          await require('../services/anyBarberBonus').ensureBonusSchema();
          await pool.query('UPDATE queue_entries SET any_barber=TRUE WHERE id=$1', [entry_id]);
        }
      } catch (e) { console.warn('[QUEUE] any_barber:', e.message); }
    }

    // Posición y espera reales: tiene en cuenta el profesional elegido, a quién está atendiendo
    // y sus turnos agendados (antes contaba solo la gente anotada antes en todo el local)
    const info = await computeWaitInfo(shop.id, { id: entry_id, barber_id: validBarberId, barber_ids: choice.barber_ids });

    return res.json({
      entry_id,
      token: publicToken,
      client_name: name.trim(),
      ...info,
      shop_name: shop.name
    });
  } catch (e) {
    console.error('queue join error', e);
    return res.status(500).json({ error: 'Error interno' });
  }
});

// ─── PUBLIC: status ──────────────────────────────────────────────────────────
router.get('/:slug/status', async (req, res) => {
  try {
    const { slug } = req.params;
    const { entry_id, t } = req.query;

    // Find shop
    const shopRes = await pool.query(
      `SELECT id, name, booking_slug, queue_paused FROM shops WHERE booking_slug=$1
         AND NOT (COALESCE(is_branch, FALSE) AND subscription_status = 'cancelled')`,
      [slug]
    );
    if (!shopRes.rows.length) {
      return res.status(404).json({ error: 'Negocio no encontrada' });
    }
    const shop = shopRes.rows[0];

    if (!entry_id) {
      // Cuenta vencida: la fila se muestra pausada
      const { shopHasAccess } = require('../services/shopAccess');
      return res.json({ shop_name: shop.name, queue_paused: shop.queue_paused || !(await shopHasAccess(shop.id)) });
    }

    // Get entry
    await ensureQueueTokenColumn();
    await ensureMultiBarberColumn();
    const entryRes = await pool.query(
      `SELECT id, client_name, status, created_at, called_at, public_token, barber_id, barber_ids
       FROM queue_entries WHERE id=$1 AND shop_id=$2`,
      [parseInt(entry_id) || 0, shop.id]
    );
    if (!entryRes.rows.length || !tokenOk(entryRes.rows[0].public_token, t)) {
      return res.status(404).json({ error: 'Entrada no encontrada' });
    }
    const entry = entryRes.rows[0];

    // Special status responses
    if (entry.status === 'called') {
      return res.json({
        status: 'called',
        message: '¡Es tu turno! Andá para el negocio 💈'
      });
    }
    if (entry.status === 'served') {
      return res.json({ status: 'served' });
    }
    if (entry.status === 'left') {
      return res.json({ status: 'left' });
    }

    // waiting — posición y espera reales (profesional elegido, su cliente actual y sus turnos)
    const info = await computeWaitInfo(shop.id, entry);

    return res.json({
      entry_id: entry.id,
      status: entry.status,
      ...info,
      client_name: entry.client_name,
      shop_name: shop.name,
      queue_paused: shop.queue_paused
    });
  } catch (e) {
    console.error('queue status error', e);
    return res.status(500).json({ error: 'Error interno' });
  }
});

// ─── PUBLIC: get services for a shop (used by fila.html) ────────────────────
// ─── PUBLIC: list barbers for the barber selector in fila ────────────────────
router.get('/:slug/barbers', async (req, res) => {
  try {
    const shopRes = await pool.query(
      'SELECT id FROM shops WHERE booking_slug=$1', [req.params.slug]
    );
    if (!shopRes.rows.length) return res.json([]);
    const bRes = await pool.query(
      `SELECT id, name, barber_color FROM shops
        WHERE parent_shop_id=$1 AND is_barber=TRUE
        ORDER BY name ASC`,
      [shopRes.rows[0].id]
    );
    res.json(bRes.rows);
  } catch(e) { res.status(500).json([]); }
});

// ─── PUBLIC: bonus de puntos por elegir "cualquier profesional" ─────────────
router.get('/:slug/any-bonus', async (req, res) => {
  try {
    const shopRes = await pool.query('SELECT id FROM shops WHERE booking_slug=$1', [req.params.slug]);
    if (!shopRes.rows.length) return res.json({ pct: 0 });
    const nb = await pool.query('SELECT COUNT(*)::int AS n FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE', [shopRes.rows[0].id]);
    const cfg = await require('../services/anyBarberBonus').getBonusConfig(shopRes.rows[0].id);
    res.json({ pct: (cfg.enabled && nb.rows[0].n > 1) ? cfg.pct : 0 });
  } catch (e) { res.json({ pct: 0 }); }
});

router.get('/:slug/services', async (req, res) => {
  try {
    const shopRes = await pool.query(
      'SELECT id FROM shops WHERE booking_slug=$1', [req.params.slug]
    );
    if (!shopRes.rows.length) return res.json([]);
    const svcRes = await pool.query(
      'SELECT id, name, price, duration_minutes FROM services WHERE shop_id=$1 AND active=true ORDER BY sort_order NULLS LAST, name ASC',
      [shopRes.rows[0].id]
    );
    res.json(svcRes.rows);
  } catch(e) { res.status(500).json([]); }
});

// ─── TÓTEM: lista de espera en orden de llegada (solo con la clave del tótem) ──
router.get('/:slug/totem', async (req, res) => {
  try {
    const shop = await totemShop(req.params.slug, req.query.k);
    if (!shop) return res.status(403).json({ error: 'Link de tótem inválido' });
    await ensureMultiBarberColumn();
    const { shopHasAccess } = require('../services/shopAccess');
    const [list, access] = await Promise.all([
      pool.query(
        `SELECT q.id, q.client_name, q.status, q.service_name, b.name AS barber_name,
                (SELECT string_agg(x.name, ' o ' ORDER BY x.name) FROM shops x WHERE x.id = ANY(q.barber_ids)) AS barber_names
           FROM queue_entries q LEFT JOIN shops b ON b.id = q.barber_id
          WHERE q.shop_id=$1 AND q.status IN ('waiting','called')
          ORDER BY q.created_at ASC, q.id ASC`, [shop.id]),
      shopHasAccess(shop.id),
    ]);
    // Espera estimada para alguien que se anota ahora (sin profesional elegido)
    const info = await computeWaitInfo(shop.id, { id: 2147483647, barber_id: null });
    res.json({
      shop_name: shop.name,
      queue_paused: !!shop.queue_paused || !access,
      entries: list.rows.map(e => ({
        id: e.id,
        name: shortName(e.client_name),
        status: e.status,
        service_name: e.service_name || null,
        barber_name: e.barber_name || e.barber_names || null,
      })),
      estimated_wait_min: info.estimated_wait_min || 0,
      can_edit: !!shop.queue_totem_pin,
    });
  } catch (e) {
    console.error('queue totem error', e);
    res.status(500).json({ error: 'Error interno' });
  }
});

// ─── TÓTEM + PIN del personal: ver y editar a los anotados ───────────────────
// Datos completos de los que esperan (nombre entero, servicio y profesionales) para editarlos
router.post('/:slug/totem/entries', totemPinLimiter, async (req, res) => {
  try {
    const shop = await totemStaff(req, res);
    if (!shop) return;
    await ensureMultiBarberColumn();
    const r = await pool.query(
      `SELECT id, client_name, service_name, barber_id, barber_ids FROM queue_entries
        WHERE shop_id=$1 AND status='waiting' ORDER BY created_at ASC, id ASC`, [shop.id]);
    res.json({ entries: r.rows.map(e => ({
      id: e.id, name: e.client_name, service_name: e.service_name || '',
      barber_ids: e.barber_id ? [e.barber_id] : (e.barber_ids || []),
    })) });
  } catch (e) {
    console.error('queue totem entries error', e);
    res.status(500).json({ error: 'Error interno' });
  }
});

// Cambiar nombre, servicio o profesionales de un anotado, o sacarlo de la fila
router.post('/:slug/totem/edit', totemPinLimiter, async (req, res) => {
  try {
    const shop = await totemStaff(req, res);
    if (!shop) return;
    await ensureMultiBarberColumn();
    const id = parseInt(req.body.entry_id);
    const cur = await pool.query(`SELECT id, status FROM queue_entries WHERE id=$1 AND shop_id=$2`, [id || 0, shop.id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'No se encontró a esa persona en la fila' });
    if (cur.rows[0].status !== 'waiting') return res.status(409).json({ error: 'Esa persona ya fue llamada: editala desde FILO' });

    if (req.body.remove) {
      await pool.query(`UPDATE queue_entries SET status='left' WHERE id=$1 AND status='waiting'`, [id]);
      return res.json({ ok: true, removed: true });
    }
    const cleanTxt = (v, n) => (v == null ? '' : String(v)).replace(/[<>]/g, '').trim().slice(0, n);
    const name = cleanTxt(req.body.name, 100);
    if (!name) return res.status(400).json({ error: 'El nombre es obligatorio' });
    // Servicio y precio salen de la lista del local
    let svcName = cleanTxt(req.body.service_name, 120) || null, price = 0;
    if (svcName) {
      const svc = await pool.query('SELECT name, price FROM services WHERE shop_id=$1 AND active=TRUE AND lower(name)=lower($2) LIMIT 1', [shop.id, svcName]);
      if (svc.rows.length) { svcName = svc.rows[0].name; price = Math.max(0, parseFloat(svc.rows[0].price) || 0); }
      else svcName = null;
    }
    const choice = await cleanBarberChoice(shop.id, { barber_ids: Array.isArray(req.body.barber_ids) ? req.body.barber_ids : [] });
    const upd = await pool.query(
      `UPDATE queue_entries SET client_name=$1, service_name=$2, price=$3, barber_id=$4, barber_ids=$5
        WHERE id=$6 AND status='waiting' RETURNING id`,
      [name, svcName, price, choice.barber_id, choice.barber_ids, id]);
    if (!upd.rows.length) return res.status(409).json({ error: 'Esa persona ya fue llamada: editala desde FILO' });
    // El bonus de puntos es solo para quien deja "cualquier profesional"
    try {
      const nb = await pool.query('SELECT COUNT(*)::int AS n FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE', [shop.id]);
      await require('../services/anyBarberBonus').ensureBonusSchema();
      await pool.query('UPDATE queue_entries SET any_barber=$1 WHERE id=$2',
        [!choice.barber_id && !choice.barber_ids && nb.rows[0].n > 1, id]);
    } catch (e) { console.warn('[QUEUE] any_barber (tótem):', e.message); }
    res.json({ ok: true });
  } catch (e) {
    console.error('queue totem edit error', e);
    res.status(500).json({ error: 'Error interno' });
  }
});

// ─── PUBLIC: leave queue ─────────────────────────────────────────────────────
router.post('/:slug/leave', async (req, res) => {
  try {
    const { entry_id, token } = req.body;
    if (!entry_id) return res.status(400).json({ error: 'entry_id requerido' });
    const shopRes = await pool.query('SELECT id FROM shops WHERE booking_slug=$1', [req.params.slug]);
    if (!shopRes.rows.length) return res.status(404).json({ error: 'Negocio no encontrada' });
    await ensureQueueTokenColumn();
    await ensureQueueApptColumn();
    // Solo quien se anotó (tiene la clave) puede salir; las entradas viejas sin clave siguen funcionando
    const left = await pool.query(
      `UPDATE queue_entries SET status='left'
        WHERE id=$1 AND shop_id=$2 AND status IN ('waiting','called')
          AND (public_token IS NULL OR public_token = $3)
        RETURNING appointment_id`,
      [parseInt(entry_id) || 0, shopRes.rows[0].id, typeof token === 'string' ? token : '']
    );
    if (!left.rows.length) return res.status(404).json({ error: 'Entrada no encontrada' });
    // Si ya lo habían llamado, su turno "fila virtual" sin cobrar se cancela
    if (left.rows[0].appointment_id) {
      await pool.query(`UPDATE appointments SET status='cancelled' WHERE id=$1 AND status IN ('pending','confirmed')`,
        [left.rows[0].appointment_id]).catch(() => {});
    }
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error interno' }); }
});

// ─── Helper: si el usuario es un profesional, usar parent_shop_id ───────────────
async function resolveShopId(authShopId) {
  const r = await pool.query('SELECT parent_shop_id FROM shops WHERE id=$1', [authShopId]);
  return r.rows[0]?.parent_shop_id || authShopId;
}

// ─── PROTECTED: link del tótem (solo el dueño) ──────────────────────────────
// GET devuelve la clave (la crea la primera vez); POST /rotate genera una nueva y el link viejo deja de andar
async function totemKeyResponse(req, res, rotate) {
  try {
    if (req.isBarber) return res.status(403).json({ error: 'Solo el dueño puede configurar el tótem' });
    const shopId = await resolveShopId(req.shopId);
    await ensureTotemColumn();
    const cur = await pool.query('SELECT queue_totem_key, queue_totem_pin, booking_slug FROM shops WHERE id=$1', [shopId]);
    let key = cur.rows[0]?.queue_totem_key;
    if (!key || rotate) {
      key = crypto.randomBytes(16).toString('hex');
      await pool.query('UPDATE shops SET queue_totem_key=$1 WHERE id=$2', [key, shopId]);
    }
    res.json({ key, slug: cur.rows[0]?.booking_slug || '', has_pin: !!cur.rows[0]?.queue_totem_pin });
  } catch (e) {
    console.error('queue totem-key error', e);
    res.status(500).json({ error: 'Error interno' });
  }
}
router.get('/totem-key', auth, (req, res) => totemKeyResponse(req, res, false));
router.post('/totem-key/rotate', auth, (req, res) => totemKeyResponse(req, res, true));
// PIN del personal para editar a los anotados desde el tótem (4 a 8 números; vacío = sin edición)
router.put('/totem-pin', auth, async (req, res) => {
  try {
    if (req.isBarber) return res.status(403).json({ error: 'Solo el dueño puede configurar el tótem' });
    const shopId = await resolveShopId(req.shopId);
    const pin = String(req.body?.pin ?? '').trim();
    if (pin && !/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: 'El PIN tiene que tener entre 4 y 8 números' });
    await ensureTotemColumn();
    await pool.query('UPDATE shops SET queue_totem_pin=$1 WHERE id=$2', [pin ? hashPin(shopId, pin) : null, shopId]);
    res.json({ ok: true, has_pin: !!pin });
  } catch (e) {
    console.error('queue totem-pin error', e);
    res.status(500).json({ error: 'Error interno' });
  }
});

// ─── PROTECTED: get queue ────────────────────────────────────────────────────
// El dueño ve toda la fila. El profesional también ve toda la fila (con la marca de a quién espera
// cada cliente), pero los turnos de hoy son los suyos + los sin asignar, y los teléfonos de los
// clientes que eligieron a otro profesional no se muestran.
router.get('/', auth, async (req, res) => {
  try {
    const shopId = await resolveShopId(req.shopId);
    await ensureMultiBarberColumn();

    // Consultas independientes en paralelo (antes eran 8 viajes a la base uno tras otro)
    const [shopRes, callerRes, shopTz] = await Promise.all([
      pool.query('SELECT queue_paused, booking_slug, name FROM shops WHERE id=$1', [shopId]),
      pool.query('SELECT is_barber FROM shops WHERE id=$1', [req.shopId]),
      getShopTz(shopId),
    ]);
    const shop = shopRes.rows[0] || {};
    const callerIsBarber = callerRes.rows[0]?.is_barber || false;

    // Auto-generar booking_slug si no existe (así el QR de la fila siempre funciona)
    if (!shop.booking_slug) {
      const generated = (shop.name || 'barberia')
        .toLowerCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40) + '-' + shopId;
      await pool.query('UPDATE shops SET booking_slug=$1 WHERE id=$2 AND (booking_slug IS NULL OR booking_slug = \'\')', [generated, shopId]);
      shop.booking_slug = generated;
    }

    const apptBarberFilter = callerIsBarber ? 'AND (barber_id = $3 OR barber_id IS NULL)' : '';
    const apptParams = callerIsBarber ? [shopId, shopTz, req.shopId] : [shopId, shopTz];
    // "Atendidos hoy": del profesional si es un profesional, del local si es el dueño; el día corta a medianoche del local
    const servedBarberFilter = callerIsBarber ? 'AND barber_id = $3' : '';
    const servedParams = callerIsBarber ? [shopId, shopTz, req.shopId] : [shopId, shopTz];

    const [entriesRes, avgRes, servedRes, apptRes] = await Promise.all([
      // entries (waiting + called)
      pool.query(
        `SELECT q.id, q.client_name, q.client_phone, q.status, q.created_at, q.called_at,
                q.service_name, q.price, q.barber_id, q.barber_ids,
                COALESCE(b.name, (SELECT string_agg(x.name, ' o ' ORDER BY x.name) FROM shops x WHERE x.id = ANY(q.barber_ids))) AS barber_name,
                EXTRACT(EPOCH FROM (NOW() - q.created_at))/60 AS minutes_waiting
         FROM queue_entries q
         LEFT JOIN shops b ON b.id = q.barber_id
         WHERE q.shop_id=$1 AND q.status IN ('waiting','called')
         ORDER BY q.created_at ASC`,
        [shopId]
      ),
      // avg wait
      pool.query(
        `SELECT AVG(EXTRACT(EPOCH FROM (served_at - called_at))/60) AS avg_min
         FROM queue_entries
         WHERE shop_id=$1 AND status='served' AND served_at > NOW() - INTERVAL '4 hours'`,
        [shopId]
      ),
      // served today
      pool.query(
        `SELECT COUNT(*)::int AS cnt FROM queue_entries
         WHERE shop_id=$1 AND status='served'
           AND (served_at AT TIME ZONE $2)::date = (NOW() AT TIME ZONE $2)::date ${servedBarberFilter}`,
        servedParams
      ),
      // Today's appointments (for hybrid view) — date in shop timezone
      pool.query(
        `SELECT id, client_name, service_name, price, time_start, barber_name, barber_id, status, commission_pct
         FROM appointments
         WHERE shop_id=$1
           AND date = (NOW() AT TIME ZONE $2)::DATE
           AND status IN ('pending','confirmed') ${apptBarberFilter}
         ORDER BY time_start ASC`,
        apptParams
      ),
    ]);

    const avg_wait_min = avgRes.rows[0].avg_min != null
      ? parseFloat(avgRes.rows[0].avg_min)
      : null;

    // Un profesional no ve el teléfono de los clientes que eligieron a otro profesional
    const entries = callerIsBarber
      ? entriesRes.rows.map(e => {
          const others = e.barber_id ? e.barber_id !== req.shopId
                       : (Array.isArray(e.barber_ids) && e.barber_ids.length ? !e.barber_ids.includes(req.shopId) : false);
          return others ? { ...e, client_phone: null } : e;
        })
      : entriesRes.rows;

    return res.json({
      paused: shop.queue_paused || false,
      shop_slug: shop.booking_slug || '',
      entries,
      avg_wait_min,
      served_today: servedRes.rows[0].cnt,
      appointments_today: apptRes.rows
    });
  } catch (e) {
    console.error('queue GET error', e);
    return res.status(500).json({ error: 'Error interno' });
  }
});

// ─── PROTECTED: call next ────────────────────────────────────────────────────
router.post('/next', auth, async (req, res) => {
  try {
    const shopId = await resolveShopId(req.shopId);

    // Get shop name
    const shopRes = await pool.query('SELECT name FROM shops WHERE id=$1', [shopId]);
    const shopName = shopRes.rows[0]?.name || 'el negocio';

    // Si el que llama es profesional: priorizar entries asignadas a él, después "cualquier profesional" (NULL)
    const callerRes = await pool.query('SELECT is_barber FROM shops WHERE id=$1', [req.shopId]);
    const isBarber = callerRes.rows[0]?.is_barber || false;

    // El dueño/cajera puede llamar para un profesional en particular (elige quién atiende) o sin profesional
    let forBarberId = isBarber ? req.shopId : null;
    if (!isBarber && req.body && req.body.barber_id) {
      const bChk = await pool.query(
        'SELECT id FROM shops WHERE id=$1 AND parent_shop_id=$2 AND is_barber=TRUE',
        [parseInt(req.body.barber_id), shopId]
      );
      if (!bChk.rows.length) return res.status(400).json({ error: 'Profesional inválido para este local' });
      forBarberId = bChk.rows[0].id;
    }

    // Para un profesional: primero los que lo eligieron a él, después los "cualquiera".
    // Sin profesional: el primero que llegó.
    // Los que lo eligieron entre varios cuentan como suyos; "cualquiera" = sin ninguno elegido.
    await ensureMultiBarberColumn();
    const entryQuery = forBarberId
      ? `SELECT * FROM queue_entries
         WHERE shop_id=$1 AND status='waiting'
           AND (barber_id = $2 OR (barber_id IS NULL AND (barber_ids IS NULL OR cardinality(barber_ids) = 0 OR $2 = ANY(barber_ids))))
         ORDER BY (barber_id IS NULL AND (barber_ids IS NULL OR cardinality(barber_ids) = 0)) ASC, created_at ASC LIMIT 1`
      : `SELECT * FROM queue_entries
         WHERE shop_id=$1 AND status='waiting'
         ORDER BY created_at ASC LIMIT 1`;
    const entryParams = forBarberId ? [shopId, forBarberId] : [shopId];

    const entryRes = await pool.query(entryQuery, entryParams);
    if (!entryRes.rows.length) {
      return res.json({ ok: false, message: forBarberId && !isBarber ? 'No hay nadie en la fila para ese profesional' : 'No hay nadie en la fila para vos' });
    }
    const entry = entryRes.rows[0];

    const assignedBarberId = forBarberId;
    // UPDATE condicional: si dos personas llaman a la vez, solo una se queda con el cliente
    const claimed = await pool.query(
      `UPDATE queue_entries SET status='called', called_at=NOW(), barber_id=COALESCE(barber_id,$1)
        WHERE id=$2 AND status='waiting' RETURNING id`,
      [assignedBarberId, entry.id]
    );
    if (!claimed.rows.length) {
      return res.json({ ok: false, message: 'Ese cliente ya fue llamado. Probá de nuevo.' });
    }
    // Turno "fila virtual" en la agenda para poder cobrarlo desde el panel principal
    try {
      await ensureQueueApptColumn();
      await createQueueAppointment(shopId, entry, assignedBarberId);
    } catch (apptErr) {
      console.error('[QUEUE] no se pudo crear el turno de la fila (no frena el llamado):', apptErr.message);
    }

    // Count remaining waiting
    const remainRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM queue_entries
       WHERE shop_id=$1 AND status='waiting'`,
      [shopId]
    );
    const remaining = remainRes.rows[0].cnt;

    // avg wait for message
    const avgRes = await pool.query(
      `SELECT AVG(EXTRACT(EPOCH FROM (served_at - called_at))/60) AS avg_min
       FROM queue_entries
       WHERE shop_id=$1 AND status='served' AND served_at > NOW() - INTERVAL '4 hours'`,
      [shopId]
    );
    const avg = avgRes.rows[0].avg_min != null
      ? Math.round(parseFloat(avgRes.rows[0].avg_min))
      : 15;

    // Send WhatsApp non-blocking
    if (entry.client_phone) {
      // A quien se llama le toca ahora (antes, si quedaba gente en la fila, le decía "quedan N antes que vos")
      const msg = `¡Hola ${entry.client_name}! *Es tu turno* en ${shopName} 💈\n¡Vení ahora, te estamos esperando! ✂️`;
      try {
        const wpp = require('../services/whatsapp');
        wpp.sendText(shopId, entry.client_phone, msg, { category: 'queue_call',
          template: { name: 'filo_fila_tu_turno', params: [entry.client_name, shopName] } }).catch(() => {});
      } catch (e) {
        // non-blocking, ignore
      }
    }

    return res.json({ ok: true, entry, remaining });
  } catch (e) {
    console.error('queue next error', e);
    return res.status(500).json({ error: 'Error interno' });
  }
});

// ─── PROTECTED: mark served ──────────────────────────────────────────────────
router.post('/serve/:id', auth, async (req, res) => {
  try {
    const shopId = await resolveShopId(req.shopId);
    await pool.query(
      `UPDATE queue_entries SET status='served', served_at=NOW()
       WHERE id=$1 AND shop_id=$2`,
      [req.params.id, shopId]
    );
    return res.json({ ok: true });
  } catch (e) {
    console.error('queue serve error', e);
    return res.status(500).json({ error: 'Error interno' });
  }
});

// ─── PROTECTED: complete walk-in with payment (hybrid) ──────────────────────
// Todo el cobro va en UNA transacción: o queda registrado completo (turno cobrado, cliente
// atendido, deuda, comisión, puntos) o no queda nada y el cliente se puede volver a cobrar.
// Antes, si el servidor se cortaba a mitad de camino (p.ej. un deploy), el cliente podía
// quedar "atendido" sin cobro registrado.
router.post('/complete/:id', auth, async (req, res) => {
  let db = null, began = false;
  try {
    const shopId = await resolveShopId(req.shopId);
    const { price, cost, service_name, service_id, payment_method: rawPaymentMethod, tip, barber_id, commission_pct, client_name } = req.body;

    // ── Lecturas previas (fuera de la transacción) ──
    const payment_method = await normalizeDebtMethod([shopId], rawPaymentMethod);
    const p = parseFloat(price) || 0;
    const t = parseFloat(tip) || 0;
    let pct = parseInt(commission_pct) || 50;
    let svcPctSet = false;
    const c = parseFloat(cost) || 0;
    const svcIdInt = service_id && !Number.isNaN(parseInt(service_id)) ? parseInt(service_id) : null;
    if (svcIdInt) {
      const svcRes = await pool.query('SELECT commission_pct FROM services WHERE id=$1 AND shop_id=$2', [svcIdInt, shopId]);
      if (svcRes.rows.length && svcRes.rows[0].commission_pct !== null && svcRes.rows[0].commission_pct !== undefined) {
        pct = parseInt(svcRes.rows[0].commission_pct);
        svcPctSet = true;
      }
    }
    const tz = await getShopTz(shopId);
    const localDate = shopDate(tz);
    const localTime = shopTime(tz);
    const shopData = (await pool.query('SELECT points_per_peso, wpp_connected, booking_slug FROM shops WHERE id=$1', [shopId])).rows[0];
    const ab = require('../services/anyBarberBonus');
    const bonusCfg = await ab.getBonusConfig(shopId);
    const tipMethod = (t > 0 && req.body.tip_method) ? String(req.body.tip_method).trim() : null;

    // ── Transacción ──
    db = await pool.connect();
    await db.query('BEGIN'); began = true;

    // Tomar al cliente de la fila con candado: dos cobros a la vez → uno solo
    const entryRes = await db.query('SELECT * FROM queue_entries WHERE id=$1 AND shop_id=$2 FOR UPDATE', [req.params.id, shopId]);
    if (!entryRes.rows.length) { await db.query('ROLLBACK'); began = false; return res.status(404).json({ error: 'No encontrado' }); }
    const entry = entryRes.rows[0];
    if (entry.status === 'served') {
      await db.query('ROLLBACK'); began = false;
      return res.json({ ok: true, appointment_id: entry.appointment_id || null, already_completed: true });
    }

    // Si cobra un profesional, el corte es suyo (o del profesional al que ya estaba asignado). El dueño
    // puede elegir otro profesional, pero tiene que ser de este local.
    let finalBarberId = req.isBarber ? (entry.barber_id || req.shopId) : (barber_id || entry.barber_id || null);
    let barberName = null;
    if (finalBarberId) {
      const bRes = await db.query(
        'SELECT name, barber_commission_pct FROM shops WHERE id=$1 AND parent_shop_id=$2 AND is_barber=TRUE',
        [parseInt(finalBarberId), shopId]
      );
      if (bRes.rows.length) {
        barberName = bRes.rows[0].name;
        // Comisión: la del servicio si tiene una propia; si no, la que el dueño le configuró al profesional
        // (no la que manda la pantalla, que puede estar desactualizada)
        if (!svcPctSet) pct = bRes.rows[0].barber_commission_pct != null ? parseInt(bRes.rows[0].barber_commission_pct) : 50;
      } else {
        finalBarberId = null;
      }
    }
    const finalClientId   = entry.client_id || null;
    const finalClientName = client_name || entry.client_name;

    // Si al llamarlo ya se creó su turno ("fila virtual"), se cobra ESE turno en vez de crear otro.
    // Si la cajera ya lo cobró desde la agenda, no se cobra dos veces.
    let apptId = null;
    if (entry.appointment_id) {
      const ex = await db.query('SELECT id, status FROM appointments WHERE id=$1 AND shop_id=$2 FOR UPDATE', [entry.appointment_id, shopId]);
      if (ex.rows.length) {
        if (ex.rows[0].status === 'completed') {
          await db.query(`UPDATE queue_entries SET status='served', served_at=COALESCE(served_at, NOW()) WHERE id=$1`, [entry.id]);
          await db.query('COMMIT'); began = false;
          return res.json({ ok: true, appointment_id: ex.rows[0].id, already_completed: true });
        }
        if (['pending', 'confirmed'].includes(ex.rows[0].status)) {
          await db.query(
            `UPDATE appointments SET client_name=$1, service_id=COALESCE($2::int, service_id), service_name=$3, price=$4, cost=$5,
                    barber_id=$6, barber_name=$7, commission_pct=$8, payment_method=$9, tip=$10, status='completed'
              WHERE id=$11 AND shop_id=$12`,
            [finalClientName, svcIdInt, service_name || 'Walk-in', p, c,
             finalBarberId, barberName, pct, payment_method || 'cash', t, ex.rows[0].id, shopId]
          );
          apptId = ex.rows[0].id;
        }
      }
    }
    if (!apptId) {
      const apptRes = await db.query(
        `INSERT INTO appointments
           (shop_id, client_id, client_name, service_name, price, cost, date, time_start,
            barber_id, barber_name, commission_pct, payment_method, tip, status)
         VALUES ($1,$13,$2,$3,$4,$5,$11,$12,$6,COALESCE((SELECT name FROM shops WHERE id = $6::int), $7),$8,$9,$10,'completed')
         RETURNING id`,
        [shopId, finalClientName, service_name || 'Walk-in', p, c,
         finalBarberId, barberName, pct, payment_method || 'cash', t, localDate, localTime, finalClientId]
      );
      apptId = apptRes.rows[0].id;
    }

    if (tipMethod) {
      await db.query('SAVEPOINT tm');
      try { await db.query('UPDATE appointments SET tip_method=$1 WHERE id=$2', [tipMethod, apptId]); await db.query('RELEASE SAVEPOINT tm'); }
      catch (_) { await db.query('ROLLBACK TO SAVEPOINT tm'); } // tolerante si la migración 045 no corrió aún
    }

    // Cliente atendido
    await db.query(
      `UPDATE queue_entries
       SET status='served', served_at=NOW(),
           service_name=$1, price=$2, payment_method=$3, tip=$4,
           barber_id=$5, appointment_id=$6
       WHERE id=$7`,
      [service_name, p, payment_method, t, finalBarberId, apptId, entry.id]
    );

    // Comisión si hay profesional y precio
    if (finalBarberId && p > 0) {
      await db.query(
        `INSERT INTO commission_splits
           (shop_id, barber_id, appointment_id, total_price, barber_pct, barber_amount, owner_amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [shopId, finalBarberId, apptId, p, pct, p * pct / 100, p * (100 - pct) / 100]
      );
    }

    // Fiado → deuda
    if (payment_method === 'debt') {
      await db.query(
        `INSERT INTO client_debts (shop_id, client_id, client_name, appointment_id, amount, description)
         SELECT $1::int, $5::int, $2::text, $3::int, $4::numeric, 'Walk-in — fiado'
          WHERE NOT EXISTS (SELECT 1 FROM client_debts WHERE appointment_id=$3::int AND paid=FALSE)`,
        [shopId, finalClientName, apptId, p, finalClientId]
      );
    }

    // Puntos + estadísticas del cliente
    let pointsEarned = 0, client = null;
    if (finalClientId && p > 0) {
      const pointsPerPeso = parseFloat(shopData?.points_per_peso || 0.01);
      const basePoints = Math.floor(p * pointsPerPeso);
      // Bonus por "cualquier profesional" (la marca puede venir de la fila o del turno)
      const bonus = entry.any_barber ? ab.bonusPoints(basePoints, bonusCfg) : 0;
      if (bonus > 0) await db.query('UPDATE appointments SET bonus_points=$1, any_barber=TRUE WHERE id=$2', [bonus, apptId]);
      pointsEarned = basePoints + bonus;
      const updatedClient = await db.query(
        `UPDATE clients SET
           total_visits = total_visits + 1,
           total_spent  = total_spent  + $1,
           last_visit   = $2,
           points       = points       + $3
         WHERE id=$4
         RETURNING id, name, phone, points`,
        [p, localDate, pointsEarned, finalClientId]
      );
      client = updatedClient.rows[0] || null;
    }

    await db.query('COMMIT'); began = false;

    // ── Después de registrar: avisos (no afectan el cobro) ──
    try { require('../services/sse').emitShop(shopId, 'appointment.updated', { id: apptId, shop_id: shopId, status: 'completed' }).catch(() => {}); } catch (_) {}
    if (client?.phone && shopData?.wpp_connected && pointsEarned > 0) {
      try {
        const wpp = require('../services/whatsapp');
        // Sin link (menos riesgo de que WhatsApp lo tome como spam)
        const msg = `✅ ¡Gracias ${client.name}! Sumaste *${pointsEarned} puntos* en tu visita de hoy.\n🎯 Total acumulado: *${client.points} puntos*`;
        wpp.sendText(shopId, client.phone, msg, { category: 'thanks' }).catch(() => {});
      } catch (_) {}
    }

    return res.json({ ok: true, appointment_id: apptId });
  } catch (e) {
    if (began && db) { try { await db.query('ROLLBACK'); } catch (_) {} }
    console.error('queue complete error:', e.message, e.stack);
    return res.status(500).json({ error: 'No se pudo registrar el cobro. Intentá de nuevo.' });
  } finally {
    if (db) db.release();
  }
});

// ─── PROTECTED: remove from queue ───────────────────────────────────────────
router.post('/remove/:id', auth, async (req, res) => {
  try {
    const shopId = await resolveShopId(req.shopId);
    // Si ya tenía su turno de "fila virtual" sin cobrar, también se cancela para que no quede colgado en la agenda
    await pool.query(
      `UPDATE appointments SET status='cancelled'
        WHERE shop_id=$2 AND status IN ('pending','confirmed')
          AND id IN (SELECT appointment_id FROM queue_entries WHERE id=$1 AND shop_id=$2 AND appointment_id IS NOT NULL)`,
      [req.params.id, shopId]
    ).catch(() => {});
    await pool.query(
      `UPDATE queue_entries SET status='left' WHERE id=$1 AND shop_id=$2`,
      [req.params.id, shopId]
    );
    return res.json({ ok: true });
  } catch (e) {
    console.error('queue remove error', e);
    return res.status(500).json({ error: 'Error interno' });
  }
});

// ─── PROTECTED: toggle pause ─────────────────────────────────────────────────
router.post('/pause', auth, async (req, res) => {
  try {
    const shopId = await resolveShopId(req.shopId);
    const result = await pool.query(
      `UPDATE shops SET queue_paused = NOT queue_paused WHERE id=$1 RETURNING queue_paused`,
      [shopId]
    );
    return res.json({ paused: result.rows[0].queue_paused });
  } catch (e) {
    console.error('queue pause error', e);
    return res.status(500).json({ error: 'Error interno' });
  }
});

// ─── PROTECTED: clear queue ──────────────────────────────────────────────────
router.delete('/', auth, async (req, res) => {
  try {
    const shopId = await resolveShopId(req.shopId);
    await pool.query(
      `UPDATE appointments SET status='cancelled'
        WHERE shop_id=$1 AND status IN ('pending','confirmed')
          AND id IN (SELECT appointment_id FROM queue_entries WHERE shop_id=$1 AND status='called' AND appointment_id IS NOT NULL)`,
      [shopId]
    ).catch(() => {});
    await pool.query(
      `UPDATE queue_entries SET status='left'
       WHERE shop_id=$1 AND status IN ('waiting','called')`,
      [shopId]
    );
    return res.json({ ok: true });
  } catch (e) {
    console.error('queue clear error', e);
    return res.status(500).json({ error: 'Error interno' });
  }
});

module.exports = router;
