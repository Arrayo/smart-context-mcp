import { scrubContent } from '../global-memory/scrub.js';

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
  'retry retries reintento reintentos reintentar',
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
];
const aliases = new Map(groups.flatMap(group => {
  const words = group.split(' '); return words.map(word => [word, words[0]]);
}));
export const words = text => new Set(normal(String(text ?? '').replace(/\bbase(?:s)? de datos\b/gi,'database').replace(/\bzonas? horarias?\b/gi,'timezone').replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/([A-Z])([A-Z][a-z])/g,'$1 $2'))
  .split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 1 && !stop.has(word))
  .map(word => aliases.get(word) ?? (/^[a-z]{5,}s$/.test(word) && !/(ss|us|is|ous)$/.test(word) ? aliases.get(word.slice(0,-1)) ?? word.slice(0,-1) : word)));
export const similarity = (a,b) => {
  const left=words(a), right=words(b);
  return [...left].filter(word=>right.has(word)).length / Math.max(1,new Set([...left,...right]).size);
};
export const negated = text => /\b(no|not|never|nunca|cannot|cant|sin|without|unsupported|unavailable|doesn.t|isn.t)\b/i.test(normal(text));
export const normalizedKey = text => normal(text).replace(/[^\p{L}\p{N}:./_-]+/gu,'-').replace(/^-+|-+$/g,'');

// These common technical labels are not implicit ticket keys. An explicit
// ticket parameter always overrides inference.
const technicalLabel=/^(?:UTF-(?:8|16|32)|SHA-(?:1|224|256|384|512)|HTTP-[123]|AES-(?:128|192|256)|TLS-[123]|ISO-8601)$/;
export const inferredTickets = text => [...new Set((String(text||'').match(/\b[A-Z][A-Z0-9]{1,14}-\d+\b/gi)||[])
  .map(ticket=>ticket.toUpperCase()).filter(ticket=>!technicalLabel.test(ticket)))];
export const inferredTicket = text => {
  const tickets=inferredTickets(text);
  return tickets.length===1?tickets[0]:null;
};
