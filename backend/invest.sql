-- =====================================================================
-- Niko Invest inside the game system  |  run ONCE in Supabase: SQL Editor -> New query -> paste -> Run
-- Safe to run again. Every table starts with inv_ and has a bot_id, so each Niko Invest bot
-- is its own platform (own products, users, deposits) and nothing touches your game tables.
-- =====================================================================
begin;

-- Players of an investment platform (created the first time they open the app)
create table if not exists inv_users (
  bot_id            bigint not null,
  telegram_id       bigint not null,
  name              text,
  username          text,
  balance           numeric(14,2) not null default 0,   -- money that can be withdrawn
  total_deposited   numeric(14,2) not null default 0,
  total_withdrawn   numeric(14,2) not null default 0,
  has_recharged     boolean not null default false,
  referral_code     text not null,
  referred_by       bigint,
  referral_paid     boolean not null default false,
  referral_earnings numeric(14,2) not null default 0,
  banned            boolean not null default false,
  created_at        timestamptz not null default now(),
  primary key (bot_id, telegram_id)
);
create unique index if not exists inv_users_code_idx on inv_users (bot_id, referral_code);
create index if not exists inv_users_ref_idx on inv_users (bot_id, referred_by);

create table if not exists inv_products (
  id               uuid primary key default gen_random_uuid(),
  bot_id           bigint not null,
  name             text not null,
  price            numeric(14,2) not null check (price > 0),
  daily_return_pct numeric(8,3) not null check (daily_return_pct > 0),
  duration_days    int not null check (duration_days > 0),
  image_url        text,
  description      text,
  active           boolean not null default true,
  created_at       timestamptz not null default now()
);
create index if not exists inv_products_bot_idx on inv_products (bot_id, active);

create table if not exists inv_orders (
  id                uuid primary key default gen_random_uuid(),
  bot_id            bigint not null,
  telegram_id       bigint not null,
  product_id        uuid,
  product_name      text not null,
  price             numeric(14,2) not null,
  daily_return_pct  numeric(8,3) not null,
  duration_days     int not null,
  status            text not null default 'active',     -- active | completed
  days_earned       int not null default 0,
  total_earned      numeric(14,2) not null default 0,
  last_earning_date date,
  earning_paused    boolean not null default false,
  is_gift           boolean not null default false,
  created_at        timestamptz not null default now()
);
create index if not exists inv_orders_user_idx on inv_orders (bot_id, telegram_id, created_at desc);
create index if not exists inv_orders_active_idx on inv_orders (status) where status = 'active';

create table if not exists inv_transactions (
  id          uuid primary key default gen_random_uuid(),
  bot_id      bigint not null,
  telegram_id bigint not null,
  type        text not null,
  amount      numeric(14,2) not null,
  description text,
  created_at  timestamptz not null default now()
);
create index if not exists inv_tx_user_idx on inv_transactions (bot_id, telegram_id, created_at desc);

create table if not exists inv_recharge (
  id               uuid primary key default gen_random_uuid(),
  bot_id           bigint not null,
  telegram_id      bigint not null,
  amount           numeric(14,2) not null,
  message          text,
  depositor_number text,
  bank_type        text,
  status           text not null default 'pending',     -- pending | approved | rejected
  created_at       timestamptz not null default now(),
  processed_at     timestamptz
);
create index if not exists inv_recharge_bot_idx on inv_recharge (bot_id, status, created_at desc);

-- Each payment message can only be used once
create table if not exists inv_used_messages (
  bot_id       bigint not null,
  message_hash text not null,
  used_by      bigint,
  primary key (bot_id, message_hash)
);

create table if not exists inv_withdraw (
  id           uuid primary key default gen_random_uuid(),
  bot_id       bigint not null,
  telegram_id  bigint not null,
  phone        text not null,
  account_name text,
  bank_type    text,
  amount       numeric(14,2) not null,   -- what the user receives
  fee          numeric(14,2) not null,
  gross_amount numeric(14,2) not null,   -- amount + fee, taken from the balance
  status       text not null default 'pending',          -- pending | approved | rejected
  created_at   timestamptz not null default now(),
  processed_at timestamptz
);
create index if not exists inv_withdraw_bot_idx on inv_withdraw (bot_id, status, created_at desc);

