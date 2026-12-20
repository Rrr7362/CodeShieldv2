import { parse } from '@babel/parser';
import { ragConfig } from '../../config/ragConfig.js';
import { hashContent } from '../../utils/contentHash.js';
import { detectLanguage, isJavaScriptLanguage, isMarkdownLanguage } from '../../utils/languageDetector.js';
import { countTokens, takeTokenWindow } from '../../utils/tokenCounter.js';

const JS_EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx']);

function getLineStarts(content) {
  const starts = [0];
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === '\n') starts.push(index + 1);
  }
  return starts;
}

function lineAt(starts, offset) {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (starts[middle] <= offset) low = middle + 1;
    else high = middle;
  }
  return Math.max(1, low);
}

function makeChunk({ content, start, end, type, symbolName = null, className = null, lineStarts, filePath, language, commitSha }) {
  const text = content.slice(start, end).trim();
  if (!text) return null;
  const actualStart = content.indexOf(text, start);
  const actualEnd = actualStart + text.length;
  return {
    filePath,
    language,
    chunkType: type,
    symbol: symbolName,
    symbolName,
    className,
    startLine: lineAt(lineStarts, actualStart),
    endLine: lineAt(lineStarts, Math.max(actualStart, actualEnd - 1)),
    content: text,
    contentHash: hashContent(text),
    tokenCount: countTokens(text),
    commitSha: commitSha || null,
  };
}

function splitTextRange({ content, start, end, type, symbolName, className, lineStarts, filePath, language, commitSha, maxTokens, targetTokens = maxTokens, overlapTokens }) {
  const text = content.slice(start, end);
  const chunks = [];
  let cursor = 0;
  let iterations = 0;
  while (cursor < text.length) {
    iterations += 1;
    if (iterations > text.length + 1) throw new Error('Chunk splitter failed to advance.');
    const remaining = text.slice(cursor);
    const { end: tokenEnd } = takeTokenWindow(remaining, Math.min(maxTokens, targetTokens || maxTokens));
    if (!tokenEnd) break;
    let localEnd = cursor + tokenEnd;
    // Prefer ending on a statement/line boundary without exceeding maxTokens.
    const window = text.slice(cursor, tokenEnd);
    const boundary = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('; '), window.lastIndexOf('} '));
    if (boundary > Math.floor(window.length * 0.55)) localEnd = cursor + boundary + (window[boundary] === '\n' ? 1 : 2);
    const piece = makeChunk({
      content,
      start: start + cursor,
      end: Math.min(start + localEnd, end),
      type,
      symbolName,
      className,
      lineStarts,
      filePath,
      language,
      commitSha,
    });
    if (piece) chunks.push(piece);
    if (start + localEnd >= end) break;
    const emitted = text.slice(cursor, localEnd);
    const emittedTokens = [...emitted.matchAll(/[\p{L}\p{N}_]+|[^\s]/gu)];
    const overlapCount = Math.min(overlapTokens, Math.floor(emittedTokens.length / 2));
    const overlapStart = overlapCount > 0 ? emittedTokens[emittedTokens.length - overlapCount].index : emitted.length;
    const nextCursor = cursor + overlapStart;
    cursor = nextCursor > cursor && nextCursor < localEnd ? nextCursor : localEnd;
  }
  return chunks;
}

function parseJavaScript(content, filePath) {
  const extension = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
  const plugins = ['decorators-legacy'];
  if (extension === '.ts' || extension === '.tsx') plugins.push('typescript');
  if (extension !== '.ts') plugins.push('jsx');
  plugins.push('importAttributes');
  return parse(content, { sourceType: 'unambiguous', plugins, attachComment: true });
}

function unwrapExport(statement) {
  if (statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration') {
    return statement.declaration || statement;
  }
  return statement;
}

function getFunctionName(node, statement) {
  if (node.id?.name) return node.id.name;
  if (node.type === 'VariableDeclarator' && node.id?.name) return node.id.name;
  const expression = node.type === 'AssignmentExpression' ? node.left : null;
  if (expression?.type === 'Identifier') return expression.name;
  return statement.type === 'ExportDefaultDeclaration' ? 'default' : null;
}

function classifyFunction(name) {
  if (name && /^use[A-Z0-9]/.test(name)) return 'react_hook';
  if (name && /^[A-Z]/.test(name)) return 'react_component';
  return 'function';
}

