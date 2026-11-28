// Ethio Bonuses bot: a bot type of the Bot Manager (backend/admin page "Add a bot" -> type "Ethio Bonuses").
// - The bot token is set in the Bot Manager like every other bot. Telegram messages arrive through the
//   normal /telegram/webhook/:id route of server.js, which hands "bonuses" bots to this file.
// - The Controller Telegram ID you type in the Bot Manager becomes the controller admin of the bot.
//   More admins are added inside the bot with /addadmin.
// - Own tables: eb_*  (run bonuses.sql once in the Supabase SQL Editor).
// - The mini app page is frontend/bonuses.html (opens at https://<your site>/bonuses).
// - Scheduled broadcasts are sent by a timer inside this server. No cron, no extra service.
const crypto = require('crypto');
const { Telegraf, Markup } = require('telegraf');
const { checkInitData } = require('./jb-auth');

let supabase = null;
const db = () => supabase;
let frontendBase = '';

// ------------------------------------------------------------------ small tools
const EAT_OFFSET_MS = 3 * 60 * 60 * 1000; // Ethiopia time, UTC+3
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const numberFmt = new Intl.NumberFormat('en-US');
const fmt = (n) => numberFmt.format(n);
const toEat = (date) => new Date(date.getTime() + EAT_OFFSET_MS).toISOString().replace('T', ' ').slice(0, 16);
function todayEat() {
  return new Date(Date.now() + EAT_OFFSET_MS).toISOString().slice(0, 10);
}
// "2026-12-01 18:30" (Ethiopia time) -> Date, or null if it is not in that format
function parseEat(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(text);
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+03:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}
const miniAppUrl = () => (frontendBase ? `${frontendBase}/bonuses` : '');
const adminUrl = () => (frontendBase ? `${frontendBase}/bonuses-admin` : '');

// ------------------------------------------------------------------ the list the mini app shows
// Kept for 30 seconds so a busy channel does not hit the database every time.
let platformCache = { at: 0, data: [] };
async function listPlatforms() {
  if (Date.now() - platformCache.at > 30000) {
    const { data, error } = await db()
      .from('eb_platforms')
      .select('id,name,logo_url,link,bonus,tagline,color,is_verified,last_tested,test_note')
      .eq('is_active', true)
      .order('is_verified', { ascending: false })
      .order('created_at', { ascending: false });
    if (error) throw error;
    platformCache = { at: Date.now(), data };
  }
  return platformCache.data;
}

// ------------------------------------------------------------------ which Bot Manager bot is the Ethio Bonuses bot
let activeCache = { at: 0, row: null };
async function activeBotRow() {
  if (Date.now() - activeCache.at > 30000) {
    const { data, error } = await db()
      .from('bots').select('id,token').eq('bot_type', 'bonuses').eq('active', true).order('id').limit(1);
    if (error) throw error;
    activeCache = { at: Date.now(), row: data && data[0] ? data[0] : null };
  }
  return activeCache.row;
}


const ANY_ADMIN = ['controller', 'normal'];
const CONTROLLER = ['controller'];
const DRAFT_TTL_MS = 30 * 60 * 1000; // an unfinished broadcast is forgotten after 30 minutes

// ------------------------------------------------------------------ small helpers
async function getRole(id) {
  const { data, error } = await db().from('eb_admins').select('role').eq('telegram_id', id).maybeSingle();
  if (error) throw error;
  return data ? data.role : null;
}

async function getBase() {
  const { data, error } = await db().from('eb_settings').select('value').eq('key', 'base_users').maybeSingle();
  if (error) throw error;
  return data ? Number(data.value) : 0;
}

async function getControllerIds() {
  const { data, error } = await db().from('eb_admins').select('telegram_id').eq('role', 'controller');
  if (error) throw error;
  return data.map((r) => r.telegram_id);
}

async function countUsers(apply) {
  let q = db().from('eb_users').select('telegram_id', { count: 'exact', head: true });
  if (apply) q = apply(q);
  const { count, error } = await q;
  if (error) throw error;
  return count || 0;
}

function guard(roles, handler) {
  return async (ctx) => {
    try {
      if (ctx.chat.type !== 'private') return;
      const role = await getRole(ctx.from.id);
      if (!role || !roles.includes(role)) return;
      await handler(ctx, role);
    } catch (err) {
      console.error(err);
      ctx.reply('Something went wrong. Check the Railway logs.').catch(() => {});
    }
  };
}

const argsOf = (ctx) => ctx.message.text.trim().split(/\s+/).slice(1);
const restOf = (ctx) => ctx.message.text.replace(/^\/\w+(@\w+)?\s*/, '');
const isHttps = (u) => /^https:\/\//i.test(u);
const isHttp = (u) => /^https?:\/\//i.test(u);
const isColor = (c) => /^#[0-9a-f]{6}$/i.test(c);

// ------------------------------------------------------------------ broadcast drafts (kept in the database)
async function getDraft(adminId) {
  const { data, error } = await db().from('eb_drafts').select('*').eq('admin_id', adminId).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  if (Date.now() - new Date(data.updated_at).getTime() > DRAFT_TTL_MS) {
    await deleteDraft(adminId);
    return null;
  }
  return data;
}

async function saveDraft(adminId, fields) {
  const { error } = await db()
    .from('eb_drafts')
    .upsert({ admin_id: adminId, ...fields, updated_at: new Date().toISOString() }, { onConflict: 'admin_id' });
  if (error) throw error;
}

