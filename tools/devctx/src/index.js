import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { redactSecrets } from './global-memory/scrub.js';
import { createConfiguredImportResolver } from './utils/import-resolution.js';
import { extractHttpContracts } from './utils/http-contracts.js';
import { isBinaryBuffer, resolveSafePath } from './utils/fs.js';
import { randomUUID } from 'node:crypto';
import { IGNORED_DIRS, IGNORED_FILE_NAMES, IGNORED_FILE_PATTERNS } from './config/ignored-paths.js';
import { getParser } from './parsers/registry.js';

const INDEX_VERSION = 10;
const MAX_INDEX_FILE_BYTES = 512 * 1024;
const ignoredFiles = new Set(IGNORED_FILE_NAMES);

const MAX_SIGNATURE_LEN = 200;
const MAX_SNIPPET_LEN = 280;
const MAX_SNIPPET_LINES = 3;

const trimSignature = (raw) => {
  if (!raw) return undefined;
  const condensed = redactSecrets(raw).replace(/\s+/g, ' ').trim();
  return condensed.length > MAX_SIGNATURE_LEN
    ? condensed.substring(0, MAX_SIGNATURE_LEN) + '...'
    : condensed;
};

const trimSnippet = (raw) => {
  if (!raw) return undefined;
  const condensed = redactSecrets(raw).replace(/\s+/g, ' ').trim();
  return condensed.length > MAX_SNIPPET_LEN
    ? condensed.substring(0, MAX_SNIPPET_LEN) + '...'
    : condensed;
};

const buildSymbolSnippet = (lines, line) => {
  if (!line || line < 1) return undefined;

  const start = Math.max(0, line - 1);
  const snippetLines = [];

  for (let i = start; i < Math.min(lines.length, start + MAX_SNIPPET_LINES); i++) {
    const value = lines[i].trimEnd();
    if (!value.trim() && snippetLines.length > 0) break;
    snippetLines.push(value);
  }

  return trimSnippet(snippetLines.join('\n'));
};

const enrichSymbolsWithSnippets = (content, symbols = []) => {
  const lines = content.split('\n');
  return symbols.map((sym) => {
    const snippet = sym.snippet ?? buildSymbolSnippet(lines, sym.line);
    return snippet ? { ...sym, snippet } : sym;
  });
};

const resolveIndexPath = (root) => {
  if (process.env.DEVCTX_INDEX_DIR) {
    return path.join(process.env.DEVCTX_INDEX_DIR, 'index.json');
  }
  return path.join(root, '.devctx', 'index.json');
};

const indexableExtensions = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts',
  '.py', '.go', '.rs', '.java',
  '.cs', '.kt', '.php', '.swift',
  '.md', '.markdown',
]);

const isIndexableMarkdownFile = (fullPath) => {
  const ext = path.extname(fullPath).toLowerCase();
  if (ext !== '.md' && ext !== '.markdown') return false;
  return isAdrPath(fullPath);
};

const ignoredDirs = new Set(IGNORED_DIRS);

const scriptKindByExtension = {
  '.js': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
  '.ts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
};

// ---------------------------------------------------------------------------
// JS/TS extraction
// ---------------------------------------------------------------------------

const parseJsSource = (fullPath, content) => {
  const ext = path.extname(fullPath).toLowerCase();
  const kind = scriptKindByExtension[ext] ?? ts.ScriptKind.TS;
  return ts.createSourceFile(fullPath, content, ts.ScriptTarget.Latest, true, kind);
};

const getNodeSignature = (node, sourceFile) => {
  const start = node.getStart(sourceFile);
  const text = sourceFile.text.substring(start);
  const braceIdx = text.indexOf('{');
  const raw = braceIdx > 0 ? text.substring(0, braceIdx) : text.split('\n')[0];
  return trimSignature(raw);
};

const getNodeSnippet = (node, sourceFile) => {
  const start = node.getStart(sourceFile);
  const end = node.getEnd();
  const raw = sourceFile.text.substring(start, end);
  return trimSnippet(raw);
};

