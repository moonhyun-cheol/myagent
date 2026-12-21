import type { ChatMode } from '../router/types.js';
import type { ChatRequest } from '../router/types.js';
import type { SessionStore } from '../sessions/session-store.js';
import type { ProjectStore } from '../projects/project-store.js';
import { loadUserOverrides } from '../config/user-overrides.js';
import { buildDevWorkspaceContext } from '../agent/dev-workspace-fs.js';
import { promptLimit } from '../agent/prompt-ledger.js';
import { buildEditorContextSnippet } from './editor-context.js';
import { isSkillChatMode } from '../skills/chat-skill-flow.js';
import { isUserSkillMode } from '../skills/user-skill-store.js';
import path from 'node:path';
import { getUserMemoryStore } from '../memory/user-memory-store.js';

export type SessionContextScope = 'standalone' | 'general_project' | 'workspace_tree';

/** data dir derived from user-overrides.json path (data/config/user-overrides.json). */
function dataDirFromConfigPath(configPath: string): string {
  return path.dirname(path.dirname(configPath));
}

/**
 * Resolve the one active non-conversation scope.
 * Top-level workspace roots and projects are peers: a session belongs to one or
 * the other. `workspace_project_id` is only the filesystem binding when a
 * nested workspace node is selected through `project_id`.
 */
export function resolveSessionScopeProjectId(
  sessionStore: SessionStore,
  sessionId: string,
): string | null {
  // The sidebar location (project_id) is the only scope source. A chat the
  // sidebar lists under 개인 작업 has no project scope, whatever legacy
  // workspace_project_id it still carries.
  return sessionStore.loadMeta(sessionId)?.project_id ?? null;
}

/** Project id whose memory applies to this session (workspace node or general project). */
export function resolveMemoryProjectId(
  sessionStore: SessionStore,
  sessionId: string,
): string | null {
  return resolveSessionScopeProjectId(sessionStore, sessionId);
}

/** Explicit request wins; otherwise inherit conversation → project/workspace → global auto. */
export function resolveRequestedModelForSession(
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  sessionId: string,
  requestedModel?: string | null,
): string {
  const requested = requestedModel?.trim();
  if (requested && requested !== 'auto') return requested;
  const session = sessionStore.loadMeta(sessionId);
  if (session?.preferred_model?.trim()) return session.preferred_model.trim();
  const projectId = resolveSessionScopeProjectId(sessionStore, sessionId);
  if (projectId) {
    const inherited = projectStore.resolvePreferredModelForProject(projectId);
    if (inherited) return inherited;
  }
  return requested || 'auto';
}

/** User memory (알잘딱) block: global, project, and conversation-scope fragments. */
export function buildUserMemoryContext(
  configPath: string,
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  sessionId: string,
): string {
  try {
    const store = getUserMemoryStore(dataDirFromConfigPath(configPath));
    const projectId = resolveMemoryProjectId(sessionStore, sessionId);
    // Nearest first: this folder, then each parent up to the workspace root.
    const chain = projectId ? projectStore.ancestorChain(projectId) : [];
    const scopes = chain.map((p) => ({ id: p.id, title: projectStore.pathLabel(p.id) }));
    const sessionTitle = sessionStore.loadMeta(sessionId)?.title ?? null;
    return store.formatForPrompt(scopes, sessionId, sessionTitle);
  } catch {
    return ''; // memory must never break context assembly
  }
}

export function hasDevWorkspace(configPath: string): boolean {
  return Boolean(loadUserOverrides(configPath).dev_workspace_root?.trim());
}

export function getDevWorkspaceRoot(configPath: string): string {
  const root = loadUserOverrides(configPath).dev_workspace_root?.trim();
  if (!root) {
    throw new Error(
      'Dev workspace is not configured. Open Manager → set Dev workspace folder first.',
    );
  }
  return root;
}

/** Optional global work folder — does not throw when unset. */
export function tryGetDevWorkspaceRoot(configPath: string): string | null {
  return loadUserOverrides(configPath).dev_workspace_root?.trim() || null;
}

export function resolveSessionContextScope(
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  sessionId: string,
): SessionContextScope {
  const session = sessionStore.loadMeta(sessionId);
  // project_id is the active peer scope when present. A retained
  // workspace_project_id is only a dormant filesystem binding in that case.
  if (session?.project_id) {
    const project = projectStore.get(session.project_id);
    if (!project) return 'standalone';
    const kind = projectStore.resolveKind(project);
    return kind === 'project' ? 'general_project' : 'workspace_tree';
  }
  return 'standalone';
}

