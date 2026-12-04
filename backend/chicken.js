// Chicken Road — hop lane by lane, cash out before a car hits. Played with the Games wallet.
//
// Server-authoritative: the crash lane is picked with crypto.randomInt when the round starts and is stored only in
// the chicken_rounds table (chicken.sql). The browser sends bet / go / cash and just animates the reply.
// Money moves in SQL functions (atomic, a round can be settled only once). A round survives a restart: the player
// gets it back from GET .../chicken/me. Rounds idle for 30 minutes are refunded.
// Live feed (online count + other players' results) uses Server-Sent Events: /api/chicken/stream.
// Run ONE backend instance (per-player locks are in memory).

const crypto = require('crypto');
const { coverStake, playableBonusOf } = require('./bonus-cover');

const CELLS = 25, RTP = 0.98;
const DIFFS = { easy: { n: 24, h: 1 }, medium: { n: 22, h: 3 }, hard: { n: 20, h: 5 }, hardcore: { n: 15, h: 10 } };
const DEFAULT_MIN = 10, DEFAULT_MAX = 1000, DEFAULT_MAX_WIN = 10000;
const IDLE_MIN = 30;

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const floorPay = (bet, m) => Math.floor(bet * m * 100 + 1e-6) / 100;
const survive = (h, k) => { let p = 1; for (let j = 0; j < h; j++) p *= (CELLS - k - j) / (CELLS - j); return p; };
const multsFor = (d) => Array.from({ length: d.n }, (_, i) => Math.max(1.01, Math.round(100 * RTP / survive(d.h, i + 1)) / 100));
const MULTS = Object.fromEntries(Object.entries(DIFFS).map(([k, d]) => [k, multsFor(d)]));
const rand01 = () => crypto.randomInt(0, 1e9) / 1e9;
function rollCrash(d) {                      // lane where a car hits, 0 = the chicken can reach the end
  for (let i = 1; i <= d.n; i++) { const pSafe = (CELLS - (i - 1) - d.h) / (CELLS - (i - 1)); if (rand01() > pSafe) return i; }
  return 0;
}
const maskName = (u) => String((u && (u.username || u.first_name)) || 'Player').replace(/^@/, '').slice(0, 2) + '***';

