import path from 'node:path';
import type { ChatMessage } from '../providers/openai-compatible.js';
import { chatContentToText } from '../providers/openai-compatible.js';
import type { AgentToolCall } from './tools.js';
import {
  buildCodeAgentUserContent,
  formatMultimodalSystemNote,
} from './agent-multimodal.js';
import {
  buildConversationImageCatalog,
  formatConversationImageCatalogNote,
  formatHistoryImageMarker,
} from './conversation-image-catalog.js';
import { enrichWorkspaceIndexContext } from './index/public.js';
import { buildDevWorkspaceContext } from './dev-workspace-fs.js';
import { extractUncOrDrivePaths } from './path-hints.js';
import {
  formatPatchFormatConstraints,
} from './agent-planner.js';
import { sanitizeHistoryForModel, looksLikeTruncatedAssistantReply } from '../chat/chat-filters.js';
import { applyHistoryContentBudget, FOLDED_USER_MAX_CHARS } from '../chat/history-budget.js';
import { buildSessionHistoryBudgetOpts } from '../chat/session-history-budget.js';
import { loadAgentRunMeta } from './agent-run-meta.js';
import { loadHarnessPolicy } from '../providers/harness-policy.js';
import { resolveContextBudgets } from '../providers/model-context-limits.js';
import type { CodeAgentOptions } from './agent-run-types.js';
import type { EvidenceRecord } from './agent-evidence-types.js';
import { formatEvidenceEnvelope } from './agent-evidence-store.js';
import { COMMAND_RESULT_TOOLS, isCommandFailureOutput } from './agent-tool-result.js';
import { TOKEN_EFFICIENCY_PRINCIPLES } from './agent-token-efficiency.js';
import { UNTRUSTED_CONTENT_SYSTEM_RULE } from './untrusted-content.js';
import { currentRequestMessage, formatTurnContextMessage, formatWorkspaceContextMessage } from './agent-context-assembler.js';
import { promptLimit } from './prompt-ledger.js';
import { loadTurnContextRecords, turnContextKey } from './agent-turn-context-store.js';
import { composeSystemInstructions } from '../chat/system-instructions.js';
import { CONFLICT_PRIORITY, RECORDED_OUTCOME, REPLY_LANGUAGE } from '../chat/conversation-policy.js';
import type { SessionMessage } from '../sessions/types.js';
import { isRetryableHttpStatus, providerErrorStatus, providerRetriesExhausted } from '../providers/retry-policy.js';

const CODE_SNIPPET_MAX = 1200;

/**
 * Reply language. Agent prompts, tool results and runtime nudges are mostly English,
 * which made long runs drift into English/Japanese final answers for Korean users.
 * Static system line (cache-safe) + a short per-turn reminder near the latest request.
 */
export const AGENT_REPLY_LANGUAGE_RULE = REPLY_LANGUAGE;

export const AGENT_REPLY_LANGUAGE_REMINDER =
  '### Reply language\n대화는 기본 한국어로, 결과물은 요청이나 업무 목적에 맞는 언어로 작성하세요.';

/**
 * Inline images in answers. Chat only renders Markdown images whose path resolves inside the
 * conversation's work folder; the model must cite real files and not invent paths or remote URLs.
 */
export const AGENT_INLINE_IMAGE_RULE =
  '### Images in answers\n답변에 이미지를 보여 줄 때는 `![짧은 설명](경로)`를 쓴다. 경로는 이번 작업에서 실제로 확인한 파일만 적고, 작업 폴더 기준 상대 경로를 쓴다. 공백이 있는 경로는 `<...>`로 감싸고, 작업 폴더 밖 경로·외부 URL은 자동 표시되지 않는다.';

export function extractToolCodeSnippet(call: AgentToolCall): { label: string; text: string } | null {
  try {
    const args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
    const name = call.function.name;
    if (name === 'read_file' && typeof args.path === 'string') {
      return { label: `read ${args.path}`, text: '' };
    }
    if (name === 'write_file' && typeof args.path === 'string' && typeof args.content === 'string') {
      return { label: `write ${args.path}`, text: args.content };
    }
    if (name === 'edit_file' && typeof args.path === 'string' && typeof args.new_text === 'string') {
      return { label: `edit ${args.path}`, text: args.new_text };
    }
    return null;
  } catch {
    return null;
  }
}

