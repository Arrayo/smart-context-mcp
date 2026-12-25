import { redactSecrets, containsLikelySecret } from '../global-memory/scrub.js';
const TODO_RE = /\b(?:TODO|FIXME|XXX|HACK)\b/i;
const CONSOLE_RE = /\bconsole\.(log|debug|info)\(/;
const PRINT_RE = /\b(?:print|System\.out\.println|fmt\.Println)\(/;
const DEBUGGER_RE = /\bdebugger\s*;?/;
const EVAL_RE = /\beval\s*\(/;
const NEW_FUNCTION_RE = /\bnew\s+Function\s*\(/;
const PROCESS_EXIT_RE = /\bprocess\.exit\s*\(/;
const AS_ANY_RE = /\bas\s+any\b/;
const COLON_ANY_RE = /:\s*any\b/;
const ALERT_RE = /\balert\s*\(/;
const HARDCODED_SECRET_RE = /\b(?:[\w-]*[_-])?(?:api[_-]?key|secret|token|password|passwd|pwd)["']?\s*[:=]\s*(?:"[^"\r\n]{3,}"|'[^'\r\n]{3,}')/i;

const CHECKS = [
  { kind: 'todo', severity: 'low', re: TODO_RE, message: 'TODO/FIXME/XXX/HACK marker added' },
  { kind: 'console-log', severity: 'med', re: CONSOLE_RE, message: 'console.log left in code' },
  { kind: 'print-stmt', severity: 'med', re: PRINT_RE, message: 'print/println left in code' },
  { kind: 'debugger', severity: 'high', re: DEBUGGER_RE, message: 'debugger statement left in code' },
  { kind: 'eval', severity: 'high', re: EVAL_RE, message: 'use of eval()' },
  { kind: 'new-function', severity: 'high', re: NEW_FUNCTION_RE, message: 'dynamic Function() constructor' },
  { kind: 'process-exit', severity: 'high', re: PROCESS_EXIT_RE, message: 'process.exit() inside library/business code' },
  { kind: 'any-type', severity: 'med', re: AS_ANY_RE, message: '"as any" cast — loses type safety' },
  { kind: 'any-annot', severity: 'med', re: COLON_ANY_RE, message: '": any" annotation — loses type safety' },
  { kind: 'alert', severity: 'med', re: ALERT_RE, message: 'alert() call' },
  { kind: 'hardcoded-secret', severity: 'high', re: HARDCODED_SECRET_RE, message: 'possible hardcoded secret' },
];

const TEST_FILE_HINT_RE = /(?:\.(?:test|spec)\.[jt]sx?$|__tests__|_test\.go$|test_\w+\.py$|Tests?\.(?:cs|kt|swift)$|_test\.(?:cs|kt)$|Test\.php$)/;

export const isTestPath = (rel) => TEST_FILE_HINT_RE.test(rel);

const LAYER_RULES = [
  { layer: 'domain', re: /(?:^|\/)(?:domain|entities?|value-objects?|aggregates?)\//i },
  { layer: 'application', re: /(?:^|\/)(?:application|use-cases?|services?|app)\//i },
  { layer: 'infrastructure', re: /(?:^|\/)(?:infrastructure|infra|adapters?|repositories?|persistence|controllers?|handlers?|routes?|api)\//i },
  { layer: 'presentation', re: /(?:^|\/)(?:presentation|ui|views?|components?|pages?)\//i },
];

export const detectLayer = (relPath) => {
  for (const rule of LAYER_RULES) {
    if (rule.re.test(relPath)) return rule.layer;
  }
  return null;
};

const parseHunks = (diffText) => {
  const hunks = [];
  if (!diffText) return hunks;
  const lines = diffText.split('\n');
  let current = null;
  for (const line of lines) {
    const header = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) {
      if (current) hunks.push(current);
      current = { startNewLine: parseInt(header[1], 10), addedLines: [], removedLines: [] };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      current.addedLines.push({ line: current.startNewLine++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      current.removedLines.push(line.slice(1).trim());
    } else if (line.startsWith(' ')) {
      current.startNewLine += 1;
    }
  }
  if (current) hunks.push(current);
  return hunks;
};

export const detectIssuesInDiff = (diffText, { relPath } = {}) => {
  const issues = [];
  const hunks = parseHunks(diffText);

  for (const hunk of hunks) {
    for (const { line, text } of hunk.addedLines) {
      const trimmed = text.trimStart();
      if (!trimmed) continue;
      if(containsLikelySecret(text,{knownOnly:true})){
        issues.push({kind:'hardcoded-secret',severity:'high',line,message:'Possible hardcoded credential; value withheld.'});
      }
      if (/^(?:\/\/|#|\*|<!--)/.test(trimmed) && !TODO_RE.test(trimmed)) continue;

      for (const check of CHECKS) {
        if (check.kind==='hardcoded-secret'&&containsLikelySecret(text,{knownOnly:true}))continue;
        if (check.re.test(text)) {
          issues.push({
            kind: check.kind,
            severity: check.severity,
            line,
            snippet: check.kind==='hardcoded-secret'?undefined:redactSecrets(text.trim()).slice(0,160),
            message: check.message,
          });
        }
      }
    }
    if(/\.[cm]?[jt]sx?$/i.test(relPath||'')){
      const added=hunk.addedLines.map(entry=>entry.text.trim());
      for(const old of hunk.removedLines){
        if(/\bawait\s+/.test(old)&&added.includes(old.replace(/\bawait\s+/,'')))
          issues.push({kind:'await-removed',severity:'med',message:'Await removed from an otherwise identical statement; check asynchronous ordering.',line:hunk.addedLines[0]?.line});
        if(/^if\s*\(.*(?:\bnull\b|\bundefined\b|!\s*[\w.]+).*\)/.test(old)&&!added.some(text=>/^if\s*\(/.test(text)))
          issues.push({kind:'guard-removed',severity:'med',message:'A null/undefined or falsy guard was removed; check replacement validation.',line:hunk.addedLines[0]?.line});
        if(/^for\s*\(/.test(old)&&added.some(text=>/^for\s*\(/.test(text)&&text.replace(/\s/g,'')!==old.replace(/\s/g,'')&&(/<|>/.test(text)||/length/.test(text))))
          issues.push({kind:'loop-boundary-changed',severity:'med',message:'Loop bounds changed; check first/last item and empty input.',line:hunk.addedLines[0]?.line});
      }
    }
  }

  if (relPath && /\.tsx?$/.test(relPath) === false) {
    return issues.filter((i) => i.kind !== 'any-type' && i.kind !== 'any-annot');
  }
  return issues;
};

export const summarizeIssues = (issues) => {
  const counts = { high: 0, med: 0, low: 0 };
  for (const i of issues) counts[i.severity] = (counts[i.severity] ?? 0) + 1;
  return counts;
};

export const _internal = { CHECKS, parseHunks };
