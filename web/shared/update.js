// Keeps an installed web app current without reinstalling. A new build is picked up in the background and the page
// reloads itself, but only once the user has not typed anything since their last submit, so nothing they wrote is lost.
export function keepCurrent(swUrl, { checkEveryMs = 30 * 60e3, retryEveryMs = 15e3 } = {}) {
  if (!('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  const hadController = !!sw.controller;
  let dirty = false;
  let pending = false;
  let reloading = false;

  document.addEventListener('input', () => { dirty = true; }, true);
  document.addEventListener('submit', () => { dirty = false; }, true);

  const reloadWhenSafe = () => {
    if (reloading || dirty) return;
    reloading = true;
    location.reload();
  };

  sw.addEventListener('controllerchange', () => {
    // The first install claims the page without a previous version; only a real replacement reloads it.
    if (!hadController) return;
    pending = true;
    reloadWhenSafe();
  });
  setInterval(() => { if (pending) reloadWhenSafe(); }, retryEveryMs);

  sw.register(swUrl).then((reg) => {
    const check = () => reg.update().catch(() => {});
    setInterval(check, checkEveryMs);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  }).catch(() => {});
}
