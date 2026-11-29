// Ethio Bonuses PREMIUM | the one mini-app page (frontend/premium.html) that replaces the bot commands.
//
// What it adds on top of bonus-packages.js (which keeps all the money rules):
//   * ANYONE can open the page, see the packages, pay and get verified (verify.et) -> they become a premium admin at once
//   * premium admins post to all bot users WITHOUT asking the controller (text, or a photo with text), unlimited if the plan says so
//   * premium admins list their group / channel, with a support username and a "how to buy" text (table eb_pk_listings)
//   * the controller adds payment methods and packages from the same page (tables eb_pk_methods, eb_pk_plans)
//   * a public list of active groups / channels for the Ethio Bonuses app:  GET /api/bonuses/listings
//
// Routes: /api/premium/*      Page: frontend/premium.html
// Login:  Telegram mini-app initData, signed by the Ethio Bonuses bot OR the sales bot (either one can open the page).
'use strict';
const { checkInitData } = require('./jb-auth');

let db = null;
let P = null; // helpers from bonus-packages.js

const clip = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const MAX_IMG = 5 * 1024 * 1024;

// ------------------------------------------------------------------ small tools
let botsCache = { at: 0, rows: [] };
async function pageBots() {
  if (Date.now() - botsCache.at > 30000) {
    const { data, error } = await db.from('bots').select('id,token,bot_type').in('bot_type', ['bonuses', 'sales']).eq('active', true).order('id');
    if (error) throw error;
    botsCache = { at: Date.now(), rows: data || [] };
  }
  return botsCache.rows;
}
async function whoIs(req) {
  const initData = (req.get('Authorization') || '').replace(/^tma\s+/i, '');
  if (!initData) return null;
  for (const b of await pageBots()) {
    const u = checkInitData(initData, b.token);
    if (u) return u;
  }
  return null;
}

function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}
function decodeImage(input) {
  const raw = String(input || '');
  const m = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/is.exec(raw);
  const b64 = (m ? m[1] : raw).replace(/\s/g, '');
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new P.HttpError(400, 'Upload a valid image.');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > MAX_IMG) throw new P.HttpError(413, 'That image is too large (maximum 5 MB).');
  if (!sniffImage(buf)) throw new P.HttpError(400, 'Images must be JPG, PNG or WebP.');
  return buf;
}

// Telegram file ids belong to the bot that uploaded the file. Broadcasts are sent by the Ethio Bonuses bot, so the
// photo is uploaded with that bot to a controller chat (silently) and removed again; only the file id is kept.
async function uploadPhoto(buf, row) {
  const tg = P.botFor(row.token).telegram;
  for (const id of await P.controllerIds()) {
    try {
      const m = await tg.sendPhoto(id, { source: buf }, { disable_notification: true });
      const fileId = m.photo[m.photo.length - 1].file_id;
      tg.deleteMessage(id, m.message_id).catch(() => {});
      return fileId;
    } catch (e) { console.warn('[premium] photo upload via controller', id, 'failed:', e.message); }
  }
  throw new P.HttpError(502, 'Could not upload the image. Try again in a moment.');
}

