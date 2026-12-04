import { supabase } from "./supabase";
import { cached } from "./offlineCache";
import { fetchAllIn } from "./fetchAll";
import type { Mesocycle, Plan, Exercise, SetRow } from "../types";
import type { PlanExercisePatch } from "./sessionUtils";

// ponytail: построчный CRUD без батчинга — для размеров планов тренера (десятки дней/упражнений) этого достаточно

// Перестановка — одним вызовом SQL-функции (миграция 20261029_plan_write_rpc), а не PATCH на каждую
// строку: пачка из 15 PATCH сразу 28.10 совпала с началом сбоя. Неизменившиеся строки функция пропускает сама.
const reorder = async (fn: "reorder_plan_days" | "reorder_plan_exercises" | "reorder_plan_mesocycles", rows: { id: string; position: number }[]) => {
  const { error } = await supabase.rpc(fn, { p_rows: rows });
  if (error) throw error;
};

export async function fetchPlan(planId: string): Promise<Plan> {
  const { data: plan, error } = await supabase.from("plans").select("id,name,note,visible_to_client").eq("id", planId).single();
  if (error) throw error;

  // Ошибки не глотаем: план без дней из-за оборвавшейся связи попал бы в кэш для зала
  const { data: mesos, error: e1 } = await supabase.from("plan_mesocycles").select("id,plan_id,name,position,visible_to_client,archived_at").eq("plan_id", planId).order("position");
  if (e1) throw e1;

  const { data: days, error: e2 } = await supabase.from("plan_days").select("id,name,weekday,date_of,position,visible_to_client,mesocycle_id,method,archived_at").eq("plan_id", planId).order("position");
  if (e2) throw e2;
  const dayIds = (days ?? []).map((d) => d.id);

  // Постранично: больше 1000 строк сервер за раз не отдаёт и молчит. В большом плане подходов
  // за 1000 — хвост (4-й, 5-й подходы части упражнений) пропадал с экрана, а с ним и из копий дня.
  // Порядок — по уникальному ключу, иначе страницы пересекаются.
  const exercises = await fetchAllIn<any>(dayIds, (chunk, from, to) =>
    supabase.from("plan_exercises").select("*").in("day_id", chunk).order("position").order("id").range(from, to));
  const exIds = exercises.map((e) => e.id);

  const setRows = await fetchAllIn<any>(exIds, (chunk, from, to) =>
    supabase.from("plan_exercise_set_rows").select("*").in("exercise_id", chunk).order("exercise_id").order("position").range(from, to));

  const rowsByEx: Record<string, SetRow[]> = {};
  for (const r of setRows ?? []) (rowsByEx[r.exercise_id] ??= []).push({ id: r.id, weight: r.weight, reps: r.reps, ...(Array.isArray(r.drops) && r.drops.length ? { drops: r.drops } : {}) });

  const exByDay: Record<string, Exercise[]> = {};
  for (const e of exercises ?? [])
    (exByDay[e.day_id] ??= []).push({
      id: e.id, name: e.name, sets: e.sets, reps: e.reps, weight: e.weight, rest: e.rest,
      note: e.note, video: e.video, detailed: e.detailed, group: e.exercise_group,
      tempo: e.tempo, duration: e.duration, target: e.target, setRows: rowsByEx[e.id] ?? [],
      kind: e.kind ?? "", pulseZone: e.pulse_zone ?? "",
    });

  const mesocycles: Mesocycle[] = (mesos ?? []).map((m) => ({
    id: m.id, planId: m.plan_id, name: m.name, position: m.position,
    visibleToClient: m.visible_to_client !== false, archivedAt: m.archived_at ?? null,
  }));

  return {
    id: plan.id, name: plan.name, note: plan.note ?? "", visibleToClient: plan.visible_to_client !== false,
    mesocycles,
    days: (days ?? []).map((d) => ({
      id: d.id, name: d.name, weekday: d.weekday, dateOf: d.date_of ?? null,
      method: d.method ?? "",
      visibleToClient: d.visible_to_client !== false,
      mesocycleId: d.mesocycle_id ?? null,
      archivedAt: d.archived_at ?? null,
      exercises: exByDay[d.id] ?? [],
    })),
  };
}

