// JetX (crash game) — one shared round for every player of every bot, played with the Games wallet.
//
// Same idea as Aviator, but a separate game with its own tables (jetx.sql):
//   - Wallet: bot_users.aviator_balance (the Games wallet). The Aviator bonus and the registration bonus are
//     playable too: any shortfall is moved into the wallet just before the bet (bonus-cover.js), like Keno / Slots.
//   - Two bet slots per player per round, optional auto cash-out per bet.
//   - Money safety (same rule as Aviator): before take-off the server works out, for each bot, the most it can afford
//     to pay out (stakes in this round + JetX profit so far + bots.jetx_reserve) and lowers the crash point if everybody
//     cashing out would cost more. Such rounds are flagged `limited`.
//   - Provably fair: the hash of the round seed is published BEFORE betting. The crash point is worked out from
//     SHA-256(seed + ':jetx'), NOT from the published hash itself, so nobody can see the result in advance.
//     After the round the seed is revealed and anyone can check it (GET /api/jetx/verify/:roundId).
//
// Live updates use Server-Sent Events (/api/jetx/stream). Round state lives in memory: run ONE backend instance.

const crypto = require('crypto');
const { coverStake, playableBonusOf } = require('./bonus-cover');

const BETTING_MS = 8000;
const POST_ROUND_MS = 4500;
const TICK_MS = 50;
const GROWTH = 0.11;                 // multiplier = e^(0.11 t), t in seconds  (the browser draws the same curve)
const MAX_SLOTS = 2;
const MAX_CRASH = 10000;
const MAX_AUTO = 1000;
const DEFAULT_MIN_BET = 1;
const DEFAULT_MAX_BET = 1000;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const floor2 = (n) => Math.floor(Number(n) * 100 + 1e-9) / 100;

// 1 round in 33 ends at 1.00x, the rest follow a 1/(1-r) curve: about 3 percent house edge
function crashFromHash(hash) {
  const h = parseInt(hash.slice(0, 13), 16), e = Math.pow(2, 52);
  if (h % 33 === 0) return 1;
  return Math.min(MAX_CRASH, Math.max(1, Math.floor((100 * e - h) / (e - h)) / 100));
}
const seedToCrashPoint = (seed) => crashFromHash(sha256(`${seed}:jetx`));
const multiplierAt = (t) => Math.max(1, floor2(Math.exp(GROWTH * t)));

const maskName = (u) => {
  const n = String((u && (u.username || u.first_name)) || 'Player').replace(/^@/, '');
  return n.slice(0, 2) + '***';
};

