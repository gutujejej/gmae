// Ethio Bonuses | paid partner packages.
//
// Small ("normal") admins can schedule posts to all bot users and list their betting platform in the
// mini app, but only while they hold a PAID package:
//     Weekly  = 1,400 ETB / 7 days      Monthly = 6,000 ETB / 30 days      (editable, see eb_pk_plans)
//
// This file ADDS to bonuses.js, it does not change it:
//   * its own tables eb_pk_*           (run bonus-packages.sql once)
//   * scheduled posts are rows of the existing eb_broadcasts table, so the existing sender delivers them
//   * platforms are rows of the existing eb_platforms table; they are hidden automatically when a package ends
//   * wrap() sits in front of bonuses.handleUpdate: it answers the new commands itself and passes everything
//     else, untouched, to the original bonuses bot
//   * a gate (switch "gate" in eb_pk_settings) stops a normal admin WITHOUT a package from using the old free
//     /addplatform and /broadcast commands and the same two buttons in the dashboard
//
// Money: the partner sends Telebirr / CBE money to the account the controller set, then sends the transaction
// number (or pastes the SMS). It is checked with the same verify.et service the games wallet uses
// (CHECK_API_KEY). Verified -> package starts at once. Not verifiable -> the controller approves by hand.
//
// Bot commands (partner):    /packages /mypackage /schedulepost /addbet /mybets /removebet /pkhelp
// Bot commands (controller): /setpay /setplan /pkgate /pkreview /grant /revoke /partners
// Mini app page:             frontend/bonuses-partner.html  (routes /api/bonuses/partner/*)
'use strict';
const { Telegraf, Markup } = require('telegraf');
const { checkInitData } = require('./jb-auth');
const { verifyPayment, parseReceiptText } = require('./verify-payment');

let db = null;
let frontendBase = '';

// ------------------------------------------------------------------ small tools
const EAT_MS = 3 * 60 * 60 * 1000; // Ethiopia time, UTC+3
const DAY_MS = 24 * 60 * 60 * 1000;
const DRAFT_TTL_MS = 30 * 60 * 1000;
const nf = new Intl.NumberFormat('en-US');
const fmt = (n) => nf.format(Number(n) || 0);
const toEat = (d) => new Date(new Date(d).getTime() + EAT_MS).toISOString().replace('T', ' ').slice(0, 16);
function parseEat(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+03:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}
const UNLIMITED = 1000000; // a plan with max_posts / max_platforms at or above this is shown and treated as "Unlimited"
const isUnl = (n) => Number(n) >= UNLIMITED;
const cap = (n, word) => (isUnl(n) ? `unlimited ${word}s` : plural(n, word));
const clip = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const isHttps = (u) => /^https:\/\//i.test(u);
const isColor = (c) => /^#[0-9a-f]{6}$/i.test(c);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const partnerUrl = () => (frontendBase ? `${frontendBase}/bonuses-partner` : '');

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

// ------------------------------------------------------------------ settings and plans (cached for 10 seconds)
const DEFAULTS = { pay_telebirr: '', pay_cbe: '', pay_holder: '', gate: 'on', review: 'off' };
let settingsCache = { at: 0, data: null };
async function getSettings() {
  if (!settingsCache.data || Date.now() - settingsCache.at > 10000) {
    const { data, error } = await db.from('eb_pk_settings').select('key,value');
    if (error) throw error;
    const m = { ...DEFAULTS };
    for (const r of data || []) m[r.key] = r.value;
    settingsCache = { at: Date.now(), data: m };
  }
  return settingsCache.data;
}
async function setSetting(key, value) {
  const { error } = await db.from('eb_pk_settings').upsert({ key, value: String(value) }, { onConflict: 'key' });
  if (error) throw error;
  settingsCache.at = 0;
}

let plansCache = { at: 0, data: null };
async function getPlans() {
  if (!plansCache.data || Date.now() - plansCache.at > 10000) {
    const { data, error } = await db.from('eb_pk_plans').select('*').order('sort').order('days');
    if (error) throw error;
    plansCache = { at: Date.now(), data: (data || []).map((p) => ({ ...p, price: Number(p.price) })) };
  }
  return plansCache.data;
}
async function getPlan(code) { return (await getPlans()).find((p) => p.code === code) || null; }
const planName = async (code) => ((await getPlan(code)) || { name: code }).name;

// Payment methods the controller added on the Premium page (table eb_pk_methods). If that table is empty or not
// created yet, the old /setpay Telebirr / CBE accounts still work.
//   kind telebirr / cbe -> checked automatically with verify.et;  kind other -> the controller approves by hand
async function payMethods(S) {
  S = S || await getSettings();
  const { data, error } = await db.from('eb_pk_methods').select('*').eq('is_active', true).order('sort').order('id');
  if (!error && data && data.length) {
    return data.map((m) => ({ id: `m${m.id}`, kind: m.kind, label: m.label, account: m.account, holder: m.holder || S.pay_holder || '', note: m.note || '' }));
  }
  const out = [];
  if (S.pay_telebirr) out.push({ id: 'telebirr', kind: 'telebirr', label: 'Telebirr', account: S.pay_telebirr, holder: S.pay_holder || '', note: '' });
  if (S.pay_cbe) out.push({ id: 'cbe', kind: 'cbe', label: 'CBE', account: S.pay_cbe, holder: S.pay_holder || '', note: '' });
  return out;
}

// ------------------------------------------------------------------ admins, bots
async function getRole(id) {
  const { data, error } = await db.from('eb_admins').select('role').eq('telegram_id', id).maybeSingle();
  if (error) throw error;
  return data ? data.role : null;
}
async function controllerIds() {
  const { data, error } = await db.from('eb_admins').select('telegram_id').eq('role', 'controller');
  if (error) throw error;
  return (data || []).map((r) => r.telegram_id);
}
let activeCache = { at: 0, row: null };
async function activeBotRow() {
  if (Date.now() - activeCache.at > 30000) {
    const { data, error } = await db.from('bots').select('id,token').eq('bot_type', 'bonuses').eq('active', true).order('id').limit(1);
    if (error) throw error;
    activeCache = { at: Date.now(), row: data && data[0] ? data[0] : null };
  }
  return activeCache.row;
}
async function notifyControllers(telegram, text, extra) {
  for (const id of await controllerIds()) {
    try { await telegram.sendMessage(id, text, { ...(extra || {}), link_preview_options: { is_disabled: true } }); }
    catch (e) { console.warn('[packages] could not notify controller', id, e.message); }
  }
}

// ------------------------------------------------------------------ packages held
async function subAt(adminId, at) {
  const iso = new Date(at).toISOString();
  const { data, error } = await db.from('eb_pk_subscriptions').select('*')
    .eq('admin_id', adminId).lte('starts_at', iso).gt('ends_at', iso).order('ends_at', { ascending: false }).limit(1);
  if (error) throw error;
  return data && data[0] ? data[0] : null;
}
async function queuedSubs(adminId) {
  const { data, error } = await db.from('eb_pk_subscriptions').select('*')
    .eq('admin_id', adminId).gt('starts_at', new Date().toISOString()).order('starts_at');
  if (error) throw error;
  return data || [];
}
async function postsUsed(subId) {
  const { data: links, error } = await db.from('eb_pk_posts').select('broadcast_id').eq('subscription_id', subId);
  if (error) throw error;
  if (!links.length) return 0;
  const { count, error: e2 } = await db.from('eb_broadcasts').select('id', { count: 'exact', head: true })
    .in('id', links.map((l) => l.broadcast_id)).neq('status', 'rejected');
  if (e2) throw e2;
  return count || 0;
}
async function platformsUsed(adminId) {
  const { count, error } = await db.from('eb_pk_platforms').select('platform_id', { count: 'exact', head: true }).eq('admin_id', adminId);
  if (error) throw error;
  return count || 0;
}
async function statusOf(adminId) {
  const current = await subAt(adminId, new Date());
  const queued = await queuedSubs(adminId);
  return {
    current,
    queued,
    posts_used: current ? await postsUsed(current.id) : 0,
    platforms_used: await platformsUsed(adminId),
  };
}

