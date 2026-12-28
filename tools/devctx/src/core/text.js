import { scrubContent, redactSecrets } from '../global-memory/scrub.js';

export const clean = value => scrubContent(value);
export const normal = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/\s+/g,' ').trim();
const stop = new Set('a an the and or of for to from on in is are was were be been with by that this it its as at can could should would will do does did have has had what where when how why use using used get set fix change code work task project file function test run result error issue problem done completed working updated el la los las un una unos unas de del al en por para con que como cual quien cuando donde es son se su sus este esta esto lo hacer hecho usar usado codigo archivo tarea proyecto prueba pruebas error problema arreglar funciona'.split(' '));
// Small, transparent, offline technical bilingual vocabulary; never claim general semantic understanding.
const groups = [
  'timer timers temporizador temporizadores clock clocks reloj relojes',
  'flaky unstable intermittent intermitente inestable',
  'cache caching cacheado caches',
  'authentication auth autenticacion autenticar',
  'authorization permission permisos permiso autorizacion',
  'database databases db bd',
  'memory memoria knowledge conocimiento',
  'session sessions sesion sesiones',
  'branch branches rama ramas',
  'payment payments pago pagos',
  'invoice invoices factura facturas',
  'order orders pedido pedidos orden ordenes',
  'mobile movil moviles',
  'detail details detalle detalles',
  'date dates fecha fechas',
  'time tiempo hora horario',
  'retry retries retrying retried reintento reintentos reintentar',
  'failure failures failed fallo fallos fallido',
  'timeout timeouts espera',
  'validation validate validar validacion',
  'duplicate duplicates duplicado duplicados duplicacion',
  'network red',
  'request requests peticion peticiones solicitud solicitudes',
  'response responses respuesta respuestas',
  'token tokens',
  'render rendering renderizado',
  'hook hooks',
  'concurrency concurrent concurrencia concurrente',
  'migration migrations migracion migraciones',
  'delete deleted remove removed borrar eliminado eliminar',
  'stale obsoleto obsoleta desactualizado',
  'sum total suma sumar importe amount',
  'discount discounts descuento descuentos rebaja rebajas',
  'round rounding rounded redondeo redondear redondeado',
  'currency currencies moneda monedas divisa divisas',
  'decimal decimals decimales',
  'race races carrera carreras',
  'lock locks locking bloqueo bloqueos bloquear',
  'deadlock deadlocks interbloqueo interbloqueos',
  'rollback rollbacks reversion revertir revertido',
  'transaction transactions transaccion transacciones',
  'pagination paging paginacion paginar',
  'serialization serialize serializacion serializar',
  'deserialization deserialize deserializacion deserializar',
  'timezone timezones',
  'merge merged fusion fusionar',
  'dependency dependencies dependencia dependencias',
  'undefined indefinido indefinida',
  'null nulo nula',
  'empty vacio vacia vacios vacias',
  'fallback alternative alternativa respaldo',
  'refresh refreshing refrescar refresco',
  'expired expiration expiry caducado caducada caducidad expiracion',
  'overflow desbordamiento',
  'mutation mutate mutacion mutar',
  'immutable immutability inmutable inmutabilidad',
  'dropdown dropdowns desplegable desplegables',
  'close closes closing closed cerrar cierre cerrado cierra cerrando',
  'crash crashes crashed crashing cuelgue cuelgues colgar',
  'open opens opened opening abrir apertura abierto abre',
  'click clicks clicking clicked clic pulsar pulsacion',
  'menu menus',
  'button buttons boton botones',
  'dialog dialogs modal modals ventana ventanas',
  'scroll scrolls scrolling desplazamiento desplazar',
  'focus focused focusing foco enfocar',
  'freeze freezes freezing frozen congelar congelado',
  'connection connections conexion conexiones conectar',
  'disconnect disconnected desconectar desconexion',
  'save saves saved saving guardar guardado',
  'load loads loading loaded cargar carga cargando',
  'fetch fetching fetched obtener descarga',
  'filter filters filtering filtered filtro filtros filtrar',
  'list lists lista listas',
  'query queries consulta consultas',
  'sort sorting sorted ordenar ordenacion',
  'display displays displaying mostrar muestra visualizacion',
  'missing absent falta faltante',
  'exist exists existed existing existe existen existir',
  'hang hangs hanging hung colgado',
  'exception exceptions excepcion excepciones',
  'user users usuario usuarios',
];
const aliases = new Map(groups.flatMap(group => {
  const words = group.split(' '); return words.map(word => [word, words[0]]);
}));
// Conservative inflection reduction for unknown English tokens. Do not
// expand arbitrary substrings or rely on spelling distance for technical IDs.
const canonicalWord = word => {
  if(aliases.has(word))return aliases.get(word);
  if(/^[a-z]{5,}ies$/.test(word))return word.slice(0,-3)+'y';
  if(/^[a-z]{5,}(?:ches|shes|sses|xes|zzes)$/.test(word))return word.slice(0,-2);
  if(/^[a-z]{7,}ing$/.test(word))return word.slice(0,-3);
  if(/^[a-z]{6,}ed$/.test(word))return word.slice(0,-2);
  if(/^[a-z]{5,}s$/.test(word)&&!/(ss|us|is|ous)$/.test(word))return aliases.get(word.slice(0,-1))??word.slice(0,-1);
  return word;
};
export const words = text => new Set(normal(String(text ?? '').replace(/\bbase(?:s)? de datos\b/gi,'database').replace(/\bzonas? horarias?\b/gi,'timezone').replace(/\b(?:SQLite|PostgreSQL|JavaScript|TypeScript|GitHub|GitLab|WebSocket|GraphQL|NodeJS)\b/gi,word=>word.toLowerCase()).replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/([A-Z])([A-Z][a-z])/g,'$1 $2'))
  .split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 1 && !stop.has(word)).map(canonicalWord));
