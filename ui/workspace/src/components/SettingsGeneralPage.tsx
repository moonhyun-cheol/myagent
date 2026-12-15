import { SettingsApplicationsSection } from './SettingsApplicationsSection';
import { SettingsInstallRootSection } from './SettingsInstallRootSection';
import { SettingsLifecycleSection } from './SettingsLifecycleSection';
import { SettingsTroubleshootSection } from './SettingsTroubleshootSection';
import { ThemeSettings } from './ThemeSettings';

export function SettingsGeneralPage({ readOnly, onFeatures }: { readOnly: boolean; onFeatures: () => void }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-ink px-8 py-7">
      <header className="mb-6 pr-12">
        <h2 className="text-xl font-semibold">일반</h2>

      </header>
      <ThemeSettings />
      <SettingsLifecycleSection readOnly={readOnly} />
      <SettingsApplicationsSection readOnly={readOnly} />
      <button type="button" onClick={onFeatures} data-testid="settings-manage-features" className="mt-5 flex w-full items-center justify-between border-t border-line pt-5 text-sm font-medium hover:text-accent">
        추가 기능 설치 및 관리 <span aria-hidden>→</span>
      </button>
      <details className="mt-5 border-t border-line py-4" data-testid="settings-diagnostics">
        <summary className="cursor-pointer text-sm font-medium">설치 경로 및 문제 해결</summary>
        <SettingsInstallRootSection />
        <SettingsTroubleshootSection />
      </details>
    </div>
  );
}
