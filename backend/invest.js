// Niko Invest inside the game system (bot_type = 'invest').
//
// Every Niko Invest bot is its own platform: own products, players, deposits and settings
// (all rows carry the bot_id). Players sign in with Telegram, so there is no password.
// The bot's admin Telegram ID (Bot Manager) opens the Admin page inside the app.
// Needs invest.sql in Supabase.
//
// Routes: /api/mini/:botId/invest/...

const FEE_RATE = 0.10;          // withdrawal fee
const MIN_DEPOSIT = 1000;
const MIN_WITHDRAW = 500;
const DAILY_EVERY_MS = 30 * 60 * 1000;

const r2 = (n) => Math.round(Number(n) * 100) / 100;
const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || ''));
const isTgId = (s) => /^\d{1,15}$/.test(String(s || ''));

function displayName(tg) {
  return [tg.first_name, tg.last_name].filter(Boolean).join(' ').trim() || tg.username || 'Player';
}

function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

// Creates the player the first time they open the app (or press /start). Returns the row.
async function ensureUser(db, bot, tg, refCode) {
  const sel = 'bot_id,telegram_id,name,username,phone_number,balance,total_deposited,total_withdrawn,has_recharged,referral_code,referred_by,referral_earnings,banned,created_at';
  const { data: have } = await db.from('inv_users').select(sel).eq('bot_id', bot.id).eq('telegram_id', tg.id).maybeSingle();
  if (have) {
    const name = displayName(tg);
    if ((tg.username || null) !== have.username || (name && name !== have.name)) {
      await db.from('inv_users').update({ name, username: tg.username || null }).eq('bot_id', bot.id).eq('telegram_id', tg.id);
      have.name = name; have.username = tg.username || null;
    }
    return have;
  }
  let referredBy = null;
  if (refCode) {
    const { data: ref } = await db.from('inv_users').select('telegram_id').eq('bot_id', bot.id)
      .eq('referral_code', String(refCode).toUpperCase().slice(0, 20)).maybeSingle();
    if (ref && String(ref.telegram_id) !== String(tg.id)) referredBy = ref.telegram_id;
  }
  for (let i = 0; i < 6; i++) {
    const { data, error } = await db.from('inv_users').insert({
      bot_id: bot.id, telegram_id: tg.id, name: displayName(tg), username: tg.username || null,
      referral_code: newCode(), referred_by: referredBy,
    }).select(sel).single();
    if (!error) return data;
    if (error.code === '23505') {   // same player opened twice at once, or a code clash
      const { data: again } = await db.from('inv_users').select(sel).eq('bot_id', bot.id).eq('telegram_id', tg.id).maybeSingle();
      if (again) return again;
      continue;
    }
    throw error;
  }
  throw new Error('Could not create the player');
}

