// A deterministic, dependency-free estimate. Unicode identifiers and punctuation
// count as tokens so estimates remain conservative for code and non-English text.
const TOKEN_PATTERN = /[\p{L}\p{N}_]+|[^\s]/gu;

export function countTokens(value) {
  if (!value) return 0;
  return [...String(value).matchAll(TOKEN_PATTERN)].length;
}

export function takeTokenWindow(value, tokenLimit) {
  const text = String(value || '');
  if (tokenLimit <= 0 || !text) return { text: '', end: 0 };
  const matches = [...text.matchAll(TOKEN_PATTERN)];
  if (matches.length <= tokenLimit) return { text, end: text.length };
  const last = matches[tokenLimit - 1];
  const end = last.index + last[0].length;
  return { text: text.slice(0, end), end };
}
