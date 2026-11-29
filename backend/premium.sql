-- =====================================================================
-- Ethio Bonuses PREMIUM  |  run ONCE in Supabase: SQL Editor -> New query -> paste -> Run
-- Safe to run again: it only creates what is missing. Nothing old is touched.
--
-- Adds:
--   eb_pk_methods   payment methods the controller adds from the Premium page (Telebirr, CBE, any bank)
--   eb_pk_listings  groups / channels (with support username and "how to buy") added by premium buyers
-- Also lets the bots table accept the new bot type "sales" (the subscription sales bot).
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

-- Payment methods. kind 'telebirr' and 'cbe' are checked automatically by verify.et.
-- kind 'other' (Awash, Dashen, Abyssinia, cash, ...) is sent to the controller to approve by hand.
create table if not exists public.eb_pk_methods (
  id         bigserial primary key,
  kind       text not null default 'other' check (kind in ('telebirr', 'cbe', 'other')),
  label      text not null,
  account    text not null,
  holder     text,
  note       text,
  is_active  boolean not null default true,
  sort       int not null default 0,
  created_at timestamptz not null default now()
);

-- Bring over the Telebirr / CBE accounts already saved with /setpay (only if this table is still empty)
insert into public.eb_pk_methods (kind, label, account, holder, sort)
select 'telebirr', 'Telebirr', s.value, (select value from public.eb_pk_settings where key = 'pay_holder'), 1
from public.eb_pk_settings s
where s.key = 'pay_telebirr' and coalesce(s.value, '') <> ''
  and not exists (select 1 from public.eb_pk_methods);

insert into public.eb_pk_methods (kind, label, account, holder, sort)
select 'cbe', 'CBE', s.value, (select value from public.eb_pk_settings where key = 'pay_holder'), 2
from public.eb_pk_settings s
where s.key = 'pay_cbe' and coalesce(s.value, '') <> ''
  and not exists (select 1 from public.eb_pk_methods where kind = 'cbe');

-- Groups and channels listed by premium buyers
create table if not exists public.eb_pk_listings (
  id               bigserial primary key,
  admin_id         bigint not null,
  kind             text not null default 'channel' check (kind in ('group', 'channel')),
  title            text not null,
  link             text not null,
  support_username text,
  how_to_buy       text,
  is_active        boolean not null default true,
  created_at       timestamptz not null default now()
);
create index if not exists eb_pk_listings_admin_idx on public.eb_pk_listings (admin_id);

-- Lock the new tables. The bot uses the service key (ignores these rules); the public key gets nothing.
alter table public.eb_pk_methods  enable row level security;
alter table public.eb_pk_listings enable row level security;
revoke all on public.eb_pk_methods, public.eb_pk_listings from anon, authenticated;
revoke all on sequence public.eb_pk_methods_id_seq, public.eb_pk_listings_id_seq from anon, authenticated;
