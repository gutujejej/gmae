-- =====================================================================
-- Niko Invest: phone number field | run ONCE in Supabase, AFTER invest.sql
-- Safe to run again.
-- Lets a player save a real phone number (set once in their Profile), and lets the
-- admin find that player and give them a product by searching for it.
-- =====================================================================
alter table inv_users add column if not exists phone_number text;

-- One phone number per platform (a number can't belong to two players of the same bot)
create unique index if not exists inv_users_phone_idx on inv_users (bot_id, phone_number) where phone_number is not null;
