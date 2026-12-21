-- =====================================================================
-- Invest website bots (Niko Invest) | run ONCE in the GAME database (Supabase SQL Editor)
-- Safe to run again. Do NOT run the Niko Invest migration here: it has its own database.
-- =====================================================================
alter table public.bots add column if not exists invest_url text;