create table if not exists inv_giveaway_codes (
  bot_id    bigint not null,
  code      text not null,
  amount    numeric(14,2) not null check (amount > 0),
  uses_left int not null default 1,
  primary key (bot_id, code)
);
create table if not exists inv_giveaway_claims (
  bot_id      bigint not null,
  code        text not null,
  telegram_id bigint not null,
  created_at  timestamptz not null default now(),
  primary key (bot_id, code, telegram_id)
);

create table if not exists inv_notifications (
  id          uuid primary key default gen_random_uuid(),
  bot_id      bigint not null,
  telegram_id bigint not null,
  title       text,
  message     text,
  is_read     boolean not null default false,
  created_at  timestamptz not null default now()
);
create index if not exists inv_notif_user_idx on inv_notifications (bot_id, telegram_id, created_at desc);

-- Platform settings per bot: brand_name, deposit accounts, support username
create table if not exists inv_settings (
  bot_id bigint not null,
  key    text not null,
  value  text not null default '',
  primary key (bot_id, key)
);

alter table inv_users enable row level security;
alter table inv_products enable row level security;
alter table inv_orders enable row level security;
alter table inv_transactions enable row level security;
alter table inv_recharge enable row level security;
alter table inv_used_messages enable row level security;
alter table inv_withdraw enable row level security;
alter table inv_giveaway_codes enable row level security;
alter table inv_giveaway_claims enable row level security;
alter table inv_notifications enable row level security;
alter table inv_settings enable row level security;

-- ---------------------------------------------------------------------
-- Buy a product: takes the price from the balance and starts an order
-- ---------------------------------------------------------------------
create or replace function inv_buy(p_bot bigint, p_tg bigint, p_product uuid) returns inv_orders
language plpgsql as $$
declare p inv_products; o inv_orders;
begin
  select * into p from inv_products where id = p_product and bot_id = p_bot and active;
  if not found then raise exception 'NO_PRODUCT'; end if;
  update inv_users set balance = balance - p.price
   where bot_id = p_bot and telegram_id = p_tg and not banned and balance >= p.price;
  if not found then raise exception 'INSUFFICIENT'; end if;
  insert into inv_orders (bot_id, telegram_id, product_id, product_name, price, daily_return_pct, duration_days)
    values (p_bot, p_tg, p.id, p.name, p.price, p.daily_return_pct, p.duration_days) returning * into o;
  insert into inv_transactions (bot_id, telegram_id, type, amount, description)
    values (p_bot, p_tg, 'purchase', -p.price, 'Purchased ' || p.name);
  return o;
end $$;

-- ---------------------------------------------------------------------
-- Admin gives a product to a user (no money taken, earns from tomorrow)
-- ---------------------------------------------------------------------
create or replace function inv_give(p_bot bigint, p_tg bigint, p_product uuid) returns inv_orders
language plpgsql as $$
declare p inv_products; o inv_orders;
begin
  select * into p from inv_products where id = p_product and bot_id = p_bot;
  if not found then raise exception 'NO_PRODUCT'; end if;
  perform 1 from inv_users where bot_id = p_bot and telegram_id = p_tg;
  if not found then raise exception 'NO_USER'; end if;
  insert into inv_orders (bot_id, telegram_id, product_id, product_name, price, daily_return_pct, duration_days, is_gift)
    values (p_bot, p_tg, p.id, p.name, p.price, p.daily_return_pct, p.duration_days, true) returning * into o;
  insert into inv_notifications (bot_id, telegram_id, title, message)
    values (p_bot, p_tg, 'You received a product', 'The admin gave you the product "' || p.name || '". It starts earning tomorrow.');
  return o;
end $$;

