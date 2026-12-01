// Lets bonus money be played in EVERY game.
//
// Two bonus balances exist on bot_users:
//   balance        = registration / first-deposit / promoter / Bingo-cashback bonus
//   aviator_bonus  = Aviator cashback + Aviator coupons (Aviator spends it itself, as a free bet)
//
// Bingo has always moved the missing part of a stake from the bonus into the Games wallet just before the bet.
// This is the same rule, shared by Aviator, Keno, Mines, Coinflip, Sports and Bingo.
//   - Aviator calls coverStake(db, bot, tg, amount - aviatorBonus)  -> only the registration bonus is used (Aviator
//     spends its own aviator_bonus first, inside the database).
//   - Every other game calls coverStake(db, bot, tg, stake, { aviatorBonus: true }) -> the Aviator bonus is used
//     first, then the registration bonus. So the Aviator bonus can be played in every game.
//
// The move is a compare-and-set (only applies if no balance changed since we read it), so two taps at once can
// never move the same bonus twice. All-or-nothing: if the bonus(es) cannot cover the whole shortfall nothing is
// moved and the game answers "not enough money".
//
// The Games wallet columns game_balance / aviator_balance are kept equal by the database
// trigger (sql/2026-11_unify_wallets_and_logos.sql), so updating aviator_balance is enough.

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// needFromWallet: how much of the stake the wallet itself must hold
// (stake minus anything the game spends from its own bonus first, e.g. the Aviator bonus inside Aviator).
async function coverStake(db, botId, telegramId, needFromWallet, opts = {}) {
  const need = round2(needFromWallet);
  if (!(need > 0)) return { moved: 0 };
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: u, error } = await db.from('bot_users').select('balance,aviator_balance,aviator_bonus')
      .eq('bot_id', botId).eq('telegram_id', telegramId).maybeSingle();
    if (error || !u) return { moved: 0 };
    const bonus = round2(u.balance || 0), wallet = round2(u.aviator_balance || 0);
    const avBonus = opts.aviatorBonus ? round2(u.aviator_bonus || 0) : 0;
    const shortfall = round2(need - wallet);
    if (shortfall <= 0 || bonus + avBonus < shortfall) return { moved: 0 };
    const fromAv = Math.min(avBonus, shortfall);          // Aviator bonus first
    const fromReg = round2(shortfall - fromAv);           // then the registration bonus
    const patch = { balance: round2(bonus - fromReg), aviator_balance: round2(wallet + shortfall) };
    let q = db.from('bot_users').update(fromAv > 0 ? { ...patch, aviator_bonus: round2(avBonus - fromAv) } : patch)
      .eq('bot_id', botId).eq('telegram_id', telegramId).eq('balance', u.balance).eq('aviator_balance', u.aviator_balance);
    if (fromAv > 0) q = q.eq('aviator_bonus', u.aviator_bonus);
    const { data: done, error: upErr } = await q.select('telegram_id');
    if (upErr) return { moved: 0 };
    if (done && done.length) return { moved: shortfall };
    // somebody changed the balance between our read and write: read again
  }
  return { moved: 0 };
}

async function regBonusOf(db, botId, telegramId) {
  const { data } = await db.from('bot_users').select('balance').eq('bot_id', botId).eq('telegram_id', telegramId).maybeSingle();
  return data ? round2(data.balance || 0) : 0;
}

// Bonus a player can spend in every game except inside Aviator's own free-bet logic:
// registration bonus + Aviator bonus. (Games other than Aviator send this as `reg_bonus`.)
async function playableBonusOf(db, botId, telegramId) {
  const { data } = await db.from('bot_users').select('balance,aviator_bonus').eq('bot_id', botId).eq('telegram_id', telegramId).maybeSingle();
  return data ? round2(Number(data.balance || 0) + Number(data.aviator_bonus || 0)) : 0;
}

module.exports = { coverStake, regBonusOf, playableBonusOf };
