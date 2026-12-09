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
  { key: 'aviator',  name: 'Aviator',     page: 'games.html', q: 'game=aviator' },
  { key: 'keno',     name: 'Keno',        page: 'keno.html' },
  { key: 'mines',    name: 'Mines',       page: 'mines.html' },
  { key: 'coinflip', name: 'Coin Flip',   page: 'coinflip.html' },
  { key: 'jetx',     name: 'JetX',        page: 'jetx.html' },
  { key: 'chicken',  name: 'Chicken Road', page: 'chicken.html' },
  { key: 'slots',    name: '77 Multi Hot', page: 'slots.html' },
];
const CODE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.randomBytes(8), (b) => CODE[b % CODE.length]).join('');
const DEFAULTS = { min_deposit: 20, min_withdraw: 50, max_withdraw: 20000, need_deposit_before_withdraw: true, games_enabled: CATALOG.map((g) => g.key) };

module.exports = function attachLobby(app, db, { miniAuth, requireAdmin, MINIAPP_BASE }) {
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
      const { data: ins, error } = await db.from('gl_deposits').insert({ bot_id: row.id, telegram_id: a.user.id, amount, method, reference, auto: verified, note: verified ? 'auto-verified' : (r.reason || 'needs manual check') }).select('id').single();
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
      if (act === 'approve') ({ data: r } = await db.rpc('gl_approve_deposit', { p_id: id, p_admin: 'admin' }));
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
