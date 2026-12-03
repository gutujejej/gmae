-- =====================================================================
-- Chicken Road  |  run ONCE in Supabase: SQL Editor -> New query -> paste -> Run
-- Safe to run again. Money moves on the Games wallet (bot_users.aviator_balance).
-- =====================================================================
alter table public.bots add column if not exists chicken_enabled     boolean default true;
alter table public.bots add column if not exists chicken_min_bet     numeric;
alter table public.bots add column if not exists chicken_max_bet     numeric;
alter table public.bots add column if not exists chicken_max_payout  numeric;

create table if not exists public.chicken_rounds (
  id          bigserial primary key,
  bot_id      bigint  not null,
  telegram_id bigint  not null,
  bet         numeric(14,2) not null check (bet > 0),
  diff        text    not null,
  crash_at    int     not null default 0,          -- lane where a car hits (0 = never); never sent to the browser
  lane        int     not null default 0,
  status      text    not null default 'active' check (status in ('active','won','lost','refunded')),
  mult        numeric(14,2),
  payout      numeric(14,2) not null default 0 check (payout >= 0),
  username    text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  settled_at  timestamptz
);
create unique index if not exists chicken_one_active on public.chicken_rounds (bot_id, telegram_id) where status = 'active';
create index if not exists chicken_player_idx on public.chicken_rounds (bot_id, telegram_id, created_at desc);
alter table public.chicken_rounds enable row level security;

create or replace function public.chicken_start(p_bot_id bigint, p_telegram_id bigint, p_bet numeric, p_diff text, p_crash_at int, p_username text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_balance numeric; v_id bigint;
begin
  if p_bet is null or p_bet <= 0 then return jsonb_build_object('ok', false, 'reason', 'bad_bet'); end if;
  if exists (select 1 from chicken_rounds where bot_id = p_bot_id and telegram_id = p_telegram_id and status = 'active') then
    return jsonb_build_object('ok', false, 'reason', 'round_active');
  end if;
  select aviator_balance into v_balance from bot_users where bot_id = p_bot_id and telegram_id = p_telegram_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'no_account'); end if;
  if coalesce(v_balance, 0) < p_bet then return jsonb_build_object('ok', false, 'reason', 'insufficient'); end if;
  update bot_users set aviator_balance = round(aviator_balance - p_bet, 2)
   where bot_id = p_bot_id and telegram_id = p_telegram_id returning aviator_balance into v_balance;
  insert into chicken_rounds (bot_id, telegram_id, bet, diff, crash_at, username)
  values (p_bot_id, p_telegram_id, p_bet, p_diff, p_crash_at, p_username) returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id, 'balance', v_balance);
exception when unique_violation then
  return jsonb_build_object('ok', false, 'reason', 'round_active');
end $$;

-- close a round once: 'won' pays p_payout into the wallet, 'lost' pays nothing, 'refunded' gives the bet back
create or replace function public.chicken_settle(p_id bigint, p_status text, p_lane int, p_mult numeric, p_payout numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r chicken_rounds%rowtype; v_balance numeric; v_pay numeric := 0;
begin
  if p_status not in ('won','lost','refunded') then return jsonb_build_object('ok', false, 'reason', 'bad_status'); end if;
  select * into r from chicken_rounds where id = p_id for update;
  if not found or r.status <> 'active' then return jsonb_build_object('ok', false, 'reason', 'already_settled'); end if;
  if p_status = 'won' then v_pay := greatest(coalesce(p_payout, 0), 0);
  elsif p_status = 'refunded' then v_pay := r.bet; end if;
  update chicken_rounds set status = p_status, lane = coalesce(p_lane, lane), mult = p_mult,
         payout = case when p_status = 'won' then v_pay else 0 end, settled_at = now(), updated_at = now()
   where id = p_id;
  if v_pay > 0 then
    update bot_users set aviator_balance = round(aviator_balance + v_pay, 2)
     where bot_id = r.bot_id and telegram_id = r.telegram_id returning aviator_balance into v_balance;
  else
    select aviator_balance into v_balance from bot_users where bot_id = r.bot_id and telegram_id = r.telegram_id;
  end if;
  return jsonb_build_object('ok', true, 'balance', v_balance);
end $$;

-- rounds nobody finished for p_minutes: bet goes back to the wallet
create or replace function public.chicken_refund_stale(p_minutes int default 30) returns integer
language plpgsql security definer set search_path = public as $$
declare r record; n integer := 0;
begin
  for r in select id from chicken_rounds where status = 'active' and updated_at < now() - make_interval(mins => p_minutes) loop
    perform chicken_settle(r.id, 'refunded', null, null, 0); n := n + 1;
  end loop;
  return n;
end $$;

revoke all on function public.chicken_start(bigint, bigint, numeric, text, int, text) from public, anon, authenticated;
revoke all on function public.chicken_settle(bigint, text, int, numeric, numeric) from public, anon, authenticated;
revoke all on function public.chicken_refund_stale(int) from public, anon, authenticated;
grant execute on function public.chicken_start(bigint, bigint, numeric, text, int, text) to service_role;
grant execute on function public.chicken_settle(bigint, text, int, numeric, numeric) to service_role;
grant execute on function public.chicken_refund_stale(int) to service_role;
