// A deliberately bounded shell observer, not a shell interpreter. It never
// executes, expands or rewrites user commands. Unknown semantics stay unknown.
export const testCommand=command=>/^(?:\s*(?:(?:[A-Za-z_][\w]*=[^\s]+\s+)*)(?:npm\s+(?:test|run\s+test[\w:-]*)|(?:pnpm|yarn|bun)\s+(?:run\s+)?test[\w:-]*|(?:npx(?:\s+(?:-y|--yes))?|npm\s+exec(?:\s+--)?|pnpm\s+exec|yarn\s+exec|bunx|pnpm|yarn)\s+(?:jest|vitest)|(?:jest|vitest)|(?:\.\/node_modules\/\.bin\/)(?:jest|vitest)|node\s+--test|(?:python(?:3)?\s+-m\s+)?pytest|go\s+test|cargo\s+test|dotnet\s+test|mvn\s+test|(?:\.\/)?gradlew?\s+test))(?:\s|$)/i.test(command);
export const gitAction=command=>/^(?:git\s+(?:-C\s+(?:"[^"]+"|'[^']+'|[^\s]+)\s+)?(commit|push|switch|checkout)|(?:gh\s+pr|glab\s+mr)\s+(create))(?:\s|$)/.exec(command)?.slice(1).find(Boolean)||null;
export const likelyActivity=command=>typeof command==='string'&&/(?:\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\b(?:jest|vitest|pytest|mocha|ava|phpunit|rspec)\b|\bnode\s+--test\b|\b(?:go|cargo|dotnet|mvn|gradlew?)\s+test\b|\bgit\b[^\n;|&]{0,150}\b(?:commit|push)\b|\b(?:gh\s+pr|glab\s+mr)\s+create\b)/i.test(command);
export const inspectCommand=command=>{
  if(typeof command!=='string'||command.length>32000)return {parts:[],unsupported:true,reason:'Command is absent or exceeds observation limit.'};
  const parts=[];let quote=null,start=0,unsupported=null;
  const push=(end,separator)=>{const text=command.slice(start,end).trim();if(text)parts.push({command:text,after:separator});else if(separator!=='\n')unsupported||='Empty or ambiguous shell segment.';};
  for(let i=0;i<command.length;i++){
    const c=command[i],next=command[i+1];
    if(quote==="'"){if(c==="'")quote=null;continue;}
    if(c==='\\'){i++;continue;}
    if(c==='\x60'||(c==='$'&&next==='(')){unsupported||='Dynamic shell substitution is not observable.';continue;}
    if(quote){if(c===quote)quote=null;continue;}
    if(c==='"'||c==="'"){quote=c;continue;}
    if(c==='#'&&(i===start||/\s/.test(command[i-1]))){unsupported||='Shell comments or multiline scripts are not attributed.';break;}
    if('(){}'.includes(c)||(c==='<'&&next==='<')){unsupported||='Shell groups, functions or here-documents are not observable.';continue;}
    // 2>&1 and <&0 are redirections, not background operators.
    if(c==='&'&&(/[<>]/.test(command[i-1]||'')&&/^[0-9-]/.test(next||'')))continue;
    if(c==='&'&&next!== '&'){unsupported||='Background execution is not observable.';continue;}
    if(c==='&'||c==='|'||c===';'||c==='\n'){
      const width=(c==='&'&&next==='&')||(c==='|'&&(next==='|'||next==='&'))?2:1;
      const separator=command.slice(i,i+width);push(i,separator);i+=width-1;start=i+1;
    }
  }
  if(quote)unsupported||='Unterminated shell quote.';
  if(start<command.length)push(command.length,null);
  if(parts.at(-1)?.after&&parts.at(-1).after!==';'&&parts.at(-1).after!=='\n')unsupported||='Incomplete shell chain.';
  if(parts.some(p=>/^(?:cd|pushd|popd|source|\.|eval|exec|exit|return|trap|alias|set|function|if|then|else|elif|fi|for|while|until|do|done|case|esac|!|time)(?:\s|$)/.test(p.command)))unsupported||='Shell state or directory may change inside the chain.';
  return {parts,unsupported:!!unsupported,reason:unsupported};
};
export const recognizedCommand=command=>{
  const plan=inspectCommand(command);
  const tests=plan.parts.filter(p=>testCommand(p.command));
  if(plan.unsupported||tests.length!==1)return null;
  return {piped:plan.parts.some(p=>p.after==='|'||p.after==='|&'),compound:plan.parts.length>1,plan,test:tests[0]};
};
const responseOf=input=>input.tool_response??input.error;
export const shellExit=input=>{
  const response=responseOf(input),code=response?.exit_code??response?.exitCode??input.exit_code??input.exitCode;
  return Number.isInteger(code)?code:null;
};
export const commandOutput=input=>{
  const response=responseOf(input);
  return typeof response==='string'?response:[response?.stdout,response?.stderr,response?.output].filter(x=>typeof x==='string').join('\n');
};
// Only the final unconditional command owns the shell exit code. For &&,
// zero proves the final command ran; a nonzero code could be an earlier step.
export const observedExit=(plan,part,input,{runner=false}={})=>{
  const response=responseOf(input);
  const runnerCode=response?.runner_exit_code??response?.runnerExitCode;
  if(runner&&Number.isInteger(runnerCode))return {executed:true,code:runnerCode};
  const code=shellExit(input),parts=plan.parts,index=parts.indexOf(part);
  if(input.devctxConditionalDirectory&&code!==0)return {executed:false,code:null,reason:'Directory change may have failed before command execution.'};
  if(parts.length===1)return {executed:true,code,failure:input.hook_event_name==='PostToolUseFailure'};
  const separators=parts.slice(0,-1).map(p=>p.after),onlyAnd=separators.every(x=>x==='&&');
  const piped=separators.some(x=>x==='|'||x==='|&'),alternative=separators.includes('||');
  if(index===parts.length-1&&!piped&&!alternative&&(code===0&&onlyAnd||[';','\n'].includes(separators.at(-1))))
    return {executed:true,code};
  const executed=index===0||onlyAnd&&code===0||index>0&&separators.slice(0,index).every(s=>s===';'||s==='\n');
  return {executed,code:null,reason:executed?'Shell exit code does not establish this command result.':'Execution of this command was not established.'};
};
