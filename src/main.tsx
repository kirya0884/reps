// Первым: перенос старых ключей trainerhub-* → reps-* до чтения их модулями
import "./lib/renameStorage";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import ErrorScreen from "./components/ErrorScreen";
import DialogHost from "./components/DialogHost";
import WorkoutDone from "./components/WorkoutDone";
import OutboxBadge from "./components/OutboxBadge";
// Шрифт в бандле, а не с Google Fonts: PWA должна работать в зале без сети,
// а woff2 попадают в precache сервис-воркера (globPatterns в vite.config.ts)
import "@fontsource-variable/onest";
import "@fontsource-variable/unbounded";
import "./index.css";
import { registerSW } from "virtual:pwa-register";
import { beforeReload, hasUnsaved } from "./lib/unsavedGuard";
// Ловим «можно установить» (Android) с самого старта — кабинет клиента загрузится позже события
import "./lib/install";
import { trackError } from "./lib/events";
import { isNetworkError } from "./lib/outbox";

// Ошибки с телефонов — в журнал событий (см. trackError). Сбои сети и шум браузера не пишем.
const noise = /ResizeObserver loop|^Script error.?$|Load failed|Failed to fetch|NetworkError|AbortError/i;
window.addEventListener("error", (e) => {
  if (!noise.test(e.message)) trackError("error", e.message, { at: `${(e.filename || "").split("/").pop()}:${e.lineno}` });
});
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason as { message?: string; name?: string } | undefined;
  const msg = r?.message ?? String(r);
  if (!noise.test(msg) && !noise.test(r?.name ?? "") && !isNetworkError(r)) trackError("promise", msg);
});
document.addEventListener("securitypolicyviolation", (e) => {
  trackError("csp", `${e.effectiveDirective} ${e.blockedURI}`.slice(0, 200));
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorScreen><App /><DialogHost /><WorkoutDone /><OutboxBadge /></ErrorScreen>
  </React.StrictMode>
);

// Новая версия ставится сама в безопасный момент: в первые секунды после запуска или
// возврата в приложение, если нет идущей тренировки и не открыто ни одно окно (там может
// быть недописанный текст). Кнопку не замечали — телефоны неделями сидели на старой сборке.
// Иначе висит кнопка, а попытка повторяется при следующем возврате.
const SAFE_WINDOW = 15_000;
let shownAt = Date.now();
let pending = false;
const safeToReload = () => {
  try {
    if (Object.keys(localStorage).some((k) => k.startsWith("th-active-workout-v2-"))) return false;
  } catch { /* нет доступа к хранилищу — тогда судим только по окнам */ }
  // Очередь сохранений плана живёт в памяти, досылка в полёте оборвалась бы — ждём
  if (hasUnsaved()) return false;
  return !document.querySelector('[aria-modal="true"], [data-workout]');
};
const applyIfSafe = () => {
  if (!pending || document.hidden || Date.now() - shownAt > SAFE_WINDOW || !safeToReload()) return false;
  pending = false;
  updateSW(true);
  return true;
};

// Регистрируем Service Worker с prompt-обновлением
// (не auto-update — не хотим сбрасывать состояние во время тренировки)
const updateSW = registerSW({
  onNeedRefresh() {
    pending = true;
    if (applyIfSafe()) return;
    // Не confirm() — он блокирует мобильный Safari. Висит до клика: если убрать
    // по таймеру, пользователь пропускает её и остаётся на старой версии.
    //
    // B34: классы Tailwind вместо инлайновых стилей — кнопка перестала выбиваться
    // из интерфейса и заодно подхватывает светлую тему (bg-zinc-900 и text-zinc-200
    // переопределены в index.css; дробные вроде bg-zinc-900/95 — нет, поэтому не берём).
    if (document.getElementById("sw-update-btn")) return;
    const btn = document.createElement("button");
    btn.id = "sw-update-btn";
    btn.className = [
      "fixed bottom-[calc(var(--tabbar-h,0px)+1rem)] left-1/2 -translate-x-1/2 z-[9999]",
      "flex items-center gap-2 whitespace-nowrap",
      "bg-zinc-900 border border-zinc-700 rounded-full px-4 py-2",
      "text-xs font-medium text-zinc-200 shadow-lg",
      "hover:border-zinc-500 active:scale-95 transition",
    ].join(" ");

    const dot = document.createElement("span");
    dot.className = "w-1.5 h-1.5 rounded-full bg-lime-400 shrink-0 animate-pulse";
    const label = document.createElement("span");
    label.textContent = "Обновить приложение";
    btn.append(dot, label);

    btn.onclick = async () => {
      btn.disabled = true;
      btn.classList.add("opacity-60");
      dot.remove();
      label.textContent = hasUnsaved() ? "Сохраняем изменения..." : "Обновляем...";
      if (!(await beforeReload())) {
        // Не дождались сохранения — кнопку вернуть, обновиться можно позже
        btn.disabled = false;
        btn.classList.remove("opacity-60");
        btn.prepend(dot);
        label.textContent = "Обновить приложение";
        return;
      }
      label.textContent = "Обновляем...";
      updateSW(true);
    };
    document.body.appendChild(btn);
  },
  onOfflineReady() {
    console.log("[SW] Reps готов к работе офлайн");
  },
  onRegistered(reg) {
    if (!reg) return;
    // PWA с рабочего экрана живёт без перезагрузок неделями — SW сам не узнаёт об обновлении.
    // Проверяем каждые 15 минут и при каждом возврате в приложение.
    // Молчание осознанное: проверка обновления фоновая, сеть может быть недоступна
    const check = () => reg.update().catch(() => {});
    setInterval(check, 15 * 60_000);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      shownAt = Date.now();
      if (!applyIfSafe()) check();
    });
  },
});
