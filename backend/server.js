require('dotenv').config();
const presence = require('./presence');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const TelegramBot = require('node-telegram-bot-api');
const { createClient } = require('@supabase/supabase-js');

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  PUBLIC_URL,
  FRONTEND_URL,
  ADMIN_PASSWORD,
  JWT_SECRET,
  WEBHOOK_SECRET,
  PORT = 3000,
} = process.env;

for (const [k, v] of Object.entries({
  SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, PUBLIC_URL,
  ADMIN_PASSWORD, JWT_SECRET, WEBHOOK_SECRET,
})) {
  if (!v) { console.error(`Missing env var: ${k}`); process.exit(1); }
}

// A player blocked the bot, deleted the chat or closed their account: Telegram answers 403 and there is nothing to fix.
// Hide only those; every other unhandled error is still printed.
process.on('unhandledRejection', (reason) => {
  const msg = String((reason && (reason.message || (reason.response && reason.response.body && reason.response.body.description))) || reason || '');
  if (/ETELEGRAM: 403|bot was blocked by the user|user is deactivated|chat not found|bot can't initiate/i.test(msg)) return;
  console.error('Unhandled rejection:', reason);
});

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const app = express();
// P2P payment proofs arrive as base64 JSON, so only that route family gets a bigger limit.
app.use('/api/p2p', express.json({ limit: '1mb' }));
// Store: item photos and payment screenshots arrive as base64 JSON.
app.use(/^\/api\/store\/\d+\/admin/, express.json({ limit: '12mb' })); // admin uploads squad photos inside Telegram
app.use('/api/store', express.json({ limit: '2mb' }));
app.use('/api/admin/store', express.json({ limit: '12mb' }));
app.use(/^\/api\/mini\/\d+\/gadmin\/(broadcast|logos|posts)/, express.json({ limit: '4mb' })); // broadcast photo, scheduled post photo + game logo uploads
app.use('/api/admin/daily-coupon/logo', express.json({ limit: '4mb' })); // daily coupon: bot logo upload
app.use('/api/bonuses/admin', express.json({ limit: '4mb' })); // Ethio Bonuses dashboard: platform logo uploads
app.use('/api/admin/lobby', express.json({ limit: '4mb' })); // Game Lobby admin: logo uploads arrive as base64
app.use('/api/premium', express.json({ limit: '8mb' })); // Premium page: a post image arrives as base64
app.use(express.json());
// Browsers send the site address without a trailing slash, so ignore one in FRONTEND_URL.
app.use(cors({ origin: FRONTEND_URL ? FRONTEND_URL.trim().replace(/\/+$/, '') : '*' }));

/* ------------------------------------------------------------------ */
/* Bot registry: botId -> { row, bot }                                 */
/* ------------------------------------------------------------------ */
const registry = new Map();
app.set('botRegistry', registry); // so bingo.js / wallet-bot.js can notify users

const stripAt = (s) => s.replace(/^@/, '');

// Escape characters that would break Telegram's Markdown formatting
const md = (s) => String(s).replace(/([_*`\[])/g, '\\$1');

// Admin input, one button per line: "Button text | https://... " (or "@botname" / "t.me/...")
// These are fully custom buttons the admin controls — nothing is fixed to
// "join channel" / "join group" anymore.
function parseLinks(raw) {
  const out = [];
  for (const line of String(raw || '').split('\n')) {
    const l = line.trim();
    if (!l) continue;
    const i = l.indexOf('|');
    const text = i === -1 ? '' : l.slice(0, i).trim();
    let url = (i === -1 ? l : l.slice(i + 1)).trim();
    if (url.startsWith('@')) url = `https://t.me/${url.slice(1)}`;
    else if (/^t\.me\//i.test(url)) url = `https://${url}`;
    if (!/^https:\/\/\S+$/i.test(url)) throw new Error(`Invalid link: "${l}"`);
    if (!text) throw new Error(`Missing button text: "${l}"`);
    out.push({ text: text.slice(0, 60), url });
  }
  if (out.length > 10) throw new Error('Maximum 10 buttons');
  return out;
}

// Every link button the user is expected to open, each with a stable key so
// clicks can be recorded and checked later. Order matches what the user sees.
function requiredButtons(row) {
  const out = [];
  if (row.channel) out.push({ key: 'channel', text: 'Join Channel', url: `https://t.me/${stripAt(row.channel)}` });
  if (row.group_chat) out.push({ key: 'group', text: 'Join Group', url: `https://t.me/${stripAt(row.group_chat)}` });
  // Keyed by a hash of the destination, not by position: if the admin reorders
  // or renames buttons, past clicks stay attached to the same link, and a
  // changed link correctly counts as "not clicked yet".
  (row.extra_links || []).forEach((l) => out.push({
    key: 'u:' + crypto.createHash('sha1').update(l.url).digest('hex').slice(0, 12),
    text: l.text,
    url: l.url,
  }));
  return out;
}

// The Mini App is a page on your Vercel frontend (app.html). Telegram opens it
// inside the chat, so there is no "Open Link?" confirmation popup. It must be
// https, or Telegram refuses to send the button.
const MINIAPP_BASE = FRONTEND_URL && /^https:\/\//i.test(FRONTEND_URL)
  ? FRONTEND_URL.replace(/\/$/, '') : null;
if (!MINIAPP_BASE) {
  console.warn('FRONTEND_URL is missing or not https: "must open every button" cannot be enforced.');
}

// Label of the chat button that launches the Mini App. Change it here.
const TASKS_BUTTON_TEXT = 'Open Tasks';

// Registration now uses plain link buttons that open directly in Telegram
// (no Mini App), so per-button click tracking is off. The Mini App is still
// used for wallet/bingo via MINIAPP_BASE. Membership is still enforced at
// Continue when the admin turns on "verify" (channel + group).
const trackingOn = () => false;

function keyboard(row) {
  const cont = [{ text: row.continue_text || 'Continue', callback_data: 'continue' }];
  if (trackingOn(row)) {
    return {
      inline_keyboard: [
        [{ text: TASKS_BUTTON_TEXT, web_app: { url: `${MINIAPP_BASE}/app?b=${row.id}` } }],
        cont,
      ],
    };
  }
  // No enforcement: plain direct buttons, which open instantly with no popup.
  return {
    inline_keyboard: [
      ...requiredButtons(row).map((b) => [{ text: b.text, url: b.url }]),
      cont,
    ],
  };
}

// Verifies the signed login data Telegram gives a Mini App (initData) using
// the bot's own token, exactly as Telegram documents. Returns the Telegram
// user, or null if it is missing, forged, or older than 24 hours.
function verifyInitData(initData, botToken) {
  try {
    const params = new URLSearchParams(String(initData || ''));
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const check = [...params.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const expected = crypto.createHmac('sha256', secret).update(check).digest('hex');
    if (hash.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected))) return null;
    const authDate = Number(params.get('auth_date'));
    if (!authDate || Date.now() / 1000 - authDate > 24 * 60 * 60) return null;
    const user = JSON.parse(params.get('user'));
    return user && Number.isInteger(user.id) ? user : null;
  } catch { return null; }
}

// Which of the required buttons has this user NOT opened yet?
async function unclickedButtons(row, telegramId) {
  const needed = requiredButtons(row);
  if (!needed.length) return [];
  const { data, error } = await db.from('button_clicks')
    .select('button_key').eq('bot_id', row.id).eq('telegram_id', telegramId);
  if (error) throw error;
  const done = new Set((data || []).map((c) => c.button_key));
  return needed.filter((b) => !done.has(b.key));
}

async function isMember(bot, chat, userId) {
  try {
    const m = await bot.getChatMember(chat, userId);
    return ['member', 'administrator', 'creator'].includes(m.status);
  } catch (err) {
    console.error(`getChatMember failed (${chat}):`, err.message);
    return false;
  }
}

// Short, human-shareable referral code (uppercase letters + digits, no 0/O/1/I).
function genReferralCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

async function uniqueReferralCode(botId) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = genReferralCode();
    const { data } = await db.from('bot_users')
      .select('telegram_id').eq('bot_id', botId).eq('referral_code', code).maybeSingle();
    if (!data) return code;
  }
  // Astronomically unlikely, but fall back to something guaranteed unique.
  return genReferralCode() + Date.now().toString(36).slice(-3).toUpperCase();
}