const extractJsSymbolsFromAst = (sourceFile) => {
  const symbols = [];

  const addSymbol = (name, symbolKind, line, parent, signature, snippet) => {
    if (!name) return;
    const entry = { name, kind: symbolKind, line };
    if (parent) entry.parent = parent;
    if (signature) entry.signature = signature;
    if (snippet) entry.snippet = snippet;
    symbols.push(entry);
  };

  const visitMembers = (node, parentName) => {
    ts.forEachChild(node, (child) => {
      if (ts.isMethodDeclaration(child) || ts.isMethodSignature(child)) {
        const name = child.name && ts.isIdentifier(child.name) ? child.name.text : null;
        const line = sourceFile.getLineAndCharacterOfPosition(child.getStart(sourceFile)).line + 1;
        addSymbol(name, 'method', line, parentName, getNodeSignature(child, sourceFile));
      } else if (ts.isPropertyDeclaration(child) || ts.isPropertySignature(child)) {
        const name = child.name && ts.isIdentifier(child.name) ? child.name.text : null;
        const line = sourceFile.getLineAndCharacterOfPosition(child.getStart(sourceFile)).line + 1;
        addSymbol(name, 'property', line, parentName);
      }
    });
  };

  const visitNode = (stmt, insideIIFE = false) => {
    const line = sourceFile.getLineAndCharacterOfPosition(stmt.getStart(sourceFile)).line + 1;
    const sig = getNodeSignature(stmt, sourceFile);
    const nodeSnippet = insideIIFE ? getNodeSnippet(stmt, sourceFile) : undefined;

    if (ts.isFunctionDeclaration(stmt)) {
      addSymbol(stmt.name?.text, 'function', line, undefined, sig, nodeSnippet);
    } else if (ts.isClassDeclaration(stmt)) {
      const className = stmt.name?.text;
      addSymbol(className, 'class', line, undefined, sig, nodeSnippet);
      if (className) visitMembers(stmt, className);
    } else if (ts.isInterfaceDeclaration(stmt)) {
      const ifName = stmt.name?.text;
      addSymbol(ifName, 'interface', line, undefined, sig, nodeSnippet);
      if (ifName) visitMembers(stmt, ifName);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      addSymbol(stmt.name?.text, 'type', line, undefined, sig, nodeSnippet);
    } else if (ts.isEnumDeclaration(stmt)) {
      addSymbol(stmt.name?.text, 'enum', line, undefined, sig, nodeSnippet);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          addSymbol(decl.name.text, 'const', line, undefined, sig, nodeSnippet);
        }
      }
    } else if (ts.isExpressionStatement(stmt)) {
      const expr = stmt.expression;
      const isIIFE = ts.isCallExpression(expr) && (
        ts.isParenthesizedExpression(expr.expression) ||
        ts.isFunctionExpression(expr.expression) ||
        ts.isArrowFunction(expr.expression)
      );
      if (isIIFE) {
        const fn = ts.isParenthesizedExpression(expr.expression)
          ? expr.expression.expression
          : expr.expression;
        if (fn.body) {
          ts.forEachChild(fn.body, (child) => visitNode(child, true));
        }
      }
    }
  };

  for (const stmt of sourceFile.statements) {
    visitNode(stmt);
  }

  return symbols;
};

const hasExportModifier = (node) => {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
};

const extractJsImportsExports = (sourceFile) => {
  const imports = [];
  const exports = [];

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      imports.push(stmt.moduleSpecifier.text);
    }

    if (ts.isExportDeclaration(stmt)) {
      if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        imports.push(stmt.moduleSpecifier.text);
      }
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          exports.push(spec.name.text);
        }
      }
    }

    if (ts.isExportAssignment(stmt)) {
      exports.push('default');
    }

    if (hasExportModifier(stmt)) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) exports.push(stmt.name.text);
      else if (ts.isClassDeclaration(stmt) && stmt.name) exports.push(stmt.name.text);
      else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) exports.push(decl.name.text);
        }
      } else if (ts.isInterfaceDeclaration(stmt)) exports.push(stmt.name.text);
      else if (ts.isTypeAliasDeclaration(stmt)) exports.push(stmt.name.text);
      else if (ts.isEnumDeclaration(stmt)) exports.push(stmt.name.text);
    }
  }

  return { imports, exports };
};

// ---------------------------------------------------------------------------
// Python extraction
// ---------------------------------------------------------------------------

const PYTHON_SYMBOL_RE = /^(class|def|async\s+def)\s+(\w+)/;
const PYTHON_TYPE_ALIAS_RE = /^(\w+)\s*:\s*(?:TypeAlias|"TypeAlias")\s*=/;
const PYTHON_TYPEVAR_RE = /^(\w+)\s*=\s*(?:TypeVar|NewType|ParamSpec|TypeVarTuple)\s*\(/;

const extractPySymbols = (content) => {
  const symbols = [];
  const lines = content.split('\n');
  let currentClass = null;
  let currentClassIndent = -1;
  let pendingDecorators = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const indent = lines[i].length - trimmed.length;

    if (trimmed.startsWith('@')) {
      pendingDecorators.push(trimmed.slice(1).split('(')[0].trim());
      continue;
    }

    if (currentClass !== null && trimmed !== '' && indent <= currentClassIndent) {
      currentClass = null;
      currentClassIndent = -1;
    }

    const aliasMatch = PYTHON_TYPE_ALIAS_RE.exec(trimmed) ?? PYTHON_TYPEVAR_RE.exec(trimmed);
    if (aliasMatch) {
      symbols.push({
        name: aliasMatch[1],
        kind: 'type',
        line: i + 1,
        signature: trimSignature(trimmed),
      });
      pendingDecorators = [];
      continue;
    }

    const match = PYTHON_SYMBOL_RE.exec(trimmed);
    if (!match) {
      if (trimmed !== '') pendingDecorators = [];
      continue;
    }

    const keyword = match[1].replace(/\s+/g, ' ');
    const name = match[2];
    const line = i + 1;
    const signature = trimSignature(trimmed.replace(/:$/, ''));
    const decorators = pendingDecorators.length > 0 ? [...pendingDecorators] : undefined;
    pendingDecorators = [];

    if (keyword === 'class') {
      currentClass = name;
      currentClassIndent = indent;
      symbols.push({ name, kind: 'class', line, signature, ...(decorators && { decorators }) });
    } else if (currentClass !== null && indent > currentClassIndent) {
      symbols.push({
        name,
        kind: keyword === 'async def' ? 'async-method' : 'method',
        line,
        parent: currentClass,
        signature,
        ...(decorators && { decorators }),
      });
    } else {
      currentClass = null;
      currentClassIndent = -1;
      symbols.push({
        name,
        kind: keyword === 'async def' ? 'async-function' : 'function',
        line,
        signature,
        ...(decorators && { decorators }),
      });
    }
  }

  return symbols;
};

const PY_IMPORT_RE = /^(?:from\s+(\S+)\s+import|import\s+(\S+))/;

