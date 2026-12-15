import {
  ChartLine,
  ChatText,
  Database,
  FolderSimple,
  GearSix,
  MagnifyingGlass,
  Plugs,
  PuzzlePiece,
  Robot,
  Stack,
  TerminalWindow,
  X,
  type Icon,
} from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { getDataConnections, getSshSharingStatus, type DataConnectionOverview } from '../api/myAgentClient';
import { ModelManagementModal } from './ModelManagementModal';
import { ReasoningSetting, SettingsAgentPage } from './SettingsAgentPage';
import { SettingsConversationPage } from './SettingsConversationPage';
import { SettingsDataConnectionPage } from './SettingsDataConnectionPage';
import { SettingsGeneralPage } from './SettingsGeneralPage';
import { SettingsMcpPage } from './SettingsMcpPage';
import { SettingsPluginsPage } from './SettingsPluginsPage';
import { SettingsSkillsPage } from './SettingsSkillsPage';
import { SettingsFeaturesPage } from './SettingsFeaturesPage';
import { SettingsSshPage } from './SettingsSshPage';
import { SettingsUsagePage } from './SettingsUsagePage';
import { SettingsWorkspacePage } from './SettingsWorkspacePage';

interface SettingsSectionProps {
  readOnly: boolean;
  onWorkspaceChanged?: (root: string | null) => void;
  onSectionChange: (id: string) => void;
  dataOverview: DataConnectionOverview | null;
  onDataOverviewChange: (next: DataConnectionOverview) => void;
}

interface SettingsSectionDef {
  id: string;
  group: string;
  label: string;
  icon: Icon;
  keywords: string[];
  render: (props: SettingsSectionProps) => ReactElement;
}

const ignoreEmbeddedClose = () => undefined;

const SETTINGS_SECTIONS: SettingsSectionDef[] = [
  {
    id: 'general',
    group: '일반',
    label: '일반',
    icon: GearSix,
    keywords: ['테마', '화면', '일반', '프로그램', '트레이', '업데이트', '파일 연결', '연결 프로그램', 'applications', 'file association', '설치 폴더', 'install root', 'MY_AGENT_ROOT', '관리자'],
    render: ({ readOnly, onSectionChange }) => <SettingsGeneralPage readOnly={readOnly} onFeatures={() => onSectionChange('features')} />,
  },
  {
    id: 'models',
    group: '모델',
    label: 'AI 모델',
    icon: Stack,
    keywords: ['모델·프로바이더', 'AI 서비스', '모델', 'llm', 'provider', 'api key', '프로바이더', 'openai', 'gemini'],
    render: ({ readOnly }) => <ModelManagementModal open embedded onClose={ignoreEmbeddedClose} reasoning={<ReasoningSetting readOnly={readOnly} />} />,
  },
  {
    id: 'usage',
    group: '모델',
    label: '사용량 및 비용',
    icon: ChartLine,
    keywords: ['사용량', 'usage', '비용', 'cost', 'spending', '토큰', 'token', '청구', '통계'],
    render: () => <SettingsUsagePage />,
  },
  {
    id: 'conversation',
    group: '대화',
    label: '대화 및 개인화',
    icon: ChatText,
    keywords: ['대화', '토큰', 'token', '시간', 'time', '사용량', 'usage', '대화 표시'],
    render: ({ readOnly }) => <SettingsConversationPage readOnly={readOnly} />,
  },
  {
    id: 'agent',
    group: '에이전트',
    label: '작업 및 승인',
    icon: Robot,
    keywords: ['에이전트', '자동화', '동작·승인', '승인', 'approval', '위임', 'preset'],
    render: ({ readOnly, onSectionChange }) => (
      <SettingsAgentPage readOnly={readOnly} onManageWorkspaces={() => onSectionChange('workspaces')} />
    ),
  },
  {
    id: 'workspaces',
    group: '워크스페이스',
    label: '폴더 관리',
    icon: FolderSimple,
    keywords: ['워크스페이스', '작업 폴더', 'dev workspace', '폴더'],
    render: ({ readOnly, onWorkspaceChanged }) => (
      <SettingsWorkspacePage readOnly={readOnly} onWorkspaceChanged={onWorkspaceChanged} />
    ),
  },
  {
    id: 'data',
    group: '데이터',
    label: '데이터 연결',
    icon: Database,
    keywords: ['데이터', '데이터 연결', '판매', '판매 데이터', '기준 시각', 'dataset', '공유 폴더', '내보내기'],
    render: ({ readOnly, dataOverview, onDataOverviewChange, onSectionChange }) => (
      <SettingsDataConnectionPage
        readOnly={readOnly}
        overview={dataOverview}
        onOverviewChange={onDataOverviewChange}
        onOpenSsh={() => onSectionChange('ssh')}
      />
    ),
  },
  {
    id: 'features',
    group: '확장',
    label: '추가 기능',
    icon: PuzzlePiece,
    keywords: ['설치', '영상', '브라우저', '엑셀', 'PPT', '메일', 'MarkItDown', '코드 검색'],
    render: ({ readOnly }) => <SettingsFeaturesPage readOnly={readOnly} />,
  },
  {
    id: 'skills',
    group: '확장',
    label: '스킬 관리',
    icon: PuzzlePiece,
    keywords: ['스킬', 'skill', '지침'],
    render: ({ readOnly }) => <SettingsSkillsPage readOnly={readOnly} />,
  },
  {
    id: 'plugins',
    group: '확장',
    label: '플러그인',
    icon: Plugs,
    keywords: ['플러그인', 'plugin', '로컬 도구'],
    render: ({ readOnly }) => <SettingsPluginsPage readOnly={readOnly} />,
  },
  {
    id: 'mcp',
    group: '확장',
    label: '외부 도구 (MCP)',
    icon: Plugs,
    keywords: ['mcp', '서버', 'model context protocol', '외부 도구'],
    render: ({ readOnly }) => <SettingsMcpPage readOnly={readOnly} />,
  },
  {
    id: 'ssh',
    group: '확장',
    label: '원격 서버 (SSH)',
    icon: TerminalWindow,
    keywords: ['SSH 서버', 'ssh', '서버', '원격', '원격 명령', '지문', 'fingerprint', '키', 'remote', '서버 열기', '이 PC 서버', '연결 코드', '초대 코드', '열쇠 코드', '팀원 초대', '클라우드', 'nas', '원격 접속'],
    render: ({ readOnly, onSectionChange }) => <SettingsSshPage readOnly={readOnly} onSectionChange={onSectionChange} />,
  },
];

