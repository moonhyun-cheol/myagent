import { useEffect, useState } from 'react';

// Mermaid is large: load it only when a ```mermaid block is actually shown.
type MermaidApi = typeof import('mermaid')['default'];
let mermaidLoad: Promise<MermaidApi> | null = null;
function loadMermaid(): Promise<MermaidApi> {
  mermaidLoad ??= import('mermaid').then(mod => mod.default).catch(error => {
    mermaidLoad = null;
    throw error;
  });
  return mermaidLoad;
}

// mermaid.render is not re-entrant; serialize renders across all blocks.
let renderQueue: Promise<unknown> = Promise.resolve();
let renderSeq = 0;

function currentTheme(): 'dark' | 'default' {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'default';
}

// Rendered SVG cache: a remounted block shows its diagram at once instead of "그리는 중".
const svgCache = new Map<string, string>();
const SVG_CACHE_MAX = 64;
function cacheKey(source: string, theme: string): string { return `${theme}\u0000${source}`; }

// mermaid measures text in a temporary node. Without a container it appends that node to
// <body>, which briefly adds a page scrollbar and shifts the whole layout. Measure off-screen.
function measureHost(): HTMLElement {
  let host = document.getElementById('myagent-mermaid-measure');
  if (!host) {
    host = document.createElement('div');
    host.id = 'myagent-mermaid-measure';
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;left:-100000px;top:0;width:1200px;height:0;overflow:hidden;visibility:hidden;pointer-events:none;contain:strict;';
    document.body.appendChild(host);
  }
  return host;
}

function renderMermaidSvg(source: string): Promise<string> {
  const theme = currentTheme();
  const key = cacheKey(source, theme);
  const cached = svgCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const job = renderQueue.then(async () => {
    const mermaid = await loadMermaid();
    // strict: no click handlers / raw HTML labels; output SVG is sanitized by mermaid.
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, fontFamily: 'inherit' });
    await mermaid.parse(source);
    const id = `myagent-mermaid-${++renderSeq}`;
    const host = measureHost();
    try {
      const { svg } = await mermaid.render(id, source, host);
      if (svgCache.size >= SVG_CACHE_MAX) svgCache.delete(svgCache.keys().next().value as string);
      svgCache.set(key, svg);
      return svg;
    } finally {
      // A failed render can leave a temporary node behind.
      document.getElementById(id)?.remove();
      document.getElementById(`d${id}`)?.remove();
      host.replaceChildren();
    }
  });
  renderQueue = job.catch(() => undefined);
  return job;
}

type State = { kind: 'loading' } | { kind: 'ok'; svg: string } | { kind: 'error'; message: string };

export function MermaidBlock({ source, copyText }: { source: string; copyText: (text: string) => Promise<boolean> }) {
  const [state, setState] = useState<State>(() => {
    const cached = svgCache.get(cacheKey(source, currentTheme()));
    return cached !== undefined ? { kind: 'ok', svg: cached } : { kind: 'loading' };
  });
  const [showSource, setShowSource] = useState(false);
  const [copyStatus, setCopyStatus] = useState('복사');
  const [themeTick, setThemeTick] = useState(0);

  useEffect(() => {
    const observer = new MutationObserver(() => setThemeTick(tick => tick + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Debounce: chat answers stream in and half-written diagrams would flicker errors.
    const timer = window.setTimeout(() => {
      renderMermaidSvg(source).then(
        svg => { if (!cancelled) setState({ kind: 'ok', svg }); },
        error => { if (!cancelled) setState({ kind: 'error', message: error instanceof Error ? error.message : String(error) }); },
      );
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [source, themeTick]);

  const failed = state.kind === 'error';
  return <section className="message-code-block mermaid-block" aria-label="Mermaid 도표">
    <header>
      <span>mermaid{failed ? ' · 그리기 실패, 원문 표시' : ''}</span>
      <span className="mermaid-block-actions">
        {!failed && <button type="button" aria-pressed={showSource} onClick={() => setShowSource(v => !v)}>{showSource ? '도표 보기' : '원문 보기'}</button>}
        <button type="button" aria-label="도표 원문 복사" onClick={async () => {
          try { setCopyStatus(await copyText(source) ? '복사됨' : '복사 실패 · 재시도'); }
          catch { setCopyStatus('복사 실패 · 재시도'); }
        }}>{copyStatus}</button>
      </span>
    </header>
    {failed || showSource
      ? <>
          {failed && <p className="mermaid-block-error">{state.message.split('\n')[0]}</p>}
          <pre><code>{source}</code></pre>
        </>
      : state.kind === 'ok'
        ? <div className="mermaid-block-svg" dangerouslySetInnerHTML={{ __html: state.svg }} />
        : <div className="mermaid-block-loading">도표 그리는 중…</div>}
  </section>;
}
