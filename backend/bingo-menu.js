// Chat menu for "Bingo only" bots (bot_type = 'bingoonly').
//
// Layout:  Start | Play
//          Deposit | Withdraw
//          Transfer | Balance
//          History | Invite
//          How to Play | Update Username
//          Help
//
// Every button gets a Telegram premium (custom) emoji through icon_custom_emoji_id (Bot API 9.4).
// Telegram only shows these icons when the bot OWNER has Telegram Premium (or the bot has a Fragment
// username). If Telegram refuses them, the menu is re-sent as plain text buttons automatically.
//
// Deposit, Withdraw and Invite are answered by the existing wallet code (wallet-bot.js / server.js).
// Run bingo-only.sql in Supabase once (bingo_transfer, bingo_transfers, display_name).

// Custom emoji ids, taken from the public "RestrictedEmoji" animated emoji pack.
const ICONS = {
  start: '5445284980978621387',      // rocket
  play: '5467583879948803288',       // game controller
  deposit: '5375296873982604963',    // money bag
  withdraw: '5472030678633684592',   // money with wings
  transfer: '5264727218734524899',   // arrows in a circle
  balance: '5379600444098093058',    // coin
  history: '5334882760735598374',    // memo
  invite: '5372926953978341366',     // two people
  howto: '5226512880362332956',      // open book
  username: '5334673106202010226',   // pencil
  help: '5467666648263564704',       // question mark
};

// Ordinary emoji shown after the label (same ones as the reference menu). Written as code points, so they work in every chat.
const EMOJI = {
  start: '\u{1F680}', play: '\u{1F3AE}', deposit: '\u{1F4B0}', withdraw: '\u{1F4B8}', transfer: '\u{1F504}', balance: '\u{1F4B3}',
  history: '\u{1F4DC}', invite: '\u{1F465}', howto: '\u{1F4D6}', username: '\u270F\uFE0F', help: '\u2753',
};

// How the menu buttons get their pictures. Set the Railway variable BINGO_MENU_ICONS to change it:
//   emoji    ordinary emoji in the button text. Works for every bot. (default)
//   premium  Telegram premium icons. Telegram shows them only when the bot owner has Telegram Premium
//            or the bot has a username bought on Fragment. If Telegram refuses them, emoji are used instead.
//   none     plain text buttons
const ICON_MODE = String(process.env.BINGO_MENU_ICONS || 'emoji').toLowerCase();

const LABELS = {
  start: 'Start', play: 'Play', deposit: 'Deposit', withdraw: 'Withdraw', transfer: 'Transfer', balance: 'Balance',
  history: 'History', invite: 'Invite', howto: 'How to Play', username: 'Update Username', help: 'Help',
};

const LAYOUT = [
  ['start', 'play'], ['deposit', 'withdraw'], ['transfer', 'balance'],
  ['history', 'invite'], ['howto', 'username'], ['help'],
];

// "How to Play" -> "how to play" (also ignores any emoji a client may add)
const norm = (s) => String(s || '').replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
const KEY_BY_LABEL = {};
for (const k of Object.keys(LABELS)) KEY_BY_LABEL[norm(LABELS[k])] = k;

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const MIN_TRANSFER = 10;