const extractPyImports = (content) => {
  const imports = [];
  for (const line of content.split('\n')) {
    const m = PY_IMPORT_RE.exec(line.trimStart());
    if (m) imports.push(m[1] ?? m[2]);
  }
  return { imports, exports: [] };
};

// ---------------------------------------------------------------------------
// Go extraction
// ---------------------------------------------------------------------------

const GO_METHOD_RE = /^func\s+\(\s*\w+\s+\*?(\w+)\s*\)\s+(\w+)\s*\(/;
const GO_FUNC_RE = /^func\s+(\w+)\s*\(/;
const GO_TYPE_RE = /^type\s+(\w+)\s+(struct|interface|\w+)/;
const GO_CONST_RE = /^(?:const|var)\s+(\w+)\s*(?:=|\s+\w)/;

const extractGoSymbols = (content) => {
  const symbols = [];
  const lines = content.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const methodMatch = GO_METHOD_RE.exec(trimmed);
    if (methodMatch) {
      symbols.push({
        name: methodMatch[2],
        kind: 'method',
        line: i + 1,
        parent: methodMatch[1],
        signature: trimSignature(trimmed),
      });
      continue;
    }
    const funcMatch = GO_FUNC_RE.exec(trimmed);
    if (funcMatch) {
      symbols.push({ name: funcMatch[1], kind: 'function', line: i + 1, signature: trimSignature(trimmed) });
      continue;
    }
    const typeMatch = GO_TYPE_RE.exec(trimmed);
    if (typeMatch) {
      const kind = typeMatch[2] === 'interface' ? 'interface' : 'type';
      symbols.push({ name: typeMatch[1], kind, line: i + 1, signature: trimSignature(trimmed) });
      continue;
    }
    const constMatch = GO_CONST_RE.exec(trimmed);
    if (constMatch) {
      const kind = trimmed.startsWith('const') ? 'const' : 'var';
      symbols.push({ name: constMatch[1], kind, line: i + 1, signature: trimSignature(trimmed) });
    }
  }

  return symbols;
};

const extractGoImports = (content) => {
  const imports = [];
  const lines = content.split('\n');
  let inBlock = false;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('import (')) { inBlock = true; continue; }
    if (inBlock && trimmed === ')') { inBlock = false; continue; }

    if (inBlock || trimmed.startsWith('import "')) {
      const m = /"([^"]+)"/.exec(trimmed);
      if (m) imports.push(m[1]);
    }
  }

  return { imports, exports: [] };
};

// ---------------------------------------------------------------------------
// Rust extraction
// ---------------------------------------------------------------------------

const RUST_ITEM_RE = /^(?:pub\s+)?(?:async\s+)?(fn|struct|enum|trait|type|impl|const|static)\s+(\w+)/;

const extractRustSymbols = (content) => {
  const symbols = [];
  const lines = content.split('\n');
  let currentImpl = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const match = RUST_ITEM_RE.exec(trimmed);
    if (!match) continue;

    const [, keyword, name] = match;
    const line = i + 1;
    const signature = trimSignature(trimmed);

    if (keyword === 'impl') {
      currentImpl = name;
      symbols.push({ name, kind: 'impl', line, signature });
    } else if (keyword === 'fn' && currentImpl && lines[i].startsWith('    ')) {
      symbols.push({ name, kind: 'method', line, parent: currentImpl, signature });
    } else {
      if (keyword === 'fn') currentImpl = null;
      symbols.push({ name, kind: keyword, line, signature });
    }
  }

  return symbols;
};

// ---------------------------------------------------------------------------
// Java extraction
// ---------------------------------------------------------------------------

const JAVA_DECL_RE = /^(?:public|private|protected|static|final|abstract|\s)*(?:class|interface|enum|record)\s+(\w+)/;
const JAVA_METHOD_RE = /^(?:public|private|protected|static|final|abstract|synchronized|\s)*(?:<[\w\s,?]+>\s+)?[\w<>\[\],\s]+\s+(\w+)\s*\(/;

const extractJavaSymbols = (content) => {
  const symbols = [];
  const lines = content.split('\n');
  let currentType = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const declMatch = JAVA_DECL_RE.exec(trimmed);
    if (declMatch) {
      currentType = declMatch[1];
      symbols.push({ name: declMatch[1], kind: 'class', line: i + 1, signature: trimSignature(trimmed) });
      continue;
    }
    if (currentType) {
      const methodMatch = JAVA_METHOD_RE.exec(trimmed);
      if (methodMatch && !trimmed.includes(' new ') && !trimmed.includes('return ')) {
        symbols.push({ name: methodMatch[1], kind: 'method', line: i + 1, parent: currentType, signature: trimSignature(trimmed) });
      }
    }
  }

  return symbols;
};

// ---------------------------------------------------------------------------
// C# extraction
// ---------------------------------------------------------------------------

