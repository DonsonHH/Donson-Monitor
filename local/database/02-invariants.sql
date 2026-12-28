-- Keep task identities distinct after reconfiguration and retire outstanding alert deliveries.
-- Based on the revision and delivery transactions of cf-vps-monitor v2.0.3 (MIT).
CREATE OR REPLACE FUNCTION cfm_internal.notification_delivery_entity_exists(input_key text, input_lock boolean DEFAULT false)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  entity_id text;
  client_id text;
  key_parts text[];
begin
  if input_key ~ '^website:[0-9]+$' then
    entity_id := substring(input_key from 9);
    if input_lock then
      perform 1 from website_monitors where id::text = entity_id and enabled for share;
    else
      perform 1 from website_monitors where id::text = entity_id and enabled;
    end if;
    return found;
  elsif input_key like 'offline:%' or input_key like 'expiry:%' then
    client_id := substring(input_key from position(':' in input_key) + 1);
    if client_id = '' then return null; end if;
    if input_lock then
      perform 1 from clients where uuid = client_id for share;
    else
      perform 1 from clients where uuid = client_id;
    end if;
    if not found then return false; end if;
    if input_key like 'offline:%' then
      if input_lock then
        perform 1 from offline_notifications where client = client_id and enable <> 0 for share;
      else
        perform 1 from offline_notifications where client = client_id and enable <> 0;
      end if;
    else
      if input_lock then
        perform 1 from expiry_notifications where client = client_id and enable <> 0 for share;
      else
        perform 1 from expiry_notifications where client = client_id and enable <> 0;
      end if;
    end if;
    return found;
  elsif input_key ~ '^load:[0-9]+:.+$' then
    key_parts := regexp_match(input_key, '^load:([0-9]+):(.+)$');
    entity_id := key_parts[1];
    client_id := key_parts[2];
    if input_lock then
      perform 1 from clients where uuid = client_id for share;
    else
      perform 1 from clients where uuid = client_id;
    end if;
    if not found then return false; end if;
    if input_lock then
      perform 1 from load_notifications
      where id::text = entity_id and (clients = '[]'::jsonb or clients ? client_id) for share;
    else
      perform 1 from load_notifications
      where id::text = entity_id and (clients = '[]'::jsonb or clients ? client_id);
    end if;
    return found;
  end if;
  return null;
end;
$function$;

CREATE OR REPLACE FUNCTION cfm_internal.retire_notification_deliveries(input_keys text[])
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  delivery_key text;
begin
  for delivery_key in select distinct key from unnest(input_keys) item(key) order by key
  loop
    -- Claims lock their owner before the ledger. Delete/replace already holds
    -- that same owner, so a concurrently created claim cannot escape retirement.
    update cfm_internal.notification_delivery_state
    set retired_at = coalesce(retired_at, now())
    where key = delivery_key;
    delete from cfm_internal.notification_delivery_state
    where key = delivery_key and not (
      status = 'pending' and claim_token is not null and next_attempt_at > now()
    );
  end loop;
end;
$function$;

CREATE OR REPLACE FUNCTION cfm_internal.retire_client_notification_deliveries(input_client text)
 RETURNS void
 LANGUAGE sql
 SET search_path TO 'public'
AS $function$
  select cfm_internal.retire_notification_deliveries(coalesce(array_agg(key order by key), array[]::text[]))
  from cfm_internal.notification_delivery_state
  where key in ('offline:' || input_client, 'expiry:' || input_client)
    or (key ~ '^load:[0-9]+:.+$' and substring(key from '^load:[0-9]+:(.+)$') = input_client);
$function$;

