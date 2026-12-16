export type DecisionTurn = { userPosition: number; user: string; proposal?: string };
export type DecisionSource = DecisionTurn & { term: string };

const excerpt = (s: unknown): s is string => typeof s === 'string' && s.length <= 160 && !!s.trim();

// The position comes from the session, never from model arguments. Matching verifies
// quotation only, not the interpretation of the choice or permission to execute.
export function decisionSources(terms: string[], input: unknown, previous: DecisionSource[] = [], turn?: DecisionTurn, loading = false): DecisionSource[] | null {
  const byTerm = new Map(previous.filter(s => terms.includes(s.term)).map(s => [s.term, s]));
  if (input != null) {
    if (!Array.isArray(input) || input.length > terms.length) return null;
    const seen = new Set<string>();
    for (const row of input) {
      if (!row || !terms.includes(row.term) || seen.has(row.term) || !excerpt(row.user)) return null;
      seen.add(row.term);
      const { term, user } = row;
      const proposal = row.proposal === '' ? undefined : row.proposal;
      if (proposal != null && !excerpt(proposal)) return null;
      const userPosition = loading ? row.userPosition : turn?.userPosition;
      if (!Number.isSafeInteger(userPosition) || userPosition < 1) return null;
      if (!loading && (!turn?.user.includes(user) || (proposal && !turn.proposal?.includes(proposal)))) return null;
      byTerm.set(term, { term, userPosition, user, ...(proposal ? { proposal } : {}) });
    }
  }
  return terms.flatMap(term => byTerm.get(term) ?? []);
}