const referralLink = (botUsername, code) => `https://t.me/${botUsername}?start=${code}`;

/* ------------------------------------------------------------------ */
/* Main menu (reply keyboard) shown after registration                 */
/* ------------------------------------------------------------------ */
// The keyboard itself is built in wallet-bot.js (extendedMenu); Profile and
// Promote are no longer on it but still answer if an old keyboard sends them.
// The label text is what Telegram sends back when the user taps a button,
// so these strings are matched exactly.
// Play/Deposit/Withdraw/Language/Agent/Promo/Guide labels live in wallet-bot.js
// (MENU_EXTRA). Balance and Invite below must match LEGACY_LABELS there.
const MENU = {
  profile: '👤 ፕሮፋይል',
  balance: '📊 ቀሪ ሂሳብ',
  invite: '👥 ጓደኞችን ጋብዝ',
  promote: '📣 ድርጅቱን አስተዋውቅ',
};

const baseMenu = () => walletBot.extendedMenu({ balance: MENU.balance, invite: MENU.invite });

// Gives a user a referral code if they don't have one yet (older users, or
// anyone created before the referral program existed). Returns the code.
async function ensureReferralCode(botId, user) {
  if (user.referral_code) return user.referral_code;
  const code = await uniqueReferralCode(botId);
  await db.from('bot_users').update({ referral_code: code })
    .eq('bot_id', botId).eq('telegram_id', user.telegram_id);
  return code;
}

// How many people this user invited, and how many of them finished registering.
async function inviteCounts(botId, telegramId) {
  const { data, error } = await db.from('bot_users')
    .select('bonus_given').eq('bot_id', botId).eq('referred_by', telegramId);
  if (error) throw error;
  const rows = data || [];
  return { invited: rows.length, completed: rows.filter((u) => u.bonus_given).length };
}

async function upsertUser(botId, from, referredByCode) {
  const { data: existing } = await db
    .from('bot_users').select('*')
    .eq('bot_id', botId).eq('telegram_id', from.id).maybeSingle();

  if (existing) {
    // Keep username/name fresh, but never touch referral fields once set.
    await db.from('bot_users').update({
      username: from.username || null,
      first_name: from.first_name || null,
    }).eq('bot_id', botId).eq('telegram_id', from.id);
    return { ...existing, username: from.username || null, first_name: from.first_name || null };
  }

  let referredBy = null;
  if (referredByCode) {
    const { data: referrer } = await db.from('bot_users')
      .select('telegram_id').eq('bot_id', botId).eq('referral_code', referredByCode).maybeSingle();
    // Can't refer yourself, and the code must belong to this bot.
    if (referrer && referrer.telegram_id !== from.id) referredBy = referrer.telegram_id;
  }

  const code = await uniqueReferralCode(botId);
  const { data, error } = await db.from('bot_users').insert({
    bot_id: botId,
    telegram_id: from.id,
    username: from.username || null,
    first_name: from.first_name || null,
    referral_code: code,
    referred_by: referredBy,
  }).select().single();

  if (error) {
    // Someone else inserted the same user concurrently (rare double /start) — just fetch it.
    const { data: fetched } = await db.from('bot_users').select('*')
      .eq('bot_id', botId).eq('telegram_id', from.id).single();
    return fetched;
  }
  return data;
}

