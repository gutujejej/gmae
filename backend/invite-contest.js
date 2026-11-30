// Invitation contest: leaderboard, ETB prizes by rank, and milestones every user can reach.
//
// ADDS to the existing bot, changes nothing in it:
//   * reads the invites the bot already records (bot_users.referred_by + bonus_given), see invite-contest.sql
//   * pays rewards into bot_users.balance, the same bonus balance the referral bonus uses
//   * mini app page  : frontend/leaderboard.html   ->  /leaderboard?b=<bot id>
//   * admin page     : frontend/contest-admin.html ->  /contest-admin   (uses the same admin login as /admin)
//
// Mini app API (Telegram login, like app.html):
//   GET  /api/mini/:botId/contest?range=all|week
//   POST /api/mini/:botId/contest/claim   { target }
// Admin API (Bearer admin token):
//   GET  /api/admin/contest?bot_id=         contests of a bot (+ prizes, milestones, status)
//   PUT  /api/admin/contest                 create or edit a contest
//   GET  /api/admin/contest/top?id=         top 30 with real invited / valid numbers
//   POST /api/admin/contest/pay-prizes      { id }  pays the rank prizes now (they are also paid automatically within 5 minutes of the end)
//   POST /api/admin/contest/delete          { id }  only while nothing was paid
'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;
const BOARD_SIZE = 50;
const MAX_TIERS = 20;
const MAX_MILESTONES = 20;

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const num = (v) => Number(v) || 0;
const round2 = (n) => Math.round(num(n) * 100) / 100;

// What other players may see of a person: first name only, never the Telegram ID or @username.
function publicName(r) {
  const name = String(r.first_name || '').replace(/\s+/g, ' ').trim().slice(0, 14);
  return name || `User ${String(r.telegram_id).slice(-4)}`;
}

