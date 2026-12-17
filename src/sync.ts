/* ============================================================
   Euro Desiigns — start-up (loaded first, before the app)

   The server is the only source of truth. This file loads the app
   scripts, checks whether the browser already has a valid login
   (cookie), loads the data, then starts the app. While a user is
   signed in it polls the server every few seconds so changes made
   by other people appear without a manual refresh.
   ============================================================ */
'use strict';

const SYNC_BUILD = '102';
const SYNC_SCRIPTS = ['data', 'app'];

window.qtDeferBoot = true;

function syncLoadScripts(done: () => void) {
  SYNC_SCRIPTS.forEach((name, i) => {
    const s = document.createElement('script');
    s.src = 'js/' + name + '.js?b=' + SYNC_BUILD;
    s.async = false; // keep execution order
    if (i === SYNC_SCRIPTS.length - 1) s.onload = done;
    document.body.appendChild(s);
  });
}

let syncPollTimer: ReturnType<typeof setInterval> | null = null;

async function syncPollOnce() {
  if (document.hidden || !session || _busy) return;
  try { if (await pullState(false)) liveRefresh(); } catch { /* offline or signed out: try again next tick */ }
}

function syncStartLive() {
  if (syncPollTimer) return;
  syncPollTimer = setInterval(syncPollOnce, 6000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncPollOnce(); });
  window.addEventListener('focus', () => syncPollOnce());
}

async function syncStart() {
  try { QUICK = (await api('GET', 'auth/config')).quick || []; } catch { QUICK = []; }
  try { applyMe(await api('GET', 'auth/me')); await pullState(); }
  catch { session = null; saveSession(); }
  boot();
  syncStartLive();
}

syncLoadScripts(() => {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', syncStart); else syncStart();
});
