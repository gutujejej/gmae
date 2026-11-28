-- =====================================================================
-- Ethio Bonuses bot  |  run ONCE in Supabase: SQL Editor -> New query -> paste -> Run
-- Safe to run again: it only creates what is missing. Nothing old is touched (tables start with eb_).
--
-- After this:  Bot Manager -> Add a bot -> type "Ethio Bonuses" -> paste the BotFather token and the
-- Controller Telegram ID -> Add bot. Then send /start to the bot.
-- =====================================================================

-- Let the bots table accept the new bot type (only needed if your table has a check rule on bot_type)
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.bots'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%bot_type%'
  loop
    execute format('alter table public.bots drop constraint %I', c.conname);
  end loop;
end $$;

-- Settings (the 32,474 first users who joined before this database existed are counted here)
create table if not exists public.eb_settings (
  key   text primary key,
  value text not null
);
insert into public.eb_settings (key, value) values ('base_users', '32474')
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
