import {
  ArrowSquareOut,
  Check,
  Code,
  DownloadSimple,
  FileText,
  Folder,
  Image as ImageIcon,
  LinkSimple,
} from '@phosphor-icons/react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { isAllowedDocumentPath } from '../lib/documentFile';
import { navigateTabs } from '../lib/tabNavigation';
import { openWorkspaceFileWithConfiguredApp } from '../lib/applicationAssociations';
import { fetchSessionPinnedInstructions, saveSessionPinnedInstructions } from '../api/myAgentClient';
import type { WorkspaceAsset } from '../types';
import { useWorkspaceStore } from '../store/workspaceStore';
import { AssetExplorer } from './AssetExplorer';
import { InlineCodeViewer } from './InlineCodeViewer';
import {
  WORKSPACE_OBJECT_TABS,
  type WorkspaceObjectTabId,
} from './workspaceObjectTabs';

export interface TodoProgressItem {
  id: string;
  label: string;
  status: 'pending' | 'active' | 'done' | 'blocked';
  authoredBy?: 'model';
}


function AssetIcon({ asset }: { asset: WorkspaceAsset }) {
  if (asset.kind === 'image') return <ImageIcon size={16} weight="duotone" className="text-accent" />;
  if (asset.kind === 'code') return <Code size={16} weight="duotone" className="text-accent" />;
  return <FileText size={16} weight="duotone" className="text-accent" />;
}

function displayUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function EmptyState({ children }: { children: ReactNode }) {
  return <div className="m-3 px-3 py-4 text-center text-xs text-muted">{children}</div>;
}

function RecentAsset({ asset, showDownloadAction }: { asset: WorkspaceAsset; showDownloadAction: boolean }) {
  const downloadAsset = useWorkspaceStore((state) => state.downloadAsset);
  const openImagePreview = useWorkspaceStore((state) => state.openImagePreview);
  const openDocumentPath = useWorkspaceStore((state) => state.openDocumentPath);
  const openFile = useWorkspaceStore((state) => state.openFile);
  const openAsset = () => {
    if (asset.kind === 'image' && asset.imageUrl) {
      openImagePreview({ src: asset.imageUrl, title: asset.title, prompt: asset.prompt || '' });
    } else if (asset.sourcePath && isAllowedDocumentPath(asset.sourcePath)) {
      void openDocumentPath(asset.sourcePath);
    } else if (asset.sourcePath) {
      void openFile(asset.sourcePath);
    } else {
      useWorkspaceStore.getState().openAssetInEditor(asset.id);
    }
  };

  const docAvailable = Boolean(asset.sourcePath && isAllowedDocumentPath(asset.sourcePath));

  return (
    <article className="group flex min-w-0 items-center gap-2 border-b border-line/70 px-3 py-2 last:border-b-0 hover:bg-ink/60">
      {asset.kind === 'image' && asset.imageUrl ? (
        <img src={asset.imageUrl} alt="" className="h-8 w-8 shrink-0 rounded-md object-cover" />
      ) : (
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-ink">
          <AssetIcon asset={asset} />
        </span>
      )}
      <button
        type="button"
        className="min-w-0 flex-1 text-left"
        onClick={openAsset}
        title={`${asset.kind === 'image' && asset.imageUrl ? '이미지 미리보기' : docAvailable ? '문서 탭에서 열기' : '앱 내 뷰어에서 열기'} · ${asset.sourcePath || asset.title}`}
      >
        <span className="block truncate text-xs font-medium text-text">{asset.title}</span>
        <span className="block truncate text-[11px] text-muted">
          {asset.sourcePath || (asset.kind === 'image' ? '생성 이미지' : asset.language || '결과물')}
        </span>
        <span className="mt-0.5 block text-[10px] text-accent">
          {asset.modificationCount ? `변경 기록 ${asset.modificationCount}회` : asset.imageUrl ? '이미지 결과' : '등록된 작업물'}
        </span>
      </button>
      {showDownloadAction ? (
        <button
          type="button"
          title="다운로드"
          aria-label={`${asset.title} 다운로드`}
          className="rounded-md border border-line p-1.5 text-muted opacity-0 transition-opacity hover:border-accent/60 hover:text-text focus:opacity-100 group-hover:opacity-100"
          onClick={() => downloadAsset(asset.id)}
        >
          <DownloadSimple size={13} />
        </button>
      ) : null}
      {asset.sourcePath && (
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={`${asset.title} 외부 앱으로 열기`}
            title="Windows 연결 프로그램으로 열기"
            className="ui-secondary !min-h-[26px] !px-1.5 !py-1"
            onClick={() => void openWorkspaceFileWithConfiguredApp(asset.sourcePath!, asset.title)}
          >
            <ArrowSquareOut size={13} />
          </button>
        </div>
      )}
    </article>
  );
}

