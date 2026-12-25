// GAME LOBBY platform, attached to the main server (same Railway service, same Supabase).
// A lobby is a bot with bot_type = 'lobby' (created in Admin > Bots > Add a bot > Game Lobby).
//  - Own users:   gl_users (profile, favorites). Money lives in bot_users.aviator_balance of THAT bot's id, so lobby
//                 players are separate from games.html players, yet every existing game engine works unchanged.
//  - Own cashier: gl_deposits / gl_withdrawals, routes /api/lobby/:botId/*, admin routes /api/admin/lobby/:botId/*.
//  - Games:       /api/lobby/:botId/me returns the catalog; the lobby page opens <game>.html?b=<botId>.
// games.html and its routes are NOT changed. Run sql/lobby.sql once.
const crypto = require('crypto');
const { verifyPayment, parseReceiptText, maskMatchesAccount, round2 } = require('./verify-payment');

const CATALOG = [
  { key: 'aviator',  name: 'Aviator',     page: 'lobby-aviator.html', q: 'game=aviator' },
  { key: 'keno',     name: 'Keno',        page: 'lobby-keno.html' },
  { key: 'mines',    name: 'Mines',       page: 'lobby-mines.html' },
  { key: 'coinflip', name: 'Coin Flip',   page: 'lobby-coinflip.html' },
  { key: 'jetx',     name: 'JetX',        page: 'lobby-jetx.html' },
  { key: 'chicken',  name: 'Chicken Road', page: 'lobby-chicken.html' },
  { key: 'slots',    name: '77 Multi Hot', page: 'lobby-slots.html' },
];
const CODE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.randomBytes(8), (b) => CODE[b % CODE.length]).join('');
const DEFAULTS = { min_deposit: 20, min_withdraw: 50, max_withdraw: 20000, need_deposit_before_withdraw: true, games_enabled: CATALOG.map((g) => g.key) };

const LOGO_BUCKET = 'game-logos';
const LOGO_TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const OLD_LOGO_KEY = { aviator: 'aviator', keno: 'keno', slots: 'slots', jetx: 'jet', chicken: 'road' };   // logos already uploaded in the games admin
function decodeImage(dataUrl) {
  const m = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || ''));
  if (!m) throw new Error('Choose a PNG, JPG or WEBP image.');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 1.5 * 1024 * 1024) throw new Error('The image is too big (max 1.5 MB).');
  return { buf, ext: m[1].toLowerCase().replace('jpeg', 'jpg') };
}

