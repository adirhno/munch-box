// The conversation flow (a simple state machine).
// All products/options live in menu.json. Change texts in TEXT below or in menu.json -> "texts".
const defaultWa = require('./whatsapp');
const menu = require('./menu.json');

const B = menu.business || {};
const HINT = '\n↩️ לחזרה לשלב הקודם כתבו "חזור"';
const TEXT = Object.assign(
  {
    greet: `שלום! 👋 אני העוזר הדיגיטלי של ${B.name || 'העסק'}. איך אפשר לעזור?`,
    chooseProduct: 'מה תרצו להזמין?',
    chooseQty: 'כמה?',
    qtyOther: 'כתבו את הכמות הרצויה (למשל: 7)' + HINT,
    readyNote: 'נודיע לכם בוואטסאפ ברגע שההזמנה מוכנה 🙏\nתודה!',
    skip: 'דלג',
    back: '⬅ חזור',
    askName: 'על איזה שם להרשום את ההזמנה?' + HINT,
    askAddress: 'מה הכתובת למשלוח?' + HINT,
    askWhenPickup: 'באיזו שעה תרצו לאסוף? (למשל: היום ב-17:00)' + HINT,
    askWhenDelivery: 'מתי תרצו שנספק? (למשל: מחר בבוקר)' + HINT,
    askMethod: 'איסוף עצמי או משלוח?',
    cancelled: 'ההזמנה בוטלה.',
    handoff: 'העברתי את הפנייה, ניצור איתכם קשר בהקדם 🙏',
    unsupported: 'אני מבין רק הודעות טקסט ולחיצות על כפתורים. אפשר ללחוץ על "דברו איתי" כדי שנחזור אליכם.',
    pleaseChoose: 'אפשר לבחור באחת האפשרויות 👇'
  },
  menu.texts || {}
);

const RESET_WORDS = ['תפריט', 'ביטול', 'menu'];
const productById = id => (menu.products || []).find(p => p.id === id);
// text shown in the list: the choice name plus its price (unless the name already has a price in it)
const choiceTitle = ch => ch.label + (ch.price && !/₪/.test(ch.label) ? ` ${ch.price}₪` : '');
const countOf = qty => (/^\d{1,3}$/.test(String(qty).trim()) ? Number(qty) : null);
const money = n => `${n}₪`;
// 0.5 -> חצי קילו, 1 -> קילו, 1.5 -> קילו וחצי, 2 -> 2 קילו, 2.5 -> 2 וחצי קילו
const weightText = kg => {
  if (kg === 0.5) return 'חצי קילו';
  if (kg === 1) return 'קילו';
  if (Number.isInteger(kg)) return `${kg} קילו`;
  return Math.floor(kg) === 1 ? 'קילו וחצי' : `${Math.floor(kg)} וחצי קילו`;
};
const priceOf = ch => (ch.price && !/₪/.test(ch.label) ? ` – ${ch.price}₪` : '');
// the menu of a category shown as the question itself, e.g. "קינוחים: • וופל בלגי – 35₪ ..."
const menuText = (product, opt) =>
  `*${product.name}*\n` + opt.choices.map(ch => `• ${ch.label}${priceOf(ch)}${ch.info ? ` (${ch.info})` : ''}`).join('\n') + '\n\nלבחירה לחצו על הכפתור 👇';
const quantitiesOf = p => p.quantities || menu.quantities || ['1', '2', '3', '4', '5'];
const fresh = phone => ({ _id: phone, step: 'home', cart: [], draft: null, info: {}, history: [], updatedAt: Date.now() });
const resetChat = chat => Object.assign(chat, { step: 'home', cart: [], draft: null, info: {}, history: [] });
const BACK_WORDS = ['חזור', 'חזרה', 'אחורה', 'back'];
const backBtn = () => ({ id: 'back', title: TEXT.back });
// what "back" restores: where the customer was before their last answer
const snapshot = chat => ({ step: chat.step, draft: chat.draft, info: chat.info, cart: chat.cart });

async function handle({ db, phone, profileName, input, wa = defaultWa, phoneId = '', onOrder = null }) {
  const chats = db.collection('chats');
  let chat = await chats.findOne({ _id: phone });
  // start over if the last message was more than 6 hours ago
  if (!chat || Date.now() - (chat.updatedAt || 0) > 6 * 3600e3) chat = fresh(phone);
  const ctx = { db, wa, phone, profileName, chat, input, phoneId, onOrder };
  try {
    await route(ctx);
  } finally {
    chat.updatedAt = Date.now();
    await chats.replaceOne({ _id: phone }, chat, { upsert: true });
  }
}

