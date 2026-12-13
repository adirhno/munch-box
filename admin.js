// Admin area for the shop owner: login, orders API, and the page itself.
const crypto = require('crypto');
const path = require('path');
const { ObjectId } = require('mongodb');
const menu = require('./menu.json');

const STATUSES = ['new', 'preparing', 'ready', 'done', 'cancelled'];
const ACTIVE = ['new', 'preparing', 'ready'];
const COOKIE = 'admin_session';
const MAX_AGE_MS = 30 * 24 * 3600e3;

function mountAdmin(app, getDb, { password, secret, whatsapp }) {
  const sign = v => crypto.createHmac('sha256', secret).update(v).digest('hex');
  const safeEq = (a, b) => {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };

  const readCookie = req => {
    const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='));
    return m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : '';
  };
  const isAuthed = req => {
    const [exp, sig] = readCookie(req).split('.');
    return !!(exp && sig && Number(exp) > Date.now() && safeEq(sig, sign(exp)));
  };
  const setSession = (req, res) => {
    const exp = String(Date.now() + MAX_AGE_MS);
    const secure = req.secure ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${COOKIE}=${encodeURIComponent(exp + '.' + sign(exp))}; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=${MAX_AGE_MS / 1000}${secure}`
    );
  };
  const clearSession = res =>
    res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=0`);

  // login brute-force limit: 10 tries per IP per 15 minutes
  const tries = new Map();
  const tooMany = ip => {
    const now = Date.now();
    const list = (tries.get(ip) || []).filter(t => now - t < 900e3);
    list.push(now);
    tries.set(ip, list);
    return list.length > 10;
  };

  const page = (res, file) => {
    res.set('Cache-Control', 'no-store');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'"
    );
    res.sendFile(path.join(__dirname, file));
  };
  // pages go to the login screen; the JSON API answers 401
  const needAuth = (req, res, next) => (isAuthed(req) ? next() : res.redirect('/admin/login'));
  const needAuthApi = (req, res, next) => (isAuthed(req) ? next() : res.status(401).json({ error: 'unauthorized' }));

  // ---- login / logout
  app.get('/admin/login', (req, res) => (isAuthed(req) ? res.redirect('/admin') : page(res, 'admin-login.html')));
  app.post('/admin/login', (req, res) => {
    if (tooMany(req.ip)) return res.status(429).send('יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.');
    if (!safeEq(req.body.password || '', password)) return res.redirect('/admin/login?error=1');
    setSession(req, res);
    res.redirect('/admin');
  });
  app.post('/admin/logout', (req, res) => {
    clearSession(res);
    res.redirect('/admin/login');
  });

  // ---- the page
  app.get('/admin', needAuth, (req, res) => page(res, 'admin.html'));
  // old bookmark
  app.get('/admin/orders', (req, res) => res.redirect('/admin'));

  // ---- API
  app.use('/admin/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    needAuthApi(req, res, next);
  });

  const clean = o => ({
    n: o.n,
    status: o.status,
    customerName: o.customerName,
    phone: o.phone,
    items: o.items,
    method: o.method,
    address: o.address,
    when: o.when,
    total: o.total || null,
    createdAt: o.createdAt,
    notifiedAt: o.notifiedAt || null
  });

  app.get('/admin/api/orders', async (req, res) => {
    try {
      const db = getDb();
      const view = req.query.view === 'done' ? 'done' : 'active';
      const filter = view === 'done' ? { status: { $in: ['done', 'cancelled'] } } : { status: { $in: ACTIVE } };
      const orders = await db
        .collection('orders')
        .find(filter)
        .sort({ createdAt: view === 'done' ? -1 : 1 })
        .limit(view === 'done' ? 100 : 200)
        .toArray();
      const [cNew, cPrep, cReady, cReq] = await Promise.all([
        db.collection('orders').countDocuments({ status: 'new' }),
        db.collection('orders').countDocuments({ status: 'preparing' }),
        db.collection('orders').countDocuments({ status: 'ready' }),
        db.collection('requests').countDocuments({ status: 'new' })
      ]);
      res.json({
        orders: orders.map(clean),
        counts: { new: cNew, preparing: cPrep, ready: cReady, active: cNew + cPrep + cReady, requests: cReq },
        business: (menu.business && menu.business.name) || '',
        serverTime: Date.now()
      });
    } catch (e) {
      console.error('admin orders error', e);
      res.status(500).json({ error: 'server' });
    }
  });

  app.post('/admin/api/orders/:n/status', async (req, res) => {
    const status = req.body && req.body.status;
    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'bad status' });
    try {
      const r = await getDb().collection('orders').updateOne({ n: Number(req.params.n) }, { $set: { status, statusAt: new Date() } });
      if (!r.matchedCount) return res.status(404).json({ error: 'not found' });
      res.json({ ok: true });
    } catch (e) {
      console.error('admin status error', e);
      res.status(500).json({ error: 'server' });
    }
  });

  // tell the customer on WhatsApp that the order is ready
  app.post('/admin/api/orders/:n/notify', async (req, res) => {
    try {
      const col = getDb().collection('orders');
      const order = await col.findOne({ n: Number(req.params.n) });
      if (!order) return res.status(404).json({ error: 'not found' });
      const biz = (menu.business && menu.business.name) || 'העסק';
      const text = `שלום ${order.customerName}, ההזמנה שלך (#${order.n}) מוכנה ל${order.method === 'משלוח' ? 'משלוח' : 'איסוף'} ב${biz} 🙌`;
      const wa = whatsapp.forPhone(order.phoneId || process.env.PHONE_NUMBER_ID);
      const r = await wa.sendText(order.phone, text);
      if (!r.ok) {
        // 131047 = more than 24 hours since the customer last wrote
        const reason = r.code === 131047 ? 'window' : 'error';
        return res.status(502).json({ ok: false, reason, message: r.message });
      }
      await col.updateOne({ n: order.n }, { $set: { notifiedAt: new Date() } });
      res.json({ ok: true });
    } catch (e) {
      console.error('admin notify error', e);
      res.status(500).json({ error: 'server' });
    }
  });

  app.get('/admin/api/requests', async (req, res) => {
    try {
      const rows = await getDb().collection('requests').find({ status: 'new' }).sort({ createdAt: -1 }).limit(50).toArray();
      res.json({
        requests: rows.map(r => ({ id: String(r._id), name: r.name || '', phone: r.phone, createdAt: r.createdAt }))
      });
    } catch (e) {
      console.error('admin requests error', e);
      res.status(500).json({ error: 'server' });
    }
  });

  app.post('/admin/api/requests/:id/done', async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(400).json({ error: 'bad id' });
    try {
      await getDb().collection('requests').updateOne({ _id: new ObjectId(req.params.id) }, { $set: { status: 'done' } });
      res.json({ ok: true });
    } catch (e) {
      console.error('admin request error', e);
      res.status(500).json({ error: 'server' });
    }
  });
}

module.exports = { mountAdmin };