module.exports = function attachBingoMenu(app, db, { MINIAPP_BASE }) {
  const isBingoOnly = (row) => !!row && row.bot_type === 'bingoonly';
  // Commands such as /start are never menu buttons (norm() would turn "/start" into "start").
  const keyOf = (text) => (String(text || '').trim().startsWith('/') ? null : (KEY_BY_LABEL[norm(text)] || null));

  function button(k, bot) {
    const premium = ICON_MODE === 'premium' && !(bot && bot.__noIcons);
    if (premium) return { text: LABELS[k], icon_custom_emoji_id: ICONS[k] };
    if (ICON_MODE === 'none') return { text: LABELS[k] };
    return { text: `${LABELS[k]} ${EMOJI[k]}` };
  }

  function markup(bot) {
    return {
      keyboard: LAYOUT.map((line) => line.map((k) => button(k, bot))),
      resize_keyboard: true,
      is_persistent: true,
    };
  }

  // If Telegram refuses the icons (bot owner has no Premium), retry with plain buttons and remember it.
  function guard(bot) {
    if (bot.__iconGuard) return;
    bot.__iconGuard = true;
    const orig = bot.sendMessage.bind(bot);
    bot.__rawSend = orig;
    bot.sendMessage = async (chatId, text, opts) => {
      try {
        return await orig(chatId, text, opts);
      } catch (e) {
        const rm = opts && opts.reply_markup;
        const hasIcons = rm && Array.isArray(rm.keyboard) && rm.keyboard.some((line) => line.some((b) => b.icon_custom_emoji_id));
        if (!hasIcons) throw e;
        bot.__noIcons = true;
        console.warn('bingo menu: Telegram refused the button icons, using plain buttons:', e && e.message);
        const plain = { ...rm, keyboard: rm.keyboard.map((line) => line.map((b) => { const k = keyOf(b.text); return { text: k ? `${b.text} ${EMOJI[k]}` : b.text }; })) };
        return orig(chatId, text, { ...opts, reply_markup: plain });
      }
    };
  }

  // ---- conversation state (in memory, like wallet-bot.js) ----
  const pending = new Map();
  const pk = (botId, tg) => `${botId}:${tg}`;

  const webAppButton = (row, text) => ({
    inline_keyboard: [[{ text, web_app: { url: `${MINIAPP_BASE}/bingopro?b=${row.id}` } }]],
  });

  async function getUser(row, tg) {
    const { data } = await db.from('bot_users')
      .select('telegram_id,username,first_name,display_name,balance,aviator_balance,game_balance,aviator_bonus,lifetime_deposit')
      .eq('bot_id', row.id).eq('telegram_id', tg).maybeSingle();
    return data;
  }
  const depositOf = (u) => r2((u && (u.aviator_balance != null ? u.aviator_balance : u.game_balance)) || 0);
  const bonusOf = (u) => r2(Number((u && u.balance) || 0) + Number((u && u.aviator_bonus) || 0));
  const nameOf = (u) => (u && (u.display_name || u.first_name || (u.username ? '@' + u.username : null))) || 'Player';

  /* ------------------------------ text handlers ------------------------------ */

  async function showBalance(bot, row, msg, user) {
    const u = (await getUser(row, msg.from.id)) || user;
    await bot.sendMessage(msg.chat.id,
      'Your balance\n\n' +
      `Deposit money: ${depositOf(u).toFixed(2)} ETB\n` +
      'Deposits and winnings. This can be withdrawn.\n\n' +
      `Bonus money: ${bonusOf(u).toFixed(2)} ETB\n` +
      'For playing only. Anything you win with it goes to your deposit money and can be withdrawn.',
      { reply_markup: markup(bot) });
  }

  async function showHistory(bot, row, msg) {
    const tg = msg.from.id;
    const [dep, wd, trOut, trIn] = await Promise.all([
      db.from('deposits').select('amount,status,created_at').eq('bot_id', row.id).eq('telegram_id', tg).order('created_at', { ascending: false }).limit(6),
      db.from('withdrawals').select('amount,status,created_at').eq('bot_id', row.id).eq('telegram_id', tg).order('created_at', { ascending: false }).limit(6),
      db.from('bingo_transfers').select('amount,to_id,created_at').eq('bot_id', row.id).eq('from_id', tg).order('created_at', { ascending: false }).limit(6),
      db.from('bingo_transfers').select('amount,from_id,created_at').eq('bot_id', row.id).eq('to_id', tg).order('created_at', { ascending: false }).limit(6),
    ]);
    const items = [];
    for (const d of dep.data || []) items.push({ at: d.created_at, line: `Deposit +${r2(d.amount).toFixed(2)} (${d.status})` });
    for (const w of wd.data || []) items.push({ at: w.created_at, line: `Withdraw -${r2(w.amount).toFixed(2)} (${w.status})` });
    for (const t of trOut.data || []) items.push({ at: t.created_at, line: `Transfer sent -${r2(t.amount).toFixed(2)} to ${t.to_id}` });
    for (const t of trIn.data || []) items.push({ at: t.created_at, line: `Transfer received +${r2(t.amount).toFixed(2)} from ${t.from_id}` });
    items.sort((a, b) => new Date(b.at) - new Date(a.at));
    const top = items.slice(0, 10);
    const fmt = (iso) => new Date(iso).toISOString().slice(5, 16).replace('T', ' ');
    await bot.sendMessage(msg.chat.id,
      top.length ? 'Your last transactions (ETB)\n\n' + top.map((i) => `${fmt(i.at)}  ${i.line}`).join('\n') : 'You have no transactions yet.',
      { reply_markup: markup(bot) });
  }

  const HOW_TO = 'How to play Bingo\n\n' +
    '1. Tap Play and choose a stake.\n' +
    '2. Pick one card number. Your stake is taken from your balance.\n' +
    '3. When the countdown ends, the numbers are called one by one. Marked numbers turn green.\n' +
    '4. Complete a row, a column or a diagonal and tap BINGO. The first valid player wins the prize pool.\n\n' +
    'Money\n' +
    '- Deposit money can be withdrawn.\n' +
    '- Bonus money is for playing only. Anything you win with it can be withdrawn.\n\n' +
    'የቢንጎ አጨዋወት\n' +
    '1. Play ን ይጫኑ እና ዋጋ ይምረጡ።\n' +
    '2. አንድ ካርቴላ ይምረጡ።\n' +
    '3. ቁጥሮች አንድ በአንድ ይጠራሉ። ያሉዎትን ቁጥሮች ምልክት ያድርጉ።\n' +
    '4. ረድፍ፣ አምድ ወይም ሰያፍ ሲሞላ ቢንጎ ይጫኑ።';

  async function showHelp(bot, row, msg) {
    const support = row.support_username ? String(row.support_username).replace(/^@/, '') : null;
    await bot.sendMessage(msg.chat.id,
      'Help\n\n' +
      'Play: open the bingo game.\n' +
      'Deposit / Withdraw: add or take out money.\n' +
      'Transfer: send deposit money to another player.\n' +
      'Balance / History: see your money and transactions.\n' +
      'Invite: get your invite link.\n' +
      'Update Username: change the name shown to other players.\n' +
      (support ? `\nNeed a person? Message @${support}` : ''),
      { reply_markup: markup(bot) });
  }

  async function startTransfer(bot, row, msg, user) {
    const min = Number(row.withdraw_min_deposit || 100);
    const u = (await getUser(row, msg.from.id)) || user;
    // A transfer moves money out of the account like a withdrawal does, so it needs the same deposit history.
    if (r2(u && u.lifetime_deposit) < min) {
      return bot.sendMessage(msg.chat.id,
        `To send money to another player you first need to have deposited at least ${min} ETB in total.`, { reply_markup: markup(bot) });
    }
    if (depositOf(u) < MIN_TRANSFER) {
      return bot.sendMessage(msg.chat.id,
        `You need at least ${MIN_TRANSFER} ETB of deposit money to make a transfer. Bonus money cannot be transferred.`, { reply_markup: markup(bot) });
    }
    pending.set(pk(row.id, msg.from.id), { step: 'tr_to' });
    return bot.sendMessage(msg.chat.id,
      `Transfer deposit money\nAvailable: ${depositOf(u).toFixed(2)} ETB\n\nSend the Telegram ID or @username of the player who should receive it, or /cancel.`,
      { reply_markup: markup(bot) });
  }

  async function startUsername(bot, row, msg) {
    pending.set(pk(row.id, msg.from.id), { step: 'username' });
    return bot.sendMessage(msg.chat.id,
      'Send the new name you want other players to see (3 to 20 letters, numbers, spaces or underscores), or /cancel.',
      { reply_markup: markup(bot) });
  }

  async function findPlayer(row, input) {
    const s = String(input || '').trim().replace(/^@/, '');
    if (!s) return null;
    let q = db.from('bot_users').select('telegram_id,username,first_name,display_name').eq('bot_id', row.id).eq('bonus_given', true);
    q = /^\d{5,15}$/.test(s) ? q.eq('telegram_id', Number(s)) : q.ilike('username', s.replace(/[\\%_]/g, '\\$&'));
    const { data } = await q.limit(1).maybeSingle();
    return data || null;
  }

  async function continuePending(bot, row, msg, st) {
    const chatId = msg.chat.id, key = pk(row.id, msg.from.id), text = String(msg.text || '').trim();
    const reply = (t, extra) => bot.sendMessage(chatId, t, extra || { reply_markup: markup(bot) });

    if (text === '/cancel') { pending.delete(key); await reply('Cancelled.'); return true; }

    if (st.step === 'username') {
      if (!/^[\p{L}\p{N}_ ]{3,20}$/u.test(text)) { await reply('The name must be 3 to 20 letters, numbers, spaces or underscores. Try again or send /cancel.'); return true; }
      const { error } = await db.from('bot_users').update({ display_name: text.replace(/\s+/g, ' ') })
        .eq('bot_id', row.id).eq('telegram_id', msg.from.id);
      pending.delete(key);
      await reply(error ? 'Could not save the name. Please try again later.' : `Done. Other players will now see you as ${text.replace(/\s+/g, ' ')}.`);
      return true;
    }

    if (st.step === 'tr_to') {
      const p = await findPlayer(row, text);
      if (!p) { await reply('No registered player was found with that ID or username. Check it and try again, or send /cancel.'); return true; }
      if (String(p.telegram_id) === String(msg.from.id)) { await reply('You cannot send money to yourself. Send a different player or /cancel.'); return true; }
      pending.set(key, { step: 'tr_amount', to: p.telegram_id, toName: nameOf(p) });
      await reply(`Sending to ${nameOf(p)} (${p.telegram_id}).\nHow many ETB do you want to send? Minimum ${MIN_TRANSFER}.`);
      return true;
    }

    if (st.step === 'tr_amount') {
      const amount = r2(text.replace(/,/g, ''));
      const u = await getUser(row, msg.from.id);
      if (!(amount >= MIN_TRANSFER)) { await reply(`Send a number of ${MIN_TRANSFER} or more, or /cancel.`); return true; }
      if (amount > depositOf(u)) { await reply(`You only have ${depositOf(u).toFixed(2)} ETB of deposit money. Send a smaller amount or /cancel.`); return true; }
      pending.set(key, { ...st, step: 'tr_confirm', amount });
      await bot.sendMessage(chatId, `Send ${amount.toFixed(2)} ETB to ${st.toName} (${st.to})?\nThis cannot be undone.`, {
        reply_markup: { inline_keyboard: [[{ text: 'Confirm', callback_data: 'bm_tr_ok' }, { text: 'Cancel', callback_data: 'bm_tr_no' }]] },
      });
      return true;
    }

    if (st.step === 'tr_confirm') { await reply('Please use the Confirm or Cancel button above, or send /cancel.'); return true; }
    return false;
  }

  // /icontest: sends the same icon three different ways and reports Telegram's real answer for each,
  // so you can see which one your account is allowed to use.
  async function iconTest(bot, row, msg) {
    const chatId = msg.chat.id;
    const send = bot.__rawSend || bot.sendMessage.bind(bot);
    const attempt = async (label, fn) => {
      try { await fn(); } catch (e) {
        await bot.sendMessage(chatId, `${label} was refused by Telegram: ${(e && e.message) || e}`).catch(() => {});
      }
    };
    const rocket = String.fromCodePoint(0x1F680);
    const t1 = 'Test 1: custom emoji inside message text: ';
    await attempt('Test 1', () => send(chatId, t1 + rocket, {
      entities: JSON.stringify([{ type: 'custom_emoji', offset: t1.length, length: rocket.length, custom_emoji_id: ICONS.start }]),
    }));
    await attempt('Test 2', () => send(chatId, 'Test 2: inline button with an icon', {
      reply_markup: { inline_keyboard: [[{ text: 'Play', icon_custom_emoji_id: ICONS.play, callback_data: 'bm_test' }]] },
    }));
    await attempt('Test 3', () => send(chatId, 'Test 3: the menu with icons on the keyboard buttons', {
      reply_markup: { keyboard: LAYOUT.map((line) => line.map((k) => ({ text: LABELS[k], icon_custom_emoji_id: ICONS[k] }))), resize_keyboard: true, is_persistent: true },
    }));
    await bot.sendMessage(chatId, 'Done. Tell me which of the three tests showed a picture before the words.', { reply_markup: markup(bot) }).catch(() => {});
  }

  // Called for registered users in bingo-only bots. Returns true when the message was handled here.
  async function handle(bot, row, msg, user) {
    if (!isBingoOnly(row)) return false;
    guard(bot);
    const text = String(msg.text || '').trim();
    if (!text) return false;
    if (text === '/icontest') { await iconTest(bot, row, msg); return true; }
    const key = pk(row.id, msg.from.id);
    const k = keyOf(text);
    const st = pending.get(key);

    if (st && !k && text.startsWith('/') && text !== '/cancel') { pending.delete(key); return false; }   // another command ends the step
    if (st && !k) return continuePending(bot, row, msg, st);   // answering a question (recipient, amount, name)
    if (k) pending.delete(key);                                // any menu button leaves a half-finished step
    else if (text === '/cancel') { if (st) pending.delete(key); return false; }

    try {
      switch (k) {
        case 'play': await bot.sendMessage(msg.chat.id, 'Tap below to play Bingo.', { reply_markup: webAppButton(row, 'Play Bingo') }); return true;
        case 'balance': await showBalance(bot, row, msg, user); return true;
        case 'history': await showHistory(bot, row, msg); return true;
        case 'transfer': await startTransfer(bot, row, msg, user); return true;
        case 'howto': await bot.sendMessage(msg.chat.id, HOW_TO, { reply_markup: markup(bot) }); return true;
        case 'username': await startUsername(bot, row, msg); return true;
        case 'help': await showHelp(bot, row, msg); return true;
        default: return false;   // deposit / withdraw / invite are answered by the wallet code
      }
    } catch (e) {
      console.error('bingo menu error:', e);
      await bot.sendMessage(msg.chat.id, 'Something went wrong. Please try again.', { reply_markup: markup(bot) }).catch(() => {});
      return true;
    }
  }

  // Inline buttons for Transfer. Returns true when the callback was handled here.
  async function handleCallback(bot, row, q) {
    if (isBingoOnly(row) && q.data === 'bm_test') { await bot.answerCallbackQuery(q.id, { text: 'Button works.' }).catch(() => {}); return true; }
    if (!isBingoOnly(row) || !q.data || !q.data.startsWith('bm_tr_')) return false;
    const chatId = q.message.chat.id, key = pk(row.id, q.from.id), st = pending.get(key);
    const done = (t) => bot.editMessageText(t, { chat_id: chatId, message_id: q.message.message_id }).catch(() => {});
    if (!st || st.step !== 'tr_confirm') { await bot.answerCallbackQuery(q.id, { text: 'This transfer has expired.', show_alert: true }); return true; }
    pending.delete(key);   // delete first so a double tap cannot send twice
    if (q.data === 'bm_tr_no') { await bot.answerCallbackQuery(q.id); await done('Transfer cancelled.'); return true; }
    try {
      const { data, error } = await db.rpc('bingo_transfer', { p_bot_id: row.id, p_from: q.from.id, p_to: st.to, p_amount: st.amount });
      if (error) throw error;
      const res = Array.isArray(data) ? data[0] : data;
      if (!res || !res.ok) {
        const why = { insufficient: 'You do not have enough deposit money.', no_recipient: 'That player is no longer available.', self: 'You cannot send money to yourself.' }[res && res.reason] || 'The transfer could not be completed.';
        await bot.answerCallbackQuery(q.id); await done(why); return true;
      }
      await bot.answerCallbackQuery(q.id);
      await done(`Sent ${st.amount.toFixed(2)} ETB to ${st.toName}. Your deposit money is now ${r2(res.sender_balance).toFixed(2)} ETB.`);
      const me = await getUser(row, q.from.id);
      bot.sendMessage(st.to, `You received ${st.amount.toFixed(2)} ETB from ${nameOf(me)}. It was added to your deposit money.`).catch(() => {});
    } catch (e) {
      console.error('bingo transfer error:', e);
      await bot.answerCallbackQuery(q.id).catch(() => {});
      await done('The transfer failed. Nothing was sent. Run bingo-only.sql in Supabase if this keeps happening.');
    }
    return true;
  }

  return { isBingoOnly, markup, guard, keyOf, handle, handleCallback };
};
