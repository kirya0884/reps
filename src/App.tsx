import { Suspense, useEffect, useRef, useState } from "react";
import { cleanupStorage, readJson, writeJson } from "./lib/storage";
import { Home, Users, CalendarDays, Sparkles, ClipboardList, User, UserRound, Plus, X, Pin, Search, Apple, Play, Ruler } from "lucide-react";
import { authLinkFromUrl, supabase } from "./lib/supabase";
import { notify } from "./lib/dialog";
import { humanError } from "./lib/errors";
import type { Session } from "@supabase/supabase-js";
import AuthScreen from "./AuthScreen";
import { useLegalRoute } from "./components/LegalLink";
import { needsConsent } from "./lib/consents";
import ClientsList from "./components/ClientsList";
import Dashboard from "./components/Dashboard";
import { useBookings } from "./hooks/useBookings";
import { useClients } from "./hooks/useClients";
import type { ClientListItem } from "./lib/clients";
import { usePlans } from "./hooks/usePlans";
import { useSharedListSync } from "./hooks/useSharedListSync";
import { isTextField } from "./hooks/useKeyboardViewport";
import { logEvent } from "./lib/events";
import { loadViewState, saveViewState } from "./lib/viewState";
import PinGate from "./components/PinGate";
import * as portalApi from "./lib/clientPortal";
import * as trainerApi from "./lib/trainer";
import SplashScreen from "./components/SplashScreen";
import type { AccessCache, SelfClient } from "./lib/clientPortal";
import TrainerPickScreen from "./components/TrainerPickScreen";
import type { Sub } from "./components/ClientProfile";
import { clearSlotDrafts, draftPrefix, writeSlotDraft } from "./lib/slotDrafts";
import type { PickClient } from "./components/ClientPickModal";
import { confirmEmptyMembership } from "./lib/clients";
import { finishOrQueue, finishSummary } from "./lib/finishWorkout";
import { celebrate, statsOf } from "./lib/celebrate";
import { ActiveWorkoutProvider, useActiveWorkout, type GroupClient } from "./hooks/useActiveWorkout";
import { urlToView, viewToUrl, type ViewLike } from "./lib/viewUrl";
import { useHistoryNav } from "./hooks/useHistoryNav";
import { useSwipeBack } from "./hooks/useSwipeBack";
import { lazyRetry } from "./lib/lazy";
import { ScreenSkeleton } from "./components/Skeleton";
import { setAnalyticsContext } from "./lib/events";
import RepsMark from "./components/RepsMark";
import { TIER_NAMES, fetchMySub, lastMySub, type Tier } from "./lib/subscription";
import { cached, onRevalidate, peekCache, setCacheOwner, signOutAndForget, staleAtOf } from "./lib/offlineCache";
import { isNetworkError } from "./lib/outbox";
import { assistantConnectedCached } from "./lib/assistant";

// Разделы и окна грузятся при первом открытии (см. lib/lazy) — главная и список
// подопечных остаются в основном файле, чтобы первый экран открывался сразу.
const PlanEditor = lazyRetry(() => import("./components/PlanEditor"));
const PlansOverview = lazyRetry(() => import("./components/PlansOverview"));
const MeTab = lazyRetry(() => import("./components/MeTab"));
const FinanceView = lazyRetry(() => import("./components/FinanceView"));
const ClientProfile = lazyRetry(() => import("./components/ClientProfile"));
const CalendarView = lazyRetry(() => import("./components/CalendarView"));
const ClientPortal = lazyRetry(() => import("./components/ClientPortal"));
const SearchOverlay = lazyRetry(() => import("./components/SearchOverlay"));
const SubscriptionModal = lazyRetry(() => import("./components/SubscriptionModal"));
const BackupModal = lazyRetry(() => import("./components/BackupModal"));
const TrashModal = lazyRetry(() => import("./components/TrashModal"));
const TrainerProfile = lazyRetry(() => import("./components/TrainerProfile"));
const SessionModal = lazyRetry(() => import("./components/SessionModal"));
const GroupSessionModal = lazyRetry(() => import("./components/GroupSessionModal"));
const PinSettingsModal = lazyRetry(() => import("./components/PinSettingsModal"));
const AssistantChat = lazyRetry(() => import("./components/AssistantChat"));
// Редкие экраны до входа в данные: документ по ссылке #/legal/… и согласие (раз на версию документов)
const LegalPage = lazyRetry(() => import("./components/LegalDoc").then((m) => ({ default: m.LegalPage })));
const ConsentGate = lazyRetry(() => import("./components/ConsentGate"));

type View = { kind: "dashboard" } | { kind: "clients"; newForm?: boolean } | { kind: "calendar"; newBooking?: boolean; newBookingClientId?: string; openOccurrence?: { id: string; occDate: string } } | { kind: "plans"; newPlan?: boolean } | { kind: "client"; clientId: string; sub?: Sub } | { kind: "plan"; planId: string; clientId: string; from?: "plans" | "me" } | { kind: "trainerProfile" } | { kind: "me"; meAction?: "food" | "workout" | "measure" } | { kind: "finance" };
type TabKind = "dashboard" | "plans" | "clients" | "calendar" | "me" | "trainerProfile";
const TAB_DEFS: Record<TabKind, { label: string; icon: typeof Users }> = {
  dashboard: { label: "Главная", icon: Home },
  clients: { label: "Клиенты", icon: Users },
  plans: { label: "Планы", icon: ClipboardList },
  calendar: { label: "Календарь", icon: CalendarDays },
  me: { label: "Я", icon: UserRound },
  trainerProfile: { label: "Профиль", icon: User },
};
const DEFAULT_TAB_ORDER: TabKind[] = ["dashboard", "clients", "plans", "calendar", "me", "trainerProfile"];
const RECENT_KEY = "reps-recent-clients-v1";
const PINNED_KEY = "reps-pinned-clients-v1";
// Задан ли PIN по сохранённой проверке доступа (форматы прежних версий — см. cachedAccessPin)
const cachedHasPin = (): boolean => {
  const a = peekCache<AccessCache>("access")?.data;
  return a ? portalApi.cachedAccessPin(a) : false;
};
const RECENT_MAX = 8;
// B10: недавние и закреплённые подопечные — личная настройка устройства,
// та же схема, что у порядка вкладок: localStorage, без бэкенда.
const loadIds = (key: string): string[] => {
  const saved = readJson<unknown>(key, null);
  if (Array.isArray(saved)) return saved.filter((x) => typeof x === "string");
  return [];
};
const saveIds = (key: string, ids: string[]) => { writeJson(key, ids); };

const TAB_ORDER_KEY = "reps-tab-order-v1";
const TAB_HIDDEN_KEY = "reps-tab-hidden-v1";
// ponytail: порядок и видимость вкладок — личная настройка устройства, храним в localStorage, без бэкенда
const loadTabOrder = (): TabKind[] => {
  const saved = readJson<TabKind[] | null>(TAB_ORDER_KEY, null);
  if (!Array.isArray(saved)) return DEFAULT_TAB_ORDER;
  // Свой порядок сохраняем; новые вкладки (например, «Я») встают перед «Профилем»
  const known = saved.filter((k, i) => DEFAULT_TAB_ORDER.includes(k) && saved.indexOf(k) === i && k !== "trainerProfile");
  const added = DEFAULT_TAB_ORDER.filter((k) => !known.includes(k) && k !== "trainerProfile");
  return [...known, ...added, "trainerProfile"];
};
const loadHiddenTabs = (): TabKind[] => {
  const saved = readJson<TabKind[] | null>(TAB_HIDDEN_KEY, null);
  if (saved) return saved.filter((k) => DEFAULT_TAB_ORDER.includes(k));
  return [];
};