async function route(c) {
  const { chat, input, wa, phone } = c;
  const text = (input.text || '').trim();
  if (input.kind === 'other') {
    await wa.sendText(phone, TEXT.unsupported);
    return sendHome(c);
  }
  if (input.kind === 'text' && RESET_WORDS.includes(text.toLowerCase())) {
    resetChat(chat);
    return sendHome(c);
  }
  if (input.id === 'cancel') {
    resetChat(chat);
    await wa.sendText(phone, TEXT.cancelled);
    return sendHome(c);
  }
  if (input.id === 'back' || (input.kind === 'text' && BACK_WORDS.includes(text.toLowerCase()))) return goBack(c);
  // remember where we were, so "back" can return here
  const before = JSON.stringify(snapshot(chat));
  chat.history = chat.history || [];
  chat.history.push(JSON.parse(before));
  if (chat.history.length > 40) chat.history.shift();
  await (STEPS[chat.step] || STEPS.home)(c);
  // the same question was asked again (invalid answer): nothing to go back to
  if (JSON.stringify(snapshot(chat)) === before) chat.history.pop();
}

// asks again the question that belongs to a step
const REASK = {
  home: c => sendHome(c),
  product: c => startOrder(c),
  option: c => { c.chat.draft.pending.unshift(c.chat.draft.current); return askNextOption(c); },
  note: c => askNote(c),
  qty: c => askQty(c),
  qty_text: c => c.wa.sendText(c.phone, TEXT.qtyOther),
  more: c => c.wa.sendButtons(c.phone, `נוסף להזמנה: ${itemLine(c.chat.cart[c.chat.cart.length - 1])}\nרוצים להוסיף עוד?`, [
    { id: 'more', title: 'להוסיף עוד' }, { id: 'done', title: 'סיום הזמנה' }, { id: 'cancel', title: 'ביטול' }
  ]),
  name: c => c.wa.sendText(c.phone, TEXT.askName),
  method: c => c.wa.sendButtons(c.phone, TEXT.askMethod, [{ id: 'pickup', title: 'איסוף עצמי' }, { id: 'delivery', title: 'משלוח' }, backBtn()]),
  address: c => c.wa.sendText(c.phone, TEXT.askAddress),
  when: c => askWhen(c),
  confirm: c => askConfirm(c)
};

async function goBack(c) {
  const { chat } = c;
  const prev = (chat.history || []).pop();
  if (!prev) return sendHome(c);
  Object.assign(chat, { step: prev.step, draft: prev.draft, info: prev.info, cart: prev.cart });
  return (REASK[chat.step] || REASK.home)(c);
}

// ---------- helpers that send the next question ----------
async function sendHome(c) {
  c.chat.step = 'home';
  return c.wa.sendButtons(c.phone, TEXT.greet, [
    { id: 'order', title: 'הזמנה חדשה' },
    { id: 'info', title: 'שעות ומיקום' },
    { id: 'human', title: 'דברו איתי' }
  ]);
}

async function startOrder(c) {
  c.chat.step = 'product';
  const products = menu.products || [];
  if (products.length > 10) console.warn('Only the first 10 products are shown (WhatsApp list limit).');
  return c.wa.sendList(
    c.phone,
    TEXT.chooseProduct,
    'לתפריט',
    [...products.map(p => ({ id: 'p:' + p.id, title: p.name })), backBtn()],
    'מוצרים'
  );
}

async function askNextOption(c) {
  const { chat, wa, phone } = c;
  const opt = chat.draft.pending.shift(); // next question; a choice can add follow-up questions ("then")
  if (!opt) return askNote(c);
  chat.draft.current = opt;
  chat.step = 'option';
  const product = productById(chat.draft.productId);
  // items that are the menu itself ("flat" categories): show the menu right away instead of a question
  const body = product.flat && chat.draft.picks.length === 0 ? menuText(product, opt) : opt.label;
  const rows = opt.choices.map(ch => ({ id: 'o:' + ch.id, title: choiceTitle(ch) }));
  if (rows.length <= 2) return wa.sendButtons(phone, body, [...rows, backBtn()]);
  return wa.sendList(phone, body, 'בחירה', [...rows, backBtn()]);
}

async function askNote(c) {
  const { chat } = c;
  const product = productById(chat.draft.productId);
  const noteText = chat.draft.note || product.note;
  if (!noteText || chat.draft.noteDone) return askQty(c);
  chat.step = 'note';
  return c.wa.sendButtons(c.phone, noteText + '\n(כתבו בהודעה, או לחצו על "דלג")', [{ id: 'skip', title: TEXT.skip }, backBtn()]);
}

