-- П.48 аудита 30.10 + разбор 01.12.2026: push тренеру «начал/завершил тренировку» не работал.
-- Причина: start_client_session писал active_session без поля status, а триггер on_session_change
-- и edge-функция send-push читают active_session -> 'status'. Добавляем 'status':'active'.
-- Заодно retention app_events (п.51): удалять события старше 90 дней ежедневно.

-- 1) start_client_session: active_session теперь со status='active' (контракт push и индикатора «идёт тренировка»)
create or replace function public.start_client_session(
  p_client_id uuid, p_plan_id uuid, p_day_id uuid, p_day_name text
) returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  update public.clients set active_session = jsonb_build_object(
    'planId', p_plan_id, 'dayId', p_day_id, 'dayName', p_day_name,
    'startedAt', extract(epoch from now()) * 1000, 'status', 'active'
  ) where id = p_client_id and auth_user_id = auth.uid();
  if not found then raise exception 'not authorized'; end if;
end; $$;

revoke execute on function public.start_client_session(uuid, uuid, uuid, text) from public, anon;
grant  execute on function public.start_client_session(uuid, uuid, uuid, text) to authenticated;
grant  execute on function public.start_client_session(uuid, uuid, uuid, text) to service_role;

-- 2) retention app_events: старше 90 дней удаляем раз в сутки (как purge-trash)
select cron.schedule('purge-app-events', '17 0 * * *',
  $$ delete from public.app_events where created_at < now() - interval '90 days' $$);
