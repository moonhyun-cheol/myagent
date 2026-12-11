import { create } from 'zustand';
import { BROWSER_HISTORY_MAX, normalizeBrowserUrl } from '../lib/browserUrl';
import { mediaOptionsForRequest } from '../lib/mediaOptions';
import { choiceDialog, confirmDialog } from '../lib/confirmDialog';
import { showUserNotification } from '../lib/userNotifications';
import { normalizeReasoningLevelForModel } from '../lib/reasoning-levels';
import {
  saveLastPlanBuildPreference,
  shouldOfferPlanBuild,
} from '../lib/plan-build';
import type {
  AiWorkMode,
  ChatTurn,
  FileNode,
  ImagePreviewPayload,
  PendingAttachment,
  WorkspaceAsset,
  WorkspaceMode,
} from '../types';
import { isCanvasAsset } from '../types';
import { isDocumentMemoMessage } from '../lib/documentMemo';
import { guessImageFilename, downloadImageUrl } from '../lib/mediaActions';
import { inferMediaOrigin } from '../lib/mediaCatalog';
import { buildWorkspaceRawUrl, isVideoMediaUrl } from '../lib/mediaUrl';
import { pushResponseDelta, pushToolMarker, sanitizeWorkTimeline } from '../lib/workTimeline';
import { normalizeWorkspaceMode } from '../components/workspacePreviewModes';
import {
  documentRecoveryRelPath,
  documentTitleFromPath,
  dumpRelPath,
  isAiDocumentOpenPath,
  isAllowedDocumentPath,
  isDocumentScratchPath,
  normalizeRelPath,
} from '../lib/documentFile';
import type { DocumentTab, DocumentMemo } from '../lib/documentFile';
import { documentApi, type DocumentRecord } from '../api/documentClient';
import type { Edge, Node } from '@xyflow/react';
import {
  clearStoredSessionId,
  createPlanBuildHandoff,
  createSession,
  createSessionRecord,
  deleteAttachment,
  fetchModelPicker,
  fetchSession,
  fetchConversationStorage,
  compactConversation,
  parseConversationStorage,
  fetchSessionMessagesPage,
  fetchSessionTail,
  toVideoJobRef,
  fetchWorkspaceFsTree,
  readWorkspaceFsFile,
  renameWorkspaceFsFile,
  resolveWorkspaceRootProjectId,
  runWorkspaceTerminal,
  setStoredSessionId,
  streamChat,
  setSessionExecutionPolicy,
  setSessionPreferredModel,
  setSessionProject as saveSessionProject,
  setSessionWorkspaceProject as saveSessionWorkspaceProject,
  uploadAttachments,
  writeWorkspaceFsFile,
  rollbackWorkspaceCheckpoint,
  cancelRunTerminalJob,
  ChatStreamDisconnectedError,
  confirmChatRunStopped,
  answerPendingRunApproval,
  fetchActiveChatRuns,
  type PendingRunApproval,
  type ChatRunStopProgress,
  type ConversationStorage,
  type PickerModel,
  type SessionActiveRun,
  type SessionMessage,
  type SessionRecord,
  type SessionWorkspaceTarget,
  type ExecutionPolicy,
  type EffectiveExecutionPolicy,
  type WorkspaceFsTreeNode,
} from '../api/myAgentClient';

const ASSET_MIME = 'application/x-my-agent-asset';
const TERMINAL_OPEN_KEY = 'my-agent-workspace-terminal-open';
const PREVIEW_LAYOUT_KEY = 'my-agent-workspace-preview-layout';
const LEGACY_TERMINAL_OPEN_KEY = 'cqr-workspace-terminal-open';
const LEGACY_PREVIEW_LAYOUT_KEY = 'cqr-workspace-preview-layout';
const FALLBACK_MODEL_OPTIONS: PickerModel[] = [{ id: 'auto', label: '기본 (자동)' }];
const reasoningCapabilityFor = (options: PickerModel[], modelId: string) =>
  options.find((option) => option.id === modelId)?.reasoning_capability;
let executionPolicySessionPromise: Promise<string> | null = null;
const executionPolicySaveRevisions = new Map<string, number>();
const executionPolicySaveQueues = new Map<string, Promise<unknown>>();

export type PreviewDisplayState = 'docked' | 'pip' | 'closed';

export interface PreviewLayout {
  displayState: PreviewDisplayState;
  position: { x: number; y: number };
  size: { width: number; height: number };
}

const DEFAULT_PREVIEW_LAYOUT: PreviewLayout = {
  displayState: 'docked',
  position: { x: 24, y: 24 },
  size: { width: 520, height: 360 },
};

function readStoredPreference(key: string, legacyKey: string): string | null {
  const current = localStorage.getItem(key);
  if (current !== null) return current;
  const legacy = localStorage.getItem(legacyKey);
  if (legacy !== null) localStorage.setItem(key, legacy);
  return legacy;
}

export function readPreviewLayout(): PreviewLayout {
  try {
    const raw = readStoredPreference(PREVIEW_LAYOUT_KEY, LEGACY_PREVIEW_LAYOUT_KEY);
    if (!raw) return DEFAULT_PREVIEW_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<PreviewLayout>;
    const x = parsed.position?.x;
    const y = parsed.position?.y;
    const width = parsed.size?.width;
    const height = parsed.size?.height;
    return {
      displayState: parsed.displayState === 'pip' || parsed.displayState === 'closed' ? parsed.displayState : 'docked',
      position: {
        x: typeof x === 'number' && Number.isFinite(x) ? x : DEFAULT_PREVIEW_LAYOUT.position.x,
        y: typeof y === 'number' && Number.isFinite(y) ? y : DEFAULT_PREVIEW_LAYOUT.position.y,
      },
      size: {
        width: typeof width === 'number' && Number.isFinite(width) ? width : DEFAULT_PREVIEW_LAYOUT.size.width,
        height: typeof height === 'number' && Number.isFinite(height) ? height : DEFAULT_PREVIEW_LAYOUT.size.height,
      },
    };
  } catch {
    return DEFAULT_PREVIEW_LAYOUT;
  }
}

