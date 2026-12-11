import { ShieldCheck } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import {
  agentAutopilotModeFromConfig,
  fetchAppConfig,
  fetchApprovalReviewer,
  fetchUserAgentsSettings,
  resetUserAgentsSettings,
  saveApprovalReviewer,
  saveUserAgentsSettings,
  testApprovalReviewer,
  type ApprovalReviewerSettings,
  type UserAgentsSettings,
  setAgentAutopilot,
  setAgentExecutionPreset,
  setAgentReasoning,
  setApprovalDelegation,
  type AgentAutopilotMode,
  type ReasoningLevel,
} from '../api/myAgentClient';
import { ALL_REASONING_SELECT_OPTIONS } from '../lib/reasoning-levels';

interface SettingsAgentPageProps {
  readOnly: boolean;
  onManageWorkspaces: () => void;
}

export function SettingsAgentPage({ readOnly, onManageWorkspaces }: SettingsAgentPageProps) {
  const [autopilot, setAutopilotMode] = useState<AgentAutopilotMode>('auto');
  const [reasoning, setReasoning] = useState<ReasoningLevel>('auto');
  const [approval, setApprovalMode] = useState<'off' | 'safe_local' | 'auto_review'>('off');
  const [workspaceRoot, setWorkspaceRoot] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [reviewer, setReviewer] = useState<ApprovalReviewerSettings | null>(null);
  const [reviewerTest, setReviewerTest] = useState('');
  const [userAgents, setUserAgents] = useState<UserAgentsSettings | null>(null);
  const [userAgentsDraft, setUserAgentsDraft] = useState('');
  const [showTemplateCompare, setShowTemplateCompare] = useState(false);

  useEffect(() => {
    let active = true;
    void fetchUserAgentsSettings()
      .then((settings) => {
        if (!active) return;
        setUserAgents(settings);
        setUserAgentsDraft(settings.content);
        if (settings.template_update_available) setShowTemplateCompare(true);
      })
      .catch(() => { /* older core: section stays hidden */ });
    return () => {
      active = false;
    };
  }, []);

  const handleSaveUserAgents = async () => {
    if (!userAgents) return;
    setBusy(true);
    setMessage('');
    try {
      const next = await saveUserAgentsSettings(userAgentsDraft);
      setUserAgents(next);
      setUserAgentsDraft(next.content);
      setMessage('개인화 지침(AGENTS.md)을 저장했습니다.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '개인화 지침 저장 실패');
    } finally {
      setBusy(false);
    }
  };

  const handleResetUserAgents = async () => {
    if (!userAgents) return;
    setBusy(true);
    setMessage('');
    try {
      const next = await resetUserAgentsSettings();
      setUserAgents(next);
      setUserAgentsDraft(next.content);
      setShowTemplateCompare(false);
      setMessage('개인화 지침을 기본 양식으로 되돌렸습니다.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '개인화 지침 초기화 실패');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let active = true;
    void fetchApprovalReviewer()
      .then((settings) => { if (active) setReviewer(settings); })
      .catch(() => { /* older core: section stays hidden */ });
    return () => {
      active = false;
    };
  }, []);

  const saveReviewer = async (patch: { approval_reviewer_model?: string; approval_card_triage?: boolean }) => {
    if (!reviewer) return;
    setBusy(true);
    setMessage('');
    setReviewerTest('');
    try {
      await saveApprovalReviewer(patch);
      setReviewer({
        ...reviewer,
        selected: patch.approval_reviewer_model !== undefined ? (patch.approval_reviewer_model || reviewer.default) : reviewer.selected,
        card_triage: patch.approval_card_triage ?? reviewer.card_triage,
      });
      setMessage('판단 모델 설정을 저장했습니다.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '판단 모델 저장 실패');
    } finally {
      setBusy(false);
    }
  };

  const runReviewerTest = async () => {
    if (!reviewer) return;
    setBusy(true);
    setReviewerTest('테스트 중…');
    try {
      const result = await testApprovalReviewer(reviewer.selected);
      setReviewerTest(
        result.reviewer === 'unavailable' || result.reviewer === 'policy'
          ? `연결 실패 — ${result.reason}`
          : `${result.decision === 'allow' ? '정상 (허용 판단)' : '응답은 왔지만 보류 판단'} · ${result.reviewer} · ${(result.duration_ms / 1000).toFixed(1)}초 — ${result.reason}`,
      );
    } catch (error) {
      setReviewerTest(error instanceof Error ? error.message : '테스트 실패');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let active = true;
    void fetchAppConfig()
      .then((config) => {
        if (!active) return;
        setAutopilotMode(agentAutopilotModeFromConfig(config.agent_autopilot));
        setReasoning(config.agent_reasoning ?? 'auto');
        setApprovalMode(config.approval_delegation ?? 'off');
        setWorkspaceRoot(config.dev_workspace_root?.trim() || null);
      })
      .catch((error) => {
        if (active) setMessage(error instanceof Error ? error.message : '설정을 불러오지 못했습니다.');
      });
    return () => {
      active = false;
    };
  }, []);

  const saveAutopilot = async (mode: AgentAutopilotMode) => {
    setBusy(true);
    setMessage('');
    try {
      await setAgentAutopilot(mode);
      setAutopilotMode(mode);
      setMessage('Autopilot 설정을 저장했습니다.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Autopilot 저장 실패');
    } finally {
      setBusy(false);
    }
  };

  const saveApproval = async (mode: 'off' | 'safe_local' | 'auto_review') => {
    setBusy(true);
    setMessage('');
    try {
      await setApprovalDelegation(mode);
      setApprovalMode(mode);
      setMessage('승인 처리 설정을 저장했습니다.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '승인 설정 저장 실패');
    } finally {
      setBusy(false);
    }
  };

  const saveReasoning = async (level: ReasoningLevel) => {
    setBusy(true);
    setMessage('');
    try {
      await setAgentReasoning(level);
      setReasoning(level);
      setMessage('새 채팅의 추론 기본값을 저장했습니다.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '추론 기본값 저장 실패');
    } finally {
      setBusy(false);
    }
  };

  const enableDelegatePreset = async () => {
    setBusy(true);
    setMessage('');
    try {
      await setAgentExecutionPreset();
      setAutopilotMode('on');
      setApprovalMode('auto_review');
      setMessage('나 대신 진행을 켰습니다. 연속 실행(Autopilot)과 판단 모델 자동 검토가 함께 적용됩니다.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '나 대신 진행 설정 실패');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-ink px-8 py-7">
      <header className="mb-6 pr-12">
        <h2 className="text-xl font-semibold">동작·승인</h2>
        <p className="mt-1 text-sm text-muted">새 대화의 기본 동작과 파일 수정·명령 실행 승인 기준을 설정합니다.</p>
      </header>

      {message ? <p className="mb-6 rounded-xl border border-line bg-panel px-4 py-3 text-sm text-muted">{message}</p> : null}

      <div className="max-w-3xl space-y-6">
        <section className="space-y-5">
          <div>
            <h3 className="font-medium">기본 실행 방식</h3>
            <p className="mt-1 text-sm text-muted">새 대화를 시작할 때 적용되는 기본값입니다. 이미 열려 있는 대화의 설정은 바뀌지 않습니다.</p>
          </div>

          <div className="rounded-2xl border border-accent/35 bg-accent/5 p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <ShieldCheck size={21} className="text-accent" />
                  <h4 className="font-semibold">나 대신 진행</h4>
                </div>
                <p className="mt-2 text-sm leading-6 text-muted">조사·수정·검증을 끊김 없이 이어가고, 작업 폴더 안의 안전한 파일 변경은 판단 모델이 대신 검토합니다.</p>
                <p className="mt-1 text-xs text-muted">외부 쓰기·삭제·터미널·Office 파일은 계속 직접 승인이 필요합니다.</p>
              </div>
              <button
                type="button"
                data-testid="settings-delegate-preset"
                disabled={busy || readOnly || (autopilot === 'on' && approval === 'auto_review')}
                onClick={() => void enableDelegatePreset()}
                className="shrink-0 rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-55"
              >
                {autopilot === 'on' && approval === 'auto_review' ? '사용 중' : '나 대신 진행 켜기'}
              </button>
            </div>
          </div>

          <div className="grid gap-5 lg:grid-cols-2">
            <div className="rounded-2xl border border-line bg-panel p-5 shadow-sm">
              <h4 className="font-semibold">추론 수준</h4>
              <p className="mb-4 mt-1 text-xs text-muted">새 대화의 기본 추론 깊이입니다. 대화창에서는 선택한 모델이 지원하는 단계만 표시됩니다.</p>
              <select
                data-testid="settings-reasoning-level"
                value={
                  ALL_REASONING_SELECT_OPTIONS.some((o) => o.value === reasoning) ? reasoning : 'auto'
                }
                disabled={busy || readOnly}
                onChange={(event) => void saveReasoning(event.target.value as ReasoningLevel)}
                className="w-full rounded-xl border border-line bg-[#fafbf8] px-3 py-2.5 text-sm outline-none focus:border-accent"
              >
                {ALL_REASONING_SELECT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </div>
            <div className="rounded-2xl border border-line bg-panel p-5 shadow-sm">
              <h4 className="font-semibold">Autopilot</h4>
              <p className="mb-4 mt-1 text-xs text-muted">한 번의 요청으로 조사·수정·검증을 어디까지 이어갈지 정합니다.</p>
              <select
                data-testid="settings-autopilot-mode"
                value={autopilot}
                disabled={busy || readOnly}
                onChange={(event) => void saveAutopilot(event.target.value as AgentAutopilotMode)}
                className="w-full rounded-xl border border-line bg-[#fafbf8] px-3 py-2.5 text-sm outline-none focus:border-accent"
              >
                <option value="off">수동</option>
                <option value="auto">자동 — 코딩·UI 작업</option>
                <option value="on">연속 실행</option>
              </select>
            </div>
          </div>
        </section>

        <section className="space-y-5 border-t border-line pt-6">
          <div>
            <h3 className="font-medium">실행 승인</h3>
            <p className="mt-1 text-sm text-muted">파일 수정이나 명령 실행 전에 확인을 거칠 기준을 정합니다.</p>
          </div>

          <div className="rounded-2xl border border-line bg-panel p-5 shadow-sm">
            <div className="mb-4 flex items-center gap-3">
              <ShieldCheck size={22} className="text-accent" />
              <div>
                <h4 className="font-semibold">승인 처리</h4>
                <p className="mt-0.5 text-xs text-muted">파일 수정·명령 실행 전에 적용할 승인 방식</p>
              </div>
            </div>
            <select
              data-testid="settings-approval-delegation-mode"
              value={approval}
              disabled={busy || readOnly}
              onChange={(event) => void saveApproval(event.target.value as 'off' | 'safe_local' | 'auto_review')}
              className="w-full rounded-xl border border-line bg-[#fafbf8] px-3 py-2.5 text-sm outline-none focus:border-accent"
            >
              <option value="off">매번 승인</option>
              <option value="safe_local">안전한 로컬 쓰기 자동 승인</option>
              <option value="auto_review">나 대신 승인 — 판단 모델 검토</option>
            </select>
            <p className="mt-3 text-sm leading-6 text-muted">아래에서 고른 판단 모델이 요청 의도와 위험도를 먼저 검토합니다. 작업에 필요한 외부 읽기와 안전한 터미널 실행은 대신 승인할 수 있으며, 작업 폴더 밖 쓰기·삭제·되돌리기·플러그인 변경·Office 원본 변경·NAS 수정은 항상 직접 확인합니다.</p>
          </div>

          {reviewer ? (
            <div className="rounded-2xl border border-line bg-panel p-5 shadow-sm" data-testid="settings-approval-reviewer">
              <h4 className="font-semibold">판단 모델</h4>
              <p className="mb-4 mt-1 text-xs text-muted">승인 여부를 판단할 모델입니다. 고른 모델이 응답하지 않으면 기본 모델이 대신 판단합니다.</p>
              <div className="flex gap-2">
                <select
                  data-testid="settings-approval-reviewer-model"
                  value={reviewer.selected}
                  disabled={busy || readOnly}
                  onChange={(event) => void saveReviewer({ approval_reviewer_model: event.target.value })}
                  className="min-w-0 flex-1 rounded-xl border border-line bg-[#fafbf8] px-3 py-2.5 text-sm outline-none focus:border-accent"
                >
                  {reviewer.candidates.map((c) => (
                    <option key={c.value} value={c.value}>{c.label} — {c.note}</option>
                  ))}
                  {reviewer.candidates.some((c) => c.value === reviewer.selected) ? null : (
                    <option value={reviewer.selected}>{reviewer.selected}</option>
                  )}
                </select>
                <button
                  type="button"
                  data-testid="settings-approval-reviewer-test"
                  disabled={busy}
                  onClick={() => void runReviewerTest()}
                  className="shrink-0 rounded-lg border border-line px-3 py-2 text-xs text-muted hover:border-accent/50 hover:text-text disabled:opacity-55"
                >
                  테스트
                </button>
                <button
                  type="button"
                  data-testid="settings-approval-reviewer-reset"
                  disabled={busy || readOnly || reviewer.selected === reviewer.default}
                  onClick={() => void saveReviewer({ approval_reviewer_model: '' })}
                  className="shrink-0 rounded-lg border border-line px-3 py-2 text-xs text-muted hover:border-accent/50 hover:text-text disabled:opacity-55"
                >
                  기본값
                </button>
              </div>
              {reviewerTest ? <p className="mt-2 text-xs leading-5 text-muted" data-testid="settings-approval-reviewer-test-result">{reviewerTest}</p> : null}
              <label className="mt-4 flex items-start gap-3 text-sm">
                <input
                  type="checkbox"
                  data-testid="settings-approval-card-triage"
                  checked={reviewer.card_triage}
                  disabled={busy || readOnly}
                  onChange={(event) => void saveReviewer({ approval_card_triage: event.target.checked })}
                  className="mt-1"
                />
                <span>
                  <span className="font-medium">매번 승인 모드에서도 안전한 작업은 자동 통과</span>
                  <span className="mt-0.5 block text-xs leading-5 text-muted">「매번 승인」을 쓰더라도 요청 의도가 분명하고 되돌릴 수 있는 작업이면 승인 창을 생략합니다. 판단이 애매하면 직접 확인을 요청합니다.</span>
                </span>
              </label>
              <p className="mt-3 text-xs leading-5 text-muted">자동 승인된 파일 수정은 실행 전에 복원 지점을 남겨 두며, 판단 모델을 바꿔도 기존 복원 지점은 그대로 유지됩니다.</p>
            </div>
          ) : null}

          <div className="rounded-2xl border border-line bg-panel p-5 shadow-sm">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h4 className="font-semibold">승인 대상 작업 폴더</h4>
                <p className="mt-1 text-xs leading-5 text-muted">현재 연결된 작업 폴더를 기준으로 안전한 로컬 파일 수정 여부를 판단합니다.</p>
                <p className="mt-3 truncate rounded-lg bg-ink px-3 py-2 font-mono text-xs text-muted" title={workspaceRoot ?? undefined}>
                  {workspaceRoot ?? '선택된 작업 폴더 없음'}
                </p>
              </div>
            <button
              type="button"
              onClick={onManageWorkspaces}
              className="shrink-0 rounded-lg border border-line px-3 py-2 text-xs text-muted hover:border-accent/50 hover:text-text"
            >
              관리
            </button>
            </div>
          </div>
        </section>

        {userAgents ? (
          <section className="space-y-4 border-t border-line pt-6" data-testid="settings-user-agents-section">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-medium">개인화 지침 (AGENTS.md)</h3>
                  <span
                    data-testid="settings-user-agents-badge"
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                      userAgents.is_customized
                        ? 'border border-accent/40 bg-accent/10 text-accent'
                        : 'border border-line bg-ink text-muted'
                    }`}
                  >
                    {userAgents.is_customized ? '직접 수정본 사용 중' : '기본 양식 사용 중'}
                  </span>
                  {userAgents.migrated_from_root ? (
                    <span className="rounded-full border border-line bg-ink px-2.5 py-0.5 text-[11px] text-muted">
                      이전 AGENTS.md 자동 이전됨
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 text-sm text-muted">
                  모든 대화에 공통으로 적용되는 내 응답 스타일과 작업 기준입니다. 직접 수정한 내용은 앱을 업데이트하거나 재설치해도 그대로 유지됩니다.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="settings-user-agents-compare-toggle"
                  disabled={!showTemplateCompare && !userAgents.is_customized && userAgentsDraft === userAgents.template_content}
                  title={!userAgents.is_customized && userAgentsDraft === userAgents.template_content ? '현재 기본 양식과 내용이 같습니다.' : undefined}
                  onClick={() => setShowTemplateCompare((prev) => !prev)}
                  className="rounded-lg border border-line px-3 py-1.5 text-xs text-muted hover:border-accent/50 hover:text-text disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {showTemplateCompare ? '비교 닫기' : '기본 양식과 비교'}
                </button>
                <button
                  type="button"
                  data-testid="settings-user-agents-reset"
                  disabled={busy || readOnly || !userAgents.is_customized}
                  onClick={() => void handleResetUserAgents()}
                  className="rounded-lg border border-line px-3 py-1.5 text-xs text-muted hover:border-accent/50 hover:text-text disabled:cursor-not-allowed disabled:opacity-50"
                >
                  기본 양식으로 되돌리기
                </button>
              </div>
            </div>

            {userAgents.template_update_available ? (
              <div
                data-testid="settings-user-agents-update-notice"
                className="rounded-xl border border-accent/40 bg-accent/5 px-4 py-3 text-xs leading-5 text-text"
              >
                업데이트로 새 기본 양식이 추가되었지만, 직접 수정한 <code className="font-mono">AGENTS.md</code> 내용은 그대로 유지했습니다. 아래 기본 양식과 비교해 필요한 부분만 반영하거나 「저장」을 눌러 현재 내용을 계속 사용하세요.
              </div>
            ) : null}

            <div className="rounded-2xl border border-line bg-panel p-5 shadow-sm">
              <div className="mb-2 flex items-center justify-between gap-2 text-xs text-muted">
                <span className="truncate font-mono" title={userAgents.path}>{userAgents.path}</span>
                <span>
                  {userAgentsDraft.length.toLocaleString()} / {userAgents.max_chars.toLocaleString()}자 (초과 시 자동 요약)
                </span>
              </div>
              <textarea
                data-testid="settings-user-agents-textarea"
                value={userAgentsDraft}
                disabled={busy || readOnly}
                onChange={(event) => setUserAgentsDraft(event.target.value)}
                rows={10}
                placeholder="# 개인화 지침 (AGENTS.md)"
                className="w-full rounded-xl border border-line bg-[#fafbf8] p-3 font-mono text-xs leading-5 text-text outline-none focus:border-accent"
              />
              {showTemplateCompare ? (
                <div className="mt-4 rounded-xl border border-line bg-ink p-3" data-testid="settings-user-agents-template-box">
                  <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-muted">
                    <span>기본 제공 양식 (읽기 전용)</span>
                    <button
                      type="button"
                      disabled={busy || readOnly}
                      onClick={() => setUserAgentsDraft(userAgents.template_content)}
                      className="text-accent hover:underline disabled:opacity-50"
                    >
                      편집창에 불러오기
                    </button>
                  </div>
                  <pre className="max-h-56 overflow-y-auto whitespace-pre-wrap font-mono text-[11px] leading-5 text-muted">
                    {userAgents.template_content}
                  </pre>
                </div>
              ) : null}
              <div className="mt-3 flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="settings-user-agents-save"
                  disabled={
                    busy
                    || readOnly
                    || (userAgentsDraft === userAgents.content && !userAgents.template_update_available)
                  }
                  onClick={() => void handleSaveUserAgents()}
                  className="rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-white shadow-sm hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-55"
                >
                  저장
                </button>
              </div>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
