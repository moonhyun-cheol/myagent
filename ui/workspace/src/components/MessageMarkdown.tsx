import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MermaidBlock } from './MermaidBlock';
import { CALLOUT_LABELS, rehypeCallouts } from '../lib/markdownCallouts';
import type { MarkdownImageResolution } from '../lib/chatImageSrc';
import './MessageMarkdown.css';

// Presentation only: never write parsed content back to the conversation or task ledger.
const plugins: NonNullable<React.ComponentProps<typeof ReactMarkdown>['remarkPlugins']> = [[remarkGfm, { singleTilde: false }]];
const rehypePlugins: NonNullable<React.ComponentProps<typeof ReactMarkdown>['rehypePlugins']> = [rehypeCallouts];
export function safeMarkdownUrl(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch { return ''; }
}
function transformMarkdownUrl(value: string): string {
  const trimmed = String(value || '').trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.startsWith('//')) return '';
  const http = safeMarkdownUrl(trimmed);
  if (http) return http;
  if (trimmed.startsWith('#')) return trimmed;
  // Windows absolute paths (`C:/...`) are how answers cite work-folder files. Keep them intact so
  // the image resolver can decide; links still drop them because `a` only accepts http(s).
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return trimmed;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  return '';
}

/** One inline image: shows the picture, and a retry instead of a dead icon when it cannot load. */
function ChatImage({
  src,
  alt,
  onOpen,
}: {
  src: string;
  alt: string;
  onOpen?: (src: string, alt: string) => unknown;
}) {
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setStatus('loading');
    setAttempt(0);
  }, [src]);
  if (status === 'error') {
    return (
      <span className="message-image-failed" role="group" aria-label={`이미지: ${alt || '설명 없음'}`}>
        <span>[이미지: {alt || '설명 없음'} · 불러오지 못했습니다]</span>
        <button
          type="button"
          onClick={() => {
            setStatus('loading');
            setAttempt((n) => n + 1);
          }}
        >
          다시 시도
        </button>
      </span>
    );
  }
  const image = (
    <img
      key={attempt}
      src={src}
      alt={alt}
      loading="lazy"
      onLoad={() => setStatus('ok')}
      onError={() => setStatus('error')}
    />
  );
  if (!onOpen) return <span className="chat-image">{image}</span>;
  return (
    <button
      type="button"
      className="chat-image chat-image-button"
      title="크게 보기"
      aria-label={`이미지 크게 보기: ${alt || '설명 없음'}`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpen(src, alt);
      }}
    >
      {image}
    </button>
  );
}
function flattenNodeText(children: ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(flattenNodeText).join('');
  if (children && typeof children === 'object' && 'props' in children) {
    return flattenNodeText((children as { props?: { children?: ReactNode } }).props?.children);
  }
  return '';
}
export function slugifyMarkdownHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}
function parseRelativeMarkdownLink(rawHref: string): { path: string; anchor: string } | null {
  if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('/') || rawHref.startsWith('//')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawHref) || /[\u0000-\u001f\u007f\\]/.test(rawHref)) return null;
  const [rawPath, rawAnchor = ''] = rawHref.split('#');
  try {
    const decodedPath = decodeURIComponent(rawPath).trim();
    const decodedAnchor = decodeURIComponent(rawAnchor).trim();
    if (!/\.(?:md|markdown)$/i.test(decodedPath)) return null;
    return { path: decodedPath, anchor: decodedAnchor };
  } catch {
    return null;
  }
}
const INLINE_DOC_PATH_RE = /^(?:[A-Za-z0-9._\uAC00-\uD7A3-]+\/)*[A-Za-z0-9._\uAC00-\uD7A3-]+\.(?:md|markdown)$/i;