/** План для экранов и старта тренировки; без сети — последний сохранённый */
export const fetchPlanCached = (planId: string) => cached(`plan:${planId}`, () => fetchPlan(planId));

export const updatePlanMeta = async (planId: string, patch: Partial<Pick<Plan, "name" | "note" | "visibleToClient">>) => {
  const row: Record<string, any> = { ...patch };
  if ("visibleToClient" in row) { row.visible_to_client = row.visibleToClient; delete row.visibleToClient; }
  const { error } = await supabase.from("plans").update(row).eq("id", planId);
  if (error) throw error;
};

export async function addDay(planId: string, name: string, position: number, mesocycleId?: string | null) {
  const insert: Record<string, any> = { plan_id: planId, name, position };
  if (mesocycleId) insert.mesocycle_id = mesocycleId;
  const { data, error } = await supabase.from("plan_days").insert(insert).select().single();
  if (error) throw error;
  return data;
}
export const updateDay = async (dayId: string, patch: Record<string, any>) => {
  const row: Record<string, any> = { ...patch };
  if ("dateOf" in patch) { row.date_of = patch.dateOf; delete row.dateOf; }
  if ("visibleToClient" in patch) { row.visible_to_client = patch.visibleToClient; delete row.visibleToClient; }
  if ("mesocycleId" in patch) { row.mesocycle_id = patch.mesocycleId; delete row.mesocycleId; }
  if ("archivedAt" in patch) { row.archived_at = patch.archivedAt; delete row.archivedAt; }
  const { error } = await supabase.from("plan_days").update(row).eq("id", dayId);
  if (error) throw error;
};
export const deleteDay = async (dayId: string) => { const { error } = await supabase.from("plan_days").delete().eq("id", dayId); if (error) throw error; };
export const reorderDays = (rows: { id: string; position: number }[]) => reorder("reorder_plan_days", rows);

export async function addExercise(dayId: string, position: number, name = "", detailed = false) {
  const { data, error } = await supabase
    .from("plan_exercises")
    .insert({ day_id: dayId, position, name, sets: "", reps: "", weight: "", rest: "", kind: "", pulse_zone: "", detailed })
    .select()
    .single();
  if (error) throw error;
  return data;
}
export async function updateExercise(exId: string, patch: Record<string, any>) {
  const dbPatch: Record<string, any> = { ...patch };
  if ("group" in dbPatch) { dbPatch.exercise_group = dbPatch.group; delete dbPatch.group; }
  if ("pulseZone" in dbPatch) { dbPatch.pulse_zone = dbPatch.pulseZone; delete dbPatch.pulseZone; }
  const { error } = await supabase.from("plan_exercises").update(dbPatch).eq("id", exId);
  if (error) throw error;
}
export const deleteExercise = async (exId: string) => { const { error } = await supabase.from("plan_exercises").delete().eq("id", exId); if (error) throw error; };
export const reorderExercises = (rows: { id: string; position: number }[]) => reorder("reorder_plan_exercises", rows);

// Подходы сохраняются upsert'ом по (exercise_id, position) — в базе стоит уникальность.
// Раньше было «удалить всё → вставить заново» без проверки ошибок: при обрыве связи
// удаление не проходило, вставка проходила, и подходы задваивались. Теперь повтор
// безопасен, а лишние хвостовые подходы (если их стало меньше) удаляются там же.
// Upsert и удаление хвоста — один вызов SQL-функции replace_set_rows (миграция 20261029_plan_write_rpc).
// Очередь на упражнение оставлена: правки одного упражнения уходят по порядку.
const _srQ = new Map<string, Promise<void>>();
export function setSetRows(exerciseId: string, rows: SetRow[]): Promise<void> {
  const run = async () => {
    const { error } = await supabase.rpc("replace_set_rows", {
      p_exercise_id: exerciseId,
      p_rows: rows.map((r) => ({ weight: r.weight, reps: r.reps, drops: r.drops ?? [] })),
    });
    if (error) throw error;
  };
  const prev = _srQ.get(exerciseId) ?? Promise.resolve();
  // Молчание осознанное: гасим ошибку ПРЕДЫДУЩЕЙ операции в очереди, чтобы она
  // не отменила следующую. Ошибку текущей операции ловит её собственный вызов.
  const next = prev.catch(() => {}).then(run);
  _srQ.set(exerciseId, next);
  return next;
}

