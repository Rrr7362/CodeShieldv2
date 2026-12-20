import { extname } from 'node:path';

const LANGUAGES = Object.freeze({
  '.js': 'JavaScript', '.jsx': 'JavaScript React', '.ts': 'TypeScript', '.tsx': 'TypeScript React',
  '.py': 'Python', '.java': 'Java', '.go': 'Go', '.rs': 'Rust', '.cpp': 'C++', '.cs': 'C#',
  '.md': 'Markdown', '.json': 'JSON', '.css': 'CSS', '.html': 'HTML', '.sql': 'SQL',
  '.yaml': 'YAML', '.yml': 'YAML',
});

/** Returns the same human-readable language label used during GitHub file discovery. */
export function detectLanguage(filePath) {
  return LANGUAGES[extname(String(filePath || '')).toLowerCase()] || 'Text';
}

export function isJavaScriptLanguage(language) {
  return ['JavaScript', 'JavaScript React', 'TypeScript', 'TypeScript React'].includes(language);
}

export function isMarkdownLanguage(language, filePath = '') {
  return language === 'Markdown' || extname(String(filePath)).toLowerCase() === '.md';
}