export function WorkspaceObjectsPane({ showDownloadActions = false, todoItems = [], todoError = null }: { showDownloadActions?: boolean; todoItems?: TodoProgressItem[]; todoError?: string | null }) {
  const tabId = useId();
  const [instructionDraft, setInstructionDraft] = useState('');
  const activeSessionId = useWorkspaceStore((state) => state.activeSessionId);
  const [pinnedInstructions, setPinnedInstructions] = useState<string[]>([]);
  const pinnedSessionRef = useRef(activeSessionId);
  const assets = useWorkspaceStore((state) => state.assets);
  const browserHistory = useWorkspaceStore((state) => state.browserHistory);
  const browserLoadedUrl = useWorkspaceStore((state) => state.browserLoadedUrl);
  const filesRoot = useWorkspaceStore((state) => state.filesRoot);
  const filesLoading = useWorkspaceStore((state) => state.filesLoading);
  const openTabCount = useWorkspaceStore((state) => state.openTabs.length);
  const activeEditorTabId = useWorkspaceStore((state) => state.activeTabId);
  const [activeTab, setActiveTab] = useState<WorkspaceObjectTabId>(
    () => (openTabCount > 0 && activeEditorTabId ? 'open' : 'recent'),
  );
  const setMode = useWorkspaceStore((state) => state.setMode);
  const navigateBrowser = useWorkspaceStore((state) => state.navigateBrowser);
  const refreshExplorer = useWorkspaceStore((state) => state.refreshExplorer);
  const workAssets = useMemo(() => assets.filter((asset) => Boolean(asset.sourcePath || asset.imageUrl)), [assets]);
  const references = useMemo(() => browserHistory.slice().reverse().slice(0, 6), [browserHistory]);
  const visibleTabs = useMemo(
    () => WORKSPACE_OBJECT_TABS.filter((tab) => tab.id !== 'open' || openTabCount > 0),
    [openTabCount],
  );
  const lastEditorTabId = useRef(activeEditorTabId);

  useEffect(() => { void refreshExplorer(); }, [refreshExplorer]);
  // Pinned instructions live on the conversation record; reload them whenever the chat changes.
  useEffect(() => {
    pinnedSessionRef.current = activeSessionId;
    setPinnedInstructions([]);
    if (!activeSessionId) return;
    let cancelled = false;
    fetchSessionPinnedInstructions(activeSessionId)
      .then((items) => { if (!cancelled) setPinnedInstructions(items); })
      .catch(() => { /* keep empty view; core still applies what it has stored */ });
    return () => { cancelled = true; };
  }, [activeSessionId]);
  // Opening a file (from any pane) shows it in 「열린 파일」 instead of pushing the other sub-tabs down.
  useEffect(() => {
    if (activeEditorTabId && activeEditorTabId !== lastEditorTabId.current) setActiveTab('open');
    lastEditorTabId.current = activeEditorTabId;
  }, [activeEditorTabId]);
  useEffect(() => {
    if (openTabCount === 0) setActiveTab((current) => (current === 'open' ? 'files' : current));
  }, [openTabCount]);

  const savePinnedInstructions = (next: string[]) => {
    const sessionId = activeSessionId;
    if (!sessionId) return;
    const previous = pinnedInstructions;
    setPinnedInstructions(next);
    saveSessionPinnedInstructions(sessionId, next)
      .then((stored) => { if (pinnedSessionRef.current === sessionId) setPinnedInstructions(stored); })
      .catch(() => { if (pinnedSessionRef.current === sessionId) setPinnedInstructions(previous); });
  };
  const canPinInstruction = Boolean(activeSessionId);
  const openBrowserReference = (url: string) => { navigateBrowser(url); setMode('browser'); };

  return (
    <section className="workspace-results flex h-full min-h-0 flex-col bg-panel" aria-label="작업 내역">
      <header className="workspace-folder-card">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Folder size={15} weight="duotone" className="shrink-0 text-accent" />
            <h2 className="workspace-folder-name" title={filesRoot || '폴더 미연결'}>
              {filesRoot?.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '현재 대화'}
            </h2>
          </div>
          {filesRoot ? (
            <span className="min-w-0 max-w-[55%] truncate font-mono text-[10px] text-muted" title={filesRoot}>
              {filesRoot}
            </span>
          ) : (
            <span className="shrink-0 text-[10px] text-muted">{filesLoading ? '확인하는 중…' : '폴더 미연결'}</span>
          )}
        </div>
      </header>

      <nav className="workspace-subnav" aria-label="작업 내역 보기" role="tablist" onKeyDown={navigateTabs}>
        {visibleTabs.map(({ id, label, icon: Icon }) => {
          const selected = id === activeTab;
          const count = id === 'recent' ? workAssets.length : id === 'todo' ? todoItems.length : id === 'open' ? openTabCount : undefined;
          return <button key={id} id={`${tabId}-${id}`} aria-controls={`${tabId}-body`} tabIndex={selected ? 0 : -1} type="button" aria-selected={selected} role="tab" onClick={() => setActiveTab(id)} className="ui-tab"><Icon size={14} weight={selected ? 'fill' : 'regular'} />{label}{count !== undefined && count > 0 ? <span>{count}</span> : null}</button>;
        })}
      </nav>

      <div id={`${tabId}-body`} className={`min-h-0 flex-1 ${activeTab === 'open' ? 'overflow-hidden' : 'overflow-auto'}`} role="tabpanel" aria-labelledby={`${tabId}-${activeTab}`}>
        {activeTab === 'open' ? <InlineCodeViewer /> : null}

        {activeTab === 'recent' && references.length === 0 && !browserLoadedUrl && workAssets.length === 0 ? <EmptyState>참조 링크와 생성·변경 파일이 여기에 표시됩니다.</EmptyState> : activeTab === 'recent' ? <>
          {references.length > 0 || browserLoadedUrl ? (
            <section className="border-b border-line">
              <div className="flex items-center justify-between px-3 py-2"><div className="flex items-center gap-1.5"><LinkSimple size={14} className="text-accent" /><h3 className="text-xs font-semibold text-text">참조 링크</h3></div><span className="text-[10px] text-muted">{browserHistory.length}</span></div>
              {references.map((url) => <button key={url} type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-ink" onClick={() => openBrowserReference(url)} title={url}><LinkSimple size={14} className="shrink-0 text-muted" /><span className="min-w-0 flex-1 truncate text-[11px] text-muted">{displayUrl(url)}</span><ArrowSquareOut size={13} className="shrink-0 text-muted" /></button>)}
              {browserLoadedUrl && !references.includes(browserLoadedUrl) ? <button type="button" className="flex w-full items-center gap-2 border-t border-line/70 px-3 py-2 text-left text-[11px] text-accent hover:bg-ink" onClick={() => openBrowserReference(browserLoadedUrl)} title={browserLoadedUrl}><LinkSimple size={14} className="shrink-0" /><span className="min-w-0 flex-1 truncate">현재 웹 페이지 · {displayUrl(browserLoadedUrl)}</span><ArrowSquareOut size={13} className="shrink-0" /></button> : null}
            </section>
          ) : (
            <div className="flex items-center justify-between border-b border-line px-3 py-1.5 text-[11px] text-muted">
              <span className="inline-flex items-center gap-1.5"><LinkSimple size={13} className="text-muted" />참조 링크 없음</span>
              <span className="text-[10px]">0</span>
            </div>
          )}
          <section><div className="flex items-center justify-between px-3 py-2"><div className="flex items-center gap-1.5"><ImageIcon size={14} className="text-accent" /><h3 className="text-xs font-semibold text-text">변경·생성 파일</h3></div><span className="text-[10px] text-muted">{workAssets.length}</span></div>{workAssets.length === 0 ? <EmptyState>아직 이 대화에서 생성·수정한 파일이 없습니다.</EmptyState> : workAssets.map((asset) => <RecentAsset key={asset.id} asset={asset} showDownloadAction={showDownloadActions} />)}</section>
        </> : null}

        {activeTab === 'files' ? (filesRoot ? <AssetExplorer /> : filesLoading ? <EmptyState>파일 목록을 불러오는 중…</EmptyState> : <EmptyState>파일을 보려면 작업 폴더를 연결하세요.</EmptyState>) : null}

        {activeTab === 'todo' ? <div className="p-3">
          <p className="mb-2 text-[10px] text-muted">진행 중인 세부 작업 단계를 순서대로 표시합니다.</p>
          {todoError ? <p role="status" className="mb-2 text-[11px] text-red-300">{todoError}</p> : null}
          <div className="flex items-center justify-between gap-2"><h3 className="text-xs font-semibold text-text">현재 작업 할 일</h3>{todoItems.length ? <span className="text-[10px] text-muted">{todoItems.filter((item) => item.status === 'done').length}/{todoItems.length}</span> : null}</div>
          {todoItems.length ? <ol className="mt-2 space-y-2" aria-label="현재 작업 할 일 진행 상황">{todoItems.map((item, index) => <li key={item.id} className="flex items-start gap-2 rounded-lg border border-line bg-ink px-3 py-2 text-[11px]"><span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border text-[9px] ${item.status === 'done' ? 'border-accent bg-accent text-ink' : item.status === 'blocked' ? 'border-red-400 text-red-300' : item.status === 'active' ? 'border-accent text-accent' : 'border-line text-muted'}`} aria-label={item.status === 'done' ? '완료' : item.status === 'blocked' ? '차단' : item.status === 'active' ? '진행 중' : '대기'}>{item.status === 'done' ? <Check size={10} weight="bold" /> : index + 1}</span><span className="min-w-0 flex-1"><span className={item.status === 'done' ? 'text-muted line-through' : item.status === 'pending' ? 'text-muted' : 'text-text'}>{item.label}</span></span></li>)}</ol> : <EmptyState>{todoError ? '연결이 복구되면 작업 목록을 다시 표시합니다.' : '등록된 세부 작업이 없습니다.'}</EmptyState>}
          <div className="mt-5 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-text">고정 지침</h3>
            <span className="text-[10px] text-muted">이 대화에만 적용</span>
          </div>
          <div className="mt-2 flex gap-1"><input disabled={!canPinInstruction} value={instructionDraft} onChange={(event) => setInstructionDraft(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && instructionDraft.trim()) { event.preventDefault(); savePinnedInstructions([...pinnedInstructions, instructionDraft.trim()]); setInstructionDraft(''); } }} placeholder={canPinInstruction ? '이 대화 동안 기억할 지침 입력 후 Enter' : '첫 메시지를 보낸 뒤 고정할 수 있습니다'} className="min-w-0 flex-1 rounded-md border border-line bg-ink px-2 py-1.5 text-[11px] text-text outline-none focus:border-accent disabled:opacity-50" /><button type="button" className="rounded-md bg-accent px-2.5 text-[11px] font-semibold text-ink disabled:opacity-40" disabled={!canPinInstruction || !instructionDraft.trim()} onClick={() => { savePinnedInstructions([...pinnedInstructions, instructionDraft.trim()]); setInstructionDraft(''); }}>고정</button></div>
          {pinnedInstructions.map((instruction, index) => <div key={`${instruction}-${index}`} className="mt-2 flex items-start gap-2 rounded-md border border-line bg-ink/50 px-2.5 py-2 text-[11px] text-text"><span className="min-w-0 flex-1">{instruction}</span><button type="button" className="text-muted hover:text-red-300" onClick={() => savePinnedInstructions(pinnedInstructions.filter((_, itemIndex) => itemIndex !== index))}>삭제</button></div>)}
        </div> : null}
      </div>
    </section>
  );
}
