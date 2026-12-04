-- Бренд по умолчанию: TrainerHub → Reps (2026-12-04).
-- Клиенты видят trainers.brand в кабинете и в PDF. С июля новым тренерам ставилось 'TrainerHub'
-- (handle_new_trainer + default колонки); на 04.12 таких тренеров 8, с 'Reps' — 12.

alter table public.trainers alter column brand set default 'Reps';

create or replace function public.handle_new_trainer()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if new.raw_user_meta_data->>'role' = 'trainer' then
    insert into public.trainers (id, brand) values (new.id, coalesce(new.raw_user_meta_data->>'brand', 'Reps'))
    on conflict (id) do nothing;
  end if;
  return new;
end; $function$;

-- Меняем только нетронутое значение по умолчанию; свой бренд тренера не трогаем.
update public.trainers set brand = 'Reps' where brand = 'TrainerHub';