function CodeBlock({ text, language, copyText }: { text: string; language: string; copyText: (text: string) => Promise<boolean> }) {
  const [status, setStatus] = useState('복사');
  return <section className="message-code-block" aria-label="코드 블록">
    <header><span>{language || 'text'}</span><button type="button" aria-label="코드 블록 복사" onClick={async () => {
      try { setStatus(await copyText(text) ? '복사됨' : '복사 실패 · 재시도'); }
      catch { setStatus('복사 실패 · 재시도'); }
    }}>{status}</button></header>
    <pre><code>{text}</code></pre>
  </section>;
}
export const MessageMarkdown = memo(function MessageMarkdown({
  text,
  onOpenUrl,
  copyText,
  onOpenDocumentPath,
  resolveImageSrc,
  onOpenImage,
  enableHeadingIds,
}: {
  text: string;
  onOpenUrl: (url: string) => unknown;
  copyText: (text: string) => Promise<boolean>;
  onOpenDocumentPath?: (relPath: string, anchor?: string) => unknown;
  resolveImageSrc?: (src: string) => MarkdownImageResolution;
  onOpenImage?: (src: string, alt: string) => unknown;
  enableHeadingIds?: boolean;
}) {
  // Callers often pass inline callbacks. Keep the component map identity stable so a parent
  // re-render does not hand react-markdown new `pre` types and remount every code/mermaid block
  // (that remount loop reset diagrams to "그리는 중" and made the page flicker).
  const rootRef = useRef<HTMLDivElement>(null);
  const openUrlRef = useRef(onOpenUrl);
  const copyTextRef = useRef(copyText);
  const openDocRef = useRef(onOpenDocumentPath);
  const resolveImageRef = useRef(resolveImageSrc);
  const openImageRef = useRef(onOpenImage);
  const headingIdsRef = useRef(enableHeadingIds);
  const slugCountsRef = useRef<Map<string, number>>(new Map());
  openUrlRef.current = onOpenUrl;
  copyTextRef.current = copyText;
  openDocRef.current = onOpenDocumentPath;
  resolveImageRef.current = resolveImageSrc;
  openImageRef.current = onOpenImage;
  headingIdsRef.current = enableHeadingIds;
  slugCountsRef.current = new Map();

  const components = useMemo<NonNullable<React.ComponentProps<typeof ReactMarkdown>['components']>>(() => {
    const copy = (value: string) => copyTextRef.current(value);
    const nextHeadingId = (children: ReactNode): string | undefined => {
      if (!headingIdsRef.current) return undefined;
      const base = slugifyMarkdownHeading(flattenNodeText(children));
      if (!base) return undefined;
      const seen = slugCountsRef.current.get(base) ?? 0;
      slugCountsRef.current.set(base, seen + 1);
      return seen === 0 ? base : `${base}-${seen}`;
    };
    return {
      h1({ children }) { return <h1 id={nextHeadingId(children)}>{children}</h1>; },
      h2({ children }) { return <h2 id={nextHeadingId(children)}>{children}</h2>; },
      h3({ children }) { return <h3 id={nextHeadingId(children)}>{children}</h3>; },
      h4({ children }) { return <h4 id={nextHeadingId(children)}>{children}</h4>; },
      h5({ children }) { return <h5 id={nextHeadingId(children)}>{children}</h5>; },
      h6({ children }) { return <h6 id={nextHeadingId(children)}>{children}</h6>; },
      pre({ node, children }) {
        const code = node?.children.find(child => child.type === 'element' && child.tagName === 'code');
        if (!code || code.type !== 'element') return <pre>{children}</pre>;
        const value = code.children.map(child => child.type === 'text' ? child.value : '').join('');
        const classes = code.properties.className;
        const language = (Array.isArray(classes) ? classes : []).map(String).find(value => value.startsWith('language-'))?.slice(9) || '';
        // HAST adds one terminal newline; remove only that renderer-added delimiter.
        const source = value.replace(/\n$/, '');
        if (language.toLowerCase() === 'mermaid') return <MermaidBlock source={source} copyText={copy} />;
        return <CodeBlock text={source} language={language} copyText={copy} />;
      },
      code({ className, children }) {
        const inlineText = flattenNodeText(children).trim();
        if (!className && openDocRef.current && INLINE_DOC_PATH_RE.test(inlineText)) {
          return (
            <code
              role="button"
              tabIndex={0}
              title={`문서 열기: ${inlineText}`}
              className="cursor-pointer underline decoration-accent/50 hover:text-accent"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                openDocRef.current?.(inlineText);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  event.stopPropagation();
                  openDocRef.current?.(inlineText);
                }
              }}
            >
              {children}
            </code>
          );
        }
        return <code className={className}>{children}</code>;
      },
      blockquote({ node, children }) {
        const kind = typeof node?.properties?.dataCallout === 'string' ? node.properties.dataCallout : '';
        if (!kind) return <blockquote>{children}</blockquote>;
        const title = typeof node?.properties?.dataCalloutTitle === 'string' ? node.properties.dataCalloutTitle : '';
        return <aside className={`md-callout md-callout--${kind}`} role="note">
          <div className="md-callout-title"><span className="md-callout-kind">{CALLOUT_LABELS[kind] || kind}</span>{title && <span>{title}</span>}</div>
          <div className="md-callout-body">{children}</div>
        </aside>;
      },
      a({ href, children }) {
        const rawHref = String(href || '');
        const url = safeMarkdownUrl(rawHref);
        if (url) {
          return <a href={url} onClick={event => { event.preventDefault(); event.stopPropagation(); openUrlRef.current(url); }}>{children}</a>;
        }
        if (rawHref.startsWith('#') && headingIdsRef.current) {
          return (
            <a
              href={rawHref}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                const rawTarget = rawHref.slice(1);
                let targetId = rawTarget;
                try { targetId = decodeURIComponent(rawTarget); } catch { /* keep raw */ }
                const container = rootRef.current;
                if (!container || !targetId) return;
                const normalized = slugifyMarkdownHeading(targetId);
                const el =
                  container.querySelector(`[id="${CSS.escape(targetId)}"]`) ??
                  (normalized ? container.querySelector(`[id="${CSS.escape(normalized)}"]`) : null);
                el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
            >
              {children}
            </a>
          );
        }
        const docTarget = openDocRef.current ? parseRelativeMarkdownLink(rawHref) : null;
        if (docTarget && openDocRef.current) {
          return (
            <a
              href={rawHref}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                openDocRef.current?.(docTarget.path, docTarget.anchor || undefined);
              }}
            >
              {children}
            </a>
          );
        }
        return <span>{children}</span>;
      },
      img({ src, alt }) {
        const resolver = resolveImageRef.current;
        const resolved = src && resolver ? resolver(String(src)) : null;
        const url = resolved && resolved.src ? resolved.src : '';
        if (!url) {
          const reason = (resolved && 'message' in resolved && resolved.message) || '자동 로딩 안 함';
          return <span className="message-image-label">[이미지: {alt || '설명 없음'} · {reason}]</span>;
        }
        const open = openImageRef.current;
        return (
          <ChatImage
            src={url}
            alt={alt || ''}
            onOpen={open ? (imageSrc, imageAlt) => open(imageSrc, imageAlt) : undefined}
          />
        );
      },
      table({ children }) { return <div className="message-table-scroll"><table>{children}</table></div>; },
      input({ checked }) { return <input type="checkbox" checked={checked ?? false} disabled readOnly aria-label="표시용 체크리스트" />; },
    };
  }, []);
  return <div ref={rootRef} className="message-markdown">
    <ReactMarkdown remarkPlugins={plugins} rehypePlugins={rehypePlugins} skipHtml urlTransform={transformMarkdownUrl} components={components}>{text}</ReactMarkdown>
  </div>;
});