async function deleteDraft(adminId) {
  const { data, error } = await db().from('eb_drafts').delete().eq('admin_id', adminId).select();
  if (error) throw error;
  return data.length > 0;
}

// ------------------------------------------------------------------ "send the worker now"
// A broadcast that is due right away should not wait for the next timer tick.
// The webhook route reads this flag after the bot is done and starts the worker.
let kick = false;
function consumeKick() {
  const k = kick;
  kick = false;
  return k;
}

// ------------------------------------------------------------------ the bot
function register(bot) {
  bot.start(async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    const u = ctx.from;
    const { error } = await db()
      .from('eb_users')
      .upsert(
        { telegram_id: u.id, username: u.username || null, first_name: u.first_name || null, is_blocked: false },
        { onConflict: 'telegram_id' }
      );
    if (error) console.error(error);

    const url = miniAppUrl();
    if (url.startsWith('https://')) {
      return ctx.reply(
        'Welcome to Ethio Bonuses. Open the app to see bonuses from platforms with verified, working deposits and withdrawals.',
        Markup.inlineKeyboard([Markup.button.webApp('Open Ethio Bonuses', url)])
      );
    }
    return ctx.reply('Welcome to Ethio Bonuses.');
  });

  // ---------------------------------------------------------------- admin commands
  bot.command('help', guard(ANY_ADMIN, async (ctx, role) => {
    const lines = [
      '/admin - open the admin dashboard',
      '/stats - user numbers',
      '/broadcast - send or schedule a message (text or photo)',
      '/adduser <telegram_id> - add a user manually',
      '/platforms - list platforms',
      '/addplatform Name | link | bonus | logo link | tagline | #color',
    ];
    if (role === 'controller') {
      lines.push(
        '/verify <id> <test note> - mark a platform as tested',
        '/unverify <id>',
        '/editplatform <id> <name|link|bonus|logo|tagline|color> <value> (use - to clear)',
        '/hideplatform <id>',
        '/showplatform <id>',
        '/removeplatform <id>',
        '/addadmin <telegram_id> <controller|normal>',
        '/removeadmin <telegram_id>'
      );
    } else {
      lines.push('', 'Your broadcasts and platforms need the controller approval.');
    }
    await ctx.reply(lines.join('\n'));
  }));

  bot.command('admin', guard(ANY_ADMIN, async (ctx) => {
    const url = adminUrl();
    if (!url.startsWith('https://')) return ctx.reply('The dashboard is not available: FRONTEND_URL must be an https address.');
    await ctx.reply('Open the admin dashboard:', Markup.inlineKeyboard([[Markup.button.webApp('Open dashboard', url)]]));
  }));

  bot.command('stats', guard(ANY_ADMIN, async (ctx) => {
    const base = await getBase();
    const fresh = await countUsers();
    const blocked = await countUsers((q) => q.eq('is_blocked', true));
    const eatNow = new Date(Date.now() + EAT_OFFSET_MS);
    const todayStart = new Date(Date.UTC(eatNow.getUTCFullYear(), eatNow.getUTCMonth(), eatNow.getUTCDate()) - EAT_OFFSET_MS);
    const today = await countUsers((q) => q.gte('joined_at', todayStart.toISOString()));

    await ctx.reply(
      [
        'Stats',
        `Total users: ${fmt(base + fresh)}`,
        `New today: ${fmt(today)}`,
        `Reachable: ${fmt(base + fresh - blocked)}`,
        `Blocked the bot: ${fmt(blocked)}`,
      ].join('\n')
    );
  }));

  bot.command('adduser', guard(ANY_ADMIN, async (ctx) => {
    const [id] = argsOf(ctx);
    if (!id || !/^\d+$/.test(id)) return ctx.reply('Usage: /adduser <telegram_id>');
    const { error } = await db().from('eb_users').upsert({ telegram_id: Number(id) }, { onConflict: 'telegram_id' });
    if (error) throw error;
    await ctx.reply(
      `Added ${id}. Telegram only lets the bot message them after they press Start, so broadcasts to them will fail until then.`
    );
  }));

  bot.command('addadmin', guard(CONTROLLER, async (ctx) => {
    const [id, role] = argsOf(ctx);
    if (!id || !/^\d+$/.test(id) || !['controller', 'normal'].includes(role)) {
      return ctx.reply('Usage: /addadmin <telegram_id> <controller|normal>');
    }
    const { error } = await db().from('eb_admins').upsert({ telegram_id: Number(id), role }, { onConflict: 'telegram_id' });
    if (error) throw error;
    await ctx.reply(`${id} is now a ${role} admin.`);
  }));

  bot.command('removeadmin', guard(CONTROLLER, async (ctx) => {
    const [id] = argsOf(ctx);
    if (!id || !/^\d+$/.test(id)) return ctx.reply('Usage: /removeadmin <telegram_id>');
    if (Number(id) === ctx.from.id) return ctx.reply('You cannot remove yourself.');
    const { error } = await db().from('eb_admins').delete().eq('telegram_id', Number(id));
    if (error) throw error;
    await ctx.reply(`Removed admin ${id}.`);
  }));

  // ---------------------------------------------------------------- platforms
  bot.command('platforms', guard(ANY_ADMIN, async (ctx) => {
    const { data, error } = await db()
      .from('eb_platforms')
      .select('id,name,is_active,is_verified,last_tested')
      .order('id');
    if (error) throw error;
    if (!data.length) return ctx.reply('No platforms yet. Use /addplatform.');
    const lines = data.map(
      (p) =>
        `#${p.id} ${p.name} - ${p.is_active ? 'visible' : 'hidden or pending'}, ` +
        `${p.is_verified ? 'verified ' + (p.last_tested || '') : 'not verified'}`
    );
    await ctx.reply(lines.join('\n').slice(0, 4000));
  }));

  bot.command('addplatform', guard(ANY_ADMIN, async (ctx, role) => {
    const [name, link, bonus, logo, tagline, color] = restOf(ctx).split('|').map((s) => s.trim());
    const usage =
      'Usage:\n/addplatform Name | https://link | Bonus text | https://logo-link | Tagline | #1E9B45\n' +
      'Everything after the link is optional. The logo link must be https. The color is a tile color like #1E9B45.';
    if (!name || !link || !isHttp(link)) return ctx.reply(usage);
    if (logo && !isHttps(logo)) return ctx.reply('The logo link must start with https://');
    if (color && !isColor(color)) return ctx.reply('The color must look like #1E9B45');

    const active = role === 'controller';
    const { data, error } = await db()
      .from('eb_platforms')
      .insert({
        name,
        link,
        bonus: bonus || null,
        logo_url: logo || null,
        tagline: tagline || null,
        color: color || null,
        is_active: active,
      })
      .select()
      .single();
    if (error) throw error;

    if (active) {
      return ctx.reply(`Platform #${data.id} added and visible in the app. Use /verify ${data.id} after you test it.`);
    }

    await ctx.reply(`Platform #${data.id} was sent to the controller for approval.`);
    const kb = Markup.inlineKeyboard([
      [
        Markup.button.callback('Approve', `papp:${data.id}:${ctx.from.id}`),
        Markup.button.callback('Reject', `prej:${data.id}:${ctx.from.id}`),
      ],
    ]);
    const text = `Platform request #${data.id} from admin ${ctx.from.id}\nName: ${name}\nLink: ${link}\nBonus: ${bonus || 'none'}`;
    for (const id of await getControllerIds()) {
      try {
        await ctx.telegram.sendMessage(id, text, { ...kb, link_preview_options: { is_disabled: true } });
      } catch (e) {
        console.warn('Could not notify controller', id, e.message);
      }
    }
  }));

  bot.action(/^(papp|prej):(\d+):(\d+)$/, async (ctx) => {
    try {
      if ((await getRole(ctx.from.id)) !== 'controller') {
        return ctx.answerCbQuery('Only the controller can do this.', { show_alert: true });
      }
      const [, action, id, creator] = ctx.match;
      await ctx.answerCbQuery();

      const res =
        action === 'papp'
          ? await db().from('eb_platforms').update({ is_active: true }).eq('id', id).eq('is_active', false).select()
          : await db().from('eb_platforms').delete().eq('id', id).eq('is_active', false).select();
      if (res.error) throw res.error;
      if (!res.data.length) return ctx.reply(`Platform request #${id} was already handled.`);

      await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      const verb = action === 'papp' ? 'approved' : 'rejected';
      await ctx.reply(`Platform request #${id} ${verb}.`);
      await ctx.telegram.sendMessage(Number(creator), `Your platform request #${id} was ${verb}.`).catch(() => {});
    } catch (err) {
      console.error(err);
    }
  });

  bot.command('verify', guard(CONTROLLER, async (ctx) => {
    const [id] = argsOf(ctx);
    if (!id || !/^\d+$/.test(id)) {
      return ctx.reply('Usage: /verify <id> <test note>\nExample: /verify 3 Deposit of 200 birr was instant, withdrawal of 500 birr paid in 2 hours');
    }
    const note = restOf(ctx).replace(/^\d+\s*/, '').trim();
    const today = todayEat();
    const { data, error } = await db()
      .from('eb_platforms')
      .update({ is_verified: true, last_tested: today, test_note: note || null })
      .eq('id', id)
      .select();
    if (error) throw error;
    await ctx.reply(data.length ? `Platform #${id} marked verified, tested ${today}.` : 'Platform not found.');
  }));

  const FIELDS = { name: 'name', link: 'link', bonus: 'bonus', logo: 'logo_url', tagline: 'tagline', color: 'color' };
  bot.command('editplatform', guard(CONTROLLER, async (ctx) => {
    const usage =
      'Usage: /editplatform <id> <name|link|bonus|logo|tagline|color> <new value>\n' +
      'Send - as the value to clear bonus, logo, tagline or color.\n' +
      'Example: /editplatform 3 color #1F5FA8';
    const m = /^(\d+)\s+(\w+)\s*([\s\S]*)$/.exec(restOf(ctx));
    if (!m) return ctx.reply(usage);
    const id = m[1];
    const col = FIELDS[m[2].toLowerCase()];
    if (!col) return ctx.reply(usage);
    let value = m[3].trim();
    if (value === '-' && col !== 'name' && col !== 'link') value = null;
    if (value === '' || (value === '-' && (col === 'name' || col === 'link'))) return ctx.reply(usage);
    if (value && col === 'link' && !isHttp(value)) return ctx.reply('The link must start with http:// or https://');
    if (value && col === 'logo_url' && !isHttps(value)) return ctx.reply('The logo link must start with https://');
    if (value && col === 'color' && !isColor(value)) return ctx.reply('The color must look like #1E9B45');

    const { data, error } = await db().from('eb_platforms').update({ [col]: value }).eq('id', id).select();
    if (error) throw error;
    await ctx.reply(data.length ? `Platform #${id} updated.` : 'Platform not found.');
  }));

  function platformCommand(name, query, doneText) {
    bot.command(name, guard(CONTROLLER, async (ctx) => {
      const [id] = argsOf(ctx);
      if (!id || !/^\d+$/.test(id)) return ctx.reply(`Usage: /${name} <id>`);
      const { data, error } = await query(id);
      if (error) throw error;
      await ctx.reply(data.length ? `Platform #${id} ${doneText}.` : 'Platform not found.');
    }));
  }
  platformCommand('unverify', (id) => db().from('eb_platforms').update({ is_verified: false }).eq('id', id).select(), 'is no longer marked verified');
  platformCommand('hideplatform', (id) => db().from('eb_platforms').update({ is_active: false }).eq('id', id).select(), 'is hidden from the app');
  platformCommand('showplatform', (id) => db().from('eb_platforms').update({ is_active: true }).eq('id', id).select(), 'is visible in the app');
  platformCommand('removeplatform', (id) => db().from('eb_platforms').delete().eq('id', id).select(), 'was removed');

  // ---------------------------------------------------------------- broadcast flow
  bot.command('broadcast', guard(ANY_ADMIN, async (ctx) => {
    await saveDraft(ctx.from.id, { step: 'content', text: null, photo_file_id: null });
    await ctx.reply('Send the message now: plain text, or a photo with a caption.\nSend /cancel to stop.');
  }));

  bot.command('cancel', async (ctx) => {
    try {
      if (ctx.chat.type !== 'private') return;
      if (await deleteDraft(ctx.from.id)) await ctx.reply('Cancelled.');
    } catch (err) {
      console.error(err);
    }
  });

  bot.on(['text', 'photo'], async (ctx, next) => {
    if (ctx.chat.type !== 'private') return next();
    const raw = ctx.message.text;
    if (raw && raw.startsWith('/')) return next();

    try {
      const d = await getDraft(ctx.from.id);
      if (!d) return next();

      if (d.step === 'content') {
        let text;
        let photo = null;
        if (ctx.message.photo) {
          const caption = ctx.message.caption || '';
          if (caption.length > 1024) return ctx.reply('The caption is too long (maximum 1024 characters). Send it again, shorter.');
          photo = ctx.message.photo[ctx.message.photo.length - 1].file_id;
          text = caption;
        } else {
          if (raw.length > 4096) return ctx.reply('The message is too long (maximum 4096 characters). Send it again, shorter.');
          text = raw;
        }
        await saveDraft(ctx.from.id, { step: 'when', text, photo_file_id: photo });
        return ctx.reply(
          'When should it go out?',
          Markup.inlineKeyboard([[Markup.button.callback('Send now', 'when:now'), Markup.button.callback('Schedule', 'when:later')]])
        );
      }

      if (d.step === 'when') return ctx.reply('Tap Send now or Schedule above, or send /cancel.');

      if (d.step === 'time') {
        const when = parseEat((raw || '').trim());
        if (!when) return ctx.reply('Wrong format. Example: 2026-12-01 18:30');
        if (when.getTime() <= Date.now()) return ctx.reply('That time is in the past. Send a future time.');
        await deleteDraft(ctx.from.id);
        await submitBroadcast(ctx, ctx.from.id, d, when);
      }
    } catch (err) {
      console.error(err);
      ctx.reply('Something went wrong. Check the Railway logs.').catch(() => {});
    }
  });

  bot.action(/^when:(now|later)$/, async (ctx) => {
    try {
      await ctx.answerCbQuery();
      const d = await getDraft(ctx.from.id);
      if (!d || d.step !== 'when') return;

      if (ctx.match[1] === 'now') {
        await deleteDraft(ctx.from.id);
        await ctx.editMessageText('Submitting...');
        await submitBroadcast(ctx, ctx.from.id, d, new Date());
      } else {
        await saveDraft(ctx.from.id, { step: 'time', text: d.text, photo_file_id: d.photo_file_id });
        await ctx.editMessageText('Send the date and time (Ethiopia time) like this:\n2026-12-01 18:30');
      }
    } catch (err) {
      console.error(err);
    }
  });

  async function submitBroadcast(ctx, adminId, d, when) {
    const role = await getRole(adminId);
    const status = role === 'controller' ? 'scheduled' : 'pending';
    const { data: b, error } = await db()
      .from('eb_broadcasts')
      .insert({
        text: d.text,
        photo_file_id: d.photo_file_id,
        created_by: adminId,
        status,
        scheduled_at: when.toISOString(),
      })
      .select()
      .single();
    if (error) throw error;

    const whenText = toEat(when);
    if (status === 'scheduled') {
      kick = true;
      await ctx.telegram.sendMessage(adminId, `Broadcast #${b.id} is queued for ${whenText} (Ethiopia time).`);
      return;
    }

    await ctx.telegram.sendMessage(adminId, `Broadcast #${b.id} was sent to the controller for approval.`);
    const kb = Markup.inlineKeyboard([
      [Markup.button.callback('Approve', `appr:${b.id}`), Markup.button.callback('Reject', `rej:${b.id}`)],
    ]);
    const header = `Request #${b.id} from admin ${adminId}\nSend at: ${whenText} (Ethiopia time)\n\n`;
    for (const id of await getControllerIds()) {
      try {
        if (b.photo_file_id) {
          await ctx.telegram.sendPhoto(id, b.photo_file_id, { caption: (header + (b.text || '')).slice(0, 1024), ...kb });
        } else {
          await ctx.telegram.sendMessage(id, header + b.text, kb);
        }
      } catch (e) {
        console.warn('Could not notify controller', id, e.message);
      }
    }
  }

  bot.action(/^(appr|rej):(\d+)$/, async (ctx) => {
    try {
      if ((await getRole(ctx.from.id)) !== 'controller') {
        return ctx.answerCbQuery('Only the controller can do this.', { show_alert: true });
      }
      const [, action, id] = ctx.match;
      await ctx.answerCbQuery();

      const { data, error } = await db()
        .from('eb_broadcasts')
        .update({ status: action === 'appr' ? 'scheduled' : 'rejected', approved_by: ctx.from.id })
        .eq('id', id)
        .eq('status', 'pending')
        .select();
      if (error) throw error;
      if (!data.length) return ctx.reply(`Request #${id} was already handled.`);

      if (action === 'appr') kick = true;
      await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      const verb = action === 'appr' ? 'approved' : 'rejected';
      await ctx.reply(`Request #${id} ${verb}.`);
      await ctx.telegram.sendMessage(data[0].created_by, `Your broadcast #${id} was ${verb}.`).catch(() => {});
    } catch (err) {
      console.error(err);
    }
  });

  bot.catch((err, ctx) => {
    console.error(`Error in update ${ctx && ctx.update ? ctx.update.update_id : '?'}`, err);
  });
}