const CSHARP_DECL_RE = /^(?:public|private|protected|internal|static|abstract|sealed|partial|\s)*(class|struct|interface|enum|record)\s+(\w+)/;
const CSHARP_METHOD_RE = /^(?:public|private|protected|internal|static|virtual|override|abstract|async|\s)*[\w<>\[\],.\s]+\s+(\w+)\s*\(/;
const CSHARP_USING_RE = /^using\s+([\w.]+);$/;

const extractCsharpSymbols = (content) => {
  const symbols = [];
  const lines = content.split('\n');
  let currentType = null;
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const declMatch = CSHARP_DECL_RE.exec(trimmed);
    if (declMatch) {
      currentType = declMatch[2];
      symbols.push({ name: declMatch[2], kind: declMatch[1], line: i + 1, signature: trimSignature(trimmed) });
    } else if (currentType) {
      const methodMatch = CSHARP_METHOD_RE.exec(trimmed);
      if (methodMatch && !trimmed.includes(' new ') && !trimmed.includes('return ') && !trimmed.startsWith('//')) {
        symbols.push({ name: methodMatch[1], kind: 'method', line: i + 1, parent: currentType, signature: trimSignature(trimmed) });
      }
    }
    braceDepth += (trimmed.match(/\{/g) ?? []).length;
    braceDepth -= (trimmed.match(/\}/g) ?? []).length;
    if (braceDepth <= 0) { currentType = null; braceDepth = 0; }
  }

  return symbols;
};

const extractCsharpImports = (content) => {
  const imports = [];
  for (const line of content.split('\n')) {
    const m = CSHARP_USING_RE.exec(line.trim());
    if (m) imports.push(m[1]);
  }
  return { imports, exports: [] };
};

// ---------------------------------------------------------------------------
// Kotlin extraction
// ---------------------------------------------------------------------------

const KOTLIN_DECL_RE = /^(?:open|abstract|data|sealed|internal|private|protected|\s)*(class|object|interface|enum)\s+(\w+)/;
const KOTLIN_FUN_RE = /^(?:(?:public|private|protected|internal|open|override|suspend|inline)\s+)*fun\s+(?:<[^>]+>\s+)?(\w+)\s*\(/;
const KOTLIN_IMPORT_RE = /^import\s+([\w.*]+)$/;

const extractKotlinSymbols = (content) => {
  const symbols = [];
  const lines = content.split('\n');
  let currentType = null;
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const declMatch = KOTLIN_DECL_RE.exec(trimmed);
    if (declMatch) {
      currentType = declMatch[2];
      symbols.push({ name: declMatch[2], kind: declMatch[1], line: i + 1, signature: trimSignature(trimmed) });
      continue;
    }
    const funMatch = KOTLIN_FUN_RE.exec(trimmed);
    if (funMatch) {
      if (currentType && lines[i].startsWith('    ')) {
        symbols.push({ name: funMatch[1], kind: 'method', line: i + 1, parent: currentType, signature: trimSignature(trimmed) });
      } else {
        symbols.push({ name: funMatch[1], kind: 'function', line: i + 1, signature: trimSignature(trimmed) });
      }
      continue;
    }
    braceDepth += (trimmed.match(/\{/g) ?? []).length;
    braceDepth -= (trimmed.match(/\}/g) ?? []).length;
    if (braceDepth <= 0) { currentType = null; braceDepth = 0; }
  }

  return symbols;
};

const extractKotlinImports = (content) => {
  const imports = [];
  for (const line of content.split('\n')) {
    const m = KOTLIN_IMPORT_RE.exec(line.trim());
    if (m) imports.push(m[1]);
  }
  return { imports, exports: [] };
};

// ---------------------------------------------------------------------------
// PHP extraction
// ---------------------------------------------------------------------------

const PHP_DECL_RE = /^(?:abstract|final|\s)*(class|interface|trait|enum)\s+(\w+)/;
const PHP_FUNC_RE = /^(?:public|protected|private|static|\s)*function\s+(\w+)\s*\(/;
const PHP_USE_RE = /^use\s+([\w\\]+)(?:\s+as\s+\w+)?;$/;

const extractPhpSymbols = (content) => {
  const symbols = [];
  const lines = content.split('\n');
  let currentType = null;
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const declMatch = PHP_DECL_RE.exec(trimmed);
    if (declMatch) {
      currentType = declMatch[2];
      symbols.push({ name: declMatch[2], kind: declMatch[1], line: i + 1, signature: trimSignature(trimmed) });
      continue;
    }
    const funcMatch = PHP_FUNC_RE.exec(trimmed);
    if (funcMatch) {
      if (currentType && braceDepth > 0) {
        symbols.push({ name: funcMatch[1], kind: 'method', line: i + 1, parent: currentType, signature: trimSignature(trimmed) });
      } else {
        symbols.push({ name: funcMatch[1], kind: 'function', line: i + 1, signature: trimSignature(trimmed) });
      }
      continue;
    }
    braceDepth += (trimmed.match(/\{/g) ?? []).length;
    braceDepth -= (trimmed.match(/\}/g) ?? []).length;
    if (braceDepth <= 0) { currentType = null; braceDepth = 0; }
  }

  return symbols;
};

const extractPhpImports = (content) => {
  const imports = [];
  for (const line of content.split('\n')) {
    const m = PHP_USE_RE.exec(line.trim());
    if (m) imports.push(m[1]);
  }
  return { imports, exports: [] };
};

// ---------------------------------------------------------------------------
// Swift extraction
// ---------------------------------------------------------------------------

const SWIFT_DECL_RE = /^(?:public|private|internal|open|final|\s)*(class|struct|enum|protocol|actor)\s+(\w+)/;
const SWIFT_FUNC_RE = /^(?:(?:public|private|internal|open|override|static|class|@\w+)\s+)*func\s+(\w+)/;
const SWIFT_IMPORT_RE = /^import\s+(\w+)$/;

