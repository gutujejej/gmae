// Subscription SALES bot (bot type "sales" in Bot Manager).
//
// Two ways people reach it:
//   1. Telegram Business: the owner connects this bot to his PERSONAL account (Settings > Telegram Business > Chatbots).
//      When a customer writes to the personal account (for example "hi"), this bot answers on the owner's behalf:
//      it sends the packages and then talks to the customer like an assistant (AI if ANTHROPIC_API_KEY is set, simple
//      rules if not). If the owner types in that chat himself, the bot stays quiet there for 12 hours.
//   2. Directly: people who open the bot get the same answers, plus a button for the Premium page.
//
// The bot never takes money and never says a payment is confirmed. Buying, paying and verify.et all happen on the
// Premium page (frontend/premium.html), where the packages and payment methods the controller set are shown.
//
// Needs in BotFather:  /mybots > this bot > Bot Settings > Business Mode > ON
// Optional env:        ANTHROPIC_API_KEY   (AI answers)      SALES_AI_MODEL  (default claude-haiku-5-5)
'use strict';

let db = null;
let P = null; // helpers from bonus-packages.js
let frontendBase = '';

const HOUR = 3600 * 1000;
const nf = new Intl.NumberFormat('en-US');
const fmt = (n) => nf.format(Number(n) || 0);
const pageUrl = () => (frontendBase ? `${frontendBase}/premium` : '');

// ------------------------------------------------------------------ Telegram calls (no extra library needed)
async function tg(token, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => null);
  if (!j || !j.ok) {
    const err = new Error((j && j.description) || `Telegram ${method} failed (${r.status})`);
    err.code = j && j.error_code;
    throw err;
  }
  return j.result;
}

// ------------------------------------------------------------------ which bot row is the sales bot
let rowCache = { at: 0, row: null };
async function salesRow() {
  if (Date.now() - rowCache.at > 30000) {
    const { data, error } = await db.from('bots').select('id,token,bot_username,store_admin_telegram_id').eq('bot_type', 'sales').eq('active', true).order('id').limit(1);
    if (error) throw error;
    rowCache = { at: Date.now(), row: data && data[0] ? data[0] : null };
  }
  return rowCache.row;
}

// ------------------------------------------------------------------ what the bot may tell customers
async function facts() {
  const S = await P.getSettings();
  const plans = (await P.getPlans()).filter((p) => p.is_active);
  const methods = await P.payMethods(S);
  return { S, plans, methods, owner: (S.sales_owner || '').replace(/^@/, '') };
}
const planLine = (p) => {
  const posts = P.isUnl(p.max_posts) ? 'unlimited posts' : `${fmt(p.max_posts)} posts`;
  return `${p.name}: ${fmt(p.price)} ETB for ${p.days} days (${posts}, image + text, add your group & channel)`;
};
function packagesText(f) {
  if (!f.plans.length) return 'Our packages are being updated. Please check again soon.';
  return ['Premium packages', '', ...f.plans.map((p) => `- ${planLine(p)}`), '',
    'With a package you become an admin: post to all users without waiting for approval, send pictures with text, and list your group or channel with your support username.'].join('\n');
}
function howToText(f) {
  const steps = [
    'How to buy',
    '1. Tap "Buy premium" below.',
    '2. Choose a package and a payment method.',
    '3. Send the money to the account shown, then paste the transaction number (or the whole SMS).',
    '4. It is checked automatically. When it is confirmed you are an admin right away.',
  ];
  if (f.methods.length) steps.push('', `Payment: ${f.methods.map((m) => m.label).join(', ')}.`);
  if (f.S.sales_howto) steps.push('', f.S.sales_howto);
  return steps.join('\n');
}

// ------------------------------------------------------------------ buttons
function buyButtons(row, { business }) {
  const rows = [];
  const url = pageUrl();
  // A web-app button only works inside the bot's own chat; in a business chat use a link that opens the bot.
  if (!business && url.startsWith('https://')) rows.push([{ text: 'Buy premium', web_app: { url } }]);
  else if (row.bot_username) rows.push([{ text: 'Buy premium', url: `https://t.me/${row.bot_username}?start=premium` }]);
  return rows.length ? { inline_keyboard: rows } : undefined;
}

// ------------------------------------------------------------------ sending (works for business chats and normal chats)
async function say(row, ctx, text, { buttons = true } = {}) {
  const base = { chat_id: ctx.chatId, text: String(text).slice(0, 4000), link_preview_options: { is_disabled: true } };
  if (ctx.bc) base.business_connection_id = ctx.bc;
  const markup = buttons ? buyButtons(row, { business: !!ctx.bc }) : undefined;
  try {
    return await tg(row.token, 'sendMessage', markup ? { ...base, reply_markup: markup } : base);
  } catch (e) {
    if (markup) return tg(row.token, 'sendMessage', base); // some chats refuse buttons: send plain text
    throw e;
  }
}
function typing(row, ctx) {
  const body = { chat_id: ctx.chatId, action: 'typing' };
  if (ctx.bc) body.business_connection_id = ctx.bc;
  tg(row.token, 'sendChatAction', body).catch(() => {});
}

