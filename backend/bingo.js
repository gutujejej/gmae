// Bingo game engine, wallet, deposit & withdrawal routes.
// Mounted from server.js — see bottom of this file for `module.exports`.
//
// Design notes:
// - Rounds and ball-calling live entirely on the server (setInterval per
//   active round). Clients only ever read state and submit "I have bingo" —
//   the server independently re-checks the claim against its own called
//   list before paying out, so a modified client can't fake a win.
// - Each bot has at most one OPEN round per stake at a time (waiting or
//   playing); new joiners land in the open one, or a fresh one is created.

const crypto = require('crypto');

const COLS = { B: [1, 15], I: [16, 30], N: [31, 45], G: [46, 60], O: [61, 75] };
const COL_KEYS = ['B', 'I', 'N', 'G', 'O'];
const JOIN_WINDOW_MS = 20_000;   // how long a room stays "waiting" for players
const CALL_INTERVAL_MS = 4_000;  // gap between ball calls once playing
const MAX_CARDS = 100;           // card picker size (1..100)

function shuffledRange(min, max) {
  const arr = [];
  for (let i = min; i <= max; i++) arr.push(i);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Deterministic card for a given card_no so every player who picks the same
// number in the SAME round would (in principle) get the same card, but each
// round reshuffles, so cards differ round to round.
function generateCardNumbers() {
  const cols = COL_KEYS.map((k) => shuffledRange(COLS[k][0], COLS[k][1]).slice(0, 5));
  const flat = [];
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      flat.push(r === 2 && c === 2 ? 0 : cols[c][r]); // center = FREE = 0
    }
  }
  return flat;
}

function checkWin(numbers, marked) {
  const at = (r, c) => marked[r * 5 + c];
  for (let r = 0; r < 5; r++) if ([0, 1, 2, 3, 4].every((c) => at(r, c))) return true;
  for (let c = 0; c < 5; c++) if ([0, 1, 2, 3, 4].every((r) => at(r, c))) return true;
  if ([0, 1, 2, 3, 4].every((i) => at(i, i))) return true;
  if ([0, 1, 2, 3, 4].every((i) => at(i, 4 - i))) return true;
  return false;
}

function colOf(n) {
  for (const k of COL_KEYS) if (n >= COLS[k][0] && n <= COLS[k][1]) return k;
  return null;
}

