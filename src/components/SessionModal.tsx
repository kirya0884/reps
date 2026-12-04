import WorkoutPill, { type PillPerson } from "./WorkoutPill";
import { haptic } from "../hooks/useCountUp";
import ClientPickModal, { type PickClient } from "./ClientPickModal";
import { AlertTriangle, Check, CheckCircle2, MessageSquare, Minimize2, Timer, UserPlus, X } from "lucide-react";
import { readJson, removeKey, touchDraft, writeJson } from "../lib/storage";
import { useModalA11y } from "../hooks/useModalA11y";
import { useScrollAnchor } from "../hooks/useScrollAnchor";
import { useKeyboardViewport } from "../hooks/useKeyboardViewport";
import { Fragment, useEffect, useRef, useState } from "react";
import { GROUP_COLORS } from "../constants";
import { FeelingScale, feelingLabel } from "./FeelingScale";
import { RestBar, fmtClock, useRestTimer } from "./RestTimer";
import { DropRows, ExerciseTools, LastTimeBar, withDropAdded, withDropRemoved, withDropSet, RpePick, SetHead, SetNum, SetRow, SetCountRow, SupersetRounds, WorkoutDatePick, addSetRow, useLiveDay, askSkip, askUnmarked, askUntouched, canRemoveSet, canSkip, ProgressBar, SkippedRow, skipPatch, confirmFinish, metaAfterRemove, resolveWorkoutDate, tonnageOf } from "./SessionParts";
import { applyLastTime, buildMetrics, doneSets, exKey, factSets, itemRpe, lastFactsByName, lastTimeFor, workoutPlanPatch, type LastFact, type LastTime, type PlanExercisePatch, fmtSetDrops } from "../lib/sessionUtils";
import { fetchProgressCached } from "../lib/progress";
import { onRevalidate, releaseStale, staleAtOf } from "../lib/offlineCache";
import { fmtDate, parseRest, today, repsInput } from "../lib/format";
import type { Day, Exercise, Metric, Session, DropVal } from "../types";
import { ask, notify } from "../lib/dialog";
import LibraryModal from "./LibraryModal";
import { useExerciseLibrary } from "../hooks/useExerciseLibrary";

const exLabel = (day: Day, idx: number) => {
  const ex = day.exercises[idx];
  if (!ex.group) return `${idx + 1}`;
  let pos = 0;
  for (let i = 0; i <= idx; i++) if (day.exercises[i].group === ex.group) pos++;
  return `${ex.group}${pos}`;
};
const exSummary = (e: Exercise) => {
  if (e.kind === "functional") return [e.duration, e.weight, e.pulseZone ? `пульс ${e.pulseZone}` : ""].filter(Boolean).join(" · ") || "функциональное";
  if (e.detailed && e.setRows?.length) return e.setRows.map((s, i) => `${i + 1}) ${fmtSetDrops(s)}`).join(", ");
  let base = `${e.sets}×${e.reps}`;
  if (e.weight) base += ` · ${e.weight}`;
  return base;
};
const SUPERSET_NAME: Record<number, string> = { 2: "Двусет", 3: "Трисет" };
const supersetName = (n: number) => SUPERSET_NAME[n] || "Суперсет";
// Группирует подряд идущие упражнения с одинаковой меткой группы — для единого визуального блока (суперсет).
const groupBlocks = (exercises: Day["exercises"]) => {
  const blocks: { group: string | null; startIdx: number; items: Day["exercises"] }[] = [];
  exercises.forEach((ex, idx) => {
    const last = blocks[blocks.length - 1];
    if (ex.group && last?.group === ex.group) last.items.push(ex);
    else blocks.push({ group: ex.group || null, startIdx: idx, items: [ex] });
  });
  return blocks;
};
const fmtTonnage = (kg: number) => `${Math.round(kg).toLocaleString("ru-RU")} кг`;

type SetVal = { weight: string; reps: string; rpe?: number; drops?: DropVal[] };
type ExMeta = { done: boolean; note: string; setsDone?: Record<number, boolean>; skipped?: boolean };

/** Что уже введено — для перехода в совместную тренировку без потери отметок */
export type SessionSnapshot = { vals: Record<string, SetVal[]>; meta: Record<string, ExMeta>; mood: number; wellbeing: number; review: string; clientRating: number };