async function askQty(c) {
  const product = productById(c.chat.draft.productId);
  c.chat.step = 'qty';
  const rows = quantitiesOf(product).map((q, i) => ({ id: 'q:' + i, title: q }));
  rows.push({ id: 'q:other', title: 'כמות אחרת' }, backBtn());
  return c.wa.sendList(c.phone, TEXT.chooseQty, 'כמות', rows, 'כמויות');
}

// turns the draft into a cart line. "flat" products are the items themselves (the first choice is the item name).
function buildItem(chat, qty) {
  const product = productById(chat.draft.productId);
  const picks = chat.draft.picks;
  let unit = product.price || null;
  picks.forEach(p => {
    if (p.price) unit = p.price;      // the choice has its own price
    if (p.add) unit = (unit || 0) + p.add; // the choice adds to the price (e.g. extra scoop +5)
  });
  const kg = picks.reduce((s, p) => s || p.weightKg || 0, 0); // weight of one unit, e.g. an ice cream box
  const labels = picks.map(p => p.label);
  const flat = product.flat && labels.length;
  const item = { product: flat ? labels[0] : product.name, selections: flat ? labels.slice(1) : labels, qty };
  if (chat.draft.noteText) item.selections.push(chat.draft.noteText);
  const n = countOf(qty);
  if (unit && n) { item.unitPrice = unit; item.lineTotal = unit * n; }
  if (kg && n) item.qtyNote = `${weightText(kg * n)} סה"כ`;
  return item;
}

async function addToCart(c, qty) {
  const { chat, wa, phone } = c;
  const item = buildItem(chat, qty);
  chat.cart.push(item);
  chat.draft = null;
  chat.step = 'more';
  return wa.sendButtons(phone, `נוסף להזמנה: ${itemLine(item)}\nרוצים להוסיף עוד?`, [
    { id: 'more', title: 'להוסיף עוד' },
    { id: 'done', title: 'סיום הזמנה' },
    { id: 'cancel', title: 'ביטול' }
  ]);
}

// total only when every line has a known price
const cartTotal = cart => (cart.length && cart.every(it => it.lineTotal) ? cart.reduce((s, it) => s + it.lineTotal, 0) : null);

const itemLine = it =>
  `${it.product}${it.selections.length ? ' (' + it.selections.join(', ') + ')' : ''} ${countOf(it.qty) ? '× ' : '– '}${it.qty}${it.qtyNote ? ` (${it.qtyNote})` : ''}${it.lineTotal ? ' – ' + money(it.lineTotal) : ''}`;

function summaryText(chat) {
  const lines = chat.cart.map((it, i) => `${i + 1}. ${itemLine(it)}`);
  const i = chat.info;
  return [
    '📝 סיכום ההזמנה:',
    ...lines,
    ...(cartTotal(chat.cart) ? ['', `סה"כ: ${money(cartTotal(chat.cart))}`] : []),
    '',
    `שם: ${i.name}`,
    `${i.method}${i.address ? ': ' + i.address : ''}`,
    `מתי: ${i.when}`
  ].join('\n');
}

async function askConfirm(c) {
  c.chat.step = 'confirm';
  return c.wa.sendButtons(c.phone, summaryText(c.chat) + '\n\nלאשר?', [
    { id: 'confirm', title: 'אישור ההזמנה' },
    { id: 'cancel', title: 'ביטול' },
    backBtn()
  ]);
}

async function askWhen(c) {
  c.chat.step = 'when';
  return c.wa.sendText(c.phone, c.chat.info.method === 'משלוח' ? TEXT.askWhenDelivery : TEXT.askWhenPickup);
}

async function handoff(c) {
  await c.db.collection('requests').insertOne({
    phone: c.phone,
    name: c.profileName || '',
    status: 'new',
    createdAt: new Date()
  });
  resetChat(c.chat);
  return c.wa.sendText(c.phone, TEXT.handoff);
}

async function saveOrder(c) {
  const { db, chat, wa, phone, profileName } = c;
  const counter = await db
    .collection('counters')
    .findOneAndUpdate({ _id: 'orders' }, { $inc: { n: 1 } }, { upsert: true, returnDocument: 'after' });
  const n = counter.n;
  const order = {
    n,
    phone,
    phoneId: c.phoneId || '',
    whatsappName: profileName || '',
    customerName: chat.info.name,
    method: chat.info.method,
    address: chat.info.address || '',
    when: chat.info.when,
    items: chat.cart,
    total: cartTotal(chat.cart),
    status: 'new',
    createdAt: new Date()
  };
  await db.collection('orders').insertOne(order);
  if (c.onOrder) Promise.resolve(c.onOrder(order)).catch(e => console.error('onOrder error', e));
  const text = `✅ ההזמנה התקבלה! מספר הזמנה: #${n}\n\n${summaryText(chat)}\n\n${TEXT.readyNote}`;
  resetChat(chat);
  return wa.sendText(phone, text);
}

