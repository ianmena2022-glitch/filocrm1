const router = require('express').Router();
const pool   = require('../db/pool');
const auth   = require('../middleware/auth');
const { getShopTz, shopDate } = require('../db/shopTz');
const crypto = require('crypto');
const { requireOwnerPin, checkOwnerPin, samePct } = require('../services/ownerPin');

// Middleware: solo dueños (no profesionales)
function ownerOnly(req, res, next) {
  if (req.isBarber) return res.status(403).json({ error: 'Solo el dueño puede hacer esto' });
  next();
}

// GET /api/barbers — listar profesionales del equipo
router.get('/', auth, ownerOnly, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, email, barber_commission_pct, product_sale_commission_pct, barber_color, barber_schedule, created_at,
         profile_photo_url, work_photos,
         (SELECT COUNT(*) FROM appointments WHERE barber_id=s.id AND date=CURRENT_DATE AND status NOT IN ('cancelled','noshow')) AS turnos_hoy
       FROM shops s WHERE parent_shop_id=$1 AND is_barber=TRUE ORDER BY name`,
      [req.shopId]
    );
    res.json(result.rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/barbers/invite — generar código de invitación
router.post('/invite', auth, ownerOnly, async (req, res) => {
  const { barber_name } = req.body;

  // Starter solo permite 1 profesional; staff y enterprise sin límite
  const shopRes = await pool.query('SELECT filo_plan FROM shops WHERE id=$1', [req.shopId]);
  const plan = shopRes.rows[0]?.filo_plan || 'staff';
  if (plan === 'starter') {
    const countRes = await pool.query('SELECT COUNT(*) FROM shops WHERE parent_shop_id=$1 AND is_barber=TRUE', [req.shopId]);
    if (parseInt(countRes.rows[0].count) >= 1) {
      return res.status(400).json({ error: 'El plan Starter permite 1 profesional. Actualizá tu plan para agregar más.' });
    }
  }

  try {
    const code = crypto.randomBytes(4).toString('hex').toUpperCase(); // ej: A3F2B1C4
    await pool.query(
      'INSERT INTO staff_invites (shop_id, code, barber_name) VALUES ($1, $2, $3)',
      [req.shopId, code, barber_name || null]
    );

    const baseUrl = process.env.APP_URL || 'https://filocrm1-production.up.railway.app';
    const link = `${baseUrl}/app?invite=${code}`;
    res.json({ ok: true, code, link, expires_in: '7 días' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/barbers/:id — editar profesional (comisión, color, horarios)
router.put('/:id', auth, ownerOnly, async (req, res) => {
  const { barber_commission_pct, product_sale_commission_pct, barber_color, name, barber_schedule } = req.body;
  try {
    // Cambiar una comisión necesita el PIN del dueño (si el local lo tiene activado)
    if (barber_commission_pct != null || product_sale_commission_pct !== undefined) {
      const cur = await pool.query(
        'SELECT barber_commission_pct, product_sale_commission_pct FROM shops WHERE id=$1 AND parent_shop_id=$2 AND is_barber=TRUE',
        [req.params.id, req.shopId]);
      if (!cur.rows.length) return res.status(404).json({ error: 'Profesional no encontrado' });
      const c = cur.rows[0];
      const changes = (barber_commission_pct != null && !samePct(barber_commission_pct, c.barber_commission_pct))
        || (product_sale_commission_pct !== undefined && !samePct(product_sale_commission_pct, c.product_sale_commission_pct));
      if (changes && !(await checkOwnerPin(req, res))) return;
    }
    // barber_schedule puede ser null (sin restricciones) o un objeto con días
    const scheduleVal = barber_schedule !== undefined
      ? (barber_schedule ? JSON.stringify(barber_schedule) : null)
      : undefined;

    // product_sale_commission_pct puede ser null (usa barber_commission_pct como fallback) o un número
    const prodCommPct = product_sale_commission_pct !== undefined
      ? (product_sale_commission_pct === '' || product_sale_commission_pct === null ? null : parseFloat(product_sale_commission_pct))
      : undefined;

    const result = await pool.query(
      `UPDATE shops SET
         barber_commission_pct         = COALESCE($1, barber_commission_pct),
         product_sale_commission_pct   = CASE WHEN $8 THEN $9 ELSE product_sale_commission_pct END,
         barber_color                  = COALESCE($2, barber_color),
         name                          = COALESCE($3, name),
         barber_schedule               = CASE WHEN $6 THEN $5::jsonb ELSE barber_schedule END
       WHERE id=$4 AND parent_shop_id=$7
       RETURNING id, name, barber_commission_pct, product_sale_commission_pct, barber_color, barber_schedule`,
      [
        barber_commission_pct != null ? parseFloat(barber_commission_pct) : null,  // $1
        barber_color || null,                   // $2
        name || null,                           // $3
        req.params.id,                          // $4
        scheduleVal || null,                    // $5
        barber_schedule !== undefined,          // $6: si se envió el campo schedule
        req.shopId,                             // $7
        product_sale_commission_pct !== undefined, // $8: si se envió el campo
        prodCommPct !== undefined ? prodCommPct : null // $9
      ]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Profesional no encontrado' });
    res.json(result.rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/barbers/:id — eliminar profesional del equipo
// Mantiene is_barber=TRUE para que el login lo detecte como huérfano
// (evita que caiga en flujo de shop normal + paywall) y para que un futuro
// invite lo pueda re-vincular preservando su historia.
router.delete('/:id', auth, ownerOnly, async (req, res) => {
  try {
    const result = await pool.query(
      'UPDATE shops SET parent_shop_id=NULL WHERE id=$1 AND parent_shop_id=$2 AND is_barber=TRUE RETURNING id',
      [req.params.id, req.shopId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Profesional no encontrado' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/barbers/stats — stats del equipo para el dashboard del dueño
router.get('/stats', auth, ownerOnly, async (req, res) => {
  try {
    // Timezone del shop para que CURRENT_DATE y 'month' NOW() reflejen el día local real
    const tzRow = await pool.query('SELECT timezone FROM shops WHERE id=$1', [req.shopId]);
    const tz = tzRow.rows[0]?.timezone || 'America/Argentina/Buenos_Aires';
    const result = await pool.query(
      `SELECT s.id, s.name, s.barber_color, s.barber_commission_pct, s.product_sale_commission_pct,
  COUNT(a.id) FILTER (WHERE a.date = (NOW() AT TIME ZONE $2)::date AND a.status NOT IN ('cancelled','noshow')) AS turnos_hoy,
  COUNT(a.id) FILTER (WHERE a.status = 'completed' AND date_trunc('month', a.date::timestamptz AT TIME ZONE $2) = date_trunc('month', NOW() AT TIME ZONE $2)) AS completados_mes,
  COALESCE(SUM(a.price) FILTER (WHERE a.status = 'completed' AND date_trunc('month', a.date::timestamptz AT TIME ZONE $2) = date_trunc('month', NOW() AT TIME ZONE $2)), 0) AS facturado_mes,
  COALESCE(SUM(a.price * a.commission_pct / 100.0) FILTER (WHERE a.status = 'completed' AND date_trunc('month', a.date::timestamptz AT TIME ZONE $2) = date_trunc('month', NOW() AT TIME ZONE $2)), 0) AS comision_mes,
  COALESCE(SUM(a.price * a.commission_pct / 100.0) FILTER (WHERE a.status = 'completed' AND (a.commission_settled IS NULL OR a.commission_settled = FALSE)), 0)
  + COALESCE(SUM(a.tip) FILTER (WHERE a.status = 'completed' AND (a.commission_settled IS NULL OR a.commission_settled = FALSE)), 0)
  + COALESCE((SELECT SUM(ps.barber_commission_amount) FROM product_sales ps WHERE ps.barber_id=s.id AND ps.commission_settled=FALSE AND ps.shop_id=$1), 0)
  + COALESCE((SELECT SUM(bb.amount) FROM barber_bonuses bb WHERE bb.barber_id=s.id AND bb.commission_settled=FALSE AND bb.shop_id=$1), 0)
  AS pending_commission,
  COUNT(a.id) FILTER (WHERE a.status = 'completed' AND (a.commission_settled IS NULL OR a.commission_settled = FALSE)) AS pending_appointments,
  COALESCE((SELECT COUNT(*) FROM product_sales ps WHERE ps.barber_id=s.id AND ps.commission_settled=FALSE AND ps.shop_id=$1), 0) AS pending_product_sales
FROM shops s
LEFT JOIN appointments a ON a.barber_id = s.id
  AND (a.shop_id = $1 OR a.shop_id IN (SELECT id FROM shops WHERE parent_enterprise_id = $1 AND is_branch = TRUE))
WHERE s.parent_shop_id = $1 AND s.is_barber = TRUE
GROUP BY s.id, s.name, s.barber_color, s.barber_commission_pct, s.product_sale_commission_pct
ORDER BY s.name`,
      [req.shopId, tz]
    );
    res.json(result.rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/barbers/assign — asignar turno al profesional con menos turnos hoy
router.post('/assign', auth, async (req, res) => {
  const { appointment_id } = req.body;
  const ownerShopId = req.isBarber ? req.parentShopId : req.shopId;

  try {
    // Obtener profesional con menos turnos hoy
    const result = await pool.query(
      `SELECT s.id, s.name,
         COUNT(a.id) FILTER (WHERE a.date = CURRENT_DATE AND a.status NOT IN ('cancelled','noshow')) AS turnos_hoy
       FROM shops s
       LEFT JOIN appointments a ON a.barber_id = s.id AND a.shop_id = $1
       WHERE s.parent_shop_id = $1 AND s.is_barber = TRUE
       GROUP BY s.id, s.name
       ORDER BY turnos_hoy ASC, RANDOM()
       LIMIT 1`,
      [ownerShopId]
    );

    if (!result.rows.length) return res.status(404).json({ error: 'No hay profesionales disponibles' });
    const barber = result.rows[0];

    const upd = await pool.query(
      `UPDATE appointments SET barber_id=$1, barber_name=$2
       WHERE id=$3 AND shop_id=$4 AND status IN ('pending','confirmed','waiting_sena')
       RETURNING id`,
      [barber.id, barber.name, appointment_id, ownerShopId]
    );
    if (!upd.rows.length) return res.status(400).json({ error: 'Turno no encontrado o ya finalizado' });

    res.json({ ok: true, barber });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/barbers/parent-config — config de la cuenta principal (para profesionales)
router.get('/parent-config', auth, async (req, res) => {
  try {
    const parentId = req.parentShopId || req.shopId;
    const result = await pool.query(
      'SELECT commission_enabled, name, barber_self_upload_enabled, timezone FROM shops WHERE id=$1',
      [parentId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Shop no encontrado' });
    const out = { ...result.rows[0] };
    // Comisión actual del profesional (el dueño la puede cambiar después de que el profesional entró)
    if (req.isBarber) {
      const b = (await pool.query(
        'SELECT barber_commission_pct, product_sale_commission_pct FROM shops WHERE id=$1', [req.shopId]
      )).rows[0];
      if (b) {
        out.barber_commission_pct = b.barber_commission_pct ?? 50;
        out.product_sale_commission_pct = b.product_sale_commission_pct != null ? parseFloat(b.product_sale_commission_pct) : null;
      }
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/barbers/my-pending — pendiente a cobrar del profesional logueado
router.get('/my-pending', auth, async (req, res) => {
  if (!req.isBarber || !req.parentShopId) return res.status(403).json({ error: 'Solo profesionales' });
  const barberId = req.shopId;
  const shopId   = req.parentShopId;
  try {
    const barber = (await pool.query(
      'SELECT id, name, barber_commission_pct FROM shops WHERE id=$1', [barberId]
    )).rows[0];
    if (!barber) return res.status(404).json({ error: 'No encontrado' });

    const appts = await pool.query(
      `SELECT COUNT(*)::int AS n,
              COALESCE(SUM(price),0)::float AS total_price,
              COALESCE(SUM(COALESCE(tip,0)),0)::float AS tips_total,
              COALESCE(SUM(price * COALESCE(commission_pct, $3) / 100.0), 0)::float AS appt_commission
         FROM appointments
        WHERE shop_id=$1 AND barber_id=$2 AND status='completed'
          AND (commission_settled IS NULL OR commission_settled=FALSE)`,
      [shopId, barberId, parseInt(barber.barber_commission_pct ?? 50)]
    );
    const ps = await pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(barber_commission_amount),0)::float AS total
         FROM product_sales WHERE barber_id=$1 AND shop_id=$2 AND commission_settled=FALSE`,
      [barberId, shopId]
    );
    const bn = await pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float AS total
         FROM barber_bonuses WHERE barber_id=$1 AND shop_id=$2 AND commission_settled=FALSE`,
      [barberId, shopId]
    );

    const apptRow = appts.rows[0];
    const total = (apptRow.appt_commission || 0) + (apptRow.tips_total || 0)
                + (ps.rows[0].total || 0) + (bn.rows[0].total || 0);

    res.json({
      appt_count: apptRow.n,
      appt_total_price: apptRow.total_price,
      appt_commission:  apptRow.appt_commission,
      tips_total:       apptRow.tips_total,
      product_sales_count: ps.rows[0].n,
      product_commission:  ps.rows[0].total,
      bonuses_count: bn.rows[0].n,
      bonus_total:   bn.rows[0].total,
      total_pending: total
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/barbers/:id/pending-settlement — turnos completados sin liquidar
router.get('/:id/pending-settlement', auth, ownerOnly, async (req, res) => {
  try {
    const barberQ = await pool.query(
      'SELECT id, name, barber_commission_pct FROM shops WHERE id=$1 AND parent_shop_id=$2 AND is_barber=TRUE',
      [req.params.id, req.shopId]
    );
    if (!barberQ.rows.length) return res.status(404).json({ error: 'Profesional no encontrado' });
    const barber = barberQ.rows[0];

    const appts = await pool.query(
      `SELECT id, date, time_start, service_name, price, commission_pct,
              COALESCE(tip, 0) AS tip
       FROM appointments
       WHERE shop_id=$1 AND barber_id=$2 AND status='completed'
         AND (commission_settled IS NULL OR commission_settled=FALSE)
       ORDER BY date DESC`,
      [req.shopId, barber.id]
    );

    const totalPrice = appts.rows.reduce((s, a) => s + parseFloat(a.price || 0), 0);
    const apptCommission = appts.rows.reduce((s, a) => {
      const pct = (a.commission_pct !== null && a.commission_pct !== undefined)
        ? parseFloat(a.commission_pct)
        : parseFloat(barber.barber_commission_pct ?? 50);
      return s + parseFloat(a.price || 0) * pct / 100;
    }, 0);
    const tipsTotal = appts.rows.reduce((s, a) => s + parseFloat(a.tip || 0), 0);

    const productSalesQ = await pool.query(
      `SELECT id, product_name, total_price, barber_commission_pct, barber_commission_amount, sold_at
       FROM product_sales
       WHERE barber_id=$1 AND shop_id=$2 AND commission_settled=FALSE
       ORDER BY sold_at DESC`,
      [barber.id, req.shopId]
    );
    const productCommission = productSalesQ.rows.reduce((s, ps) => s + parseFloat(ps.barber_commission_amount || 0), 0);

    const bonusesQ = await pool.query(
      `SELECT id, amount, note, created_at FROM barber_bonuses
        WHERE barber_id=$1 AND shop_id=$2 AND commission_settled=FALSE
        ORDER BY created_at DESC`,
      [barber.id, req.shopId]
    );
    const bonusTotal = bonusesQ.rows.reduce((s, b) => s + parseFloat(b.amount || 0), 0);

    const totalCommission = apptCommission + productCommission + tipsTotal + bonusTotal;

    res.json({
      barber,
      appointments: appts.rows,
      count: appts.rows.length,
      total_price: totalPrice,
      appt_commission: apptCommission,
      tips_total: tipsTotal,
      product_sales: productSalesQ.rows,
      product_commission: productCommission,
      bonuses: bonusesQ.rows,
      bonus_total: bonusTotal,
      commission_amount: totalCommission
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /api/barbers/:id/bonus — agregar un bonus 100% al profesional (sin comisión)
router.post('/:id/bonus', auth, ownerOnly, requireOwnerPin, async (req, res) => {
  const { amount, note } = req.body;
  const amt = parseFloat(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: 'El monto debe ser mayor a 0' });
  try {
    const barberQ = await pool.query(
      'SELECT id, name FROM shops WHERE id=$1 AND parent_shop_id=$2 AND is_barber=TRUE',
      [req.params.id, req.shopId]
    );
    if (!barberQ.rows.length) return res.status(404).json({ error: 'Profesional no encontrado' });

    const result = await pool.query(
      `INSERT INTO barber_bonuses (shop_id, barber_id, amount, note)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [req.shopId, req.params.id, amt, (note || '').trim() || null]
    );
    console.log(`[BONUS] +$${amt} a profesional ${barberQ.rows[0].name} (${req.params.id})`);
    res.status(201).json(result.rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/barbers/:id/bonus/:bonusId — eliminar bonus pendiente (no liquidado)
router.delete('/:id/bonus/:bonusId', auth, ownerOnly, requireOwnerPin, async (req, res) => {
  try {
    const result = await pool.query(
      `DELETE FROM barber_bonuses
       WHERE id=$1 AND barber_id=$2 AND shop_id=$3 AND commission_settled=FALSE
       RETURNING id`,
      [req.params.bonusId, req.params.id, req.shopId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Bonus no encontrado o ya fue liquidado' });
    console.log(`[BONUS] eliminado bonus ${req.params.bonusId} de profesional ${req.params.id}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/barbers/:id/bonus/:bonusId — editar monto/nota de bonus pendiente
router.put('/:id/bonus/:bonusId', auth, ownerOnly, requireOwnerPin, async (req, res) => {
  const { amount, note } = req.body;
  const amt = parseFloat(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: 'El monto debe ser mayor a 0' });
  try {
    const result = await pool.query(
      `UPDATE barber_bonuses SET amount=$1, note=$2
       WHERE id=$3 AND barber_id=$4 AND shop_id=$5 AND commission_settled=FALSE
       RETURNING *`,
      [amt, (note || '').trim() || null, req.params.bonusId, req.params.id, req.shopId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Bonus no encontrado o ya fue liquidado' });
    res.json(result.rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/barbers/:id/settle — crear liquidación
// payout_splits: [{method, amount}, ...] opcional. Si viene, se registran
// expense rows separados por método (así la caja aggrega bien por método).
router.post('/:id/settle', auth, ownerOnly, requireOwnerPin, async (req, res) => {
  const { notes, payout_splits } = req.body;
  // Todo en una transacción con candado por profesional: si se liquida desde dos lugares a la vez
  // (o algo falla a mitad de camino) no quedan liquidaciones dobles ni turnos a medio marcar.
  const expDate = shopDate(await getShopTz(req.shopId)); // antes de abrir la transacción
  const db = await pool.connect();
  let began = false;
  const fail = async (code, body) => { if (began) { await db.query('ROLLBACK').catch(() => {}); began = false; } return res.status(code).json(body); };
  try {
    await db.query('BEGIN'); began = true;
    await db.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [req.shopId, 'settle:' + req.params.id]);
    const barberQ = await db.query(
      'SELECT id, name, barber_commission_pct FROM shops WHERE id=$1 AND parent_shop_id=$2 AND is_barber=TRUE',
      [req.params.id, req.shopId]
    );
    if (!barberQ.rows.length) return fail(404, { error: 'Profesional no encontrado' });
    const barber = barberQ.rows[0];

    const appts = await db.query(
      `SELECT id, price, commission_pct, COALESCE(tip, 0) AS tip FROM appointments
       WHERE shop_id=$1 AND barber_id=$2 AND status='completed'
         AND (commission_settled IS NULL OR commission_settled=FALSE)`,
      [req.shopId, barber.id]
    );

    const productSalesQ = await db.query(
      `SELECT id, barber_commission_amount FROM product_sales
       WHERE barber_id=$1 AND shop_id=$2 AND commission_settled=FALSE`,
      [barber.id, req.shopId]
    );

    const bonusesQ = await db.query(
      `SELECT id, amount FROM barber_bonuses
        WHERE barber_id=$1 AND shop_id=$2 AND commission_settled=FALSE`,
      [barber.id, req.shopId]
    );

    if (!appts.rows.length && !productSalesQ.rows.length && !bonusesQ.rows.length) {
      return fail(400, { error: 'No hay comisiones pendientes para liquidar' });
    }

    const totalPrice = appts.rows.reduce((s, a) => s + parseFloat(a.price || 0), 0);
    const apptCommission = appts.rows.reduce((s, a) => {
      const pct = (a.commission_pct !== null && a.commission_pct !== undefined)
        ? parseFloat(a.commission_pct)
        : parseFloat(barber.barber_commission_pct ?? 50);
      return s + parseFloat(a.price || 0) * pct / 100;
    }, 0);
    const tipsTotal = appts.rows.reduce((s, a) => s + parseFloat(a.tip || 0), 0);
    const productCommission = productSalesQ.rows.reduce((s, ps) => s + parseFloat(ps.barber_commission_amount || 0), 0);
    const bonusTotal = bonusesQ.rows.reduce((s, b) => s + parseFloat(b.amount || 0), 0);
    const commissionAmount = apptCommission + productCommission + tipsTotal + bonusTotal;

    // Validar splits ANTES de consumir las comisiones (si falla, no queda nada marcado como liquidado)
    let effectiveSplits = null;
    if (Array.isArray(payout_splits) && payout_splits.length) {
      const clean = payout_splits
        .map(s => ({ method: String(s.method||'').trim(), amount: parseFloat(s.amount) || 0 }))
        .filter(s => s.method && s.amount > 0);
      if (clean.length) {
        const total = clean.reduce((n, s) => n + s.amount, 0);
        if (Math.abs(total - commissionAmount) > 1) {
          return fail(400, { error: `Los pagos ($${total.toFixed(2)}) no coinciden con la comisión ($${commissionAmount.toFixed(2)})` });
        }
        effectiveSplits = clean;
      }
    }

    const notesExtra = [
      appts.rows.length ? `${appts.rows.length} turno${appts.rows.length !== 1 ? 's' : ''}` : null,
      tipsTotal > 0 ? `propinas $${Math.round(tipsTotal).toLocaleString('es-AR')}` : null,
      productSalesQ.rows.length ? `${productSalesQ.rows.length} venta${productSalesQ.rows.length !== 1 ? 's' : ''} de producto` : null,
      bonusesQ.rows.length ? `${bonusesQ.rows.length} bonus ($${Math.round(bonusTotal).toLocaleString('es-AR')})` : null,
    ].filter(Boolean).join(' · ');

    const settlement = await db.query(
      `INSERT INTO barber_settlements (shop_id, barber_id, barber_name, appointments_count, total_price, commission_pct_avg, commission_amount, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [req.shopId, barber.id, barber.name, appts.rows.length, totalPrice, barber.barber_commission_pct, commissionAmount,
       notes ? `${notes} — ${notesExtra}` : notesExtra]
    );

    if (appts.rows.length) {
      const apptIds = appts.rows.map(a => a.id);
      await db.query(
        `UPDATE appointments SET commission_settled=TRUE, commission_settled_at=NOW(), settlement_id=$1
         WHERE id = ANY($2::int[])`,
        [settlement.rows[0].id, apptIds]
      );
    }

    if (productSalesQ.rows.length) {
      await db.query(
        `UPDATE product_sales SET commission_settled=TRUE, settlement_id=$1
         WHERE id = ANY($2::int[]) AND shop_id=$3`,
        [settlement.rows[0].id, productSalesQ.rows.map(r => r.id), req.shopId]
      );
    }

    if (bonusesQ.rows.length) {
      await db.query(
        `UPDATE barber_bonuses SET commission_settled=TRUE, settlement_id=$1, settled_at=NOW()
         WHERE id = ANY($2::int[]) AND shop_id=$3`,
        [settlement.rows[0].id, bonusesQ.rows.map(r => r.id), req.shopId]
      );
    }

    // Registrar egreso en caja: una fila por método si hay splits, o 1 sola si no.
    if (effectiveSplits && effectiveSplits.length > 1) {
      for (const s of effectiveSplits) {
        const exp = await db.query(
          `INSERT INTO expenses (shop_id, amount, category, description, date, is_income, source_type, source_id, payment_method)
           VALUES ($1,$2,'comisiones',$3,$6,FALSE,'barber_settlement',$4,$5) RETURNING id`,
          [req.shopId, s.amount,
           `Liquidación ${barber.name} (${s.method}) — ${notesExtra}`,
           settlement.rows[0].id, s.method, expDate]
        );
        // Registrar split para auditoría
        await db.query(
          `INSERT INTO payment_splits (shop_id, settlement_id, expense_id, method, amount)
           VALUES ($1,$2,$3,$4,$5)`,
          [req.shopId, settlement.rows[0].id, exp.rows[0].id, s.method, s.amount]
        ); // dentro de la transacción: si falla, no se liquida nada
      }
    } else {
      const singleMethod = effectiveSplits?.[0]?.method || null;
      await db.query(
        `INSERT INTO expenses (shop_id, amount, category, description, date, is_income, source_type, source_id, payment_method)
         VALUES ($1,$2,'comisiones',$3,$6,FALSE,'barber_settlement',$4,$5)`,
        [req.shopId, commissionAmount,
         `Liquidación ${barber.name} — ${notesExtra}`,
         settlement.rows[0].id, singleMethod, expDate]
      );
    }

    await db.query('COMMIT'); began = false;
    res.json({ ok: true, settlement: settlement.rows[0] });
  } catch(e) {
    if (began) await db.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e.message });
  } finally {
    db.release();
  }
});

// GET /api/barbers/:id/settlements — historial de liquidaciones
router.get('/:id/settlements', auth, ownerOnly, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM barber_settlements WHERE shop_id=$1 AND barber_id=$2 ORDER BY settled_at DESC`,
      [req.shopId, req.params.id]
    );
    res.json(result.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
