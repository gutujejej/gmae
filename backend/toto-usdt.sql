-- Toto Trade: Buy USDT (run once; already applied on your Supabase project). Safe to run again.
alter table public.tt_services drop constraint if exists tt_services_kind_check;
alter table public.tt_services add constraint tt_services_kind_check check (kind in ('standard', 'request', 'usdt'));

update public.tt_services set
  kind = 'usdt',
  title = 'Buy USDT',
  description = 'Choose how many USDT you want and pay in Birr with Telebirr or CBE. Add your Binance UID and we send the USDT to your Binance account after your payment is confirmed.',
  icon = 'coins',
  packages = '[]',
  allow_quantity = false,
  form_fields = '[{"key":"binance_uid","label":"Your Binance UID","required":true,"type":"text"}]'
where slug = 'usdt-requests';

insert into public.tt_settings (key, value) values ('usdt_rate', '0'), ('usdt_min', '5'), ('usdt_max', '1000')
on conflict (key) do nothing;
