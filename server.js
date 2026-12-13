require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const { handle } = require('./flow');
const whatsapp = require('./whatsapp');
const { mountAdmin } = require('./admin');
const { notifyOwner } = require('./notify');

// PHONE_NUMBER_ID is optional: the bot replies from the number that received the message
const required = ['MONGODB_URI', 'WHATSAPP_TOKEN', 'VERIFY_TOKEN', 'ADMIN_KEY'];
const missing = required.filter(k => !process.env[k]);
if (missing.length) {
  console.error('Missing environment variables: ' + missing.join(', ') + ' (see .env.example)');
  process.exit(1);
}

const { VERIFY_TOKEN, APP_SECRET, ADMIN_KEY } = process.env;
const PORT = process.env.PORT || 3000;
const app = express();
app.set('trust proxy', 1);
// keep the raw body so we can check Meta's signature
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => (req.rawBody = buf) }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(require('path').join(__dirname, 'public')));

const client = new MongoClient(process.env.MONGODB_URI);
let db;

// ---------- webhook ----------
app.get('/health', (req, res) => res.send('ok'));

// Meta calls this once to verify your webhook URL
app.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === VERIFY_TOKEN) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

function validSignature(req) {
  const sig = req.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(req.rawBody || '').digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function normalize(m) {
  if (m.type === 'text') return { kind: 'text', text: m.text.body };
  if (m.type === 'interactive') {
    const r = m.interactive.button_reply || m.interactive.list_reply;
    if (r) return { kind: 'reply', id: r.id, text: r.title };
  }
  return { kind: 'other' };
}

// every incoming WhatsApp message arrives here
app.post('/webhook', async (req, res) => {
  console.log('webhook POST received:', JSON.stringify(req.body).slice(0, 600));
  if (APP_SECRET && !validSignature(req)) {
    console.error('Rejected: bad signature (check APP_SECRET)');
    return res.sendStatus(401);
  }
  res.sendStatus(200); // answer Meta right away, then process
  try {
    for (const entry of req.body.entry || []) {
      for (const change of entry.changes || []) {
        const v = change.value || {};
        // reply from the same number the customer wrote to
        const phoneId = (v.metadata && v.metadata.phone_number_id) || process.env.PHONE_NUMBER_ID;
        const wa = whatsapp.forPhone(phoneId);
        const names = {};
        (v.contacts || []).forEach(c => (names[c.wa_id] = c.profile && c.profile.name));
        for (const m of v.messages || []) {
          // Meta may deliver the same message twice: ignore duplicates
          try {
            await db.collection('seen').insertOne({ _id: m.id, createdAt: new Date() });
          } catch (e) {
            continue;
          }
          console.log('message from', m.from, 'via', phoneId, JSON.stringify(normalize(m)));
          try {
            await handle({ db, phone: m.from, profileName: names[m.from], input: normalize(m), wa, phoneId, onOrder: notifyOwner });
          } catch (e) {
            console.error('handle error', e);
          }
        }
      }
    }
  } catch (e) {
    console.error('webhook error', e);
  }
});

// ---------- admin area: /admin (login with ADMIN_PASSWORD, or ADMIN_KEY if not set) ----------
mountAdmin(app, () => db, {
  password: process.env.ADMIN_PASSWORD || ADMIN_KEY,
  secret: process.env.SESSION_SECRET || ADMIN_KEY,
  whatsapp
});

(async () => {
  await client.connect();
  db = client.db(process.env.DB_NAME || 'munchbox');
  await db.collection('seen').createIndex({ createdAt: 1 }, { expireAfterSeconds: 86400 });
  app.listen(PORT, () => console.log('Running on port ' + PORT));
})().catch(e => {
  console.error(e);
  process.exit(1);
});