const extractSwiftSymbols = (content) => {
  const symbols = [];
  const lines = content.split('\n');
  let currentType = null;
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const declMatch = SWIFT_DECL_RE.exec(trimmed);
    if (declMatch) {
      currentType = declMatch[2];
      symbols.push({ name: declMatch[2], kind: declMatch[1], line: i + 1, signature: trimSignature(trimmed) });
      continue;
    }
    const funcMatch = SWIFT_FUNC_RE.exec(trimmed);
    if (funcMatch) {
      if (currentType && braceDepth > 0) {
        symbols.push({ name: funcMatch[1], kind: 'method', line: i + 1, parent: currentType, signature: trimSignature(trimmed) });
      } else {
        symbols.push({ name: funcMatch[1], kind: 'function', line: i + 1, signature: trimSignature(trimmed) });
      }
      continue;
    }
    braceDepth += (trimmed.match(/\{/g) ?? []).length;
    braceDepth -= (trimmed.match(/\}/g) ?? []).length;
    if (braceDepth <= 0) { currentType = null; braceDepth = 0; }
  }

  return symbols;
};

const extractSwiftImports = (content) => {
  const imports = [];
  for (const line of content.split('\n')) {
    const m = SWIFT_IMPORT_RE.exec(line.trim());
    if (m) imports.push(m[1]);
  }
  return { imports, exports: [] };
};

// ---------------------------------------------------------------------------
// ADR / Spec / Architecture markdown parser
// ---------------------------------------------------------------------------

const ADR_PATH_RE = /(?:^|\/)(?:adrs?|decisions|architecture|design-docs)\//i;
const ADR_FILENAME_RE = /^(?:adr[-_]?\d{0,4}.*|\d{3,4}[-_].*|SPEC|ARCHITECTURE|DESIGN|RFC[-_]?\d*.*)\.(?:md|markdown)$/i;
const ADR_STATUS_RE = /^\s*[*_>-]{0,3}\s*status\s*[*_]{0,2}\s*[:=]?\s*[*_]{0,2}\s*([A-Za-z][A-Za-z -]+)/i;
const MARKDOWN_HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const ADR_VALID_STATUS = new Set([
  'proposed', 'draft', 'rejected', 'accepted', 'deprecated',
  'superseded', 'amended', 'approved', 'in review', 'in-review',
]);

export const isAdrPath = (relPath) => {
  if (!relPath) return false;
  const norm = relPath.replace(/\\/g, '/');
  if (ADR_PATH_RE.test(norm)) return true;
  const base = path.basename(norm);
  return ADR_FILENAME_RE.test(base);
};

const slugify = (text) => text.trim()
  .toLowerCase()
  .replace(/[^\w\s-]/g, '')
  .replace(/\s+/g, '-')
  .replace(/-+/g, '-')
  .replace(/^-|-$/g, '')
  .slice(0, 60);

const extractAdrStatus = (lines, headingLine) => {
  const start = Math.max(0, headingLine - 1);
  const end = Math.min(lines.length, start + 20);
  for (let i = start; i < end; i += 1) {
    const m = ADR_STATUS_RE.exec(lines[i]);
    if (!m) continue;
    const value = m[1].trim().toLowerCase().replace(/\s+/g, '-');
    if (ADR_VALID_STATUS.has(value) || ADR_VALID_STATUS.has(value.replace('-', ' '))) {
      return value;
    }
  }
  return null;
};

export const extractAdrSymbols = (content, fullPath) => {
  const symbols = [];
  const lines = content.split('\n');
  let titleSet = false;

  for (let i = 0; i < lines.length; i += 1) {
    const headingMatch = MARKDOWN_HEADING_RE.exec(lines[i]);
    if (!headingMatch) continue;

    const level = headingMatch[1].length;
    const titleText = headingMatch[2].trim();
    if (!titleText) continue;

    if (!titleSet && level === 1) {
      const name = slugify(titleText) || `adr-${path.basename(fullPath).toLowerCase()}`;
      const status = extractAdrStatus(lines, i + 1);
      const signature = `# ${titleText}${status ? ` (status: ${status})` : ''}`;
      symbols.push({
        name,
        kind: 'adr',
        line: i + 1,
        signature: trimSignature(signature),
        snippet: trimSnippet(titleText),
        ...(status ? { status } : {}),
        title: titleText,
      });
      titleSet = true;
      continue;
    }

    if (level === 2 || level === 3) {
      const sectionSlug = slugify(titleText);
      if (!sectionSlug) continue;
      symbols.push({
        name: sectionSlug,
        kind: 'adr-section',
        line: i + 1,
        signature: trimSignature(`${headingMatch[1]} ${titleText}`),
      });
    }
  }

  if (!titleSet) {
    const base = path.basename(fullPath).replace(/\.[^.]+$/, '');
    symbols.unshift({
      name: slugify(base) || 'adr',
      kind: 'adr',
      line: 1,
      signature: trimSignature(`# ${base}`),
      title: base,
    });
  }

  return symbols;
};

// ---------------------------------------------------------------------------
// Unified file info extraction
// ---------------------------------------------------------------------------