function attachHandlers(entry) {
  const { bot } = entry;
  // Always read fresh settings so admin edits apply instantly
  const row = () => entry.row;
  if (row().bot_type === 'bingoonly') bingoMenu.guard(bot);   // falls back to plain buttons if Telegram refuses the premium icons
  // Bingo only bots get their own menu (bingo-menu.js); every other bot keeps the standard one.
  const mainMenu = () => (row().bot_type === 'bingoonly' ? bingoMenu.markup(bot) : baseMenu());

  const startHandler = async (msg, match) => {
    try {
      // P2P bots have no registration bonus: they just open the Cross P2P Mini App.
      if (row().bot_type === 'bonuses') return;
      if (row().bot_type === 'p2p') return p2p.handleStart(bot, row(), msg);
      if (row().bot_type === 'invest') return invest.handleStart(bot, row(), msg, match && match[1]);
      if (row().bot_type === 'store') return store.handleStart(bot, row(), msg);
      const referredByCode = (match && match[1] || '').trim().toUpperCase() || null;
      const user = await upsertUser(row().id, msg.from, referredByCode);
      if (user.bonus_given) {
        await bot.sendMessage(msg.chat.id, avAssistant.greeting(row(), user, walletBot.getLang(row().id, msg.from.id)), { parse_mode: 'HTML' }); // "Hi @username!" + what the assistant can do
        return bot.sendMessage(
          msg.chat.id,
          `You are already registered.\nBalance: *${Number(user.balance)} birr*`,
          { parse_mode: 'Markdown', reply_markup: mainMenu() }
        );
      }
      const r = row();
      const hasButtons = requiredButtons(r).length > 0;
      const cont = md(r.continue_text || 'Continue');
      const steps = trackingOn(r)
        ? `Tap *${md(TASKS_BUTTON_TEXT)}* and open *every* task, then tap *${cont}* to receive your *${Number(r.bonus)} birr* registration bonus.`
        : hasButtons
          ? `Complete the steps below, then tap *${cont}* to receive your *${Number(r.bonus)} birr* registration bonus.`
          : `Tap *${cont}* to receive your *${Number(r.bonus)} birr* registration bonus.`;
      await bot.sendMessage(
        msg.chat.id,
        `Welcome to ${md(r.name)}${user.username || user.first_name ? `, ${md(user.username ? '@' + user.username : user.first_name)}` : ''}.\n\n${steps}`,
        { parse_mode: 'Markdown', reply_markup: keyboard(r) }
      );
    } catch (err) {
      console.error('/start error:', err);
      bot.sendMessage(msg.chat.id, 'Something went wrong. Please try again.');
    }
  };
  bot.onText(/\/start(?:\s+(\S+))?/, startHandler);

  // Menu buttons arrive as ordinary text messages. Only registered users
  // (bonus claimed) get answers; anyone else is pointed back to /start.
  bot.on('message', async (msg) => {
    const text = walletBot.normalizeLabel((msg.text || '').trim());
    const r = row();

    if (r.bot_type === 'bonuses') return;
    // Bingo only bots: the Start button behaves like /start.
    if (r.bot_type === 'bingoonly' && bingoMenu.keyOf(msg.text) === 'start') return startHandler(msg, null);
    // Invest website bots only point people to the website.
    if (r.bot_type === 'invest') {
      if (msg.text && !msg.text.startsWith('/')) invest.handleStart(bot, r, msg, null).catch(console.error);
      return;
    }
    // P2P bots only point people to the Mini App.
    if (r.bot_type === 'p2p') {
      if (text && !text.startsWith('/')) p2p.handleStart(bot, r, msg).catch(console.error);
      return;
    }
    if (r.bot_type === 'store') {
      if (text && !text.startsWith('/')) store.handleStart(bot, r, msg).catch(console.error);
      return;
    }

    // Deposit/Withdraw/Play + their multi-step conversation replies.
    // Checked for ANY registered user, since a bare number (deposit amount,
    // phone) won't match the fixed MENU labels below.
    try {
      const { data: existingUser } = await db.from('bot_users').select('*')
        .eq('bot_id', r.id).eq('telegram_id', msg.from.id).maybeSingle();
      if (existingUser && existingUser.bonus_given) {
        if (r.bot_type === 'bingoonly' && await bingoMenu.handle(bot, r, msg, existingUser)) return;
        const handled = await walletBot.handleWalletMessage(bot, r, msg, existingUser);
        if (handled) return;
        if (!Object.values(MENU).includes(text) && await avAssistant.handleText(bot, r, msg, existingUser)) return; // deposit / bet guide + /alerts_on /alerts_off /help
      }
    } catch (err) {
      console.error('wallet message error:', err);
    }

    if (!Object.values(MENU).includes(text)) return;
    try {
      const { data: user } = await db.from('bot_users').select('*')
        .eq('bot_id', r.id).eq('telegram_id', msg.from.id).maybeSingle();

      if (!user || !user.bonus_given) {
        return bot.sendMessage(msg.chat.id, 'Please send /start and finish registration first.');
      }
      const chatId = msg.chat.id;

      if (text === MENU.profile) {
        const name = md(user.first_name || user.username || 'User');
        const joined = user.created_at ? String(user.created_at).slice(0, 10) : '-';
        return bot.sendMessage(chatId,
          `👤 *Profile*\nName: ${name}\n` +
          `${user.username ? `Username: @${md(user.username)}\n` : ''}` +
          `ID: \`${user.telegram_id}\`\nJoined: ${joined}`,
          { parse_mode: 'Markdown', reply_markup: mainMenu() });
      }

      if (text === MENU.balance) {
        return bot.sendMessage(chatId,
          `💰 *Balance*\n*${Number(user.balance)} birr*`,
          { parse_mode: 'Markdown', reply_markup: mainMenu() });
      }

      // Invite & Promote both need the referral program to be on.
      if (!((Number(r.referral_bonus) > 0 || Number(r.referral_deposit_bonus_pct) > 0) && r.bot_username)) {
        return bot.sendMessage(chatId, 'Invitations are not available right now.', { reply_markup: mainMenu() });
      }
      const code = await ensureReferralCode(r.id, user);
      const link = referralLink(r.bot_username, code);

      if (text === MENU.invite) {
        const c = await inviteCounts(r.id, user.telegram_id);
        return bot.sendMessage(chatId,
          `🔗 *Invite & Earn*\n` +
          (Number(r.referral_bonus) > 0 ? `Earn *${Number(r.referral_bonus)} birr* for every friend who joins and claims their bonus.\n` : '') +
          (Number(r.referral_deposit_bonus_pct) > 0 ? `Plus *${Number(r.referral_deposit_bonus_pct)}%* of every deposit your friends make.\n` : '') + '\n' +
          `Your link:\n${link}\n\n` +
          `Invited: *${c.invited}*\nCompleted: *${c.completed}*`,
          { parse_mode: 'Markdown', disable_web_page_preview: true, reply_markup: mainMenu() });
      }

      if (text === MENU.promote) {
        const shareText = `Join and get a bonus: ${Number(r.bonus)} birr`;
        return bot.sendMessage(chatId,
          `📣 *Promote*\nTap the button to send your invite link to friends or groups.`,
          {
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: [[{
              text: 'Share Referral Link',
              url: `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`,
            }]] },
          });
      }
    } catch (err) {
      console.error('menu error:', err);
      bot.sendMessage(msg.chat.id, 'Something went wrong. Please try again.');
    }
  });

  bot.on('callback_query', async (q) => {
    if (row().bot_type === 'bonuses') return;
    const chatId = q.message.chat.id;
    const messageId = q.message.message_id;
    try {
      if (await bingoMenu.handleCallback(bot, row(), q)) return;
      if (await walletBot.handleWalletCallback(bot, row(), q)) return;
      if (await avAssistant.handleCallback(bot, row(), q)) return;
      if (q.data !== 'continue') return bot.answerCallbackQuery(q.id);

      const r = row();
      const user = await upsertUser(r.id, q.from);

      if (user.bonus_given) {
        return bot.answerCallbackQuery(q.id, {
          text: 'You already received your bonus.', show_alert: true,
        });
      }

      // Every button must have been opened before Continue is allowed.
      if (trackingOn(r)) {
        const missing = await unclickedButtons(r, q.from.id);
        if (missing.length) {
          const names = missing.map((b) => `• ${b.text}`).join('\n');
          const head = `Tap ${TASKS_BUTTON_TEXT} and open all tasks first (${missing.length} left)`;
          const text = `${head}:\n${names}`;
          return bot.answerCallbackQuery(q.id, {
            text: text.length > 200 ? `${head}.` : text,
            show_alert: true,
          });
        }
      }

      // Membership check only runs when the admin has both set a
      // channel/group AND turned verification on. If either is left
      // blank, joining is not required.
      if (r.verify && r.channel && r.group_chat) {
        const [inChannel, inGroup] = await Promise.all([
          isMember(bot, r.channel, q.from.id),
          isMember(bot, r.group_chat, q.from.id),
        ]);
        if (!inChannel || !inGroup) {
          const missing = [];
          if (!inChannel) missing.push('the channel');
          if (!inGroup) missing.push('the group');
          return bot.answerCallbackQuery(q.id, {
            text: `Please join ${missing.join(' and ')} first.`, show_alert: true,
          });
        }
      }

      const { data, error } = await db.rpc('claim_bonus_with_referral', {
        p_bot_id: r.id, p_telegram_id: q.from.id,
        p_amount: r.bonus_open === false ? 0 : Number(r.bonus), p_referral_amount: Number(r.referral_bonus || 0),
      });
      if (error) throw error;
      const res = Array.isArray(data) ? data[0] : data;

      // The user only ever sees a confirmation in the chat. If the admin
      // configured a continue_url (e.g. a Mini App startapp link), it is
      // never shown as text — the button below silently opens it.
      await bot.answerCallbackQuery(q.id, {
        text: res.credited ? 'Bonus added.' : 'Bonus already claimed.',
      });

      const balanceText =
        `Registration complete.\nYou received *${Number(r.bonus)} birr* as a registration bonus.\n` +
        `Balance: *${Number(res.new_balance)} birr*`;

      const buttons = [];
      if (r.continue_url) buttons.push([{ text: 'Open', url: r.continue_url }]);
      if (Number(r.referral_bonus) > 0 && r.bot_username) {
        // Users created before the referral program existed won't have a
        // code yet — assign one now so their Share button always works.
        let code = user.referral_code;
        if (!code) {
          code = await uniqueReferralCode(r.id);
          await db.from('bot_users').update({ referral_code: code })
            .eq('bot_id', r.id).eq('telegram_id', q.from.id);
        }
        const link = referralLink(r.bot_username, code);
        const shareText = `Join and get a bonus: ${Number(r.bonus)} birr`;
        buttons.push([{
          text: 'Share Referral Link',
          url: `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`,
        }]);
      }

      await bot.editMessageText(balanceText, {
        chat_id: chatId, message_id: messageId, parse_mode: 'Markdown',
        ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
      });

      // A message can carry only one kind of keyboard, so the menu goes in
      // its own short follow-up message.
      await bot.sendMessage(chatId, 'Use the menu below.', { reply_markup: mainMenu() });
    } catch (err) {
      console.error('callback error:', err);
      bot.answerCallbackQuery(q.id, { text: 'Error, please try again.', show_alert: true });
    }
  });
}