const SEND_DELAY_MS = 40;      // about 25 messages per second, under the Telegram limit of 30
const SAVE_EVERY = 50;         // progress is saved after every 50 people, so a crash can never repeat more than that
const LEASE_MS = 90 * 1000;    // one worker owns a broadcast for 90 seconds, so two can never send the same one

const leaseUntil = () => new Date(Date.now() + LEASE_MS).toISOString();

async function deliver(telegram, uid, b) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (b.photo_file_id) {
        await telegram.sendPhoto(uid, b.photo_file_id, b.text ? { caption: b.text } : {});
      } else {
        await telegram.sendMessage(uid, b.text);
      }
      return 'ok';
    } catch (e) {
      const code = e.response && e.response.error_code;
      const desc = ((e.response && e.response.description) || '').toLowerCase();
      if (code === 429) {
        const wait = (e.response.parameters && e.response.parameters.retry_after) || 5;
        await sleep(Math.min(wait + 1, 20) * 1000);
        continue;
      }
      if (code === 403) return 'blocked';
      if (code === 400 && desc.includes('chat not found')) return 'blocked';
      return 'failed';
    }
  }
  return 'failed';
}

// Take ownership of the next broadcast that needs work: one already being sent, or one that just became due.
async function claimNext() {
  const nowIso = new Date().toISOString();

  // 1) a broadcast that is half sent and whose last worker is gone
  const resume = await db()
    .from('eb_broadcasts')
    .select('id')
    .eq('status', 'sending')
    .or(`lease_until.is.null,lease_until.lt.${nowIso}`)
    .order('id')
    .limit(1);
  if (resume.error) throw resume.error;
  if (resume.data.length) {
    const took = await db()
      .from('eb_broadcasts')
      .update({ lease_until: leaseUntil() })
      .eq('id', resume.data[0].id)
      .eq('status', 'sending')
      .or(`lease_until.is.null,lease_until.lt.${nowIso}`)
      .select();
    if (took.error) throw took.error;
    if (took.data.length) return took.data[0];
  }

  // 2) a scheduled broadcast whose time has come
  const due = await db()
    .from('eb_broadcasts')
    .select('id')
    .eq('status', 'scheduled')
    .lte('scheduled_at', nowIso)
    .order('scheduled_at')
    .limit(1);
  if (due.error) throw due.error;
  if (!due.data.length) return null;

  // Claim it first so it can never be started twice
  const claim = await db()
    .from('eb_broadcasts')
    .update({ status: 'sending', lease_until: leaseUntil() })
    .eq('id', due.data[0].id)
    .eq('status', 'scheduled')
    .select();
  if (claim.error) throw claim.error;
  return claim.data.length ? claim.data[0] : null;
}

