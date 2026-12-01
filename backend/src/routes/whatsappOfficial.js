// Webhook de WhatsApp Business Platform (API oficial de Meta).
// Meta llama acá con los mensajes que reciben las barberías y el estado de los que se envían.
// Es la vía oficial (aparte de la vinculación por QR de services/whatsapp.js). Por ahora se verifica
// la firma y se guarda cada evento; la bandeja y el envío por la API se arman sobre esto.
//
// Variables: WHATSAPP_VERIFY_TOKEN (la que se pone en Meta al configurar el webhook)
//            META_APP_SECRET       (Configuración de la app → Básica → Clave secreta)
const router = require('express').Router();
const crypto = require('crypto');
const pool   = require('../db/pool');

const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
const APP_SECRET   = process.env.META_APP_SECRET;

// GET /api/whatsapp/webhook — Meta verifica el webhook una vez, al configurarlo
router.get('/webhook', (req, res) => {
  const ok = VERIFY_TOKEN && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === VERIFY_TOKEN;
  if (!ok) return res.sendStatus(403);
  res.type('text/plain').send(String(req.query['hub.challenge'] || ''));
});

// Firma X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(cuerpo crudo, clave secreta de la app)
function validSignature(req) {
  if (!APP_SECRET) return process.env.NODE_ENV !== 'production';
  const header = String(req.headers['x-hub-signature-256'] || '');
  if (!header.startsWith('sha256=') || !req.rawBody) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', APP_SECRET).update(req.rawBody).digest('hex'), 'hex');
  const received = Buffer.from(header.slice(7), 'hex');
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

// POST /api/whatsapp/webhook — mensajes y estados
router.post('/webhook', async (req, res) => {
  if (!validSignature(req)) return res.sendStatus(401);
  res.sendStatus(200); // Meta reintenta si no contestamos rápido
  try {
    for (const entry of req.body?.entry || []) {
      for (const change of entry.changes || []) {
        await pool.query(
          `INSERT INTO whatsapp_official_events (waba_id, phone_number_id, field, payload) VALUES ($1,$2,$3,$4)`,
          [String(entry.id || ''), change.value?.metadata?.phone_number_id || null, change.field || null, JSON.stringify(change.value || {})]);
        // Mensajes de clientes (abren la ventana de 24 h) y estado de las plantillas
        try { await require('../services/waOfficialSend').handleWebhookChange(String(entry.id || ''), change); }
        catch (e) { console.error('[whatsapp-oficial:webhook] procesar:', e.message); }
      }
    }
  } catch (e) {
    console.error('[whatsapp-oficial:webhook]', e.message);
  }
});

// ── Conexión de cada barbería (registro integrado de Meta) ───────────────────
const auth = require('../middleware/auth');
const wa   = require('../services/waOfficial');
const waTpl = require('../services/waOfficialTemplates');
function ownerOnly(req, res, next) {
  if (req.isBarber) return res.status(403).json({ error: 'Solo el dueño puede conectar el WhatsApp oficial' });
  next();
}

// Quién ve la conexión oficial mientras se prueba con números reales: las cuentas de prueba y las
// sucursales de los enterprise de la lista (Staff color's = 902). Se puede cambiar con WA_OFFICIAL_ENTERPRISES.
const PILOT_ENTERPRISES = String(process.env.WA_OFFICIAL_ENTERPRISES || '902').split(',').map(x => parseInt(x)).filter(Boolean);
async function officialEnabled(shopId) {
  try {
    const r = await pool.query('SELECT is_test, plan, parent_enterprise_id FROM shops WHERE id=$1', [shopId]);
    const s = r.rows[0]; if (!s) return false;
    return !!s.is_test || s.plan === 'test' || PILOT_ENTERPRISES.includes(parseInt(s.parent_enterprise_id));
  } catch (_) { return false; }
}

// GET /api/whatsapp/official/config — datos para abrir el registro de Meta (no son secretos)
router.get('/official/config', auth, async (req, res) => {
  res.json({ app_id: wa.APP_ID, config_id: wa.CONFIG_ID, graph_version: wa.GRAPH_VER, ready: !!process.env.META_APP_SECRET,
    enabled: !req.isBarber && await officialEnabled(req.shopId) });
});

// GET /api/whatsapp/official/estimate — cuánto costaría por mes con lo que la barbería manda hoy
router.get('/official/estimate', auth, async (req, res) => {
  try {
    const wpp = require('../services/whatsapp');
    let wppShopId = req.shopId, prefs = {};
    try { wppShopId = (await wpp.resolveWppShopId(req.shopId)) || req.shopId; } catch (_) {}
    try { prefs = (await wpp.getAutoPrefs(req.shopId)) || {}; } catch (_) {}
    res.json(await require('../services/waOfficialEstimate').estimate(req.shopId, { wppShopId, prefs }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/whatsapp/official/status — si esta barbería ya conectó su número oficial
router.get('/official/status', auth, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT wa_official_phone_id, wa_official_waba_id, wa_official_phone, wa_official_name, wa_official_coexistence, wa_official_connected_at
         FROM shops WHERE id=$1`, [req.shopId]);
    const s = r.rows[0] || {};
    const templates = s.wa_official_phone_id ? await waTpl.statusFor(s.wa_official_waba_id).catch(() => []) : [];
    res.json({
      templates,
      connected: !!s.wa_official_phone_id,
      phone: s.wa_official_phone || null, name: s.wa_official_name || null,
      coexistence: !!s.wa_official_coexistence, connected_at: s.wa_official_connected_at || null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/whatsapp/official/connect — { code, waba_id, phone_number_id, business_id, coexistence }
router.post('/official/connect', auth, ownerOnly, async (req, res) => {
  const b = req.body || {};
  const clean = (v) => (v == null ? null : String(v).replace(/[^0-9]/g, '').slice(0, 40) || null);
  try {
    const c = await wa.connectFromCode({
      code: typeof b.code === 'string' ? b.code.slice(0, 2000) : null,
      wabaId: clean(b.waba_id), phoneId: clean(b.phone_number_id), businessId: clean(b.business_id),
      coexistence: b.coexistence === true,
    });
    // El mismo número no puede quedar conectado a dos barberías
    await pool.query(`UPDATE shops SET wa_official_phone_id=NULL, wa_official_token_enc=NULL WHERE wa_official_phone_id=$1 AND id<>$2`, [c.phoneId, req.shopId]);
    await pool.query(
      `UPDATE shops SET wa_official_waba_id=$1, wa_official_phone_id=$2, wa_official_business_id=$3, wa_official_phone=$4,
              wa_official_name=$5, wa_official_token_enc=$6, wa_official_pin_enc=$7, wa_official_coexistence=$8, wa_official_connected_at=NOW()
        WHERE id=$9`,
      [c.wabaId, c.phoneId, c.businessId, c.phone, c.name, c.tokenEnc, c.pinEnc, c.coexistence, req.shopId]);
    console.log(`[whatsapp-oficial] barbería ${req.shopId} conectó ${c.phone || c.phoneId}${c.registerWarning ? ' (registro: ' + c.registerWarning + ')' : ''}`);
    // Plantillas de avisos en la cuenta de la barbería (Meta las revisa; el webhook avisa cuando las aprueba)
    waTpl.ensureTemplates(c.wabaId, wa.decrypt(c.tokenEnc)).catch(e => console.warn('[whatsapp-oficial] plantillas:', e.message));
    res.json({ ok: true, connected: true, phone: c.phone, name: c.name, coexistence: c.coexistence, warning: c.registerWarning || null });
  } catch (e) {
    console.warn('[whatsapp-oficial:connect]', req.shopId, e.message);
    res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message || 'No se pudo conectar con Meta' });
  }
});

// POST /api/whatsapp/official/templates/sync — vuelve a crear las que falten y trae el estado de Meta
router.post('/official/templates/sync', auth, ownerOnly, async (req, res) => {
  try {
    const r = await pool.query('SELECT wa_official_waba_id AS waba, wa_official_token_enc AS tok FROM shops WHERE id=$1', [req.shopId]);
    const s = r.rows[0];
    if (!s?.waba || !s?.tok) return res.status(400).json({ error: 'Primero conectá el WhatsApp oficial' });
    await waTpl.ensureTemplates(s.waba, wa.decrypt(s.tok));
    res.json({ ok: true, templates: await waTpl.statusFor(s.waba) });
  } catch (e) { res.status(502).json({ error: e.message || 'No se pudo consultar a Meta' }); }
});

// POST /api/whatsapp/official/disconnect — saca la conexión oficial de esta barbería
router.post('/official/disconnect', auth, ownerOnly, async (req, res) => {
  try {
    await pool.query(
      `UPDATE shops SET wa_official_waba_id=NULL, wa_official_phone_id=NULL, wa_official_business_id=NULL, wa_official_phone=NULL,
              wa_official_name=NULL, wa_official_token_enc=NULL, wa_official_pin_enc=NULL, wa_official_coexistence=FALSE, wa_official_connected_at=NULL
        WHERE id=$1`, [req.shopId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