// П.3 (05.12): результат проведённой тренировки — в день плана (порядок, замена, подходы).
// Одна транзакция на сервере; зовут и тренер, и клиент (у клиента на план только чтение).
export async function applyWorkoutToDay(dayId: string, exercises: PlanExercisePatch[]): Promise<void> {
  if (!exercises.length) return;
  const { error } = await supabase.rpc("apply_workout_to_day", { p_day_id: dayId, p_exercises: exercises });
  if (error) throw error;
}

// ── Мезоциклы ──
// B06: дублирование плана целиком. Не через applyPlanTemplate — та функция не переносит
// mesocycle_id, и дубликат плана с блоками потерял бы структуру: все дни свалились бы в кучу.
// Здесь блоки копируются первыми, их новые id подставляются дням (тот же приём ремапа,
// что в импорте бэкапа).
//
// Транзакции из браузера недоступны, поэтому при ошибке на середине удаляем созданный план:
// недоделанный план в списке хуже, чем несработавшее действие.
export async function duplicatePlan(trainerId: string, clientId: string, sourcePlanId: string, newName: string) {
  const src = await fetchPlan(sourcePlanId);
  const { data: planRow, error: planErr } = await supabase
    // Копия — скрытой (разбор путей 3.26): иначе она, как самый новый план, сразу подменяет клиенту программу
    .from("plans").insert({ trainer_id: trainerId, client_id: clientId, name: newName, note: src.note, visible_to_client: false }).select("id").single();
  if (planErr) throw planErr;
  const newPlanId = planRow.id as string;

  try {
    // 1. Блоки — сначала, чтобы знать их новые id
    const mesoMap: Record<string, string> = {};
    for (const m of src.mesocycles ?? []) {
      const { data, error } = await supabase
        .from("plan_mesocycles")
        .insert({ plan_id: newPlanId, name: m.name, position: m.position, visible_to_client: m.visibleToClient !== false })
        .select("id").single();
      if (error) throw error;
      mesoMap[m.id] = data.id;
    }

    // 2. Дни — с переназначением блока
    for (let i = 0; i < src.days.length; i++) {
      const d = src.days[i];
      const { data: dayRow, error: dayErr } = await supabase.from("plan_days").insert({
        plan_id: newPlanId, name: d.name, position: i, weekday: d.weekday ?? null,
        date_of: d.dateOf ?? null, visible_to_client: d.visibleToClient !== false,
        mesocycle_id: d.mesocycleId ? mesoMap[d.mesocycleId] ?? null : null,
        method: d.method ?? "",
      }).select("id").single();
      if (dayErr) throw dayErr;
      await copyExercises(dayRow.id as string, d.exercises);
    }
    return newPlanId;
  } catch (e) {
    // Откат: убираем огрызок целиком, каскад унесёт дни и упражнения
    await supabase.from("plans").delete().eq("id", newPlanId);
    throw e;
  }
}

// Разбор путей 3.26: клиент видит самый новый видимый неархивный план. «Сделать активным» —
// показать этот (и вернуть из архива), остальные действующие скрыть — одной транзакцией
// на сервере (make_plan_active), чтобы клиент не остался с чужим «самым новым» планом.
export async function makePlanActive(planId: string) {
  const { error } = await supabase.rpc("make_plan_active", { p_plan_id: planId });
  if (error) throw error;
}
// Из архива — скрытым, если у клиента уже есть другой видимый действующий план: иначе
// возвращённый (он новее) молча подменил бы клиенту текущую программу
export async function setPlanArchived(planId: string, archived: boolean, clientId?: string) {
  let hide = false;
  if (!archived && clientId) {
    const { data, error } = await supabase.from("plans").select("id").eq("client_id", clientId).neq("id", planId)
      .is("deleted_at", null).eq("archived", false).or("visible_to_client.is.null,visible_to_client.eq.true").limit(1);
    if (error) throw error;
    hide = !!(data ?? []).length;
  }
  const { error } = await supabase.from("plans").update({ archived, ...(hide ? { visible_to_client: false } : {}) }).eq("id", planId);
  if (error) throw error;
}

