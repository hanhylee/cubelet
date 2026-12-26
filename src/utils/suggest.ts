function editDistance(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  const prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  const curr = new Array<number>(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= right.length; j++) {
      prev[j] = curr[j]!;
    }
  }
  return prev[right.length]!;
}

/**
 * Computes up to `limit` close identifier suggestions using case-insensitive
 * Levenshtein distance so callers (and AI agents) can recover from typos in 1 turn.
 */
export function suggestIdentifiers(
  target: string,
  candidates: readonly string[],
  limit = 3,
): string[] {
  const clean = target.trim();
  if (!clean || limit <= 0) return [];
  const maxDist = Math.min(3, Math.max(1, Math.ceil(clean.length / 2)));
  return [...new Set(candidates)]
    .filter((candidate) => candidate !== clean)
    .map((candidate) => ({
      candidate,
      dist: editDistance(clean, candidate),
    }))
    .filter((entry) => entry.dist <= maxDist)
    .sort((a, b) => a.dist - b.dist || a.candidate.localeCompare(b.candidate))
    .slice(0, limit)
    .map((entry) => entry.candidate);
}