CREATE OR REPLACE FUNCTION public.cfm_claim_notification_delivery(input_key text, input_event_id text, input_now timestamp with time zone, input_repeat_ms bigint DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  current_state cfm_internal.notification_delivery_state%rowtype;
  token text;
begin
  if input_now is null then raise exception 'notification delivery time is required'; end if;
  if cfm_internal.notification_delivery_entity_exists(input_key, true) is false then
    return jsonb_build_object('claimed', false, 'delivered', false, 'token', null);
  end if;
  insert into cfm_internal.notification_delivery_state
    (key, event_id, status, attempts, next_attempt_at, updated_at)
  values (input_key, input_event_id, 'pending', 0, input_now, input_now)
  on conflict (key) do nothing;

  select * into current_state from cfm_internal.notification_delivery_state
  where key = input_key for update;
  if current_state.status = 'pending' and current_state.claim_token is not null
    and current_state.next_attempt_at > input_now then
    return jsonb_build_object('claimed', false, 'delivered', false, 'token', null);
  end if;
  if current_state.retired_at is null and current_state.event_id = input_event_id then
    if current_state.status = 'sent' and coalesce(input_repeat_ms, 0) <= 0 then
      -- Pre-upgrade sent rows did not retain a completion credential. Create one
      -- lazily without re-sending or changing their original delivery time.
      token := coalesce(current_state.claim_token, gen_random_uuid()::text);
      update cfm_internal.notification_delivery_state set claim_token = token where key = input_key;
      return jsonb_build_object('claimed', false, 'delivered', true, 'token', token);
    end if;
    if current_state.next_attempt_at > input_now then
      return jsonb_build_object('claimed', false, 'delivered', false, 'token', null);
    end if;
  end if;

  token := gen_random_uuid()::text;
  update cfm_internal.notification_delivery_state
  set event_id = input_event_id, status = 'pending', claim_token = token,
      retired_at = null, delivered_at = null,
      attempts = case when current_state.retired_at is not null or current_state.event_id <> input_event_id or current_state.status = 'sent'
        then 1 else least(current_state.attempts + 1, 100000) end,
      next_attempt_at = input_now + interval '90 seconds', updated_at = input_now
  where key = input_key;
  return jsonb_build_object('claimed', true, 'delivered', false, 'token', token);
end;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_complete_notification_delivery(input_key text, input_event_id text, input_token text, input_success boolean, input_now timestamp with time zone, input_repeat_ms bigint DEFAULT 0)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  changed integer;
begin
  perform 1 from cfm_internal.notification_delivery_state
  where key = input_key and event_id = input_event_id and claim_token = input_token and status = 'pending'
  for update;
  if not found then return false; end if;
  delete from cfm_internal.notification_delivery_state
  where key = input_key and event_id = input_event_id and claim_token = input_token
    and status = 'pending' and retired_at is not null;
  if found then return false; end if;
  update cfm_internal.notification_delivery_state
  set status = case when input_success then 'sent' else 'failed' end,
      delivered_at = case when input_success then input_now else delivered_at end,
      next_attempt_at = input_now + make_interval(secs => case when input_success
        then least(greatest(coalesce(input_repeat_ms, 0), 0), 604800000) / 1000.0
        else least(1800, 120 * power(2, least(greatest(attempts - 1, 0), 4))) end),
      claim_token = case when input_success then input_token else null end, updated_at = input_now
  where key = input_key and event_id = input_event_id
    and claim_token = input_token and status = 'pending' and retired_at is null;
  get diagnostics changed = row_count;
  return changed = 1;
end;
$function$;

CREATE OR REPLACE FUNCTION cfm_internal.rotate_website_config_revision()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
begin
  if new.config_revision is distinct from old.config_revision
    or row(new.url, new.method, new.expected_status_min, new.expected_status_max,
      new.interval_sec, new.timeout_sec, new.grace_period_sec, new.enabled,
      new.agent_probe_mode, new.agent_probe_clients, new.agent_probe_limit, new.agent_probe_status_enabled)
    is distinct from row(old.url, old.method, old.expected_status_min, old.expected_status_max,
      old.interval_sec, old.timeout_sec, old.grace_period_sec, old.enabled,
      old.agent_probe_mode, old.agent_probe_clients, old.agent_probe_limit, old.agent_probe_status_enabled)
  then
    new.config_revision := gen_random_uuid();
    new.status := case when new.enabled then 'pending' else 'paused' end;
    new.last_checked_at := null;
    new.last_success_at := null;
    new.last_failure_at := null;
    new.last_status_code := null;
    new.last_raw_status_code := null;
    new.last_latency_ms := null;
    new.last_effective_reason := null;
    new.last_error := null;
    new.down_since := null;
    new.last_notified_at := null;
  end if;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION cfm_internal.retire_entity_notification_deliveries()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  delivery_keys text[];
begin
  if tg_table_name = 'website_monitors' then
    if tg_op = 'DELETE' or new.config_revision is distinct from old.config_revision then
      perform cfm_internal.retire_notification_deliveries(array['website:' || old.id::text]);
    end if;
  elsif tg_table_name = 'clients' then
    if tg_op = 'DELETE' then
      perform cfm_internal.retire_client_notification_deliveries(old.uuid);
    elsif new.expired_at is distinct from old.expired_at then
      perform cfm_internal.retire_notification_deliveries(array['expiry:' || old.uuid]);
    end if;
  elsif tg_table_name = 'offline_notifications' then
    if tg_op = 'DELETE' or row(new.enable, new.grace_period) is distinct from row(old.enable, old.grace_period) then
      perform cfm_internal.retire_notification_deliveries(array['offline:' || old.client]);
    end if;
  elsif tg_table_name = 'expiry_notifications' then
    if tg_op = 'DELETE' or row(new.enable, new.advance_days) is distinct from row(old.enable, old.advance_days) then
      perform cfm_internal.retire_notification_deliveries(array['expiry:' || old.client]);
    end if;
  elsif tg_table_name = 'load_notifications' then
    if tg_op = 'DELETE' or row(new.clients, new.metric, new.threshold, new.ratio, new.interval_min)
      is distinct from row(old.clients, old.metric, old.threshold, old.ratio, old.interval_min) then
      select coalesce(array_agg(key order by key), array[]::text[]) into delivery_keys
      from cfm_internal.notification_delivery_state where key like 'load:' || old.id::text || ':%';
      perform cfm_internal.retire_notification_deliveries(delivery_keys);
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION monitor_local.issue_probe_route(site bigint, generation uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION monitor_local.refresh_probe_route()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
begin
  if tg_op='INSERT' or old.config_revision is distinct from new.config_revision then
    perform monitor_local.issue_probe_route(new.id,new.config_revision);
  end if;
  return new;
end;
$function$;

CREATE TRIGGER cfm_client_delivery_retirement AFTER DELETE OR UPDATE OF expired_at ON public.clients FOR EACH ROW EXECUTE FUNCTION cfm_internal.retire_entity_notification_deliveries();
CREATE TRIGGER cfm_website_config_revision BEFORE UPDATE ON public.website_monitors FOR EACH ROW EXECUTE FUNCTION cfm_internal.rotate_website_config_revision();
CREATE TRIGGER cfm_website_delivery_retirement AFTER DELETE OR UPDATE ON public.website_monitors FOR EACH ROW EXECUTE FUNCTION cfm_internal.retire_entity_notification_deliveries();
CREATE TRIGGER monitor_probe_route AFTER INSERT OR UPDATE ON public.website_monitors FOR EACH ROW EXECUTE FUNCTION monitor_local.refresh_probe_route();
CREATE TRIGGER cfm_offline_delivery_retirement AFTER DELETE OR UPDATE ON public.offline_notifications FOR EACH ROW EXECUTE FUNCTION cfm_internal.retire_entity_notification_deliveries();
CREATE TRIGGER cfm_expiry_delivery_retirement AFTER DELETE OR UPDATE ON public.expiry_notifications FOR EACH ROW EXECUTE FUNCTION cfm_internal.retire_entity_notification_deliveries();
CREATE TRIGGER cfm_load_delivery_retirement AFTER DELETE OR UPDATE ON public.load_notifications FOR EACH ROW EXECUTE FUNCTION cfm_internal.retire_entity_notification_deliveries();
