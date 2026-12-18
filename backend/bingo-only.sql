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