function splitLargeFunction({ content, node, sourceStart, functionName, lineStarts, filePath, language, commitSha, maxTokens, targetTokens, overlapTokens }) {
  const body = node.body?.type === 'BlockStatement' ? node.body : null;
  if (!body?.body?.length) {
    return splitTextRange({ content, start: sourceStart, end: node.end, type: 'function', symbolName: functionName, lineStarts, filePath, language, commitSha, maxTokens, targetTokens, overlapTokens });
  }

  const opening = body.start;
  const firstStatement = body.body[0].start;
  const header = content.slice(sourceStart, firstStatement);
  const chunks = countTokens(header) > maxTokens
    ? splitTextRange({ content, start: sourceStart, end: firstStatement, type: 'function_signature', symbolName: functionName, lineStarts, filePath, language, commitSha, maxTokens, targetTokens: maxTokens, overlapTokens })
    : [makeChunk({ content, start: sourceStart, end: firstStatement, type: 'function_signature', symbolName: functionName, lineStarts, filePath, language, commitSha })].filter(Boolean);
  let groupStart = firstStatement;
  let groupEnd = firstStatement;
  let groupTokens = 0;
  const statements = body.body;

  const flush = (end, isLast = false) => {
    const finalEnd = isLast ? node.end : end;
    if (groupStart < finalEnd) {
      chunks.push(...splitTextRange({
        content,
        start: groupStart,
        end: finalEnd,
        type: 'function_body',
        symbolName: functionName,
        lineStarts,
        filePath,
        language,
        commitSha,
        maxTokens,
        targetTokens: Math.min(maxTokens, targetTokens || ragConfig.chunkTargetTokens),
        overlapTokens,
      }));
    }
  };

  for (let index = 0; index < statements.length; index += 1) {
    const statement = statements[index];
    const statementText = content.slice(statement.start, statement.end);
    const statementTokens = countTokens(statementText);
    if (groupTokens && groupTokens + statementTokens > maxTokens) {
      flush(groupEnd);
      groupStart = statement.start;
      groupTokens = 0;
    }
    groupEnd = statement.end;
    groupTokens += statementTokens;
    if (statementTokens > maxTokens) {
      if (groupStart < statement.start) flush(statement.start);
      chunks.push(...splitTextRange({ content, start: statement.start, end: statement.end, type: 'function_body', symbolName: functionName, lineStarts, filePath, language, commitSha, maxTokens, targetTokens, overlapTokens }));
      groupStart = statement.end;
      groupEnd = statement.end;
      groupTokens = 0;
    }
  }
  if (groupStart < groupEnd) flush(groupEnd, true);
  else if (chunks.length > 0) {
    const last = chunks.at(-1);
    const closing = content.slice(opening, node.end).trimEnd();
    if (closing.endsWith('}') && !last.content.endsWith('}')) {
      // Closing braces are structural context; add only when they still fit.
      const brace = content.slice(node.end - 1, node.end);
      if (last.tokenCount + countTokens(brace) <= maxTokens) {
        last.content += brace;
        last.tokenCount += countTokens(brace);
        last.contentHash = hashContent(last.content);
        last.endLine = lineAt(lineStarts, node.end - 1);
      }
    }
  }
  return chunks;
}

function chunkFunctionUnit({ content, statement, node, filePath, language, commitSha, lineStarts, maxTokens, targetTokens, overlapTokens }) {
  const functionName = getFunctionName(node, statement);
  const sourceStart = statement.start;
  const fullText = content.slice(sourceStart, statement.end);
  const type = classifyFunction(functionName);
  if (countTokens(fullText) <= maxTokens) {
    const chunk = makeChunk({ content, start: sourceStart, end: statement.end, type, symbolName: functionName, lineStarts, filePath, language, commitSha });
    return chunk ? [chunk] : [];
  }
  return splitLargeFunction({ content, node, sourceStart, functionName, lineStarts, filePath, language, commitSha, maxTokens, targetTokens, overlapTokens })
    .map((chunk) => ({ ...chunk, chunkType: chunk.chunkType === 'function_signature' ? 'function_signature' : `${type}_body` }));
}

function chunkClassUnit({ content, statement, node, filePath, language, commitSha, lineStarts, maxTokens, targetTokens, overlapTokens }) {
  const className = node.id?.name || 'default';
  const body = node.body;
  const chunks = [];
  const header = content.slice(statement.start, body.start);
  if (countTokens(header) > maxTokens) {
    chunks.push(...splitTextRange({ content, start: statement.start, end: body.start, type: 'class_signature', symbolName: className, className, lineStarts, filePath, language, commitSha, maxTokens, targetTokens: maxTokens, overlapTokens }));
  } else {
    const headerChunk = makeChunk({ content, start: statement.start, end: body.start, type: 'class_signature', symbolName: className, className, lineStarts, filePath, language, commitSha });
    if (headerChunk) chunks.push(headerChunk);
  }
  for (const member of body.body) {
    const name = member.key?.name || member.key?.value || (member.kind === 'constructor' ? 'constructor' : 'anonymous');
    const memberStart = member.start;
    const memberEnd = member.end;
    const type = member.type === 'ClassMethod' || member.type === 'ClassPrivateMethod' ? 'class_method' : 'class_member';
    const text = content.slice(memberStart, memberEnd);
    if (countTokens(text) <= maxTokens) {
      const chunk = makeChunk({ content, start: memberStart, end: memberEnd, type, symbolName: String(name), className, lineStarts, filePath, language, commitSha });
      if (chunk) chunks.push(chunk);
    } else if (member.value?.type === 'ArrowFunctionExpression' || member.type === 'ClassMethod' || member.type === 'ClassPrivateMethod') {
      const methodNode = member.value?.body ? member.value : member;
      chunks.push(...splitLargeFunction({ content, node: methodNode, sourceStart: memberStart, functionName: String(name), lineStarts, filePath, language, commitSha, maxTokens, targetTokens, overlapTokens })
        .map((chunk) => ({ ...chunk, chunkType: 'class_method_body', className, symbolName: String(name) })));
    } else {
      chunks.push(...splitTextRange({ content, start: memberStart, end: memberEnd, type, symbolName: String(name), className, lineStarts, filePath, language, commitSha, maxTokens, targetTokens, overlapTokens }));
    }
  }
  return chunks;
}

