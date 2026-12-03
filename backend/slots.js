// 77 Multi Hot (slot) — server-authoritative, provably fair, played with the Games wallet.
//
// Money: the stake comes from bot_users.aviator_balance (the Games wallet). The registration bonus and the Aviator
// bonus are playable too: any shortfall is moved into the wallet just before the spin (bonus-cover.js), like Keno / Mines.
//
// The browser only ASKS for a spin. The server draws the 3x3 grid and the multiplier from the player's seed pair,
// works out the payout and settles it in ONE database call (slot_play, see slots.sql), so the stake and the win
// are applied together and can never be applied twice.
//
// Provably fair (same idea as Stake-style slots): the hash of the player's server seed is shown BEFORE they play.
// Every spin uses  SHA-256(`${serverSeed}:${clientSeed}:${nonce}:${counter}`)  and the nonce goes up by one each spin.
// "Rotate seed" reveals the old server seed so every spin made with it can be re-checked (GET .../slots/verify/:id).
//
// Run ONE backend instance (per-player locks are in memory, like Keno / Mines).

const crypto = require('crypto');
const { coverStake, playableBonusOf } = require('./bonus-cover');

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const floor2 = (n) => Math.floor(Number(n) * 100 + 1e-9) / 100;
const sha256Buf = (s) => crypto.createHash('sha256').update(s).digest();
const sha256Hex = (s) => sha256Buf(s).toString('hex');

/* ------------------------------ game maths ------------------------------ */
// pay = multiple of the LINE bet (stake / 5) for three of a kind on a line. Return to player is about 95.7 percent.
const SYMS = [
  { id: 'cherry', name: 'Cherry',       w: 22,  pay: 6,   low: true },
  { id: 'lemon',  name: 'Lemon',        w: 20,  pay: 8,   low: true },
  { id: 'orange', name: 'Orange',       w: 18,  pay: 10,  low: true },
  { id: 'plum',   name: 'Plum',         w: 15,  pay: 14,  low: true },
  { id: 'melon',  name: 'Watermelon',   w: 12,  pay: 22 },
  { id: 'grape',  name: 'Grapes',       w: 9,   pay: 40 },
  { id: 'bell',   name: 'Golden bell',  w: 6,   pay: 80 },
  { id: 'seven',  name: 'Red seven',    w: 3,   pay: 200 },
  { id: 's77',    name: 'Double seven', w: 1.2, pay: 800 },
];
const MULTS = [{ v: 1, w: 42 }, { v: 2, w: 28 }, { v: 3, w: 15 }, { v: 4, w: 9 }, { v: 5, w: 4.5 }, { v: 7, w: 1.5 }];
const MIX_PAY = 0.55;                                              // three different low fruits, in line-bet units
const LINES = [[0, 0, 0], [1, 1, 1], [2, 2, 2], [0, 1, 2], [2, 1, 0]]; // row index per reel
const BY_ID = Object.fromEntries(SYMS.map((s) => [s.id, s]));
const DEFAULTS = { min: 1, max: 500, maxPayout: 20000 };

// 10 draws per spin (9 symbols, column by column, then the multiplier). Each draw = 32 bits of the hash.
function drawSpin(seed, client, nonce) {
  let counter = 0, buf = null, pos = 32;
  const next = () => {
    if (pos >= 32) { buf = sha256Buf(`${seed}:${client}:${nonce}:${counter++}`); pos = 0; }
    const f = buf.readUInt32BE(pos) / 4294967296; pos += 4; return f;
  };
  const pickW = (list) => {
    let t = 0; for (const x of list) t += x.w;
    let r = next() * t;
    for (const x of list) { r -= x.w; if (r <= 0) return x; }
    return list[list.length - 1];
  };
  const grid = [0, 1, 2].map(() => [0, 1, 2].map(() => pickW(SYMS).id));   // grid[reel][row]
  const mult = pickW(MULTS).v;
  return { grid, mult };
}

function evaluate(grid, mult, stake, cap) {
  const wins = []; let units = 0;
  LINES.forEach((rows, li) => {
    const ids = rows.map((r, c) => grid[c][r]);
    let u = 0, kind = null;
    if (ids[0] === ids[1] && ids[1] === ids[2]) { kind = 'three'; u = BY_ID[ids[0]].pay; }
    else if (ids.every((x) => BY_ID[x].low)) { kind = 'mix'; u = MIX_PAY; }
    if (kind) { units += u; wins.push({ line: li, rows, ids, kind, amount: floor2(u * (stake / 5) * mult) }); }
  });
  const raw = floor2(stake * (units / 5) * mult);
  const payout = Math.min(raw, cap);
  return { wins, payout, capped: raw > cap };
}

