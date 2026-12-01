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

function renderMermaidSvg(source: string): Promise<string> {
  const job = renderQueue.then(async () => {
    const mermaid = await loadMermaid();
    // strict: no click handlers / raw HTML labels; output SVG is sanitized by mermaid.
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: currentTheme(), fontFamily: 'inherit' });
    await mermaid.parse(source);
    const id = `myagent-mermaid-${++renderSeq}`;
    try {
      const { svg } = await mermaid.render(id, source);
      return svg;
    } finally {
      // A failed render can leave a temporary node in <body>.
      document.getElementById(id)?.remove();
      document.getElementById(`d${id}`)?.remove();
    }
  });
  renderQueue = job.catch(() => undefined);
  return job;
}

type State = { kind: 'loading' } | { kind: 'ok'; svg: string } | { kind: 'error'; message: string };

export function MermaidBlock({ source, copyText }: { source: string; copyText: (text: string) => Promise<boolean> }) {
  const [state, setState] = useState<State>({ kind: 'loading' });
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