export function writePreviewLayout(layout: PreviewLayout): void {
  try {
    localStorage.setItem(PREVIEW_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // localStorage may be unavailable in private or embedded browser contexts.
  }
}

function readTerminalOpenPref(): boolean {
  try {
    return readStoredPreference(TERMINAL_OPEN_KEY, LEGACY_TERMINAL_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

export type SessionRunPhase = 'running' | 'stopping' | 'stop_failed';

export interface EditorTab {
  id: string;
  title: string;
  language: string;
  content: string;
  dirty?: boolean;
}

function inferEditorLanguage(title: string): string {
  const lower = title.toLowerCase();
  if (/\.(ts|tsx)$/.test(lower)) return 'typescript';
  if (/\.(js|jsx|mjs|cjs)$/.test(lower)) return 'javascript';
  if (/\.css$/.test(lower)) return 'css';
  if (/\.(html|htm)$/.test(lower)) return 'html';
  if (/\.json$/.test(lower)) return 'json';
  if (/\.py$/.test(lower)) return 'python';
  return 'plaintext';
}

function fileNameFromPath(path: string): string {
  return path.split(/[\\/]/).pop()?.trim() || path.trim();
}

function isGenericCodeTitle(value: string): boolean {
  const normalized = value
    .trim()
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[_.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return /^(?:generated )?code(?: \d+)?$/.test(normalized);
}

function codeAssetTitle(label: string, fallbackPath: string): string {
  const pathName = fileNameFromPath(fallbackPath);
  if (pathName && !/^buffer\.(tsx|ts|jsx|js)$/i.test(pathName)) return pathName;
  const labelName = fileNameFromPath(label);
  if (labelName && !isGenericCodeTitle(labelName)) return labelName;
  return 'code.ts';
}

function codeAssetKey(label: string, title: string, fallbackPath: string): string {
  const pathName = fileNameFromPath(fallbackPath);
  if (pathName && !/^buffer\.(tsx|ts|jsx|js)$/i.test(pathName)) return `file:${pathName.toLowerCase()}`;
  const labelName = fileNameFromPath(label);
  return isGenericCodeTitle(labelName)
    ? 'generated-code'
    : `label:${(labelName || title).toLowerCase()}`;
}

function fileIdFromTabId(tabId: string | null): string | null {
  return tabId?.startsWith('file:') ? tabId.slice('file:'.length) : null;
}

function uid(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 9)}`;
}

function newDraftDocumentTab(existing: DocumentTab[]): DocumentTab {
  const used = new Set(existing.filter((tab) => tab.source === 'draft').map((tab) => tab.title));
  let index = 1;
  while (used.has(`제목 없음 ${index}`)) index += 1;
  return {
    id: uid('doc'),
    title: `제목 없음 ${index}`,
    path: null,
    source: 'draft',
    content: '',
    dirty: false,
    selection: '',
    view: 'preview',
    status: '임시 초안',
    lastDumpPath: null,
    lastDumpContent: null,
    memos: [],
    recoveryPath: null,
  };
}

/** 문서를 열 때 건드리지 않은 활성 빈 초안(시작 화면용 「제목 없음」)은 탭에 남기지 않고 교체한다. */
function withoutActiveBlankDraft(state: Pick<WorkspaceState, 'documentTabs' | 'activeDocumentTabId'>): DocumentTab[] {
  return state.documentTabs.filter((tab) => !(
    tab.id === state.activeDocumentTabId &&
    tab.source === 'draft' &&
    !tab.dirty &&
    !tab.content.trim() &&
    tab.memos.length === 0
  ));
}

function activeDocumentTab(state: Pick<WorkspaceState, 'documentTabs' | 'activeDocumentTabId'>): DocumentTab | null {
  return state.documentTabs.find((tab) => tab.id === state.activeDocumentTabId) ?? null;
}

function emptyDocumentState(): Pick<WorkspaceState, 'documentTabs' | 'activeDocumentTabId'> {
  const tab = newDraftDocumentTab([]);
  return { documentTabs: [tab], activeDocumentTabId: tab.id };
}

function assetToCanvasNode(asset: WorkspaceAsset, position: { x: number; y: number }): Node {
  const width = 280;
  const height = asset.kind === 'image' ? 320 : 280;
  return {
    id: `n-${asset.id}-${uid('x')}`,
    type: 'assetCard',
    position,
    style: { width, height },
    data: {
      assetId: asset.id,
      label: asset.title,
      kind: asset.kind,
      prompt: asset.prompt ?? '',
      imageUrl: asset.imageUrl,
      content: asset.content,
      cardWidth: width,
      cardHeight: height,
    },
  };
}

/** Prefix for document sticky-note asks — restored sessions stay out of ChatPane. */
export { DOCUMENT_MEMO_MARKER, isDocumentMemoMessage } from '../lib/documentMemo';

/**
 * Position-free restored turn ids: prepending an older history page must not renumber the
 * turns already on screen. The `-${at}` suffix is kept (withDetachedDraft matches on it).
 */
function restoredTurnIds(messages: SessionMessage[]): string[] {
  const seen = new Map<string, number>();
  return messages.map((m) => {
    const base = `${m.role}-${m.at}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n ? `restored-${m.role}-${n}-${m.at}` : `restored-${base}`;
  });
}

function historyMessageKey(m: SessionMessage): string {
  return `${m.role}-${m.at}`;
}

function sessionMessagesToChat(messages: SessionMessage[]): ChatTurn[] {
  const ids = restoredTurnIds(messages);
  return messages.map((m, i) => {
    const urls = Array.isArray(m.image_urls)
      ? m.image_urls.filter((u): u is string => typeof u === 'string' && !!u)
      : [];
    const text = String(m.content ?? '');
    const isPlaceholder =
      urls.length > 0
      && (/이미지를?\s*\d*\s*장?\s*생성했습니다/.test(text) || text.trim() === '');
    const prevUser = m.role === 'assistant' ? messages[i - 1] : undefined;
    const uiHidden =
      isDocumentMemoMessage(text) ||
      (m.role === 'assistant' &&
        typeof prevUser?.content === 'string' &&
        isDocumentMemoMessage(prevUser.content));
    return {
      id: ids[i],
      role: m.role,
      mode: (m.mode === 'image_gen' ? 'image' : m.mode === 'web_dev' ? 'code' : 'text') as AiWorkMode,
      text: m.status === 'stopped' && text !== '(중지됨)' ? `${text}\n\n(중지됨)` : isPlaceholder ? '' : text,
      uiHidden: uiHidden || undefined,
      model: m.role === 'assistant' ? m.reasoning?.model ?? m.model : undefined,
      selectedModel: m.role === 'assistant' && m.selected_model?.trim()
        ? m.selected_model
        : undefined,
      thought: m.role === 'assistant'
        ? (typeof m.reasoning?.content === 'string' && m.reasoning.content.trim()
          ? m.reasoning.content
          : typeof m.thought === 'string' && m.thought.trim()
            ? m.thought
            : undefined)
        : undefined,
      applicationNotice: m.role === 'assistant' ? m.application_notice : undefined,
      toolActivity: m.role === 'assistant' ? m.tool_activity : undefined,
      workTimeline: m.role === 'assistant' ? sanitizeWorkTimeline(m.work_timeline) : undefined,
      attachmentNames: m.attachments?.map((a) => a.name),
      imageUrls: [...urls, ...(m.attachments ?? []).filter((a) => a.mime.startsWith('image/')).map((a) => a.url)],
      videoJob: m.role === 'assistant' ? toVideoJobRef(m.video_job) ?? undefined : undefined,
      startedAt: m.role === 'assistant' ? messages[i - 1]?.at : undefined,
      completedAt: m.role === 'assistant' ? m.at : undefined,
      usage: m.role === 'assistant' && m.usage
        ? {
            ...(typeof m.usage.input_tokens === 'number' ? { inputTokens: m.usage.input_tokens } : {}),
            ...(typeof m.usage.output_tokens === 'number' ? { outputTokens: m.usage.output_tokens } : {}),
            ...(typeof m.usage.cost_usd === 'number' ? { costUsd: m.usage.cost_usd } : {}),
          }
        : undefined,
      planBuildOffer: m.status !== 'stopped' && shouldOfferPlanBuild(messages, i),
      planBuilt: m.role === 'assistant' && m.plan_built_session_id ? true : undefined,
      planBuiltSessionId: m.role === 'assistant' ? m.plan_built_session_id : undefined,
      planConstraintsLocked:
        m.role === 'assistant' && typeof m.plan_constraints_locked === 'boolean'
          ? m.plan_constraints_locked
          : undefined,
    };
  });
}

/**
 * Chat turns for a partially loaded history. A leading reply whose question is still on an
 * older (unloaded) page waits for that page: its doc-memo hiding / start time need the question.
 */
function historyChat(messages: SessionMessage[], hasMore: boolean): ChatTurn[] {
  const chat = sessionMessagesToChat(messages);
  return hasMore && messages[0]?.role === 'assistant' ? chat.slice(1) : chat;
}

/** Prepend the turns of `derived` that come before the first turn `current` already shows. */
function prependOlderTurns(current: ChatTurn[], derived: ChatTurn[]): ChatTurn[] {
  const shown = new Set(current.map((turn) => turn.id));
  const firstShared = derived.findIndex((turn) => shown.has(turn.id));
  const older = firstShared < 0
    ? derived.filter((turn) => !shown.has(turn.id))
    : derived.slice(0, firstShared);
  return older.length ? [...older, ...current] : current;
}

function assetsFromMessages(messages: SessionMessage[]): WorkspaceAsset[] {
  const ids = restoredTurnIds(messages);
  const out: WorkspaceAsset[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    const prevUser = i > 0 && messages[i - 1]?.role === 'user' ? messages[i - 1] : undefined;
    const promptSource = (prevUser?.content || m.content || '').trim();
    const urls = Array.isArray(m.image_urls) ? m.image_urls : [];
    for (const url of urls) {
      if (typeof url !== 'string' || !url || seen.has(url)) continue;
      // Generated videos are rendered inline in chat and collected by selectMediaItems.
      if (isVideoMediaUrl(url)) continue;
      seen.add(url);
      out.push({
        id: `img:${url}`,
        kind: 'image',
        title: guessImageFilename(promptSource.slice(0, 32), url),
        prompt: promptSource.slice(0, 120),
        createdAt: m.at || new Date().toISOString(),
        imageUrl: url,
        origin: inferMediaOrigin({ url, role: 'assistant', prompt: promptSource }),
        mediaKind: 'image',
        turnId: ids[i],
      });
    }
  }
  out.reverse();
  return out;
}

function mapFsTree(nodes: WorkspaceFsTreeNode[]): FileNode[] {
  return nodes.map((n) => {
    if (n.is_dir) {
      return {
        id: n.path,
        name: n.name,
        kind: 'folder' as const,
        children: mapFsTree(n.children ?? []),
        ...(n.truncated ? { truncated: true } : {}),
      };
    }
    const lower = n.name.toLowerCase();
    const language = lower.endsWith('.md')
      ? 'markdown'
      : lower.endsWith('.ts') || lower.endsWith('.tsx')
        ? 'typescript'
        : lower.endsWith('.js') || lower.endsWith('.jsx')
          ? 'javascript'
          : undefined;
    return { id: n.path, name: n.name, kind: 'file' as const, language };
  });
}

interface SessionViewSnapshot {
  activeProjectId: string | null;
  activeWorkspaceProjectId: string | null;
  chat: ChatTurn[];
  selectedModel: string;
  activeExecutionPolicy: ExecutionPolicy;
  effectiveExecutionPolicy: EffectiveExecutionPolicy | null;
  assets: WorkspaceAsset[];
  canvasNodes: Node[];
  canvasEdges: Edge[];
  documentTabs: DocumentTab[];
  activeDocumentTabId: string | null;
  /** Composer `+` skill is per conversation: switching chats must not carry it over. */
  skillMode: string | null;
  skillLabel: string | null;
}

interface LiveJob {
  sessionId: string;
  runId: string;
  stopConfirmation?: Promise<boolean>;
  /** When the user pressed stop (ms epoch). */
  stopRequestedAt?: number;
  /** Latest server-reported stop progress (running tools). */
  stopProgress?: ChatRunStopProgress;
  /** Background re-confirmation loop is active after the first 20s window. */
  stopWatching?: boolean;
  /** Keep run ownership for the send queue without showing a live stream. */
  transportLost?: boolean;
  /** Consecutive refused stop checks (the local service is not listening). */
  stopRefusals?: number;
  /** Whole-task clock announced by the server (`run_state`). */
  runStartedAt?: number;
  runDeadlineAt?: number;
  abort: AbortController;
  userTurn: ChatTurn;
  assistantId: string;
  chat: ChatTurn[];
  statusText: string;
  displayText: string;
  skillMode: string | null;
  model: string;
  executionPolicy: ExecutionPolicy;
  effectiveExecutionPolicy: EffectiveExecutionPolicy | null;
  attachmentIds: string[];
  /** Image/video option panel snapshot for this turn (model contract validated in core). */
  mediaOptions?: { values: Record<string, string | number | boolean>; interpret: boolean };
  /** Explicit local-session media follow-up pointer for this turn. */
  mediaFollowUp?: { mode: 'edit' | 'new'; targetUrl?: string };
  editorPath: string;
  editorSelection: string;
  /** @ context paths for this turn. */
  contextPaths: string[];
  terminalUsed: boolean;
  /** document-memo asks stay out of ChatPane and run as ask-only. */
  uiSurface?: 'chat' | 'document-memo';
  /** Server saved the reply as a Plan reply (`done.planBuildOffer`); plain-chat fallbacks never do. */
  planReplySaved?: boolean;
}

export type PendingMutateReview = {
  checkpointId: string;
  paths: string[];
  sessionId: string;
};

export interface QueuedMessage {
  id: string;
  sessionId: string;
  text: string;
  attachmentIds: string[];
  attachmentNames: string[];
  /** Parallel to attachmentIds; '' when unknown (older queue entries have none). */
  attachmentMimes?: string[];
  contextPaths: string[];
  model?: string;
  createdAt: string;
  uiSurface?: 'chat' | 'document-memo';
}

interface WorkspaceState {
  mode: WorkspaceMode;
  /** URL shown in the Preview browser address field. */
  browserInputUrl: string;
  /** Last validated HTTP(S) URL loaded into the Preview browser. */
  browserLoadedUrl: string;
  browserHistory: string[];
  browserHistoryIndex: number;
  browserReloadKey: number;
  files: FileNode[];
  filesRoot: string | null;
  filesMessage: string | null;
  assets: WorkspaceAsset[];
  chat: ChatTurn[];
  openTabs: EditorTab[];
  activeTabId: string | null;
  activeFileId: string | null;
  editorContent: string;
  editorSaveStatus: string | null;
  editorSaving: boolean;
  /** Preview「문서」 tab — markdown/txt cowork surface. */
  documentTabs: DocumentTab[];
  activeDocumentTabId: string | null;
  /** ChatPane watches this to seed the composer (Ask AI). */
  composerPrefill: string | null;
  /** Creating the first attachment's session is not a navigation away from its text draft. */
  composerSessionPromotionId: string | null;
  composerFocusNonce: number;
  /** WorkPanelLayout watches this to switch narrow view to the work panel when a document opens. */
  panelFocusNonce: number;
  /** ChatPane watches this to move keyboard focus onto the conversation history after a session opens. */
  historyFocusNonce: number;
  chatScrollTurnId: string | null;
  chatScrollNonce: number;
  canvasNodes: Node[];
  canvasEdges: Edge[];
  /** Viewed session is currently running. */
  busy: boolean;
  statusText: string;
  /** Last SSE context_budget snapshot for ChatPane usage line. */
  contextBudget: {
    usedChars: number;
    budgetChars: number;
    contextLength: number;
    effectiveContextLength: number;
    lastProcessedTokens: number | null;
    compressed: boolean;
    fallback128k: boolean;
  } | null;
  selectedModel: string;
  activeExecutionPolicy: ExecutionPolicy;
  effectiveExecutionPolicy: EffectiveExecutionPolicy | null;
  modelOptions: PickerModel[];
  /** Model ids whose provider input or output price meets a cost threshold. */
  premiumModelIds: string[];
  ultraPremiumModelIds: string[];
  apiOnline: boolean | null;
  apiError: string | null;
  previewPaneOpen: boolean;
  /** Collapsible terminal under Preview code pane. */
  terminalOpen: boolean;
  terminalBusy: boolean;
  terminalLog: string;
  /** Active UI async terminal job id (cancel via /fs/run-terminal/cancel). */
  terminalJobId: string | null;
  /** Attention pulse only after an actual terminal command finishes. */
  terminalAttention: boolean;
  imagePreview: ImagePreviewPayload | null;
  activeSessionId: string | null;
  activeProjectId: string | null;
  /** Workspace root derived from activeProjectId's ancestors, never stored on the session. */
  activeWorkspaceProjectId: string | null;
  skillMode: string | null;
  skillLabel: string | null;
  licenseMode: string | null;
  pendingAttachments: PendingAttachment[];
  /** Composer @ chips — workspace relative paths. */
  pendingContextPaths: string[];
  /**
   * After code agent mutates: Accept keeps disk, Reject restores auto-checkpoint.
   */
  pendingMutateReview: PendingMutateReview | null;
  streamAbort: AbortController | null;
  /** Per-session run phase for sidebar badges (FIFO global queue). */
  sessionPhases: Record<string, SessionRunPhase>;
  /** Sessions completed in the background and not yet viewed (green dot + bold title). */
  unseenCompletions: Record<string, boolean>;
  /** Stored size per conversation (N2 large-conversation notice); threshold comes from the core. */
  conversationSizes: Record<string, ConversationStorage>;
  /** Session whose first server fetch is pending with no cached view (chat shows a loading note, not the empty prompt). */
  sessionLoadingId: string | null;
  /** Server paging of the active conversation's older messages (compare sessionId with activeSessionId). */
  chatHistory: { sessionId: string | null; hasMore: boolean; loading: boolean };
  /** True while the latest refreshExplorer request is in flight. */
  filesLoading: boolean;
  /** Explicit local-session media follow-up pointer ('edit' a specific generated image/video, or force 'new'). */
  mediaFollowUp: { mode: 'edit' | 'new'; targetUrl?: string; label?: string } | null;
  setMediaFollowUp: (next: { mode: 'edit' | 'new'; targetUrl?: string; label?: string } | null) => void;
  /** User messages waiting for the current turn to finish, in session FIFO order. */
  messageQueue: QueuedMessage[];
  /** Sessions paused after a turn so queued messages can be reviewed before continuing. */
  queueReviewSessions: Record<string, boolean>;
  updateQueuedMessage: (id: string, text: string) => void;
  /** Drop one attachment from a queued message (keeps its order slot for the rest). */
  removeQueuedAttachment: (id: string, attachmentId: string) => void;
  removeQueuedMessage: (id: string) => void;
  /** Patch one visible chat turn in place (e.g. video result retrieved later). */
  patchChatTurn: (sessionId: string, turnId: string, partial: Partial<ChatTurn>) => void;
  continueQueuedMessages: (sessionId: string) => void;
  setMode: (mode: WorkspaceMode) => void;
  setBrowserInputUrl: (url: string) => void;
  navigateBrowser: (url: string) => void;
  /** Clear the loaded/input URL so the web tab returns to its start page (history kept). */
  resetBrowserPage: () => void;
  reloadBrowser: () => void;
  goBrowserBack: () => void;
  goBrowserForward: () => void;
  setSelectedModel: (model: string) => Promise<void>;
  setExecutionPolicy: (policy: Partial<ExecutionPolicy>) => Promise<void>;
  setSessionWorkspaceProject: (workspaceProjectId: SessionWorkspaceTarget) => Promise<void>;
  setSessionProject: (projectId: string | null) => Promise<void>;
  setModelOptions: (models: PickerModel[]) => void;
  /** Reload /models/picker into the chat header dropdown. Returns option count. */
  refreshModelPicker: (refreshRemote?: boolean) => Promise<number>;
  setApiStatus: (online: boolean, error?: string | null) => void;
  setLicenseMode: (mode: string | null) => void;
  setPreviewPaneOpen: (open: boolean) => void;
  setTerminalOpen: (open: boolean) => void;
  clearTerminalAttention: () => void;
  clearTerminalLog: () => void;
  runTerminalCommand: (command: string) => Promise<void>;
  cancelTerminalCommand: () => Promise<void>;
  openImagePreview: (payload: ImagePreviewPayload) => void;
  closeImagePreview: () => void;
  stepImagePreview: (delta: number) => void;
  scrollToChatTurn: (turnId: string) => void;
  /** Returns true when the media was uploaded or referenced as context. */
  attachMediaUrlToComposer: (url: string, title?: string, sourcePath?: string) => Promise<boolean>;
  openFile: (id: string) => Promise<void>;
  openFileOnCanvas: (id: string) => Promise<void>;
  /**
   * After code-agent mutate: open each workspace path in Preview「코드」
   * (create tab or focus + re-read disk). Dirty tabs: confirm once before overwrite.
   */
  openMutatedWorkspaceFiles: (paths: string[]) => Promise<void>;
  refreshExplorer: () => Promise<void>;
  /** Fetch one truncated folder's children and splice them into `files`. */
  loadExplorerFolder: (folderId: string) => Promise<void>;
  setEditorContent: (value: string) => void;
  saveActiveFile: () => Promise<void>;
  renameWorkspaceFile: (path: string, name: string) => Promise<void>;
  openEditorTab: (tab: EditorTab) => void;
  setActiveTab: (tabId: string) => void;
  closeEditorTab: (tabId: string) => Promise<void>;
  setDocumentContent: (value: string) => void;
  setDocumentSelection: (value: string) => void;
  setDocumentView: (view: DocumentTab['view']) => void;
  setDocumentMemos: (memos: DocumentMemo[]) => void;
  setActiveDocumentTab: (tabId: string) => void;
  closeDocumentTab: (tabId: string) => Promise<'closed' | 'need-project-save' | 'cancelled'>;
  closeOtherDocumentTabs: (tabId: string) => Promise<void>;
  closeDocumentTabsToTheRight: (tabId: string) => Promise<void>;
  closeSavedDocumentTabs: () => Promise<void>;
  appendToDocument: (text: string) => void;
  /** Show a status notice on one document tab; ttlMs > 0 clears it later unless replaced. */
  setDocumentTabNotice: (tabId: string, message: string | null, ttlMs?: number) => void;
  openDocumentPath: (relPath: string, initialContent?: string) => Promise<void>;
  saveDocument: () => Promise<void>;
  newDocument: () => Promise<void>;
  saveDocumentToProject: (relPath: string) => Promise<void>;
  saveDocumentAs: (relPath: string) => Promise<void>;
  /** Explicit write to per-tab recovery under .my-agent/docs (not a project file). */
  saveDocumentScratch: () => Promise<void>;
  renameDocument: (relPath: string) => Promise<void>;
  reloadDocumentFromDisk: (tabId: string) => Promise<void>;
  keepDocumentLocalEdits: (tabId: string) => void;
  syncDocumentTabsFromMutations: (paths: string[]) => Promise<void>;
  openLastDump: () => Promise<void>;
  saveDocumentRecovery: () => Promise<void>;
  askAiFromDocumentSelection: () => void;
  flushDocumentAfterWorkspaceConnect: () => Promise<void>;
  clearComposerPrefill: () => void;
  requestHistoryFocus: () => void;
  setCanvasNodes: (nodes: Node[]) => void;
  setCanvasEdges: (edges: Edge[]) => void;
  updateCanvasNodeSize: (nodeId: string, width: number, height: number) => void;
  updateAssetPrompt: (assetId: string, prompt: string) => void;
  regenerateAsset: (assetId: string) => void;
  downloadAsset: (assetId: string) => void;
  removeCanvasNode: (nodeId: string) => void;
  placeAssetOnCanvas: (assetId: string, position?: { x: number; y: number }) => void;
  openAssetInEditor: (assetId: string) => void;
  /** Drag a workspace result (asset) into the composer as a pending attachment. */
  attachAssetToComposer: (assetId: string) => Promise<void>;
  setSkillMode: (mode: string | null, label?: string | null) => void;
  addPendingAttachments: (items: PendingAttachment[]) => void;
  removePendingAttachment: (id: string) => Promise<void>;
  clearPendingAttachments: () => void;
  addContextPath: (path: string) => void;
  removeContextPath: (path: string) => void;
  clearContextPaths: () => void;
  acceptMutateReview: () => void;
  /** Reject all or only listed paths (partial rollback). */
  rejectMutateReview: (paths?: string[]) => Promise<void>;
  /** Upload any file type into pending attachments (images get preview chips). */
  uploadFiles: (files: File[]) => Promise<void>;
  /** Complete the native shell handshake for Explorer file drops. */
  acceptExternalFileDrop: (requestId: string) => Promise<void>;
  /** Tell the shell that a native drop landed outside the composer or could not be accepted. */
  rejectExternalFileDrop: (requestId: string) => void;
  /** Adopt files uploaded by the shell into the owning conversation draft. */
  adoptExternalFileDrop: (sessionId: string, items: Array<{ id: string; name: string; mime?: string }>) => void;
  /** @deprecated Prefer uploadFiles — kept for clipboard paste call sites. */
  uploadClipboardImages: (files: File[]) => Promise<void>;
  /** projectId = sidebar location (workspace root, folder, project); null = 개인 작업. */
  startNewChat: (projectId?: string | null) => Promise<void>;
  /** Clear current chat without creating a replacement session (allows zero chats). */
  clearActiveChat: () => void;
  loadChatSession: (sessionId: string) => Promise<void>;
  /** Re-read one conversation's stored size (cheap). */
  refreshConversationSize: (sessionId: string) => Promise<void>;
  /** 「실행 기록 정리」 on a conversation; returns before/after bytes. */
  compactConversationLog: (sessionId: string) => Promise<{ beforeBytes: number; afterBytes: number; changedRows: number }>;
  /** Fetch the next older message page and prepend it. Resolves true when turns were added. */
  loadOlderChat: (sessionId?: string) => Promise<boolean>;
  sendAiMessage: (
    text: string,
    modelOverride?: string,
    opts?: { uiSurface?: 'chat' | 'document-memo' },
  ) => Promise<void>;
  /** Plan → Build: open a new Agent conversation (chosen model / reasoning) and send the PLAN block. */
  buildFromPlan: (
    assistantTurnId: string,
    opts: { model: string; reasoning: ExecutionPolicy['reasoning'] },
  ) => Promise<void>;
  stopAiMessage: () => void;
  /** N7: after a reload, follow chat runs still going on the server (sidebar phase, completion). */
  adoptLiveRuns: () => Promise<void>;
}

const STOP_WATCH_INTERVAL_MS = 2_500;
/** Refused stop checks in a row that mean the local service is not running. */
const STOP_REFUSALS_OFFLINE = 3;

function formatStopRunningTools(progress?: ChatRunStopProgress): string {
  const tools = progress?.activeTools ?? [];
  if (!tools.length) return '';
  return `실행 중: ${tools.map((tool) => `${tool.name} (${Math.round(tool.elapsedMs / 1000)}초째)`).join(', ')}`;
}

function formatStopPending(job: { stopRequestedAt?: number; stopProgress?: ChatRunStopProgress }): string {
  const since = job.stopRequestedAt ? Math.max(0, Math.round((Date.now() - job.stopRequestedAt) / 1000)) : 0;
  const running = formatStopRunningTools(job.stopProgress) || '진행 중인 작업 정리';
  return `중지 요청 후 ${since}초 경과 · 실행 중인 작업을 안전하게 마무리하고 있습니다 (${running})`;
}

/** In-flight jobs keyed by session. Different sessions may run concurrently. */
const liveJobs = new Map<string, LiveJob>();
/**
 * Server runs this UI does not stream (e.g. the view reloaded mid-turn and the server is
 * still finishing the stop). Holding a phase for them queues sends instead of hitting 409.
 */
const detachedRuns = new Map<string, { runId: string; statusText: string }>();
const DETACHED_RUN_POLL_MS = 1_500;
/** N7: approval cards of reopened runs already shown here (asked once per card). */
const detachedApprovalCards = new Set<string>();
const DETACHED_RUN_MAX_FAILURES = 20;

function describeDetachedRun(run: SessionActiveRun): string {
  const tools = (run.active_tools ?? [])
    .map((tool) => `${tool.name} (${Math.round(tool.elapsed_ms / 1000)}초째)`)
    .join(', ');
  const base = run.state === 'stopping'
    ? `중지 처리 중…${typeof run.cancelling_ms === 'number' ? ` · ${Math.round(run.cancelling_ms / 1000)}초째` : ''}`
    : run.pending_approval
      ? '승인 대기 중…'
      : run.status?.trim() || '이전 화면에서 시작한 작업이 진행 중…';
  return tools ? `${base} · 실행 중: ${tools}` : base;
}

/** Committed transcript plus the server's uncommitted draft as an in-progress turn. */
function chatWithRunDraft(messages: SessionMessage[], run: SessionActiveRun, hasMore = false): ChatTurn[] {
  if (!run.draft) return historyChat(messages, hasMore);
  const chat = historyChat([...messages, run.draft], hasMore);
  if (!chat.length) return chat;
  const last = chat[chat.length - 1];
  chat[chat.length - 1] = {
    ...last,
    // Stable id: the draft's timestamp changes every poll and would remount the turn.
    id: `detached-${run.run_id}`,
    text: last.text?.trim() ? last.text : '작업 중…',
    completedAt: undefined,
    planBuildOffer: false,
    ...(typeof run.deadline_at === 'number' ? { runDeadlineAt: run.deadline_at } : {}),
  };
  return chat;
}

/**
 * Replace only the in-progress draft turn of an already shown transcript. Returns null when the
 * shown transcript does not end at the run's committed user message (then reload the full record).
 */
function withDetachedDraft(base: ChatTurn[], tail: SessionMessage[], run: SessionActiveRun): ChatTurn[] | null {
  const draftId = `detached-${run.run_id}`;
  const committed = base.filter((turn) => turn.id !== draftId);
  const lastMessage = tail[tail.length - 1];
  const lastTurn = committed[committed.length - 1];
  if (!lastMessage || !lastTurn || lastTurn.role !== lastMessage.role
    || !lastTurn.id.endsWith(`-${lastMessage.at}`)) return null;
  if (!run.draft) return committed;
  const [, draftTurn] = chatWithRunDraft([lastMessage], run);
  return draftTurn ? [...committed, draftTurn] : committed;
}
const MESSAGE_QUEUE_KEY = 'my-agent-message-queue-v1';
const WORK_OBJECTS_KEY = 'my-agent-work-objects-v1';

function loadSessionAssets(sessionId: string): WorkspaceAsset[] {
  try {
    const all = JSON.parse(localStorage.getItem(WORK_OBJECTS_KEY) ?? '{}') as Record<string, WorkspaceAsset[]>;
    const raw = Array.isArray(all[sessionId]) ? all[sessionId] : [];
    return raw.map((asset) => {
      if (asset.kind === 'image' && asset.sourcePath && !asset.imageUrl) {
        return {
          ...asset,
          imageUrl: buildWorkspaceRawUrl(asset.sourcePath, sessionId),
          origin: asset.origin || inferMediaOrigin({ sourcePath: asset.sourcePath, prompt: asset.prompt }),
          mediaKind: 'image',
        };
      }
      return asset;
    });
  } catch {
    return [];
  }
}

function saveSessionAssets(sessionId: string, assets: WorkspaceAsset[]): void {
  try {
    const all = JSON.parse(localStorage.getItem(WORK_OBJECTS_KEY) ?? '{}') as Record<string, WorkspaceAsset[]>;
    all[sessionId] = assets.filter((asset) => Boolean(asset.sourcePath));
    localStorage.setItem(WORK_OBJECTS_KEY, JSON.stringify(all));
  } catch {
    // Storage failure must not interrupt an active model run.
  }
}

function loadMessageQueue(): QueuedMessage[] {
  try {
    const value = JSON.parse(localStorage.getItem(MESSAGE_QUEUE_KEY) ?? '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function saveMessageQueue(queue: QueuedMessage[]): void {
  localStorage.setItem(MESSAGE_QUEUE_KEY, JSON.stringify(queue));
}

/** In-memory view snapshots make revisiting a loaded conversation synchronous. */
const sessionViewCache = new Map<string, SessionViewSnapshot>();

/**
 * Server-paged transcript per conversation: committed messages loaded so far (oldest→newest).
 * Opening a chat fetches only the newest page; older pages are prepended on demand.
 */
interface ChatHistoryState {
  messages: SessionMessage[];
  hasMore: boolean;
  nextBefore: number | null;
  loading: Promise<boolean> | null;
  /** After a failed page fetch, scroll/prefetch triggers wait until this time (ms). */
  retryAfter: number;
}
const chatHistories = new Map<string, ChatHistoryState>();
/** Messages per history page (matches ChatPane's render window of 40 turns). */
const CHAT_HISTORY_PAGE = 40;
const CHAT_HISTORY_RETRY_MS = 5_000;

function isAbortError(err: unknown) {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; message?: string };
  return e.name === 'AbortError' || /aborted|BodyStreamBuffer/i.test(String(e.message ?? ''));
}

/**
 * Chromium/WebView2 rejects a streaming `fetch` body read with a bare
 * `TypeError: network error` (or `Failed to fetch`) when the local core API
 * connection is reset mid-response. That raw string is meaningless to users,
 * so map known low-level transport failures to an actionable Korean message.
 */
function humanizeStreamError(message: string): string {
  const raw = String(message ?? '').trim();
  if (/^(network error|failed to fetch|load failed|networkerror|err_)/i.test(raw)) {
    return '로컬 AI 서비스와의 연결이 응답 도중 끊어졌습니다. 잠시 후 다시 시도하세요. (연결 재설정)';
  }
  return raw || '알 수 없는 오류가 발생했습니다.';
}

const MAX_VISIBLE_PROGRESS_STEPS = 6;

function formatProgressStep(text: string): string | null {
  const trimmed = text.trim();
  return trimmed || null;
}

function progressStepKey(text: string): string {
  const call = text.match(/(\d+)번째 호출/);
  if (call) return `call:${call[1]}`;
  return text.replace(/\s*·\s*\d+분\s*\d+초\s*$/, '').trim();
}

function appendProgressStep(steps: string[] | undefined, text: string): string[] {
  const nextText = formatProgressStep(text);
  if (!nextText) return steps ?? [];
  const current = steps ?? [];
  const last = current.at(-1);
  if (last === nextText) return current;
  if (last && progressStepKey(last) === progressStepKey(nextText)) {
    return [...current.slice(0, -1), nextText];
  }
  return [...current, nextText].slice(-MAX_VISIBLE_PROGRESS_STEPS);
}

/** Background price warm-up re-poll state (see refreshModelPicker). */
let pricingRepollCount = 0;
let pricingRepollTimer: ReturnType<typeof setTimeout> | null = null;

export const useWorkspaceStore = create<WorkspaceState>((set, get) => {
  // Composer attachments are drafts, not part of the refreshed server transcript.
  const attachmentDrafts = new Map<string | null, PendingAttachment[]>();
  let navigationRevision = 0;
  let explorerRevision = 0;
  const workspaceRevisions = new Map<string, number>();
  const workspaceSaves = new Map<string, Promise<unknown>>();
  let attachmentSessionCreation: { revision: number; promise: Promise<string> } | null = null;
  const readAttachmentDraft = (sid: string | null) =>
    get().activeSessionId === sid ? get().pendingAttachments : attachmentDrafts.get(sid) ?? [];
  const writeAttachmentDraft = (sid: string | null, items: PendingAttachment[]) => {
    if (items.length) attachmentDrafts.set(sid, items);
    else attachmentDrafts.delete(sid);
    if (get().activeSessionId === sid) set({ pendingAttachments: items });
  };
  /**
   * A model picked in the empty composer belongs to the conversation that the first send/upload
   * creates. Persist it so reopening that conversation does not fall back to project/default.
   * 'auto' is not stored: the server resolves conversation → project/workspace → global default.
   */
  const persistComposerModel = async (sid: string, model: string) => {
    const picked = model?.trim();
    if (!picked || picked === 'auto') return;
    try {
      await setSessionPreferredModel(sid, picked);
      const cached = sessionViewCache.get(sid);
      if (cached) sessionViewCache.set(sid, { ...cached, selectedModel: picked });
    } catch {
      // Best effort: the send request still carries the explicit model.
    }
  };
  /** Show a just-created conversation (new chat / Plan Build handoff) as the active view. */
  const activateCreatedSession = (
    rec: SessionRecord,
    workspaceRootProjectId: string | null,
    membershipProjectId: string | null,
    skillCarry?: { skillMode: string | null; skillLabel: string | null },
  ) => {
    const id = rec.id;
    cacheActiveSessionView();
    const policy = rec.execution_policy ?? {
      reasoning: 'auto' as const,
      autopilot: 'auto' as const,
      approval: 'ask' as const,
      workspace_behavior: 'agent' as const,
    };
    // Same rule as reopening: no explicit conversation model → 'auto', which the server resolves
    // conversation → project/workspace → global default. Sending the global default explicitly
    // here used to bypass the project model and differ from the reopened state.
    const selectedModel = rec.preferred_model ?? 'auto';
    set({
      activeSessionId: id,
      composerSessionPromotionId: null,
      pendingAttachments: attachmentDrafts.get(id) ?? [],
      mediaFollowUp: null,
      activeProjectId: rec.project_id ?? membershipProjectId,
      activeWorkspaceProjectId: workspaceRootProjectId,
      chat: [],
      selectedModel,
      activeExecutionPolicy: {
        ...policy,
        reasoning: normalizeReasoningLevelForModel(
          policy.reasoning,
          selectedModel,
          reasoningCapabilityFor(get().modelOptions, selectedModel),
        ),
        workspace_behavior: policy.workspace_behavior ?? 'agent',
      },
      effectiveExecutionPolicy: null,
      assets: [],
      canvasNodes: [],
      canvasEdges: [],
      ...emptyDocumentState(),
      skillMode: skillCarry?.skillMode ?? null,
      skillLabel: skillCarry?.skillLabel ?? null,
    });
    cacheActiveSessionView();
    syncViewBusy();
    // The file list belongs to the conversation's workspace; the previous chat's tree must not
    // remain as the Document picker / explorer source for the new chat.
    set({ files: [], filesRoot: null, filesMessage: null });
    void get().refreshExplorer();
  };
  const ensureAttachmentSession = async () => {
    const active = get().activeSessionId;
    if (active) return active;
    const revision = navigationRevision;
    const composerModel = get().selectedModel;
    if (attachmentSessionCreation?.revision !== revision) {
      attachmentSessionCreation = { revision, promise: createSession(get().activeProjectId) };
    }
    const creation = attachmentSessionCreation;
    try {
      const sid = await creation.promise;
      if (navigationRevision === revision && !get().activeSessionId) {
        set({ activeSessionId: sid, composerSessionPromotionId: sid });
        await persistComposerModel(sid, composerModel);
      }
      // createSession stores its id; a late upload must not redirect another chat.
      const current = get().activeSessionId;
      if (current) setStoredSessionId(current);
      else clearStoredSessionId();
      return sid;
    } finally {
      if (attachmentSessionCreation === creation) attachmentSessionCreation = null;
    }
  };
  const cacheActiveSessionView = () => {
    const state = get();
    const sid = state.activeSessionId;
    writeAttachmentDraft(sid, state.pendingAttachments);
    if (!sid) return;
    sessionViewCache.set(sid, {
      activeProjectId: state.activeProjectId,
      activeWorkspaceProjectId: state.activeWorkspaceProjectId,
      selectedModel: state.selectedModel,
      chat: liveJobs.get(sid)?.chat ?? state.chat,

      activeExecutionPolicy: liveJobs.get(sid)?.executionPolicy ?? state.activeExecutionPolicy,
      effectiveExecutionPolicy: liveJobs.get(sid)?.effectiveExecutionPolicy ?? state.effectiveExecutionPolicy,
      assets: state.assets,
      canvasNodes: state.canvasNodes,
      canvasEdges: state.canvasEdges,
      documentTabs: state.documentTabs,
      activeDocumentTabId: state.activeDocumentTabId,
      skillMode: state.skillMode,
      skillLabel: state.skillLabel,
    });
  };

  const syncViewBusy = () => {
    const sid = get().activeSessionId;
    const phase = sid ? get().sessionPhases[sid] : undefined;
    const live = sid ? liveJobs.get(sid) : undefined;
    set({
      busy: Boolean(phase) && !live?.transportLost,
      statusText: live?.statusText ?? (sid ? detachedRuns.get(sid)?.statusText : undefined) ?? '',
      streamAbort: live?.transportLost ? null : live?.abort ?? null,
    });
  };

  const patchLiveChat = (sid: string, chat: ChatTurn[], statusText?: string) => {
    const job = liveJobs.get(sid);
    if (!job) return;
    job.chat = chat;
    if (statusText !== undefined) job.statusText = statusText;
    const cached = sessionViewCache.get(sid);
    if (cached) sessionViewCache.set(sid, { ...cached, chat });
    if (get().activeSessionId === sid) {
      set({
        chat,
        statusText: job.statusText,
        busy: !job.transportLost,
        ...(job.transportLost ? { streamAbort: null } : {}),
      });
    }
  };

  const dispatchNextQueuedMessage = (sid: string, force = false) => {
    if (
      get().activeSessionId !== sid
      || liveJobs.has(sid)
      || get().sessionPhases[sid]
      || (!force && get().queueReviewSessions[sid])
    ) return;
    const next = get().messageQueue.find((item) => item.sessionId === sid);
    if (!next) {
      if (get().queueReviewSessions[sid]) {
        const reviewSessions = { ...get().queueReviewSessions };
        delete reviewSessions[sid];
        set({ queueReviewSessions: reviewSessions });
      }
      return;
    }

    const remaining = get().messageQueue.filter((item) => item.id !== next.id);
    const reviewSessions = { ...get().queueReviewSessions };
    delete reviewSessions[sid];
    saveMessageQueue(remaining);
    const composerAttachments = get().pendingAttachments;
    set({
      messageQueue: remaining,
      queueReviewSessions: reviewSessions,
      pendingAttachments: next.attachmentIds.map((id, index) => {
        const mime = next.attachmentMimes?.[index];
        return {
          id,
          name: next.attachmentNames[index] ?? '첨부 파일',
          ...(mime ? { mime } : {}),
        };
      }),
      pendingContextPaths: next.contextPaths,
    });
    void get().sendAiMessage(next.text, next.model, {
      uiSurface: next.uiSurface === 'document-memo' ? 'document-memo' : 'chat',
    });
    // Existing-session dispatch consumes queue attachments synchronously, not the draft.
    writeAttachmentDraft(sid, composerAttachments);
  };

  const clearSessionPhase = (sid: string) => {
    if (!get().sessionPhases[sid]) return;
    const phases = { ...get().sessionPhases };
    delete phases[sid];
    set({ sessionPhases: phases });
  };

  const showSessionChat = (sid: string, chat: ChatTurn[]) => {
    const cached = sessionViewCache.get(sid);
    if (cached) sessionViewCache.set(sid, { ...cached, chat });
    if (get().activeSessionId === sid) set({ chat });
  };

  /** Mirror the active conversation's paging state into the store (ChatPane reads it). */
  const publishChatHistory = (sid: string) => {
    if (get().activeSessionId !== sid) return;
    const history = chatHistories.get(sid);
    const next = { sessionId: sid, hasMore: Boolean(history?.hasMore), loading: Boolean(history?.loading) };
    const current = get().chatHistory;
    if (current.sessionId === next.sessionId && current.hasMore === next.hasMore && current.loading === next.loading) return;
    set({ chatHistory: next });
  };

  /** A full transcript was fetched: nothing older is left to page in. */
  const rememberFullHistory = (sid: string, messages: SessionMessage[]) => {
    chatHistories.set(sid, { messages, hasMore: false, nextBefore: null, loading: null, retryAfter: 0 });
    publishChatHistory(sid);
  };

  /** Detached run ended on the server: drop its phase, show the committed result, drain queue. */
  const endDetachedRun = (sid: string, messages?: SessionMessage[]) => {
    if (!detachedRuns.delete(sid)) return;
    if (!liveJobs.has(sid)) clearSessionPhase(sid);
    if (messages && !liveJobs.has(sid)) {
      rememberFullHistory(sid, messages);
      showSessionChat(sid, sessionMessagesToChat(messages));
    }
    if (get().activeSessionId === sid) syncViewBusy();
    queueMicrotask(() => dispatchNextQueuedMessage(sid));
  };

  /** Poll the session until the server releases the run this view did not start. */
  const watchDetachedRun = (sid: string, runId: string) => {
    void (async () => {
      let failures = 0;
      while (detachedRuns.get(sid)?.runId === runId && !liveJobs.has(sid)) {
        await new Promise((resolve) => setTimeout(resolve, DETACHED_RUN_POLL_MS));
        if (detachedRuns.get(sid)?.runId !== runId || liveJobs.has(sid)) return;
        // Poll only the newest message + live draft; long conversations were re-downloaded
        // (megabytes) and fully re-rendered every poll. The full record is read once at the end.
        let tail: Awaited<ReturnType<typeof fetchSessionTail>>;
        try {
          tail = await fetchSessionTail(sid, 1);
          failures = 0;
        } catch {
          // Deleted conversation / API gone: stop holding the composer after a bounded wait.
          if (++failures >= DETACHED_RUN_MAX_FAILURES) endDetachedRun(sid);
          continue;
        }
        if (detachedRuns.get(sid)?.runId !== runId || liveJobs.has(sid)) return;
        const base = sessionViewCache.get(sid)?.chat ?? (get().activeSessionId === sid ? get().chat : null);
        const patched = tail.active_run?.run_id === runId && base
          ? withDetachedDraft(base, tail.messages, tail.active_run)
          : null;
        if (patched && tail.active_run) {
          applyDetachedRun(sid, tail.active_run);
          showSessionChat(sid, patched);
          continue;
        }
        let rec: Awaited<ReturnType<typeof fetchSession>>;
        try {
          rec = await fetchSession(sid);
        } catch {
          if (++failures >= DETACHED_RUN_MAX_FAILURES) endDetachedRun(sid);
          continue;
        }
        if (detachedRuns.get(sid)?.runId !== runId || liveJobs.has(sid)) return;
        rememberFullHistory(sid, rec.messages ?? []);
        const run = rec.active_run;
        if (run?.run_id === runId) {
          applyDetachedRun(sid, run);
          showSessionChat(sid, chatWithRunDraft(rec.messages ?? [], run));
          continue;
        }
        endDetachedRun(sid, rec.messages ?? []);
        if (run) {
          applyDetachedRun(sid, run);
          showSessionChat(sid, chatWithRunDraft(rec.messages ?? [], run));
        }
        return;
      }
    })();
  };

  /** Mirror a server-reported run this view does not stream. Own streams always win. */
  const applyDetachedRun = (sid: string, run: SessionActiveRun) => {
    if (liveJobs.has(sid)) return;
    const previous = detachedRuns.get(sid);
    detachedRuns.set(sid, { runId: run.run_id, statusText: describeDetachedRun(run) });
    const phase: SessionRunPhase = run.state === 'stopping' ? 'stopping' : 'running';
    if (get().sessionPhases[sid] !== phase) {
      set({ sessionPhases: { ...get().sessionPhases, [sid]: phase } });
    }
    if (get().activeSessionId === sid) syncViewBusy();
    if (previous?.runId !== run.run_id) watchDetachedRun(sid, run.run_id);
    if (run.pending_approval && run.state === 'running') answerDetachedApproval(sid, run.run_id, run.pending_approval);
  };

  /**
   * N7: the run kept going after this view reloaded and now waits on an approval card. Ask the
   * same question here; the server keeps waiting until the card's own time limit.
   */
  const answerDetachedApproval = (sid: string, runId: string, card: PendingRunApproval) => {
    if (detachedApprovalCards.has(card.id)) return;
    detachedApprovalCards.add(card.id);
    void (async () => {
      const status = await answerPendingRunApproval(card).catch(() => '');
      const detached = detachedRuns.get(sid);
      if (!status || detached?.runId !== runId) return;
      detached.statusText = status;
      if (get().activeSessionId === sid) syncViewBusy();
    })();
  };

  /**
   * N7: the stream broke but the server run goes on (it is no longer stopped by a closed
   * connection). Follow it like a reopened view instead of cancelling it. Returns false when the
   * service cannot be reached or the run is no longer live — the caller then keeps the old
   * stop-confirmation path.
   */
  const adoptDetachedRun = async (sid: string, job: LiveJob): Promise<boolean> => {
    let rec: Awaited<ReturnType<typeof fetchSession>>;
    try { rec = await fetchSession(sid); } catch { return false; }
    if (liveJobs.get(sid) !== job) return true;
    const run = rec.active_run;
    // Only a confirmed live run of this job is followed. Otherwise the old path confirms the end
    // through /chat/cancel (a no-op for an ended run) and keeps the text already shown.
    if (run?.run_id !== job.runId) return false;
    liveJobs.delete(sid);
    if (get().activeSessionId === sid) set({ streamAbort: null });
    const messages = rec.messages ?? [];
    rememberFullHistory(sid, messages);
    showSessionChat(sid, chatWithRunDraft(messages, run));
    applyDetachedRun(sid, run);
    return true;
  };

  const onStopProgress = (sid: string, job: LiveJob, progress: ChatRunStopProgress) => {
    if (liveJobs.get(sid) !== job) return;
    job.stopProgress = progress;
    job.stopRefusals = 0;
    if (job.transportLost) return;
    if (get().sessionPhases[sid] === 'stop_failed') {
      patchLiveChat(sid, job.chat, formatStopPending(job));
    } else {
      const running = formatStopRunningTools(progress);
      patchLiveChat(sid, job.chat, running ? `중지 중… · ${running}` : '중지 중…');
    }
  };

  /**
   * A stop check whose connection is refused 3 times in a row means the local service is not
   * running: release the composer (no 「중지」 button that can never succeed) but keep the run
   * owned, so the background check still clears it once the service is back.
   */
  const onStopRefused = (sid: string, job: LiveJob) => {
    if (liveJobs.get(sid) !== job) return;
    job.stopRefusals = (job.stopRefusals ?? 0) + 1;
    if (job.transportLost || job.stopRefusals < STOP_REFUSALS_OFFLINE) return;
    job.transportLost = true;
    const message = '프로그램 내부 실행 엔진과 연결이 끊어졌습니다. 다시 연결되면 중지 상태를 자동으로 확인합니다.';
    job.statusText = message;
    if (get().activeSessionId === sid) {
      set({ apiOnline: false, apiError: message });
      syncViewBusy();
    }
  };

  const requestStopConfirmation = (sid: string, job: LiveJob): Promise<boolean> => {
    job.stopRequestedAt ??= Date.now();
    return job.stopConfirmation ??= confirmChatRunStopped(sid, job.runId, {
      onPending: (progress) => onStopProgress(sid, job, progress),
      onOffline: () => onStopRefused(sid, job),
    });
  };

  /** Keep re-checking after the first window so the user need not press stop again. */
  const watchUntilStopped = (sid: string, job: LiveJob) => {
    if (job.stopWatching) return;
    job.stopWatching = true;
    void (async () => {
      try {
        while (liveJobs.get(sid) === job) {
          await new Promise((resolve) => setTimeout(resolve, STOP_WATCH_INTERVAL_MS));
          if (liveJobs.get(sid) !== job) return;
          const stopped = await confirmChatRunStopped(sid, job.runId, {
            timeoutMs: 0,
            onPending: (progress) => onStopProgress(sid, job, progress),
            onOffline: () => onStopRefused(sid, job),
          });
          if (liveJobs.get(sid) !== job) return;
          if (stopped) { void finishJob(sid, job); return; }
        }
      } finally {
        job.stopWatching = false;
      }
    })();
  };

  const finishJob = async (sid: string, expected: LiveJob) => {
    if (liveJobs.get(sid) !== expected) return;
    if (expected.abort.signal.aborted) {
      if (!expected.transportLost && get().sessionPhases[sid] !== 'stop_failed') {
        const running = formatStopRunningTools(expected.stopProgress);
        expected.statusText = running ? `중지 중… · ${running}` : '중지 중…';
        set({ sessionPhases: { ...get().sessionPhases, [sid]: 'stopping' } });
        patchLiveChat(sid, expected.chat, expected.statusText);
      }
      const confirmation = requestStopConfirmation(sid, expected);
      const stopped = await confirmation;
      if (expected.stopConfirmation === confirmation) expected.stopConfirmation = undefined;
      if (liveJobs.get(sid) !== expected) return;
      if (!stopped) {
        set({ sessionPhases: { ...get().sessionPhases, [sid]: 'stop_failed' } });
        if (!expected.transportLost) patchLiveChat(sid, expected.chat, formatStopPending(expected));
        watchUntilStopped(sid, expected);
        return;
      }
      expected.chat = expected.chat.map((turn) => turn.id !== expected.assistantId ? turn : {
        ...turn, streamPreview: undefined, planBuildOffer: false,
        text: !turn.text?.trim() || turn.text === '작업 중…' ? '(중지됨)' :
          turn.text.endsWith('(중지됨)') ? turn.text : `${turn.text}\n\n(중지됨)`,
      });
    }
    const finishedJob = liveJobs.get(sid);
    if (finishedJob) {
      const completedAt = new Date().toISOString();
      // Server-confirmed only: a Plan-mode request that fell back to plain chat (no folder,
      // provider error, stop) is not saved as a Plan reply, so offering Build would 409.
      const isPlanRun = !finishedJob.abort.signal.aborted && finishedJob.planReplySaved === true;
      const completedChat = finishedJob.chat.map((turn) => {
        if (turn.id !== finishedJob.assistantId) return turn;
        const next: ChatTurn = { ...turn, completedAt };
        if (isPlanRun && turn.text?.trim() && turn.text !== '(빈 응답)' && turn.text !== '(중지됨)') {
          next.planBuildOffer = true;
        }
        // Keep uiHidden sticky for document-memo replies.
        if (finishedJob.uiSurface === 'document-memo') {
          next.uiHidden = true;
        }
        return next;
      });
      patchLiveChat(sid, completedChat);
    }
    liveJobs.delete(sid);
    const phases = { ...get().sessionPhases };
    delete phases[sid];
    set({ sessionPhases: phases });
    // The turn just grew the stored conversation; the large-conversation notice reads this size.
    void get().refreshConversationSize(sid);
    if (get().activeSessionId === sid) {
      set({
        busy: false,
        statusText: '',
        streamAbort: null,
        ...(finishedJob?.terminalUsed ? { terminalAttention: true } : {}),
      });
    } else if (finishedJob?.terminalUsed) {
      set({ terminalAttention: true });
    }
    // When multiple turns were queued at completion time, pause before dispatch
    // so the user can review/edit all of them while preserving their FIFO order.
    const queuedForSession = get().messageQueue.filter((item) => item.sessionId === sid);
    if (queuedForSession.length > 1) {
      set({
        queueReviewSessions: { ...get().queueReviewSessions, [sid]: true },
      });
    } else {
      // Drain only after all completion state is committed. If this session is not
      // visible yet, loadChatSession will retry when the user returns to it.
      queueMicrotask(() => dispatchNextQueuedMessage(sid));
    }
  };

  const runJob = async (sid: string) => {
    const job = liveJobs.get(sid);
    if (!job) return;
    const runningUnseen = { ...get().unseenCompletions };
    delete runningUnseen[sid];
    set({
      sessionPhases: { ...get().sessionPhases, [sid]: 'running' },
      unseenCompletions: runningUnseen,
    });
    if (get().activeSessionId === sid) {
      set({ busy: true, statusText: '연결 중…', streamAbort: job.abort });
    }

    const patchAssistant = (partial: Partial<ChatTurn>) => {
      if (liveJobs.get(sid) !== job) return;
      const next = job.chat.map((t) => (t.id === job.assistantId ? { ...t, ...partial } : t));
      patchLiveChat(sid, next);
    };

    try {
      let content = '';
      const editorPath = job.editorPath?.trim() || '';
      const hasRealEditorFile =
        !!editorPath && !/^buffer\.(tsx|ts|jsx|js)$/i.test(editorPath);
      const contextPaths = (job.contextPaths ?? [])
        .map((p) => String(p || '').replace(/\\/g, '/').trim())
        .filter((p) => p && !/^buffer\.(tsx|ts|jsx|js)$/i.test(p));
      const selection = job.editorSelection?.trim() || '';
      const editor_context =
        hasRealEditorFile || contextPaths.length || selection
          ? {
              path: hasRealEditorFile ? editorPath : contextPaths[0] || '',
              selection: selection || undefined,
              paths: contextPaths.length ? contextPaths : undefined,
            }
          : undefined;
      // 고정 지침 are read by core from the job's own session record; 문서 AI 메모 opts out.
      const omitPinnedInstructions = job.uiSurface === 'document-memo';

      const primaryMode = job.skillMode || 'chat';
      const jobModelOption = get().modelOptions.find((o) => o.id === job.model);
      const isMediaModelJob =
        primaryMode === 'image_gen' ||
        jobModelOption?.category === 'image' ||
        jobModelOption?.category === 'video';
      // UI-S2: keep intermediate agent step tokens inside ToolActivityLog.streamPreview across all
      // tool-plane turns (not only legacy web_dev), preventing main-bubble height thrashing.
      let finalOnly =
        primaryMode === 'web_dev' ||
        (job.uiSurface !== 'document-memo' &&
          !isMediaModelJob &&
          job.executionPolicy.workspace_behavior !== 'ask');
      /** Cap raw model stream so previews cannot bloat the chat state. */
      const STREAM_PREVIEW_MAX = 12_000;
      let streamPreview = '';
      const codeAssetIds = new Map<string, string>();
      // The API may emit a workspace_mutate event and repeat the same paths in done.
      // Collect them for this run, then read the final on-disk version once on completion.
      const mutatedWorkspacePaths = new Set<string>();
      if (finalOnly && !content.trim()) {
        patchAssistant({ text: '작업 중…', streamPreview: undefined });
      }

      const clearPreview = () => {
        streamPreview = '';
      };

      const finishAssistantText = (text: string) => {
        clearPreview();
        patchAssistant({ text, streamPreview: undefined });
      };

      const runStream = (chatMode: string) =>
        streamChat(
          {
            message: job.displayText,
            omit_pinned_instructions: omitPinnedInstructions,
            mode: chatMode === 'chat' ? undefined : chatMode,
            model: job.model,
            execution_policy: job.executionPolicy,
            attachments: job.attachmentIds,
            editor_context,
            sessionId: sid,
            runId: job.runId,
            ...(job.mediaOptions ? { media_options: job.mediaOptions.values, media_options_interpret: job.mediaOptions.interpret } : {}),
            ...(job.mediaFollowUp ? { media_follow_up_mode: job.mediaFollowUp.mode, ...(job.mediaFollowUp.targetUrl ? { media_target_url: job.mediaFollowUp.targetUrl } : {}) } : {}),
          },
          {
            signal: job.abort.signal,
            isCurrent: () => liveJobs.get(sid) === job,
            onToolActivity: (row) => {
              finalOnly = true;
              const turn = job.chat.find((t) => t.id === job.assistantId);
              const rows = [...(turn?.toolActivity ?? [])];
              const index = rows.findIndex((item) => item.id === row.id);
              if (index < 0) rows.push(row);
              else if (rows[index].updatedAt <= row.updatedAt) rows[index] = row;
              patchAssistant({
                toolActivity: rows,
                workTimeline: pushToolMarker(turn?.workTimeline ?? [], row.id),
              });
            },
            onStatus: (t) => {
              const displayStatus = formatProgressStep(t);
              if (!displayStatus) return;
              const activeTurn = job.chat.find((turn) => turn.id === job.assistantId);
              const nextChat = job.chat.map((turn) =>
                turn.id === job.assistantId
                  ? { ...turn, progressSteps: appendProgressStep(activeTurn?.progressSteps, displayStatus) }
                  : turn,
              );
              patchLiveChat(sid, nextChat, displayStatus);
            },
            onRunState: (state) => {
              if (state.startedAt !== undefined) job.runStartedAt = state.startedAt;
              if (state.deadlineAt !== undefined) {
                job.runDeadlineAt = state.deadlineAt;
                patchAssistant({ runDeadlineAt: state.deadlineAt });
              }
            },
            onContextBudget: (snap) => {
              if (get().activeSessionId !== sid) return;
              const used = Math.max(0, Math.floor(Number(snap.usedChars) || 0));
              const budget = Math.max(0, Math.floor(Number(snap.budgetChars) || 0));
              set({
                contextBudget: {
                  usedChars: used,
                  budgetChars: budget,
                  contextLength: Math.max(0, Math.floor(Number(snap.contextLength) || 0)),
                  effectiveContextLength: Math.max(
                    0,
                    Math.floor(Number(snap.effectiveContextLength) || 0),
                  ),
                  lastProcessedTokens: get().contextBudget?.lastProcessedTokens ?? null,
                  compressed: Boolean(snap.compressed),
                  fallback128k: Boolean(snap.fallback128k),
                },
              });
            },
            onThought: (t) => {
              const delta = String(t || '');
              if (!delta) return;
              const activeTurn = job.chat.find((turn) => turn.id === job.assistantId);
              const previous = activeTurn?.thought ?? '';
              patchAssistant({
                thought: `${previous}${delta}`,
                workTimeline: pushResponseDelta(activeTurn?.workTimeline ?? [], delta),
              });
            },
            onExecutionPolicy: (policy) => {
              job.executionPolicy = policy.requested;
              job.effectiveExecutionPolicy = policy.effective;
              // Plain-chat stream emits effective policy without `approval`; tool-plane always carries `approval`.
              if (policy.effective && !('approval' in policy.effective) && primaryMode !== 'web_dev') {
                finalOnly = false;
                if (!content.trim() && streamPreview.trim()) {
                  content = streamPreview;
                  clearPreview();
                  patchAssistant({ text: content, streamPreview: undefined });
                }
              }
              if (get().activeSessionId === sid) {
                set({
                  activeExecutionPolicy: policy.requested,
                  effectiveExecutionPolicy: policy.effective,
                });
              }
            },
            onToken: (t, reset) => {
              // Code/tool-plane: main bubble stays “작업 중…” until content_replace.
              // Intermediate model tokens go to streamPreview only (P1.1 UI split).
              // `reset` (N7): a later agent step's text replaces the previous step's.
              if (finalOnly) {
                streamPreview = ((reset ? '' : streamPreview) + t).slice(-STREAM_PREVIEW_MAX);
                patchAssistant({
                  text: content.trim() ? content : '작업 중…',
                  streamPreview,
                });
                return;
              }
              content = reset ? t : content + t;
              patchAssistant({ text: content });
            },
            onContentReplace: (t) => {
              content = t;
              clearPreview();
              // Final (or mid-run replace) answer owns the main bubble — not stream preview.
              patchAssistant({ text: content, streamPreview: undefined });
            },
            onCode: (label, code) => {
              // Tool-plane code events are model response fragments, not completed work objects.
              // Only successful workspace mutation events belong in the work-object list.
              if (finalOnly) return;
              const title = codeAssetTitle(label, editorPath);
              // A code stream may emit the same artifact repeatedly while it is being assembled.
              // Keep a stable key so chunks update the existing tab instead of opening duplicates.
              const assetKey = codeAssetKey(label, title, editorPath);
              const existingId = codeAssetIds.get(assetKey);
              if (existingId) {
                const assets = get().assets.map((item) =>
                  item.id === existingId ? { ...item, title, content: code } : item,
                );
                const openTabs = get().openTabs.map((tab) =>
                  tab.id === `asset:${existingId}` ? { ...tab, title, content: code } : tab,
                );
                set({
                  assets,
                  openTabs,
                  editorContent:
                    get().activeTabId === `asset:${existingId}` ? code : get().editorContent,
                });
                patchAssistant({ assetId: existingId });
                return;
              }
              const asset: WorkspaceAsset = {
                id: uid('code'),
                kind: 'code',
                title,
                prompt: job.displayText,
                createdAt: new Date().toISOString(),
                content: code,
                language: 'typescript',
              };
              codeAssetIds.set(assetKey, asset.id);
              set({
                assets: [asset, ...get().assets],
              });
              patchAssistant({ assetId: asset.id });
            },
            onWorkspaceMutate: (paths) => {
              for (const path of paths) {
                const rel = String(path ?? '').replace(/\\/g, '/').trim();
                if (rel) mutatedWorkspacePaths.add(rel);
              }
            },
            onToolComplete: (event) => {
              if (event.tool === 'run_terminal') job.terminalUsed = true;
            },
            onVideoJob: (videoJob) => {
              patchAssistant({ videoJob });
            },
            onImage: (url) => {
              if (isVideoMediaUrl(url)) {
                // Generated video: inline player + unified media catalog.
                const prevUrls =
                  job.chat.find((t) => t.id === job.assistantId)?.imageUrls ?? [];
                patchAssistant({ imageUrls: prevUrls.includes(url) ? prevUrls : [...prevUrls, url] });
                return;
              }
              const assetId = `img:${url}`;
              const asset: WorkspaceAsset = {
                id: assetId,
                kind: 'image',
                title: guessImageFilename(job.displayText?.slice(0, 32), url),
                prompt: job.displayText,
                createdAt: new Date().toISOString(),
                imageUrl: url,
                origin: inferMediaOrigin({ url, role: 'assistant', prompt: job.displayText }),
                mediaKind: 'image',
                turnId: job.assistantId,
              };
              const prev =
                job.chat.find((t) => t.id === job.assistantId)?.imageUrls ?? [];
              patchAssistant({
                assetId: asset.id,
                imageUrls: prev.includes(url) ? prev : [...prev, url],
              });
              const filteredAssets = get().assets.filter((a) => a.id !== assetId && a.imageUrl !== url);
              set({
                assets: [asset, ...filteredAssets],
                canvasNodes: [
                  ...get().canvasNodes,
                  assetToCanvasNode(asset, { x: 180, y: 160 }),
                ],
              });
            },
            onError: (message) => {
              if (finalOnly) {
                content = message;
                finishAssistantText(content);
                return;
              }
              content += `\n[오류] ${message}`;
              patchAssistant({ text: content });
            },
            onDone: (info) => {
              if (
                get().activeSessionId === sid &&
                typeof info.lastProcessedTokens === 'number'
              ) {
                const current = get().contextBudget;
                if (current) {
                  set({
                    contextBudget: {
                      ...current,
                      lastProcessedTokens: Math.max(0, Math.floor(info.lastProcessedTokens)),
                    },
                  });
                }
              }
        if (info.model && !info.stopped) {
          patchAssistant({ model: info.model, selectedModel: job.model });
        }
              if (info.applicationNotice) {
                patchAssistant({ applicationNotice: info.applicationNotice });
              }
              if (info.usage) {
                patchAssistant({ usage: info.usage });
              }
              const resolvedMode: AiWorkMode = info.mode === 'web_dev'
                ? 'code'
                : info.mode === 'image_gen'
                  ? 'image'
                  : 'text';
              if (info.planBuildOffer) job.planReplySaved = true;
              patchAssistant({
                mode: resolvedMode,
                ...(typeof info.planConstraintsLocked === 'boolean'
                  ? { planConstraintsLocked: info.planConstraintsLocked }
                  : {}),
              });
              for (const path of info.mutatedPaths ?? []) {
                const rel = String(path ?? '').replace(/\\/g, '/').trim();
                if (rel) mutatedWorkspacePaths.add(rel);
              }
              if (info.stopped && info.stopNotice) {
                // Deadline / app-exit stop: the saved reply carries the reason; show the same.
                const body = content.trim() && content !== '작업 중…' ? content : '';
                content = body ? `${body}\n\n${info.stopNotice}` : info.stopNotice;
                finishAssistantText(content);
              } else if (info.stopped && (!content.trim() || content === '작업 중…')) {
                content = '(중지됨)';
                finishAssistantText(content);
              } else if (finalOnly) {
                // Drop live preview once the run ends so only the final bubble remains.
                clearPreview();
                patchAssistant({
                  text: content.trim() ? content : '작업 중…',
                  streamPreview: undefined,
                });
              }
              if (info.stopped && info.stopReason === 'deadline') {
                showUserNotification({
                  kind: 'complete',
                  title: '작업 시간 제한으로 중지했습니다',
                  message: '같은 대화에서 「이어서 진행」이라고 보내면 이어갈 수 있습니다.',
                  persistent: false,
                  system: 'when-hidden',
                  targetSessionId: sid,
                });
              }
              if (!info.stopped) {
                const isContinuation = info.applicationNotice?.kind === 'continuation';
                const atChainCap = info.applicationNotice?.reason === 'resume_cap';
                showUserNotification({
                  kind: 'complete',
                  title: isContinuation
                    ? (atChainCap ? '순차 진행 한도에 도달했습니다' : '실행이 중간 종료되었습니다')
                    : finalOnly ? '작업이 완료되었습니다' : '답변이 완료되었습니다',
                  message: isContinuation
                    ? (atChainCap
                      ? '이 대화의 순차 진행 한도까지 자동으로 이어갔습니다.'
                      : '현재 결과는 보존됐습니다. 같은 대화에서 이어서 진행할 수 있습니다.')
                    : finalOnly ? '요청한 작업 결과를 확인할 수 있습니다.' : '새 답변을 확인할 수 있습니다.',
                  persistent: false,
                  system: 'when-hidden',
                  targetSessionId: sid,
                });
                if (get().activeSessionId !== sid) {
                  set({ unseenCompletions: { ...get().unseenCompletions, [sid]: true } });
                }
              }
            },
          },
        );

      try {
        await runStream(primaryMode);
      } catch (err) {
        if (isAbortError(err) || job.abort.signal.aborted) {
          if (!content.trim() || content === '작업 중…') finishAssistantText('(중지됨)');
          else finishAssistantText(content);
          await finishJob(sid, job);
          return;
        }
        // ADR-008: never demote tool-plane (code) → tool-less chat — that invents "no tools".
        throw err;
      }

      if (job.abort.signal.aborted) {
        if (!content.trim() || content === '작업 중…') finishAssistantText('(중지됨)');
        else finishAssistantText(content);
        await finishJob(sid, job);
        return;
      }

      if (get().activeSessionId === sid && mutatedWorkspacePaths.size) {
        await get().refreshExplorer();
        const mutatedList = [...mutatedWorkspacePaths].map((p) => normalizeRelPath(p));
        await get().syncDocumentTabsFromMutations(mutatedList);
        const now = new Date().toISOString();
        let nextAssets = [...get().assets];
        for (const sourcePath of mutatedWorkspacePaths) {
          const canonicalPath = sourcePath.replace(/\\/g, '/').replace(/^\.\//, '');
          const existingIndex = nextAssets.findIndex(
            (asset) => asset.sourcePath?.toLocaleLowerCase() === canonicalPath.toLocaleLowerCase(),
          );
          const isImageFile = /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(canonicalPath);
          const rawImageUrl = isImageFile ? buildWorkspaceRawUrl(canonicalPath, sid) : undefined;
          const fileOrigin = isImageFile
            ? inferMediaOrigin({ sourcePath: canonicalPath, prompt: job.displayText })
            : undefined;
          if (existingIndex >= 0) {
            const existing = nextAssets[existingIndex];
            nextAssets.splice(existingIndex, 1);
            nextAssets.unshift({
              ...existing,
              title: canonicalPath.split('/').pop() || canonicalPath,
              sourcePath: canonicalPath,
              ...(rawImageUrl ? { imageUrl: rawImageUrl, origin: fileOrigin, mediaKind: 'image' as const } : {}),
              updatedAt: now,
              modificationCount: (existing.modificationCount ?? 1) + 1,
            });
          } else {
            nextAssets.unshift({
              id: `file:${canonicalPath}`,
              kind: isImageFile ? 'image' : 'document',
              title: canonicalPath.split('/').pop() || canonicalPath,
              prompt: job.displayText,
              createdAt: now,
              updatedAt: now,
              modificationCount: 1,
              sourcePath: canonicalPath,
              ...(rawImageUrl ? { imageUrl: rawImageUrl, origin: fileOrigin, mediaKind: 'image' as const } : {}),
              turnId: job.assistantId,
            });
          }
        }
        saveSessionAssets(sid, nextAssets);
        set({ assets: nextAssets });
      }

      if ((!content.trim() || content === '작업 중…') && streamPreview.trim()) {
        content = streamPreview;
      }
      if (!content.trim() || content === '작업 중…') {
        finishAssistantText('(빈 응답)');
      } else {
        finishAssistantText(content);
      }

      set({ apiOnline: true, apiError: null });
      if (get().modelOptions.length <= 1) {
        void get().refreshModelPicker().catch(() => undefined);
      }
      await finishJob(sid, job);
    } catch (err) {
      if (isAbortError(err) || job.abort.signal.aborted) {
        if (!job.chat.find((t) => t.id === job.assistantId)?.text?.trim()) {
          patchAssistant({ text: '(중지됨)', streamPreview: undefined });
        } else {
          patchAssistant({ streamPreview: undefined });
        }
        await finishJob(sid, job);
        return;
      }
      const rawMessage = err instanceof Error ? err.message : String(err);
      const message = humanizeStreamError(rawMessage);
      if (err instanceof ChatStreamDisconnectedError && !job.abort.signal.aborted
        && await adoptDetachedRun(sid, job)) {
        return;
      }
      if (err instanceof ChatStreamDisconnectedError) {
        job.transportLost = true;
        job.statusText = message;
        const partial = job.chat.find(turn => turn.id === job.assistantId)?.text;
        patchAssistant({
          text: partial?.trim() && partial !== '작업 중…' ? partial : `[오류] ${message}`,
          streamPreview: undefined,
        });
      } else {
        patchAssistant({ text: `[오류] ${message}`, streamPreview: undefined });
      }
      // A network error is not proof of server termination either.
      job.abort.abort();
      if (get().activeSessionId === sid) {
        set({ apiOnline: false, apiError: message });
      }
      await finishJob(sid, job);
    }
  };

  return {
    mode: 'objects',
    browserInputUrl: '',
    browserLoadedUrl: '',
    browserHistory: [],
    browserHistoryIndex: -1,
    browserReloadKey: 0,
    files: [],
    filesRoot: null,
    filesMessage: '작업 폴더를 연결하면 여기에 실제 파일이 표시됩니다.',
    assets: [],
    chat: [],
    openTabs: [{ id: 'buffer-initial', title: '새 버퍼', language: 'plaintext', content: '' }],
    activeTabId: 'buffer-initial',
    activeFileId: null,
    editorContent: '',
    editorSaveStatus: null,
    editorSaving: false,
    ...emptyDocumentState(),
    composerPrefill: null,
    composerSessionPromotionId: null,
    composerFocusNonce: 0,
    panelFocusNonce: 0,
    historyFocusNonce: 0,
    chatScrollTurnId: null,
    chatScrollNonce: 0,
    canvasNodes: [],
    canvasEdges: [],
    busy: false,
    statusText: '',
    contextBudget: null,
    selectedModel: 'auto',
    activeExecutionPolicy: { reasoning: 'auto', autopilot: 'auto', approval: 'ask', workspace_behavior: 'agent' },
    effectiveExecutionPolicy: null,
    modelOptions: [{ id: 'auto', label: '기본 (자동)' }],
    premiumModelIds: [],
    ultraPremiumModelIds: [],
    apiOnline: null,
    apiError: null,
    previewPaneOpen: (() => { try { return localStorage.getItem('my-agent.work-panel-open.v1') !== '0'; } catch { return true; } })(),
    terminalOpen: readTerminalOpenPref(),
    terminalBusy: false,
    terminalLog: '',
    terminalJobId: null,
    terminalAttention: false,
    imagePreview: null,
    activeSessionId: null,
    activeProjectId: null,
    activeWorkspaceProjectId: null,
    skillMode: null,
    skillLabel: null,
    licenseMode: null,
    pendingAttachments: [],
    pendingContextPaths: [],
    pendingMutateReview: null,
    streamAbort: null,
    sessionPhases: {},
    unseenCompletions: {},
  conversationSizes: {},
    sessionLoadingId: null,
    chatHistory: { sessionId: null, hasMore: false, loading: false },
    filesLoading: false,
    mediaFollowUp: null,
    setMediaFollowUp: (mediaFollowUp) => set({ mediaFollowUp }),
    messageQueue: loadMessageQueue(),
    queueReviewSessions: {},
    updateQueuedMessage: (id, text) => {
      const queue = get().messageQueue.map((item) => (
        item.id === id ? { ...item, text } : item
      ));
      saveMessageQueue(queue);
      set({ messageQueue: queue });
    },
    removeQueuedAttachment: (id, attachmentId) => {
      const queue = get().messageQueue.map((item) => {
        if (item.id !== id) return item;
        const index = item.attachmentIds.indexOf(attachmentId);
        if (index < 0) return item;
        const drop = <T,>(values: T[] | undefined) => values?.filter((_, i) => i !== index);
        return {
          ...item,
          attachmentIds: drop(item.attachmentIds) ?? [],
          attachmentNames: drop(item.attachmentNames) ?? [],
          ...(item.attachmentMimes ? { attachmentMimes: drop(item.attachmentMimes) } : {}),
        };
      });
      saveMessageQueue(queue);
      set({ messageQueue: queue });
    },
    removeQueuedMessage: (id) => {
      const removed = get().messageQueue.find((item) => item.id === id);
      const queue = get().messageQueue.filter((item) => item.id !== id);
      const reviewSessions = { ...get().queueReviewSessions };
      if (removed && !queue.some((item) => item.sessionId === removed.sessionId)) {
        delete reviewSessions[removed.sessionId];
      }
      saveMessageQueue(queue);
      set({ messageQueue: queue, queueReviewSessions: reviewSessions });
    },
    patchChatTurn: (sessionId, turnId, partial) => {
      const apply = (chat: ChatTurn[]) => chat.map((t) => (t.id === turnId ? { ...t, ...partial } : t));
      const live = liveJobs.get(sessionId);
      if (live) live.chat = apply(live.chat);
      const cached = sessionViewCache.get(sessionId);
      if (cached) sessionViewCache.set(sessionId, { ...cached, chat: apply(cached.chat) });
      if (get().activeSessionId === sessionId) set({ chat: apply(get().chat) });
    },
    continueQueuedMessages: (sessionId) => {
      queueMicrotask(() => dispatchNextQueuedMessage(sessionId, true));
    },

    setMode: (mode) => set({ mode: normalizeWorkspaceMode(mode) }),
    setBrowserInputUrl: (browserInputUrl) => set({ browserInputUrl }),
    navigateBrowser: (rawUrl) =>
      set((state) => {
        const url = normalizeBrowserUrl(rawUrl);
        if (!url) return state;
        if (url === state.browserLoadedUrl && state.browserHistoryIndex >= 0) {
          return { browserInputUrl: url, browserLoadedUrl: url };
        }
        const trimmed = [
          ...state.browserHistory.slice(0, state.browserHistoryIndex + 1),
          url,
        ].slice(-BROWSER_HISTORY_MAX);
        return {
          browserInputUrl: url,
          browserLoadedUrl: url,
          browserHistory: trimmed,
          browserHistoryIndex: trimmed.length - 1,
        };
      }),
    resetBrowserPage: () => set({ browserLoadedUrl: '', browserInputUrl: '' }),
    reloadBrowser: () => set((state) => ({ browserReloadKey: state.browserReloadKey + 1 })),
    goBrowserBack: () =>
      set((state) => {
        const browserHistoryIndex = state.browserHistoryIndex - 1;
        if (browserHistoryIndex < 0) return state;
        const browserLoadedUrl = state.browserHistory[browserHistoryIndex];
        if (!browserLoadedUrl) return state;
        return { browserHistoryIndex, browserLoadedUrl, browserInputUrl: browserLoadedUrl };
      }),
    goBrowserForward: () =>
      set((state) => {
        const browserHistoryIndex = state.browserHistoryIndex + 1;
        if (browserHistoryIndex >= state.browserHistory.length) return state;
        const browserLoadedUrl = state.browserHistory[browserHistoryIndex];
        if (!browserLoadedUrl) return state;
        return { browserHistoryIndex, browserLoadedUrl, browserInputUrl: browserLoadedUrl };
      }),
    setSelectedModel: async (selectedModel) => {
      const previous = get().selectedModel;
      const sessionId = get().activeSessionId;
      set({ selectedModel });
      const reasoningCapability = reasoningCapabilityFor(get().modelOptions, selectedModel);
      const normalizedReasoning = normalizeReasoningLevelForModel(
        get().activeExecutionPolicy.reasoning,
        selectedModel,
        reasoningCapability,
      );
      if (!sessionId) {
        if (normalizedReasoning !== get().activeExecutionPolicy.reasoning) {
          set({
            activeExecutionPolicy: {
              ...get().activeExecutionPolicy,
              reasoning: normalizedReasoning,
            },
            effectiveExecutionPolicy: null,
          });
        }
        return;
      }
      try {
        await setSessionPreferredModel(sessionId, selectedModel);
        const cached = sessionViewCache.get(sessionId);
        if (cached) sessionViewCache.set(sessionId, { ...cached, selectedModel });
        if (normalizedReasoning !== get().activeExecutionPolicy.reasoning) {
          await get().setExecutionPolicy({ reasoning: normalizedReasoning });
        }
      } catch (err) {
        if (get().activeSessionId === sessionId && get().selectedModel === selectedModel) {
          set({ selectedModel: previous });
        }
        throw err;
      }
    },
    setExecutionPolicy: async (patch) => {
      const policy = { ...get().activeExecutionPolicy, ...patch };
      set({ activeExecutionPolicy: policy, effectiveExecutionPolicy: null });
      let sid = get().activeSessionId;
      if (!sid) {
        executionPolicySessionPromise ??= createSession(get().activeProjectId);
        try {
          sid = await executionPolicySessionPromise;
        } finally {
          executionPolicySessionPromise = null;
        }
        if (!get().activeSessionId) set({ activeSessionId: sid });
      }
      const latest = get().activeExecutionPolicy;
      const revision = (executionPolicySaveRevisions.get(sid) ?? 0) + 1;
      executionPolicySaveRevisions.set(sid, revision);
      const previous = executionPolicySaveQueues.get(sid) ?? Promise.resolve();
      const save = previous
        .catch(() => undefined)
        .then(() => setSessionExecutionPolicy(sid, latest));
      executionPolicySaveQueues.set(sid, save);
      const rec = await save;
      if (get().activeSessionId === sid && executionPolicySaveRevisions.get(sid) === revision) {
        set({ activeExecutionPolicy: rec.execution_policy ?? latest });
      }
    },
    setSessionWorkspaceProject: async (workspaceProjectId) => {
      if (get().busy) throw new Error('진행 중인 작업이 끝난 뒤 작업 폴더를 변경하세요.');
      if (get().openTabs.some((tab) => tab.id.startsWith('file:') && tab.dirty)) {
        throw new Error('수정 중인 파일을 저장한 뒤 작업 폴더를 변경하세요.');
      }
      const sessionId = await ensureAttachmentSession();
      const revision = (workspaceRevisions.get(sessionId) ?? 0) + 1;
      workspaceRevisions.set(sessionId, revision);
      const save = (workspaceSaves.get(sessionId) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => saveSessionWorkspaceProject(sessionId, workspaceProjectId));
      workspaceSaves.set(sessionId, save);
      const rec = await save;
      if (workspaceRevisions.get(sessionId) !== revision) return;
      const projectId = rec.project_id ?? null;
      const derivedWorkspaceProjectId = rec.workspace_project_id ?? null;
      const cached = sessionViewCache.get(sessionId);
      if (cached) sessionViewCache.set(sessionId, { ...cached, activeProjectId: projectId, activeWorkspaceProjectId: derivedWorkspaceProjectId });
      if (get().activeSessionId !== sessionId) return;
      const remainingTabs = get().openTabs.filter((tab) => !tab.id.startsWith('file:'));
      set({
        activeProjectId: projectId,
        activeWorkspaceProjectId: derivedWorkspaceProjectId,
        files: [],
        filesRoot: null,
        filesMessage: derivedWorkspaceProjectId ? '작업 폴더를 불러오는 중…' : '폴더를 연결하세요',
        openTabs: remainingTabs,
        activeTabId: remainingTabs[0]?.id ?? null,
        activeFileId: null,
        editorContent: remainingTabs[0]?.content ?? '',
      });
      cacheActiveSessionView();
      await get().refreshExplorer();
    },
    setSessionProject: async (projectId) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) throw new Error('이동할 대화 세션이 없습니다.');
      const rec = await saveSessionProject(sessionId, projectId);
      const membershipProjectId = rec.project_id ?? null;
      const workspaceRootProjectId = rec.workspace_binding_explicit
        ? rec.workspace_project_id ?? null : await resolveWorkspaceRootProjectId(membershipProjectId);
      if (get().activeSessionId !== sessionId) return;
      set({
        activeProjectId: membershipProjectId,
        activeWorkspaceProjectId: workspaceRootProjectId,
      });
      cacheActiveSessionView();
    },
    setModelOptions: (modelOptions) => set({ modelOptions }),
    refreshModelPicker: async (refreshRemote = false) => {
      const picker = await fetchModelPicker(refreshRemote);
      const models = picker.models.length ? picker.models : FALLBACK_MODEL_OPTIONS;
      set({ modelOptions: models, premiumModelIds: picker.premium_model_ids, ultraPremiumModelIds: picker.ultra_premium_model_ids });
      // First boot without a price table: core fetches prices in the background.
      // Re-poll a few times (cache-only, no remote refresh) so `$` badges appear on their own.
      if (picker.pricing_warming && pricingRepollCount < 6) {
        pricingRepollCount += 1;
        if (pricingRepollTimer) clearTimeout(pricingRepollTimer);
        pricingRepollTimer = setTimeout(() => {
          pricingRepollTimer = null;
          void get().refreshModelPicker(false).catch(() => undefined);
        }, 5_000);
      } else if (!picker.pricing_warming) {
        pricingRepollCount = 0;
      }
      return models.length;
    },
    setApiStatus: (apiOnline, apiError = null) => set({ apiOnline, apiError }),
    setLicenseMode: (licenseMode) => set({ licenseMode }),
    setPreviewPaneOpen: (previewPaneOpen) => {
      try { localStorage.setItem('my-agent.work-panel-open.v1', previewPaneOpen ? '1' : '0'); } catch { /* optional preference */ }
      set({ previewPaneOpen });
    },
    setTerminalOpen: (terminalOpen) => {
      try {
        localStorage.setItem(TERMINAL_OPEN_KEY, terminalOpen ? '1' : '0');
      } catch {
        /* ignore */
      }
      set({ terminalOpen, terminalAttention: terminalOpen ? false : get().terminalAttention });
      if (terminalOpen && !get().filesRoot) {
        void get().refreshExplorer();
      }
    },
    clearTerminalAttention: () => set({ terminalAttention: false }),
    clearTerminalLog: () => set({ terminalLog: '' }),
    runTerminalCommand: async (command) => {
      const trimmed = command.trim();
      if (!trimmed || get().terminalBusy) return;
      // Do not gate on filesRoot — API uses server-side dev_workspace_root.
      // Explorer may not have refreshed yet even when a workspace is connected.
      if (!get().filesRoot) {
        try {
          await get().refreshExplorer();
        } catch {
          /* ignore; API will report NO_DEV_WORKSPACE if needed */
        }
      }
      const prev = get().terminalLog;
      const promptLine = `$ ${trimmed}`;
      const jobId = `ui_term_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      set({
        terminalBusy: true,
        terminalJobId: jobId,
        terminalOpen: true,
        terminalLog: prev ? `${prev}\n${promptLine}` : promptLine,
      });
      try {
        const result = await runWorkspaceTerminal(trimmed, {
          async: true,
          jobId,
          timeoutMs: 180_000,
        });
        const body = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
        const status = result.cancelled
          ? 'cancelled'
          : result.ok
            ? `exit ${result.exit_code ?? 0}`
            : `exit ${result.exit_code ?? '?'} (failed)`;
        const chunk = body ? `${body}\n[${status}]` : `[${status}]`;
        const next = `${get().terminalLog}\n${chunk}`;
        set({ terminalLog: next, terminalBusy: false, terminalJobId: null, terminalAttention: true });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        set({
          terminalLog: `${get().terminalLog}\nERROR: ${msg}`,
          terminalBusy: false,
          terminalJobId: null,
          terminalAttention: true,
        });
      }
    },

    cancelTerminalCommand: async () => {
      const jobId = get().terminalJobId;
      if (!jobId && !get().terminalBusy) return;
      try {
        if (jobId) {
          await cancelRunTerminalJob({ jobId });
        }
        set({
          terminalLog: `${get().terminalLog}\n… cancel requested`,
        });
      } catch {
        /* cancel best-effort; run_terminal will resolve on kill */
      }
    },

    openImagePreview: (imagePreview) => set({ imagePreview }),
    closeImagePreview: () => set({ imagePreview: null }),
    stepImagePreview: (delta) => {
      const current = get().imagePreview;
      if (!current?.items || current.items.length <= 1) return;
      const items = current.items;
      const currentIdx =
        typeof current.index === 'number' && current.index >= 0
          ? current.index
          : items.findIndex((it) => (it.id && it.id === current.id) || it.src === current.src);
      const baseIdx = currentIdx >= 0 ? currentIdx : 0;
      const nextIdx = (baseIdx + delta + items.length) % items.length;
      const next = items[nextIdx];
      if (!next) return;
      set({
        imagePreview: {
          ...next,
          items,
          index: nextIdx,
        },
      });
    },
    scrollToChatTurn: (turnId) => {
      const trimmed = turnId.trim();
      if (!trimmed) return;
      set({
        chatScrollTurnId: trimmed,
        chatScrollNonce: get().chatScrollNonce + 1,
      });
    },
    attachMediaUrlToComposer: async (url, title, sourcePath) => {
      const trimmedUrl = url.trim();
      try {
        if (trimmedUrl) {
          const res = await fetch(trimmedUrl);
          if (res.ok) {
            const blob = await res.blob();
            const mime = blob.type || 'image/png';
            const filename = guessImageFilename(title, trimmedUrl);
            const file = new File([blob], filename, { type: mime });
            await get().uploadFiles([file]);
            return true;
          }
        }
        if (sourcePath) {
          get().addContextPath(sourcePath);
          return true;
        }
        set({ statusText: '미디어 첨부 실패: 원본을 불러오지 못했습니다.' });
        return false;
      } catch (e) {
        if (sourcePath) {
          get().addContextPath(sourcePath);
          return true;
        }
        set({ statusText: `미디어 첨부 실패: ${e instanceof Error ? e.message : String(e)}` });
        return false;
      }
    },
    setSkillMode: (skillMode, skillLabel = null) =>
      set({ skillMode, skillLabel: skillMode ? skillLabel : null }),

    addPendingAttachments: (items) => {
      if (!items.length) return;
      writeAttachmentDraft(get().activeSessionId, [...get().pendingAttachments, ...items]);
    },

    removePendingAttachment: async (id) => {
      const sid = get().activeSessionId;
      const target = get().pendingAttachments.find((a) => a.id === id);
      if (!target) return;
      if (target.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(target.previewUrl);
      writeAttachmentDraft(sid, get().pendingAttachments.filter((a) => a.id !== id));
      await deleteAttachment(id, sid ?? undefined);
    },

    clearPendingAttachments: () => {
      for (const a of get().pendingAttachments) {
        if (a.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(a.previewUrl);
      }
      writeAttachmentDraft(get().activeSessionId, []);
    },

    addContextPath: (raw) => {
      const path = String(raw || '').replace(/\\/g, '/').trim().replace(/^\//, '');
      if (!path || /^buffer\.(tsx|ts|jsx|js)$/i.test(path)) return;
      const cur = get().pendingContextPaths;
      if (cur.includes(path)) return;
      set({ pendingContextPaths: [...cur, path].slice(0, 24) });
    },

    removeContextPath: (raw) => {
      const path = String(raw || '').replace(/\\/g, '/').trim();
      set({ pendingContextPaths: get().pendingContextPaths.filter((p) => p !== path) });
    },

    clearContextPaths: () => set({ pendingContextPaths: [] }),

    acceptMutateReview: () => {
      set({ pendingMutateReview: null, statusText: '변경 수락됨' });
      window.setTimeout(() => {
        if (get().statusText === '변경 수락됨') set({ statusText: '' });
      }, 2000);
    },

    rejectMutateReview: async (onlyPaths) => {
      const review = get().pendingMutateReview;
      if (!review) return;
      const partial =
        Array.isArray(onlyPaths) && onlyPaths.length > 0
          ? onlyPaths
              .map((p) => String(p || '').replace(/\\/g, '/').trim())
              .filter((p) => review.paths.includes(p))
          : null;
      // Always pass the mutate path list so new files (not in snapshot) can be deleted.
      const targets = partial ?? review.paths;
      if (targets.length === 0) {
        set({ statusText: '선택된 경로 없음' });
        return;
      }
      set({
        statusText: partial
          ? `선택 ${targets.length}개 되돌리는 중…`
          : '변경 되돌리는 중…',
      });
      try {
        const result = await rollbackWorkspaceCheckpoint({
          checkpointId: review.checkpointId,
          sessionId: review.sessionId,
          confirm: true,
          paths: targets,
        });
        if (!result.ok) {
          set({
            statusText: result.message || result.error || '롤백 실패',
          });
          return;
        }
        const remaining = review.paths.filter((p) => !targets.includes(p));
        set({
          pendingMutateReview: remaining.length
            ? { ...review, paths: remaining }
            : null,
        });
        await get().openMutatedWorkspaceFiles(
          targets.filter((p) => !(result.deleted_paths || []).includes(p)),
        );
        await get().refreshExplorer();
        const delN = result.deleted ?? 0;
        set({
          statusText: [
            partial ? '부분 거부' : '변경 거부',
            `복원 ${result.restored ?? 0}`,
            delN ? `삭제 ${delN}` : null,
            remaining.length ? `남은 ${remaining.length}` : null,
          ]
            .filter(Boolean)
            .join(' · '),
        });
        window.setTimeout(() => {
          if (/거부|롤백|복원|삭제/.test(get().statusText)) set({ statusText: '' });
        }, 3500);
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        set({ statusText: `롤백 오류: ${msg}` });
      }
    },

    uploadFiles: async (files) => {
      if (!files.length) return;
      if (get().licenseMode && get().licenseMode !== 'full') {
        throw new Error('라이선스 필요');
      }
      const sid = await ensureAttachmentSession();
      const uploaded = await uploadAttachments(files, sid);
      const items: PendingAttachment[] = uploaded.map((u, i) => {
        const file = files[i];
        const mime = u.mime || file?.type || '';
        const name = u.name || file?.name || '';
        const isImage =
          mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i.test(name);
        return {
          id: u.id,
          name: u.name,
          mime: u.mime || mime || undefined,
          previewUrl: isImage ? `/attachments/${encodeURIComponent(u.id)}?session=${encodeURIComponent(sid)}` : undefined,
        };
      });
      writeAttachmentDraft(sid, [...readAttachmentDraft(sid), ...items]);
    },

    acceptExternalFileDrop: async (requestId) => {
      const sid = await ensureAttachmentSession();
      const webview = (window as unknown as {
        chrome?: { webview?: { postMessage: (message: unknown) => void } };
      }).chrome?.webview;
      if (!webview) throw new Error('앱 파일 드롭 브리지를 찾지 못했습니다.');
      webview.postMessage({ type: 'composer.externalDrop.accept', requestId, sessionId: sid });
    },

    rejectExternalFileDrop: (requestId) => {
      const webview = (window as unknown as {
        chrome?: { webview?: { postMessage: (message: unknown) => void } };
      }).chrome?.webview;
      webview?.postMessage({ type: 'composer.externalDrop.reject', requestId });
    },

    adoptExternalFileDrop: (sid, uploaded) => {
      const items: PendingAttachment[] = uploaded.map((item) => {
        const mime = item.mime || '';
        const name = item.name || '';
        const isImage = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i.test(name);
        return {
          id: item.id,
          name,
          mime: mime || undefined,
          previewUrl: isImage ? `/attachments/${encodeURIComponent(item.id)}?session=${encodeURIComponent(sid)}` : undefined,
        };
      }).filter((item) => item.id);
      writeAttachmentDraft(sid, [...readAttachmentDraft(sid), ...items]);
    },

    uploadClipboardImages: async (files) => get().uploadFiles(files),

    attachAssetToComposer: async (assetId) => {
      const asset = get().assets.find((a) => a.id === assetId);
      if (!asset) return;
      const hasExt = (name: string) => /\.[a-z0-9]+$/i.test(name);
      const imageExtForMime = (mime: string): string => {
        const m = mime.toLowerCase();
        if (m === 'image/jpeg' || m === 'image/jpg') return 'jpg';
        if (m === 'image/webp') return 'webp';
        if (m === 'image/gif') return 'gif';
        if (m === 'image/bmp') return 'bmp';
        if (m === 'image/svg+xml') return 'svg';
        return 'png';
      };
      try {
        let file: File | null = null;
        if (asset.kind === 'image' && asset.imageUrl) {
          const res = await fetch(asset.imageUrl);
          if (!res.ok) throw new Error(`이미지 로드 실패 (${res.status})`);
          const blob = await res.blob();
          const mime = blob.type || 'image/png';
          const base = asset.title && hasExt(asset.title)
            ? asset.title
            : `${asset.title || 'image'}.${imageExtForMime(mime)}`;
          file = new File([blob], base, { type: mime });
        } else if (typeof asset.content === 'string' && asset.content.length) {
          const name = asset.title && hasExt(asset.title)
            ? asset.title
            : `${asset.title || 'asset'}.txt`;
          file = new File([asset.content], name, { type: 'text/plain' });
        } else if (asset.sourcePath) {
          // No inline payload: reference the workspace file as context instead.
          get().addContextPath(asset.sourcePath);
          return;
        }
        if (file) await get().uploadFiles([file]);
      } catch (e) {
        set({ statusText: `자산 첨부 실패: ${e instanceof Error ? e.message : String(e)}` });
      }
    },

    startNewChat: async (projectId = null) => {
      const revision = ++navigationRevision;
      cacheActiveSessionView();
      const membershipProjectId = projectId;
      const { rec, workspaceRootProjectId } = await createSessionRecord(membershipProjectId);
      if (revision !== navigationRevision) {
        const current = get().activeSessionId;
        if (current) setStoredSessionId(current);
        else clearStoredSessionId();
        return;
      }
      activateCreatedSession(rec, workspaceRootProjectId, membershipProjectId);
    },

    clearActiveChat: () => {
      ++navigationRevision;
      cacheActiveSessionView();
      clearStoredSessionId();
      set({
        activeSessionId: null,
        composerSessionPromotionId: null,
        pendingAttachments: attachmentDrafts.get(null) ?? [],
        activeProjectId: null,
        activeWorkspaceProjectId: null,
        chat: [],
        // The empty composer must not carry the previous conversation's model either.
        selectedModel: 'auto',
        // First-time / empty composer must not inherit Plan/Ask from the previous chat.
        activeExecutionPolicy: {
          reasoning: 'auto',
          autopilot: 'auto',
          approval: 'ask',
          workspace_behavior: 'agent',
        },
        effectiveExecutionPolicy: null,
        assets: [],
        canvasNodes: [],
        canvasEdges: [],
        ...emptyDocumentState(),
        skillMode: null,
        skillLabel: null,
      });
      syncViewBusy();
      set({ files: [], filesRoot: null, filesMessage: null });
      void get().refreshExplorer();
    },

    refreshConversationSize: async (sessionId) => {
      const storage = await fetchConversationStorage(sessionId).catch(() => null);
      if (storage) set({ conversationSizes: { ...get().conversationSizes, [sessionId]: storage } });
    },

    compactConversationLog: async (sessionId) => {
      const out = await compactConversation(sessionId);
      if (out.storage) set({ conversationSizes: { ...get().conversationSizes, [sessionId]: out.storage } });
      // Older pages cached in this view still hold the long outputs; refetch from the newest page.
      chatHistories.delete(sessionId);
      if (get().activeSessionId === sessionId) await get().loadChatSession(sessionId);
      return { beforeBytes: out.beforeBytes, afterBytes: out.afterBytes, changedRows: out.changedRows };
    },

    loadChatSession: async (sessionId) => {
      const loadRevision = ++navigationRevision;
      const bindingRevision = workspaceRevisions.get(sessionId) ?? 0;
      const sessionChanged = get().activeSessionId !== sessionId;
      if (get().unseenCompletions[sessionId]) {
        const seen = { ...get().unseenCompletions };
        delete seen[sessionId];
        set({ unseenCompletions: seen });
      }
      cacheActiveSessionView();

      const live = liveJobs.get(sessionId);
      const cached = sessionViewCache.get(sessionId);
      setStoredSessionId(sessionId);

      if (cached || live) {
        const snapshot = cached;
        set({
          activeSessionId: sessionId,
          sessionLoadingId: null,
          composerSessionPromotionId: null,
          pendingAttachments: attachmentDrafts.get(sessionId) ?? [],
          ...(sessionChanged ? { mediaFollowUp: null } : {}),
          activeProjectId: snapshot?.activeProjectId ?? null,
          activeWorkspaceProjectId: snapshot?.activeWorkspaceProjectId ?? null,
          // Restore this conversation's model immediately; leaving the previous one in place let a
          // send before the refresh use (and then cache) the wrong model.
          selectedModel: snapshot?.selectedModel ?? 'auto',
          chat: live?.chat ?? snapshot?.chat ?? [],
          activeExecutionPolicy: live?.executionPolicy ?? snapshot?.activeExecutionPolicy ?? { reasoning: 'auto', autopilot: 'auto', approval: 'ask', workspace_behavior: 'agent' },
          effectiveExecutionPolicy: live?.effectiveExecutionPolicy ?? snapshot?.effectiveExecutionPolicy ?? null,
          assets: snapshot?.assets ?? [],
          canvasNodes: snapshot?.canvasNodes ?? [],
          canvasEdges: snapshot?.canvasEdges ?? [],
          documentTabs: snapshot?.documentTabs ?? [newDraftDocumentTab([])],
          activeDocumentTabId: snapshot?.activeDocumentTabId ?? null,
          skillMode: snapshot?.skillMode ?? null,
          skillLabel: snapshot?.skillLabel ?? null,
        });
      } else {
        // Do not leave the previous conversation visible while the first fetch is pending.
        set({
          activeSessionId: sessionId,
          sessionLoadingId: sessionId,
          composerSessionPromotionId: null,
          pendingAttachments: attachmentDrafts.get(sessionId) ?? [],
          mediaFollowUp: null,
          activeProjectId: null,
          activeWorkspaceProjectId: null,
          // 'auto' until the refresh lands: the server applies the stored conversation model.
          selectedModel: 'auto',
          chat: [],
          activeExecutionPolicy: { reasoning: 'auto', autopilot: 'auto', approval: 'ask', workspace_behavior: 'agent' },
          effectiveExecutionPolicy: null,
          assets: [],
          canvasNodes: [],
          canvasEdges: [],
          documentTabs: [newDraftDocumentTab([])],
          activeDocumentTabId: null,
          skillMode: null,
          skillLabel: null,
        });
      }
      syncViewBusy();
      publishChatHistory(sessionId);
      queueMicrotask(() => dispatchNextQueuedMessage(sessionId));
      // Each conversation resolves its own workspace root on the server (session header).
      // Without this the explorer / Document picker kept the previously opened chat's tree.
      if (sessionChanged) set({ files: [], filesRoot: null, filesMessage: null });
      void get().refreshExplorer();

      // Refresh from the server without blocking the visible session switch. Only the newest
      // page is fetched: long transcripts are no longer downloaded and converted up front.
      void fetchSession(sessionId, { recent: CHAT_HISTORY_PAGE }).then(async (rec) => {
        const pageMessages = rec.messages ?? [];
        const membershipProjectId = rec.project_id ?? null;
        const workspaceRootProjectId = rec.workspace_binding_explicit
          ? rec.workspace_project_id ?? null
          // Same rule as the server: without an explicit binding only the sidebar location counts.
          : await resolveWorkspaceRootProjectId(membershipProjectId);
        if ((workspaceRevisions.get(sessionId) ?? 0) !== bindingRevision || navigationRevision !== loadRevision) return;
        const storage = parseConversationStorage(rec.storage);
        if (storage) set({ conversationSizes: { ...get().conversationSizes, [sessionId]: storage } });
        // Merge the fresh newest page into the history already loaded for this conversation:
        // older pages stay when the page still overlaps them, otherwise the history restarts here.
        const cursor = rec.messages_page;
        const prevHistory = chatHistories.get(sessionId);
        const firstKey = pageMessages[0] ? historyMessageKey(pageMessages[0]) : null;
        const overlapAt = cursor && prevHistory && firstKey
          ? prevHistory.messages.findIndex((m) => historyMessageKey(m) === firstKey)
          : -1;
        let history: ChatHistoryState;
        if (!cursor) {
          // Older core without ?recent= support answered with the full transcript.
          history = { messages: pageMessages, hasMore: false, nextBefore: null, loading: null, retryAfter: 0 };
          chatHistories.set(sessionId, history);
        } else if (prevHistory && overlapAt >= 0) {
          history = prevHistory;
          history.messages = [...prevHistory.messages.slice(0, overlapAt), ...pageMessages];
        } else {
          history = { messages: pageMessages, hasMore: cursor.has_more, nextBefore: cursor.next_before, loading: null, retryAfter: 0 };
          chatHistories.set(sessionId, history);
        }
        const freshHistory = history !== prevHistory;
        const messages = history.messages;
        const currentLive = liveJobs.get(sessionId);
        const previous = sessionViewCache.get(sessionId);
        // Document tabs and canvas are client-only: the server page never carries them. While this
        // conversation stays active the live store is newer than the switch-time cache, so keep it —
        // otherwise a document opened before this refresh landed was reset to the blank start screen.
        const stillActive = get().activeSessionId === sessionId;
        // A run this view does not stream (reloaded mid-turn / stop still finishing on the server).
        const detachedRun = !currentLive ? rec.active_run : undefined;
        const selectedModel = rec.preferred_model ?? 'auto';
        const rawPolicy = currentLive?.executionPolicy ?? rec.execution_policy ?? { reasoning: 'auto' as const, autopilot: 'auto' as const, approval: 'ask' as const, workspace_behavior: 'agent' as const };
        const refreshed: SessionViewSnapshot = {
          activeProjectId: membershipProjectId,
          selectedModel,
          activeWorkspaceProjectId: workspaceRootProjectId,
          chat: currentLive?.chat
            ?? (detachedRun
              ? chatWithRunDraft(messages, detachedRun, history.hasMore)
              : historyChat(messages, history.hasMore)),
          activeExecutionPolicy: {
            ...rawPolicy,
            reasoning: normalizeReasoningLevelForModel(
              rawPolicy.reasoning,
              selectedModel,
              reasoningCapabilityFor(get().modelOptions, selectedModel),
            ),
            workspace_behavior: rawPolicy.workspace_behavior ?? 'agent',
          },
          effectiveExecutionPolicy: currentLive?.effectiveExecutionPolicy ?? null,
          assets: currentLive && previous
            ? previous.assets
            : [...loadSessionAssets(sessionId), ...assetsFromMessages(messages)],
          canvasNodes: stillActive ? get().canvasNodes : previous?.canvasNodes ?? [],
          canvasEdges: stillActive ? get().canvasEdges : previous?.canvasEdges ?? [],
          documentTabs: stillActive ? get().documentTabs : previous?.documentTabs ?? [newDraftDocumentTab([])],
          activeDocumentTabId: stillActive ? get().activeDocumentTabId : previous?.activeDocumentTabId ?? null,
          // The skill toggle is client-only; keep the latest choice for this conversation.
          skillMode: get().activeSessionId === sessionId ? get().skillMode : previous?.skillMode ?? null,
          skillLabel: get().activeSessionId === sessionId ? get().skillLabel : previous?.skillLabel ?? null,
        };
        sessionViewCache.set(sessionId, refreshed);
        if (detachedRun) applyDetachedRun(sessionId, detachedRun);
        else if (!currentLive && detachedRuns.has(sessionId)) endDetachedRun(sessionId);
        if (get().activeSessionId !== sessionId) return;
        set({
          activeProjectId: refreshed.activeProjectId,
          activeWorkspaceProjectId: refreshed.activeWorkspaceProjectId,
          selectedModel: refreshed.selectedModel,
          chat: refreshed.chat,
          activeExecutionPolicy: refreshed.activeExecutionPolicy,
          effectiveExecutionPolicy: refreshed.effectiveExecutionPolicy,
          assets: refreshed.assets,
          canvasNodes: refreshed.canvasNodes,
          canvasEdges: refreshed.canvasEdges,
          documentTabs: refreshed.documentTabs,
          activeDocumentTabId: refreshed.activeDocumentTabId,
        });
        syncViewBusy();
        publishChatHistory(sessionId);
        // Prefetch one older page in the background so the first scroll up is instant.
        if (freshHistory && history.hasMore) void get().loadOlderChat(sessionId);
      }).catch(() => {
        // A cached/live view remains usable when a background refresh fails.
      }).finally(() => {
        if (get().sessionLoadingId === sessionId && navigationRevision === loadRevision) set({ sessionLoadingId: null });
      });
    },

    loadOlderChat: async (targetSessionId) => {
      const sid = targetSessionId ?? get().activeSessionId;
      if (!sid) return false;
      const history = chatHistories.get(sid);
      if (!history?.hasMore || history.nextBefore === null) return false;
      if (history.loading) return history.loading;
      if (Date.now() < history.retryAfter) return false;
      const before = history.nextBefore;
      const job = (async () => {
        try {
          const page = await fetchSessionMessagesPage(sid, before, CHAT_HISTORY_PAGE);
          // The history was restarted (newest page no longer overlapped) while this was in flight.
          if (chatHistories.get(sid) !== history || history.nextBefore !== before) return false;
          history.messages = [...page.messages, ...history.messages];
          history.hasMore = page.has_more;
          history.nextBefore = page.next_before;
          const derived = historyChat(history.messages, history.hasMore);
          const active = get().activeSessionId === sid;
          const live = liveJobs.get(sid);
          // Own streams keep their newest turns: only turns older than what is shown are added.
          const base = live?.chat ?? (active ? get().chat : sessionViewCache.get(sid)?.chat) ?? [];
          const merged = prependOlderTurns(base, derived);
          if (merged !== base) {
            if (live) live.chat = merged;
            showSessionChat(sid, merged);
          }
          // Restored media from the newly loaded page (newest-first list: older ones go last).
          const cached = sessionViewCache.get(sid);
          const assets = active ? get().assets : cached?.assets;
          if (assets) {
            const known = new Set(assets.map((asset) => asset.id));
            const added = assetsFromMessages(history.messages).filter((asset) => !known.has(asset.id));
            if (added.length) {
              const nextAssets = [...assets, ...added];
              if (cached) sessionViewCache.set(sid, { ...cached, assets: nextAssets });
              if (active) set({ assets: nextAssets });
            }
          }
          return merged !== base;
        } catch {
          history.retryAfter = Date.now() + CHAT_HISTORY_RETRY_MS;
          return false;
        } finally {
          history.loading = null;
          publishChatHistory(sid);
        }
      })();
      history.loading = job;
      publishChatHistory(sid);
      return job;
    },

    openFile: async (id) => {
      if (isAllowedDocumentPath(id)) {
        await get().openDocumentPath(id);
        return;
      }
      const existing = get().openTabs.find((tab) => tab.id === `file:${id}`);
      if (existing) {
        get().setActiveTab(existing.id);
        set({ mode: 'objects', filesMessage: null });
        return;
      }
      try {
        const { content } = await readWorkspaceFsFile(id);
        get().openEditorTab({
          id: `file:${id}`,
          title: id.split(/[\\/]/).pop() || id,
          language: inferEditorLanguage(id),
          content,
        });
        set({ filesMessage: null });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({ filesMessage: message, activeFileId: id, mode: 'objects' });
      }
    },

    openMutatedWorkspaceFiles: async (paths) => {
      const seen = new Set<string>();
      const cleaned = paths
        .map((p) => String(p || '').replace(/\\/g, '/').trim())
        .filter((p) => {
          if (!p || seen.has(p)) return false;
          // Skip build/vendor noise — keep source mutate tabs useful.
          if (/(?:^|\/)(?:node_modules|\.git|dist|build)(?:\/|$)/i.test(p)) return false;
          seen.add(p);
          return true;
        });
      if (!cleaned.length) return;

      let lastOpened: string | null = null;
      for (const rel of cleaned) {
        const tabId = `file:${rel}`;
        const existing = get().openTabs.find((tab) => tab.id === tabId);
        if (existing) {
          if (existing.dirty) {
            const ok = await confirmDialog({
              title: '디스크 버전으로 갱신',
              message: `"${rel}"에 저장되지 않은 편집이 있습니다.\n에이전트가 바꾼 디스크 버전으로 갱신할까요?`,
              confirmLabel: '디스크 버전으로 갱신',
              cancelLabel: '현재 편집 유지',
            });
            if (!ok) {
              get().setActiveTab(tabId);
              lastOpened = rel;
              continue;
            }
          }
          try {
            const { content } = await readWorkspaceFsFile(rel);
            const openTabs = get().openTabs.map((tab) =>
              tab.id === tabId ? { ...tab, content, dirty: false } : tab,
            );
            const active = get().activeTabId === tabId;
            set({
              openTabs,
              mode: 'objects',
              filesMessage: null,
              ...(active ? { editorContent: content, editorSaveStatus: null } : {}),
            });
            get().setActiveTab(tabId);
            lastOpened = rel;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            set({ filesMessage: message, mode: 'objects' });
          }
          continue;
        }
        try {
          const { content } = await readWorkspaceFsFile(rel);
          get().openEditorTab({
            id: tabId,
            title: rel.split(/[\\/]/).pop() || rel,
            language: inferEditorLanguage(rel),
            content,
          });
          set({ mode: 'objects', filesMessage: null });
          lastOpened = rel;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          set({ filesMessage: message, mode: 'objects' });
        }
      }
      if (lastOpened) {
        set({ activeFileId: lastOpened, mode: 'objects' });
      }
    },

    refreshExplorer: async () => {
      const revision = ++explorerRevision;
      const sessionId = get().activeSessionId;
      const bindingRevision = workspaceRevisions.get(sessionId ?? '') ?? 0;
      const isCurrent = () => revision === explorerRevision && get().activeSessionId === sessionId
        && bindingRevision === (workspaceRevisions.get(sessionId ?? '') ?? 0);
      set({ filesLoading: true });
      try {
        const data = await fetchWorkspaceFsTree(3);
        if (!isCurrent()) return;
        if (!data.root) {
          set({
            files: [],
            filesRoot: null,
            filesMessage: data.message || '폴더를 연결하세요',
          });
          return;
        }
        set({
          files: mapFsTree(data.tree),
          filesRoot: data.root,
          filesMessage: data.tree.length ? null : '작업 폴더가 비어 있습니다.',
        });
      } catch (err) {
        if (!isCurrent()) return;
        const message = err instanceof Error ? err.message : String(err);
        set({ files: [], filesRoot: null, filesMessage: message });
      } finally {
        if (revision === explorerRevision) set({ filesLoading: false });
      }
    },

    loadExplorerFolder: async (folderId) => {
      const root = get().filesRoot;
      if (!root) return;
      const data = await fetchWorkspaceFsTree(2, folderId);
      if (get().filesRoot !== root) return;
      const children = mapFsTree(data.tree);
      const splice = (nodes: FileNode[]): FileNode[] => nodes.map((node) => {
        if (node.kind !== 'folder') return node;
        if (node.id === folderId) return { id: node.id, name: node.name, kind: 'folder', children };
        return node.children?.length ? { ...node, children: splice(node.children) } : node;
      });
      set({ files: splice(get().files) });
    },

    setEditorContent: (editorContent) => {
      const activeTabId = get().activeTabId;
      if (!activeTabId) return;
      const activeTab = get().openTabs.find((tab) => tab.id === activeTabId);
      if (!activeTab || activeTab.content === editorContent) return;
      set({
        editorContent,
        editorSaveStatus: null,
        openTabs: get().openTabs.map((tab) =>
          tab.id === activeTabId ? { ...tab, content: editorContent, dirty: true } : tab,
        ),
      });
    },
    saveActiveFile: async () => {
      const tabId = get().activeTabId;
      const relPath = fileIdFromTabId(tabId);
      const tab = get().openTabs.find((item) => item.id === tabId);
      if (!tab || !relPath) {
        set({ editorSaveStatus: '폴더 파일만 저장' });
        return;
      }
      if (get().editorSaving) return;
      if (!tab.dirty) {
        set({ editorSaveStatus: '변경 없음' });
        return;
      }
      const savedContent = tab.content;
      set({ editorSaving: true, editorSaveStatus: '저장 중…' });
      try {
        await writeWorkspaceFsFile(relPath, savedContent);
        const reloaded = await readWorkspaceFsFile(relPath);
        const current = get().openTabs.find((item) => item.id === tabId);
        if (!current || current.content !== savedContent) {
          set({ editorSaving: false, editorSaveStatus: '저장됨' });
          return;
        }
        set({
          editorSaving: false,
          editorSaveStatus: '저장됨',
          editorContent: get().activeTabId === tabId ? reloaded.content : get().editorContent,
          openTabs: get().openTabs.map((item) =>
            item.id === tabId ? { ...item, content: reloaded.content, dirty: false } : item,
          ),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({ editorSaving: false, editorSaveStatus: `저장 실패: ${message}` });
      }
    },
    renameWorkspaceFile: async (relPath, name) => {
      const nextName = name.trim();
      if (!nextName) {
        set({ editorSaveStatus: '파일명 필요' });
        return;
      }
      try {
        const { path: nextPath } = await renameWorkspaceFsFile(relPath, nextName);
        const previousId = `file:${relPath}`;
        const nextId = `file:${nextPath}`;
        const activeWasRenamed = get().activeTabId === previousId;
        set({
          openTabs: get().openTabs.map((tab) =>
            tab.id === previousId
              ? {
                  ...tab,
                  id: nextId,
                  title: fileNameFromPath(nextPath),
                  language: inferEditorLanguage(nextPath),
                }
              : tab,
          ),
          activeTabId: activeWasRenamed ? nextId : get().activeTabId,
          activeFileId: activeWasRenamed ? nextPath : get().activeFileId,
          editorSaveStatus: `${fileNameFromPath(nextPath)} 이름 변경됨`,
        });
        await get().refreshExplorer();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({ editorSaveStatus: `이름 변경 실패: ${message}` });
        throw err;
      }
    },
    openEditorTab: (tab) => {
      const existing = get().openTabs.find((item) => item.id === tab.id);
      const activeTab = existing ?? tab;
      set({
        mode: 'objects',
        openTabs: existing ? get().openTabs : [...get().openTabs, tab],
        activeTabId: activeTab.id,
        activeFileId: fileIdFromTabId(activeTab.id),
        editorContent: activeTab.content,
      });
    },
    setActiveTab: (tabId) => {
      const tab = get().openTabs.find((item) => item.id === tabId);
      if (!tab) return;
      set({
        activeTabId: tab.id,
        activeFileId: fileIdFromTabId(tab.id),
        editorContent: tab.content,
      });
    },
    closeEditorTab: async (tabId) => {
      const tab = get().openTabs.find((item) => item.id === tabId);
      if (!tab) return;
      const relPath = fileIdFromTabId(tabId);
      // Policy: non-file buffers have no workspace save target, so they close immediately.
      if (tab.dirty && relPath) {
        const choice = await choiceDialog({
          title: '저장되지 않은 변경',
          message: `"${tab.title}"에 저장되지 않은 변경이 있습니다.`,
          options: [
            { id: 'save', label: '저장 후 닫기' },
            { id: 'discard', label: '저장 안 하고 닫기', danger: true },
            { id: 'cancel', label: '취소' },
          ],
          allowBackdropDismiss: false,
        });
        if (choice === 'cancel' || choice === null) return;
        if (choice === 'save') {
          if (get().editorSaving) return;
          const savedContent = tab.content;
          set({ editorSaving: true, editorSaveStatus: '저장 중…' });
          try {
            await writeWorkspaceFsFile(relPath, savedContent);
            const { content } = await readWorkspaceFsFile(relPath);
            const current = get().openTabs.find((item) => item.id === tabId);
            if (!current || current.content !== savedContent) {
              set({ editorSaving: false, editorSaveStatus: '저장됨' });
              return;
            }
            set({
              editorSaving: false,
              editorSaveStatus: '저장됨',
              openTabs: get().openTabs.map((item) =>
                item.id === tabId ? { ...item, content, dirty: false } : item,
              ),
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            set({ editorSaving: false, editorSaveStatus: `저장 실패: ${message}` });
            return;
          }
        }
      }
      const tabs = get().openTabs;
      const index = tabs.findIndex((item) => item.id === tabId);
      if (index < 0) return;
      const openTabs = tabs.filter((item) => item.id !== tabId);
      const currentActive = get().activeTabId;
      const nextTab =
        currentActive === tabId ? openTabs[Math.min(index, openTabs.length - 1)] ?? null :
          openTabs.find((item) => item.id === currentActive) ?? openTabs[0] ?? null;
      set({
        openTabs,
        activeTabId: nextTab?.id ?? null,
        activeFileId: fileIdFromTabId(nextTab?.id ?? null),
        editorContent: nextTab?.content ?? '',
      });
    },
    setDocumentContent: (content) => {
      const active = activeDocumentTab(get());
      if (!active) return;
      set({
        documentTabs: get().documentTabs.map((tab) =>
          tab.id === active.id ? { ...tab, content, dirty: true, status: null } : tab,
        ),
      });
    },
    setDocumentSelection: (selection) => {
      const active = activeDocumentTab(get());
      if (!active) return;
      set({
        documentTabs: get().documentTabs.map((tab) =>
          tab.id === active.id ? { ...tab, selection } : tab,
        ),
      });
    },
    setDocumentView: (view) => {
      const active = activeDocumentTab(get());
      if (!active) return;
      set({
        documentTabs: get().documentTabs.map((tab) =>
          tab.id === active.id ? { ...tab, view } : tab,
        ),
      });
    },
    setDocumentMemos: (memos) => {
      const active = activeDocumentTab(get());
      if (!active) return;
      set({
        documentTabs: get().documentTabs.map((tab) =>
          tab.id === active.id ? { ...tab, memos } : tab,
        ),
      });
    },
    setActiveDocumentTab: (tabId) => {
      if (!get().documentTabs.some((tab) => tab.id === tabId)) return;
      set({ activeDocumentTabId: tabId, mode: 'document' });
    },
    closeDocumentTab: async (tabId) => {
      const tabs = get().documentTabs;
      const index = tabs.findIndex((tab) => tab.id === tabId);
      if (index < 0) return 'cancelled';
      const tab = tabs[index];
      if (tab.dirty) {
        const choice = await choiceDialog({
          title: '문서 닫기',
          message: `"${tab.title}"에 저장되지 않은 변경이 있습니다.`,
          options: [
            { id: 'save', label: '저장 후 닫기' },
            { id: 'discard', label: '저장하지 않고 닫기', danger: true },
            { id: 'cancel', label: '취소' },
          ],
          allowBackdropDismiss: false,
        });
        if (choice === 'cancel' || choice === null) return 'cancelled';
        if (choice === 'save') {
          if (tab.source === 'collaboration' && tab.documentId) {
            const session = get().activeSessionId;
            if (!session) return 'cancelled';
            try {
              const latest = await documentApi<DocumentRecord>(session, `/${tab.documentId}`);
              if (tab.revision !== latest.revision) throw new Error('다른 편집에서 문서가 변경되었습니다. 최신본을 다시 여세요.');
              await documentApi<DocumentRecord>(session, `/${tab.documentId}`, 'PUT', {
                title: latest.title,
                markdown: tab.content,
                revision: latest.revision,
                notes: latest.notes,
              });
            } catch (error) {
              const status = error instanceof Error ? error.message : String(error);
              set({ documentTabs: get().documentTabs.map((item) => item.id === tab.id ? { ...item, status } : item) });
              return 'cancelled';
            }
          } else if (tab.source !== 'workspace' || !tab.path) {
            set({
              activeDocumentTabId: tabId,
              mode: 'document',
              documentTabs: tabs.map((item) =>
                item.id === tabId
                  ? { ...item, status: '프로젝트에 저장한 뒤 닫습니다.' }
                  : item,
              ),
            });
            return 'need-project-save';
          } else {
            await get().saveDocument();
            if (get().documentTabs.find((item) => item.id === tabId)?.dirty) return 'cancelled';
          }
        }
      }
      const nextTabs = get().documentTabs.filter((item) => item.id !== tabId);
      const next = get().activeDocumentTabId === tabId
        ? nextTabs[Math.min(index, nextTabs.length - 1)] ?? null
        : nextTabs.find((item) => item.id === get().activeDocumentTabId) ?? nextTabs[0] ?? null;
      const fallback = nextTabs.length ? nextTabs : [newDraftDocumentTab([])];
      set({
        documentTabs: fallback,
        activeDocumentTabId: next?.id ?? fallback[0].id,
        mode: 'document',
      });
      return 'closed';
    },
    closeOtherDocumentTabs: async (tabId) => {
      const keep = get().documentTabs.find((tab) => tab.id === tabId);
      if (!keep) return;
      const others = get().documentTabs.filter((tab) => tab.id !== tabId);
      for (const tab of others) {
        const result = await get().closeDocumentTab(tab.id);
        if (result === 'need-project-save' || result === 'cancelled') return;
      }
      set({ activeDocumentTabId: tabId, mode: 'document' });
    },
    closeDocumentTabsToTheRight: async (tabId) => {
      const tabs = get().documentTabs;
      const index = tabs.findIndex((tab) => tab.id === tabId);
      if (index < 0) return;
      const right = tabs.slice(index + 1);
      for (const tab of right) {
        const result = await get().closeDocumentTab(tab.id);
        if (result === 'need-project-save' || result === 'cancelled') return;
      }
    },
    closeSavedDocumentTabs: async () => {
      const saved = get().documentTabs.filter((tab) => !tab.dirty);
      for (const tab of saved) {
        await get().closeDocumentTab(tab.id);
      }
    },
    clearComposerPrefill: () => set({ composerPrefill: null }),
    requestHistoryFocus: () => set({ historyFocusNonce: get().historyFocusNonce + 1 }),
    setDocumentTabNotice: (tabId, message, ttlMs = 0) => {
      set({
        documentTabs: get().documentTabs.map((tab) => (tab.id === tabId ? { ...tab, status: message } : tab)),
      });
      if (!message || ttlMs <= 0) return;
      window.setTimeout(() => {
        const current = get().documentTabs.find((tab) => tab.id === tabId);
        if (current?.status === message) get().setDocumentTabNotice(tabId, null);
      }, ttlMs);
    },
    appendToDocument: (text) => {
      const chunk = String(text || '');
      if (!chunk.trim()) return;
      const active = activeDocumentTab(get());
      if (!active) return;
      const prev = active.content;
      const next = prev ? `${prev.replace(/\s+$/, '')}\n\n${chunk}` : chunk;
      set({
        documentTabs: get().documentTabs.map((tab) =>
          tab.id === active.id ? { ...tab, content: next, dirty: true, status: '문서에 추가됨' } : tab,
        ),
        mode: 'document',
      });
    },
    openDocumentPath: async (relPath, initialContent) => {
      const path = normalizeRelPath(relPath);
      if (!isAllowedDocumentPath(path) && initialContent === undefined) {
        const active = activeDocumentTab(get());
        if (active) set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: 'md/txt만 열 수 있습니다.' } : tab) });
        return;
      }
      const revealDocumentPanel = () => {
        try { localStorage.setItem('my-agent.work-panel-open.v1', '1'); } catch { /* optional */ }
        return {
          mode: 'document' as const,
          previewPaneOpen: true,
          panelFocusNonce: get().panelFocusNonce + 1,
        };
      };
      if (initialContent !== undefined) {
        const title = documentTitleFromPath(path);
        const existing = get().documentTabs.find(
          (tab) => tab.source === 'import' && tab.title === title && tab.content === initialContent,
        );
        if (existing) {
          set({ activeDocumentTabId: existing.id, ...revealDocumentPanel() });
          return;
        }
        const tab: DocumentTab = {
          id: uid('doc'),
          title,
          path: null,
          source: 'import',
          content: initialContent,
          dirty: true,
          selection: '',
          view: 'preview',
          status: '외부 파일 · 프로젝트에 저장하기 전까지 원본은 변경되지 않습니다.',
          lastDumpPath: null,
          lastDumpContent: null,
          memos: [],
          recoveryPath: null,
        };
        set({
          documentTabs: [...withoutActiveBlankDraft(get()), tab],
          activeDocumentTabId: tab.id,
          ...revealDocumentPanel(),
        });
        return;
      }
      // Right after a conversation switch the workspace root is still being resolved; wait for it
      // instead of reporting "connect a folder" and making the user open the file a second time.
      if (!get().filesRoot) await get().refreshExplorer();
      if (!get().filesRoot) {
        const active = activeDocumentTab(get());
        if (active) {
          set({
            documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: '작업 폴더를 먼저 연결하세요.' } : tab),
            ...revealDocumentPanel(),
          });
        }
        return;
      }
      const existing = get().documentTabs.find(
        (tab) => tab.source === 'workspace' && tab.path?.toLowerCase() === path.toLowerCase(),
      );
      if (existing) {
        set({ activeDocumentTabId: existing.id, ...revealDocumentPanel() });
        return;
      }
      try {
        const { content } = await readWorkspaceFsFile(path);
        const tab: DocumentTab = {
          id: uid('doc'),
          title: documentTitleFromPath(path),
          path,
          source: 'workspace',
          content,
          dirty: false,
          selection: '',
          view: 'preview',
          status: `프로젝트 파일 · ${path}`,
          lastDumpPath: null,
          lastDumpContent: null,
          memos: [],
          recoveryPath: null,
        };
        set({
          documentTabs: [...withoutActiveBlankDraft(get()), tab],
          activeDocumentTabId: tab.id,
          ...revealDocumentPanel(),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const active = activeDocumentTab(get());
        if (active) set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: message } : tab), ...revealDocumentPanel() });
      }
    },
    saveDocument: async () => {
      const active = activeDocumentTab(get());
      if (!active) return;
      if (active.source !== 'workspace' || !active.path) {
        set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: '이 문서는 프로젝트에 저장…을 사용하세요.' } : tab), mode: 'document' });
        return;
      }
      if (!get().filesRoot) {
        set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: '저장하려면 작업 폴더가 필요합니다.' } : tab) });
        return;
      }
      try {
        await writeWorkspaceFsFile(active.path, active.content);
        set({
          documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, dirty: false, status: `프로젝트 파일 · ${active.path}` } : tab),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: message } : tab) });
      }
    },
    newDocument: async () => {
      // + 탭은 바로 쓰기 화면(렌더링 편집)으로 연다. 빈 「읽기」 화면을 거치지 않게.
      // 시작 화면용 빈 「읽기」 초안은 남기지 않고 새 탭으로 교체한다(탭이 없거나 활성 id가 어긋나도 동작).
      const kept = get().documentTabs.filter((t) => !(
        t.source === 'draft' && !t.dirty && !t.content.trim() && t.memos.length === 0 && t.view === 'preview'
      ));
      const tab: DocumentTab = { ...newDraftDocumentTab(kept), view: 'rendered' };
      try { localStorage.setItem('my-agent.work-panel-open.v1', '1'); } catch { /* optional */ }
      set({
        documentTabs: [...kept, tab],
        activeDocumentTabId: tab.id,
        mode: 'document',
        previewPaneOpen: true,
        panelFocusNonce: get().panelFocusNonce + 1,
      });
    },
    saveDocumentToProject: async (relPath) => {
      const active = activeDocumentTab(get());
      if (!active) throw new Error('열린 문서가 없습니다.');
      if (!get().filesRoot) {
        const message = '프로젝트 저장에는 작업 폴더가 필요합니다.';
        set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: message } : tab) });
        throw new Error(message);
      }
      const path = normalizeRelPath(relPath);
      if (isDocumentScratchPath(path)) {
        const message = '세션 임시 경로(.my-agent/docs)에는 프로젝트 저장할 수 없습니다. 더보기 → 세션 임시본으로 저장을 쓰세요.';
        set({
          documentTabs: get().documentTabs.map((tab) =>
            tab.id === active.id ? { ...tab, status: message } : tab,
          ),
        });
        throw new Error(message);
      }
      const conflict = get().documentTabs.find(
        (tab) =>
          tab.id !== active.id &&
          tab.source === 'workspace' &&
          tab.path?.toLowerCase() === path.toLowerCase(),
      );
      if (conflict) {
        if (conflict.dirty) {
          const message = `이미 다른 탭에서 수정 중인 파일입니다: ${path}`;
          set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: message } : tab) });
          throw new Error(message);
        }
        set({
          documentTabs: get().documentTabs.filter((tab) => tab.id !== conflict.id),
        });
      }
      try {
        await writeWorkspaceFsFile(path, active.content);
        const title = documentTitleFromPath(path);
        set({
          documentTabs: get().documentTabs.map((tab) =>
            tab.id === active.id
              ? { ...tab, title, path, source: 'workspace', dirty: false, status: `프로젝트 파일 · ${path}`, recoveryPath: null }
              : tab,
          ),
          mode: 'document',
        });
        await get().refreshExplorer();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: message } : tab) });
        throw err;
      }
    },
    saveDocumentAs: async (relPath) => {
      await get().saveDocumentToProject(relPath);
    },
    saveDocumentScratch: async () => {
      const active = activeDocumentTab(get());
      const sessionId = get().activeSessionId;
      if (!active) throw new Error('열린 문서가 없습니다.');
      if (!get().filesRoot) throw new Error('세션 임시본 저장에는 작업 폴더가 필요합니다.');
      if (!sessionId) throw new Error('세션이 없습니다. 대화를 시작한 뒤 다시 시도하세요.');
      const recoveryPath = active.recoveryPath || documentRecoveryRelPath(sessionId, active.id);
      try {
        await writeWorkspaceFsFile(recoveryPath, active.content);
        set({
          documentTabs: get().documentTabs.map((tab) =>
            tab.id === active.id
              ? {
                  ...tab,
                  recoveryPath,
                  // Keep draft/import — scratch is not a project file.
                  status: `세션 임시본 · ${recoveryPath}`,
                }
              : tab,
          ),
          mode: 'document',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: message } : tab) });
        throw err;
      }
    },
    renameDocument: async (relPath) => {
      const active = activeDocumentTab(get());
      if (!active?.path || active.source !== 'workspace') {
        throw new Error('프로젝트 파일만 이름을 바꿀 수 있습니다.');
      }
      if (!get().filesRoot) throw new Error('작업 폴더가 필요합니다.');
      const nextPath = normalizeRelPath(relPath);
      const nextName = documentTitleFromPath(nextPath);
      const { path: renamed } = await renameWorkspaceFsFile(active.path, nextName);
      const path = normalizeRelPath(renamed);
      set({
        documentTabs: get().documentTabs.map((tab) =>
          tab.id === active.id
            ? { ...tab, path, title: documentTitleFromPath(path), dirty: false, status: `이름 변경: ${path}` }
            : tab,
        ),
      });
      await get().refreshExplorer();
    },
    reloadDocumentFromDisk: async (tabId) => {
      const tab = get().documentTabs.find((item) => item.id === tabId);
      if (!tab?.path || tab.source !== 'workspace') return;
      try {
        const { content } = await readWorkspaceFsFile(tab.path);
        set({
          documentTabs: get().documentTabs.map((item) =>
            item.id === tabId
              ? { ...item, content, dirty: false, status: `디스크 버전으로 갱신: ${tab.path}` }
              : item,
          ),
          mode: 'document',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({
          documentTabs: get().documentTabs.map((item) =>
            item.id === tabId ? { ...item, status: `디스크 갱신 실패: ${message}` } : item,
          ),
        });
      }
    },
    keepDocumentLocalEdits: (tabId) => {
      set({
        documentTabs: get().documentTabs.map((item) =>
          item.id === tabId
            ? { ...item, status: '내 편집을 유지합니다. 저장하면 디스크를 덮어씁니다.' }
            : item,
        ),
      });
    },
    syncDocumentTabsFromMutations: async (paths) => {
      const normalizedPaths = [...new Set(paths.map((p) => normalizeRelPath(p)).filter(Boolean))];
      if (!normalizedPaths.length) return;
      let activated: string | null = null;
      for (const path of normalizedPaths) {
        // DOC-2: any already-open workspace document tab must refresh / protect dirty edits regardless of folder.
        const existing = get().documentTabs.find(
          (tab) => tab.source === 'workspace' && tab.path?.toLowerCase() === path.toLowerCase(),
        );
        if (existing) {
          if (existing.dirty) {
            try {
              const before = existing.content;
              const sidDump = get().activeSessionId || 'session';
              const dumpPath = dumpRelPath(sidDump);
              if (get().filesRoot) {
                await writeWorkspaceFsFile(dumpPath, before);
              }
              set({
                documentTabs: get().documentTabs.map((tab) =>
                  tab.id === existing.id
                    ? {
                        ...tab,
                        lastDumpPath: get().filesRoot ? dumpPath : null,
                        lastDumpContent: before,
                        status: '디스크에서 변경됨 — 내 편집 유지 또는 디스크 버전 보기',
                      }
                    : tab,
                ),
              });
            } catch {
              set({
                documentTabs: get().documentTabs.map((tab) =>
                  tab.id === existing.id
                    ? { ...tab, status: '디스크에서 변경됨 — 내 편집을 덮어쓰지 않았습니다.' }
                    : tab,
                ),
              });
            }
            continue;
          }
          try {
            const { content } = await readWorkspaceFsFile(path);
            set({
              documentTabs: get().documentTabs.map((tab) =>
                tab.id === existing.id
                  ? { ...tab, content, dirty: false, status: `디스크에서 갱신: ${path}` }
                  : tab,
              ),
            });
          } catch {
            /* ignore per-path read errors */
          }
          continue;
        }
        if (!isAiDocumentOpenPath(path)) continue;
        await get().openDocumentPath(path);
        if (!activated) activated = path;
      }
      if (activated) {
        const tab = get().documentTabs.find(
          (item) => item.source === 'workspace' && item.path?.toLowerCase() === activated!.toLowerCase(),
        );
        if (tab) {
          try { localStorage.setItem('my-agent.work-panel-open.v1', '1'); } catch { /* optional */ }
          set({
            activeDocumentTabId: tab.id,
            mode: 'document',
            previewPaneOpen: true,
            panelFocusNonce: get().panelFocusNonce + 1,
          });
        }
      }
    },
    openLastDump: async () => {
      const active = activeDocumentTab(get());
      if (!active) return;
      const dumpPath = active.lastDumpPath;
      const mem = active.lastDumpContent;
      if (mem != null && !dumpPath) {
        set({
          documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, content: mem, dirty: true, status: '수정 전 내용을 불러왔습니다.' } : tab),
        });
        return;
      }
      if (!dumpPath) {
        set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: '불러올 이전 내용이 없습니다.' } : tab) });
        return;
      }
      if (!get().filesRoot) {
        set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: '이전 내용을 불러오려면 작업 폴더를 연결해야 합니다.' } : tab) });
        return;
      }
      try {
        const { content } = await readWorkspaceFsFile(dumpPath);
        set({
          documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, content, dirty: false, status: `수정 전 내용 불러옴: ${dumpPath}` } : tab),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: message } : tab) });
      }
    },
    saveDocumentRecovery: async () => {
      const active = activeDocumentTab(get());
      const sessionId = get().activeSessionId;
      if (!active || !get().filesRoot || !sessionId) return;
      const recoveryPath = active.recoveryPath || documentRecoveryRelPath(sessionId, active.id);
      try {
        await writeWorkspaceFsFile(recoveryPath, active.content);
        set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, recoveryPath } : tab) });
      } catch {
        // Recovery is best effort and must never turn into a project-file save.
      }
    },
    askAiFromDocumentSelection: () => {
      const active = activeDocumentTab(get());
      if (!active) return;
      const sel = active.selection.trim();
      if (!sel) {
        if (active) set({ documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: 'Ask AI: 문서에서 텍스트를 선택하세요.' } : tab) });
        return;
      }
      const path = active.path;
      const prefill = path
        ? `문서 \`${path}\` 선택 구간에 대해:\n\n"""\n${sel}\n"""\n\n`
        : `다음 선택 구간에 대해:\n\n"""\n${sel}\n"""\n\n`;
      set({
        composerPrefill: prefill,
        composerFocusNonce: get().composerFocusNonce + 1,
        mode: 'document',
        documentTabs: get().documentTabs.map((tab) => tab.id === active.id ? { ...tab, status: 'Ask AI: 채팅 입력에 선택 내용을 넣었습니다. 질문을 이어서 보내세요.' } : tab),
      });
    },
    flushDocumentAfterWorkspaceConnect: async () => {
      const sessionId = get().activeSessionId;
      if (!get().filesRoot || !sessionId) return;
      const tabs = get().documentTabs;
      for (const tab of tabs) {
        if (tab.source !== 'workspace') {
          const recoveryPath = tab.recoveryPath || documentRecoveryRelPath(sessionId, tab.id);
          try {
            await writeWorkspaceFsFile(recoveryPath, tab.content);
            set({ documentTabs: get().documentTabs.map((item) => item.id === tab.id ? { ...item, recoveryPath } : item) });
          } catch {
            // Best effort recovery only.
          }
        }
      }
    },
    setCanvasNodes: (canvasNodes) => set({ canvasNodes }),
    setCanvasEdges: (canvasEdges) => set({ canvasEdges }),

    updateCanvasNodeSize: (nodeId, width, height) => {
      set({
        canvasNodes: get().canvasNodes.map((n) =>
          n.id === nodeId
            ? {
                ...n,
                style: { ...n.style, width, height },
                data: { ...n.data, cardWidth: width, cardHeight: height },
              }
            : n,
        ),
      });
    },

    updateAssetPrompt: (assetId, prompt) => {
      set({
        assets: get().assets.map((a) => (a.id === assetId ? { ...a, prompt } : a)),
        canvasNodes: get().canvasNodes.map((n) =>
          n.data?.assetId === assetId ? { ...n, data: { ...n.data, prompt } } : n,
        ),
      });
    },

    regenerateAsset: (assetId) => {
      const asset = get().assets.find((a) => a.id === assetId);
      if (!asset) return;
      if (asset.kind === 'image') {
        // Regeneration is a new paid generation request — ask first (plan P1-5).
        void (async () => {
          const ok = await confirmDialog({
            title: '이미지 다시 생성',
            message: '같은 프롬프트로 이미지를 새로 생성합니다. 새 요청이므로 비용이 다시 들 수 있습니다. 계속할까요?',
            confirmLabel: '다시 생성',
            danger: false,
          });
          if (ok) void get().sendAiMessage(asset.prompt || asset.title);
        })();
        return;
      }
      const stamp = `// regenerated ${new Date().toLocaleTimeString()}\n`;
      const content = stamp + (asset.content ?? '');
      set({
        assets: get().assets.map((a) => (a.id === assetId ? { ...a, content } : a)),
        canvasNodes: get().canvasNodes.map((n) =>
          n.data?.assetId === assetId ? { ...n, data: { ...n.data, content } } : n,
        ),
      });
    },

    downloadAsset: (assetId) => {
      const asset = get().assets.find((a) => a.id === assetId);
      if (!asset) return;
      if (asset.kind === 'image') {
        const rawUrl =
          asset.imageUrl ||
          (asset.sourcePath ? buildWorkspaceRawUrl(asset.sourcePath, get().activeSessionId) : '');
        if (rawUrl) {
          downloadImageUrl(rawUrl, guessImageFilename(asset.title, rawUrl));
          return;
        }
      }
      void (async () => {
        const content = asset.sourcePath
          ? (await readWorkspaceFsFile(asset.sourcePath)).content
          : asset.content ?? asset.title;
        const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const fallbackExtension = asset.kind === 'code' ? '.txt' : '.md';
        a.download = /\.[^./\\]+$/.test(asset.title) ? asset.title : `${asset.title}${fallbackExtension}`;
        a.click();
        URL.revokeObjectURL(url);
      })().catch(() => undefined);
    },

    removeCanvasNode: (nodeId) => {
      const id = nodeId.trim();
      if (!id) return;
      set({
        canvasNodes: get().canvasNodes.filter((n) => n.id !== id),
        canvasEdges: get().canvasEdges.filter((e) => e.source !== id && e.target !== id),
      });
    },

    openFileOnCanvas: async (relPath) => {
      const { content } = await readWorkspaceFsFile(relPath);
      const title = fileNameFromPath(relPath) || relPath;
      const asset: WorkspaceAsset = {
        id: `workflow-${relPath}`,
        kind: 'document',
        title,
        createdAt: new Date().toISOString(),
        content,
        language: /\.(mmd|mermaid)$/i.test(title) ? 'mermaid' : undefined,
      };
      if (!isCanvasAsset(asset)) {
        await get().openFile(relPath);
        return;
      }
      const assets = [asset, ...get().assets.filter((item) => item.id !== asset.id)];
      const node = assetToCanvasNode(asset, { x: 180, y: 160 });
      set({ mode: 'document', assets, canvasNodes: [...get().canvasNodes, node] });
    },

    placeAssetOnCanvas: (assetId, position) => {
      const asset = get().assets.find((a) => a.id === assetId);
      if (!asset) return;
      if (!isCanvasAsset(asset)) {
        get().openAssetInEditor(assetId);
        return;
      }
      const node = assetToCanvasNode(
        asset,
        position ?? { x: 120 + Math.random() * 200, y: 100 + Math.random() * 160 },
      );
      set({ mode: 'document', canvasNodes: [...get().canvasNodes, node] });
    },

    openAssetInEditor: (assetId) => {
      const asset = get().assets.find((a) => a.id === assetId);
      if (!asset || asset.kind === 'image') {
        get().placeAssetOnCanvas(assetId);
        return;
      }
      if (asset.sourcePath) {
        void get().openFile(asset.sourcePath);
        return;
      }
      get().openEditorTab({
        id: `asset:${asset.id}`,
        title: asset.title || '코드 자산',
        language: asset.language || inferEditorLanguage(asset.title),
        content: asset.content ?? '',
      });
    },

    sendAiMessage: async (text, modelOverride, opts) => {
      const trimmed = text.trim();
      const pending = get().pendingAttachments;
      const attachmentIds = pending.map((a) => a.id);
      const attachmentNames = pending.map((a) => a.name);
      if ((!trimmed && !attachmentIds.length)) return;
      const uiSurface = opts?.uiSurface === 'document-memo' ? 'document-memo' : 'chat';
      const uiHidden = uiSurface === 'document-memo';

      let sid = get().activeSessionId;
      let createdFreshSession = false;
      if (!sid) {
        const composerModel = get().selectedModel;
        sid = await createSession(get().activeProjectId);
        createdFreshSession = true;
        set({ activeSessionId: sid });
        await persistComposerModel(sid, composerModel);
      }
      if (createdFreshSession) {
        // New session uses PC default (agent). Do not leak Plan/Ask from a cleared previous chat.
        try {
          const rec = await fetchSession(sid);
          const policy = rec.execution_policy ?? {
            reasoning: 'auto' as const,
            autopilot: 'auto' as const,
            approval: 'ask' as const,
            workspace_behavior: 'agent' as const,
          };
          set({
            activeExecutionPolicy: {
              ...policy,
              workspace_behavior: policy.workspace_behavior ?? 'agent',
            },
            effectiveExecutionPolicy: null,
          });
        } catch {
          set({
            activeExecutionPolicy: {
              reasoning: 'auto',
              autopilot: 'auto',
              approval: 'ask',
              workspace_behavior: 'agent',
            },
            effectiveExecutionPolicy: null,
          });
        }
      }
      if (liveJobs.has(sid) || get().sessionPhases[sid]) {
        const queued: QueuedMessage = {
          id: uid('queue'),
          sessionId: sid,
          text: trimmed,
          attachmentIds,
          attachmentNames,
          attachmentMimes: pending.map((a) => a.mime ?? ''),
          contextPaths: [...get().pendingContextPaths],
          model: get().selectedModel || 'auto',
          createdAt: new Date().toISOString(),
          uiSurface,
        };
        const queue = [...get().messageQueue, queued];
        saveMessageQueue(queue);
        for (const attachment of pending) {
          if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
        }
        writeAttachmentDraft(sid, []);
        set({ messageQueue: queue, pendingAttachments: [], pendingContextPaths: [] });
        return;
      }

      const skillMode = get().skillMode;
      const model = modelOverride || get().selectedModel || 'auto';
      const assistantId = uid('s');
      const displayText =
        trimmed ||
        (attachmentNames.length
          ? `첨부: ${attachmentNames.join(', ')}`
          : '');
      const userTurn: ChatTurn = {
        id: uid('u'),
        role: 'user',
        mode: 'text',
        text: displayText,
        uiHidden: uiHidden || undefined,
        attachmentNames: attachmentNames.length ? attachmentNames : undefined,
        imageUrls: pending.filter((a) => a.mime?.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(a.name))
          .map((a) => `/attachments/${encodeURIComponent(a.id)}?session=${encodeURIComponent(sid!)}`),
      };
      const assistantTurn: ChatTurn = {
      id: assistantId,
      role: 'assistant',
      mode: 'text',
      text: '',
      uiHidden: uiHidden || undefined,
      model,
      selectedModel: model,
      startedAt: new Date().toISOString(),
    };
      const chat = [...get().chat, userTurn, assistantTurn];
      const abort = new AbortController();

      for (const a of pending) {
        if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      }

      const basePolicy = { ...get().activeExecutionPolicy };
      // Document sticky memos are short Q&A — never open the tool plane.
      const executionPolicy =
        uiSurface === 'document-memo'
          ? { ...basePolicy, workspace_behavior: 'ask' as const }
          : basePolicy;

      const activeMediaFollowUp = get().mediaFollowUp;
      const job: LiveJob = {
        sessionId: sid,
        runId: crypto.randomUUID(),
        abort,
        userTurn,
        assistantId,
        chat,
        statusText: '연결 중…',
        displayText,
        skillMode,
        model,
        executionPolicy,
        effectiveExecutionPolicy: null,
        attachmentIds,
        mediaOptions: mediaOptionsForRequest(model, get().modelOptions.find((o) => o.id === model)?.media_options),
        ...(activeMediaFollowUp
          ? { mediaFollowUp: { mode: activeMediaFollowUp.mode, targetUrl: activeMediaFollowUp.targetUrl } }
          : {}),
        editorPath:
          get().mode === 'document'
            ? activeDocumentTab(get())?.path || ''
            : get().activeFileId ?? '',
        editorSelection:
          get().mode === 'document'
            ? activeDocumentTab(get())?.selection || ''
            : get().activeFileId
              ? get().editorContent.slice(0, 4000)
              : '',
        contextPaths: [...get().pendingContextPaths],
        terminalUsed: false,
        uiSurface,
      };
      liveJobs.set(sid, job);
      setStoredSessionId(sid);
      writeAttachmentDraft(sid, []);
      set({
        pendingAttachments: [],
        pendingContextPaths: [],
        mediaFollowUp: null,
        sessionPhases: { ...get().sessionPhases, [sid]: 'running' },
        chat,
        busy: true,
        statusText: '연결 중…',
        streamAbort: abort,
      });
      void runJob(sid);
    },

    buildFromPlan: async (assistantTurnId, opts) => {
      const sid = get().activeSessionId;
      if (!sid || get().busy) return;
      const turn = get().chat.find((t) => t.id === assistantTurnId);
      if (!turn || turn.role !== 'assistant' || !turn.planBuildOffer || turn.planBuilt) return;
      const priorSkillMode = get().skillMode;
      const priorSkillLabel = get().skillLabel;

      // Server cuts the PLAN block, creates the Agent conversation and copies the Locked P0.
      const handoff = await createPlanBuildHandoff(sid, opts);
      saveLastPlanBuildPreference(opts);

      const markBuilt = (chat: ChatTurn[]) => chat.map((t) =>
        t.id === assistantTurnId
          ? { ...t, planBuilt: true, planBuildOffer: false, planBuiltSessionId: handoff.rec.id }
          : t,
      );
      const cached = sessionViewCache.get(sid);
      if (cached) sessionViewCache.set(sid, { ...cached, chat: markBuilt(cached.chat) });
      if (get().activeSessionId !== sid) return;
      set({ chat: markBuilt(get().chat) });

      ++navigationRevision;
      setStoredSessionId(handoff.rec.id);
      activateCreatedSession(
        handoff.rec,
        handoff.workspaceRootProjectId,
        handoff.rec.project_id ?? null,
        { skillMode: priorSkillMode, skillLabel: priorSkillLabel },
      );
      await get().sendAiMessage(handoff.buildMessage);
    },

    adoptLiveRuns: async () => {
      let runs: Awaited<ReturnType<typeof fetchActiveChatRuns>>;
      try { runs = await fetchActiveChatRuns(); } catch { return; }
      for (const row of runs) {
        if (row.kind !== 'chat' || liveJobs.has(row.session_id) || detachedRuns.has(row.session_id)) continue;
        // The watcher reads the real state (draft, status, card) on its first poll.
        applyDetachedRun(row.session_id, { run_id: row.run_id, state: 'running', active_tools: [] });
      }
    },

    stopAiMessage: () => {
      const sid = get().activeSessionId;
      if (!sid) return;
      const phase = get().sessionPhases[sid];
      const job = liveJobs.get(sid);
      const detached = detachedRuns.get(sid);
      if (!job && detached && phase === 'running') {
        // Not our stream: request the server-side stop; the detached watcher reloads on release.
        set({ sessionPhases: { ...get().sessionPhases, [sid]: 'stopping' } });
        detached.statusText = '중지 처리 중…';
        syncViewBusy();
        void confirmChatRunStopped(sid, detached.runId, { timeoutMs: 0 });
        return;
      }
      if (!phase || !job || job.transportLost) return;
      if (phase === 'stopping') return;
      if (phase === 'stop_failed') { void finishJob(sid, job); return; }
      job.statusText = '중지 중…';
      set({ statusText: '중지 중…' });
      job.stopRequestedAt ??= Date.now();
      job.abort.abort();
      void requestStopConfirmation(sid, job);
    },
  };
});

export { ASSET_MIME };

export function bootstrapCanvasEdges(): void {
  const { canvasNodes, canvasEdges, setCanvasEdges } = useWorkspaceStore.getState();
  // Keep edges coherent with node count; do not invent demo seed edges.
  if (canvasNodes.length < 2 && canvasEdges.length > 0) {
    setCanvasEdges([]);
  }
}