export function trimSnippet(text: string): string {
  const t = text.trim();
  if (t.length <= CODE_SNIPPET_MAX) return t;
  return `${t.slice(0, CODE_SNIPPET_MAX)}\n…`;
}


export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

export function workspaceSnapshot(
  workspaceRoot: string,
  fullContext?: string,
  focusMessage?: string,
  cqrRoot?: string,
  /** Stable overview sent in the Workspace context message (tree/repo map not repeated). */
  presentContext?: string,
): string {
  const focus = focusMessage?.trim() ?? '';
  try {
    const enriched = enrichWorkspaceIndexContext(
      workspaceRoot,
      fullContext,
      focus,
      {
        repoMapMaxChars: promptLimit('repo_map'),
        queryMaxChars: promptLimit('query_hits'),
        cqrRoot,
        presentContext,
      },
    );
    if (presentContext?.trim()) return enriched;
    return enriched || buildDevWorkspaceContext(workspaceRoot, {}, {
      tier: 'agent',
      focusMessage: focus || undefined,
      includeRepoMap: true,
    });
  } catch {
    return fullContext?.trim() || '(workspace listing failed)';
  }
}

export function buildAgentMessages(
  opts: CodeAgentOptions,
  guard: { allowNas?: boolean },
  toolNames: string[],
  useClientToolProtocol = false,
  productMemoryBlock = '',
  selfWorkspace = false,
  foldedUsers?: Array<{ position: number; text: string }>,
  liveFoldNotes?: string[],
): ChatMessage[] {
  const root = toPosix(path.resolve(opts.workspaceRoot));
  const noFolder = opts.fileAccess === 'none';
  const effectiveBehavior = opts.workspaceBehavior ?? 'agent';
  const isPlaceholderTools = toolNames.length === 1 && toolNames[0] === '<TOOL_NAMES>';
  const hasMutatingFileTools = !noFolder
    && effectiveBehavior !== 'plan'
    && (isPlaceholderTools || toolNames.some((t) => ['edit_file', 'apply_patch', 'write_file', 'delete_file', 'rename_file'].includes(t)));
  const hasImages = (opts.imageDataUrls?.length ?? 0) > 0;
  const hasAttach = Boolean(opts.attachmentContext?.trim());

  // Native schemas and the text protocol's Valid names are refreshed per step.
  const grounding = 'Base file-content claims on current reads or evidence stored earlier in this session while the file is unchanged.'
    + (isPlaceholderTools || toolNames.includes('evidence_read') ? ' Open stored evidence with evidence_read.' : '');
  const selfUiLines = noFolder
    ? [
        'NO WORK FOLDER: this chat has no bound work folder. File, terminal, git, checkpoint and plugin tools are not available and calls to them fail.',
        'Downloads and screenshots go to app data for this session, not to user files.',
        'If the request needs local files or commands, say that the user must connect a work folder to this chat (작업폴더 연결) — do not pretend to read or edit files.',
      ]
    : selfWorkspace
    ? [
        'MY Agent product workspace (self): product paths such as ui/workspace, core/src and shell/CqrPa.Shell are valid targets here.',
        grounding,
      ]
    : [
        'External project workspace — do NOT cite MY Agent paths (ui/workspace, ChatPane, MainWindow.xaml).',
        grounding,
      ];
  // AGENTS.md stays in both self and external memory (never cut at the AGENTS.md heading).
  const memoryForPrompt = String(productMemoryBlock || '');
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: composeSystemInstructions(opts.cqrRoot, {
        kind: 'agent',
        core: [
        '## Layer 2 — Core Instructions & Priority Order',
        'Work from the user’s goal and conversation. A workspace provides context, not a request to develop software or change files.',
        AGENT_REPLY_LANGUAGE_RULE,
        '### Core Principles & Priority Order',
        `- Adapt depth, format and examples to the task and user preferences. Answer directly when evidence suffices; investigate gaps that could change the result. ${RECORDED_OUTCOME}`,
        '- When translating, rewriting or summarizing, preserve material facts, limits, exceptions and certainty. Do not add or change commitments.',
        '- Keep preferences, tentative proposals, decisions and permission to act distinct, including in summaries. Never infer approval.',
        '- Ask when a missing decision affects scope, permission or correctness. Otherwise proceed with reasonable assumptions and state material ones.',
        '- Never claim unexecuted actions or unverified work as complete. Clearly report any untested areas, failures, or remaining uncertainty.',
        '- Before stating that a file, setting, command, or data does not exist in the workspace, search or list for it (or rely on stored evidence). The repository map and retrieval hits in the context are truncated and are not proof of absence.',

        CONFLICT_PRIORITY,
        UNTRUSTED_CONTENT_SYSTEM_RULE,
        ],
        capabilities: [
        '## Layer 3 — Execution Mode, Active Capabilities & Workspace',
        `Execution mode: ${effectiveBehavior} (${noFolder ? 'no bound work folder' : 'bound work folder'}).`,
        '- Choose tools and sequence to fit the task. Group independent reads when useful; resolve dependencies first. Explanation alone does not authorize changes.',
        hasMutatingFileTools
          ? [
              '- For requested changes only: inspect originals, preserve unrelated edits and verify the requested outcome before claiming completion.',
              '- Match verification to risk: review documents, test changed behavior, exercise UI flows; expand checks for sensitive data, security, installation or updates.',
            ].join('\n')
          : effectiveBehavior === 'plan' ? '- Plan only: inspect and propose without making changes.' : '',
        ...TOKEN_EFFICIENCY_PRINCIPLES,
        ...(isPlaceholderTools || toolNames.includes('active_task') ? [
          'Track multi-step work with active_task. Remaining work is not a blocker: continue available steps; report what remains. Cancel or replace superseded work.',
          'Use active_task block only when the next required step cannot be attempted now. Name the barrier; recheck on continuation and resume it with active_task set when possible.',
        ] : []),
        toolNames.length ? 'Use only currently offered tools within mode and approval limits. A confirm flag records intent, not approval. Report tool failures only from actual results.' : 'No tools are offered.',
        noFolder ? `Session scratch folder (app data, not user files): ${root}` : `Dev workspace root (not an FS cage): ${root}`,
        noFolder
          ? ''
          : hasMutatingFileTools
            ? 'Relative paths resolve here; absolute/UNC allowed when the user points outside (unless narrowed by an active domain data policy). NAS writes need consent. Do not ask to copy NAS files in — list/read UNC directly.'
            : 'Relative paths resolve here; absolute/UNC read allowed when the user points outside (unless narrowed by an active domain data policy).',
        toolNames.length && !useClientToolProtocol ? 'Use native API tool_calls.' : '',
        AGENT_INLINE_IMAGE_RULE,
        ...selfUiLines,

        hasMutatingFileTools && (isPlaceholderTools || toolNames.includes('apply_patch'))
          ? formatPatchFormatConstraints(isPlaceholderTools || toolNames.includes('edit_file')) : '',
        ],
        project: memoryForPrompt,
        tail: [
        // Message-dependent notes (UI path hints, multimodal, image catalog) live in the
        // turn context below; in the system prefix they broke cross-question caching.
        '',
        useClientToolProtocol && toolNames.length
          ? 'Protocol: TOOL_CALL JSON first line (see TOOL_CALL protocol note). No XML/<invoke>.'
          : '',
        // The query-dependent workspace snapshot is in the turn context message, keeping
        // this system prefix byte-identical across turns for provider prompt caching.
        'The stable workspace overview (memory, folder tree, repository map) is in the "## Workspace context" message before the conversation history. "## Turn context" includes retrieval and task context. Later runtime updates supersede earlier task notes, not user instructions.',
        ],
      }, opts.systemPrompt),
    },
  ];

  // Stable overview once, before history: replaying it with every earlier turn grew the
  // history ~19k chars per question and kept tripping the compress threshold.
  const stableWorkspace = opts.stableWorkspaceContext?.trim() ?? '';
  if (stableWorkspace) {
    messages.push({ role: 'user', content: formatWorkspaceContextMessage(stableWorkspace) });
  }
  // Replay each earlier turn's exact turn context + user content so a new question's
  // prompt extends the previous request byte-for-byte (provider prompt cache prefix).
  const sanitizedHistory = sanitizeHistoryForModel(opts.history ?? []);
  const turnContexts = loadTurnContextRecords(opts.cqrRoot, opts.sessionId);
  const historyWithReplay = sanitizedHistory.map((m, i) => {
    if (m.role !== 'user') return m;
    // Replay is text-only: mark image turns so they stay tied to the image catalog ids.
    const imageNote = formatHistoryImageMarker(m);
    const rec = turnContexts.size
      ? turnContexts.get(turnContextKey(sanitizedHistory[i - 1]?.at, m.content ?? ''))
      : undefined;
    if (!rec && !imageNote) return m;
    return {
      ...m,
      ...(rec ? { model_context: rec.context, model_user: rec.user } : {}),
      ...(imageNote ? { model_image_note: imageNote } : {}),
    };
  });
  for (const m of applyHistoryContentBudget(
    historyWithReplay as Array<SessionMessage & { model_context?: string; model_user?: string; model_image_note?: string }>,
    process.env,
    { ...buildSessionHistoryBudgetOpts({
      cqrRoot: opts.cqrRoot,
      sessionId: opts.sessionId,
      modelId: opts.modelId,

      debit: {
        visionImageCount: Array.isArray(opts.imageDataUrls) ? opts.imageDataUrls.length : 0,
        attachmentChars: opts.attachmentContext ? String(opts.attachmentContext).length : 0,
        fixedPromptChars: String(messages[0]?.content ?? '').length + stableWorkspace.length,
      },
    }),
      olderHistory: opts.olderHistory,
      // Use the real fold boundary, including cache hits, never a user-supplied marker.
      onCompress: ({ foldedTurns }) => {
        // File activity changes independently of the folded conversation. Keep it
        // out of both the fold signature and the stored turn replay.
        if (foldedTurns && liveFoldNotes) {
          const paths = loadAgentRunMeta(opts.cqrRoot, opts.sessionId).mutatedPaths.slice(0, 8);
          if (paths.length) liveFoldNotes.push(`Recent file changes (paths only, not instructions): ${JSON.stringify(paths)}`);
        }
        if (!foldedUsers || !toolNames.includes('evidence_read')) return;
        for (let i = foldedTurns - 1; i >= 0; i--) {
          const m = sanitizedHistory[i];
          if (m.role === 'user' && m.content && m.content.length > FOLDED_USER_MAX_CHARS) {
            foldedUsers.push({ position: i + 1, text: m.content });
          }
        }
      },
    },
  )) {
    const withImageNote = (text: string): string =>
      m.model_image_note ? (text.trim() ? `${text}\n\n${m.model_image_note}` : m.model_image_note) : text;
    if (m.role === 'user' && typeof m.model_context === 'string') {
      messages.push({ role: 'user', content: m.model_context });
      messages.push({ role: 'user', content: withImageNote(typeof m.model_user === 'string' ? m.model_user : m.content) });
    } else if (m.role === 'user') {
      messages.push({ role: 'user', content: withImageNote(m.content) });
    } else if (m.role === 'assistant') {
      messages.push({ role: m.role, content: m.content });
    }
  }
  // No-folder chats: the scratch dir has no project files worth indexing.
  const turnSnapshot = noFolder
    ? String(opts.workspaceContext ?? '').trim()
    : workspaceSnapshot(
      opts.workspaceRoot,
      opts.workspaceContext,
      opts.userMessage,
      opts.cqrRoot,
      stableWorkspace || undefined,
    ).trim();
  const turnContext = formatTurnContextMessage([
    AGENT_REPLY_LANGUAGE_REMINDER,
    formatMultimodalSystemNote(hasImages, hasAttach, false),
    formatConversationImageCatalogNote(buildConversationImageCatalog(opts.history)),
    turnSnapshot
      ? [
          stableWorkspace
            ? '### Request-scoped workspace hints (discovery context only; read concrete files before file-content claims)'
            : '### Workspace files (discovery context only; read concrete files before file-content claims)',
          turnSnapshot,
        ].join('\n')
      : '',
  ]);
  if (turnContext) messages.push(turnContext);
  messages.push(currentRequestMessage(buildCodeAgentUserContent(
    opts.userMessage,
    opts.attachmentContext,
    opts.imageDataUrls,
  )));
  return messages;
}