async function startBot(row) {
  const bot = new TelegramBot(row.token); // webhook mode
  const entry = { row, bot };
  if (row.bot_type === 'lobby') { if (lobby) lobby.attach(entry); } else if (row.bot_type !== 'bonuses' && row.bot_type !== 'sales' && row.bot_type !== 'toto') attachHandlers(entry); // Ethio Bonuses bots are answered by bonuses.js, sales bots by sales-bot.js, Toto Trade bots by toto.js
  await bot.setWebHook(`${PUBLIC_URL}/telegram/webhook/${row.id}`, {
    secret_token: WEBHOOK_SECRET,
    allowed_updates: row.bot_type === 'sales'
      ? ['message', 'callback_query', 'business_connection', 'business_message', 'edited_business_message', 'deleted_business_messages']
      : ['p2p', 'store', 'bonuses', 'toto', 'lobby', 'invest'].includes(row.bot_type)
        ? ['message', 'callback_query', 'my_chat_member']
        : ['message', 'callback_query', 'my_chat_member', 'chat_member'], // game bots also hear when somebody leaves a channel (games join gate)
  });
  registry.set(row.id, entry);
  if (row.bot_type === 'bonuses' && bonuses) await bonuses.onStart(row);
  if (row.bot_type === 'sales' && sales) await sales.onStart(row);
  if (row.bot_type === 'toto' && toto) await toto.onStart(row);
}

async function stopBot(id) {
  const entry = registry.get(id);
  if (!entry) return;
  try { await entry.bot.deleteWebHook(); } catch (_) {}
  registry.delete(id);
}

/* ------------------------------------------------------------------ */
/* Telegram webhook (one route, many bots)                             */
/* ------------------------------------------------------------------ */
let channels = { handleMyChatMember: async () => {} }; // replaced once mounted below
let bonuses = null; // Ethio Bonuses bots (bonuses.js), mounted below
let sales = null;   // subscription sales bots (sales-bot.js), mounted below
let toto = null;    // Toto Trade bots (toto.js), mounted below
let lobby = null;   // Game Lobby bots (lobby.js), mounted below
app.post('/telegram/webhook/:id', (req, res) => {
  if (req.get('X-Telegram-Bot-Api-Secret-Token') !== WEBHOOK_SECRET) {
    return res.sendStatus(401);
  }
  const entry = registry.get(Number(req.params.id));
  if (!entry) return res.sendStatus(404);
  // Ethio Bonuses bots are handled by bonuses.js
  if (entry.row.bot_type === 'bonuses') {
    res.sendStatus(200);
    if (bonuses) bonuses.handleUpdate(entry.row, req.body || {}).catch((e) => console.error('[bonuses] update error:', e.message));
    return;
  }
  // Subscription sales bots are handled by sales-bot.js (normal chats and Telegram Business chats)
  if (entry.row.bot_type === 'sales') {
    res.sendStatus(200);
    if (sales) sales.handleUpdate(entry.row, req.body || {}).catch((e) => console.error('[sales] update error:', e.message));
    return;
  }
  // Toto Trade bots are handled by toto.js
  if (entry.row.bot_type === 'toto') {
    res.sendStatus(200);
    if (toto) toto.handleUpdate(entry.row, req.body || {}).catch((e) => console.error('[toto] update error:', e.message));
    return;
  }
  if (req.body && req.body.my_chat_member) {
    channels.handleMyChatMember(entry.row.id, req.body.my_chat_member);
  }
  entry.bot.processUpdate(req.body);
  res.sendStatus(200);
});

/* ------------------------------------------------------------------ */
/* Admin auth (signed token, no extra dependencies)                    */
/* ------------------------------------------------------------------ */
const sign = (payload) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
};

const verify = (token) => {
  try {
    const [body, sig] = token.split('.');
    const expected = crypto.createHmac('sha256', JWT_SECRET).update(body).digest('base64url');
    if (sig.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    return payload.exp > Date.now() ? payload : null;
  } catch { return null; }
};

const requireAdmin = (req, res, next) => {
  const token = (req.get('Authorization') || '').replace('Bearer ', '');
  if (!verify(token)) return res.status(401).json({ error: 'Unauthorized' });
  next();
};

// Lobby admin routes accept the web admin password (Bot Manager) OR the lobby's own admin opening the app in Telegram.
const lobbyOrOwnerAuth = (req, res, next) => {
  const h = req.get('Authorization') || '';
  if (/^tma\s+/i.test(h)) {
    const entry = registry.get(Number(req.params.botId));
    if (!entry || entry.row.bot_type !== 'lobby') return res.status(403).json({ error: 'Not allowed.' });
    const user = verifyInitData(h.replace(/^tma\s+/i, ''), entry.row.token);
    if (user && entry.row.store_admin_telegram_id && String(entry.row.store_admin_telegram_id) === String(user.id)) return next();
    return res.status(403).json({ error: 'You are not the admin of this lobby.' });
  }
  return requireAdmin(req, res, next);
};

/* ------------------------------------------------------------------ */
/* Bingo + wallet (deposit/withdraw) modules                           */
/* ------------------------------------------------------------------ */
const walletBot = require('./wallet-bot')(app, db, { requireAdmin, MINIAPP_BASE });
const bingoMenu = require('./bingo-menu')(app, db, { MINIAPP_BASE }); // chat menu for Bingo only bots (needs bingo-only.sql)
require('./bingo')(app, db, { requireAdmin, miniAuth, mainMenuFor: baseMenu, sendMessage: null });
require('./invest')(app, db, { miniAuth, registry, MINIAPP_BASE });   // Niko Invest: products, orders, wallet, admin page (needs invest.sql)
const invest = require('./invest-bot')({ db, MINIAPP_BASE });          // Niko Invest chat: /start opens the Mini App
require('./payments')(app, db, { miniAuth });   // two wallets + auto-verified deposits
require('./aviator')(app, db, { miniAuth, requireAdmin }); // Aviator game + admin earnings
const avAssistant = require('./aviator-assistant')(app, db, { MINIAPP_BASE, getLang: walletBot.getLang }); // greeting, high-flight alerts and deposit/bet guide in bot chats (needs aviator-assistant.sql)
require('./game-admin')(app, db, { miniAuth, MINIAPP_BASE, presence }); // per-bot admins: stats, settings, coupons, broadcast
require('./agents')(app, db, { miniAuth, MINIAPP_BASE }); // promotion agents: invited users, balance, their deposits (needs agents.sql)
require('./profile')(app, db, { miniAuth }); // player profile page: balances, history, game stats
require('./human-check')(app, db, { requireAdmin }); // Protection screen: human check, join check and the games join gate (tables bot_guard_settings, human_checks)
require('./scheduled-posts')(app, db, { miniAuth, MINIAPP_BASE }); // scheduled / automatic posts (Admin > Posts)
require('./invite-contest')(app, db, { requireAdmin, miniAuth, registry: { get: (id) => (app.get('botRegistry') ? app.get('botRegistry').get(id) : undefined) } }); // invitation contest: leaderboard, prizes, milestones (needs invite-contest.sql)
require('./daily-coupon')(app, db, { requireAdmin, MINIAPP_BASE }); // daily coupon picture posted 04:00 PM, reminders until 10:00 PM (needs daily-coupon.sql)
const kenoApi = require('./keno')(app, db, { miniAuth });      // Fast Keno
require('./instant-games')(app, db, { miniAuth });             // Mines + Coin Flip (sql/2026-12_mines_coinflip.sql)
require('./jetx')(app, db, { miniAuth });                       // JetX crash game (jetx.sql)
require('./chicken')(app, db, { miniAuth });                    // Chicken Road (chicken.sql)
require('./slots')(app, db, { miniAuth });                      // 77 Multi Hot slot (backend/slots.sql)
const sportsApi = require('./sports')(app, db, { miniAuth });    // sports betting (needs game-admin loaded first)
require('./partners')(app, db, { miniAuth, leagues: sportsApi.LEAGUES, paytable: kenoApi.PAYTABLE, port: PORT }); // partner API (sports, Aviator, Keno)
require('./jb-index')(app, db, { publicUrl: PUBLIC_URL, frontendUrl: FRONTEND_URL }); // Join & Earn platform (own tables jb_*, own admins, routes /jb/*)
const p2p = require('./p2p')(app, db, { requireAdmin, miniAuth, MINIAPP_BASE });
const store = require('./store')(app, db, { requireAdmin, miniAuth, MINIAPP_BASE });
const packages = require('./bonus-packages')(app, db, { frontendUrl: MINIAPP_BASE }); // Ethio Bonuses paid partner packages (own tables eb_pk_*); mounted first so its gate runs before the bonuses routes
bonuses = require('./bonuses')(app, db, { frontendUrl: MINIAPP_BASE }); // Ethio Bonuses bot type (own tables eb_*)
bonuses = packages.wrap(bonuses); // paid-package commands answer first, everything else goes to bonuses.js unchanged
require('./premium')(app, db, { packages }); // Premium mini-app page API (/api/premium/*) and the public groups/channels list
sales = require('./sales-bot')(app, db, { packages, frontendUrl: MINIAPP_BASE }); // subscription sales bot (Telegram Business + normal chats)
toto = require('./toto')(app, db, { miniAuth, frontendUrl: MINIAPP_BASE }); // Toto Trade bot type: marketplace mini app (own tables tt_*, run toto.sql once)
lobby = require('./lobby')(app, db, { miniAuth, requireAdmin: lobbyOrOwnerAuth, MINIAPP_BASE }); // Game Lobby bot type: own users + cashier (gl_*), same game engines (run sql/lobby.sql once)
channels = require('./channels')(app, db, {
  requireAdmin,
  getEntry: (id) => registry.get(Number(id)),
});

app.post('/api/admin/login', (req, res) => {
  const a = Buffer.from(String(req.body.password || ''));
  const b = Buffer.from(ADMIN_PASSWORD);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) return res.status(401).json({ error: 'Wrong password' });
  res.json({ token: sign({ exp: Date.now() + 12 * 60 * 60 * 1000 }) });
});

