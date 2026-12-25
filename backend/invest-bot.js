// Niko Invest bots (bot_type = 'invest'): the chat only has one job, to open the investment Mini App.
// The platform itself (products, deposits, admin page) lives in invest.js and frontend/invest.html.
// An invite link looks like  https://t.me/<bot>?start=<CODE>  and the code is remembered here.

const { ensureUser } = require('./invest');

module.exports = function makeInvestBot({ db, MINIAPP_BASE }) {
  async function brandOf(row) {
    try {
      const { data } = await db.from('inv_settings').select('value').eq('bot_id', row.id).eq('key', 'brand_name').maybeSingle();
      if (data && String(data.value).trim()) return String(data.value).trim();
    } catch (e) { /* table missing: keep the bot name */ }
    return row.name || 'Niko Invest';
  }

  async function handleStart(bot, row, msg, payload) {
    const brand = await brandOf(row);
    try {
      // Creates the player now, so an invite code is not lost before the first time the app is opened
      if (msg.from && !msg.from.is_bot) await ensureUser(db, row, msg.from, payload || null);
    } catch (e) { console.error('invest start error:', e.message); }
    const url = `${MINIAPP_BASE}/invest?b=${row.id}`;
    // The button must be an INLINE web_app button. Mini Apps opened from a reply keyboard button get no sign-in data
    // from Telegram, so the app could not tell who the player is.
    // The first message also removes the old reply keyboard that earlier versions of this bot showed.
    await bot.sendMessage(msg.chat.id, `Welcome to ${brand}.`, { reply_markup: { remove_keyboard: true } });
    await bot.sendMessage(msg.chat.id,
      'Tap the button below to open your account, buy products and follow your daily earnings.',
      { reply_markup: { inline_keyboard: [[{ text: `Open ${brand}`, web_app: { url } }]] } });
  }

  return { handleStart };
};
