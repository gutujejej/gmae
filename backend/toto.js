// TOTO TRADE: the Toto Trader marketplace mini app, merged into Gmae as a bot type ("Toto Trade" in Bot Manager).
//
//   customers : browse services, order, pay with Telebirr or CBE, track orders, get notifications
//   admins    : Overview, Orders, Payments, Services, Users, Notify, Settings (inside the mini app, route #admin)
//   payments  : checked with verify.et through verify-payment.js, the same module and CHECK_API_KEY the games wallet uses
//
// Own tables tt_* (run toto.sql once). Routes: /api/toto/:botId/*   Page: frontend/toto.html (?b=<bot id>)
// The controller Telegram ID you enter in Bot Manager is the owner (superadmin). Only one Toto Trade bot is allowed.
'use strict';
const crypto = require('crypto');
const { verifyPayment, parseReceiptText } = require('./verify-payment');

let db = null;
let frontendBase = '';

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

/* ------------------------------------------------------------------ small tools */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID.test(v);
const clean = (v, max = 500) => (v === null || v === undefined ? '' : String(v)
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/[<>]/g, '').trim().slice(0, max));
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const like = (s) => clean(s, 60).replace(/[%,()]/g, '');
const mustUuid = (v, what = 'id') => { if (!isUuid(v)) throw new HttpError(400, `Bad ${what}`); return v; };

function ok({ data, error }) {
  if (error) {
    if (error.code === '23505') throw new HttpError(409, 'Duplicate record');
    console.error('[toto] db error:', error.message);
    throw new HttpError(500, 'Database error');
  }
  return data;
}

// In-memory rate limits (one server process). Throws 429 when a person goes over.
const buckets = new Map();
function hit(name, key, windowMs, max) {
  const k = `${name}:${key}`; const now = Date.now();
  let b = buckets.get(k);
  if (!b || now - b.at > windowMs) { b = { at: now, n: 0 }; buckets.set(k, b); }
  if (++b.n > max) throw new HttpError(429, 'Too many requests, slow down');
}

const STATUS_TEXT = {
  pending_payment: ['Payment needed', 'Your order is created. Send payment and submit the transaction ID.'],
  payment_verification: ['Verifying payment', 'We are checking your payment. This usually takes under a minute.'],
  paid: ['Payment confirmed', 'Your payment was verified. We will start processing your order shortly.'],
  processing: ['Order in progress', 'Your order is being processed.'],
  completed: ['Order completed', 'Your order is complete. Thank you for using TOTO TRADER!'],
  rejected: ['Order rejected', 'Your order was rejected. Contact support if you have questions.'],
  cancelled: ['Order cancelled', 'Your order was cancelled.'],
  pending_review: ['Request received', 'An administrator will review your request and contact you.'],
};
const BANKS = { telebirr: { label: 'Telebirr', re: /^[A-Z0-9]{10}$/i, hint: 'a 10 character code like CE12345678' }, cbe: { label: 'CBE', re: /^FT[A-Z0-9]{10}$/i, hint: 'a code like FT24XXXXXXXX' } };
const OPEN_STATUSES = ['pending_payment', 'payment_verification', 'paid', 'processing', 'pending_review'];

function newOrderCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return 'TT-' + [...crypto.randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join('');
}

/* ------------------------------------------------------------------ the Toto bot row + Telegram */
let rowCache = { at: 0, row: null };
async function totoRow() {
  if (Date.now() - rowCache.at > 30000) {
    const { data, error } = await db.from('bots').select('id,token,bot_username,store_admin_telegram_id,active').eq('bot_type', 'toto').eq('active', true).order('id').limit(1);
    if (error) throw error;
    rowCache = { at: Date.now(), row: data && data[0] ? data[0] : null };
  }
  return rowCache.row;
}
async function tg(token, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => null);
  if (!j || !j.ok) throw new Error((j && j.description) || `Telegram ${method} failed (${r.status})`);
  return j.result;
}
const pageUrl = (row) => (frontendBase ? `${frontendBase}/toto?b=${row.id}` : '');
const appButton = (row, label, hash = '') => {
  const url = pageUrl(row);
  return url.startsWith('https://') ? { reply_markup: { inline_keyboard: [[{ text: label, web_app: { url: url + hash } }]] } } : {};
};
const say = (row, chatId, text, extra = {}) => tg(row.token, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });

/* ------------------------------------------------------------------ settings, audit */
async function getSettings() {
  const rows = ok(await db.from('tt_settings').select('key,value'));
  return Object.fromEntries(rows.map((x) => [x.key, x.value]));
}
async function paymentAccounts() {
  const s = await getSettings();
  return (Array.isArray(s.payment_accounts) ? s.payment_accounts : []).filter((a) => BANKS[a.provider] && a.account);
}
async function audit(actor, action, entity, entityId, meta = {}) {
  try {
    await db.from('tt_audit').insert({ actor_type: actor.type, actor_id: String(actor.id ?? ''), action, entity, entity_id: entityId ? String(entityId) : null, meta });
  } catch (e) { console.error('[toto] audit:', e.message); }
}

