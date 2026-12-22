// Ajuste a Baileys (la librería de WhatsApp) para que un mensaje que no se puede descifrar no se
// reintente para siempre.
//
// Qué pasaba: cuando un mensaje entrante no se puede descifrar (claves del chat desincronizadas,
// "Bad MAC"), Baileys le pide al remitente que lo reenvíe, espera medio segundo y le contesta a
// WhatsApp "no lo pude procesar". WhatsApp lo guarda y lo vuelve a mandar en cada reconexión, y el
// contador de reintentos de Baileys vive en la conexión, así que vuelve a cero cada vez. Un número
// con miles de mensajes así tardaba ~40 min en pasarlos (de a dos por segundo y en fila: los
// mensajes nuevos esperaban detrás), la conexión se cortaba antes de terminar y todo empezaba otra
// vez. El bot no leía nada nuevo durante días.
//
// El ajuste agrega una pregunta antes de reintentar: config.filoGiveUpDecrypt(msg). Si responde
// que sí (mensaje viejo o ya reintentado varias veces), se le contesta a WhatsApp "recibido" y deja
// de reenviarlo. La decisión la toma whatsapp-core (_giveUpDecrypt).
//
// Se aplica sobre el archivo instalado de Baileys, una sola vez (queda una marca). Corre al
// construir la imagen (Dockerfile) y también antes de cargar Baileys, por si acaso.

const fs = require('fs');
const path = require('path');

const MARK = 'FILO-PATCH filoGiveUpDecrypt';
const ANCHOR = `                    else {
                        // Skip retry for expired status messages (>24h old)`;
const REPLACEMENT = `                    else {
                        // ${MARK}: no reintentar para siempre mensajes que no se pueden descifrar
                        if (typeof config.filoGiveUpDecrypt === 'function') {
                            let filoGiveUp = false;
                            try {
                                filoGiveUp = await config.filoGiveUpDecrypt(msg, node);
                            }
                            catch (_) { }
                            if (filoGiveUp) {
                                acked = true;
                                return sendMessageAck(node);
                            }
                        }
                        // Skip retry for expired status messages (>24h old)`;

function targetFile() {
  const pkg = require.resolve('@whiskeysockets/baileys/package.json');
  return path.join(path.dirname(pkg), 'lib', 'Socket', 'messages-recv.js');
}

// Devuelve 'applied' | 'already'. Tira error si el archivo no tiene el código esperado
// (otra versión de Baileys): mejor enterarse que quedar sin el arreglo.
function applyBaileysPatch(file = targetFile()) {
  const src = fs.readFileSync(file, 'utf8');
  if (src.includes(MARK)) return 'already';
  const at = src.indexOf(ANCHOR);
  if (at === -1 || src.indexOf(ANCHOR, at + 1) !== -1) {
    throw new Error(`baileysPatch: no se encontró el punto a ajustar en ${file} (¿cambió la versión de Baileys?)`);
  }
  fs.writeFileSync(file, src.replace(ANCHOR, REPLACEMENT));
  return 'applied';
}

function isPatched(file = targetFile()) {
  try { return fs.readFileSync(file, 'utf8').includes(MARK); } catch (_) { return false; }
}

module.exports = { applyBaileysPatch, isPatched, MARK, ANCHOR };
