# Ethio Bonuses bot

Telegram bot + mini app that lists betting platforms with tested deposits and withdrawals.
All files sit directly in `frontend/pro/bot`. No sub-folders.
It is a plain Node.js server (Node 18 or newer): run it on Railway, a VPS, or Termux.

## Files

```
server.js       starts everything (webhook, mini app, setup, broadcast timer)
bot.js          every bot command and button
worker.js       sends broadcasts in small batches
platforms.js    the list the mini app shows
db.js, util.js
index.html      the mini app page (the design)
schema.sql      run once in Supabase (tables all start with eb_)
package.json, .env.example
```

## Setup (once)

1. **Supabase**: SQL Editor, paste `schema.sql`, Run.
2. **Host** (for example Railway): point it at this folder, start command `npm start`.
   Add the variables from `.env.example`: `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `SITE_URL`,
   `BOT_TOKEN`, `BOT_CONTROLLER_ID`, `BOT_SECRET` (16+ characters, only letters, numbers, `_` and `-`).
3. **Connect the bot**: open this address once in your browser
   `https://YOUR-BOT-SITE/setup?key=YOUR_BOT_SECRET`
   It must answer `"ok": true`.
4. Send `/start` to the bot. Done.

Scheduled broadcasts are checked by the server itself every 30 seconds, so no extra timer is needed.
Stop the old standalone bot first. A bot token can only use one way of receiving messages.

## Admin commands

- `/stats`, `/broadcast`, `/adduser`, `/platforms`, `/addplatform`
- Controller only: `/verify`, `/unverify`, `/editplatform`, `/hideplatform`, `/showplatform`, `/removeplatform`, `/addadmin`, `/removeadmin`

Normal admins' broadcasts and platforms are sent to the controller for approval.

## Add a platform

`/addplatform Name | https://link | Bonus text | https://logo-link | Tagline | #1E9B45`

Everything after the link is optional. The last two give the tile its tagline and color.
Test the platform yourself, then `/verify <id> <test note>`.
Change something later: `/editplatform 3 color #1F5FA8` (use `-` to clear a value).

## Good to know

- Broadcasts go out at about 25 messages a second, in batches of up to 45 seconds. A big list simply takes a few minutes. Progress is saved, so nothing is sent twice.
- Broadcasts reach only people in `eb_users` (they pressed Start, or were added with /adduser). The 32,000 "existing" users are only a number in /stats, so the finished report says Delivered and Failed with real counts.
- The mini app page is `index.html`. Edit it there.
