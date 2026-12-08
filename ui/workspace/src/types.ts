import type { ApplicationNoticeReason } from './api/myAgentClient';

export type WorkspaceMode = 'editor' | 'objects' | 'document' | 'media' | 'browser' | 'canvas';

export type AiWorkMode = 'text' | 'code' | 'image';

export type AssetKind = 'image' | 'code' | 'document';

export type MediaOrigin = 'generated' | 'screenshot' | 'attachment' | 'workspace_file' | 'video';

export interface ImagePreviewPayload {
  id?: string;
  src: string;
  title: string;
  prompt: string;
  mediaKind?: 'image' | 'video';
  kind?: 'image' | 'video';
  origin?: MediaOrigin;
  sourcePath?: string;
  turnId?: string;
  createdAt?: string;
  assetId?: string;
  items?: ImagePreviewPayload[];
  index?: number;
}

export interface FileNode {
  id: string;
  name: string;
  kind: 'file' | 'folder';
  children?: FileNode[];
  language?: string;
  /** Folder whose children were not fully listed by the server; load on expand. */
  truncated?: boolean;
}

export interface WorkspaceAsset {
  id: string;
  kind: AssetKind;
  title: string;
  prompt?: string;
  createdAt: string;
  /** Final workspace-relative path for a file result. Never use the display id as a path. */
  sourcePath?: string;
  updatedAt?: string;
  modificationCount?: number;
  imageUrl?: string;
  content?: string;
  language?: string;
  origin?: MediaOrigin;
  mediaKind?: 'image' | 'video';
  turnId?: string;
}

/** 캔버스는 시각 자료와 워크플로 문서만 받는다. 일반 코드는 에디터에서 연다. */
export function isCanvasAsset(asset: Pick<WorkspaceAsset, 'kind' | 'language' | 'title' | 'content'>): boolean {
  if (asset.kind === 'image') return true;
  const language = (asset.language ?? '').toLowerCase();
  const title = asset.title.toLowerCase();
  const content = asset.content ?? '';
  return (
    language === 'mermaid' ||
    /\.(mmd|mermaid)$/i.test(title) ||
    /```mermaid\b/i.test(content) ||
    /^\s*(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|journey|gantt)\b/m.test(content)
  );
}

export interface PendingAttachment {
  id: string;
  name: string;
  mime?: string;
  /** Local object URL for chip preview (revoked on remove/send) */
  previewUrl?: string;
}

export interface ApplicationNotice {
  kind: 'continuation' | 'failure' | 'debug';
  /** Machine reason from core; title/message are display text only. */
  reason?: ApplicationNoticeReason;
  title: string;
  message: string;
  model?: string;
  elapsedMs?: number;
  step?: number;
}

export interface ToolActivity {
  id: string;
  activityGroupId?: string;
  tool: string;
  target: string;
  state: 'running' | 'success' | 'failed' | 'cancelled';
  cancelSessionId?: string;
  cancelRequested?: boolean;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  lastOutputAt?: number;
  output: string;
  truncated: boolean;
  exitCode?: number | null;
  /** failed only: command ran and exited non-zero (code/test miss) vs. the tool call itself failed. */
  failureKind?: 'command_failed' | 'call_failed';
}

export type WorkTimelineItem =
  | { kind: 'response'; text: string }
  | { kind: 'tool'; id: string };

export interface ChatTurn {
  toolActivity?: ToolActivity[];
  /**
   * Interleaved response/tool arrival order (CQR_PA #6). When present, ChatPane
   * renders a flat timeline; absent = legacy `reasoning → tool_activity` layout.
   */
  workTimeline?: WorkTimelineItem[];
  id: string;
  role: 'user' | 'assistant';
  mode: AiWorkMode;
  text: string;
  /**
   * When true, omit from ChatPane (document AI 메모 side-channel).
   * Still tracked in session chat state for reply binding.
   */
  uiHidden?: boolean;
  /** Model id/name used for this specific assistant response. */
  model?: string;
  /**
   * Composer selection for this reply, kept after `model` is replaced by the
   * provider-resolved id. The model-switch divider compares this when present.
   */
  selectedModel?: string;
  /** ISO timestamp when this assistant execution started. */
  startedAt?: string;
  /** ISO timestamp when this assistant execution finished. */
  completedAt?: string;
  /** Live only: server whole-task deadline (epoch ms) from `run_state`; shown as remaining time. */
  runDeadlineAt?: number;
  /** Transient per-call progress shown only while this response is running. */
  progressSteps?: string[];
  /** Public agent/model work log. Streamed live and restored from the session record. */
  thought?: string;
  /**
   * Live model token stream while tools/agent run (not the final answer).
   * Cleared when final content_replace / done arrives. Code agent only.
   */
  streamPreview?: string;
  assetId?: string;
  /** Generated / restored image URLs shown inline in the chat bubble */
  imageUrls?: string[];
  /** Provider video job behind this reply; `pending` shows 「결과 다시 받기」. */
  videoJob?: import('./api/myAgentClient').VideoJobRef;
  /** User-turn attachment labels (display only) */
  attachmentNames?: string[];
  /** Plan mode: show Build → Agent handoff under this assistant bubble. */
  planBuildOffer?: boolean;
  /** User clicked Build for this plan turn. */
  planBuilt?: boolean;
  /** Build conversation created from this plan turn (link target). */
  planBuiltSessionId?: string;
  /** Weak signal: P0 locked-constraints extract succeeded (Build still allowed if false). */
  planConstraintsLocked?: boolean;
  /** Host/application notice displayed outside the model-authored bubble. */
  applicationNotice?: ApplicationNotice;
  /** Provider-reported token usage (input maps to the request, output to this reply). */
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
}

export interface CanvasCardData extends Record<string, unknown> {
  assetId: string;
  label: string;
  kind: AssetKind;
  prompt: string;
  imageUrl?: string;
  content?: string;
  cardWidth?: number;
  cardHeight?: number;
}

