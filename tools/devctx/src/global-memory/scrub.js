const KNOWN_SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bauthorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{4,}["']?/gi,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{16,}/gi,
  /\b(?:sk-(?:ant-|proj-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza)[A-Za-z0-9_-]{16,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s'"]+/gi,
  /https?:\/\/[^\s/@:'"]+:[^\s/@'"]+@[^\s'"]+/gi,
];
const SECRET_PATTERNS = [...KNOWN_SECRET_PATTERNS,
  // Quoted values may contain punctuation/spaces; unquoted values stop at
  // a shell/JSON delimiter. Do not mask ordinary prose mentioning passwords.
  /--(?:api[_-]?key|token|password|secret|passwd)(?:[ \t]+|=)(?!\[REDACTED\])(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s;|]+)/gi,
  /\b(?:[\w-]*[_-])?(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|pwd|authorization|aws_access_key_id|aws_secret_access_key)["']?\s*[:=]\s*(?!\[REDACTED\])(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s,;)}\]'"<>]{1,})/gi,
];
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

const HOME_PATH_RE = /\/home\/[^/\s'"]+/g;
const USER_PATH_RE = /\/Users\/[^/\s'"]+/g;
const WIN_USER_RE = /C:\\Users\\[^\\/\s'"]+/g;

const REDACTION = '[REDACTED]';

export const redactSecrets = content => typeof content === 'string'
  ? SECRET_PATTERNS.reduce((value, pattern) => value.replace(pattern, REDACTION), content)
  : content;

export const scrubContent = (content) => {
  if (typeof content !== 'string') return content;
  let cleaned = redactSecrets(content).replace(EMAIL_RE, REDACTION);
  cleaned = cleaned.replace(HOME_PATH_RE, '~').replace(USER_PATH_RE, '~').replace(WIN_USER_RE, '~');
  return cleaned;
};

export const containsLikelySecret = (content, {knownOnly=false}={}) => {
  if (typeof content !== 'string') return false;
  return (knownOnly?KNOWN_SECRET_PATTERNS:SECRET_PATTERNS).some((re) => {
    re.lastIndex = 0;
    return re.test(content);
  });
};

export const hashProjectPath = (absolutePath) => {
  if (!absolutePath || typeof absolutePath !== 'string') return null;
  let hash = 0x811c9dc5;
  for (let i = 0; i < absolutePath.length; i += 1) {
    hash ^= absolutePath.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `proj-${hash.toString(36)}`;
};
