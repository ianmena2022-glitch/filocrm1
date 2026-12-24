// La librería de cifrado de WhatsApp (libsignal, dentro de Baileys) imprime en consola la sesión
// completa cuando la abre o la cierra ("Closing session: SessionEntry {…}"), con las claves
// privadas (privKey, rootKey, chainKey…), y un stack entero por cada "Bad MAC". Eso terminaba en
// los logs de Railway. Acá se reemplazan esos mensajes por una línea corta, sin objetos ni claves.
// Se instala una sola vez, antes de cargar Baileys.

const { AsyncLocalStorage } = require('async_hooks');

// Contexto del negocio: whatsapp-core corre cada conexión dentro de shopContext.run({shopId}),
// así los mensajes de la librería se pueden atribuir a un negocio.
const shopContext = new AsyncLocalStorage();

// Los "Bad MAC" / "Failed to decrypt" (mensajes entrantes que no se pudieron descifrar porque
// las claves de ese chat quedaron viejas) llegaban de a cientos, cada uno como error suelto.
// Se cuentan por negocio y se imprime un solo aviso por minuto.
const FLUSH_MS = 60 * 1000;
const decryptCounts = new Map(); // shopId|'?' -> {badMac, desync, failed}
let flushTimer = null;
let origWarn = console.warn.bind(console);

function countDecrypt(kind) {
  const ctx = shopContext.getStore();
  const key = ctx && ctx.shopId != null ? String(ctx.shopId) : '?';
  const c = decryptCounts.get(key) || { badMac: 0, desync: 0, failed: 0 };
  c[kind]++;
  decryptCounts.set(key, c);
  if (!flushTimer) {
    flushTimer = setTimeout(flushDecrypt, FLUSH_MS);
    if (flushTimer.unref) flushTimer.unref();
  }
}

function flushDecrypt() {
  flushTimer = null;
  if (!decryptCounts.size) return;
  const parts = [...decryptCounts.entries()]
    .sort((a, b) => (b[1].badMac + b[1].desync + b[1].failed) - (a[1].badMac + a[1].desync + a[1].failed))
    .map(([k, c]) => `negocio ${k}: ${c.badMac} Bad MAC${c.desync ? `, ${c.desync} con clave desfasada` : ''}${c.failed ? `, ${c.failed} sin descifrar` : ''}`);
  decryptCounts.clear();
  origWarn(`[signal] aviso: mensajes entrantes que no se pudieron descifrar en el último minuto → ${parts.join(' · ')}`);
}

const SIGNAL_MSGS = [
  'Closing session', 'Opening session', 'Removing old closed session', 'Session already closed',
  'Session already open', 'Migrating session', 'Closing open session in favor of incoming prekey bundle',
  'Decrypted message with closed session', 'V1 session storage migration error',
];

function looksLikeSignalObject(v) {
  if (!v || typeof v !== 'object') return false;
  const name = v.constructor && v.constructor.name;
  if (name === 'SessionEntry' || name === 'SessionRecord') return true;
  return 'currentRatchet' in v || 'indexInfo' in v || '_chains' in v || 'privKey' in v || 'rootKey' in v;
}

function install() {
  if (global.__filoQuietSignalLogs) return;
  global.__filoQuietSignalLogs = true;
  origWarn = console.warn.bind(console);

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => {
      const first = typeof args[0] === 'string' ? args[0] : '';
      // "Session error:Error: Bad MAC" / "Failed to decrypt…" → se cuentan y se resumen por minuto
      if (first.startsWith('Session error:') && /Bad MAC/.test(first)) return countDecrypt('badMac');
      // "Over 2000 messages into the future!": la clave del chat quedó muy atrasada. La librería lo
      // imprime una vez por cada clave guardada que prueba (unas 50 líneas por mensaje).
      if (first.startsWith('Session error:') && /Over \d+ messages into the future/.test(first)) return countDecrypt('desync');
      if (first.startsWith('Failed to decrypt message with any known session')) return countDecrypt('failed');
      if (first.startsWith('Session error:')) {
        return orig(`[signal] ${first.split('\n')[0].replace(/^Session error:\s*/, 'error de sesión: ')}`);
      }
      const known = SIGNAL_MSGS.find(m => first.startsWith(m));
      if (known || args.some(looksLikeSignalObject)) {
        return orig(`[signal] ${known || 'mensaje interno'} (detalle oculto: contiene claves)`);
      }
      return orig(...args);
    };
  }
}

module.exports = { install, looksLikeSignalObject, shopContext, flushDecrypt };
