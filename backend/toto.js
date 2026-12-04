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
/* ------------------------------------------------------------------ premium (custom) emoji
   The admin sets the IDs in the mini app: Admin > Settings > Emoji (saved as setting 'emoji_ids').
   An empty ID means the normal fallback emoji is shown, so nothing breaks.
   Premium emoji in messages need the bot OWNER to have Telegram Premium (or a Fragment username). */
const EMOJI_SLOTS = [
  // [key, label, fallback, group]  group 'text' = inside the message, 'button' = small icon on a button
  ['method',   'Method line',            '✅', 'text'],
  ['network',  'Network line',           '🌐', 'text'],
  ['rate',     'Rate line',              '💱', 'text'],
  ['avail',    'Available line',         '🟢', 'text'],
  ['limits',   'Min / Max line',         '📋', 'text'],
  ['ok',       'Order title',            '✅', 'text'],
  ['usdt',     'USDT amount',            '💵', 'text'],
  ['pay',      'Pay exactly',            '💰', 'text'],
  ['account',  'Account line',           '👤', 'text'],
  ['wallet',   'Wallet line',            '👛', 'text'],
  ['clock',    'Pay within line',        '⏱', 'text'],
  ['telebirr', 'Telebirr logo',          '📱', 'text'],
  ['cbe',      'CBE logo',               '🏦', 'text'],
  ['polygon',  'Polygon logo',           '🟣', 'text'],
  ['bep20',    'BEP20 logo',             '🟡', 'text'],
  ['trc20',    'TRC20 logo',             '🔴', 'text'],
  ['btn_amount',         'Button: 10 / 20 / 50 / 100 USDT', '💵', 'button'],
  ['btn_custom',         'Button: Type custom amount',      '✏️', 'button'],
  ['btn_change_network', 'Button: Change network',          '🔁', 'button'],
  ['btn_change_method',  'Button: Change method',           '🔁', 'button'],
  ['btn_change_amount',  'Button: Change amount',           '🔁', 'button'],
  ['btn_cancel',         'Button: Cancel Order',            '❌', 'button'],
  ['btn_copy_amount',    'Button: Copy amount',             '📋', 'button'],
  ['btn_copy_account',   'Button: Copy account',            '📋', 'button'],
  ['btn_status',         'Button: Order status',            '📄', 'button'],
  ['btn_method_telebirr','Button: Telebirr',                '📱', 'button'],
  ['btn_method_cbe',     'Button: CBE',                     '🏦', 'button'],
  ['btn_net_polygon',    'Button: Polygon',                 '🟣', 'button'],
  ['btn_net_bep20',      'Button: BEP20',                   '🟡', 'button'],
  ['btn_net_trc20',      'Button: TRC20',                   '🔴', 'button'],
];
const EMOJI_FALLBACK = Object.fromEntries(EMOJI_SLOTS.map((x) => [x[0], x[2]]));
const EMOJI_DEFAULT_IDS = { telebirr: '5796366529855494419', cbe: '5796558527778527912' }; // used until the admin sets his own
let EMO = { ...EMOJI_DEFAULT_IDS };
let emoLoadedAt = 0;
const ID_RE = /^\d{5,25}$/;
function setEmojiCache(ids) {
  // before the admin saves anything the built-in Telebirr/CBE ids are used; after that only what he saved
  const saved = ids && typeof ids === 'object' && !Array.isArray(ids);
  const next = saved ? {} : { ...EMOJI_DEFAULT_IDS };
  if (saved) for (const [k, v] of Object.entries(ids)) { if (EMOJI_FALLBACK[k] !== undefined && ID_RE.test(String(v))) next[k] = String(v); }
  EMO = next; emoLoadedAt = Date.now();
}
const E = (k) => {
  const fb = EMOJI_FALLBACK[k]; if (fb === undefined) return '';
  return EMO[k] ? `<tg-emoji emoji-id="${EMO[k]}">${fb}</tg-emoji>` : fb;
};
// which emoji slot a button uses
function buttonSlot(b) {
  const cb = b.callback_data || '';
  if (b.copy_text) return /^Copy account/i.test(b.text || '') ? 'btn_copy_account' : 'btn_copy_amount';
  if (cb === 'cancel') return 'btn_cancel';
  if (cb === 'a:c') return 'btn_custom';
  if (/^a:\d/.test(cb)) return 'btn_amount';
  if (cb === 'b:network') return 'btn_change_network';
  if (cb === 'b:method') return 'btn_change_method';
  if (cb === 'b:amount') return 'btn_change_amount';
  if (/^st:/.test(cb)) return 'btn_status';
  let m = cb.match(/^m:(\w+)$/); if (m) return `btn_method_${m[1]}`;
  m = cb.match(/^n:(\w+)$/); if (m) return `btn_net_${m[1]}`;
  return null;
}
function withButtonIcons(markup) {
  if (!markup || !Array.isArray(markup.inline_keyboard)) return markup;
  return { ...markup, inline_keyboard: markup.inline_keyboard.map((row) => row.map((b) => {
    const k = buttonSlot(b);
    return k && EMO[k] ? { ...b, icon_custom_emoji_id: EMO[k] } : b;
  })) };
}
const stripButtonIcons = (markup) => (!markup || !Array.isArray(markup.inline_keyboard) ? markup
  : { ...markup, inline_keyboard: markup.inline_keyboard.map((row) => row.map(({ icon_custom_emoji_id, ...rest }) => rest)) });
