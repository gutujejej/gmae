-- =====================================================================
-- Bingo only bot type  |  run ONCE in Supabase: SQL Editor -> New query -> paste -> Run
-- Safe to run again. Nothing old is touched.
--
-- After this:  Bot Manager -> Add a bot -> type "Bingo only (bingo + wallet)" -> paste the
-- BotFather token -> Add bot. You can also switch an existing bingo bot to this type with Edit.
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

-- Registration bonus open / closed (admin switch) and weekly leaderboard prizes
alter table public.bots add column if not exists bonus_open boolean not null default true;
alter table public.bots add column if not exists weekly_prizes jsonb not null default '[]'::jsonb;

-- Release bonus: adds play-only bonus money to one player, or to every registered player when p_telegram_id is null
create or replace function public.release_bonus(p_bot_id bigint, p_amount numeric, p_telegram_id bigint default null)
returns integer
language plpgsql
as $$
declare n integer;
begin
  update public.bot_users
     set balance = coalesce(balance, 0) + p_amount
   where bot_id = p_bot_id
     and bonus_given = true
     and (p_telegram_id is null or telegram_id = p_telegram_id);
  get diagnostics n = row_count;
  return n;
end $$;

-- Weekly leaderboard: games played in the last p_days days
create or replace function public.bingo_leaderboard(p_bot_id bigint, p_days integer default 7, p_limit integer default 10)
returns table (telegram_id bigint, games bigint, wins bigint)
language sql
stable
as $$
  select c.telegram_id::bigint, count(*)::bigint, (count(*) filter (where c.won))::bigint
    from public.bingo_cards c
    join public.bingo_rounds r on r.id = c.round_id
   where r.bot_id = p_bot_id
     and r.created_at >= now() - make_interval(days => p_days)
   group by c.telegram_id
   order by 2 desc, 3 desc
   limit p_limit
$$;

-- One player's lifetime games and wins
create or replace function public.bingo_player_stats(p_bot_id bigint, p_telegram_id bigint)
returns table (games bigint, wins bigint)
language sql
stable
as $$
  select count(*)::bigint, (count(*) filter (where c.won))::bigint
    from public.bingo_cards c
    join public.bingo_rounds r on r.id = c.round_id
   where r.bot_id = p_bot_id and c.telegram_id = p_telegram_id
$$;

-- Chat menu for Bingo only bots: display name, transfers
alter table public.bot_users add column if not exists display_name text;

create table if not exists public.bingo_transfers (
  id         bigserial primary key,
  bot_id     bigint not null,
  from_id    bigint not null,
  to_id      bigint not null,
  amount     numeric not null check (amount > 0),
  created_at timestamptz not null default now()
);
create index if not exists bingo_transfers_from_idx on public.bingo_transfers (bot_id, from_id, created_at desc);
create index if not exists bingo_transfers_to_idx   on public.bingo_transfers (bot_id, to_id,   created_at desc);

-- Moves deposit money from one player to another in one safe step (both rows are locked, nothing can double spend).
-- Deposit money lives in aviator_balance / game_balance, which the database keeps equal, so both are set to the same value.
create or replace function public.bingo_transfer(p_bot_id bigint, p_from bigint, p_to bigint, p_amount numeric)
returns jsonb
language plpgsql
as $$
declare
  fb numeric;
  rb numeric;
  cnt integer;
begin
  if p_from = p_to then return jsonb_build_object('ok', false, 'reason', 'self'); end if;
  if p_amount is null or p_amount <= 0 then return jsonb_build_object('ok', false, 'reason', 'insufficient'); end if;

  -- lock both players in a fixed order so two transfers at once cannot deadlock
  perform 1 from public.bot_users
   where bot_id = p_bot_id and telegram_id in (p_from, p_to)
   order by telegram_id for update;

  select coalesce(aviator_balance, game_balance, 0) into fb from public.bot_users where bot_id = p_bot_id and telegram_id = p_from;
  select coalesce(aviator_balance, game_balance, 0) into rb from public.bot_users where bot_id = p_bot_id and telegram_id = p_to and bonus_given = true;
  if rb is null then return jsonb_build_object('ok', false, 'reason', 'no_recipient'); end if;
  if fb is null or fb < p_amount then return jsonb_build_object('ok', false, 'reason', 'insufficient'); end if;

  update public.bot_users set aviator_balance = fb - p_amount, game_balance = fb - p_amount
   where bot_id = p_bot_id and telegram_id = p_from;
  update public.bot_users set aviator_balance = rb + p_amount, game_balance = rb + p_amount
   where bot_id = p_bot_id and telegram_id = p_to;
  insert into public.bingo_transfers (bot_id, from_id, to_id, amount) values (p_bot_id, p_from, p_to, p_amount);

  return jsonb_build_object('ok', true, 'sender_balance', fb - p_amount);
end $$;
