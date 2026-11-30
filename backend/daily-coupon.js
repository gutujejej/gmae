// Daily coupon poster.
//
// Every day at the first hour (default 04:00 PM Ethiopia time) the bot:
//   1. creates a new random coupon code (a normal row in the existing `coupons` table, so the existing
//      redeem screen and rules keep working),
//   2. draws a new picture with the bot logo and the code on it (coupon-image.js),
//   3. sends it to every user of the bot.
// Then every hour (default) until the last hour (default 10:00 PM) it sends the coupon again, but ONLY to
// the users who have not claimed it yet. The coupon stops working at the expire hour (default 11:00 PM).
//
// Needs: daily-coupon.sql, coupon-image.js (same folder). Pictures are made with the built-in zlib only.
//
// Admin API (Bearer admin token, same login as /admin):
//   GET  /api/admin/daily-coupon?bot_id=          settings + today's run
//   PUT  /api/admin/daily-coupon                  save settings
//   POST /api/admin/daily-coupon/logo             { bot_id, image }  PNG logo, max 1.5 MB (empty image removes it)
//   POST /api/admin/daily-coupon/preview          { bot_id, chat_id } sends a sample picture to one chat
//   POST /api/admin/daily-coupon/run-now          { bot_id } starts today's coupon now (only if none today)
'use strict';
const crypto = require('crypto');
const { renderCouponPng, decodePng } = require('./coupon-image');

const EAT = 3 * 3600_000; // Ethiopia is UTC+3 all year, no daylight saving
const TICK_MS = 30_000;
const MAX_LOGO_BYTES = 1.5 * 1024 * 1024;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I so nobody mistypes the code
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => Number(v) || 0;
const round2 = (n) => Math.round(num(n) * 100) / 100;

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const dayOf = (ms) => new Date(ms + EAT).toISOString().slice(0, 10);                       // 2026-12-01
const atHour = (date, h) => new Date(`${date}T${String(h % 24).padStart(2, '0')}:00:00+03:00`).getTime() + (h >= 24 ? 86400_000 : 0);
const hourLabel = (h) => `${String(((h + 11) % 12) + 1).padStart(2, '0')}:00 ${h % 24 >= 12 ? 'PM' : 'AM'}`;

function slotsOf(s) {
  const out = [];
  for (let h = s.first_hour; h <= s.last_hour; h += Math.max(1, s.repeat_hours)) out.push(h);
  return out.length ? out : [s.first_hour];
}
function newCode() {
  const b = crypto.randomBytes(8); let c = '';
  for (let i = 0; i < 8; i++) c += ALPHABET[b[i] % ALPHABET.length];
  return c;
}

