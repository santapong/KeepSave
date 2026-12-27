import { useSyncExternalStore } from 'react';

const EVENT = 'keepsave-motion-change';
const KEY = 'keepsave_motion';
const QUERY = '(prefers-reduced-motion: reduce)';
const CONTRAST = '(forced-colors: active)';

function setPreference(value: string | null) {
  document.documentElement.dataset.motion = value === 'off' ? 'off' : 'on';
}

// Apply the stored preference before the first application paint. No storage
// or application hooks are included in the standalone public landing build.
export function restoreMotionPreference() {
  try {
    const value = localStorage.getItem(KEY);
    if (value === 'off' || value === 'on') setPreference(value);
  } catch { /* The document preference works without storage. */ }
}

function subscribe(callback: () => void) {
  const queries = [window.matchMedia?.(QUERY), window.matchMedia?.(CONTRAST)];
  for (const media of queries) media?.addEventListener?.('change', callback);
  const storage = (event: StorageEvent) => {
    if (event.key !== KEY && event.key !== null) return;
    setPreference(event.newValue);
    callback();
  };
  window.addEventListener(EVENT, callback);
  window.addEventListener('storage', storage);
  const observer = typeof MutationObserver === 'function' ? new MutationObserver(callback) : undefined;
  observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });
  return () => {
    for (const media of queries) media?.removeEventListener?.('change', callback);
    window.removeEventListener(EVENT, callback);
    window.removeEventListener('storage', storage);
    observer?.disconnect();
  };
}

function snapshot() {
  // Keep the system preference distinct so an already paused control is
  // disabled immediately if the OS begins requesting reduced motion.
  if (window.matchMedia?.(QUERY).matches || window.matchMedia?.(CONTRAST).matches) return 'reduced';
  const local = document.documentElement.dataset.motion;
  if (local) return local === 'off' ? 'paused' : 'active';
  try { if (localStorage.getItem(KEY) === 'off') return 'paused'; } catch { /* Optional. */ }
  return 'active';
}

export function useMotion() {
  const state = useSyncExternalStore(subscribe, snapshot, () => 'reduced');
  function toggle() {
    if (state === 'reduced') return;
    const value = state === 'paused' ? 'on' : 'off';
    setPreference(value);
    try { localStorage.setItem(KEY, value); } catch { /* This visit still works. */ }
    window.dispatchEvent(new Event(EVENT));
  }
  return { paused: state !== 'active', reduced: state === 'reduced', toggle };
}