export default function SessionModal({ day, planId, trainerId, who, addCandidates, onAddClient, onFinish, onClose }: {
  day: Day; planId?: string; who?: PillPerson;
  /** Для замены упражнения из библиотеки тренера (п.2) */
  trainerId?: string;
  /** «+ подопечный»: кого можно добавить и что сделать (true — переход состоялся) */
  addCandidates?: PickClient[]; onAddClient?: (c: PickClient, snap: SessionSnapshot) => Promise<boolean>; onFinish: (metrics: Omit<Metric, "id">[], note: string, session: Omit<Session, "id">, planPatch: PlanExercisePatch[]) => void | Promise<void>; onClose: () => void;
}) {
  const SK = `th-tsess-${day.id}`;
  // А3: раньше сбой записи черновика глушился catch {} — тренер терял введённое молча
  const [draftFailed, setDraftFailed] = useState(false);
  const [vals, setVals] = useState<Record<string, SetVal[]>>(() => {
    const saved = readJson<Record<string, SetVal[]> | null>(`${SK}-vals`, null);
    if (saved && typeof saved === "object") return saved;
    const init: Record<string, SetVal[]> = {};
    day.exercises.forEach((ex) => {
      if (ex.detailed && ex.setRows?.length) init[ex.id] = ex.setRows.map((s) => ({ weight: s.weight || "", reps: s.reps || "", ...(s.drops?.length ? { drops: s.drops.map((d) => ({ ...d })) } : {}) }));
      else {
        const n = Math.max(1, Math.min(12, parseInt(ex.sets) || 3));
        init[ex.id] = Array.from({ length: n }, () => ({ weight: ex.weight || "", reps: ex.reps || "" }));
      }
    });
    return init;
  });
  const [meta, setMeta] = useState<Record<string, ExMeta>>(() => {
    const saved = readJson<Record<string, ExMeta> | null>(`${SK}-meta`, null);
    if (saved && typeof saved === "object") return saved;
    const m: Record<string, ExMeta> = {};
    day.exercises.forEach((ex) => { m[ex.id] = { done: false, note: "", setsDone: {} }; });
    return m;
  });
  const [mood, setMood] = useState(0);
  const [wellbeing, setWellbeing] = useState(0);
  const [review, setReview] = useState("");
  const [clientRating, setClientRating] = useState(0);
  // Дата проведения: null — сегодня; иначе тренер вносит пропущенную задним числом
  const [workoutDate, setWorkoutDate] = useState<string | null>(null);
  const [minimized, setMinimized] = useState(false);
  // Escape и «Назад» сворачивают тренировку, а не закрывают: введённое остаётся на экране
  // А1: роль, ловушка Tab, возврат фокуса; вызов до любых ранних return
  const { panelProps } = useModalA11y(() => setMinimized(true), "Проведение тренировки", !minimized);
  const [submitting, setSubmitting] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  // Автосейв прогресса тренировки (как у клиента) — переживает перезагрузку страницы
  const _vt = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (_vt.current) clearTimeout(_vt.current);
    _vt.current = setTimeout(() => {
      if (writeJson(`${SK}-vals`, vals)) touchDraft(SK); else setDraftFailed(true);
    }, 500);
    return () => { if (_vt.current) clearTimeout(_vt.current); };
  }, [vals]); // eslint-disable-line react-hooks/exhaustive-deps
  const _mt = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (_mt.current) clearTimeout(_mt.current);
    _mt.current = setTimeout(() => {
      if (writeJson(`${SK}-meta`, meta)) touchDraft(SK); else setDraftFailed(true);
    }, 500);
    return () => { if (_mt.current) clearTimeout(_mt.current); };
  }, [meta]); // eslint-disable-line react-hooks/exhaustive-deps
  // П.1–2: порядок и замена упражнений на ходу — по «живой» копии дня (см. useLiveDay)
  const { live, move, canMove, replace, clear: clearLive } = useLiveDay(day, SK);
  const [replaceFor, setReplaceFor] = useState<string | null>(null);
  const lib = useExerciseLibrary(trainerId ?? "");
  const clearPersist = () => { removeKey(`${SK}-vals`); removeKey(`${SK}-meta`); clearLive(); };
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
  const hh = Math.floor(elapsed / 3600), mm = Math.floor((elapsed % 3600) / 60), ss = elapsed % 60;
  const timer = `${hh > 0 ? String(hh).padStart(2, "0") + ":" : ""}${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  // Блокируем скролл страницы когда сессия открыта

  const setVal = (exId: string, i: number, patch: Partial<SetVal>) =>
    setVals((a) => ({ ...a, [exId]: a[exId].map((r, idx) => (idx === i ? { ...r, ...patch } : r)) }));
  const setMetaFor = (exId: string, patch: Partial<ExMeta>) => setMeta((m) => ({ ...m, [exId]: { ...m[exId], ...patch } }));
  const toggleSetDone = (exId: string, setIdx: number, total: number) =>
    setMeta((m) => {
      const cur = m[exId] || { done: false, note: "", setsDone: {} };
      const sd = { ...(cur.setsDone || {}), [setIdx]: !cur.setsDone?.[setIdx] };
      const allDone = Array.from({ length: total }, (_, i) => i).every((i) => sd[i]);
      return { ...m, [exId]: { ...cur, setsDone: sd, done: allDone, skipped: false } };
    });
  // Разбор путей 4.1: подход на ходу — только в этой тренировке, план не меняется
  // П.4: правка подходов упражнения целиком (дропы)
  const editRows = (exId: string, fn: (rows: SetVal[]) => SetVal[]) => setVals((a) => ({ ...a, [exId]: fn(a[exId] ?? []) }));
  const addSet = (exId: string) => { setVals((a) => ({ ...a, [exId]: addSetRow(a[exId] ?? []) })); setMetaFor(exId, { done: false }); };
  const removeSet = (exId: string) => {
    const left = (vals[exId] ?? []).length - 1;
    setVals((a) => ({ ...a, [exId]: (a[exId] ?? []).slice(0, left) }));
    setMeta((m) => ({ ...m, [exId]: metaAfterRemove(m[exId] ?? { done: false, note: "", setsDone: {} }, left) }));
  };
  const doneEx = live.exercises.filter((ex) => meta[ex.id]?.done).length;
  // Текущее — первое невыполненное: подсвечиваем, чтобы в зале не искать глазами, где остановились
  const currentId = live.exercises.find((ex) => ex.name && !meta[ex.id]?.done && !meta[ex.id]?.skipped)?.id;
  const skippedEx = live.exercises.filter((ex) => meta[ex.id]?.skipped).length;
  const skip = async (ex: Exercise) => {
    const note = await askSkip(ex.name, meta[ex.id]?.note || "");
    if (note !== null) setMetaFor(ex.id, skipPatch(note));
  };
  // Выполненные упражнения сворачиваются в строку; тап раскрывает обратно (поправить вес, заметку)
  const [openDone, setOpenDone] = useState<Record<string, boolean>>({});
  const { anchor, offscreenAbove } = useScrollAnchor();
  // Только что отмеченное — открыто; выполненные выше сворачиваются, лишь когда целиком
  // ушли за верх экрана (тогда прокрутку можно компенсировать без прыжка)
  const keepOpen = (exId: string) => {
    const open = Object.keys(openDone).filter((k) => openDone[k] && k !== exId);
    const hide = new Set(offscreenAbove(open));
    return Object.fromEntries([[exId, true], ...open.filter((k) => !hide.has(k)).map((k) => [k, true])]) as Record<string, boolean>;
  };
  // «Как в прошлый раз»: последнее проведение этого дня; до подстановки храним веса, чтобы вернуть план
  const [last, setLast] = useState<LastTime | null>(null);
  // «было» у подходов — прошлый результат каждого упражнения (из любого дня плана)
  const [prevByName, setPrevByName] = useState<Record<string, LastFact>>({});
  const [beforeLast, setBeforeLast] = useState<Record<string, SetVal[]> | null>(null);
  // История плана — ещё и для вопроса о повторе при завершении
  const [sessions, setSessions] = useState<Session[] | null>(null);
  useEffect(() => {
    if (!planId) return;
    let alive = true;
    // «Было» и история; вернулась сеть — перечитываем (могли быть с телефона)
    const load = () => fetchProgressCached(planId).then((d) => { if (alive) { setLast(lastTimeFor(d.sessions, day)); setPrevByName(lastFactsByName(d.sessions)); setSessions(d.sessions); } }).catch((e) => console.error("[SessionModal] прошлый раз:", e));
    load();
    const offOnline = onRevalidate(() => { if (staleAtOf(`progress:${planId}`) !== null) load(); });
    return () => { alive = false; offOnline(); releaseStale(`progress:${planId}`); };
  }, [planId, day.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const applyLast = () => { if (!last) return; setBeforeLast(vals); setVals(applyLastTime(live, vals, (id) => meta[id]?.setsDone, last)); };
  const undoLast = () => { if (beforeLast) { setVals(beforeLast); setBeforeLast(null); } };

  // Таймер отдыха: стартует сам после отметки подхода, если в плане задан отдых (см. RestTimer).
  const restTimer = useRestTimer();
  // С открытой клавиатурой экран стоит в видимой над ней области, а панель «Завершить»
  // прячется до закрытия клавиатуры — так поля ввода не перекрыты
  const kb = useKeyboardViewport();
  // Неотмеченные подходы по всей тренировке — после самого последнего отдых не нужен
  const openSets = () => live.exercises.reduce((n, ex) =>
    ex.kind === "functional" || !ex.name || meta[ex.id]?.done || meta[ex.id]?.skipped ? n
      : n + (vals[ex.id] || []).filter((_, i) => !meta[ex.id]?.setsDone?.[i]).length, 0);
  const startRest = (ex: Exercise) => {
    const sec = parseRest(ex.rest);
    if (!sec || openSets() <= 1) return;
    restTimer.start(sec);
  };
  // Отметка подхода + запуск отдыха (снятие отметки отдых не запускает)
  const tapSet = (ex: Exercise, i: number, total: number) => {
    const was = meta[ex.id]?.setsDone?.[i] ?? false;
    if (!was) haptic();
    anchor(); // выполненное выше свернётся — нажатая кнопка остаётся под пальцем
    toggleSetDone(ex.id, i, total);
    setOpenDone(keepOpen(ex.id));
    if (!was) startRest(ex);
  };
  const totalTonnage = live.exercises.reduce((sum, ex) => sum + (ex.kind === "functional" ? 0 : tonnageOf(doneSets(vals[ex.id] || [], meta[ex.id]))), 0);
  const isCircuit = day.method === "circuit";
  const maxRounds = isCircuit && live.exercises.length ? Math.max(1, ...live.exercises.map((ex) => (vals[ex.id] || []).length)) : 0;

  const finish = async () => {
    if (submitting) return;
    const date = resolveWorkoutDate(workoutDate);
    if (!date) { notify("Выбери дату тренировки — не позже сегодняшней."); return; }
    // Флаг — до первого await: повторный тап, пока идёт вопрос или запись, ничего не делает
    setSubmitting(true);
    if (!(await confirmFinish(day, date, planId, sessions).catch(() => false))) { setSubmitting(false); return; }
    // Есть заполненные, но не отмеченные подходы — спросить; закрыли окно — назад к тренировке
    const m1 = await askUnmarked(live, vals, meta);
    // Упражнения совсем без отметок — отметить «не выполнено»?
    const m = m1 && await askUntouched(live, m1);
    if (!m) { if (m1 && m1 !== meta) setMeta(m1); setSubmitting(false); return; }
    if (m !== meta) setMeta(m);
    const done = live.exercises.filter((ex) => m[ex.id]?.done).length;
    const skippedN = live.exercises.filter((ex) => m[ex.id]?.skipped).length;
    // Метрики и факт — только по отмеченным подходам (неотмеченные — это план)
    const metrics = buildMetrics(live, vals, m, date);
    const items = live.exercises.filter((ex) => ex.name).map((ex) => {
      // Все подходы по порядку с отметкой done — индексы совпадают с планом
      const fact = factSets(vals[ex.id] ?? [], m[ex.id]);
      const plannedSets: Array<{weight: string; reps: string}> = ex.detailed && ex.setRows?.length
        ? ex.setRows.map((s) => ({ weight: s.weight || "", reps: s.reps || "", ...(s.drops?.length ? { drops: s.drops.map((d) => ({ ...d })) } : {}) }))
        : Array.from({ length: parseInt(ex.sets) || 1 }, () => ({ weight: ex.weight || "", reps: ex.reps || "" }));
      // effort (огоньки) больше не собираем: усилие — RPE в каждом подходе
      return { name: ex.name, effort: 0, rpe: itemRpe(fact), note: m[ex.id]?.note || "", plannedSets, ...(fact.length ? { actualSets: fact } : {}), ...(m[ex.id]?.skipped ? { skipped: true } : {}) };
    });
    const session: Omit<Session, "id"> = { date, dayName: day.name, mood, wellbeing, review: review.trim(), clientRating, done, total: live.exercises.length, fromClient: false, items };
    try {
      await Promise.resolve(onFinish(metrics, `✅ Проведена${date !== today() ? ` ${fmtDate(date)}` : ""}: ${day.name} (${done}/${live.exercises.length} упр.${skippedN ? `, не выполнено: ${skippedN}` : ""})${mood ? ` · настроение: ${feelingLabel("mood", mood).toLowerCase()}` : ""}`, session, workoutPlanPatch(day, live, vals, m)));
      clearPersist();
      onClose();
    } catch (e) {
      console.error("[SessionModal] finish:", e);
      notify("Не удалось сохранить тренировку. Данные не потеряны — попробуй ещё раз.");
    } finally { setSubmitting(false); }
  };

  if (minimized) {
    return (
      <WorkoutPill people={[who ?? { name: day.name }]} title={who?.name || day.name}
        sub={`${timer} · ${doneEx}/${live.exercises.length} упр.`} rest={restTimer.left > 0 ? fmtClock(restTimer.left) : undefined}
        onOpen={() => setMinimized(false)} />
    );
  }

  // Д3/фикс: цвет текста задаётся здесь, а не наследуется. Модал рендерится из App
  // вне общего контейнера с text-zinc-100 — без своего цвета текст падал
  // на умолчание браузера и становился чёрным на тёмном фоне.
  return (
    <div {...panelProps} className="fixed inset-0 z-50 pt-[env(safe-area-inset-top)] bg-zinc-950 text-zinc-100 flex flex-col outline-none" style={kb ? { top: kb.top, bottom: kb.bottom } : undefined}>
      {draftFailed && (
        <div className="shrink-0 flex items-start gap-2 bg-orange-400/10 border-b border-orange-400/25 px-4 py-2 text-[13px] text-orange-300">
          <AlertTriangle size={15} className="shrink-0 mt-0.5" />
          <span>Черновик не сохраняется — в хранилище браузера нет места. Не закрывай экран, пока не завершишь тренировку.</span>
        </div>
      )}
      <div className="border-b border-zinc-800 bg-zinc-900 px-4 pt-3 pb-2.5 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="font-bold truncate">{day.name}</h2>
            <p className="text-sm text-zinc-500 mt-0.5"><span className="font-mono font-bold text-base text-lime-400 mr-2">{timer}</span>{doneEx} из {live.exercises.length} упр.{skippedEx > 0 && <span className="text-red-400"> · {skippedEx} не выполнено</span>}</p>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {onAddClient && <button onClick={() => setShowAdd(true)} className="w-11 h-11 flex items-center justify-center rounded-xl hover:bg-zinc-800 text-zinc-400" title="Добавить клиента" aria-label="Добавить клиента в тренировку"><UserPlus size={20} /></button>}
            <button onClick={() => setMinimized(true)} className="w-11 h-11 flex items-center justify-center rounded-xl hover:bg-zinc-800 text-zinc-400" title="Свернуть" aria-label="Свернуть"><Minimize2 size={20} /></button>
            <button onClick={async () => { if (await ask("Прервать тренировку? Отметки будут удалены.", { danger: true, ok: "Прервать" })) { clearPersist(); onClose(); } }} className="w-11 h-11 flex items-center justify-center rounded-xl hover:bg-zinc-800 text-zinc-400" title="Прервать" aria-label="Прервать тренировку"><X size={22} /></button>
          </div>
        </div>
        <div className="h-1 mt-2 rounded-full bg-zinc-800 overflow-hidden">
          <ProgressBar done={doneEx} skipped={skippedEx} total={live.exercises.length} />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-3 sm:px-4 py-3 max-w-2xl w-full mx-auto space-y-2.5">
        <LastTimeBar last={last} applied={!!beforeLast} onApply={applyLast} onUndo={undoLast} />
        {live.exercises.length === 0 && <p className="text-zinc-600 text-center py-10">В этом дне нет упражнений.</p>}
        {isCircuit ? Array.from({ length: maxRounds }, (_, r) => (
          <div key={r} className="bg-zinc-900 border border-zinc-800 rounded-xl overflow-hidden">
            <div className="px-3 py-1.5 text-xs font-bold bg-cyan-400/10 text-cyan-400">Круг {r + 1} из {maxRounds}</div>
            <div className="flex items-center gap-2 px-3 py-1 text-xs text-zinc-500 border-b border-zinc-800">
              <span className="flex-1 min-w-0">Упражнение</span>
              <span className="w-14 text-center shrink-0">вес, кг</span>
              <span className="w-14 text-center shrink-0">повт.</span>
              <span className="w-11 text-center shrink-0">RPE</span>
              <span className="w-12 shrink-0" />
            </div>
            <div className="divide-y divide-zinc-800">
              {live.exercises.map((ex) => {
                const rows = vals[ex.id] || [];
                if (r >= rows.length || !ex.name) return null;
                const row = rows[r];
                const md = meta[ex.id] || { done: false, note: "", setsDone: {} };
                const isDone = md.setsDone?.[r] ?? false;
                return (
                  <div key={ex.id} className="flex items-center gap-2 px-3 py-2">
                    <span className={`flex-1 min-w-0 truncate text-sm font-medium transition ${isDone ? "text-zinc-500" : ""}`}>{ex.name}</span>
                    {ex.kind === "functional" ? (
                      <span className="text-xs text-zinc-400 shrink-0 text-right">{[ex.duration && `⏱ ${ex.duration}`, ex.weight, ex.pulseZone && `пульс ${ex.pulseZone}`].filter(Boolean).join(" · ") || "функц."}</span>
                    ) : (
                      <>
                        <input value={row.weight} onChange={(e) => setVal(ex.id, r, { weight: e.target.value })} inputMode="decimal" placeholder="кг" className="h-12 w-14 bg-zinc-800 rounded-lg px-1 font-semibold text-center outline-none focus:ring-2 focus:ring-lime-400/60 shrink-0" />
                        <input value={row.reps} onChange={(e) => setVal(ex.id, r, { reps: repsInput(e.target.value) })} inputMode="decimal" placeholder="повт" className="h-12 w-14 bg-zinc-800 rounded-lg px-1 font-semibold text-center outline-none focus:ring-2 focus:ring-lime-400/60 shrink-0" />
                        <span className="w-11 shrink-0"><RpePick value={row.rpe} onChange={(v) => setVal(ex.id, r, { rpe: v })} trainer label={`${ex.name}, круг ${r + 1}: RPE`} /></span>
                      </>
                    )}
                    <button onClick={() => tapSet(ex, r, rows.length)} aria-pressed={isDone} aria-label={isDone ? "Снять отметку" : "Отметить выполненным"}
                      className={`w-12 h-12 shrink-0 rounded-xl flex items-center justify-center transition active:scale-95 ${isDone ? "bg-lime-400 text-zinc-950" : "bg-zinc-800 text-zinc-500"}`}>
                      <Check size={20} strokeWidth={2.5} key={isDone ? "d" : "u"} className={isDone ? "anim-draw" : undefined} />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )) : groupBlocks(live.exercises).map((block, bi) => {
          if (block.group && block.items.length > 1) return (
            <SupersetRounds key={bi} title={`${supersetName(block.items.length)} ${block.group}`} color={GROUP_COLORS[block.group]}
              prev={prevByName} items={block.items} labels={block.items.map((_, k) => exLabel(live, block.startIdx + k))} vals={vals} meta={meta}
              onSetVal={setVal} onTapSet={tapSet} trainer onNote={(id, note) => setMetaFor(id, { note })}
              tools={<ExerciseTools onUp={canMove(block.items[0].id, -1) ? () => move(block.items[0].id, -1) : undefined}
                onDown={canMove(block.items[0].id, 1) ? () => move(block.items[0].id, 1) : undefined}
                replaces={trainerId ? block.items.map((ex, k) => ({ label: exLabel(live, block.startIdx + k), onClick: () => setReplaceFor(ex.id) })) : undefined} />} />
          );
          const cards = block.items.map((ex, k) => {
            const idx = block.startIdx + k;
            const rows = vals[ex.id] || [];
            const prevSets = prevByName[exKey(ex.name)]?.sets;
            const md: ExMeta = meta[ex.id] || { done: false, note: "" };
            const tonnage = ex.kind === "functional" ? 0 : tonnageOf(doneSets(rows, meta[ex.id])); // функциональное: вес тут не про подходы, тоннаж не считаем
            const isCurrent = ex.id === currentId;
            if (md.skipped) return <SkippedRow key={ex.id} exId={ex.id} label={exLabel(live, idx)} name={ex.name} note={md.note} onUndo={() => setMetaFor(ex.id, { skipped: false })} />;
            const shell = `bg-zinc-900 border rounded-2xl p-3 transition ${md.done ? "border-lime-400/40" : isCurrent ? "border-lime-400/70 ring-1 ring-lime-400/40" : "border-zinc-800"}`;
            if (md.done && !openDone[ex.id]) {
              const fact = rows.filter((r) => r.weight || r.reps).map((r) => fmtSetDrops(r)).join(", ");
              return (
                <button key={ex.id} data-exid={ex.id} onClick={() => setOpenDone((o) => ({ ...o, [ex.id]: true }))} className={`${shell} !py-2 w-full flex items-center gap-2.5 text-left`}>
                  <CheckCircle2 size={18} className="text-lime-400 shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold truncate"><span className="text-zinc-500 mr-1.5">{exLabel(live, idx)}</span>{ex.name || "—"}</span>
                    <span className="block text-xs text-zinc-500 truncate">{ex.kind === "functional" ? exSummary(ex) : fact || exSummary(ex)}</span>
                  </span>
                  {tonnage > 0 && <span className="text-xs text-zinc-500 shrink-0">{fmtTonnage(tonnage)}</span>}
                </button>
              );
            }
            return (
              <div key={ex.id} data-exid={ex.id} className={shell}>
                <div className="flex flex-wrap items-start justify-between gap-2 mb-2"><div className="min-w-0 flex-1"><h3 className="font-semibold leading-snug"><span className="text-lime-400 mr-1.5">{exLabel(live, idx)}</span>{ex.name || "—"}</h3>{tonnage > 0 && <p className="text-xs text-zinc-500 mt-0.5">тоннаж: <span className="text-orange-400">{fmtTonnage(tonnage)}</span></p>}{md.done && <button onClick={() => setMetaFor(ex.id, { done: false })} className="text-xs text-zinc-500 underline underline-offset-2 py-1 hover:text-zinc-300 transition">Снять отметку</button>}</div><div className="flex items-center gap-1 shrink-0"><button onClick={() => { if (!md.done) setMetaFor(ex.id, { done: true }); setOpenDone((o) => ({ ...o, [ex.id]: false })); }} className={`text-xs px-3 h-11 rounded-lg font-medium transition ${md.done ? "bg-lime-400/20 text-lime-400" : "bg-zinc-800 text-zinc-300 hover:text-zinc-100"}`}>{md.done ? "Свернуть" : "Готово"}</button></div><ExerciseTools onUp={canMove(ex.id, -1) ? () => move(ex.id, -1) : undefined} onDown={canMove(ex.id, 1) ? () => move(ex.id, 1) : undefined} onReplace={trainerId ? () => setReplaceFor(ex.id) : undefined} onSkip={canSkip(md) ? () => skip(ex) : undefined} /></div>
                {ex.rest && <p className="text-xs text-zinc-500 mb-1.5 flex items-center gap-1"><Timer size={12} className="text-cyan-400" /> отдых между подходами: {ex.rest}</p>}
                {ex.kind === "functional" ? (
                <div className="text-sm text-zinc-300 flex flex-wrap items-center gap-x-4 gap-y-1">
                  {ex.duration && <span className="flex items-center gap-1"><Timer size={13} className="text-orange-400" /> {ex.duration}</span>}
                  {ex.weight && <span>вес: {ex.weight}</span>}
                  {ex.pulseZone && <span className="text-cyan-400">пульс: {ex.pulseZone}</span>}
                  {!ex.duration && !ex.weight && !ex.pulseZone && <span className="text-zinc-600">функциональное упражнение</span>}
                </div>
                ) : (
                <div className="space-y-1.5">
                  <SetHead />
                  {rows.map((r, i) => (
                    <Fragment key={i}>
                    <SetRow lead={<SetNum n={i + 1} />} row={r} was={prevSets?.[i]} done={md.setsDone?.[i] ?? false}
                      onVal={(p) => setVal(ex.id, i, p)} onTap={() => tapSet(ex, i, rows.length)} trainer n={i + 1} />
                    <DropRows drops={r.drops ?? []} done={md.setsDone?.[i] ?? false} n={i + 1}
                      onVal={(j, p) => editRows(ex.id, (rs) => withDropSet(rs, i, j, p))} onRemove={(j) => editRows(ex.id, (rs) => withDropRemoved(rs, i, j))} />
                    </Fragment>
                  ))}
                  <SetCountRow onAdd={() => addSet(ex.id)} onRemove={canRemoveSet(rows, md) ? () => removeSet(ex.id) : undefined} onDrop={rows.length ? () => editRows(ex.id, withDropAdded) : undefined} />
                </div>
                )}
                <input value={md.note} onChange={(e) => setMetaFor(ex.id, { note: e.target.value })} placeholder="Примечание по упражнению..." className="w-full mt-2 bg-zinc-800/60 rounded-lg px-3 h-9 outline-none focus:ring-2 focus:ring-lime-400/60" />
              </div>
            );
          });
          return <div key={bi}>{cards}</div>;
        })}

        <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-3 space-y-3">
          <h3 className="font-semibold flex items-center gap-1.5"><MessageSquare size={16} className="text-lime-400" /> После тренировки</h3>
          <div><p className="text-xs text-zinc-500 mb-1">Самочувствие</p><FeelingScale kind="wellbeing" value={wellbeing} onChange={setWellbeing} /></div>
          <div><p className="text-xs text-zinc-500 mb-1">Настроение</p><FeelingScale kind="mood" value={mood} onChange={setMood} /></div>
          <div><p className="text-xs text-zinc-500 mb-1">Оценка тренировки клиентом</p><div className="flex gap-1.5">{[1, 2, 3, 4, 5].map((n) => (<button key={n} onClick={() => setClientRating(n === clientRating ? 0 : n)} className={`flex-1 py-2 rounded-xl text-sm font-semibold transition ${n <= clientRating ? "bg-lime-400 text-zinc-950" : "bg-zinc-800 text-zinc-500 hover:text-zinc-300"}`}>{n}</button>))}</div></div>
          <div><p className="text-xs text-zinc-500 mb-1">Отзыв клиента</p><textarea value={review} onChange={(e) => setReview(e.target.value)} rows={2} placeholder="Что сказал клиент: ощущения, пожелания, обратная связь..." className="w-full bg-zinc-800 rounded-xl px-2.5 py-2 text-sm outline-none focus:ring-1 focus:ring-lime-400/40 resize-none" /></div>
          <WorkoutDatePick value={workoutDate} onChange={setWorkoutDate} />
        </div>
      </div>

      <RestBar timer={restTimer} />
      {replaceFor && trainerId && (
        <LibraryModal trainerId={trainerId} customNames={lib.customNames} addToLibrary={lib.addToLibrary}
          pickLabel="Заменить" onPick={(name) => { replace(replaceFor, name); setReplaceFor(null); }} onClose={() => setReplaceFor(null)} />
      )}
      {showAdd && onAddClient && (
        <ClientPickModal title="Добавить в тренировку" candidates={addCandidates ?? []} onClose={() => setShowAdd(false)}
          onPick={async ([c]) => {
            setShowAdd(false);
            // Отметки уходят в черновик совместной тренировки; свой черновик — только после перехода
            if (await onAddClient(c, { vals, meta, mood, wellbeing, review, clientRating })) clearPersist();
          }} />
      )}
      {/* «Завершить» видно и с клавиатурой: окно уже ужато до видимой части, полоса стоит над клавиатурой */}
      <div className="border-t border-zinc-800 bg-zinc-900 px-3 pt-2.5 shrink-0" style={{ paddingBottom: kb ? "0.5rem" : "calc(0.625rem + env(safe-area-inset-bottom))" }}><div className="max-w-2xl mx-auto flex items-center gap-3"><span className="text-sm text-zinc-500"><span className="text-lime-400 font-semibold">{doneEx}</span>/{live.exercises.length} упр.{totalTonnage > 0 && <span className="block text-xs text-orange-400 font-semibold">{fmtTonnage(totalTonnage)}</span>}</span><button onClick={finish} disabled={submitting} className="ml-auto h-12 bg-lime-400 text-zinc-950 font-bold rounded-xl px-6 text-base hover:bg-lime-300 transition active:scale-[0.98] disabled:opacity-50 flex items-center gap-2"><CheckCircle2 size={18} /> {submitting ? "Сохранение..." : "Завершить"}</button></div></div>
    </div>
  );
}