module.exports = function attachChicken(app, db, { miniAuth }) {
  const clients = new Set();
  const busy = new Set();                    // per-player lock
  const lastAct = new Map();
  const send = (res, event, data) => { try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) { /* closed */ } };
  const broadcast = (data) => { for (const c of clients) send(c, 'msg', data); };

  app.get('/api/chicken/stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    if (res.flushHeaders) res.flushHeaders();
    res.write('retry: 3000\n\n');
    send(res, 'msg', { t: 'online', n: clients.size + 1 });
    clients.add(res);
    res.on('close', () => clients.delete(res));
  });
  setInterval(() => { for (const c of clients) { try { c.write(': ping\n\n'); } catch (_) { /* closed */ } } }, 15000).unref();
  setInterval(() => { if (clients.size) broadcast({ t: 'online', n: clients.size }); }, 5000).unref();
  setInterval(() => { db.rpc('chicken_refund_stale', { p_minutes: IDLE_MIN }).then(() => {}, () => {}); }, 60000).unref();

  const pos = (v, d) => (Number(v) > 0 ? Number(v) : d);
  const limitsOf = (row) => ({ min: pos(row.chicken_min_bet, DEFAULT_MIN), max: pos(row.chicken_max_bet, DEFAULT_MAX), max_win: pos(row.chicken_max_payout, DEFAULT_MAX_WIN) });
  const enabledOf = (row) => row.chicken_enabled !== false;
  const out = (res, o) => { res.set('Cache-Control', 'no-store'); res.json(o); };
  const err = (res, code) => out(res, { t: 'err', code });

  async function walletOf(botId, tg) {
    const { data } = await db.from('bot_users').select('aviator_balance').eq('bot_id', botId).eq('telegram_id', tg).maybeSingle();
    return data ? Number(data.aviator_balance) || 0 : 0;
  }
  const activeOf = async (botId, tg) => {
    const { data } = await db.from('chicken_rounds').select('*').eq('bot_id', botId).eq('telegram_id', tg).eq('status', 'active').maybeSingle();
    return data || null;
  };

  // run one player action at a time
  const guard = (handler) => async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    const key = `${a.entry.row.id}:${a.user.id}`;
    if (busy.has(key)) return err(res, 'slow_down');
    busy.add(key);
    try { await handler(a, req, res); }
    catch (e) { console.error('chicken error:', e && e.message || e); err(res, 'server'); }
    finally { busy.delete(key); }
  };

  // pay the round at its current lane; also used for the automatic cash-out at the last lane / the win cap
  async function cashRound(row, rnd, limits) {
    const mult = MULTS[rnd.diff][rnd.lane - 1];
    const win = Math.min(floorPay(Number(rnd.bet), mult), limits.max_win);
    const { data, error } = await db.rpc('chicken_settle', { p_id: rnd.id, p_status: 'won', p_lane: rnd.lane, p_mult: mult, p_payout: win });
    if (error) throw error;
    if (!data || !data.ok) return null;
    broadcast({ t: 'round', u: maskName({ username: rnd.username }), bet: Number(rnd.bet), diff: rnd.diff, lane: rnd.lane, lose: false, m: mult, win });
    return { t: 'cash', m: mult, win, balance: Number(data.balance) };
  }

  app.get('/api/mini/:botId/chicken/me', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const row = a.entry.row;
      await db.rpc('chicken_refund_stale', { p_minutes: IDLE_MIN });
      const [balance, rnd, bonus] = await Promise.all([walletOf(row.id, a.user.id), activeOf(row.id, a.user.id), playableBonusOf(db, row.id, a.user.id)]);
      out(res, { t: 'hello', balance, reg_bonus: bonus, enabled: enabledOf(row), ...limitsOf(row), online: clients.size,
        round: rnd ? { bet: Number(rnd.bet), diff: rnd.diff, lane: rnd.lane } : null });
    } catch (e) { console.error('chicken me error:', e); err(res, 'server'); }
  });

  app.post('/api/mini/:botId/chicken/bet', guard(async (a, req, res) => {
    const row = a.entry.row, limits = limitsOf(row);
    if (!enabledOf(row)) return err(res, 'not_allowed');
    const bet = round2(req.body && req.body.bet), diff = String((req.body && req.body.diff) || '');
    if (!DIFFS[diff] || !(bet >= limits.min) || bet > limits.max) return err(res, 'bad_bet');
    if (await activeOf(row.id, a.user.id)) return err(res, 'round_active');
    await coverStake(db, row.id, a.user.id, bet, { aviatorBonus: true });
    const crash = rollCrash(DIFFS[diff]);
    const { data, error } = await db.rpc('chicken_start', { p_bot_id: row.id, p_telegram_id: a.user.id, p_bet: bet, p_diff: diff, p_crash_at: crash, p_username: maskName(a.user) });
    if (error) throw error;
    if (!data.ok) return err(res, data.reason === 'insufficient' ? 'insufficient' : data.reason === 'round_active' ? 'round_active' : 'bad_bet');
    out(res, { t: 'bet', balance: Number(data.balance), reg_bonus: await playableBonusOf(db, row.id, a.user.id) });
  }));

  app.post('/api/mini/:botId/chicken/go', guard(async (a, req, res) => {
    const row = a.entry.row, limits = limitsOf(row);
    const rnd = await activeOf(row.id, a.user.id);
    if (!rnd) return err(res, 'no_round');
    const d = DIFFS[rnd.diff], lane = rnd.lane + 1;
    if (lane > d.n) return err(res, 'not_allowed');
    if (lane === rnd.crash_at) {                               // a car hits the chicken
      const { data, error } = await db.rpc('chicken_settle', { p_id: rnd.id, p_status: 'lost', p_lane: lane, p_mult: null, p_payout: 0 });
      if (error) throw error;
      broadcast({ t: 'round', u: maskName({ username: rnd.username }), bet: Number(rnd.bet), diff: rnd.diff, lane, lose: true, m: 0, win: 0 });
      return out(res, { t: 'go', lane, crash: true, balance: data && data.balance != null ? Number(data.balance) : undefined });
    }
    const { error } = await db.from('chicken_rounds').update({ lane, updated_at: new Date().toISOString() }).eq('id', rnd.id).eq('status', 'active');
    if (error) throw error;
    const reply = { t: 'go', lane, crash: false };
    const mult = MULTS[rnd.diff][lane - 1];
    if (lane >= d.n || Number(rnd.bet) * mult >= limits.max_win) reply.auto = await cashRound(row, { ...rnd, lane }, limits);   // last lane or win cap: pay automatically
    out(res, reply);
  }));

  app.post('/api/mini/:botId/chicken/cash', guard(async (a, req, res) => {
    const row = a.entry.row;
    const rnd = await activeOf(row.id, a.user.id);
    if (!rnd || rnd.lane < 1) return err(res, 'no_round');
    const paid = await cashRound(row, rnd, limitsOf(row));
    if (!paid) return err(res, 'no_round');
    out(res, paid);
  }));

  return { MULTS, rollCrash };
};
