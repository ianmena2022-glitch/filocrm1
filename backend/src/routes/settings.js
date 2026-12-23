const router = require('express').Router();
const bcrypt = require('bcryptjs');
const pool   = require('../db/pool');
const { issuePinPass, checkOwnerPin, samePct } = require('../services/ownerPin');
const auth   = require('../middleware/auth');
const wpp    = require('../services/whatsapp');

function ownerOnly(req, res, next) {
  if (req.isBarber) return res.status(403).json({ error: 'Solo el dueño puede hacer esto' });
  next();
}

// GET/PUT /api/settings/wpp-auto — mensajes automáticos de WhatsApp que manda el local
router.get('/wpp-auto', auth, ownerOnly, async (req, res) => {
  try {
    const prefs = await wpp.getAutoPrefs(req.shopId);
    const r = await pool.query(`SELECT to_jsonb(s)->>'wpp_banned_at' AS banned_at, to_jsonb(s)->>'wpp_careful_until' AS careful_until, to_jsonb(s)->>'reminder_minutes' AS reminder_minutes FROM shops s WHERE id=$1`, [req.shopId]);
    const careful = r.rows[0]?.careful_until && new Date(r.rows[0].careful_until) > new Date() ? r.rows[0].careful_until : null;
    // Historial de bloqueos y espera antes de poder reconectar (si el servicio aún no lo tiene, sin datos)
    const hold = await wpp.banHold(req.shopId).catch(() => null);
    res.json({
      prefs, banned_at: r.rows[0]?.banned_at || null, careful_until: careful, reminder_minutes: parseInt(r.rows[0]?.reminder_minutes) || 120,
      ban_count: hold?.count || 0, hold_until: hold?.until || null, careful_cap: hold?.carefulCap || 40, careful_strict: !!hold?.strict,
      warmup: hold?.warmup || null, warmup_days: hold?.warmupDays || 14,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/wpp-auto', auth, ownerOnly, async (req, res) => {
  try { res.json({ prefs: await wpp.setAutoPrefs(req.shopId, req.body?.prefs || {}) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/settings/reminder-minutes { minutes } — cuánto antes del turno sale el recordatorio
// (de 20 minutos a 1 día)
router.put('/reminder-minutes', auth, ownerOnly, async (req, res) => {
  const minutes = Math.round(Number(req.body?.minutes));
  if (!Number.isFinite(minutes) || minutes < 20 || minutes > 1440) {
    return res.status(400).json({ error: 'Elegí entre 20 minutos y 1 día (24 horas) antes del turno' });
  }
  try {
    await pool.query('UPDATE shops SET reminder_minutes=$1 WHERE id=$2', [minutes, req.shopId]);
    res.json({ ok: true, minutes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET/PUT /api/settings/any-barber-bonus — bonus de puntos por elegir "cualquier profesional"
router.get('/any-barber-bonus', auth, ownerOnly, async (req, res) => {
  try {
    const { ensureBonusSchema, clampPct } = require('../services/anyBarberBonus');
    await ensureBonusSchema();
    const r = await pool.query('SELECT any_barber_bonus_enabled, any_barber_bonus_pct FROM shops WHERE id=$1', [req.shopId]);
    res.json({ enabled: !!r.rows[0]?.any_barber_bonus_enabled, pct: clampPct(r.rows[0]?.any_barber_bonus_pct) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/any-barber-bonus', auth, ownerOnly, async (req, res) => {
  try {
    const { ensureBonusSchema, clampPct } = require('../services/anyBarberBonus');
    await ensureBonusSchema();
    const enabled = req.body.enabled === true;
    const pct = clampPct(req.body.pct);
    await pool.query('UPDATE shops SET any_barber_bonus_enabled=$1, any_barber_bonus_pct=$2 WHERE id=$3', [enabled, pct, req.shopId]);
    res.json({ ok: true, enabled, pct });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Horario de ejemplo que guarda el CRM si el dueño nunca lo tocó (DEFAULT_SCHEDULE en crm.html)
const ONB_DEFAULT_SCHEDULE = {
  lunes: [true, '09:00', '20:00'], martes: [true, '09:00', '20:00'], miercoles: [true, '09:00', '20:00'],
  jueves: [true, '09:00', '20:00'], viernes: [true, '09:00', '20:00'], sabado: [true, '09:00', '14:00'],
  domingo: [false, '09:00', '14:00'],
};
function isDefaultSchedule(raw) {
  let s; try { s = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return false; }
  if (!s || typeof s !== 'object') return false;
  return Object.entries(ONB_DEFAULT_SCHEDULE).every(([day, [active, start, end]]) => {
    const d = s[day]; if (!d) return false;
    const ranges = Array.isArray(d.ranges) ? d.ranges : [{ start: d.start, end: d.end }];
    if (!!d.active !== active) return false;
    if (!active) return true;   // día cerrado: el rango no importa
    return ranges.length === 1 && ranges[0].start === start && ranges[0].end === end;
  });
}

// GET /api/settings/onboarding — checklist de primeros pasos de una cuenta nueva.
// Cada paso se marca solo, mirando los datos reales de la cuenta.
router.get('/onboarding', auth, async (req, res) => {
  if (req.isBarber) return res.json({ applies: false });
  try {
    const r = await pool.query(
      `SELECT s.created_at, s.city, s.address, s.schedule, s.wpp_connected, s.booking_slug,
              COALESCE(s.is_enterprise_owner, FALSE) AS is_enterprise_owner,
              -- Servicios propios: alguno distinto de los 4 que se crean de ejemplo al registrarse
              (SELECT COUNT(*)::int FROM services sv WHERE sv.shop_id = s.id AND sv.active = TRUE
                 AND (sv.name, sv.price) NOT IN (('Corte de cabello',12000),('Corte + barba',16000),('Barba',8000),('Corte + lavado',14000))
              ) AS own_services,
              EXISTS (SELECT 1 FROM notifications n WHERE n.recipient_shop_id = s.id AND n.type = 'appointment.created') AS online_booking
         FROM shops s WHERE s.id = $1`,
      [req.shopId]
    );
    const s = r.rows[0];
    if (!s || s.is_enterprise_owner) return res.json({ applies: false });
    const days = Math.floor((Date.now() - new Date(s.created_at).getTime()) / 86400000);
    res.json({
      applies: true,
      account_days: days,
      slug: s.booking_slug || null,
      steps: {
        local:    !!(String(s.city || '').trim() && String(s.address || '').trim()),
        // Distinto del de ejemplo; si es igual, el CRM lo marca cuando el dueño abre Horarios y guarda
        schedule: !!s.schedule && !isDefaultSchedule(s.schedule),
        schedule_saved: !!s.schedule,
        services: s.own_services > 0,
        whatsapp: !!s.wpp_connected,
        online:   !!s.online_booking,
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/settings
router.get('/', auth, async (req, res) => {
  async function doSelect(includeNotifPrefs) {
    const cols = `id, name, email, phone, city, address, calendly_url,
              service_radius_km, churn_days, wpp_connected, logo_url, msg_templates, booking_slug, membership_plans, schedule, home_service, allow_barber_choice, closed_days, special_hours, barber_closed_days, barber_special_hours,
              sena_enabled, sena_pct, sena_alias, sena_payment_method, timezone, slot_interval_minutes,
              revenue_pin_enabled, revenue_pin_locked, social_links${includeNotifPrefs ? ', notification_prefs' : ''}`;
    try { await ensurePinLockCol(); } catch (_) {}
    return pool.query(`SELECT ${cols} FROM shops WHERE id=$1`, [req.shopId]);
  }
  try {
    let result;
    try { result = await doSelect(true); }
    catch(e) {
      // Fallback si la columna notification_prefs no existe aún (migración 041 pendiente)
      if (/notification_prefs/i.test(e.message)) {
        console.warn('[settings] notification_prefs no existe aún — fallback. Correr migration 041.');
        result = await doSelect(false);
      } else throw e;
    }
    if (!result.rows.length) return res.status(404).json({ error: 'Shop no encontrado' });
    res.json(result.rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/settings/special-hours — { special_hours: { "YYYY-MM-DD": [{ start, end }] } }
// Horarios especiales por fecha (reemplazan al semanal ese día). Se descartan fechas pasadas y franjas inválidas.
router.put('/special-hours', auth, ownerOnly, async (req, res) => {
  const raw = req.body?.special_hours;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return res.status(400).json({ error: 'Formato inválido' });
  const hhmm = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
  const toM = (v) => { const [h, m] = String(v).split(':').map(Number); return h * 60 + m; };
  try {
    const { getShopTz, shopDate } = require('../db/shopTz');
    const today = shopDate(await getShopTz(req.shopId));
    const clean = {};
    for (const [date, ranges] of Object.entries(raw).slice(0, 200)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || !Array.isArray(ranges)) continue;
      const ok = ranges.slice(0, 6).filter(r => r && hhmm(r.start) && hhmm(r.end) && toM(r.end) > toM(r.start))
        .map(r => ({ start: r.start, end: r.end }))
        .sort((a, b) => toM(a.start) - toM(b.start));
      // Sin superposiciones entre franjas
      if (ok.some((r, i) => i > 0 && toM(r.start) < toM(ok[i - 1].end))) {
        return res.status(400).json({ error: `Las franjas del ${date.split('-').reverse().join('/')} se superponen` });
      }
      if (ok.length) clean[date] = ok;
    }
    await pool.query('UPDATE shops SET special_hours=$1::jsonb WHERE id=$2', [JSON.stringify(clean), req.shopId]);
    res.json({ ok: true, special_hours: clean });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/settings/barber-days — { barber_closed_days: { fecha: [ids] }, barber_special_hours: { fecha: { id: [{start,end}] } } }
// Días libres y horarios especiales de profesionales puntuales. Solo profesionales de este local; se descartan fechas pasadas.
router.put('/barber-days', auth, ownerOnly, async (req, res) => {
  const hhmm = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
  const toM = (v) => { const [h, m] = String(v).split(':').map(Number); return h * 60 + m; };
  const isObj = (o) => o && typeof o === 'object' && !Array.isArray(o);
  try {
    const { getShopTz, shopDate } = require('../db/shopTz');
    const today = shopDate(await getShopTz(req.shopId));
    const me = await pool.query('SELECT parent_enterprise_id FROM shops WHERE id=$1', [req.shopId]);
    const owners = [req.shopId, me.rows[0]?.parent_enterprise_id].filter(Boolean);
    const bq = await pool.query('SELECT id FROM shops WHERE is_barber=TRUE AND parent_shop_id = ANY($1::int[])', [owners]);
    const valid = new Set(bq.rows.map(r => String(r.id)));
    const okDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today;
    const closed = {};
    for (const [d, ids] of Object.entries(isObj(req.body?.barber_closed_days) ? req.body.barber_closed_days : {}).slice(0, 400)) {
      if (!okDate(d) || !Array.isArray(ids)) continue;
      const list = [...new Set(ids.map(String))].filter(id => valid.has(id)).map(Number);
      if (list.length) closed[d] = list;
    }
    const special = {};
    for (const [d, byBarber] of Object.entries(isObj(req.body?.barber_special_hours) ? req.body.barber_special_hours : {}).slice(0, 400)) {
      if (!okDate(d) || !isObj(byBarber)) continue;
      for (const [id, ranges] of Object.entries(byBarber)) {
        if (!valid.has(String(id)) || !Array.isArray(ranges)) continue;
        const ok = ranges.slice(0, 6).filter(r => r && hhmm(r.start) && hhmm(r.end) && toM(r.end) > toM(r.start))
          .map(r => ({ start: r.start, end: r.end })).sort((a, b) => toM(a.start) - toM(b.start));
        if (ok.some((r, i) => i > 0 && toM(r.start) < toM(ok[i - 1].end))) {
          return res.status(400).json({ error: `Las franjas del ${d.split('-').reverse().join('/')} se superponen` });
        }
        if (ok.length) (special[d] = special[d] || {})[String(id)] = ok;
      }
    }
    await pool.query('UPDATE shops SET barber_closed_days=$1::jsonb, barber_special_hours=$2::jsonb WHERE id=$3',
      [JSON.stringify(closed), JSON.stringify(special), req.shopId]);
    res.json({ ok: true, barber_closed_days: closed, barber_special_hours: special });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/settings
router.put('/', auth, async (req, res) => {
  const { name, phone, city, address, service_radius_km, churn_days, msg_templates, commission_enabled, membership_plans, filo_plan, schedule, home_service, allow_barber_choice, closed_days, sena_enabled, sena_pct, sena_alias, sena_payment_method, timezone, slot_interval_minutes, booking_slug, social_links, notification_prefs } = req.body;

  // Sanitizar notification_prefs: solo claves bool conocidas
  let notifPrefsJson = null;
  if (notification_prefs && typeof notification_prefs === 'object') {
    const allowed = ['toasts','inapp','push','trial','wpp_alerts','sse_live'];
    const clean = {};
    for (const k of allowed) {
      if (typeof notification_prefs[k] === 'boolean') clean[k] = notification_prefs[k];
    }
    notifPrefsJson = JSON.stringify(clean);
  }

  // Sanitizar social_links: solo claves conocidas, values string trim
  let socialJson = null;
  if (social_links && typeof social_links === 'object') {
    const allowed = ['instagram','facebook','tiktok','website','youtube','whatsapp','x','maps','review'];
    const clean = {};
    for (const k of allowed) {
      const v = social_links[k];
      if (typeof v === 'string') {
        const t = v.trim().slice(0, 500);
        if (t) clean[k] = t;
      }
    }
    socialJson = JSON.stringify(clean);
  }

  try {
    // Resolver booking_slug: usar el que mande el cliente (sanitizado) o autogenerar si no hay
    const existingSlug = await pool.query('SELECT booking_slug FROM shops WHERE id=$1', [req.shopId]);
    let slug = existingSlug.rows[0]?.booking_slug;

    if (booking_slug !== undefined && booking_slug !== null && String(booking_slug).trim() !== '') {
      // Sanitizar: solo [a-z0-9-], 3..60 chars
      const clean = String(booking_slug).toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 60);
      if (clean.length < 3) return res.status(400).json({ error: 'El slug debe tener al menos 3 caracteres v\u00e1lidos (a-z, 0-9, -)' });
      if (clean !== slug) {
        const dup = await pool.query('SELECT 1 FROM shops WHERE booking_slug=$1 AND id<>$2', [clean, req.shopId]);
        if (dup.rows.length) return res.status(409).json({ error: 'Ese link ya est\u00e1 en uso por otra barber\u00eda' });
        slug = clean;
      }
    } else if (!slug && name) {
      slug = name.toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40) + '-' + req.shopId;
    }

    // Asegurar slug actualizado en el mismo UPDATE
    const result = await pool.query(
      `UPDATE shops SET
         name=COALESCE($1, name),
         phone=COALESCE($2, phone),
         city=COALESCE($3, city),
         address=COALESCE($4, address),
         service_radius_km=COALESCE($5, service_radius_km),
         churn_days=COALESCE($6, churn_days),
         msg_templates=COALESCE($7, msg_templates),
         booking_slug=COALESCE($8, booking_slug),
         commission_enabled=COALESCE($9, commission_enabled),
         membership_plans=COALESCE($10, membership_plans),
         filo_plan=COALESCE($11, filo_plan),
         schedule=COALESCE($12, schedule),
         home_service=COALESCE($13, home_service),
         allow_barber_choice=COALESCE($14, allow_barber_choice),
         closed_days=COALESCE($15, closed_days),
         sena_enabled=COALESCE($17, sena_enabled),
         sena_pct=COALESCE($18, sena_pct),
         sena_alias=COALESCE($19, sena_alias),
         sena_payment_method=COALESCE($20, sena_payment_method),
         timezone=COALESCE($21, timezone),
         slot_interval_minutes=COALESCE($22, slot_interval_minutes),
         social_links=COALESCE($23::jsonb, social_links),
         notification_prefs=COALESCE($24::jsonb, notification_prefs)
       WHERE id=$16
       RETURNING id, name, email, phone, city, address,
                 service_radius_km, churn_days, wpp_connected, msg_templates, booking_slug, commission_enabled, membership_plans, schedule, home_service, allow_barber_choice, closed_days,
                 sena_enabled, sena_pct, sena_alias, sena_payment_method, timezone, slot_interval_minutes, social_links, notification_prefs`,
      [name||null, phone||null, city||null, address||null,
       service_radius_km||null, churn_days||null, msg_templates||null,
       slug, commission_enabled !== undefined ? commission_enabled : null,
       membership_plans||null, filo_plan||null, schedule||null,
       home_service !== undefined ? home_service : null,
       allow_barber_choice !== undefined ? allow_barber_choice : null,
       closed_days !== undefined ? closed_days : null, req.shopId,
       sena_enabled !== undefined ? sena_enabled : null,
       sena_pct !== undefined ? parseInt(sena_pct) : null,
       sena_alias !== undefined ? (sena_alias || null) : null,
       sena_payment_method !== undefined ? (sena_payment_method || null) : null,
       require('../db/shopTz').normalizeTz(timezone),
       slot_interval_minutes !== undefined && slot_interval_minutes !== null ? Math.min(200, Math.max(5, parseInt(slot_interval_minutes) || 30)) : null,
       socialJson,
       notifPrefsJson]
    );
    // Sincronizar sena_cbu desde sena_alias (config de señas)
    if (sena_alias !== undefined && sena_alias) {
      await pool.query('UPDATE shops SET sena_cbu=$1 WHERE id=$2', [sena_alias, req.shopId]);
    }

    // Sincronizar sena_cbu desde mp_cbu del JSON de planes
    if (membership_plans) {
      try {
        const planes = JSON.parse(membership_plans);
        if (planes.mp_cbu) {
          await pool.query('UPDATE shops SET sena_cbu=$1 WHERE id=$2', [planes.mp_cbu, req.shopId]);
        }
      } catch(e) {}
    }

    res.json({ ok: true, shop: result.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── SERVICIOS ─────────────────────────────────────────

router.get('/services', auth, async (req, res) => {
  try {
    // Profesionales usan el shop padre directamente desde el token (sin query extra)
    const effectiveShopId = req.parentShopId || req.shopId;

    const result = await pool.query(
      'SELECT * FROM services WHERE shop_id=$1 AND active=TRUE ORDER BY sort_order NULLS LAST, name',
      [effectiveShopId]
    );
    res.json(result.rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/settings/services/order — guarda el orden en que el negocio arrastró sus servicios
router.put('/services/order', auth, ownerOnly, async (req, res) => {
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(n => parseInt(n)).filter(n => n > 0) : [];
  if (!ids.length || ids.length > 500 || new Set(ids).size !== ids.length) {
    return res.status(400).json({ error: 'Orden inválido' });
  }
  try {
    await pool.query(
      `UPDATE services s SET sort_order = o.ord
       FROM unnest($1::int[]) WITH ORDINALITY AS o(id, ord)
       WHERE s.id = o.id AND s.shop_id = $2`,
      [ids, req.shopId]
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Normaliza commission_pct: null si vacío/null/invalid, sino 0-100 clamped
function parseSvcCommission(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = parseInt(raw);
  if (isNaN(n)) return null;
  return Math.min(100, Math.max(0, n));
}

// ── CATEGORÍAS DE SERVICIOS ──
// Cada categoría: nombre, color, horario semanal (null = el del negocio) y profesionales (vacío = todos).
// "General" (los servicios sin categoría) guarda lo suyo en shops.general_category.
const CAT_DAYS = ['lunes','martes','miercoles','jueves','viernes','sabado','domingo'];
function cleanCategory(body) {
  const hhmm = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
  const name = String(body.name || '').trim().slice(0, 60);
  const color = /^#[0-9a-fA-F]{6}$/.test(String(body.color || '')) ? body.color : '#FFD100';
  let schedule = null;
  if (body.schedule && typeof body.schedule === 'object') {
    schedule = {};
    for (const d of CAT_DAYS) {
      const day = body.schedule[d] || {};
      const ranges = (Array.isArray(day.ranges) ? day.ranges : []).filter(r => r && hhmm(r.start) && hhmm(r.end) && r.end > r.start).slice(0, 4).map(r => ({ start: r.start, end: r.end }));
      schedule[d] = { active: !!day.active && ranges.length > 0, ranges: ranges.length ? ranges : [{ start: '09:00', end: '18:00' }] };
    }
  }
  const barber_ids = Array.isArray(body.barber_ids) ? [...new Set(body.barber_ids.map(n => parseInt(n)).filter(n => n > 0))].slice(0, 200) : [];
  return { name, color, schedule, barber_ids };
}
async function validBarberIds(shopId, ids) {
  if (!ids.length) return [];
  const me = await pool.query('SELECT parent_enterprise_id FROM shops WHERE id=$1', [shopId]);
  const owners = [shopId, me.rows[0] && me.rows[0].parent_enterprise_id].filter(Boolean);
  const q = await pool.query('SELECT id FROM shops WHERE is_barber=TRUE AND parent_shop_id = ANY($1::int[]) AND id = ANY($2::int[])', [owners, ids]);
  return q.rows.map(r => r.id);
}

router.get('/categories', auth, async (req, res) => {
  try {
    const shopId = req.parentShopId || req.shopId;
    const [cats, sh] = await Promise.all([
      pool.query('SELECT id, name, color, schedule, barber_ids, sort_order FROM service_categories WHERE shop_id=$1 AND active=TRUE ORDER BY sort_order NULLS LAST, id', [shopId]),
      pool.query('SELECT general_category FROM shops WHERE id=$1', [shopId]),
    ]);
    const g = sh.rows[0] && sh.rows[0].general_category || {};
    res.json({
      general: { id: null, name: g.name || 'General', color: g.color || '#FFD100', schedule: g.schedule || null, barber_ids: g.barber_ids || [] },
      categories: cats.rows.map(c => ({ ...c, barber_ids: c.barber_ids || [] })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/categories', auth, ownerOnly, async (req, res) => {
  const c = cleanCategory(req.body || {});
  if (!c.name) return res.status(400).json({ error: 'Poné un nombre para la categoría' });
  try {
    const n = await pool.query('SELECT COUNT(*)::int AS n FROM service_categories WHERE shop_id=$1 AND active=TRUE', [req.shopId]);
    if (n.rows[0].n >= 30) return res.status(400).json({ error: 'Llegaste al máximo de categorías' });
    const ids = await validBarberIds(req.shopId, c.barber_ids);
    const r = await pool.query(
      `INSERT INTO service_categories (shop_id, name, color, schedule, barber_ids, sort_order)
       VALUES ($1,$2,$3,$4::jsonb,$5::int[], (SELECT COALESCE(MAX(sort_order),0)+1 FROM service_categories WHERE shop_id=$1)) RETURNING *`,
      [req.shopId, c.name, c.color, c.schedule ? JSON.stringify(c.schedule) : null, ids]);
    res.status(201).json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/settings/categories/general — nombre, color, horario y profesionales de "General"
router.put('/categories/general', auth, ownerOnly, async (req, res) => {
  const c = cleanCategory(req.body || {});
  try {
    const ids = await validBarberIds(req.shopId, c.barber_ids);
    const g = { name: c.name || 'General', color: c.color, schedule: c.schedule, barber_ids: ids };
    await pool.query('UPDATE shops SET general_category=$1::jsonb WHERE id=$2', [JSON.stringify(g), req.shopId]);
    res.json({ ok: true, general: { id: null, ...g } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/categories/:id', auth, ownerOnly, async (req, res) => {
  const c = cleanCategory(req.body || {});
  if (!c.name) return res.status(400).json({ error: 'Poné un nombre para la categoría' });
  try {
    const ids = await validBarberIds(req.shopId, c.barber_ids);
    const r = await pool.query(
      `UPDATE service_categories SET name=$1, color=$2, schedule=$3::jsonb, barber_ids=$4::int[]
        WHERE id=$5 AND shop_id=$6 AND active=TRUE RETURNING *`,
      [c.name, c.color, c.schedule ? JSON.stringify(c.schedule) : null, ids, parseInt(req.params.id), req.shopId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Categoría no encontrada' });
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Borrar una categoría: sus servicios pasan a "General"
router.delete('/categories/:id', auth, ownerOnly, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const r = await pool.query('UPDATE service_categories SET active=FALSE WHERE id=$1 AND shop_id=$2 RETURNING id', [id, req.shopId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Categoría no encontrada' });
    await pool.query('UPDATE services SET category_id=NULL WHERE category_id=$1 AND shop_id=$2', [id, req.shopId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Categoría de un servicio: solo una del propio negocio (null = General)
async function cleanCategoryId(shopId, raw) {
  const id = parseInt(raw);
  if (!(id > 0)) return null;
  const q = await pool.query('SELECT id FROM service_categories WHERE id=$1 AND shop_id=$2 AND active=TRUE', [id, shopId]);
  return q.rows.length ? id : null;
}

router.post('/services', auth, ownerOnly, async (req, res) => {
  const { name, price, cost, duration_minutes, commission_pct } = req.body;
  if (!name || !price) return res.status(400).json({ error: 'Nombre y precio son requeridos' });
  try {
    // Una comisión propia del servicio necesita el PIN del dueño
    if (parseSvcCommission(commission_pct) !== null && !(await checkOwnerPin(req, res))) return;
    const result = await pool.query(
      // Si el negocio ya ordenó sus servicios, el nuevo va al final; si no, queda por nombre
      `INSERT INTO services (shop_id, name, price, cost, duration_minutes, commission_pct, sort_order, category_id)
       VALUES ($1,$2,$3,$4,$5,$6,
         (SELECT MAX(sort_order) + 1 FROM services WHERE shop_id=$1 AND active=TRUE), $7)
       RETURNING *`,
      [req.shopId, name.trim(), parseFloat(price), parseFloat(cost||0), parseInt(duration_minutes||30), parseSvcCommission(commission_pct), await cleanCategoryId(req.shopId, req.body.category_id)]
    );
    res.status(201).json(result.rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/settings/services/:id — editar servicio
router.put('/services/:id', auth, ownerOnly, async (req, res) => {
  const { name, price, cost, duration_minutes, commission_pct } = req.body;
  if (!name || !price) return res.status(400).json({ error: 'Nombre y precio son requeridos' });
  try {
    // Cambiar la comisión del servicio necesita el PIN del dueño
    const cur = await pool.query('SELECT commission_pct FROM services WHERE id=$1 AND shop_id=$2', [req.params.id, req.shopId]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Servicio no encontrado' });
    if (!samePct(parseSvcCommission(commission_pct), cur.rows[0].commission_pct) && !(await checkOwnerPin(req, res))) return;
    const result = await pool.query(
      `UPDATE services SET name=$1, price=$2, cost=$3, duration_minutes=$4, commission_pct=$5,
              category_id = CASE WHEN $8::boolean THEN $9::int ELSE category_id END
       WHERE id=$6 AND shop_id=$7 RETURNING *`,
      [name.trim(), parseFloat(price), parseFloat(cost||0), parseInt(duration_minutes||30), parseSvcCommission(commission_pct), req.params.id, req.shopId,
       'category_id' in req.body, await cleanCategoryId(req.shopId, req.body.category_id)]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Servicio no encontrado' });
    res.json(result.rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/services/:id', auth, ownerOnly, async (req, res) => {
  try {
    await pool.query(
      'UPDATE services SET active=FALSE WHERE id=$1 AND shop_id=$2',
      [req.params.id, req.shopId]
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── WHATSAPP ──────────────────────────────────────────

// POST /api/settings/whatsapp/reset — reconexión limpia
router.post('/whatsapp/reset', auth, async (req, res) => {
  try {
    await wpp.clearSession(req.shopId);
    console.log(`[WPP] Reset limpio para shop ${req.shopId}`);
    res.json({ ok: true });
  } catch (e) {
    console.error('WPP reset error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/settings/whatsapp/disconnect — el negocio desvincula su número
router.post('/whatsapp/disconnect', auth, ownerOnly, async (req, res) => {
  try {
    await wpp.closeSession(req.shopId);
    res.json({ ok: true });
  } catch (e) {
    console.error('WPP disconnect error:', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo desconectar WhatsApp. Probá de nuevo.' });
  }
});

router.post('/whatsapp/connect', auth, async (req, res) => {
  try {
    const data = await wpp.startSession(req.shopId);

    if (data.status === 'CONNECTED') {
      await pool.query('UPDATE shops SET wpp_connected=TRUE WHERE id=$1', [req.shopId]);
      return res.json({ ok: true, connected: true });
    }

    if (data.qrcode) {
      const qrRaw = data.qrcode;
      let qrImage;

      // Si ya es base64 de imagen, usarlo directo
      if (qrRaw.startsWith('data:image')) {
        qrImage = qrRaw;
      } else {
        // Convertir QR raw a PNG base64 usando librería qrcode
        try {
          const QRCode = require('qrcode');
          qrImage = await QRCode.toDataURL(qrRaw, {
            width: 256,
            margin: 2,
            color: { dark: '#000000', light: '#ffffff' }
          });
        } catch (qrErr) {
          console.error('QR conversion error:', qrErr.message);
          // Devolver el raw y que el frontend lo maneje
          qrImage = qrRaw;
        }
      }

      return res.json({ ok: true, qr: qrImage });
    }

    res.json({ ok: false, error: 'No se pudo obtener el QR de WhatsApp' });
  } catch (e) {
    console.error('WPP connect error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/settings/generate-slug — forzar generación de slug si no existe
router.post('/generate-slug', auth, async (req, res) => {
  try {
    const existing = await pool.query('SELECT booking_slug, name FROM shops WHERE id=$1', [req.shopId]);
    const shop = existing.rows[0];
    if (shop.booking_slug) return res.json({ slug: shop.booking_slug });
    
    const slug = (shop.name || 'barberia')
      .toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) + '-' + req.shopId;

    await pool.query('UPDATE shops SET booking_slug=$1 WHERE id=$2', [slug, req.shopId]);
    res.json({ slug });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/settings/plan — cambiar plan (solo cuentas test)
router.put('/plan', auth, async (req, res) => {
  const { plan } = req.body;
  const validPlans = ['starter', 'staff', 'enterprise', 'test'];
  if (!validPlans.includes(plan)) return res.status(400).json({ error: 'Plan inválido' });

  try {
    // Solo cuentas test pueden cambiar de plan (verificar is_test, no el plan actual)
    const shop = await pool.query('SELECT is_test FROM shops WHERE id=$1', [req.shopId]);
    if (!shop.rows[0]?.is_test) {
      return res.status(403).json({ error: 'Solo las cuentas de testing pueden cambiar de plan' });
    }

    const isEnterpriseOwner = plan === 'enterprise';
    await pool.query(
      `UPDATE shops SET
         plan=$1, filo_plan=$1,
         is_enterprise_owner=$2,
         is_branch=FALSE,
         is_barber=FALSE,
         parent_shop_id=NULL,
         parent_enterprise_id=NULL
       WHERE id=$3`,
      [plan, isEnterpriseOwner, req.shopId]
    );

    const updated = await pool.query('SELECT * FROM shops WHERE id=$1', [req.shopId]);
    const updatedShop = updated.rows[0];

    const jwt = require('jsonwebtoken');
    const token = jwt.sign(
      {
        shopId:             updatedShop.id,
        email:              updatedShop.email,
        isBarber:           false,
        parentShopId:       null,
        isEnterpriseOwner:  isEnterpriseOwner,
        isBranch:           false,
        parentEnterpriseId: null,
      },
      process.env.JWT_SECRET,
      { expiresIn: '30d' }
    );

    // Sin la contraseña (hash) ni la sesión de WhatsApp
    const { password, wpp_session, verify_code, reset_token, ...safeShop } = updatedShop;
    res.json({ ok: true, plan, token, shop: safeShop });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/settings/whatsapp/pairing-code
router.post('/whatsapp/pairing-code', auth, async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Número requerido' });
  try {
    const result = await wpp.requestPairingCode(req.shopId, phone);
    res.json(result);
  } catch (e) {
    console.error('Pairing code error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

router.get('/whatsapp/status', auth, async (req, res) => {
  try {
    const status = await wpp.getStatus(req.shopId);
    if (status.connected) {
      await pool.query('UPDATE shops SET wpp_connected=TRUE WHERE id=$1', [req.shopId]);
    }
    res.json(status);
  } catch (e) {
    res.json({ connected: false, error: e.message });
  }
});

// ── PIN para facturaciones mensuales ──────────────────────────
function isValidPin(p) {
  return typeof p === 'string' && /^\d{4}$/.test(p);
}

// Rate limit por shop para intentos de PIN: máx 10 intentos / 10 min
const pinAttempts = new Map(); // key = shopId → { count, resetAt }
function pinRateLimit(req, res, next) {
  const key = String(req.shopId);
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const MAX = 10;
  let e = pinAttempts.get(key);
  if (!e || now > e.resetAt) {
    e = { count: 0, resetAt: now + windowMs };
    pinAttempts.set(key, e);
  }
  e.count++;
  if (e.count > MAX) {
    const retry = Math.ceil((e.resetAt - now) / 1000);
    res.set('Retry-After', String(retry));
    return res.status(429).json({ error: `Demasiados intentos. Probá de nuevo en ${Math.ceil(retry/60)} min.` });
  }
  next();
}
// Limpiar entradas expiradas cada 15 min (unref para no bloquear shutdown)
const _pinCleanup = setInterval(() => {
  const now = Date.now();
  for (const [k, e] of pinAttempts) if (now > e.resetAt) pinAttempts.delete(k);
}, 15 * 60 * 1000);
if (typeof _pinCleanup.unref === 'function') _pinCleanup.unref();

async function verifyAccountPassword(shopId, password) {
  if (!password) return false;
  const r = await pool.query('SELECT password FROM shops WHERE id=$1', [shopId]);
  if (!r.rows.length || !r.rows[0].password) return false;
  return bcrypt.compare(password, r.rows[0].password);
}

// PIN puesto por el dueño enterprise: la sucursal no puede activarlo, quitarlo ni cambiarlo
let _pinLockCol = null;
function ensurePinLockCol() {
  if (!_pinLockCol) {
    _pinLockCol = pool.query('ALTER TABLE shops ADD COLUMN IF NOT EXISTS revenue_pin_locked BOOLEAN DEFAULT FALSE')
      .catch(e => { _pinLockCol = null; throw e; });
  }
  return _pinLockCol;
}
async function pinLockedByEnterprise(shopId) {
  await ensurePinLockCol();
  const r = await pool.query('SELECT revenue_pin_locked FROM shops WHERE id=$1', [shopId]);
  return !!(r.rows[0] && r.rows[0].revenue_pin_locked);
}
const PIN_LOCKED_MSG = 'El PIN de esta sucursal lo maneja el dueño de la empresa';
async function rejectIfPinLocked(req, res, next) {
  try {
    if (await pinLockedByEnterprise(req.shopId)) return res.status(403).json({ error: PIN_LOCKED_MSG, locked: true });
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
}

async function verifyStoredPin(shopId, pin) {
  if (!isValidPin(pin)) return false;
  const r = await pool.query('SELECT revenue_pin_hash, revenue_pin_enabled FROM shops WHERE id=$1', [shopId]);
  if (!r.rows.length || !r.rows[0].revenue_pin_enabled || !r.rows[0].revenue_pin_hash) return false;
  return bcrypt.compare(pin, r.rows[0].revenue_pin_hash);
}

// Activar PIN: requiere la contraseña de la cuenta + un pin nuevo (4 dígitos)
router.post('/revenue-pin/enable', auth, ownerOnly, rejectIfPinLocked, async (req, res) => {
  const { password, pin } = req.body || {};
  if (!isValidPin(pin)) return res.status(400).json({ error: 'El PIN debe ser de 4 dígitos' });
  if (!(await verifyAccountPassword(req.shopId, password))) {
    return res.status(401).json({ error: 'Contraseña de la cuenta incorrecta' });
  }
  try {
    const hash = await bcrypt.hash(pin, 10);
    await pool.query(
      'UPDATE shops SET revenue_pin_hash=$1, revenue_pin_enabled=TRUE WHERE id=$2',
      [hash, req.shopId]
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Desactivar: pide PIN actual (o contraseña como fallback)
router.post('/revenue-pin/disable', auth, ownerOnly, rejectIfPinLocked, pinRateLimit, async (req, res) => {
  const { pin, password } = req.body || {};
  const okPin = await verifyStoredPin(req.shopId, pin);
  const okPwd = !okPin && password ? await verifyAccountPassword(req.shopId, password) : false;
  if (!okPin && !okPwd) return res.status(401).json({ error: 'PIN o contraseña incorrectos' });
  try {
    await pool.query('UPDATE shops SET revenue_pin_hash=NULL, revenue_pin_enabled=FALSE WHERE id=$1', [req.shopId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Cambiar PIN sabiendo el anterior
router.post('/revenue-pin/change', auth, ownerOnly, rejectIfPinLocked, pinRateLimit, async (req, res) => {
  const { old_pin, new_pin } = req.body || {};
  if (!isValidPin(new_pin)) return res.status(400).json({ error: 'El nuevo PIN debe ser de 4 dígitos' });
  if (!(await verifyStoredPin(req.shopId, old_pin))) return res.status(401).json({ error: 'PIN actual incorrecto' });
  try {
    const hash = await bcrypt.hash(new_pin, 10);
    await pool.query('UPDATE shops SET revenue_pin_hash=$1, revenue_pin_enabled=TRUE WHERE id=$2', [hash, req.shopId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Resetear PIN con la contraseña de la cuenta (olvidó el PIN)
router.post('/revenue-pin/reset', auth, ownerOnly, rejectIfPinLocked, async (req, res) => {
  const { password, new_pin } = req.body || {};
  if (!isValidPin(new_pin)) return res.status(400).json({ error: 'El PIN debe ser de 4 dígitos' });
  if (!(await verifyAccountPassword(req.shopId, password))) {
    return res.status(401).json({ error: 'Contraseña de la cuenta incorrecta' });
  }
  try {
    const hash = await bcrypt.hash(new_pin, 10);
    await pool.query('UPDATE shops SET revenue_pin_hash=$1, revenue_pin_enabled=TRUE WHERE id=$2', [hash, req.shopId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Verificar PIN para destapar valores (frontend llama esto al clickear 👁️)
router.post('/revenue-pin/verify', auth, ownerOnly, pinRateLimit, async (req, res) => {
  const { pin } = req.body || {};
  const ok = await verifyStoredPin(req.shopId, pin);
  if (!ok) return res.status(401).json({ error: 'PIN incorrecto' });
  pinAttempts.delete(String(req.shopId)); // un PIN correcto no cuenta contra el límite
  // Pase de 15 minutos para cambios protegidos (comisiones, bonos, liquidaciones)
  res.json({ ok: true, pin_pass: issuePinPass(req.shopId) });
});

// ── EXPORTAR DATOS A EXCEL ────────────────────────────
// POST /api/settings/export { pin } o { password }
// Pide el PIN de dueño; si la cuenta no tiene PIN activado, la contraseña de la cuenta.
// Devuelve un .xlsx con una hoja por tipo de dato (clientes primero).
const { buildXlsx } = require('../services/xlsx');

const EXPORT_STATUS = {
  pending: 'Pendiente', confirmed: 'Confirmado', completed: 'Completado', cancelled: 'Cancelado',
  no_show: 'No vino', waiting_sena: 'Esperando seña', waiting: 'Esperando', called: 'Llamado',
  served: 'Atendido', left: 'Se fue',
};
const exportStatus = s => EXPORT_STATUS[s] || s || '';

async function buildShopExport(shopId) {
  const shopQ = await pool.query(
    `SELECT name, COALESCE(NULLIF(timezone, ''), 'America/Argentina/Buenos_Aires') AS tz FROM shops WHERE id=$1`, [shopId]);
  if (!shopQ.rows.length) throw new Error('Negocio no encontrada');
  const { name: shopName, tz } = shopQ.rows[0];
  // Las hojas secundarias, si fallan, salen vacías (se avisa en el log); clientes y turnos no
  const q = (sql, params = [], required = false) => pool.query(sql, [shopId, ...params]).then(r => r.rows).catch(e => {
    if (required) throw e;
    console.warn('[export]', e.message); return [];
  });
  // Fechas y horas en el horario del negocio, como texto que Excel convierte a fecha
  const ts = col => `to_char((${col}) AT TIME ZONE $2, 'YYYY-MM-DD HH24:MI:SS')`;
  const d = col => `to_char(${col}, 'YYYY-MM-DD')`;

  const methods = await q('SELECT key, label FROM payment_methods WHERE shop_id=$1');
  const methodLabel = new Map(methods.map(m => [m.key, m.label]));
  const pay = k => (k ? methodLabel.get(k) || k : '');

  const [clients, appts, services, team, members, debts, cash, products, sales, queue, recurring] = await Promise.all([
    q(`SELECT c.name, c.phone, c.address, ${d('c.birthday')} AS birthday, c.notes, c.total_visits, c.total_spent,
              ${d('c.last_visit')} AS last_visit, c.points, ${ts('c.created_at')} AS created_at,
              (SELECT COALESCE(SUM(amount), 0) FROM client_debts x WHERE x.client_id=c.id AND x.shop_id=c.shop_id AND NOT COALESCE(x.paid, FALSE)) AS debt,
              (SELECT plan FROM memberships m WHERE m.client_id=c.id AND m.shop_id=c.shop_id AND m.active ORDER BY m.id DESC LIMIT 1) AS plan
         FROM clients c WHERE c.shop_id=$1 ORDER BY lower(c.name)`, [tz], true),
    q(`SELECT ${d('a.date')} AS date, to_char(a.time_start, 'HH24:MI') AS t1, to_char(a.time_end, 'HH24:MI') AS t2,
              COALESCE(c.name, a.client_name) AS client, c.phone, a.service_name, a.barber_name, a.price, a.status,
              a.payment_method, a.tip, a.sena_amount, a.notes, ${ts('a.created_at')} AS created_at
         FROM appointments a LEFT JOIN clients c ON c.id=a.client_id AND c.shop_id=a.shop_id
        WHERE a.shop_id=$1 ORDER BY a.date DESC, a.time_start DESC`, [tz], true),
    q(`SELECT name, price, cost, duration_minutes, commission_pct FROM services
        WHERE shop_id=$1 AND active=TRUE ORDER BY sort_order NULLS LAST, name`),
    q(`SELECT name, email, phone, barber_commission_pct, ${ts('created_at')} AS created_at FROM shops
        WHERE parent_shop_id=$1 AND is_barber=TRUE ORDER BY lower(name)`, [tz]),
    q(`SELECT COALESCE(c.name, '') AS client, c.phone, m.plan, m.price_monthly, m.credits_used, m.credits_total, m.active,
              ${d('m.started_at')} AS started_at, ${d('m.renews_at')} AS renews_at, ${ts('m.cancelled_at')} AS cancelled_at
         FROM memberships m LEFT JOIN clients c ON c.id=m.client_id
        WHERE m.shop_id=$1 ORDER BY m.active DESC, m.id DESC`, [tz]),
    q(`SELECT COALESCE(c.name, x.client_name) AS client, c.phone, x.amount, x.description, x.paid,
              ${ts('x.paid_at')} AS paid_at, ${ts('x.created_at')} AS created_at
         FROM client_debts x LEFT JOIN clients c ON c.id=x.client_id
        WHERE x.shop_id=$1 ORDER BY x.paid, x.created_at DESC`, [tz]),
    q(`SELECT ${d('date')} AS date, is_income, category, description, amount, payment_method FROM expenses
        WHERE shop_id=$1 ORDER BY date DESC, id DESC`),
    q(`SELECT nombre, kind, categoria, unidad, precio_costo, precio_venta, stock, stock_min, descripcion FROM products
        WHERE shop_id=$1 AND active=TRUE ORDER BY lower(nombre)`),
    q(`SELECT ${ts('sold_at')} AS sold_at, product_name, quantity, unit_price, total_price, payment_method, client_name
         FROM product_sales WHERE shop_id=$1 ORDER BY sold_at DESC`, [tz]),
    q(`SELECT ${ts('created_at')} AS created_at, client_name, client_phone, service_name, status, price, payment_method
         FROM queue_entries WHERE shop_id=$1 ORDER BY created_at DESC`, [tz]),
    q(`SELECT client_name, client_phone, service_name, service_price, day_of_week, time_start AS t,
              every_weeks, notes FROM recurring_appointments WHERE shop_id=$1 AND active=TRUE ORDER BY day_of_week, time_start`),
  ]);

  const DAYS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  const sheets = [
    { name: 'Clientes', columns: [
      { header: 'Nombre', width: 28 }, { header: 'Teléfono', width: 18 }, { header: 'Dirección', width: 26 },
      { header: 'Cumpleaños', width: 13, type: 'date' }, { header: 'Notas', width: 34 },
      { header: 'Visitas', width: 9, type: 'number' }, { header: 'Total gastado', width: 15, type: 'money' },
      { header: 'Última visita', width: 14, type: 'date' }, { header: 'Puntos', width: 9, type: 'number' },
      { header: 'Deuda pendiente', width: 16, type: 'money' }, { header: 'Membresía activa', width: 18 },
      { header: 'Cliente desde', width: 17, type: 'datetime' }],
      rows: clients.map(c => [c.name, c.phone, c.address, c.birthday, c.notes, c.total_visits, c.total_spent,
        c.last_visit, c.points, Number(c.debt) || null, c.plan, c.created_at]) },
    { name: 'Turnos', columns: [
      { header: 'Fecha', width: 12, type: 'date' }, { header: 'Hora', width: 8 }, { header: 'Hasta', width: 8 },
      { header: 'Cliente', width: 26 }, { header: 'Teléfono', width: 17 }, { header: 'Servicio', width: 22 },
      { header: 'Profesional', width: 18 }, { header: 'Precio', width: 12, type: 'money' }, { header: 'Estado', width: 14 },
      { header: 'Método de pago', width: 16 }, { header: 'Propina', width: 11, type: 'money' },
      { header: 'Seña', width: 11, type: 'money' }, { header: 'Notas', width: 30 }, { header: 'Creado', width: 17, type: 'datetime' }],
      rows: appts.map(a => [a.date, a.t1, a.t2, a.client, a.phone, a.service_name, a.barber_name, a.price,
        exportStatus(a.status), pay(a.payment_method), Number(a.tip) || null, Number(a.sena_amount) || null, a.notes, a.created_at]) },
    { name: 'Servicios', columns: [
      { header: 'Servicio', width: 26 }, { header: 'Precio', width: 12, type: 'money' }, { header: 'Costo', width: 12, type: 'money' },
      { header: 'Duración (min)', width: 14, type: 'number' }, { header: 'Comisión %', width: 12, type: 'number' }],
      rows: services.map(s => [s.name, s.price, s.cost, s.duration_minutes, s.commission_pct]) },
    { name: 'Equipo', columns: [
      { header: 'Nombre', width: 24 }, { header: 'Email', width: 28 }, { header: 'Teléfono', width: 17 },
      { header: 'Comisión %', width: 12, type: 'number' }, { header: 'Alta', width: 17, type: 'datetime' }],
      rows: team.map(b => [b.name, b.email, b.phone, b.barber_commission_pct, b.created_at]) },
    { name: 'Membresías', columns: [
      { header: 'Cliente', width: 26 }, { header: 'Teléfono', width: 17 }, { header: 'Plan', width: 16 },
      { header: 'Precio mensual', width: 15, type: 'money' }, { header: 'Créditos usados', width: 15, type: 'number' },
      { header: 'Créditos totales', width: 15, type: 'number' }, { header: 'Activa', width: 8 },
      { header: 'Inicio', width: 12, type: 'date' }, { header: 'Renueva', width: 12, type: 'date' },
      { header: 'Cancelada', width: 17, type: 'datetime' }],
      rows: members.map(m => [m.client, m.phone, m.plan, m.price_monthly, m.credits_used, m.credits_total, !!m.active,
        m.started_at, m.renews_at, m.cancelled_at]) },
    { name: 'Deudas', columns: [
      { header: 'Cliente', width: 26 }, { header: 'Teléfono', width: 17 }, { header: 'Monto', width: 12, type: 'money' },
      { header: 'Detalle', width: 30 }, { header: 'Pagada', width: 8 }, { header: 'Fecha de pago', width: 17, type: 'datetime' },
      { header: 'Fecha', width: 17, type: 'datetime' }],
      rows: debts.map(x => [x.client, x.phone, x.amount, x.description, !!x.paid, x.paid_at, x.created_at]) },
    { name: 'Caja (gastos e ingresos)', columns: [
      { header: 'Fecha', width: 12, type: 'date' }, { header: 'Tipo', width: 10 }, { header: 'Categoría', width: 18 },
      { header: 'Detalle', width: 32 }, { header: 'Monto', width: 13, type: 'money' }, { header: 'Método de pago', width: 16 }],
      rows: cash.map(e => [e.date, e.is_income ? 'Ingreso' : 'Gasto', e.category, e.description, e.amount, pay(e.payment_method)]) },
    { name: 'Productos', columns: [
      { header: 'Producto', width: 26 }, { header: 'Tipo', width: 10 }, { header: 'Categoría', width: 16 }, { header: 'Unidad', width: 10 },
      { header: 'Costo', width: 12, type: 'money' }, { header: 'Precio de venta', width: 15, type: 'money' },
      { header: 'Stock', width: 9, type: 'number' }, { header: 'Stock mínimo', width: 13, type: 'number' }, { header: 'Descripción', width: 30 }],
      rows: products.map(p => [p.nombre, p.kind === 'insumo' ? 'Insumo' : 'Producto', p.categoria, p.unidad, p.precio_costo, p.precio_venta, p.stock, p.stock_min, p.descripcion]) },
    { name: 'Ventas de productos', columns: [
      { header: 'Fecha', width: 17, type: 'datetime' }, { header: 'Producto', width: 24 }, { header: 'Cantidad', width: 10, type: 'number' },
      { header: 'Precio unitario', width: 15, type: 'money' }, { header: 'Total', width: 13, type: 'money' },
      { header: 'Método de pago', width: 16 }, { header: 'Cliente', width: 24 }],
      rows: sales.map(s => [s.sold_at, s.product_name, s.quantity, s.unit_price, s.total_price, pay(s.payment_method), s.client_name]) },
    { name: 'Fila virtual', columns: [
      { header: 'Fecha', width: 17, type: 'datetime' }, { header: 'Cliente', width: 24 }, { header: 'Teléfono', width: 17 },
      { header: 'Servicio', width: 22 }, { header: 'Estado', width: 12 }, { header: 'Precio', width: 12, type: 'money' },
      { header: 'Método de pago', width: 16 }],
      rows: queue.map(x => [x.created_at, x.client_name, x.client_phone, x.service_name, exportStatus(x.status), x.price, pay(x.payment_method)]) },
    { name: 'Turnos fijos', columns: [
      { header: 'Cliente', width: 24 }, { header: 'Teléfono', width: 17 }, { header: 'Servicio', width: 22 },
      { header: 'Precio', width: 12, type: 'money' }, { header: 'Día', width: 11 }, { header: 'Hora', width: 8 },
      { header: 'Cada (semanas)', width: 14, type: 'number' }, { header: 'Notas', width: 28 }],
      rows: recurring.map(r => [r.client_name, r.client_phone, r.service_name, r.service_price, DAYS[r.day_of_week] || '',
        r.t, r.every_weeks, r.notes]) },
  ];
  return { shopName, tz, buffer: buildXlsx(sheets), counts: { clientes: clients.length, turnos: appts.length } };
}

router.post('/export', auth, ownerOnly, pinRateLimit, async (req, res) => {
  const { pin, password } = req.body || {};
  try {
    const s = await pool.query('SELECT revenue_pin_enabled FROM shops WHERE id=$1', [req.shopId]);
    const pinOn = !!(s.rows[0] && s.rows[0].revenue_pin_enabled);
    const ok = pinOn ? await verifyStoredPin(req.shopId, pin) : await verifyAccountPassword(req.shopId, password);
    if (!ok) {
      return res.status(401).json({ error: pinOn ? 'PIN incorrecto' : 'Contraseña incorrecta', needs: pinOn ? 'pin' : 'password' });
    }
    pinAttempts.delete(String(req.shopId));
    const { shopName, tz, buffer, counts } = await buildShopExport(req.shopId);
    const slug = String(shopName || 'barberia').normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'barberia';
    const today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
    console.log(`[export] shop ${req.shopId}: ${counts.clientes} clientes, ${counts.turnos} turnos`);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="FILO_${slug}_${today}.xlsx"`,
      'Cache-Control': 'no-store',
    });
    res.send(buffer);
  } catch (e) {
    console.error('[export]', e.message);
    res.status(500).json({ error: 'No se pudo armar el archivo. Probá de nuevo.' });
  }
});

module.exports = router;
module.exports.__test = { buildShopExport };