/* ------------------------------------------------------------------ */
/* Admin API: manage bots                                              */
/* ------------------------------------------------------------------ */
const publicBot = (b, stats = {}) => ({
  id: b.id, name: b.name, bot_username: b.bot_username,
  channel: b.channel || '', group_chat: b.group_chat || '', bonus: Number(b.bonus),
  verify: b.verify, active: b.active, created_at: b.created_at,
  extra_links: b.extra_links || [],
  continue_url: b.continue_url || '', continue_text: b.continue_text || 'Continue',
  referral_bonus: Number(b.referral_bonus || 0),
  require_all_clicks: b.require_all_clicks !== false,
  bingo_name: b.bingo_name || 'Bingo',
  bingo_enabled: b.bingo_enabled !== false,
  bingo_stakes: b.bingo_stakes || [10, 20, 50, 100],
  bingo_payout_pct: Number(b.bingo_payout_pct ?? 80),
  deposit_phone: b.deposit_phone || '0930008319',
  withdraw_min_deposit: Number(b.withdraw_min_deposit ?? 100),
  users: stats.users || 0, claimed: stats.claimed || 0,
  token_preview: '····' + b.token.slice(-6),
  bot_type: b.bot_type || 'bingo',
  bonus_open: b.bonus_open !== false,
  weekly_prizes: Array.isArray(b.weekly_prizes) ? b.weekly_prizes : [],
  p2p_platform_id: b.p2p_platform_id || null,
  store_admin_telegram_id: b.store_admin_telegram_id || null,
});

app.get('/api/admin/bots', requireAdmin, async (_req, res) => {
  const { data: bots, error } = await db.from('bots').select('*').order('id');
  if (error) return res.status(500).json({ error: error.message });

  const { data: users } = await db.from('bot_users').select('bot_id,bonus_given');
  const stats = {};
  (users || []).forEach((u) => {
    stats[u.bot_id] ||= { users: 0, claimed: 0 };
    stats[u.bot_id].users++;
    if (u.bonus_given) stats[u.bot_id].claimed++;
  });
  res.json(bots.map((b) => publicBot(b, stats[b.id])));
});

// Top inviters leaderboard. ?bot_id=<id|all>  ?days=<n|all>  (defaults: all, all)
app.get('/api/admin/top-inviters', requireAdmin, async (req, res) => {
  const botId = req.query.bot_id && req.query.bot_id !== 'all' ? Number(req.query.bot_id) : null;
  const days = req.query.days && req.query.days !== 'all' ? Number(req.query.days) : null;
  if ((botId !== null && !Number.isInteger(botId)) || (days !== null && !(days > 0 && days <= 3650))) {
    return res.status(400).json({ error: 'Invalid filter' });
  }

  const { data, error } = await db.rpc('top_inviters', { p_bot_id: botId, p_days: days, p_limit: 5 });
  if (error) {
    const missing = error.code === 'PGRST202' || /top_inviters/.test(error.message || '');
    return res.status(500).json({
      error: missing ? 'Leaderboard not set up yet. Run migration_v6.sql in Supabase.' : error.message,
    });
  }

  const { data: bots } = await db.from('bots').select('id,name');
  const names = Object.fromEntries((bots || []).map((b) => [b.id, b.name]));

  res.json((data || []).map((r) => ({
    bot_id: r.bot_id,
    bot_name: names[r.bot_id] || `Bot #${r.bot_id}`,
    telegram_id: r.telegram_id,
    username: r.username || null,
    first_name: r.first_name || null,
    invited: Number(r.invited),
    completed: Number(r.completed),
    last_invite: r.last_invite,
  })));
});

