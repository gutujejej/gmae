// Promotion agents.
//
// An agent is a player the bot admin has marked as an agent (Admin > Agents). The Games app then shows
// them an "Agent" tab with:
//   * their own balance (games wallet + bonus) and what they earned from invited users' deposits
//   * the users THEY invited (bot_users.referred_by = the agent), with how much each one deposited
//   * the latest deposits made by those users
// An agent can never see how many users the bot has, nor any user they did not invite: every query
// below is filtered by referred_by = the agent's own Telegram ID. Invited users' Telegram IDs are not sent.
//
// Mini app API (Telegram login):
//   GET  /api/mini/:botId/agent/me          { is_agent }
//   GET  /api/mini/:botId/agent/summary     balance, invited, deposits totals
//   GET  /api/mini/:botId/agent/users?page= invited users + what each deposited
//   GET  /api/mini/:botId/agent/deposits    latest deposits of invited users
//   GET  /api/mini/:botId/agent/request     { is_agent, status: none|pending|rejected }
//   POST /api/mini/:botId/agent/request     any player asks to become an agent (admins are notified)
// Admin API (bot admins only):
//   GET    /api/mini/:botId/gadmin/agents
//   POST   /api/mini/:botId/gadmin/agents   { telegram_id }
//   DELETE /api/mini/:botId/gadmin/agents/:tid
//   POST   /api/mini/:botId/gadmin/agents/requests/:tid/approve
//   POST   /api/mini/:botId/gadmin/agents/requests/:tid/reject
//
// Needs agents.sql (tables game_agents and game_agent_requests). No new environment variables.
'use strict';

const num = (v) => Number(v) || 0;
const round2 = (n) => Math.round(num(n) * 100) / 100;

const PAGE = 30;              // invited users per page
const DB_PAGE = 1000;         // Supabase returns at most 1000 rows per request
const MAX_INVITED = 20000;    // safety cap per agent
const CHUNK = 200;            // Telegram IDs per "in" query
const MAX_AGENTS = 200;
const RETRY_MS = 24 * 3600 * 1000;   // a rejected player can ask again after 24 hours
const COUNTED = '(pending,rejected)';   // every other deposit status means the money was credited

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

