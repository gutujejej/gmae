-- =====================================================================
-- 77 Multi Hot (slots)  |  run ONCE in Supabase: SQL Editor -> New query -> paste -> Run
-- Safe to run again: it only creates what is missing. Nothing old is touched.
--
-- Adds:
--   bots.slots_*     per-bot on/off switch, min bet, max bet, max win per spin (Games admin > Settings)
--   slot_seeds       one provably-fair seed pair per player (server seed stays secret until the player rotates it)
--   slot_seed_log    seeds that were revealed by "rotate seed" (lets a player verify old spins)
--   slot_spins       every spin (stake, payout, grid, multiplier, seed hash, nonce)
--   slot_play()      takes the stake and pays the win in ONE atomic step on the Games wallet
-- =====================================================================

alter table public.bots add column if not exists slots_enabled    boolean default true;
alter table public.bots add column if not exists slots_min_bet    numeric;
alter table public.bots add column if not exists slots_max_bet    numeric;
alter table public.bots add column if not exists slots_max_payout numeric;

create table if not exists public.slot_seeds (
  bot_id           bigint not null,
  telegram_id      bigint not null,
  server_seed      text   not null,
  server_seed_hash text   not null,
  client_seed      text   not null,
  nonce            bigint not null default 0,
  created_at       timestamptz not null default now(),
  primary key (bot_id, telegram_id)
);

create table if not exists public.slot_seed_log (
  server_seed_hash text primary key,
  bot_id           bigint not null,
  telegram_id      bigint not null,
  server_seed      text   not null,
  client_seed      text   not null,
  spins            bigint not null default 0,
  revealed_at      timestamptz not null default now()
);

create table if not exists public.slot_spins (
  id               bigserial primary key,
  bot_id           bigint  not null,
  telegram_id      bigint  not null,
  stake            numeric(14,2) not null check (stake > 0),
  multiplier       numeric(8,2)  not null default 1,
  payout           numeric(14,2) not null default 0 check (payout >= 0),
  status           text    not null check (status in ('won','lost')),
  grid             jsonb   not null,
  wins             jsonb   not null default '[]'::jsonb,
  server_seed_hash text    not null,
  client_seed      text    not null,
  nonce            bigint  not null,
  created_at       timestamptz not null default now()
);
create index if not exists slot_spins_player_idx on public.slot_spins (bot_id, telegram_id, id desc);
create index if not exists slot_spins_bot_time_idx on public.slot_spins (bot_id, created_at desc);

-- only the backend (service role) may read or write these tables
alter table public.slot_seeds    enable row level security;
alter table public.slot_seed_log enable row level security;
alter table public.slot_spins    enable row level security;

create or replace function public.slot_play(
  p_bot_id bigint, p_telegram_id bigint, p_stake numeric, p_payout numeric,
  p_mult numeric, p_grid jsonb, p_wins jsonb, p_nonce bigint
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s slot_seeds%rowtype;
  v_balance numeric;
  v_id bigint;
begin
  if p_stake is null or p_stake <= 0 or p_payout is null or p_payout < 0 then
    return jsonb_build_object('ok', false, 'reason', 'bad_amount');
  end if;

  select * into s from slot_seeds where bot_id = p_bot_id and telegram_id = p_telegram_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'no_seed'); end if;
  if s.nonce <> p_nonce then return jsonb_build_object('ok', false, 'reason', 'stale'); end if;

  select aviator_balance into v_balance from bot_users
   where bot_id = p_bot_id and telegram_id = p_telegram_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'no_account'); end if;
  if coalesce(v_balance, 0) < p_stake then return jsonb_build_object('ok', false, 'reason', 'insufficient'); end if;

  update bot_users set aviator_balance = round(aviator_balance - p_stake + p_payout, 2)
   where bot_id = p_bot_id and telegram_id = p_telegram_id
  returning aviator_balance into v_balance;

  update slot_seeds set nonce = nonce + 1 where bot_id = p_bot_id and telegram_id = p_telegram_id;

  insert into slot_spins (bot_id, telegram_id, stake, multiplier, payout, status, grid, wins, server_seed_hash, client_seed, nonce)
  values (p_bot_id, p_telegram_id, p_stake, p_mult, p_payout, case when p_payout > 0 then 'won' else 'lost' end,
          p_grid, coalesce(p_wins, '[]'::jsonb), s.server_seed_hash, s.client_seed, s.nonce)
  returning id into v_id;

  return jsonb_build_object('ok', true, 'id', v_id, 'balance', v_balance);
end $$;

-- nobody but the backend may call it (it moves money)
revoke all on function public.slot_play(bigint, bigint, numeric, numeric, numeric, jsonb, jsonb, bigint) from public, anon, authenticated;
grant execute on function public.slot_play(bigint, bigint, numeric, numeric, numeric, jsonb, jsonb, bigint) to service_role;
