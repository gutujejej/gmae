import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { consumeKick, getBot, handleUpdate } from './bot.js';
import { listPlatforms } from './platforms.js';
import { runWorker } from './worker.js';
import { miniAppUrl, safeEqual, webhookUrl } from './util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;

// ---- broadcast worker: runs every 30 seconds and right after a broadcast becomes due ----
let running = false;
async function work() {
  if (running) return;
  running = true;
  try {
    let more = true;
    while (more) {
      const result = await runWorker({ budgetMs: 45000 });
      more = result.more;
    }
  } catch (err) {
    console.error('Broadcast worker failed', err);
  } finally {
    running = false;
  }
}
setInterval(work, 30000);

// ---- mini app page ----
let page = null;
async function miniApp() {
  if (!page) page = (await readFile(path.join(here, 'index.html'), 'utf8')).replace('__API__', '/platforms');
  return page;
}

function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(body);
}
const json = (res, status, data, extra) => send(res, status, JSON.stringify(data), 'application/json', extra);

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1_000_000) reject(new Error('too big')); });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const secret = process.env.BOT_SECRET || '';
  const key = url.searchParams.get('key') || '';

  try {
    // Mini app page: Telegram opens https://YOUR-SITE/bonuses
    if (req.method === 'GET' && url.pathname === '/bonuses') {
      return send(res, 200, await miniApp(), 'text/html; charset=utf-8', { 'Cache-Control': 'public, max-age=60' });
    }

    // The list for the mini app
    if (req.method === 'GET' && url.pathname === '/platforms') {
      return json(res, 200, await listPlatforms(), { 'Cache-Control': 'public, max-age=30' });
    }

    // Telegram sends every message here
    if (req.method === 'POST' && url.pathname === '/webhook') {
      if (!secret || !safeEqual(req.headers['x-telegram-bot-api-secret-token'], secret)) {
        return send(res, 401, 'Unauthorized');
      }
      let update;
      try { update = JSON.parse(await readBody(req)); } catch { return send(res, 400, 'Bad request'); }
      try {
        await handleUpdate(update);
      } catch (err) {
        console.error('Bot update failed', err); // still answer 200 so Telegram does not re-send
      }
      if (consumeKick()) work();
      return send(res, 200, 'ok');
    }

    // Start the broadcast worker by hand (also used by the optional Supabase timer)
    if (url.pathname === '/cron') {
      const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!secret || !(safeEqual(bearer, secret) || safeEqual(key, secret))) return send(res, 401, 'Unauthorized');
      work();
      return json(res, 200, { started: true });
    }

    // Open once after the first start: https://YOUR-SITE/setup?key=YOUR_BOT_SECRET
    if (req.method === 'GET' && url.pathname === '/setup') {
      if (!secret || !safeEqual(key, secret)) return send(res, 401, 'Unauthorized');
      if (!/^[A-Za-z0-9_-]{16,256}$/.test(secret)) {
        return json(res, 400, { ok: false, error: 'BOT_SECRET must be 16 or more characters and use only letters, numbers, _ and -' });
      }
      const hook = webhookUrl();
      if (!hook.startsWith('https://')) {
        return json(res, 400, { ok: false, error: 'SITE_URL must be your public https address' });
      }
      const bot = getBot();
      await bot.telegram.setWebhook(hook, { secret_token: secret, allowed_updates: ['message', 'callback_query'] });
      await bot.telegram.setChatMenuButton({
        menuButton: { type: 'web_app', text: 'Ethio Bonuses', web_app: { url: miniAppUrl() } },
      });
      const info = await bot.telegram.getWebhookInfo();
      return json(res, 200, { ok: true, webhook: hook, miniApp: miniAppUrl(), telegram: info });
    }

    if (url.pathname === '/') return send(res, 200, 'Ethio Bonuses bot is running');
    return send(res, 404, 'Not found');
  } catch (err) {
    console.error(`${req.method} ${url.pathname} failed`, err);
    return json(res, 500, { error: 'server_error' });
  }
});

server.listen(PORT, () => console.log(`Ethio Bonuses bot listening on ${PORT}`));