// ------------------------------------------------------------------ memory (kept in RAM; a restart just makes it forget)
const history = new Map();   // key -> { at, turns: [{role, content}] }
const paused = new Map();    // key -> until (ms)   owner is talking himself
const lastAt = new Map();    // key -> last reply time (ms)
const hourly = new Map();    // key -> { start, n }
const connOwner = new Map(); // business_connection_id -> owner user id

function remember(key, role, content) {
  const h = history.get(key) || { at: 0, turns: [] };
  h.at = Date.now();
  h.turns.push({ role, content: String(content).slice(0, 1500) });
  while (h.turns.length > 12) h.turns.shift();
  history.set(key, h);
}
setInterval(() => {
  const old = Date.now() - 6 * HOUR;
  for (const [k, h] of history) if (h.at < old) history.delete(k);
  for (const [k, t] of paused) if (t < Date.now()) paused.delete(k);
  for (const [k, t] of lastAt) if (t < old) lastAt.delete(k);
  for (const [k, h] of hourly) if (h.start < old) hourly.delete(k);
}, 30 * 60 * 1000).unref();

// ------------------------------------------------------------------ understanding the customer
const has = (t, re) => re.test(t);
function intent(text) {
  const t = String(text || '').toLowerCase();
  if (has(t, /^\s*(\/start|hi+|hello+|hey+|hola|selam|salam|ሰላም|ሀሎ|ታዲያስ|good (morning|afternoon|evening))(?![a-z0-9_])/i)) return 'hello';
  if (has(t, /(how.*(buy|pay|subscribe|order)|payment|\bpay\b|telebirr|\bcbe\b|\bbank\b|ግዛ|ክፍያ|እንዴት|ለመግዛት|ሂሳብ)/i)) return 'howto';
  if (has(t, /(price|cost|how much|package|plan|premium|subscri|offer|ዋጋ|ፓኬጅ|ጥቅል|ምን ያህል|ስንት)/i)) return 'packages';
  if (has(t, /(human|owner|admin|support|agent|person|contact|talk to|ሰው|ባለቤት|አናግር)/i)) return 'human';
  if (has(t, /(\bthank|\bok\b|\bokay\b|\bgreat\b|አመሰግናለሁ|እሺ)/i)) return 'thanks';
  return 'other';
}

// ------------------------------------------------------------------ AI (optional)
async function aiReply(f, key, userText) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || f.S.sales_ai === 'off') return null;
  const system = [
    'You are the friendly sales assistant of a premium subscription service for Ethio Bonuses, a Telegram bot that tells people about betting bonuses.',
    'Reply in the language the customer writes in (Amharic or English). Keep answers short: 1 to 4 sentences, plain text, no markdown.',
    'Only use the facts below. Never invent prices, features, accounts or promises. If you do not know, say the owner will help.',
    'Never say a payment was received or confirmed: payments are checked automatically on the Premium page after the customer pays.',
    'Never ask for passwords, codes or personal data. Do not discuss gambling advice.',
    'To buy: the customer taps the "Buy premium" button (or opens the bot and sends /start), picks a package and a payment method, sends the money, then pastes the transaction number. It is verified automatically and they become an admin at once.',
    'What a premium admin gets: post to all bot users without waiting for approval, send pictures with text, list their own group and channel with a support username and a how-to-buy note.',
    `Packages:\n${f.plans.map((p) => `- ${planLine(p)}`).join('\n') || '- (none right now)'}`,
    `Payment methods: ${f.methods.map((m) => m.label).join(', ') || 'not set yet'}.`,
    f.S.sales_howto ? `Extra notes from the owner: ${f.S.sales_howto}` : '',
    f.owner ? `Owner/support contact: @${f.owner}` : '',
  ].filter(Boolean).join('\n');

  const h = history.get(key);
  const messages = (h ? h.turns : []).slice(-10);
  if (!messages.length || messages[messages.length - 1].role !== 'user') messages.push({ role: 'user', content: userText });
  // the API needs the conversation to start with the customer
  while (messages.length && messages[0].role !== 'user') messages.shift();

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: process.env.SALES_AI_MODEL || 'claude-haiku-5-5', max_tokens: 400, system, messages }),
      signal: ctl.signal,
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) { console.warn('[sales] AI call failed:', r.status, j && j.error && j.error.message); return null; }
    const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
    return text || null;
  } catch (e) {
    console.warn('[sales] AI call error:', e.message);
    return null;
  } finally { clearTimeout(timer); }
}

