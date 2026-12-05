const app = require('../server');
const { seedIfEmpty } = require('../seed');

let seedPromise = null;
function ensureSeed() {
  if (!seedPromise) {
    seedPromise = seedIfEmpty().catch((error) => {
      seedPromise = null;
      console.error('Seed failed:', error.message);
    });
  }
  return seedPromise;
}

module.exports = async (req, res) => {
  await ensureSeed();
  return app(req, res);
};
