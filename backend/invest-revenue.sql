-- =====================================================================
-- Niko Invest: revenue-based payouts | run ONCE in Supabase, AFTER invest.sql
-- Safe to run again.
--
-- Changes the payout rule: a product no longer pays its rate automatically every day
-- no matter what. Instead, the admin enters the company's REAL revenue for a period
-- (daily, monthly or yearly, as the product is set), and only that period's orders are
-- paid, split from that revenue. No revenue entered for a period = no payout for it.
-- If the revenue entered is less than what all orders are due, every order is paid the
-- same smaller share (scaled down), never more than what was actually earned.
-- =====================================================================
begin;

alter table inv_products add column if not exists payout_period text not null default 'daily'
  check (payout_period in ('daily','monthly','yearly'));
-- duration_days now means "number of payouts" for monthly/yearly products (e.g. 12 monthly payouts), and stays days for daily ones.

alter table inv_orders add column if not exists payout_period text not null default 'daily'
  check (payout_period in ('daily','monthly','yearly'));
alter table inv_orders add column if not exists next_payout_key text;   -- the period this order is next due in (see inv_period_key below)

create table if not exists inv_revenue_periods (
  bot_id        bigint not null,
  payout_period text not null check (payout_period in ('daily','monthly','yearly')),
  period_key    text not null,                 -- daily: YYYY-MM-DD, monthly: YYYY-MM, yearly: YYYY
  amount        numeric(14,2) not null check (amount >= 0),
  note          text,
  entered_at    timestamptz not null default now(),
  distributed   boolean not null default false,
  primary key (bot_id, payout_period, period_key)
);
alter table inv_revenue_periods enable row level security;

-- The current period key for a given payout_period, e.g. '2027-03-14', '2027-03', '2027'
create or replace function inv_period_key(p_period text, p_at timestamptz default now()) returns text
language sql immutable as $$
  select case p_period
    when 'daily'   then to_char(p_at at time zone 'utc', 'YYYY-MM-DD')
    when 'monthly' then to_char(p_at at time zone 'utc', 'YYYY-MM')
    else                to_char(p_at at time zone 'utc', 'YYYY')
  end
$$;

create or replace function inv_buy(p_bot bigint, p_tg bigint, p_product uuid) returns inv_orders
language plpgsql as $$
declare p inv_products; o inv_orders;
begin
  select * into p from inv_products where id = p_product and bot_id = p_bot and active;
  if not found then raise exception 'NO_PRODUCT'; end if;
  update inv_users set balance = balance - p.price
   where bot_id = p_bot and telegram_id = p_tg and not banned and balance >= p.price;
  if not found then raise exception 'INSUFFICIENT'; end if;
  insert into inv_orders (bot_id, telegram_id, product_id, product_name, price, daily_return_pct, duration_days, payout_period, next_payout_key)
    values (p_bot, p_tg, p.id, p.name, p.price, p.daily_return_pct, p.duration_days, p.payout_period, inv_period_key(p.payout_period))
    returning * into o;
  insert into inv_transactions (bot_id, telegram_id, type, amount, description)
    values (p_bot, p_tg, 'purchase', -p.price, 'Purchased ' || p.name);
  return o;
end $$;

create or replace function inv_give(p_bot bigint, p_tg bigint, p_product uuid) returns inv_orders
language plpgsql as $$
declare p inv_products; o inv_orders;
begin
  select * into p from inv_products where id = p_product and bot_id = p_bot;
  if not found then raise exception 'NO_PRODUCT'; end if;
  perform 1 from inv_users where bot_id = p_bot and telegram_id = p_tg;
  if not found then raise exception 'NO_USER'; end if;
  insert into inv_orders (bot_id, telegram_id, product_id, product_name, price, daily_return_pct, duration_days, payout_period, next_payout_key, is_gift)
    values (p_bot, p_tg, p.id, p.name, p.price, p.daily_return_pct, p.duration_days, p.payout_period, inv_period_key(p.payout_period), true)
    returning * into o;
  insert into inv_notifications (bot_id, telegram_id, title, message)
    values (p_bot, p_tg, 'You received a product', 'The admin gave you the product "' || p.name || '". It earns when the company''s next revenue is entered.');
  return o;
