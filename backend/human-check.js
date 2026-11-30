// Two protections for the registration bots (the ones with the welcome message, channel buttons and a verify button):
//
// 1. HUMAN CHECK. A new user must first pass a tap-to-answer check (pick the animal, or a simple sum).
//    Only after it is passed does the bot send the welcome message and the channel buttons the admin set.
// 2. JOIN CHECK. When the user taps the verify button, the bot first checks that they really joined the channels.
//    The invite is counted for the inviter (and the bonus paid) only after that.
//
// It hooks in by wrapping each bot's update handler, so it needs ONE line in server.js:
//     require('./human-check')(app, db, { requireAdmin });
// 3. GAMES JOIN GATE. The games app only opens for users who joined the channels the admin listed (enforced on the server).
//
// All three are OFF until the admin switches them on for a bot (admin page -> bot card -> Protection).

const crypto = require('crypto');

const ANIMALS = [['🐘', 'ዝሆን · Elephant'], ['🦁', 'አንበሳ · Lion'], ['🐪', 'ግመል · Camel'], ['🐎', 'ፈረስ · Horse'], ['🐄', 'ላም · Cow'], ['🐑', 'በግ · Sheep'], ['🐕', 'ውሻ · Dog'], ['🐈', 'ድመት · Cat']];
const TXT = {
  head: '🤖 እባክዎ ሰው መሆንዎን ያረጋግጡ።\nPlease prove that you are human.',
  verified: '✅ ተረጋግጧል · Verified',
  wrong: '❌ ስህተት፣ እንደገና ይሞክሩ · Wrong, try again',
  locked: (min) => `ብዙ የተሳሳቱ መልሶች። ከ${min} ደቂቃ በኋላ ይሞክሩ።\nToo many wrong answers. Try again in ${min} minutes.`,
  expired: 'ጊዜው አልፏል። አዲስ ጥያቄ ተልኳል።\nTime is up. A new question was sent.',
  first: 'መጀመሪያ ሰው መሆንዎን ያረጋግጡ።\nPlease verify that you are human first.',
  gate: 'ለመጫወት ቻናሎቻችንን ይቀላቀሉ · Please join our channels to open the games.',
  left: (name) => `⚠️ ${name} ቻናልን ለቀዋል · You left ${name}.\n\nጨዋታዎቹን መጠቀም ለመቀጠል እባክዎ እንደገና ይቀላቀሉ።\nPlease join again to keep playing.`,
  join: (names) => `እባክዎ መጀመሪያ ይቀላቀሉ · Please join first:\n${names}`,
};
const TRIES = 3, COOLDOWN_MIN = 5, TTL_MS = 3 * 60 * 1000;
const shuffle = (a) => { const x = [...a]; for (let i = x.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [x[i], x[j]] = [x[j], x[i]]; } return x; };
const rows3 = (btns) => { const out = []; for (let i = 0; i < btns.length; i += 3) out.push(btns.slice(i, i + 3)); return out; };

function animalChallenge() {
  const pick = shuffle(ANIMALS).slice(0, 6);
  const target = pick[crypto.randomInt(pick.length)];
  return { answer: target[0], text: `${TXT.head}\n\n👉 ${target[1]}`, rows: rows3(pick.map(([e]) => ({ text: e, callback_data: `hc:${e}` }))) };
}
function mathChallenge() {
  const a = 3 + crypto.randomInt(17), b = 2 + crypto.randomInt(8), ans = a + b;
  const opts = new Set([ans]);
  while (opts.size < 4) { const w = ans + (crypto.randomInt(13) - 6); if (w > 0) opts.add(w); }
  return { answer: String(ans), text: `${TXT.head}\n\n${a} + ${b} = ?`, rows: [shuffle([...opts]).map((n) => ({ text: String(n), callback_data: `hc:${n}` }))] };
}

// "@name", "t.me/name" or "-100123..." -> something getChatMember understands. Private invite links, bots and websites -> null.
const toChat = (s) => {
  s = String(s || '').trim();
  const m = /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{3,31})\/?(?:\?.*)?$/i.exec(s);
  if (m) return `@${m[1]}`;
  if (/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(s)) return s;
  if (/^-100\d{5,}$/.test(s)) return s;
  return null;
};

// Public channel / group link or @name -> "@name" (the games gate needs a link users can tap, so ids are not allowed).
const toPublic = (s) => { const c = toChat(s); return c && c.startsWith('@') ? c : null; };