app.post('/api/admin/bots', requireAdmin, async (req, res) => {
  const { name, token, channel, group_chat, bonus, verify: v, continue_url, continue_text, referral_bonus, require_all_clicks, bot_type, p2p_platform_id, store_admin_telegram_id } = req.body;
  if (!name || !token) {
    return res.status(400).json({ error: 'name and token are required' });
  }

  // A bot is either Bingo (default) or P2P. A P2P bot must belong to one platform.
  const botType = bot_type === 'invest' ? 'invest' : bot_type === 'bingoonly' ? 'bingoonly' : bot_type === 'p2p' ? 'p2p' : bot_type === 'store' ? 'store' : bot_type === 'bonuses' ? 'bonuses' : bot_type === 'sales' ? 'sales' : bot_type === 'toto' ? 'toto' : bot_type === 'lobby' ? 'lobby' : 'bingo';
  let platformId = null;
  if (botType === 'p2p') {
    platformId = Number(p2p_platform_id);
    const { data: plat } = Number.isInteger(platformId)
      ? await db.from('p2p_platforms').select('id').eq('id', platformId).maybeSingle()
      : { data: null };
    if (!plat) return res.status(400).json({ error: 'Choose a P2P platform for this bot' });
  }
  // A store bot has one admin: that Telegram account gets the Admin switch inside the store.
  let storeAdminId = null;
  if (botType === 'store') {
    storeAdminId = Number(store_admin_telegram_id);
    if (!Number.isSafeInteger(storeAdminId) || storeAdminId <= 0) {
      return res.status(400).json({ error: 'Enter the store admin\'s numeric Telegram ID' });
    }
  }
  // An Ethio Bonuses bot has one controller admin (same field as the store admin). Only one such bot is allowed.
  if (botType === 'bonuses') {
    storeAdminId = Number(store_admin_telegram_id);
    if (!Number.isSafeInteger(storeAdminId) || storeAdminId <= 0) {
      return res.status(400).json({ error: 'Enter the controller\'s numeric Telegram ID' });
    }
    const { data: have } = await db.from('bots').select('id').eq('bot_type', 'bonuses').limit(1);
    if (have && have.length) return res.status(409).json({ error: 'An Ethio Bonuses bot already exists. Edit it or use Change token.' });
  }
  // A sales bot talks to customers for the controller. Only one is allowed; the controller ID is optional (he gets a ping when a customer asks for a person).
  if (botType === 'sales') {
    storeAdminId = store_admin_telegram_id ? Number(store_admin_telegram_id) : null;
    if (storeAdminId !== null && (!Number.isSafeInteger(storeAdminId) || storeAdminId <= 0)) {
      return res.status(400).json({ error: 'The controller\'s Telegram ID must be a number' });
    }
    const { data: have } = await db.from('bots').select('id').eq('bot_type', 'sales').limit(1);
    if (have && have.length) return res.status(409).json({ error: 'A subscription sales bot already exists. Edit it or use Change token.' });
  }
  // A Toto Trade bot is a marketplace. Its owner (superadmin) is the controller. Only one is allowed.
  if (botType === 'toto') {
    storeAdminId = Number(store_admin_telegram_id);
    if (!Number.isSafeInteger(storeAdminId) || storeAdminId <= 0) {
      return res.status(400).json({ error: 'Enter the owner\'s numeric Telegram ID' });
    }
    const { data: have } = await db.from('bots').select('id').eq('bot_type', 'toto').limit(1);
    if (have && have.length) return res.status(409).json({ error: 'A Toto Trade bot already exists. Edit it or use Change token.' });
  }
  // A Niko Invest bot is an investment platform inside the app. Its admin Telegram ID opens the Admin page. Several are allowed.
  if (botType === 'invest') {
    storeAdminId = Number(store_admin_telegram_id);
    if (!Number.isSafeInteger(storeAdminId) || storeAdminId <= 0) {
      return res.status(400).json({ error: 'Enter the admin\'s numeric Telegram ID' });
    }
  }
  // A Bingo only bot may have an admin: that Telegram ID opens the Admin page inside the app.
  if (botType === 'bingoonly' && store_admin_telegram_id) {
    storeAdminId = Number(store_admin_telegram_id);
    if (!Number.isSafeInteger(storeAdminId) || storeAdminId <= 0) {
      return res.status(400).json({ error: 'The admin Telegram ID must be a number' });
    }
  }
  // A Game Lobby bot may have its own admin (gets deposit / withdrawal alerts). Several lobbies are allowed.
  if (botType === 'lobby') {
    storeAdminId = store_admin_telegram_id ? Number(store_admin_telegram_id) : null;
    if (storeAdminId !== null && (!Number.isSafeInteger(storeAdminId) || storeAdminId <= 0)) {
      return res.status(400).json({ error: 'The admin Telegram ID must be a number' });
    }
  }
  if (continue_url && !/^https:\/\/\S+$/i.test(continue_url)) {
    return res.status(400).json({ error: 'Continue redirect must be a valid https:// URL' });
  }

  let links;
  try { links = parseLinks(req.body.extra_links); }
  catch (e) { return res.status(400).json({ error: e.message }); }

  // Validate the token with Telegram before saving
  let me;
  try {
    me = await new TelegramBot(token).getMe();
  } catch {
    return res.status(400).json({ error: 'Invalid bot token' });
  }

  const { data, error } = await db.from('bots').insert({
    name, token, bot_username: me.username,
    channel: channel ? (channel.startsWith('@') ? channel : '@' + channel) : null,
    group_chat: group_chat ? (group_chat.startsWith('@') ? group_chat : '@' + group_chat) : null,
    bonus: Number(bonus) || 20,
    verify: v !== false,
    extra_links: links,
    require_all_clicks: require_all_clicks !== false,
    continue_url: continue_url || null,
    continue_text: (continue_text || 'Continue').slice(0, 30),
    referral_bonus: referral_bonus === undefined || referral_bonus === '' ? 10 : Math.max(0, Number(referral_bonus) || 0),
    bot_type: botType,
    p2p_platform_id: platformId,
    store_admin_telegram_id: storeAdminId,
  }).select().single();

  if (error) {
    const dup = error.code === '23505';
    return res.status(dup ? 409 : 500).json({ error: dup ? 'This bot is already added' : error.message });
  }

  try {
    await startBot(data);
  } catch (err) {
    await db.from('bots').delete().eq('id', data.id);
    return res.status(500).json({ error: 'Webhook setup failed: ' + err.message });
  }
  res.status(201).json(publicBot(data));
});

// Release bonus: adds play-only bonus money (bot_users.balance) to one player or to every registered player.
// Bonus money can be played but never withdrawn; winnings made with it are withdrawable.
app.post('/api/admin/bots/:id/release-bonus', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const amount = Math.round(Number((req.body || {}).amount) * 100) / 100;
    const all = (req.body || {}).all === true;
    let tg = null;
    if (!(amount > 0) || amount > 100000) return res.status(400).json({ error: 'Enter a bonus amount between 1 and 100000.' });
    if (!all) {
      tg = Number((req.body || {}).telegram_id);
      if (!Number.isInteger(tg) || tg <= 0) return res.status(400).json({ error: 'Enter a Telegram ID, or leave it blank to release to everyone.' });
    }
    const { data: bot } = await db.from('bots').select('id').eq('id', id).maybeSingle();
    if (!bot) return res.status(404).json({ error: 'Bot not found.' });
    const { data, error } = await db.rpc('release_bonus', { p_bot_id: id, p_amount: amount, p_telegram_id: tg });
    if (error) {
      console.error('release_bonus error:', error);
      return res.status(500).json({ error: 'Could not release the bonus. Run bingo-only.sql in Supabase first.' });
    }
    const count = Number(data) || 0;
    res.json({ ok: true, count });

    // Tell the players, slowly, in the background (Telegram allows about 30 messages a second).
    if ((req.body || {}).notify !== false && count > 0) {
      const entry = registry.get(id);
      if (entry) {
        let ids = [tg];
        if (all) {
          const { data: us } = await db.from('bot_users').select('telegram_id').eq('bot_id', id).eq('bonus_given', true).limit(50000);
          ids = (us || []).map((u) => u.telegram_id);
        }
        const text = `A bonus of ${amount} ETB was added to your bonus balance. Bonus money is for playing only. Anything you win with it can be withdrawn.`;
        (async () => {
          for (const t of ids) {
            try { await entry.bot.sendMessage(t, text); } catch (e) { /* blocked or left: skip */ }
            await new Promise((r) => setTimeout(r, 60));
          }
        })().catch(() => {});
      }
    }
  } catch (e) {
    console.error('release-bonus error:', e);
    if (!res.headersSent) res.status(500).json({ error: 'Something went wrong.' });
  }
});