/* ------------------------------------------------------------------ notifications */
async function notifyUser(row, user, { title, body, orderId = null, hash = '' }) {
  const { data: n } = await db.from('tt_notifications').insert({ user_id: user.id, order_id: orderId, title, body }).select('id').single();
  try {
    await say(row, user.telegram_id, `<b>${esc(title)}</b>\n${esc(body)}`, appButton(row, 'View order', hash));
    if (n) await db.from('tt_notifications').update({ telegram_sent: true }).eq('id', n.id);
  } catch (e) { console.warn('[toto] telegram send failed:', e.message); } // the user may have blocked the bot
}
async function notifyAdmins(row, text) {
  const { data: admins } = await db.from('tt_admins').select('telegram_id');
  const ids = new Set((admins || []).map((a) => Number(a.telegram_id)));
  if (row.store_admin_telegram_id) ids.add(Number(row.store_admin_telegram_id));
  for (const id of ids) { try { await say(row, id, text, appButton(row, 'Open admin', '#admin')); } catch (e) { /* ignore */ } }
}

/* ------------------------------------------------------------------ orders */
// One status change at a time, recorded in the history. `from` stops two people changing the same order together.
async function setStatus(row, order, to, { from = order.status, actor = 'system', note = null, notify = true } = {}) {
  const patch = { status: to, updated_at: new Date().toISOString() };
  if (to === 'paid') patch.paid_at = patch.updated_at;
  if (to === 'completed') patch.completed_at = patch.updated_at;
  if (note && actor.startsWith('admin')) patch.admin_note = note;

  const { data, error } = await db.from('tt_orders').update(patch).eq('id', order.id).eq('status', from).select('*').maybeSingle();
  if (error) throw new HttpError(500, 'Database error');
  if (!data) throw new HttpError(409, 'Order status changed, please refresh');
  ok(await db.from('tt_order_history').insert({ order_id: order.id, from_status: from, to_status: to, actor, note }));

  if (notify) {
    const { data: user } = await db.from('tt_users').select('*').eq('id', order.user_id).single();
    const [title, body] = STATUS_TEXT[to] || [`Order ${to}`, ''];
    if (user) await notifyUser(row, user, {
      title: `${title} - ${order.code}`,
      body: note && actor.startsWith('admin') ? `${body}\nNote: ${note}` : body,
      orderId: order.id, hash: `#order/${order.id}`,
    });
  }
  return data;
}

/* ------------------------------------------------------------------ payments */
function readReference(provider, input) {
  const bank = BANKS[provider];
  if (!bank) throw new HttpError(400, 'Unsupported payment method');
  let ref = clean(input, 400);
  if (!bank.re.test(ref) && /\s/.test(ref)) { const p = parseReceiptText(ref).reference; if (p) ref = p; } // the whole SMS was pasted
  ref = ref.replace(/\s/g, '');
  if (!bank.re.test(ref)) throw new HttpError(400, `Invalid ${bank.label} transaction ID. It should be ${bank.hint}.`);
  return ref.toUpperCase();
}

async function submitPayment(row, { order, user, provider, input }) {
  const accounts = await paymentAccounts();
  if (!accounts.some((a) => a.provider === provider)) throw new HttpError(400, 'That payment method is not available');
  if (order.status !== 'pending_payment') throw new HttpError(409, 'This order is not awaiting payment');
  const reference = readReference(provider, input);

  const ins = await db.from('tt_payments').insert({
    order_id: order.id, user_id: user.id, provider, reference, amount_expected: order.amount,
  }).select('*').single();
  if (ins.error) {
    if (ins.error.code === '23505') throw new HttpError(409, 'This transaction ID was already submitted. Each payment can only be used once.');
    console.error('[toto] payment insert:', ins.error.message);
    throw new HttpError(500, 'Database error');
  }
  const payment = ins.data;
  try {
    await setStatus(row, order, 'payment_verification', { from: 'pending_payment', actor: `user:${user.id}` });
  } catch (e) {
    await db.from('tt_payments').update({ status: 'failed', failure_reason: 'order state conflict' }).eq('id', payment.id);
    throw e;
  }
  // The check can take a few seconds. The page shows "verifying" and asks again every few seconds.
  runVerification(payment.id).catch((e) => console.error('[toto] verification:', e.message));
  return { id: payment.id, status: 'pending' };
}

async function runVerification(paymentId) {
  const row = await totoRow(); if (!row) return;
  const { data: payment } = await db.from('tt_payments').select('*').eq('id', paymentId).maybeSingle();
  if (!payment || payment.status !== 'pending') return;
  const { data: order } = await db.from('tt_orders').select('*').eq('id', payment.order_id).single();
  const acct = (await paymentAccounts()).find((a) => a.provider === payment.provider);
  if (!acct) return markReview(row, payment, order, 'Payment account is not set. Check Admin > Settings.');

  let r;
  try {
    r = await verifyPayment({ method: payment.provider, reference: payment.reference, receiver: acct.account, expectedAmount: Number(payment.amount_expected), idemKey: `tt-${payment.id}` });
  } catch (e) {
    return markReview(row, payment, order, `Check service error: ${e.message}`);
  }
  const d = r.detail || {};
  const info = { amount_verified: d.amount ?? null, receiver_name: d.receiverName || null, verify_detail: d, updated_at: new Date().toISOString() };

  if (r.state === 'failed') { await db.from('tt_payments').update(info).eq('id', payment.id); return failPayment(row, payment, order, r.reason); }
  if (r.state !== 'verified') return markReview(row, payment, order, r.reason || 'Could not confirm automatically.', info);

  const { data: done } = await db.from('tt_payments').update({ ...info, status: 'verified', failure_reason: null })
    .eq('id', payment.id).eq('status', 'pending').select('id').maybeSingle();
  if (!done) return; // somebody else already handled it
  try { await setStatus(row, order, 'paid', { from: 'payment_verification', actor: 'system', note: 'Payment auto-verified' }); }
  catch (e) { console.error('[toto] set paid failed:', e.message); return; }
  const dd = order.details || {};
  if (dd.usdt_amount) notifyAdmins(row, `<b>USDT paid - send now</b>\nOrder ${esc(order.code)}\nAmount: <b>${esc(dd.usdt_amount)} USDT</b>\nBinance UID: <code>${esc(dd.binance_uid || '')}</code>\nPaid: ${esc(order.amount)} ${esc(order.currency)}`).catch(() => {});
}

