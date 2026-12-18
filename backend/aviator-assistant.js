// Aviator assistant for the Telegram bot chats (works even if the player never opens the page).
//  - greets the player by @username / first name, with tappable topic buttons
//  - sends "Aviator flew high" alerts to players who have not muted them
//  - answers "how do I deposit / bet / cash out" in chat, as clean step-by-step cards
//
// Setup: run aviator-assistant.sql once (same as before, no new tables).
// Optional env vars (all have defaults):
//   AV_ALERT_MODE         crash | live | both   (default crash)  crash = "flew away at 34x" (always true when delivered)
//                                                                live  = "flying at 20x+ right now" (may arrive after it crashed)
//   AV_ALERT_MIN_X        multiplier that triggers an alert              (default 20)
//   AV_ALERT_COOLDOWN_MIN minutes between alerts, per bot                (default 20)
//   AV_ALERT_MAX_PER_DAY  max alerts per player per day                  (default 3)
//   AV_ALERT_DEFAULT      on | off  (off = players must send /alerts_on) (default on)
//   AV_NUDGE_MIN_PLAYERS  "N players are playing" is only shown when N is at least this (default 3)
//
// Deposit nudge: other code (the daily coupon) calls  app.get('avAssistant').nudgeDeposit(botId, users)
// with the players who did NOT get the coupon. Each gets one friendly message by name, at most once a day.

