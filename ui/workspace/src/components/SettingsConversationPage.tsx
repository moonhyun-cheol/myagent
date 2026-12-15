import { PersonalInstructions } from './SettingsAgentPage';
import {
  setConversationDisplayPreference,
  useConversationDisplayPreferences,
} from '../lib/conversationDisplayPreferences';

export function SettingsConversationPage({ readOnly }: { readOnly: boolean }) {
  const prefs = useConversationDisplayPreferences();

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-ink px-8 py-7">
      <header className="mb-6 pr-12">
        <h2 className="text-xl font-semibold">대화 및 개인화</h2>
      </header>

      <section className="mb-6 max-w-3xl">
        <h3 className="font-medium">대화 표시</h3>

        <div className="space-y-4">
          <label className="flex cursor-pointer items-start justify-between gap-5 rounded-xl border border-border bg-panel/50 px-4 py-3">
            <span>
              <span className="block text-sm font-medium text-text">사용 토큰 표시</span>
              <span className="mt-1 block text-xs leading-5 text-muted">
                응답이 끝난 뒤 말풍선 아래에 입력·출력 토큰 수를 표시합니다.
              </span>
            </span>
            <input
              type="checkbox"
              checked={prefs.showTokens}
              disabled={readOnly}
              onChange={(event) => setConversationDisplayPreference('showTokens', event.target.checked)}
              className="mt-1 h-4 w-4 shrink-0 accent-accent"
              aria-label="사용 토큰 표시"
            />
          </label>

          <label className="flex cursor-pointer items-start justify-between gap-5 rounded-xl border border-border bg-panel/50 px-4 py-3">
            <span>
              <span className="block text-sm font-medium text-text">시간 정보 표시</span>
              <span className="mt-1 block text-xs leading-5 text-muted">
                요청·응답 시각과 응답 소요시간(mm:ss)을 표시합니다.
              </span>
            </span>
            <input
              type="checkbox"
              checked={prefs.showTime}
              disabled={readOnly}
              onChange={(event) => setConversationDisplayPreference('showTime', event.target.checked)}
              className="mt-1 h-4 w-4 shrink-0 accent-accent"
              aria-label="시간 정보 표시"
            />
          </label>
        </div>
      </section>
      <PersonalInstructions readOnly={readOnly} />
    </div>
  );
}
