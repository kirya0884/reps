import { useEffect, useRef, useState } from "react";
import { readJson, removeKey, writeJson } from "../lib/storage";
import TechniqueButton from "./TechniqueButton";
import ChangePasswordModal from "./ChangePasswordModal";
import { FromTrainer, InstallCard, NotifyCard, TrainerContactCard, installCardShown, trainerLinks } from "./ClientHomeCards";
import { fetchExerciseMedia } from "../lib/library";
import { Activity, Home, Check, Apple, CheckCircle2, Dumbbell, Flame, KeyRound, Layers, Lock, LogOut, MessageSquare, Play, Ruler, ScrollText, Settings, Trash2, TrendingUp, User, Users } from "lucide-react";
import PinSettingsModal from "./PinSettingsModal";
import ModalShell from "./ModalShell";
import { LegalList } from "./LegalDoc";
import { deleteMyAccount } from "../lib/account";
import ClientSettingsModal from "./ClientSettingsModal";
import BodyTab from "./BodyTab";
import NutritionDiary from "./NutritionDiary";
import ActivityTab from "./ActivityTab";
import * as portalApi from "../lib/clientPortal";
import type { ClientActivity } from "../lib/clientPortal";
import * as clientsApi from "../lib/clients";
import { combinedRemaining } from "../lib/clients";
import { activeBlocks, blockColor, blockLabel, fetchBlocks, type Block } from "../lib/blocks";
import { celebrate, statsOf } from "../lib/celebrate";
import * as nutritionApi from "../lib/nutrition";
import type { PlanListItem, Payment, Measurement } from "../lib/clients";
import type { NutritionLog } from "../lib/nutrition";
import { usePlan } from "../hooks/usePlan";
import { useProgress } from "../hooks/useProgress";
import { useSharedListSync } from "../hooks/useSharedListSync";
import { GROUP_COLORS } from "../constants";
import { FeelingBadge } from "./FeelingScale";
import MetricsView from "./MetricsView";
import { addDays, fmtDate, fmtSet, today as todayFn } from "../lib/format";
import { notifyLowBalance, notifyRenewalSoon, notifyUpcomingBooking } from "../lib/notify";
import { supabase } from "../lib/supabase";
import ClientSessionView from "./ClientSessionView";
import { fmtRpe, fmtSetDrops, isFact, isSessionOfDay, itemStatusIn, skippedCount, lastFactsByName, lastTimeFor, nextDayOf, weeksStreak } from "../lib/sessionUtils";
import { SkeletonRows } from "./Skeleton";
import { ask, notify } from "../lib/dialog";
import { flushOutbox, isNetworkError } from "../lib/outbox";
import { cached, signOutAndForget } from "../lib/offlineCache";
import { setAnalyticsContext, track } from "../lib/events";
import { humanError } from "../lib/errors";
import LoadError from "./LoadError";

type Tab = "profile" | "program" | "nutrition" | "reporting";
type ProgramSub = "active" | "completed";
type ReportSub = "exercises" | "body" | "activity";

// Нижняя панель — как у тренера; «Профиль» стал «Главной», «Отчётность» — «Прогрессом»
const TAB_DEFS: Record<Tab, { label: string; icon: typeof User }> = {
  profile: { label: "Главная", icon: Home },
  program: { label: "Программа", icon: Dumbbell },
  nutrition: { label: "Питание", icon: Apple },
  reporting: { label: "Прогресс", icon: TrendingUp },
};

const SUB_BTN = "px-3 py-1.5 rounded-lg text-sm font-medium transition shrink-0";

// Текст и иконки акцентом: в светлой теме затемняем, как lime-текст (ACCENT_INK в tailwind.config)
const ACCENT_TEXT = "color-mix(in srgb, var(--accent) var(--accent-ink), black)";

