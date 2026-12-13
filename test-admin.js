// Tests the admin logic without a real server or database: npm run test:admin
// (express and mongodb are replaced with tiny stand-ins, so this runs anywhere)
const assert = require('assert');
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'mongodb') return { ObjectId: class { constructor(id) { this.id = id; } } };
  return origLoad.call(this, request, ...rest);
};
const { mountAdmin } = require('./admin');

// ---- fake collections
function col(docs) {
  const match = (d, f) =>
    Object.entries(f).every(([k, v]) =>
      v && v.$in ? v.$in.includes(d[k])
      : v && typeof v === 'object' && '$ne' in v ? d[k] !== v.$ne
      : v && typeof v === 'object' && '$lt' in v ? d[k] !== undefined && d[k] < v.$lt
      : v && v.id ? d[k] === v.id : d[k] === v);
  return {
    docs,
    find(f = {}) {
      let r = docs.filter(d => match(d, f));
      const q = {
        sort(s) { const [k, dir] = Object.entries(s)[0]; r = r.slice().sort((a, b) => (a[k] > b[k] ? 1 : -1) * dir); return q; },
        limit(n) { r = r.slice(0, n); return q; },
        toArray: async () => r
      };
      return q;
    },
    countDocuments: async f => docs.filter(d => match(d, f || {})).length,
    findOne: async f => docs.find(d => match(d, f)) || null,
    updateOne: async (f, u) => {
      const d = docs.find(x => match(x, f));
      if (d) Object.assign(d, u.$set);
      return { matchedCount: d ? 1 : 0 };
    },
    updateMany: async (f, u) => {
      const hit = docs.filter(x => match(x, f));
      hit.forEach(d => Object.assign(d, u.$set));
      return { matchedCount: hit.length };
    },
    findOneAndUpdate: async (f, u, o = {}) => {
      let hit = docs.filter(x => match(x, f));
      if (o.sort) { const [k, dir] = Object.entries(o.sort)[0]; hit = hit.slice().sort((a, b) => (a[k] > b[k] ? 1 : -1) * dir); }
      if (hit[0]) Object.assign(hit[0], u.$set);
      return hit[0] || null;
    }
  };
}
const orders = col([
  { n: 1, status: 'new', customerName: 'דני', phone: '972500000001', phoneId: 'PID', items: [{ product: 'עוף', selections: ['בלי עור'], qty: 'קילו' }], method: 'איסוף עצמי', when: 'היום', createdAt: new Date(2) },
  { n: 2, status: 'ready', customerName: 'רונית', phone: '972500000002', phoneId: 'PID', items: [], method: 'איסוף עצמי', when: 'מחר', createdAt: new Date(1) },
  { n: 3, status: 'done', customerName: 'x', phone: '1', items: [], method: 'm', when: 'w', createdAt: new Date(0) }
]);
const requests = col([{ _id: 'a'.repeat(24), status: 'new', name: 'מישהו', phone: '972500000009', createdAt: new Date() }]);
const db = { collection: n => ({ orders, requests }[n]) };

// ---- fake express app: collects routes
const routes = [];
const mws = [];
const app = {
  get: (p, ...h) => routes.push(['GET', p, h]),
  post: (p, ...h) => routes.push(['POST', p, h]),
  use: (p, h) => mws.push([p, h])
};
const sent = [];
let sendResult = { ok: true };
mountAdmin(app, () => db, {
  password: 'pw123', secret: 'secret',
  whatsapp: { forPhone: id => ({ sendText: async (to, text) => { sent.push({ id, to, text }); return sendResult; } }) }
});

async function call(method, url, { body = {}, cookie = '', ip = '1.1.1.1', headers = {} } = {}) {
  const [pathname, qs] = url.split('?');
  const req = { method, path: pathname, headers: cookie ? { cookie, ...headers } : { ...headers }, ip, body, query: Object.fromEntries(new URLSearchParams(qs || '')), params: {}, secure: true };
  const res = { code: 200, headers: {}, out: undefined, redirected: null, file: null,
    status(c) { this.code = c; return this; }, set(k, v) { this.headers[k] = v; return this; }, setHeader(k, v) { this.headers[k] = v; },
    json(o) { this.out = o; return this; }, send(t) { this.out = t; return this; }, redirect(u) { this.redirected = u; return this; }, sendFile(f) { this.file = f; return this; } };
  const route = routes.find(([m, p]) => {
    if (m !== method) return false;
    const rx = new RegExp('^' + p.replace(/:[^/]+/g, '([^/]+)') + '$');
    const mm = rx.exec(pathname);
    if (!mm) return false;
    const names = (p.match(/:[^/]+/g) || []).map(x => x.slice(1));
    names.forEach((nme, i) => (req.params[nme] = mm[i + 1]));
    return true;
  });
  assert(route, 'no route for ' + method + ' ' + pathname);
  const chain = [...mws.filter(([p]) => pathname.startsWith(p)).map(([, h]) => h), ...route[2]];
  let i = 0;
  const next = async () => { const h = chain[i++]; if (h) await h(req, res, next); };
  await next();
  return res;
}