end $$;

-- Computes the key an order moves to after this payout (daily -> next day, monthly -> next month, yearly -> next year)
create or replace function inv_next_period_key(p_period text, p_key text) returns text
language plpgsql immutable as $$
begin
  if p_period = 'daily' then return to_char((p_key::date + 1), 'YYYY-MM-DD');
  elsif p_period = 'monthly' then return to_char((to_date(p_key || '-01','YYYY-MM-DD') + interval '1 month'), 'YYYY-MM');
  else return (p_key::int + 1)::text;
  end if;
end $$;

-- Admin enters the company's real revenue for one bot/period/period_key, then pays that
-- period's due orders from it. The same period_key can only be entered once.
create or replace function inv_enter_revenue(p_bot bigint, p_period text, p_period_key text, p_amount numeric, p_note text default null)
returns jsonb language plpgsql as $$
declare o inv_orders; due numeric; total_due numeric := 0; scale numeric; paid numeric; n int := 0; total_paid numeric := 0; already boolean; v_done boolean; v_next text;
begin
  select distributed into already from inv_revenue_periods where bot_id = p_bot and payout_period = p_period and period_key = p_period_key;
  if already then raise exception 'ALREADY_DISTRIBUTED'; end if;

  insert into inv_revenue_periods (bot_id, payout_period, period_key, amount, note)
    values (p_bot, p_period, p_period_key, p_amount, p_note)
    on conflict (bot_id, payout_period, period_key) do update set amount = excluded.amount, note = excluded.note;

  for o in
    select * from inv_orders
     where bot_id = p_bot and payout_period = p_period and status = 'active' and next_payout_key = p_period_key
     for update
  loop
    total_due := total_due + round((o.price * o.daily_return_pct / 100)::numeric, 2);
  end loop;

  scale := case when total_due > 0 then least(1, p_amount / total_due) else 0 end;

  for o in
    select * from inv_orders
     where bot_id = p_bot and payout_period = p_period and status = 'active' and next_payout_key = p_period_key
     for update
  loop
    due := round((o.price * o.daily_return_pct / 100)::numeric, 2);
    paid := round((due * scale)::numeric, 2);
    if paid > 0 then
      update inv_users set balance = balance + paid where bot_id = o.bot_id and telegram_id = o.telegram_id;
      insert into inv_transactions (bot_id, telegram_id, type, amount, description)
        values (o.bot_id, o.telegram_id, 'daily_return', paid, o.product_name || ' (' || p_period_key || ', ' || round(scale * 100) || '% of plan)');
      total_paid := total_paid + paid;
    end if;
    -- computed in plain PL/pgSQL (not a SQL CASE) so an out-of-range cast in an untaken branch can never fire
    v_done := (o.days_earned + 1 >= o.duration_days);
    v_next := case when v_done then o.next_payout_key else inv_next_period_key(o.payout_period, p_period_key) end;
    update inv_orders
       set total_earned = total_earned + paid, days_earned = days_earned + 1,
           status = case when v_done then 'completed' else 'active' end,
           next_payout_key = v_next
     where id = o.id;
    n := n + 1;
  end loop;

  update inv_revenue_periods set distributed = true where bot_id = p_bot and payout_period = p_period and period_key = p_period_key;
  return jsonb_build_object('orders_due', n, 'total_due', total_due, 'revenue', p_amount, 'scale', scale, 'total_paid', total_paid);
end $$;

revoke execute on function inv_enter_revenue(bigint, text, text, numeric, text), inv_next_period_key(text, text), inv_period_key(text, timestamptz) from public, anon, authenticated;
grant execute on function inv_enter_revenue(bigint, text, text, numeric, text), inv_next_period_key(text, text), inv_period_key(text, timestamptz) to service_role;

commit;
