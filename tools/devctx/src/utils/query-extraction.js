const INTENT_KEYWORDS = {
  debug: ['debug', 'debugging', 'fix', 'fixing', 'error', 'bug', 'crash', 'fail', 'failure', 'failing', 'broken', 'issue', 'trace', 'blocked'],
  tests: ['test', 'testing', 'suite', 'spec', 'coverage', 'assert', 'mock', 'jest', 'vitest'],
  config: ['config', 'configuration', 'configure', 'env', 'setup', 'deploy', 'deployment', 'docker', 'ci', 'terraform', 'yaml', 'secret', 'secrets', 'settings', 'database'],
  docs: ['doc', 'readme', 'explain', 'document', 'documentation', 'guide'],
  implementation: ['implement', 'implementation', 'add', 'create', 'build', 'feature', 'refactor', 'refactoring', 'update', 'modify'],
};

const SPANISH_INTENT_KEYWORDS = {
  debug: ['corrige', 'corregir', 'arregla', 'arreglar', 'fallo', 'fallos', 'falla', 'depura', 'depurar', 'excepcion'],
  tests: ['prueba', 'pruebas', 'cobertura', 'testea'],
  config: ['configura', 'configurar', 'configuracion', 'despliega', 'despliegue', 'entorno'],
  docs: ['explica', 'explicar', 'documenta', 'documentacion', 'guia'],
  implementation: ['implementa', 'implementar', 'anade', 'anadir', 'agrega', 'crea', 'crear', 'refactoriza', 'modifica', 'actualiza'],
};
const normalizeWords = (value) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const spanishIntentWords = new Set(Object.values(SPANISH_INTENT_KEYWORDS).flat());

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'is', 'are',
  'was', 'were', 'be', 'been', 'and', 'or', 'but', 'not', 'this', 'that', 'it',
  'how', 'what', 'where', 'when', 'why', 'which', 'who', 'do', 'does', 'did',
  'has', 'have', 'had', 'from', 'by', 'about', 'into', 'my', 'our', 'your',
  'can', 'could', 'will', 'would', 'should', 'may', 'might', 'i', 'we', 'you',
  'all', 'each', 'every', 'me', 'us', 'them', 'its',
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'del', 'para', 'por', 'que', 'como', 'con', 'sin', 'este', 'esta', 'estos', 'estas', 'donde', 'cuando', 'cual', 'sobre', 'de', 'al', 'y', 'dentro', 'sus', 'su', 'en', 'quiero', 'necesito', 'dime', 'busca', 'buscar', 'muestra', 'revisa', 'revisar',
]);

// Natural-language queries only: never strip words from literal needles.
export const isQueryStopWord = word => STOP_WORDS.has(normalizeWords(word));
export const conceptQueryTerms = query => [...new Set(
  (String(query).match(/[\p{L}\p{N}_]+/gu) ?? [])
    .filter(word => word.length >= 2 && !isQueryStopWord(word))
    .map(word => word.toLowerCase())
)].slice(0, 12);

const LOW_SIGNAL_QUERY_WORDS = new Set([
  'find', 'show', 'list', 'get', 'search', 'locate', 'lookup', 'look', 'check',
  'inspect', 'review', 'analyze', 'analyse', 'understand', 'explore', 'read',
  'open', 'walk', 'help', 'need', 'want', 'please', 'context', 'preview',
  'recall', 'stuff', 'thing', 'things', 'happen', 'happens', 'handle', 'handles',
  'handling', 'wired', 'declare', 'declared', 'defined', 'owns', 'owner', 'existing',
  'exercise', 'exercises', 'before', 'main', 'shared', 'related', 'across', 'split',
  'live', 'lives', 'surface', 'public', 'entry', 'point', 'path', 'logic', 'covers',
  'api', 'apis', 'flow', 'flows', 'file', 'files', 'onboarding', 'app', 'application', 'load', 'loads', 'loaded',
]);