// Send to as many people as fit before the deadline. Returns true when everybody has been reached.
async function sendBatch(b, deadline, telegram) {
  let cursor = Number(b.cursor_id) || 0;
  let sent = b.sent_count || 0;
  let failed = b.failed_count || 0;
  let finished = false;
  let outOfTime = false;

  console.log(`Sending broadcast #${b.id} from user ${cursor}`);

  while (!finished && !outOfTime) {
    const { data: rows, error } = await db()
      .from('eb_users')
      .select('telegram_id')
      .eq('is_blocked', false)
      .gt('telegram_id', cursor)
      .order('telegram_id')
      .limit(SAVE_EVERY);
    if (error) throw error;
    if (!rows.length) { finished = true; break; }

    const blockedIds = [];
    for (const row of rows) {
      if (Date.now() > deadline) { outOfTime = true; break; }
      const result = await deliver(telegram, row.telegram_id, b);
      if (result === 'ok') {
        sent++;
      } else {
        failed++;
        if (result === 'blocked') blockedIds.push(row.telegram_id);
      }
      cursor = row.telegram_id;
      await sleep(SEND_DELAY_MS);
    }

    if (blockedIds.length) {
      await db().from('eb_users').update({ is_blocked: true }).in('telegram_id', blockedIds);
    }
    const save = await db()
      .from('eb_broadcasts')
      .update({ cursor_id: cursor, sent_count: sent, failed_count: failed, lease_until: leaseUntil() })
      .eq('id', b.id);
    if (save.error) throw save.error;
  }

  if (!finished) {
    await db().from('eb_broadcasts').update({ lease_until: null }).eq('id', b.id);
    return false;
  }

  await db()
    .from('eb_broadcasts')
    .update({ status: 'sent', lease_until: null, cursor_id: cursor, sent_count: sent, failed_count: failed })
    .eq('id', b.id);

  const base = await getBase();   // the first users (before this database) count as delivered
  const report =
    `Broadcast #${b.id} finished\n` +
    `Delivered: ${fmt(base + sent)}  (${fmt(base)} first users + ${fmt(sent)} new)\n` +
    `Failed: ${failed}`;
  const { data: controllers } = await db().from('eb_admins').select('telegram_id').eq('role', 'controller');
  const targets = new Set([...(controllers || []).map((r) => r.telegram_id), b.created_by]);
  for (const id of targets) {
    await telegram.sendMessage(id, report).catch(() => {});
  }
  return true;
}

