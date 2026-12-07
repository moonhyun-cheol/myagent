import { durableSetItem } from './durableUiState';

export const MINIMIZE_TO_TRAY_STORAGE_KEY = 'myagent.minimize-to-tray-on-close';
export const UPDATE_AUTO_CHECK_STORAGE_KEY = 'myagent.update-auto-check';
export const UPDATE_POLL_INTERVAL_STORAGE_KEY = 'myagent.update-poll-interval-ms';
export const APP_PREFERENCES_CHANGED_EVENT = 'myagent:app-preferences-changed';

export const UPDATE_POLL_INTERVAL_OPTIONS = [
  { label: '1시간', ms: 60 * 60 * 1000 },
  { label: '30분', ms: 30 * 60 * 1000 },
  { label: '15분', ms: 15 * 60 * 1000 },
] as const;

type ShellWebViewHost = {
  postMessage: (message: unknown) => void;
  addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
  removeEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
};

function shellWebView(): ShellWebViewHost | null {
  const chrome = (window as unknown as { chrome?: { webview?: ShellWebViewHost } }).chrome;
  return chrome?.webview ?? null;
}

export function loadMinimizeToTrayOnClose(): boolean {
  const stored = window.localStorage.getItem(MINIMIZE_TO_TRAY_STORAGE_KEY);
  return stored === null ? true : stored !== 'false';
}

export function loadUpdateAutoCheckEnabled(): boolean {
  const stored = window.localStorage.getItem(UPDATE_AUTO_CHECK_STORAGE_KEY);
  return stored === null ? true : stored !== 'false';
}

export function loadUpdatePollIntervalMs(): number {
  const stored = Number(window.localStorage.getItem(UPDATE_POLL_INTERVAL_STORAGE_KEY));
  const fallback = UPDATE_POLL_INTERVAL_OPTIONS[0].ms;
  if (!Number.isFinite(stored)) return fallback;
  return UPDATE_POLL_INTERVAL_OPTIONS.some((option) => option.ms === stored) ? stored : fallback;
}

export function subscribeCloseBehavior(onValue: (value: boolean) => void): () => void {
  const shell = shellWebView();
  if (!shell) {
    onValue(loadMinimizeToTrayOnClose());
    return () => {};
  }
  const listener = ({ data }: MessageEvent) => {
    if (data?.type !== 'app.closeBehavior.current' || typeof data.minimizeToTray !== 'boolean') return;
    try { localStorage.setItem(MINIMIZE_TO_TRAY_STORAGE_KEY, String(data.minimizeToTray)); } catch { /* cache only */ }
    onValue(data.minimizeToTray);
  };
  shell.addEventListener('message', listener);
  shell.postMessage({ type: 'app.closeBehavior.get' });
  return () => shell.removeEventListener('message', listener);
}

export function subscribeUpdateSettings(onValue: (enabled: boolean, pollIntervalMs: number) => void): () => void {
  const shell = shellWebView();
  if (!shell) {
    onValue(loadUpdateAutoCheckEnabled(), loadUpdatePollIntervalMs());
    return () => {};
  }
  const listener = ({ data }: MessageEvent) => {
    if (data?.type !== 'app.update.settings.current' || typeof data.enabled !== 'boolean'
      || !UPDATE_POLL_INTERVAL_OPTIONS.some(option => option.ms === data.pollIntervalMs)) return;
    try {
      localStorage.setItem(UPDATE_AUTO_CHECK_STORAGE_KEY, String(data.enabled));
      localStorage.setItem(UPDATE_POLL_INTERVAL_STORAGE_KEY, String(data.pollIntervalMs));
    } catch { /* cache only */ }
    onValue(data.enabled, data.pollIntervalMs);
  };
  shell.addEventListener('message', listener);
  shell.postMessage({ type: 'app.update.settings.get' });
  return () => shell.removeEventListener('message', listener);
}

export function saveMinimizeToTrayOnClose(enabled: boolean): void {
  const shell = shellWebView();
  if (shell) shell.postMessage({ type: 'app.closeBehavior.set', minimizeToTray: enabled });
  else durableSetItem(MINIMIZE_TO_TRAY_STORAGE_KEY, String(enabled));
  window.dispatchEvent(new CustomEvent(APP_PREFERENCES_CHANGED_EVENT));
}

export function saveUpdateAutoCheckEnabled(enabled: boolean): void {
  const shell = shellWebView();
  if (shell) shell.postMessage({ type: 'app.update.settings', enabled });
  else durableSetItem(UPDATE_AUTO_CHECK_STORAGE_KEY, String(enabled));
  window.dispatchEvent(new CustomEvent(APP_PREFERENCES_CHANGED_EVENT));
}

export function saveUpdatePollIntervalMs(ms: number): void {
  const shell = shellWebView();
  if (shell) shell.postMessage({ type: 'app.update.settings', pollIntervalMs: ms });
  else durableSetItem(UPDATE_POLL_INTERVAL_STORAGE_KEY, String(ms));
  window.dispatchEvent(new CustomEvent(APP_PREFERENCES_CHANGED_EVENT));
}

export function triggerUpdateCheckNow(): void {
  shellWebView()?.postMessage({ type: 'app.update.check', manual: true });
}

/** Desktop shell only: zip local crash/hang/startup logs onto the Desktop. */
export function canCollectDiagnostics(): boolean {
  return shellWebView() !== null;
}

export function collectDiagnosticsBundle(): boolean {
  const host = shellWebView();
  if (!host) return false;
  host.postMessage({ type: 'app.diagnostics.collect' });
  return true;
}
