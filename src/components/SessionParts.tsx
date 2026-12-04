import { ArrowDown, ArrowUp, Check, CornerDownRight, ChevronDown, ChevronUp, CircleX, History, Layers, Minus, MoreHorizontal, Plus, Replace, Undo2, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { addDays, fmtDate, today, repsInput } from "../lib/format";
import type { LastFact, LastTime } from "../lib/sessionUtils";
import { RPE_SCALE, doneSets, exKey, fmtRpe, isEmptyDay, isRepeatOf, isSetBetter, tonnageOf } from "../lib/sessionUtils";
import { fetchProgress } from "../lib/progress";
import { ask, askInput, choose } from "../lib/dialog";
import { pending } from "../lib/outbox";
import { readJson, removeKey, writeJson } from "../lib/storage";
import type { Day, Exercise, Session, DropVal } from "../types";

// Общие куски экранов проведения тренировки: у тренера (SessionModal), у клиента
// (ClientSessionView) и в группе (GroupSessionModal) — чтобы вели себя одинаково.

type SetVal = { weight: string; reps: string; rpe?: number; drops?: DropVal[] };
export { doneSets, tonnageOf };
// Только то, что читает блок суперсета — у тренера и клиента состояние подхода чуть разное
type ExMeta = { note?: string; setsDone?: Record<number, boolean> };

/**
 * Дата проведения: «Сегодня» или другая — чтобы внести пропущенную тренировку задним
 * числом. null — сегодня (берётся в момент завершения, по местному времени).
 */
export function WorkoutDatePick({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const t = today();
  return (
    <div>
      <p className="text-xs text-zinc-500 mb-1">Дата тренировки</p>
      <div className="flex gap-1 p-1 bg-zinc-800/60 rounded-xl">
        {([[false, "Сегодня"], [true, "Другая дата"]] as const).map(([other, label]) => (
          <button key={label} type="button" onClick={() => onChange(other ? value ?? addDays(t, -1) : null)} aria-pressed={(value !== null) === other}
            className={`flex-1 h-8 rounded-lg text-sm font-semibold transition ${(value !== null) === other ? "bg-lime-400 text-zinc-950" : "text-zinc-400 hover:text-zinc-200"}`}>
            {label}
          </button>
        ))}
      </div>
      {value !== null && (
        <input type="date" value={value} max={t} onChange={(e) => onChange(e.target.value)} aria-label="Дата тренировки"
          className="w-full h-10 mt-1.5 bg-zinc-800 rounded-xl px-3 text-sm text-zinc-100 outline-none focus:ring-2 focus:ring-lime-400/60" />
      )}
    </div>
  );
}

/** Дата для записи: выбранная или сегодняшняя; null — выбрана пустая или будущая */
export const resolveWorkoutDate = (v: string | null) => {
  const t = today();
  if (v === null) return t;
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && v <= t ? v : null;
};

/**
 * Вопросы перед записью тренировки у тренера. Каждая запись — списание из абонемента,
 * поэтому повтор того же дня за ту же дату переспрашиваем (в данных были дубли через
 * 8 минут и через 12 секунд), а пустой день пишем только без списания.
 * История читается заново (окно могло висеть свёрнутым, пока день провели на другом
 * устройстве); без сети — sessions, загруженная при открытии, плюс завершения, ждущие
 * в очереди отправки. Завершение без сети не держим.
 * false — тренер передумал, ничего не записываем.
 */
export async function confirmFinish(day: Day, date: string, planId: string | undefined, sessions: Session[] | null) {
  if (planId) {
    let list = sessions;
    try { list = (await fetchProgress(planId)).sessions; }
    catch (e) { console.error("[confirmFinish] история плана:", e); }
    const queued = pending(undefined, "finish").some((i) => {
      const p = i.payload as { planId?: string; day?: Day; session?: { date?: string } };
      return p.planId === planId && p.day?.id === day.id && p.session?.date === date;
    });
    if ((queued || (list && isRepeatOf(list, day, date))) &&!(await ask(`«${day.name}» уже проведена ${fmtDate(date)}. Записать ещё раз?`, { ok: "Записать" }))) return false;
  }
  if (isEmptyDay(day)) return ask("В дне нет упражнений — записать без списания? Чтобы списать за пропуск, отметь «Не пришёл» в календаре.", { ok: "Записать" });
  return true;
}

/**
 * Перед записью: есть упражнения, где подходы заполнены, но не отмечены (часто — тренировку
 * вносят задним числом или забыли отметить). В итог идут только отмеченные, поэтому спрашиваем.
 * «Отметить» — отмечаются только эти заполненные подходы; «как есть» — без изменений;
 * закрыли окно — null: завершение отменяется, человек возвращается к тренировке.
 */
export async function askUnmarked<M extends { done: boolean; skipped?: boolean; setsDone?: Record<number, boolean> }>(
  day: Day, vals: Record<string, SetVal[]>, meta: Record<string, M>, client = false,
): Promise<Record<string, M> | null> {
  // «Заполнен» — подход, который меняли руками: отличается от плана или стоит RPE.
  // Нетронутые плановые подходы — не факт, о них не спрашиваем. 05.12: раньше у тренера
  // «заполненным» считался любой подход с весом — а поля заранее заполнены планом, и вопрос
  // перечислял все упражнения; «Сохранить как есть» терял введённые без галочек веса (п.3).
  const filled = (ex: Exercise, r: SetVal, i: number) => {
    if (!(r.weight || r.reps)) return false;
    const p = ex.detailed && ex.setRows?.length ? ex.setRows[i] : { weight: ex.weight, reps: ex.reps };
    return !!r.rpe || !p || r.weight !== (p.weight || "") || r.reps !== (p.reps || "");
  };
  const open = day.exercises
    // «Не выполнено» — не спрашиваем: иначе «Отметить» засчитало бы его подходы сделанными
    .filter((ex) => ex.name && ex.kind !== "functional" && meta[ex.id] && !meta[ex.id].done && !meta[ex.id].skipped)
    .map((ex) => ({ ex, idx: (vals[ex.id] ?? []).flatMap((r, i) => (filled(ex, r, i) && !meta[ex.id].setsDone?.[i] ? [i] : [])) }))
    .filter((x) => x.idx.length);
  if (!open.length) return meta;
  const n = open.length;
  const names = open.slice(0, 4).map((x) => `«${x.ex.name}»`).join(", ") + (n > 4 ? ` и ещё ${n - 4}` : "");
  // По умолчанию (фокус) — «как есть»: случайный Enter ничего не засчитывает
  const res = client
    ? await choose(`Не отмечены подходы: ${names}. Засчитать заполненные как сделанные?`,
      { ok: "Засчитать", alt: "Отправить как есть", cancel: "Вернуться к тренировке" })
    : await choose(`Есть неотмеченные подходы: ${names}. Отметить их как сделанные?`,
      { ok: "Отметить", alt: "Сохранить как есть", cancel: "Вернуться к тренировке" });
  if (res === null) return null;
  if (res === "alt") return meta;
  const next = { ...meta };
  for (const { ex, idx } of open) {
    const rows = vals[ex.id] ?? [];
    const sd = { ...(next[ex.id].setsDone ?? {}) };
    idx.forEach((i) => { sd[i] = true; });
    // Выполнено, если отмечены все непустые подходы
    next[ex.id] = { ...next[ex.id], setsDone: sd, done: rows.every((r, i) => sd[i] || !(r.weight || r.reps)) };
  }
  return next;
}

// ── «Не выполнено» ──
// Упражнение, которое пропустили (больно, не успели, нет снаряда), отмечается явно — красным
// крестиком в итоге и истории, а не выглядит забытыми галочками. Причина — в заметке упражнения.
// Отметить можно, пока не отмечен ни один подход: сделал часть — это «частично», а не пропуск.
type SkipMeta = { done: boolean; note: string; setsDone?: Record<number, boolean>; skipped?: boolean };
export const canSkip = (m?: SkipMeta) => !!m && !m.done && !m.skipped && !Object.values(m.setsDone ?? {}).some(Boolean);
/** Спросить причину; отмена — null (ничего не меняем) */
export async function askSkip(name: string, note: string): Promise<string | null> {
  const r = await askInput(`«${name}» — не выполнено`, [{ key: "note", label: "Причина (можно пропустить)", value: note, placeholder: "Например, болит колено" }], { ok: "Не выполнено", cancel: "Отмена" });
  return r ? r.note.trim() : null;
}
export const skipPatch = (note: string) => ({ skipped: true, done: false, setsDone: {}, note });
export function SkipButton({ onClick }: { onClick: () => void }) {
  return <button onClick={onClick} className="text-xs px-3 h-11 rounded-lg font-medium bg-zinc-800 text-red-300 hover:text-red-200 transition flex items-center gap-1"><X size={14} /> Не выполнено</button>;
}
/** Свёрнутая карточка пропущенного упражнения: красный крестик, причина, «Вернуть» */
export function SkippedRow({ label, name, note, onUndo, exId }: { label: string; name: string; note?: string; onUndo: () => void; exId?: string }) {
  return (
    <div data-exid={exId} className="bg-red-950/30 border border-red-400/40 rounded-2xl px-3 py-2 flex items-center gap-2.5">
      <CircleX size={18} className="text-red-400 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block font-semibold truncate text-zinc-400"><span className="text-zinc-500 mr-1.5">{label}</span><span className="line-through">{name || "—"}</span></span>
        <span className="block text-xs text-red-400 truncate">не выполнено{note ? ` · ${note}` : ""}</span>
      </span>
      <button onClick={onUndo} className="h-11 px-3 rounded-lg bg-zinc-800 text-xs font-medium text-zinc-300 hover:text-zinc-100 transition flex items-center gap-1 shrink-0"><Undo2 size={14} /> Вернуть</button>
    </div>
  );
}
/** Полоса прогресса: сделанные — зелёным, не сделанные — красным */
export function ProgressBar({ done, skipped, total }: { done: number; skipped: number; total: number }) {
  const pct = (n: number) => `${total ? (n / total) * 100 : 0}%`;
  return (
    <div className="h-full flex">
      <div className="h-full bg-lime-400 transition-[width] duration-300" style={{ width: pct(done) }} />
      <div className="h-full bg-red-400 transition-[width] duration-300" style={{ width: pct(skipped) }} />
    </div>
  );
}
/**
 * Перед записью: упражнения, где не отмечено вообще ничего, — пропущены или забыты.
 * П.6 (05.12, владелец): они записываются как «не выполнено» всегда — выбор «сохранить как есть»
 * убран: так сохранённые 01.12 и 02.12 никак не выделялись. Отказ — null, назад к тренировке.
 */
export async function askUntouched<M extends SkipMeta>(day: Day, meta: Record<string, M>, client = false): Promise<Record<string, M> | null> {
  const open = day.exercises.filter((ex) => ex.name && meta[ex.id] && canSkip(meta[ex.id]));
  if (!open.length) return meta;
  const n = open.length;
  const names = open.slice(0, 4).map((ex) => `«${ex.name}»`).join(", ") + (n > 4 ? ` и ещё ${n - 4}` : "");
  const ok = await ask(`Без отметок: ${names}. ${n > 1 ? "Они запишутся" : "Оно запишется"} как не выполненн${n > 1 ? "ые" : "ое"}.`,
    { ok: client ? "Отправить" : "Завершить", cancel: "Вернуться к тренировке" });
  if (!ok) return null;
  const next = { ...meta };
  for (const ex of open) next[ex.id] = { ...next[ex.id], ...skipPatch(next[ex.id].note || "") };
  return next;
}

/**
 * RPE подхода — одна шкала по запасу повторов. Компактная ячейка 44×44: по тапу системный
 * список значений с подписями (на телефоне — крупный выбор). 9,5 — только у тренера.
 */
export function RpePick({ value, onChange, trainer, label }: { value?: number; onChange: (v: number) => void; trainer?: boolean; label: string }) {
  return (
    <span className="relative h-11 w-full min-w-0 rounded-lg bg-zinc-800 flex items-center justify-center font-semibold focus-within:ring-2 focus-within:ring-cyan-400/60">
      <span aria-hidden className={value ? "text-sm text-cyan-400" : "text-[11px] text-zinc-500"}>{value ? fmtRpe(value) : "RPE"}</span>
      <select value={value || ""} onChange={(e) => onChange(Number(e.target.value) || 0)} aria-label={label} className="absolute inset-0 w-full h-full opacity-0 cursor-pointer">
        <option value="">Не указано</option>
        {RPE_SCALE.filter((o) => trainer || !o.trainerOnly).map((o) => <option key={o.v} value={o.v}>{fmtRpe(o.v)} — {o.label}</option>)}
      </select>
    </span>
  );
}

/**
 * Суперсет в проведении тренировки — подходы по очереди: 1-й подход первого
 * упражнения, 1-й второго, затем 2-й первого и т. д. Раньше каждое упражнение
 * показывало все свои подходы подряд, и порядок выполнения не читался.
 */
/** Колонки подходов: #, вес, повторы, RPE, отметка; с «было» — ещё колонка после # */
// Разбор путей 4.1: подход на ходу. «+ подход» — копия последнего (без RPE), «Убрать» — последний,
// если он не отмечен и не единственный. Меняется только эта тренировка, план — нет.
type SetMeta = { done: boolean; note: string; setsDone?: Record<number, boolean> };
export const addSetRow = (rows: SetVal[]): SetVal[] => [...rows, { weight: rows[rows.length - 1]?.weight ?? "", reps: rows[rows.length - 1]?.reps ?? "" }];
export const canRemoveSet = (rows: SetVal[], m?: SetMeta) => rows.length > 1 && !m?.setsDone?.[rows.length - 1];
export function metaAfterRemove<M extends SetMeta>(m: M, left: number): M {
  const sd = { ...(m.setsDone || {}) };
  delete sd[left];
  // Отмечено целиком кнопкой «Готово», без отметок подходов, — так и остаётся выполненным
  const wholeDone = m.done && !Object.values(m.setsDone || {}).some(Boolean);
  return { ...m, setsDone: sd, done: wholeDone || Array.from({ length: left }, (_, k) => k).every((k) => sd[k]) };
}
export function SetCountRow({ onAdd, onRemove, onDrop }: { onAdd?: () => void; onRemove?: () => void;
  /** П.4: дроп — подподход к последнему подходу */
  onDrop?: () => void }) {
  return (
    <div className="flex gap-1.5 pt-0.5">
      {onAdd && <button onClick={onAdd} className="flex-1 h-10 rounded-lg bg-zinc-800/60 text-sm font-semibold text-zinc-300 hover:bg-zinc-800 transition flex items-center justify-center gap-1.5"><Plus size={15} /> Подход</button>}
      {onDrop && <button onClick={onDrop} aria-label="Дроп к последнему подходу" className="h-10 px-3 rounded-lg bg-zinc-800/60 text-sm font-semibold text-orange-300 hover:bg-zinc-800 transition flex items-center justify-center gap-1.5"><CornerDownRight size={15} /> Дроп</button>}
      {onRemove && <button onClick={onRemove} aria-label="Убрать последний подход" className="h-10 px-3 rounded-lg bg-zinc-800/60 text-sm text-zinc-400 hover:bg-zinc-800 transition flex items-center justify-center gap-1.5"><Minus size={15} /> Убрать</button>}
    </div>
  );
}

// Строка подхода — одна на все режимы (одно упражнение, двусет, круговая; макет superset-compact.html,
// вариант A): слева номер подхода или метка B1/B2, вес и повторы с «было» мелко внутри поля, RPE,
// отметка; подход больше прошлого — 🏆 в кнопке отметки. Поля 44 px — под палец.
const SUPERSET_COLS = "grid-cols-[1.75rem_1fr_1fr_2.75rem_2.75rem]";

/** Подписи колонок над строками подходов */
export function SetHead({ className = "" }: { className?: string }) {
  return (
    <div className={`grid ${SUPERSET_COLS} gap-1.5 text-[11px] text-zinc-500 text-center ${className}`}>
      <span /><span>Кг</span><span>Повт.</span><span>RPE</span><span />
    </div>
  );
}

/** Подход: lead — номер или метка слева; name — для подписей полей («Жим, подход 2: вес») */
export function SetRow({ lead, row, was, done, onVal, onTap, trainer, name, n, fixed }: {
  lead: React.ReactNode; row: SetVal; was?: { weight: string; reps: string; dir?: string }; done: boolean;
  onVal: (patch: Partial<SetVal>) => void; onTap: () => void; trainer?: boolean; name?: string; n: number;
  /** Функциональное в двусете: вместо полей — время и вес одной плашкой */
  fixed?: string;
}) {
  const wasOk = was && was.dir !== "skip" ? was : undefined;
  const better = done && isSetBetter(row, was);
  const what = `${name ? `${name}, п` : "П"}одход ${n}`;
  return (
    <div className={`grid ${SUPERSET_COLS} gap-1.5 items-center rounded-xl ${done ? "anim-flash" : ""}`}>
      {lead}
      {fixed !== undefined ? (
        <span className="col-span-3 h-11 rounded-lg bg-zinc-800/60 flex items-center justify-center text-xs text-zinc-400 truncate px-2">{fixed}</span>
      ) : (
        <>
          <WasInput value={row.weight} onChange={(v) => onVal({ weight: v })} was={wasOk?.weight || undefined} placeholder="кг" dim={done} label={`${what}: вес`} />
          <WasInput value={row.reps} onChange={(v) => onVal({ reps: repsInput(v) })} was={wasOk?.reps || undefined} placeholder="повт" dim={done} label={`${what}: повторы`} />
          <RpePick value={row.rpe} onChange={(v) => onVal({ rpe: v })} trainer={trainer} label={`${what}: RPE`} />
        </>
      )}
      <button onClick={onTap} aria-pressed={done} aria-label={done ? `${what}: снять отметку` : `${what} выполнен`}
        title={better ? "Больше, чем в прошлый раз" : undefined}
        className={`h-11 w-11 rounded-xl flex items-center justify-center transition active:scale-95 ${done ? "bg-lime-400 text-zinc-950" : "bg-zinc-800 text-zinc-500"}`}>
        {better ? <span key="pr" className="anim-pop inline-block text-xl leading-none">🏆</span>
          : <Check size={20} strokeWidth={2.5} key={done ? "d" : "u"} className={done ? "anim-draw" : undefined} />}
      </button>
    </div>
  );
}

/** Номер подхода слева в строке */
export function SetNum({ n, current }: { n: number; current?: boolean }) {
  return <span className={`text-center text-[13px] font-bold ${current ? "text-lime-400" : "text-zinc-500"}`}>{n}</span>;
}

/** Поле веса/повторов с «было» мелко под значением */
function WasInput({ value, onChange, was, label, placeholder, dim }: { value: string; onChange: (v: string) => void; was?: string; label: string; placeholder: string; dim: boolean }) {
  return (
    <span className="relative block h-11 min-w-0">
      <input value={value} onChange={(e) => onChange(e.target.value)} inputMode="decimal" placeholder={placeholder} aria-label={label}
        className={`h-11 w-full min-w-0 bg-zinc-800 rounded-lg px-1 font-semibold text-center outline-none focus:ring-2 focus:ring-lime-400/60 ${was ? "pb-3" : ""} ${dim ? "text-zinc-400" : ""}`} />
      {was && <span aria-hidden className="absolute inset-x-0 bottom-1 text-center text-[10px] leading-none text-zinc-500 pointer-events-none truncate px-1">было {was}</span>}
    </span>
  );
}

export function SupersetRounds({ title, color, items, labels, vals, meta, onSetVal, onTapSet, onNote, prev = {}, trainer, tools }: {
  title: string; color: string; items: Exercise[]; labels: string[]; prev?: Record<string, LastFact>;
  /** П.1–2: порядок и замена на ходу (ExerciseTools) */
  tools?: ReactNode;
  vals: Record<string, SetVal[]>; meta: Record<string, ExMeta | undefined>;
  onSetVal: (exId: string, i: number, patch: Partial<SetVal>) => void;
  onTapSet: (ex: Exercise, i: number, total: number) => void;
  onNote: (exId: string, note: string) => void;
  trainer?: boolean;
}) {
  const named = items.filter((ex) => ex.name);
  const rounds = Math.max(0, ...named.map((ex) => (vals[ex.id] || []).length));
  // Текущий подход — первый, где есть неотмеченное
  const current = Array.from({ length: rounds }, (_, r) => r)
    .find((r) => named.some((ex) => r < (vals[ex.id] || []).length && !meta[ex.id]?.setsDone?.[r]));
  const tonnage = named.reduce((s, ex) => s + (ex.kind === "functional" ? 0 : tonnageOf(doneSets(vals[ex.id] || [], meta[ex.id]))), 0);
  // Двусет можно свернуть, как одиночное упражнение после «Готово»: занимает экран, а уже
  // сделан или отложен. Все подходы отмечены — сворачивается сам, тап разворачивает.
  const totalSets = named.reduce((n, ex) => n + (vals[ex.id] || []).length, 0);
  const doneCount = named.reduce((n, ex) => n + (vals[ex.id] || []).filter((_, i) => meta[ex.id]?.setsDone?.[i]).length, 0);
  const allDone = totalSets > 0 && doneCount === totalSets;
  const [collapsed, setCollapsed] = useState(allDone);
  useEffect(() => { if (allDone) setCollapsed(true); }, [allDone]);
  const kg = tonnage > 0 ? `${Math.round(tonnage).toLocaleString("ru-RU")} кг` : "";

  if (collapsed) return (
    <button onClick={() => setCollapsed(false)} aria-expanded={false} aria-label={`${title}: развернуть`}
      className="w-full rounded-2xl bg-zinc-900 border border-zinc-800 pl-4 pr-3 py-2.5 flex items-center gap-2.5 text-left hover:border-zinc-700 transition" style={{ boxShadow: `inset 3px 0 0 ${color}` }}>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-xs font-bold" style={{ color }}><Layers size={13} /> {title}{allDone && <Check size={13} strokeWidth={3} className="text-lime-400" />}</span>
        <span className="block text-sm font-semibold truncate mt-0.5">{named.map((ex) => ex.name).join(" · ")}</span>
        <span className="block text-xs text-zinc-500">{doneCount} из {totalSets} подходов{kg ? ` · ${kg}` : ""}</span>
      </span>
      <ChevronDown size={18} className="text-zinc-500 shrink-0" />
    </button>
  );

  return (
    <div className="rounded-2xl overflow-hidden bg-zinc-900 border border-zinc-800" style={{ boxShadow: `inset 3px 0 0 ${color}` }}>
      <div className="pl-4 pr-1.5 pt-1.5 pb-1">
        <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold" style={{ color }}>
          <Layers size={13} /> {title}
          {kg && <span className="ml-auto text-zinc-400 font-semibold">{kg}</span>}
          <button onClick={() => setCollapsed(true)} aria-expanded aria-label={`${title}: свернуть`} title="Свернуть"
            className={`${kg ? "" : "ml-auto"} h-9 px-2 flex items-center gap-1 rounded-lg text-zinc-400 font-semibold hover:bg-zinc-800 hover:text-zinc-100 transition`}><ChevronUp size={15} /> Свернуть</button>
          {tools}
        </div>
        <p className="text-sm font-semibold mt-1 leading-snug">
          {named.map((ex, k) => <span key={ex.id}>{k > 0 && <span className="text-zinc-600"> · </span>}<span style={{ color }}>{labels[items.indexOf(ex)]}</span> {ex.name}</span>)}
        </p>
      </div>

      <SetHead className="pl-[2.375rem] pr-3 pt-1 pb-0.5 border-t border-zinc-800" />
      {Array.from({ length: rounds }, (_, r) => {
        const open = named.filter((ex) => r < (vals[ex.id] || []).length && !meta[ex.id]?.setsDone?.[r]);
        return (
        <div key={r} className={`pl-3 pr-3 py-1.5 border-t border-zinc-800/60 ${r === current ? "bg-lime-400/5" : ""}`}>
          <div className="flex gap-1.5">
            <span className={`w-5 shrink-0 pt-3 text-center text-[13px] font-bold ${r === current ? "text-lime-400" : "text-zinc-500"}`} aria-label={`Подход ${r + 1}`}>{r + 1}</span>
            <div className="flex-1 min-w-0 space-y-1.5">
              {named.map((ex) => {
                const rows = vals[ex.id] || [];
                if (r >= rows.length) return null;
                return (
                  <SetRow key={ex.id} row={rows[r]} was={prev[exKey(ex.name)]?.sets[r]} done={meta[ex.id]?.setsDone?.[r] ?? false}
                    lead={<span className="text-center text-[13px] font-bold" style={{ color }} title={ex.name}>{labels[items.indexOf(ex)]}</span>}
                    onVal={(p) => onSetVal(ex.id, r, p)} onTap={() => onTapSet(ex, r, rows.length)} trainer={trainer} name={ex.name} n={r + 1}
                    fixed={ex.kind === "functional" ? [ex.duration, ex.weight].filter(Boolean).join(" · ") || "функц." : undefined} />
                );
              })}
              {/* Всё по плану — одна кнопка вместо галочки у каждого упражнения */}
              {r === current && open.length > 1 && (
                <button onClick={() => open.forEach((ex) => onTapSet(ex, r, (vals[ex.id] || []).length))}
                  className="w-full h-10 rounded-xl border border-dashed border-zinc-700 text-[13px] font-semibold text-zinc-300 hover:border-lime-400/60 hover:text-lime-400 transition flex items-center justify-center gap-1.5">
                  <Check size={15} strokeWidth={2.5} /> Отметить весь подход {r + 1}
                </button>
              )}
            </div>
          </div>
        </div>
        );
      })}

      <div className="pl-4 pr-3 py-2 border-t border-zinc-800 space-y-1.5">
        {named.map((ex) => (
          <input key={ex.id} value={meta[ex.id]?.note || ""} onChange={(e) => onNote(ex.id, e.target.value)} placeholder={`Примечание: ${ex.name}`}
            className="w-full bg-zinc-800/60 rounded-lg px-3 h-9 outline-none focus:ring-2 focus:ring-lime-400/40" />
        ))}
      </div>
    </div>
  );
}

/** «Как в прошлый раз»: подставить вес и повторы с последнего проведения этого дня.
 *  После подстановки — «Вернуть план». Нет прошлого раза — ничего не показываем. */
export function LastTimeBar({ last, applied, onApply, onUndo }: { last: LastTime | null; applied: boolean; onApply: () => void; onUndo: () => void }) {
  if (!last) return null;
  return applied ? (
    <div className="flex items-center gap-2 rounded-xl bg-lime-400/10 border border-lime-400/25 pl-3 pr-1 h-11 text-sm">
      <Check size={16} className="text-lime-400 shrink-0" />
      <span className="flex-1 min-w-0 truncate">Веса как {fmtDate(last.date, true)}</span>
      <button onClick={onUndo} className="h-9 px-3 rounded-lg font-semibold text-zinc-300 hover:bg-zinc-800 transition shrink-0">Вернуть план</button>
    </div>
  ) : (
    <button onClick={onApply} className="w-full flex items-center gap-2 rounded-xl bg-zinc-900 border border-zinc-800 hover:border-zinc-700 px-3 h-11 text-sm font-semibold transition">
      <History size={16} className="text-lime-400 shrink-0" />
      <span className="flex-1 text-left truncate">Как в прошлый раз · {fmtDate(last.date, true)}</span>
      <span className="text-[13px] font-medium text-zinc-500 shrink-0">подставить веса</span>
    </button>
  );
}

// ── Порядок и замена упражнений на ходу (п.1–2, 05.12) ──
// Тренировка идёт по «живой» копии дня: те же упражнения (id не меняются — отметки и веса
// привязаны к ним), но порядок и названия можно поменять. Хранится в черновике рядом с
// подходами (`${key}-day`), при «Завершить» уходит в план (workoutPlanPatch).
type LiveDraft = { order: string[]; names: Record<string, { name: string; video: string }> };
/** Блоки подряд идущих упражнений с одной меткой группы (суперсет) — двигаются целиком */
const blocksOf = (exs: Exercise[]) => {
  const out: Exercise[][] = [];
  exs.forEach((ex) => { const last = out[out.length - 1]; if (ex.group && last?.[0].group === ex.group) last.push(ex); else out.push([ex]); });
  return out;
};
export function liveDayOf(day: Day, d: LiveDraft | null): Day {
  if (!d) return day;
  const byId = new Map(day.exercises.map((e) => [e.id, e]));
  const ordered = d.order.map((id) => byId.get(id)).filter((e): e is Exercise => !!e);
  // Упражнения, которых нет в черновике (день поменяли), — в конец, как в плане
  const rest = day.exercises.filter((e) => !d.order.includes(e.id));
  const exercises = [...ordered, ...rest].map((e) => (d.names[e.id] ? { ...e, ...d.names[e.id] } : e));
  return { ...day, exercises };
}
export function useLiveDay(day: Day, key: string | null) {
  const read = (k: string | null) => (k ? readJson<LiveDraft | null>(`${k}-day`, null) : null);
  // Ключ меняется (в совместной тренировке выбрали другой день) — берём черновик того дня
  const [st, setSt] = useState(() => ({ key, draft: read(key) }));
  let draft = st.draft;
  if (st.key !== key) { draft = read(key); setSt({ key, draft }); }
  const setDraft = (d: LiveDraft | null) => {
    setSt({ key, draft: d });
    if (key) { if (d) writeJson(`${key}-day`, d); else removeKey(`${key}-day`); }
  };
  const live = liveDayOf(day, draft);
  const base = (): LiveDraft => draft ?? { order: day.exercises.map((e) => e.id), names: {} };
  /** Сдвинуть блок с этим упражнением (одиночное или суперсет целиком) на одно место */
  const move = (exId: string, dir: -1 | 1) => {
    const blocks = blocksOf(live.exercises);
    const i = blocks.findIndex((b) => b.some((e) => e.id === exId));
    const j = i + dir;
    if (i < 0 || j < 0 || j >= blocks.length) return;
    [blocks[i], blocks[j]] = [blocks[j], blocks[i]];
    setDraft({ ...base(), order: blocks.flat().map((e) => e.id) });
  };
  const canMove = (exId: string, dir: -1 | 1) => {
    const blocks = blocksOf(live.exercises);
    const i = blocks.findIndex((b) => b.some((e) => e.id === exId));
    return i >= 0 && i + dir >= 0 && i + dir < blocks.length;
  };
  /** Заменить упражнение: новое название, видео старого к новому не подходит */
  const replace = (exId: string, name: string) => {
    const b = base();
    setDraft({ ...b, order: live.exercises.map((e) => e.id), names: { ...b.names, [exId]: { name, video: "" } } });
  };
  const clear = () => { setDraft(null); if (key) removeKey(`${key}-day`); };
  return { live, move, canMove, replace, clear };
}
/** Кнопки упражнения на ходу: выше, ниже, заменить. Прячутся за «⋯», чтобы не мешать подходам. */
export function ExerciseTools({ onUp, onDown, onReplace, replaces, onSkip }: { onUp?: () => void; onDown?: () => void; onReplace?: () => void;
  /** «Не выполнено» — тоже здесь: в заголовке карточки на телефоне не хватало места названию */
  onSkip?: () => void;
  /** Суперсет: заменить можно каждое упражнение — по кнопке на каждое */
  replaces?: { label: string; onClick: () => void }[] }) {
  const [open, setOpen] = useState(false);
  if (!onUp && !onDown && !onReplace && !replaces?.length && !onSkip) return null;
  const btn = "h-11 px-3 rounded-lg bg-zinc-800 text-xs font-medium text-zinc-300 hover:text-zinc-100 transition flex items-center gap-1 disabled:opacity-30";
  return (
    <>
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label="Ещё: порядок, замена, не выполнено" title="Ещё"
        className={`w-11 h-11 shrink-0 rounded-lg flex items-center justify-center transition ${open ? "bg-zinc-700 text-zinc-100" : "bg-zinc-800 text-zinc-400 hover:text-zinc-100"}`}><MoreHorizontal size={18} /></button>
      {open && (
        <div className="basis-full flex flex-wrap gap-1.5 pt-1.5">
          <button onClick={onUp} disabled={!onUp} className={btn} aria-label="Переставить выше"><ArrowUp size={14} /> Выше</button>
          <button onClick={onDown} disabled={!onDown} className={btn} aria-label="Переставить ниже"><ArrowDown size={14} /> Ниже</button>
          {onReplace && <button onClick={() => { setOpen(false); onReplace(); }} className={btn}><Replace size={14} /> Заменить</button>}
          {replaces?.map((r) => <button key={r.label} onClick={() => { setOpen(false); r.onClick(); }} className={btn}><Replace size={14} /> Заменить {r.label}</button>)}
          {onSkip && <button onClick={() => { setOpen(false); onSkip(); }} className={`${btn} !text-red-300 hover:!text-red-200`}><X size={14} /> Не выполнено</button>}
        </div>
      )}
    </>
  );
}

// ── Дропсет (п.4, 05.12) ──
// Дроп — подподход того же подхода: сбросили вес и сразу дальше, до отказа. Хранится в подходе
// (drops), отмечается вместе с ним одной галочкой; «+ Дроп» добавляет к последнему подходу.
/** Добавить дроп к последнему подходу: вес пустой — тренер вводит сниженный сам */
export const withDropAdded = (rows: SetVal[]): SetVal[] => rows.map((r, i) => (i === rows.length - 1 ? { ...r, drops: [...(r.drops ?? []), { weight: "", reps: "" }] } : r));
export const withDropSet = (rows: SetVal[], i: number, j: number, patch: Partial<DropVal>): SetVal[] =>
  rows.map((r, k) => (k === i ? { ...r, drops: (r.drops ?? []).map((d, m) => (m === j ? { ...d, ...patch } : d)) } : r));
export const withDropRemoved = (rows: SetVal[], i: number, j: number): SetVal[] =>
  rows.map((r, k) => (k === i ? { ...r, drops: (r.drops ?? []).filter((_, m) => m !== j) } : r));
/** Строки дропов под подходом: «↳», вес, повторы, убрать */
export function DropRows({ drops, done, name, n, onVal, onRemove }: { drops: DropVal[]; done: boolean; name?: string; n: number;
  onVal: (j: number, patch: Partial<DropVal>) => void; onRemove: (j: number) => void }) {
  const what = `${name ? `${name}, п` : "П"}одход ${n}`;
  return (
    <>
      {drops.map((d, j) => (
        <div key={j} className={`grid ${SUPERSET_COLS} gap-1.5 items-center`}>
          <span className="flex justify-center text-orange-300" aria-hidden><CornerDownRight size={14} /></span>
          <input value={d.weight} onChange={(e) => onVal(j, { weight: e.target.value })} inputMode="decimal" placeholder="кг" aria-label={`${what}, дроп ${j + 1}: вес`}
            className={`h-10 min-w-0 rounded-lg bg-zinc-800/70 border border-orange-400/20 text-center font-semibold outline-none focus:ring-2 focus:ring-orange-400/50 ${done ? "text-zinc-400" : ""}`} />
          <input value={d.reps} onChange={(e) => onVal(j, { reps: repsInput(e.target.value) })} inputMode="decimal" placeholder="повт" aria-label={`${what}, дроп ${j + 1}: повторы`}
            className={`h-10 min-w-0 rounded-lg bg-zinc-800/70 border border-orange-400/20 text-center font-semibold outline-none focus:ring-2 focus:ring-orange-400/50 ${done ? "text-zinc-400" : ""}`} />
          <span className="text-center text-[11px] text-orange-300">дроп</span>
          <button onClick={() => onRemove(j)} aria-label={`${what}: убрать дроп ${j + 1}`} className="h-10 w-11 rounded-xl flex items-center justify-center bg-zinc-800/60 text-zinc-500 hover:text-zinc-200 transition"><X size={16} /></button>
        </div>
      ))}
    </>
  );
}
