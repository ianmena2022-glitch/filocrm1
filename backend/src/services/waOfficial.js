// WhatsApp oficial (Cloud API de Meta): conexión de cada barbería con el registro integrado (Embedded Signup).
// Variables: META_APP_SECRET (obligatoria para conectar), META_APP_ID y META_WA_CONFIG_ID (tienen valor por
// defecto: no son secretos), META_GRAPH_VERSION (opcional), WA_TOKEN_KEY (opcional: clave para encriptar los
// tokens; si no está se deriva de JWT_SECRET).
const crypto = require('crypto');

const APP_ID      = process.env.META_APP_ID || '2463352287803916';
const CONFIG_ID   = process.env.META_WA_CONFIG_ID || '1474862784802108';
const GRAPH_VER   = process.env.META_GRAPH_VERSION || 'v22.0';
const GRAPH       = `https://graph.facebook.com/${GRAPH_VER}`;

// ── Encriptado de tokens (AES-256-GCM) ──
function key() {
  const base = process.env.WA_TOKEN_KEY || process.env.JWT_SECRET;
  if (!base) throw new Error('Falta la clave para encriptar (WA_TOKEN_KEY o JWT_SECRET)');
  return crypto.createHash('sha256').update('filo-wa-official:' + base).digest();
}
function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
}
function decrypt(blob) {
  const [iv, tag, enc] = String(blob || '').split('.').map(s => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

// ── Llamadas a la API de Meta (fetch inyectable para las pruebas) ──
let _fetch = (...a) => fetch(...a);
function setFetch(fn) { _fetch = fn; }

async function graph(method, path, { token, query, body } = {}) {
  const url = new URL(GRAPH + path);
  Object.entries(query || {}).forEach(([k, v]) => v != null && url.searchParams.set(k, v));
  const res = await _fetch(url.toString(), {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = new Error(data.error?.error_user_msg || data.error?.message || `Meta respondió ${res.status}`);
    e.meta = data.error || null; e.status = res.status;
    throw e;
  }
  return data;
}

// Canjea el código del registro integrado por el token de la barbería y deja el número listo:
// verifica la cuenta, suscribe la app a sus eventos y registra el número (salvo coexistencia con la app).
async function connectFromCode({ code, wabaId, phoneId, businessId, coexistence }) {
  const secret = process.env.META_APP_SECRET;
  if (!secret) { const e = new Error('Falta configurar la conexión con Meta en el servidor (META_APP_SECRET).'); e.status = 503; throw e; }
  if (!code) { const e = new Error('Meta no devolvió el código de autorización. Volvé a intentar.'); e.status = 400; throw e; }

  const tok = await graph('GET', '/oauth/access_token', { query: { client_id: APP_ID, client_secret: secret, code } });
  const token = tok.access_token;
  if (!token) throw new Error('Meta no devolvió el acceso. Volvé a intentar.');

  // La cuenta de WhatsApp tiene que ser accesible con ese token
  if (!wabaId) { const e = new Error('No llegó la cuenta de WhatsApp desde Meta. Volvé a intentar el registro.'); e.status = 400; throw e; }
  const waba = await graph('GET', `/${wabaId}`, { token, query: { fields: 'id,name' } });

  // Número: el elegido en el registro, o el primero de la cuenta
  if (!phoneId) {
    const nums = await graph('GET', `/${wabaId}/phone_numbers`, { token, query: { fields: 'id,display_phone_number,verified_name' } });
    phoneId = nums.data?.[0]?.id;
    if (!phoneId) { const e = new Error('La cuenta de WhatsApp no tiene ningún número. Agregalo en el registro de Meta.'); e.status = 400; throw e; }
  }
  const phone = await graph('GET', `/${phoneId}`, { token, query: { fields: 'display_phone_number,verified_name,quality_rating,code_verification_status' } });

  // Recibir sus mensajes y estados en nuestro webhook
  await graph('POST', `/${wabaId}/subscribed_apps`, { token });

  // Registrar el número en la Cloud API con un PIN de verificación en dos pasos (no aplica en coexistencia)
  let pin = null, registerWarning = null;
  if (!coexistence) {
    pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    try { await graph('POST', `/${phoneId}/register`, { token, body: { messaging_product: 'whatsapp', pin } }); }
    catch (e) { registerWarning = e.message; pin = null; }
  }
  return {
    wabaId: String(waba.id || wabaId), phoneId: String(phoneId), businessId: businessId ? String(businessId) : null,
    phone: phone.display_phone_number || null, name: phone.verified_name || waba.name || null,
    tokenEnc: encrypt(token), pinEnc: pin ? encrypt(pin) : null, coexistence: !!coexistence, registerWarning,
  };
}

module.exports = { APP_ID, CONFIG_ID, GRAPH_VER, encrypt, decrypt, graph, connectFromCode, setFetch };