function matchesSection(definition: SettingsSectionDef, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return (
    definition.label.toLowerCase().includes(normalized)
    || definition.group.toLowerCase().includes(normalized)
    || definition.keywords.some((keyword) => keyword.toLowerCase().includes(normalized))
  );
}

const mainMenu = ['general', 'models', 'conversation', 'agent', 'usage', 'workspaces'];
const advancedMenu = ['skills', 'plugins', 'mcp', 'ssh'];
const tabGroups = [
  { title: '작업 폴더 및 데이터', ids: ['workspaces', 'data'] },

];
const shortcuts = [
  ['usage', '토큰 및 캐시 상세', 'cache token', 'settings-token-details'],
  ['models', '추론 수준', 'reasoning', 'settings-reasoning-level'],
  ['conversation', '개인화 지침', 'agents.md 답변 스타일', 'settings-user-agents-textarea'],
  ['general', '설치 경로 및 문제 해결', '진단 설치 폴더', 'settings-diagnostics'],
  ['agent', '작업 진행 방식', 'autopilot 연속 실행', 'settings-autopilot-mode'],
  ['agent', '승인 처리', '자동 승인 매번 승인', 'settings-approval-delegation-mode'],
  ['agent', '승인 검토 AI', '판단 모델 테스트', 'settings-approval-reviewer-model'],
  ['agent', '자동 통과 예외', '승인 창 생략', 'settings-approval-card-triage'],
  ['agent', '나 대신 진행', '위임', 'settings-delegate-preset'],
];