module.exports = function attachAgents(app, db, { miniAuth, MINIAPP_BASE }) {
  const wrap = (fn) => async (req, res) => {
    try { res.set('Cache-Control', 'no-store'); await fn(req, res); }
    catch (err) {
      if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
      const missing = err && (err.code === '42P01' || /game_agents/.test(err.message || ''));
      console.error('agents error:', err && err.message || err);
      res.status(500).json({ error: missing ? 'Agents are not set up yet. Run agents.sql in Supabase.' : 'Something went wrong. Please try again.' });
    }
  };

  async function isGameAdmin(row, userId) {
    const main = Number(row.admin_telegram_id);
    if (main && main === userId) return true;
    try {
      const { data } = await db.from('game_admins').select('telegram_id').eq('bot_id', row.id).eq('telegram_id', userId).maybeSingle();
      return !!data;
    } catch (_) { return false; }
  }
  async function isAgent(botId, userId) {
    try {
      const { data } = await db.from('game_agents').select('telegram_id').eq('bot_id', botId).eq('telegram_id', userId).maybeSingle();
      return !!data;
    } catch (_) { return false; }
  }

  const agentRoute = (path, handler) => {
    app.get(`/api/mini/:botId/agent${path}`, wrap(async (req, res) => {
      const a = miniAuth(req, res); if (!a) return;
      const botId = a.entry.row.id, tg = a.user.id;
      if (!(await isAgent(botId, tg))) throw new HttpError(403, 'You are not a promotion agent.');
      await handler(req, res, { botId, tg, row: a.entry.row });
    }));
  };
  const adminRoute = (method, path, handler) => {
    app[method](`/api/mini/:botId/gadmin${path}`, wrap(async (req, res) => {
      const a = miniAuth(req, res); if (!a) return;
      if (!(await isGameAdmin(a.entry.row, a.user.id))) throw new HttpError(403, 'You are not an admin of this bot.');
      await handler(req, res, { entry: a.entry, row: a.entry.row, botId: a.entry.row.id, userId: a.user.id });
    }));
  };

  /* ------------------------------ helpers ------------------------------ */
  // Reads every row of a query, one database page at a time.
  async function readAll(build, cap = 100000) {
    const out = [];
    for (let from = 0; from < cap; from += DB_PAGE) {
      const { data, error } = await build().range(from, from + DB_PAGE - 1);
      if (error) throw error;
      out.push(...(data || []));
      if (!data || data.length < DB_PAGE) break;
    }
    return out;
  }
  const chunks = (arr) => { const o = []; for (let i = 0; i < arr.length; i += CHUNK) o.push(arr.slice(i, i + CHUNK)); return o; };

  // Telegram IDs of everyone this agent invited. Only the agent's own invites, never anyone else's.
  async function invitedIds(botId, tg) {
    const rows = await readAll(() => db.from('bot_users').select('telegram_id').eq('bot_id', botId).eq('referred_by', tg).order('telegram_id'), MAX_INVITED);
    return rows.map((r) => Number(r.telegram_id));
  }
  // Credited deposits of some users, as { telegram_id, amount, created_at }.
  async function creditedDeposits(botId, ids) {
    const out = [];
    for (const part of chunks(ids)) {
      out.push(...await readAll(() => db.from('deposits').select('telegram_id,amount,created_at').eq('bot_id', botId).in('telegram_id', part).not('status', 'in', COUNTED).order('id')));
    }
    return out;
  }
  const nameOf = (u) => String(u.first_name || '').replace(/\s+/g, ' ').trim().slice(0, 30) || (u.username ? `@${u.username}` : 'User');

  /* ------------------------------ agent: who am I ------------------------------ */
  app.get('/api/mini/:botId/agent/me', wrap(async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    res.json({ is_agent: await isAgent(a.entry.row.id, a.user.id) });
  }));

  /* ------------------------------ agent: request to become an agent ------------------------------ */
  // Telegram IDs of everyone who can approve requests (main admin + extra admins).
  async function adminIds(row) {
    const ids = new Set();
    if (Number(row.admin_telegram_id)) ids.add(Number(row.admin_telegram_id));
    try {
      const { data } = await db.from('game_admins').select('telegram_id').eq('bot_id', row.id);
      for (const r of data || []) ids.add(Number(r.telegram_id));
    } catch (_) { /* no extra admins */ }
    return [...ids];
  }
  const openBtn = (botId) => (MINIAPP_BASE ? { reply_markup: { inline_keyboard: [[{ text: 'Open', web_app: { url: `${MINIAPP_BASE}/games?b=${botId}#admin` } }]] } } : {});

  app.get('/api/mini/:botId/agent/request', wrap(async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    const botId = a.entry.row.id, tg = a.user.id;
    if (await isAgent(botId, tg)) return res.json({ is_agent: true, status: 'approved' });
    const { data } = await db.from('game_agent_requests').select('status').eq('bot_id', botId).eq('telegram_id', tg).maybeSingle();
    res.json({ is_agent: false, status: data ? data.status : 'none' });
  }));

  app.post('/api/mini/:botId/agent/request', wrap(async (req, res) => {
    const a = miniAuth(req, res); if (!a) return;
    const botId = a.entry.row.id, tg = a.user.id;
    if (await isAgent(botId, tg)) throw new HttpError(400, 'You are already a promotion agent.');
    const { data: me } = await db.from('bot_users').select('telegram_id,first_name,username').eq('bot_id', botId).eq('telegram_id', tg).maybeSingle();
    if (!me) throw new HttpError(400, 'Please press Start on the bot first.');
    const { data: old, error: e0 } = await db.from('game_agent_requests').select('status,decided_at').eq('bot_id', botId).eq('telegram_id', tg).maybeSingle();
    if (e0) throw e0;
    if (old && old.status === 'pending') return res.json({ ok: true, status: 'pending' });
    if (old && old.status === 'rejected' && old.decided_at && Date.now() - new Date(old.decided_at).getTime() < RETRY_MS) {
      throw new HttpError(429, 'Your last request was not approved. You can ask again after 24 hours.');
    }
    const { count } = await db.from('game_agent_requests').select('telegram_id', { count: 'exact', head: true }).eq('bot_id', botId).eq('status', 'pending');
    if ((count || 0) >= 500) throw new HttpError(429, 'Too many requests right now. Please try again later.');
    const { error } = await db.from('game_agent_requests').upsert(
      { bot_id: botId, telegram_id: tg, status: 'pending', created_at: new Date().toISOString(), decided_by: null, decided_at: null },
      { onConflict: 'bot_id,telegram_id' });
    if (error) throw error;
    const who = nameOf(me) + (me.username ? ` (@${me.username})` : '');
    for (const id of await adminIds(a.entry.row)) {
      a.entry.bot.sendMessage(id, `New promotion agent request from ${who}, ID ${tg}. Open Admin > Agents to approve or reject.`, openBtn(botId)).catch(() => {});
    }
    res.json({ ok: true, status: 'pending' });
  }));

  /* ------------------------------ agent: summary ------------------------------ */
  agentRoute('/summary', async (req, res, { botId, tg, row }) => {
    const [me, bot, ids, led] = await Promise.all([
      db.from('bot_users').select('aviator_balance,balance,first_name,username').eq('bot_id', botId).eq('telegram_id', tg).maybeSingle(),
      db.from('bots').select('referral_deposit_bonus_pct').eq('id', botId).maybeSingle(),
      invitedIds(botId, tg),
      readAll(() => db.from('promo_ledger').select('amount').eq('bot_id', botId).eq('telegram_id', tg).eq('kind', 'referral_deposit').order('id')).catch(() => []),
    ]);
    const deps = await creditedDeposits(botId, ids);
    const depositors = new Set(deps.map((d) => Number(d.telegram_id)));
    const u = me.data || {};
    res.json({
      name: row.name || null,
      balance: round2(u.aviator_balance),
      bonus: round2(u.balance),
      invited: ids.length,
      depositors: depositors.size,
      deposit_count: deps.length,
      deposit_total: round2(deps.reduce((s, d) => s + num(d.amount), 0)),
      earned: round2(led.reduce((s, x) => s + num(x.amount), 0)),
      pct: num(bot.data && bot.data.referral_deposit_bonus_pct),
    });
  });

  /* ------------------------------ agent: invited users ------------------------------ */
  agentRoute('/users', async (req, res, { botId, tg }) => {
    const page = Math.max(0, Math.min(10000, parseInt(req.query.page, 10) || 0));
    const { data: users, error, count } = await db.from('bot_users')
      .select('telegram_id,first_name,username,created_at', { count: 'exact' })
      .eq('bot_id', botId).eq('referred_by', tg)
      .order('created_at', { ascending: false }).order('telegram_id').range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw error;
    const list = users || [];
    const deps = list.length ? await creditedDeposits(botId, list.map((x) => Number(x.telegram_id))) : [];
    const by = new Map();
    for (const d of deps) {
      const k = Number(d.telegram_id), s = by.get(k) || { total: 0, count: 0, last: null };
      s.total += num(d.amount); s.count++;
      if (!s.last || new Date(d.created_at) > new Date(s.last)) s.last = d.created_at;
      by.set(k, s);
    }
    res.json({
      page, page_size: PAGE, total: count || 0, has_more: (page + 1) * PAGE < (count || 0),
      users: list.map((x) => {
        const s = by.get(Number(x.telegram_id)) || { total: 0, count: 0, last: null };
        return { name: nameOf(x), username: x.username || null, joined: x.created_at, deposited: round2(s.total), deposit_count: s.count, last_deposit: s.last };
      }),
    });
  });

  /* ------------------------------ agent: latest deposits of invited users ------------------------------ */
  agentRoute('/deposits', async (req, res, { botId, tg }) => {
    const ids = await invitedIds(botId, tg);
    let rows = [];
    for (const part of chunks(ids)) {
      const { data, error } = await db.from('deposits').select('telegram_id,amount,created_at')
        .eq('bot_id', botId).in('telegram_id', part).not('status', 'in', COUNTED).order('created_at', { ascending: false }).limit(50);
      if (error) throw error;
      rows.push(...(data || []));
    }
    rows = rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 50);
    const names = new Map();
    const need = [...new Set(rows.map((r) => Number(r.telegram_id)))];
    for (const part of chunks(need)) {
      const { data } = await db.from('bot_users').select('telegram_id,first_name,username').eq('bot_id', botId).in('telegram_id', part);
      for (const u of data || []) names.set(Number(u.telegram_id), u);
    }
    res.json({
      deposits: rows.map((r) => {
        const u = names.get(Number(r.telegram_id)) || {};
        return { name: nameOf(u), username: u.username || null, amount: round2(r.amount), at: r.created_at };
      }),
    });
  });

  /* ------------------------------ admin: manage agents ------------------------------ */
  adminRoute('get', '/agents', async (req, res, g) => {
    const { data, error } = await db.from('game_agents').select('telegram_id,created_at').eq('bot_id', g.botId).order('created_at');
    if (error) throw error;
    const ids = (data || []).map((r) => Number(r.telegram_id));
    const info = new Map();
    if (ids.length) {
      const { data: us } = await db.from('bot_users').select('telegram_id,first_name,username').eq('bot_id', g.botId).in('telegram_id', ids);
      for (const u of us || []) info.set(Number(u.telegram_id), u);
    }
    const { data: rq } = await db.from('game_agent_requests').select('telegram_id,created_at').eq('bot_id', g.botId).eq('status', 'pending').order('created_at').limit(100);
    const rids = (rq || []).map((r) => Number(r.telegram_id));
    const rinfo = new Map();
    if (rids.length) {
      const { data: us } = await db.from('bot_users').select('telegram_id,first_name,username').eq('bot_id', g.botId).in('telegram_id', rids);
      for (const u of us || []) rinfo.set(Number(u.telegram_id), u);
    }
    res.json({
      agents: ids.map((id) => { const u = info.get(id) || {}; return { telegram_id: id, name: u.first_name || null, username: u.username || null }; }),
      requests: (rq || []).map((r) => { const u = rinfo.get(Number(r.telegram_id)) || {}; return { telegram_id: Number(r.telegram_id), name: u.first_name || null, username: u.username || null, at: r.created_at }; }),
    });
  });

  adminRoute('post', '/agents', async (req, res, g) => {
    const id = Number(String((req.body && req.body.telegram_id) || '').trim());
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Enter a valid Telegram ID (numbers only).');
    const { data: u } = await db.from('bot_users').select('telegram_id').eq('bot_id', g.botId).eq('telegram_id', id).maybeSingle();
    if (!u) throw new HttpError(404, 'That person has not started the bot yet. Ask them to press Start first.');
    const { count } = await db.from('game_agents').select('telegram_id', { count: 'exact', head: true }).eq('bot_id', g.botId);
    if ((count || 0) >= MAX_AGENTS) throw new HttpError(400, `Agent limit reached (${MAX_AGENTS}).`);
    const { error } = await db.from('game_agents').upsert({ bot_id: g.botId, telegram_id: id, added_by: g.userId }, { onConflict: 'bot_id,telegram_id', ignoreDuplicates: true });
    if (error) throw error;
    await db.from('game_agent_requests').delete().eq('bot_id', g.botId).eq('telegram_id', id);
    const opts = MINIAPP_BASE ? { reply_markup: { inline_keyboard: [[{ text: 'Open', web_app: { url: `${MINIAPP_BASE}/games?b=${g.botId}#agent` } }]] } } : {};
    g.entry.bot.sendMessage(id, `You are now a promotion agent of ${g.row.name || 'this bot'}. Open the app and use the Agent tab to see your invited users and their deposits.`, opts).catch(() => {});
    res.json({ ok: true });
  });

  adminRoute('delete', '/agents/:tid', async (req, res, g) => {
    const id = Number(req.params.tid);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Invalid Telegram ID.');
    const { error } = await db.from('game_agents').delete().eq('bot_id', g.botId).eq('telegram_id', id);
    if (error) throw error;
    await db.from('game_agent_requests').delete().eq('bot_id', g.botId).eq('telegram_id', id);   // lets them request again later
    res.json({ ok: true });
  });
  adminRoute('post', '/agents/requests/:tid/approve', async (req, res, g) => {
    const id = Number(req.params.tid);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Invalid Telegram ID.');
    const { data: rq } = await db.from('game_agent_requests').select('status').eq('bot_id', g.botId).eq('telegram_id', id).maybeSingle();
    if (!rq || rq.status !== 'pending') throw new HttpError(404, 'This request is no longer pending.');
    const { count } = await db.from('game_agents').select('telegram_id', { count: 'exact', head: true }).eq('bot_id', g.botId);
    if ((count || 0) >= MAX_AGENTS) throw new HttpError(400, `Agent limit reached (${MAX_AGENTS}).`);
    const { error } = await db.from('game_agents').upsert({ bot_id: g.botId, telegram_id: id, added_by: g.userId }, { onConflict: 'bot_id,telegram_id', ignoreDuplicates: true });
    if (error) throw error;
    await db.from('game_agent_requests').delete().eq('bot_id', g.botId).eq('telegram_id', id);
    const opts = MINIAPP_BASE ? { reply_markup: { inline_keyboard: [[{ text: 'Open', web_app: { url: `${MINIAPP_BASE}/games?b=${g.botId}#agent` } }]] } } : {};
    g.entry.bot.sendMessage(id, `Your request was approved. You are now a promotion agent of ${g.row.name || 'this bot'}. Open the app and use the Agent tab.`, opts).catch(() => {});
    res.json({ ok: true });
  });

  adminRoute('post', '/agents/requests/:tid/reject', async (req, res, g) => {
    const id = Number(req.params.tid);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Invalid Telegram ID.');
    const { data, error } = await db.from('game_agent_requests')
      .update({ status: 'rejected', decided_by: g.userId, decided_at: new Date().toISOString() })
      .eq('bot_id', g.botId).eq('telegram_id', id).eq('status', 'pending').select('telegram_id');
    if (error) throw error;
    if (!data || !data.length) throw new HttpError(404, 'This request is no longer pending.');
    g.entry.bot.sendMessage(id, `Your promotion agent request was not approved this time.`).catch(() => {});
    res.json({ ok: true });
  });
};
