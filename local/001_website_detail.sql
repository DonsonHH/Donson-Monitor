-- Local repair of 4_rpc_api.sql. PostgreSQL rejects a same-level column in LIMIT (42P10).
create or replace function public.cfm_public_website_monitor(input_id integer, input_check_limit integer default 120, input_include_hidden boolean default false)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
begin
  return (
  with
    args as (
      select least(greatest(coalesce(input_check_limit, 120), 1), 500) as safe_limit
    ),
    monitor_row as (
      select
        id, name,
        -- 对游客隐藏地址：非管理员出口返回 null
        case when input_include_hidden or hide_url = false then url else null end as url,
        method, hide_url,
        interval_sec, status, last_checked_at,
        last_status_code, last_raw_status_code, last_latency_ms, last_effective_reason
      from website_monitors
      where id = input_id
        and (input_include_hidden or hidden = false)
      limit 1
    ),
    check_rows as (
      select wc.checked_at, wc.ok, wc.effective_status, wc.effective_reason,
        wc.status_code, wc.raw_status_code, wc.latency_ms, wc.source_type, wc.source_client
      from website_checks wc
      join website_monitors wm on wm.id = wc.monitor_id
      where wc.monitor_id = input_id
        and (
          wc.source_type = 'worker'
          or wc.effective_status = 'up'
          or wm.agent_probe_status_enabled = false
        )
      order by wc.checked_at desc, wc.id desc
      limit (select safe_limit from args)
    )
  select to_jsonb(m) || jsonb_build_object(
    'checks',
    coalesce((select jsonb_agg(to_jsonb(c) order by c.checked_at desc) from check_rows c), '[]'::jsonb)
  )
  from monitor_row m
  );
end;
$$;