/* --------------------------------- module -------------------------------- */
module.exports = function attachSlots(app, db, { miniAuth }) {
  const fail = (res, code, msg, extra) => res.status(code).json({ error: msg, ...(extra || {}) });
  const pos = (v, d) => (Number(v) > 0 ? Number(v) : d);
  const limitsOf = (row) => ({ min: pos(row.slots_min_bet, DEFAULTS.min), max: pos(row.slots_max_bet, DEFAULTS.max), maxPayout: pos(row.slots_max_payout, DEFAULTS.maxPayout) });
  const enabledOf = (row) => row.slots_enabled !== false;

  // one request at a time per player (two taps at once can never race)
  const chains = new Map();
  function withLock(key, fn) {
    const prev = chains.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    chains.set(key, tail);
    tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
    return run;
  }
  const cleanSeed = (s) => {
    const t = String(s == null ? '' : s).replace(/[^\w.\-]/g, '').slice(0, 32);
    return t || crypto.randomBytes(6).toString('hex');
  };

  async function getSeed(botId, tg) {
    const sel = () => db.from('slot_seeds').select('server_seed,server_seed_hash,client_seed,nonce').eq('bot_id', botId).eq('telegram_id', tg).maybeSingle();
    let { data, error } = await sel(); if (error) throw error;
    if (data) return data;
    const seed = crypto.randomBytes(32).toString('hex');
    await db.from('slot_seeds').upsert({ bot_id: botId, telegram_id: tg, server_seed: seed, server_seed_hash: sha256Hex(seed), client_seed: crypto.randomBytes(6).toString('hex'), nonce: 0 },
      { onConflict: 'bot_id,telegram_id', ignoreDuplicates: true });
    ({ data, error } = await sel()); if (error) throw error;
    return data;
  }
  async function wallet(botId, tg) {
    const { data } = await db.from('bot_users').select('aviator_balance,balance,aviator_bonus').eq('bot_id', botId).eq('telegram_id', tg).maybeSingle();
    return { balance: data ? Number(data.aviator_balance) || 0 : 0, reg_bonus: data ? (Number(data.balance) || 0) + (Number(data.aviator_bonus) || 0) : 0 };
  }
  const spinView = (r) => ({ id: r.id, stake: Number(r.stake), mult: Number(r.multiplier), payout: Number(r.payout), win: Number(r.payout) > 0, grid: r.grid, wins: r.wins || [], nonce: Number(r.nonce), at: r.created_at });
  async function history(botId, tg) {
    const { data } = await db.from('slot_spins').select('id,stake,multiplier,payout,grid,wins,nonce,created_at').eq('bot_id', botId).eq('telegram_id', tg).order('id', { ascending: false }).limit(15);
    return (data || []).map(spinView);
  }

  app.get('/api/mini/:botId/slots/me', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    try {
      const row = a.entry.row, seed = await getSeed(row.id, a.user.id);
      const [w, hist] = await Promise.all([wallet(row.id, a.user.id), history(row.id, a.user.id)]);
      res.set('Cache-Control', 'no-store');
      res.json({ ...w, enabled: enabledOf(row), ...limitsOf(row), next_hash: seed.server_seed_hash, client_seed: seed.client_seed, nonce: Number(seed.nonce), history: hist,
                 paytable: SYMS.map((s) => ({ id: s.id, name: s.name, pay: s.pay })), mix_pay: MIX_PAY, mults: MULTS.map((m) => m.v), lines: LINES });
    } catch (e) { console.error('slots me error:', e); fail(res, 500, 'Could not load the game. Please try again.'); }
  });

  app.post('/api/mini/:botId/slots/spin', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    const row = a.entry.row, tg = a.user.id, stake = round2(req.body && req.body.stake);
    try {
      await withLock(`${row.id}:${tg}:slots`, async () => {
        if (!enabledOf(row)) return fail(res, 403, 'This game is switched off.');
        const lim = limitsOf(row);
        if (!(stake >= lim.min) || stake > lim.max) return fail(res, 400, `Bet between ${lim.min} and ${lim.max} ETB.`);
        await coverStake(db, row.id, tg, stake, { aviatorBonus: true });         // registration + Aviator bonus are playable here
        const seed = await getSeed(row.id, tg), nonce = Number(seed.nonce);
        const { grid, mult } = drawSpin(seed.server_seed, seed.client_seed, nonce);
        const ev = evaluate(grid, mult, stake, lim.maxPayout);
        const { data, error } = await db.rpc('slot_play', { p_bot_id: row.id, p_telegram_id: tg, p_stake: stake, p_payout: ev.payout, p_mult: mult, p_grid: grid, p_wins: ev.wins, p_nonce: nonce });
        if (error) throw error;
        if (!data.ok) {
          const msgs = { insufficient: 'Not enough money in your Games wallet. Deposit first.', no_account: 'Please send /start to the bot first.', stale: 'Please try again.', no_seed: 'Please try again.' };
          return fail(res, data.reason === 'insufficient' ? 402 : 400, msgs[data.reason] || 'Could not place the spin.');
        }
        res.json({ ok: true, spin: { id: data.id, stake, mult, grid, wins: ev.wins, payout: ev.payout, win: ev.payout > 0, capped: ev.capped },
                   balance: Number(data.balance), reg_bonus: await playableBonusOf(db, row.id, tg),
                   nonce, server_seed_hash: seed.server_seed_hash, client_seed: seed.client_seed });
      });
    } catch (e) { console.error('slots spin error:', e); if (!res.headersSent) fail(res, 500, 'Could not spin. Please try again.'); }
  });

  // Reveal the current server seed (so past spins can be verified) and start a new seed pair.
  app.post('/api/mini/:botId/slots/seed', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    const row = a.entry.row, tg = a.user.id;
    try {
      await withLock(`${row.id}:${tg}:slots`, async () => {
        const old = { ...(await getSeed(row.id, tg)) };                           // copy: the update below must not change what we report
        const { error: e1 } = await db.from('slot_seed_log').upsert({ server_seed_hash: old.server_seed_hash, bot_id: row.id, telegram_id: tg, server_seed: old.server_seed, client_seed: old.client_seed, spins: Number(old.nonce) },
          { onConflict: 'server_seed_hash' });
        if (e1) throw e1;
        const seed = crypto.randomBytes(32).toString('hex'), client = cleanSeed(req.body && req.body.client_seed);
        const { error: e2 } = await db.from('slot_seeds').update({ server_seed: seed, server_seed_hash: sha256Hex(seed), client_seed: client, nonce: 0 }).eq('bot_id', row.id).eq('telegram_id', tg);
        if (e2) throw e2;
        res.json({ ok: true, revealed: { server_seed: old.server_seed, server_seed_hash: old.server_seed_hash, client_seed: old.client_seed, spins: Number(old.nonce) }, next_hash: sha256Hex(seed), client_seed: client, nonce: 0 });
      });
    } catch (e) { console.error('slots seed error:', e); if (!res.headersSent) fail(res, 500, 'Could not change the seed. Please try again.'); }
  });

  // A player's own spin. The server seed is shown only after it has been revealed with "rotate seed".
  app.get('/api/mini/:botId/slots/verify/:id', async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    const id = Number(req.params.id); if (!Number.isInteger(id)) return fail(res, 400, 'Bad spin id.');
    try {
      const { data: s } = await db.from('slot_spins').select('*').eq('id', id).eq('bot_id', a.entry.row.id).eq('telegram_id', a.user.id).maybeSingle();
      if (!s) return fail(res, 404, 'Spin not found.');
      const { data: log } = await db.from('slot_seed_log').select('server_seed').eq('server_seed_hash', s.server_seed_hash).maybeSingle();
      if (!log) return res.json({ spin_id: s.id, revealed: false, server_seed_hash: s.server_seed_hash, client_seed: s.client_seed, nonce: Number(s.nonce), message: 'Change your seed to reveal the server seed, then verify this spin.' });
      const again = drawSpin(log.server_seed, s.client_seed, Number(s.nonce));
      res.json({ spin_id: s.id, revealed: true, server_seed: log.server_seed, server_seed_hash: s.server_seed_hash, hash_matches: sha256Hex(log.server_seed) === s.server_seed_hash,
                 client_seed: s.client_seed, nonce: Number(s.nonce), grid: s.grid, mult: Number(s.multiplier), recomputed: again,
                 grid_matches: JSON.stringify(again.grid) === JSON.stringify(s.grid) && again.mult === Number(s.multiplier) });
    } catch (e) { console.error('slots verify error:', e); fail(res, 500, 'Could not verify.'); }
  });

  return { SYMS, MULTS, LINES, MIX_PAY, drawSpin, evaluate };
};
