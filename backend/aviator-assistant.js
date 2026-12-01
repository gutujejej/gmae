// Aviator assistant for the Telegram bot chats (works even if the player never opens the page).
//  - greets the player by @username / first name
//  - sends "Aviator flew high" alerts to players who have not muted them
//  - answers "how do I deposit / bet / cash out" in chat
//
// Setup: run aviator-assistant.sql once, then see the README notes in the reply.
// Optional env vars (all have defaults):
//   AV_ALERT_MODE         crash | live | both   (default crash)  crash = "flew away at 34x" (always true when delivered)
//                                                                live  = "flying at 20x+ right now" (may arrive after it crashed)
//   AV_ALERT_MIN_X        multiplier that triggers an alert              (default 20)
//   AV_ALERT_COOLDOWN_MIN minutes between alerts, per bot                (default 20)
//   AV_ALERT_MAX_PER_DAY  max alerts per player per day                  (default 3)
//   AV_ALERT_DEFAULT      on | off  (off = players must send /alerts_on) (default on)

const EXCLUDED_TYPES = ['bonuses', 'p2p', 'store', 'sales'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

module.exports = function attachAviatorAssistant(app, db, { MINIAPP_BASE, getLang }) {
  const MODE = (process.env.AV_ALERT_MODE || 'crash').toLowerCase();
  const MIN_X = Number(process.env.AV_ALERT_MIN_X) || 20;
  const COOLDOWN_MS = (Number(process.env.AV_ALERT_COOLDOWN_MIN) || 20) * 60000;
  const MAX_PER_DAY = Number(process.env.AV_ALERT_MAX_PER_DAY) || 3;
  const DEFAULT_ON = (process.env.AV_ALERT_DEFAULT || 'on').toLowerCase() !== 'off';

  const nameOf = (u) => (u && u.username ? '@' + u.username : (u && u.first_name) || 'friend');
  const registry = () => app.get('botRegistry');

  /* ---------------- buttons ---------------- */
  const playBtn = (row, text) => MINIAPP_BASE ? [{ text, web_app: { url: `${MINIAPP_BASE}/games?b=${row.id}` } }] : [];
  const depositBtn = (row, text) => MINIAPP_BASE ? [{ text, web_app: { url: `${MINIAPP_BASE}/games?b=${row.id}#wallet` } }] : [];

  /* ---------------- texts (am = Amharic, en = English) ---------------- */
  const T = {
    en: {
      hello: (n, bot) => `Hi ${esc(n)}! 👋 Welcome to ${esc(bot)}.\nI can help you with <b>deposits</b>, <b>placing bets</b> and <b>cashing out</b>. Just ask, or send /help.`,
      help: '🤖 <b>I can help with:</b>\n• <b>deposit</b> – how to add money\n• <b>bet</b> – how to place a bet\n• <b>cash out</b> – how to win\n• <b>auto</b> – auto cash out\n• <b>safe</b> – play responsibly\n\nAlerts: /alerts_off to mute, /alerts_on to turn on.',
      deposit: '💰 <b>How to deposit</b>\n1. Tap the <b>Deposit</b> button below.\n2. Pick your payment method and enter the amount.\n3. Send the <b>exact amount</b> to the account shown.\n4. Enter the <b>transaction number</b> from your payment SMS (screenshots are not accepted).\n5. Your balance is updated once the payment is confirmed.',
      bet: '🎯 <b>How to bet</b>\n1. Tap <b>Play Aviator</b> below.\n2. Wait for the betting phase (before take-off).\n3. Choose your amount and tap <b>Bet</b>.\n4. Watch the multiplier rise and tap <b>Cash Out</b> before the plane flies away.\n\nIf it flies away first, the bet is lost, so only bet what you can afford to lose.',
      cashout: '💸 <b>Cash out</b>\nWhile the plane is flying, tap the green <b>Cash Out</b> button. You win your bet × the current multiplier. If you wait too long and the plane flies away, the bet is lost.',
      auto: '⚙️ <b>Auto cash out</b>\nTurn on the <b>Auto Cash Out</b> switch in the bet panel and enter a multiplier (e.g. 2.00x). Your bet is cashed out automatically at exactly that multiplier.',
      safe: '🛡 <b>Play safe</b>\n• Set a budget and stick to it.\n• Never chase losses.\n• Big multipliers are rare – every round is random.\n• Take breaks. If it stops being fun, stop.',
      unknown: (n) => `Sorry ${esc(n)}, I did not get that. Ask me about <b>deposit</b>, <b>bet</b>, <b>cash out</b>, <b>auto</b> or <b>safe</b>, or send /help.`,
      muted: '🔕 Aviator alerts are off. Send /alerts_on to turn them back on.',
      unmuted: '🔔 Aviator alerts are on. Send /alerts_off to mute them.',
      playLbl: '✈️ Play Aviator', depLbl: '💰 Deposit', muteLbl: '🔕 Mute alerts',
    },
    am: {
      hello: (n, bot) => `ሰላም ${esc(n)}! 👋 እንኳን ወደ ${esc(bot)} በደህና መጡ።\nስለ <b>ገንዘብ ማስገባት</b>፣ <b>መወራረድ</b> እና <b>ገንዘብ ማውጣት</b> ልረዳዎ እችላለሁ። ይጠይቁኝ ወይም /help ይላኩ።`,
      help: '🤖 <b>የምረዳባቸው ነገሮች:</b>\n• <b>ገንዘብ አስገባ</b> – ብር እንዴት እንደሚያስገቡ\n• <b>bet</b> – እንዴት እንደሚወራረዱ\n• <b>cash out</b> – እንዴት እንደሚያሸንፉ\n• <b>auto</b> – ራስ-ሰር cash out\n• <b>safe</b> – በኃላፊነት መጫወት\n\nማሳወቂያ: /alerts_off ለማጥፋት፣ /alerts_on ለማብራት።',
      deposit: '💰 <b>ገንዘብ እንዴት እንደሚያስገቡ</b>\n1. ከታች ያለውን <b>ገንዘብ አስገባ</b> ቁልፍ ይጫኑ።\n2. የክፍያ አማራጭ ይምረጡ እና የብር መጠን ያስገቡ።\n3. በትክክል ያንኑ የብር መጠን ወደሚታየው አካውንት ይላኩ።\n4. ከክፍያ SMS ላይ ያለውን <b>የግብይት ቁጥር</b> ያስገቡ (ስክሪንሾት አይቀበልም)።\n5. ክፍያው ሲረጋገጥ ቀሪ ሂሳብዎ ይሞላል።',
      bet: '🎯 <b>እንዴት እንደሚወራረዱ</b>\n1. ከታች <b>Aviator ተጫወት</b> ይጫኑ።\n2. አውሮፕላኑ ከመነሳቱ በፊት ያለውን የውርርድ ጊዜ ይጠብቁ።\n3. የብር መጠን መርጠው <b>Bet</b> ይጫኑ።\n4. ማባዣው ሲጨምር ይመልከቱ፤ አውሮፕላኑ ከመብረሩ በፊት <b>Cash Out</b> ይጫኑ።\n\nአውሮፕላኑ ቀድሞ ከበረረ ውርርዱ ይጠፋል፤ ማጣት የሚችሉትን ያህል ብቻ ይወራረዱ።',
      cashout: '💸 <b>Cash out</b>\nአውሮፕላኑ በሚበርበት ጊዜ አረንጓዴውን <b>Cash Out</b> ቁልፍ ይጫኑ። ውርርድዎ × አሁን ያለው ማባዣ ያሸንፋሉ። ከዘገዩ እና አውሮፕላኑ ከበረረ ውርርዱ ይጠፋል።',
      auto: '⚙️ <b>ራስ-ሰር Cash Out</b>\nበውርርድ ሰሌዳው ላይ <b>Auto Cash Out</b>ን ያብሩ እና ማባዣ ያስገቡ (ለምሳሌ 2.00x)። ውርርድዎ በዚያ ማባዣ በትክክል ራሱ ይወጣል።',
      safe: '🛡 <b>በኃላፊነት ይጫወቱ</b>\n• በጀት ያውጡ እና ይከተሉት።\n• የጠፋን ለመመለስ አይሞክሩ።\n• ትልቅ ማባዣ በጣም አልፎ አልፎ ነው – ሁሉም ዙር በዕጣ ነው።\n• እረፍት ይውሰዱ። ደስታ ካልሆነ ያቁሙ።',
      unknown: (n) => `ይቅርታ ${esc(n)}፣ አልገባኝም። ስለ <b>deposit</b>፣ <b>bet</b>፣ <b>cash out</b>፣ <b>auto</b> ወይም <b>safe</b> ይጠይቁኝ፣ ወይም /help ይላኩ።`,
      muted: '🔕 የAviator ማሳወቂያ ጠፍቷል። ለማብራት /alerts_on ይላኩ።',
      unmuted: '🔔 የAviator ማሳወቂያ በርቷል። ለማጥፋት /alerts_off ይላኩ።',
      playLbl: '✈️ Aviator ተጫወት', depLbl: '💰 ገንዘብ አስገባ', muteLbl: '🔕 ማሳወቂያ አጥፋ',
    },
  };
  const tx = (lang) => T[lang] || T.am;

  /* ---------------- chat intents ---------------- */
  const INTENTS = [
    ['deposit', /deposit|top ?up|add (money|funds)|fund|telebirr|ገንዘብ ?(አስገባ|ማስገባት)|ማስገባት|ዲፖዚት|ብር ?(አስገባ|ላስገባ)/i],
    ['auto', /auto|ራስ/i],
    ['cashout', /cash ?out|collect|withdraw win|ማውጣት|ካሽ ?አውት/i],
    ['bet', /\bbet|play|stake|how.*(win|start)|ወራረድ|መወራረድ|ውርርድ|እንዴት.*(መጫወት|እጫወታለሁ)|ጨዋታ/i],
    ['safe', /safe|responsib|budget|addict|ኃላፊነት|በጀት/i],
    ['help', /^(help|menu|hi|hello|hey|selam|ሰላም|እርዳታ)\b/i],
  ];

  async function sendGuide(bot, row, chatId, lang, key) {
    const s = tx(lang);
    const kb = [];
    if (key === 'deposit') kb.push(depositBtn(row, s.depLbl));
    if (key === 'bet' || key === 'cashout' || key === 'auto') kb.push(playBtn(row, s.playLbl));
    await bot.sendMessage(chatId, s[key], { parse_mode: 'HTML', reply_markup: kb.length && kb[0].length ? { inline_keyboard: kb } : undefined });
  }

  // Greeting shown right after /start. Returns text to prepend to the existing reply.
  function greeting(row, user, lang) { return tx(lang).hello(nameOf(user), row.name || 'the game'); }

  const lastHelp = new Map();
  // Called for plain messages that no other handler took. Returns true if it answered.
  async function handleText(bot, row, msg, user) {
    const text = (msg.text || '').trim();
    if (!text) return false;
    const chatId = msg.chat.id, lang = getLang ? getLang(row.id, msg.from.id) : 'am';

    if (/^\/alerts_off\b/i.test(text)) { await setPref(row.id, msg.from.id, false); await bot.sendMessage(chatId, tx(lang).muted); return true; }
    if (/^\/alerts_on\b/i.test(text)) { await setPref(row.id, msg.from.id, true); await bot.sendMessage(chatId, tx(lang).unmuted); return true; }
    if (/^\/help\b/i.test(text)) { await bot.sendMessage(chatId, tx(lang).help, { parse_mode: 'HTML' }); return true; }
    if (text.startsWith('/')) return false;                       // other commands belong to other handlers

    const hit = INTENTS.find(([, re]) => re.test(text));
    if (hit) {
      if (hit[0] === 'help') await bot.sendMessage(chatId, tx(lang).help, { parse_mode: 'HTML' });
      else await sendGuide(bot, row, chatId, lang, hit[0]);
      return true;
    }
    // unknown text: answer at most once a minute per player so we never get noisy
    const k = `${row.id}:${msg.from.id}`;
    if (Date.now() - (lastHelp.get(k) || 0) < 60000) return false;
    lastHelp.set(k, Date.now());
    await bot.sendMessage(chatId, tx(lang).unknown(nameOf(user)), { parse_mode: 'HTML' });
    return true;
  }

  // Inline "mute" button on alerts. Returns true if it handled the callback.
  async function handleCallback(bot, row, q) {
    if (!q.data || !q.data.startsWith('av:')) return false;
    const lang = getLang ? getLang(row.id, q.from.id) : 'am';
    const on = q.data === 'av:unmute';
    await setPref(row.id, q.from.id, on);
    await bot.answerCallbackQuery(q.id, { text: on ? tx(lang).unmuted : tx(lang).muted, show_alert: false });
    return true;
  }

  /* ---------------- alert preferences ---------------- */
  async function setPref(botId, tgId, enabled) {
    const { error } = await db.from('aviator_alert_prefs')
      .upsert({ bot_id: botId, telegram_id: tgId, enabled, updated_at: new Date().toISOString() }, { onConflict: 'bot_id,telegram_id' });
    if (error) console.error('[av-assistant] pref error:', error.message);
  }

  async function recipients(botId) {
    const prefs = new Map();
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from('aviator_alert_prefs').select('telegram_id,enabled').eq('bot_id', botId).range(from, from + 999);
      if (error) throw error;
      data.forEach((p) => prefs.set(String(p.telegram_id), p.enabled));
      if (data.length < 1000) break;
    }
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

  function alertText(kind, x, user, lang) {
    const n = esc(nameOf(user)), m = Number(x).toFixed(2);
    if (lang === 'en') return kind === 'crash'
      ? `✈️ ${n}, the Aviator just flew away at <b>${m}x</b>! Next round starts in seconds.`
      : `🚀 ${n}, the Aviator is flying high right now — <b>${m}x</b> and climbing!`;
    return kind === 'crash'
      ? `✈️ ${n}፣ አቪዬተሩ አሁን በ <b>${m}x</b> በረረ! ቀጣዩ ዙር በጥቂት ሰከንዶች ውስጥ ይጀምራል።`
      : `🚀 ${n}፣ አቪዬተሩ አሁን <b>${m}x</b> ላይ እየበረረ ነው!`;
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
            const lang = getLang ? getLang(row.id, u.telegram_id) : 'am';
            const kb = [playBtn(row, tx(lang).playLbl).concat([])].filter((r) => r.length);
            kb.push([{ text: tx(lang).muteLbl, callback_data: 'av:mute' }]);
            try {
              await entry.bot.sendMessage(u.telegram_id, alertText(kind, x, u, lang), { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } });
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

  /* ---------------- hook into the Aviator engine ---------------- */
  const events = app.get('aviatorEvents');
  if (events) {
    if (MODE === 'crash' || MODE === 'both') events.on('crash', (e) => { if (e.crash >= MIN_X) sendAlerts('crash', e.crash); });
    if (MODE === 'live' || MODE === 'both') events.on('high', (e) => { if (e.mult >= MIN_X) sendAlerts('high', e.mult); });
  } else console.warn('[av-assistant] aviatorEvents not found: mount aviator.js before this file.');

  return { greeting, handleText, handleCallback };
};