export function resolveWorkspaceRootsForSession(
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  sessionId: string,
): string[] {
  const session = sessionStore.loadMeta(sessionId);
  const explicitRoots = session?.allowed_paths ?? [];
  if (explicitRoots.some((candidate) => candidate.trim())) {
    return [...new Set(explicitRoots.map((candidate) => candidate.trim()).filter(Boolean))];
  }
  const projectId = session?.workspace_binding_explicit
    ? session.workspace_project_id ?? null
    : resolveSessionScopeProjectId(sessionStore, sessionId);
  if (!projectId) return [];
  return projectStore.resolveAllowedPathsForProject(projectId);
}

export function resolveWorkspaceRootForSession(
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  sessionId: string,
): string | null {
  return resolveWorkspaceRootsForSession(sessionStore, projectStore, sessionId)[0] ?? null;
}

/**
 * Root for media requests (`GET /fs/workspace-raw`).
 * A request that names a conversation (header or `?session=`) reads only that
 * conversation's root; the PC-wide default applies only when no conversation is named.
 */
export function resolveWorkspaceRootForMediaRequest(
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  sessionId: string | null | undefined,
  defaultRoot: string | null | undefined,
): string | null {
  const id = sessionId?.trim();
  if (id) return resolveWorkspaceRootForSession(sessionStore, projectStore, id);
  return defaultRoot?.trim() || null;
}

/**
 * Markdown report formatting rules. Countable triggers only, so the model does not
 * decide by taste: diagrams/callouts appear only when a listed condition holds.
 * Rendering: ui/workspace MermaidBlock.tsx + markdownCallouts.ts.
 */
export const MARKDOWN_DOCUMENT_FORMAT_RULES = [
  '### Markdown 문서 서식 규칙',
  '적용 범위: 작업 폴더의 .md 파일을 새로 쓰거나 절반 이상 다시 쓸 때만 적용한다. 채팅 답변과 짧은 수정에는 사용자가 도표·서식을 요청한 경우에만 쓴다. 사용자 요청이 아래 조건보다 우선한다.',
  '- `> [!SUMMARY]`: 문서에 `##` 제목이 3개 이상일 때만, 맨 위에 1개.',
  '- `> [!FACT]`·`> [!INFERENCE] 추론 전제`·`> [!UNVERIFIED]`: 문서에 추론 또는 미확인 내용이 실제로 있을 때만 쓴다. 모두 확인된 사실이면 쓰지 않는다.',
  '- `> [!WARNING]`: 되돌리기 어려운 작업, 데이터 손실, 보안 위험을 적을 때만.',
  '- ```mermaid 도표: (a) 4개 이상 구성요소 사이의 호출·데이터 흐름·의존 관계, (b) 순서가 중요한 5단계 이상 절차나 상태 전이 중 하나를 설명할 때만 쓴다. 문서당 최대 2개, 노드 15개 이하. 노드 이름은 본문에 나온 실제 파일·함수·단계 이름만 쓴다.',
  '- 단순 나열, 수치 비교, 요소 3개 이하는 도표 대신 표나 목록으로 쓴다.',
].join('\n');

function buildDocumentCollaborationContext(
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  sessionId: string,
): string {
  const root = resolveWorkspaceRootForSession(sessionStore, projectStore, sessionId);
  if (!root) return '';
  return [
    '## 문서협업',
    '문서협업의 본문 원본은 이 작업 폴더 안의 Markdown(.md, .markdown) 파일입니다.',
    '사용자가 문서협업으로 올리거나 게시해 달라고 하면 프로젝트 상대 경로에 Markdown 파일을 생성·수정하고 그 경로를 답변에 명시하세요. UI가 파일을 자동 발견합니다.',
    '',
    MARKDOWN_DOCUMENT_FORMAT_RULES,
  ].join('\n');
}

export function shouldAttachDevWorkspaceTree(
  _configPath: string,
  _sessionStore: SessionStore,
  _projectStore: ProjectStore,
  _sessionId: string,
  _mode: ChatMode,
): boolean {
  // The PC-wide default may register/select a workspace, but never supplies
  // filesystem context to an unbound personal conversation.
  return false;
}