// Вошёл по ссылке-приглашению, а пароль ещё не задал: флаг на телефоне по uid — перезагрузка
// или закрытие приложения экран пароля не обходят. Снимается после сохранения пароля.
const pwKey = (uid: string) => `reps-must-set-password-${uid}`;
const mustSetPassword = (uid: string) => { try { return localStorage.getItem(pwKey(uid)) === "1"; } catch { return false; } };
const setMustSetPassword = (uid: string, on: boolean) => { try { if (on) localStorage.setItem(pwKey(uid), "1"); else localStorage.removeItem(pwKey(uid)); } catch { /* приватный режим */ } };
// Приглашение обработано (или битое) — убираем токен из адреса, чтобы не открыть его снова
const clearInviteUrl = () => history.replaceState(history.state, "", "#/");

/** Ссылка тренера #/invite?token_hash=… — вход только по кнопке: превью мессенджера ссылку не «потратит» */
function InviteScreen({ tokenHash, onVerified, onCancel }: { tokenHash: string; onVerified: () => void; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const go = async () => {
    setBusy(true);
    const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: "recovery" });
    setBusy(false);
    if (error || !data.user) {
      console.warn("[App] verifyOtp:", error);
      // Без сети ссылка ещё жива — даём повторить, а не пугаем «устарела»
      if (error && isNetworkError(error)) { notify("Нет интернета. Проверь подключение и попробуй ещё раз"); return; }
      clearInviteUrl(); setFailed(true); return;
    }
    setMustSetPassword(data.user.id, true);
    clearInviteUrl();
    onVerified();
  };
  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex items-center justify-center px-4">
      <div className="w-full max-w-sm space-y-4 text-center">
        <div className="flex justify-center"><RepsMark size={56} /></div>
        <h1 className="text-2xl font-extrabold tracking-tight">Вход в Reps</h1>
        {failed ? (
          <>
            <p role="alert" className="text-sm text-zinc-400">Ссылка устарела — попроси тренера выслать новую.</p>
            <button onClick={onCancel} className="w-full bg-zinc-800 text-zinc-100 font-semibold rounded-xl py-2.5">Ко входу</button>
          </>
        ) : (
          <>
            <p className="text-sm text-zinc-400">Нажми «Продолжить», чтобы задать свой пароль.</p>
            <button onClick={go} disabled={busy} className="w-full bg-lime-400 text-zinc-950 font-semibold rounded-xl py-2.5 disabled:opacity-50">
              {busy ? "Проверяем ссылку..." : "Продолжить"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function PasswordResetScreen({ onDone }: { onDone: () => void }) {
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pw.length < 8) { setMsg("Минимум 8 символов"); return; }
    if (pw !== pw2) { setMsg("Пароли не совпадают"); return; }
    setBusy(true);
    const { data, error } = await supabase.auth.updateUser({ password: pw });
    if (error) { setMsg(humanError(error, "Не удалось сменить пароль. Попробуй ещё раз")); setBusy(false); return; }
    setMustSetPassword(data.user.id, false);
    setMsg("Пароль сохранён — входим");
    setTimeout(onDone, 1200);
    setBusy(false);
  };

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex items-center justify-center px-4">
      <div className="w-full max-w-sm space-y-4">
        <div className="flex justify-center"><RepsMark size={56} /></div>
        <h1 className="text-2xl font-extrabold tracking-tight text-center">reps</h1>
        <p className="text-sm text-zinc-400 text-center">Придумай пароль для входа. Дальше будешь входить по почте и этому паролю.</p>
        <form onSubmit={submit} className="space-y-3">
          <input type="password" required value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Пароль" autoComplete="new-password" className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm outline-none focus:ring-1 focus:ring-lime-400/40" />
          <input type="password" required value={pw2} onChange={(e) => setPw2(e.target.value)} placeholder="Повтори пароль" autoComplete="new-password" className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm outline-none focus:ring-1 focus:ring-lime-400/40" />
          <button disabled={busy} type="submit" className="w-full bg-lime-400 text-zinc-950 font-semibold rounded-xl py-2.5 disabled:opacity-50">
            {busy ? "Сохранение..." : "Сохранить пароль"}
          </button>
        </form>
        {msg && <p className="text-xs text-center text-cyan-400">{msg}</p>}
      </div>
    </div>
  );
}

// ponytail: навигация — простой стейт-стек без роутера, пока приложение состоит из 3 экранов

/**
 * Д3: активная тренировка рендерится здесь, вне переключателя экранов, поэтому
 * свёрнутая плашка висит внизу поверх всего и открывается с любого экрана.
 * Раньше SessionModal жил внутри PlanEditor и исчезал при уходе с экрана плана.
 */
