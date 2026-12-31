// Some Node 22 builds do not keep StatementSync alive through its iterator.
// Keep a strong reference until the iterator is exhausted or cancelled. This
// also avoids materializing large scans with .all().
const activeStatements=new Set();
export function* sqliteRows(db,sql,...params){
  const statement=db.prepare(sql);
  activeStatements.add(statement);
  try{yield* statement.iterate(...params);}
  finally{activeStatements.delete(statement);}
}