app.patch('/api/admin/bots/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const allowed = [
    'name', 'channel', 'group_chat', 'bonus', 'verify', 'active', 'continue_url', 'continue_text',
    'referral_bonus', 'require_all_clicks',
    'bingo_name', 'bingo_enabled', 'bingo_stakes', 'bingo_payout_pct', 'deposit_phone', 'withdraw_min_deposit',
    'bot_type', 'p2p_platform_id', 'store_admin_telegram_id', 'bonus_open', 'weekly_prizes',
  ];
  const patch = {};
  for (const k of allowed) if (k in req.body) patch[k] = req.body[k];
  if ('name' in patch) {
    patch.name = String(patch.name).trim().slice(0, 60);
    if (!patch.name) return res.status(400).json({ error: 'Name cannot be empty' });
  }
  if ('referral_bonus' in patch) {
    patch.referral_bonus = Math.max(0, Number(patch.referral_bonus) || 0);
  }
  if ('require_all_clicks' in patch) patch.require_all_clicks = patch.require_all_clicks !== false;
  if ('store_admin_telegram_id' in patch) {
    const v = patch.store_admin_telegram_id;
    if (v === '' || v === null) patch.store_admin_telegram_id = null;
    else {
      const n = Number(v);
      if (!Number.isSafeInteger(n) || n <= 0) return res.status(400).json({ error: 'Store admin Telegram ID must be a number' });
      patch.store_admin_telegram_id = n;
    }
  }
  if ('bot_type' in patch) {
    patch.bot_type = patch.bot_type === 'invest' ? 'invest' : patch.bot_type === 'bingoonly' ? 'bingoonly' : patch.bot_type === 'p2p' ? 'p2p' : patch.bot_type === 'store' ? 'store' : patch.bot_type === 'bonuses' ? 'bonuses' : patch.bot_type === 'sales' ? 'sales' : patch.bot_type === 'toto' ? 'toto' : patch.bot_type === 'lobby' ? 'lobby' : 'bingo';
    if (patch.bot_type !== 'p2p') patch.p2p_platform_id = null;
    else {
      const pid = Number(patch.p2p_platform_id);
      const { data: plat } = Number.isInteger(pid)
        ? await db.from('p2p_platforms').select('id').eq('id', pid).maybeSingle()
        : { data: null };
      if (!plat) return res.status(400).json({ error: 'Choose a P2P platform for this bot' });
      patch.p2p_platform_id = pid;
    }
  }
  if ('bingo_name' in patch) {
    patch.bingo_name = String(patch.bingo_name || 'Bingo').trim().slice(0, 40) || 'Bingo';
  }
  if ('bingo_enabled' in patch) patch.bingo_enabled = patch.bingo_enabled !== false;
  if ('bonus_open' in patch) patch.bonus_open = patch.bonus_open !== false;   // registration bonus open / closed
  if ('weekly_prizes' in patch) {   // leaderboard prizes: 1st, 2nd, 3rd, 4th-10th
    patch.weekly_prizes = (Array.isArray(patch.weekly_prizes) ? patch.weekly_prizes : String(patch.weekly_prizes || '').split(','))
      .map((x) => Number(String(x).trim())).filter((n) => n > 0).slice(0, 4);
  }
  if ('bingo_stakes' in patch) {
    const stakes = (Array.isArray(patch.bingo_stakes) ? patch.bingo_stakes : String(patch.bingo_stakes).split(','))
      .map((n) => Number(n)).filter((n) => n > 0);
    if (!stakes.length) return res.status(400).json({ error: 'At least one stake amount is required' });
    patch.bingo_stakes = stakes;
  }
  if ('bingo_payout_pct' in patch) {
    const pct = Number(patch.bingo_payout_pct);
    if (!(pct > 0 && pct <= 100)) return res.status(400).json({ error: 'Payout percent must be between 1 and 100' });
    patch.bingo_payout_pct = pct;
  }
  if ('deposit_phone' in patch) {
    patch.deposit_phone = String(patch.deposit_phone || '').trim().slice(0, 20) || '0930008319';
  }
  if ('withdraw_min_deposit' in patch) {
    patch.withdraw_min_deposit = Math.max(0, Number(patch.withdraw_min_deposit) || 0);
  }
  // Empty string means "clear this field" (no forced channel/group).
  if ('channel' in patch) {
    const c = String(patch.channel || '').trim();
    patch.channel = c ? (c.startsWith('@') ? c : '@' + c) : null;
  }
  if ('group_chat' in patch) {
    const g = String(patch.group_chat || '').trim();
    patch.group_chat = g ? (g.startsWith('@') ? g : '@' + g) : null;
  }
  if ('continue_url' in patch) {
    const u = String(patch.continue_url || '').trim();
    if (u && !/^https:\/\/\S+$/i.test(u)) return res.status(400).json({ error: 'Continue redirect must be a valid https:// URL' });
    patch.continue_url = u || null;
  }
  if ('continue_text' in patch) {
    patch.continue_text = String(patch.continue_text || 'Continue').trim().slice(0, 30) || 'Continue';
  }
  if ('extra_links' in req.body) {
    try { patch.extra_links = parseLinks(req.body.extra_links); }
    catch (e) { return res.status(400).json({ error: e.message }); }
  }

  const { data, error } = await db.from('bots').update(patch).eq('id', id).select().single();
  if (error) return res.status(500).json({ error: error.message });

  const entry = registry.get(id);
  // Switching to or from Ethio Bonuses needs a fresh start (different handlers).
  if (data.active && entry && ((entry.row.bot_type === 'bonuses') !== (data.bot_type === 'bonuses') || (entry.row.bot_type === 'sales') !== (data.bot_type === 'sales') || (entry.row.bot_type === 'toto') !== (data.bot_type === 'toto'))) {
    await stopBot(id);
    await startBot(data).catch(console.error);
    return res.json(publicBot(data));
  }
  if (data.active && entry) {
    entry.row = data;                                         // live update
    if (data.bot_type === 'bonuses' && bonuses) bonuses.onStart(data).catch(() => {});
    if (data.bot_type === 'sales' && sales) sales.onStart(data).catch(() => {});
    if (data.bot_type === 'toto' && toto) toto.onStart(data).catch(() => {});
  }
  if (data.active && !entry) await startBot(data).catch(console.error);
  if (!data.active && entry) await stopBot(id);

  res.json(publicBot(data));
});

// Change the Telegram token of an existing bot (e.g. after revoking it in BotFather).
// Users, balances, games and settings stay attached to the bot row; only the token + webhook change.
app.post('/api/admin/bots/:id/token', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const newToken = String(req.body.token || '').trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(newToken)) {
    return res.status(400).json({ error: 'That does not look like a BotFather token' });
  }
  const { data: row } = await db.from('bots').select('*').eq('id', id).maybeSingle();
  if (!row) return res.status(404).json({ error: 'Bot not found' });
  if (newToken === row.token) return res.status(400).json({ error: 'This is already the current token' });

  let me;
  try { me = await new TelegramBot(newToken).getMe(); }
  catch { return res.status(400).json({ error: 'Telegram rejected this token. Check it and try again.' }); }

  // A token from a different bot changes the bot users talk to, so make the admin confirm it.
  const sameBot = !row.bot_username || String(me.username).toLowerCase() === String(row.bot_username).toLowerCase();
  if (!sameBot && req.body.confirm !== true) {
    return res.status(409).json({ error: `DIFFERENT_BOT:@${me.username}:@${row.bot_username}` });
  }
  const { data: dup } = await db.from('bots').select('id,name').eq('token', newToken).neq('id', id).maybeSingle();
  if (dup) return res.status(409).json({ error: `That token is already used by "${dup.name}"` });

  const { data, error } = await db.from('bots')
    .update({ token: newToken, bot_username: me.username }).eq('id', id).select().single();
  if (error) return res.status(500).json({ error: error.message });

  if (data.active) {
    await stopBot(id);                                   // drop the old webhook / old connection
    try { await startBot(data); }                        // connect with the new token
    catch (err) {                                        // roll back so the bot never ends up dead
      await db.from('bots').update({ token: row.token, bot_username: row.bot_username }).eq('id', id);
      await startBot(row).catch(console.error);
      return res.status(500).json({ error: 'Webhook setup failed, old token restored: ' + err.message });
    }
  }
  res.json(publicBot(data));
});

