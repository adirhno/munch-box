// Optional: tell the owner about a new order on Telegram.
// Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in the environment to turn it on.
const menu = require('./menu.json');

const itemLine = it =>
  `${it.product}${it.selections && it.selections.length ? ' (' + it.selections.join(', ') + ')' : ''} – ${it.qty}`;

async function notifyOwner(order) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  const lines = [
    `🛒 הזמנה חדשה #${order.n}${menu.business && menu.business.name ? ' – ' + menu.business.name : ''}`,
    ...order.items.map(itemLine),
    '',
    `👤 ${order.customerName} (${order.phone})`,
    `${order.method}${order.address ? ': ' + order.address : ''}`
  ];
  if (order.when) lines.push(`⏰ ${order.when}`);
  if (process.env.ADMIN_URL) lines.push('', process.env.ADMIN_URL.replace(/\/$/, '') + '/admin');
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: lines.join('\n') })
  });
  if (!res.ok) console.error('Telegram notify error', res.status, await res.text());
}

module.exports = { notifyOwner };