const extractFileInfo = (fullPath, content) => {
  const ext = path.extname(fullPath).toLowerCase();

  const pluggable = getParser(ext);
  if (pluggable) {
    try {
      const result = pluggable({ fullPath, content }) ?? {};
      return {
        symbols: enrichSymbolsWithSnippets(content, result.symbols ?? []),
        imports: result.imports ?? [],
        exports: result.exports ?? [],
      };
    } catch {
      return { symbols: [], imports: [], exports: [] };
    }
  }

  let info;

  if (['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts'].includes(ext)) {
    try {
      const sourceFile = parseJsSource(fullPath, content);
      info = {
        symbols: extractJsSymbolsFromAst(sourceFile),
        ...extractJsImportsExports(sourceFile),
      };
    } catch {
      info = { symbols: [], imports: [], exports: [] };
    }
  } else if (ext === '.py') info = { symbols: extractPySymbols(content), ...extractPyImports(content) };
  else if (ext === '.go') info = { symbols: extractGoSymbols(content), ...extractGoImports(content) };
  else if (ext === '.rs') info = { symbols: extractRustSymbols(content), imports: [], exports: [] };
  else if (ext === '.java') info = { symbols: extractJavaSymbols(content), imports: [], exports: [] };
  else if (ext === '.cs') info = { symbols: extractCsharpSymbols(content), ...extractCsharpImports(content) };
  else if (ext === '.kt') info = { symbols: extractKotlinSymbols(content), ...extractKotlinImports(content) };
  else if (ext === '.php') info = { symbols: extractPhpSymbols(content), ...extractPhpImports(content) };
  else if (ext === '.swift') info = { symbols: extractSwiftSymbols(content), ...extractSwiftImports(content) };
  else if ((ext === '.md' || ext === '.markdown') && isAdrPath(fullPath)) info = { symbols: extractAdrSymbols(content, fullPath), imports: [], exports: [] };
  else info = { symbols: [], imports: [], exports: [] };

  return {
    ...info,
    symbols: enrichSymbolsWithSnippets(content, info.symbols ?? []),
  };
};

// ---------------------------------------------------------------------------
// Test file detection
// ---------------------------------------------------------------------------

const TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|__tests__|_test\.go$|(?:test_\w+|\w+_test)\.py$|Tests?\.(?:cs|kt|swift)$|_test\.(?:cs|kt)$|Test\.php$)/;
export const isTestFile = (relPath) => TEST_FILE_RE.test(relPath);

// ---------------------------------------------------------------------------
// Import resolution
// ---------------------------------------------------------------------------

const resolveLocalImport = (specifier, fileDir, root, knownRelPaths) => {
  if (!specifier.startsWith('.')) return null;

  const abs = path.resolve(fileDir, specifier);
  const rel = path.relative(root, abs).replace(/\\/g, '/');

  if (knownRelPaths.has(rel)) return rel;

  for (const ext of ['.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.mts', '.cts']) {
    const c = rel + ext;
    if (knownRelPaths.has(c)) return c;
  }

  for (const ext of ['.js', '.ts', '.tsx', '.jsx']) {
    const c = rel + '/index' + ext;
    if (knownRelPaths.has(c)) return c;
  }

  return null;
};

const SOURCE_EXTENSIONS = ['.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.py', '.go', '.rs', '.java', '.cs', '.kt', '.php', '.swift'];

const TEST_STRIP_RE = /\.(?:test|spec)\.[^.]+$|Tests?\.(cs|kt|swift)$|_test\.(cs|kt)$|Test\.php$/;

const inferTestTarget = (testRelPath, knownRelPaths) => {
  const baseName = path.basename(testRelPath);
  const base = baseName.replace(TEST_STRIP_RE, '');
  const dir = path.dirname(testRelPath);
  const parentDir = path.dirname(dir);
  const prefix = dir === '.' ? '' : `${dir}/`;
  const parentPrefix = parentDir === '.' ? '' : `${parentDir}/`;

  for (const ext of SOURCE_EXTENSIONS) {
    const c = `${prefix}${base}${ext}`;
    if (knownRelPaths.has(c)) return c;
  }

  for (const srcDir of ['src', 'lib', 'pkg']) {
    for (const ext of SOURCE_EXTENSIONS) {
      const c = `${parentPrefix}${srcDir}/${base}${ext}`;
      if (knownRelPaths.has(c)) return c;
    }
  }

  return null;
};

// ---------------------------------------------------------------------------
// Directory walker
// ---------------------------------------------------------------------------

const walkForIndex = (root) => {
  const files = [];
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (ignoredDirs.has(entry.name) || ignoredFiles.has(entry.name)
        || IGNORED_FILE_PATTERNS.some((pattern) => pattern.test(entry.name))) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!indexableExtensions.has(ext)) continue;
        if ((ext === '.md' || ext === '.markdown') && !isIndexableMarkdownFile(fullPath)) continue;
        files.push(fullPath);
      }
    }
  }
  return files.sort();
};

const readIndexEntry = (fullPath, stat = fs.lstatSync(fullPath)) => {
  if (!stat.isFile() || stat.size > MAX_INDEX_FILE_BYTES) return null;
  const buffer = fs.readFileSync(fullPath);
  if (isBinaryBuffer(buffer)) return null;
  const text=buffer.toString('utf8');
  const { symbols, imports, exports } = extractFileInfo(fullPath, text);
  const contracts=/\.[cm]?[jt]sx?$/i.test(fullPath)?extractHttpContracts(text):[];
  if (!symbols.length && !imports.length && !exports.length && !contracts.length) return null;
  return { mtime: Math.floor(stat.mtimeMs), size: stat.size,
    ctime: stat.ctimeMs, symbols, imports, exports, ...(contracts.length?{contracts}: {}) };
};

