-- The self-hosted runtime has no BYPASSRLS. Access belongs only to its restricted database role.
drop policy if exists monitor_deliveries on cfm_internal.notification_delivery_state;
create policy monitor_deliveries on cfm_internal.notification_delivery_state
  for all to cf_monitor_worker using (true) with check (true);

-- v2.0.3 reserves imported IDs with setval. Match the three grants on a clean install.
grant update on sequence public.website_monitors_id_seq, public.ping_tasks_id_seq,
  public.load_notifications_id_seq to service_role;

-- Pre-revision Go agents only echo a positive signed 32-bit integer. Keep each
-- issued number, including retired routes, to reject late results after restore.
-- This registry stores neither URLs nor agent identities. Its size follows edits, not reports.
create table if not exists monitor_local.probe_routes (
  wire_id integer primary key check (wire_id >= 1000000000),
  monitor_id bigint not null,
  revision uuid not null unique
);
revoke all on monitor_local.probe_routes from public,anon,authenticated,service_role;
grant select on monitor_local.probe_routes to cf_monitor_worker;
create or replace function monitor_local.issue_probe_route(site bigint, generation uuid) returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare
  candidate integer;
begin
  for attempt in 1..32 loop
    candidate := 1000000000 + floor(random() * 1147483648)::integer;
    insert into monitor_local.probe_routes(wire_id, monitor_id, revision)
    values (candidate, site, generation) on conflict do nothing;
    if found or exists(select 1 from monitor_local.probe_routes where revision=generation and monitor_id=site) then
      return;
    end if;
  end loop;
  raise exception 'Cannot allocate a unique website task ID';
end;
$$;
revoke all on function monitor_local.issue_probe_route(bigint,uuid) from public,anon,authenticated,service_role,cf_monitor_worker;
create or replace function monitor_local.refresh_probe_route() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
  if tg_op='INSERT' or old.config_revision is distinct from new.config_revision then
    perform monitor_local.issue_probe_route(new.id,new.config_revision);
  end if;
  return new;
end;
$$;
revoke all on function monitor_local.refresh_probe_route() from public,anon,authenticated,service_role;
drop trigger if exists monitor_probe_route on public.website_monitors;
create trigger monitor_probe_route after insert or update on public.website_monitors
for each row execute function monitor_local.refresh_probe_route();
select monitor_local.issue_probe_route(m.id,m.config_revision) from public.website_monitors m
where not exists(select 1 from monitor_local.probe_routes r where r.monitor_id=m.id and r.revision=m.config_revision);

-- Old samples predate revision tracking. Show them in a separate administrator-only timeline.
-- Order by insertion ID so an older late result cannot move between pages during browsing.
create index if not exists monitor_site_archive_idx on public.website_checks(monitor_id,id desc);
create or replace function public.cfm_local_site_history(input_monitor_id integer, input_before bigint default null)
returns jsonb language sql stable set search_path=pg_catalog as $$
  with page as (
    select w.id,w.checked_at,w.ok,w.status_code,w.latency_ms,w.source_type,
           w.config_revision is null as unversioned
    from public.website_checks w join public.website_monitors m on m.id=w.monitor_id
    where w.monitor_id=input_monitor_id and w.config_revision is distinct from m.config_revision
      and (input_before is null or w.id<input_before)
    order by w.id desc limit 61
  ), shown as (select * from page order by id desc limit 60)
  select jsonb_build_object('checks',coalesce(jsonb_agg(to_jsonb(shown)-'id' order by id desc),'[]'::jsonb),
    'next',case when (select count(*) from page)>60 then min(id)::text end) from shown
$$;
revoke all on function public.cfm_local_site_history(integer,bigint) from public,anon,authenticated,service_role;
grant execute on function public.cfm_local_site_history(integer,bigint) to cf_monitor_worker;

-- The upstream administrator endpoint returns every generation. Keep the current
-- heartbeat consistent with the public chart and expose older rows separately.
create or replace function public.cfm_website_checks(input_monitor_id integer, input_limit integer default 60)
returns jsonb language sql stable set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(to_jsonb(row_data) order by checked_at desc,id desc),'[]'::jsonb)
  from (
    select w.* from public.website_checks w join public.website_monitors m on w.monitor_id=m.id
    where m.id=input_monitor_id and w.config_revision=m.config_revision
    order by w.checked_at desc,w.id desc limit least(greatest(coalesce(input_limit,60),1),500)
  ) row_data
$$;