(async () => {
  // not logged in
  let r = await call('GET', '/admin');
  assert.strictEqual(r.redirected, '/admin/login');
  r = await call('GET', '/admin/api/orders');
  assert.strictEqual(r.code, 401);

  // wrong then right password
  r = await call('POST', '/admin/login', { body: { password: 'nope' } });
  assert.strictEqual(r.redirected, '/admin/login?error=1');
  r = await call('POST', '/admin/login', { body: { password: 'pw123' } });
  assert.strictEqual(r.redirected, '/admin');
  const setCookie = r.headers['Set-Cookie'];
  assert(/HttpOnly/.test(setCookie) && /SameSite=Lax/.test(setCookie) && /Secure/.test(setCookie));
  const cookie = setCookie.split(';')[0];

  // forged cookie is rejected
  r = await call('GET', '/admin/api/orders', { cookie: 'admin_session=' + encodeURIComponent(Date.now() + 99999 + '.deadbeef') });
  assert.strictEqual(r.code, 401);

  // page + orders API
  r = await call('GET', '/admin', { cookie });
  assert(/admin\.html$/.test(r.file));
  r = await call('GET', '/admin/api/orders?view=active', { cookie });
  assert.deepStrictEqual(r.out.orders.map(o => o.n), [2, 1]);       // oldest first
  assert.strictEqual(r.out.counts.new, 1);
  assert.strictEqual(r.out.counts.requests, 1);
  assert(!('phoneId' in r.out.orders[0]));                          // internal field not exposed
  r = await call('GET', '/admin/api/orders?view=done', { cookie });
  assert.deepStrictEqual(r.out.orders.map(o => o.n), [3]);

  // status changes
  r = await call('POST', '/admin/api/orders/1/status', { cookie, body: { status: 'preparing' } });
  assert.strictEqual(orders.docs[0].status, 'preparing');
  r = await call('POST', '/admin/api/orders/1/status', { cookie, body: { status: 'hacked' } });
  assert.strictEqual(r.code, 400);
  r = await call('POST', '/admin/api/orders/99/status', { cookie, body: { status: 'done' } });
  assert.strictEqual(r.code, 404);

  // notify customer: success, then the 24-hour-window failure
  r = await call('POST', '/admin/api/orders/2/notify', { cookie });
  assert.strictEqual(r.out.ok, true);
  assert.strictEqual(sent[0].id, 'PID');
  assert.strictEqual(sent[0].to, '972500000002');
  assert(sent[0].text.includes('רונית') && sent[0].text.includes('#2'));
  assert(orders.docs[1].notifiedAt);
  sendResult = { ok: false, code: 131047, message: 'window' };
  r = await call('POST', '/admin/api/orders/1/notify', { cookie });
  assert.strictEqual(r.code, 502);
  assert.strictEqual(r.out.reason, 'window');
  assert(!orders.docs[0].notifiedAt);

  // requests
  r = await call('GET', '/admin/api/requests', { cookie });
  assert.strictEqual(r.out.requests.length, 1);
  r = await call('POST', '/admin/api/requests/' + 'a'.repeat(24) + '/done', { cookie });
  assert.strictEqual(requests.docs[0].status, 'done');
  r = await call('POST', '/admin/api/requests/zzz/done', { cookie });
  assert.strictEqual(r.code, 400);

  // login rate limit
  let last;
  for (let i = 0; i < 12; i++) last = await call('POST', '/admin/login', { body: { password: 'x' }, ip: '9.9.9.9' });
  assert.strictEqual(last.code, 429);

  // logout
  r = await call('POST', '/admin/logout', { cookie });
  assert(/Max-Age=0/.test(r.headers['Set-Cookie']));

  console.log('admin OK');
})().catch(e => { console.error('FAILED', e); process.exit(1); });