const EXCLUDED_TYPES = ['bonuses', 'p2p', 'store', 'sales', 'bingoonly'];
const GUIDES = ['deposit', 'bet', 'cashout', 'auto', 'safe'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/* ---------------- layout helpers (Telegram HTML) ---------------- */
const KEYCAP = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣'];
const steps = (list) => list.map((s, i) => `${KEYCAP[i]}  ${s}`).join('\n');
const note = (s) => `<blockquote>${s}</blockquote>`;
const card = (icon, title, sub, body) => `${icon} <b>${title}</b>${sub ? `\n<i>${sub}</i>` : ''}\n\n${body}`;
const tier = (x) => (x >= 100 ? '💎' : x >= 50 ? '🚀' : '🔥');

module.exports = function attachAviatorAssistant(app, db, { MINIAPP_BASE, getLang }) {
  const MODE = (process.env.AV_ALERT_MODE || 'crash').toLowerCase();
  const MIN_X = Number(process.env.AV_ALERT_MIN_X) || 20;
  const COOLDOWN_MS = (Number(process.env.AV_ALERT_COOLDOWN_MIN) || 20) * 60000;
  const MAX_PER_DAY = Number(process.env.AV_ALERT_MAX_PER_DAY) || 3;
  const DEFAULT_ON = (process.env.AV_ALERT_DEFAULT || 'on').toLowerCase() !== 'off';
  const NUDGE_MIN_PLAYERS = Number(process.env.AV_NUDGE_MIN_PLAYERS) || 3;

  const nameOf = (u) => (u && u.username ? '@' + u.username : (u && u.first_name) || 'friend');
  const registry = () => app.get('botRegistry');
  const langOf = (row, tgId) => (getLang ? getLang(row.id, tgId) : 'am');

  /* ---------------- buttons ---------------- */
  const webBtn = (row, text, hash = '') => MINIAPP_BASE ? { text, web_app: { url: `${MINIAPP_BASE}/games?b=${row.id}${hash}` } } : null;
  const playBtn = (row, text) => webBtn(row, text);
  const depositBtn = (row, text) => webBtn(row, text, '#wallet');
  const cb = (text, data) => ({ text, callback_data: data });
  const rows = (...r) => r.map((x) => x.filter(Boolean)).filter((x) => x.length);

  /* ---------------- texts (am = Amharic, en = English) ---------------- */
  const T = {
    en: {
      hello: (n, bot) => card('👋', `Hi ${esc(n)}!`, `Welcome to ${esc(bot)}`,
        `I'm your Aviator assistant. Ask me about <b>deposits</b>, <b>bets</b> and <b>cash outs</b> any time.\n\n` +
        note('Tap a topic below, or just type your question.')),
      help: card('🤖', 'How can I help?', 'Pick a topic',
        note('Alerts: /alerts_off to mute · /alerts_on to turn on')),
      deposit: card('💰', 'Add money', 'Takes about a minute', steps([
        'Tap <b>Deposit</b> below.',
        'Pick a payment method and enter the amount.',
        'Send the <b>exact amount</b> to the account shown.',
        'Enter the <b>transaction number</b> from your payment SMS.',
        'Your balance updates once the payment is confirmed.',
      ]) + '\n\n' + note('📵 Screenshots are not accepted, only the transaction number.')),
      bet: card('🎯', 'Place a bet', 'Four taps from start to win', steps([
        'Tap <b>Play Aviator</b> below.',
        'Wait for the betting phase, before take-off.',
        'Choose your amount and tap <b>Bet</b>.',
        'Watch the multiplier rise and tap <b>Cash Out</b> before the plane flies away.',
      ]) + '\n\n' + note('⚠️ If it flies away first, the bet is lost. Only bet what you can afford to lose.')),
      cashout: card('💸', 'Cash out', 'Take your win', 
        'While the plane is flying, tap the green <b>Cash Out</b> button.\n\n' +
        'You win <b>your bet × the current multiplier</b>.\n\n' +
        note('⏱ Wait too long and the plane flies away, and the bet is lost.')),
      auto: card('⚙️', 'Auto cash out', 'Let it cash out for you',
        'Turn on the <b>Auto Cash Out</b> switch in the bet panel and enter a multiplier, for example <b>2.00x</b>.\n\n' +
        note('Your bet is cashed out automatically at exactly that multiplier.')),
      safe: card('🛡', 'Play safe', 'A few rules that keep it fun',
        '▫️ Set a budget and stick to it.\n▫️ Never chase losses.\n▫️ Big multipliers are rare. Every round is random.\n▫️ Take breaks.\n\n' +
        note('If it stops being fun, stop.')),
      unknown: (n) => card('🤔', `Sorry ${esc(n)}, I didn't get that`, null,
        'Pick a topic below, or send /help.'),
      nudge: (n, playing) => card('🔥', `${esc(n)}, Aviator is live!`, null,
        (playing ? `<b>${playing} players</b> are playing right now. ` : 'Rounds are running right now. ') +
        'Deposit and join the next round.\n\n' + note('Only play what you can afford to lose.')),
      muted: '🔕 Aviator alerts are off. Send /alerts_on to turn them back on.',
      unmuted: '🔔 Aviator alerts are on. Send /alerts_off to mute them.',
      playLbl: '✈️ Play Aviator', depLbl: '💰 Deposit', muteLbl: '🔕 Mute alerts', unmuteLbl: '🔔 Turn alerts on', backLbl: '‹ Topics',
      topics: { deposit: '💰 Deposit', bet: '🎯 Place a bet', cashout: '💸 Cash out', auto: '⚙️ Auto cash out', safe: '🛡 Play safe' },
    },
    am: {
      hello: (n, bot) => card('👋', `ሰላም ${esc(n)}!`, `እንኳን ወደ ${esc(bot)} በደህና መጡ`,
        `እኔ የAviator ረዳትዎ ነኝ። ስለ <b>ገንዘብ ማስገባት</b>፣ <b>መወራረድ</b> እና <b>ገንዘብ ማውጣት</b> በማንኛውም ጊዜ ይጠይቁኝ።\n\n` +
        note('ከታች አንድ ርዕስ ይጫኑ፣ ወይም ጥያቄዎን ይጻፉ።')),
      help: card('🤖', 'እንዴት ልርዳዎ?', 'ርዕስ ይምረጡ',
        note('ማሳወቂያ: /alerts_off ለማጥፋት · /alerts_on ለማብራት')),
      deposit: card('💰', 'ገንዘብ ማስገባት', 'ለአንድ ደቂቃ ያህል ብቻ', steps([
        'ከታች ያለውን <b>ገንዘብ አስገባ</b> ቁልፍ ይጫኑ።',
        'የክፍያ አማራጭ ይምረጡ እና የብር መጠን ያስገቡ።',
        'በትክክል ያንኑ የብር መጠን ወደሚታየው አካውንት ይላኩ።',
        'ከክፍያ SMS ላይ ያለውን <b>የግብይት ቁጥር</b> ያስገቡ።',
        'ክፍያው ሲረጋገጥ ቀሪ ሂሳብዎ ይሞላል።',
      ]) + '\n\n' + note('📵 ስክሪንሾት አይቀበልም፣ የግብይት ቁጥር ብቻ።')),
      bet: card('🎯', 'መወራረድ', 'በአራት ደረጃዎች', steps([
        'ከታች <b>Aviator ተጫወት</b> ይጫኑ።',
        'አውሮፕላኑ ከመነሳቱ በፊት ያለውን የውርርድ ጊዜ ይጠብቁ።',
        'የብር መጠን መርጠው <b>Bet</b> ይጫኑ።',
        'ማባዣው ሲጨምር ይመልከቱ፤ አውሮፕላኑ ከመብረሩ በፊት <b>Cash Out</b> ይጫኑ።',
      ]) + '\n\n' + note('⚠️ አውሮፕላኑ ቀድሞ ከበረረ ውርርዱ ይጠፋል። ማጣት የሚችሉትን ያህል ብቻ ይወራረዱ።')),
      cashout: card('💸', 'Cash out', 'ያሸነፉትን ይውሰዱ',
        'አውሮፕላኑ በሚበርበት ጊዜ አረንጓዴውን <b>Cash Out</b> ቁልፍ ይጫኑ።\n\n' +
        '<b>ውርርድዎ × አሁን ያለው ማባዣ</b> ያሸንፋሉ።\n\n' +
        note('⏱ ከዘገዩ እና አውሮፕላኑ ከበረረ ውርርዱ ይጠፋል።')),
      auto: card('⚙️', 'ራስ-ሰር Cash Out', 'እራሱ እንዲያወጣልዎ',
        'በውርርድ ሰሌዳው ላይ <b>Auto Cash Out</b>ን ያብሩ እና ማባዣ ያስገቡ፣ ለምሳሌ <b>2.00x</b>።\n\n' +
        note('ውርርድዎ በዚያ ማባዣ በትክክል ራሱ ይወጣል።')),
      safe: card('🛡', 'በኃላፊነት ይጫወቱ', 'ደስታውን የሚጠብቁ ጥቂት ህጎች',
        '▫️ በጀት ያውጡ እና ይከተሉት።\n▫️ የጠፋን ለመመለስ አይሞክሩ።\n▫️ ትልቅ ማባዣ በጣም አልፎ አልፎ ነው። ሁሉም ዙር በዕጣ ነው።\n▫️ እረፍት ይውሰዱ።\n\n' +
        note('ደስታ ካልሆነ ያቁሙ።')),
      unknown: (n) => card('🤔', `ይቅርታ ${esc(n)}፣ አልገባኝም`, null,
        'ከታች ርዕስ ይምረጡ፣ ወይም /help ይላኩ።'),
      nudge: (n, playing) => card('🔥', `${esc(n)}፣ Aviator አሁን ክፍት ነው!`, null,
        (playing ? `አሁን <b>${playing} ተጫዋቾች</b> እየተጫወቱ ነው። ` : 'ዙሮች አሁን እየተካሄዱ ነው። ') +
        'ገንዘብ አስገብተው ቀጣዩን ዙር ይቀላቀሉ።\n\n' + note('ማጣት የሚችሉትን ያህል ብቻ ይጫወቱ።')),
      muted: '🔕 የAviator ማሳወቂያ ጠፍቷል። ለማብራት /alerts_on ይላኩ።',
      unmuted: '🔔 የAviator ማሳወቂያ በርቷል። ለማጥፋት /alerts_off ይላኩ።',
      playLbl: '✈️ Aviator ተጫወት', depLbl: '💰 ገንዘብ አስገባ', muteLbl: '🔕 ማሳወቂያ አጥፋ', unmuteLbl: '🔔 ማሳወቂያ አብራ', backLbl: '‹ ርዕሶች',
      topics: { deposit: '💰 ገንዘብ አስገባ', bet: '🎯 መወራረድ', cashout: '💸 Cash out', auto: '⚙️ ራስ-ሰር Cash out', safe: '🛡 በኃላፊነት መጫወት' },
    },
  };
  const tx = (lang) => T[lang] || T.am;

  /* ---------------- views: text + keyboard ---------------- */
  // Topic menu: quick actions on top, one button per guide below.
  function menuMarkup(row, lang) {
    const s = tx(lang), t = s.topics;
    return { inline_keyboard: rows(
      [playBtn(row, s.playLbl), depositBtn(row, s.depLbl)],
      [cb(t.deposit, 'av:g:deposit'), cb(t.bet, 'av:g:bet')],
      [cb(t.cashout, 'av:g:cashout'), cb(t.auto, 'av:g:auto')],
      [cb(t.safe, 'av:g:safe')],
    ) };
  }
  const menuView = (row, lang) => ({ text: tx(lang).help, markup: menuMarkup(row, lang) });

  // One guide card: the matching action button, then a way back to the topics.
  function guideView(row, lang, key) {
    const s = tx(lang);
    const action = key === 'deposit' ? depositBtn(row, s.depLbl)
      : (key === 'bet' || key === 'cashout' || key === 'auto') ? playBtn(row, s.playLbl) : null;
    return { text: s[key], markup: { inline_keyboard: rows([action], [cb(s.backLbl, 'av:g:menu')]) } };
  }

  // Alert keyboard: play button + a mute / unmute toggle that flips after one tap.
  function alertMarkup(row, lang, enabled) {
    const s = tx(lang);
    return { inline_keyboard: rows([playBtn(row, s.playLbl)], [enabled ? cb(s.muteLbl, 'av:mute') : cb(s.unmuteLbl, 'av:unmute')]) };
  }

  // Deposit nudge keyboard: Deposit first, then Play, then the mute toggle.
  function nudgeMarkup(row, lang) {
    const s = tx(lang);
    return { inline_keyboard: rows([depositBtn(row, s.depLbl), playBtn(row, s.playLbl)], [cb(s.muteLbl, 'av:mute')]) };
  }

  /* ---------------- chat intents ---------------- */
  const INTENTS = [
    ['deposit', /deposit|top ?up|add (money|funds)|fund|telebirr|ገንዘብ ?(አስገባ|ማስገባት)|ማስገባት|ዲፖዚት|ብር ?(አስገባ|ላስገባ)/i],
    ['auto', /auto|ራስ/i],
    ['cashout', /cash ?out|collect|withdraw win|ማውጣት|ካሽ ?አውት/i],
    ['bet', /\bbet|play|stake|how.*(win|start)|ወራረድ|መወራረድ|ውርርድ|እንዴት.*(መጫወት|እጫወታለሁ)|ጨዋታ/i],
    ['safe', /safe|responsib|budget|addict|ኃላፊነት|በጀት/i],
    ['help', /^(help|menu|hi|hello|hey|selam|ሰላም|እርዳታ)\b/i],
  ];

  async function sendView(bot, chatId, v) {
    await bot.sendMessage(chatId, v.text, { parse_mode: 'HTML', reply_markup: v.markup && v.markup.inline_keyboard.length ? v.markup : undefined });
  }

  // Greeting shown right after /start. Returns text to prepend to the existing reply.
  function greeting(row, user, lang) { return tx(lang).hello(nameOf(user), row.name || 'the game'); }
  // Optional: pass as reply_markup on the greeting message so the topic buttons show under it.
  function greetingMarkup(row, lang) { return menuMarkup(row, lang); }

  const lastHelp = new Map();
  // Called for plain messages that no other handler took. Returns true if it answered.
  async function handleText(bot, row, msg, user) {
    const text = (msg.text || '').trim();
    if (!text) return false;
    const chatId = msg.chat.id, lang = langOf(row, msg.from.id);

    if (/^\/alerts_off\b/i.test(text)) { await setPref(row.id, msg.from.id, false); await bot.sendMessage(chatId, tx(lang).muted); return true; }
    if (/^\/alerts_on\b/i.test(text)) { await setPref(row.id, msg.from.id, true); await bot.sendMessage(chatId, tx(lang).unmuted); return true; }
    if (/^\/help\b/i.test(text)) { await sendView(bot, chatId, menuView(row, lang)); return true; }
    if (text.startsWith('/')) return false;                       // other commands belong to other handlers

    const hit = INTENTS.find(([, re]) => re.test(text));
    if (hit) {
      await sendView(bot, chatId, hit[0] === 'help' ? menuView(row, lang) : guideView(row, lang, hit[0]));
      return true;
    }
    // unknown text: answer at most once a minute per player so we never get noisy
    const k = `${row.id}:${msg.from.id}`;
    if (Date.now() - (lastHelp.get(k) || 0) < 60000) return false;
    lastHelp.set(k, Date.now());
    await sendView(bot, chatId, { text: tx(lang).unknown(nameOf(user)), markup: menuMarkup(row, lang) });
    return true;
  }

  // Inline buttons: topic navigation (av:g:*) and the alert mute toggle (av:mute / av:unmute).
  // Returns true if it handled the callback.
  async function handleCallback(bot, row, q) {
    if (!q.data || !q.data.startsWith('av:')) return false;
    const lang = langOf(row, q.from.id);
    const chatId = q.message && q.message.chat && q.message.chat.id;
    const msgId = q.message && q.message.message_id;

    // topic navigation: the card swaps in place, so the chat stays tidy
    if (q.data.startsWith('av:g:')) {
      const key = q.data.slice(5);
      await bot.answerCallbackQuery(q.id).catch(() => {});
      if (key !== 'menu' && !GUIDES.includes(key)) return true;
      const v = key === 'menu' ? menuView(row, lang) : guideView(row, lang, key);
      const opts = { parse_mode: 'HTML', reply_markup: v.markup };
      try {
        if (!chatId) throw new Error('no message');
        await bot.editMessageText(v.text, { ...opts, chat_id: chatId, message_id: msgId });
      } catch (err) {
        if (!/not modified/i.test(String(err && err.message))) await bot.sendMessage(chatId || q.from.id, v.text, opts).catch(() => {});
      }
      return true;
    }

    const on = q.data === 'av:unmute';
    await setPref(row.id, q.from.id, on);
    await bot.answerCallbackQuery(q.id, { text: on ? tx(lang).unmuted : tx(lang).muted, show_alert: false });
    if (chatId) await bot.editMessageReplyMarkup(alertMarkup(row, lang, on), { chat_id: chatId, message_id: msgId }).catch(() => {});
    return true;
  }

  /* ---------------- alert preferences ---------------- */
  async function setPref(botId, tgId, enabled) {
    const { error } = await db.from('aviator_alert_prefs')
      .upsert({ bot_id: botId, telegram_id: tgId, enabled, updated_at: new Date().toISOString() }, { onConflict: 'bot_id,telegram_id' });
    if (error) console.error('[av-assistant] pref error:', error.message);
  }

  async function loadPrefs(botId) {
    const prefs = new Map();
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from('aviator_alert_prefs').select('telegram_id,enabled').eq('bot_id', botId).range(from, from + 999);
      if (error) throw error;
      data.forEach((p) => prefs.set(String(p.telegram_id), p.enabled));
      if (data.length < 1000) break;
    }
    return prefs;
  }

  async function recipients(botId) {
    const prefs = await loadPrefs(botId);
    const out = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from('bot_users').select('telegram_id,username,first_name')
        .eq('bot_id', botId).eq('bonus_given', true).order('telegram_id').range(from, from + 999);
      if (error) throw error;
      data.forEach((u) => { const p = prefs.get(String(u.telegram_id)); if (p === undefined ? DEFAULT_ON : p) out.push(u); });
      if (data.length < 1000) break;
    }
    return out;
  }

  /* ---------------- sending alerts ---------------- */
  const sentToday = new Map();            // `${botId}:${tgId}` -> { day, n }
  const lastAlert = new Map();            // botId -> timestamp
  let sending = false;
  const dayKey = () => new Date().toISOString().slice(0, 10);

  // Big multiplier as the headline, one short line under it. Icon grows with the multiplier.
  function alertText(kind, x, user, lang) {
    const n = esc(nameOf(user)), m = Number(x).toFixed(2), ic = tier(Number(x));
    if (lang === 'en') return kind === 'crash'
      ? `${ic} <b>Aviator flew away at ${m}x</b>\n\n${n}, that round just ended.\n${note('Next round starts in seconds.')}`
      : `${ic} <b>Aviator is at ${m}x right now</b>\n\n${n}, it's flying high and still climbing.\n${note('Jump in before it flies away.')}`;
    return kind === 'crash'
      ? `${ic} <b>አቪዬተሩ በ ${m}x በረረ</b>\n\n${n}፣ ይህ ዙር አሁን አበቃ።\n${note('ቀጣዩ ዙር በጥቂት ሰከንዶች ውስጥ ይጀምራል።')}`
      : `${ic} <b>አቪዬተሩ አሁን ${m}x ላይ ነው</b>\n\n${n}፣ ከፍ ብሎ እየበረረ ነው።\n${note('ከመብረሩ በፊት ይግቡ።')}`;
  }

  async function sendAlerts(kind, x) {
    if (sending) return; sending = true;
    try {
      const reg = registry(); if (!reg) return;
      for (const entry of reg.values()) {
        const row = entry.row;
        if (EXCLUDED_TYPES.includes(row.bot_type)) continue;
        if (Date.now() - (lastAlert.get(row.id) || 0) < COOLDOWN_MS) continue;
        lastAlert.set(row.id, Date.now());
        const users = await recipients(row.id);
        for (let i = 0; i < users.length; i += 25) {
          await Promise.all(users.slice(i, i + 25).map(async (u) => {
            const k = `${row.id}:${u.telegram_id}`, d = dayKey();
            const c = sentToday.get(k); if (c && c.day === d && c.n >= MAX_PER_DAY) return;
            sentToday.set(k, { day: d, n: c && c.day === d ? c.n + 1 : 1 });
            const lang = langOf(row, u.telegram_id);
            try {
              await entry.bot.sendMessage(u.telegram_id, alertText(kind, x, u, lang), { parse_mode: 'HTML', reply_markup: alertMarkup(row, lang, true) });
            } catch (err) {
              const code = err.response && err.response.body && err.response.body.error_code;
              if (code === 403) await setPref(row.id, u.telegram_id, false);   // blocked the bot: stop trying
            }
          }));
          await sleep(1000);   // stay under Telegram's ~30 messages/second
        }
      }
    } catch (err) { console.error('[av-assistant] alert error:', err.message); }
    finally { sending = false; }
  }

  /* ---------------- deposit nudge (players who did not get the coupon) ---------------- */
  const nudgedOn = new Map();             // `${botId}:${tgId}` -> day, so nobody gets it twice in one day
  // Real number of players with a bet in the current round. null = unknown, so we never invent a number.
  function playingNow() {
    try { const f = app.get('aviatorStats'); const st = f && f(); const n = st ? Number(st.players) : NaN; return Number.isFinite(n) ? n : null; }
    catch (_) { return null; }
  }

  // users: [{ telegram_id, username, first_name }]  -> { sent, skipped }
  async function nudgeDeposit(botId, users) {
    const out = { sent: 0, skipped: 0 };
    try {
      const reg = registry(); if (!reg || !Array.isArray(users) || !users.length) return out;
      const entry = [...reg.values()].find((e) => e.row && e.row.id === botId);
      if (!entry || EXCLUDED_TYPES.includes(entry.row.bot_type)) return out;
      const row = entry.row, prefs = await loadPrefs(botId), d = dayKey();
      const n = playingNow(), playing = n !== null && n >= NUDGE_MIN_PLAYERS ? n : 0;   // only say a number when it is true and meaningful
      const todo = users.filter((u) => {
        const k = `${botId}:${u.telegram_id}`, p = prefs.get(String(u.telegram_id));
        const ok = (p === undefined ? DEFAULT_ON : p) && nudgedOn.get(k) !== d;           // honour mute + once a day
        if (!ok) out.skipped++;
        return ok;
      });
      for (let i = 0; i < todo.length; i += 25) {
        await Promise.all(todo.slice(i, i + 25).map(async (u) => {
          const lang = langOf(row, u.telegram_id);
          nudgedOn.set(`${botId}:${u.telegram_id}`, d);
          try {
            await entry.bot.sendMessage(u.telegram_id, tx(lang).nudge(nameOf(u), playing), { parse_mode: 'HTML', reply_markup: nudgeMarkup(row, lang) });
            out.sent++;
          } catch (err) {
            out.skipped++;
            const code = err.response && err.response.body && err.response.body.error_code;
            if (code === 403) await setPref(botId, u.telegram_id, false);   // blocked the bot: stop trying
          }
        }));
        await sleep(1000);   // stay under Telegram's ~30 messages/second
      }
    } catch (err) { console.error('[av-assistant] nudge error:', err.message); }
    return out;
  }

  /* ---------------- hook into the Aviator engine ---------------- */
  const events = app.get('aviatorEvents');
  if (events) {
    if (MODE === 'crash' || MODE === 'both') events.on('crash', (e) => { if (e.crash >= MIN_X) sendAlerts('crash', e.crash); });
    if (MODE === 'live' || MODE === 'both') events.on('high', (e) => { if (e.mult >= MIN_X) sendAlerts('high', e.mult); });
  } else console.warn('[av-assistant] aviatorEvents not found: mount aviator.js before this file.');

  const api = { greeting, greetingMarkup, handleText, handleCallback, nudgeDeposit };
  app.set('avAssistant', api);   // so daily-coupon.js can call app.get('avAssistant').nudgeDeposit(...)
  return api;
};
