const LANGUAGE_BY_EXTENSION = Object.freeze({
  '.js': 'JavaScript',
  '.jsx': 'JavaScript React',
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript React',
  '.py': 'Python',
  '.java': 'Java',
  '.go': 'Go',
  '.rs': 'Rust',
  '.cpp': 'C++',
  '.cs': 'C#',
  '.md': 'Markdown',
  '.json': 'JSON',
  '.css': 'CSS',
  '.html': 'HTML',
  '.sql': 'SQL',
  '.yaml': 'YAML',
  '.yml': 'YAML',
});

const EXCLUDED_DIRECTORIES = new Set([
  '.git', 'node_modules', 'dist', 'build', 'vendor', 'coverage',
  '.next', '.nuxt', '.output', 'target', '__pycache__', '.cache',
  '.venv', 'venv', 'env', 'generated',
]);

const EXCLUDED_FILENAMES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lock', 'bun.lockb', 'cargo.lock', 'go.sum', 'composer.lock',
  'poetry.lock', 'gemfile.lock', '.npmrc', '.pypirc', '.netrc',
]);

const SENSITIVE_NAME = /(?:^|[._-])(?:secret|secrets|credential|credentials|private[-_]?key|id_rsa)(?:[._-]|$)/i;
const GENERATED_NAME = /(?:\.min\.(?:js|css)|\.bundle\.(?:js|css)|\.generated\.|\.pb\.)/i;

function getExtension(fileName) {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(dot).toLowerCase() : '';
}

/** Classifies an untrusted Git tree entry without opening or executing it. */
export function classifyRepositoryFile(node) {
  if (!node) return { eligible: false, reason: 'not_a_file' };
  if (node.mode === '120000') return { eligible: false, reason: 'symbolic_link' };
  if (node.mode === '160000' || node.type === 'commit') return { eligible: false, reason: 'submodule' };
  if (node.type !== 'blob') return { eligible: false, reason: 'not_a_file' };

  const filePath = typeof node.path === 'string' ? node.path : '';
  if (!filePath || filePath.length > 1_024 || filePath.startsWith('/') || filePath.includes('\\')) {
    return { eligible: false, reason: 'invalid_path' };
  }
  const segments = filePath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return { eligible: false, reason: 'invalid_path' };
  }

  const fileName = segments.at(-1).toLowerCase();
  const lowerSegments = segments.map((segment) => segment.toLowerCase());
  if (lowerSegments.some((segment) => EXCLUDED_DIRECTORIES.has(segment))) {
    return { eligible: false, reason: 'generated_or_dependency_directory' };
  }
  if (fileName.startsWith('.env') || SENSITIVE_NAME.test(fileName)) {
    return { eligible: false, reason: 'sensitive_filename' };
  }
  if (EXCLUDED_FILENAMES.has(fileName)) {
    return { eligible: false, reason: 'dependency_lockfile' };
  }
  if (GENERATED_NAME.test(fileName)) {
    return { eligible: false, reason: 'generated_file' };
  }

  const extension = getExtension(fileName);
  const language = LANGUAGE_BY_EXTENSION[extension];
  if (!language) return { eligible: false, reason: 'unsupported_type' };

  return { eligible: true, extension, language };
}

export function isUtf8TextFile(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}