// Works for about budgetMs, then stops and says whether there is more to do.
async function runWorker({ budgetMs = 45000 } = {}) {
  const row = await activeBotRow();
  if (!row) return { handled: 0, more: false };
  const telegram = botFor(row.token).telegram;
  const deadline = Date.now() + budgetMs;
  let handled = 0;
  let more = false;

  while (Date.now() < deadline) {
    const b = await claimNext();
    if (!b) { more = false; break; }
    handled++;
    const done = await sendBatch(b, deadline, telegram);
    more = !done;
    if (!done) break;
  }
  return { handled, more };
}

// ------------------------------------------------------------------ one Telegraf instance per token
const instances = new Map();
function botFor(token) {
  let b = instances.get(token);
  if (!b) {
    b = new Telegraf(token);
    register(b);
    instances.set(token, b);
  }
  return b;
}

// The controller typed in the Bot Manager is always an admin of the bot.
const controllerSaved = new Map(); // bot id -> controller id already saved
async function ensureController(row) {
  const id = Number(row.store_admin_telegram_id);
  if (!Number.isSafeInteger(id) || id <= 0) return;
  if (controllerSaved.get(row.id) === id) return;
  const { error } = await db().from('eb_admins').upsert({ telegram_id: id, role: 'controller' }, { onConflict: 'telegram_id' });
  if (error) throw error;
  controllerSaved.set(row.id, id);
}

