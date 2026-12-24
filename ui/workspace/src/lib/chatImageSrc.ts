/**
 * Chat inline image resolution.
 *
 * Chat answers reference images with Markdown (`![..](path)`). The model writes whatever path it
 * used while working — a work-folder relative path, an absolute Windows path inside that folder,
 * or an app URL such as `/outputs/...`. Only files the app may serve are turned into a URL:
 * anything outside the conversation's work folder, and every remote URL, stays blocked so an
 * answer cannot make the UI fetch arbitrary files or trackers.
 */
import { buildWorkspaceRawUrl } from './mediaUrl';

export type MarkdownImageResolution = { src: string } | { src: null; message?: string };

export interface ChatImageContext {
  /** Work folder bound to the conversation (posix or Windows separators). */
  filesRoot?: string | null;
  /** Conversation id — forwarded so `/fs/workspace-raw` and `/attachments` resolve the right root. */
  sessionId?: string | null;
}

export const CHAT_IMAGE_MESSAGES = {
  empty: '자동 로딩 안 함',
  unsupported: '표시할 수 없는 형식입니다.',
  remote: '외부 이미지 주소는 자동으로 불러오지 않습니다.',
  noWorkspace: '작업 폴더를 연결하면 이미지를 표시합니다.',
  outside: '작업 폴더 밖의 이미지는 표시하지 않습니다.',
} as const;

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:\//;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;

function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

function decodeIfEncoded(value: string): string {
  return /%[0-9a-f]{2}/i.test(value) ? (() => { try { return decodeURIComponent(value); } catch { return value; } })() : value;
}

/** Returns the work-folder relative path, or null when the path is outside the folder. */
export function relativeToWorkspaceRoot(absPath: string, filesRoot: string | null | undefined): string | null {
  const root = toPosix(String(filesRoot || '').trim()).replace(/\/+$/, '');
  if (!root) return null;
  const target = toPosix(absPath).trim();
  const lowerRoot = root.toLowerCase();
  const lowerTarget = target.toLowerCase();
  const prefix = lowerTarget.startsWith(lowerRoot) && target[root.length] === '/'
    ? root.length + 1
    : -1;
  if (prefix < 0) return null;
  return normalizeRelativePath(target.slice(prefix));
}

/** Collapse `.`/`..`; returns null when the path would leave the work folder. */
export function normalizeRelativePath(value: string): string | null {
  const parts: string[] = [];
  for (const seg of toPosix(value).trim().split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.length > 0 ? parts.join('/') : null;
}

function workspaceImageUrl(relPath: string, ctx: ChatImageContext): MarkdownImageResolution {
  if (!IMAGE_EXT_RE.test(relPath)) return { src: null, message: CHAT_IMAGE_MESSAGES.unsupported };
  if (!String(ctx.filesRoot || '').trim()) return { src: null, message: CHAT_IMAGE_MESSAGES.noWorkspace };
  return { src: buildWorkspaceRawUrl(relPath, ctx.sessionId) };
}

export function resolveChatImageSrc(rawSrc: string, ctx: ChatImageContext = {}): MarkdownImageResolution {
  let value = String(rawSrc || '').trim();
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  if (!value) return { src: null, message: CHAT_IMAGE_MESSAGES.empty };
  if (/[\u0000-\u001f\u007f]/.test(value)) return { src: null, message: CHAT_IMAGE_MESSAGES.unsupported };

  const lowered = value.toLowerCase();
  if (lowered.startsWith('data:')) return { src: null, message: CHAT_IMAGE_MESSAGES.remote };
  if (/^(https?:)?\/\//.test(lowered)) return { src: null, message: CHAT_IMAGE_MESSAGES.remote };
  if (lowered.startsWith('file://')) value = value.slice('file://'.length);

  const posix = toPosix(decodeIfEncoded(value));

  if (WINDOWS_DRIVE_RE.test(posix)) {
    const rel = relativeToWorkspaceRoot(posix, ctx.filesRoot);
    if (rel) return workspaceImageUrl(rel, ctx);
    return { src: null, message: CHAT_IMAGE_MESSAGES.outside };
  }
  if (/^\/\/[^/]/.test(posix)) {
    // UNC share — never auto-loaded from an answer.
    return { src: null, message: CHAT_IMAGE_MESSAGES.outside };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(posix)) return { src: null, message: CHAT_IMAGE_MESSAGES.unsupported };

  if (posix.startsWith('/')) {
    if (/^\/attachments\/[^/]+$/.test(posix)) {
      const sessionId = String(ctx.sessionId || '').trim();
      return { src: sessionId ? `${posix}?session=${encodeURIComponent(sessionId)}` : posix };
    }
    if (/^\/fs\/workspace-raw\?/.test(posix)) {
      // Re-check the path and use this conversation: a hand-written URL must not skip the folder rule.
      const inner = new URLSearchParams(value.slice(value.indexOf('?') + 1)).get('path') || '';
      if (inner.startsWith('/')) return { src: null, message: CHAT_IMAGE_MESSAGES.outside };
      return resolveChatImageSrc(inner, ctx);
    }
    if (/^\/outputs\/(images|browser|web)\//.test(posix)) return { src: posix };
    return { src: null, message: CHAT_IMAGE_MESSAGES.outside };
  }

  const rel = normalizeRelativePath(posix);
  if (!rel) return { src: null, message: CHAT_IMAGE_MESSAGES.outside };
  return workspaceImageUrl(rel, ctx);
}
