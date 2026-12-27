-- The public edition sets product defaults only on a new or uncustomized installation.
set local search_path = public;
update settings set value = 'Donson Monitor'
where key = 'site_title' and value in ('', 'CF Monitor', 'CF VPS Monitor');
update settings set value = '服务器与网站状态'
where key = 'site_description' and value in ('', '服务器监控探针');
insert into settings (key, value) values
  ('site_title', 'Donson Monitor'), ('site_subtitle', ''), ('site_description', '服务器与网站状态')
on conflict (key) do nothing;
