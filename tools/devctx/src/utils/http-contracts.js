// Literal path/method hints only. These are not verified call graph edges:
// mounts, base URLs, dynamic paths and protocol/schema compatibility are unknown.
export const extractHttpContracts = (content) => {
  const results=[];
  for(const [role,pattern] of [
    ['server',/\b(?:app|router|server)\.(get|post|put|patch|delete|head|options)\s*\(\s*['"]([^'"\n]+)['"]/gi],
    ['client',/\b(?:axios|api|http|client)\.(get|post|put|patch|delete|head|options)\s*\(\s*['"]([^'"\n]+)['"]/gi],
  ]){
    for(const match of content.matchAll(pattern)){
      if(!match[2].startsWith('/')||/[$?*{}:]/.test(match[2]))continue;
      results.push({role,method:match[1].toUpperCase(),path:match[2],line:content.slice(0,match.index).split('\n').length});
      if(results.length>=24)return results;
    }
  }
  return results;
};
export const matchHttpContracts = (index, selected, limit=6) => {
  const chosen=new Set(selected),byKey=new Map(),matches=[];
  for(const [file,entry] of Object.entries(index?.files??{})){
    for(const contract of entry.contracts??[]){
      const key=contract.method+' '+contract.path;
      const peers=byKey.get(key)??{client:[],server:[]};
      peers[contract.role].push({...contract,file});byKey.set(key,peers);
    }
  }
  for(const [contract,peers] of byKey){
    if(peers.client.length!==1||peers.server.length!==1)continue;
    const [client]=peers.client,[server]=peers.server;
    if(chosen.has(client.file)||chosen.has(server.file)){
      matches.push({contract,client:{file:client.file,line:client.line},server:{file:server.file,line:server.line},basis:'matching_literal_method_path',confidence:'heuristic'});
    }
    if(matches.length>=limit)break;
  }
  return matches;
};
