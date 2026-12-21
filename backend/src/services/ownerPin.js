// PIN del dueño para cambios que tocan la plata del equipo (los % de comisión)
// y para ver la caja de días anteriores.
// Es el mismo PIN de facturación: si el local no lo tiene activado, nada cambia.
// Al verificar el PIN, el servidor entrega un "pase" firmado que dura 15 minutos y el panel
// lo manda en el encabezado X-Filo-Pin-Pass en los pedidos protegidos.
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');

const PASS_TTL = '15m';
const PIN_REQUIRED = { error: 'pin_required', message: 'Este cambio necesita el PIN del dueño' };

function issuePinPass(shopId) {
  return jwt.sign({ pinPass: true, shopId }, process.env.JWT_SECRET, { expiresIn: PASS_TTL });
}

function hasValidPass(req) {
  const pass = req.get('X-Filo-Pin-Pass');
  if (!pass) return false;
  try {
    const p = jwt.verify(pass, process.env.JWT_SECRET);
    return p.pinPass === true && String(p.shopId) === String(req.shopId);
  } catch (_) { return false; }
}

// true si este pedido tiene que traer el PIN y no lo trae
async function pinMissing(req) {
  if (req.actingOwnerId || req.isEnterpriseOwner) return false;   // el dueño enterprise no lo necesita
  if (req.isBarber) return false;                                  // los profesionales ya no llegan a estas rutas
  const r = await pool.query('SELECT revenue_pin_enabled, revenue_pin_hash FROM shops WHERE id=$1', [req.shopId]);
  const s = r.rows[0];
  if (!s || !s.revenue_pin_enabled || !s.revenue_pin_hash) return false;
  return !hasValidPass(req);
}

// Para rutas enteras (bonos, liquidaciones)
async function requireOwnerPin(req, res, next) {
  try {
    if (await pinMissing(req)) return res.status(403).json(PIN_REQUIRED);
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
}

// Para rutas que solo piden PIN si cambia una comisión: devuelve false si ya respondió 403
async function checkOwnerPin(req, res) {
  if (await pinMissing(req)) { res.status(403).json(PIN_REQUIRED); return false; }
  return true;
}

const samePct = (a, b) => {
  const x = a === null || a === undefined || a === '' ? null : Number(a);
  const y = b === null || b === undefined || b === '' ? null : Number(b);
  if (x === null || y === null) return x === y;
  return Math.abs(x - y) < 0.001;
};

module.exports = { issuePinPass, pinMissing, requireOwnerPin, checkOwnerPin, samePct };