app.delete('/api/admin/bots/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  await stopBot(id);
  const { error } = await db.from('bots').delete().eq('id', id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Broadcast: runs in the background, in small batches                 */
/* ------------------------------------------------------------------ */
const jobs = new Map(); // jobId -> { total, sent, failed, done }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchUserIds(botId) {
  const ids = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from('bot_users').select('telegram_id')
      .eq('bot_id', botId).order('telegram_id').range(from, from + 999);
    if (error) throw error;
    ids.push(...data.map((u) => u.telegram_id));
    if (data.length < 1000) break;
  }
  return ids;
}

async function safeSend(bot, chatId, text) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await bot.sendMessage(chatId, text);
      return true;
    } catch (err) {
      const wait = err.response && err.response.body && err.response.body.parameters
        && err.response.body.parameters.retry_after;
      if (attempt === 0 && wait) { await sleep((wait + 1) * 1000); continue; }
      return false; // usually: the user blocked the bot
    }
  }
  return false;
}

async function runBroadcast(id, job, lists, text) {
  try {
    for (const { bot, ids } of lists) {
      for (let i = 0; i < ids.length; i += 25) {
        const results = await Promise.all(ids.slice(i, i + 25).map((uid) => safeSend(bot, uid, text)));
        results.forEach((ok) => (ok ? job.sent++ : job.failed++));
        await sleep(1000); // stay under Telegram's ~30 messages/second limit
      }
    }
  } catch (err) {
    console.error('Broadcast error:', err);
  }
  job.done = true;
  setTimeout(() => jobs.delete(id), 60 * 60 * 1000);
}

app.post('/api/admin/broadcast', requireAdmin, async (req, res) => {
  try {
    const text = String(req.body.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Message is empty' });
    if (text.length > 4000) return res.status(400).json({ error: 'Message too long (max 4000 characters)' });

    const targets = !req.body.bot_id || req.body.bot_id === 'all'
      ? [...registry.values()]
      : [registry.get(Number(req.body.bot_id))].filter(Boolean);
    if (!targets.length) return res.status(400).json({ error: 'No active bot selected' });

    const lists = [];
    let total = 0;
    for (const t of targets) {
      const ids = await fetchUserIds(t.row.id);
      lists.push({ bot: t.bot, ids });
      total += ids.length;
    }

    const id = crypto.randomUUID();
    const job = { total, sent: 0, failed: 0, done: false };
    jobs.set(id, job);
    res.json({ id, total });
    runBroadcast(id, job, lists, text);
  } catch (err) {
    console.error('Broadcast start error:', err);
    res.status(500).json({ error: 'Could not start broadcast' });
  }
});

app.get('/api/admin/broadcast/:id', requireAdmin, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Broadcast not found' });
  res.json(job);
});

/* ------------------------------------------------------------------ */
/* Public endpoints                                                    */
/* ------------------------------------------------------------------ */
app.get('/health', (_req, res) => res.json({ ok: true }));

/* ------------------------------------------------------------------ */
/* Mini App API (called by frontend/app.html inside Telegram)          */
/* ------------------------------------------------------------------ */
// Every call carries Telegram's signed login data as "Authorization: tma <initData>".
// The user is whoever Telegram signed for, never something the client claims.
function miniAuth(req, res) {
  const entry = registry.get(Number(req.params.botId));
  if (!entry) { res.status(404).json({ error: 'This bot is not available.' }); return null; }
  const initData = (req.get('Authorization') || '').replace(/^tma\s+/i, '');
  const user = verifyInitData(initData, entry.row.token);
  if (!user) { res.status(401).json({ error: 'Please open this page from Telegram.' }); return null; }
  presence.touch(entry.row.id, user.id);
  return { entry, user };
}

async function miniState(row, telegramId) {
  const needed = requiredButtons(row);
  const { data, error } = await db.from('button_clicks')
    .select('button_key').eq('bot_id', row.id).eq('telegram_id', telegramId);
  if (error) throw error;
  const done = new Set((data || []).map((c) => c.button_key));
  const buttons = needed.map((b) => ({ key: b.key, text: b.text, opened: done.has(b.key) }));
  const opened = buttons.filter((b) => b.opened).length;
  return {
    name: row.name,
    enforced: trackingOn(row),
    buttons,
    opened,
    total: buttons.length,
    complete: opened === buttons.length,
  };
}

app.get('/api/mini/:botId/state', async (req, res) => {
  const a = miniAuth(req, res); if (!a) return;
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await miniState(a.entry.row, a.user.id));
  } catch (err) {
    console.error('mini state error:', err);
    res.status(500).json({ error: 'Could not load. Please try again.' });
  }
});

// Records the tap first, then hands back the link to open. If the write
// fails the link is not returned, so a click can never happen unrecorded.
app.post('/api/mini/:botId/click', async (req, res) => {
  const a = miniAuth(req, res); if (!a) return;
  try {
    const row = a.entry.row;
    const btn = requiredButtons(row).find((b) => b.key === String((req.body || {}).key));
    if (!btn) return res.status(404).json({ error: 'This button no longer exists.' });

    const { error } = await db.from('button_clicks').upsert(
      { bot_id: row.id, telegram_id: a.user.id, button_key: btn.key },
      { onConflict: 'bot_id,telegram_id,button_key', ignoreDuplicates: true }
    );
    if (error) throw error;

    res.set('Cache-Control', 'no-store');
    res.json({ url: btn.url, ...(await miniState(row, a.user.id)) });
  } catch (err) {
    console.error('mini click error:', err);
    res.status(500).json({ error: 'Could not save. Please try again.' });
  }
});

app.get('/api/public', async (_req, res) => {
  const { data: bots } = await db.from('bots').select('id,name,bot_username,bonus').eq('active', true).not('bot_type', 'in', '(p2p,store,bonuses,sales,toto,lobby)').order('id');
  const { data: users } = await db.from('bot_users').select('bonus_given');
  res.json({
    bots: bots || [],
    totalUsers: (users || []).length,
    bonusesClaimed: (users || []).filter((u) => u.bonus_given).length,
  });
});

/* ------------------------------------------------------------------ */
/* Boot: load every active bot from the database                       */
/* ------------------------------------------------------------------ */
app.listen(PORT, async () => {
  console.log(`Server on port ${PORT}`);
  const { data: bots, error } = await db.from('bots').select('*').eq('active', true);
  if (error) return console.error('Failed to load bots:', error.message);
  for (const row of bots) {
    try { await startBot(row); console.log(`Started bot #${row.id} (@${row.bot_username})`); }
    catch (err) { console.error(`Bot #${row.id} failed:`, err.message); }
  }
});