// ------------------------------------------------------------------ one customer message
async function answer(row, ctx, text) {
  const key = `${ctx.bc || 'direct'}:${ctx.chatId}`;

  // a person cannot be flooded: one answer every 1.5 s and at most 40 an hour
  const now = Date.now();
  if (now - (lastAt.get(key) || 0) < 1500) return;
  const hr = hourly.get(key) && now - hourly.get(key).start < HOUR ? hourly.get(key) : { start: now, n: 0 };
  if (hr.n >= 40) return;
  hr.n++; hourly.set(key, hr); lastAt.set(key, now);

  const f = await facts();
  const kind = intent(text);
  const firstTime = !history.has(key);
  remember(key, 'user', text || '(sent something that is not text)');
  typing(row, ctx);

  let reply;
  if (kind === 'hello' || firstTime) {
    const hi = f.S.sales_greeting || 'Hello and welcome! Here is what we offer.';
    reply = `${hi}\n\n${packagesText(f)}\n\nTell me what you would like to know, or tap the button to buy.`;
  } else {
    reply = await aiReply(f, key, text);
    if (!reply) {
      if (kind === 'packages') reply = packagesText(f);
      else if (kind === 'howto') reply = howToText(f);
      else if (kind === 'human') reply = f.owner ? `Sure. You can write to @${f.owner} directly.` : 'The owner will answer you here soon.';
      else if (kind === 'thanks') reply = 'You are welcome! Tap the button whenever you are ready to buy.';
      else reply = `${packagesText(f)}\n\nAsk me about the price or how to buy.`;
    }
  }
  remember(key, 'assistant', reply);
  const withHuman = kind === 'human' && f.owner && !/@/.test(reply) ? `${reply}\n\nOwner: @${f.owner}` : reply;
  await say(row, ctx, withHuman);

  // a customer who asks for a person: tell the controller
  if (kind === 'human' && row.store_admin_telegram_id) {
    tg(row.token, 'sendMessage', { chat_id: row.store_admin_telegram_id, text: `A customer asked for a person (chat ${ctx.chatId}${ctx.bc ? ', your personal account' : ''}).` }).catch(() => {});
  }
}

// ------------------------------------------------------------------ the webhook entry (called by server.js)
async function ownerOf(row, bcId) {
  if (connOwner.has(bcId)) return connOwner.get(bcId);
  try {
    const c = await tg(row.token, 'getBusinessConnection', { business_connection_id: bcId });
    connOwner.set(bcId, c.user && c.user.id);
    return c.user && c.user.id;
  } catch (_) { return null; }
}

async function handleUpdate(row, update) {
  try {
    const sales = await salesRow();
    const r = sales && sales.id === row.id ? sales : { ...row, bot_username: row.bot_username, store_admin_telegram_id: row.store_admin_telegram_id };

    // the owner connected or changed the bot in Telegram Business
    if (update.business_connection) {
      const c = update.business_connection;
      if (c.id && c.user) connOwner.set(c.id, c.user.id);
      if (c.is_enabled && c.user_chat_id) {
        const rights = c.rights || {};
        const canReply = c.can_reply !== undefined ? c.can_reply : rights.can_reply;
        tg(r.token, 'sendMessage', {
          chat_id: c.user_chat_id,
          text: canReply === false
            ? 'Connected, but the bot cannot reply. Open Telegram Settings > Business > Chatbots and allow "Reply to messages".'
            : 'Connected. Customers who write to your personal account will get the packages from me. If you type in a chat yourself, I stay quiet there for 12 hours.',
        }).catch(() => {});
      }
      return;
    }

    // a message to the owner's personal account
    const bm = update.business_message;
    if (bm) {
      if (!bm.chat || bm.chat.type !== 'private' || !bm.business_connection_id) return;
      const key = `${bm.business_connection_id}:${bm.chat.id}`;
      const owner = await ownerOf(r, bm.business_connection_id);
      if (bm.from && (bm.from.is_bot || (owner && bm.from.id === owner))) {
        if (owner && bm.from.id === owner) paused.set(key, Date.now() + 12 * HOUR); // the owner is answering himself
        return;
      }
      if ((paused.get(key) || 0) > Date.now()) return;
      return answer(r, { bc: bm.business_connection_id, chatId: bm.chat.id }, bm.text || bm.caption || '');
    }

    // a message to the bot itself
    const m = update.message;
    if (m && m.chat && m.chat.type === 'private' && m.from && !m.from.is_bot) {
      const text = m.text || m.caption || '';
      return answer(r, { bc: null, chatId: m.chat.id }, text);
    }
  } catch (err) {
    console.error('[sales] update error:', err.message || err);
  }
}

async function onStart(row) {
  rowCache.at = 0;
  try {
    const url = pageUrl();
    if (url.startsWith('https://')) {
      await tg(row.token, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Buy premium', web_app: { url } } });
    }
    await tg(row.token, 'setMyCommands', { commands: [{ command: 'start', description: 'See the packages and buy' }] });
  } catch (err) {
    console.error(`[sales] start of bot #${row.id} failed:`, err.message || err);
  }
}

module.exports = function attachSales(_app, client, { packages, frontendUrl } = {}) {
  db = client;
  P = packages.internals;
  frontendBase = frontendUrl || '';
  return { handleUpdate, onStart, intent };
};