const stripTgEmoji = (t) => (typeof t === 'string' ? t.replace(/<tg-emoji[^>]*>([\s\S]*?)<\/tg-emoji>/g, '$1') : t);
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
  pending_payment: ['Payment needed', 'Pay the exact amount, then send the full SMS or only the transaction ID here in the chat.'],
  payment_verification: ['Verifying payment', 'We are checking your payment. This usually takes under a minute.'],
  paid: ['Payment confirmed', 'Your payment was verified. We are sending your USDT now.'],
  processing: ['Order in progress', 'Your order is being processed.'],
  completed: ['Order completed', 'Your USDT was sent. Thank you for using TOTO TRADER!'],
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
async function rawTg(token, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => null);
  if (!j || !j.ok) throw new Error((j && j.description) || `Telegram ${method} failed (${r.status})`);
  return j.result;
}
async function tg(token, method, body) {
  if (method !== 'sendMessage' && method !== 'editMessageText') return rawTg(token, method, body);
  if (Date.now() - emoLoadedAt > 30000 && db) { try { setEmojiCache((await getSettings()).emoji_ids); } catch (_) { /* keep the old cache */ } }
  const withIcons = body && body.reply_markup ? { ...body, reply_markup: withButtonIcons(body.reply_markup) } : body;
  try { return await rawTg(token, method, withIcons); } catch (e) {
    if (/not modified/i.test(e.message)) throw e;
    // premium emoji refused (owner has no Premium, bad id, old API): send the same message with the normal emoji
    const plain = { ...body, text: stripTgEmoji(body.text), ...(body.reply_markup ? { reply_markup: stripButtonIcons(body.reply_markup) } : {}) };
    if (JSON.stringify(plain) === JSON.stringify(withIcons)) throw e;
    console.warn('[toto] premium emoji not accepted, sent plain:', e.message);
    return rawTg(token, method, plain);
  }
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
  const all = Object.fromEntries(rows.map((x) => [x.key, x.value]));
  setEmojiCache(all.emoji_ids);
  return all;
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
    await say(row, user.telegram_id, `<b>${esc(title)}</b>\n${esc(body)}`, orderId ? { reply_markup: { inline_keyboard: [[{ text: 'Order status', callback_data: `st:${orderId}` }]] } } : {});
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
  if (!bank.re.test(ref) && /\s/.test(ref)) { // the whole SMS was pasted: take the transaction ID out of it, ordinary words are not an ID
    const p = parseReceiptText(ref).reference;
    if (!p) throw new HttpError(400, `Invalid ${bank.label} transaction ID. It should be ${bank.hint}.`);
    ref = p;
  }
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
  if (dd.wallet) notifyAdminsUsdt(row, order).catch(() => {});
  else if (dd.usdt_amount) notifyAdmins(row, `<b>USDT paid - send now</b>\nOrder ${esc(order.code)}\nAmount: <b>${esc(dd.usdt_amount)} USDT</b>\nBinance UID: <code>${esc(dd.binance_uid || '')}</code>\nPaid: ${esc(order.amount)} ${esc(order.currency)}`).catch(() => {});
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
    // chat orders that were not paid in time are closed
    const { data: late } = await db.from('tt_orders').select('*').eq('status', 'pending_payment').not('details->>expires_at', 'is', null).lt('details->>expires_at', new Date().toISOString()).limit(20);
    for (const o of late || []) {
      try { await setStatus(row, o, 'cancelled', { actor: 'system', note: 'Not paid in time' }); } catch (_) { /* changed meanwhile */ }
      const { data: u } = await db.from('tt_users').select('telegram_id').eq('id', o.user_id).maybeSingle();
      if (u) await clearState(u.telegram_id).catch(() => {});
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

const SETTING_KEYS = ['payment_accounts', 'support_username', 'usdt_note', 'usdt_rate', 'usdt_min', 'usdt_max', 'usdt_available', 'usdt_networks', 'network_fees', 'cbe_unlock_orders', 'cbe_unlock_volume', 'order_minutes', 'emoji_ids'];
function readSetting(key, value) {
  if (key === 'emoji_ids') {
    const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const out = {};
    for (const [k, v] of Object.entries(src)) {
      if (EMOJI_FALLBACK[k] === undefined) continue;
      const id = String(v ?? '').replace(/\s+/g, '');
      if (!id) continue;
      if (!ID_RE.test(id)) throw new HttpError(400, `"${k}": the emoji ID must be only digits (like 5796366529855494419)`);
      out[k] = id;
    }
    return out;
  }
  if (key === 'support_username') return clean(value, 64).replace(/^@/, '');
  if (key === 'usdt_note') return clean(value, 500);
  if (key === 'usdt_rate' || key === 'usdt_min' || key === 'usdt_max') {
    const n = round2(String(value ?? '').replace(',', '.'));
    if (!(n >= 0) || n > 10000000) throw new HttpError(400, 'Enter a number');
    if (key === 'usdt_rate' && n > 0 && n < 1) throw new HttpError(400, 'The rate is Birr per 1 USDT, for example 160');
    return n;
  }
  if (key === 'usdt_available' || key === 'cbe_unlock_orders' || key === 'cbe_unlock_volume') {
    const n = round2(String(value ?? '').replace(',', '.') || 0);
    if (!(n >= 0) || n > 1e9) throw new HttpError(400, 'Enter a number (0 switches it off)');
    return n;
  }
  if (key === 'order_minutes') {
    const n = Math.round(Number(value));
    if (!(n >= 5 && n <= 240)) throw new HttpError(400, 'Minutes to pay: 5 to 240');
    return n;
  }
  if (key === 'usdt_networks') {
    if (!Array.isArray(value) || !value.length || value.some((n) => !NETWORKS[n])) throw new HttpError(400, 'Choose at least one network');
    return [...new Set(value)];
  }
  if (key === 'network_fees') {
    const out = {};
    for (const n of Object.keys(NETWORKS)) { const f = round2(String((value || {})[n] ?? '').replace(',', '.') || 0); if (!(f >= 0) || f > 100000) throw new HttpError(400, 'Network fee must be 0 or more'); out[n] = f; }
    return out;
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

/* ------------------------------------------------------------------ Buy USDT inside the chat (no mini app for customers)
// Customers never open a web page: payment method, network, amount, wallet, the order card and the payment proof
// (the full SMS or only the transaction ID) all happen in the chat. The proof is checked automatically (verify.et).
// Admins get a message with "Mark as sent" / "Reject" buttons. Called by server.js for every update of the Toto bot. */
const NETWORKS = {
  polygon: { label: 'Polygon', re: /^0x[a-fA-F0-9]{40}$/, hint: 'It should start with <code>0x</code> and be 42 characters long (works for Polygon and BEP20).', explorer: 'https://polygonscan.com/tx/' },
  bep20: { label: 'BEP20', re: /^0x[a-fA-F0-9]{40}$/, hint: 'It should start with <code>0x</code> and be 42 characters long (works for Polygon and BEP20).', explorer: 'https://bscscan.com/tx/' },
  trc20: { label: 'TRC20', re: /^T[1-9A-HJ-NP-Za-km-z]{33}$/, hint: 'It should start with <code>T</code> and be 34 characters long (TRC20).', explorer: 'https://tronscan.org/#/transaction/' },
};
const DEFAULT_NETWORKS = ['polygon', 'bep20'];
const QUICK_USDT = [10, 20, 50, 100];
const fmtEtb = (n) => { const v = round2(n); return Number.isInteger(v) ? String(v) : v.toFixed(2); };
const fmtUsdt = (n) => round2(n).toFixed(2);
const hhmmUtc = (iso) => { const d = new Date(iso); return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`; };

async function botConfig() {
  const s = await getSettings();
  const nets = (Array.isArray(s.usdt_networks) && s.usdt_networks.length ? s.usdt_networks : DEFAULT_NETWORKS).filter((n) => NETWORKS[n]);
  const num = (v, d) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
  return {
    s, accounts: await paymentAccounts(), nets: nets.length ? nets : DEFAULT_NETWORKS,
    fees: s.network_fees && typeof s.network_fees === 'object' ? s.network_fees : {},
    rate: num(s.usdt_rate, 0), min: num(s.usdt_min, 5) > 0 ? num(s.usdt_min, 5) : 5, max: num(s.usdt_max, 1000) > 0 ? num(s.usdt_max, 1000) : 1000,
    avail: num(s.usdt_available, 0) > 0 ? num(s.usdt_available, 0) : 0,
    cbeOrders: num(s.cbe_unlock_orders, 5), cbeVolume: num(s.cbe_unlock_volume, 100),
    minutes: num(s.order_minutes, 30) > 0 ? num(s.order_minutes, 30) : 30,
    note: String(s.usdt_note || ''), support: String(s.support_username || '').replace('@', ''),
  };
}
const topLimit = (cfg) => (cfg.avail > 0 ? Math.min(cfg.max, cfg.avail) : cfg.max);
const feeOf = (cfg, net) => Math.max(0, Number(cfg.fees[net]) || 0);

// CBE is for trusted buyers only: enough completed orders, more completed than cancelled, enough volume
async function cbeStatus(userId, cfg) {
  if (!(cfg.cbeOrders > 0) && !(cfg.cbeVolume > 0)) return { ok: true, done: 0, cancel: 0, vol: 0 };
  const { data } = await db.from('tt_orders').select('status,details').eq('user_id', userId).in('status', ['completed', 'cancelled']).limit(2000);
  let done = 0, cancel = 0, vol = 0;
  for (const o of data || []) {
    if (!o.details || !o.details.usdt_amount) continue;
    if (o.status === 'completed') { done++; vol += Number(o.details.usdt_amount) || 0; } else cancel++;
  }
  return { ok: done >= cfg.cbeOrders && done > cancel && vol >= cfg.cbeVolume, done, cancel, vol };
}

/* per-person conversation state (kept in the database so a restart does not lose it) */
async function getState(tid) { const { data } = await db.from('tt_bot_state').select('state').eq('telegram_id', tid).maybeSingle(); return (data && data.state) || {}; }
async function setState(tid, state) { await db.from('tt_bot_state').upsert({ telegram_id: tid, state, updated_at: new Date().toISOString() }, { onConflict: 'telegram_id' }); }
const clearState = (tid) => setState(tid, {});

async function render(row, chat, msgId, text, kb) {
  const extra = { reply_markup: { inline_keyboard: kb || [] } };
  if (msgId) {
    try { await tg(row.token, 'editMessageText', { chat_id: chat, message_id: msgId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra }); return msgId; }
    catch (e) { if (/not modified/i.test(e.message)) return msgId; }
  }
  const m = await say(row, chat, text, extra);
  return m.message_id;
}
const answer = (row, id, text, alert = false) => tg(row.token, 'answerCallbackQuery', { callback_query_id: id, ...(text ? { text, show_alert: alert } : {}) }).catch(() => {});
const cancelBtn = { text: 'Cancel Order', callback_data: 'cancel' };
const rows2 = (btns) => { const out = []; for (let i = 0; i < btns.length; i += 2) out.push(btns.slice(i, i + 2)); return out; };

async function ensureCustomer(from) {
  const { data } = await db.from('tt_users').upsert({
    telegram_id: from.id, username: from.username || null, first_name: from.first_name || null,
    last_name: from.last_name || null, language_code: from.language_code || null, last_seen_at: new Date().toISOString(),
  }, { onConflict: 'telegram_id' }).select('*').single();
  return data;
}
async function usdtService() {
  const { data } = await db.from('tt_services').select('*').eq('kind', 'usdt').eq('is_active', true).order('sort_order').limit(1);
  return data && data[0] ? data[0] : null;
}
async function openOrder(userId) {
  const { data } = await db.from('tt_orders').select('*').eq('user_id', userId).eq('status', 'pending_payment').order('created_at', { ascending: false }).limit(1);
  return data && data[0] && data[0].details && data[0].details.wallet ? data[0] : null;
}

/* ---------- the wizard screens ---------- */
function introText(cfg, cbe, locked) {
  let t = '<b>Buy USDT</b>\n\n1 Payment method  ➜  2 Network  ➜  3 Amount  ➜  4 Wallet\n';
  if (cfg.avail > 0) t += `\nAvailable: <b>${fmtUsdt(cfg.avail)} USDT</b>`;
  t += `\nLimits: ${fmtEtb(cfg.min)}–${fmtEtb(cfg.max)} USDT`;
  if (locked) t += `\n\nCBE unlocks after ${cfg.cbeOrders}+ completed orders, more completed than cancelled, and ${cfg.cbeVolume}+ USDT volume. You have ${cbe.done} completed, ${cbe.cancel} cancelled, ${fmtUsdt(cbe.vol)} USDT.`;
  if (cfg.note) t += `\n\n${esc(cfg.note)}`;
  return t;
}
async function screenMethod(row, chat, user, msgId) {
  const cfg = await botConfig(), svc = await usdtService();
  if (!svc || !(cfg.rate > 0) || !cfg.accounts.length) {
    await clearState(user.telegram_id);
    return render(row, chat, msgId, 'USDT is not available right now. Please try again later.', cfg.support ? [[{ text: 'Contact support', url: `https://t.me/${cfg.support}` }]] : []);
  }
  const cbe = cfg.accounts.some((a) => a.provider === 'cbe') ? await cbeStatus(user.id, cfg) : { ok: true };
  const btns = cfg.accounts.map((a) => ({ text: a.provider === 'cbe' && !cbe.ok ? 'CBE (locked)' : BANKS[a.provider].label, callback_data: `m:${a.provider}` }));
  await setState(user.telegram_id, { step: 'method' });
  return render(row, chat, msgId, introText(cfg, cbe, cfg.accounts.some((a) => a.provider === 'cbe') && !cbe.ok), [...rows2(btns), [cancelBtn]]);
}
async function screenNetwork(row, chat, user, st, msgId) {
  const cfg = await botConfig();
  const btns = cfg.nets.map((n) => ({ text: NETWORKS[n].label, callback_data: `n:${n}` }));
  await setState(user.telegram_id, { step: 'network', method: st.method });
  return render(row, chat, msgId, `<b>Buy USDT</b>\n\nMethod: <b>${esc(BANKS[st.method].label)}</b>\n\nChoose the network your USDT will be sent on:`, [...rows2(btns), [{ text: 'Change method', callback_data: 'b:method' }, cancelBtn]]);
}
async function screenAmount(row, chat, user, st, msgId, note) {
  const cfg = await botConfig(), hi = topLimit(cfg), fee = feeOf(cfg, st.network);
  const quick = QUICK_USDT.filter((n) => n >= cfg.min && n <= hi).map((n) => ({ text: `${n} USDT`, callback_data: `a:${n}` }));
  await setState(user.telegram_id, { step: 'amount', method: st.method, network: st.network });
  let t = `${E('method')} Method: ${E(st.method)} <b>${esc(BANKS[st.method].label)}</b>\n${E('network')} Network: ${E(st.network)} <b>${esc(NETWORKS[st.network].label)}</b>\n${E('rate')} Rate ≈ <b>${fmtEtb(cfg.rate)} ETB/USDT</b>\n`;
  if (cfg.avail > 0) t += `${E('avail')} Available: <b>${fmtUsdt(cfg.avail)} USDT</b>\n`;
  t += `${E('limits')} Min: ${fmtEtb(cfg.min)} · Max: ${fmtEtb(hi)}\n\n<b>How much USDT do you want?</b>`;
  if (fee > 0) t += `\n<i>A network fee of ${fmtEtb(fee)} ETB is added to your total.</i>`;
  if (note) t = `${note}\n\n${t}`;
  return render(row, chat, msgId, t, [quick, [{ text: 'Type custom amount', callback_data: 'a:c' }], [{ text: 'Change network', callback_data: 'b:network' }, cancelBtn]].filter((r) => r.length));
}
async function screenWallet(row, chat, user, st, msgId, note) {
  const cfg = await botConfig(), fee = feeOf(cfg, st.network), pay = round2(st.usdt * cfg.rate + fee);
  await setState(user.telegram_id, { step: 'wallet', method: st.method, network: st.network, usdt: st.usdt });
  const t = `${note ? note + '\n\n' : ''}<b>${fmtUsdt(st.usdt)} USDT</b> · ${esc(NETWORKS[st.network].label)}\nMethod: ${esc(BANKS[st.method].label)}\nRate: ${fmtEtb(cfg.rate)} ETB/USDT\n${fee > 0 ? `Network fee: ${fmtEtb(fee)} ETB\n` : ''}Pay: <b>${fmtEtb(pay)} ETB</b>\n\nEnter your wallet address (${st.network === 'trc20' ? 'T...' : '0x...'}):`;
  return render(row, chat, msgId, t, [[{ text: 'Change amount', callback_data: 'b:amount' }, cancelBtn]]);
}

/* ---------- the order ---------- */
function orderCardText(order, acct) {
  const d = order.details || {};
  return `${E('ok')} <b>Order ${esc(order.code)}</b>\n\n${E('usdt')} <b>${fmtUsdt(d.usdt_amount)} USDT</b>\n${E('pay')} Pay exactly: <b>${fmtEtb(order.amount)} ETB</b>\n${E(d.method)} ${esc(BANKS[d.method].label)}\n${E('account')} Account: <code>${esc(acct.account)}</code>\n${acct.name ? `Name: ${esc(acct.name)}\n` : ''}\n${E('network')} Network: ${E(d.network)} ${esc(NETWORKS[d.network].label)}\n${E('wallet')} Wallet: <code>${esc(d.wallet)}</code>\n\n${E('clock')} Pay within ${d.minutes || 30} minutes (expires ${hhmmUtc(d.expires_at)})\n\n<b>Send one of these:</b>\n• The full ${esc(BANKS[d.method].label)} SMS\n• Only the transaction ID from that SMS\n\n<i>Only the transaction from your real payment, not a sample.</i>`;
}
function orderCardKb(order, acct) {
  return [
    [{ text: `Copy ${fmtEtb(order.amount)}`, copy_text: { text: String(round2(order.amount)) } }, { text: 'Copy account', copy_text: { text: acct.account } }],
    [cancelBtn],
    [{ text: 'Order status', callback_data: `st:${order.id}` }],
  ];
}
async function sendOrderCard(row, chat, order) {
  const acct = (await paymentAccounts()).find((a) => a.provider === (order.details || {}).method);
  if (!acct) return say(row, chat, 'This payment method is not available any more. Send /start to begin again.');
  return say(row, chat, orderCardText(order, acct), { reply_markup: { inline_keyboard: orderCardKb(order, acct) } });
}
async function createUsdtOrder(row, user, st) {
  const cfg = await botConfig(), svc = await usdtService();
  if (!svc || !(cfg.rate > 0)) throw new HttpError(409, 'USDT is not available right now. Please try again later.');
  if (!cfg.accounts.some((a) => a.provider === st.method)) throw new HttpError(409, 'That payment method is not available.');
  if (st.method === 'cbe' && !(await cbeStatus(user.id, cfg)).ok) throw new HttpError(409, 'CBE is not unlocked for you yet.');
  if (!(st.usdt >= cfg.min) || st.usdt > topLimit(cfg)) throw new HttpError(400, `Choose between ${fmtEtb(cfg.min)} and ${fmtEtb(topLimit(cfg))} USDT.`);
  // one open order at a time: an older unpaid one is closed first
  const { data: old } = await db.from('tt_orders').select('*').eq('user_id', user.id).eq('status', 'pending_payment');
  for (const o of old || []) { try { await setStatus(row, o, 'cancelled', { actor: `user:${user.id}`, notify: false, note: 'Replaced by a new order' }); } catch (_) { /* ignore */ } }
  const fee = feeOf(cfg, st.network), amount = round2(st.usdt * cfg.rate + fee);
  const expires = new Date(Date.now() + cfg.minutes * 60000).toISOString();
  const details = { source: 'bot', usdt_amount: String(st.usdt), rate_etb: String(cfg.rate), network: st.network, wallet: st.wallet, method: st.method, network_fee_etb: String(fee), minutes: cfg.minutes, expires_at: expires };
  const order = ok(await db.from('tt_orders').insert({
    code: newOrderCode(), user_id: user.id, service_id: svc.id, service_title: svc.title,
    package: { id: 'usdt', label: `${st.usdt} USDT`, price: cfg.rate }, quantity: 1, details, amount, currency: svc.currency || 'ETB', status: 'pending_payment',
  }).select('*').single());
  ok(await db.from('tt_order_history').insert({ order_id: order.id, from_status: null, to_status: 'pending_payment', actor: `user:${user.id}` }));
  await audit({ type: 'user', id: user.telegram_id }, 'order.create', 'order', order.id, { amount, via: 'bot' });
  return order;
}

async function showStatus(row, chat, order) {
  const { data: payments } = await db.from('tt_payments').select('status,failure_reason,created_at').eq('order_id', order.id).order('created_at', { ascending: false }).limit(1);
  const [title, body] = STATUS_TEXT[order.status] || [order.status, ''];
  const p = payments && payments[0];
  const kb = order.status === 'pending_payment' ? [[{ text: 'Cancel Order', callback_data: 'cancel' }]] : [];
  return say(row, chat, `<b>Order ${esc(order.code)}</b>\n${fmtUsdt((order.details || {}).usdt_amount || 0)} USDT · ${fmtEtb(order.amount)} ETB\n\nStatus: <b>${esc(title)}</b>\n${esc(body)}${p && p.failure_reason && order.status === 'pending_payment' ? `\n\nLast check: ${esc(p.failure_reason)}` : ''}${(order.admin_note || '') ? `\n\nNote: ${esc(order.admin_note)}` : ''}`, kb.length ? { reply_markup: { inline_keyboard: kb } } : {});
}

// the customer sends the SMS or the transaction ID
async function handleProof(row, chat, user, order, text) {
  hit('proof', user.id, 10 * 60000, 8);
  try {
    await submitPayment(row, { order, user, provider: (order.details || {}).method, input: text });
    await say(row, chat, 'Checking your payment... this usually takes under a minute. You will get a message here.', { reply_markup: { inline_keyboard: [[{ text: 'Order status', callback_data: `st:${order.id}` }]] } });
  } catch (e) {
    if (e instanceof HttpError) return say(row, chat, esc(e.message));
    console.error('[toto] proof:', e.message);
    return say(row, chat, 'Something went wrong. Please try again.');
  }
}

/* ---------- admin in the chat ---------- */
async function isAdminId(row, tid) {
  if (Number(row.store_admin_telegram_id) === Number(tid)) return true;
  const { data } = await db.from('tt_admins').select('id').eq('telegram_id', tid).maybeSingle();
  return !!data;
}
async function notifyAdminsUsdt(row, order) {
  const d = order.details || {};
  const { data: admins } = await db.from('tt_admins').select('telegram_id');
  const ids = new Set((admins || []).map((a) => Number(a.telegram_id)));
  if (row.store_admin_telegram_id) ids.add(Number(row.store_admin_telegram_id));
  const text = `<b>USDT paid - send now</b>\nOrder ${esc(order.code)}\nAmount: <b>${fmtUsdt(d.usdt_amount)} USDT</b>\nNetwork: ${esc((NETWORKS[d.network] || {}).label || d.network)}\nWallet: <code>${esc(d.wallet)}</code>\nPaid: ${fmtEtb(order.amount)} ${esc(order.currency)} (${esc(BANKS[d.method] ? BANKS[d.method].label : d.method)})`;
  const kb = [[{ text: 'Mark as sent', callback_data: `adone:${order.id}` }, { text: 'Reject', callback_data: `arej:${order.id}` }]];
  for (const id of ids) { try { await say(row, id, text, { reply_markup: { inline_keyboard: kb } }); } catch (_) { /* ignore */ } }
}
async function onAdminCallback(row, cq, action, orderId) {
  const from = cq.from, chat = cq.message.chat.id;
  if (!(await isAdminId(row, from.id)) || !isUuid(orderId)) return answer(row, cq.id, 'Admins only.', true);
  const { data: order } = await db.from('tt_orders').select('*').eq('id', orderId).maybeSingle();
  if (!order) return answer(row, cq.id, 'Order not found.', true);
  if (!['paid', 'processing'].includes(order.status)) return answer(row, cq.id, `Already ${order.status}.`, true);
  await answer(row, cq.id);
  if (action === 'adone') {
    await setState(from.id, { step: 'admin_hash', orderId });
    return say(row, chat, `Send the transaction hash for <b>${esc(order.code)}</b> (or send <code>-</code> to skip).`);
  }
  await setStatus(row, order, 'rejected', { actor: `admin:${from.id}`, note: 'Rejected by admin. Contact support about your refund.' });
  await audit({ type: 'admin', id: from.id }, 'order.status', 'order', order.id, { to: 'rejected', via: 'bot' });
  return say(row, chat, `Order ${esc(order.code)} rejected. The customer was told to contact support.`);
}
async function adminSentHash(row, chat, from, st, text) {
  const { data: order } = await db.from('tt_orders').select('*').eq('id', st.orderId).maybeSingle();
  await clearState(from.id);
  if (!order || !['paid', 'processing'].includes(order.status)) return say(row, chat, 'That order is not waiting to be sent any more.');
  const hash = text === '-' ? '' : clean(text, 120);
  if (hash && !/^(0x)?[a-zA-Z0-9]{20,100}$/.test(hash)) return say(row, chat, 'That does not look like a transaction hash. Tap Mark as sent again to retry.');
  const d = order.details || {}, net = NETWORKS[d.network];
  const note = hash ? `Transaction hash: ${hash}${net ? `\n${net.explorer}${hash}` : ''}` : null;
  if (hash) await db.from('tt_orders').update({ details: { ...d, tx_hash: hash } }).eq('id', order.id);
  await setStatus(row, order, 'completed', { from: order.status, actor: `admin:${from.id}`, note });
  await audit({ type: 'admin', id: from.id }, 'order.status', 'order', order.id, { to: 'completed', via: 'bot' });
  return say(row, chat, `Order ${esc(order.code)} completed. The customer was told.`);
}

/* ---------- updates ---------- */
async function handleUpdate(row, update) {
  try {
    if (update && update.callback_query) return await onCallback(row, update.callback_query);
    return await onMessage(row, update && update.message);
  } catch (e) {
    if (e instanceof HttpError) { const id = (update.message && update.message.chat.id) || (update.callback_query && update.callback_query.message && update.callback_query.message.chat.id); if (id) say(row, id, esc(e.message)).catch(() => {}); return; }
    console.error('[toto] update error:', e && e.message ? e.message : e);
  }
}

async function onCallback(row, cq) {
  if (!cq.message || !cq.message.chat || cq.message.chat.type !== 'private') return answer(row, cq.id);
  const from = cq.from, chat = cq.message.chat.id, msgId = cq.message.message_id, data = String(cq.data || '');
  hit('bot', from.id, 60000, 90);
  if (/^(adone|arej):/.test(data)) { const [a, id] = data.split(':'); return onAdminCallback(row, cq, a, id); }
  const user = await ensureCustomer(from);
  if (!user || user.is_blocked) return answer(row, cq.id, 'Your account is blocked.', true);
  const st = await getState(from.id);

  if (data === 'cancel') {
    const open = await openOrder(user.id);
    if (open) await setStatus(row, open, 'cancelled', { actor: `user:${user.id}`, notify: false }).catch(() => {});
    await clearState(from.id);
    await answer(row, cq.id);
    return render(row, chat, msgId, 'Order cancelled. Send /start to buy USDT again.', []);
  }
  if (data.startsWith('st:')) {
    const id = data.slice(3); await answer(row, cq.id);
    if (!isUuid(id)) return;
    const { data: order } = await db.from('tt_orders').select('*').eq('id', id).eq('user_id', user.id).maybeSingle();
    return order ? showStatus(row, chat, order) : undefined;
  }
  if (data === 'b:method') { await answer(row, cq.id); return screenMethod(row, chat, user, msgId); }
  if (data === 'b:network') { await answer(row, cq.id); return st.method ? screenNetwork(row, chat, user, st, msgId) : screenMethod(row, chat, user, msgId); }
  if (data === 'b:amount') { await answer(row, cq.id); return st.method && st.network ? screenAmount(row, chat, user, st, msgId) : screenMethod(row, chat, user, msgId); }

  if (data.startsWith('m:')) {
    const cfg = await botConfig(), p = data.slice(2);
    if (!cfg.accounts.some((a) => a.provider === p)) return answer(row, cq.id, 'That method is not available.', true);
    if (p === 'cbe') {
      const c = await cbeStatus(user.id, cfg);
      if (!c.ok) return answer(row, cq.id, `CBE unlocks after ${cfg.cbeOrders}+ completed orders, more completed than cancelled, and ${cfg.cbeVolume}+ USDT volume.`, true);
    }
    await answer(row, cq.id);
    const next = { method: p };
    return cfg.nets.length === 1 ? screenAmount(row, chat, user, { ...next, network: cfg.nets[0] }, msgId) : screenNetwork(row, chat, user, next, msgId);
  }
  if (data.startsWith('n:')) {
    const n = data.slice(2); await answer(row, cq.id);
    if (!NETWORKS[n] || !st.method) return screenMethod(row, chat, user, msgId);
    return screenAmount(row, chat, user, { method: st.method, network: n }, msgId);
  }
  if (data.startsWith('a:')) {
    if (!st.method || !st.network) { await answer(row, cq.id); return screenMethod(row, chat, user, msgId); }
    if (data === 'a:c') {
      await answer(row, cq.id);
      const cfg = await botConfig();
      await setState(from.id, { step: 'custom', method: st.method, network: st.network });
      return say(row, chat, `Send the amount of USDT you want (${fmtEtb(cfg.min)} to ${fmtEtb(topLimit(cfg))}).`);
    }
    const n = round2(data.slice(2)), cfg = await botConfig();
    if (!(n >= cfg.min) || n > topLimit(cfg)) return answer(row, cq.id, `Choose between ${fmtEtb(cfg.min)} and ${fmtEtb(topLimit(cfg))} USDT.`, true);
    await answer(row, cq.id);
    return screenWallet(row, chat, user, { method: st.method, network: st.network, usdt: n }, msgId);
  }
  return answer(row, cq.id);
}

async function onMessage(row, m) {
  if (!m || !m.chat || m.chat.type !== 'private' || !m.from) return;
  const chat = m.chat.id, from = m.from, text = (m.text || '').trim();
  hit('bot', from.id, 60000, 90);
  const user = await ensureCustomer(from);
  if (!user) return;
  if (user.is_blocked) return say(row, chat, 'Your account is blocked.');
  const cmd = /^\/(\w+)/.exec(text);
  const st = await getState(from.id);

  if (cmd) {
    const c = cmd[1].toLowerCase();
    if (c === 'start' || c === 'buy') {
      const open = await openOrder(user.id);
      if (open) { await setState(from.id, { step: 'proof', orderId: open.id }); await say(row, chat, 'You already have an open order. Pay it, or cancel it to start a new one.'); return sendOrderCard(row, chat, open); }
      return screenMethod(row, chat, user, null);
    }
    if (c === 'cancel') {
      const open = await openOrder(user.id);
      if (open) await setStatus(row, open, 'cancelled', { actor: `user:${user.id}`, notify: false }).catch(() => {});
      await clearState(from.id);
      return say(row, chat, 'Cancelled. Send /start to buy USDT.');
    }
    if (c === 'orders') {
      const { data: orders } = await db.from('tt_orders').select('id,code,service_title,amount,status').eq('user_id', user.id).order('created_at', { ascending: false }).limit(5);
      if (!(orders || []).length) return say(row, chat, 'You have no orders yet. Send /start to buy USDT.');
      return say(row, chat, `<b>Your latest orders</b>\n${orders.map((o) => `• <code>${o.code}</code> ${fmtEtb(o.amount)} ETB · ${esc((STATUS_TEXT[o.status] || [o.status])[0])}`).join('\n')}`,
        { reply_markup: { inline_keyboard: orders.map((o) => [{ text: `${o.code} status`, callback_data: `st:${o.id}` }]) } });
    }
    if (c === 'support' || c === 'help') {
      const cfg = await botConfig();
      return say(row, chat, 'Need help? Contact our support team.', cfg.support ? { reply_markup: { inline_keyboard: [[{ text: 'Contact support', url: `https://t.me/${cfg.support}` }]] } } : {});
    }
    if (c === 'admin') {
      if (!(await isAdminId(row, from.id))) return;
      return say(row, chat, 'Admin panel', appButton(row, 'Open admin', '#admin'));
    }
    return screenMethod(row, chat, user, null);
  }
  if (!text) return;

  if (st.step === 'admin_hash' && (await isAdminId(row, from.id))) return adminSentHash(row, chat, from, st, text);

  if (st.step === 'custom') {
    const cfg = await botConfig(), n = round2(text.replace(',', '.'));
    if (!/^\d+([.,]\d+)?$/.test(text) || !(n >= cfg.min) || n > topLimit(cfg)) return say(row, chat, `Enter a number between ${fmtEtb(cfg.min)} and ${fmtEtb(topLimit(cfg))}.`);
    return screenWallet(row, chat, user, { method: st.method, network: st.network, usdt: n }, null);
  }
  if (st.step === 'wallet') {
    const net = NETWORKS[st.network], wallet = text.replace(/\s/g, '');
    if (!net || !net.re.test(wallet)) return say(row, chat, `❌ <b>Invalid wallet address.</b>\n\n${net ? net.hint : 'Try again.'}`);
    const order = await createUsdtOrder(row, user, { ...st, wallet });
    await setState(from.id, { step: 'proof', orderId: order.id });
    return sendOrderCard(row, chat, order);
  }
  // anything else: if an order is waiting for payment, this is the payment proof
  const open = await openOrder(user.id);
  if (open) return handleProof(row, chat, user, open, text);
  return screenMethod(row, chat, user, null);
}

// Called when the bot starts or its settings change: commands, menu, and the owner becomes superadmin
async function onStart(row) {
  rowCache = { at: 0, row: null };
  try {
    await tg(row.token, 'setMyCommands', { commands: [
      { command: 'start', description: 'Buy USDT' },
      { command: 'orders', description: 'My orders' },
      { command: 'cancel', description: 'Cancel the current order' },
      { command: 'support', description: 'Contact support' },
    ] });
    await tg(row.token, 'setChatMenuButton', { menu_button: { type: 'commands' } });     // the normal Menu button, no mini app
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

  route('get', '/admin/emoji', A, async (_req, res) => {
    const st = await getSettings();
    res.json({ slots: EMOJI_SLOTS.map(([key, label, fallback, group]) => ({ key, label, fallback, group })), ids: st.emoji_ids || {}, defaults: EMOJI_DEFAULT_IDS });
  });
  route('get', '/admin/settings', A, async (_req, res) => { res.json(await getSettings()); });
  route('put', '/admin/settings/:key', S, async (req, res, c) => {
    const key = String(req.params.key);
    if (!SETTING_KEYS.includes(key)) throw new HttpError(400, 'Unknown setting');
    const value = readSetting(key, (req.body || {}).value);
    ok(await db.from('tt_settings').upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' }));
    if (key === 'emoji_ids') setEmojiCache(value);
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
  return { handleUpdate, onStart, pollPending };
};