async function failPayment(row, payment, order, reason) {
  await db.from('tt_payments').update({ status: 'failed', failure_reason: reason, updated_at: new Date().toISOString() }).eq('id', payment.id).eq('status', 'pending');
  const { data: cur } = await db.from('tt_orders').select('*').eq('id', order.id).single();
  if (cur && cur.status === 'payment_verification') {
    await setStatus(row, cur, 'pending_payment', { from: 'payment_verification', actor: 'system', notify: false, note: reason });
  }
  const { data: user } = await db.from('tt_users').select('*').eq('id', order.user_id).single();
  if (user) await notifyUser(row, user, { title: `Payment not verified - ${order.code}`, body: reason, orderId: order.id, hash: `#order/${order.id}` });
}

async function markReview(row, payment, order, reason, extra = {}) {
  const { data } = await db.from('tt_payments').update({ ...extra, status: 'review', failure_reason: reason, updated_at: new Date().toISOString() })
    .eq('id', payment.id).eq('status', 'pending').select('id').maybeSingle();
  if (!data) return;
  await notifyAdmins(row, `<b>Payment needs review</b>\nOrder ${esc(order.code)}\n${esc(reason)}`);
  const { data: user } = await db.from('tt_users').select('*').eq('id', order.user_id).single();
  if (user) await notifyUser(row, user, {
    title: `Payment under review - ${order.code}`, body: 'Your payment needs a quick manual check. We will update you soon.',
    orderId: order.id, hash: `#order/${order.id}`,
  });
}

// An admin settles a payment that is waiting for review
async function resolveReview(row, paymentId, action, adminLabel, note) {
  const payment = ok(await db.from('tt_payments').select('*').eq('id', paymentId).maybeSingle());
  if (!payment) throw new HttpError(404, 'Payment not found');
  if (payment.status !== 'review') throw new HttpError(409, 'Payment is not awaiting review');
  const order = ok(await db.from('tt_orders').select('*').eq('id', payment.order_id).single());
  const now = new Date().toISOString();
  if (action === 'approve') {
    await db.from('tt_payments').update({ status: 'verified', updated_at: now }).eq('id', payment.id);
    await setStatus(row, order, 'paid', { from: 'payment_verification', actor: adminLabel, note: note || 'Payment approved by admin' });
  } else {
    await db.from('tt_payments').update({ status: 'failed', failure_reason: note || 'Rejected by admin', updated_at: now }).eq('id', payment.id);
    await setStatus(row, order, 'pending_payment', { from: 'payment_verification', actor: adminLabel, note: note || 'Payment rejected by admin' });
  }
}

// Every minute: payments left "pending" (for example the server restarted mid-check) are checked again, then given up on
let polling = false;
async function pollPending() {
  if (polling) return;
  polling = true;
  try {
    const row = await totoRow(); if (!row) return;
    const cutoff = new Date(Date.now() - 90 * 1000).toISOString();
    const { data } = await db.from('tt_payments').select('*').eq('status', 'pending').lt('updated_at', cutoff).limit(20);
    for (const p of data || []) {
      const old = Date.now() - new Date(p.created_at).getTime() > 30 * 60 * 1000;
      if (p.attempts >= 3 || old) {
        const { data: order } = await db.from('tt_orders').select('*').eq('id', p.order_id).single();
        if (order) await failPayment(row, p, order, 'We could not confirm this payment in time. Please check the transaction ID and submit again.');
        continue;
      }
      await db.from('tt_payments').update({ attempts: p.attempts + 1, updated_at: new Date().toISOString() }).eq('id', p.id);
      await runVerification(p.id).catch((e) => console.error('[toto] poll:', e.message));
    }
  } catch (e) { console.error('[toto] poll failed:', e.message); }
  finally { polling = false; }
}

