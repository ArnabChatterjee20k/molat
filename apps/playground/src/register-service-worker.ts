// Registers the app-shell service worker, in production builds only (the dev server serves modules that
// change on every edit, so it must not be cached), and only where the browser has service workers.
const env = (import.meta as ImportMeta & { env?: { PROD?: boolean; BASE_URL?: string } }).env;

if (env?.PROD && "serviceWorker" in navigator) {
  navigator.serviceWorker.register(`${env.BASE_URL ?? "/"}service-worker.js`).catch((error: unknown) => {
    console.warn("The offline app shell is not available:", error);
  });
}
