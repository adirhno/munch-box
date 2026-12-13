// Runs the whole order flow in memory (no WhatsApp, no MongoDB): npm test
const assert = require('assert');
const { handle } = require('./flow');

function fakeDb() {
  const cols = {};
  const col = name =>
    (cols[name] = cols[name] || {
      docs: [],
      async findOne(q) { return this.docs.find(d => d._id === q._id) || null; },
      async replaceOne(q, doc) { this.docs = this.docs.filter(d => d._id !== q._id); this.docs.push(JSON.parse(JSON.stringify(doc))); },
      async insertOne(doc) { this.docs.push(doc); },
      async findOneAndUpdate(q, u) {
        let d = this.docs.find(x => x._id === q._id);
        if (!d) { d = { _id: q._id, n: 0 }; this.docs.push(d); }
        d.n += u.$inc.n;
        return d;
      }
    });
  return { collection: col };
}

const sent = [];
const wa = {
  sendText: async (to, t) => sent.push(['text', t]),
  sendButtons: async (to, t, b) => sent.push(['buttons', t, b.map(x => x.id)]),
  sendList: async (to, t, l, r) => sent.push(['list', t, r.map(x => x.id)])
};

(async () => {
  const db = fakeDb();
  const notified = [];
  const say = input => handle({ db, phone: '972500000000', profileName: 'Test', input, wa, phoneId: 'PID1', onOrder: async o => notified.push(o) });
  const reply = id => say({ kind: 'reply', id });
  const text = t => say({ kind: 'text', text: t });

  await text('היי');                 // greeting
  await reply('order');              // category list
  await reply('p:desserts');         // which dessert?
  await reply('o:waffle');           // note: which ice cream / chocolate?
  await text('וניל ושוקולד לבן');    // quantity
  await reply('q:0');                // added (1 waffle) -> more?
  await reply('more');
  await reply('p:hot');
  await reply('o:hafuch');           // no note -> quantity
  await reply('q:1');                // 2 hafuch
  await reply('more');
  await reply('p:milkshake');
  await reply('o:oreo');
  await reply('q:other');
  await text('3');                   // 3 milkshakes
  await reply('done');               // name
  await text('דני');                 // when
  await text('היום ב-17:00');        // confirm
  const confirmMsg = sent[sent.length - 1];
  assert(confirmMsg[1].includes('סה"כ: 145₪'), 'total in summary: ' + confirmMsg[1]);   // 40 + 2*15 + 3*25
  await reply('confirm');            // saved

  const orders = db.collection('orders').docs;
  assert.strictEqual(orders.length, 1);
  const [waffle, hafuch, shake] = orders[0].items;
  assert.strictEqual(waffle.product, 'וופל בלגי');                       // flat product: the item itself
  assert.deepStrictEqual(waffle.selections, ['וניל ושוקולד לבן']);       // note saved with the item
  assert.strictEqual(waffle.lineTotal, 40);
  assert.strictEqual(hafuch.product, 'הפוך');
  assert.strictEqual(hafuch.qty, '2');
  assert.strictEqual(hafuch.lineTotal, 30);
  assert.strictEqual(shake.product, 'מילקשייק');
  assert.deepStrictEqual(shake.selections, ['אוריו']);
  assert.strictEqual(shake.lineTotal, 75);
  assert.strictEqual(orders[0].total, 145);
  assert.strictEqual(orders[0].customerName, 'דני');
  assert.strictEqual(orders[0].phoneId, 'PID1');
  assert.strictEqual(notified.length, 1);
  assert.strictEqual(notified[0].n, orders[0].n);

  // second order: skipping the note, and an item without a known price -> no total
  await reply('order');
  await reply('p:desserts');
  await reply('o:cookies');
  await reply('skip');
  await reply('q:0');
  await reply('done');
  await text('רונית');
  await text('מחר');
  await reply('confirm');
  const second = db.collection('orders').docs[1];
  assert.strictEqual(second.items[0].product, 'קוקיז בטעמים');
  assert.deepStrictEqual(second.items[0].selections, []);
  assert.strictEqual(second.total, null);
  assert.strictEqual(second.n, orders[0].n + 1);

  // croissant has no options, only a note
  await reply('order');
  await reply('p:pastry');
  await text('פיסטוק');
  await reply('q:1');
  assert.strictEqual(sent[sent.length - 1][0], 'buttons');
  assert(/קרואסון גלידה \(פיסטוק\) × 2 – 70₪/.test(sent[sent.length - 1][1]), sent[sent.length - 1][1]);
  console.log('OK - order saved:', JSON.stringify(orders[0].items), 'total', orders[0].total);
  console.log('Messages sent:', sent.length);
})().catch(e => { console.error('FAILED', e); process.exit(1); });