-- ---------------------------------------------------------------------
-- Approve a deposit: credits the user and pays the referrer 20% of the first deposit
-- ---------------------------------------------------------------------
create or replace function inv_recharge_approve(p_id uuid) returns jsonb
language plpgsql as $$
declare r inv_recharge; u inv_users; bonus numeric := 0; ref bigint;
begin
  select * into r from inv_recharge where id = p_id and status = 'pending' for update;
  if not found then raise exception 'NOT_PENDING'; end if;
  update inv_recharge set status = 'approved', processed_at = now() where id = r.id;
  update inv_users set balance = balance + r.amount, total_deposited = total_deposited + r.amount, has_recharged = true
   where bot_id = r.bot_id and telegram_id = r.telegram_id returning * into u;
  if not found then raise exception 'NO_USER'; end if;
  insert into inv_transactions (bot_id, telegram_id, type, amount, description)
    values (r.bot_id, r.telegram_id, 'recharge', r.amount, 'Deposit approved');
  insert into inv_notifications (bot_id, telegram_id, title, message)
    values (r.bot_id, r.telegram_id, 'Deposit approved', 'Your deposit of ' || r.amount || ' ETB was added to your balance.');
  if u.referred_by is not null and not u.referral_paid then
    update inv_users set referral_paid = true where bot_id = r.bot_id and telegram_id = r.telegram_id;
    bonus := round((r.amount * 0.20)::numeric, 2);
    update inv_users set balance = balance + bonus, referral_earnings = referral_earnings + bonus
     where bot_id = r.bot_id and telegram_id = u.referred_by returning telegram_id into ref;
    if ref is not null then
      insert into inv_transactions (bot_id, telegram_id, type, amount, description)
        values (r.bot_id, ref, 'referral', bonus, 'Referral bonus: 20% of first deposit');
      insert into inv_notifications (bot_id, telegram_id, title, message)
        values (r.bot_id, ref, 'Referral bonus', 'You earned ' || bonus || ' ETB from a friend''s first deposit.');
    end if;
  end if;
  return jsonb_build_object('telegram_id', r.telegram_id, 'amount', r.amount, 'referrer', ref, 'bonus', bonus);
end $$;

create or replace function inv_recharge_reject(p_id uuid) returns jsonb
language plpgsql as $$
declare r inv_recharge;
begin
  update inv_recharge set status = 'rejected', processed_at = now() where id = p_id and status = 'pending' returning * into r;
  if not found then raise exception 'NOT_PENDING'; end if;
  insert into inv_notifications (bot_id, telegram_id, title, message)
    values (r.bot_id, r.telegram_id, 'Deposit rejected', 'Your deposit of ' || r.amount || ' ETB could not be confirmed. Please contact support.');
  return jsonb_build_object('telegram_id', r.telegram_id, 'amount', r.amount);
end $$;

-- ---------------------------------------------------------------------
-- Withdraw: takes amount + fee from the balance now; refunded if the admin rejects
-- ---------------------------------------------------------------------
create or replace function inv_withdraw_request(p_bot bigint, p_tg bigint, p_phone text, p_name text, p_bank text, p_amount numeric, p_fee numeric)
returns inv_withdraw language plpgsql as $$
declare w inv_withdraw; gross numeric := p_amount + p_fee;
begin
  update inv_users set balance = balance - gross
   where bot_id = p_bot and telegram_id = p_tg and not banned and has_recharged and balance >= gross;
  if not found then raise exception 'INSUFFICIENT'; end if;
  insert into inv_withdraw (bot_id, telegram_id, phone, account_name, bank_type, amount, fee, gross_amount)
    values (p_bot, p_tg, p_phone, p_name, p_bank, p_amount, p_fee, gross) returning * into w;
  insert into inv_transactions (bot_id, telegram_id, type, amount, description)
    values (p_bot, p_tg, 'withdraw', -gross, 'Withdrawal request: ' || gross || ' ETB (fee: ' || p_fee || ' ETB)');
  return w;
end $$;

create or replace function inv_withdraw_approve(p_id uuid) returns jsonb
language plpgsql as $$
declare w inv_withdraw;
begin
  update inv_withdraw set status = 'approved', processed_at = now() where id = p_id and status = 'pending' returning * into w;
  if not found then raise exception 'NOT_PENDING'; end if;
  update inv_users set total_withdrawn = total_withdrawn + w.amount where bot_id = w.bot_id and telegram_id = w.telegram_id;
  insert into inv_notifications (bot_id, telegram_id, title, message)
    values (w.bot_id, w.telegram_id, 'Withdrawal sent', 'Your withdrawal of ' || w.amount || ' ETB was sent to ' || w.phone || '.');
  return jsonb_build_object('telegram_id', w.telegram_id, 'amount', w.amount, 'phone', w.phone);
end $$;