// t.me link from "@name", "t.me/name" or "https://t.me/+invite"
function cleanLink(v) {
  let s = clip(v, 200);
  if (/^@[A-Za-z0-9_]{4,32}$/.test(s)) return `https://t.me/${s.slice(1)}`;
  s = s.replace(/^http:\/\//i, 'https://');
  if (/^t\.me\//i.test(s)) s = `https://${s}`;
  if (/^https:\/\/(t|telegram)\.me\/(\+?[A-Za-z0-9_\-]{4,64}|joinchat\/[A-Za-z0-9_\-]+)\/?$/i.test(s)) return s.replace(/^https:\/\/telegram\.me/i, 'https://t.me');
  return null;
}
function cleanUser(v) {
  const s = clip(v, 40).replace(/^@/, '').replace(/^https:\/\/t\.me\//i, '');
  if (!s) return null;
  if (!/^[A-Za-z0-9_]{5,32}$/.test(s)) throw new P.HttpError(400, 'The support username must be 5-32 letters, numbers or _ (example: @MySupport).');
  return s;
}
function cleanListing(b, { create }) {
  const out = {};
  if (create || 'kind' in b) {
    if (!['group', 'channel'].includes(b.kind)) throw new P.HttpError(400, 'Choose group or channel.');
    out.kind = b.kind;
  }
  if (create || 'title' in b) {
    out.title = clip(b.title, 60);
    if (!out.title) throw new P.HttpError(400, 'Enter the name of your group or channel.');
  }
  if (create || 'link' in b) {
    const l = cleanLink(b.link);
    if (!l) throw new P.HttpError(400, 'Send the Telegram link, like https://t.me/yourchannel or @yourchannel.');
    out.link = l;
  }
  if (create || 'support_username' in b) out.support_username = cleanUser(b.support_username);
  if (create || 'how_to_buy' in b) out.how_to_buy = clip(b.how_to_buy, 600) || null;
  if ('is_active' in b) out.is_active = !!b.is_active;
  return out;
}

// ------------------------------------------------------------------ public list of groups / channels (for the Ethio Bonuses app)
let listCache = { at: 0, data: [] };
async function publicListings() {
  if (Date.now() - listCache.at > 30000) {
    const nowIso = new Date().toISOString();
    const { data: subs, error } = await db.from('eb_pk_subscriptions').select('admin_id').lte('starts_at', nowIso).gt('ends_at', nowIso);
    if (error) throw error;
    const ids = new Set((subs || []).map((s) => s.admin_id));
    for (const c of await P.controllerIds()) ids.add(c);
    let rows = [];
    if (ids.size) {
      const r = await db.from('eb_pk_listings').select('id,admin_id,kind,title,link,support_username,how_to_buy')
        .eq('is_active', true).in('admin_id', [...ids]).order('id', { ascending: false }).limit(200);
      if (r.error) throw r.error;
      rows = (r.data || []).map(({ admin_id, ...rest }) => rest);
    }
    listCache = { at: Date.now(), data: rows };
  }
  return listCache.data;
}

// ------------------------------------------------------------------ mount
function mount(app) {
  function route(method, path, mode, handler) {
    app[method](`/api/premium${path}`, async (req, res) => {
      try {
        res.set('Cache-Control', 'no-store');
        const user = await whoIs(req);
        if (!user) throw new P.HttpError(401, 'Open this page from the bot inside Telegram.');
        const role = await P.getRole(user.id);
        if (mode === 'controller' && role !== 'controller') throw new P.HttpError(403, 'Only the controller can do this.');
        if (mode === 'partner' && !role) throw new P.HttpError(403, 'Buy a package first to use this.');
        const row = await P.activeBotRow();
        await handler(req, res, { user, role, row, telegram: row ? P.botFor(row.token).telegram : null });
      } catch (err) {
        if (err instanceof P.HttpError) return res.status(err.status).json({ error: err.message });
        console.error('[premium] api error:', err.message || err);
        res.status(500).json({ error: 'Something went wrong. Please try again.' });
      }
    });
  }
  const numId = (req, name = 'id') => {
    const n = Number(req.params[name]);
    if (!Number.isSafeInteger(n) || n <= 0) throw new P.HttpError(400, 'Bad id.');
    return n;
  };
  const planView = (p) => ({ code: p.code, name: p.name, days: p.days, price: p.price, max_posts: p.max_posts, max_platforms: p.max_platforms, is_active: p.is_active });

  // ---- public: groups / channels shown in the Ethio Bonuses app
  app.get('/api/bonuses/listings', async (_req, res) => {
    try {
      res.set('Cache-Control', 'public, max-age=30');
      res.json(await publicListings());
    } catch (err) {
      console.error('[premium] listings failed:', err.message || err);
      res.status(500).json({ error: 'server_error' });
    }
  });

  // ---- who am I, what can I buy, what do I hold
  route('get', '/me', 'any', async (_req, res, { user, role }) => {
    const S = await P.getSettings();
    const base = {
      id: user.id, name: user.first_name || user.username || 'Friend', role,
      unlimited_at: P.UNLIMITED,
      support: S.sales_owner || '', how_to_buy: S.sales_howto || '',
    };
    if (role === 'controller') return res.json(base);
    const st = await P.statusOf(user.id);
    const plans = (await P.getPlans()).filter((p) => p.is_active);
    const nameOf = (code) => (plans.find((p) => p.code === code) || { name: code }).name;
    const { count: pending } = await db.from('eb_pk_payments').select('id', { count: 'exact', head: true }).eq('admin_id', user.id).eq('status', 'pending');
    const { count: lcount } = await db.from('eb_pk_listings').select('id', { count: 'exact', head: true }).eq('admin_id', user.id);
    res.json({
      ...base,
      review: S.review === 'on',
      plans: plans.map(planView),
      methods: (await P.payMethods(S)).map((m) => ({ id: m.id, kind: m.kind, label: m.label, account: m.account, holder: m.holder, note: m.note })),
      current: st.current ? { ...st.current, plan_name: nameOf(st.current.plan_code) } : null,
      queued: st.queued.map((q) => ({ ...q, plan_name: nameOf(q.plan_code) })),
      posts_used: st.posts_used,
      platforms_used: st.platforms_used,
      listings_used: lcount || 0,
      pending_payments: pending || 0,
    });
  });

  // ---- pay: the transaction number (or the whole SMS) is checked with verify.et
  route('post', '/pay', 'any', async (req, res, { user, role, telegram }) => {
    if (role === 'controller') throw new P.HttpError(400, 'You are the controller. You do not need a package.');
    if (!telegram) throw new P.HttpError(503, 'The Ethio Bonuses bot is not running.');
    const b = req.body || {};
    const r = await P.submitPayment({ adminId: user.id, planCode: String(b.plan || ''), method: String(b.method || ''), input: b.reference, telegram });
    if (r.state === 'failed') throw new P.HttpError(422, r.message);
    res.json({ state: r.state, ends_at: r.sub ? r.sub.ends_at : null });
  });

  // ---- posts (text, or a photo with text). Goes out without the controller's approval unless the controller turned review on.
  route('get', '/posts', 'partner', async (_req, res, { user }) => { res.json(await P.listPosts(user.id)); });
  route('post', '/posts', 'partner', async (req, res, { user, role, row, telegram }) => {
    if (role === 'controller') throw new P.HttpError(400, 'The controller posts from the bot with /broadcast.');
    if (!row) throw new P.HttpError(503, 'The Ethio Bonuses bot is not running.');
    const b = req.body || {};
    let when = null;
    if (b.when) {
      when = P.parseEat(b.when);
      if (!when) throw new P.HttpError(400, 'The time is not valid.');
    }
    // check the package before spending a photo upload
    const sub = await P.subAt(user.id, when && when.getTime() > Date.now() ? when : new Date());
    if (!sub) throw new P.HttpError(402, 'Your package does not cover that time. Renew it first.');
    let photo = null;
    if (b.photo) photo = await uploadPhoto(decodeImage(b.photo), row);
    const p = await P.createPost(user.id, { text: b.text, photo, when }, telegram);
    res.status(201).json({ id: p.id, review: p.review, scheduled_at: p.scheduled_at, left: p.left });
  });
  route('delete', '/posts/:id', 'partner', async (req, res, { user }) => {
    await P.cancelPost(user.id, numId(req), null);
    res.json({ ok: true });
  });

  // ---- groups / channels with support username and "how to buy"
  route('get', '/listings', 'partner', async (_req, res, { user }) => {
    const { data, error } = await db.from('eb_pk_listings').select('*').eq('admin_id', user.id).order('id', { ascending: false });
    if (error) throw error;
    res.json(data || []);
  });
  route('post', '/listings', 'partner', async (req, res, { user, role }) => {
    if (role !== 'controller' && !(await P.subAt(user.id, new Date()))) throw new P.HttpError(402, 'You need an active package to add a group or channel.');
    const { count } = await db.from('eb_pk_listings').select('id', { count: 'exact', head: true }).eq('admin_id', user.id);
    if ((count || 0) >= 100) throw new P.HttpError(409, 'You reached the limit of 100 groups and channels.');
    const row = { ...cleanListing(req.body || {}, { create: true }), admin_id: user.id, is_active: true };
    const { data, error } = await db.from('eb_pk_listings').insert(row).select().single();
    if (error) throw error;
    listCache.at = 0;
    res.status(201).json(data);
  });
  route('patch', '/listings/:id', 'partner', async (req, res, { user }) => {
    const patch = cleanListing(req.body || {}, { create: false });
    if (!Object.keys(patch).length) throw new P.HttpError(400, 'Nothing to change.');
    const { data, error } = await db.from('eb_pk_listings').update(patch).eq('id', numId(req)).eq('admin_id', user.id).select();
    if (error) throw error;
    if (!data.length) throw new P.HttpError(404, 'Not found.');
    listCache.at = 0;
    res.json(data[0]);
  });
  route('delete', '/listings/:id', 'partner', async (req, res, { user }) => {
    const { data, error } = await db.from('eb_pk_listings').delete().eq('id', numId(req)).eq('admin_id', user.id).select('id');
    if (error) throw error;
    if (!data.length) throw new P.HttpError(404, 'Not found.');
    listCache.at = 0;
    res.json({ ok: true });
  });

  // ================================================================== controller
  route('get', '/manage/overview', 'controller', async (_req, res) => {
    const nowIso = new Date().toISOString();
    const plans = await P.getPlans();
    const nameOf = (code) => (plans.find((p) => p.code === code) || { name: code }).name;
    const S = await P.getSettings();

    const { data: pend } = await db.from('eb_pk_payments').select('*').eq('status', 'pending').order('id');
    const { data: approved } = await db.from('eb_pk_payments').select('amount,decided_at').eq('status', 'approved').limit(5000);
    const monthAgo = Date.now() - 30 * P.DAY_MS;
    const revenueTotal = (approved || []).reduce((n, r) => n + Number(r.amount || 0), 0);
    const revenue30 = (approved || []).filter((r) => r.decided_at && new Date(r.decided_at).getTime() >= monthAgo).reduce((n, r) => n + Number(r.amount || 0), 0);

    const { data: subs } = await db.from('eb_pk_subscriptions').select('*').lte('starts_at', nowIso).gt('ends_at', nowIso).order('ends_at');
    const partners = [];
    for (const s of subs || []) {
      partners.push({ admin_id: s.admin_id, plan_name: nameOf(s.plan_code), ends_at: s.ends_at, posts_used: await P.postsUsed(s.id), max_posts: s.max_posts });
    }
    const { data: methods } = await db.from('eb_pk_methods').select('*').order('sort').order('id');
    res.json({
      stats: { revenue_total: revenueTotal, revenue_30d: revenue30, active_partners: partners.length, pending: (pend || []).length },
      pending: (pend || []).map((p) => ({ id: p.id, admin_id: p.admin_id, plan_name: nameOf(p.plan_code), amount: Number(p.amount), method: p.method, reference: p.reference, note: p.verify_note, created_at: p.created_at })),
      partners,
      methods: methods || [],
      legacy_methods: (methods || []).length ? [] : (await P.payMethods(S)),
      plans: plans.map(planView),
      settings: {
        gate: S.gate === 'on', review: S.review === 'on',
        sales_owner: S.sales_owner || '', sales_howto: S.sales_howto || '', sales_greeting: S.sales_greeting || '', sales_ai: S.sales_ai !== 'off',
      },
      unlimited_at: P.UNLIMITED,
    });
  });

  route('post', '/manage/payments/:id/decision', 'controller', async (req, res, { user, telegram }) => {
    const id = numId(req);
    const approve = !!(req.body || {}).approve;
    const done = approve ? await P.approvePayment(id, user.id, telegram) : await P.rejectPayment(id, user.id, telegram);
    if (!done) throw new P.HttpError(409, 'This payment was already handled.');
    res.json({ ok: true });
  });

  // ---- payment methods
  function cleanMethod(b, { create }) {
    const out = {};
    if (create || 'kind' in b) {
      if (!['telebirr', 'cbe', 'other'].includes(b.kind)) throw new P.HttpError(400, 'Choose Telebirr, CBE or Other bank.');
      out.kind = b.kind;
    }
    const kind = out.kind || b.kind_now;
    if (create || 'label' in b) {
      out.label = clip(b.label, 30);
      if (!out.label) throw new P.HttpError(400, 'Enter a name, for example Telebirr or Awash Bank.');
    }
    if (create || 'account' in b) {
      out.account = clip(b.account, 60);
      if (!out.account) throw new P.HttpError(400, 'Enter the account or phone number.');
      if (kind !== 'other' && !/^\d{8,20}$/.test(out.account)) throw new P.HttpError(400, 'Telebirr and CBE accounts are digits only (8-20 numbers).');
    }
    if (create || 'holder' in b) out.holder = clip(b.holder, 60) || null;
    if (create || 'note' in b) out.note = clip(b.note, 120) || null;
    if ('is_active' in b) out.is_active = !!b.is_active;
    return out;
  }
  route('post', '/manage/methods', 'controller', async (req, res) => {
    const row = cleanMethod(req.body || {}, { create: true });
    const { data: last } = await db.from('eb_pk_methods').select('sort').order('sort', { ascending: false }).limit(1);
    row.sort = last && last[0] ? Number(last[0].sort) + 1 : 1;
    const { data, error } = await db.from('eb_pk_methods').insert(row).select().single();
    if (error) throw error;
    res.status(201).json(data);
  });
  route('patch', '/manage/methods/:id', 'controller', async (req, res) => {
    const id = numId(req);
    const { data: cur } = await db.from('eb_pk_methods').select('kind').eq('id', id).maybeSingle();
    if (!cur) throw new P.HttpError(404, 'Not found.');
    const patch = cleanMethod({ ...(req.body || {}), kind_now: cur.kind }, { create: false });
    delete patch.kind_now;
    if (!Object.keys(patch).length) throw new P.HttpError(400, 'Nothing to change.');
    const { error } = await db.from('eb_pk_methods').update(patch).eq('id', id);
    if (error) throw error;
    res.json({ ok: true });
  });
  route('delete', '/manage/methods/:id', 'controller', async (req, res) => {
    const { error } = await db.from('eb_pk_methods').delete().eq('id', numId(req));
    if (error) throw error;
    res.json({ ok: true });
  });

  // ---- packages (plans). Posts / platforms at "unlimited_at" or more mean unlimited.
  const whole = (b, key, max, { min = 0 } = {}) => {
    const n = Number(b[key]);
    if (!Number.isFinite(n) || n < min || n > max) throw new P.HttpError(400, `Check the value of ${key.replace('_', ' ')}.`);
    return key === 'price' ? n : Math.round(n);
  };
  route('post', '/manage/plans', 'controller', async (req, res) => {
    const b = req.body || {};
    const name = clip(b.name, 40);
    if (!name) throw new P.HttpError(400, 'Enter the package name.');
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'plan';
    const code = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
    const plans = await P.getPlans();
    const row = {
      code, name,
      days: whole(b, 'days', 3650, { min: 1 }),
      price: whole(b, 'price', 1e7, { min: 1 }),
      max_posts: b.unlimited_posts ? P.UNLIMITED : whole(b, 'max_posts', P.UNLIMITED - 1, { min: 1 }),
      max_platforms: b.unlimited_platforms ? P.UNLIMITED : whole(b, 'max_platforms', P.UNLIMITED - 1, { min: 1 }),
      is_active: true,
      sort: plans.reduce((n, p) => Math.max(n, Number(p.sort) || 0), 0) + 1,
    };
    const { error } = await db.from('eb_pk_plans').insert(row);
    if (error) throw error;
    P.plansCacheReset();
    res.status(201).json({ ok: true, code });
  });
  route('patch', '/manage/plans/:code', 'controller', async (req, res) => {
    const plan = await P.getPlan(String(req.params.code));
    if (!plan) throw new P.HttpError(404, 'Package not found.');
    const b = req.body || {};
    const patch = {};
    if ('name' in b) { patch.name = clip(b.name, 40); if (!patch.name) throw new P.HttpError(400, 'Enter the package name.'); }
    if ('days' in b) patch.days = whole(b, 'days', 3650, { min: 1 });
    if ('price' in b) patch.price = whole(b, 'price', 1e7, { min: 1 });
    if ('unlimited_posts' in b || 'max_posts' in b) patch.max_posts = b.unlimited_posts ? P.UNLIMITED : whole(b, 'max_posts', P.UNLIMITED - 1, { min: 1 });
    if ('unlimited_platforms' in b || 'max_platforms' in b) patch.max_platforms = b.unlimited_platforms ? P.UNLIMITED : whole(b, 'max_platforms', P.UNLIMITED - 1, { min: 1 });
    if ('is_active' in b) patch.is_active = !!b.is_active;
    if (!Object.keys(patch).length) throw new P.HttpError(400, 'Nothing to change.');
    const { error } = await db.from('eb_pk_plans').update(patch).eq('code', plan.code);
    if (error) throw error;
    P.plansCacheReset();
    res.json({ ok: true });
  });
  route('delete', '/manage/plans/:code', 'controller', async (req, res) => {
    const plan = await P.getPlan(String(req.params.code));
    if (!plan) throw new P.HttpError(404, 'Package not found.');
    const { error } = await db.from('eb_pk_plans').delete().eq('code', plan.code);
    P.plansCacheReset();
    if (error) {
      // already sold once: keep it for the books, just hide it from buyers
      await db.from('eb_pk_plans').update({ is_active: false }).eq('code', plan.code);
      return res.json({ ok: true, hidden: true });
    }
    res.json({ ok: true, hidden: false });
  });

  route('post', '/manage/grant', 'controller', async (req, res, { user, telegram }) => {
    const b = req.body || {};
    const id = Number(b.telegram_id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new P.HttpError(400, 'Enter the numeric Telegram ID.');
    const sub = await P.grantManual(id, String(b.plan || ''), b.amount, user.id, telegram);
    res.json({ ok: true, ends_at: sub.ends_at });
  });
  route('post', '/manage/revoke', 'controller', async (req, res) => {
    const id = Number((req.body || {}).telegram_id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new P.HttpError(400, 'Enter the numeric Telegram ID.');
    res.json({ ok: true, ended: await P.revokeAdmin(id) });
  });

  // ---- settings: posting rules and the sales bot
  route('patch', '/manage/settings', 'controller', async (req, res) => {
    const b = req.body || {};
    if ('gate' in b) await P.setSetting('gate', b.gate ? 'on' : 'off');
    if ('review' in b) await P.setSetting('review', b.review ? 'on' : 'off');
    if ('sales_owner' in b) {
      const u = clip(b.sales_owner, 40).replace(/^@/, '');
      if (u && !/^[A-Za-z0-9_]{5,32}$/.test(u)) throw new P.HttpError(400, 'The username must be 5-32 letters, numbers or _.');
      await P.setSetting('sales_owner', u);
    }
    if ('sales_howto' in b) await P.setSetting('sales_howto', clip(b.sales_howto, 1500));
    if ('sales_greeting' in b) await P.setSetting('sales_greeting', clip(b.sales_greeting, 800));
    if ('sales_ai' in b) await P.setSetting('sales_ai', b.sales_ai ? 'on' : 'off');
    res.json({ ok: true });
  });
}

module.exports = function attachPremium(app, client, { packages }) {
  db = client;
  P = packages.internals;
  mount(app);
  return { publicListings };
};