module.exports = function attachInvest(app, db, { miniAuth, registry, MINIAPP_BASE }) {
  const base = '/api/mini/:botId/invest';

  /* ------------------------------ helpers ------------------------------ */
  const hits = new Map();
  function limited(key, max, ms) {
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < ms);
    arr.push(now); hits.set(key, arr);
    return arr.length > max;
  }
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 120000)) hits.delete(k); }, 5 * 60 * 1000).unref();

  function tell(botId, tgId, text) {
    const e = registry.get(Number(botId));
    if (e && e.bot) e.bot.sendMessage(tgId, text).catch(() => {});
  }

  // Signed-in player of an invest bot, or null (response already sent).
  async function player(req, res, { create = true } = {}) {
    const a = miniAuth(req, res); if (!a) return null;
    const bot = a.entry.row;
    if (bot.bot_type !== 'invest') { res.status(404).json({ error: 'Not found' }); return null; }
    const isAdmin = !!bot.store_admin_telegram_id && String(bot.store_admin_telegram_id) === String(a.user.id);
    let user = null;
    if (create) {
      user = await ensureUser(db, bot, a.user, null);
      if (user.banned) { res.status(403).json({ error: 'Your account is blocked.' }); return null; }
    }
    return { bot, tg: a.user, user, isAdmin };
  }
  async function admin(req, res) {
    const p = await player(req, res, { create: false });
    if (!p) return null;
    if (!p.isAdmin) { res.status(403).json({ error: 'Admin only.' }); return null; }
    return p;
  }
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      console.error('invest error:', req.path, e && e.message);
      if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. If this keeps happening, run invest.sql in Supabase.' });
    }
  };

  // Settings of one platform. Empty values mean "not set yet".
  const SETTING_KEYS = ['brand_name', 'telebirr_number', 'telebirr_name', 'cbebirr_number', 'cbebirr_name', 'cbe_number', 'cbe_name', 'support'];
  async function settingsOf(bot) {
    const { data } = await db.from('inv_settings').select('key,value').eq('bot_id', bot.id);
    const s = {}; for (const k of SETTING_KEYS) s[k] = '';
    for (const r of data || []) if (r.key in s) s[r.key] = r.value;
    if (!s.brand_name.trim()) s.brand_name = bot.name || 'Niko Invest';
    return s;
  }

  /* ------------------------------ player routes ------------------------------ */

  app.get(`${base}/me`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    const ref = String(req.query.ref || '').trim();
    if (ref && !p.user.referred_by && !p.user.has_recharged) {   // opened from an invite link
      const { data: r } = await db.from('inv_users').select('telegram_id').eq('bot_id', p.bot.id).eq('referral_code', ref.toUpperCase().slice(0, 20)).maybeSingle();
      if (r && String(r.telegram_id) !== String(p.tg.id)) {
        await db.from('inv_users').update({ referred_by: r.telegram_id }).eq('bot_id', p.bot.id).eq('telegram_id', p.tg.id).is('referred_by', null);
      }
    }
    const u = p.user;
    res.set('Cache-Control', 'no-store');
    res.json({
      user: {
        id: u.telegram_id, name: u.name, phone: u.username ? '@' + u.username : String(u.telegram_id), phone_number: u.phone_number || null,
        role: p.isAdmin ? 'admin' : 'user', balance: Number(u.balance), total_deposited: Number(u.total_deposited),
        total_withdrawn: Number(u.total_withdrawn), has_recharged: u.has_recharged, referral_code: u.referral_code,
        banned: u.banned, created_at: u.created_at,
      },
      settings: await settingsOf(p.bot),
      bot_username: p.bot.bot_username || null,
      limits: { min_deposit: MIN_DEPOSIT, min_withdraw: MIN_WITHDRAW, fee_rate: FEE_RATE },
    });
  }));

  app.put(`${base}/auth/profile`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    const name = String((req.body || {}).name || '').trim().slice(0, 40);
    if (name.length < 2) return res.status(400).json({ error: 'The name must be at least 2 characters.' });
    const update = { name };
    if ((req.body || {}).phone !== undefined) {
      const phone = String(req.body.phone || '').trim();
      if (phone && !/^\+?\d{7,15}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid phone number (digits only, 7 to 15 of them).' });
      if (phone) {
        const { data: taken } = await db.from('inv_users').select('telegram_id').eq('bot_id', p.bot.id).eq('phone_number', phone).neq('telegram_id', p.tg.id).maybeSingle();
        if (taken) return res.status(409).json({ error: 'This phone number is already used by another account.' });
      }
      update.phone_number = phone || null;
    }
    await db.from('inv_users').update(update).eq('bot_id', p.bot.id).eq('telegram_id', p.tg.id);
    res.json({ message: 'Profile updated' });
  }));

  app.get(`${base}/products`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    const { data, error } = await db.from('inv_products').select('id,bot_id,name,price,daily_return_pct,duration_days,payout_period,image_url,description,active').eq('bot_id', p.bot.id).eq('active', true).order('price', { ascending: true });
    if (error) throw error;
    res.json({ products: data });
  }));

  app.get(`${base}/orders/mine`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    const { data, error } = await db.from('inv_orders').select('*').eq('bot_id', p.bot.id).eq('telegram_id', p.tg.id).order('created_at', { ascending: false }).limit(200);
    if (error) throw error;
    res.json({ orders: data });
  }));

  app.post(`${base}/orders`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    if (limited(`buy:${p.bot.id}:${p.tg.id}`, 15, 60000)) return res.status(429).json({ error: 'Too many requests. Please wait a minute.' });
    const pid = (req.body || {}).product_id;
    if (!isUuid(pid)) return res.status(400).json({ error: 'Choose a product.' });
    const { data, error } = await db.rpc('inv_buy', { p_bot: p.bot.id, p_tg: p.tg.id, p_product: pid });
    if (error) {
      if (/INSUFFICIENT/.test(error.message)) return res.status(400).json({ error: 'Insufficient balance. Deposit first.' });
      if (/NO_PRODUCT/.test(error.message)) return res.status(404).json({ error: 'This product is not available.' });
      throw error;
    }
    res.status(201).json({ order: data, message: 'Product purchased' });
  }));

  app.get(`${base}/transactions/mine`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    const { data, error } = await db.from('inv_transactions').select('*').eq('bot_id', p.bot.id).eq('telegram_id', p.tg.id).order('created_at', { ascending: false }).limit(100);
    if (error) throw error;
    res.json({ transactions: data });
  }));

  app.post(`${base}/recharge`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    if (limited(`rc:${p.bot.id}:${p.tg.id}`, 5, 10 * 60000)) return res.status(429).json({ error: 'Too many requests. Please wait a few minutes.' });
    const b = req.body || {};
    const message = String(b.message || '').trim().slice(0, 500);
    const amount = r2(b.amount);
    if (!message) return res.status(400).json({ error: 'Paste the payment confirmation message.' });
    if (!(amount >= MIN_DEPOSIT)) return res.status(400).json({ error: `Minimum deposit is ${MIN_DEPOSIT.toLocaleString('en-US')} ETB.` });
    if (amount > 10000000) return res.status(400).json({ error: 'Amount is too large.' });
    const hash = Buffer.from(message.toLowerCase().replace(/\s+/g, ' ')).toString('base64');
    const { error: dup } = await db.from('inv_used_messages').insert({ bot_id: p.bot.id, message_hash: hash, used_by: p.tg.id });
    if (dup) {
      if (dup.code === '23505') return res.status(400).json({ error: 'This payment message has already been used.' });
      throw dup;
    }
    const { error } = await db.from('inv_recharge').insert({
      bot_id: p.bot.id, telegram_id: p.tg.id, amount, message,
      depositor_number: String(b.depositor_number || '').trim().slice(0, 30) || null,
      bank_type: String(b.bank_type || '').trim().slice(0, 20) || null,
    });
    if (error) throw error;
    if (p.bot.store_admin_telegram_id) tell(p.bot.id, p.bot.store_admin_telegram_id, `New deposit request: ${amount} ETB from ${p.user.name || p.tg.id}. Open the Admin page to approve it.`);
    res.status(201).json({ message: 'Deposit request submitted' });
  }));

  app.post(`${base}/withdraw`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    if (limited(`wd:${p.bot.id}:${p.tg.id}`, 5, 10 * 60000)) return res.status(429).json({ error: 'Too many requests. Please wait a few minutes.' });
    const b = req.body || {};
    const phone = String(b.phone || '').trim();
    const amount = r2(b.amount);
    if (!/^\d{9,15}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid phone or account number.' });
    if (!(amount >= MIN_WITHDRAW)) return res.status(400).json({ error: `Minimum withdrawal is ${MIN_WITHDRAW} ETB.` });
    if (!p.user.has_recharged) return res.status(400).json({ error: 'You must deposit before withdrawing.' });
    const fee = r2(amount * FEE_RATE);
    const { data, error } = await db.rpc('inv_withdraw_request', {
      p_bot: p.bot.id, p_tg: p.tg.id, p_phone: phone, p_name: String(b.account_name || '').trim().slice(0, 60) || null,
      p_bank: String(b.bank_type || '').trim().slice(0, 20) || null, p_amount: amount, p_fee: fee,
    });
    if (error) {
      if (/INSUFFICIENT/.test(error.message)) return res.status(400).json({ error: 'Insufficient balance (amount plus 10% fee).' });
      throw error;
    }
    if (p.bot.store_admin_telegram_id) tell(p.bot.id, p.bot.store_admin_telegram_id, `New withdrawal request: ${amount} ETB from ${p.user.name || p.tg.id}. Open the Admin page to process it.`);
    res.status(201).json({ message: 'Withdrawal requested', request: data });
  }));

  app.get(`${base}/notifications/mine`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    const { data, error } = await db.from('inv_notifications').select('*').eq('bot_id', p.bot.id).eq('telegram_id', p.tg.id).order('created_at', { ascending: false }).limit(50);
    if (error) throw error;
    res.json({ notifications: data });
  }));
  app.put(`${base}/notifications/read-all`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    await db.from('inv_notifications').update({ is_read: true }).eq('bot_id', p.bot.id).eq('telegram_id', p.tg.id).eq('is_read', false);
    res.json({ ok: true });
  }));

  app.post(`${base}/giveaway/claim`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    if (limited(`gv:${p.bot.id}:${p.tg.id}`, 10, 10 * 60000)) return res.status(429).json({ error: 'Too many tries. Please wait a few minutes.' });
    const code = String((req.body || {}).code || '').trim().toUpperCase().slice(0, 20);
    if (!/^[A-Z0-9]{4,20}$/.test(code)) return res.status(400).json({ error: 'Invalid code.' });
    const { data, error } = await db.rpc('inv_claim_giveaway', { p_bot: p.bot.id, p_tg: p.tg.id, p_code: code });
    if (error) {
      if (/ALREADY/.test(error.message)) return res.status(400).json({ error: 'You have already used this code.' });
      if (/INVALID/.test(error.message)) return res.status(400).json({ error: 'This code is invalid or has been used up.' });
      throw error;
    }
    res.json({ amount: Number(data), message: `${Number(data)} ETB added to your balance` });
  }));

  app.get(`${base}/referral/stats`, wrap(async (req, res) => {
    const p = await player(req, res); if (!p) return;
    const { data: referred } = await db.from('inv_users').select('name,created_at,has_recharged').eq('bot_id', p.bot.id).eq('referred_by', p.tg.id).order('created_at', { ascending: false }).limit(200);
    const list = referred || [];
    const link = p.bot.bot_username ? `https://t.me/${p.bot.bot_username}?start=${p.user.referral_code}` : '';
    res.json({
      referral_code: p.user.referral_code, referral_earnings: Number(p.user.referral_earnings || 0),
      total_referrals: list.length, total_deposited: list.filter((u) => u.has_recharged).length,
      referred_users: list, link,
    });
  }));

  /* ------------------------------ admin routes ------------------------------ */

  app.get(`${base}/admin/stats`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const id = a.bot.id;
    const cnt = async (q) => { const { count } = await q; return count || 0; };
    const [{ data: users }, pr, pw, orders, active] = await Promise.all([
      db.from('inv_users').select('total_deposited,total_withdrawn,created_at').eq('bot_id', id).limit(100000),
      cnt(db.from('inv_recharge').select('id', { count: 'exact', head: true }).eq('bot_id', id).eq('status', 'pending')),
      cnt(db.from('inv_withdraw').select('id', { count: 'exact', head: true }).eq('bot_id', id).eq('status', 'pending')),
      cnt(db.from('inv_orders').select('id', { count: 'exact', head: true }).eq('bot_id', id)),
      cnt(db.from('inv_orders').select('id', { count: 'exact', head: true }).eq('bot_id', id).eq('status', 'active')),
    ]);
    const list = users || [];
    const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
    res.json({
      total: list.length, active: active, newThisMonth: list.filter((u) => new Date(u.created_at) >= monthStart).length,
      total_deposited: list.reduce((s, u) => s + Number(u.total_deposited || 0), 0),
      total_withdrawn: list.reduce((s, u) => s + Number(u.total_withdrawn || 0), 0),
      pending_recharge: pr, pending_withdraw: pw, total_orders: orders,
    });
  }));

  app.get(`${base}/admin/users`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const { data, error } = await db.from('inv_users').select('*').eq('bot_id', a.bot.id).order('created_at', { ascending: false }).limit(500);
    if (error) throw error;
    res.json({
      users: (data || []).map((u) => ({
        id: String(u.telegram_id), name: u.name, phone: u.username ? '@' + u.username : String(u.telegram_id), phone_number: u.phone_number || null,
        role: String(u.telegram_id) === String(a.bot.store_admin_telegram_id) ? 'admin' : 'user',
        balance: Number(u.balance), total_deposited: Number(u.total_deposited), total_withdrawn: Number(u.total_withdrawn),
        banned: u.banned, created_at: u.created_at,
      })),
    });
  }));

  app.put(`${base}/admin/users/:id`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    if (!isTgId(req.params.id)) return res.status(400).json({ error: 'Invalid user.' });
    const balance = r2((req.body || {}).balance);
    if (!isFinite(balance) || balance < 0 || balance > 1e9) return res.status(400).json({ error: 'Enter a balance of 0 or more.' });
    const { data: u } = await db.from('inv_users').select('balance').eq('bot_id', a.bot.id).eq('telegram_id', req.params.id).maybeSingle();
    if (!u) return res.status(404).json({ error: 'User not found.' });
    await db.from('inv_users').update({ balance }).eq('bot_id', a.bot.id).eq('telegram_id', req.params.id);
    const diff = r2(balance - Number(u.balance));
    if (diff !== 0) await db.from('inv_transactions').insert({ bot_id: a.bot.id, telegram_id: req.params.id, type: 'adjust', amount: diff, description: 'Balance adjusted by admin' });
    res.json({ message: 'Balance updated' });
  }));

  app.put(`${base}/admin/users/:id/ban`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    if (!isTgId(req.params.id)) return res.status(400).json({ error: 'Invalid user.' });
    if (String(req.params.id) === String(a.tg.id)) return res.status(400).json({ error: 'You cannot ban yourself.' });
    await db.from('inv_users').update({ banned: (req.body || {}).banned === true }).eq('bot_id', a.bot.id).eq('telegram_id', req.params.id);
    res.json({ message: 'Done' });
  }));

  app.post(`${base}/admin/users/:id/give-product`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    if (!isTgId(req.params.id)) return res.status(400).json({ error: 'Invalid user.' });
    const b = req.body || {};
    if (!isUuid(b.product_id)) return res.status(400).json({ error: 'Choose a product.' });
    const qty = Math.min(10, Math.max(1, parseInt(b.quantity, 10) || 1));
    const { data: prod } = await db.from('inv_products').select('id,name').eq('id', b.product_id).eq('bot_id', a.bot.id).maybeSingle();
    if (!prod) return res.status(404).json({ error: 'Product not found.' });
    const { data: u } = await db.from('inv_users').select('name,username').eq('bot_id', a.bot.id).eq('telegram_id', req.params.id).maybeSingle();
    if (!u) return res.status(404).json({ error: 'User not found.' });
    let given = 0;
    for (let i = 0; i < qty; i++) {
      const { error } = await db.rpc('inv_give', { p_bot: a.bot.id, p_tg: req.params.id, p_product: prod.id });
      if (error) { console.error('inv_give failed:', error.message); break; }
      given++;
    }
    if (!given) return res.status(500).json({ error: 'Failed to give the product. Run invest.sql in Supabase first.' });
    tell(a.bot.id, req.params.id, `The admin gave you the product "${prod.name}"${given > 1 ? ` (x${given})` : ''}. It starts earning tomorrow.`);
    res.status(201).json({ message: `Gave ${given} x ${prod.name} to ${u.name || u.username || req.params.id}`, given });
  }));

  app.get(`${base}/admin/users/:id/orders`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    if (!isTgId(req.params.id)) return res.status(400).json({ error: 'Invalid user.' });
    const { data } = await db.from('inv_orders').select('*').eq('bot_id', a.bot.id).eq('telegram_id', req.params.id).order('created_at', { ascending: false }).limit(100);
    res.json({ orders: data || [] });
  }));

  // products
  app.get(`${base}/admin/products`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const { data, error } = await db.from('inv_products').select('*').eq('bot_id', a.bot.id).order('price', { ascending: true });
    if (error) throw error;
    res.json({ products: data });
  }));
  function productFields(b, partial) {
    const out = {};
    if (!partial || b.name !== undefined) { out.name = String(b.name || '').trim().slice(0, 80); if (!out.name) return { error: 'Enter the product name.' }; }
    if (!partial || b.price !== undefined) { out.price = r2(b.price); if (!(out.price >= MIN_DEPOSIT)) return { error: `The price must be at least ${MIN_DEPOSIT} ETB.` }; }
    if (!partial || b.daily_return_pct !== undefined) { out.daily_return_pct = Number(b.daily_return_pct); if (!(out.daily_return_pct > 0 && out.daily_return_pct <= 100)) return { error: 'Daily return must be between 0 and 100 percent.' }; }
    if (!partial || b.duration_days !== undefined) { out.duration_days = parseInt(b.duration_days, 10); if (!(out.duration_days >= 1 && out.duration_days <= 3650)) return { error: 'Days must be between 1 and 3650.' }; }
    if (b.image_url !== undefined) { const u = String(b.image_url || '').trim(); if (u && !/^https?:\/\/\S+$/i.test(u)) return { error: 'The image address must start with https://' }; out.image_url = u || null; }
    if (b.description !== undefined) out.description = String(b.description || '').trim().slice(0, 500) || null;
    if (b.active !== undefined) out.active = b.active === true;
    if (!partial || b.payout_period !== undefined) {
      out.payout_period = String(b.payout_period || 'daily');
      if (!['daily', 'monthly', 'yearly'].includes(out.payout_period)) return { error: 'Choose how often this product pays: daily, monthly or yearly.' };
    }
    return { out };
  }
  app.post(`${base}/admin/products`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const f = productFields(req.body || {}, false); if (f.error) return res.status(400).json({ error: f.error });
    const { data, error } = await db.from('inv_products').insert({ ...f.out, bot_id: a.bot.id }).select().single();
    if (error) throw error;
    res.status(201).json({ product: data });
  }));
  app.put(`${base}/admin/products/:id`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid product.' });
    const f = productFields(req.body || {}, true); if (f.error) return res.status(400).json({ error: f.error });
    const { data, error } = await db.from('inv_products').update(f.out).eq('id', req.params.id).eq('bot_id', a.bot.id).select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Product not found.' });
    res.json({ product: data });
  }));

  // deposits
  async function withUsers(botId, rows) {
    const ids = [...new Set((rows || []).map((r) => r.telegram_id))];
    const names = {};
    if (ids.length) {
      const { data } = await db.from('inv_users').select('telegram_id,name,username').eq('bot_id', botId).in('telegram_id', ids.slice(0, 500));
      for (const u of data || []) names[u.telegram_id] = u;
    }
    return (rows || []).map((r) => {
      const u = names[r.telegram_id] || {};
      return { ...r, user_name: u.name || '', user_email: u.username ? '@' + u.username : String(r.telegram_id) };
    });
  }
  app.get(`${base}/admin/recharge`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const { data, error } = await db.from('inv_recharge').select('*').eq('bot_id', a.bot.id).order('created_at', { ascending: false }).limit(200);
    if (error) throw error;
    res.json({ requests: await withUsers(a.bot.id, data) });
  }));
  app.post(`${base}/admin/recharge/:id/:action(approve|reject)`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid request.' });
    const { data: r } = await db.from('inv_recharge').select('bot_id').eq('id', req.params.id).maybeSingle();
    if (!r || String(r.bot_id) !== String(a.bot.id)) return res.status(404).json({ error: 'Request not found.' });
    const ok = req.params.action === 'approve';
    const { data, error } = await db.rpc(ok ? 'inv_recharge_approve' : 'inv_recharge_reject', { p_id: req.params.id });
    if (error) {
      if (/NOT_PENDING/.test(error.message)) return res.status(409).json({ error: 'This request was already handled.' });
      throw error;
    }
    tell(a.bot.id, data.telegram_id, ok ? `Your deposit of ${data.amount} ETB was approved and added to your balance.` : `Your deposit of ${data.amount} ETB was rejected. Please contact support.`);
    if (ok && data.referrer) tell(a.bot.id, data.referrer, `You earned ${data.bonus} ETB referral bonus from a friend's first deposit.`);
    res.json({ message: ok ? 'Deposit approved' : 'Deposit rejected' });
  }));

  // withdrawals
  app.get(`${base}/admin/withdraw`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const { data, error } = await db.from('inv_withdraw').select('*').eq('bot_id', a.bot.id).order('created_at', { ascending: false }).limit(200);
    if (error) throw error;
    res.json({ requests: await withUsers(a.bot.id, data) });
  }));
  app.post(`${base}/admin/withdraw/:id/:action(approve|reject)`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid request.' });
    const { data: w } = await db.from('inv_withdraw').select('bot_id').eq('id', req.params.id).maybeSingle();
    if (!w || String(w.bot_id) !== String(a.bot.id)) return res.status(404).json({ error: 'Request not found.' });
    const ok = req.params.action === 'approve';
    const { data, error } = await db.rpc(ok ? 'inv_withdraw_approve' : 'inv_withdraw_reject', { p_id: req.params.id });
    if (error) {
      if (/NOT_PENDING/.test(error.message)) return res.status(409).json({ error: 'This request was already handled.' });
      throw error;
    }
    tell(a.bot.id, data.telegram_id, ok ? `Your withdrawal of ${data.amount} ETB was sent to ${data.phone}.` : `Your withdrawal was rejected and ${data.amount} ETB was returned to your balance.`);
    res.json({ message: ok ? 'Withdrawal approved' : 'Withdrawal rejected' });
  }));

  // giveaway codes
  app.get(`${base}/admin/giveaways`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const { data, error } = await db.from('inv_giveaway_codes').select('*').eq('bot_id', a.bot.id).order('code');
    if (error) throw error;
    res.json({ codes: data });
  }));
  app.post(`${base}/admin/giveaways`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const b = req.body || {};
    const code = String(b.code || '').trim().toUpperCase();
    const amount = r2(b.amount), uses = parseInt(b.uses, 10);
    if (!/^[A-Z0-9]{4,20}$/.test(code)) return res.status(400).json({ error: 'The code must be 4 to 20 letters or numbers.' });
    if (!(amount >= 1)) return res.status(400).json({ error: 'Enter the amount.' });
    if (!(uses >= 1 && uses <= 100000)) return res.status(400).json({ error: 'Enter how many people can use it.' });
    const { data, error } = await db.from('inv_giveaway_codes').insert({ bot_id: a.bot.id, code, amount, uses_left: uses }).select().single();
    if (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'This code already exists.' });
      throw error;
    }
    res.status(201).json({ code: data });
  }));
  app.delete(`${base}/admin/giveaways/:code`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    await db.from('inv_giveaway_codes').update({ uses_left: 0 }).eq('bot_id', a.bot.id).eq('code', String(req.params.code).toUpperCase());
    res.json({ message: 'Code switched off' });
  }));

  // revenue-based earnings: the admin enters the company's real revenue for a period, and only
  // that period's due orders are paid from it (see invest-revenue.sql). No revenue entered = no payout.
  const PERIOD_KEY_RE = { daily: /^\d{4}-\d{2}-\d{2}$/, monthly: /^\d{4}-\d{2}$/, yearly: /^\d{4}$/ };
  app.get(`${base}/admin/earnings/status`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const counts = {};
    for (const per of ['daily', 'monthly', 'yearly']) {
      const { count } = await db.from('inv_orders').select('id', { count: 'exact', head: true }).eq('bot_id', a.bot.id).eq('status', 'active').eq('payout_period', per);
      counts[per] = count || 0;
    }
    const { data: history } = await db.from('inv_revenue_periods').select('*').eq('bot_id', a.bot.id).order('entered_at', { ascending: false }).limit(30);
    const done = new Set((history || []).filter((h) => h.distributed).map((h) => h.payout_period + '|' + h.period_key));
    const { data: orders } = await db.from('inv_orders').select('payout_period,next_payout_key,price,daily_return_pct').eq('bot_id', a.bot.id).eq('status', 'active');
    const due = {};
    for (const o of orders || []) {
      const k = o.payout_period + '|' + o.next_payout_key;
      if (done.has(k)) continue;
      if (!due[k]) due[k] = { payout_period: o.payout_period, period_key: o.next_payout_key, orders: 0, total_due: 0 };
      due[k].orders++; due[k].total_due = r2(due[k].total_due + r2((o.price * o.daily_return_pct) / 100));
    }
    res.json({ active_orders: counts, due: Object.values(due).sort((x, y) => x.period_key < y.period_key ? -1 : 1), history: history || [] });
  }));
  app.post(`${base}/admin/earnings/enter`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const b = req.body || {};
    const period = String(b.payout_period || '').trim();
    if (!['daily', 'monthly', 'yearly'].includes(period)) return res.status(400).json({ error: 'Choose daily, monthly or yearly.' });
    const key = String(b.period_key || '').trim() || undefined;
    const { data: k } = key ? { data: key } : await db.rpc('inv_period_key', { p_period: period });
    const periodKey = key || k;
    if (!PERIOD_KEY_RE[period].test(periodKey)) return res.status(400).json({ error: `Invalid period: use the format ${period === 'daily' ? 'YYYY-MM-DD' : period === 'monthly' ? 'YYYY-MM' : 'YYYY'}.` });
    const amount = r2(b.amount);
    if (!(amount >= 0)) return res.status(400).json({ error: 'Enter the revenue amount (0 or more).' });
    const { data, error } = await db.rpc('inv_enter_revenue', { p_bot: a.bot.id, p_period: period, p_period_key: periodKey, p_amount: amount, p_note: String(b.note || '').trim().slice(0, 200) || null });
    if (error) {
      if (/ALREADY_DISTRIBUTED/.test(error.message)) return res.status(409).json({ error: `Revenue for ${periodKey} was already entered and paid out. Each period can only be entered once.` });
      throw error;
    }
    res.status(201).json({ period_key: periodKey, ...data });
  }));

  // platform settings: name, deposit accounts, support
  app.put(`${base}/admin/settings`, wrap(async (req, res) => {
    const a = await admin(req, res); if (!a) return;
    const b = req.body || {};
    const rows = [];
    for (const k of SETTING_KEYS) {
      if (b[k] === undefined) continue;
      const v = String(b[k] || '').trim().slice(0, k === 'brand_name' ? 40 : 60);
      if (k === 'brand_name' && v.length < 2) return res.status(400).json({ error: 'The name must be 2 to 40 characters.' });
      rows.push({ bot_id: a.bot.id, key: k, value: v });
    }
    if (rows.length) {
      const { error } = await db.from('inv_settings').upsert(rows, { onConflict: 'bot_id,key' });
      if (error) throw error;
    }
    res.json(await settingsOf(a.bot));
  }));

  /* ------------------------------ automatic daily earnings ------------------------------ */
  async function distribute() {
    try {
      const { data, error } = await db.rpc('inv_distribute_daily');
      if (error) { if (!/inv_distribute_daily/.test(error.message || '')) console.error('invest earnings error:', error.message); return; }
      if (data && data.processed) console.log(`invest: paid daily earnings to ${data.processed} orders (${data.total} ETB)`);
    } catch (e) { console.error('invest earnings error:', e.message); }
  }
  setTimeout(distribute, 30000).unref();
  setInterval(distribute, DAILY_EVERY_MS).unref();
};

module.exports.ensureUser = ensureUser;
