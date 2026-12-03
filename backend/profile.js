// Player profile data for the Games mini app.
//   GET /api/mini/:botId/profile
// Returns the player's balances, recent deposits and withdrawals, and game stats (bets, wins, biggest win)
// added up over Aviator, Keno, Sports, Mines and Coin Flip. Each part is loaded on its own, so a missing
// table (for example a game whose SQL was never run) only leaves that part empty.
'use strict';
const num = (v) => Number(v) || 0;
const round2 = (n) => Math.round(num(n) * 100) / 100;
const MAX_ROWS = 5000;

module.exports = function attachProfile(app, db, { miniAuth }) {
  // one source of stats: which table, which columns, and which rows are finished
  const SOURCES = [
    { key: 'aviator', table: 'aviator_bets', stake: 'amount', done: (r) => r.status !== 'placed' },
    { key: 'keno', table: 'keno_bets', stake: 'stake', done: (r) => r.status !== 'placed' },
    { key: 'sports', table: 'sports_bets', stake: 'stake', done: (r) => r.status !== 'open' },
    { key: 'mines', table: 'ig_rounds', stake: 'stake', done: (r) => r.status !== 'active', filter: (q) => q.eq('game', 'mines') },
    { key: 'coinflip', table: 'ig_rounds', stake: 'stake', done: (r) => r.status !== 'active', filter: (q) => q.eq('game', 'coinflip') },
    { key: 'slots', table: 'slot_spins', stake: 'stake', done: () => true },
  ];

  async function gameStats(botId, tg) {
    const out = { bets: 0, wins: 0, staked: 0, won: 0, biggest_win: 0, by_game: {} };
    await Promise.all(SOURCES.map(async (s) => {
      try {
        let q = db.from(s.table).select(`${s.stake},payout,status`).eq('bot_id', botId).eq('telegram_id', tg);
        if (s.filter) q = s.filter(q);
        const { data, error } = await q.order('created_at', { ascending: false }).limit(MAX_ROWS);
        if (error) throw error;
        const g = { bets: 0, wins: 0 };
        for (const r of data || []) {
          if (!s.done(r)) continue;
          const stake = num(r[s.stake]), pay = num(r.payout);
          g.bets++; out.bets++; out.staked += stake;
          if (pay > 0) { g.wins++; out.wins++; out.won += pay; if (pay > out.biggest_win) out.biggest_win = pay; }
        }
        out.by_game[s.key] = g;
      } catch (e) { out.by_game[s.key] = { bets: 0, wins: 0 }; }
    }));
    out.staked = round2(out.staked); out.won = round2(out.won); out.biggest_win = round2(out.biggest_win);
    out.net = round2(out.won - out.staked);
    return out;
  }

  app.get('/api/mini/:botId/profile', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    const botId = a.entry.row.id, tg = a.user.id;
    try {
      const [u, dep, wd, stats] = await Promise.all([
        db.from('bot_users').select('*').eq('bot_id', botId).eq('telegram_id', tg).maybeSingle(),
        db.from('deposits').select('id,amount,status,method,created_at').eq('bot_id', botId).eq('telegram_id', tg).order('created_at', { ascending: false }).limit(10),
        db.from('withdrawals').select('id,amount,status,created_at').eq('bot_id', botId).eq('telegram_id', tg).order('created_at', { ascending: false }).limit(10),
        gameStats(botId, tg),
      ]);
      const row = u.data || {};
      res.set('Cache-Control', 'no-store');
      res.json({
        user: {
          id: tg, first_name: row.first_name || a.user.first_name || null, username: row.username || a.user.username || null,
          joined: row.created_at || null,
        },
        balance: round2(row.aviator_balance), bonus: round2(row.balance), lifetime_deposit: round2(row.lifetime_deposit),
        deposits: (dep.data || []).map((d) => ({ id: d.id, amount: num(d.amount), status: d.status, method: d.method, at: d.created_at })),
        withdrawals: (wd.data || []).map((w) => ({ id: w.id, amount: num(w.amount), status: w.status, at: w.created_at })),
        stats,
      });
    } catch (e) {
      console.error('profile error:', e);
      res.status(500).json({ error: 'Could not load your profile.' });
    }
  });
};