function ActiveWorkoutHost({ trainerId, accent, bookingsHook, reloadClients, clients }: { trainerId: string; accent: string; bookingsHook: ReturnType<typeof useBookings>; reloadClients: () => void; clients: ClientListItem[] }) {
  const { active, stop, replace } = useActiveWorkout();
  // Аватарки для свёрнутой тренировки — из общего списка подопечных
  const person = (id: string) => clients.find((c) => c.id === id);
  // «+ подопечный»: все, кого ещё нет в тренировке
  const candidatesExcept = (ids: string[]): PickClient[] => clients.filter((c) => !ids.includes(c.id))
    .map((c) => ({ id: c.id, name: c.name, color: c.color, avatarUrl: c.avatarUrl, remaining: c.remaining }));
  const asGroupClient = (c: PickClient): GroupClient => ({ id: c.id, name: c.name, color: c.color, remaining: c.remaining ?? null });
  // Совместная: кто уже записан — чтобы отметить запись календаря, когда завершат все
  const finished = useRef<Set<string>>(new Set());
  if (!active) return null;
  if (active.kind === "group") {
    const g = active;
    const close = () => { clearSlotDrafts(g.id, g.clients.map((c) => c.id)); finished.current = new Set(); stop(); };
    return (
      <div style={{ "--accent": accent } as React.CSSProperties}>
        <GroupSessionModal key={g.id} groupId={g.id} trainerId={trainerId} clients={g.clients.map((c) => ({ ...c, avatarUrl: person(c.id)?.avatarUrl }))} onClose={close}
          addCandidates={candidatesExcept(g.clients.map((c) => c.id))}
          onAddClient={async (c) => { if (await confirmEmptyMembership([c])) replace({ ...g, clients: [...g.clients, asGroupClient(c)] }); }}
          onClientFinished={async (clientId) => {
            finished.current.add(clientId);
            reloadClients();
            const b = g.booking;
            if (!b || !b.clientIds.every((id) => finished.current.has(id))) return;
            // Все из записи календаря завершили — запись проведена
            try {
              if (b.isOccurrence) {
                const base = bookingsHook.bookings.find((x) => x.id === b.id);
                if (base) await bookingsHook.doneOccurrence(base, b.occDate);
              } else {
                await bookingsHook.updateBooking(b.id, { status: "done" }, b.clientIds);
              }
            } catch (e) { console.error("[ActiveWorkoutHost] отметка записи:", e); }
          }} />
      </div>
    );
  }
  // Акцент задаётся на контейнере приложения, а этот хост рендерится вне его —
  // без своей переменной тренер с нестандартным цветом увидел бы цвет по умолчанию.
  return (
    <div style={{ "--accent": accent } as React.CSSProperties}>
    <SessionModal
      key={active.day.id}
      day={active.day}
      planId={active.planId}
      trainerId={trainerId}
      who={{ name: active.clientName, avatarUrl: person(active.clientId)?.avatarUrl, color: person(active.clientId)?.color }}
      // Своя тренировка тренера (вкладка «Я») в общий список не входит — туда не добавляем
      addCandidates={person(active.clientId) ? candidatesExcept([active.clientId]) : undefined}
      onAddClient={person(active.clientId) ? async (c, snap) => {
        if (!(await confirmEmptyMembership([c]))) return false;
        // Одиночная → совместная: введённое переносим в черновик слота первого подопечного,
        // он откроется на том же плане и дне с теми же отметками
        const gid = String(Date.now()), me = person(active.clientId)!;
        writeSlotDraft(gid, active.clientId, { planId: active.planId, dayId: active.day.id, ...snap, finished: false });
        // И порядок с заменами упражнений (useLiveDay): одиночная хранит их у дня, слот — у себя
        const live = readJson<unknown>(`th-tsess-${active.day.id}-day`, null);
        if (live) writeJson(`${draftPrefix(gid, active.clientId)}-${active.day.id}-day`, live);
        replace({ kind: "group", id: gid, clients: [asGroupClient({ id: me.id, name: me.name, color: me.color, remaining: me.remaining }), asGroupClient(c)] });
        return true;
      } : undefined}
      onFinish={async (metrics, note, session, planPatch) => {
        const r = await finishOrQueue({
          trainerId, clientId: active.clientId, planId: active.planId,
          day: active.day, metrics, note, session, booking: active.booking, planPatch,
        });
        // Разбор путей 4.2: записано ли и списано ли. Ушла в очередь — об этом уже сказала очередь.
        // Этап 12: удачное завершение — экран-итог; проблема со списанием — по-прежнему сообщение
        if (r.queued) return;
        if (r.skipped === "error") notify(finishSummary(r), "error");
        else celebrate({ ...statsOf(session), title: "Тренировка записана", sub: [active.clientName, active.day.name, finishSummary(r).replace(/^Тренировка записана(?:[,:]|\s·)?\s*/, "")].filter(Boolean).join(" · ") });
      }}
      onClose={stop}
    />
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  // Пришли по ссылке-приглашению или «Забыли пароль» — сначала задать пароль (до согласия и PIN)
  const [isRecovery, setIsRecovery] = useState(authLinkFromUrl.recovery);
  // Токен из ссылки-приглашения тренера (#/invite) — пока не нажали «Продолжить»
  const [inviteToken, setInviteToken] = useState(authLinkFromUrl.invite);
  // Н1: экран живёт в history — работают свайп, кнопка «назад» Android и браузера
  // А3: разовая уборка хранилища при старте — брошенные черновики тренировок копились
  // без ограничения и были причиной переполнения квоты, из-за которого запись молча падала.
  useEffect(() => { cleanupStorage(); }, []);
  // Ссылка для входа уже использована или устарела — supabase молча открывает экран входа, объясняем
  useEffect(() => { if (authLinkFromUrl.error) notify("Ссылка для входа устарела или уже использована. Попроси тренера выслать новую — или войди с паролем, если уже задал его.", "error"); }, []);
  // Документы по адресу #/legal/… открываются всем, в том числе без входа (ссылка для магазинов и сайта)
  const [legalSlug, closeLegal] = useLegalRoute();
  const { view, push: setView, replace: replaceView, back: goBack } = useHistoryNav<View>(
    { kind: "dashboard" },
    (v) => viewToUrl(v as ViewLike),
    (h) => urlToView(h) as View,
  );
  // Разовые флаги («открыть форму записи / плана / подопечного», «открыть запись»)
  // экран забирает при открытии, а мы сразу стираем их из истории. Иначе «назад» на
  // этот экран открывал форму снова, а повторное «+» на том же экране не срабатывало.
  // Эффекты дочерних экранов выполняются раньше этого — флаг они успевают получить.
  useEffect(() => {
    const v = view as Record<string, unknown>;
    if (!v.newForm && !v.newBooking && !v.newBookingClientId && !v.newPlan && !v.openOccurrence && !v.meAction) return;
    const { newForm: _f, newBooking: _b, newBookingClientId: _c, newPlan: _p, openOccurrence: _o, meAction: _m, ...rest } = v;
    replaceView(rest as View);
  }, [view, replaceView]);
  // П. 60: все карточки этого входа (у разных тренеров). undefined — ещё не знаем, [] — нет (или вход тренера)
  const [selfClients, setSelfClients] = useState<SelfClient[] | undefined>(undefined);
  // Чья карточка открыта, если их несколько: выбор запоминается на телефоне (lib/clientPortal)
  const [pickedCard, setPickedCard] = useState("");
  const selfClient = selfClients === undefined ? undefined
    : (selfClients.length === 1 ? selfClients[0] : selfClients.find((c) => c.id === pickedCard)) ?? null;
  // Экран согласия: undefined — ещё проверяем журнал, true — нужно подтвердить документы
  const [consentGate, setConsentGate] = useState<boolean | undefined>(undefined);
  const [isTrainer, setIsTrainer] = useState<boolean | undefined>(undefined);
  // Чей PIN-экран пройден (или PIN не задан) — id пользователя, чтобы смена входа сбрасывала сама
  const [pinPassedId, setPinPassedId] = useState("");
  // Задан ли PIN тренера — приходит вместе с проверкой доступа: undefined — ещё не знаем
  const [trainerPin, setTrainerPin] = useState<boolean | undefined>(undefined);
  // B17: общие данные грузим один раз здесь, а не в каждой вкладке заново.
  // Хуки обязаны вызываться до ранних return ниже, поэтому пустой id = «пока не грузим».
  // Обработку данных начинаем только после согласия с документами и PIN-экрана.
  const dataTrainerId = isTrainer && session && consentGate === false && pinPassedId === session.user.id ? session.user.id : "";
  const bookingsHook = useBookings(dataTrainerId);
  const { clients, reload: reloadClients } = useClients(dataTrainerId);
  const { plans: allPlans, reload: reloadPlans } = usePlans(dataTrainerId);
  const [showSearch, setShowSearch] = useState(false);
  const [showAssistant, setShowAssistant] = useState(false);
  // Помощник после первого открытия не размонтируется — прячется, сохраняя переписку
  const [assistantMounted, setAssistantMounted] = useState(false);
  const openAssistant = () => { logEvent(dataTrainerId, "view", "assistant"); setAssistantMounted(true); setShowAssistant(true); };
  const [showBackup, setShowBackup] = useState(false);
  const [showPinSettings, setShowPinSettings] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [showSubscription, setShowSubscription] = useState(false);
  // Тариф для значка в шапке: сразу последний известный, потом свежий с сервера (и после окна подписки)
  const [myTier, setMyTier] = useState<Tier>("start");
  useEffect(() => {
    if (!dataTrainerId) return;
    let alive = true;
    setMyTier(lastMySub(dataTrainerId)?.tier ?? "start");
    fetchMySub(dataTrainerId).then((s) => { if (alive && s) setMyTier(s.tier); });
    return () => { alive = false; };
  }, [dataTrainerId, showSubscription]);
  const [trainerName, setTrainerName] = useState("");
  const [trainerAvatar, setTrainerAvatar] = useState("");
  const [trainerAccent, setTrainerAccent] = useState("#c6ff3d");
  // Пишется через writeJson (в кавычках), поэтому и читаем через readJson — раньше
  // getItem возвращал '"light"', сравнение с "light" не проходило, и после
  // перезагрузки светлая тема слетала на тёмную.
  const [themeMode, setThemeMode] = useState<"dark" | "light">(
    () => (readJson<string>("reps-theme-v1", "dark") === "light" ? "light" : "dark")
  );
  // Порядок вкладок нижней панели; меняется стрелками в профиле тренера (раньше — перетаскиванием плиток)
  const [tabOrder, setTabOrder] = useState<TabKind[]>(loadTabOrder);
  const [hiddenTabs, setHiddenTabs] = useState<TabKind[]>(loadHiddenTabs);
  const [splash, setSplash] = useState(true);
  const [showFab, setShowFab] = useState(false);
  const [recentIds, setRecentIds] = useState<string[]>(loadIds(RECENT_KEY));
  const [pinnedIds, setPinnedIds] = useState<string[]>(loadIds(PINNED_KEY));
  // B01 (сокращённый): чип «с кем сейчас работаю» в шапке. Только подсказка и возврат —
  // разделы по нему НЕ фильтруются. Скрытый фильтр, меняющий содержимое экранов, — это
  // ровно та ловушка, от которой отказались в B12 с режимом «Архив».
  const [ctxClientId, setCtxClientId] = useState<string | null>(() => loadViewState<string | null>("ctx-client", null));
  const setContext = (id: string | null) => { setCtxClientId(id); saveViewState("ctx-client", id); };
  // Единая точка открытия карточки — здесь же копится история недавних.
  // B16: единственная обёртка над навигацией — все переходы идут через setView,
  // поэтому логируем здесь, а не расставляем вызовы по экранам.
  const go = (v: View) => { logEvent(dataTrainerId, "view", v.kind); setView(v); };
  // Н1: на дашборде возвращаться некуда — жест там выключен, чтобы не уводить из приложения
  const swipeDx = useSwipeBack(view.kind !== "dashboard", goBack);
  const openClient = (clientId: string, sub?: Sub) => {
    setRecentIds((prev) => { const next = [clientId, ...prev.filter((id) => id !== clientId)].slice(0, RECENT_MAX); saveIds(RECENT_KEY, next); return next; });
    logEvent(dataTrainerId, "open_client", "client", { clientId });
    setContext(clientId);
    setView({ kind: "client", clientId, sub });
  };
  const togglePinned = (clientId: string) => {
    setPinnedIds((prev) => { const next = prev.includes(clientId) ? prev.filter((id) => id !== clientId) : [clientId, ...prev]; saveIds(PINNED_KEY, next); return next; });
  };
  // Сдвиг раздела на одну позицию среди настраиваемых (без «Главной» и профиля)
  const moveTab = (kind: TabKind, dir: -1 | 1) => {
    const list: TabKind[] = tabOrder.filter((k) => k !== "dashboard" && k !== "trainerProfile");
    const other = list[list.indexOf(kind) + dir];
    if (!list.includes(kind) || !other) return;
    const next = tabOrder.map((k) => (k === kind ? other : k === other ? kind : k));
    setTabOrder(next);
    writeJson(TAB_ORDER_KEY, next);
  };
  const toggleTabVisible = (kind: TabKind) => {
    const isHidden = hiddenTabs.includes(kind);
    if (!isHidden && hiddenTabs.length >= tabOrder.length - 1) return; // хотя бы одна вкладка должна остаться видимой
    const next = isHidden ? hiddenTabs.filter((k) => k !== kind) : [...hiddenTabs, kind];
    setHiddenTabs(next);
    writeJson(TAB_HIDDEN_KEY, next);
  };

  useEffect(() => {
    // Кэш для зала (lib/offlineCache) принадлежит вошедшему: выход или другой вход удаляет чужой
    const apply = (s: Session | null) => {
      setCacheOwner(s?.user.id ?? "");
      // Тот же вход тем же токеном — прежний объект, чтобы не перезапускать проверку доступа.
      // user сравниваем целиком: после USER_UPDATED токен тот же, а данные пользователя новые.
      setSession((prev) => (prev && s && prev.access_token === s.access_token && JSON.stringify(prev.user) === JSON.stringify(s.user) ? prev : s));
    };
    // Без сети истёкший токен не обновить: supabase секунд 25 пытается и отвечает
    // «не вошёл», хотя вход лежит на телефоне. Берём сохранённый — данные тогда из кэша,
    // а токен обновится сам, когда вернётся сеть.
    const stored = () => readJson<Session | null>((supabase.auth as unknown as { storageKey: string }).storageKey, null);
    if (!navigator.onLine && stored()?.user) { apply(stored()); setLoading(false); }
    // Сеть «есть», но висит: обновление истёкшего токена тянется до полминуты — через 4 с
    // открываем сохранённый вход, ответ supabase применится, когда придёт
    const slow = setTimeout(() => { if (stored()?.user) { apply(stored()); setLoading(false); } }, 4000);
    supabase.auth.getSession().then(({ data, error }) => {
      clearTimeout(slow);
      // Ссылка не дала входа (токен отклонён) — после обычного входа экран пароля не нужен
      if (!data.session) setIsRecovery(false);
      apply(data.session ?? (error && isNetworkError(error) && stored()?.user ? stored() : null));
      setLoading(false);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      if (event === "PASSWORD_RECOVERY") setIsRecovery(true);
      // Пустой стартовый ответ без сети — не выход: сессию выше уже решил getSession
      if (event === "INITIAL_SESSION" && !s) return;
      apply(s);
    });
    return () => { clearTimeout(slow); sub.subscription.unsubscribe(); };
  }, []);

  // После входа проверяем, относится ли текущий вход к клиенту (подопечному) — тогда показываем ClientPortal
  // вместо экранов тренера. Карточку ко входу привязывает только register-client («Отправить доступ»);
  // привязки по совпавшему email при входе больше нет (аудит 30.10, п.1). Нет карточки и это не
  // аккаунт тренера — показываем экран "нет доступа" вместо пустого тренерского интерфейса.
  // Номер проверки: поздний ответ прежнего входа (после выхода или смены аккаунта) не применяем
  const accessReq = useRef(0);
  // Проверка доступа не удалась: offline — нет сети и нет сохранённой роли (первый вход), error — прочее
  const [accessError, setAccessError] = useState<"" | "offline" | "error">("");
  const checkAccess = async (uid: string) => {
    const req = ++accessReq.current;
    setAccessError("");
    // Роль и PIN запоминаются на телефоне (lib/offlineCache): без сети вход открывается с ними
    let trainerConsent: Promise<boolean> = Promise.resolve(false);
    try {
      // pin — хэш из кэша старой версии (до 30.10): по нему только узнаём, был ли PIN задан
      const access = await cached<AccessCache>("access", async () => {
        // Тренера проверяем первым — если аккаунт тренерский, карточка клиента с тем же входом не перехватит вход.
        // Задан ли PIN и журнал согласий читаем параллельно — при старте на два ожидания меньше.
        const trainerQ = Promise.resolve(supabase.from("trainers").select("id").eq("id", uid).maybeSingle());
        // Сбой has_my_pin (503, таймаут, нет функции) вход не ломает: берём сохранённое, иначе «PIN не задан»
        const pinQ = Promise.resolve(supabase.rpc("has_my_pin"))
          .then(({ data, error }) => { if (error) throw error; return !!data; })
          .catch((e) => { console.warn("[App] has_my_pin:", e); return cachedHasPin(); });
        trainerConsent = needsConsent(uid, trainerQ.then(({ data }) => (data ? "trainer" : null)));
        const { data: trainerRow, error: trainerErr } = await trainerQ;
        if (trainerErr) throw trainerErr;
        if (trainerRow) return { trainer: true, hasPin: await pinQ };
        const selves = await portalApi.fetchSelfClients(uid);
        return { trainer: false, hasPin: await pinQ, selves };
      });
      // Из сохранённого — согласие не спрашиваем (без сети needsConsent тоже не блокирует вход)
      const gate = await trainerConsent;
      if (req !== accessReq.current) return;
      if (access.trainer) { setTrainerPin(portalApi.cachedAccessPin(access)); setConsentGate(gate); setIsTrainer(true); setSelfClients([]); }
      else {
        const hasPin = portalApi.cachedAccessPin(access);
        setPickedCard(portalApi.loadPickedCard(uid));
        setSelfClients(portalApi.cachedSelves(access).map((c) => ({ ...c, hasPin })));
        setIsTrainer(false);
      }
    } catch (e) {
      if (req !== accessReq.current) return;
      console.error("[App] checkAccess:", e);
      setAccessError(isNetworkError(e) ? "offline" : "error");
    }
  };
  useEffect(() => {
    if (!session) { accessReq.current++; setAccessError(""); setSelfClients(undefined); setPickedCard(""); setIsTrainer(undefined); setTrainerPin(undefined); setPinPassedId(""); return; }
    checkAccess(session.user.id);
  }, [session]);
  // Роль и PIN были взяты с телефона — перечитываем вместе с остальным (lib/offlineCache onRevalidate)
  useEffect(() => {
    if (!session) return;
    return onRevalidate(() => { if (staleAtOf("access") !== null) checkAccess(session.user.id); });
  }, [session]); // eslint-disable-line react-hooks/exhaustive-deps
  // Экран «Нет интернета» сам повторяет проверку, когда сеть вернулась
  useEffect(() => {
    if (accessError !== "offline" || !session) return;
    const retry = () => checkAccess(session.user.id);
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [accessError, session]); // eslint-disable-line react-hooks/exhaustive-deps

  // Карточка клиента (абонемент/остаток тренировок и т.п.) должна подхватывать правки тренера
  // без перезахода. Раньше — опрос раз в 15 с даже в фоне; теперь: событие UPDATE своей строки
  // clients + перечитывание при возврате в приложение (оно же спасает, если realtime молчит из-за RLS).
  const reloadSelfClient = () => {
    if (!session) return;
    // PIN здесь не перечитываем (срабатывает на каждое изменение во время тренировки) — оставляем известный
    // Перечитываем все карточки: тренер мог удалить свою — тогда откроется выбор или «нет доступа»
    portalApi.fetchSelfClients(session.user.id).then((list) => {
      setSelfClients((prev) => list.map((c) => ({ ...c, hasPin: prev?.[0]?.hasPin })));
      // И в кэш для зала — иначе без сети открылась бы давно закончившаяся «текущая» тренировка
      portalApi.patchCachedSelves(() => list);
    }).catch((e) => console.error("[App] reloadSelfClient:", e));
  };
  const selfClientId = isTrainer === false ? selfClient?.id : undefined;
  useSharedListSync(!!session && !!selfClientId, ["clients"], reloadSelfClient, `portal-self-${selfClientId}`, { clients: `id=eq.${selfClientId}` });
  // Запасной опрос на случай, если подписка молча не работает: только пока приложение на экране.
  // 3 мин — правка тренера всё равно дойдёт за разумное время, а запросов в 12 раз меньше, чем было.
  useEffect(() => {
    if (!session || isTrainer !== false) return;
    const id = setInterval(() => { if (!document.hidden) reloadSelfClient(); }, 180_000);
    return () => clearInterval(id);
  }, [session, isTrainer]); // eslint-disable-line react-hooks/exhaustive-deps

  const consentRole = isTrainer ? "trainer" : selfClients?.length ? "client" : null;
  useEffect(() => {
    if (!session || !consentRole) { setConsentGate(undefined); return; }
    // Тренеру согласие проверяет checkAccess — параллельно с запросом trainers
    if (consentRole === "trainer") return;
    let alive = true;
    needsConsent(session.user.id, consentRole).then((v) => { if (alive) setConsentGate(v); });
    return () => { alive = false; };
  }, [session?.user.id, consentRole]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // Клиента в аналитике выставляет его кабинет — здесь только тренер и выход
    if (isTrainer && session) setAnalyticsContext({ actor: "trainer", trainerId: session.user.id });
    // При выходе сбрасываем шапку — следующий вошедший не увидит чужие имя и аватар
    else if (!session) { setAnalyticsContext(null); setTrainerName(""); setTrainerAvatar(""); setTrainerAccent("#c6ff3d"); }
    // Поздний ответ прежнего тренера (после выхода или смены входа) в шапку не пишем
    let alive = true;
    const load = () => cached("trainer", () => trainerApi.fetchTrainerSelf(dataTrainerId)).then((s) => { if (!alive) return; setTrainerName(s.profile.name); setTrainerAvatar(s.profile.avatarUrl); setTrainerAccent(s.profile.accentColor || "#c6ff3d"); }).catch((e) => { if (!isNetworkError(e)) console.error("[App] fetchTrainerSelf:", e); });
    if (dataTrainerId) load();
    // Шапка с телефона — перечитываем вместе с остальным
    const off = dataTrainerId ? onRevalidate(() => { if (staleAtOf("trainer") !== null) load(); }) : undefined;
    return () => { alive = false; off?.(); };
  }, [isTrainer, session, dataTrainerId]);
  // Высота нижней панели — для того, что прижато к низу экрана вне App (свёрнутая
  // тренировка, плашка «Обновить приложение»): они поднимаются над панелью.
  // Клавиатура открыта = фокус в поле ввода. На iPhone с открытой клавиатурой fixed-панель
  // не держится внизу: уезжает вместе со страницей и висит над клавиатурой. Поэтому на
  // время ввода прячем её, как это делают нативные приложения.
  const [kbOpen, setKbOpen] = useState(false);
  useEffect(() => {
    const onIn = () => setKbOpen(isTextField(document.activeElement));
    // Фокус может сразу перейти в соседнее поле — проверяем уже после этого
    const onOut = () => setTimeout(onIn, 50);
    document.addEventListener("focusin", onIn);
    document.addEventListener("focusout", onOut);
    return () => { document.removeEventListener("focusin", onIn); document.removeEventListener("focusout", onOut); };
  }, []);
  const showTabbar = !!(session && isTrainer) && !kbOpen;
  useEffect(() => {
    if (!showTabbar) return;
    document.documentElement.style.setProperty("--tabbar-h", "calc(4rem + env(safe-area-inset-bottom))");
    return () => { document.documentElement.style.removeProperty("--tabbar-h"); };
  }, [showTabbar]);
  useEffect(() => {
    document.documentElement.classList.toggle("light-theme", themeMode === "light");
    writeJson("reps-theme-v1", themeMode);
  }, [themeMode]);

  if (legalSlug) return <Suspense fallback={<div className="min-h-screen bg-zinc-950" />}><LegalPage slug={legalSlug} onClose={closeLegal} /></Suspense>;
  if (loading) return (<>{splash && <SplashScreen onDone={() => setSplash(false)} ready={false} />}<div className="min-h-screen bg-zinc-950" /></>);
  if (inviteToken) return <InviteScreen tokenHash={inviteToken} onVerified={() => { setInviteToken(""); setIsRecovery(true); }} onCancel={() => setInviteToken("")} />;
  if (!session) return <AuthScreen />;

  if (isRecovery || mustSetPassword(session.user.id)) return <PasswordResetScreen onDone={() => setIsRecovery(false)} />;
  // Вместо вечной заставки: без сети и без сохранённого входа — объясняем; прочая ошибка — повтор
  if (accessError) {
    return (
      <div className="min-h-screen bg-zinc-950 text-zinc-100 flex items-center justify-center px-4">
        <div role="alert" className="max-w-sm text-center space-y-3">
          <p className="text-lg font-semibold">{accessError === "offline" ? "Нет интернета" : "Не удалось открыть аккаунт"}</p>
          <p className="text-sm text-zinc-500">
            {accessError === "offline"
              ? "Чтобы открыть приложение, нужна сеть. После этого оно будет открываться и без неё."
              : "Сервер не ответил как нужно. Попробуй ещё раз через минуту."}
          </p>
          <div className="flex gap-2 justify-center pt-1">
            <button onClick={() => checkAccess(session.user.id)} className="bg-lime-400 text-zinc-950 font-semibold rounded-xl px-3 py-2 text-sm hover:bg-lime-300 transition">Повторить</button>
            {/* Без сети supabase выйти не даёт (выход идёт через сервер) — кнопку не показываем */}
            {accessError === "error" && <button onClick={() => signOutAndForget()} className="text-sm text-zinc-500 hover:text-zinc-300 px-3 py-2">Выйти</button>}
          </div>
        </div>
      </div>
    );
  }
  if (selfClient === undefined || isTrainer === undefined || (consentRole && consentGate === undefined)) return (<>{splash && <SplashScreen onDone={() => setSplash(false)} ready={false} />}<div className="min-h-screen bg-zinc-950" /></>);
  if (consentRole && consentGate) return <Suspense fallback={<div className="min-h-screen bg-zinc-950" />}><ConsentGate role={consentRole} onDone={() => setConsentGate(false)} /></Suspense>;

  if (!isTrainer && selfClients?.length) {
    const uid = session.user.id;
    const pick = (id: string) => { portalApi.savePickedCard(uid, id); setPickedCard(id); };
    return (
      // PIN — на вход, а не на карточку: из проверки доступа (и из кэша без сети); неизвестен — PinGate спросит сеть.
      // Выбор тренера — за PIN-экраном: на общем телефоне чужой не увидит, у кого ты занимаешься
      <PinGate id={uid} hasPin={selfClients[0].hasPin}>
        {selfClient ? (
          <div className="min-h-screen bg-zinc-950 text-zinc-100 px-3 sm:px-4 pt-[calc(env(safe-area-inset-top)+1rem)] sm:pt-[calc(env(safe-area-inset-top)+1.5rem)] pb-4 sm:pb-6">
            <Suspense fallback={<ScreenSkeleton />}>
              <ClientPortal key={selfClient.id} client={selfClient} onSwitchTrainer={selfClients.length > 1 ? () => pick("") : undefined} />
            </Suspense>
          </div>
        ) : <TrainerPickScreen cards={selfClients} onPick={pick} />}
      </PinGate>
    );
  }

  if (!isTrainer) {
    return (
      <div className="min-h-screen bg-zinc-950 text-zinc-100 flex items-center justify-center px-4">
        <div className="max-w-sm text-center space-y-3">
          <p className="text-lg font-semibold">Нет доступа к аккаунту</p>
          <p className="text-sm text-zinc-500">
            Вход выполнен ({session.user.email}), но карточка клиента не найдена. Уточни у тренера, что в твоей карточке указан именно этот email для входа.
          </p>
          <div className="flex gap-2 justify-center pt-1">
            <button onClick={() => checkAccess(session.user.id)} className="bg-lime-400 text-zinc-950 font-semibold rounded-xl px-3 py-2 text-sm hover:bg-lime-300 transition">Повторить</button>
            <button onClick={() => signOutAndForget()} className="text-sm text-zinc-500 hover:text-zinc-300 px-3 py-2">Выйти</button>
          </div>
        </div>
      </div>
    );
  }

  // B05: ряд недавних отдаём дашборду слотом — по новому порядку он стоит
  // между «Требует внимания» и деньгами, то есть внутри дашборда. Данные и логика
  // закрепления при этом остаются здесь.
        {/* B10: недавние и закреплённые подопечные. Под плитками — плитки остаются
            основной навигацией. Ряд появляется только при наличии истории, поэтому
            на чистом аккаунте первый экран не растёт. Id удалённых клиентов отсеиваются. */}
  const recentRow = (() => {
          const byId = new Map((clients ?? []).map((c) => [c.id, c]));
          const ordered = [...pinnedIds, ...recentIds.filter((id) => !pinnedIds.includes(id))]
            .map((id) => byId.get(id)).filter(Boolean).slice(0, RECENT_MAX) as NonNullable<ReturnType<typeof byId.get>>[];
          if (!ordered.length) return null;
          return (
            <div>
              <h2 className="text-[17px] font-bold mb-2">Недавние</h2>
              <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
                {ordered.map((c) => (
                  <button
                    key={c.id}
                    onClick={() => openClient(c.id)}
                    title={c.name}
                    className="flex flex-col items-center gap-1 shrink-0 w-14 group"
                  >
                    <span className="relative">
                      {c.avatarUrl
                        ? <img src={c.avatarUrl} alt="" className="w-10 h-10 rounded-full object-cover border-2 transition" style={{ borderColor: c.color }} />
                        : <span className="w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold text-zinc-950 transition" style={{ background: c.color }}>{c.name[0]?.toUpperCase()}</span>}
                      {pinnedIds.includes(c.id) && (
                        <span className="absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-zinc-900 border border-zinc-700 flex items-center justify-center">
                          <Pin size={9} className="text-lime-400" />
                        </span>
                      )}
                    </span>
                    <span className="text-[11px] text-zinc-400 truncate w-full text-center leading-tight group-hover:text-zinc-200 transition">{c.name}</span>
                  </button>
                ))}
              </div>
            </div>
          );
  })();

  // Нижняя панель: «Главная» всегда первая, дальше видимые разделы в сохранённом порядке.
  // «+» — круглая кнопка справа над панелью. Профиль — по аватару в шапке, в панель не входит.
  const navItems: TabKind[] = ["dashboard", ...tabOrder.filter((k) => k !== "dashboard" && k !== "trainerProfile" && !hiddenTabs.includes(k))];
  const activeTab: TabKind | null =
    view.kind === "client" ? "clients"
    : view.kind === "plan" ? (view.from === "plans" ? "plans" : view.from === "me" ? "me" : "clients")
    : view.kind === "trainerProfile" ? null
    : view.kind === "finance" ? "dashboard"
    : view.kind;

  return (
    <>
    {splash && <SplashScreen onDone={() => setSplash(false)} ready={!loading && selfClient !== undefined && isTrainer !== undefined && trainerPin !== undefined} />}
    <ActiveWorkoutProvider key={session.user.id} userId={session.user.id}>
    <PinGate id={session.user.id} hasPin={trainerPin} onUnlock={() => setPinPassedId(session.user.id)}>
    <div className="min-h-screen bg-zinc-950 text-zinc-100 px-3 sm:px-4 pt-[calc(env(safe-area-inset-top)+1rem)] sm:pt-[calc(env(safe-area-inset-top)+1.5rem)] pb-[calc(env(safe-area-inset-bottom)+12.5rem)]" style={{ "--accent": trainerAccent } as React.CSSProperties}>
      <div className="max-w-2xl mx-auto space-y-4"
        style={swipeDx ? { transform: `translateX(${swipeDx}px)`, transition: "none" } : { transition: "transform .18s ease-out" }}>
        {/* B30: одна строка вместо двух — логотип вместо надписи «Reps», профиль и подписка
            сразу справа. Меню «⋯» переехало в профиль тренера. */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => go({ kind: "dashboard" })}
            title="На главный экран"
            aria-label="На главный экран"
            className={`shrink-0 rounded-lg p-1 transition ${view.kind === "dashboard" ? "" : "hover:bg-zinc-800"}`}
          >
            <RepsMark size={28} />
          </button>
          {(() => {
            if (!ctxClientId || view.kind === "client") return null;
            const c = (clients ?? []).find((x) => x.id === ctxClientId);
            if (!c) return null;
            const short = c.name.split(" ")[0].slice(0, 12);
            return (
              <span className="flex items-center gap-1 min-w-0 bg-zinc-900 border border-zinc-800 rounded-full pl-1 pr-0.5 py-0.5 shrink">
                <button onClick={() => openClient(c.id)} title={`Вернуться к: ${c.name}`} className="flex items-center gap-1.5 min-w-0 group">
                  {c.avatarUrl
                    ? <img src={c.avatarUrl} alt="" className="w-5 h-5 rounded-full object-cover shrink-0" />
                    : <span className="w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold text-zinc-950 shrink-0" style={{ background: c.color }}>{c.name[0]?.toUpperCase()}</span>}
                  <span className="text-xs text-zinc-300 truncate group-hover:text-zinc-100 transition">{short}</span>
                </button>
                <button onClick={() => setContext(null)} aria-label="Убрать из контекста" title="Убрать" className="p-1 rounded-full text-zinc-600 hover:text-zinc-300 transition shrink-0">
                  <X size={11} />
                </button>
              </span>
            );
          })()}
          <button
            onClick={() => setShowSearch(true)}
            aria-label="Поиск"
            title="Поиск по клиентам и планам"
            className="ml-auto shrink-0 p-2 rounded-lg text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition"
          >
            <Search size={18} />
          </button>
          <button onClick={() => go({ kind: "trainerProfile" })} className="flex items-center gap-2 min-w-0 text-lime-400 font-semibold text-sm hover:text-lime-300 transition">
            {trainerAvatar ? (
              <img src={trainerAvatar} alt="" className="w-7 h-7 rounded-full object-cover border border-zinc-700 shrink-0" />
            ) : (
              <span className="w-7 h-7 rounded-full bg-zinc-800 flex items-center justify-center text-[11px] text-zinc-500 shrink-0">{(trainerName || session.user.email || "?")[0]?.toUpperCase()}</span>
            )}
            <span className="truncate">{trainerName || session.user.email}</span>
          </button>
          <button onClick={() => setShowSubscription(true)} className="flex items-center gap-1 shrink-0 bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-400 text-[11px] font-semibold rounded-full px-2 py-0.5 transition">
            <Sparkles size={10} className="text-lime-400" /> {TIER_NAMES[myTier]}
          </button>
        </div>
        <Suspense fallback={<div className="pt-2"><ScreenSkeleton /></div>}>
        {showSearch && (
          <SearchOverlay
            clients={clients ?? []}
            plans={allPlans ?? []}
            onOpenClient={openClient}
            onOpenPlan={(planId, clientId) => { logEvent(dataTrainerId, "view", "plan"); go({ kind: "plan", planId, clientId, from: "plans" }); }}
            onClose={() => setShowSearch(false)}
          />
        )}
        {assistantMounted && (
          <AssistantChat
            open={showAssistant}
            trainerId={session.user.id}
            clients={clients ?? []}
            plans={allPlans ?? []}
            onClose={() => setShowAssistant(false)}
            onOpenPlan={(planId, clientId) => { logEvent(dataTrainerId, "view", "plan"); go({ kind: "plan", planId, clientId, from: "plans" }); }}
            onChanged={() => { reloadPlans(); bookingsHook.reload(); }}
            onOpenTariffs={() => { setShowAssistant(false); setShowSubscription(true); }}
          />
        )}
        {showBackup && <BackupModal trainerId={session.user.id} onClose={() => setShowBackup(false)} />}
        {showPinSettings && <Suspense fallback={null}><PinSettingsModal onClose={() => setShowPinSettings(false)} onChanged={setTrainerPin} /></Suspense>}
        {showTrash && <TrashModal trainerId={session.user.id} onClose={() => setShowTrash(false)} />}
        {showSubscription && <SubscriptionModal trainerId={session.user.id} onClose={() => setShowSubscription(false)} />}
        {/* Этап 12: новый раздел мягко проявляется (только прозрачность — без сдвига, см. index.css) */}
        <div key={view.kind} className="anim-screen">
        {view.kind === "dashboard" && (
          <Dashboard trainerId={session.user.id} bookings={bookingsHook.bookings} recentSlot={recentRow}
            onFirstStep={(s) => {
              // Доступ выдаётся в карточке клиента (плашка «Выдать доступ» вверху) — открываем список
              if (s === "profile") go({ kind: "trainerProfile" });
              else if (s === "client") go({ kind: "clients", newForm: true });
              else if (s === "plan") go({ kind: "plans", newPlan: true });
              else if (s === "booking") go({ kind: "calendar", newBooking: true });
              else go({ kind: "clients" });
            }} onOpenAssistant={openAssistant} onOpenClient={openClient} onOpenFinance={() => go({ kind: "finance" })} onOpenOccurrence={(id, occDate) => { logEvent(dataTrainerId, "action", "start_workout"); go({ kind: "calendar", openOccurrence: { id, occDate } }); }} />
        )}
        {view.kind === "finance" && (
          <FinanceView trainerId={session.user.id} bookings={bookingsHook.bookings} onOpenClient={openClient} onBack={goBack} />
        )}
        {view.kind === "calendar" && (
          <CalendarView trainerId={session.user.id} bookingsHook={bookingsHook} clients={clients ?? []} reloadClients={reloadClients} openBooking={view.newBooking} newBookingClientId={view.newBookingClientId} openOccurrence={view.openOccurrence} onOpenClient={openClient} onOpenClientPlans={(clientId) => openClient(clientId, "plans")} />
        )}
        {view.kind === "plans" && (
          <PlansOverview trainerId={session.user.id} clients={clients ?? []} plans={allPlans} reloadPlans={reloadPlans} autoFocusNew={view.newPlan} onOpenPlan={(planId, clientId) => { logEvent(dataTrainerId, "view", "plan"); go({ kind: "plan", planId, clientId, from: "plans" }); }} />
        )}
        {view.kind === "clients" && (
          <ClientsList trainerId={session.user.id} clients={clients} reloadClients={reloadClients} openForm={view.newForm} onOpenClient={openClient}
            onBookClient={(cid) => { logEvent(dataTrainerId, "create", "booking", { from: "clients_list" }); go({ kind: "calendar", newBooking: true, newBookingClientId: cid }); }} />
        )}
        {view.kind === "client" && (
          <ClientProfile trainerId={session.user.id} clientId={view.clientId} initialSub={view.sub} onSubChange={(s) => replaceView({ kind: "client", clientId: view.clientId, sub: s })} pinned={pinnedIds.includes(view.clientId)} onTogglePinned={() => togglePinned(view.clientId)} onBookClient={(cid) => { logEvent(dataTrainerId, "create", "booking", { from: "client_card" }); go({ kind: "calendar", newBooking: true, newBookingClientId: cid }); }} bookings={bookingsHook.bookings} allPlans={allPlans ?? []} onOpenOccurrence={(id, occDate) => { logEvent(dataTrainerId, "action", "open_booking"); go({ kind: "calendar", openOccurrence: { id, occDate } }); }} onBack={goBack} onOpenPlan={(planId) => go({ kind: "plan", planId, clientId: view.clientId })} />
        )}
        {view.kind === "me" && (
          <MeTab trainerId={session.user.id} trainerName={trainerName} action={view.meAction} onOpenPlan={(planId, clientId) => go({ kind: "plan", planId, clientId, from: "me" })} />
        )}
        {view.kind === "trainerProfile" && (
          <TrainerProfile trainerId={session.user.id} email={session.user.email || ""} themeMode={themeMode} onThemeChange={setThemeMode} tabs={tabOrder.filter((kind) => kind !== "dashboard" && kind !== "trainerProfile").map((kind) => ({ kind, label: TAB_DEFS[kind].label, icon: TAB_DEFS[kind].icon, visible: !hiddenTabs.includes(kind) }))} onToggleTab={(kind) => toggleTabVisible(kind as TabKind)} onMoveTab={(kind, dir) => moveTab(kind as TabKind, dir)} onOpenPin={() => setShowPinSettings(true)} onOpenTrash={() => setShowTrash(true)} onOpenBackup={() => setShowBackup(true)} onSignOut={() => signOutAndForget()} onSaved={(name, avatarUrl, accentColor) => { setTrainerName(name); setTrainerAvatar(avatarUrl); if (accentColor) setTrainerAccent(accentColor); }} />
        )}
        {view.kind === "plan" && (
          <PlanEditor key={view.planId} planId={view.planId} trainerId={session.user.id} clientId={view.clientId} onBack={goBack} />
        )}
        </div>
        </Suspense>
      </div>

      {/* Ш4а: нижняя панель вместо плиток на дашборде и плавающей «+» — разделы доступны
          с любого экрана, а не только с главного. Видимость и порядок — из настройки в профиле.
          B13: «+» по центру открывает те же формы создания флагом во View. */}
      {showFab && <div className="fixed inset-0 z-40" onClick={() => setShowFab(false)} />}
      <nav aria-label="Разделы" className={`fixed inset-x-0 bottom-0 z-40 bg-zinc-950/85 backdrop-blur-xl border-t border-zinc-800 ${kbOpen ? "hidden" : ""}`} style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div className="relative max-w-2xl mx-auto h-16 grid" style={{ gridTemplateColumns: `repeat(${navItems.length}, minmax(0, 1fr))` }}>
          {navItems.map((kind) => {
            const t = TAB_DEFS[kind];
            const active = activeTab === kind;
            return (
              <button
                key={kind}
                onClick={() => { setShowFab(false); go({ kind }); }}
                aria-current={active ? "page" : undefined}
                className={`flex flex-col items-center justify-center gap-1 text-[11px] font-semibold transition ${active ? "text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}
              >
                <t.icon size={22} className={active ? "text-lime-400" : ""} />
                {t.label}
              </button>
            );
          })}
        </div>
      </nav>

      {/* «+» — кружок справа над панелью (и над плашкой свёрнутой тренировки, если она есть) */}
      <div className={`fixed right-4 z-40 flex flex-col items-end gap-3 ${kbOpen ? "hidden" : ""}`} style={{ bottom: "calc(var(--tabbar-h, 0px) + 12px)" }}>
            {/* Помощник с любого экрана — кружок над «+». На «Главной» он не нужен: там кнопка в шапке.
                При открытом меню «+» прячется, чтобы меню стояло прямо над кнопкой */}
            {view.kind !== "dashboard" && !showFab && (
              <button onClick={openAssistant} aria-label="Помощник" title="Помощник"
                className="w-12 h-12 rounded-full flex items-center justify-center bg-zinc-900 border border-zinc-700 text-lime-400 shadow-lg shadow-black/40 transition active:scale-95">
                <Sparkles size={21} />
              </button>
            )}
            <button
              onClick={() => setShowFab((v) => !v)}
              aria-expanded={showFab}
              aria-label={showFab ? "Закрыть меню создания" : "Создать"}
              className="w-12 h-12 rounded-full flex items-center justify-center bg-lime-400 text-zinc-950 shadow-lg shadow-black/40 transition active:scale-95"
            >
              {showFab ? <X size={22} /> : <Plus size={24} strokeWidth={2.5} />}
            </button>
            {showFab && (
              <div className="absolute bottom-full right-0 mb-3 w-60 bg-zinc-900 border border-zinc-800 rounded-2xl p-1.5 shadow-xl">
                {/* На вкладке «Я» сверху — своё: еда, тренировка, замер */}
                {view.kind === "me" && (
                  <>
                    {([["food", Apple, "Добавить еду"], ["workout", Play, "Начать тренировку"], ["measure", Ruler, "Записать замер"]] as const).map(([a, Icon, label]) => (
                      <button key={a} onClick={() => { setShowFab(false); go({ kind: "me", meAction: a }); }} className="w-full flex items-center gap-2.5 px-3 py-3 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition">
                        <Icon size={16} className="text-lime-400 shrink-0" /> {label}
                      </button>
                    ))}
                    <div className="my-1 border-t border-zinc-800" />
                  </>
                )}
                <button onClick={() => { setShowFab(false); logEvent(dataTrainerId, "create", "client"); go({ kind: "clients", newForm: true }); }} className="w-full flex items-center gap-2.5 px-3 py-3 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition">
                  <Users size={16} className="text-lime-400 shrink-0" /> Новый клиент
                </button>
                <button onClick={() => { setShowFab(false); logEvent(dataTrainerId, "create", "plan"); go({ kind: "plans", newPlan: true }); }} className="w-full flex items-center gap-2.5 px-3 py-3 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition">
                  <ClipboardList size={16} className="text-lime-400 shrink-0" /> Новый план
                </button>
                <button onClick={() => { setShowFab(false); logEvent(dataTrainerId, "create", "booking"); go({ kind: "calendar", newBooking: true }); }} className="w-full flex items-center gap-2.5 px-3 py-3 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition">
                  <CalendarDays size={16} className="text-lime-400 shrink-0" /> Новая запись
                </button>
                <button onClick={() => { setShowFab(false); openAssistant(); }} className="w-full flex items-center gap-2.5 px-3 py-3 rounded-xl text-sm text-zinc-200 hover:bg-zinc-800 transition">
                  <Sparkles size={16} className="text-lime-400 shrink-0" /> Помощник
                  {!assistantConnectedCached() && <span className="ml-auto text-[11px] text-zinc-500">в разработке</span>}
                </button>
              </div>
            )}
      </div>
    </div>
    </PinGate>
    {/* Д3: вне переключателя экранов — переживает любую навигацию */}
    <Suspense fallback={null}><ActiveWorkoutHost trainerId={session.user.id} accent={trainerAccent} bookingsHook={bookingsHook} reloadClients={reloadClients} clients={clients ?? []} /></Suspense>
    </ActiveWorkoutProvider>
    </>
  );
}