export function shouldAttachWorkspaceContext(
  _configPath: string,
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  sessionId: string,
  mode: ChatMode,
): boolean {
  if (
    mode === 'image_gen' ||
    mode === 'deep_research' ||
    mode === 'automaton_direct' ||
    mode === 'browser_automation' ||
    mode === 'browser_agent' ||
    mode === 'web_crawl'
  ) {
    return false;
  }
  const scope = resolveSessionContextScope(sessionStore, projectStore, sessionId);
  // Code mode receives a filesystem tree only through explicit tree membership.
  if (mode === 'web_dev') {
    return Boolean(resolveWorkspaceRootForSession(sessionStore, projectStore, sessionId));
  }
  if (
    mode !== 'chat' &&
    !isSkillChatMode(mode) &&
    !isUserSkillMode(mode) &&
    !mode.startsWith('org:')
  ) {
    return false;
  }
  return scope === 'general_project' || scope === 'workspace_tree'
    || Boolean(resolveWorkspaceRootForSession(sessionStore, projectStore, sessionId));
}

function buildProjectContext(
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  sessionId: string,
  trailing: string[],
): string {
  const session = sessionStore.loadMeta(sessionId);
  const contextProjectId = resolveSessionScopeProjectId(sessionStore, sessionId);
  if (!contextProjectId) return '';
  const project = projectStore.get(contextProjectId);
  if (!project || projectStore.resolveKind(project) !== 'project') return '';
  const siblings = siblingTitles(sessionStore, contextProjectId, session?.id ?? sessionId);
  const lines = [
    '## 현재 프로젝트',
    `이름: ${project.title}`,
    '이 프로젝트 맥락에 맞게 답변하세요.',
  ];
  if (siblings.length) {
    trailing.push(`같은 프로젝트의 다른 대화(제목만, 이 대화의 내용 아님): ${siblings.join(' / ')}`);
  }
  return lines.join('\n');
}

const SIBLING_TITLE_MAX = 40;
const SIBLING_MAX = 5;