// ------------------------------------------------------------------ broadcast timer
let running = false;
async function work() {
  if (running) return;
  running = true;
  try {
    let more = true;
    while (more) more = (await runWorker({ budgetMs: 45000 })).more;
  } catch (err) {
    console.error('[bonuses] broadcast worker failed:', err.message);
  } finally {
    running = false;
  }
}


// ------------------------------------------------------------------ admin dashboard (frontend/bonuses-admin.html)
const LOGO_BUCKET = 'platform-logos';
const MAX_IMG_BYTES = 1.5 * 1024 * 1024;
const LOGO_TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return { ext: 'jpg' };
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png' };
  if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return { ext: 'webp' };
  return null;
}
function decodeImage(input) {
  const raw = String(input || '');
  const m = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/is.exec(raw);
  const b64 = (m ? m[1] : raw).replace(/\s/g, '');
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new HttpError(400, 'Upload a valid image.');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > MAX_IMG_BYTES) throw new HttpError(413, 'That image is too large. Choose a smaller one.');
  const img = sniffImage(buf);
  if (!img) throw new HttpError(400, 'Images must be JPG, PNG or WebP.');
  return { buf, ...img };
}

// Saves a logo in the public "platform-logos" bucket (created on first use) and returns its public address.
async function saveLogo(input) {
  const img = decodeImage(input);
  const path = `${crypto.randomUUID()}.${img.ext}`;
  const store = () => db().storage.from(LOGO_BUCKET).upload(path, img.buf, { contentType: LOGO_TYPES[img.ext], upsert: false });
  let up = await store();
  if (up.error && /not found/i.test(up.error.message || '')) {
    await db().storage.createBucket(LOGO_BUCKET, { public: true });
    up = await store();
  }
  if (up.error) throw up.error;
  return db().storage.from(LOGO_BUCKET).getPublicUrl(path).data.publicUrl;
}
async function dropLogo(url) {
  const part = String(url || '').split(`/${LOGO_BUCKET}/`)[1];
  if (part) await db().storage.from(LOGO_BUCKET).remove([decodeURIComponent(part)]).catch(() => {});
}

const clip = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
function cleanPlatform(b, { create }) {
  const out = {};
  if (create || 'name' in b) {
    out.name = clip(b.name, 60);
    if (!out.name) throw new HttpError(400, 'Enter the platform name.');
  }
  if (create || 'link' in b) {
    out.link = clip(b.link, 500);
    if (!isHttp(out.link)) throw new HttpError(400, 'The link must start with https:// (or http://).');
  }
  if ('bonus' in b) out.bonus = clip(b.bonus, 120) || null;
  if ('tagline' in b) out.tagline = clip(b.tagline, 80) || null;
  if ('color' in b) {
    const c = clip(b.color, 7);
    if (c && !isColor(c)) throw new HttpError(400, 'The color must look like #1E9B45');
    out.color = c || null;
  }
  return out;
}