// A new package starts when the last one ends, so renewing early never wastes days.
async function grantSub(adminId, plan, paymentId) {
  const { data: last, error } = await db.from('eb_pk_subscriptions').select('ends_at')
    .eq('admin_id', adminId).order('ends_at', { ascending: false }).limit(1);
  if (error) throw error;
  const startMs = Math.max(Date.now(), last && last[0] ? new Date(last[0].ends_at).getTime() : 0);
  const { data, error: e2 } = await db.from('eb_pk_subscriptions').insert({
    admin_id: adminId,
    plan_code: plan.code,
    payment_id: paymentId,
    starts_at: new Date(startMs).toISOString(),
    ends_at: new Date(startMs + plan.days * DAY_MS).toISOString(),
    max_posts: plan.max_posts,
    max_platforms: plan.max_platforms,
  }).select().single();
  if (e2) throw e2;
  syncPlatforms().catch(() => {}); // bring hidden platforms back right away
  return data;
}

function describeSub(s, name) {
  return `${name || s.plan_code} package until ${toEat(s.ends_at)} (Ethiopia time): ${cap(s.max_posts, 'scheduled post')} and ${cap(s.max_platforms, 'platform')}.`;
}

// ------------------------------------------------------------------ payments
const paying = new Set(); // admin ids being checked right now (stops double taps)

async function submitPayment({ adminId, planCode, method, input, telegram }) {
  if (paying.has(adminId)) throw new HttpError(429, 'Your payment is still being checked. Please wait a moment.');
  paying.add(adminId);
  try {
    const plan = await getPlan(planCode);
    if (!plan || !plan.is_active) throw new HttpError(400, 'That package is not available.');
    const m = (await payMethods()).find((x) => x.id === method);
    if (!m) throw new HttpError(400, 'That payment method is not available.');

    const raw = String(input || '').trim();
    if (!raw) throw new HttpError(400, 'Send the transaction number.');
    let reference = null;
    if (/^[A-Za-z0-9]{6,20}$/.test(raw)) reference = raw.toUpperCase();
    else reference = parseReceiptText(raw).reference;
    if (!reference && m.kind === 'other' && /^[A-Za-z0-9][A-Za-z0-9 _\-\/]{3,59}$/.test(raw)) reference = raw.toUpperCase(); // other banks: any reference, the controller checks it
    if (!reference) throw new HttpError(400, 'I could not find a transaction number. Send only the number, or paste the whole SMS.');

    // Claim the number first: it can never pay for two packages.
    const ins = await db.from('eb_pk_payments')
      .insert({ admin_id: adminId, plan_code: plan.code, amount: plan.price, method: m.kind === 'other' ? 'manual' : m.kind, reference, status: 'pending' })
      .select().single();
    if (ins.error) {
      if (ins.error.code === '23505') throw new HttpError(409, 'That transaction number was already used.');
      throw ins.error;
    }
    const pay = ins.data;

    const result = m.kind === 'other'
      ? { state: 'unverified', reason: 'Other bank: the controller must check it by hand.' }
      : await verifyPayment({ method: m.kind, reference, receiver: m.account, expectedAmount: plan.price, idemKey: `pk-${pay.id}-${m.kind}-${reference}` });
    const via = `Paid with ${m.label} (${m.account}). `;

    if (result.state === 'verified') {
      await db.from('eb_pk_payments').update({ verify_state: 'verified', verify_note: null }).eq('id', pay.id);
      const done = await approvePayment(pay.id, null, telegram, { silent: true });
      return { state: 'active', sub: done && done.sub, plan };
    }
    if (result.state === 'failed') {
      await db.from('eb_pk_payments').update({ status: 'rejected', verify_state: 'failed', verify_note: String(result.reason || '').slice(0, 300) }).eq('id', pay.id);
      return { state: 'failed', message: result.reason || 'The payment could not be confirmed.', plan };
    }
    await db.from('eb_pk_payments').update({ verify_state: 'unverified', verify_note: (via + String(result.reason || '')).slice(0, 300) }).eq('id', pay.id);
    notifyControllers(telegram,
      `Package payment #${pay.id} needs review\nAdmin: ${adminId}\nPackage: ${plan.name} (${fmt(plan.price)} ETB)\nMethod: ${m.label} (${m.account})\nTransaction: ${reference}\nWhy: ${result.reason || 'not checked'}`,
      Markup.inlineKeyboard([[Markup.button.callback('Approve', `pk:pa:${pay.id}`), Markup.button.callback('Reject', `pk:pr:${pay.id}`)]])
    ).catch(() => {});
    return { state: 'pending', plan };
  } finally {
    paying.delete(adminId);
  }
}

// Whoever pays becomes a normal admin of the bot (never touches an existing controller).
async function ensurePartner(adminId) {
  const role = await getRole(adminId);
  if (role) return role;
  const { error } = await db.from('eb_admins').upsert({ telegram_id: adminId, role: 'normal' }, { onConflict: 'telegram_id', ignoreDuplicates: true });
  if (error) throw error;
  return 'normal';
}

// Approves a waiting payment and starts the package. Safe to call twice: only the first call does anything.
async function approvePayment(paymentId, decidedBy, telegram, { silent } = {}) {
  const claim = await db.from('eb_pk_payments')
    .update({ status: 'approved', decided_by: decidedBy, decided_at: new Date().toISOString() })
    .eq('id', paymentId).eq('status', 'pending').select();
  if (claim.error) throw claim.error;
  if (!claim.data.length) return null;
  const pay = claim.data[0];
  const plan = await getPlan(pay.plan_code);
  let sub;
  try {
    await ensurePartner(pay.admin_id);
    sub = await grantSub(pay.admin_id, plan, pay.id);
  } catch (e) {
    await db.from('eb_pk_payments').update({ status: 'pending', decided_by: null, decided_at: null }).eq('id', paymentId);
    throw e;
  }
  if (!silent && telegram) {
    telegram.sendMessage(pay.admin_id,
      `Your payment was approved. Your ${describeSub(sub, plan.name)}\nSend /schedulepost to schedule a post, or /addbet to add a platform.`).catch(() => {});
  }
  return { pay, sub, plan };
}
async function rejectPayment(paymentId, decidedBy, telegram) {
  const { data, error } = await db.from('eb_pk_payments')
    .update({ status: 'rejected', decided_by: decidedBy, decided_at: new Date().toISOString() })
    .eq('id', paymentId).eq('status', 'pending').select();
  if (error) throw error;
  if (!data.length) return null;
  if (telegram) telegram.sendMessage(data[0].admin_id, 'Your package payment was not accepted. Check the transaction number and send /packages to try again, or contact the controller.').catch(() => {});
  return data[0];
}