// Rebuild derived structures once per batch. Keeping import specifiers lets
// unchanged importers acquire or lose edges when another file is added/deleted.
export const refreshIndexDerived = (index, root) => {
  const invertedIndex = Object.create(null);
  const known = new Set(Object.keys(index.files));
  const edges = [];
  const configured=createConfiguredImportResolver(root,known);
  let importsSeen=0, importsResolved=0;
  for (const [relPath, entry] of Object.entries(index.files)) {
    for (const sym of entry.symbols ?? []) {
      const key = sym.name.toLowerCase();
      (invertedIndex[key] ??= []).push({ path: relPath, line: sym.line,
        kind: sym.kind, ...(sym.parent ? { parent: sym.parent } : {}) });
    }
    const test = isTestFile(relPath);
    const fileDir = path.resolve(root, path.dirname(relPath));
    const targets = new Set();
    for (const spec of entry.imports ?? []) {
      importsSeen++;
      const relative=resolveLocalImport(spec,fileDir,root,known);
      const target = relative ?? configured.resolve(spec,relPath);
      if (target) importsResolved++;
      if (!target || targets.has(target)) continue;
      targets.add(target);
      edges.push({ from: relPath, to: target, kind: 'import', ...(!relative?{basis:'configured_module_resolution'}:{}) });
      if (test) edges.push({ from: relPath, to: target, kind: 'testOf' });
    }
    if (test && targets.size === 0) {
      const target = inferTestTarget(relPath, known);
      if (target) edges.push({ from: relPath, to: target, kind: 'testOf' });
    }
  }
  index.invertedIndex = invertedIndex;
  index.graph = { edges, coverage:{importsSeen,importsResolved,unresolvedOrExternal:importsSeen-importsResolved}, configs:Object.fromEntries(configured.configs) };
  return index;
};

export const buildIndex = (root, progress = null) => {
  const files = walkForIndex(root);
  const index = { version: INDEX_VERSION, root: path.resolve(root), generatedAt: new Date().toISOString(), files: Object.create(null) };
  progress?.report({ phase: 'scanning', total: files.length });
  let processed = 0;
  let lastReportAt = 0;
  for (const fullPath of files) {
    try {
      const entry = readIndexEntry(fullPath);
      if (entry) index.files[path.relative(root, fullPath).replace(/\\/g, '/')] = entry;
    } catch { /* unreadable */ }
    processed++;
    if (progress && (processed - lastReportAt >= 50 || processed - lastReportAt >= files.length * 0.05)) {
      progress.report({ phase: 'indexing', processed, total: files.length,
        percentage: Math.floor(processed / files.length * 100), files: Object.keys(index.files).length });
      lastReportAt = processed;
    }
  }
  progress?.report({ phase: 'resolving', total: Object.keys(index.files).length });
  return refreshIndexDerived(index, root);
};

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

const findSymbolForHit = (index, key, hit) => {
  const symbols = index.files?.[hit.path]?.symbols;
  if (!Array.isArray(symbols)) return null;
  return symbols.find((sym) => sym.name?.toLowerCase() === key && sym.line === hit.line) ?? null;
};

export const queryIndex = (index, symbolName) => {
  if (!index?.invertedIndex) return [];
  const key = symbolName.toLowerCase();
  const hits = Object.hasOwn(index.invertedIndex, key) ? index.invertedIndex[key] : [];
  return hits.map((hit) => {
    const sym = findSymbolForHit(index, key, hit);
    if (!sym) return hit;
    const enriched = { ...hit };
    if (sym.signature && !enriched.signature) enriched.signature = sym.signature;
    if (sym.snippet && !enriched.snippet) enriched.snippet = sym.snippet;
    return enriched;
  });
};

const querySnapshots = new WeakSet();
const relatedCache = new WeakMap();
const buildRelatedLookup = (index) => {
  const byFile = new Map();
  const byDir = new Map();
  const ensure = (file) => {
    if (!byFile.has(file)) byFile.set(file, { imports: [], importedBy: [], tests: [] });
    return byFile.get(file);
  };
  for (const edge of index.graph?.edges ?? []) {
    if (edge.kind === 'import') {
      ensure(edge.from).imports.push(edge.to);
      ensure(edge.to).importedBy.push(edge.from);
    } else if (edge.kind === 'testOf') ensure(edge.to).tests.push(edge.from);
  }
  for (const file of Object.keys(index.files ?? {})) {
    const dir = path.dirname(file);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(file);
  }
  return { byFile, byDir };
};

export const queryRelated = (index, relPath) => {
  const result = { imports: [], importedBy: [], tests: [], neighbors: [] };
  if (!index?.graph?.edges) return result;
  if (querySnapshots.has(index)) {
    let lookup = relatedCache.get(index);
    if (!lookup) {
      lookup = buildRelatedLookup(index);
      relatedCache.set(index, lookup);
    }
    const links = lookup.byFile.get(relPath);
    if (links) {
      result.imports = [...links.imports];
      result.importedBy = [...links.importedBy];
      result.tests = [...links.tests];
    }
    result.neighbors = (lookup.byDir.get(path.dirname(relPath)) ?? []).filter((p) => p !== relPath);
    return result;
  }
  for (const edge of index.graph.edges) {
    if (edge.from === relPath && edge.kind === 'import') result.imports.push(edge.to);
    if (edge.to === relPath && edge.kind === 'import') result.importedBy.push(edge.from);
    if (edge.to === relPath && edge.kind === 'testOf') result.tests.push(edge.from);
  }
  if (index.files) result.neighbors = Object.keys(index.files).filter((p) => p !== relPath && path.dirname(p) === path.dirname(relPath));
  return result;
};

// ---------------------------------------------------------------------------
// Graph coverage per language
// ---------------------------------------------------------------------------

const FULL_GRAPH_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.go']);
const PARTIAL_IMPORT_EXTS = new Set(['.cs', '.kt', '.php', '.swift']);
const INDEXED_EXTS = new Set([...FULL_GRAPH_EXTS, ...PARTIAL_IMPORT_EXTS, '.rs', '.java']);

