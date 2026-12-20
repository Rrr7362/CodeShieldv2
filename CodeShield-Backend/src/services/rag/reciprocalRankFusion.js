function getId(result) {
  return result?.chunkId || result?.id || null;
}

/** Merge ranked lists with RRF. Each list's first item has rank one. */
export function reciprocalRankFusion(rankedLists, { k = 60, weights = {} } = {}) {
  if (!Number.isFinite(k) || k <= 0) throw new TypeError('RRF k must be a positive finite number.');
  const merged = new Map();
  for (const [source, results] of Object.entries(rankedLists || {})) {
    if (!Array.isArray(results)) continue;
    const weight = weights[source] ?? 1;
    if (!Number.isFinite(weight) || weight < 0) throw new TypeError('RRF weights must be finite non-negative numbers.');
    results.forEach((result, index) => {
      const id = getId(result);
      if (!id) return;
      const rank = index + 1;
      const current = merged.get(id) || { ...result, chunkId: id, rrfScore: 0, ranks: {} };
      current.rrfScore += weight / (k + rank);
      current.ranks[source] = rank;
      // Keep metadata from whichever retriever provided it.
      for (const [key, value] of Object.entries(result)) {
        if (current[key] == null && value != null) current[key] = value;
      }
      merged.set(id, current);
    });
  }
  return [...merged.values()]
    .map((result) => ({
      ...result,
      semanticRank: result.ranks.semantic ?? null,
      keywordRank: result.ranks.keyword ?? null,
    }))
    .sort((left, right) => right.rrfScore - left.rrfScore
      || Math.min(...Object.values(left.ranks)) - Math.min(...Object.values(right.ranks))
      || String(left.chunkId).localeCompare(String(right.chunkId)));
}

export function reduceOverlappingChunks(results, overlapRatio = 0.6) {
  const selected = [];
  for (const candidate of results) {
    const duplicate = selected.some((existing) => {
      if (existing.filePath !== candidate.filePath) return false;
      const overlap = Math.max(0, Math.min(existing.endLine, candidate.endLine) - Math.max(existing.startLine, candidate.startLine) + 1);
      const shorter = Math.max(1, Math.min(
        existing.endLine - existing.startLine + 1,
        candidate.endLine - candidate.startLine + 1,
      ));
      return overlap / shorter >= overlapRatio;
    });
    if (!duplicate) selected.push(candidate);
  }
  return selected;
}

export function selectDiverseResults(results, { limit = 8, maxPerFile = 2 } = {}) {
  const selected = [];
  const deferred = [];
  const counts = new Map();
  for (const result of results) {
    const key = result.filePath || '';
    if ((counts.get(key) || 0) >= maxPerFile) deferred.push(result);
    else {
      selected.push(result);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    if (selected.length >= limit) return selected;
  }
  return [...selected, ...deferred].slice(0, limit);
}
