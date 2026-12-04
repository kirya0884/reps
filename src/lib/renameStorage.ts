// Переименование 2026-12: ключи "trainerhub-*" → "reps-*". Один раз переносим старые
// значения, чтобы у пользователей не сбросились тема, закрепы, PIN-доверие и т.п.
// Подключается первым импортом в main.tsx — до модулей, которые читают эти ключи.
try {
  for (const k of Object.keys(localStorage)) {
    if (!k.startsWith("trainerhub-")) continue;
    const next = "reps-" + k.slice("trainerhub-".length);
    const v = localStorage.getItem(k);
    if (v !== null && localStorage.getItem(next) === null) localStorage.setItem(next, v);
    localStorage.removeItem(k);
  }
} catch { /* приватный режим / нет доступа к хранилищу */ }

export {};