create or replace function inv_withdraw_reject(p_id uuid) returns jsonb
language plpgsql as $$
declare w inv_withdraw;
begin
  update inv_withdraw set status = 'rejected', processed_at = now() where id = p_id and status = 'pending' returning * into w;
  if not found then raise exception 'NOT_PENDING'; end if;
  update inv_users set balance = balance + w.gross_amount where bot_id = w.bot_id and telegram_id = w.telegram_id;
  insert into inv_transactions (bot_id, telegram_id, type, amount, description)
    values (w.bot_id, w.telegram_id, 'refund', w.gross_amount, 'Withdrawal rejected: money returned');
  insert into inv_notifications (bot_id, telegram_id, title, message)
    values (w.bot_id, w.telegram_id, 'Withdrawal rejected', 'Your withdrawal was rejected and ' || w.gross_amount || ' ETB was returned to your balance.');
  return jsonb_build_object('telegram_id', w.telegram_id, 'amount', w.gross_amount);
end $$;

-- ---------------------------------------------------------------------
-- Giveaway code: one use per person
-- ---------------------------------------------------------------------
create or replace function inv_claim_giveaway(p_bot bigint, p_tg bigint, p_code text) returns numeric
language plpgsql as $$
declare amt numeric;
begin
  perform 1 from inv_users where bot_id = p_bot and telegram_id = p_tg and not banned;
  if not found then raise exception 'NO_USER'; end if;
  begin
    insert into inv_giveaway_claims (bot_id, code, telegram_id) values (p_bot, p_code, p_tg);
  exception when unique_violation then
    raise exception 'ALREADY';
  end;
  update inv_giveaway_codes set uses_left = uses_left - 1 where bot_id = p_bot and code = p_code and uses_left > 0 returning amount into amt;
  if not found then raise exception 'INVALID'; end if;
  update inv_users set balance = balance + amt where bot_id = p_bot and telegram_id = p_tg;
  insert into inv_transactions (bot_id, telegram_id, type, amount, description)
    values (p_bot, p_tg, 'giveaway', amt, 'Giveaway code ' || p_code);
  return amt;
end $$;

-- ---------------------------------------------------------------------
-- Daily earnings for every active order, once per day (UTC), starting the day after purchase.
-- Safe to call as often as you like: an order is paid only once per day.
-- ---------------------------------------------------------------------
create or replace function inv_distribute_daily() returns jsonb
language plpgsql as $$
declare o inv_orders; today date := (now() at time zone 'utc')::date; amt numeric; n int := 0; total numeric := 0;
begin
  for o in
    select * from inv_orders
     where status = 'active' and not earning_paused
       and (created_at at time zone 'utc')::date < today
       and (last_earning_date is null or last_earning_date < today)
     for update skip locked
  loop
    amt := round((o.price * o.daily_return_pct / 100)::numeric, 2);
    update inv_users set balance = balance + amt where bot_id = o.bot_id and telegram_id = o.telegram_id;
    update inv_orders
       set last_earning_date = today,
           total_earned = total_earned + amt,
           days_earned = days_earned + 1,
           status = case when days_earned + 1 >= duration_days then 'completed' else 'active' end
     where id = o.id;
    insert into inv_transactions (bot_id, telegram_id, type, amount, description)
      values (o.bot_id, o.telegram_id, 'daily_return', amt, 'Daily return: ' || o.product_name);
    n := n + 1; total := total + amt;
  end loop;
  return jsonb_build_object('processed', n, 'total', total);
end $$;

revoke execute on function
  inv_buy(bigint, bigint, uuid), inv_give(bigint, bigint, uuid), inv_recharge_approve(uuid), inv_recharge_reject(uuid),
  inv_withdraw_request(bigint, bigint, text, text, text, numeric, numeric), inv_withdraw_approve(uuid), inv_withdraw_reject(uuid),
  inv_claim_giveaway(bigint, bigint, text), inv_distribute_daily()
  from public, anon, authenticated;
grant execute on function
  inv_buy(bigint, bigint, uuid), inv_give(bigint, bigint, uuid), inv_recharge_approve(uuid), inv_recharge_reject(uuid),
  inv_withdraw_request(bigint, bigint, text, text, text, numeric, numeric), inv_withdraw_approve(uuid), inv_withdraw_reject(uuid),
  inv_claim_giveaway(bigint, bigint, text), inv_distribute_daily()
  to service_role;

commit;
