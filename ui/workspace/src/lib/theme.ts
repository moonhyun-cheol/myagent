import { useSyncExternalStore } from 'react';
import { durableSetItem } from './durableUiState';

export type ThemePreference = 'system' | 'light' | 'dark';
export const THEME_KEY = 'my-agent.appearance.v1';
const listeners = new Set<() => void>();
const valid = (value: string | null): ThemePreference => value === 'light' || value === 'dark' ? value : 'system';
function load(): ThemePreference {
  try { return valid(localStorage.getItem(THEME_KEY)); } catch { return 'system'; }
}
let preference = load();
const media = window.matchMedia('(prefers-color-scheme: dark)');
let snapshot = { preference, resolved: preference === 'system' ? (media.matches ? 'dark' : 'light') : preference };

const webview = (window as unknown as {
  chrome?: { webview?: {
    postMessage: (message: unknown) => void;
    addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
  } };
}).chrome?.webview;
let shellThemeReceived = false;

function apply() {
  const resolved: 'light' | 'dark' = preference === 'system' ? (media.matches ? 'dark' : 'light') : preference;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;

  if (snapshot.preference === preference && snapshot.resolved === resolved) return;
  snapshot = { preference, resolved };
  listeners.forEach(listener => listener());
}

/** Call before React mounts, so native controls and the initial paint agree. */
export function initializeTheme() {
  apply();
  webview?.addEventListener('message', ({ data }) => {
    if (data?.type !== 'app.theme.current' || !['system', 'light', 'dark'].includes(data.preference)) return;
    shellThemeReceived = true;
    preference = valid(data.preference);
    try { localStorage.setItem(THEME_KEY, preference); } catch { /* cache only */ }
    apply();
  });
  webview?.postMessage({ type: 'app.theme.get' });
}

/** Re-read after durable UI state hydration replaced the per-origin cache. */
export function reloadThemePreference() {
  if (!webview || !shellThemeReceived) preference = load();
  apply();
}
media.addEventListener('change', apply);
window.addEventListener('storage', event => {
  if (webview || (event.key !== THEME_KEY && event.key !== null)) return;
  preference = load();
  apply();
});

export function setThemePreference(value: ThemePreference): boolean {
  preference = valid(value);
  if (webview) {
    apply();
    webview.postMessage({ type: 'app.theme.set', preference, resolved: snapshot.resolved });
    return true;
  }
  let saved = true;
  try { durableSetItem(THEME_KEY, preference); } catch { saved = false; }
  apply();
  return saved;
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function useTheme() {
  return useSyncExternalStore(subscribe, () => snapshot);
}
