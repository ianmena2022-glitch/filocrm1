// Aplica el ajuste de FILO a Baileys (ver src/services/baileysPatch.js). Corre en el Dockerfile.
const { applyBaileysPatch } = require('../src/services/baileysPatch');
try {
  console.log(`[baileysPatch] ${applyBaileysPatch()}`);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