/** Short titles only: another chat's opening message must not read as this chat's context. */
function siblingTitles(sessionStore: SessionStore, projectId: string, sessionId: string): string[] {
  return sessionStore
    .listByProject(projectId)
    .filter((s) => s.id !== sessionId)
    .slice(0, SIBLING_MAX)
    .map((s) => (s.title ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((t) => (t.length > SIBLING_TITLE_MAX ? `${t.slice(0, SIBLING_TITLE_MAX)}…` : t))
    // Keep recency selection, not volatile activity order, in the prompt.
    .sort();
}

function buildWorkspaceTreeContext(
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  sessionId: string,
  trailing: string[],
  focusMessage?: string,
): string {
  const contextProjectId = resolveSessionScopeProjectId(sessionStore, sessionId);
  if (!contextProjectId) return '';
  const project = projectStore.get(contextProjectId);
  if (!project) return '';
  const kind = projectStore.resolveKind(project);
  if (kind !== 'workspace_root' && kind !== 'folder') return '';

  // Same resolver as file access, so the location note and the real file scope cannot disagree.
  const root = resolveWorkspaceRootForSession(sessionStore, projectStore, sessionId);
  const locationRoot = projectStore.resolveWorkspaceRootForProject(contextProjectId);
  const siblings = siblingTitles(sessionStore, contextProjectId, sessionId);

  const parts: string[] = [
    root ? buildDevWorkspaceContext(root, {}, {
      tier: 'agent',
      includeRepoMap: true,
      repoMapMaxChars: promptLimit('repo_map'),
      focusMessage,
    }) : '',
  ];
  const breadcrumb = projectStore.pathLabel(contextProjectId);
  const location =
    kind === 'workspace_root'
      ? `작업 폴더「${project.title}」루트 아래 대화입니다.`
      : `작업 폴더 트리의「${breadcrumb}」폴더 아래 대화입니다.`;
  const meta = ['## 대화 위치', location, '이 작업 폴더 맥락에 맞게 답변하세요.'];
  if (root && locationRoot && path.resolve(root).toLowerCase() !== path.resolve(locationRoot).toLowerCase()) {
    meta.push(`AI가 보는 폴더: ${root} (대화 또는 폴더 설정에서 따로 지정한 범위로, 대화 위치의 작업 폴더와 다릅니다)`);
  }
  if (siblings.length) {
    trailing.push(`같은 위치의 다른 대화(제목만, 이 대화의 내용 아님): ${siblings.join(' / ')}`);
  }
  parts.unshift(meta.join('\n'));
  return parts.filter((p) => p.trim()).join('\n\n');
}

/**
 * Standing instructions pinned by the user in the 작업 panel. The conversation record is the
 * source; the request field is a one-update fallback for older UIs.
 */
export function buildPinnedInstructionsContext(
  req: ChatRequest | undefined,
  sessionStore?: SessionStore,
  sessionId?: string,
): string {
  if (req?.omit_pinned_instructions) return '';
  const stored = sessionStore && sessionId ? sessionStore.getPinnedInstructions(sessionId) : [];
  const items = stored.length ? stored : (req?.pinned_instructions ?? []);
  if (!items.length) return '';
  return [
    '## 사용자 고정 지침',
    '사용자가 이 작업 동안 계속 지키도록 고정한 지침이다. 최신 요청과 충돌하면 최신 요청을 따른다.',
    ...items.map((item) => `- ${item}`),
  ].join('\n');
}

export function buildWorkspaceContext(
  configPath: string,
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  req: ChatRequest | undefined,
  sessionId: string,
  mode: ChatMode,
): string {
  const focusMessage = typeof req?.message === 'string' ? req.message : undefined;
  const { turn, stable } = buildWorkspaceContextParts(
    configPath, sessionStore, projectStore, req, sessionId, mode, { focusMessage },
  );
  return [turn, stable].filter((p) => p).join('\n\n');
}

/**
 * Same content as buildWorkspaceContext, split for prompt caching:
 * - turn: request-scoped (pinned instructions, active editor file)
 * - stable: memory, document note, folder tree, repo map, conversation location —
 *   unchanged between questions, so the agent sends it once before history instead of
 *   replaying it with every earlier turn. Omit focusMessage to keep the repo map stable.
 */
export function buildWorkspaceContextParts(
  configPath: string,
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  req: ChatRequest | undefined,
  sessionId: string,
  mode: ChatMode,
  opts: { focusMessage?: string } = {},
): { turn: string; stable: string } {
  const editor = buildEditorContextSnippet(req?.editor_context);
  const turnParts: string[] = [];
  const pinned = buildPinnedInstructionsContext(req, sessionStore, sessionId);
  if (pinned) turnParts.push(pinned);
  if (editor) turnParts.push(editor);
  const turn = turnParts.join('\n\n');
  const parts: string[] = [];
  const focusMessage = opts.focusMessage;

  // User memory (알잘딱): always attach when present, regardless of workspace scope.
  const memoryCtx = buildUserMemoryContext(configPath, sessionStore, projectStore, sessionId);
  if (memoryCtx) parts.push(memoryCtx);
  const documentCtx = buildDocumentCollaborationContext(sessionStore, projectStore, sessionId);
  if (documentCtx) parts.push(documentCtx);

  if (!shouldAttachWorkspaceContext(configPath, sessionStore, projectStore, sessionId, mode)) {
    return { turn, stable: parts.join('\n\n') };
  }

  // Keep changing titles after file discovery, never in replayed Turn context.
  const trailing: string[] = [];
  const scope = resolveSessionContextScope(sessionStore, projectStore, sessionId);
  if (scope === 'general_project') {
    const projectCtx = buildProjectContext(sessionStore, projectStore, sessionId, trailing);
    if (projectCtx) parts.push(projectCtx);
  }
  const executionRoot = resolveWorkspaceRootForSession(sessionStore, projectStore, sessionId);
  if (scope !== 'workspace_tree' && executionRoot) {
    parts.push(buildDevWorkspaceContext(executionRoot, {}, { tier: 'agent', includeRepoMap: true, repoMapMaxChars: promptLimit('repo_map'), focusMessage }));
  }
  if (scope === 'workspace_tree') {
    const wsCtx = buildWorkspaceTreeContext(sessionStore, projectStore, sessionId, trailing, focusMessage);
    if (wsCtx) parts.push(wsCtx);
  }

  if (shouldAttachDevWorkspaceTree(configPath, sessionStore, projectStore, sessionId, mode)) {
    const root = loadUserOverrides(configPath).dev_workspace_root;
    const base = buildDevWorkspaceContext(root, {}, {
      tier: 'agent',
      includeRepoMap: true,
      repoMapMaxChars: promptLimit('repo_map'),
      focusMessage,
    });
    if (base.trim()) parts.push(base);
  }

  return { turn, stable: [...parts, ...trailing].join('\n\n') };
}
