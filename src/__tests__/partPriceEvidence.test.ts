import { afterAll,expect,it,vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

const host=vi.hoisted(()=>({sql:null as DatabaseSync|null,evidenceBinds:[] as number[],backups:0}));
vi.mock('@tauri-apps/api/core',()=>({invoke:async(command:string,args:any)=>{
  if(command==='get_db_path' || command==='sql_load')return 'private-parts.db';
  if(command==='create_database_backup'){host.backups++;return {name:'private-backup',path:'private-backup.db'};}
  if(command==='sql_select'){
    if(args.request.query.includes('WHERE part_id IN') || args.request.query.includes('scope_key IN')){
      host.evidenceBinds.push(args.request.values.length);
      if(args.request.values.length>999)throw Error('too many SQL variables');
    }
    return host.sql!.prepare(args.request.query).all(...args.request.values);
  }
  if(command==='sql_execute'){
    const result=host.sql!.prepare(args.request.query).run(...args.request.values);
    return {rowsAffected:Number(result.changes),lastInsertId:Number(result.lastInsertRowid)};
  }
  throw Error(command);
}}));
afterAll(()=>host.sql?.close());

it('populated legacy BOM migration preserves unknown dates and exact prices; batched price evidence supports baseline-only parts',async()=>{
  host.sql=new DatabaseSync(':memory:');
  host.sql.exec(`CREATE TABLE project_boms (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, part_id INTEGER NOT NULL,
    module_name TEXT DEFAULT '', quantity REAL DEFAULT 1, cost REAL DEFAULT 0, part_name TEXT DEFAULT '', part_model TEXT DEFAULT '',
    part_cost REAL DEFAULT 0, price_state TEXT DEFAULT 'unknown', remark TEXT DEFAULT '', is_deleted INTEGER DEFAULT 0);
    INSERT INTO project_boms(project_id,part_id,module_name,part_name,part_model,quantity,part_cost,price_state) VALUES(1,1,'板卡','历史器件','P1',1.23456789,1.255,'confirmed');
    PRAGMA user_version=10;`);
  const {getDb,setDataLocked}=await import('../db/core');
  const db=await getDb();setDataLocked(false);
  const {getPartPriceEvidence}=await import('../db/parts');
  host.sql.exec(`INSERT INTO part_suppliers(part_id,supplier_name,price,updated_at) VALUES(1,'供应商A',0.955,'2026-10-01'),(302,'供应商B',3.125,'2026-10-03'),(602,'供应商C',6.125,'2026-10-04');
    INSERT INTO part_supplier_price_history(supplier_id,part_id,supplier_name,old_price,new_price,changed_at) VALUES(1,1,'供应商A',0.955,1.1,'2026-10-02');
    INSERT INTO cost_baseline_decisions(baseline_type,scope_key,source_type,value,status) VALUES('material','part:2','manual',2.5,'confirmed');`);
  expect((await getPartPriceEvidence([1]))[1]).toMatchObject({low:.955,high:1.255});
  const result=await getPartPriceEvidence([...Array.from({length:602},(_,i)=>i+1),1,-1,NaN]);
  expect(host.backups).toBe(1);
  expect(await db.select('SELECT quantity,part_cost,created_at FROM project_boms WHERE id=1')).toEqual([{quantity:1.23456789,part_cost:1.255,created_at:''}]);
  expect(result[1]).toMatchObject({low:.955,high:1.255,latest:1.1,latestAt:'2026-10-02',sourceCount:3});
  expect(result[2]).toMatchObject({low:null,high:null,latest:null,latestAt:'',baseline:2.5,sourceCount:0});
  expect(result[302]).toMatchObject({low:3.125,high:3.125,latest:3.125,sourceCount:1});
  expect(result[602]).toMatchObject({low:6.125,high:6.125,latest:6.125,sourceCount:1});
  expect(host.evidenceBinds.length).toBeGreaterThan(2);expect(Math.max(...host.evidenceBinds)).toBeLessThanOrEqual(999);
  expect(await getPartPriceEvidence([])).toEqual({});
  // Reopening runs the real migration again and preserves a date already supplied by the old database.
  await db.execute("UPDATE project_boms SET created_at='2026-09-01' WHERE id=1");
  vi.resetModules();const reopened=await import('../db/core');await reopened.getDb();reopened.setDataLocked(false);
  expect(await (await reopened.getDb()).select('SELECT created_at FROM project_boms WHERE id=1')).toEqual([{created_at:'2026-09-01'}]);
  expect(host.backups).toBe(1);
  host.sql.close();host.sql=new DatabaseSync(':memory:');vi.resetModules();
  const fresh=await import('../db/core'),freshDb=await fresh.getDb();fresh.setDataLocked(false);
  await freshDb.execute("INSERT INTO project_boms(project_id,part_id,part_name,part_model,part_cost,price_state) VALUES(1,1,'新器件','N1',1.255,'confirmed')");
  expect((await freshDb.select<{created_at:string}[]>('SELECT created_at FROM project_boms'))[0].created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  expect(host.backups).toBe(1);
});
