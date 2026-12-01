/**
 * `> [!NOTE] 제목` style callouts (GitHub/Obsidian compatible) for read-only rendering.
 * Rehype plugin: rewrites the marker into hast properties; never touches the source text.
 */

export const CALLOUT_LABELS: Record<string, string> = {
  note: '참고',
  tip: '팁',
  important: '중요',
  warning: '주의',
  caution: '경고',
  summary: '요약',
  fact: '확인된 사실',
  inference: '추론',
  unverified: '미확인',
};

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const MARKER = /^\[!([a-z]+)\][ \t]*([^\n]*)(?:\n|$)/i;

function firstElement(children: HastNode[] | undefined, tagName: string): HastNode | undefined {
  return children?.find(child => child.type === 'element' && child.tagName === tagName);
}

function applyCallout(node: HastNode): void {
  const paragraph = firstElement(node.children, 'p');
  const first = paragraph?.children?.[0];
  if (!paragraph || first?.type !== 'text' || typeof first.value !== 'string') return;
  const match = MARKER.exec(first.value);
  if (!match) return;
  const kind = match[1].toLowerCase();
  if (!(kind in CALLOUT_LABELS)) return;
  first.value = first.value.slice(match[0].length);
  // Drop a paragraph that only carried the marker line.
  const rest = paragraph.children ?? [];
  if (!first.value) rest.shift();
  if (rest[0]?.type === 'element' && rest[0].tagName === 'br') rest.shift();
  if (!rest.some(child => child.type !== 'text' || (child.value ?? '').trim())) {
    node.children = (node.children ?? []).filter(child => child !== paragraph);
  }
  node.properties = { ...node.properties, dataCallout: kind, dataCalloutTitle: match[2].trim() };
}

function walk(node: HastNode): void {
  if (node.type === 'element' && node.tagName === 'blockquote') applyCallout(node);
  node.children?.forEach(walk);
}

export function rehypeCallouts() {
  return (tree: HastNode) => { walk(tree); };
}