async function notifyControllers(telegram, text, kb) {
  for (const id of await getControllerIds()) {
    try { await telegram.sendMessage(id, text, { ...kb, link_preview_options: { is_disabled: true } }); }
    catch (e) { console.warn('[bonuses] could not notify controller', id, e.message); }
  }
}

function mountAdmin(app) {
  // Every call must come from Telegram (signed by the bot) and from a person listed in eb_admins.
  function route(method, path, roles, handler) {
    app[method](`/api/bonuses/admin${path}`, async (req, res) => {
      try {
        res.set('Cache-Control', 'no-store');
        const row = await activeBotRow();
        if (!row) throw new HttpError(503, 'The Ethio Bonuses bot is not running.');
        const user = checkInitData((req.get('Authorization') || '').replace(/^tma\s+/i, ''), row.token);
        if (!user) throw new HttpError(401, 'Open this page from the bot inside Telegram.');
        const role = await getRole(user.id);
        if (!role || !roles.includes(role)) throw new HttpError(403, 'You are not an admin of this bot.');
        await handler(req, res, { user, role, row, telegram: botFor(row.token).telegram });
      } catch (err) {
        if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
        console.error('[bonuses] admin error:', err.message || err);
        res.status(500).json({ error: 'Something went wrong. Please try again.' });
      }
    });
  }
  const id = (req) => {
    const n = Number(req.params.id);
    if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, 'Bad id.');
    return n;
  };

  route('get', '/me', ANY_ADMIN, async (_req, res, { user, role }) => {
    res.json({ id: user.id, name: user.first_name || user.username || 'Admin', role });
  });

  route('get', '/overview', ANY_ADMIN, async (_req, res, { role }) => {
    const base = await getBase();
    const fresh = await countUsers();
    const blocked = await countUsers((q) => q.eq('is_blocked', true));
    const eatNow = new Date(Date.now() + EAT_OFFSET_MS);
    const todayStart = new Date(Date.UTC(eatNow.getUTCFullYear(), eatNow.getUTCMonth(), eatNow.getUTCDate()) - EAT_OFFSET_MS);
    const today = await countUsers((q) => q.gte('joined_at', todayStart.toISOString()));
    const pl = (await db().from('eb_platforms').select('is_active,is_verified')).data || [];
    const pend = role === 'controller'
      ? ((await db().from('eb_broadcasts').select('id', { count: 'exact', head: true }).eq('status', 'pending')).count || 0) : 0;
    res.json({
      users: { total: base + fresh, today, blocked, reachable: base + fresh - blocked },
      platforms: { total: pl.length, visible: pl.filter((p) => p.is_active).length, verified: pl.filter((p) => p.is_verified).length, hidden: pl.filter((p) => !p.is_active).length },
      pending_broadcasts: pend,
    });
  });

  // ---- platforms
  route('get', '/platforms', ANY_ADMIN, async (_req, res) => {
    const { data, error } = await db().from('eb_platforms').select('*').order('id', { ascending: false });
    if (error) throw error;
    res.json(data);
  });

  route('post', '/platforms', ANY_ADMIN, async (req, res, { user, role, telegram }) => {
    const b = req.body || {};
    const row = cleanPlatform(b, { create: true });
    if (b.logo) row.logo_url = await saveLogo(b.logo);
    row.is_active = role === 'controller';
    const { data, error } = await db().from('eb_platforms').insert(row).select().single();
    if (error) { await dropLogo(row.logo_url); throw error; }
    platformCache.at = 0;
    if (!data.is_active) {
      const kb = Markup.inlineKeyboard([[
        Markup.button.callback('Approve', `papp:${data.id}:${user.id}`),
        Markup.button.callback('Reject', `prej:${data.id}:${user.id}`),
      ]]);
      notifyControllers(telegram, `Platform request #${data.id} from admin ${user.id}\nName: ${data.name}\nLink: ${data.link}\nBonus: ${data.bonus || 'none'}`, kb).catch(() => {});
    }
    res.status(201).json(data);
  });

  route('patch', '/platforms/:id', CONTROLLER, async (req, res) => {
    const pid = id(req);
    const b = req.body || {};
    const cur = (await db().from('eb_platforms').select('*').eq('id', pid).maybeSingle()).data;
    if (!cur) throw new HttpError(404, 'Platform not found.');
    const patch = cleanPlatform(b, { create: false });
    if ('is_active' in b) patch.is_active = !!b.is_active;
    if ('is_verified' in b) {
      patch.is_verified = !!b.is_verified;
      if (patch.is_verified) { patch.last_tested = todayEat(); patch.test_note = clip(b.test_note, 300) || null; }
    } else if ('test_note' in b) patch.test_note = clip(b.test_note, 300) || null;
    if (b.remove_logo) patch.logo_url = null;
    if (b.logo) patch.logo_url = await saveLogo(b.logo);
    if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to change.');
    const { data, error } = await db().from('eb_platforms').update(patch).eq('id', pid).select().single();
    if (error) { if (b.logo) await dropLogo(patch.logo_url); throw error; }
    if ('logo_url' in patch && cur.logo_url && cur.logo_url !== patch.logo_url) await dropLogo(cur.logo_url);
    platformCache.at = 0;
    res.json(data);
  });

  route('delete', '/platforms/:id', CONTROLLER, async (req, res) => {
    const { data, error } = await db().from('eb_platforms').delete().eq('id', id(req)).select();
    if (error) throw error;
    if (data.length) await dropLogo(data[0].logo_url);
    platformCache.at = 0;
    res.json({ ok: true });
  });

  // ---- admins (controller only)
  route('get', '/admins', CONTROLLER, async (_req, res) => {
    const { data, error } = await db().from('eb_admins').select('telegram_id,role,added_at').order('added_at');
    if (error) throw error;
    res.json(data);
  });

  route('post', '/admins', CONTROLLER, async (req, res) => {
    const tg = Number((req.body || {}).telegram_id);
    const role = (req.body || {}).role;
    if (!Number.isSafeInteger(tg) || tg <= 0) throw new HttpError(400, 'Enter the numeric Telegram ID.');
    if (!['controller', 'normal'].includes(role)) throw new HttpError(400, 'Choose controller or normal.');
    const { error } = await db().from('eb_admins').upsert({ telegram_id: tg, role }, { onConflict: 'telegram_id' });
    if (error) throw error;
    res.json({ ok: true });
  });

  route('delete', '/admins/:id', CONTROLLER, async (req, res, { user }) => {
    const tg = id(req);
    if (tg === user.id) throw new HttpError(400, 'You cannot remove yourself.');
    const { error } = await db().from('eb_admins').delete().eq('telegram_id', tg);
    if (error) throw error;
    res.json({ ok: true });
  });

  // ---- broadcasts
  route('get', '/broadcasts', ANY_ADMIN, async (_req, res, { user, role }) => {
    let q = db().from('eb_broadcasts').select('id,text,status,created_by,scheduled_at,sent_count,failed_count,photo_file_id').order('id', { ascending: false }).limit(15);
    if (role !== 'controller') q = q.eq('created_by', user.id);
    const { data, error } = await q;
    if (error) throw error;
    const base = await getBase();
    res.json(data.map((b) => ({ ...b, delivered: base + (b.sent_count || 0), has_photo: !!b.photo_file_id, photo_file_id: undefined })));
  });

  route('post', '/broadcasts', ANY_ADMIN, async (req, res, { user, role, telegram }) => {
    const b = req.body || {};
    const text = String(b.text || '').trim();
    if (!text) throw new HttpError(400, 'Write the message.');
    if (text.length > 4096) throw new HttpError(400, 'The message is too long (maximum 4096 characters).');
    let when = new Date();
    if (b.when) {
      when = new Date(b.when);
      if (Number.isNaN(when.getTime())) throw new HttpError(400, 'The time is not valid.');
      if (when.getTime() < Date.now() - 60000) throw new HttpError(400, 'That time is in the past.');
    }
    const status = role === 'controller' ? 'scheduled' : 'pending';
    const { data, error } = await db().from('eb_broadcasts')
      .insert({ text, created_by: user.id, status, scheduled_at: when.toISOString() }).select().single();
    if (error) throw error;
    if (status === 'scheduled') {
      res.status(201).json(data);
      work();
      return;
    }
    const kb = Markup.inlineKeyboard([[Markup.button.callback('Approve', `appr:${data.id}`), Markup.button.callback('Reject', `rej:${data.id}`)]]);
    notifyControllers(telegram, `Request #${data.id} from admin ${user.id}\nSend at: ${toEat(when)} (Ethiopia time)\n\n${text}`, kb).catch(() => {});
    res.status(201).json(data);
  });

  route('post', '/broadcasts/:id/decision', CONTROLLER, async (req, res, { user, telegram }) => {
    const approve = !!(req.body || {}).approve;
    const { data, error } = await db().from('eb_broadcasts')
      .update({ status: approve ? 'scheduled' : 'rejected', approved_by: user.id })
      .eq('id', id(req)).eq('status', 'pending').select();
    if (error) throw error;
    if (!data.length) throw new HttpError(409, 'This request was already handled.');
    telegram.sendMessage(data[0].created_by, `Your broadcast #${data[0].id} was ${approve ? 'approved' : 'rejected'}.`).catch(() => {});
    res.json({ ok: true });
    if (approve) work();
  });
}

