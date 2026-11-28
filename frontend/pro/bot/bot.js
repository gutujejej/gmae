import { Telegraf, Markup } from 'telegraf';
import { db } from './db.js';
import { EAT_OFFSET_MS, fmt, miniAppUrl, parseEat, todayEat, toEat } from './util.js';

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
      ctx.reply('Something went wrong. Check the Vercel logs.').catch(() => {});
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
export function consumeKick() {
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
        `  Existing: ${fmt(base)}`,
        `  New: ${fmt(fresh)}`,
        `New today: ${fmt(today)}`,
        `Reachable (new): ${fmt(fresh - blocked)}`,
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
      ctx.reply('Something went wrong. Check the Vercel logs.').catch(() => {});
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

// ------------------------------------------------------------------ one bot per server instance
const g = globalThis;

export function getBot() {
  if (!g.__ebBot) {
    const token = process.env.BOT_TOKEN;
    if (!token) throw new Error('BOT_TOKEN is not set in Vercel');
    const bot = new Telegraf(token);
    register(bot);
    g.__ebBot = bot;
  }
  return g.__ebBot;
}

// The controller from the settings is always an admin (checked once per server instance).
async function ensureController() {
  if (g.__ebControllerReady) return;
  const id = Number(process.env.BOT_CONTROLLER_ID);
  if (!Number.isInteger(id)) throw new Error('BOT_CONTROLLER_ID must be a number in Vercel');
  const { error } = await db().from('eb_admins').upsert({ telegram_id: id, role: 'controller' }, { onConflict: 'telegram_id' });
  if (error) throw error;
  g.__ebControllerReady = true;
}

export async function handleUpdate(update) {
  await ensureController();
  await getBot().handleUpdate(update);
}