module.exports = function attachDailyCoupon(app, db, { requireAdmin, MINIAPP_BASE }) {
  const registry = () => app.get('botRegistry');
  const logoCache = new Map(); // bot id -> { src, img }

  const wrap = (fn) => [requireAdmin, async (req, res) => {
    try { res.set('Cache-Control', 'no-store'); await fn(req, res); }
    catch (err) {
      if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
      const missing = err && (err.code === '42P01' || /dc_(settings|runs)/.test(err.message || ''));
      console.error('[daily-coupon] admin error:', err.message || err);
      res.status(500).json({ error: missing ? 'Not set up yet. Run daily-coupon.sql in Supabase.' : (err.message || 'Something went wrong.') });
    }
  }];

  /* ------------------------------------------------------------ settings */
  async function getSettings(botId) {
    const { data, error } = await db.from('dc_settings').select('*').eq('bot_id', botId).maybeSingle();
    if (error) throw error;
    return data || {
      bot_id: botId, enabled: false, first_hour: 16, last_hour: 22, repeat_hours: 1, expire_hour: 23,
      amount: 20, max_uses: 100000, min_lifetime_deposit: 0, wallet: 'bingo', brand: 'Tena Bot', logo_b64: null,
    };
  }
  const publicSettings = (s) => ({ ...s, amount: num(s.amount), min_lifetime_deposit: num(s.min_lifetime_deposit), has_logo: !!s.logo_b64, logo_b64: undefined });

  function logoFor(s) {
    if (!s.logo_b64) return null;
    const hit = logoCache.get(s.bot_id);
    if (hit && hit.src === s.logo_b64) return hit.img;
    const img = decodePng(Buffer.from(s.logo_b64, 'base64'));
    logoCache.set(s.bot_id, { src: s.logo_b64, img });
    return img;
  }

  /* ------------------------------------------------------------ the coupon + picture */
  async function createCoupon(s, date) {
    const expires = new Date(atHour(date, s.expire_hour)).toISOString();
    for (let i = 0; i < 6; i++) {
      const code = newCode();
      const { data, error } = await db.from('coupons').insert({
        bot_id: s.bot_id, code, amount: num(s.amount), max_uses: s.max_uses, min_lifetime_deposit: num(s.min_lifetime_deposit),
        expires_at: expires, wallet: s.wallet,
      }).select('id,code').single();
      if (!error) return data;
      if (error.code !== '23505') throw error; // 23505 = that code exists already, try another
    }
    throw new Error('Could not create a unique coupon code.');
  }

  function pictureFor(s, code, date, slot) {
    const day = Math.floor(new Date(`${date}T00:00:00Z`).getTime() / 86400_000);
    const seed = crypto.createHash('md5').update(`${s.bot_id}:${code}:${slot}`).digest().readUInt32BE(0);
    return renderCouponPng({
      code, brand: s.brand || 'Tena Bot', title: 'DAILY COUPON', reward: `${Math.round(num(s.amount))} ETB`,
      hint: 'OPEN THE APP > COUPON', footer: `VALID UNTIL ${hourLabel(s.expire_hour)}`,
      variant: day + slot, seed, logo: logoFor(s),
    });
  }

  /* ------------------------------------------------------------ sending */
  async function allUsers(botId) {
    const ids = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from('bot_users').select('telegram_id').eq('bot_id', botId).order('telegram_id').range(from, from + 999);
      if (error) throw error;
      for (const r of data || []) ids.push(Number(r.telegram_id));
      if (!data || data.length < 1000) break;
    }
    return ids;
  }
  async function claimedBy(couponId) {
    const set = new Set();
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from('coupon_redemptions').select('telegram_id').eq('coupon_id', couponId).order('id').range(from, from + 999);
      if (error) throw error;
      for (const r of data || []) set.add(Number(r.telegram_id));
      if (!data || data.length < 1000) break;
    }
    return set;
  }

  async function sendRound(s, run, slotIndex, isFirst) {
    const entry = registry() && registry().get(Number(s.bot_id));
    if (!entry) throw new Error('Bot is not running.');
    const bot = entry.bot;
    const png = pictureFor(s, run.code, run.run_date, slotIndex);

    let ids = await allUsers(s.bot_id);
    if (!isFirst) { // reminder: only people who have not claimed it
      const done = await claimedBy(run.coupon_id);
      ids = ids.filter((id) => !done.has(id));
    }
    const caption = isFirst
      ? `Daily coupon\nCode: <code>${run.code}</code>\nWorth ${Math.round(num(s.amount))} ETB. Open the app, choose Coupon and enter the code.\nValid until ${hourLabel(s.expire_hour)} today.`
      : `Reminder: you have not claimed today's coupon yet.\nCode: <code>${run.code}</code>\nWorth ${Math.round(num(s.amount))} ETB. Valid until ${hourLabel(s.expire_hour)} today.`;
    const markup = MINIAPP_BASE ? { reply_markup: { inline_keyboard: [[{ text: 'Use the coupon', web_app: { url: `${MINIAPP_BASE}/games?b=${s.bot_id}` } }]] } } : {};

    const result = { sent: 0, failed: 0, blocked: 0, total: ids.length, slot: slotIndex, reminder: !isFirst };
    let fileId = null;
    for (const tg of ids) {
      try {
        const src = fileId || png;
        const m = await bot.sendPhoto(tg, src, { caption, parse_mode: 'HTML', ...markup }, fileId ? {} : { filename: 'coupon.png', contentType: 'image/png' });
        if (!fileId && m && m.photo && m.photo.length) fileId = m.photo[m.photo.length - 1].file_id;
        result.sent++;
      } catch (err) {
        const code = err && err.response && err.response.statusCode;
        if (code === 403) result.blocked++; else result.failed++;
        if (code === 429) { const wait = (err.response.body && err.response.body.parameters && err.response.body.parameters.retry_after) || 3; await sleep(wait * 1000); }
      }
      await sleep(45);
    }
    return result;
  }

  /* ------------------------------------------------------------ the daily timer */
  // force = true (run-now) ignores the clock for the first post.
  async function processBot(s, force) {
    const now = Date.now();
    const date = dayOf(now);
    const slots = slotsOf(s);
    let due = -1;
    for (let i = 0; i < slots.length; i++) if (atHour(date, slots[i]) <= now) due = i;
    if (force && due < 0) due = 0;
    if (due < 0) return null;

    let { data: run, error } = await db.from('dc_runs').select('*').eq('bot_id', s.bot_id).eq('run_date', date).maybeSingle();
    if (error) throw error;

    if (!run) {
      if (!force && now >= atHour(date, s.expire_hour)) return null; // the day is over, no new coupon
      const coupon = await createCoupon(s, date);
      const ins = await db.from('dc_runs').insert({ bot_id: s.bot_id, run_date: date, coupon_id: coupon.id, code: coupon.code }).select('*').single();
      if (ins.error) { // another server instance won the race: remove our unused coupon
        await db.from('coupons').delete().eq('id', coupon.id);
        if (ins.error.code === '23505') return null;
        throw ins.error;
      }
      run = ins.data;
    }
    if (run.slots_done > due) return null; // nothing new to send yet
    if (!force && now >= atHour(date, s.expire_hour)) return null;

    // claim this round (only one instance can move slots_done forward)
    const claim = await db.from('dc_runs').update({ slots_done: due + 1 }).eq('id', run.id).eq('slots_done', run.slots_done).select('id');
    if (claim.error) throw claim.error;
    if (!claim.data || !claim.data.length) return null;

    const isFirst = run.slots_done === 0;
    let result;
    try { result = await sendRound(s, run, due, isFirst); }
    catch (e) { result = { error: String(e.message || e).slice(0, 200) }; console.error(`[daily-coupon] bot ${s.bot_id}:`, e.message || e); }
    await db.from('dc_runs').update({ last_result: result }).eq('id', run.id);
    return { code: run.code, ...result };
  }

  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const { data, error } = await db.from('dc_settings').select('*').eq('enabled', true);
      if (error) { if (error.code !== '42P01') console.error('[daily-coupon] settings error:', error.message); return; }
      for (const s of data || []) {
        try { await processBot(s, false); } catch (e) { console.error(`[daily-coupon] bot ${s.bot_id}:`, e.message || e); }
      }
    } finally { busy = false; }
  }
  const timer = setInterval(tick, TICK_MS);
  if (timer.unref) timer.unref();
  setTimeout(tick, 15_000);

  /* ------------------------------------------------------------ admin routes */
  const botIdOf = (v) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Choose a bot.'); return n; };

  app.get('/api/admin/daily-coupon', ...wrap(async (req, res) => {
    const botId = botIdOf(req.query.bot_id);
    const s = await getSettings(botId);
    const { data: run } = await db.from('dc_runs').select('run_date,code,slots_done,last_result,created_at').eq('bot_id', botId).order('run_date', { ascending: false }).limit(7);
    res.json({ settings: publicSettings(s), runs: run || [], slots: slotsOf(s).map(hourLabel) });
  }));

  app.put('/api/admin/daily-coupon', ...wrap(async (req, res) => {
    const b = req.body || {};
    const botId = botIdOf(b.bot_id);
    const first = Math.round(Number(b.first_hour)); const last = Math.round(Number(b.last_hour));
    const rep = Math.round(Number(b.repeat_hours)); const exp = Math.round(Number(b.expire_hour));
    if (!(first >= 0 && first <= 23) || !(last >= first && last <= 23)) throw new HttpError(400, 'The last post hour must be the same as or later than the first.');
    if (!(rep >= 1 && rep <= 12)) throw new HttpError(400, 'The gap between posts must be 1 to 12 hours.');
    if (!(exp > last && exp <= 24)) throw new HttpError(400, 'The coupon must stay valid after the last post.');
    const amount = round2(b.amount);
    if (!(amount > 0) || amount > 1e6) throw new HttpError(400, 'Enter the coupon amount.');
    const maxUses = Math.floor(Number(b.max_uses));
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1e6) throw new HttpError(400, 'Enter how many people can use it.');
    const minDep = b.min_lifetime_deposit === '' || b.min_lifetime_deposit == null ? 0 : round2(b.min_lifetime_deposit);
    if (!(minDep >= 0)) throw new HttpError(400, 'Invalid minimum deposit.');
    const row = {
      bot_id: botId, enabled: !!b.enabled, first_hour: first, last_hour: last, repeat_hours: rep, expire_hour: exp,
      amount, max_uses: maxUses, min_lifetime_deposit: minDep, wallet: b.wallet === 'aviator' ? 'aviator' : 'bingo',
      brand: String(b.brand || 'Tena Bot').trim().slice(0, 10) || 'Tena Bot', updated_at: new Date().toISOString(),
    };
    const { error } = await db.from('dc_settings').upsert(row, { onConflict: 'bot_id' });
    if (error) throw error;
    res.json({ ok: true });
  }));

  app.post('/api/admin/daily-coupon/logo', ...wrap(async (req, res) => {
    const b = req.body || {};
    const botId = botIdOf(b.bot_id);
    let b64 = null;
    if (b.image) {
      const raw = String(b.image); const m = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/is.exec(raw);
      b64 = (m ? m[1] : raw).replace(/\s/g, '');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new HttpError(400, 'Upload a valid image.');
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > MAX_LOGO_BYTES) throw new HttpError(413, 'That image is too large. Choose one under 1.5 MB.');
      if (!decodePng(buf)) throw new HttpError(400, 'The logo must be a normal PNG file (8-bit, not interlaced).');
    }
    const cur = await getSettings(botId);
    const { error } = await db.from('dc_settings').upsert({ ...cur, bot_id: botId, logo_b64: b64, updated_at: new Date().toISOString() }, { onConflict: 'bot_id' });
    if (error) throw error;
    logoCache.delete(botId);
    res.json({ ok: true, has_logo: !!b64 });
  }));

  app.post('/api/admin/daily-coupon/preview', ...wrap(async (req, res) => {
    const b = req.body || {};
    const botId = botIdOf(b.bot_id);
    const chat = Number(b.chat_id);
    if (!Number.isInteger(chat) || chat === 0) throw new HttpError(400, 'Enter your Telegram ID.');
    const entry = registry() && registry().get(botId);
    if (!entry) throw new HttpError(409, 'This bot is not running.');
    const s = await getSettings(botId);
    const png = pictureFor(s, newCode(), dayOf(Date.now()), Math.floor(Math.random() * 50));
    try { await entry.bot.sendPhoto(chat, png, { caption: 'Sample picture. The code on it is not a real coupon.' }, { filename: 'coupon.png', contentType: 'image/png' }); }
    catch (e) { throw new HttpError(409, 'Telegram could not deliver it. Open the bot and send /start first.'); }
    res.json({ ok: true });
  }));

  app.post('/api/admin/daily-coupon/run-now', ...wrap(async (req, res) => {
    const botId = botIdOf((req.body || {}).bot_id);
    const s = await getSettings(botId);
    const { data: today } = await db.from('dc_runs').select('id').eq('bot_id', botId).eq('run_date', dayOf(Date.now())).maybeSingle();
    if (today) throw new HttpError(409, "Today's coupon was already created.");
    res.json({ ok: true, started: true });          // sending takes a while: answer first, send in the background
    processBot(s, true).catch((e) => console.error('[daily-coupon] run-now:', e.message || e));
  }));

  return { tick };
};