export const similarity = (a,b) => {
  const left=words(a), right=words(b);
  return [...left].filter(word=>right.has(word)).length / Math.max(1,new Set([...left,...right]).size);
};
export const negated = text => /\b(no|not|never|nunca|cannot|cant|sin|without|unsupported|unavailable|doesn.t|isn.t)\b/i.test(normal(text));
export const normalizedKey = text => normal(text).replace(/[^\p{L}\p{N}:./_-]+/gu,'-').replace(/^-+|-+$/g,'');

// These common technical labels are not implicit ticket keys. An explicit
// ticket parameter always overrides inference.
const technicalLabel=/^(?:UTF-(?:8|16|32)|SHA-(?:1|224|256|384|512)|HTTP-[123]|AES-(?:128|192|256)|TLS-[123]|ISO-8601)$/;
const ticketPattern=/\b[A-Z][A-Z0-9]{1,14}-\d+\b/g;
const allowedTicket=ticket=>{
  const prefix=ticket.split('-')[0];
  const prefixes=(process.env.DEVCTX_TICKET_PREFIXES||'').toUpperCase().split(/[ ,;]+/).filter(Boolean);
  return !technicalLabel.test(ticket)&&!['CLAUDE','CODEX','CURSOR','QWEN','TMP','TEMP'].includes(prefix)&&(!prefixes.length||prefixes.includes(prefix));
};
// Natural language only: don't infer Jira tickets from paths, URLs or filenames.
export const inferredTickets = text => [...new Set(String(text||'').split(/\s+/)
  .filter(token=>!/[\\/]/.test(token)&&!/[A-Za-z0-9-]+\.([a-z0-9]+)(?:$|[),;])/i.test(token))
  .flatMap(token=>token.match(ticketPattern)||[]).filter(allowedTicket))];
export const branchTickets = branch => [...new Set((String(branch||'').toUpperCase().match(ticketPattern)||[]).filter(allowedTicket))];
export const inferredTicket = text => {const tickets=inferredTickets(text);return tickets.length===1?tickets[0]:null;};
export const branchTicket = text => {const tickets=branchTickets(text);return tickets.length===1?tickets[0]:null;};

// Guard the persistence boundary as well as MCP output. Identifiers and
// anchors cannot be silently rewritten: that would redirect unrelated tasks.
export const redactValue = value => {
  if(typeof value==='string')return redactSecrets(value);
  if(Array.isArray(value))return value.map(redactValue);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,v])=>[redactSecrets(key),redactValue(v)]));
  return value;
};
const identityFields=new Set(['taskId','ticket','branch','key','evidenceId','files','symbols','commit']);
export const requireSafeIdentity = value => {
  if(typeof value==='string'&&redactSecrets(value)!==value)throw new Error('Potential secret in an identifier or file/symbol anchor; use a non-secret identifier.');
  if(Array.isArray(value))value.forEach(requireSafeIdentity);
};
export const safeRequest = args => {
  const visit=(value,key)=>{
    if(identityFields.has(key))requireSafeIdentity(value);
    if(Array.isArray(value))return value.map(item=>visit(item,key));
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,visit(v,k)]));
    return redactSecrets(value);
  };
  return visit(args);
};
export const reportRedaction=(result,changed)=>{
  const visible=redactValue(result);
  return {...visible,...(changed||JSON.stringify(visible).includes('[REDACTED]')?{redactionWarning:'Potential secrets were masked in inputs or returned data. Existing databases/backups are not purged; do not store credentials in DevCtx.'}:{})};
};