export const getGraphCoverage = (ext) => {
  const e = ext.toLowerCase();
  if (FULL_GRAPH_EXTS.has(e)) return { imports: 'full', tests: 'full' };
  if (PARTIAL_IMPORT_EXTS.has(e)) return { imports: 'partial', tests: 'partial' };
  if (INDEXED_EXTS.has(e)) return { imports: 'none', tests: 'partial' };
  return { imports: 'none', tests: 'none' };
};

// ---------------------------------------------------------------------------
// Staleness & incremental reindex
// ---------------------------------------------------------------------------

export const isFileStale = (index, relPath, currentMtimeMs) => {
  const entry = index?.files?.[relPath];
  if (!entry) return true;
  return Math.floor(currentMtimeMs) !== entry.mtime;
};

export const reindexFile = (index, root, relPath, { deferDerived = false } = {}) => {
  try {
    const fullPath = resolveSafePath(relPath, root);
    const entry = readIndexEntry(fullPath);
    if (entry) index.files[relPath] = entry;
    else delete index.files[relPath];
  } catch {
    delete index.files[relPath];
  }
  if (!deferDerived) refreshIndexDerived(index, root);
};

export const removeFileFromIndex = (index, relPath, { deferDerived = false } = {}) => {
  delete index.files[relPath];
  if (!deferDerived) {
    // Removing a file cannot introduce edges, so prune derived entries directly.
    for (const [key, hits] of Object.entries(index.invertedIndex ?? {})) {
      const remaining = hits.filter((hit) => hit.path !== relPath);
      if (remaining.length) index.invertedIndex[key] = remaining;
      else delete index.invertedIndex[key];
    }
    if (index.graph?.edges) index.graph.edges = index.graph.edges.filter((edge) => edge.from !== relPath && edge.to !== relPath);
  }
};

export const buildIndexIncremental = (root, progress = null) => {
  const existing = loadIndex(root);
  if (!existing) {
    progress?.report({ phase: 'full_rebuild', reason: 'no_existing_index' });
    const index = buildIndex(root, progress);
    const total = Object.keys(index.files).length;
    return { index, stats: { total, reindexed: total, removed: 0, unchanged: 0, fullRebuild: true } };
  }
  const diskFiles = walkForIndex(root);
  const diskRelPaths = new Set();
  let reindexed = 0;
  let removed = 0;
  let unchanged = 0;
  progress?.report({ phase: 'scanning', total: diskFiles.length });
  for (const fullPath of diskFiles) {
    try {
      const stat = fs.lstatSync(fullPath);
      if (!stat.isFile() || stat.size > MAX_INDEX_FILE_BYTES) continue;
      const relPath = path.relative(root, fullPath).replace(/\\/g, '/');
      diskRelPaths.add(relPath);
      const old = existing.files[relPath];
      if (!old || isFileStale(existing, relPath, stat.mtimeMs) || old.size !== stat.size || old.ctime !== stat.ctimeMs) {
        const entry = readIndexEntry(fullPath, stat);
        if (entry) existing.files[relPath] = entry;
        else delete existing.files[relPath];
        reindexed++;
      } else unchanged++;
    } catch { /* skip unreadable */ }
  }
  for (const relPath of Object.keys(existing.files)) {
    if (!diskRelPaths.has(relPath)) {
      delete existing.files[relPath];
      removed++;
    }
  }
  refreshIndexDerived(existing, root);
  existing.generatedAt = new Date().toISOString();
  return { index: existing, stats: { total: Object.keys(existing.files).length, reindexed, removed, unchanged, fullRebuild: false } };
};

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

const indexSnapshots = new Map();
const MAX_INDEX_SNAPSHOTS = 3;
const indexIdentity = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

export const persistIndex = async (index, root) => {
  const indexPath = resolveIndexPath(root);
  const temporary = `${indexPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fsp.mkdir(path.dirname(indexPath), { recursive: true });
    await fsp.writeFile(temporary, JSON.stringify(index), 'utf8');
    await fsp.rename(temporary, indexPath);
    indexSnapshots.delete(indexPath);
    return true;
  } catch {
    await fsp.unlink(temporary).catch(() => {});
    return false;
  }
};

export const loadIndex = (root) => {
  try {
    const index = JSON.parse(fs.readFileSync(resolveIndexPath(root), 'utf8'));
    return index.version === INDEX_VERSION && (!process.env.DEVCTX_INDEX_DIR || index.root === path.resolve(root)) ? index : null;
  } catch { return null; }
};

// Read-only consumers share a bounded snapshot rather than parsing a potentially
// huge JSON graph on every search, read, and graph expansion. Writers keep loadIndex.
export const loadIndexForQuery = (root) => {
  const indexPath = resolveIndexPath(root);
  try {
    const identity = indexIdentity(fs.statSync(indexPath));
    const cached = indexSnapshots.get(indexPath);
    if (cached?.identity === identity && cached.index.root === path.resolve(root)) {
      indexSnapshots.delete(indexPath);
      indexSnapshots.set(indexPath, cached);
      return cached.index;
    }
    const index = loadIndex(root);
    if (!index) return null;
    querySnapshots.add(index);
    indexSnapshots.delete(indexPath);
    indexSnapshots.set(indexPath, { identity, index });
    while (indexSnapshots.size > MAX_INDEX_SNAPSHOTS) indexSnapshots.delete(indexSnapshots.keys().next().value);
    return index;
  } catch {
    indexSnapshots.delete(indexPath);
    return null;
  }
};
