// Vercel Function: /api/report — logika di lib/handlers.js
const { handleReport } = require('../lib/handlers');

module.exports = async (req, res) => {
  try {
    const body = typeof req.body === 'string'
      ? JSON.parse(req.body || '{}') : (req.body || {});
    const out = await handleReport({
      method: req.method, headers: req.headers,
      query: req.query || {}, body, socket: req.socket,
    });
    for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
    res.status(out.status).json(out.json);
  } catch (e) {
    res.status(502).json({ error: String((e && e.message) || e) });
  }
};
