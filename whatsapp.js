// Thin wrapper around the WhatsApp Cloud API "messages" endpoint.
// The sending number is taken from each incoming message (metadata.phone_number_id),
// so PHONE_NUMBER_ID in .env is only a fallback.
// Limits (WhatsApp): reply buttons max 3, title max 20 chars.
// List: max 10 rows total, row title max 24 chars, button label max 20 chars.
const VERSION = process.env.GRAPH_VERSION || 'v21.0';

const trunc = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));

async function api(phoneId, to, body) {
  if (!phoneId) {
    console.error('WhatsApp send skipped: no phone number ID (set PHONE_NUMBER_ID or receive a message first)');
    return { ok: false, status: 0, code: 0, message: 'no phone number id' };
  }
  const url = `https://graph.facebook.com/${VERSION}/${phoneId}/messages`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, ...body })
    });
    if (res.ok) return { ok: true, status: res.status };
    const text = await res.text();
    console.error('WhatsApp send error', res.status, text);
    let err = {};
    try { err = JSON.parse(text).error || {}; } catch (e) {}
    return { ok: false, status: res.status, code: err.code || 0, message: err.message || text.slice(0, 200) };
  } catch (e) {
    console.error('WhatsApp send failed', e);
    return { ok: false, status: 0, code: 0, message: String(e.message || e) };
  }
}

// Returns send functions bound to one sending number.
function forPhone(phoneId) {
  const send = (to, body) => api(phoneId, to, body);

  const sendText = (to, text) => send(to, { type: 'text', text: { body: text } });

  // buttons: [{id, title}] (max 3)
  const sendButtons = (to, text, buttons) =>
    send(to, {
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: trunc(text, 1024) },
        action: {
          buttons: buttons.slice(0, 3).map(b => ({
            type: 'reply',
            reply: { id: b.id, title: trunc(b.title, 20) }
          }))
        }
      }
    });

  // rows: [{id, title, description?}] (max 10)
  const sendList = (to, text, buttonLabel, rows, sectionTitle = 'אפשרויות') =>
    send(to, {
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: trunc(text, 1024) },
        action: {
          button: trunc(buttonLabel, 20),
          sections: [
            {
              title: trunc(sectionTitle, 24),
              rows: rows.slice(0, 10).map(r => ({
                id: r.id,
                title: trunc(r.title, 24),
                ...(r.description ? { description: trunc(r.description, 72) } : {})
              }))
            }
          ]
        }
      }
    });

  return { sendText, sendButtons, sendList };
}

// Default (uses PHONE_NUMBER_ID from .env), kept for flow.js's default parameter.
module.exports = { ...forPhone(process.env.PHONE_NUMBER_ID), forPhone };
