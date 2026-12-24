// Errores de descifrado: se resumen por negocio en vez de imprimirse uno por uno.
// Correr: `node --test backend/tests/whatsapp_signal_logs.test.js`
const test   = require('node:test');
const assert = require('node:assert/strict');

test('Bad MAC y clave desfasada se resumen por negocio; el resto se sigue viendo', () => {
  const orig = { warn: console.warn, error: console.error };
  const out = [];
  console.warn = (...a) => out.push(a.join(' '));
  console.error = (...a) => out.push(a.join(' '));
  try {
    const q = require('../src/services/quietSignalLogs');
    q.install();
    q.shopContext.run({ shopId: 516 }, () => {
      for (let i = 0; i < 50; i++) console.error('Session error:SessionError: Over 2000 messages into the future!\n    at x');
      console.error('Failed to decrypt message with any known session...');
    });
    q.shopContext.run({ shopId: 641 }, () => console.error('Session error:Error: Bad MAC'));
    assert.equal(out.length, 0);
    q.flushDecrypt();
    assert.equal(out.length, 1);
    assert.match(out[0], /negocio 516: 0 Bad MAC, 50 con clave desfasada, 1 sin descifrar · negocio 641: 1 Bad MAC$/);
    console.error('Session error:SessionError: No sessions');
    assert.equal(out.length, 2);
    assert.match(out[1], /No sessions/);
  } finally { Object.assign(console, orig); }
});