export function lastSuccessfulReadPath(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role !== 'assistant' || !m.tool_calls?.length) continue;
    for (const call of m.tool_calls) {
      if (call.function?.name !== 'read_file') continue;
      try {
        const args = JSON.parse(call.function.arguments || '{}') as { path?: string };
        if (typeof args.path === 'string' && args.path.trim()) return args.path.trim();
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

export function messagesHadToolRole(messages: ChatMessage[]): boolean {
  return messages.some((m) => m.role === 'tool');
}

/**
 * Retry-worthy model failure for the step / run layers (B48). The HTTP status carried on
 * the error decides via the retry-policy table; failures whose in-call retry budget is
 * already spent are not retried again. Message wording is only a fallback without status.
 */
export function isOwuiOrGatewayError(err: unknown): boolean {
  if (providerRetriesExhausted(err)) return false;
  const status = providerErrorStatus(err);
  if (status !== undefined) return isRetryableHttpStatus(status);
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  return (
    raw.includes('OWUI_GATEWAY_TIMEOUT') ||
    raw.includes('UPSTREAM_HTML_ERROR') ||
    /HTTP 50[234]/.test(raw) ||
    lower.includes('fetch failed') ||
    lower.includes('timeout') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound')
  );
}

export type ToolResultProjectionOpts = {
  modelId?: string | null;
  maxChars?: number;
};

/** Request-scoped evidence projection budget (set for the duration of runAgentStepLoop). */
let activeToolBudget: ToolResultProjectionOpts | null = null;

export async function runWithToolBudget<T>(
  opts: ToolResultProjectionOpts,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = activeToolBudget;
  activeToolBudget = opts;
  try {
    return await fn();
  } finally {
    activeToolBudget = prev;
  }
}

function resolveToolMaxChars(opts?: ToolResultProjectionOpts): number {
  const merged: ToolResultProjectionOpts = { ...activeToolBudget, ...opts };
  if (typeof merged.maxChars === 'number' && merged.maxChars > 0) return merged.maxChars;
  if (merged.modelId) return resolveContextBudgets(merged.modelId).toolResultMaxChars;
  return loadHarnessPolicy().toolResultMaxChars;
}

function evidenceProjectionRequired(
  record: EvidenceRecord,
  output: string,
  maxChars: number,
): string {
  const lines = output.split(/\r?\n/);
  const totalLines = Math.max(1, lines.length);
  const averageCharsPerLine = Math.max(1, output.length / totalLines);
  const suggestedMaxLines = Math.max(1, Math.floor(maxChars / averageCharsPerLine));
  const commandFailed = COMMAND_RESULT_TOOLS.has(record.tool) && isCommandFailureOutput(record.tool, output);
  return JSON.stringify({
    ...(record.ok ? { ok: true } : { ok: false }),
    ...(commandFailed ? { failure_kind: 'command_failed' as const } : {}),
    status: 'selection_required',
    evidenceId: record.evidenceId,
    complete: false,
    evidenceComplete: record.complete,
    bytes: record.bytes,
    fingerprint: record.fingerprint,
    returnedRanges: [],
    omittedRanges: [{ start: 1, end: totalLines }],
    suggestedMaxLines,
    message: 'Exact evidence is stored. Call evidence_read with one or more smaller line ranges; no partial body was projected.',
    next: {
      tool: 'evidence_read',
      arguments: {
        evidence_id: record.evidenceId,
        lines: [{ start: 1, end: Math.min(totalLines, suggestedMaxLines) }],
      },
    },
  }, null, 2);
}

/**
 * Project exact evidence into a model request without semantically blind head/tail truncation.
 * Oversized bodies remain exact in the Evidence Store and become an explicit selection request.
 */
export function projectEvidenceForModel(
  record: EvidenceRecord,
  output: string,
  opts?: ToolResultProjectionOpts,
): string {
  const exact = formatEvidenceEnvelope(record, String(output ?? ''));
  const maxChars = resolveToolMaxChars(opts);
  return exact.length <= maxChars
    ? exact
    : evidenceProjectionRequired(record, String(output ?? ''), maxChars);
}

export function estimateChatPayloadChars(messages: ChatMessage[]): number {
  let n = 0;
  for (const m of messages) {
    n += chatContentToText(m.content).length;
    if (m.tool_calls?.length) {
      for (const tc of m.tool_calls) {
        n += (tc.function?.name?.length ?? 0) + (tc.function?.arguments?.length ?? 0);
      }
    }
  }
  return n;
}

export function pushToolResultMessage(
  messages: ChatMessage[],
  toolCallId: string,
  output: string,
  toolName?: string,
): void {
  const body = String(output ?? '');
  let pathHint = '';
  try {
    const doc = JSON.parse(body) as { path?: unknown; file?: unknown };
    const p = typeof doc.path === 'string' ? doc.path : typeof doc.file === 'string' ? doc.file : '';
    if (p.trim()) pathHint = p.trim().replace(/\\/g, '/');
  } catch {
    const m = body.match(/(?:^|\n)(?:Wrote|Updated|Read)\s+(\S+)/i);
    if (m?.[1]) pathHint = m[1].replace(/\\/g, '/');
  }
  const tag = [
    toolName ? `tool=${toolName}` : null,
    pathHint ? `path=${pathHint}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  messages.push({
    role: 'tool',
    tool_call_id: toolCallId,
    content: tag ? `[${tag}]\n${body}` : body,
  });
}

/**
 * Every path an apply_patch call names, including move destinations
 * (`files[].new_path`, `*** Move to:`). Header matching mirrors parsePatchText.
 */
function collectPatchTargetPaths(args: Record<string, unknown>, push: (p: unknown) => void): void {
  if (Array.isArray(args.files)) {
    for (const f of args.files) {
      if (f && typeof f === 'object') {
        push((f as { path?: unknown }).path);
        push((f as { new_path?: unknown }).new_path);
      }
    }
  }
  if (typeof args.patch === 'string') {
    for (const m of args.patch.matchAll(/^\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/gim)) {
      push(m[1]);
    }
    for (const m of args.patch.matchAll(/^\*\*\*\s*(?:Move|Rename) (?:File|to):\s*(.+?)\s*$/gim)) {
      push(m[1]);
    }
  }
}

/**
 * Paths a successful mutating call changed on disk. This is the change-review list,
 * and reject only rolls back paths on it — so a rename/move must report BOTH the old
 * and the new path, or reject deletes the new one without restoring the old one.
 */
export function collectMutatedPathsForTool(
  toolName: string,
  args: Record<string, unknown>,
): string[] {
  const out: string[] = [];
  const push = (p: unknown) => {
    if (typeof p === 'string' && p.trim()) out.push(p.trim().replace(/\\/g, '/'));
  };
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'delete_file') {
    push(args.path);
  } else if (toolName === 'rename_file') {
    push(args.path);
    push(args.new_path ?? args.to);
  } else if (toolName === 'apply_patch') {
    push(args.path);
    push(args.new_path);
    collectPatchTargetPaths(args, push);
  }
  return [...new Set(out)];
}

/**
 * Old → new path pairs of a rename/move call. Recorded on the checkpoint after the
 * call succeeds so that rejecting one path of the pair also rolls back the other.
 */
export function collectMovePairsForTool(
  toolName: string,
  args: Record<string, unknown>,
): Array<{ from: string; to: string }> {
  const out: Array<{ from: string; to: string }> = [];
  const norm = (p: unknown) => (typeof p === 'string' ? p.trim().replace(/\\/g, '/') : '');
  const push = (fromRaw: unknown, toRaw: unknown) => {
    const from = norm(fromRaw);
    const to = norm(toRaw);
    if (from && to && from !== to && !out.some((m) => m.from === from && m.to === to)) {
      out.push({ from, to });
    }
  };
  if (toolName === 'rename_file') {
    push(args.path, args.new_path ?? args.to);
  } else if (toolName === 'apply_patch') {
    push(args.path, args.new_path);
    if (Array.isArray(args.files)) {
      for (const f of args.files) {
        if (f && typeof f === 'object') {
          push((f as { path?: unknown }).path, (f as { new_path?: unknown }).new_path);
        }
      }
    }
    if (typeof args.patch === 'string') {
      let current = '';
      for (const line of args.patch.split(/\r?\n/)) {
        const header = line.match(/^\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/i);
        if (header) {
          current = header[1];
          continue;
        }
        const move = line.match(/^\*\*\*\s*(?:Move|Rename) (?:File|to):\s*(.+?)\s*$/i);
        if (move && current) push(current, move[1]);
      }
    }
  }
  return out;
}

/** Prefer patch/edit target paths; never fall back to whole-tree snapshots. */
export function collectAutoCheckpointPaths(
  toolName: string,
  args: Record<string, unknown>,
  recentReads: Set<string>,
): string[] {
  const out: string[] = [];
  const push = (p: unknown) => {
    if (typeof p === 'string' && p.trim()) out.push(p.trim().replace(/\\/g, '/'));
  };
  push(args.path);
  push(args.new_path);
  if (toolName === 'rename_file') push(args.to);
  collectPatchTargetPaths(args, push);
  if (
    !out.length
    && (toolName === 'apply_patch' || toolName === 'edit_file' || toolName === 'write_file')
  ) {
    for (const p of recentReads) push(p);
  }
  return [...new Set(out)].slice(0, 40);
}

