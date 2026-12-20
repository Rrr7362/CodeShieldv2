import { describe, expect, it } from 'vitest';
import { classifyRepositoryFile, isUtf8TextFile } from '../../src/utils/repositoryFileFilter.js';

describe('repository file filtering', () => {
  it('allows supported source and documentation files with a language label', () => {
    expect(classifyRepositoryFile({ path: 'src/App.tsx', type: 'blob', mode: '100644' })).toEqual({
      eligible: true,
      extension: '.tsx',
      language: 'TypeScript React',
    });
    expect(classifyRepositoryFile({ path: 'docs/guide.md', type: 'blob' }).eligible).toBe(true);
  });

  it.each([
    ['node_modules/lib/index.js', 'generated_or_dependency_directory'],
    ['dist/bundle.js', 'generated_or_dependency_directory'],
    ['.env.production', 'sensitive_filename'],
    ['secrets.json', 'sensitive_filename'],
    ['package-lock.json', 'dependency_lockfile'],
    ['src/app.min.js', 'generated_file'],
    ['../outside.js', 'invalid_path'],
    ['assets/logo.png', 'unsupported_type'],
  ])('excludes %s', (path, reason) => {
    expect(classifyRepositoryFile({ path, type: 'blob' })).toEqual({ eligible: false, reason });
  });

  it('does not follow symlinks or git submodules', () => {
    expect(classifyRepositoryFile({ path: 'src/linked.js', type: 'blob', mode: '120000' }).reason).toBe('symbolic_link');
    expect(classifyRepositoryFile({ path: 'lib', type: 'commit', mode: '160000' }).reason).toBe('submodule');
  });

  it('accepts UTF-8 text and rejects binary or malformed UTF-8 data', () => {
    expect(isUtf8TextFile(Buffer.from('const answer = 42;'))).toBe(true);
    expect(isUtf8TextFile(Buffer.from([0, 1, 2]))).toBe(false);
    expect(isUtf8TextFile(Buffer.from([0xc3, 0x28]))).toBe(false);
  });
});