module.exports = function attachBingo(app, db, { requireAdmin, miniAuth, mainMenuFor, sendMessage }) {
  // ---- in-memory round timers, keyed by round id ----
  const timers = new Map(); // roundId -> intervalHandle

  function stopTimer(roundId) {
    const h = timers.get(roundId);
    if (h) { clearInterval(h); timers.delete(roundId); }
  }

  async function getOpenRound(botId, stake) {
    const { data, error } = await db.from('bingo_rounds')
      .select('*').eq('bot_id', botId).eq('stake', stake)
      .in('status', ['waiting', 'playing']).order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    return data;
  }

  // The most recent round that finished with a winner in the last few
  // seconds. Used to show every player the winner announcement.
  const RESULT_WINDOW_MS = 10_000;
  async function getRecentFinishedRound(botId, stake) {
    const since = new Date(Date.now() - RESULT_WINDOW_MS).toISOString();
    const { data, error } = await db.from('bingo_rounds')
      .select('*').eq('bot_id', botId).eq('stake', stake).eq('status', 'finished')
      .not('winner_telegram_id', 'is', null).gte('finished_at', since)
      .order('finished_at', { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    return data;
  }

  async function createRound(botId, stake) {
    const { data, error } = await db.from('bingo_rounds')
      .insert({ bot_id: botId, stake, status: 'waiting' }).select().single();
    if (error) throw error;
    scheduleStart(data.id);
    return data;
  }

  function scheduleStart(roundId) {
    setTimeout(() => startRound(roundId).catch(console.error), JOIN_WINDOW_MS);
  }

  async function startRound(roundId) {
    const { data: round } = await db.from('bingo_rounds').select('*').eq('id', roundId).maybeSingle();
    if (!round || round.status !== 'waiting') return;

    const { count } = await db.from('bingo_cards')
      .select('id', { count: 'exact', head: true }).eq('round_id', roundId);

    if (!count) {
      // nobody joined — just close it quietly, no money moved
      await db.from('bingo_rounds').update({ status: 'finished', finished_at: new Date().toISOString() }).eq('id', roundId);
      return;
    }

    await db.from('bingo_rounds').update({ status: 'playing', started_at: new Date().toISOString() }).eq('id', roundId);

    const bag = shuffledRange(1, 75);
    let idx = 0;

    const handle = setInterval(async () => {
      try {
        const { data: r } = await db.from('bingo_rounds').select('*').eq('id', roundId).maybeSingle();
        if (!r || r.status !== 'playing') { stopTimer(roundId); return; }

        if (idx >= bag.length) { stopTimer(roundId); return; } // ran out of balls, nobody won (rare)
        const n = bag[idx++];
        const called = [...r.called_numbers, n];
        await db.from('bingo_rounds').update({ called_numbers: called }).eq('id', roundId);

        // auto-mark this number on every card in the round, and look for a win
        const { data: cards } = await db.from('bingo_cards').select('*').eq('round_id', roundId);
        const winners = [];
        for (const card of cards) {
          const pos = card.numbers.indexOf(n);
          let marked = card.marked;
          if (pos !== -1) {
            marked = [...card.marked];
            marked[pos] = true;
            await db.from('bingo_cards').update({ marked }).eq('id', card.id);
          }
          // Judge from the server's own called list, same as the manual claim.
          const calledSet = new Set(called);
          const serverMarked = card.numbers.map((x) => x === 0 || calledSet.has(x));
          if (checkWin(card.numbers, serverMarked)) winners.push(card);
        }

        if (winners.length) {
          // If two cards complete on the same ball, one is picked at random.
          const winner = winners[crypto.randomInt(winners.length)];
          stopTimer(roundId); // stop first so no further ball is called
          await settleWin(r, cards.length, winner);
        }
      } catch (err) {
        console.error('bingo call tick error:', err);
      }
    }, CALL_INTERVAL_MS);

    timers.set(roundId, handle);
  }

  // Ends a round after a winner is confirmed: pays out, marks finished.
  // Returns true only if THIS call finished the round. The update is
  // conditional on status = 'playing', so if the auto-caller and a manual
  // claim race, exactly one of them pays out.
  async function finishRound(round, winnerTelegramId, winAmount) {
    stopTimer(round.id);
    const { data: updated } = await db.from('bingo_rounds').update({
      status: 'finished', winner_telegram_id: winnerTelegramId, finished_at: new Date().toISOString(),
    }).eq('id', round.id).eq('status', 'playing').select('id');
    if (!updated || !updated.length) return false;
    await db.rpc('bingo_payout', { p_bot_id: round.bot_id, p_telegram_id: winnerTelegramId, p_amount: winAmount });
    return true;
  }

  // Pays out and finishes a round for a given winning card.
  async function settleWin(round, playerCount, card) {
    const { data: botRow } = await db.from('bots').select('bingo_payout_pct').eq('id', round.bot_id).maybeSingle();
    const pool = Number(round.stake) * playerCount;
    const payoutPct = Number((botRow && botRow.bingo_payout_pct) ?? 80) / 100;
    const winAmount = Math.floor(pool * payoutPct);

    const finished = await finishRound(round, card.telegram_id, winAmount);
    if (finished) await db.from('bingo_cards').update({ won: true }).eq('id', card.id);
    return { finished, winAmount };
  }

  // Winner details for the announcement: Telegram username + winning card #.
  async function winnerInfo(round) {
    if (!round || !round.winner_telegram_id) return null;
    const [{ data: u }, { data: c }] = await Promise.all([
      db.from('bot_users').select('username,first_name,display_name')
        .eq('bot_id', round.bot_id).eq('telegram_id', round.winner_telegram_id).maybeSingle(),
      db.from('bingo_cards').select('card_no')
        .eq('round_id', round.id).eq('telegram_id', round.winner_telegram_id).maybeSingle(),
    ]);
    return {
      telegramId: round.winner_telegram_id,
      username: u && !u.display_name && u.username ? '@' + u.username : null,
      name: (u && (u.display_name || u.first_name)) || null,
      cardNo: c ? c.card_no : null,
    };
  }

  /* ================================================================ */
  /* Mini App API — bingo                                              */
  /* ================================================================ */

  // Current state for the game screen: room info, my card (if joined), called numbers.
  app.get('/api/mini/:botId/bingo/state', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const bot = a.entry.row;
      const stake = Number(req.query.stake) || (bot.bingo_stakes && bot.bingo_stakes[0]) || 10;

      const { data: user } = await db.from('bot_users').select('game_balance,balance,aviator_bonus')
        .eq('bot_id', bot.id).eq('telegram_id', a.user.id).maybeSingle();

      let round = await getOpenRound(bot.id, stake);
      let myCard = null;
      if (round) {
        const { data } = await db.from('bingo_cards').select('*')
          .eq('round_id', round.id).eq('telegram_id', a.user.id).maybeSingle();
        myCard = data || null;
      }

      const { count: playerCount } = round
        ? await db.from('bingo_cards').select('id', { count: 'exact', head: true }).eq('round_id', round.id)
        : { count: 0 };

      const { count: soldCount } = round
        ? await db.from('bingo_cards').select('id', { count: 'exact', head: true }).eq('round_id', round.id)
        : { count: 0 };

      // A round that just ended with a winner: everyone polling this stake
      // gets the winner's username + card so the client can show it for 3s.
      let result = null;
      const justFinished = await getRecentFinishedRound(bot.id, stake);
      if (justFinished) {
        const w = await winnerInfo(justFinished);
        const { count: finishedPlayers } = await db.from('bingo_cards')
          .select('id', { count: 'exact', head: true }).eq('round_id', justFinished.id);
        const pct = Number(bot.bingo_payout_pct ?? 80) / 100;
        result = {
          roundId: justFinished.id,
          finishedAt: justFinished.finished_at,
          winner: w,
          prize: Math.floor(Number(justFinished.stake) * (finishedPlayers || 0) * pct),
          lastNumbers: justFinished.called_numbers.slice(-1),
        };
      }

      res.set('Cache-Control', 'no-store');
      res.json({
        result,
        name: bot.bingo_name || 'Bingo',
        bingoOnly: bot.bot_type === 'bingoonly',
        stakes: bot.bingo_stakes || [10, 20, 50, 100],
        stake,
        balance: Number((user && user.game_balance) || 0) + Number((user && user.balance) || 0) + Number((user && user.aviator_bonus) || 0),
        round: round ? {
          id: round.id,
          status: round.status,
          calledNumbers: round.called_numbers,
          players: playerCount || 0,
          sold: soldCount || 0,
          pool: Number(round.stake) * (playerCount || 0),
          winnerTelegramId: round.winner_telegram_id || null,
          startsAt: round.created_at ? new Date(new Date(round.created_at).getTime() + JOIN_WINDOW_MS).toISOString() : null,
        } : null,
        serverNow: Date.now(),
        myCard: myCard ? {
          cardNo: myCard.card_no,
          numbers: myCard.numbers,
          marked: myCard.marked,
          won: myCard.won,
        } : null,
        maxCards: MAX_CARDS,
      });
    } catch (err) {
      console.error('bingo state error:', err);
      res.status(500).json({ error: 'Could not load bingo. Please try again.' });
    }
  });

  // Which card numbers are already taken in the currently open round for a stake.
  app.get('/api/mini/:botId/bingo/taken-cards', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const stake = Number(req.query.stake) || 10;
      const round = await getOpenRound(a.entry.row.id, stake);
      if (!round) return res.json({ taken: [] });
      const { data } = await db.from('bingo_cards').select('card_no').eq('round_id', round.id);
      res.set('Cache-Control', 'no-store');
      res.json({ taken: (data || []).map((c) => c.card_no) });
    } catch (err) {
      console.error('bingo taken-cards error:', err);
      res.status(500).json({ error: 'Could not load. Please try again.' });
    }
  });

  // Join a round with a chosen card number. Debits game_balance atomically.
  app.post('/api/mini/:botId/bingo/join', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const bot = a.entry.row;
      const stake = Number((req.body || {}).stake);
      const cardNo = Number((req.body || {}).cardNo);
      if (!stake || !cardNo || cardNo < 1 || cardNo > MAX_CARDS) {
        return res.status(400).json({ error: 'Invalid stake or card number.' });
      }
      if (bot.bingo_enabled === false) return res.status(403).json({ error: 'Bingo is currently unavailable.' });

      let round = await getOpenRound(bot.id, stake);
      if (!round) round = await createRound(bot.id, stake);
      if (round.status !== 'waiting') {
        return res.status(409).json({ error: 'This round already started. Please wait for the next one.' });
      }

      const { data: existing } = await db.from('bingo_cards')
        .select('id').eq('round_id', round.id).eq('telegram_id', a.user.id).maybeSingle();
      if (existing) return res.status(409).json({ error: 'You already joined this round.' });

      const { data: taken } = await db.from('bingo_cards')
        .select('id').eq('round_id', round.id).eq('card_no', cardNo).maybeSingle();
      if (taken) return res.status(409).json({ error: 'That card was just taken. Pick another.' });

      // Bonus money is playable: if the game wallet can't cover the stake, move just the
      // shortfall over first - from the Aviator bonus, then from the registration bonus.
      const { data: wallet } = await db.from('bot_users').select('balance,game_balance,aviator_bonus')
        .eq('bot_id', bot.id).eq('telegram_id', a.user.id).maybeSingle();
      if (wallet) {
        const r2 = (n) => Math.round(Number(n) * 100) / 100;
        const reg = r2(wallet.balance || 0), av = r2(wallet.aviator_bonus || 0), gb = r2(wallet.game_balance || 0);
        const shortfall = r2(stake - gb);
        if (shortfall > 0 && reg + av >= shortfall) {
          const fromAv = Math.min(av, shortfall), fromReg = r2(shortfall - fromAv);
          let q = db.from('bot_users')
            .update(fromAv > 0 ? { balance: r2(reg - fromReg), aviator_bonus: r2(av - fromAv), game_balance: r2(gb + shortfall) }
                               : { balance: r2(reg - fromReg), game_balance: r2(gb + shortfall) })
            .eq('bot_id', bot.id).eq('telegram_id', a.user.id).eq('game_balance', wallet.game_balance).eq('balance', wallet.balance);
          if (fromAv > 0) q = q.eq('aviator_bonus', wallet.aviator_bonus);
          await q;   // compare-and-set: a double tap cannot move the same bonus twice
        }
      }

      const { data: joinResult, error: joinErr } = await db.rpc('bingo_join', {
        p_bot_id: bot.id, p_telegram_id: a.user.id, p_amount: stake,
      });
      if (joinErr) throw joinErr;
      const jr = Array.isArray(joinResult) ? joinResult[0] : joinResult;
      if (!jr.ok) return res.status(402).json({ error: 'Insufficient balance. Please deposit first.' });

      const numbers = generateCardNumbers();
      const marked = numbers.map((n) => n === 0); // FREE cell pre-marked
      const { error: cardErr } = await db.from('bingo_cards').insert({
        round_id: round.id, telegram_id: a.user.id, card_no: cardNo, numbers, marked,
      });
      if (cardErr) {
        // roll back the debit if the card insert failed (e.g. race on card_no)
        await db.rpc('bingo_payout', { p_bot_id: bot.id, p_telegram_id: a.user.id, p_amount: stake });
        throw cardErr;
      }

      const { data: after } = await db.from('bot_users').select('balance,game_balance,aviator_bonus')
        .eq('bot_id', bot.id).eq('telegram_id', a.user.id).maybeSingle();
      const playable = after ? Number(after.balance) + Number(after.game_balance) + Number(after.aviator_bonus || 0) : Number(jr.new_balance);

      res.json({ ok: true, roundId: round.id, joinsInSeconds: JOIN_WINDOW_MS / 1000, newBalance: playable });
    } catch (err) {
      console.error('bingo join error:', err);
      res.status(500).json({ error: 'Could not join. Please try again.' });
    }
  });

  // Claim BINGO. Server independently verifies the win against its own
  // called-numbers list before paying out — never trusts the client's claim.
  app.post('/api/mini/:botId/bingo/claim', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const bot = a.entry.row;
      const roundId = Number((req.body || {}).roundId);
      const { data: round } = await db.from('bingo_rounds').select('*').eq('id', roundId).maybeSingle();
      if (!round || round.bot_id !== bot.id) return res.status(404).json({ error: 'Round not found.' });
      if (round.status !== 'playing') return res.status(409).json({ error: 'This round is not active.' });

      const { data: card } = await db.from('bingo_cards').select('*')
        .eq('round_id', roundId).eq('telegram_id', a.user.id).maybeSingle();
      if (!card) return res.status(404).json({ error: 'You do not have a card in this round.' });
      if (card.won) return res.status(409).json({ error: 'Already claimed.' });

      // Re-derive "marked" strictly from the server's own called list —
      // never trust card.marked in case of any client/server drift.
      const calledSet = new Set(round.called_numbers);
      const serverMarked = card.numbers.map((n) => n === 0 || calledSet.has(n));
      if (!checkWin(card.numbers, serverMarked)) {
        return res.status(400).json({ error: 'No valid line yet.' });
      }

      // First valid claim wins the whole pool for this round.
      const { count: playerCount } = await db.from('bingo_cards')
        .select('id', { count: 'exact', head: true }).eq('round_id', roundId);
      const { finished, winAmount } = await settleWin(round, playerCount || 0, card);
      if (!finished) return res.status(409).json({ error: 'This round already ended.' });

      res.json({ ok: true, winAmount });
    } catch (err) {
      console.error('bingo claim error:', err);
      res.status(500).json({ error: 'Could not process claim. Please try again.' });
    }
  });

  /* ================================================================ */
  /* Mini App API — leaderboard + player profile (premium page)         */
  /* ================================================================ */

  // Weekly leaderboard: most bingo games played in the last 7 days.
  app.get('/api/mini/:botId/bingo/leaderboard', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const bot = a.entry.row;
      const { data: rows, error } = await db.rpc('bingo_leaderboard', { p_bot_id: bot.id, p_days: 7, p_limit: 1000 });
      if (error) throw error;
      const list = rows || [];
      const top = list.slice(0, 10);
      const names = {};
      if (top.length) {
        const { data: us } = await db.from('bot_users').select('telegram_id,username,first_name,display_name')
          .eq('bot_id', bot.id).in('telegram_id', top.map((r) => r.telegram_id));
        for (const u of us || []) names[u.telegram_id] = u.display_name || u.first_name || u.username || 'Player';
      }
      const idx = list.findIndex((r) => String(r.telegram_id) === String(a.user.id));
      res.set('Cache-Control', 'no-store');
      res.json({
        prizes: Array.isArray(bot.weekly_prizes) ? bot.weekly_prizes : [],
        top: top.map((r, i) => ({ rank: i + 1, name: names[r.telegram_id] || 'Player', games: Number(r.games), wins: Number(r.wins) })),
        me: { rank: idx >= 0 ? idx + 1 : null, games: idx >= 0 ? Number(list[idx].games) : 0 },
      });
    } catch (err) {
      console.error('bingo leaderboard error:', err);
      res.status(500).json({ error: 'Could not load the leaderboard.' });
    }
  });

  // The player's own name and bingo totals.
  app.get('/api/mini/:botId/bingo/me', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const bot = a.entry.row;
      const { data: u } = await db.from('bot_users').select('username,first_name,display_name')
        .eq('bot_id', bot.id).eq('telegram_id', a.user.id).maybeSingle();
      const { data: st } = await db.rpc('bingo_player_stats', { p_bot_id: bot.id, p_telegram_id: a.user.id });
      const s = Array.isArray(st) ? st[0] : st;
      res.set('Cache-Control', 'no-store');
      res.json({
        telegramId: a.user.id,
        name: (u && (u.display_name || u.first_name || u.username)) || a.user.first_name || 'Player',
        username: (u && u.username) || null,
        games: Number((s && s.games) || 0),
        wins: Number((s && s.wins) || 0),
      });
    } catch (err) {
      console.error('bingo me error:', err);
      res.status(500).json({ error: 'Could not load your profile.' });
    }
  });

  /* ================================================================ */
  /* Mini App API — wallet: deposit / withdraw                         */
  /* ================================================================ */

  app.get('/api/mini/:botId/wallet', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const bot = a.entry.row;
      const { data: user } = await db.from('bot_users')
        .select('game_balance,lifetime_deposit,balance,aviator_bonus').eq('bot_id', bot.id).eq('telegram_id', a.user.id).maybeSingle();
      res.set('Cache-Control', 'no-store');
      res.json({
        gameBalance: Number((user && user.game_balance) || 0),
        bonusBalance: Number((user && user.balance) || 0) + Number((user && user.aviator_bonus) || 0),
        lifetimeDeposit: Number((user && user.lifetime_deposit) || 0),
        withdrawMinDeposit: Number(bot.withdraw_min_deposit || 100),
        canWithdraw: Number((user && user.lifetime_deposit) || 0) >= Number(bot.withdraw_min_deposit || 100),
        depositPhone: bot.deposit_phone || '0930008319',
      });
    } catch (err) {
      console.error('wallet state error:', err);
      res.status(500).json({ error: 'Could not load wallet.' });
    }
  });

  // Move bonus balance into the game wallet (bonus money is playable per spec).
  app.post('/api/mini/:botId/wallet/use-bonus', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const bot = a.entry.row;
      const amount = Number((req.body || {}).amount);
      if (!(amount > 0)) return res.status(400).json({ error: 'Invalid amount.' });

      const { data: user } = await db.from('bot_users').select('balance,game_balance')
        .eq('bot_id', bot.id).eq('telegram_id', a.user.id).maybeSingle();
      if (!user || Number(user.balance) < amount) {
        return res.status(402).json({ error: 'Insufficient bonus balance.' });
      }
      const { error } = await db.from('bot_users').update({
        balance: Number(user.balance) - amount,
        game_balance: Number(user.game_balance) + amount,
      }).eq('bot_id', bot.id).eq('telegram_id', a.user.id);
      if (error) throw error;

      res.json({ ok: true });
    } catch (err) {
      console.error('use-bonus error:', err);
      res.status(500).json({ error: 'Could not transfer. Please try again.' });
    }
  });

  return { checkWin, generateCardNumbers, colOf };
};