module.exports = function attachLobby(app, db, { miniAuth, requireAdmin, MINIAPP_BASE }) {
  const logoUrl = (p) => db.storage.from(LOGO_BUCKET).getPublicUrl(p).data.publicUrl;
  // lobby logos (uploaded in lobby-admin) first, then logos already uploaded for this bot in the games admin
  const logosOf = (S, row) => {
    const out = {}, mine = S.logos || {}, old = (row && row.game_logos) || {};
    for (const g of CATALOG) {
      const p = mine[g.key] || (OLD_LOGO_KEY[g.key] && old[OLD_LOGO_KEY[g.key]]);
      if (typeof p === 'string' && p) out[g.key] = logoUrl(p);
    }
    return out;
  };
  const err = (res, code, message) => res.status(code).json({ error: message });
  const fails = new Map();   // "bot:user" -> [timestamps] of wrong deposit attempts
  const tooMany = (k) => (fails.get(k) || []).filter((t) => Date.now() - t < 3600e3).length >= 6;
  const noteFail = (k) => fails.set(k, [...(fails.get(k) || []).filter((t) => Date.now() - t < 3600e3), Date.now()]);

  async function settingsOf(botId) {
    const { data } = await db.from('gl_settings').select('*').eq('bot_id', botId).maybeSingle();
    return { ...DEFAULTS, ...(data || {}) };
  }
  function lobbyAuth(req, res) {
    const a = miniAuth(req, res); if (!a) return null;
    if (a.entry.row.bot_type !== 'lobby') { err(res, 404, 'This is not a lobby.'); return null; }
    return a;
  }
  // first visit: create the wallet row the game engines need, plus the lobby profile
  async function ensureUser(row, u) {
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || String(u.id);
    const { data: have } = await db.from('bot_users').select('telegram_id').eq('bot_id', row.id).eq('telegram_id', u.id).maybeSingle();
    if (!have) {
      for (let i = 0; i < 3; i++) {
        const { error } = await db.from('bot_users').insert({ bot_id: row.id, telegram_id: u.id, username: u.username || null, first_name: u.first_name || null, referral_code: newCode() });
        if (!error) break;
        const { data: now } = await db.from('bot_users').select('telegram_id').eq('bot_id', row.id).eq('telegram_id', u.id).maybeSingle();
        if (now) break;
        console.error('[lobby] bot_users insert failed:', error.code, error.message);
        if (i === 2) throw new Error('bot_users insert failed: ' + error.message);
      }
    }
    const up = await db.from('gl_users').upsert({ bot_id: row.id, telegram_id: u.id, name, username: u.username || null }, { onConflict: 'bot_id,telegram_id', ignoreDuplicates: true });
    if (up.error) throw new Error('gl_users upsert failed (did you run sql/lobby.sql?): ' + up.error.message);
    const { data, error: ge } = await db.from('gl_users').select('*').eq('bot_id', row.id).eq('telegram_id', u.id).single();
    if (ge || !data) throw new Error('gl_users read failed: ' + (ge && ge.message));
    return data;
  }
  const balanceOf = async (botId, tg) => {
    const { data } = await db.from('bot_users').select('aviator_balance').eq('bot_id', botId).eq('telegram_id', tg).maybeSingle();
    return Number(data && data.aviator_balance) || 0;
  };
  const say = (entry, tg, text) => entry.bot.sendMessage(tg, text, { parse_mode: 'Markdown' }).catch(() => {});
  const tellAdmin = (entry, text) => { const id = entry.row.store_admin_telegram_id; if (id) say(entry, id, text); };

  /* ----------------------------- player ----------------------------- */
  app.get('/api/lobby/:botId/me', async (req, res) => {
    const a = lobbyAuth(req, res); if (!a) return;
    try {
      const row = a.entry.row, gl = await ensureUser(row, a.user);
      if (gl.banned) return err(res, 403, 'This account is blocked.');
      const S = await settingsOf(row.id), on = new Set(S.games_enabled);
      res.set('Cache-Control', 'no-store');
      res.json({
        user: { id: a.user.id, name: gl.name, username: gl.username, lang: gl.lang },
        balance: await balanceOf(row.id, a.user.id),
        favorites: gl.favorites || [],
        admin: !!row.store_admin_telegram_id && String(row.store_admin_telegram_id) === String(a.user.id),
        logos: logosOf(S, row),
        games: CATALOG.filter((g) => on.has(g.key)).map((g) => ({ key: g.key, name: g.name, url: `/${g.page}?b=${row.id}${g.q ? '&' + g.q : ''}` })),
        cashier: { minDeposit: Number(S.min_deposit), minWithdraw: Number(S.min_withdraw), maxWithdraw: Number(S.max_withdraw),
                   telebirr: S.telebirr_no || null, cbe: S.cbe_account || null, accountName: S.account_name || null, autoCheck: !!process.env.CHECK_API_KEY },
      });
    } catch (e) { console.error('[lobby] me', e); err(res, 500, 'Could not load the lobby.'); }
  });

  app.post('/api/lobby/:botId/favorites', async (req, res) => {
    const a = lobbyAuth(req, res); if (!a) return;
    const keys = (Array.isArray(req.body && req.body.favorites) ? req.body.favorites : []).map(String).filter((k) => CATALOG.some((g) => g.key === k)).slice(0, 50);
    await db.from('gl_users').update({ favorites: keys }).eq('bot_id', a.entry.row.id).eq('telegram_id', a.user.id);
    res.json({ ok: true });
  });

  app.get('/api/lobby/:botId/history', async (req, res) => {
    const a = lobbyAuth(req, res); if (!a) return;
    const id = a.entry.row.id, tg = a.user.id;
    const [d, w] = await Promise.all([
      db.from('gl_deposits').select('id,amount,method,status,auto,created_at').eq('bot_id', id).eq('telegram_id', tg).order('created_at', { ascending: false }).limit(15),
      db.from('gl_withdrawals').select('id,amount,method,account,status,created_at').eq('bot_id', id).eq('telegram_id', tg).order('created_at', { ascending: false }).limit(15),
    ]);
    res.set('Cache-Control', 'no-store');
    res.json({ deposits: d.data || [], withdrawals: w.data || [], balance: await balanceOf(id, tg) });
  });

  // DEPOSIT: paste the SMS or the transaction number. Confirmed by verify.et -> credited at once; otherwise queued for the lobby admin.
  app.post('/api/lobby/:botId/deposit', async (req, res) => {
    const a = lobbyAuth(req, res); if (!a) return;
    try {
      const row = a.entry.row, S = await settingsOf(row.id), b = req.body || {};
      const method = b.method === 'cbe' ? 'cbe' : 'telebirr';
      const receiver = method === 'cbe' ? S.cbe_account : S.telebirr_no;
      if (!receiver) return err(res, 400, 'This payment method is not available.');
      const text = String(b.reference || '').trim().slice(0, 2000), parsed = parseReceiptText(text), bare = text.replace(/\s/g, '');
      const reference = parsed.reference || (/^[A-Za-z0-9]{6,20}$/.test(bare) ? bare.toUpperCase() : null);
      if (!reference) return err(res, 400, 'Paste the payment SMS, or enter the transaction number.');
      const typed = b.amount === '' || b.amount == null ? null : round2(b.amount);
      if (typed != null && !(typed > 0)) return err(res, 400, 'Enter a valid amount.');
      if (typed != null && parsed.amount != null && Math.abs(typed - parsed.amount) > 0.009) return err(res, 400, `The amount you typed (${typed}) is different from the SMS (${parsed.amount}).`);
      const claimed = typed != null ? typed : parsed.amount;
      if (claimed != null && claimed < Number(S.min_deposit)) return err(res, 400, `The minimum deposit is ${S.min_deposit} ETB.`);
      const fk = `${row.id}:${a.user.id}`;
      if (tooMany(fk)) return err(res, 429, 'Too many wrong attempts. Try again in an hour.');
      if (method === 'telebirr' && parsed.receiverMask && maskMatchesAccount(parsed.receiverMask, receiver) === false) { noteFail(fk); return err(res, 422, 'That payment was not sent to our account.'); }
      const { data: used } = await db.from('gl_deposits').select('id').ilike('reference', reference).neq('status', 'rejected').limit(1);
      if (used && used.length) return err(res, 409, 'This transaction number was already used.');

      const r = await verifyPayment({ method, reference, receiver, expectedAmount: claimed, idemKey: `gl-${row.id}-${method}-${reference}` });
      if (r.state === 'failed') { noteFail(fk); return err(res, 422, r.reason || 'We could not verify that payment.'); }
      const verified = r.state === 'verified';
      const amount = verified ? Number(r.detail.amount) : claimed;
      if (amount == null) return err(res, 400, 'We could not check this automatically. Please also enter the amount you sent.');
      const { data: ins, error } = await db.from('gl_deposits').insert({ bot_id: row.id, telegram_id: a.user.id, amount, method, reference, auto: verified, note: (verified ? 'auto-verified' : (r.reason || 'needs manual check')) + (b.sender ? ' · from ' + String(b.sender).replace(/\D/g, '').slice(0, 15) : '') }).select('id').single();
      if (error) return err(res, error.code === '23505' ? 409 : 500, error.code === '23505' ? 'This transaction number was already used.' : 'Could not save your deposit.');
      if (verified) {
        const { data: cr } = await db.rpc('gl_approve_deposit', { p_id: ins.id, p_admin: 'auto-verify' });
        if (cr && cr.ok) { say(a.entry, a.user.id, `✅ Deposit of *${amount} birr* confirmed. Balance: *${cr.balance} birr*`); return res.json({ result: 'credited', amount, balance: Number(cr.balance) }); }
      }
      tellAdmin(a.entry, `💰 *Lobby deposit to approve*\n${amount} birr via ${method}\nRef: \`${reference}\`\nPlayer: ${a.user.id}`);
      res.json({ result: 'pending', amount, message: 'Received. The admin will check it and credit your wallet shortly.' });
    } catch (e) { console.error('[lobby] deposit', e); err(res, 500, 'Something went wrong. Please try again.'); }
  });

  app.post('/api/lobby/:botId/withdraw', async (req, res) => {
    const a = lobbyAuth(req, res); if (!a) return;
    try {
      const row = a.entry.row, S = await settingsOf(row.id), b = req.body || {};
      const amount = round2(b.amount), method = b.method === 'cbe' ? 'cbe' : 'telebirr';
      const account = String(b.account || '').replace(/[^\d+A-Za-z ]/g, '').trim().slice(0, 40);
      if (!(amount > 0)) return err(res, 400, 'Enter a valid amount.');
      if (account.length < 9) return err(res, 400, method === 'cbe' ? 'Enter a valid CBE account number.' : 'Enter a valid Telebirr phone number.');
      const { data: r, error } = await db.rpc('gl_request_withdrawal', { p_bot: row.id, p_tg: a.user.id, p_amount: amount, p_method: method, p_account: account,
        p_min: Number(S.min_withdraw), p_max: Number(S.max_withdraw), p_need_deposit: !!S.need_deposit_before_withdraw });
      if (error) throw error;
      if (!r || !r.ok) {
        const m = { below_min: `The minimum withdrawal is ${S.min_withdraw} ETB.`, above_max: `The maximum withdrawal is ${S.max_withdraw} ETB.`, deposit_required: 'Make a deposit before your first withdrawal.', insufficient_balance: 'Not enough money in your wallet.', no_wallet: 'Open the lobby again.' };
        return err(res, 400, m[r && r.reason] || 'Could not process the withdrawal.');
      }
      tellAdmin(a.entry, `🏧 *Lobby withdrawal*\n${amount} birr to ${method} ${account}\nPlayer: ${a.user.id}\nSend the money, then mark it paid in the admin page.`);
      res.json({ ok: true, balance: Number(r.balance), message: 'Withdrawal requested. The admin will send it to your account.' });
    } catch (e) { console.error('[lobby] withdraw', e); err(res, 500, 'Something went wrong. Please try again.'); }
  });

  /* ----------------------------- admin (same admin login as the other pages) ----------------------------- */
  const reg = (req, id) => (req.app.get('botRegistry') || new Map()).get(Number(id));
  app.get('/api/admin/lobby/:botId/requests', requireAdmin, async (req, res) => {
    const id = Number(req.params.botId);
    const [d, w, u] = await Promise.all([
      db.from('gl_deposits').select('*').eq('bot_id', id).eq('status', 'pending').order('created_at').limit(100),
      db.from('gl_withdrawals').select('*').eq('bot_id', id).eq('status', 'pending').order('created_at').limit(100),
      db.from('gl_users').select('bot_id', { count: 'exact', head: true }).eq('bot_id', id),
    ]);
    res.json({ deposits: d.data || [], withdrawals: w.data || [], players: u.count || 0 });
  });
  const decide = (kind) => async (req, res) => {
    const e = reg(req, req.params.botId), id = Number(req.params.id), act = req.params.act;
    let r;
    if (kind === 'dep') {
      if (act === 'approve') {
        const b = req.body || {}, patch = {};
        if (b.reference) patch.reference = String(b.reference).trim().slice(0, 60);
        if (Number(b.amount) > 0) patch.amount = round2(b.amount);
        if (Object.keys(patch).length) {
          const u = await db.from('gl_deposits').update(patch).eq('id', id).eq('status', 'pending');
          if (u.error) return err(res, u.error.code === '23505' ? 409 : 500, u.error.code === '23505' ? 'That transaction number was already used.' : 'Could not edit the deposit.');
        }
        ({ data: r } = await db.rpc('gl_approve_deposit', { p_id: id, p_admin: 'admin' }));
      }
      else { const { data } = await db.from('gl_deposits').update({ status: 'rejected', decided_by: 'admin', decided_at: new Date().toISOString() }).eq('id', id).eq('status', 'pending').select('telegram_id,amount'); r = { ok: !!(data && data[0]), ...(data && data[0]) }; }
    } else ({ data: r } = await db.rpc('gl_decide_withdrawal', { p_id: id, p_paid: act === 'paid', p_ref: String((req.body && req.body.ref) || '').slice(0, 60), p_admin: 'admin' }));
    if (!r || !r.ok) return err(res, 400, `Could not do that (${(r && r.reason) || 'already handled'}).`);
    if (e) say(e, r.telegram_id, kind === 'dep' ? (act === 'approve' ? `✅ Deposit of *${r.amount} birr* approved.` : '❌ Your deposit was rejected. Contact support.') : (act === 'paid' ? `✅ Withdrawal of *${r.amount} birr* was sent.` : `↩️ Withdrawal rejected. *${r.amount} birr* returned to your wallet.`));
    res.json({ ok: true });
  };
  app.post('/api/admin/lobby/:botId/deposits/:id/:act(approve|reject)', requireAdmin, decide('dep'));
  app.post('/api/admin/lobby/:botId/withdrawals/:id/:act(paid|reject)', requireAdmin, decide('wd'));
  app.get('/api/admin/lobby/:botId/settings', requireAdmin, async (req, res) => res.json(await settingsOf(Number(req.params.botId))));
  app.put('/api/admin/lobby/:botId/settings', requireAdmin, async (req, res) => {
    const b = req.body || {}, p = { bot_id: Number(req.params.botId), updated_at: new Date().toISOString() };
    for (const k of ['telebirr_no', 'cbe_account', 'account_name']) if (k in b) p[k] = String(b[k] || '').trim() || null;
    for (const k of ['min_deposit', 'min_withdraw', 'max_withdraw']) if (k in b && Number(b[k]) >= 0) p[k] = Number(b[k]);
    if ('need_deposit_before_withdraw' in b) p.need_deposit_before_withdraw = !!b.need_deposit_before_withdraw;
    if (Array.isArray(b.games_enabled)) p.games_enabled = b.games_enabled.filter((k) => CATALOG.some((g) => g.key === k));
    const { error } = await db.from('gl_settings').upsert(p, { onConflict: 'bot_id' });
    if (error) return err(res, 500, 'Could not save.');
    res.json({ ok: true });
  });

  // recent decided requests
  app.get('/api/admin/lobby/:botId/recent', requireAdmin, async (req, res) => {
    const id = Number(req.params.botId);
    const [d, w] = await Promise.all([
      db.from('gl_deposits').select('*').eq('bot_id', id).neq('status', 'pending').order('decided_at', { ascending: false }).limit(30),
      db.from('gl_withdrawals').select('*').eq('bot_id', id).neq('status', 'pending').order('decided_at', { ascending: false }).limit(30),
    ]);
    res.json({ deposits: d.data || [], withdrawals: w.data || [] });
  });

  // users: search by Telegram ID or name
  app.get('/api/admin/lobby/:botId/users', requireAdmin, async (req, res) => {
    const id = Number(req.params.botId), q = String(req.query.q || '').trim();
    let qb = db.from('gl_users').select('telegram_id,name,username,banned,created_at').eq('bot_id', id).order('created_at', { ascending: false }).limit(30);
    if (/^\d{4,}$/.test(q)) qb = qb.eq('telegram_id', Number(q));
    else if (q) qb = qb.or(`name.ilike.%${q.replace(/[%,()]/g, '')}%,username.ilike.%${q.replace(/[%,()]/g, '')}%`);
    const { data, error } = await qb;
    if (error) return err(res, 500, 'Could not load users.');
    const ids = (data || []).map((u) => u.telegram_id);
    const bal = ids.length ? (await db.from('bot_users').select('telegram_id,aviator_balance').eq('bot_id', id).in('telegram_id', ids)).data || [] : [];
    const m = new Map(bal.map((b) => [Number(b.telegram_id), Number(b.aviator_balance) || 0]));
    res.json({ users: (data || []).map((u) => ({ ...u, balance: m.get(Number(u.telegram_id)) || 0 })) });
  });
  app.get('/api/admin/lobby/:botId/users/:tg/history', requireAdmin, async (req, res) => {
    const id = Number(req.params.botId), tg = Number(req.params.tg);
    const [d, w, a] = await Promise.all([
      db.from('gl_deposits').select('*').eq('bot_id', id).eq('telegram_id', tg).order('created_at', { ascending: false }).limit(20),
      db.from('gl_withdrawals').select('*').eq('bot_id', id).eq('telegram_id', tg).order('created_at', { ascending: false }).limit(20),
      db.from('gl_adjustments').select('*').eq('bot_id', id).eq('telegram_id', tg).order('created_at', { ascending: false }).limit(20),
    ]);
    res.json({ deposits: d.data || [], withdrawals: w.data || [], adjustments: a.data || [], balance: await balanceOf(id, tg) });
  });
  // free balance edit: add / subtract / set (logged in gl_adjustments)
  app.post('/api/admin/lobby/:botId/users/:tg/balance', requireAdmin, async (req, res) => {
    const b = req.body || {}, mode = ['add', 'subtract', 'set'].includes(b.mode) ? b.mode : null, amount = round2(b.amount);
    if (!mode || !(amount >= 0) || (mode !== 'set' && !(amount > 0))) return err(res, 400, 'Choose add, subtract or set, and enter an amount.');
    const { data: r, error } = await db.rpc('gl_adjust_balance', { p_bot: Number(req.params.botId), p_tg: Number(req.params.tg), p_mode: mode, p_amount: amount, p_note: String(b.note || '').slice(0, 200) || null, p_admin: 'admin' });
    if (error) return err(res, 500, 'Could not change the balance.');
    if (!r || !r.ok) return err(res, 400, { negative: 'The balance cannot go below zero.', no_wallet: 'This player has no wallet yet.' }[r && r.reason] || 'Could not change the balance.');
    const e = reg(req, req.params.botId);
    if (e && mode !== 'set') say(e, Number(req.params.tg), mode === 'add' ? `✅ *${amount} birr* was added to your wallet.` : `ℹ️ *${amount} birr* was taken from your wallet.`);
    res.json({ ok: true, before: Number(r.before), balance: Number(r.balance) });
  });
  // manual deposit with a transaction number (credits at once)
  app.post('/api/admin/lobby/:botId/users/:tg/deposit', requireAdmin, async (req, res) => {
    const b = req.body || {}, id = Number(req.params.botId), tg = Number(req.params.tg), amount = round2(b.amount);
    if (!(amount > 0)) return err(res, 400, 'Enter the amount.');
    const reference = String(b.reference || '').trim().slice(0, 60) || `MANUAL-${Date.now()}`;
    const ins = await db.from('gl_deposits').insert({ bot_id: id, telegram_id: tg, amount, method: b.method === 'cbe' ? 'cbe' : 'telebirr', reference, auto: false, note: 'added by admin' + (b.note ? ': ' + String(b.note).slice(0, 100) : '') }).select('id').single();
    if (ins.error) return err(res, ins.error.code === '23505' ? 409 : 500, ins.error.code === '23505' ? 'That transaction number was already used.' : 'Could not save the deposit.');
    const { data: r } = await db.rpc('gl_approve_deposit', { p_id: ins.data.id, p_admin: 'admin' });
    if (!r || !r.ok) { await db.from('gl_deposits').delete().eq('id', ins.data.id); return err(res, 400, r && r.reason === 'no_wallet' ? 'This player has no wallet yet.' : 'Could not credit the wallet.'); }
    const e = reg(req, id); if (e) say(e, tg, `✅ Deposit of *${amount} birr* confirmed. Balance: *${r.balance} birr*`);
    res.json({ ok: true, balance: Number(r.balance) });
  });
  app.post('/api/admin/lobby/:botId/users/:tg/ban', requireAdmin, async (req, res) => {
    await db.from('gl_users').update({ banned: !!(req.body && req.body.banned) }).eq('bot_id', Number(req.params.botId)).eq('telegram_id', Number(req.params.tg));
    res.json({ ok: true });
  });

  // game logos (stored in the same public bucket the games admin uses)
  app.post('/api/admin/lobby/:botId/logos', requireAdmin, async (req, res) => {
    try {
      const id = Number(req.params.botId), game = String((req.body && req.body.game) || '');
      if (!CATALOG.some((g) => g.key === game)) return err(res, 400, 'Choose a game from the list.');
      const img = decodeImage(req.body.image);
      const path = `lobby-${id}/${game}-${crypto.randomUUID()}.${img.ext}`;
      const up = await db.storage.from(LOGO_BUCKET).upload(path, img.buf, { contentType: LOGO_TYPES[img.ext], upsert: false });
      if (up.error) throw up.error;
      const S = await settingsOf(id), logos = { ...(S.logos || {}) }, old = logos[game];
      logos[game] = path;
      const { error } = await db.from('gl_settings').upsert({ bot_id: id, logos, updated_at: new Date().toISOString() }, { onConflict: 'bot_id' });
      if (error) { await db.storage.from(LOGO_BUCKET).remove([path]).catch(() => {}); throw error; }
      if (old) await db.storage.from(LOGO_BUCKET).remove([old]).catch(() => {});
      res.json({ ok: true, logos: logosOf({ logos }, null) });
    } catch (e) { console.error('[lobby] logo upload', e.message); err(res, 400, e.message || 'Could not upload the logo.'); }
  });
  app.delete('/api/admin/lobby/:botId/logos/:game', requireAdmin, async (req, res) => {
    const id = Number(req.params.botId), S = await settingsOf(id), logos = { ...(S.logos || {}) }, old = logos[req.params.game];
    if (old) { delete logos[req.params.game]; await db.from('gl_settings').upsert({ bot_id: id, logos, updated_at: new Date().toISOString() }, { onConflict: 'bot_id' }); await db.storage.from(LOGO_BUCKET).remove([old]).catch(() => {}); }
    res.json({ ok: true, logos: logosOf({ logos }, null) });
  });
  app.get('/api/admin/lobby/:botId/logos', requireAdmin, async (req, res) => {
    const S = await settingsOf(Number(req.params.botId));
    res.json({ logos: logosOf(S, null), games: CATALOG.map((g) => ({ key: g.key, name: g.name })) });
  });

  /* ----------------------------- Telegram side: /start opens the lobby ----------------------------- */
  function attach(entry) {
    const url = () => `${MINIAPP_BASE}/lobby.html?b=${entry.row.id}`;
    entry.bot.onText(/^\/start/, (msg) => {
      entry.bot.sendMessage(msg.chat.id, '🎮 Welcome! Tap the button to open the Game Lobby.', { reply_markup: { inline_keyboard: [[{ text: '🎮 Open Lobby', web_app: { url: url() } }]] } }).catch(() => {});
    });
    if (entry.bot.setChatMenuButton) entry.bot.setChatMenuButton({ menu_button: JSON.stringify({ type: 'web_app', text: 'Lobby', web_app: { url: url() } }) }).catch(() => {});
  }
  return { attach, CATALOG };
};