module.exports = function attachJetx(app, db, { miniAuth }) {
  let round = null;            // the current round, or null while the server starts
  let flyTimer = null, nextTimer = null;
  const clients = new Set();   // SSE connections
  let recent = [];             // last rounds, newest first: { id, crash, hash }
  let liveDirty = false;
  let lastError = null;        // why the last round could not start (shown in /api/jetx/state)
  const bonusCache = new Map();

  /* ---------------------------------------------------------------- */
  /* live stream                                                       */
  /* ---------------------------------------------------------------- */
  const send = (res, event, data) => { try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) { /* closed */ } };
  const broadcast = (event, data) => { for (const c of clients) send(c, event, data); };
  const stateOf = (b) => (b.status === 'settling' ? 'placed' : b.status);
  const history = () => recent.slice(0, 40);

  function liveSummary(r = round) {
    const all = r ? [...r.bets.values()] : [];
    const won = all.filter((b) => b.status === 'cashed_out');
    return {
      players: all.length, cashed: won.length, win: round2(won.reduce((s, b) => s + (b.payout || 0), 0)),
      bets: all.sort((a, b) => b.amount - a.amount).slice(0, 60)
        .map((b) => ({ name: b.name, amount: b.amount, status: stateOf(b), mult: b.mult || null, payout: b.payout || 0 })),
    };
  }
  function snapshot() {
    const s = { now: Date.now(), phase: round ? round.phase : 'starting', last_error: round ? null : lastError, history: history(), online: clients.size, growth: GROWTH, ...liveSummary() };
    if (round) {
      s.round_id = round.id; s.server_seed_hash = round.hash;
      if (round.phase === 'betting') s.betting_ends_at = round.bettingEndsAt;
      if (round.phase === 'flying') s.flying_since = round.flyingSince;
      if (round.phase === 'ended') { s.crash_point = round.crash; s.flying_since = round.flyingSince; }
    }
    return s;
  }

  app.get('/api/jetx/stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    if (res.flushHeaders) res.flushHeaders();
    res.write('retry: 2000\n\n');
    send(res, 'state', snapshot());
    clients.add(res);
    res.on('close', () => clients.delete(res));          // the response closes when the player's connection ends
  });
  app.get('/api/jetx/state', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(snapshot()); });

  setInterval(() => { for (const c of clients) { try { c.write(': ping\n\n'); } catch (_) { /* closed */ } } }, 15000).unref();
  setInterval(() => { if (liveDirty && clients.size) { liveDirty = false; broadcast('live', liveSummary()); } }, 1000).unref();
  setInterval(() => { if (clients.size) broadcast('online', { online: clients.size }); }, 5000).unref();

  /* ---------------------------------------------------------------- */
  /* round loop                                                        */
  /* ---------------------------------------------------------------- */
  async function startBetting() {
    clearTimeout(nextTimer);
    const seed = crypto.randomBytes(32).toString('hex');
    const hash = sha256(seed);
    const base = seedToCrashPoint(seed);
    const id = `JX-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    let error = null;
    try { ({ error } = await db.from('jetx_rounds').insert({ round_id: id, server_seed_hash: hash, base_crash: base, crash_point: base })); }
    catch (e) { error = e; }
    if (error) {
      lastError = error.message || String(error);
      console.error('jetx: could not start round (did you run jetx.sql?):', lastError);
      nextTimer = setTimeout(() => startBetting().catch(console.error), 5000);
      return;
    }
    lastError = null;
    round = { id, seed, hash, base, crash: base, limited: false, phase: 'betting', bettingEndsAt: Date.now() + BETTING_MS, flyingSince: null, bets: new Map() };
    broadcast('betting', { round_id: id, server_seed_hash: hash, betting_ends_at: round.bettingEndsAt, now: Date.now(), history: history() });
    nextTimer = setTimeout(() => startFlying().catch(console.error), BETTING_MS);
  }

  // Highest crash point at which total payouts still stay within what each bot can afford.
  async function affordableCrash(r) {
    const perBot = new Map();
    for (const b of r.bets.values()) {
      if (b.status !== 'placed') continue;
      const p = perBot.get(b.botId) || { stakes: 0 };
      p.stakes += b.amount; perBot.set(b.botId, p);
    }
    let cap = Infinity;
    for (const [botId, p] of perBot) {
      const [{ data: profit }, { data: bot }] = await Promise.all([
        db.rpc('jetx_house_profit', { p_bot_id: botId }),
        db.from('bots').select('jetx_reserve,aviator_reserve').eq('id', botId).maybeSingle(),
      ]);
      // reserve = money the platform sets aside to pay JetX wins. Not set for JetX yet: use the Aviator reserve.
      const reserve = bot && Number(bot.jetx_reserve) > 0 ? Number(bot.jetx_reserve) : Number(bot && bot.aviator_reserve);
      const funds = Math.max(0, Number(profit) || 0) + Math.max(0, reserve || 0);
      cap = Math.min(cap, floor2((p.stakes + funds) / p.stakes));
    }
    return Math.max(1.0, cap);
  }

  async function startFlying() {
    if (!round || round.phase !== 'betting') return;
    round.phase = 'locking';                       // bets are closed while we check the numbers
    try {
      const cap = await Promise.race([affordableCrash(round), new Promise((_, rej) => setTimeout(() => rej(new Error('solvency check timed out')), 6000))]);
      if (cap < round.base) { round.crash = cap; round.limited = true; }
    } catch (err) {
      console.error('jetx: solvency check failed, crashing at 1.00x:', err.message || err);
      round.crash = 1.0; round.limited = true;
    }
    await db.from('jetx_rounds').update({ crash_point: round.crash, limited: round.limited }).eq('round_id', round.id);
    round.phase = 'flying';
    round.flyingSince = Date.now();
    broadcast('flying', { round_id: round.id, flying_since: round.flyingSince, now: Date.now() });
    flyTimer = setInterval(tick, TICK_MS);
  }

  const currentMultiplier = () => (round && round.phase === 'flying' ? multiplierAt((Date.now() - round.flyingSince) / 1000) : 1.0);

  let ticking = false;
  async function tick() {
    if (ticking || !round || round.phase !== 'flying') return;
    ticking = true;
    try {
      const m = currentMultiplier();
      if (m >= round.crash) { clearInterval(flyTimer); await endRound(); return; }
      for (const bet of round.bets.values()) {
        if (bet.status === 'placed' && bet.auto && bet.auto <= m) await cashOut(bet, bet.auto);
      }
    } catch (err) { console.error('jetx tick error:', err); } finally { ticking = false; }
  }

  // Pays one bet at the given multiplier. Never pays twice, never pays after a crash.
  async function cashOut(bet, mult) {
    if (bet.status !== 'placed') return null;
    bet.status = 'settling';
    const payout = floor2(bet.amount * mult);
    const { data, error } = await db.rpc('jetx_settle_bet', { p_bet_id: bet.id, p_status: 'cashed_out', p_mult: mult, p_payout: payout });
    if (error) { console.error('jetx cashout error:', error.message); bet.status = 'placed'; return null; }
    if (!data || !data.ok) { bet.status = 'done'; return null; }
    bet.status = 'cashed_out'; bet.mult = mult; bet.payout = payout; bet.balance = Number(data.balance);
    liveDirty = true;
    return bet;
  }

  async function endRound() {
    const r = round;
    r.phase = 'ended';
    const losers = [...r.bets.values()].filter((b) => b.status === 'placed');
    await Promise.all(losers.map(async (b) => {
      b.status = 'lost';
      const { error } = await db.rpc('jetx_settle_bet', { p_bet_id: b.id, p_status: 'lost', p_mult: null, p_payout: 0 });
      if (error) console.error('jetx lose error:', error.message);
    }));
    await db.from('jetx_rounds').update({ server_seed: r.seed, ended_at: new Date().toISOString() }).eq('round_id', r.id);
    recent.unshift({ id: r.id, crash: r.crash, hash: r.hash });
    recent = recent.slice(0, 40);
    broadcast('crash', { round_id: r.id, crash_point: r.crash, server_seed: r.seed, server_seed_hash: r.hash, now: Date.now(), history: history() });
    broadcast('live', liveSummary(r));
    nextTimer = setTimeout(() => startBetting().catch(console.error), POST_ROUND_MS);
  }

  /* ---------------------------------------------------------------- */
  /* player API                                                        */
  /* ---------------------------------------------------------------- */
  const fail = (res, code, msg) => res.status(code).json({ error: msg });
  const pos = (v, d) => (Number(v) > 0 ? Number(v) : d);
  const limitsOf = (row) => ({ min: pos(row.jetx_min_bet, DEFAULT_MIN_BET), max: pos(row.jetx_max_bet, DEFAULT_MAX_BET) });
  const enabledOf = (row) => row.jetx_enabled !== false;
  const keyOf = (botId, tg, slot) => `${botId}:${tg}:${slot}`;

  async function walletOf(botId, tg) {
    const { data } = await db.from('bot_users').select('aviator_balance').eq('bot_id', botId).eq('telegram_id', tg).maybeSingle();
    return data ? Number(data.aviator_balance) || 0 : 0;
  }

  app.get('/api/mini/:botId/jetx/me', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const row = a.entry.row, bets = [];
      if (round) {
        for (let slot = 1; slot <= MAX_SLOTS; slot++) {
          const b = round.bets.get(keyOf(row.id, a.user.id, slot));
          if (b) bets.push({ slot, amount: b.amount, auto: b.auto, status: stateOf(b), mult: b.mult || null, payout: b.payout || 0 });
        }
      }
      const [balance, bonus] = await Promise.all([walletOf(row.id, a.user.id), playableBonusOf(db, row.id, a.user.id)]);
      res.set('Cache-Control', 'no-store');
      res.json({ name: maskName(a.user), balance, reg_bonus: bonus, enabled: enabledOf(row), ...limitsOf(row), round_id: round ? round.id : null, phase: round ? round.phase : 'starting', bets });
    } catch (err) { console.error('jetx me error:', err); fail(res, 500, 'Could not load JetX.'); }
  });

  app.post('/api/mini/:botId/jetx/bet', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const row = a.entry.row;
      if (!enabledOf(row)) return fail(res, 403, 'JetX is switched off.');
      if (!round || round.phase !== 'betting' || Date.now() >= round.bettingEndsAt) return fail(res, 400, 'Betting is closed for this round.');
      const slot = Number(req.body && req.body.slot), amount = round2(req.body && req.body.amount);
      const { min, max } = limitsOf(row);
      if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) return fail(res, 400, 'Invalid bet slot.');
      if (!(amount >= min) || amount > max) return fail(res, 400, `Bet between ${min} and ${max} ETB.`);
      const auto = req.body && req.body.auto_cashout_at ? round2(req.body.auto_cashout_at) : null;
      if (auto !== null && (!(auto > 1) || auto > MAX_AUTO)) return fail(res, 400, 'Auto collect must be above 1.00x.');

      const r = round;                                       // the round we validated against
      await coverStake(db, row.id, a.user.id, amount, { aviatorBonus: true });
      const { data, error } = await db.rpc('jetx_place_bet', { p_bot_id: row.id, p_telegram_id: a.user.id, p_round_id: r.id, p_slot: slot, p_amount: amount, p_auto: auto, p_username: maskName(a.user) });
      if (error) throw error;
      if (!data.ok) {
        const msgs = { insufficient: 'Not enough money in your Games wallet. Deposit first.', already_bet: 'You already have a bet in this slot.', no_account: 'Please send /start to the bot first.' };
        return fail(res, data.reason === 'insufficient' ? 402 : 400, msgs[data.reason] || 'Could not place the bet.');
      }
      // The round may have locked while the database was working: give the money back.
      if (round !== r || r.phase !== 'betting') {
        await db.rpc('jetx_cancel_bet', { p_bet_id: data.bet_id });
        return fail(res, 400, 'Betting just closed. Your money was not taken.');
      }
      r.bets.set(keyOf(row.id, a.user.id, slot), { id: data.bet_id, botId: row.id, tg: a.user.id, slot, amount, auto, status: 'placed', name: maskName(a.user) });
      liveDirty = true;
      res.json({ ok: true, balance: Number(data.balance), reg_bonus: await playableBonusOf(db, row.id, a.user.id) });
    } catch (err) { console.error('jetx bet error:', err); fail(res, 500, 'Could not place the bet. Please try again.'); }
  });

  app.post('/api/mini/:botId/jetx/cancel', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const slot = Number(req.body && req.body.slot);
      if (!round || round.phase !== 'betting') return fail(res, 400, 'Bets can only be cancelled while betting is open.');
      const k = keyOf(a.entry.row.id, a.user.id, slot), bet = round.bets.get(k);
      if (!bet || bet.status !== 'placed') return fail(res, 400, 'No bet to cancel.');
      bet.status = 'settling';
      const { data, error } = await db.rpc('jetx_cancel_bet', { p_bet_id: bet.id });
      if (error || !data || !data.ok) { bet.status = 'placed'; return fail(res, 400, 'Could not cancel.'); }
      round.bets.delete(k); liveDirty = true;
      res.json({ ok: true, balance: Number(data.balance) });
    } catch (err) { console.error('jetx cancel error:', err); fail(res, 500, 'Could not cancel. Please try again.'); }
  });

  app.post('/api/mini/:botId/jetx/cashout', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const slot = Number(req.body && req.body.slot);
      if (!round || round.phase !== 'flying') return fail(res, 400, 'Nothing to collect right now.');
      const bet = round.bets.get(keyOf(a.entry.row.id, a.user.id, slot));
      if (!bet || bet.status !== 'placed') return fail(res, 400, 'No active bet in that slot.');
      const m = currentMultiplier();
      if (m >= round.crash) return fail(res, 400, 'Too late: the jet already flew away.');
      const done = await cashOut(bet, m);
      if (!done) return fail(res, 400, 'Could not collect.');
      res.json({ ok: true, mult: m, payout: done.payout, balance: done.balance });
    } catch (err) { console.error('jetx cashout error:', err); fail(res, 500, 'Could not collect. Please try again.'); }
  });

  app.get('/api/mini/:botId/jetx/my-bets', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    const { data, error } = await db.from('jetx_bets').select('round_id,slot,amount,status,cashed_out_at,payout,created_at')
      .eq('bot_id', a.entry.row.id).eq('telegram_id', a.user.id).neq('status', 'placed').order('created_at', { ascending: false }).limit(30);
    if (error) return fail(res, 500, 'Could not load your bets.');
    res.set('Cache-Control', 'no-store');
    res.json({ bets: (data || []).map((b) => ({ round_id: b.round_id, slot: b.slot, amount: Number(b.amount), status: b.status, mult: b.cashed_out_at ? Number(b.cashed_out_at) : null, payout: Number(b.payout), at: b.created_at })) });
  });

  // Public: anyone can check a finished round against the hash that was published before betting.
  app.get('/api/jetx/verify/:roundId', async (req, res) => {
    const { data: r } = await db.from('jetx_rounds').select('*').eq('round_id', req.params.roundId).maybeSingle();
    if (!r || !r.server_seed) return fail(res, 404, 'Round not found or not finished yet.');
    res.json({
      round_id: r.round_id, server_seed: r.server_seed, server_seed_hash: r.server_seed_hash,
      hash_matches: sha256(r.server_seed) === r.server_seed_hash,
      seed_crash_point: seedToCrashPoint(r.server_seed), crash_point: Number(r.crash_point), limited: !!r.limited,
    });
  });

  /* ---------------------------------------------------------------- */
  /* start                                                             */
  /* ---------------------------------------------------------------- */
  (async () => {
    try {
      const { data: n, error } = await db.rpc('jetx_refund_stale');
      if (error) console.error('jetx: refund_stale failed (did you run jetx.sql?):', error.message);
      else if (n) console.log(`jetx: refunded ${n} bets from an unfinished round`);
      const { data: last } = await db.from('jetx_rounds').select('round_id,crash_point,server_seed_hash').not('ended_at', 'is', null).order('ended_at', { ascending: false }).limit(40);
      recent = (last || []).map((x) => ({ id: x.round_id, crash: Number(x.crash_point), hash: x.server_seed_hash }));
    } catch (err) { console.error('jetx startup error:', err); }
    startBetting().catch(console.error);
  })();

  return { multiplierAt, seedToCrashPoint, crashFromHash };
};
