import { useState } from 'react';
import type { ConversationStorage } from '../api/myAgentClient';

function formatStorageMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)}MB` : `${mb.toFixed(1)}MB`;
}

/**
 * N2: shown above the composer when the stored conversation reached the core threshold
 * (`threshold_bytes`, limits ledger). Two ways out: shrink stored tool output in place, or carry
 * a summary into a new conversation. Hidden for this conversation once closed.
 */
export function LargeConversationNotice({
  sessionId, storage, disabled, onCompact, onContinue,
}: {
  sessionId: string;
  storage: ConversationStorage;
  disabled: boolean;
  onCompact: () => Promise<{ beforeBytes: number; afterBytes: number; changedRows: number }>;
  onContinue: () => Promise<void>;
}) {
  const [closedFor, setClosedFor] = useState<string | null>(null);
  const [working, setWorking] = useState<'compact' | 'continue' | null>(null);
  const [result, setResult] = useState<{ sessionId: string; text: string; tone: 'ok' | 'warn' } | null>(null);
  const shownResult = result?.sessionId === sessionId ? result : null;
  if (closedFor === sessionId) return null;
  if (storage.bytes < storage.threshold_bytes && !shownResult) return null;

  const run = async (kind: 'compact' | 'continue') => {
    if (working) return;
    setWorking(kind);
    try {
      if (kind === 'compact') {
        const out = await onCompact();
        setResult(out.changedRows > 0
          ? { sessionId, tone: 'ok', text: `실행 기록을 정리했습니다: ${formatStorageMb(out.beforeBytes)} → ${formatStorageMb(out.afterBytes)}` }
          : { sessionId, tone: 'warn', text: '더 줄일 실행 기록이 없습니다. 새 대화로 이어가기를 권장합니다.' });
      } else {
        await onContinue();
      }
    } catch (error) {
      setResult({ sessionId, tone: 'warn', text: error instanceof Error ? error.message : '작업에 실패했습니다.' });
    } finally {
      setWorking(null);
    }
  };

  const large = storage.bytes >= storage.threshold_bytes;
  return (
    <div className="large-conversation-notice mb-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[11px] text-text"
      role="status" data-testid="large-conversation-notice">
      {large ? (
        <p>
          이 대화의 저장 크기가 <b>{formatStorageMb(storage.bytes)}</b>입니다 (기준 {formatStorageMb(storage.threshold_bytes)}).
          대화를 열거나 저장할 때 느려질 수 있습니다.
        </p>
      ) : null}
      {shownResult ? (
        <p className={shownResult.tone === 'ok' ? 'text-emerald-400' : 'text-warning'}>{shownResult.text}</p>
      ) : null}
      <div className="mt-1.5 flex flex-wrap gap-2">
        {large ? (
          <>
            <button type="button" className="rounded border border-line px-2 py-0.5 hover:bg-ink disabled:opacity-50"
              disabled={disabled || working !== null} onClick={() => void run('compact')}
              title="도구 실행 결과를 건당 최근 200,000자만 남깁니다. 대화 내용과 답변은 그대로입니다.">
              {working === 'compact' ? '정리 중…' : '실행 기록 정리'}
            </button>
            <button type="button" className="rounded border border-line px-2 py-0.5 hover:bg-ink disabled:opacity-50"
              disabled={disabled || working !== null} onClick={() => void run('continue')}
              title="지금까지의 대화를 요약해 새 대화로 엽니다. 이 대화는 그대로 남습니다.">
              {working === 'continue' ? '요약 중…' : '새 대화로 이어가기'}
            </button>
          </>
        ) : null}
        <button type="button" className="rounded px-2 py-0.5 text-muted hover:bg-ink"
          onClick={() => { setClosedFor(sessionId); setResult(null); }}>
          닫기
        </button>
      </div>
    </div>
  );
}