// B06: дублирование блока (в интерфейсе — «неделя») вместе с его днями.
export async function duplicateMesocycle(planId: string, sourceMesoId: string) {
  const src = await fetchPlan(planId);
  const meso = (src.mesocycles ?? []).find((m) => m.id === sourceMesoId);
  if (!meso) throw new Error("Блок не найден");

  const { data: mesoRow, error: mesoErr } = await supabase
    .from("plan_mesocycles")
    .insert({ plan_id: planId, name: `${meso.name} (копия)`, position: (src.mesocycles ?? []).length })
    .select("id").single();
  if (mesoErr) throw mesoErr;
  const newMesoId = mesoRow.id as string;

  try {
    const days = src.days.filter((d) => d.mesocycleId === sourceMesoId);
    let pos = src.days.length;
    for (const d of days) {
      const { data: dayRow, error: dayErr } = await supabase.from("plan_days").insert({
        plan_id: planId, name: d.name, position: pos++, weekday: d.weekday ?? null,
        visible_to_client: d.visibleToClient !== false, mesocycle_id: newMesoId, method: d.method ?? "",
      }).select("id").single();
      if (dayErr) throw dayErr;
      await copyExercises(dayRow.id as string, d.exercises);
    }
    return newMesoId;
  } catch (e) {
    await supabase.from("plan_mesocycles").delete().eq("id", newMesoId);
    throw e;
  }
}

// Общий кусок для обоих дубликаторов: упражнения дня и их подходы.
async function copyExercises(dayId: string, exercises: Plan["days"][number]["exercises"]) {
  if (!exercises.length) return;
  const { data: exRows, error: exErr } = await supabase.from("plan_exercises").insert(
    exercises.map((e, j) => ({
      day_id: dayId, position: j, name: e.name, sets: e.sets, reps: e.reps, weight: e.weight,
      rest: e.rest, note: e.note, video: e.video, detailed: e.detailed, exercise_group: e.group,
      tempo: e.tempo, duration: e.duration, target: e.target, kind: e.kind ?? "", pulse_zone: e.pulseZone ?? "",
    }))
  ).select("id");
  if (exErr) throw exErr;

  const rows = (exRows ?? []).flatMap((exRow, j) =>
    (exercises[j].setRows ?? []).map((r, i) => ({ exercise_id: exRow.id, position: i, weight: String(r.weight ?? ""), reps: String(r.reps ?? ""), drops: r.drops ?? [] }))
  );
  if (rows.length) {
    const { error } = await supabase.from("plan_exercise_set_rows").insert(rows);
    if (error) throw error;
  }
}

export async function addMesocycle(planId: string, position: number, name: string): Promise<Mesocycle> {
  // Имя приходит снаружи: с вставкой сверху позиция всегда 0 и выводить имя из неё нельзя.
  const { data, error } = await supabase.from("plan_mesocycles").insert({ plan_id: planId, name, position }).select().single();
  if (error) throw error;
  return { id: data.id, planId: data.plan_id, name: data.name, position: data.position, visibleToClient: true, archivedAt: null };
}
export const updateMesocycle = async (mesoId: string, patch: Partial<Pick<Mesocycle, "name" | "position" | "visibleToClient" | "archivedAt">>) => {
  const row: Record<string, any> = { ...patch };
  if ("archivedAt" in row) { row.archived_at = row.archivedAt; delete row.archivedAt; }
  if ("visibleToClient" in row) { row.visible_to_client = row.visibleToClient; delete row.visibleToClient; }
  const { error } = await supabase.from("plan_mesocycles").update(row).eq("id", mesoId);
  if (error) throw error;
};
export const deleteMesocycle = async (mesoId: string) => { const { error } = await supabase.from("plan_mesocycles").delete().eq("id", mesoId); if (error) throw error; };
export const reorderMesocycles = (rows: { id: string; position: number }[]) => reorder("reorder_plan_mesocycles", rows);
