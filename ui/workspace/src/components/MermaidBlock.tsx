import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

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

const ZOOM_MIN = 0.1;
const ZOOM_MAX = 8;
const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

/**
 * Full-screen diagram viewer. Zoom resizes the SVG itself (width/height), not a CSS scale,
 * so text stays vector-sharp at any zoom. Wheel = zoom at cursor, drag = pan, Esc = close.
 */
function MermaidViewer({ svg, onClose }: { svg: string; onClose: () => void }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const natural = useRef({ w: 800, h: 600 });
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 });
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(null);

  const fit = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const { w, h } = natural.current;
    const sw = stage.clientWidth, sh = stage.clientHeight;
    const zoom = clampZoom(Math.min((sw - 48) / w, (sh - 48) / h));
    setView({ zoom, x: (sw - w * zoom) / 2, y: (sh - h * zoom) / 2 });
  }, []);

  useLayoutEffect(() => {
    const el = boxRef.current?.querySelector('svg');
    if (el) {
      const vb = el.viewBox?.baseVal;
      const rect = el.getBoundingClientRect();
      natural.current = vb && vb.width > 0 && vb.height > 0
        ? { w: vb.width, h: vb.height }
        : { w: rect.width || 800, h: rect.height || 600 };
      el.removeAttribute('height');
      el.style.maxWidth = 'none';
      el.style.width = '100%';
      el.style.height = '100%';
      el.style.display = 'block';
    }
    fit();
  }, [svg, fit]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  // Native non-passive listener so preventDefault stops the page from scrolling.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = stage.getBoundingClientRect();
      const cx = e.clientX - r.left, cy = e.clientY - r.top;
      setView(v => {
        const zoom = clampZoom(v.zoom * Math.exp(-e.deltaY * 0.0015));
        const k = zoom / v.zoom;
        return { zoom, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k };
      });
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, []);

  const zoomBy = (factor: number) => {
    const stage = stageRef.current;
    const cx = (stage?.clientWidth ?? 0) / 2, cy = (stage?.clientHeight ?? 0) / 2;
    setView(v => {
      const zoom = clampZoom(v.zoom * factor);
      const k = zoom / v.zoom;
      return { zoom, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k };
    });
  };
  const actual = () => zoomBy(1 / view.zoom);

  return createPortal(
    <div className="mermaid-viewer" role="dialog" aria-modal="true" aria-label="도표 크게 보기">
      <div className="mermaid-viewer-bar">
        <span>도표 크게 보기 · 휠로 확대/축소, 끌어서 이동</span>
        <span className="mermaid-viewer-actions">
          <button type="button" onClick={() => zoomBy(1 / 1.25)} aria-label="축소">−</button>
          <span className="mermaid-viewer-zoom">{Math.round(view.zoom * 100)}%</span>
          <button type="button" onClick={() => zoomBy(1.25)} aria-label="확대">+</button>
          <button type="button" onClick={fit}>화면 맞춤</button>
          <button type="button" onClick={actual}>100%</button>
          <button type="button" onClick={onClose} aria-label="닫기">닫기 (Esc)</button>
        </span>
      </div>
      <div
        ref={stageRef}
        className={`mermaid-viewer-stage${drag.current ? ' is-dragging' : ''}`}
        onPointerDown={e => {
          if (e.button !== 0) return;
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          drag.current = { px: e.clientX, py: e.clientY, x: view.x, y: view.y };
        }}
        onPointerMove={e => {
          const d = drag.current;
          if (!d) return;
          setView(v => ({ ...v, x: d.x + e.clientX - d.px, y: d.y + e.clientY - d.py }));
        }}
        onPointerUp={() => { drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}
        onDoubleClick={fit}
      >
        <div
          ref={boxRef}
          className="mermaid-viewer-canvas"
          style={{
            width: natural.current.w * view.zoom,
            height: natural.current.h * view.zoom,
            transform: `translate(${view.x}px, ${view.y}px)`,
          }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>,
    document.body,
  );
}

export function MermaidBlock({ source, copyText }: { source: string; copyText: (text: string) => Promise<boolean> }) {
  const [state, setState] = useState<State>(() => {
    const cached = svgCache.get(cacheKey(source, currentTheme()));
    return cached !== undefined ? { kind: 'ok', svg: cached } : { kind: 'loading' };
  });
  const [showSource, setShowSource] = useState(false);
  const [copyStatus, setCopyStatus] = useState('복사');
  const [themeTick, setThemeTick] = useState(0);
  const [viewerOpen, setViewerOpen] = useState(false);
  const closeViewer = useCallback(() => setViewerOpen(false), []);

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
        {state.kind === 'ok' && <button type="button" onClick={() => setViewerOpen(true)}>크게 보기</button>}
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
        ? <div
            className="mermaid-block-svg is-zoomable"
            title="클릭하면 크게 봅니다"
            onClick={() => setViewerOpen(true)}
            dangerouslySetInnerHTML={{ __html: state.svg }}
          />
        : <div className="mermaid-block-loading">도표 그리는 중…</div>}
    {viewerOpen && state.kind === 'ok' && <MermaidViewer svg={state.svg} onClose={closeViewer} />}
  </section>;
}
