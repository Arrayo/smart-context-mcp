import { z } from 'zod';
const line = z.string().min(1).max(4000);
const identifier = z.string().min(1).max(240).regex(/^[\p{L}\p{N}:_.\/@-]+$/u);
const strings = z.array(line).max(100);
const revision=z.number().int().min(1);
const offset=z.number().int().min(0).optional();
const limit=z.number().int().min(1).max(50).optional();
const status=z.enum(['open','blocked','completed','archived']);
const outcome=z.enum(['worked','failed','partial','unverified']);
const lesson=z.object({key:identifier,expectedRevision:revision.optional(),text:z.string().min(1).max(24000),
  evidence:z.string().min(1).max(24000),outcome:outcome,files:strings.optional(),symbols:strings.optional(),tags:strings.optional(),evidenceId:identifier.optional()}).strict();
const taskUpdate=z.object({
  goal:line.optional(),nextStep:z.string().max(8000).optional(),currentFocus:z.string().max(8000).optional(),waitingFor:z.string().max(4000).optional(),
  status:status.optional(),questions:strings.optional(),blockers:strings.optional(),completed:strings.optional(),decisions:strings.optional(),
  attempts:strings.optional(),files:strings.optional(),symbols:strings.optional(),
  append:z.object({questions:strings.optional(),blockers:strings.optional(),completed:strings.optional(),decisions:strings.optional(),attempts:strings.optional(),files:strings.optional(),symbols:strings.optional()}).strict().optional(),
  lessons:z.array(lesson).max(12).optional(),
}).strict();
const counts=z.object({total:z.number().int().min(0),executed:z.number().int().min(0),passed:z.number().int().min(0),failed:z.number().int().min(0)})
  .strict().refine(c=>c.total>=c.executed&&c.executed===c.passed+c.failed,'Inconsistent test counts.');
const test=z.object({command:line,exitCode:z.number().int(),counts:counts.optional(),output:z.string().max(1000000).optional(),
  commit:z.string().regex(/^[a-f0-9]{40,64}$/i).optional(),files:strings.optional(),evidenceId:identifier.optional()}).strict();
export const taskSchema=z.object({
  action:z.enum(['start','get','list','save','close','archive','reset','record_test','evidence','activity','overview']),
  repository:line.optional(),taskId:identifier.optional(),ticket:identifier.optional(),branch:line.optional(),goal:line.optional(),newTask:z.boolean().optional(),
  expectedRevision:revision.optional(),update:taskUpdate.optional(),test:test.optional(),status:status.optional(),offset,limit,
}).strict();
export const memorySchema=z.object({
  action:z.enum(['search','list','get','save','invalidate','delete']),repository:line.optional(),scope:z.enum(['project','global']).optional(),
  key:identifier.optional(),expectedRevision:revision.optional(),query:line.optional(),text:z.string().min(1).max(24000).optional(),
  evidence:z.string().min(1).max(24000).optional(),outcome:outcome.optional(),status:z.enum(['active','invalidated','deleted']).optional(),
  files:strings.optional(),symbols:strings.optional(),tags:strings.optional(),evidenceId:identifier.optional(),offset,limit,
}).strict();
export const reviewSchema=z.object({ref:z.string().min(1).max(250).optional(),maxFiles:z.number().int().min(1).max(100).optional(),
  maxCallers:z.number().int().min(0).max(20).optional(),maxTests:z.number().int().min(0).max(20).optional(),taskId:identifier.optional(),repository:line.optional()}).strict();
const allows={
  task:{
    overview:'status offset limit',start:'taskId ticket branch goal newTask update',get:'taskId',list:'goal status offset limit',
    save:'taskId expectedRevision update',close:'taskId expectedRevision update',archive:'taskId expectedRevision',
    reset:'taskId expectedRevision',record_test:'taskId test',evidence:'taskId offset limit',activity:'taskId offset limit',
  },
  memory:{
    search:'scope query files symbols status outcome offset limit',list:'scope status outcome offset limit',
    get:'scope key offset limit',save:'scope key expectedRevision text evidence outcome files symbols tags evidenceId',
    invalidate:'scope key expectedRevision evidence',delete:'scope key expectedRevision evidence',
  }
};
export const validateAction=(type,args)=>{
  const allowed=new Set(['action','repository',...allows[type][args.action].split(' ')]);
  const unused=Object.keys(args).filter(key=>args[key]!==undefined&&!allowed.has(key));
  if(unused.length) throw new Error('Unsupported parameters for '+args.action+': '+unused.join(', '));
  if(type==='task'&&args.action==='start'&&args.update&&!args.newTask) throw new Error('Use save with expectedRevision to update a resumed task, or newTask:true to initialize a new task.');
  return args;
};