// Controller gives a package by hand (cash, or a gift). amount is only for the books.
async function grantManual(adminId, planCode, amount, byId, telegram) {
  const plan = await getPlan(planCode);
  if (!plan) throw new HttpError(400, 'Unknown package.');
  const role = await ensurePartner(adminId);
  if (role !== 'normal') throw new HttpError(400, 'That Telegram ID is the controller and does not need a package.');
  const { data: pay, error } = await db.from('eb_pk_payments').insert({
    admin_id: adminId, plan_code: plan.code, amount: Number(amount) || 0, method: 'manual',
    reference: `MANUAL-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
    status: 'approved', verify_state: 'manual', decided_by: byId, decided_at: new Date().toISOString(),
  }).select().single();
  if (error) throw error;
  const sub = await grantSub(adminId, plan, pay.id);
  if (telegram) telegram.sendMessage(adminId, `The controller gave you a package. Your ${describeSub(sub, plan.name)}`).catch(() => {});
  return sub;
}

// Controller ends every package of an admin now: queued posts are cancelled, platforms are hidden by the timer.
async function revokeAdmin(adminId) {
  const nowIso = new Date().toISOString();
  const { data: subs, error } = await db.from('eb_pk_subscriptions').select('id,starts_at,ends_at').eq('admin_id', adminId).gt('ends_at', nowIso);
  if (error) throw error;
  if (!subs.length) return 0;
  const ids = subs.map((s) => s.id);
  const { data: links } = await db.from('eb_pk_posts').select('broadcast_id').in('subscription_id', ids);
  if (links && links.length) {
    await db.from('eb_broadcasts').update({ status: 'rejected' }).in('id', links.map((l) => l.broadcast_id)).in('status', ['scheduled', 'pending']);
  }
  const queued = subs.filter((s) => new Date(s.starts_at).getTime() > Date.now()).map((s) => s.id);
  if (queued.length) await db.from('eb_pk_subscriptions').delete().in('id', queued);
  const running = subs.filter((s) => !queued.includes(s.id)).map((s) => s.id);
  if (running.length) await db.from('eb_pk_subscriptions').update({ ends_at: nowIso, expired_notified_at: nowIso }).in('id', running);
  syncPlatforms().catch(() => {});
  return subs.length;
}

// ------------------------------------------------------------------ scheduled posts
async function createPost(adminId, { text, photo, when }, telegram) {
  const body = String(text || '').trim();
  if (!photo && !body) throw new HttpError(400, 'Write the message.');
  const max = photo ? 1024 : 4096;
  if (body.length > max) throw new HttpError(400, `The message is too long (maximum ${max} characters).`);
  let at = when ? new Date(when) : new Date();
  if (Number.isNaN(at.getTime())) throw new HttpError(400, 'The time is not valid.');
  if (at.getTime() < Date.now() - 60000) throw new HttpError(400, 'That time is in the past.');
  if (at.getTime() < Date.now()) at = new Date();

  const sub = await subAt(adminId, at);
  if (!sub) throw new HttpError(402, 'Your package does not cover that time. Choose a time inside your package, or buy or renew one with /packages.');
  if (!isUnl(sub.max_posts) && (await postsUsed(sub.id)) >= sub.max_posts) throw new HttpError(409, `You used all ${sub.max_posts} posts of this package.`);

  const review = (await getSettings()).review === 'on';
  const { data: b, error } = await db.from('eb_broadcasts').insert({
    text: body, photo_file_id: photo || null, created_by: adminId,
    status: review ? 'pending' : 'scheduled', scheduled_at: at.toISOString(),
  }).select().single();
  if (error) throw error;
  const link = await db.from('eb_pk_posts').insert({ broadcast_id: b.id, admin_id: adminId, subscription_id: sub.id });
  if (link.error) { await db.from('eb_broadcasts').delete().eq('id', b.id); throw link.error; }

  if (telegram) {
    const head = `Partner post #${b.id} from admin ${adminId}\nSend at: ${toEat(at)} (Ethiopia time)${photo ? '\n(with a photo)' : ''}\n\n${body.slice(0, 600)}`;
    const kb = review
      ? Markup.inlineKeyboard([[Markup.button.callback('Approve', `appr:${b.id}`), Markup.button.callback('Reject', `rej:${b.id}`)]])
      : Markup.inlineKeyboard([[Markup.button.callback('Cancel this post', `pk:cp:${b.id}`)]]);
    notifyControllers(telegram, head, kb).catch(() => {});
  }
  return { ...b, review, left: isUnl(sub.max_posts) ? null : sub.max_posts - (await postsUsed(sub.id)) };
}

// Partners cancel their own; the controller can cancel any (adminId = null).
async function cancelPost(adminId, broadcastId, telegram) {
  if (adminId != null) {
    const { data: link } = await db.from('eb_pk_posts').select('broadcast_id').eq('broadcast_id', broadcastId).eq('admin_id', adminId).maybeSingle();
    if (!link) throw new HttpError(404, 'Post not found.');
  }
  const { data, error } = await db.from('eb_broadcasts').update({ status: 'rejected' })
    .eq('id', broadcastId).in('status', ['scheduled', 'pending']).select('id,created_by');
  if (error) throw error;
  if (!data.length) throw new HttpError(409, 'This post already went out or was cancelled.');
  if (adminId == null && telegram) telegram.sendMessage(data[0].created_by, `Your post #${broadcastId} was cancelled by the controller.`).catch(() => {});
  return true;
}

async function listPosts(adminId) {
  const { data: links, error } = await db.from('eb_pk_posts').select('broadcast_id').eq('admin_id', adminId);
  if (error) throw error;
  if (!links.length) return [];
  const { data, error: e2 } = await db.from('eb_broadcasts')
    .select('id,text,status,scheduled_at,sent_count,failed_count,photo_file_id')
    .in('id', links.map((l) => l.broadcast_id)).order('id', { ascending: false }).limit(30);
  if (e2) throw e2;
  return data.map((b) => ({ id: b.id, text: b.text, status: b.status, scheduled_at: b.scheduled_at, sent_count: b.sent_count, failed_count: b.failed_count, has_photo: !!b.photo_file_id }));
}

// ------------------------------------------------------------------ betting platforms
async function createPlatform(adminId, b, telegram) {
  const sub = await subAt(adminId, new Date());
  if (!sub) throw new HttpError(402, 'Adding a platform needs an active package. Send /packages to buy one.');
  if (!isUnl(sub.max_platforms) && (await platformsUsed(adminId)) >= sub.max_platforms) {
    throw new HttpError(409, `Your package allows ${plural(sub.max_platforms, 'platform')}. Remove one first, or buy a bigger package.`);
  }
  const row = { name: clip(b.name, 60), link: clip(b.link, 500) };
  if (!row.name) throw new HttpError(400, 'Enter the platform name.');
  if (!isHttps(row.link)) throw new HttpError(400, 'The link must start with https://');
  row.bonus = clip(b.bonus, 120) || null;
  row.tagline = clip(b.tagline, 80) || null;
  const color = clip(b.color, 7);
  if (color && !isColor(color)) throw new HttpError(400, 'The color must look like #1E9B45');
  row.color = color || null;
  const logo = clip(b.logo_url, 500);
  if (logo && !isHttps(logo)) throw new HttpError(400, 'The logo link must start with https://');
  row.logo_url = logo || null;

  const review = (await getSettings()).review === 'on';
  row.is_active = !review;
  const { data, error } = await db.from('eb_platforms').insert(row).select().single();
  if (error) throw error;
  const link = await db.from('eb_pk_platforms').insert({ platform_id: data.id, admin_id: adminId });
  if (link.error) { await db.from('eb_platforms').delete().eq('id', data.id); throw link.error; }

  if (telegram) {
    const head = `Partner platform #${data.id} from admin ${adminId}\nName: ${data.name}\nLink: ${data.link}\nBonus: ${data.bonus || 'none'}`;
    const kb = review
      ? Markup.inlineKeyboard([[Markup.button.callback('Approve', `papp:${data.id}:${adminId}`), Markup.button.callback('Reject', `prej:${data.id}:${adminId}`)]])
      : Markup.inlineKeyboard([[Markup.button.callback('Hide this platform', `pk:hp:${data.id}`)]]);
    notifyControllers(telegram, head, kb).catch(() => {});
  }
  return { ...data, review };
}
async function listPlatforms(adminId) {
  const { data: maps, error } = await db.from('eb_pk_platforms').select('platform_id,hidden_by_expiry').eq('admin_id', adminId);
  if (error) throw error;
  if (!maps.length) return [];
  const { data, error: e2 } = await db.from('eb_platforms')
    .select('id,name,link,bonus,tagline,color,logo_url,is_active,is_verified').in('id', maps.map((m) => m.platform_id)).order('id', { ascending: false });
  if (e2) throw e2;
  const hidden = new Map(maps.map((m) => [m.platform_id, m.hidden_by_expiry]));
  return data.map((p) => ({ ...p, hidden_by_expiry: !!hidden.get(p.id) }));
}
async function removePlatform(adminId, platformId) {
  const { data: m } = await db.from('eb_pk_platforms').select('platform_id').eq('platform_id', platformId).eq('admin_id', adminId).maybeSingle();
  if (!m) throw new HttpError(404, 'Platform not found.');
  const { error } = await db.from('eb_platforms').delete().eq('id', platformId); // the link row goes with it
  if (error) throw error;
  return true;
}

// ------------------------------------------------------------------ timer: hide / show platforms, expiry notices
let ticking = false;
async function syncPlatforms() {
  const { data: maps, error } = await db.from('eb_pk_platforms').select('platform_id,admin_id,hidden_by_expiry').order('platform_id');
  if (error) throw error;
  if (!maps || !maps.length) return;
  const nowIso = new Date().toISOString();
  const { data: subs, error: e2 } = await db.from('eb_pk_subscriptions').select('admin_id,max_platforms').lte('starts_at', nowIso).gt('ends_at', nowIso);
  if (e2) throw e2;
  const cap = new Map();
  for (const s of subs || []) cap.set(s.admin_id, Math.max(cap.get(s.admin_id) || 0, s.max_platforms));
  const { data: plats, error: e3 } = await db.from('eb_platforms').select('id,is_active').in('id', maps.map((m) => m.platform_id));
  if (e3) throw e3;
  const isActive = new Map((plats || []).map((p) => [p.id, p.is_active]));

  const byAdmin = new Map();
  for (const m of maps) { if (!byAdmin.has(m.admin_id)) byAdmin.set(m.admin_id, []); byAdmin.get(m.admin_id).push(m); }

  for (const [admin, group] of byAdmin) {
    const allowed = cap.get(admin);
    if (allowed == null) {
      for (const m of group) {
        if (isActive.get(m.platform_id) === true) {
          await db.from('eb_platforms').update({ is_active: false }).eq('id', m.platform_id);
          await db.from('eb_pk_platforms').update({ hidden_by_expiry: true }).eq('platform_id', m.platform_id);
        }
      }
    } else {
      let shown = group.filter((m) => isActive.get(m.platform_id) === true).length;
      for (const m of group) {
        if (m.hidden_by_expiry && shown < allowed) {
          await db.from('eb_platforms').update({ is_active: true }).eq('id', m.platform_id);
          await db.from('eb_pk_platforms').update({ hidden_by_expiry: false }).eq('platform_id', m.platform_id);
          shown++;
        }
      }
    }
  }
}

async function remind() {
  const row = await activeBotRow();
  if (!row) return;
  const tg = botFor(row.token).telegram;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  const { data: soon } = await db.from('eb_pk_subscriptions').select('id,admin_id,plan_code,ends_at')
    .gt('ends_at', nowIso).lte('ends_at', new Date(now + DAY_MS).toISOString()).is('warned_at', null);
  for (const s of soon || []) {
    const c = await db.from('eb_pk_subscriptions').update({ warned_at: nowIso }).eq('id', s.id).is('warned_at', null).select('id');
    if (c.error || !c.data.length) continue;
    const { data: later } = await db.from('eb_pk_subscriptions').select('id').eq('admin_id', s.admin_id).gt('ends_at', s.ends_at).limit(1);
    if (later && later.length) continue;
    tg.sendMessage(s.admin_id, `Your ${await planName(s.plan_code)} package ends ${toEat(s.ends_at)} (Ethiopia time). Send /packages to renew; the new package starts right after this one.`).catch(() => {});
  }

  const { data: ended } = await db.from('eb_pk_subscriptions').select('id,admin_id,plan_code,ends_at')
    .lte('ends_at', nowIso).gt('ends_at', new Date(now - 3 * DAY_MS).toISOString()).is('expired_notified_at', null);
  for (const s of ended || []) {
    const c = await db.from('eb_pk_subscriptions').update({ expired_notified_at: nowIso }).eq('id', s.id).is('expired_notified_at', null).select('id');
    if (c.error || !c.data.length) continue;
    const { data: later } = await db.from('eb_pk_subscriptions').select('id').eq('admin_id', s.admin_id).gt('ends_at', nowIso).limit(1);
    if (later && later.length) continue;
    tg.sendMessage(s.admin_id, `Your ${await planName(s.plan_code)} package has ended. Your platforms are hidden until you renew. Send /packages to renew.`).catch(() => {});
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try { await syncPlatforms(); await remind(); }
  catch (err) { console.error('[packages] timer failed:', err.message || err); }
  finally { ticking = false; }
}

// ------------------------------------------------------------------ drafts (the step a partner is on in the bot)
async function getDraft(adminId) {
  const { data, error } = await db.from('eb_pk_drafts').select('*').eq('admin_id', adminId).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  if (Date.now() - new Date(data.updated_at).getTime() > DRAFT_TTL_MS) { await dropDraft(adminId); return null; }
  return data;
}
async function saveDraft(adminId, fields) {
  const row = { admin_id: adminId, plan_code: null, method: null, text: null, photo_file_id: null, ...fields, updated_at: new Date().toISOString() };
  const { error } = await db.from('eb_pk_drafts').upsert(row, { onConflict: 'admin_id' });
  if (error) throw error;
}
async function dropDraft(adminId) {
  const { data, error } = await db.from('eb_pk_drafts').delete().eq('admin_id', adminId).select();
  if (error) throw error;
  return data.length > 0;
}
async function claimDraft(adminId, step) {
  const { data, error } = await db.from('eb_pk_drafts').delete().eq('admin_id', adminId).eq('step', step).select();
  if (error) throw error;
  return data[0] || null;
}

// ------------------------------------------------------------------ the bot (new commands only)
const argsOf = (ctx) => ctx.message.text.trim().split(/\s+/).slice(1);
const restOf = (ctx) => ctx.message.text.replace(/^\/\w+(@\w+)?\s*/, '');
const NORMAL = ['normal'];
const BOTH = ['normal', 'controller'];
const CONTROLLER = ['controller'];

function guard(roles, handler) {
  return async (ctx) => {
    try {
      if (!ctx.chat || ctx.chat.type !== 'private') return;
      const role = await getRole(ctx.from.id);
      if (!role || !roles.includes(role)) return;
      await handler(ctx, role);
    } catch (err) {
      if (err instanceof HttpError) return ctx.reply(err.message).catch(() => {});
      console.error('[packages]', err);
      ctx.reply('Something went wrong. Check the Railway logs.').catch(() => {});
    }
  };
}

async function statusText(adminId) {
  const st = await statusOf(adminId);
  if (!st.current) {
    const lines = ['No active package. Send /packages to buy one.'];
    for (const q of st.queued) lines.push(`Queued: ${await planName(q.plan_code)} starts ${toEat(q.starts_at)} (Ethiopia time).`);
    return lines.join('\n');
  }
  const c = st.current;
  const lines = [
    'Your package',
    `Plan: ${await planName(c.plan_code)}`,
    `Active until: ${toEat(c.ends_at)} (Ethiopia time)`,
    `Posts: ${isUnl(c.max_posts) ? `${st.posts_used} sent (unlimited)` : `${st.posts_used} of ${c.max_posts} used`}`,
    `Platforms: ${isUnl(c.max_platforms) ? `${st.platforms_used} added (unlimited)` : `${st.platforms_used} of ${c.max_platforms} used`}`,
  ];
  for (const q of st.queued) lines.push(`Queued: ${await planName(q.plan_code)} starts ${toEat(q.starts_at)} (Ethiopia time).`);
  return lines.join('\n');
}

function register(bot) {
  // ------------------------------------------------ partner: buy and see the package
  bot.command('packages', guard(BOTH, async (ctx, role) => {
    const plans = (await getPlans()).filter((p) => p.is_active);
    const lines = ['Partner packages', 'Post to every user of the bot and list your betting platform in the app.', ''];
    for (const p of plans) {
      lines.push(`${p.name}: ${fmt(p.price)} ETB for ${p.days} days. ${isUnl(p.max_posts) ? 'Unlimited' : 'Up to ' + p.max_posts} scheduled posts and ${isUnl(p.max_platforms) ? 'unlimited' : 'up to ' + p.max_platforms} platforms.`);
    }
    if (role === 'controller') {
      lines.push('', 'You are the controller, you do not need a package. Send /pkhelp for the controller commands.');
      return ctx.reply(lines.join('\n'));
    }
    lines.push('', await statusText(ctx.from.id));
    const rows = plans.map((p) => [Markup.button.callback(`${p.name} - ${fmt(p.price)} ETB`, `pk:buy:${p.code}`)]);
    if (partnerUrl().startsWith('https://')) rows.push([Markup.button.webApp('Open partner page', partnerUrl())]);
    await ctx.reply(lines.join('\n'), Markup.inlineKeyboard(rows));
  }));

  bot.command('mypackage', guard(NORMAL, async (ctx) => { await ctx.reply(await statusText(ctx.from.id)); }));

  bot.command('pkhelp', guard(BOTH, async (ctx, role) => {
    const lines = [
      '/packages - see the packages and buy one',
      '/mypackage - your package, days left and what you used',
      '/schedulepost - schedule a post to all users (text or photo)',
      '/addbet Name | https://link | Bonus text | https://logo | Tagline | #1E9B45 - add your betting platform',
      '/mybets - your platforms',
      '/removebet <id> - remove one of your platforms',
    ];
    if (role === 'controller') {
      lines.push('',
        '/setpay <telebirr|cbe|holder> <value> - where partners send the money',
        '/setplan <weekly|monthly> <price|posts|platforms|on|off> [number]',
        '/pkgate <on|off> - normal admins need a package for /addplatform and /broadcast',
        '/pkreview <on|off> - partner posts and platforms wait for your approval',
        '/grant <telegram_id> <weekly|monthly> [amount paid] - give a package by hand',
        '/revoke <telegram_id> - end all packages of an admin now',
        '/partners - active packages');
    }
    await ctx.reply(lines.join('\n'));
  }));

  bot.action(/^pk:buy:([a-z0-9_-]+)$/, async (ctx) => {
    try {
      await ctx.answerCbQuery();
      if ((await getRole(ctx.from.id)) !== 'normal') return;
      const plan = await getPlan(ctx.match[1]);
      if (!plan || !plan.is_active) return ctx.reply('That package is not available.');
      const methods = await payMethods();
      if (!methods.length) return ctx.reply('Payment accounts are not set up yet. Please contact the controller.');
      const rows = methods.map((m) => [Markup.button.callback(m.label, `pk:pay:${plan.code}:${m.id}`)]);
      await ctx.reply(`${plan.name} package: ${fmt(plan.price)} ETB for ${plan.days} days.\nHow will you pay?`, Markup.inlineKeyboard(rows));
    } catch (err) { console.error('[packages]', err); }
  });

  bot.action(/^pk:pay:([a-z0-9_-]+):([a-z0-9]+)$/, async (ctx) => {
    try {
      await ctx.answerCbQuery();
      if ((await getRole(ctx.from.id)) !== 'normal') return;
      const plan = await getPlan(ctx.match[1]);
      const m = (await payMethods()).find((x) => x.id === ctx.match[2]);
      if (!plan || !plan.is_active || !m) return ctx.reply('That option is not available.');
      await saveDraft(ctx.from.id, { step: 'ref', plan_code: plan.code, method: m.id });
      const lines = [`Send exactly ${fmt(plan.price)} ETB by ${m.label} to:`, '', m.account];
      if (m.holder) lines.push(`Name: ${m.holder}`);
      lines.push('', 'Then send the transaction number here (or paste the whole SMS).',
        'The amount and the receiver are checked automatically. Send /cancel to stop.');
      await ctx.reply(lines.join('\n'));
    } catch (err) { console.error('[packages]', err); }
  });

  bot.command('cancel', async (ctx) => {
    try {
      if (ctx.chat.type !== 'private') return;
      if (await dropDraft(ctx.from.id)) await ctx.reply('Cancelled.');
    } catch (err) { console.error('[packages]', err); }
  });

  // ------------------------------------------------ partner: schedule a post
  bot.command('schedulepost', guard(NORMAL, async (ctx) => {
    const st = await statusOf(ctx.from.id);
    if (!st.current) throw new HttpError(402, 'You need an active package to schedule posts. Send /packages.');
    if (!isUnl(st.current.max_posts) && st.posts_used >= st.current.max_posts) throw new HttpError(409, `You used all ${st.current.max_posts} posts of this package.`);
    await saveDraft(ctx.from.id, { step: 'content' });
    await ctx.reply(`Send the post now: plain text, or a photo with a caption.\nIt goes to every user of the bot. ${isUnl(st.current.max_posts) ? 'Your package has unlimited posts.' : `You have ${st.current.max_posts - st.posts_used} post${st.current.max_posts - st.posts_used === 1 ? '' : 's'} left.`}\nSend /cancel to stop.`);
  }));

  bot.action(/^pk:when:(now|later)$/, async (ctx) => {
    try {
      await ctx.answerCbQuery();
      const d = await getDraft(ctx.from.id);
      if (!d || d.step !== 'when') return;
      if (ctx.match[1] === 'later') {
        await saveDraft(ctx.from.id, { step: 'time', text: d.text, photo_file_id: d.photo_file_id });
        const sub = await subAt(ctx.from.id, new Date());
        const until = sub ? `\nYour package covers times until ${toEat(sub.ends_at)}.` : '';
        return ctx.editMessageText(`Send the date and time (Ethiopia time) like this:\n2026-12-01 18:30${until}`);
      }
      await ctx.editMessageText('Scheduling...');
      await finishPost(ctx, d, null);
    } catch (err) { console.error('[packages]', err); }
  });

  async function finishPost(ctx, d, when) {
    const claimed = await claimDraft(ctx.from.id, d.step);
    if (!claimed) return;
    try {
      const b = await createPost(ctx.from.id, { text: d.text, photo: d.photo_file_id, when }, ctx.telegram);
      const at = toEat(b.scheduled_at);
      const lines = b.review
        ? [`Post #${b.id} was sent to the controller for approval. Planned time: ${at} (Ethiopia time).`]
        : [`Post #${b.id} is scheduled for ${at} (Ethiopia time).`];
      lines.push(b.left == null ? 'Your package has unlimited posts. Send /schedulepost for another.' : `Posts left in this package: ${b.left}. Send /schedulepost for another.`);
      await ctx.telegram.sendMessage(ctx.from.id, lines.join('\n'));
    } catch (err) {
      if (err instanceof HttpError) {
        await saveDraft(ctx.from.id, { step: d.step, text: d.text, photo_file_id: d.photo_file_id }); // let them fix the time
        await ctx.telegram.sendMessage(ctx.from.id, `${err.message}\nSend a different time, or /cancel.`).catch(() => {});
        return;
      }
      console.error('[packages]', err);
      await ctx.telegram.sendMessage(ctx.from.id, 'Something went wrong. Check the Railway logs.').catch(() => {});
    }
  }

  // ------------------------------------------------ partner: betting platforms
  bot.command('addbet', guard(NORMAL, async (ctx) => {
    const [name, link, bonus, logo, tagline, color] = restOf(ctx).split('|').map((s) => s.trim());
    const usage =
      'Usage:\n/addbet Name | https://link | Bonus text | https://logo-link | Tagline | #1E9B45\n' +
      'Everything after the link is optional. Links must start with https://. The color is a tile color like #1E9B45.';
    if (!name || !link) return ctx.reply(usage);
    const p = await createPlatform(ctx.from.id, { name, link, bonus, logo_url: logo, tagline, color }, ctx.telegram);
    await ctx.reply(p.review
      ? `Platform #${p.id} was sent to the controller for approval.`
      : `Platform #${p.id} is now visible in the app. It shows as "not verified" until the controller tests it.`);
  }));

  bot.command('mybets', guard(NORMAL, async (ctx) => {
    const list = await listPlatforms(ctx.from.id);
    if (!list.length) return ctx.reply('You have no platforms yet. Use /addbet.');
    await ctx.reply(list.map((p) => `#${p.id} ${p.name} - ${p.is_active ? 'visible' : p.hidden_by_expiry ? 'hidden (package ended)' : 'hidden or waiting for approval'}`).join('\n').slice(0, 4000));
  }));

  bot.command('removebet', guard(NORMAL, async (ctx) => {
    const [id] = argsOf(ctx);
    if (!id || !/^\d+$/.test(id)) return ctx.reply('Usage: /removebet <id>  (see /mybets)');
    await removePlatform(ctx.from.id, Number(id));
    await ctx.reply(`Platform #${id} was removed.`);
  }));

  // ------------------------------------------------ the text / photo a partner sends while on a step
  bot.on(['text', 'photo'], async (ctx, next) => {
    if (ctx.chat.type !== 'private') return next();
    const raw = ctx.message.text;
    if (raw && raw.startsWith('/')) return next();
    try {
      const d = await getDraft(ctx.from.id);
      if (!d) return next();
      if ((await getRole(ctx.from.id)) !== 'normal') return next();

      if (d.step === 'ref') {
        if (!raw) return ctx.reply('Send the transaction number as text.');
        await ctx.reply('Checking your payment, one moment...');
        let r;
        try {
          r = await submitPayment({ adminId: ctx.from.id, planCode: d.plan_code, method: d.method, input: raw, telegram: ctx.telegram });
        } catch (err) {
          if (err instanceof HttpError) { await saveDraft(ctx.from.id, { step: 'ref', plan_code: d.plan_code, method: d.method }); return ctx.reply(`${err.message}\nSend the transaction number again, or /cancel.`); }
          throw err;
        }
        if (r.state === 'failed') {
          await saveDraft(ctx.from.id, { step: 'ref', plan_code: d.plan_code, method: d.method });
          return ctx.reply(`${r.message}\nSend the correct transaction number, or /cancel.`);
        }
        await dropDraft(ctx.from.id);
        if (r.state === 'active') {
          return ctx.reply(`Payment confirmed. Your ${describeSub(r.sub, r.plan.name)}\nSend /schedulepost to schedule a post, or /addbet to add a platform.`);
        }
        return ctx.reply('I could not confirm the payment automatically. It was sent to the controller for review, and you will get a message when it is approved.');
      }

      if (d.step === 'content') {
        let text; let photo = null;
        if (ctx.message.photo) {
          const caption = ctx.message.caption || '';
          if (caption.length > 1024) return ctx.reply('The caption is too long (maximum 1024 characters). Send it again, shorter.');
          photo = ctx.message.photo[ctx.message.photo.length - 1].file_id;
          text = caption;
        } else {
          if (raw.length > 4096) return ctx.reply('The message is too long (maximum 4096 characters). Send it again, shorter.');
          text = raw;
        }
        await saveDraft(ctx.from.id, { step: 'when', text, photo_file_id: photo });
        return ctx.reply('When should it go out?', Markup.inlineKeyboard([[Markup.button.callback('Send now', 'pk:when:now'), Markup.button.callback('Schedule', 'pk:when:later')]]));
      }

      if (d.step === 'when') return ctx.reply('Tap Send now or Schedule above, or send /cancel.');

      if (d.step === 'time') {
        const when = parseEat((raw || '').trim());
        if (!when) return ctx.reply('Wrong format. Example: 2026-12-01 18:30');
        if (when.getTime() <= Date.now()) return ctx.reply('That time is in the past. Send a future time.');
        return finishPost(ctx, d, when);
      }
      return next();
    } catch (err) {
      console.error('[packages]', err);
      ctx.reply('Something went wrong. Check the Railway logs.').catch(() => {});
    }
  });

  // ------------------------------------------------ controller
  bot.action(/^pk:(pa|pr):(\d+)$/, async (ctx) => {
    try {
      if ((await getRole(ctx.from.id)) !== 'controller') return ctx.answerCbQuery('Only the controller can do this.', { show_alert: true });
      await ctx.answerCbQuery();
      const id = Number(ctx.match[2]);
      const approve = ctx.match[1] === 'pa';
      const done = approve ? await approvePayment(id, ctx.from.id, ctx.telegram) : await rejectPayment(id, ctx.from.id, ctx.telegram);
      await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      await ctx.reply(done ? `Payment #${id} ${approve ? 'approved. The package is active.' : 'rejected.'}` : `Payment #${id} was already handled.`);
    } catch (err) { console.error('[packages]', err); ctx.reply('Something went wrong. Check the Railway logs.').catch(() => {}); }
  });

  bot.action(/^pk:cp:(\d+)$/, async (ctx) => {
    try {
      if ((await getRole(ctx.from.id)) !== 'controller') return ctx.answerCbQuery('Only the controller can do this.', { show_alert: true });
      await ctx.answerCbQuery();
      await cancelPost(null, Number(ctx.match[1]), ctx.telegram);
      await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      await ctx.reply(`Post #${ctx.match[1]} was cancelled.`);
    } catch (err) { await ctx.reply(err instanceof HttpError ? err.message : 'Something went wrong.').catch(() => {}); }
  });

  bot.action(/^pk:hp:(\d+)$/, async (ctx) => {
    try {
      if ((await getRole(ctx.from.id)) !== 'controller') return ctx.answerCbQuery('Only the controller can do this.', { show_alert: true });
      await ctx.answerCbQuery();
      await db.from('eb_platforms').update({ is_active: false }).eq('id', Number(ctx.match[1]));
      await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      await ctx.reply(`Platform #${ctx.match[1]} is hidden from the app. Use /showplatform ${ctx.match[1]} to show it again.`);
    } catch (err) { console.error('[packages]', err); }
  });

  bot.command('setpay', guard(CONTROLLER, async (ctx) => {
    const [what] = argsOf(ctx);
    const value = restOf(ctx).replace(/^\S+\s*/, '').trim();
    const usage = 'Usage:\n/setpay telebirr 0911223344\n/setpay cbe 1000123456789\n/setpay holder Full Name\nSend - as the value to clear it.';
    if (!['telebirr', 'cbe', 'holder'].includes(what) || !value) return ctx.reply(usage);
    const clear = value === '-';
    if (what !== 'holder' && !clear && !/^\d{8,20}$/.test(value)) return ctx.reply('The account must be digits only.');
    await setSetting(`pay_${what}`, clear ? '' : clip(value, 60));
    await ctx.reply(clear ? `${what} cleared.` : `${what} saved.`);
  }));

  bot.command('setplan', guard(CONTROLLER, async (ctx) => {
    const [code, field, val] = argsOf(ctx);
    const usage = 'Usage:\n/setplan weekly price 1400\n/setplan monthly posts 30\n/setplan monthly platforms 3\n/setplan weekly off  (or on)';
    const plan = await getPlan(code);
    if (!plan || !field) return ctx.reply(usage);
    let patch;
    if (field === 'on' || field === 'off') patch = { is_active: field === 'on' };
    else if (['price', 'posts', 'platforms'].includes(field) && /^\d+(\.\d+)?$/.test(val || '')) {
      patch = field === 'price' ? { price: Number(val) } : field === 'posts' ? { max_posts: Math.round(Number(val)) } : { max_platforms: Math.round(Number(val)) };
    } else return ctx.reply(usage);
    const { error } = await db.from('eb_pk_plans').update(patch).eq('code', plan.code);
    if (error) throw error;
    plansCache.at = 0;
    await ctx.reply(`${plan.name} updated. New buyers get the new value; packages already paid keep what they were sold.`);
  }));

  const toggle = (name, key, text) => bot.command(name, guard(CONTROLLER, async (ctx) => {
    const [v] = argsOf(ctx);
    if (!['on', 'off'].includes(v)) return ctx.reply(`Usage: /${name} <on|off>`);
    await setSetting(key, v);
    await ctx.reply(`${text[v]}`);
  }));
  toggle('pkgate', 'gate', {
    on: 'On: a normal admin needs an active package to use /addplatform, /broadcast and the same buttons in the dashboard.',
    off: 'Off: normal admins can use /addplatform and /broadcast without a package (with your approval, like before).',
  });
  toggle('pkreview', 'review', {
    on: 'On: partner posts and platforms wait for your approval.',
    off: 'Off: partner posts and platforms go live at once. You get a message for each, with a button to cancel or hide it.',
  });

  bot.command('grant', guard(CONTROLLER, async (ctx) => {
    const [id, code, amount] = argsOf(ctx);
    if (!id || !/^\d+$/.test(id) || !code) return ctx.reply('Usage: /grant <telegram_id> <weekly|monthly> [amount paid]');
    const sub = await grantManual(Number(id), code, amount, ctx.from.id, ctx.telegram);
    await ctx.reply(`Done. ${id} has a ${code} package until ${toEat(sub.ends_at)} (Ethiopia time).`);
  }));

  bot.command('revoke', guard(CONTROLLER, async (ctx) => {
    const [id] = argsOf(ctx);
    if (!id || !/^\d+$/.test(id)) return ctx.reply('Usage: /revoke <telegram_id>');
    const n = await revokeAdmin(Number(id));
    await ctx.reply(n ? `Ended ${plural(n, 'package')} of ${id}. Their waiting posts were cancelled and their platforms will be hidden within a minute.` : `${id} has no active package.`);
  }));

  bot.command('partners', guard(CONTROLLER, async (ctx) => {
    const nowIso = new Date().toISOString();
    const { data, error } = await db.from('eb_pk_subscriptions').select('*').lte('starts_at', nowIso).gt('ends_at', nowIso).order('ends_at');
    if (error) throw error;
    if (!data.length) return ctx.reply('No active packages.');
    const lines = [];
    for (const s of data) lines.push(`${s.admin_id} - ${await planName(s.plan_code)} until ${toEat(s.ends_at)}, posts ${await postsUsed(s.id)}/${isUnl(s.max_posts) ? 'unlimited' : s.max_posts}`);
    await ctx.reply(lines.join('\n').slice(0, 4000));
  }));

  bot.catch((err, ctx) => {
    console.error(`[packages] error in update ${ctx && ctx.update ? ctx.update.update_id : '?'}`, err);
  });
}

// ------------------------------------------------------------------ one Telegraf instance per token
const instances = new Map();
function botFor(token) {
  let b = instances.get(token);
  if (!b) { b = new Telegraf(token); register(b); instances.set(token, b); }
  return b;
}

// ------------------------------------------------------------------ in front of bonuses.handleUpdate
const MY_COMMANDS = new Set(['packages', 'mypackage', 'pkhelp', 'schedulepost', 'addbet', 'mybets', 'removebet',
  'setpay', 'setplan', 'pkgate', 'pkreview', 'grant', 'revoke', 'partners']);
const GATED_COMMANDS = new Set(['addplatform', 'broadcast']); // the old free ways to post and add a platform

// returns 'mine' | 'blocked' | null (null = not ours, pass it on)
async function decide(update) {
  const cb = update.callback_query;
  if (cb) return /^pk:/.test(cb.data || '') ? 'mine' : null;
  const msg = update.message;
  if (!msg || !msg.from || !msg.chat || msg.chat.type !== 'private') return null;
  const text = msg.text || '';
  const m = /^\/([a-z0-9_]+)(?:@\w+)?(?:\s|$)/i.exec(text);
  if (m) {
    const c = m[1].toLowerCase();
    if (MY_COMMANDS.has(c)) return 'mine';
    if (c === 'cancel') return (await getDraft(msg.from.id)) ? 'mine' : null;
    if (GATED_COMMANDS.has(c)) {
      if ((await getSettings()).gate !== 'on') return null;
      if ((await getRole(msg.from.id)) !== 'normal') return null;
      return (await subAt(msg.from.id, new Date())) ? null : 'blocked';
    }
    return null;
  }
  if (text || msg.photo) return (await getDraft(msg.from.id)) ? 'mine' : null;
  return null;
}

function wrap(api) {
  return {
    ...api,
    async handleUpdate(row, update) {
      let verdict = null;
      try { verdict = await decide(update || {}); }
      catch (err) { console.error('[packages] could not decide, passing on:', err.message || err); }
      if (verdict === 'mine') return botFor(row.token).handleUpdate(update);
      if (verdict === 'blocked') {
        return botFor(row.token).telegram.sendMessage(update.message.chat.id,
          'Posting and adding platforms needs an active package. Send /packages to see the weekly and monthly packages.').catch(() => {});
      }
      return api.handleUpdate(row, update);
    },
  };
}

// ------------------------------------------------------------------ mini app API (frontend/bonuses-partner.html)
function mountApi(app) {
  function route(method, path, roles, handler) {
    app[method](`/api/bonuses/partner${path}`, async (req, res) => {
      try {
        res.set('Cache-Control', 'no-store');
        const row = await activeBotRow();
        if (!row) throw new HttpError(503, 'The Ethio Bonuses bot is not running.');
        const user = checkInitData((req.get('Authorization') || '').replace(/^tma\s+/i, ''), row.token);
        if (!user) throw new HttpError(401, 'Open this page from the bot inside Telegram.');
        const role = await getRole(user.id);
        if (!role) throw new HttpError(403, 'You are not an admin of this bot. Ask the controller to add you.');
        if (!roles.includes(role)) throw new HttpError(403, role === 'controller' ? 'This is for partners.' : 'Only the controller can do this.');
        await handler(req, res, { user, role, row, telegram: botFor(row.token).telegram });
      } catch (err) {
        if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
        console.error('[packages] api error:', err.message || err);
        res.status(500).json({ error: 'Something went wrong. Please try again.' });
      }
    });
  }
  const numId = (req, name = 'id') => {
    const n = Number(req.params[name]);
    if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, 'Bad id.');
    return n;
  };

  // ---- who am I, what can I buy, what do I hold
  route('get', '/me', ['normal', 'controller'], async (_req, res, { user, role }) => {
    const base = { id: user.id, name: user.first_name || user.username || 'Admin', role };
    if (role === 'controller') return res.json(base);
    const S = await getSettings();
    const st = await statusOf(user.id);
    const plans = (await getPlans()).filter((p) => p.is_active);
    const nameOf = (code) => (plans.find((p) => p.code === code) || { name: code }).name;
    const { count } = await db.from('eb_pk_payments').select('id', { count: 'exact', head: true }).eq('admin_id', user.id).eq('status', 'pending');
    res.json({
      ...base,
      gate: S.gate === 'on',
      review: S.review === 'on',
      plans: plans.map((p) => ({ code: p.code, name: p.name, days: p.days, price: p.price, max_posts: p.max_posts, max_platforms: p.max_platforms })),
      methods: await payMethods(S),
      current: st.current ? { ...st.current, plan_name: nameOf(st.current.plan_code) } : null,
      queued: st.queued.map((q) => ({ ...q, plan_name: nameOf(q.plan_code) })),
      posts_used: st.posts_used,
      platforms_used: st.platforms_used,
      pending_payments: count || 0,
    });
  });

  route('post', '/pay', NORMAL, async (req, res, { user, telegram }) => {
    const b = req.body || {};
    const r = await submitPayment({ adminId: user.id, planCode: String(b.plan || ''), method: String(b.method || ''), input: b.reference, telegram });
    if (r.state === 'failed') throw new HttpError(422, r.message);
    res.json({ state: r.state, ends_at: r.sub ? r.sub.ends_at : null });
  });

  // ---- posts
  route('get', '/posts', NORMAL, async (_req, res, { user }) => { res.json(await listPosts(user.id)); });
  route('post', '/posts', NORMAL, async (req, res, { user, telegram }) => {
    const b = req.body || {};
    let when = null;
    if (b.when) {
      when = parseEat(b.when);
      if (!when) throw new HttpError(400, 'The time is not valid.');
    }
    const p = await createPost(user.id, { text: b.text, when }, telegram);
    res.status(201).json({ id: p.id, review: p.review, scheduled_at: p.scheduled_at, left: p.left });
  });
  route('delete', '/posts/:id', NORMAL, async (req, res, { user }) => {
    await cancelPost(user.id, numId(req), null);
    res.json({ ok: true });
  });

  // ---- platforms
  route('get', '/platforms', NORMAL, async (_req, res, { user }) => { res.json(await listPlatforms(user.id)); });
  route('post', '/platforms', NORMAL, async (req, res, { user, telegram }) => {
    const p = await createPlatform(user.id, req.body || {}, telegram);
    res.status(201).json({ id: p.id, review: p.review });
  });
  route('delete', '/platforms/:id', NORMAL, async (req, res, { user }) => {
    await removePlatform(user.id, numId(req));
    res.json({ ok: true });
  });

  // ---- controller
  route('get', '/manage/overview', CONTROLLER, async (_req, res) => {
    const nowIso = new Date().toISOString();
    const plans = await getPlans();
    const nameOf = (code) => (plans.find((p) => p.code === code) || { name: code }).name;

    const { data: pend } = await db.from('eb_pk_payments').select('*').eq('status', 'pending').order('id');
    const { data: approved } = await db.from('eb_pk_payments').select('amount,decided_at').eq('status', 'approved').limit(5000);
    const monthAgo = Date.now() - 30 * DAY_MS;
    const revenueTotal = (approved || []).reduce((n, r) => n + Number(r.amount || 0), 0);
    const revenue30 = (approved || []).filter((r) => r.decided_at && new Date(r.decided_at).getTime() >= monthAgo).reduce((n, r) => n + Number(r.amount || 0), 0);

    const { data: subs } = await db.from('eb_pk_subscriptions').select('*').lte('starts_at', nowIso).gt('ends_at', nowIso).order('ends_at');
    const partners = [];
    for (const s of subs || []) {
      partners.push({
        admin_id: s.admin_id, plan_name: nameOf(s.plan_code), ends_at: s.ends_at,
        posts_used: await postsUsed(s.id), max_posts: s.max_posts,
        platforms_used: await platformsUsed(s.admin_id), max_platforms: s.max_platforms,
      });
    }
    const S = await getSettings();
    res.json({
      stats: { revenue_total: revenueTotal, revenue_30d: revenue30, active_partners: partners.length, pending: (pend || []).length },
      pending: (pend || []).map((p) => ({ id: p.id, admin_id: p.admin_id, plan_name: nameOf(p.plan_code), amount: Number(p.amount), method: p.method, reference: p.reference, note: p.verify_note, created_at: p.created_at })),
      partners,
      settings: { pay_telebirr: S.pay_telebirr, pay_cbe: S.pay_cbe, pay_holder: S.pay_holder, gate: S.gate === 'on', review: S.review === 'on' },
      plans: plans.map((p) => ({ code: p.code, name: p.name, days: p.days, price: p.price, max_posts: p.max_posts, max_platforms: p.max_platforms, is_active: p.is_active })),
    });
  });

  route('post', '/manage/payments/:id/decision', CONTROLLER, async (req, res, { user, telegram }) => {
    const id = numId(req);
    const approve = !!(req.body || {}).approve;
    const done = approve ? await approvePayment(id, user.id, telegram) : await rejectPayment(id, user.id, telegram);
    if (!done) throw new HttpError(409, 'This payment was already handled.');
    res.json({ ok: true });
  });

  route('patch', '/manage/settings', CONTROLLER, async (req, res) => {
    const b = req.body || {};
    for (const k of ['pay_telebirr', 'pay_cbe']) {
      if (k in b) {
        const v = String(b[k] || '').trim();
        if (v && !/^\d{8,20}$/.test(v)) throw new HttpError(400, 'Account numbers must be digits only.');
        await setSetting(k, v);
      }
    }
    if ('pay_holder' in b) await setSetting('pay_holder', clip(b.pay_holder, 60));
    if ('gate' in b) await setSetting('gate', b.gate ? 'on' : 'off');
    if ('review' in b) await setSetting('review', b.review ? 'on' : 'off');
    res.json({ ok: true });
  });

  route('patch', '/manage/plans/:code', CONTROLLER, async (req, res) => {
    const plan = await getPlan(String(req.params.code));
    if (!plan) throw new HttpError(404, 'Package not found.');
    const b = req.body || {};
    const patch = {};
    const whole = (k, col, max) => {
      if (!(k in b)) return;
      const n = Number(b[k]);
      if (!Number.isFinite(n) || n < 0 || n > max) throw new HttpError(400, `Check the value of ${k}.`);
      patch[col] = col === 'price' ? n : Math.round(n);
    };
    whole('price', 'price', 1e7); whole('max_posts', 'max_posts', UNLIMITED); whole('max_platforms', 'max_platforms', UNLIMITED);
    if ('is_active' in b) patch.is_active = !!b.is_active;
    if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to change.');
    const { error } = await db.from('eb_pk_plans').update(patch).eq('code', plan.code);
    if (error) throw error;
    plansCache.at = 0;
    res.json({ ok: true });
  });

  route('post', '/manage/grant', CONTROLLER, async (req, res, { user, telegram }) => {
    const b = req.body || {};
    const id = Number(b.telegram_id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Enter the numeric Telegram ID.');
    const sub = await grantManual(id, String(b.plan || ''), b.amount, user.id, telegram);
    res.json({ ok: true, ends_at: sub.ends_at });
  });

  route('post', '/manage/revoke', CONTROLLER, async (req, res) => {
    const id = Number((req.body || {}).telegram_id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Enter the numeric Telegram ID.');
    res.json({ ok: true, ended: await revokeAdmin(id) });
  });
}

// The two buttons of the old dashboard (and the two commands, see decide()) are closed to a normal admin without a package.
function mountGate(app) {
  const gate = async (req, res, next) => {
    try {
      if ((await getSettings()).gate !== 'on') return next();
      const row = await activeBotRow();
      if (!row) return next();
      const user = checkInitData((req.get('Authorization') || '').replace(/^tma\s+/i, ''), row.token);
      if (!user) return next(); // the original route answers 401
      if ((await getRole(user.id)) !== 'normal') return next();
      if (await subAt(user.id, new Date())) return next();
      res.status(402).json({ error: 'You need an active package to do this. Send /packages to the bot to buy a weekly or monthly package.' });
    } catch (err) {
      console.error('[packages] gate error, letting the request through:', err.message || err);
      next();
    }
  };
  app.post('/api/bonuses/admin/platforms', gate);
  app.post('/api/bonuses/admin/broadcasts', gate);
}

// ------------------------------------------------------------------ plug into server.js
// Call this BEFORE require('./bonuses') so the gate runs first, then wrap the result:
//   const packages = require('./bonus-packages')(app, db, { frontendUrl: MINIAPP_BASE });
//   bonuses = require('./bonuses')(app, db, { frontendUrl: MINIAPP_BASE });
//   bonuses = packages.wrap(bonuses);
module.exports = function attachPackages(app, client, { frontendUrl } = {}) {
  db = client;
  frontendBase = frontendUrl || '';
  mountGate(app);
  mountApi(app);
  setInterval(tick, 60000);
  setTimeout(tick, 15000);
  return {
    wrap,
    // used by premium.js (the Premium mini app page) so there is one set of rules for packages and payments
    internals: {
      UNLIMITED, isUnl, HttpError, getSettings, setSetting, getPlans, getPlan, plansCacheReset: () => { plansCache.at = 0; },
      payMethods, getRole, controllerIds, activeBotRow, botFor, statusOf, subAt, postsUsed, platformsUsed,
      submitPayment, approvePayment, rejectPayment, grantManual, revokeAdmin, createPost, cancelPost, listPosts,
      createPlatform, listPlatforms, removePlatform, notifyControllers, ensurePartner, toEat, parseEat, fmt, DAY_MS,
    },
  };
};