/* ------------------------------------------------------------------ input checks for services and settings */
function readService(b, partial) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  const need = (k) => { if (!partial && !has(k)) throw new HttpError(400, `${k} is required`); return has(k); };
  if (need('slug')) { if (!/^[a-z0-9-]{2,60}$/.test(String(b.slug))) throw new HttpError(400, 'Slug: use a-z, 0-9 and - (2 to 60 characters)'); out.slug = b.slug; }
  if (need('title')) { const t = clean(b.title, 80); if (t.length < 2) throw new HttpError(400, 'Title is too short'); out.title = t; }
  if (has('description')) out.description = clean(b.description, 600);
  if (has('category')) out.category = clean(b.category, 30) || 'other';
  if (has('kind')) { if (!['standard', 'request', 'usdt'].includes(b.kind)) throw new HttpError(400, 'Bad type'); out.kind = b.kind; }
  if (has('icon')) out.icon = clean(b.icon, 30) || 'sparkles';
  if (has('image_url')) { const u = clean(b.image_url, 300); if (u && !/^https:\/\//i.test(u)) throw new HttpError(400, 'Image link must start with https://'); out.image_url = u || null; }
  if (has('currency')) out.currency = clean(b.currency, 5) || 'ETB';
  if (has('packages')) {
    if (!Array.isArray(b.packages) || b.packages.length > 30) throw new HttpError(400, 'Bad packages');
    const seen = new Set();
    out.packages = b.packages.map((p) => {
      const id = clean(p.id, 40); const label = clean(p.label, 60); const price = round2(p.price);
      if (!id || !label || !(price > 0) || price > 10000000) throw new HttpError(400, 'Each package needs an id, a label and a price above 0');
      if (seen.has(id)) throw new HttpError(400, `Package id "${id}" is used twice`);
      seen.add(id); return { id, label, price };
    });
  }
  if (has('allow_quantity')) out.allow_quantity = !!b.allow_quantity;
  if (has('max_quantity')) { const n = Math.round(Number(b.max_quantity)); if (!(n >= 1 && n <= 100)) throw new HttpError(400, 'Max quantity must be 1 to 100'); out.max_quantity = n; }
  if (has('form_fields')) {
    if (!Array.isArray(b.form_fields) || b.form_fields.length > 20) throw new HttpError(400, 'Bad form fields');
    const seen = new Set();
    out.form_fields = b.form_fields.map((f) => {
      const key = String(f.key || ''); const label = clean(f.label, 80);
      if (!/^[a-zA-Z0-9_]{1,32}$/.test(key) || !label) throw new HttpError(400, 'Each form field needs a key (letters, digits, _) and a label');
      if (seen.has(key)) throw new HttpError(400, `Form field key "${key}" is used twice`);
      seen.add(key); return { key, label, required: !!f.required, type: f.type === 'textarea' ? 'textarea' : 'text' };
    });
  }
  if (has('status')) { if (!['available', 'limited', 'unavailable'].includes(b.status)) throw new HttpError(400, 'Bad availability'); out.status = b.status; }
  if (has('is_active')) out.is_active = !!b.is_active;
  if (has('sort_order')) { const n = Math.round(Number(b.sort_order)); if (!Number.isFinite(n)) throw new HttpError(400, 'Bad sort order'); out.sort_order = n; }
  return out;
}

const SETTING_KEYS = ['payment_accounts', 'support_username', 'usdt_note', 'usdt_rate', 'usdt_min', 'usdt_max'];
function readSetting(key, value) {
  if (key === 'support_username') return clean(value, 64).replace(/^@/, '');
  if (key === 'usdt_note') return clean(value, 500);
  if (key === 'usdt_rate' || key === 'usdt_min' || key === 'usdt_max') {
    const n = round2(String(value ?? '').replace(',', '.'));
    if (!(n >= 0) || n > 10000000) throw new HttpError(400, 'Enter a number');
    if (key === 'usdt_rate' && n > 0 && n < 1) throw new HttpError(400, 'The rate is Birr per 1 USDT, for example 160');
    return n;
  }
  if (!Array.isArray(value) || value.length > 6) throw new HttpError(400, 'Bad payment accounts');
  const seen = new Set();
  return value.map((a) => {
    const provider = String(a.provider || '').toLowerCase(); const account = String(a.account || '').replace(/\s/g, '');
    if (!BANKS[provider]) throw new HttpError(400, 'Only Telebirr and CBE are supported');
    if (!/^\d{8,20}$/.test(account)) throw new HttpError(400, `${BANKS[provider].label}: the account must be digits only (8 to 20)`);
    if (seen.has(provider)) throw new HttpError(400, `${BANKS[provider].label} is listed twice`);
    seen.add(provider);
    return { provider, label: BANKS[provider].label, account, name: clean(a.name, 60) };
  });
}

/* ------------------------------------------------------------------ the Telegram bot (commands in the chat)
// Called by server.js for every update of the Toto Trade bot (webhook). */
async function handleUpdate(row, update) {
  const m = update && update.message;
  if (!m || !m.chat || m.chat.type !== 'private' || !m.from) return;
  const chat = m.chat.id; const from = m.from; const text = (m.text || '').trim();

  if (/^\/start\b/i.test(text)) {
    await db.from('tt_users').upsert({
      telegram_id: from.id, username: from.username || null, first_name: from.first_name || null,
      last_name: from.last_name || null, language_code: from.language_code || null,
    }, { onConflict: 'telegram_id' });
    return say(row, chat,
      `Welcome to <b>TOTO TRADER</b>, ${esc(from.first_name || 'there')}.\n\nOrder Telegram services, TikTok coins, Stars and channel promotion, and pay with Telebirr or CBE. Payments are verified automatically.`,
      appButton(row, 'Open TOTO TRADER'));
  }
  if (/^\/orders\b/i.test(text)) {
    const { data: u } = await db.from('tt_users').select('id').eq('telegram_id', from.id).maybeSingle();
    const { data: orders } = u ? await db.from('tt_orders').select('code,service_title,status').eq('user_id', u.id).order('created_at', { ascending: false }).limit(5) : { data: [] };
    const lines = (orders || []).map((o) => `- <code>${o.code}</code> ${esc(o.service_title)} - ${esc((STATUS_TEXT[o.status] || [o.status])[0])}`);
    return say(row, chat, lines.length ? `<b>Your latest orders</b>\n${lines.join('\n')}` : 'You have no orders yet.', appButton(row, 'Open orders', '#orders'));
  }
  if (/^\/(support|help)\b/i.test(text)) {
    const s = String((await getSettings()).support_username || '').replace('@', '');
    const rows = [];
    if (s) rows.push([{ text: 'Contact support', url: `https://t.me/${s}` }]);
    const url = pageUrl(row);
    if (url.startsWith('https://')) rows.push([{ text: 'Open TOTO TRADER', web_app: { url } }]);
    return say(row, chat, 'Need help? Contact our support team.', rows.length ? { reply_markup: { inline_keyboard: rows } } : {});
  }
  return say(row, chat, 'Tap below to open the marketplace.', appButton(row, 'Open TOTO TRADER'));
}

// Called when the bot starts or its settings change: commands, menu button, and the owner becomes superadmin
async function onStart(row) {
  rowCache = { at: 0, row: null };
  try {
    await tg(row.token, 'setMyCommands', { commands: [
      { command: 'start', description: 'Open TOTO TRADER' },
      { command: 'orders', description: 'My latest orders' },
      { command: 'support', description: 'Contact support' },
    ] });
    const url = pageUrl(row);
    if (url.startsWith('https://')) await tg(row.token, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Open', web_app: { url } } });
  } catch (e) { console.error('[toto] bot setup failed:', e.message); }
  const owner = Number(row.store_admin_telegram_id);
  if (Number.isSafeInteger(owner) && owner > 0) {
    await db.from('tt_admins').upsert({ telegram_id: owner, role: 'superadmin', name: 'Owner' }, { onConflict: 'telegram_id' });
  }
}

/* ------------------------------------------------------------------ HTTP API */
module.exports = function attachToto(app, client, { miniAuth, frontendUrl } = {}) {
  db = client;
  frontendBase = frontendUrl || '';

  // who is calling: the Telegram account, the customer row, and whether he is an admin (cached for 20 seconds)
  const userCache = new Map();
  async function loadUser(row, tgUser) {
    const key = `${row.id}:${tgUser.id}`;
    const c = userCache.get(key);
    if (c && Date.now() - c.at < 20000) return c;
    const user = ok(await db.from('tt_users').upsert({
      telegram_id: tgUser.id, username: tgUser.username || null, first_name: tgUser.first_name || null,
      last_name: tgUser.last_name || null, photo_url: tgUser.photo_url || null, language_code: tgUser.language_code || null,
      last_seen_at: new Date().toISOString(),
    }, { onConflict: 'telegram_id' }).select('*').single());
    let admin = (await db.from('tt_admins').select('*').eq('telegram_id', tgUser.id).maybeSingle()).data || null;
    if (Number(row.store_admin_telegram_id) === tgUser.id) {
      if (!admin || admin.role !== 'superadmin') {
        await db.from('tt_admins').upsert({ telegram_id: tgUser.id, role: 'superadmin', name: 'Owner' }, { onConflict: 'telegram_id' });
        admin = { telegram_id: tgUser.id, role: 'superadmin' };
      }
    }
    const out = { at: Date.now(), user, admin };
    userCache.set(key, out);
    return out;
  }

  function route(method, path, opts, handler) {
    if (typeof opts === 'function') { handler = opts; opts = {}; }
    app[method](`/api/toto/:botId${path}`, async (req, res) => {
      try {
        res.set('Cache-Control', 'no-store');
        const a = miniAuth(req, res); if (!a) return;
        if (a.entry.row.bot_type !== 'toto') throw new HttpError(404, 'This bot is not available.');
        const ctx = await loadUser(a.entry.row, a.user);
        if (ctx.user.is_blocked) throw new HttpError(403, 'Your account is blocked');
        if (opts.admin && !ctx.admin) throw new HttpError(403, 'Admin access required');
        if (opts.superadmin && ctx.admin.role !== 'superadmin') throw new HttpError(403, 'Superadmin access required');
        hit('all', ctx.user.id, 60000, 240);
        if (opts.admin) hit('admin', ctx.user.id, 60000, 120);
        await handler(req, res, { row: a.entry.row, user: ctx.user, admin: ctx.admin, tgUser: a.user });
      } catch (err) {
        if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
        console.error('[toto] api error:', err && err.message ? err.message : err);
        res.status(500).json({ error: 'Something went wrong' });
      }
    });
  }
  const A = { admin: true };
  const S = { admin: true, superadmin: true };

  /* ---------------- customer ---------------- */
  route('get', '/me', async (_req, res, c) => {
    const { count: unread } = await db.from('tt_notifications').select('id', { count: 'exact', head: true }).eq('user_id', c.user.id).eq('is_read', false);
    const { count: active } = await db.from('tt_orders').select('id', { count: 'exact', head: true }).eq('user_id', c.user.id).in('status', OPEN_STATUSES);
    res.json({
      user: { id: c.user.id, telegram_id: c.user.telegram_id, username: c.user.username, first_name: c.user.first_name, last_name: c.user.last_name, photo_url: c.user.photo_url, created_at: c.user.created_at },
      isAdmin: !!c.admin, adminRole: c.admin ? c.admin.role : null, unread: unread || 0, activeOrders: active || 0,
    });
  });

  route('get', '/config', async (_req, res) => {
    const s = await getSettings();
    res.json({
      paymentAccounts: await paymentAccounts(),
      supportUsername: String(s.support_username || '').replace('@', ''),
      usdtNote: s.usdt_note || '',
      usdtRate: Number(s.usdt_rate) || 0,
      usdtMin: Number(s.usdt_min) > 0 ? Number(s.usdt_min) : 5,
      usdtMax: Number(s.usdt_max) > 0 ? Number(s.usdt_max) : 1000,
    });
  });

  route('get', '/services', async (_req, res) => {
    res.json(ok(await db.from('tt_services').select('*').eq('is_active', true).order('sort_order')));
  });

  route('get', '/orders', async (req, res, c) => {
    res.json(ok(await db.from('tt_orders').select('id,code,service_title,amount,currency,status,quantity,created_at,updated_at')
      .eq('user_id', c.user.id).order('created_at', { ascending: false }).limit(100)));
  });

  route('get', '/orders/:id', async (req, res, c) => {
    const id = mustUuid(req.params.id);
    const order = ok(await db.from('tt_orders').select('*, services:tt_services(kind,icon,category)').eq('id', id).eq('user_id', c.user.id).maybeSingle());
    if (!order) throw new HttpError(404, 'Order not found');
    const history = ok(await db.from('tt_order_history').select('from_status,to_status,note,created_at,actor').eq('order_id', id).order('created_at'));
    const payments = ok(await db.from('tt_payments').select('id,provider,reference,status,amount_verified,failure_reason,created_at').eq('order_id', id).order('created_at', { ascending: false }));
    res.json({ order, history: history.map((h) => ({ ...h, actor: String(h.actor).startsWith('admin') ? 'admin' : String(h.actor).startsWith('user') ? 'you' : 'system' })), payments });
  });

  route('post', '/orders', async (req, res, c) => {
    hit('order', c.user.id, 10 * 60000, 20);
    const b = req.body || {};
    if (!isUuid(b.serviceId)) throw new HttpError(400, 'Choose a service');
    const svc = ok(await db.from('tt_services').select('*').eq('id', b.serviceId).eq('is_active', true).maybeSingle());
    if (!svc) throw new HttpError(404, 'Service not found');
    if (svc.status === 'unavailable') throw new HttpError(409, 'This service is currently unavailable');

    // The server decides the price. The page only says which package.
    let pkg = null; let amount = 0; let quantity = 1;
    if (svc.kind === 'standard') {
      pkg = (svc.packages || []).find((p) => p.id === String(b.packageId || ''));
      if (!pkg) throw new HttpError(400, 'Choose a package');
      const q = Math.round(Number(b.quantity) || 1);
      quantity = svc.allow_quantity ? Math.min(Math.max(q, 1), svc.max_quantity || 10) : 1;
      amount = round2(Number(pkg.price) * quantity);
      if (!(amount > 0)) throw new HttpError(400, 'Invalid price');
    }
    // Buy USDT: the customer says how many USDT, the server turns it into Birr with the owner's rate.
    let usdt = null;
    if (svc.kind === 'usdt') {
      const st = await getSettings();
      const rate = Number(st.usdt_rate) || 0, lo = Number(st.usdt_min) > 0 ? Number(st.usdt_min) : 5, hi = Number(st.usdt_max) > 0 ? Number(st.usdt_max) : 1000;
      if (!(rate > 0)) throw new HttpError(409, 'USDT is not available right now. Please try again later.');
      const u = round2(String(b.usdtAmount ?? '').replace(',', '.'));
      if (!(u >= lo) || u > hi) throw new HttpError(400, `Choose between ${lo} and ${hi} USDT`);
      amount = round2(u * rate);
      if (!(amount > 0)) throw new HttpError(400, 'Invalid price');
      pkg = { id: 'usdt', label: `${u} USDT`, price: rate };
      usdt = { amount: u, rate };
    }
    // only the fields this service defines, cleaned
    const given = b.details && typeof b.details === 'object' ? b.details : {};
    const details = {};
    for (const f of svc.form_fields || []) {
      const v = clean(given[f.key], f.type === 'textarea' ? 1000 : 200);
      if (f.required && !v) throw new HttpError(400, `${f.label} is required`);
      if (v) details[f.key] = v;
    }
    if (usdt) {
      const uid = String((given.binance_uid ?? '')).replace(/\s/g, '');
      if (!/^\d{5,20}$/.test(uid)) throw new HttpError(400, 'Enter your Binance UID (numbers only)');
      details.binance_uid = uid; details.usdt_amount = String(usdt.amount); details.rate_etb = String(usdt.rate);
    }
    const { count } = await db.from('tt_orders').select('id', { count: 'exact', head: true }).eq('user_id', c.user.id).eq('status', 'pending_payment');
    if ((count || 0) >= 5) throw new HttpError(429, 'You have too many unpaid orders. Pay or cancel one first.');

    const order = ok(await db.from('tt_orders').insert({
      code: newOrderCode(), user_id: c.user.id, service_id: svc.id, service_title: svc.title,
      package: pkg ? { id: pkg.id, label: pkg.label, price: pkg.price } : null,
      quantity, details, amount, currency: svc.currency,
      status: svc.kind === 'request' ? 'pending_review' : 'pending_payment',
    }).select('*').single());
    ok(await db.from('tt_order_history').insert({ order_id: order.id, from_status: null, to_status: order.status, actor: `user:${c.user.id}` }));
    if (svc.kind === 'request') notifyAdmins(c.row, `<b>New request</b> ${esc(order.code)}\n${esc(svc.title)}`).catch(() => {});
    await audit({ type: 'user', id: c.user.telegram_id }, 'order.create', 'order', order.id, { amount });
    res.status(201).json(order);
  });

  route('post', '/orders/:id/cancel', async (req, res, c) => {
    const id = mustUuid(req.params.id);
    const order = ok(await db.from('tt_orders').select('*').eq('id', id).eq('user_id', c.user.id).maybeSingle());
    if (!order) throw new HttpError(404, 'Order not found');
    if (!['pending_payment', 'pending_review'].includes(order.status)) throw new HttpError(409, 'This order can no longer be cancelled');
    res.json(await setStatus(c.row, order, 'cancelled', { actor: `user:${c.user.id}`, notify: false }));
  });

  route('post', '/orders/:id/payment', async (req, res, c) => {
    hit('pay', c.user.id, 10 * 60000, 8);
    const id = mustUuid(req.params.id);
    const b = req.body || {};
    const order = ok(await db.from('tt_orders').select('*').eq('id', id).eq('user_id', c.user.id).maybeSingle());
    if (!order) throw new HttpError(404, 'Order not found');
    const p = await submitPayment(c.row, { order, user: c.user, provider: String(b.provider || '').toLowerCase(), input: b.reference });
    await audit({ type: 'user', id: c.user.telegram_id }, 'payment.submit', 'order', order.id, { provider: b.provider });
    res.status(202).json(p);
  });

  route('get', '/notifications', async (_req, res, c) => {
    res.json(ok(await db.from('tt_notifications').select('*').eq('user_id', c.user.id).order('created_at', { ascending: false }).limit(50)));
  });
  route('post', '/notifications/read', async (_req, res, c) => {
    ok(await db.from('tt_notifications').update({ is_read: true }).eq('user_id', c.user.id).eq('is_read', false));
    res.json({ ok: true });
  });

  /* ---------------- admin ---------------- */
  const label = (c) => `admin:${c.admin.telegram_id}`;
  const log = (c, action, entity, id, meta) => audit({ type: 'admin', id: c.admin.telegram_id }, action, entity, id, meta);

  route('get', '/admin/stats', A, async (_req, res) => {
    const count = async (q) => (await q).count || 0;
    const head = (t) => db.from(t).select('id', { count: 'exact', head: true });
    const [users, orders, pending, completed, review, paid] = await Promise.all([
      count(head('tt_users')), count(head('tt_orders')),
      count(head('tt_orders').in('status', ['pending_payment', 'payment_verification', 'pending_review'])),
      count(head('tt_orders').eq('status', 'completed')),
      count(head('tt_payments').eq('status', 'review')),
      db.from('tt_orders').select('amount').in('status', ['paid', 'processing', 'completed']).limit(5000),
    ]);
    const revenue = (paid.data || []).reduce((s, o) => s + Number(o.amount), 0);
    res.json({ users, orders, pending, completed, paymentsToReview: review, revenue });
  });

  route('get', '/admin/orders', A, async (req, res) => {
    const status = clean(req.query.status, 30);
    const q = like(req.query.q || '');
    let query = db.from('tt_orders').select('*, users:tt_users(telegram_id,username,first_name)').order('created_at', { ascending: false }).limit(100);
    if (status) query = query.eq('status', status);
    if (q) query = query.or(`code.ilike.%${q}%,service_title.ilike.%${q}%`);
    res.json(ok(await query));
  });

  // The moves an admin may make by hand. "paid" only happens through payment verification or review.
  const NEXT = {
    pending_review: ['processing', 'rejected'],
    pending_payment: ['cancelled', 'rejected'],
    paid: ['processing', 'completed', 'rejected'],
    processing: ['completed', 'rejected'],
    payment_verification: ['pending_payment', 'rejected'],
  };
  route('post', '/admin/orders/:id/status', A, async (req, res, c) => {
    const id = mustUuid(req.params.id);
    const to = String((req.body || {}).status || '');
    const order = ok(await db.from('tt_orders').select('*').eq('id', id).maybeSingle());
    if (!order) throw new HttpError(404, 'Order not found');
    if (!(NEXT[order.status] || []).includes(to)) throw new HttpError(409, `Cannot move from ${order.status} to ${to}`);
    const updated = await setStatus(c.row, order, to, { actor: label(c), note: clean((req.body || {}).note, 300) || null });
    await log(c, 'order.status', 'order', id, { from: order.status, to });
    res.json(updated);
  });

  route('get', '/admin/payments', A, async (req, res) => {
    const status = clean(req.query.status, 20);
    let q = db.from('tt_payments').select('id,order_id,provider,reference,status,amount_expected,amount_verified,payer_name,receiver_name,failure_reason,created_at, orders:tt_orders(code)')
      .order('created_at', { ascending: false }).limit(100);
    if (status) q = q.eq('status', status);
    res.json(ok(await q));
  });
  route('post', '/admin/payments/:id/resolve', A, async (req, res, c) => {
    const id = mustUuid(req.params.id);
    const action = (req.body || {}).action;
    if (!['approve', 'reject'].includes(action)) throw new HttpError(400, 'Bad action');
    const note = clean((req.body || {}).note, 300) || null;
    await resolveReview(c.row, id, action, label(c), note);
    await log(c, `payment.${action}`, 'payment', id, { note });
    res.json({ ok: true });
  });

  route('get', '/admin/users', A, async (req, res) => {
    const q = like(req.query.q || '');
    let query = db.from('tt_users').select('*').order('created_at', { ascending: false }).limit(50);
    if (q) query = query.or(`username.ilike.%${q}%,first_name.ilike.%${q}%,last_name.ilike.%${q}%${/^\d+$/.test(q) ? `,telegram_id.eq.${q}` : ''}`);
    res.json(ok(await query));
  });
  route('post', '/admin/users/:id/block', A, async (req, res, c) => {
    const id = mustUuid(req.params.id);
    const blocked = !!(req.body || {}).blocked;
    ok(await db.from('tt_users').update({ is_blocked: blocked }).eq('id', id));
    userCache.clear();
    await log(c, blocked ? 'user.block' : 'user.unblock', 'user', id);
    res.json({ ok: true });
  });

  route('get', '/admin/services', A, async (_req, res) => { res.json(ok(await db.from('tt_services').select('*').order('sort_order'))); });
  route('post', '/admin/services', A, async (req, res, c) => {
    const row = ok(await db.from('tt_services').insert(readService(req.body || {}, false)).select('*').single());
    await log(c, 'service.create', 'service', row.id, { title: row.title });
    res.status(201).json(row);
  });
  route('put', '/admin/services/:id', A, async (req, res, c) => {
    const id = mustUuid(req.params.id);
    const body = readService(req.body || {}, true);
    const row = ok(await db.from('tt_services').update({ ...body, updated_at: new Date().toISOString() }).eq('id', id).select('*').maybeSingle());
    if (!row) throw new HttpError(404, 'Service not found');
    await log(c, 'service.update', 'service', id, body);
    res.json(row);
  });
  route('delete', '/admin/services/:id', A, async (req, res, c) => {
    const id = mustUuid(req.params.id);
    const { count } = await db.from('tt_orders').select('id', { count: 'exact', head: true }).eq('service_id', id);
    if (count) throw new HttpError(409, 'This service has orders. Switch it off instead of deleting it.');
    ok(await db.from('tt_services').delete().eq('id', id));
    await log(c, 'service.delete', 'service', id);
    res.json({ ok: true });
  });

  // message customers (one, or everyone). A broadcast keeps running after the answer is sent.
  route('post', '/admin/notify', A, async (req, res, c) => {
    const b = req.body || {};
    const title = clean(b.title, 80); const body = clean(b.body, 500);
    if (!title || !body) throw new HttpError(400, 'Write a title and a message');
    let users = [];
    if (b.broadcast) users = ok(await db.from('tt_users').select('*').eq('is_blocked', false).limit(5000));
    else if (isUuid(b.userId)) users = [ok(await db.from('tt_users').select('*').eq('id', b.userId).single())];
    else throw new HttpError(400, 'Pick a user or broadcast');
    await log(c, 'notify.send', 'user', b.userId || 'all', { title, count: users.length });
    (async () => { for (const u of users) { await notifyUser(c.row, u, { title, body }); await sleep(40); } })().catch((e) => console.error('[toto] notify:', e.message));
    res.json({ sent: users.length });
  });

  route('get', '/admin/settings', A, async (_req, res) => { res.json(await getSettings()); });
  route('put', '/admin/settings/:key', S, async (req, res, c) => {
    const key = String(req.params.key);
    if (!SETTING_KEYS.includes(key)) throw new HttpError(400, 'Unknown setting');
    const value = readSetting(key, (req.body || {}).value);
    ok(await db.from('tt_settings').upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' }));
    await log(c, 'settings.update', 'setting', key);
    res.json({ ok: true });
  });

  route('get', '/admin/admins', S, async (_req, res) => { res.json(ok(await db.from('tt_admins').select('*').order('created_at'))); });
  route('post', '/admin/admins', S, async (req, res, c) => {
    const b = req.body || {};
    const tid = Number(b.telegram_id);
    if (!Number.isSafeInteger(tid) || tid <= 0) throw new HttpError(400, 'Enter the numeric Telegram ID');
    const role = b.role === 'superadmin' ? 'superadmin' : 'admin';
    ok(await db.from('tt_admins').upsert({ telegram_id: tid, role, name: clean(b.name, 60) || null }, { onConflict: 'telegram_id' }));
    userCache.clear();
    await log(c, 'admin.add', 'admin', tid, { role });
    res.json({ ok: true });
  });
  route('delete', '/admin/admins/:tid', S, async (req, res, c) => {
    const tid = Number(req.params.tid);
    if (!Number.isSafeInteger(tid)) throw new HttpError(400, 'Bad id');
    if (tid === Number(c.admin.telegram_id)) throw new HttpError(400, 'You cannot remove yourself');
    if (tid === Number(c.row.store_admin_telegram_id)) throw new HttpError(400, 'The owner set in Bot Manager cannot be removed here');
    ok(await db.from('tt_admins').delete().eq('telegram_id', tid));
    userCache.clear();
    await log(c, 'admin.remove', 'admin', tid);
    res.json({ ok: true });
  });
  route('get', '/admin/audit', S, async (_req, res) => { res.json(ok(await db.from('tt_audit').select('*').order('created_at', { ascending: false }).limit(100))); });

  const timer = setInterval(pollPending, 60000);
  if (timer.unref) timer.unref();
  return { handleUpdate, onStart };
};
