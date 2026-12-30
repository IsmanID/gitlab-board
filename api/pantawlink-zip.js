// Vercel Function: /api/pantawlink-zip — unduh zip plugin Pantawlink
// (pilot install). Logika + auth di lib/handlers.js; tanpa sesi 401
// (middleware juga menjaga route ini).
const { handlePantawlinkZip } = require('../lib/handlers');

module.exports = async (req, res) => {
  try {
    const out = await handlePantawlinkZip({
      method: req.method, headers: req.headers,
      query: req.query || {}, body: {}, socket: req.socket,
    });
    for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
    if (out.body) return res.status(out.status).send(out.body);
    return res.status(out.status).json(out.json);
  } catch (e) {
    return res.status(502).json({ error: String((e && e.message) || e) });
  }
};