module.exports = function attachInviteContest(app, db, { requireAdmin, miniAuth, registry }) {
  // ------------------------------------------------------------ helpers
  async function latestContest(botId) {
    const { data, error } = await db.from('ic_contests').select('*')
      .eq('bot_id', botId).eq('is_active', true).order('id', { ascending: false }).limit(1);
    if (error) throw error;
    return data && data[0] ? data[0] : null;
  }
  async function loadParts(contestId) {
    const [p, m] = await Promise.all([
      db.from('ic_prizes').select('id,rank_from,rank_to,amount').eq('contest_id', contestId).order('rank_from'),
      db.from('ic_milestones').select('id,target,reward,label').eq('contest_id', contestId).order('target'),
    ]);
    if (p.error) throw p.error;
    if (m.error) throw m.error;
    return {
      prizes: (p.data || []).map((x) => ({ id: x.id, rank_from: x.rank_from, rank_to: x.rank_to, amount: num(x.amount) })),
      milestones: (m.data || []).map((x) => ({ id: x.id, target: x.target, reward: num(x.reward), label: x.label || '' })),
    };
  }
  const prizeFor = (prizes, rank) => {
    const t = prizes.find((p) => rank >= p.rank_from && rank <= p.rank_to);
    return t ? t.amount : 0;
  };
  const poolOf = (prizes) => round2(prizes.reduce((n, p) => n + p.amount * (p.rank_to - p.rank_from + 1), 0));
  const statusOf = (c, now = Date.now()) => (now < new Date(c.starts_at).getTime() ? 'upcoming' : now >= new Date(c.ends_at).getTime() ? 'ended' : 'live');

  // Telegram message to a winner. Never throws: a blocked user must not stop the payout.
  async function tell(row, chatId, text) {
    try {
      await fetch(`https://api.telegram.org/bot${row.token}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown', disable_web_page_preview: true }),
      });
    } catch (e) { /* ignore */ }
  }

  function wrapMini(handler) {
    return async (req, res) => {
      const a = miniAuth(req, res); if (!a) return;
      try {
        res.set('Cache-Control', 'no-store');
        await handler(req, res, a);
      } catch (err) {
        if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
        console.error('[contest] mini error:', err.message || err);
        res.status(500).json({ error: 'Could not load. Please try again.' });
      }
    };
  }
  function wrapAdmin(handler) {
    return [requireAdmin, async (req, res) => {
      try { await handler(req, res); }
      catch (err) {
        if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
        const missing = err && (err.code === 'PGRST202' || err.code === '42P01' || /ic_(contests|prizes|milestones|awards|leaderboard|my_stats|claim_milestone|pay_ranks)/.test(err.message || ''));
        console.error('[contest] admin error:', err.message || err);
        res.status(500).json({ error: missing ? 'The contest is not set up yet. Run invite-contest.sql in Supabase.' : (err.message || 'Something went wrong.') });
      }
    }];
  }

  // ------------------------------------------------------------ mini app: the page data
  app.get('/api/mini/:botId/contest', wrapMini(async (req, res, a) => {
    const row = a.entry.row;
    const contest = await latestContest(row.id);
    if (!contest) return res.json({ contest: null });

    const now = Date.now();
    const status = statusOf(contest, now);
    const { prizes, milestones } = await loadParts(contest.id);
    const week = req.query.range === 'week';
    const from = week ? new Date(Math.max(new Date(contest.starts_at).getTime(), now - 7 * DAY_MS)) : new Date(contest.starts_at);
    const to = new Date(contest.ends_at);
    const myId = a.user.id;

    const [board, mine, mineAll, awards, who] = await Promise.all([
      db.rpc('ic_leaderboard', { p_bot_id: row.id, p_from: from.toISOString(), p_to: to.toISOString(), p_limit: BOARD_SIZE }),
      db.rpc('ic_my_stats', { p_bot_id: row.id, p_tg: myId, p_from: from.toISOString(), p_to: to.toISOString() }),
      week ? db.rpc('ic_my_stats', { p_bot_id: row.id, p_tg: myId, p_from: new Date(contest.starts_at).toISOString(), p_to: to.toISOString() }) : null,
      db.from('ic_awards').select('kind,ref,amount').eq('contest_id', contest.id).eq('telegram_id', myId),
      db.from('bot_users').select('referral_code').eq('bot_id', row.id).eq('telegram_id', myId).maybeSingle(),
    ]);
    for (const r of [board, mine, mineAll, awards, who]) if (r && r.error) throw r.error;

    const rows = board.data || [];
    const m = (mine.data && mine.data[0]) || { invited: 0, valid: 0, my_rank: null };
    const all = week ? ((mineAll.data && mineAll.data[0]) || { valid: 0 }) : m; // milestones always use the whole contest
    const validAll = num(all.valid);
    const myRank = m.my_rank == null ? null : Number(m.my_rank);
    const claimed = new Set((awards.data || []).filter((x) => x.kind === 'milestone').map((x) => x.ref));
    const myRankAward = (awards.data || []).find((x) => x.kind === 'rank');

    const leaderboard = rows.map((r, i) => ({
      rank: i + 1,
      name: publicName(r),
      valid: num(r.valid),
      prize: week ? 0 : (num(r.valid) >= contest.min_invites_for_prize ? prizeFor(prizes, i + 1) : 0),
      me: r.telegram_id === myId,
    }));

    // How many more valid invites to move up one place (a tie is lost by whoever reached the number last)
    let hint = null;
    if (!week && status === 'live') {
      if (myRank === 1) hint = { type: 'first' };
      else if (myRank && myRank <= BOARD_SIZE) {
        const above = rows[myRank - 2];
        if (above) hint = { type: 'rank', need: Math.max(1, num(above.valid) - num(m.valid) + 1), rank: myRank - 1 };
      } else if (!myRank) {
        // not on the board yet: one valid invite is enough while the board has room, otherwise beat the last place
        const full = rows.length >= BOARD_SIZE;
        hint = { type: 'enter', need: full ? num(rows[rows.length - 1].valid) + 1 : 1 };
      }
    }

    const nextMs = milestones.find((x) => validAll < x.target) || null;
    const link = who.data && who.data.referral_code && row.bot_username ? `https://t.me/${row.bot_username}?start=${who.data.referral_code}` : null;
    const estPrize = !week && myRank && num(m.valid) >= contest.min_invites_for_prize ? prizeFor(prizes, myRank) : 0;

    res.json({
      now,
      range: week ? 'week' : 'all',
      contest: {
        id: contest.id, title: contest.title, status,
        starts_at: contest.starts_at, ends_at: contest.ends_at,
        min_invites_for_prize: contest.min_invites_for_prize,
        paid: !!contest.paid_at,
        pool: poolOf(prizes),
        prizes,
        claim_until: new Date(new Date(contest.ends_at).getTime() + 7 * DAY_MS).toISOString(),
      },
      me: {
        invited: num(m.invited), valid: num(m.valid), valid_all: validAll,
        rank: myRank, est_prize: estPrize, hint, link,
        rank_prize_paid: myRankAward ? num(myRankAward.amount) : 0,
      },
      milestones: milestones.map((x) => ({
        target: x.target, reward: x.reward, label: x.label,
        reached: validAll >= x.target, claimed: claimed.has(x.target),
      })),
      milestones_total: round2(milestones.reduce((n, x) => n + x.reward, 0)),
      milestones_earned: round2(milestones.filter((x) => claimed.has(x.target)).reduce((n, x) => n + x.reward, 0)),
      next_milestone: nextMs ? { target: nextMs.target, reward: nextMs.reward, left: nextMs.target - validAll } : null,
      leaderboard,
    });
  }));

  app.post('/api/mini/:botId/contest/claim', wrapMini(async (req, res, a) => {
    const row = a.entry.row;
    const target = Number((req.body || {}).target);
    if (!Number.isInteger(target) || target < 1) throw new HttpError(400, 'Choose a milestone.');
    const contest = await latestContest(row.id);
    if (!contest) throw new HttpError(404, 'There is no contest right now.');

    const { data, error } = await db.rpc('ic_claim_milestone', { p_contest: contest.id, p_tg: a.user.id, p_target: target });
    if (error) throw error;
    const r = Array.isArray(data) ? data[0] : data;
    if (!r || !r.o_credited) {
      const why = {
        not_reached: 'You have not reached this milestone yet.',
        already: 'You already claimed this reward.',
        closed: 'The time to claim rewards for this contest is over.',
        not_started: 'The contest has not started yet.',
        no_milestone: 'This milestone no longer exists.',
        no_contest: 'There is no contest right now.',
        no_user: 'Your account was not found. Open the bot and send /start.',
      }[r && r.o_reason] || 'Could not claim. Please try again.';
      throw new HttpError(409, why);
    }
    res.json({ ok: true, amount: num(r.o_amount), balance: num(r.o_balance) });
  }));

  // ------------------------------------------------------------ admin
  app.get('/api/admin/contest', ...wrapAdmin(async (req, res) => {
    const botId = Number(req.query.bot_id);
    if (!Number.isInteger(botId) || botId <= 0) throw new HttpError(400, 'Choose a bot.');
    const { data, error } = await db.from('ic_contests').select('*').eq('bot_id', botId).order('id', { ascending: false }).limit(20);
    if (error) throw error;
    const out = [];
    for (const c of data || []) {
      const parts = await loadParts(c.id);
      out.push({ ...c, status: statusOf(c), pool: poolOf(parts.prizes), ...parts });
    }
    res.json(out);
  }));

  function readTiers(b) {
    const prizes = Array.isArray(b.prizes) ? b.prizes : [];
    if (prizes.length > MAX_TIERS) throw new HttpError(400, `At most ${MAX_TIERS} prize rows.`);
    const out = prizes.map((p, i) => {
      const from = Number(p.rank_from); const to = Number(p.rank_to); const amount = round2(p.amount);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > 1000) throw new HttpError(400, `Prize row ${i + 1}: check the ranks.`);
      if (!(amount > 0) || amount > 10000000) throw new HttpError(400, `Prize row ${i + 1}: enter an amount above 0.`);
      return { rank_from: from, rank_to: to, amount };
    }).sort((x, y) => x.rank_from - y.rank_from);
    for (let i = 1; i < out.length; i++) if (out[i].rank_from <= out[i - 1].rank_to) throw new HttpError(400, 'Prize rows overlap. Each rank can only have one prize.');
    return out;
  }
  function readMilestones(b) {
    const list = Array.isArray(b.milestones) ? b.milestones : [];
    if (list.length > MAX_MILESTONES) throw new HttpError(400, `At most ${MAX_MILESTONES} milestones.`);
    const seen = new Set();
    return list.map((m, i) => {
      const target = Number(m.target); const reward = round2(m.reward);
      if (!Number.isInteger(target) || target < 1 || target > 100000) throw new HttpError(400, `Milestone ${i + 1}: check the number of invites.`);
      if (!(reward > 0) || reward > 10000000) throw new HttpError(400, `Milestone ${i + 1}: enter a reward above 0.`);
      if (seen.has(target)) throw new HttpError(400, `Two milestones have the same number of invites (${target}).`);
      seen.add(target);
      return { target, reward, label: String(m.label || '').trim().slice(0, 40) || null };
    }).sort((x, y) => x.target - y.target);
  }

  app.put('/api/admin/contest', ...wrapAdmin(async (req, res) => {
    const b = req.body || {};
    const botId = Number(b.bot_id);
    if (!Number.isInteger(botId) || botId <= 0) throw new HttpError(400, 'Choose a bot.');
    const starts = new Date(b.starts_at); const ends = new Date(b.ends_at);
    if (Number.isNaN(starts.getTime()) || Number.isNaN(ends.getTime())) throw new HttpError(400, 'Check the start and end time.');
    if (ends <= starts) throw new HttpError(400, 'The end must be after the start.');
    const title = String(b.title || '').trim().slice(0, 60) || 'Invite and win';
    const minInv = Math.round(Number(b.min_invites_for_prize) || 1);
    if (minInv < 1 || minInv > 1000) throw new HttpError(400, 'Minimum invites for a prize must be 1 or more.');
    const prizes = readTiers(b); const milestones = readMilestones(b);

    let id = b.id ? Number(b.id) : null;
    if (id) {
      const { data: cur, error } = await db.from('ic_contests').select('*').eq('id', id).eq('bot_id', botId).maybeSingle();
      if (error) throw error;
      if (!cur) throw new HttpError(404, 'Contest not found.');
      if (cur.paid_at) throw new HttpError(409, 'The prizes were already paid. This contest can no longer be changed.');
      const { error: e2 } = await db.from('ic_contests').update({
        title, starts_at: starts.toISOString(), ends_at: ends.toISOString(), min_invites_for_prize: minInv, is_active: b.is_active !== false,
      }).eq('id', id);
      if (e2) throw e2;
    } else {
      const { data, error } = await db.from('ic_contests').insert({
        bot_id: botId, title, starts_at: starts.toISOString(), ends_at: ends.toISOString(), min_invites_for_prize: minInv, is_active: b.is_active !== false,
      }).select().single();
      if (error) throw error;
      id = data.id;
    }

    // Replace the rows. Milestone rewards already claimed are kept in ic_awards, so changing a row never pays or takes back anything.
    let r = await db.from('ic_prizes').delete().eq('contest_id', id); if (r.error) throw r.error;
    r = await db.from('ic_milestones').delete().eq('contest_id', id); if (r.error) throw r.error;
    if (prizes.length) { r = await db.from('ic_prizes').insert(prizes.map((p) => ({ ...p, contest_id: id }))); if (r.error) throw r.error; }
    if (milestones.length) { r = await db.from('ic_milestones').insert(milestones.map((m) => ({ ...m, contest_id: id }))); if (r.error) throw r.error; }
    res.json({ ok: true, id });
  }));

  app.get('/api/admin/contest/top', ...wrapAdmin(async (req, res) => {
    const id = Number(req.query.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Bad id.');
    const { data: c, error } = await db.from('ic_contests').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    if (!c) throw new HttpError(404, 'Contest not found.');
    const { prizes } = await loadParts(id);
    const { data, error: e2 } = await db.rpc('ic_leaderboard', { p_bot_id: c.bot_id, p_from: c.starts_at, p_to: c.ends_at, p_limit: 30 });
    if (e2) throw e2;
    res.json((data || []).map((r, i) => ({
      rank: i + 1, telegram_id: r.telegram_id, username: r.username || null, first_name: r.first_name || null,
      invited: num(r.invited), valid: num(r.valid),
      prize: num(r.valid) >= c.min_invites_for_prize ? prizeFor(prizes, i + 1) : 0,
    })));
  }));

  // Pays the rank prizes (once) and tells the winners. Used by the admin button and by the automatic timer below.
  async function payAndTell(id) {
    const { data, error } = await db.rpc('ic_pay_ranks', { p_contest: id });
    if (error) throw error;
    const r = Array.isArray(data) ? data[0] : data;
    if (!r || r.o_reason) return { ok: false, reason: r && r.o_reason };
    // Tell the winners (best effort)
    const { data: c } = await db.from('ic_contests').select('bot_id,title').eq('id', id).maybeSingle();
    const entry = c ? registry.get(Number(c.bot_id)) : null;
    if (entry) {
      const { data: won } = await db.from('ic_awards').select('telegram_id,ref,amount').eq('contest_id', id).eq('kind', 'rank').order('ref');
      for (const w of won || []) {
        await tell(entry.row, w.telegram_id,
          `*${c.title}*\nThe contest has ended. You finished number *${w.ref}* and won *${num(w.amount).toLocaleString('en-US')} ETB*. It was added to your bonus balance.`);
      }
    }
    return { ok: true, paid: r.o_paid, total: num(r.o_total) };
  }

  app.post('/api/admin/contest/pay-prizes', ...wrapAdmin(async (req, res) => {
    const id = Number((req.body || {}).id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Bad id.');
    const r = await payAndTell(id);
    if (!r.ok) {
      const why = {
        not_ended: 'The contest has not ended yet.',
        already_paid: 'The prizes were already paid.',
        no_contest: 'Contest not found.',
      }[r.reason] || 'Could not pay the prizes.';
      throw new HttpError(409, why);
    }
    res.json({ ok: true, paid: r.paid, total: r.total });
  }));

  // Automatic payout: every 5 minutes, any contest that has ended and is not paid yet gets its rank prizes credited.
  // ic_pay_ranks is safe to call twice (it pays nothing the second time), so two servers can never double pay.
  let paying = false;
  async function autoPay() {
    if (paying) return;
    paying = true;
    try {
      const { data, error } = await db.from('ic_contests').select('id').eq('is_active', true).is('paid_at', null).lte('ends_at', new Date().toISOString());
      if (error) { if (error.code !== '42P01' && error.code !== 'PGRST205') console.error('[contest] auto-pay error:', error.message); return; }
      for (const c of data || []) {
        try { const r = await payAndTell(c.id); if (r.ok) console.log(`[contest] paid ${r.paid} winners, ${r.total} ETB (contest ${c.id})`); }
        catch (e) { console.error(`[contest] auto-pay contest ${c.id}:`, e.message || e); }
      }
    } finally { paying = false; }
  }
  const payTimer = setInterval(autoPay, 5 * 60_000);
  if (payTimer.unref) payTimer.unref();
  setTimeout(autoPay, 20_000);

  app.post('/api/admin/contest/delete', ...wrapAdmin(async (req, res) => {
    const id = Number((req.body || {}).id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Bad id.');
    const { data: c, error } = await db.from('ic_contests').select('id,paid_at').eq('id', id).maybeSingle();
    if (error) throw error;
    if (!c) throw new HttpError(404, 'Contest not found.');
    const { count } = await db.from('ic_awards').select('id', { count: 'exact', head: true }).eq('contest_id', id);
    if (c.paid_at || (count || 0) > 0) throw new HttpError(409, 'Rewards were already paid for this contest. Turn it off instead of deleting it.');
    const { error: e2 } = await db.from('ic_contests').delete().eq('id', id);
    if (e2) throw e2;
    res.json({ ok: true });
  }));
};
