// Usage: node get-emoji-ids.js <BOT_TOKEN> [packName]   (default pack: ethiopayment)
// Prints every custom_emoji_id in the pack, in order, so you can paste them into the CE map in toto.js.
const [token, pack = 'ethiopayment'] = process.argv.slice(2);
if (!token) { console.log('Usage: node get-emoji-ids.js <BOT_TOKEN> [packName]'); process.exit(1); }
fetch(`https://api.telegram.org/bot${token}/getStickerSet?name=${encodeURIComponent(pack)}`)
  .then((r) => r.json())
  .then((j) => {
    if (!j.ok) return console.log('Error:', j.description);
    j.result.stickers.forEach((s, i) => console.log(`${i + 1}. ${s.emoji}  ${s.custom_emoji_id}`));
  })
  .catch((e) => console.log('Failed:', e.message));
