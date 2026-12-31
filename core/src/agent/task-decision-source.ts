export type DecisionTurn = { userPosition: number; user: string; proposal?: string };
export type DecisionSource = DecisionTurn & { term: string };

const excerpt = (s: unknown): s is string => typeof s === 'string' && s.length <= 160 && !!s.trim();

// The position comes from the session, never from model arguments. Matching verifies
// quotation only, not the interpretation of the choice or permission to execute.
export function decisionSources(terms: string[], input: unknown, previous: DecisionSource[] = [], turn?: DecisionTurn, loading = false, report?: (message: string) => void): DecisionSource[] | null {
  const reject = (message: string) => { report?.(message); return null; };
  const byTerm = new Map(previous.filter(s => terms.includes(s.term)).map(s => [s.term, s]));
  if (input != null) {
    if (!Array.isArray(input) || input.length > terms.length) return reject('expected an array with at most one entry per term');
    const seen = new Set<string>();
    for (const row of input) {
      const field = `#${seen.size + 1}`;
      if (!row || !terms.includes(row.term)) return reject(`${field}.term must match an item in terms`);
      if (seen.has(row.term)) return reject(`${field}.term is duplicated`);
      if (!excerpt(row.user)) return reject(`${field}.user must be 1-160 nonblank characters`);
      seen.add(row.term);
      const { term, user } = row;
      const proposal = row.proposal === '' ? undefined : row.proposal;
      if (proposal != null && !excerpt(proposal)) return reject(`${field}.proposal must be a nonblank excerpt of at most 160 characters or omitted`);
      const userPosition = loading ? row.userPosition : turn?.userPosition;
      if (!Number.isSafeInteger(userPosition) || userPosition < 1) return reject('turn position unavailable');
      if (!loading && !turn?.user.includes(user)) return reject(`${field}.user must quote the current user exactly`);
      if (!loading && proposal && !turn?.proposal?.includes(proposal)) return reject(`${field}.proposal must quote the preceding assistant exactly`);
      byTerm.set(term, { term, userPosition, user, ...(proposal ? { proposal } : {}) });
    }
  }
  return terms.flatMap(term => byTerm.get(term) ?? []);
}
