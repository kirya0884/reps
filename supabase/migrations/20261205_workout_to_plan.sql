-- Проведение тренировки v2 (05.12.2026, решения владельца — память reps-workout-run-v2).
--
-- 1. Дропсет: подподходы у подхода плана — drops jsonb, массив {weight, reps}.
-- 2. replace_set_rows пишет и drops (редактор плана). Старый фронт drops не шлёт — пишем [].
-- 3. apply_workout_to_day: после «Завершить» день плана получает результат тренировки —
--    порядок упражнений, замену (название, видео) и фактические подходы/веса/повторы.
--    Вызывают тренер плана и сам клиент (у клиента на таблицы плана только чтение, поэтому
--    SECURITY DEFINER с проверкой доступа). Обновляются только упражнения этого дня.
--    Повтор из очереди отправки безопасен: значения абсолютные, удалённый день — ничего не делаем.

alter table public.plan_exercise_set_rows
  add column if not exists drops jsonb not null default '[]'::jsonb;

create or replace function public.replace_set_rows(p_exercise_id uuid, p_rows jsonb)
 returns void
 language plpgsql
 set search_path to ''
as $function$
begin
  if p_exercise_id is null or p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'replace_set_rows: нужен exercise_id и массив подходов'
      using errcode = '22023';
  end if;
  insert into public.plan_exercise_set_rows (exercise_id, position, weight, reps, drops)
  select p_exercise_id,
         (r.ord - 1)::int,
         coalesce(r.val ->> 'weight', ''),
         coalesce(r.val ->> 'reps', ''),
         case when jsonb_typeof(r.val -> 'drops') = 'array' then r.val -> 'drops' else '[]'::jsonb end
  from jsonb_array_elements(p_rows) with ordinality as r(val, ord)
  on conflict (exercise_id, position)
  do update set weight = excluded.weight, reps = excluded.reps, drops = excluded.drops;
  delete from public.plan_exercise_set_rows
  where exercise_id = p_exercise_id
    and position >= jsonb_array_length(p_rows);
end;
$function$;

-- p_exercises: [{ id, position?, name?, video?, sets?, reps?, weight?, detailed?, set_rows?: [{weight, reps, drops?}] }]
create or replace function public.apply_workout_to_day(p_day_id uuid, p_exercises jsonb)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_trainer uuid;
  v_client uuid;
  x jsonb;
  v_ex uuid;
begin
  if p_day_id is null or p_exercises is null or jsonb_typeof(p_exercises) <> 'array' then
    raise exception 'apply_workout_to_day: нужен день и массив упражнений' using errcode = '22023';
  end if;
  select p.trainer_id, p.client_id into v_trainer, v_client
  from public.plan_days d join public.plans p on p.id = d.plan_id
  where d.id = p_day_id and p.deleted_at is null;
  -- День удалили, пока тренировка ждала отправки, — обновлять нечего
  if not found then return; end if;
  if not (
    v_trainer = (select auth.uid())
    or (exists (select 1 from public.clients c
                where c.id = v_client and c.auth_user_id = (select auth.uid()) and c.deleted_at is null)
        and p_day_id in (select public.client_visible_day_ids()))
  ) then
    raise exception 'apply_workout_to_day: нет доступа к дню' using errcode = '42501';
  end if;

  for x in select e.val from jsonb_array_elements(p_exercises) as e(val) loop
    v_ex := (x ->> 'id')::uuid;
    update public.plan_exercises t set
      position = coalesce((x ->> 'position')::int, t.position),
      name     = coalesce(x ->> 'name', t.name),
      video    = case when x ? 'video' then coalesce(x ->> 'video', '') else t.video end,
      sets     = coalesce(x ->> 'sets', t.sets),
      reps     = coalesce(x ->> 'reps', t.reps),
      weight   = coalesce(x ->> 'weight', t.weight),
      detailed = coalesce((x ->> 'detailed')::boolean, t.detailed)
    where t.id = v_ex and t.day_id = p_day_id;
    if found and jsonb_typeof(x -> 'set_rows') = 'array' then
      insert into public.plan_exercise_set_rows (exercise_id, position, weight, reps, drops)
      select v_ex, (r.ord - 1)::int,
             coalesce(r.val ->> 'weight', ''), coalesce(r.val ->> 'reps', ''),
             case when jsonb_typeof(r.val -> 'drops') = 'array' then r.val -> 'drops' else '[]'::jsonb end
      from jsonb_array_elements(x -> 'set_rows') with ordinality as r(val, ord)
      on conflict (exercise_id, position)
      do update set weight = excluded.weight, reps = excluded.reps, drops = excluded.drops;
      delete from public.plan_exercise_set_rows
      where exercise_id = v_ex and position >= jsonb_array_length(x -> 'set_rows');
    end if;
  end loop;
end;
$function$;

revoke all on function public.apply_workout_to_day(uuid, jsonb) from public, anon;
grant execute on function public.apply_workout_to_day(uuid, jsonb) to authenticated;

notify pgrst, 'reload schema';