// ---------- one handler per step ----------
const STEPS = {
  async home(c) {
    switch (c.input.id) {
      case 'order':
        return startOrder(c);
      case 'info':
        await c.wa.sendText(c.phone, `🕒 ${B.hours || ''}\n📍 ${B.address || ''}`);
        return sendHome(c);
      case 'human':
        return handoff(c);
      default:
        return sendHome(c);
    }
  },

  async product(c) {
    const id = (c.input.id || '').startsWith('p:') ? c.input.id.slice(2) : null;
    const product = id && productById(id);
    if (!product) return startOrder(c);
    c.chat.draft = { productId: product.id, pending: JSON.parse(JSON.stringify(product.options || [])), picks: [] };
    return askNextOption(c);
  },

  async option(c) {
    const { chat, input } = c;
    const opt = chat.draft.current;
    const choice = opt && opt.choices.find(ch => 'o:' + ch.id === input.id);
    if (!choice) { chat.draft.pending.unshift(opt); return askNextOption(c); }
    chat.draft.picks.push({ label: choice.label, price: choice.price || 0, add: choice.add || 0, weightKg: choice.weightKg || 0 });
    if (choice.note) chat.draft.note = choice.note;
    if (choice.then) chat.draft.pending.unshift(...JSON.parse(JSON.stringify(choice.then)));
    return askNextOption(c);
  },

  async note(c) {
    const { chat, input } = c;
    if (input.id === 'skip') chat.draft.noteText = '';
    else if (input.kind === 'text' && input.text.trim()) chat.draft.noteText = input.text.trim().slice(0, 80);
    else return askNote(c);
    chat.draft.noteDone = true;
    return askQty(c);
  },

  async qty(c) {
    const { input, chat } = c;
    const product = productById(chat.draft.productId);
    if (input.id === 'q:other') {
      chat.step = 'qty_text';
      return c.wa.sendText(c.phone, TEXT.qtyOther);
    }
    const m = /^q:(\d+)$/.exec(input.id || '');
    const qty = m && quantitiesOf(product)[Number(m[1])];
    if (!qty) return askQty(c);
    return addToCart(c, qty);
  },

  async qty_text(c) {
    if (c.input.kind !== 'text' || !c.input.text.trim()) return c.wa.sendText(c.phone, TEXT.qtyOther);
    return addToCart(c, c.input.text.trim().slice(0, 60));
  },

  async more(c) {
    if (c.input.id === 'more') return startOrder(c);
    if (c.input.id === 'done') {
      c.chat.step = 'name';
      return c.wa.sendText(c.phone, TEXT.askName);
    }
    return c.wa.sendText(c.phone, TEXT.pleaseChoose);
  },

  async name(c) {
    if (c.input.kind !== 'text' || !c.input.text.trim()) return c.wa.sendText(c.phone, TEXT.askName);
    c.chat.info.name = c.input.text.trim().slice(0, 60);
    if (B.delivery) {
      c.chat.step = 'method';
      return c.wa.sendButtons(c.phone, TEXT.askMethod, [
        { id: 'pickup', title: 'איסוף עצמי' },
        { id: 'delivery', title: 'משלוח' },
        backBtn()
      ]);
    }
    c.chat.info.method = 'איסוף עצמי';
    return askWhen(c);
  },

  async method(c) {
    if (c.input.id === 'pickup') {
      c.chat.info.method = 'איסוף עצמי';
      return askWhen(c);
    }
    if (c.input.id === 'delivery') {
      c.chat.info.method = 'משלוח';
      c.chat.step = 'address';
      return c.wa.sendText(c.phone, TEXT.askAddress);
    }
    return c.wa.sendText(c.phone, TEXT.pleaseChoose);
  },

  async address(c) {
    if (c.input.kind !== 'text' || !c.input.text.trim()) return c.wa.sendText(c.phone, TEXT.askAddress);
    c.chat.info.address = c.input.text.trim().slice(0, 150);
    return askWhen(c);
  },

  async when(c) {
    if (c.input.kind !== 'text' || !c.input.text.trim()) return askWhen(c);
    c.chat.info.when = c.input.text.trim().slice(0, 80);
    return askConfirm(c);
  },

  async confirm(c) {
    if (c.input.id === 'confirm') return saveOrder(c);
    return c.wa.sendText(c.phone, TEXT.pleaseChoose);
  }
};

module.exports = { handle };