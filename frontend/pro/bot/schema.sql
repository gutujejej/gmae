-- =====================================================================
-- Ethio Bonuses bot  |  run ONCE in Supabase: SQL Editor -> New query -> paste -> Run
-- Same Supabase project as the rest of gmae. Every table here starts with eb_ so nothing old is touched.
-- Safe to run again: it only creates what is missing.
-- =====================================================================

-- Settings (the 32,000 users who joined before this database existed are counted here)
create table if not exists public.eb_settings (
  key   text primary key,
  value text not null
);
insert into public.eb_settings (key, value) values ('base_users', '32000')
on conflict (key) do nothing;

-- People who pressed Start (or were added by an admin)
create table if not exists public.eb_users (
  telegram_id bigint primary key,
  username    text,
  first_name  text,
  is_blocked  boolean not null default false,
  joined_at   timestamptz not null default now()
);
create index if not exists eb_users_blocked_idx on public.eb_users (is_blocked);
create index if not exists eb_users_joined_idx  on public.eb_users (joined_at);

-- Admin roles: controller (full power) and normal (needs approval)
create table if not exists public.eb_admins (
  telegram_id bigint primary key,
  role        text not null check (role in ('controller', 'normal')),
  added_at    timestamptz not null default now()
);

-- Broadcasts. status flow: pending -> scheduled -> sending -> sent   (or pending -> rejected)
-- cursor_id + lease_until let a big broadcast be sent in small batches without ever sending twice.
create table if not exists public.eb_broadcasts (
  id            bigserial primary key,
  text          text,
  photo_file_id text,
  created_by    bigint not null,
  approved_by   bigint,
  status        text not null default 'pending'
                check (status in ('pending', 'scheduled', 'sending', 'sent', 'rejected')),
  scheduled_at  timestamptz not null default now(),
  cursor_id     bigint not null default 0,
  lease_until   timestamptz,
  sent_count    int not null default 0,
  failed_count  int not null default 0,
  created_at    timestamptz not null default now()
);
create index if not exists eb_broadcasts_due_idx on public.eb_broadcasts (status, scheduled_at);

-- The broadcast an admin is writing right now (the bot has no memory between messages, so it is kept here)
create table if not exists public.eb_drafts (
  admin_id      bigint primary key,
  step          text not null,
  text          text,
  photo_file_id text,
  updated_at    timestamptz not null default now()
);

-- Platforms shown in the mini app
create table if not exists public.eb_platforms (
  id          bigserial primary key,
  name        text not null,
  logo_url    text,
  link        text not null,
  bonus       text,
  tagline     text,
  color       text,
  is_verified boolean not null default false,
  last_tested date,
  test_note   text,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now()
);

-- Lock everything. The bot uses the service key (ignores these rules); the public key gets nothing.
alter table public.eb_settings   enable row level security;
alter table public.eb_users      enable row level security;
alter table public.eb_admins     enable row level security;
alter table public.eb_broadcasts enable row level security;
alter table public.eb_drafts     enable row level security;
alter table public.eb_platforms  enable row level security;

revoke all on public.eb_settings, public.eb_users, public.eb_admins,
              public.eb_broadcasts, public.eb_drafts, public.eb_platforms
  from anon, authenticated;
revoke all on sequence public.eb_broadcasts_id_seq, public.eb_platforms_id_seq
  from anon, authenticated;

-- =====================================================================
-- OPTIONAL, step 2 of the setup: the timer that sends scheduled broadcasts (no Railway needed).
-- 1) Supabase -> Database -> Extensions: switch ON  pg_cron  and  pg_net
-- 2) Put your real address and your BOT_SECRET below, remove the two "--" at the start of each line, run it.
-- It calls the bot once a minute. Nothing is sent unless a broadcast is due.
-- =====================================================================
-- select cron.schedule('eb-bot-worker', '* * * * *', $$
--   select net.http_get(
--     url     := 'https://YOUR-BOT-SITE/cron',
--     headers := '{"Authorization": "Bearer PUT-YOUR-BOT_SECRET-HERE"}'::jsonb
--   );
-- $$);
--
-- To stop it later:  select cron.unschedule('eb-bot-worker');