// onSwitchTrainer — есть, если у входа несколько карточек у разных тренеров (п. 60)
export default function ClientPortal({ client, onSwitchTrainer }: { client: portalApi.SelfClient; onSwitchTrainer?: () => void }) {
  const [tab, setTab] = useState<Tab>("profile");
  useEffect(() => { setAnalyticsContext({ actor: "client", trainerId: client.trainerId, clientId: client.id }); return () => setAnalyticsContext(null); }, [client.id, client.trainerId]);
  useEffect(() => { track("view", tab); }, [tab]);
  const [programSub, setProgramSub] = useState<ProgramSub>("active");
  const [reportSub, setReportSub] = useState<ReportSub>("exercises");
  const [showNav, setShowNav] = useState(false);
  const [brand, setBrand] = useState<portalApi.TrainerCard>({ brand: "Reps", logoUrl: "", trainingRules: "", name: "", avatarUrl: "", phone: "", telegram: "", whatsapp: "" });
  // Разбор путей 5.23: абонемент — свежий, а не тот, что был при входе
  const [membership, setMembership] = useState(client.membership);
  // Этап 11: оплаченные блоки клиента (свои и общий сплит) — перечитываем при смене остатка
  const [blocks, setBlocks] = useState<Block[]>([]);
  const remKey = `${membership?.remaining}|${membership?.remainingTotal}`;
  useEffect(() => { let alive = true; fetchBlocks(client.id).then((b) => { if (alive) setBlocks(b); }); return () => { alive = false; }; }, [client.id, remKey]);
  const [email, setEmail] = useState("");
  useEffect(() => { supabase.auth.getSession().then(({ data }) => setEmail(data.session?.user.email ?? "")).catch(() => {}); }, []);
  const [upcoming, setUpcoming] = useState<portalApi.UpcomingBooking | null>(null);
  const [plans, setPlans] = useState<PlanListItem[] | null>(null);
  const [media, setMedia] = useState<Record<string, string>>({});
  const [payments, setPayments] = useState<Payment[]>([]);
  const [measurements, setMeasurements] = useState<Measurement[]>([]);
  const [nutritionLogs, setNutritionLogs] = useState<NutritionLog[]>([]);
  const [activities, setActivities] = useState<ClientActivity[]>([]);
  // Аудит п. 41: раздел не загрузился — «Не удалось загрузить» с повтором, а не «пока нет»
  const [failed, setFailed] = useState<Partial<Record<"upcoming" | "payments" | "measurements" | "activities", boolean>>>({});
  const mark = (k: keyof typeof failed, v: boolean) => setFailed((f) => (!!f[k] === v ? f : { ...f, [k]: v }));
  // П9: у подопечного не было индикатора непрочитанных — он не узнавал, что тренер написал.
  // Тренировка, завершённая без сети, ещё «идёт» на сервере — но для клиента она закончена
  // Разбор путей 4.13: начатая без сервера (offlineStart) живёт только на телефоне — храним её
  // сами, иначе перезапуск приложения, пока прошлая в очереди, закрыл бы идущую тренировку
  const OFFLINE_KEY = `th-offline-session-${client.id}`;
  const [activeSession, setActiveSession] = useState(() => {
    const local = readJson<typeof client.activeSession>(OFFLINE_KEY, null);
    return portalApi.hasPendingClientFinish(client.id) ? local : client.activeSession ?? local;
  });
  useEffect(() => {
    if (activeSession?.offlineStart) writeJson(OFFLINE_KEY, activeSession); else removeKey(OFFLINE_KEY);
  }, [activeSession, OFFLINE_KEY]);
  const [profile, setProfile] = useState({ phone: client.phone, telegram: client.telegram, whatsapp: client.whatsapp, avatarUrl: client.avatarUrl, accentColor: client.accentColor, name: client.name, goal: client.goal, health: client.health });
  const [showPinSettings, setShowPinSettings] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showDocs, setShowDocs] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [sessionMinimized, setSessionMinimized] = useState(false);
  const [openDetails, setOpenDetails] = useState<string | null>(null);
  const [expandedDays, setExpandedDays] = useState<Set<string>>(new Set());
  const toggleDay = (id: string) => setExpandedDays((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  // Высота нижней панели — плашка свёрнутой тренировки поднимается над ней
  useEffect(() => {
    document.documentElement.style.setProperty("--tabbar-h", "calc(4rem + env(safe-area-inset-bottom))");
    return () => { document.documentElement.style.removeProperty("--tabbar-h"); };
  }, []);

  const activeSessionRef = useRef<typeof activeSession>(null);
  useEffect(() => { activeSessionRef.current = activeSession; }, [activeSession]);
  // Текущая тренировка — и в кэш для зала: без сети не должна открыться уже законченная
  useEffect(() => {
    portalApi.patchCachedSelves((list) => list.map((c) => (c.id === client.id ? { ...c, activeSession } : c)));
  }, [activeSession]);

  // #6 merged notify check into first fetch
  // Ближайшая запись и план без сети — последние сохранённые: кабинет открывается в зале
  const refresh = (notifyOnLoad = false) => {
    cached(`upcoming:${client.id}`, () => portalApi.fetchUpcomingBooking(client.id)).then((ub) => {
      setUpcoming(ub); mark("upcoming", false);
      if (notifyOnLoad && ub) {
        const todayStr = todayFn();
        if (ub.date === todayStr && ub.time) {
          const [hh, mm] = ub.time.split(":").map(Number);
          const occMs = new Date(todayStr + "T00:00:00").getTime() + (hh * 60 + mm) * 60000;
          const diffMin = (occMs - Date.now()) / 60000;
          if (diffMin >= 110 && diffMin <= 130) notifyUpcomingBooking("client", client.id, todayStr, ub.time);
        }
      }
    }).catch((e) => { console.error("[ClientPortal] fetchUpcoming:", e); mark("upcoming", true); });
    cached(`cplans:${client.id}`, () => clientsApi.fetchClientPlans(client.id)).then(setPlans).catch((e) => console.error("[ClientPortal] fetchPlans:", e));
    clientsApi.fetchPayments(client.id).then((v) => { setPayments(v); mark("payments", false); }).catch((e) => { console.error("[ClientPortal] fetchPayments:", e); mark("payments", true); });
    clientsApi.fetchMeasurements(client.id).then((v) => { setMeasurements(v); mark("measurements", false); }).catch((e) => { console.error("[ClientPortal] fetchMeasurements:", e); mark("measurements", true); });
    nutritionApi.fetchNutritionLogs(client.id).then(setNutritionLogs).catch((e) => console.error("[ClientPortal] fetchNutrition:", e));
    portalApi.fetchClientActivities(client.id).then((v) => { setActivities(v); mark("activities", false); }).catch((e) => { console.error("[ClientPortal] fetchActivities:", e); mark("activities", true); });
    portalApi.fetchMyMembership(client.id).then(setMembership).catch((e) => console.error("[ClientPortal] абонемент:", e));
  };
  // Во время тренировки не обновляем — иначе сбивается ввод
  const refreshIfIdle = () => { if (!activeSessionRef.current) refresh(); };
  // Тренировка закончилась — догоняем то, что пропустили, пока она шла
  const hadSession = useRef(!!activeSession);
  useEffect(() => {
    if (hadSession.current && !activeSession) refresh();
    hadSession.current = !!activeSession;
  }, [activeSession]); // eslint-disable-line react-hooks/exhaustive-deps

  // Вместо опроса раз в 20 с: перечитывание при возврате в приложение + события по таблицам,
  // которые есть в публикации realtime (записи, участники записей, планы). Оплаты, замеры,
  // питание и активности в публикацию не входят — они обновятся при возврате.
  useSharedListSync(true, ["bookings", "booking_clients", "plans"], refreshIfIdle, `portal-sync-${client.id}`, {
    bookings: `trainer_id=eq.${client.trainerId}`,
    booking_clients: `client_id=eq.${client.id}`,
    plans: `client_id=eq.${client.id}`,
  });

  useEffect(() => {
    portalApi.fetchTrainerCard(client.id).then(setBrand).catch((e) => console.error("[ClientPortal] карточка тренера:", e));
    refresh(true);
    // Запасной опрос, если подписка молча не работает (RLS, обрыв сокета): только пока приложение
    // на экране. 3 мин — правки тренера всё равно доходят быстро через события/возврат, а опрос
    // лишь страхует; это в 9 раз реже прежних 20 с.
    const id = setInterval(() => {
      if (document.hidden) return;
      refreshIfIdle();
    }, 180_000);

    // Уведомления клиенту — если уже разрешены; само разрешение спрашивает карточка на главной (разбор путей 0.5)
    const m = client.membership as any;
    if (m?.type === "sessions" && m.remaining !== "" && m.remaining != null) {
      const rem = (Number(m.remaining) || 0) + (Number(m.extraRemaining) || 0);
      if (rem >= 1 && rem <= 2) notifyLowBalance(client.id, rem);
    }
    if (m?.type === "subscription" && m.nextPaymentDate) {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const due = new Date(m.nextPaymentDate + "T00:00:00");
      const days = Math.round((due.getTime() - today.getTime()) / 86400000);
      if (days >= 0 && days <= 2) notifyRenewalSoon(client.id, days, m.nextPaymentDate);
    }

    return () => clearInterval(id);
  }, [client.id]);

  // Техника из библиотеки тренера (разбор путей 3.18) — один раз на план и только для его
  // упражнений без своей ссылки. Без кэша на телефоне: фото хранятся картинками и заняли бы место.
  const mediaKey = useRef("");
  const currentPlan = plans?.find((p) => !p.archived && p.visibleToClient !== false) || null;
  const planHook = usePlan(currentPlan?.id || "");
  useEffect(() => {
    const names = [...new Set((planHook.plan?.days ?? []).flatMap((d) => d.exercises).filter((e) => e.name && !e.video).map((e) => e.name))].sort();
    const key = names.join("|");
    if (!planHook.plan || key === mediaKey.current) return;
    mediaKey.current = key;
    fetchExerciseMedia(client.trainerId, names).then(setMedia).catch((e) => console.error("[ClientPortal] медиа техники:", e));
  }, [planHook.plan, client.trainerId]);
  const progressHook = useProgress(currentPlan?.id || "");
  // Тренировка дошла из очереди (lib/outbox) — перечитываем историю «Пройденные»
  // Досланная из очереди тренировка — перечитать историю (еда и прочее в очереди её не меняют)
  const reloadProgress = progressHook.reload;
  const reloadRef = useRef(reloadProgress);
  reloadRef.current = reloadProgress;
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<{ kind?: string }>).detail?.kind !== "clientFinish") return;
      reloadRef.current().catch((err) => console.error("[ClientPortal] reload после досылки:", err));
    };
    window.addEventListener("outbox:flushed", on);
    return () => window.removeEventListener("outbox:flushed", on);
  }, []);

  const startDay = async (dayId: string, dayName: string) => {
    if (!currentPlan) return;
    if (portalApi.hasPendingClientFinish(client.id)) {
      await flushOutbox();
      // Разбор путей 4.13: прошлая ещё не ушла — новую начинаем на телефоне, без сервера;
      // в очереди она встанет за прошлой и уйдёт следом
      if (portalApi.hasPendingClientFinish(client.id)) {
        setActiveSession({ planId: currentPlan.id, dayId, dayName, startedAt: Date.now(), offlineStart: true });
        track("action", "workout_start", { offline: true });
        notify("Прошлая тренировка ещё не отправлена. Эта сохранится на телефоне и уйдёт тренеру следом за ней.", "info");
        return;
      }
    }
    try {
      await portalApi.startSession(client.id, currentPlan.id, dayId, dayName);
      setActiveSession({ planId: currentPlan.id, dayId, dayName, startedAt: Date.now() });
      track("action", "workout_start");
    } catch (e) {
      // Без сети начинаем на телефоне: тренер увидит тренировку, когда она дойдёт
      if (isNetworkError(e)) { setActiveSession({ planId: currentPlan.id, dayId, dayName, startedAt: Date.now(), offlineStart: true }); track("action", "workout_start", { offline: true }); return; }
      console.error("[ClientPortal] startDay:", e); notify("Не удалось начать тренировку. Попробуй ещё раз.");
    }
  };

  // #6 activeDay derived here so portal always renders; CSV renders on top when not minimized
  const activeDay = activeSession ? (planHook.plan?.days.find((d) => d.id === activeSession.dayId) ?? null) : null;

  // Как у тренера: проведённый день остаётся в списке с датой и галочкой
  // Разбор путей 3.9: по id дня (у старых записей — по названию), иначе копия дня «уже пройдена»
  const lastDoneOf = (d: { id: string; name: string }) => progressHook.sessions.filter((s) => isSessionOfDay(s, d)).reduce<string | undefined>((m, s) => (!m || s.date > m ? s.date : m), undefined);
  const mesoList = planHook.plan?.mesocycles ?? [];
  // Видимые дни: не скрыты тренером и не из скрытого или архивного блока
  const hiddenMeso = (id?: string | null) => { const x = id ? mesoList.find((mm) => mm.id === id) : undefined; return !!x && (x.visibleToClient === false || !!x.archivedAt); };
  const portalDays = (planHook.plan?.days ?? []).filter((d) => d.visibleToClient !== false && !hiddenMeso(d.mesocycleId));
  // Следующая тренировка на главной — первый ещё не пройденный день
  // Тот же «следующий день», что у тренера в «Начать тренировку» (аудит п. 45)
  const nextDay = progressHook.loading ? null : nextDayOf(portalDays, progressHook.sessions);
  const lastWeight = [...measurements].filter((x) => Number(String(x.weight).replace(",", ".")) > 0).sort((a, b) => (a.date < b.date ? -1 : 1)).pop();

  const m = membership;
  // Пора продлевать: осталось 2 и меньше или оплата подписки через 2 дня и раньше (или уже прошла)
  const subOverdue = m.type === "subscription" && !!m.nextPaymentDate && m.nextPaymentDate < todayFn();
  const renewDue = m.type === "subscription" ? !!m.nextPaymentDate && m.nextPaymentDate <= addDays(todayFn(), 2)
    : m.remaining !== "" && m.remaining != null && combinedRemaining(m as clientsApi.Membership) <= 2;
  const renewLinks = trainerLinks(brand, `Привет! ${m.type === "subscription" ? "Подходит срок оплаты подписки" : "В абонементе заканчиваются тренировки"} — хочу продлить.`);
  const sortedSessions = [...progressHook.sessions].sort((a, b) => (a.date < b.date ? 1 : -1));
  const streak = weeksStreak(progressHook.sessions.map((s) => s.date), todayFn());

  return (
    <div className={`max-w-2xl mx-auto space-y-4 ${activeSession && sessionMinimized ? "pb-40" : "pb-24"}`} style={{ "--accent": profile.accentColor } as React.CSSProperties}>
      {/* Аккаунт — по аватару на главной: настройки, PIN, выход */}
      {showNav && (
        <ModalShell title={profile.name || client.name} onClose={() => setShowNav(false)}>
          <div className="p-3 space-y-1">
            <button onClick={() => { setShowNav(false); setShowSettings(true); }} className="w-full flex items-center gap-3 px-3 h-12 rounded-xl hover:bg-zinc-800 transition text-left"><Settings size={18} className="text-zinc-400" /> <span className="font-medium">Мои данные и здоровье</span></button>
            <button onClick={() => { setShowNav(false); setShowPinSettings(true); }} className="w-full flex items-center gap-3 px-3 h-12 rounded-xl hover:bg-zinc-800 transition text-left"><Lock size={18} className="text-zinc-400" /> <span className="font-medium">PIN-код на вход</span></button>
            <button onClick={() => { setShowNav(false); setShowDocs(true); }} className="w-full flex items-center gap-3 px-3 h-12 rounded-xl hover:bg-zinc-800 transition text-left"><ScrollText size={18} className="text-zinc-400" /> <span className="font-medium">Документы</span></button>
            {onSwitchTrainer && <button onClick={() => { setShowNav(false); onSwitchTrainer(); }} className="w-full flex items-center gap-3 px-3 h-12 rounded-xl hover:bg-zinc-800 transition text-left"><Users size={18} className="text-zinc-400" /> <span className="font-medium">Сменить тренера</span></button>}
            <button onClick={() => { setShowNav(false); setShowPassword(true); }} className="w-full flex items-center gap-3 px-3 h-12 rounded-xl hover:bg-zinc-800 transition text-left"><KeyRound size={18} className="text-zinc-400" /> <span className="font-medium">Сменить пароль</span></button>
            <button onClick={() => signOutAndForget()} className="w-full flex items-center gap-3 px-3 h-12 rounded-xl hover:bg-zinc-800 transition text-left text-red-400"><LogOut size={18} /> <span className="font-medium">Выйти</span></button>
            <button onClick={() => { setShowNav(false); deleteMyAccount("client"); }} className="w-full flex items-center gap-3 px-3 h-12 rounded-xl hover:bg-zinc-800 transition text-left text-zinc-500"><Trash2 size={18} /> <span className="font-medium">Удалить аккаунт</span></button>
          </div>
        </ModalShell>
      )}

      {/* Нижняя панель — одна навигация, как у тренера */}
      <nav aria-label="Разделы" className="fixed inset-x-0 bottom-0 z-40 bg-zinc-950/85 backdrop-blur-xl border-t border-zinc-800" style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div className="max-w-2xl mx-auto h-16 grid grid-cols-4">
          {(Object.keys(TAB_DEFS) as Tab[]).map((k) => {
            const t = TAB_DEFS[k];
            const on = tab === k;
            return (
              <button key={k} onClick={() => { setTab(k); window.scrollTo(0, 0); }} aria-current={on ? "page" : undefined}
                className={`flex flex-col items-center justify-center gap-1 text-[11px] font-semibold transition ${on ? "text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}>
                <t.icon size={22} style={on ? { color: ACCENT_TEXT } : undefined} />
                {t.label}
              </button>
            );
          })}
        </div>
      </nav>

      {/* ── ГЛАВНАЯ ── */}
      {tab === "profile" && (
        <div className="space-y-3">
          {(brand.logoUrl || brand.brand) && (
            <div className="flex items-center gap-2 pt-1">
              {brand.logoUrl && <img src={brand.logoUrl} alt="" className="w-7 h-7 rounded-lg object-cover" />}
              <p className="font-bold text-sm" style={{ color: ACCENT_TEXT }}>{brand.brand}</p>
            </div>
          )}
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm text-zinc-500">{(() => { const w = new Date().toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" }); return w.charAt(0).toUpperCase() + w.slice(1); })()}</p>
              <h1 className="text-2xl font-extrabold tracking-tight truncate">Привет, {(profile.name || client.name).split(" ")[0]}</h1>
            </div>
            <button onClick={() => setShowNav(true)} aria-label="Мои данные, PIN и выход" title="Аккаунт" className="shrink-0 rounded-full">
              {profile.avatarUrl
                ? <img src={profile.avatarUrl} alt="" className="w-14 h-14 rounded-full object-cover" />
                : <span className="w-14 h-14 rounded-full flex items-center justify-center text-xl font-bold text-zinc-950" style={{ background: "var(--accent)" }}>{(profile.name || client.name)[0]}</span>}
            </button>
          </div>

          {/* Следующая тренировка — главный блок; кнопка сразу начинает следующий день */}
          <div className="relative overflow-hidden bg-zinc-900 border border-zinc-800 rounded-3xl p-4">
            <div className="pointer-events-none absolute -right-16 -top-16 w-48 h-48 rounded-full blur-3xl" style={{ background: "color-mix(in srgb, var(--accent) 15%, transparent)" }} />
            <p className="text-sm text-zinc-400">Следующая тренировка</p>
            {upcoming ? (
              <div className="flex items-end gap-3 mt-2">
                <p className="font-display text-5xl font-extrabold tracking-tight leading-none">{upcoming.time || "—"}</p>
                <p className="text-base font-semibold text-zinc-300 pb-0.5">{upcoming.date === todayFn() ? "Сегодня" : upcoming.date === addDays(todayFn(), 1) ? "Завтра" : fmtDate(upcoming.date)}</p>
              </div>
            ) : failed.upcoming ? <LoadError onRetry={() => refresh()} /> : <p className="text-lg font-semibold text-zinc-300 mt-2">Пока нет записей</p>}
            {nextDay ? (
              <button onClick={() => startDay(nextDay.id, nextDay.name)} className="relative mt-4 w-full h-12 rounded-2xl text-zinc-950 font-bold flex items-center justify-center gap-2 hover:opacity-90 transition active:scale-[0.98] px-3" style={{ background: "var(--accent)" }}>
                <Play size={18} className="shrink-0" /> <span className="truncate">{nextDay.name}</span>
              </button>
            ) : (
              <button onClick={() => setTab("program")} className="relative mt-4 w-full h-12 rounded-2xl bg-zinc-800 font-semibold flex items-center justify-center gap-2 hover:bg-zinc-700 transition">
                <Dumbbell size={18} /> К программе
              </button>
            )}
          </div>

          {/* Остаток и вес — плитками */}
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4">
              <p className="text-sm text-zinc-400">{m.type === "subscription" ? "Подписка" : "Осталось"}</p>
              {m.type !== "subscription" && activeBlocks(blocks).length >= 2 ? (
                <>
                  <p className="font-display text-[28px] font-extrabold tracking-tight mt-0.5 flex gap-2.5">
                    {activeBlocks(blocks).map((b) => <span key={b.id} className={b.remaining <= 2 ? "text-orange-400" : blockColor(b).text}>{b.remaining}</span>)}
                  </p>
                  <p className="text-xs text-zinc-500 truncate">{activeBlocks(blocks).map((b) => blockLabel(b, client.id)).join(" · ")}</p>
                </>
              ) : m.type !== "subscription" && m.remaining !== "" && m.remaining != null ? (
                <p className={`font-display text-[28px] font-extrabold tracking-tight mt-0.5 ${combinedRemaining(m as clientsApi.Membership) <= 2 ? "text-orange-400" : ""}`}>
                  {combinedRemaining(m as clientsApi.Membership)}{Number(m.remainingTotal || m.total) ? <span className="text-sm font-semibold text-zinc-500"> из {m.remainingTotal || m.total}</span> : null}
                </p>
              ) : <p className="text-base font-semibold mt-1.5">{subOverdue ? <span className="text-orange-400">просрочена с {fmtDate(m.nextPaymentDate, true)}</span> : m.nextPaymentDate ? `оплата ${fmtDate(m.nextPaymentDate, true)}` : "активна"}</p>}
            </div>
            <button onClick={() => { setTab("reporting"); setReportSub("body"); }} className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 text-left hover:border-zinc-700 transition">
              <p className="text-sm text-zinc-400">Вес</p>
              {lastWeight
                ? <p className="font-display text-[28px] font-extrabold tracking-tight mt-0.5">{String(lastWeight.weight).replace(".", ",")} <span className="text-sm font-semibold text-zinc-500">кг</span></p>
                : <p className="text-base font-semibold mt-1.5 text-zinc-500">добавить замер</p>}
            </button>
          </div>

          {/* Этап 12: серия недель с тренировками — повод не пропускать */}
          {streak >= 2 && (
            <div className="anim-rise flex items-center gap-3 bg-zinc-900 border border-zinc-800 rounded-2xl px-4 py-3">
              <span className="anim-pop text-2xl" aria-hidden="true">🔥</span>
              <span className="min-w-0"><span className="block font-bold">{streak} {streak % 10 === 1 && streak % 100 !== 11 ? "неделя" : [2, 3, 4].includes(streak % 10) && ![12, 13, 14].includes(streak % 100) ? "недели" : "недель"} подряд</span>
                <span className="block text-sm text-zinc-500">с тренировками — так держать</span></span>
            </div>
          )}
          {renewDue && (renewLinks.wa || renewLinks.tg) && (
            <a href={renewLinks.wa || renewLinks.tg} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 bg-orange-400/10 border border-orange-400/30 rounded-2xl px-4 py-3 text-sm text-orange-300">
              <MessageSquare size={16} className="shrink-0" />
              <span className="flex-1">{subOverdue ? "Подписка просрочена." : m.type === "subscription" ? "Скоро оплата подписки." : "Тренировки в абонементе заканчиваются."} Написать тренеру о продлении</span>
            </a>
          )}
          {/* Подсказки по одной: сначала установка, уведомления — когда она уже не нужна */}
          {installCardShown() ? <InstallCard email={email} /> : <NotifyCard />}
          <TrainerContactCard trainer={brand} />
          <FromTrainer clientId={client.id} notes={progressHook.progress} sessions={progressHook.sessions} />

          {brand.trainingRules && (
            <div>
              <h3 className="text-[17px] font-bold mt-2 mb-2 px-0.5">Правила тренера</h3>
              <p className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 text-sm text-zinc-300 whitespace-pre-line">{brand.trainingRules}</p>
            </div>
          )}

          {(payments.length > 0 || failed.payments) && (
            <div>
              <h3 className="text-[17px] font-bold mt-2 mb-2 px-0.5">Оплаты</h3>
              {failed.payments && payments.length === 0 ? <LoadError onRetry={() => refresh()} /> : <div className="bg-zinc-900 border border-zinc-800 rounded-2xl divide-y divide-zinc-800">
                {payments.slice(0, 3).map((p) => (
                  <div key={p.id} className="flex items-center justify-between px-4 h-12 text-sm">
                    <span className="text-zinc-400">{fmtDate(p.date)}</span>
                    <span className="font-semibold">{p.amount.toLocaleString("ru-RU")} ₽</span>
                  </div>
                ))}
              </div>}
            </div>
          )}
        </div>
      )}

      {/* ── ПРОГРАММА ── */}
      {tab === "program" && (
        <div className="space-y-3">
          <h2 className="text-2xl font-extrabold tracking-tight pt-1">Программа</h2>
          {/* Program sub-tabs */}
          <div className="flex gap-1 bg-zinc-900 border border-zinc-800 rounded-xl p-1">
            {(["active", "completed"] as ProgramSub[]).map((k) => {
              const labels: Record<ProgramSub, string> = { active: "Тренировки", completed: "История" };
              return (
                <button key={k} onClick={() => setProgramSub(k)} className={`${SUB_BTN} flex-1 ${programSub === k ? "text-zinc-950" : "text-zinc-400 hover:text-zinc-100"}`} style={programSub === k ? { background: "var(--accent)" } : undefined}>
                  {labels[k]}
                </button>
              );
            })}
          </div>

          {/* Активные — current plan days */}
          {programSub === "active" && (
            <div className="space-y-3">
              {!currentPlan && <p className="text-sm text-zinc-600 text-center py-8">Тренер пока не назначил программу</p>}
              {currentPlan && !planHook.plan && <SkeletonRows />}
              {currentPlan && planHook.plan && (
                <p className="text-xs text-zinc-500 font-medium">{currentPlan.name}</p>
              )}
              {(() => {
                const todayStr = todayFn();
                const mesocycles = planHook.plan?.mesocycles ?? [];
                // #5 Wait for sessions to load before computing doneEver — prevents flash of all days
                if (progressHook.loading) return null;
                const visibleDays = portalDays;
                const todayDay = visibleDays.find((d) => d.dateOf === todayStr && !lastDoneOf(d)) ?? null;
                const hasMesos = mesocycles.filter((m) => m.visibleToClient !== false).length > 0;

                // Вспомогательные функции для групповых отображений
                const exLbl = (exs: typeof visibleDays[0]["exercises"], idx: number) => {
                  const ex = exs[idx];
                  if (!ex.group) return String(idx + 1);
                  let pos = 0;
                  for (let i = 0; i <= idx; i++) if (exs[i].group === ex.group) pos++;
                  return `${ex.group}${pos}`;
                };
                const groupBlks = (exs: typeof visibleDays[0]["exercises"]) => {
                  const blocks: { group: string | null; startIdx: number; items: typeof exs }[] = [];
                  exs.forEach((ex, idx) => {
                    const last = blocks[blocks.length - 1];
                    if (ex.group && last?.group === ex.group) last.items.push(ex);
                    else blocks.push({ group: ex.group || null, startIdx: idx, items: [ex] });
                  });
                  return blocks;
                };
                // Упражнение строкой, как в редакторе тренера: «5 × 5 · 80 кг»; разные подходы — списком
                const renderEx = (ex: typeof visibleDays[0]["exercises"][0], label: string) => {
                  const summary = [ex.sets && ex.reps ? `${ex.sets} × ${ex.reps}` : ex.sets || ex.reps, ex.weight].filter(Boolean).join(" · ");
                  return (
                    <div key={ex.id} className="px-1.5 py-1.5">
                      <div className="flex items-center gap-2.5">
                        <span className="w-7 h-7 shrink-0 rounded-lg bg-zinc-800 flex items-center justify-center text-xs font-bold text-zinc-400">{label}</span>
                        <span className="flex-1 min-w-0 font-semibold truncate">{ex.name || "—"}</span>
                        <TechniqueButton url={ex.video || (Object.prototype.hasOwnProperty.call(media, ex.name) ? media[ex.name] : "")} name={ex.name} />
                        {!(ex.detailed && ex.setRows?.length) && summary && <span className="shrink-0 text-sm font-semibold text-zinc-400 whitespace-nowrap">{summary}</span>}
                      </div>
                      {ex.detailed && ex.setRows?.length ? (
                        <p className="text-[13px] text-zinc-400 pl-[2.375rem] mt-0.5">{ex.setRows.map((sr, i) => `${i + 1}) ${fmtSet(sr.weight, sr.reps)}`).join(" · ")}</p>
                      ) : null}
                      {(ex.rest || ex.note) && <p className="text-[13px] text-zinc-500 pl-[2.375rem] mt-0.5">{[ex.rest && `отдых ${ex.rest}`, ex.note].filter(Boolean).join(" · ")}</p>}
                    </div>
                  );
                };
                const renderDayExpanded = (day: typeof visibleDays[0]) => {
                  const blocks = groupBlks(day.exercises);
                  return (
                    <div className="border-t border-zinc-800 p-3 space-y-1.5">
                      {blocks.map((block, bi) => {
                        const color = block.group ? (GROUP_COLORS[block.group] ?? null) : null;
                        const rows = block.items.map((ex, k) => renderEx(ex, exLbl(day.exercises, block.startIdx + k)));
                        if (color && block.items.length > 1) {
                          return (
                            <div key={bi} className="rounded-xl border-2 overflow-hidden" style={{ borderColor: color }}>
                              <div className="px-2.5 py-1 text-xs font-bold" style={{ background: `${color}26`, color }}>
                                Суперсет {block.group} · {block.items.length} упр.
                              </div>
                              <div className="p-1.5 space-y-1">{rows}</div>
                            </div>
                          );
                        }
                        return <div key={bi} className="space-y-1">{rows}</div>;
                      })}
                      {day.exercises.length === 0 && <p className="text-xs text-zinc-700">Нет упражнений</p>}
                    </div>
                  );
                };
                // Карточка дня — как в редакторе у тренера: нажатие на название раскрывает
                // упражнения, справа ▶ «начать» или галочка у пройденного (повтор — с подтверждением)
                const renderDay = (day: typeof visibleDays[0]) => {
                  const dayOpen = expandedDays.has(day.id);
                  const done = lastDoneOf(day);
                  const meta = [`${day.exercises.length} упр.`, day.dateOf ? fmtDate(day.dateOf, true) : null].filter(Boolean).join(" · ");
                  return (
                    <div key={day.id} className="bg-zinc-900 border border-zinc-800 rounded-2xl overflow-hidden">
                      <div className="flex items-center gap-2 pl-4 pr-2 py-2">
                        <button onClick={() => toggleDay(day.id)} aria-expanded={dayOpen} className="flex-1 min-w-0 text-left py-1">
                          <span className="block font-bold truncate">{day.name}</span>
                          <span className="block text-[13px] text-zinc-400 truncate">{meta}{done && <span style={{ color: ACCENT_TEXT }}> · пройдена {fmtDate(done, true)}</span>}</span>
                        </button>
                        {done ? (
                          <button onClick={async () => { if (await ask(`«${day.name}» уже пройдена ${fmtDate(done, true)}. Пройти ещё раз?`, { ok: "Пройти" })) startDay(day.id, day.name); }}
                            title={`Пройдена ${fmtDate(done, true)} — пройти ещё раз`} aria-label={`Пройдена ${fmtDate(done, true)}. Пройти ещё раз`}
                            className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-950 hover:opacity-90 transition" style={{ background: "var(--accent)" }}>
                            <Check size={19} strokeWidth={2.75} />
                          </button>
                        ) : (
                          <button onClick={() => startDay(day.id, day.name)} aria-label={`Начать: ${day.name}`} title="Начать тренировку"
                            className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center hover:opacity-90 transition" style={{ color: ACCENT_TEXT, background: "color-mix(in srgb, var(--accent) 16%, transparent)" }}>
                            <Play size={18} />
                          </button>
                        )}
                      </div>
                      {dayOpen && renderDayExpanded(day)}
                    </div>
                  );
                };

                const sortedMesos = [...mesocycles].sort((a, b) => a.position - b.position).filter((m) => m.visibleToClient !== false && !m.archivedAt);

                return (
                  <>
                    {todayDay && (
                      <div className="border rounded-xl p-3 flex items-center gap-3" style={{ borderColor: "var(--accent)", background: "color-mix(in srgb, var(--accent) 8%, transparent)" }}>
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-semibold mb-0.5" style={{ color: ACCENT_TEXT }}>Сегодня</p>
                          <p className="font-semibold text-zinc-100 truncate">{todayDay.name}</p>
                          <p className="text-xs text-zinc-500 mt-0.5">{todayDay.exercises.length} упр.</p>
                        </div>
                        <button onClick={() => startDay(todayDay.id, todayDay.name)} className="flex items-center gap-1.5 text-zinc-950 font-bold rounded-xl px-4 h-11 text-sm hover:opacity-90 transition shrink-0" style={{ background: "var(--accent)" }}>
                          <Play size={16} /> Начать
                        </button>
                      </div>
                    )}
                    {!hasMesos ? (
                      visibleDays.map(renderDay)
                    ) : (
                      <>
                        {sortedMesos.map((meso) => {
                          const days = visibleDays.filter((d) => d.mesocycleId === meso.id);
                          if (days.length === 0) return null;
                          return (
                            <div key={meso.id} className="rounded-xl border border-cyan-400/20 overflow-hidden">
                              <div className="px-3 py-2 flex items-center gap-1.5 bg-cyan-400/5 border-b border-cyan-400/15">
                                <Layers size={12} className="text-cyan-400/70 shrink-0" />
                                <span className="text-sm font-semibold text-cyan-300">{meso.name}</span>
                              </div>
                              <div className="p-2 space-y-2">
                                {days.map(renderDay)}
                              </div>
                            </div>
                          );
                        })}
                        {visibleDays.filter((d) => !d.mesocycleId || !mesocycles.find((m) => m.id === d.mesocycleId)).map(renderDay)}
                      </>
                    )}
                  </>
                );
              })()}
            </div>
          )}

          {/* Пройденные — session history */}
          {programSub === "completed" && (
            <div className="space-y-2">
              {sortedSessions.length === 0 && (progressHook.error ? <LoadError onRetry={() => { reloadProgress(); }} /> : <p className="text-sm text-zinc-600 text-center py-8">Проведённых тренировок пока нет</p>)}
              {sortedSessions.map((s) => {
                const isOpen = openDetails === s.id;
                return (
                  <div key={s.id} className="bg-zinc-900 border border-zinc-800 rounded-xl overflow-hidden">
                    <button onClick={() => setOpenDetails(isOpen ? null : s.id)} className="w-full flex items-center justify-between gap-2 px-3 py-2.5 hover:bg-zinc-800/40 transition text-left">
                      <div className="min-w-0">
                        <p className="font-semibold text-sm truncate">{s.dayName}</p>
                        <p className="text-xs text-zinc-500">{fmtDate(s.date, true)} · {s.done}/{s.total} упр.{skippedCount(s) > 0 && <span className="text-red-400"> · ✕ {skippedCount(s)}</span>}{s.fromClient && " · сам"}</p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {s.wellbeing ? <FeelingBadge kind="wellbeing" value={s.wellbeing} withLabel={false} /> : null}
                        {!!s.clientRating && <span style={{ color: ACCENT_TEXT }} className="text-xs font-semibold">{s.clientRating}/5</span>}
                        <CheckCircle2 size={15} style={{ color: ACCENT_TEXT }} />
                      </div>
                    </button>
                    {isOpen && (
                      <div className="border-t border-zinc-800 px-3 py-3 space-y-3 bg-zinc-800/20">
                        <div className="flex gap-4 text-sm flex-wrap">
                          {s.wellbeing ? <span className="text-zinc-400">Самочувствие <FeelingBadge kind="wellbeing" value={s.wellbeing} /></span> : null}
                          {s.mood ? <span className="text-zinc-400">Настроение <FeelingBadge kind="mood" value={s.mood} /></span> : null}
                          {!!s.clientRating && <span className="text-zinc-400">Оценка <span style={{ color: ACCENT_TEXT }} className="font-semibold">{s.clientRating}/5</span></span>}
                        </div>
                        {s.items && s.items.length > 0 && (
                          <div className="space-y-2">
                            {s.items.map((item, idx) => {
                              const facts = (item.actualSets ?? []).map((r, i) => ({ ...r, n: i + 1 })).filter(isFact); // неотмеченные не показываем
                              const hasActual = facts.length > 0;
                              return (
                                <div key={idx} className="bg-zinc-900 rounded-xl px-3 py-2 text-xs space-y-1">
                                  {itemStatusIn(s, item) === "skipped"
                                    ? <p className="font-medium text-sm text-zinc-400 flex items-center gap-1.5"><span className="text-red-400" aria-hidden>✕</span><span className="line-through">{item.name}</span><span className="text-xs text-red-400 no-underline">не выполнено</span></p>
                                    : <p className="font-medium text-sm text-zinc-200">{item.name}</p>}
                                  {item.plannedSummary && (
                                    <p className="text-zinc-500">План: {item.plannedSummary}</p>
                                  )}
                                  {hasActual && (
                                    <p className="text-zinc-300">Факт: {facts.map((r) => `${r.n}) ${fmtSetDrops(r)}${r.rpe ? ` RPE ${fmtRpe(r.rpe)}` : ""}`).join(" · ")}</p>
                                  )}
                                  {item.effort > 0 && (
                                    <p className="text-zinc-500 flex items-center gap-1">
                                      Нагрузка (старая шкала): {Array.from({ length: item.effort }).map((_, k) => <Flame key={k} size={11} className="text-orange-400 inline" />)}
                                    </p>
                                  )}
                                  {item.note && <p className="text-zinc-500 italic">{item.note}</p>}
                                </div>
                              );
                            })}
                          </div>
                        )}
                        {s.review && <div className="text-sm text-zinc-300 bg-zinc-900/60 rounded-lg p-2 flex gap-1.5"><MessageSquare size={14} style={{ color: ACCENT_TEXT }} className="shrink-0 mt-0.5" /> {s.review}</div>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

        </div>
      )}

      {/* ── ПИТАНИЕ: дневник по приёмам пищи; старые итоги дня видны как «Запись за день» ── */}
      {tab === "nutrition" && <NutritionDiary clientId={client.id} legacyLogs={nutritionLogs} measurements={measurements} />}

      {/* ── ОТЧЁТНОСТЬ ── */}
      {tab === "reporting" && (
        <div className="space-y-3">
          <h2 className="text-2xl font-extrabold tracking-tight pt-1">Прогресс</h2>
          <div className="flex gap-1 bg-zinc-900 border border-zinc-800 rounded-xl p-1">
            {(["exercises", "body", "activity"] as ReportSub[]).map((k) => {
              const meta: Record<ReportSub, { label: string; icon: typeof Ruler }> = {
                exercises: { label: "Веса", icon: TrendingUp },
                body: { label: "Замеры", icon: Ruler },
                activity: { label: "Активность", icon: Activity },
              };
              const t = meta[k];
              return (
                <button key={k} onClick={() => setReportSub(k)} className={`${SUB_BTN} flex-1 !px-1 flex items-center justify-center ${reportSub === k ? "text-zinc-950" : "text-zinc-400 hover:text-zinc-100"}`} style={reportSub === k ? { background: "var(--accent)" } : undefined}>
                  {t.label}
                </button>
              );
            })}
          </div>
          {/* Упражнения: веса по тренировкам и заметки тренера (раньше — в «Программе») */}
          {reportSub === "exercises" && (
            <div className="space-y-4">
              {planHook.plan && <MetricsView days={planHook.plan.days} metrics={progressHook.metrics} sessions={progressHook.sessions} addMetric={progressHook.addMetric} deleteMetric={progressHook.deleteMetric} />}
              {progressHook.progress.length > 0 && (
                <div>
                  <p className="text-sm text-zinc-400 mb-2">Заметки тренера</p>
                  <div className="space-y-1.5">
                    {progressHook.progress.map((p) => (
                      <div key={p.id} className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2 text-sm">
                        <p className="text-xs text-zinc-500">{fmtDate(p.date)}</p><p>{p.text}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {!planHook.plan && <p className="text-sm text-zinc-600 text-center py-8">Нет активного плана</p>}
            </div>
          )}
          {reportSub === "body" && <BodyTab clientId={client.id} measurements={measurements} setMeasurements={setMeasurements} loadFailed={!!failed.measurements} onRetry={() => refresh()} />}
          {reportSub === "activity" && <ActivityTab clientId={client.id} activities={activities} setActivities={setActivities} accent={profile.accentColor} loadFailed={!!failed.activities} onRetry={() => refresh()} />}
        </div>
      )}

      {/* #6 Session overlay — renders on top; minimized shows bottom bar only */}
      {activeSession && activeDay && (
        <ClientSessionView
          media={media}
          trainerId={client.trainerId}
          minimized={sessionMinimized}
          onMinimize={() => setSessionMinimized(true)}
          onExpand={() => setSessionMinimized(false)}
          accent={profile.accentColor}
          day={activeDay}
          lastTime={lastTimeFor(progressHook.sessions, activeDay)}
          prevByName={lastFactsByName(progressHook.sessions)}
          startedAt={activeSession.startedAt}
          // Начатая без сервера: на сервере ещё может «идти» прошлая — её прогресс не перетираем
          onProgress={(p) => activeSession.offlineStart ? undefined : portalApi.updateSessionProgress(client.id, p).catch((e) => console.error("[ClientPortal] прогресс тренировки не ушёл тренеру:", e))}
          onCancel={async () => { try { if (!activeSession.offlineStart) await portalApi.cancelSession(client.id); } catch (e) { console.error("[ClientPortal] cancelSession:", e); } finally { setActiveSession(null); setSessionMinimized(false); } }}
          onFinish={async (metrics, session, planPatch) => {
            try {
              const { queued } = await portalApi.finishClientOrQueue({
                clientId: client.id, trainerId: client.trainerId, planId: activeSession.planId, dayId: activeSession.dayId,
                dayName: activeSession.dayName, metrics, session, offlineStart: activeSession.offlineStart, planPatch,
              });
              // Сразу, не дожидаясь эффекта: выгрузи iOS приложение сейчас — тренировка, уже стоящая
              // в очереди, не поднялась бы снова как идущая (второе «Завершить» списало бы дважды)
              removeKey(OFFLINE_KEY);
              track("action", "workout_finish", { queued });
              if (queued) notify("Нет интернета — тренировка сохранена на телефоне и отправится сама, как только появится сеть.", "info");
              else {
                // Этап 12: экран-итог с числами и салютом
                celebrate({ ...statsOf(session), title: "Тренировка завершена", sub: activeSession.dayName, accent: profile.accentColor });
                await progressHook.reload().catch((err) => console.error("[ClientPortal] reload:", err));
                // П.3: результат записан и в день плана — перечитываем план
                planHook.reload();
              }
              setActiveSession(null);
              setSessionMinimized(false);
            } catch (e) {
              console.error("[ClientPortal] finish session:", e);
              notify(humanError(e, "Не удалось сохранить тренировку. Попробуй ещё раз"), "error");
              throw e;
            }
          }}
        />
      )}
      {activeSession && !activeDay && (
        <div className="fixed bottom-0 left-0 right-0 z-50 bg-zinc-900 border-t border-zinc-700 px-4 py-3 text-sm text-zinc-400 flex items-center gap-3" style={{ paddingBottom: "calc(0.75rem + env(safe-area-inset-bottom))" }}>
          {/* План загрузился, а дня в нём нет — тренер убрал или сменил его. Раньше здесь была
              вечная «Загрузка» без выхода; теперь тренировку можно закрыть */}
          {planHook.loading || !planHook.plan ? "Загрузка тренировки…" : <>
            <span className="flex-1">Тренер изменил план — этого дня в нём больше нет, тренировку не записать. Закрой её и начни нужный день.</span>
            <button onClick={async () => { try { if (!activeSession.offlineStart) await portalApi.cancelSession(client.id); } catch (e) { console.error("[ClientPortal] cancelSession:", e); } finally { setActiveSession(null); setSessionMinimized(false); } }}
              className="shrink-0 h-10 px-3 rounded-xl bg-zinc-800 text-zinc-100 font-semibold hover:bg-zinc-700 transition">Закрыть</button>
          </>}
        </div>
      )}
      {showDocs && <LegalList slugs={["privacy", "consent-client", "terms"]} onClose={() => setShowDocs(false)} />}
      {showPinSettings && <PinSettingsModal onClose={() => setShowPinSettings(false)} />}
      {showPassword && <ChangePasswordModal onClose={() => setShowPassword(false)} />}
      {showSettings && (
        <ClientSettingsModal clientId={client.id} initial={profile} onClose={() => setShowSettings(false)} onSaved={(p) => setProfile(p)} />
      )}
    </div>
  );
}
