const router = require('express').Router();
const pool   = require('../db/pool');
const auth   = require('../middleware/auth');
const { getShopTz, shopDate } = require('../db/shopTz');
const { computeDayClose, saveDayClose } = require('../services/cashMath');

const normKind = (k) => (k === 'insumo' ? 'insumo' : 'producto');
// El stock acepta decimales (hasta 3): los insumos se gastan de a poco (0,05 frasco de gel)
const toQty = (v) => { const n = Math.round((parseFloat(String(v ?? '').replace(',', '.')) || 0) * 1000) / 1000; return n; };
// NUMERIC llega como texto desde Postgres: se devuelve como número
const normProduct = (r) => r ? { ...r, stock: toQty(r.stock), stock_min: toQty(r.stock_min) } : r;

// ── GET /api/products — listar productos activos ───────────────────────────
router.get('/', auth, async (req, res) => {
  // Los profesionales ven los productos del shop padre
  const shopId = req.isBarber && req.parentShopId ? req.parentShopId : req.shopId;
  try {
    const result = await pool.query(
      `SELECT * FROM products
       WHERE shop_id=$1 AND active=TRUE
       ORDER BY categoria, nombre`,
      [shopId]
    );
    res.json(result.rows.map(normProduct));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/products/ventas — historial de ventas ─────────────────────────
router.get('/ventas', auth, async (req, res) => {
  const limit = parseInt(req.query.limit) || 20;
  const date  = req.query.date || null; // si viene ?date=YYYY-MM-DD, filtra ese día sin límite
  // Los profesionales ven solo sus propias ventas (registradas en el shop padre)
  const isBarber = req.isBarber && req.parentShopId;
  const shopId   = isBarber ? req.parentShopId : req.shopId;
  try {
    let result;
    if (date) {
      // Pedir todas las ventas de un día específico (sin límite)
      result = await pool.query(
        isBarber
          ? `SELECT ps.*, s.name AS barber_name
             FROM product_sales ps
             LEFT JOIN shops s ON s.id = ps.barber_id
             WHERE ps.shop_id=$1 AND ps.barber_id=$2 AND ps.sold_at::date = $3
             ORDER BY ps.sold_at DESC`
          : `SELECT ps.*, s.name AS barber_name
             FROM product_sales ps
             LEFT JOIN shops s ON s.id = ps.barber_id
             WHERE ps.shop_id=$1 AND ps.sold_at::date = $2
             ORDER BY ps.sold_at DESC`,
        isBarber ? [shopId, req.shopId, date] : [shopId, date]
      );
    } else {
      result = await pool.query(
        isBarber
          ? `SELECT ps.*, s.name AS barber_name
             FROM product_sales ps
             LEFT JOIN shops s ON s.id = ps.barber_id
             WHERE ps.shop_id=$1 AND ps.barber_id=$3
             ORDER BY ps.sold_at DESC
             LIMIT $2`
          : `SELECT ps.*, s.name AS barber_name
             FROM product_sales ps
             LEFT JOIN shops s ON s.id = ps.barber_id
             WHERE ps.shop_id=$1
             ORDER BY ps.sold_at DESC
             LIMIT $2`,
        isBarber ? [shopId, limit, req.shopId] : [shopId, limit]
      );
    }
    res.json(result.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/products/ventas/:id — anular una venta cargada por error ───
// Borra la venta y su ingreso en caja, y devuelve las unidades al stock (queda el
// movimiento registrado). Solo el dueño. Si la comisión ya se liquidó al profesional, no se puede.
router.delete('/ventas/:id', auth, async (req, res) => {
  if (req.isBarber) return res.status(403).json({ error: 'Solo el dueño puede anular ventas' });
  const saleId = parseInt(req.params.id);
  if (!(saleId > 0)) return res.status(400).json({ error: 'Venta inválida' });
  const shopId = req.shopId;
  const db = await pool.connect();
  let began = false;
  try {
    await db.query('BEGIN'); began = true;
    const q = await db.query(
      'SELECT * FROM product_sales WHERE id=$1 AND shop_id=$2 FOR UPDATE', [saleId, shopId]
    );
    const v = q.rows[0];
    if (!v) { await db.query('ROLLBACK'); began = false; return res.status(404).json({ error: 'Venta no encontrada' }); }
    if (v.commission_settled) {
      await db.query('ROLLBACK'); began = false;
      return res.status(409).json({ error: 'La comisión de esta venta ya se liquidó al profesional. No se puede anular.' });
    }
    // Ingreso en caja de la venta (para saber qué día recalcular)
    const exp = await db.query(
      `DELETE FROM expenses WHERE shop_id=$1 AND source_type='product_sale' AND source_id=$2
        RETURNING date::text AS date`,
      [shopId, saleId]
    );
    const qty = parseInt(v.quantity) || 0;
    let stockRestante = null;
    if (v.product_id && qty > 0) {
      const inc = await db.query(
        'UPDATE products SET stock=stock+$1 WHERE id=$2 AND shop_id=$3 RETURNING stock',
        [qty, v.product_id, shopId]
      );
      if (inc.rows.length) {
        stockRestante = toQty(inc.rows[0].stock);
        await db.query(
          `INSERT INTO product_stock_movements
             (shop_id, product_id, tipo, cantidad, stock_antes, stock_despues, nota)
           VALUES ($1,$2,'entrada',$3,$4,$5,$6)`,
          [shopId, v.product_id, qty, stockRestante - qty, stockRestante,
           ('Venta anulada' + (v.client_name ? ' (' + v.client_name + ')' : '')).slice(0, 250)]
        );
      }
    }
    await db.query('DELETE FROM product_sales WHERE id=$1 AND shop_id=$2', [saleId, shopId]);
    await db.query('COMMIT'); began = false;

    // Si ese día ya tenía cierre de caja, se rehace con la venta fuera
    const days = new Set(exp.rows.map(r => r.date));
    for (const day of days) {
      try {
        const has = await pool.query('SELECT 1 FROM cash_registers WHERE shop_id=$1 AND date=$2', [shopId, day]);
        if (has.rows.length) await saveDayClose(shopId, day, await computeDayClose(shopId, day));
      } catch (e) { console.warn('[VENTA] recalcular cierre tras anular:', e.message); }
    }
    res.json({ ok: true, stock_restante: stockRestante });
  } catch(e) {
    if (began) await db.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e.message });
  } finally { db.release(); }
});

// ── Consumo de insumos por turno ───────────────────────────────────────────
// Interruptor del local: al completar un turno, preguntar qué insumos se usaron.
// Los profesionales leen el del local al que pertenecen.
router.get('/supplies-setting', auth, async (req, res) => {
  const shopId = req.isBarber && req.parentShopId ? req.parentShopId : req.shopId;
  try {
    const r = await pool.query('SELECT supplies_per_appt FROM shops WHERE id=$1', [shopId]);
    res.json({ enabled: !!r.rows[0]?.supplies_per_appt });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.put('/supplies-setting', auth, async (req, res) => {
  if (req.isBarber) return res.status(403).json({ error: 'Solo el dueño puede hacer esto' });
  const enabled = req.body?.enabled === true;
  try {
    await pool.query('UPDATE shops SET supplies_per_appt=$1 WHERE id=$2', [enabled, req.shopId]);
    res.json({ ok: true, enabled });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Consumo fijado por servicio ("receta") ─────────────────────────────────
// GET /api/products/service-supplies — { [service_id]: [{ product_id, cantidad }] } del local
router.get('/service-supplies', auth, async (req, res) => {
  const shopId = req.isBarber && req.parentShopId ? req.parentShopId : req.shopId;
  try {
    const r = await pool.query(
      `SELECT ss.service_id, ss.product_id, ss.cantidad FROM service_supplies ss
         JOIN products p ON p.id = ss.product_id AND p.active = TRUE
        WHERE ss.shop_id = $1 ORDER BY ss.service_id, p.nombre`, [shopId]);
    const map = {};
    r.rows.forEach(x => { (map[x.service_id] = map[x.service_id] || []).push({ product_id: x.product_id, cantidad: toQty(x.cantidad) }); });
    res.json(map);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/products/service-supplies/:serviceId — { items: [{ product_id, cantidad }] } reemplaza la receta
router.put('/service-supplies/:serviceId', auth, async (req, res) => {
  if (req.isBarber) return res.status(403).json({ error: 'Solo el dueño puede hacer esto' });
  const serviceId = parseInt(req.params.serviceId);
  const raw = Array.isArray(req.body?.items) ? req.body.items : [];
  const qtyById = new Map();
  for (const it of raw.slice(0, 50)) {
    const id = parseInt(it?.product_id), qty = toQty(it?.cantidad);
    if (id > 0 && qty > 0) qtyById.set(id, qty);
  }
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const svc = await db.query('SELECT id FROM services WHERE id=$1 AND shop_id=$2', [serviceId, req.shopId]);
    if (!svc.rows.length) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Servicio no encontrado' }); }
    const ids = [...qtyById.keys()];
    if (ids.length) {
      const ok = await db.query(`SELECT id FROM products WHERE id = ANY($1::int[]) AND shop_id=$2 AND active=TRUE AND kind='insumo'`, [ids, req.shopId]);
      if (ok.rows.length !== ids.length) { await db.query('ROLLBACK'); return res.status(400).json({ error: 'Algún insumo no existe o no es un insumo' }); }
    }
    await db.query('DELETE FROM service_supplies WHERE service_id=$1 AND shop_id=$2', [serviceId, req.shopId]);
    for (const [id, qty] of qtyById) {
      await db.query('INSERT INTO service_supplies (service_id, product_id, shop_id, cantidad) VALUES ($1,$2,$3,$4)', [serviceId, id, req.shopId, qty]);
    }
    await db.query('COMMIT');
    res.json({ ok: true, items: [...qtyById].map(([product_id, cantidad]) => ({ product_id, cantidad })) });
  } catch(e) {
    await db.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e.message });
  } finally { db.release(); }
});

// GET /api/products/consume-suggestion?appointment_id=X — cantidades sugeridas para la ventana de insumos:
// la suma de las recetas de los servicios del turno. También dice si el local pregunta siempre.
router.get('/consume-suggestion', auth, async (req, res) => {
  const isBarber = req.isBarber && req.parentShopId;
  const shopId   = isBarber ? req.parentShopId : req.shopId;
  const apptId   = parseInt(req.query.appointment_id);
  if (!(apptId > 0)) return res.status(400).json({ error: 'Falta el turno' });
  try {
    const a = await pool.query('SELECT service_id, service_ids FROM appointments WHERE id=$1 AND shop_id=$2', [apptId, shopId]);
    if (!a.rows.length) return res.status(404).json({ error: 'Turno no encontrado' });
    const row = a.rows[0];
    const svcIds = (Array.isArray(row.service_ids) && row.service_ids.length ? row.service_ids : [row.service_id]).filter(Boolean);
    const sh = await pool.query('SELECT supplies_per_appt FROM shops WHERE id=$1', [shopId]);
    let items = [];
    if (svcIds.length) {
      const r = await pool.query(
        `SELECT ss.product_id, SUM(ss.cantidad) AS cantidad FROM service_supplies ss
           JOIN products p ON p.id = ss.product_id AND p.active = TRUE AND p.kind = 'insumo'
           JOIN unnest($1::int[]) AS u(sid) ON u.sid = ss.service_id
          WHERE ss.shop_id = $2 GROUP BY ss.product_id`, [svcIds, shopId]);
      items = r.rows.map(x => ({ product_id: x.product_id, cantidad: toQty(x.cantidad) }));
    }
    res.json({ items, ask_always: !!sh.rows[0]?.supplies_per_appt });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /api/products/consume — { appointment_id, items: [{ product_id, cantidad }] }
// Descuenta del stock los insumos usados en un turno ya completado. No toca la caja:
// el gasto se registra cuando se carga el stock (entrada con precio de costo).
router.post('/consume', auth, async (req, res) => {
  const isBarber = req.isBarber && req.parentShopId;
  const shopId   = isBarber ? req.parentShopId : req.shopId;
  const apptId   = parseInt(req.body?.appointment_id);
  const raw      = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!(apptId > 0)) return res.status(400).json({ error: 'Falta el turno' });

  // Juntar repetidos y descartar cantidades vacías
  const qtyById = new Map();
  for (const it of raw.slice(0, 100)) {
    const id = parseInt(it?.product_id), qty = toQty(it?.cantidad);
    if (!(id > 0) || !(qty > 0)) continue;
    qtyById.set(id, toQty((qtyById.get(id) || 0) + qty));
  }
  if (!qtyById.size) return res.status(400).json({ error: 'Cargá al menos un insumo con cantidad' });

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    // El turno tiene que ser de este local (y del profesional, si lo carga un profesional) y estar completado
    const appt = await db.query(
      'SELECT id, status, barber_id, client_name FROM appointments WHERE id=$1 AND shop_id=$2',
      [apptId, shopId]
    );
    const a = appt.rows[0];
    let fail = null;
    if (!a) fail = [404, 'Turno no encontrado'];
    else if (isBarber && a.barber_id && a.barber_id !== req.shopId) fail = [403, 'Ese turno es de otro profesional'];
    else if (a.status !== 'completed') fail = [400, 'El turno todavía no está completado'];
    if (fail) { await db.query('ROLLBACK'); return res.status(fail[0]).json({ error: fail[1] }); }

    const used = [];
    for (const [id, qty] of qtyById) {
      // Atómico: WHERE stock>=qty evita stock negativo si dos turnos descuentan a la vez
      const dec = await db.query(
        `UPDATE products SET stock=stock-$1
          WHERE id=$2 AND shop_id=$3 AND active=TRUE AND kind='insumo' AND stock>=$1
          RETURNING nombre, stock, unidad`,
        [qty, id, shopId]
      );
      if (!dec.rows.length) {
        const cur = await db.query('SELECT nombre, stock, kind, active FROM products WHERE id=$1 AND shop_id=$2', [id, shopId]);
        await db.query('ROLLBACK');
        const c = cur.rows[0];
        if (!c || !c.active || c.kind !== 'insumo') return res.status(404).json({ error: 'Insumo no encontrado' });
        return res.status(400).json({ error: `No alcanza el stock de ${c.nombre}. Disponible: ${toQty(c.stock).toLocaleString('es-AR')}` });
      }
      const after = toQty(dec.rows[0].stock);
      await db.query(
        `INSERT INTO product_stock_movements
           (shop_id, product_id, tipo, cantidad, stock_antes, stock_despues, nota, appointment_id)
         VALUES ($1,$2,'salida',$3,$4,$5,$6,$7)`,
        [shopId, id, qty, toQty(after + qty), after,
         ('Usado en turno' + (a.client_name ? ' de ' + a.client_name : '')).slice(0, 250), apptId]
      );
      used.push({ product_id: id, nombre: dec.rows[0].nombre, unidad: dec.rows[0].unidad, cantidad: qty, stock_restante: after });
    }
    await db.query('COMMIT');
    res.json({ ok: true, used });
  } catch(e) {
    await db.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e.message });
  } finally { db.release(); }
});

// ── POST /api/products — crear producto ────────────────────────────────────
router.post('/', auth, async (req, res) => {
  const { nombre, categoria, unidad, precio_costo, precio_venta, stock, stock_min, descripcion } = req.body;
  if (!nombre) return res.status(400).json({ error: 'El nombre es obligatorio' });
  const kind = normKind(req.body.kind);
  try {
    const result = await pool.query(
      `INSERT INTO products
         (shop_id, nombre, categoria, unidad, precio_costo, precio_venta, stock, stock_min, descripcion, kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [req.shopId, nombre, categoria||'otros', unidad||'unidad',
       precio_costo||0, kind === 'insumo' ? 0 : (precio_venta||0), toQty(stock), stock_min != null && stock_min !== '' ? toQty(stock_min) : 3, descripcion||null, kind]
    );
    // Registrar movimiento inicial si hay stock
    if (toQty(stock) > 0) {
      await pool.query(
        `INSERT INTO product_stock_movements
           (shop_id, product_id, tipo, cantidad, stock_antes, stock_despues, nota)
         VALUES ($1,$2,'entrada',$3,0,$3,'Stock inicial')`,
        [req.shopId, result.rows[0].id, toQty(stock)]
      );
    }
    res.json(normProduct(result.rows[0]));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/products/:id — editar producto ────────────────────────────────
router.put('/:id', auth, async (req, res) => {
  const { nombre, categoria, unidad, precio_costo, precio_venta, stock, stock_min, descripcion } = req.body;
  try {
    // Si cambia el stock, registrar movimiento
    const prev = await pool.query(
      'SELECT stock, kind FROM products WHERE id=$1 AND shop_id=$2',
      [req.params.id, req.shopId]
    );
    if (!prev.rows.length) return res.status(404).json({ error: 'Producto no encontrado' });
    const isInsumo = prev.rows[0].kind === 'insumo';

    const result = await pool.query(
      `UPDATE products SET
         nombre        = COALESCE($1, nombre),
         categoria     = COALESCE($2, categoria),
         unidad        = COALESCE($3, unidad),
         precio_costo  = COALESCE($4, precio_costo),
         precio_venta  = COALESCE($5, precio_venta),
         stock         = COALESCE($6, stock),
         stock_min     = COALESCE($7, stock_min),
         descripcion   = COALESCE($8, descripcion)
       WHERE id=$9 AND shop_id=$10
       RETURNING *`,
      [nombre||null, categoria||null, unidad||null,
       precio_costo!=null?precio_costo:null,
       isInsumo ? 0 : (precio_venta!=null?precio_venta:null),
       stock!=null&&stock!==''?toQty(stock):null,
       stock_min!=null&&stock_min!==''?toQty(stock_min):null,
       descripcion!=null?descripcion:null,
       req.params.id, req.shopId]
    );

    // Registrar ajuste si el stock cambió
    const stockAntes  = toQty(prev.rows[0].stock);
    const stockDespues = stock != null && stock !== '' ? toQty(stock) : stockAntes;
    if (stockDespues !== stockAntes) {
      const diff = toQty(stockDespues - stockAntes);
      await pool.query(
        `INSERT INTO product_stock_movements
           (shop_id, product_id, tipo, cantidad, stock_antes, stock_despues, nota)
         VALUES ($1,$2,'ajuste',$3,$4,$5,'Edición manual')`,
        [req.shopId, req.params.id, Math.abs(diff), stockAntes, stockDespues]
      );
    }

    res.json(normProduct(result.rows[0]));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/products/:id — desactivar producto ─────────────────────────
router.delete('/:id', auth, async (req, res) => {
  try {
    await pool.query(
      'UPDATE products SET active=FALSE WHERE id=$1 AND shop_id=$2',
      [req.params.id, req.shopId]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/products/:id/sell — registrar venta ─────────────────────────
router.post('/:id/sell', auth, async (req, res) => {
  const { quantity, unit_price, payment_method, client_name, barber_id, barber_commission_pct } = req.body;
  const qty = parseInt(quantity) || 1;
  if (qty < 1) return res.status(400).json({ error: 'La cantidad debe ser mayor a 0' });

  // Si el que vende es un profesional, la venta va al shop padre y el profesional se asigna automáticamente
  const isBarber  = req.isBarber && req.parentShopId;
  const shopId    = isBarber ? req.parentShopId : req.shopId;
  const autoBarberId   = isBarber ? req.shopId : (barber_id ? parseInt(barber_id) : null);
  // La comisión no se toma del pedido: siempre sale de lo configurado para el profesional
  // (cambiarla necesita el PIN del dueño en Equipo).
  const autoCommPct    = null;

  // Si el que vende es dueño/sucursal y pasó barber_id, validar que el profesional pertenezca al shop
  if (!isBarber && barber_id) {
    const bCheck = await pool.query(
      'SELECT 1 FROM shops WHERE id=$1 AND parent_shop_id=$2 AND is_barber=TRUE',
      [parseInt(barber_id), shopId]
    );
    if (!bCheck.rows.length) return res.status(400).json({ error: 'Profesional inválido para este shop' });
  }

  try {
    // Verificar stock
    const prod = await pool.query(
      'SELECT nombre, stock, precio_venta, precio_costo, kind FROM products WHERE id=$1 AND shop_id=$2 AND active=TRUE',
      [req.params.id, shopId]
    );
    if (!prod.rows.length) return res.status(404).json({ error: 'Producto no encontrado' });
    const p = prod.rows[0];
    if (p.kind === 'insumo') return res.status(400).json({ error: 'Los insumos no se venden: se descuentan al completar un turno' });
    if (qty > toQty(p.stock)) {
      return res.status(400).json({ error: `Stock insuficiente. Disponible: ${p.stock}` });
    }

    const precio = parseFloat(unit_price) || parseFloat(p.precio_venta);
    const total  = precio * qty;

    // Resolver comisión del profesional
    // product_sale_commission_pct tiene prioridad; si es null, cae a barber_commission_pct
    let barberId = autoBarberId;
    let commPct  = autoCommPct;
    let barberName = null;
    if (barberId) {
      const barberRow = await pool.query(
        'SELECT name, barber_commission_pct, product_sale_commission_pct FROM shops WHERE id=$1',
        [barberId]
      );
      barberName = barberRow.rows[0]?.name || null;
      if (isBarber || commPct === null) {
        // Usar product_sale_commission_pct si está definido, si no barber_commission_pct
        const prodPct    = barberRow.rows[0]?.product_sale_commission_pct;
        const apptPct    = barberRow.rows[0]?.barber_commission_pct;
        commPct = prodPct != null ? parseFloat(prodPct) : (apptPct != null ? parseFloat(apptPct) : 50);
      }
    }
    commPct = commPct || 0;
    const commAmt = barberId ? (total * commPct / 100) : 0;

    // Registrar venta
    const venta = await pool.query(
      `INSERT INTO product_sales
         (shop_id, product_id, product_name, quantity, unit_price, total_price, payment_method, client_name,
          barber_id, barber_commission_pct, barber_commission_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [shopId, req.params.id, p.nombre, qty, precio, total,
       payment_method||'cash', client_name||null,
       barberId, commPct, commAmt]
    );

    // Descontar stock (atómico: WHERE stock>=qty evita stock negativo en concurrencia)
    const dec = await pool.query(
      'UPDATE products SET stock=stock-$1 WHERE id=$2 AND shop_id=$3 AND stock>=$1 RETURNING stock',
      [qty, req.params.id, shopId]
    );
    if (!dec.rows.length) {
      // Otra venta concurrente ya se llevó el stock → revertir la venta
      await pool.query('DELETE FROM product_sales WHERE id=$1', [venta.rows[0].id]);
      return res.status(409).json({ error: 'Stock insuficiente (conflicto de concurrencia)' });
    }
    const stockDespues = toQty(dec.rows[0].stock);
    const stockAntes   = stockDespues + qty;

    // Movimiento de stock
    await pool.query(
      `INSERT INTO product_stock_movements
         (shop_id, product_id, tipo, cantidad, stock_antes, stock_despues, nota)
       VALUES ($1,$2,'venta',$3,$4,$5,$6)`,
      [shopId, req.params.id, qty, stockAntes, stockDespues,
       `Venta a ${client_name||'cliente'}`]
    );

    // Registrar ingreso en caja
    const ventaDesc = ('Venta ' + p.nombre + ' x' + qty
      + (client_name ? ' - ' + client_name : '')
      + (barberName  ? ' - ' + barberName : '')
      + (commAmt > 0 ? ' - Comision $' + commAmt.toFixed(0) : '')).slice(0, 250);
    const pmValue = payment_method || 'cash';
    try {
      await pool.query(
        `INSERT INTO expenses (shop_id, amount, category, description, is_income, source_type, source_id, payment_method, date)
         VALUES ($1,$2,'ventas',$3,TRUE,'product_sale',$4,$5,$6)`,
        [shopId, total, ventaDesc, venta.rows[0].id, pmValue, shopDate(await getShopTz(shopId))]
      );
    } catch(expErr) {
      console.error(`[SELL-EXPENSE-ERROR] ${expErr.message}`);
    }

    res.json({ ok: true, venta: venta.rows[0], stock_restante: stockDespues });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/products/:id/stock — ajuste de stock ────────────────────────
router.post('/:id/stock', auth, async (req, res) => {
  const { tipo, cantidad, nota, payment_method } = req.body;
  const qty = toQty(cantidad);
  const validTipos = ['entrada','salida','ajuste'];
  if (!validTipos.includes(tipo)) return res.status(400).json({ error: 'Tipo inválido' });
  if (qty < 0) return res.status(400).json({ error: 'La cantidad no puede ser negativa' });

  try {
    const prod = await pool.query(
      'SELECT stock, nombre, precio_costo FROM products WHERE id=$1 AND shop_id=$2 AND active=TRUE',
      [req.params.id, req.shopId]
    );
    if (!prod.rows.length) return res.status(404).json({ error: 'Producto no encontrado' });
    const stockAntes = toQty(prod.rows[0].stock);
    const prodNombre = prod.rows[0].nombre;
    const precioCosto = parseFloat(prod.rows[0].precio_costo) || 0;

    let stockDespues;
    if (tipo === 'entrada') stockDespues = toQty(stockAntes + qty);
    else if (tipo === 'salida') {
      if (qty > stockAntes) return res.status(400).json({ error: 'Stock insuficiente' });
      stockDespues = toQty(stockAntes - qty);
    } else {
      // ajuste manual — qty es el nuevo valor absoluto
      stockDespues = qty;
    }

    await pool.query(
      'UPDATE products SET stock=$1 WHERE id=$2 AND shop_id=$3',
      [stockDespues, req.params.id, req.shopId]
    );

    await pool.query(
      `INSERT INTO product_stock_movements
         (shop_id, product_id, tipo, cantidad, stock_antes, stock_despues, nota)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [req.shopId, req.params.id, tipo,
       tipo === 'ajuste' ? Math.abs(stockDespues - stockAntes) : qty,
       stockAntes, stockDespues, nota||null]
    );

    // Auto-registrar gasto en caja cuando es una entrada de stock
    let gastoRegistrado = false;
    if (tipo === 'entrada' && precioCosto > 0) {
      const montoGasto = precioCosto * qty;
      const descGasto = nota
        ? `Stock ${prodNombre} x${qty} — ${nota}`
        : `Stock ${prodNombre} x${qty}`;
      await pool.query(
        `INSERT INTO expenses (shop_id, amount, category, description, date, payment_method)
         VALUES ($1, $2, 'insumos', $3, $4, $5)`,
        [req.shopId, montoGasto, descGasto, shopDate(await getShopTz(req.shopId)),
         payment_method ? String(payment_method).trim() : null]
      );
      gastoRegistrado = true;
    }

    res.json({ ok: true, stock_antes: stockAntes, stock_despues: stockDespues, gasto_registrado: gastoRegistrado });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
