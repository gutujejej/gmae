-- =====================================================================
-- TOTO TRADE (bot type "Toto Trade" in Bot Manager)   |   run ONCE in Supabase: SQL Editor -> New query -> paste -> Run
-- Safe to run again. Every table starts with tt_ so nothing in Gmae (users, orders, payments, settings ...) is touched.
-- Only one Toto Trade bot can exist, so these tables have no bot_id column.
-- =====================================================================
create extension if not exists pgcrypto;

create table if not exists public.tt_users (
  id            uuid primary key default gen_random_uuid(),
  telegram_id   bigint unique not null,
  username      text, first_name text, last_name text, photo_url text, language_code text,
  is_blocked    boolean not null default false,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now()
);

-- admin = can use the Admin panel inside the mini app. superadmin = also settings and admin management.
-- The controller you enter in Bot Manager is made superadmin automatically.
create table if not exists public.tt_admins (
  id           uuid primary key default gen_random_uuid(),
  telegram_id  bigint unique not null,
  role         text not null default 'admin' check (role in ('admin', 'superadmin')),
  name         text,
  created_at   timestamptz not null default now()
);

create table if not exists public.tt_services (
  id              uuid primary key default gen_random_uuid(),
  slug            text unique not null,
  title           text not null,
  description     text not null default '',
  category        text not null default 'other',
  kind            text not null default 'standard' check (kind in ('standard', 'request')),
  icon            text not null default 'sparkles',
  image_url       text,
  currency        text not null default 'ETB',
  packages        jsonb not null default '[]',
  allow_quantity  boolean not null default false,
  max_quantity    int not null default 10,
  form_fields     jsonb not null default '[]',
  status          text not null default 'available' check (status in ('available', 'limited', 'unavailable')),
  is_active       boolean not null default true,
  sort_order      int not null default 100,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create table if not exists public.tt_orders (
  id             uuid primary key default gen_random_uuid(),
  code           text unique not null,
  user_id        uuid not null references public.tt_users(id),
  service_id     uuid not null references public.tt_services(id),
  service_title  text not null,
  package        jsonb,
  quantity       int not null default 1,
  details        jsonb not null default '{}',
  amount         numeric(12,2) not null default 0,
  currency       text not null default 'ETB',
  status         text not null default 'pending_payment' check (status in
    ('pending_payment', 'payment_verification', 'paid', 'processing', 'completed', 'rejected', 'cancelled', 'pending_review')),
  admin_note     text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  paid_at        timestamptz,
  completed_at   timestamptz
);
create index if not exists tt_orders_user_idx   on public.tt_orders (user_id, created_at desc);
create index if not exists tt_orders_status_idx on public.tt_orders (status);

create table if not exists public.tt_payments (
  id                 uuid primary key default gen_random_uuid(),
  order_id           uuid not null references public.tt_orders(id),
  user_id            uuid not null references public.tt_users(id),
  provider           text not null,
  reference          text not null,
  amount_expected    numeric(12,2) not null,
  amount_verified    numeric(12,2),
  status             text not null default 'pending' check (status in ('pending', 'verified', 'failed', 'review')),
  failure_reason     text,
  payer_name         text,
  receiver_name      text,
  verify_detail      jsonb,
  attempts           int not null default 0,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
-- One transaction number can only ever back ONE live or successful payment, even if two people send it at the same moment.
create unique index if not exists tt_payments_ref_unique on public.tt_payments (provider, upper(reference)) where status in ('pending', 'verified', 'review');
create index if not exists tt_payments_order_idx   on public.tt_payments (order_id);
create index if not exists tt_payments_pending_idx on public.tt_payments (status, updated_at);

create table if not exists public.tt_order_history (
  id           bigserial primary key,
  order_id     uuid not null references public.tt_orders(id) on delete cascade,
  from_status  text,
  to_status    text not null,
  actor        text not null default 'system',
  note         text,
  created_at   timestamptz not null default now()
);
create index if not exists tt_history_order_idx on public.tt_order_history (order_id, created_at);

create table if not exists public.tt_notifications (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.tt_users(id) on delete cascade,
  order_id       uuid references public.tt_orders(id) on delete set null,
  title          text not null,
  body           text not null,
  is_read        boolean not null default false,
  telegram_sent  boolean not null default false,
  created_at     timestamptz not null default now()
);
create index if not exists tt_notif_user_idx on public.tt_notifications (user_id, created_at desc);

create table if not exists public.tt_settings (
  key         text primary key,
  value       jsonb not null,
  updated_at  timestamptz not null default now()
);

create table if not exists public.tt_audit (
  id           bigserial primary key,
  actor_type   text not null,
  actor_id     text,
  action       text not null,
  entity       text,
  entity_id    text,
  meta         jsonb,
  created_at   timestamptz not null default now()
);
create index if not exists tt_audit_created_idx on public.tt_audit (created_at desc);

-- Lock everything. The server uses the service key; the public key gets nothing.
alter table public.tt_users         enable row level security;
alter table public.tt_admins        enable row level security;
alter table public.tt_services      enable row level security;
alter table public.tt_orders        enable row level security;
alter table public.tt_payments      enable row level security;
alter table public.tt_order_history enable row level security;
alter table public.tt_notifications enable row level security;
alter table public.tt_settings      enable row level security;
alter table public.tt_audit         enable row level security;
revoke all on public.tt_users, public.tt_admins, public.tt_services, public.tt_orders, public.tt_payments,
              public.tt_order_history, public.tt_notifications, public.tt_settings, public.tt_audit from anon, authenticated;
revoke all on sequence public.tt_order_history_id_seq, public.tt_audit_id_seq from anon, authenticated;

-- Starting settings. Payment accounts are empty on purpose: set them in the app (Admin > Settings) before taking orders.
insert into public.tt_settings (key, value) values
  ('payment_accounts', '[]'),
  ('support_username', '""'),
  ('usdt_note', '"USDT requests are reviewed manually. An administrator will contact you with rates and next steps. No payment is taken in the app."')
on conflict (key) do nothing;

-- Starting services (edit the prices in Admin > Services)
insert into public.tt_services (slug, title, description, category, kind, icon, packages, allow_quantity, form_fields, sort_order) values
('telegram-accounts', 'Telegram accounts', 'Ready-to-use Telegram accounts. Delivered after payment confirmation.', 'telegram', 'standard', 'send',
 '[{"id":"acc1","label":"1 account","price":150},{"id":"acc5","label":"5 accounts","price":700}]', false,
 '[{"key":"note","label":"Country / notes","required":false,"type":"text"}]', 10),
('tiktok-coins', 'TikTok coins', 'Top up TikTok coins to your account.', 'tiktok', 'standard', 'coins',
 '[{"id":"c100","label":"100 coins","price":120},{"id":"c500","label":"500 coins","price":560},{"id":"c1000","label":"1000 coins","price":1100}]', false,
 '[{"key":"username","label":"TikTok username","required":true,"type":"text"}]', 20),
('telegram-stars', 'Telegram Stars', 'Send Telegram Stars to your account.', 'stars', 'standard', 'star',
 '[{"id":"s50","label":"50 Stars","price":120},{"id":"s100","label":"100 Stars","price":230},{"id":"s500","label":"500 Stars","price":1100}]', false,
 '[{"key":"username","label":"Telegram username","required":true,"type":"text"}]', 30),
('channel-listings', 'Channel marketplace', 'Buy or list a Telegram channel on the marketplace.', 'channels', 'standard', 'store',
 '[{"id":"list","label":"Listing fee","price":200},{"id":"featured","label":"Featured listing","price":500}]', false,
 '[{"key":"channel","label":"Channel link","required":true,"type":"text"},{"key":"details","label":"Details","required":false,"type":"textarea"}]', 40),
('channel-promotion', 'Channel promotion & ads', 'Post your ad in partner channels.', 'promotion', 'standard', 'megaphone',
 '[{"id":"post1","label":"1 ad post","price":300},{"id":"post5","label":"5 ad posts","price":1300}]', true,
 '[{"key":"channel","label":"Channel / link to promote","required":true,"type":"text"}]', 50),
('channel-growth', 'Channel growth packages', 'Grow your channel with promotion packages.', 'promotion', 'standard', 'trending-up',
 '[{"id":"g1","label":"Starter","price":800},{"id":"g2","label":"Growth","price":2000},{"id":"g3","label":"Pro","price":4500}]', false,
 '[{"key":"channel","label":"Channel link","required":true,"type":"text"}]', 60),
('usdt-requests', 'USDT requests', 'Request USDT-related services. Reviewed manually by an administrator.', 'usdt', 'request', 'shield',
 '[]', false,
 '[{"key":"type","label":"Request type (buy / sell / other)","required":true,"type":"text"},{"key":"amount","label":"Amount (USDT)","required":true,"type":"text"},{"key":"message","label":"Message","required":false,"type":"textarea"}]', 70)
on conflict (slug) do nothing;

-- Let the backend (service role) use the tables. Needed on projects where new tables do not get this automatically.
grant all on public.tt_users, public.tt_admins, public.tt_services, public.tt_orders, public.tt_payments,
             public.tt_order_history, public.tt_notifications, public.tt_settings, public.tt_audit to service_role;
grant all on sequence public.tt_order_history_id_seq, public.tt_audit_id_seq to service_role;
