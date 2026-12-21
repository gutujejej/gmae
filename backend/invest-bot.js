// "Invest website" bots (bot_type = 'invest'), for example Niko Invest.
//
// The bot has no wallet of its own. It greets the player and opens the investment website
// (the bot's invest_url, set in the Bot Manager) as a Telegram Mini App. The website keeps its own
// accounts and money. When the website gets a real domain, just change the URL in the Bot Manager.
//
// The brand name shown in the greeting is read from the website itself (GET <url>/api/settings), so
// renaming the brand in the website admin page also renames it here. If the website does not answer,
// the bot name from the Bot Manager is used.

const cache = new Map();   // url -> { name, at }
const TTL_MS = 5 * 60 * 1000;

async function brandOf(row) {
  const url = String(row.invest_url || '');
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.name;
  let name = row.name;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 3000);
    const r = await fetch(`${url}/api/settings`, { signal: ctl.signal });
    clearTimeout(timer);
    if (r.ok) {
      const d = await r.json();
      if (d && typeof d.brand_name === 'string' && d.brand_name.trim()) name = d.brand_name.trim().slice(0, 40);
    }
  } catch (e) { /* website asleep or unreachable: keep the bot name */ }
  cache.set(url, { name, at: Date.now() });
  return name;
}

async function handleStart(bot, row, msg) {
  const url = String(row.invest_url || '').trim();
  if (!/^https:\/\/\S+$/i.test(url)) {
    return bot.sendMessage(msg.chat.id, 'This service is not ready yet. Please try again later.');
  }
  const brand = await brandOf(row);
  const page = `${url.replace(/\/+$/, '')}/index.html`;
  await bot.sendMessage(msg.chat.id,
    `Welcome to ${brand}.\nTap the button below to open your account, buy products and follow your daily earnings.`,
    { reply_markup: { inline_keyboard: [[{ text: `Open ${brand}`, web_app: { url: page } }]] } });
}

module.exports = { handleStart };
