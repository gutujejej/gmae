-- =====================================================================
-- TOTO TRADE: Buy USDT inside the chat   |   run ONCE in Supabase: SQL Editor -> New query -> paste -> Run
-- Safe to run again. Only adds one small table (what step each person is on in the chat).
-- =====================================================================
create table if not exists public.tt_bot_state (
  telegram_id bigint primary key,
  state       jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);
alter table public.tt_bot_state enable row level security;   -- only the backend (service role) reads it

-- default settings for the chat flow (change them later in the admin panel: Settings)
insert into public.tt_settings (key, value) values
  ('usdt_available', '0'),
  ('usdt_networks', '["polygon","bep20"]'),
  ('network_fees', '{"polygon":0,"bep20":0,"trc20":0}'),
  ('cbe_unlock_orders', '5'),
  ('cbe_unlock_volume', '100'),
  ('order_minutes', '30')
on conflict (key) do nothing;