// ------------------------------------------------------------------ plug into server.js
module.exports = function attachBonuses(app, client, { frontendUrl }) {
  supabase = client;
  frontendBase = frontendUrl || '';

  // The list for the mini app (frontend/bonuses.html)
  app.get('/api/bonuses/platforms', async (_req, res) => {
    try {
      res.set('Cache-Control', 'public, max-age=30');
      res.json(await listPlatforms());
    } catch (err) {
      console.error('[bonuses] platforms failed:', err.message);
      res.status(500).json({ error: 'server_error' });
    }
  });

  mountAdmin(app);
  setInterval(work, 30000);

  return {
    // Called by server.js for every Telegram update of a "bonuses" bot.
    async handleUpdate(row, update) {
      await ensureController(row);
      await botFor(row.token).handleUpdate(update);
      if (consumeKick()) work();
    },
    // Called by server.js when such a bot starts (boot, new bot, new token).
    async onStart(row) {
      activeCache = { at: 0, row: null };
      try {
        await ensureController(row);
        const url = miniAppUrl();
        if (url.startsWith('https://')) {
          await botFor(row.token).telegram.setChatMenuButton({
            menuButton: { type: 'web_app', text: 'Ethio Bonuses', web_app: { url } },
          });
        }
      } catch (err) {
        console.error(`[bonuses] start of bot #${row.id} failed:`, err.message);
      }
    },
  };
};