// Telegram sign-in data -> user (same check the main server does).
function verifyInit(initData, botToken) {
  try {
    const params = new URLSearchParams(String(initData || ''));
    const hash = params.get('hash'); if (!hash) return null;
    params.delete('hash');
    const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const expected = crypto.createHmac('sha256', secret).update(check).digest('hex');
    if (hash.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected))) return null;
    const authDate = Number(params.get('auth_date'));
    if (!authDate || Date.now() / 1000 - authDate > 24 * 3600) return null;
    const user = JSON.parse(params.get('user'));
    return user && Number.isInteger(user.id) ? user : null;
  } catch (_) { return null; }
}

module.exports = function humanCheck(app, db, { requireAdmin }) {
  const registry = app.get('botRegistry');
  if (!registry) { console.warn('[human-check] bot registry not found: protections are OFF'); return null; }
  const cache = new Map();
  let warned = false;

  async function settings(botId) {
    const c = cache.get(botId);
    if (c && c.exp > Date.now()) return c.v;
    let v = { human: 'off', join: false, gate: false, links: [] };
    const r = await db.from('bot_guard_settings').select('human_check,verify_joined,gate_enabled,gate_links').eq('bot_id', botId).maybeSingle();
    if (r.error) { if (!warned) { warned = true; console.warn('[human-check] run migration_human_check.sql in Supabase:', r.error.message); } }
    else if (r.data) v = { human: r.data.human_check, join: !!r.data.verify_joined, gate: !!r.data.gate_enabled, links: Array.isArray(r.data.gate_links) ? r.data.gate_links : [] };
    cache.set(botId, { exp: Date.now() + 10000, v });
    return v;
  }
  const hcRow = async (botId, uid) => (await db.from('human_checks').select('*').eq('bot_id', botId).eq('telegram_id', uid).maybeSingle()).data || null;
  const save = (botId, uid, patch) => db.from('human_checks').upsert({ bot_id: botId, telegram_id: uid, ...patch }, { onConflict: 'bot_id,telegram_id' });
  const isRegistered = async (botId, uid) => { const r = await db.from('bot_users').select('bonus_given').eq('bot_id', botId).eq('telegram_id', uid).maybeSingle(); return !!(r.data && r.data.bonus_given); };

  async function sendChallenge(entry, chatId, uid, mode, ref) {
    const c = mode === 'math' ? mathChallenge() : animalChallenge();
    await save(entry.row.id, uid, { answer: c.answer, expires_at: new Date(Date.now() + TTL_MS).toISOString(), tries: 0, ...(ref ? { ref } : {}) });
    return entry.bot.sendMessage(chatId, c.text, { reply_markup: { inline_keyboard: c.rows } });
  }

  async function onAnswer(entry, q, mode) {
    const { bot } = entry, botId = entry.row.id, uid = q.from.id, chat = q.message.chat;
    const del = () => bot.deleteMessage(chat.id, q.message.message_id).catch(() => {});
    const r = await hcRow(botId, uid);
    if (r && r.verified_at) { await bot.answerCallbackQuery(q.id, { text: TXT.verified }).catch(() => {}); return del(); }
    if (r && r.cooldown_until && new Date(r.cooldown_until) > new Date()) {
      const min = Math.max(1, Math.ceil((new Date(r.cooldown_until) - Date.now()) / 60000));
      return bot.answerCallbackQuery(q.id, { text: TXT.locked(min), show_alert: true }).catch(() => {});
    }
    if (!r || !r.answer || !r.expires_at || new Date(r.expires_at) < new Date()) {
      await bot.answerCallbackQuery(q.id, { text: TXT.expired }).catch(() => {});
      await del();
      return sendChallenge(entry, chat.id, uid, mode === 'off' ? 'animal' : mode, null);
    }
    if (String(q.data).slice(3) === r.answer) {
      await save(botId, uid, { verified_at: new Date().toISOString(), answer: null, tries: 0, fails: 0, cooldown_until: null });
      await bot.answerCallbackQuery(q.id, { text: TXT.verified }).catch(() => {});
      await del();
      // Replay the user's /start (with their invite code) so the normal welcome message and channel buttons go out.
      return entry.__orig({ update_id: Date.now(), message: { message_id: q.message.message_id, date: Math.floor(Date.now() / 1000), from: q.from, chat, text: `/start${r.ref ? ` ${r.ref}` : ''}` } });
    }
    const tries = (r.tries || 0) + 1;
    if (tries >= TRIES) {
      await save(botId, uid, { answer: null, tries: 0, fails: (r.fails || 0) + 1, cooldown_until: new Date(Date.now() + COOLDOWN_MIN * 60000).toISOString() });
      await del();
      return bot.answerCallbackQuery(q.id, { text: TXT.locked(COOLDOWN_MIN), show_alert: true }).catch(() => {});
    }
    await save(botId, uid, { tries });
    return bot.answerCallbackQuery(q.id, { text: TXT.wrong }).catch(() => {});
  }

  function candidates(row) {
    const out = [];
    const add = (label, raw) => { const chat = toChat(raw); if (chat && !out.some((c) => c.chat.toLowerCase() === chat.toLowerCase())) out.push({ label: label || chat, chat }); };
    add(row.channel, row.channel); add(row.group_chat, row.group_chat);
    for (const l of row.extra_links || []) add(l && l.text, l && l.url);
    return out;
  }
  async function missingChats(entry, uid) {
    const found = await Promise.all(candidates(entry.row).map(async (c) => {
      try {
        const m = await entry.bot.getChatMember(c.chat, uid);
        return (['left', 'kicked'].includes(m.status) || (m.status === 'restricted' && m.is_member === false)) ? c.label : null;
      } catch (_) { return null; }          // the bot cannot see this chat (not an admin there, private link...): cannot check it
    }));
    return found.filter(Boolean);
  }

  const needsLook = (u) =>
    !!u.chat_member ||
    (u.message && typeof u.message.text === 'string' && /^\/start(?:@\w+)?(?:\s|$)/.test(u.message.text) && u.message.chat && u.message.chat.type === 'private') ||
    (u.callback_query && typeof u.callback_query.data === 'string' && (u.callback_query.data === 'continue' || u.callback_query.data.startsWith('hc:')));

  async function intercept(entry, u) {
    const row = entry.row;
    if (['p2p', 'store', 'bonuses'].includes(row.bot_type)) return false;
    const st = await settings(row.id);
    if (u.chat_member) { await onMemberChange(entry, u.chat_member, st); return true; }
    if (u.message) {
      const msg = u.message, uid = msg.from && msg.from.id;
      if (!uid || st.human === 'off') return false;
      if (await isRegistered(row.id, uid)) return false;
      const r = await hcRow(row.id, uid);
      if (r && r.verified_at) return false;
      if (r && r.cooldown_until && new Date(r.cooldown_until) > new Date()) {
        const min = Math.max(1, Math.ceil((new Date(r.cooldown_until) - Date.now()) / 60000));
        await entry.bot.sendMessage(msg.chat.id, TXT.locked(min)); return true;
      }
      const ref = ((/^\/start(?:@\w+)?\s+(\S+)/.exec(msg.text) || [])[1] || '').slice(0, 40) || null;
      await sendChallenge(entry, msg.chat.id, uid, st.human, ref);
      return true;
    }
    const q = u.callback_query;
    if (q.data.startsWith('hc:')) { await onAnswer(entry, q, st.human); return true; }
    const uid = q.from.id;                                    // data === 'continue'
    if (await isRegistered(row.id, uid)) return false;
    if (st.human !== 'off') {
      const r = await hcRow(row.id, uid);
      if (!r || !r.verified_at) {
        await entry.bot.answerCallbackQuery(q.id, { text: TXT.first, show_alert: true }).catch(() => {});
        await sendChallenge(entry, q.message.chat.id, uid, st.human, null);
        return true;
      }
    }
    if (st.join) {
      const missing = await missingChats(entry, uid);
      if (missing.length) {
        const names = missing.map((n) => `• ${n}`).join('\n');
        const text = TXT.join(names);
        await entry.bot.answerCallbackQuery(q.id, { text: text.length > 190 ? TXT.join(`${missing.length}`) : text, show_alert: true }).catch(() => {});
        return true;
      }
    }
    return false;
  }

  /* ---------- leave detection: Telegram tells the bot at once when somebody leaves a gate channel (the bot must be an admin there) ---------- */
  const isIn = (m) => !!m && (['member', 'administrator', 'creator'].includes(m.status) || (m.status === 'restricted' && m.is_member !== false));
  const isOut = (m) => !!m && (['left', 'kicked'].includes(m.status) || (m.status === 'restricted' && m.is_member === false));
  const toldAt = new Map();                            // "bot:user" -> last time we sent the "you left" message
  async function onMemberChange(entry, cm, st) {
    try {
      const row = entry.row;
      if (!st.gate || !st.links.length || !cm || !cm.chat || !cm.chat.username) return;
      const link = st.links.find((l) => l.toLowerCase() === `@${cm.chat.username}`.toLowerCase());
      if (!link) return;                                // not one of the channels of the games gate
      const user = cm.new_chat_member && cm.new_chat_member.user;
      if (!user || user.is_bot) return;
      const key = `${row.id}:${user.id}`;
      if (isIn(cm.new_chat_member)) { okUntil.delete(key); return; }   // joined (or came back): the next check will see it
      if (!(isOut(cm.new_chat_member) && isIn(cm.old_chat_member))) return;
      okUntil.delete(key);                              // the very next game request is blocked, no waiting for the cache
      if ((toldAt.get(key) || 0) > Date.now() - 10 * 60000) return;     // at most one message every 10 minutes
      const isAdm = app.get('isGameAdmin');
      if (isAdm && await isAdm(row, user.id)) return;   // admins can always play
      toldAt.set(key, Date.now()); if (toldAt.size > 20000) toldAt.clear();
      const name = cm.chat.title || link;
      await entry.bot.sendMessage(user.id, TXT.left(name), {
        reply_markup: { inline_keyboard: [[{ text: `Join · ተቀላቀል ${name}`.slice(0, 60), url: `https://t.me/${link.slice(1)}` }]] },
      }).catch(() => {});                               // the user may have blocked the bot or never started it
    } catch (e) { console.error('[human-check] member change:', e.message); }
  }

  function wrap(entry) {
    if (!entry || !entry.bot || entry.__orig) return;
    const orig = entry.bot.processUpdate.bind(entry.bot);
    entry.__orig = orig;
    entry.bot.processUpdate = (update) => {
      if (!update || !needsLook(update)) return orig(update);
      intercept(entry, update).then((handled) => { if (!handled) orig(update); })
        .catch((e) => { console.error('[human-check]', e.message); orig(update); });   // never block the bot because of this module
    };
  }
  const origSet = registry.set.bind(registry);
  registry.set = (k, v) => { wrap(v); return origSet(k, v); };      // bots started later are wrapped too
  for (const e of registry.values()) wrap(e);

  /* ---------- games join gate ---------- */
  const okUntil = new Map();                           // "bot:user" -> time until which a successful check is trusted
  const gateChats = (links) => links.map((l) => ({ label: l, chat: l, url: `https://t.me/${l.slice(1)}` }));
  async function gateMissing(entry, uid, links) {
    const found = await Promise.all(gateChats(links).map(async (c) => {
      try {
        const m = await entry.bot.getChatMember(c.chat, uid);
        return (['left', 'kicked'].includes(m.status) || (m.status === 'restricted' && m.is_member === false)) ? c : null;
      } catch (_) { return null; }                     // the bot cannot see this channel (not an admin there): cannot check it
    }));
    return found.filter(Boolean);
  }
  async function gateMiddleware(req, res, next) {
    try {
      if (req.method === 'OPTIONS') return next();
      if (/^\/(gadmin|gate)(\/|$)/.test(req.path)) return next();       // admin tools and the gate's own check
      const entry = registry.get(Number(req.params.botId));
      if (!entry || ['p2p', 'store', 'bonuses'].includes(entry.row.bot_type)) return next();
      const st = await settings(entry.row.id);
      if (!st.gate || !st.links.length) return next();
      const user = verifyInit((req.get('Authorization') || '').replace(/^tma\s+/i, ''), entry.row.token);
      if (!user) return next();                                          // the normal login check answers 401
      const isAdm = app.get('isGameAdmin');
      if (isAdm && await isAdm(entry.row, user.id)) return next();       // admins can always open the app
      const key = `${entry.row.id}:${user.id}`;
      if ((okUntil.get(key) || 0) > Date.now()) return next();
      const missing = await gateMissing(entry, user.id, st.links);
      if (!missing.length) { okUntil.set(key, Date.now() + 60000); if (okUntil.size > 20000) okUntil.clear(); return next(); }
      return res.status(403).json({ error: TXT.gate, code: 'JOIN_REQUIRED', channels: gateChats(st.links).map(({ label, url }) => ({ label, url })), missing: missing.map((m) => m.label) });
    } catch (e) { console.error('[human-check] gate:', e.message); return next(); }   // never lock everybody out because of an error here
  }
  app.use('/api/mini/:botId', gateMiddleware);
  {                                                                      // run it before every game route, right after cors + json parsing
    const stack = app._router && app._router.stack;
    if (stack) {
      const layer = stack.pop();
      let at = 2;
      stack.forEach((l, i) => { if (l.handle && ['corsMiddleware', 'jsonParser'].includes(l.handle.name)) at = Math.max(at, i + 1); });
      stack.splice(at, 0, layer);
    }
  }
  app.get('/api/mini/:botId/gate', async (req, res) => {
    const entry = registry.get(Number(req.params.botId));
    if (!entry) return res.status(404).json({ error: 'This bot is not available.' });
    const user = verifyInit((req.get('Authorization') || '').replace(/^tma\s+/i, ''), entry.row.token);
    if (!user) return res.status(401).json({ error: 'Please open this page from Telegram.' });
    const st = await settings(entry.row.id);
    if (!st.gate || !st.links.length) return res.json({ required: false, ok: true, channels: [], missing: [] });
    const isAdm = app.get('isGameAdmin');
    if (isAdm && await isAdm(entry.row, user.id)) return res.json({ required: true, ok: true, channels: [], missing: [] });
    const gkey = `${entry.row.id}:${user.id}`;
    const ch = gateChats(st.links).map(({ label, url }) => ({ label, url }));
    if ((okUntil.get(gkey) || 0) > Date.now()) return res.json({ required: true, ok: true, channels: ch, missing: [] });
    const missing = await gateMissing(entry, user.id, st.links);
    if (!missing.length) okUntil.set(gkey, Date.now() + 60000);
    res.json({ required: true, ok: !missing.length, channels: gateChats(st.links).map(({ label, url }) => ({ label, url })), missing: missing.map((m) => m.label) });
  });

  /* ---------- admin page ---------- */
  app.get('/api/admin/guard', requireAdmin, async (_req, res) => {
    const r = await db.from('bot_guard_settings').select('bot_id,human_check,verify_joined,gate_enabled,gate_links');
    const out = {};
    for (const s of r.data || []) out[s.bot_id] = { human: s.human_check, join: !!s.verify_joined, gate: !!s.gate_enabled, gate_links: Array.isArray(s.gate_links) ? s.gate_links : [] };
    res.json(out);
  });
  app.post('/api/admin/guard/:id', requireAdmin, async (req, res) => {
    const id = Number(req.params.id), b = req.body || {};
    if (!registry.get(id)) return res.status(404).json({ error: 'Bot not found' });
    if (!['off', 'animal', 'math'].includes(b.human)) return res.status(400).json({ error: 'Choose off, animal or math.' });
    const raw = (Array.isArray(b.gate_links) ? b.gate_links : String(b.gate_links || '').split(/\r?\n/)).map((x) => String(x).trim()).filter(Boolean);
    if (raw.length > 6) return res.status(400).json({ error: 'Use at most 6 channels for the games gate.' });
    const links = [];
    for (const l of raw) {
      const c = toPublic(l);
      if (!c) return res.status(400).json({ error: `"${l}" is not a public channel or group link. Use a link like https://t.me/yourchannel` });
      if (!links.some((x) => x.toLowerCase() === c.toLowerCase())) links.push(c);
    }
    if (b.gate && !links.length) return res.status(400).json({ error: 'Add at least one channel link for the games gate.' });
    const { error } = await db.from('bot_guard_settings').upsert({ bot_id: id, human_check: b.human, verify_joined: !!b.join, gate_enabled: !!b.gate, gate_links: links, updated_at: new Date().toISOString() }, { onConflict: 'bot_id' });
    if (error) return res.status(500).json({ error: /bot_guard_settings/.test(error.message) ? 'Not set up yet. Run migration_human_check.sql in Supabase.' : error.message });
    cache.delete(id);
    res.json({ ok: true });
  });
  app.get('/api/admin/guard/:id/links', requireAdmin, async (req, res) => {
    const entry = registry.get(Number(req.params.id));
    if (!entry) return res.status(404).json({ error: 'Bot not found' });
    let meId = null; try { meId = (await entry.bot.getMe()).id; } catch (_) {}
    const links = await Promise.all(candidates(entry.row).map(async (c) => {
      let ok = false;
      try { const m = meId && await entry.bot.getChatMember(c.chat, meId); ok = !!m && ['administrator', 'creator'].includes(m.status); } catch (_) {}
      return { label: c.label, ok };
    }));
    const st = await settings(entry.row.id);
    const gate = await Promise.all(gateChats(st.links).map(async (c) => {
      let ok = false;
      try { const m = meId && await entry.bot.getChatMember(c.chat, meId); ok = !!m && ['administrator', 'creator'].includes(m.status); } catch (_) {}
      return { label: c.label, ok };
    }));
    res.json({ links, gate });
  });

  return { settings };
};
