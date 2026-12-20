import { describe, expect, it } from 'vitest';
import { chunkRepositoryFile } from '../../src/services/rag/chunkingService.js';
import { hashContent } from '../../src/utils/contentHash.js';
import { detectLanguage } from '../../src/utils/languageDetector.js';

describe('chunkRepositoryFile', () => {
  it('detects named, async, arrow, hook and React component functions', () => {
    const chunks = chunkRepositoryFile({
      filePath: 'src/ui.tsx',
      content: [
        'export function loadUser() { return true; }',
        'export const useSession = () => null;',
        'export const ProfileCard = () => <div />;',
        'async function refresh() { return 1; }',
      ].join('\n'),
    });
    expect(chunks.map((chunk) => [chunk.chunkType, chunk.symbolName])).toEqual([
      ['function', 'loadUser'],
      ['react_hook', 'useSession'],
      ['react_component', 'ProfileCard'],
      ['function', 'refresh'],
    ]);
  });

  it('splits classes into a class signature and distinct method chunks', () => {
    const chunks = chunkRepositoryFile({ filePath: 'thing.js', content: 'export class Thing { constructor() { this.ok = true; } read() { return this.ok; } }' });
    expect(chunks.map((chunk) => chunk.chunkType)).toEqual(['class_signature', 'class_method', 'class_method']);
    expect(chunks.slice(1).map((chunk) => chunk.className)).toEqual(['Thing', 'Thing']);
    expect(chunks.slice(1).map((chunk) => chunk.symbolName)).toEqual(['constructor', 'read']);
    const expressionChunks = chunkRepositoryFile({ filePath: 'expression.js', content: 'const Thing = class { read() { return true; } };' });
    expect(expressionChunks.map((chunk) => chunk.className)).toEqual(['Thing', 'Thing']);
  });

  it('keeps nested functions inside their parent without emitting overlapping nested chunks', () => {
    const chunks = chunkRepositoryFile({ filePath: 'nested.js', content: 'function parent() { function child() { return 1; } return child(); }' });
    expect(chunks).toHaveLength(1);
    expect(chunks[0].symbolName).toBe('parent');
    expect(chunks[0].content).toContain('function child');
  });

  it('splits oversized functions into bounded signature and body pieces', () => {
    const statements = Array.from({ length: 80 }, (_, index) => `  const value${index} = compute(${index}, "some descriptive text");`).join('\n');
    const chunks = chunkRepositoryFile({ filePath: 'large.js', content: `function large() {\n${statements}\n  return value79;\n}`, maxTokens: 90, targetTokens: 70 });
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0].chunkType).toBe('function_signature');
    expect(chunks.every((chunk) => chunk.tokenCount <= 90)).toBe(true);
    expect(chunks.every((chunk) => chunk.symbolName === 'large')).toBe(true);
  });

  it('returns no chunks for empty content and uses bounded fallback for malformed syntax', () => {
    expect(chunkRepositoryFile({ filePath: 'empty.js', content: ' \n\t' })).toEqual([]);
    const chunks = chunkRepositoryFile({ filePath: 'broken.js', content: 'function broken( {\n const x = 1;\n'.repeat(30), maxTokens: 40, targetTokens: 30 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.chunkType === 'text_fallback')).toBe(true);
    expect(chunks.every((chunk) => chunk.tokenCount <= 40)).toBe(true);
  });

  it('splits Markdown by headings and preserves source line ranges', () => {
    const chunks = chunkRepositoryFile({ filePath: 'README.md', content: '# Intro\nWelcome.\n\n## Install\nRun npm install.\n' });
    expect(chunks.map((chunk) => chunk.symbolName)).toEqual(['Intro', 'Install']);
    expect(chunks.map((chunk) => chunk.startLine)).toEqual([1, 4]);
    expect(chunks[1].content).toContain('Run npm install.');
  });

  it('handles Unicode, deterministic hashes, and useful metadata', () => {
    const [chunk] = chunkRepositoryFile({ filePath: 'src/日本語.ts', content: 'const greeting = "こんにちは 👋";', commitSha: 'abc123' });
    expect(chunk.language).toBe('TypeScript');
    expect(chunk.filePath).toBe('src/日本語.ts');
    expect(chunk.commitSha).toBe('abc123');
    expect(chunk.contentHash).toBe(hashContent(chunk.content));
    expect(chunk.tokenCount).toBeGreaterThan(0);
    expect(detectLanguage('src/view.tsx')).toBe('TypeScript React');
  });
});