function chunkAst(content, ast, options) {
  const { filePath, language, commitSha, lineStarts, maxTokens, targetTokens, overlapTokens } = options;
  const chunks = [];
  for (const statement of ast.program.body) {
    const node = unwrapExport(statement);
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') {
      const chunk = makeChunk({ content, start: statement.start, end: statement.end, type: node.type === 'ImportDeclaration' ? 'import' : 'export', symbolName: null, lineStarts, filePath, language, commitSha });
      if (chunk) chunks.push(chunk);
      continue;
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      chunks.push(...chunkFunctionUnit({ content, statement, node, filePath, language, commitSha, lineStarts, maxTokens, targetTokens, overlapTokens }));
      continue;
    }
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      chunks.push(...chunkClassUnit({ content, statement, node, filePath, language, commitSha, lineStarts, maxTokens, targetTokens, overlapTokens }));
      continue;
    }
    if (node.type === 'VariableDeclaration' && node.declarations.length === 1) {
      const declaration = node.declarations[0];
      const init = declaration.init;
      if (init?.type === 'ClassExpression') {
        chunks.push(...chunkClassUnit({
          content,
          statement,
          node: { ...init, id: declaration.id },
          filePath,
          language,
          commitSha,
          lineStarts,
          maxTokens,
          targetTokens,
          overlapTokens,
        }));
        continue;
      }
      if (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') {
        chunks.push(...chunkFunctionUnit({
          content,
          statement,
          node: { ...init, id: declaration.id, start: statement.start, end: statement.end },
          filePath,
          language,
          commitSha,
          lineStarts,
          maxTokens,
          targetTokens,
          overlapTokens,
        }));
        continue;
      }
    }
    chunks.push(...splitTextRange({ content, start: statement.start, end: statement.end, type: 'top_level_statement', lineStarts, filePath, language, commitSha, maxTokens, targetTokens: options.targetTokens, overlapTokens }));
  }
  return chunks;
}

function chunkMarkdown(content, options) {
  const { filePath, language, commitSha, lineStarts, maxTokens, overlapTokens } = options;
  const headings = [];
  const expression = /^#{1,6}\s+.+$/gm;
  for (const match of content.matchAll(expression)) headings.push({ start: match.index, title: match[0].replace(/^#+\s+/, '').trim() });
  const sections = [];
  if (!headings.length || headings[0].start > 0) sections.push({ start: 0, end: headings[0]?.start ?? content.length, title: 'preamble' });
  for (let index = 0; index < headings.length; index += 1) {
    sections.push({ start: headings[index].start, end: headings[index + 1]?.start ?? content.length, title: headings[index].title });
  }
  return sections.flatMap((section) => splitTextRange({ content, start: section.start, end: section.end, type: 'markdown_section', symbolName: section.title, lineStarts, filePath, language, commitSha, maxTokens, targetTokens: options.targetTokens, overlapTokens }));
}

/**
 * Splits one repository file into deterministic, source-located RAG chunks.
 * JavaScript-family files are grouped by top-level AST units; malformed syntax
 * falls back to bounded text chunks while preserving the file and line metadata.
 */
export function chunkRepositoryFile({ content, filePath, language = detectLanguage(filePath), commitSha = null, targetTokens = ragConfig.chunkTargetTokens, maxTokens = ragConfig.chunkMaxTokens, overlapTokens = ragConfig.chunkOverlapTokens } = {}) {
  const source = String(content ?? '');
  const path = String(filePath || 'unknown');
  const resolvedLanguage = language || detectLanguage(path);
  if (!source.trim()) return [];
  const normalizedMax = Math.max(1, Number(maxTokens) || 800);
  const options = {
    filePath: path,
    language: resolvedLanguage,
    commitSha,
    lineStarts: getLineStarts(source),
    targetTokens: Math.min(Number(targetTokens) || 600, normalizedMax),
    maxTokens: normalizedMax,
    overlapTokens: Math.max(0, Number(overlapTokens) || 0),
  };

  if (isMarkdownLanguage(resolvedLanguage, path)) return chunkMarkdown(source, options);
  if (isJavaScriptLanguage(resolvedLanguage) || JS_EXTENSIONS.has(path.slice(path.lastIndexOf('.')).toLowerCase())) {
    let ast;
    try {
      ast = parseJavaScript(source, path);
    } catch {
      return splitTextRange({ content: source, start: 0, end: source.length, type: 'text_fallback', ...options });
    }
    return chunkAst(source, ast, options);
  }
  return splitTextRange({ content: source, start: 0, end: source.length, type: 'text', ...options });
}

export { countTokens };