export function SettingsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const [jump, setJump] = useState<{ target: string } | null>(null);
  const [advanced, setAdvanced] = useState(() => localStorage.getItem('settings.advanced') === '1');
  function navigate(id: string, target = '') {
    setQuery('');
    setActiveSectionId(id);
    setJump(target ? { target } : null);
    if (advancedMenu.includes(id)) setAdvanced(true);
  }

  useEffect(() => {
    const root = panel.current;
    if (!open || !jump || !root) return;
    const reveal = () => {
      const el = root.querySelector<HTMLElement>('[data-testid="' + jump.target + '"]');
      if (!el) return false;
      const details = el.closest('details');
      if (details) details.open = true;
      el.scrollIntoView({ block: 'center' });
      el.focus({ preventScroll: true });
      el.animate([{ outline: '2px solid currentColor' }, { outline: '2px solid transparent' }], 1600);
      return true;
    };
    if (reveal()) return;
    const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [jump, open]);
  const [activeSectionId, setActiveSectionId] = useState<string>('general');
  const [query, setQuery] = useState('');
  const [dataOverview, setDataOverview] = useState<DataConnectionOverview | null>(null);
  const [sharing, setSharing] = useState(false);
  const readOnly = false;

  useEffect(() => {
    if (!open) return;
    let current = true;
    void getSshSharingStatus().then(s => { if (current) setSharing(s.hostConfigured || s.deviceKey); }).catch(() => {});
    return () => { current = false; };
  }, [open, activeSectionId]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void getDataConnections()
      .then((next) => { if (!cancelled) setDataOverview(next); })
      .catch(() => { if (!cancelled) setDataOverview({ operatorMode: false, sshServerCount: 0, datasets: [] }); });
    return () => { cancelled = true; };
  }, [open]);

  // Employees see the data connection card only. The SSH screen appears when the hidden
  // operator setting is on, or when this PC already has its own SSH server registered.
  const sshVisible = sharing || activeSectionId === 'ssh' || Boolean(dataOverview && (dataOverview.operatorMode || dataOverview.sshServerCount > 0));
  const visibleSections = useMemo(
    () => SETTINGS_SECTIONS.filter((section) => section.id !== 'ssh' || sshVisible || (query.trim() && matchesSection(section, query))),
    [sshVisible, query],
  );

  const filteredSections = useMemo(
    () => visibleSections.filter((section) => matchesSection(section, query)),
    [query, visibleSections],
  );
  const tabs = tabGroups.find(group => group.ids.includes(activeSectionId));
  const search = query.trim().toLowerCase();
  const hits = shortcuts.filter(([, label, aliases]) => (label + ' ' + aliases).toLowerCase().includes(search));
  function menuItem(id: string, nested = false, target = '', title?: string) {
    const section = visibleSections.find(item => item.id === id);
    if (!section) return null;
    const group = !nested && !search ? tabGroups.find(item => item.ids[0] === id) : undefined;
    const selected = group ? group === tabs : (activeSectionId === id || (!search && id === 'general' && activeSectionId === 'features')) && !target;
    const Icon = section.icon;
    return (
      <button key={target || id} type="button" aria-current={selected ? 'page' : undefined}
        data-testid={(nested ? 'settings-tab-' : 'settings-nav-') + (target || id)} onClick={() => navigate(id, target)}
        className={'flex items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium ' +
          (nested ? '' : 'w-full ') + (selected ? 'bg-panel text-accent shadow-sm' : 'text-muted hover:bg-panel/60 hover:text-text')}>
        <Icon size={17} />{title || group?.title || section.label}
      </button>
    );
  }

  useEffect(() => {
    if (!open) {
      setQuery('');
      setJump(null);
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (query) {
        event.preventDefault();
        setQuery('');
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, query]);

  if (!open) return null;

  const activeSection = visibleSections.find((section) => section.id === activeSectionId) ?? visibleSections[0];
  const sectionProps: SettingsSectionProps = {
    readOnly,
    onSectionChange: navigate,
    dataOverview,
    onDataOverviewChange: setDataOverview,
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/45 p-5 backdrop-blur-sm" onMouseDown={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label="설정"
        className="relative flex h-[min(820px,90vh)] w-full max-w-6xl overflow-hidden rounded-2xl border border-line bg-panel text-text shadow-[0_28px_90px_rgba(0,0,0,0.28)]"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <aside className="flex w-52 md:w-60 shrink-0 flex-col border-r border-line bg-ink">
          <div className="sticky top-0 z-10 bg-ink p-4 pb-3">
            <div className="mb-4 flex items-center gap-2 px-2 py-1">
              <GearSix size={20} className="text-accent" />
              <span className="text-lg font-semibold">설정</span>
            </div>
            <label className="flex items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2 text-muted focus-within:border-accent/60 focus-within:text-text">
              <MagnifyingGlass size={16} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && search && !event.nativeEvent.isComposing) {
                    if (hits.length) navigate(hits[0][0], hits[0][3]);
                    else if (filteredSections.length) navigate(filteredSections[0].id);
                  }
                  if (event.key === 'Escape' && query) {
                    event.preventDefault();
                    event.stopPropagation();
                    setQuery('');
                  }
                }}
                placeholder="설정 검색"
                aria-label="설정 검색"
                className="min-w-0 flex-1 bg-transparent text-sm text-text outline-none placeholder:text-muted"
              />
            </label>
          </div>

          <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 pb-3" aria-label="설정 범주">
            {search ? <>
              {hits.map(([id, label, , target]) => menuItem(id, false, target, label))}
              {filteredSections.map(section => menuItem(section.id))}
              {!hits.length && !filteredSections.length && <p className="p-3 text-sm text-muted">검색 결과 없음</p>}
            </> : <>
              {mainMenu.map(id => menuItem(id))}
              <div className="border-t border-line pt-2">
                <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-sm text-muted" aria-expanded={advanced}
                  onClick={() => {
                    setAdvanced(!advanced);
                    localStorage.setItem('settings.advanced', advanced ? '0' : '1');
                  }}><span aria-hidden>{advanced ? '▾' : '▸'}</span>고급 설정</button>
                {advanced && advancedMenu.map(id => menuItem(id))}
              </div>
            </>}
          </nav>
          <p className="px-6 pb-4 text-xs leading-5 text-muted">설정은 이 PC에만 저장됩니다.</p>
        </aside>

        <div ref={panel} className="flex min-w-0 flex-1 flex-col">
          <button
            type="button"
            onClick={onClose}
            className="absolute right-7 top-7 z-10 rounded-lg p-2 text-muted hover:bg-panel-2 hover:text-text"
            aria-label="설정 닫기"
          >
            <X size={18} />
          </button>
          {tabs && <div role="group" aria-label={tabs.title} className="flex flex-wrap gap-2 border-b border-line bg-ink py-4 pl-6 pr-16">
            {tabs.ids.map(id => menuItem(id, true))}
          </div>}
          {activeSectionId === 'features' && <button type="button" className="ml-7 my-5 self-start text-sm text-accent" onClick={() => navigate('general')}>← 일반으로 돌아가기</button>}
          {activeSection.render(sectionProps)}
        </div>
      </section>
    </div>
  );
}