const IDENTIFIER_RE = /\b[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*\b|\b[A-Z][a-zA-Z0-9]{2,}\b|\b[a-z]{2,}_[a-z_]+\b/g;
const QUERY_TOKEN_RE = /[\p{L}\p{N}_]+/gu;

const uniqueList = (items = []) => [...new Set(items.filter(Boolean))];

export const inferIntent = (task) => {
  const words = new Set(normalizeWords(task).match(/[a-z0-9_]+/g) ?? []);
  // Match complete words, with explicit plurals; identifiers/path fragments are not intent commands.
  let best = 'explore';
  let bestScore = 0;

  for (const [intent, keywords] of Object.entries(INTENT_KEYWORDS)) {
    const score = keywords.filter((kw) => words.has(kw) || words.has(kw + 's') || words.has(kw + 'es')).length
      + (SPANISH_INTENT_KEYWORDS[intent] ?? []).filter((kw) => words.has(kw)).length;
    if (score > bestScore) { bestScore = score; best = intent; }
  }

  return best;
};

const extractCompoundQueries = (task) => {
  const lowerTask = task.toLowerCase();
  const queries = [];

  if (/\b(create[-\s]+user|user[-\s]+creation)\b/.test(lowerTask)) {
    queries.push('createUser');
  }

  if (/\bjwt[-\s]+secret\b/.test(lowerTask)) {
    queries.push('jwtSecret');
  }

  return queries;
};

const filterRedundantPromptQueries = (queries, compoundQueries) => {
  const lowerCompoundQueries = new Set(compoundQueries.map((query) => query.toLowerCase()));
  return queries.filter((query) => {
    const lowerQuery = query.toLowerCase();
    if (lowerCompoundQueries.has('jwtsecret') && lowerQuery === 'jwt') return false;
    return true;
  });
};

export const extractSymbolCandidates = (task) => {
  const compoundQueries = extractCompoundQueries(task);
  return uniqueList([
    ...compoundQueries,
    ...filterRedundantPromptQueries(task.match(IDENTIFIER_RE) || [], compoundQueries),
  ]);
};

const isLikelyCodeSymbol = (token) =>
  token.includes('_')
  || /\d/.test(token)
  || /[a-z][A-Z]/.test(token)
  || /[A-Z]{2,}/.test(token);

const scoreKeywordQuery = (token, lowerTask) => {
  let score = Math.min(token.length, 8);
  const position = lowerTask.indexOf(token);
  if (position >= 0) score += Math.max(0, 16 - position);
  if (token.length >= 12) score += 1;
  return score;
};

const extractKeywordQueries = (task, { allowIntentKeywords = false } = {}) => {
  const intentKws = new Set(Object.values(INTENT_KEYWORDS).flat());
  const lowerTask = task.toLowerCase();
  const compoundQueries = extractCompoundQueries(task);

  return filterRedundantPromptQueries(
    [...new Set((task.match(QUERY_TOKEN_RE) || [])
      .map((token) => token.toLowerCase())
      .filter((token) => {
        if (token.length <= 2) return false;
        if (/^\d+$/.test(token)) return false;
        if (STOP_WORDS.has(token)) return false;
        if (LOW_SIGNAL_QUERY_WORDS.has(token)) return false;
        if (!allowIntentKeywords && (intentKws.has(token) || spanishIntentWords.has(normalizeWords(token)))) return false;
        return true;
      })
      .sort((a, b) => scoreKeywordQuery(b, lowerTask) - scoreKeywordQuery(a, lowerTask)
        || lowerTask.indexOf(a) - lowerTask.indexOf(b)
        || b.length - a.length
        || a.localeCompare(b)))],
    compoundQueries,
  );
};

// Technical vocabulary only: local, deterministic, and bounded. These terms
// are additional searches, never reported as matches for the original wording.
const TECHNICAL_ALIASES = new Map([
  ['renovacion', 'refresh'], ['renovar', 'refresh'], ['renueva', 'refresh'],
  ['recuperar', 'restore'], ['recuperacion', 'restore'], ['restaurar', 'restore'],
  ['sesion', 'session'], ['sesiones', 'session'], ['caducada', 'expired'], ['caducado', 'expired'],
  ['caducidad', 'expiration'], ['expiracion', 'expiration'], ['expirado', 'expired'],
  ['acceso', 'access'], ['autenticacion', 'auth'], ['autorizacion', 'authorization'],
  ['usuario', 'user'], ['usuarios', 'user'], ['pedido', 'order'], ['pedidos', 'order'],
  ['movil', 'mobile'], ['moviles', 'mobile'], ['detalle', 'detail'], ['detalles', 'detail'],
  ['pago', 'payment'], ['pagos', 'payment'], ['factura', 'invoice'], ['facturas', 'invoice'],
  ['contrasena', 'password'], ['registro', 'register'],
  ['cache', 'cache'], ['dependencias', 'dependencies'], ['esquema', 'schema'],
  ['validacion', 'validation'], ['validar', 'validate'], ['busqueda', 'search'],
  ['archivo', 'file'], ['archivos', 'files'], ['ruta', 'route'], ['rutas', 'routes'],
  ['renouvellement', 'refresh'], ['renouveler', 'refresh'], ['expiree', 'expired'],
  ['utilisateur', 'user'], ['connexion', 'login'], ['paiement', 'payment'],
  ['commande', 'order'], ['facture', 'invoice'], ['recherche', 'search'],
  ['sessao', 'session'], ['acesso', 'access'], ['renovacao', 'refresh'],
  ['pagamento', 'payment'], ['senha', 'password'],
  ['anmeldung', 'login'], ['benutzer', 'user'], ['bestellung', 'order'],
  ['zahlung', 'payment'], ['sitzung', 'session'], ['abgelaufen', 'expired'],
]);
export const extractTechnicalAliases = task => uniqueList(
  (normalizeWords(task).match(QUERY_TOKEN_RE) ?? []).map(word => TECHNICAL_ALIASES.get(word))
).slice(0, 5);

const extractExpandedQueries = (task) => {
  const lowerTask = task.toLowerCase();
  const queries = [...extractCompoundQueries(task)];

  if (/\b(container|docker|image|deploy|deployment)\b/.test(lowerTask)) {
    queries.push('FROM');
  }

  return queries;
};

const extractFallbackSearchQuery = (task) => {
  const symbolFallback = extractSymbolCandidates(task).find(isLikelyCodeSymbol);
  if (symbolFallback) return symbolFallback;

  const keywordFallback = extractKeywordQueries(task, { allowIntentKeywords: true })[0];
  if (keywordFallback) return keywordFallback;

  return task.trim();
};

export const extractSearchQueries = (task) => {
  const symbolQueries = extractSymbolCandidates(task)
    .filter(isLikelyCodeSymbol)
    .filter((candidate) => !LOW_SIGNAL_QUERY_WORDS.has(candidate.toLowerCase()) && !STOP_WORDS.has(candidate.toLowerCase()));
  const keywordQueries = extractKeywordQueries(task);
  const queries = [];
  const seen = new Set();

  for (const candidate of [...symbolQueries, ...extractTechnicalAliases(task), ...keywordQueries]) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(candidate);
  }

  return queries.slice(0, 3);
};

const LITERAL_PATTERN_MARKERS = [
  { pattern: /\/\*\*/, literal: '/**' },
  { pattern: /\/\*/, literal: '/*' },
  { pattern: /\/\/\s*TODO/, literal: 'TODO' },
  { pattern: /\/\/\s*FIXME/, literal: 'FIXME' },
  { pattern: /\/\/\s*XXX/, literal: 'XXX' },
  { pattern: /\/\/\s*HACK/, literal: 'HACK' },
  { pattern: /console\.log/, literal: 'console.log' },
  { pattern: /console\.error/, literal: 'console.error' },
  { pattern: /debugger/, literal: 'debugger' },
];

export const extractLiteralPatterns = (task) => {
  const patterns = [];
  
  for (const marker of LITERAL_PATTERN_MARKERS) {
    if (marker.pattern.test(task)) {
      patterns.push(marker.literal);
    }
  }
  
  return patterns;
};

export { extractExpandedQueries, extractFallbackSearchQuery, extractKeywordQueries };
