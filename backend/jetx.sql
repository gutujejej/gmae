-- =====================================================================
-- JetX (crash game)  |  run ONCE in Supabase: SQL Editor -> New query -> paste -> Run
-- Safe to run again: it only creates what is missing. Nothing old is touched.
-- =====================================================================

alter table public.bots add column if not exists jetx_enabled  boolean default true;
alter table public.bots add column if not exists jetx_min_bet  numeric;
alter table public.bots add column if not exists jetx_max_bet  numeric;
alter table public.bots add column if not exists jetx_reserve  numeric;

create table if not exists public.jetx_rounds (
  round_id         text primary key,
  server_seed_hash text not null,
  server_seed      text,
  base_crash       numeric(10,2) not null,
  crash_point      numeric(10,2) not null,
  limited          boolean not null default false,
  created_at       timestamptz not null default now(),
  ended_at         timestamptz
);

create table if not exists public.jetx_bets (
  id            bigserial primary key,
  round_id      text    not null,
  bot_id        bigint  not null,
  telegram_id   bigint  not null,
  slot          smallint not null check (slot in (1, 2)),
  amount        numeric(14,2) not null check (amount > 0),
  auto_cashout  numeric(10,2),
  status        text    not null default 'placed' check (status in ('placed','cashed_out','lost')),
  cashed_out_at numeric(10,2),
  payout        numeric(14,2) not null default 0 check (payout >= 0),
  username      text,
  created_at    timestamptz not null default now(),
  settled_at    timestamptz,
  unique (round_id, bot_id, telegram_id, slot)
);
create index if not exists jetx_bets_player_idx on public.jetx_bets (bot_id, telegram_id, created_at desc);
create index if not exists jetx_bets_round_idx  on public.jetx_bets (round_id);
create index if not exists jetx_bets_top_idx    on public.jetx_bets (created_at desc) where status = 'cashed_out';

alter table public.jetx_rounds enable row level security;
alter table public.jetx_bets   enable row level security;

create or replace function public.jetx_place_bet(
  p_bot_id bigint, p_telegram_id bigint, p_round_id text, p_slot int,
  p_amount numeric, p_auto numeric, p_username text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_balance numeric; v_id bigint;
begin
  if p_amount is null or p_amount <= 0 or p_slot not in (1, 2) then
    return jsonb_build_object('ok', false, 'reason', 'bad_amount');
  end if;
  if exists (select 1 from jetx_bets where round_id = p_round_id and bot_id = p_bot_id and telegram_id = p_telegram_id and slot = p_slot) then
    return jsonb_build_object('ok', false, 'reason', 'already_bet');
  end if;

  select aviator_balance into v_balance from bot_users where bot_id = p_bot_id and telegram_id = p_telegram_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'no_account'); end if;
  if coalesce(v_balance, 0) < p_amount then return jsonb_build_object('ok', false, 'reason', 'insufficient'); end if;

  update bot_users set aviator_balance = round(aviator_balance - p_amount, 2)
   where bot_id = p_bot_id and telegram_id = p_telegram_id
  returning aviator_balance into v_balance;

  insert into jetx_bets (round_id, bot_id, telegram_id, slot, amount, auto_cashout, username)
  values (p_round_id, p_bot_id, p_telegram_id, p_slot, p_amount, p_auto, p_username)
  returning id into v_id;

  return jsonb_build_object('ok', true, 'bet_id', v_id, 'balance', v_balance);
exception when unique_violation then
  return jsonb_build_object('ok', false, 'reason', 'already_bet');
end $$;

create or replace function public.jetx_settle_bet(p_bet_id bigint, p_status text, p_mult numeric, p_payout numeric)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare b jetx_bets%rowtype; v_balance numeric;
begin
  if p_status not in ('cashed_out', 'lost') then return jsonb_build_object('ok', false, 'reason', 'bad_status'); end if;
  select * into b from jetx_bets where id = p_bet_id for update;
  if not found or b.status <> 'placed' then return jsonb_build_object('ok', false, 'reason', 'already_settled'); end if;

  update jetx_bets set status = p_status, cashed_out_at = p_mult,
         payout = case when p_status = 'cashed_out' then greatest(coalesce(p_payout, 0), 0) else 0 end, settled_at = now()
   where id = p_bet_id;

  if p_status = 'cashed_out' and coalesce(p_payout, 0) > 0 then
    update bot_users set aviator_balance = round(aviator_balance + p_payout, 2)
     where bot_id = b.bot_id and telegram_id = b.telegram_id
    returning aviator_balance into v_balance;
  else
    select aviator_balance into v_balance from bot_users where bot_id = b.bot_id and telegram_id = b.telegram_id;
  end if;
  return jsonb_build_object('ok', true, 'balance', v_balance);
end $$;

create or replace function public.jetx_cancel_bet(p_bet_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare b jetx_bets%rowtype; v_balance numeric;
begin
  select * into b from jetx_bets where id = p_bet_id for update;
  if not found or b.status <> 'placed' then return jsonb_build_object('ok', false, 'reason', 'not_cancellable'); end if;
  update bot_users set aviator_balance = round(aviator_balance + b.amount, 2)
   where bot_id = b.bot_id and telegram_id = b.telegram_id
  returning aviator_balance into v_balance;
  delete from jetx_bets where id = p_bet_id;
  return jsonb_build_object('ok', true, 'balance', v_balance);
end $$;

create or replace function public.jetx_refund_stale() returns integer
language plpgsql security definer set search_path = public as $$
declare r record; n integer := 0;
begin
  for r in select b.id from jetx_bets b join jetx_rounds j on j.round_id = b.round_id
            where b.status = 'placed' and j.ended_at is null loop
    perform jetx_cancel_bet(r.id); n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.jetx_house_profit(p_bot_id bigint) returns numeric
language sql security definer set search_path = public as $$
  select coalesce(sum(amount - payout), 0) from jetx_bets where bot_id = p_bot_id and status in ('cashed_out', 'lost');
$$;

revoke all on function public.jetx_place_bet(bigint, bigint, text, int, numeric, numeric, text) from public, anon, authenticated;
revoke all on function public.jetx_settle_bet(bigint, text, numeric, numeric) from public, anon, authenticated;
revoke all on function public.jetx_cancel_bet(bigint) from public, anon, authenticated;
revoke all on function public.jetx_refund_stale() from public, anon, authenticated;
revoke all on function public.jetx_house_profit(bigint) from public, anon, authenticated;
grant execute on function public.jetx_place_bet(bigint, bigint, text, int, numeric, numeric, text) to service_role;
grant execute on function public.jetx_settle_bet(bigint, text, numeric, numeric) to service_role;
grant execute on function public.jetx_cancel_bet(bigint) to service_role;
grant execute on function public.jetx_refund_stale() to service_role;
grant execute on function public.jetx_house_profit(bigint) to service_role;
