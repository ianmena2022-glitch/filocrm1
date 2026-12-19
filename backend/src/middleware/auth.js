const jwt  = require('jsonwebtoken');
const pool = require('../db/pool');

// Última vez en línea: se guarda como mucho una vez cada 5 minutos por cuenta, sin frenar el pedido
const LAST_SEEN_EVERY_MS = 5 * 60 * 1000;
const _lastSeenWrite = new Map();   // shopId → ms de la última escritura
function touchLastSeen(shopId) {
  if (!shopId) return;
  const now = Date.now();
  if (now - (_lastSeenWrite.get(shopId) || 0) < LAST_SEEN_EVERY_MS) return;
  _lastSeenWrite.set(shopId, now);
  pool.query('UPDATE shops SET last_seen_at = NOW() WHERE id = $1', [shopId])
    .catch(() => _lastSeenWrite.delete(shopId));   // ej. la columna todavía no existe
}

module.exports = async function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token requerido' });

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'Token inválido o expirado' });
  }

  // Un profesional dado de baja (o movido a otro local) no debe conservar acceso
  // mientras su token siga vigente: se verifica que siga vinculado al mismo local.
  if (payload.isBarber && payload.parentShopId) {
    try {
      const r = await pool.query(
        `SELECT b.parent_shop_id, p.is_branch, p.subscription_status
           FROM shops b LEFT JOIN shops p ON p.id = b.parent_shop_id WHERE b.id=$1`, [payload.shopId]);
      if (!r.rows.length || r.rows[0].parent_shop_id !== payload.parentShopId) {
        return res.status(401).json({ error: 'Token inválido o expirado' });
      }
      // Profesional de una sucursal que la cuenta principal desactivó
      if (r.rows[0].is_branch && r.rows[0].subscription_status === 'cancelled') {
        return res.status(401).json({ error: 'Esta sucursal fue desactivada. Pedile a la cuenta principal que la vuelva a activar.' });
      }
    } catch (e) {
      console.error('[auth] no se pudo verificar al profesional:', e.message);
      return res.status(503).json({ error: 'Error temporal, reintentá' });
    }
  }

  // Si la cuenta cambió de rol (p.ej. la sede del dueño pasó a ser sucursal), las sesiones
  // abiertas con el rol viejo se cierran para que vuelvan a entrar con los permisos correctos.
  if (payload.isEnterpriseOwner || payload.isBranch) {
    try {
      // to_jsonb: funciona aunque la columna password_changed_at todavía no exista
      const r = await pool.query(
        `SELECT is_enterprise_owner, is_branch, subscription_status, parent_enterprise_id, to_jsonb(s)->>'password_changed_at' AS pca FROM shops s WHERE id=$1`,
        [payload.shopId]
      );
      const s = r.rows[0];
      if (!s || !!s.is_enterprise_owner !== !!payload.isEnterpriseOwner || !!s.is_branch !== !!payload.isBranch) {
        return res.status(401).json({ error: 'Tu sesión cambió. Volvé a iniciar sesión.' });
      }
      // La cuenta principal desactivó la sucursal
      if (s.is_branch && s.subscription_status === 'cancelled') {
        return res.status(401).json({ error: 'Esta sucursal fue desactivada. Pedile a la cuenta principal que la vuelva a activar.' });
      }
      // El dueño enterprise entró a una sucursal: la sucursal tiene que seguir siendo suya
      if (payload.actingOwnerId && (!s.is_branch || s.parent_enterprise_id !== payload.actingOwnerId)) {
        return res.status(401).json({ error: 'Ya no tenés acceso a esta sucursal. Volvé al panel enterprise.' });
      }
      // El dueño enterprise le cambió la contraseña a la sucursal: las sesiones abiertas antes se cierran
      if (payload.isBranch && !payload.actingOwnerId && s.pca && payload.iat && payload.iat * 1000 < new Date(s.pca).getTime() - 1000) {
        return res.status(401).json({ error: 'La contraseña de la sucursal cambió. Volvé a iniciar sesión.' });
      }
    } catch (e) {
      console.error('[auth] no se pudo verificar la cuenta enterprise:', e.message);
      return res.status(503).json({ error: 'Error temporal, reintentá' });
    }
  }

  req.shopId             = payload.shopId;
  req.shopEmail          = payload.email;
  req.isBarber           = payload.isBarber           || false;
  req.parentShopId       = payload.parentShopId       || null;
  req.isEnterpriseOwner  = payload.isEnterpriseOwner  || false;
  req.isBranch           = payload.isBranch           || false;
  req.parentEnterpriseId = payload.parentEnterpriseId || null;
  req.actingOwnerId      = payload.actingOwnerId      || null;   // el dueño enterprise está dentro de esta sucursal
  if (!req.actingOwnerId) touchLastSeen(payload.shopId);

  // Run the rest of the request inside the RLS shop context.
  // pool.query() will automatically set app.shop_id = shopId
  // on every connection it borrows, so PostgreSQL RLS policies
  // (based on current_shop_id()) are enforced at the DB level.
  pool.shopContext.run(payload.shopId, next);
};
