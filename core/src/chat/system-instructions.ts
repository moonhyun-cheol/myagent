import { loadUserAgentsPromptBlock } from '../config/user-agents-store.js';
import { defaultChatSystemInstruction, workspaceSystemInstruction } from './chat-context.js';

type Profile =
  | { kind: 'agent'; core: string[]; capabilities: string[]; project?: string; tail: string[] }
  | { kind: 'chat' | 'dedicated'; workspace: boolean };

/** Select by call site, never by user text. Preserve the existing agent prefix bytes. */
export function composeSystemInstructions(root: string | undefined, profile: Profile, prompt?: string): string {
  const skill = prompt?.trim() ?? '';
  const personal = profile.kind === 'dedicated' ? '' : loadUserAgentsPromptBlock(root);
  if (profile.kind === 'agent') {
    return [personal, ...profile.core, ...profile.capabilities, profile.project,
      skill && `## Layer 3 — Active Skill & Reference Context\n${skill}`, ...profile.tail,
    ].filter(Boolean).join('\n');
  }
  // Dedicated callers can explicitly request workspace guidance without chat defaults.
  const context = [profile.workspace && workspaceSystemInstruction(), skill].filter(Boolean);
  if (profile.kind === 'dedicated') return context.join('\n\n');
  return [personal, defaultChatSystemInstruction(),
    context.length && '## Layer 3 — Workspace & Active Instructions', ...context,
  ].filter(Boolean).join('\n\n');
}
