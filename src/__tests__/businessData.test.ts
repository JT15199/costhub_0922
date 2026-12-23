import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

// Real SQLite and real frontend migrations/domain writes. Only the Tauri transport/backup index is replaced.
const host=vi.hoisted(()=>({sql:null as DatabaseSync|null,mode:'review',records:[] as any[],sequence:0,onBegin:null as (()=>void)|null,onDomainBackup:null as (()=>void)|null}));
vi.mock('@tauri-apps/api/core',()=>({
  Channel:class {},
  invoke:async(command:string,args:any)=>{
    if(command==='get_db_path' || command==='sql_load')return 'private-test.db';
    if(command==='sql_select')return host.sql!.prepare(args.request.query).all(...args.request.values);
    if(command==='sql_execute'){
      const response=host.sql!.prepare(args.request.query).run(...args.request.values.map((v:unknown)=>v===undefined?null:v));
      return {rowsAffected:Number(response.changes),lastInsertId:Number(response.lastInsertRowid)};
    }
    if(command==='create_database_backup'){
      const active=host.records.find(r=>r.status==='attempted');
      if(args.aiActionId){if(active?.actionId!==args.aiActionId)throw Error('恢复点不属于当前操作');const hook=host.onDomainBackup;host.onDomainBackup=null;hook?.();return active;}
      if(active)throw Error('数据操作执行中，暂时不能创建手动备份');
      return {name:`test-${++host.sequence}.db`,path:'private-test.db'};
    }
    if(command==='get_data_safety')return {mode:host.mode,records:host.records,unresolved:0,active:false};
    if(command==='begin_ai_write'){
      if(host.mode==='read_only')throw Error('只读模式禁止写入');
      if(host.records.some(r=>r.actionId===args.request.actionId))throw Error('动作不得重复执行');
      const record={...args.request,name:`protected-${host.sequence}.db`,path:'private-test.db',status:'attempted'};
      host.records.push(record);const hook=host.onBegin;host.onBegin=null;hook?.();return record;
    }
    if(command==='finish_ai_write'){Object.assign(host.records.find(r=>r.actionId===args.actionId),args);return;}
    throw Error(command);
  },
}));
import { getDb,setDataLocked } from '../db/core';
import { getProjectBOMs,getMeasurePriceBasis,saveMeasure } from '../db/projects';
import {loadNegotiationPackage} from '../negotiationPackage';
import {getOpportunityMeasure} from '../db/projects';
import { comparableMeasurePrices } from '../savingConfirmation';
import { BUSINESS_ENTITIES,validateOperations,validateRecipe,queryBusinessData,previewBusinessWrite,executeBusinessWrite } from '../ai/businessData';
import { executeStructuredTool,previewStructuredWrite } from '../ai/toolRegistry';
import { quoteWaterfall, competitorRangeChart } from '../ai/businessCharts';
import { analysisChartOption, renderAnalysisSvg } from '../ai/analysisChart';

beforeAll(async()=>{
  host.sql=new DatabaseSync(':memory:');
  vi.stubGlobal('window',{dispatchEvent:()=>true});
  await getDb();setDataLocked(false);
});
afterAll(()=>{host.sql?.close();vi.unstubAllGlobals();});
it('批量写入按真实 Excel 表头取值，一次确认 120 条并阻断坏行和换表',async()=>{
  const {buildWorkbookBase64}=await import('../aiReport');
  const {recognizeCatalog}=await import('../ai/sheetOperations');
  const file='供应商批量.xlsx',sheet='档案',entity='supplier_profile';
  const make=(last:string)=>[['供应商名称','联系人','备注'],...Array.from({length:120},(_,i)=>['批量仿真厂'+i,i===119?last:'陆工','核对'.repeat(95)])];
  const source={name:file,sourceBase64:''};
  const update=(text:string)=>{source.sourceBase64=buildWorkbookBase64([{name:sheet,rows:make(text)}]);};
  const scope=window as any;
  scope.__costhub_attachment_data=[source];
  const rows=recognizeCatalog(file,[{name:sheet,rows:make('汪工')}]);
  expect(rows?.entity).toBe(entity);
  const args={sheet_rows:rows},tool='write_business_data',db=host.sql!;
  const count=()=>db.prepare("SELECT COUNT(*) AS n FROM supplier_profiles WHERE supplier_name LIKE '批量仿真厂%'").get()?.n;
  try{
    update('汪工');
    const initial=await context(tool,args);
    expect(count()).toBe(0);
    update('郑工');
    expect((await executeBusinessWrite(tool,args,initial)).ok).toBe(false);
    expect(count()).toBe(0);
    update('汪工');
    db.exec("CREATE TRIGGER test_last BEFORE INSERT ON supplier_profiles WHEN NEW.supplier_name='批量仿真厂119' BEGIN SELECT RAISE(ABORT,'last failed'); END;");
    expect((await executeBusinessWrite(tool,args,initial)).ok).toBe(false);
    db.exec('DROP TRIGGER test_last');
    expect(count()).toBe(0);
    db.exec("CREATE TRIGGER test_late_change AFTER INSERT ON supplier_profiles WHEN NEW.supplier_name='批量仿真厂119' BEGIN UPDATE supplier_profiles SET contact='意外变化' WHERE supplier_name='批量仿真厂0'; END;");
    expect((await executeBusinessWrite(tool,args,await context(tool,args))).ok).toBe(false);
    db.exec('DROP TRIGGER test_late_change');
    expect(count()).toBe(0);
    const n=host.records.length;
    const saved=await executeBusinessWrite(tool,args,await context(tool,args));
    expect(saved.ok,saved.summary).toBe(true);
    expect(count()).toBe(120);
    await expect(context(tool,args)).rejects.toThrow(/第 2 行.*已有相同/);
    expect(host.records.length).toBe(n+1);
    expect(db.prepare("SELECT contact FROM supplier_profiles WHERE supplier_name='批量仿真厂119'").get()?.contact).toBe('汪工');
    const parts=[['器件名称','成本'],...Array.from({length:25},(_,i)=>['开关'+i,i===22?'':0])];
    source.sourceBase64=buildWorkbookBase64([{name:sheet,rows:parts}]);
    await expect(context(tool,{sheet_rows:recognizeCatalog(file,[{name:sheet,rows:parts}])})).rejects.toThrow(/24 行.*cost/);
    const usd=[['器件名称','成本','币种'],['开关',3.5,'USD']];
    source.sourceBase64=buildWorkbookBase64([{name:sheet,rows:usd}]);
    await expect(context(tool,{sheet_rows:recognizeCatalog(file,[{name:sheet,rows:usd}])})).rejects.toThrow(/2 行.*人民币/);
    expect(()=>validateOperations(Array.from({length:501},()=>({entity:'part',action:'create',values:{name:'n',cost:1}})))).toThrow('500');
  }finally{delete scope.__costhub_attachment_data;}
},30000);
const context=async(name:string,args:any)=>({confirmed:true,actionId:`test-${++host.sequence}`,previewToken:(await previewBusinessWrite(name,args)).token});

it('资料更新保留同日改价依据，外币、空白与冲突币别不进人民币档案，整批撤销还原日期',async()=>{
  const {buildWorkbookBase64}=await import('../aiReport');
  const {recognizeCatalog}=await import('../ai/sheetOperations');
  const tool='write_business_data',name='币种.xlsx',args={organize_files:[name]},db=host.sql!;
  const input=(rows:any[][])=>{
    (window as any).__costhub_attachment_data=[{name,sourceBase64:buildWorkbookBase64([{name:'清册',rows}])}];
    return {sheet_rows:{...recognizeCatalog(name,[{name:'清册',rows}]),action:'merge'}};
  };
  const write=async(input:any)=>{
    const saved=await executeBusinessWrite(tool,input,await context(tool,input));
    expect(saved.ok,saved.summary).toBe(true);return (saved.data as any).catalogBatchId;
  };
  const date='2025-07-03',rows=(amount:number)=>[['名称','型号','单价','币别','报价日期'],['基准件','QA-DATE',amount,'人民币',date]];
  const read=()=>db.prepare("SELECT cost,price_date FROM parts WHERE model='QA-DATE'").get();
  try{
    input([...rows(2),['零件','QA-FREE',0,'CNY',date],['零件','QA-USD',0.5,'USD',date],['零件','QA-BLANK',1,'',date]]);
    const initial=await write(args);
    expect(db.prepare("SELECT model,cost FROM parts WHERE model IN ('QA-USD','QA-FREE','QA-BLANK')").all()).toEqual([{model:'QA-FREE',cost:0}]);
    const merge=input(rows(1.5));
    const update=await write(args);
    expect(read()).toMatchObject({cost:1.5,price_date:date});
    await expect(context(tool,args)).rejects.toThrow('无需写入');
    await write({undo_catalog:update});
    expect(read()).toMatchObject({cost:2,price_date:date});
    await write(merge);
    expect(read()).toMatchObject({cost:1.5,price_date:date});
    for(const label of ['币种','币别','结算货币','币制','CCY','Currency Code']){
      const invalid=input([['名称','型号','单价','货币',label],['基准件','QA-DATE',0.4,'CNY','USD']]);
      await expect(context(tool,invalid)).rejects.toThrow('人民币');
      input([[label+'：USD'],['名称','型号','单价'],['基准件','QA-DATE',0.4]]);
      await expect(context(tool,args)).rejects.toThrow('人民币');
    }
    input([['名称','型号','单价'],['基准件','QA-DATE',1]]);
    await write(args);
    expect(read()).toMatchObject({cost:1,price_date:''});
    await expect(context(tool,{undo_catalog:initial})).rejects.toThrow('已变化');
  }finally{delete (window as any).__costhub_attachment_data;}
});

it('自动整理多文件多表，复用确认的同料，保留所有疑点，批次撤销校验整批数据',async()=>{
  const {buildWorkbookBase64}=await import('../aiReport');
  const {readCatalogBatch}=await import('../ai/catalogBatch');
  const db=host.sql!,tool='write_business_data';
  db.exec(`INSERT INTO parts(category,name,model,cost,main_category,sub_category) VALUES
    ('','指示灯','QA-01',2,'硬件类','灯珠'),('','指示灯','QA-02',3,'硬件类','灯珠');
    INSERT INTO part_aliases(alias_name,alias_model,canonical_name,canonical_model) VALUES('LED红','HX-01','指示灯','QA-01')`);
  const a={name:'元件.xlsx',sourceBase64:buildWorkbookBase64([{name:'灯具',rows:[
    ['名称','型号','单价'],['LED红','HX-01',1],['指示灯','QA-03',0],['异名','QA-02',5],['无价','QA-04','待定'],['锂电','D1',8],['锂电','D1',9],
  ]},{name:'工厂',rows:[['供应商名称','联系人'],['赤江精密','李工']]}])};
  const b={name:'对标.xlsx',sourceBase64:buildWorkbookBase64([{name:'产品',rows:[['品牌','型号','市场价','拆解成本'],['南叶','QA-T50',88,34]]}])};
  const args={organize_files:[a.name,b.name]};
  (window as any).__costhub_attachment_data=[a,b];
  const cost=()=>db.prepare("SELECT cost FROM parts WHERE model='QA-01'").get()?.cost;
  const supplier=()=>db.prepare("SELECT * FROM supplier_profiles WHERE supplier_name='赤江精密'").get();
  try{
    const plan=await previewBusinessWrite(tool,args);
    expect(plan.summary).toContain('新增 3 · 更新 1（含改价 1）· 未变 0 · 待补 4');
    expect(cost()).toBe(2);
    const saved=await executeBusinessWrite(tool,args,await context(tool,args));
    expect(saved.ok,saved.summary).toBe(true);
    const id=(saved.data as any).catalogBatchId;
    const batch=await readCatalogBatch(id);
    expect(batch.info.matched).toBe(1);expect(batch.records).toHaveLength(4);
    expect(cost()).toBe(1);expect(supplier()?.contact).toBe('李工');
    expect(db.prepare("SELECT cost,sub_category FROM parts WHERE model='QA-03'").get()).toMatchObject({cost:0,sub_category:'灯珠'});
    expect(db.prepare("SELECT id FROM parts WHERE model IN ('QA-04','D1','HX-01')").get()).toBeUndefined();
    const undo={undo_catalog:id};
    const approved=await context(tool,undo);
    db.exec("UPDATE supplier_profiles SET contact='赵工' WHERE supplier_name='赤江精密'");
    expect((await executeBusinessWrite(tool,undo,approved)).ok).toBe(false);
    expect(cost()).toBe(1);expect(supplier()?.contact).toBe('赵工');
    db.exec("UPDATE supplier_profiles SET contact='李工' WHERE supplier_name='赤江精密'");
    const result=await executeBusinessWrite(tool,undo,await context(tool,undo));
    expect(result.ok,result.summary).toBe(true);
    expect(cost()).toBe(2);expect(supplier()).toBeUndefined();
    expect((await readCatalogBatch(id)).undone).toBe(true);
    await expect(context(tool,undo)).rejects.toThrow(/已经撤销/);
  }finally{delete (window as any).__costhub_attachment_data;}
});

it('单条器件与 Excel 按同一身份写入，变更可追溯，空白不覆盖，重复不猜',async()=>{
  const db=host.sql!,name='save_part',tool='write_business_data';
  const args={action:'create',name:'轻触开关',model:'R17',cost:0,price_date:'2024-01-01',remark:'保留'};
  for(const cost of [null,' ',false,[]])await expect(previewStructuredWrite(name,{...args,cost})).rejects.toThrow(/cost/);
  const create=await previewStructuredWrite(name,args);
  const result=await executeStructuredTool({name,args},{confirmed:true,actionId:'part-default',previewToken:create.token});
  expect(result.ok,result.summary).toBe(true);
  const get=()=>db.prepare("SELECT * FROM parts WHERE model='R17'").get()!;
  expect(get()).toMatchObject({main_category:'硬件类',cost:0,price_date:'2024-01-01'});
  const partial={action:'update',part_id:get().id,cost:2};
  const preview=await previewStructuredWrite(name,partial);
  expect(preview.after).toMatchObject({model:'R17',price_date:''});
  const {buildWorkbookBase64}=await import('../aiReport');
  const {recognizeCatalog}=await import('../ai/sheetOperations');
  const file='器件.xlsx',sheet='清册',rows=[['器件名称','型号','单价','备注'],['轻触开关','R17',1,''],['轻触开关','R18',0,'新增']];
  const source={name:file,sourceBase64:buildWorkbookBase64([{name:sheet,rows}])};
  (window as any).__costhub_attachment_data=[source];
  try{
    const range=recognizeCatalog(file,[{name:sheet,rows}])!;
    const merge={sheet_rows:{...range,action:'merge'}};
    await expect(context(tool,{sheet_rows:{...range,action:'update'}})).rejects.toThrow(/第 3 行.*未匹配/);
    expect((await previewBusinessWrite(tool,merge)).summary).toContain('新增 1，更新 1，未变 0');
    const saved=await executeBusinessWrite(tool,merge,await context(tool,merge));
    expect(saved.ok,saved.summary).toBe(true);
    expect(get()).toMatchObject({cost:1,price_date:'',remark:'保留'});
    expect((await executeStructuredTool({name,args:partial},{confirmed:true,actionId:'stale',previewToken:preview.token})).ok).toBe(false);
    await expect(context(tool,merge)).rejects.toThrow(/无需写入/);
    source.sourceBase64=buildWorkbookBase64([{name:sheet,rows:[...rows,rows[1]]}]);
    await expect(context(tool,merge)).rejects.toThrow(/第 4 行.*第 2 行/);
    expect(get().cost).toBe(1);
  }finally{delete (window as any).__costhub_attachment_data;}
});

it('本地 AI 一次规划项目和空 SKU，规格/目标可继续维护，未知成本不继承基础项目',async()=>{
  const args={operations:[{entity:'project_plan',action:'create',values:{code:'AI-PLAN',name:'AI 先建配置',category:'显示器',skus:[{sku_code:'标准版',spec_desc:'用户提供的规格',target_cost:0},{sku_code:'Pro',spec_desc:'研发定义',target_cost:null}]}}]};
  const preview=await previewBusinessWrite('write_business_data',args);expect(preview.summary).toContain('BOM 空着');
  const response=await executeBusinessWrite('write_business_data',args,await context('write_business_data',args));expect(response.ok).toBe(true);
  const pid=host.sql!.prepare("SELECT id FROM projects WHERE code='AI-PLAN'").get()!.id as number;
  const rows=(await queryBusinessData({action:'read',entity:'sku',project_id:pid})).rows;expect(rows.map((s:any)=>[s.sku_code,s.target_cost,s.bom_state])).toEqual([['标准版',0,'planned'],['Pro',null,'planned']]);
  const bom=await queryBusinessData({action:'read',entity:'sku_bom',project_id:pid,id:rows[1].id});expect(bom.total).toBeNull();expect(bom.rows).toEqual([]);
  const edit={operations:[{entity:'sku',action:'update',id:rows[1].id,values:{target_cost:135,spec_desc:'研发确认规格'}}]};
  const changed=await executeBusinessWrite('write_business_data',edit,await context('write_business_data',edit));
  expect(changed.ok).toBe(true);expect(changed.data).toMatchObject({location:{kind:'project',id:pid,skuId:rows[1].id,skuCode:'Pro',tab:'bom'}});
  expect((await queryBusinessData({action:'read',entity:'sku',project_id:pid})).rows[1]).toMatchObject({target_cost:135,spec_desc:'研发确认规格',bom_state:'planned'});
});
const write=async(operations:any[])=>{
  const args={operations},output=await executeBusinessWrite('write_business_data',args,await context('write_business_data',args));
  expect(output.ok,output.summary).toBe(true);return output.data as any;
};
let projectId:number,partId:number,bomId:number,supplierId:number;
const preciseCost=Number('10.123456789012345'),preciseQuantity=Number('3.123456789012345'),preciseNewCost=Number('12.987654321098765'),preciseNewQuote=Number('8.987654321098765');
it('writes a material baseline, spec snapshot, change draft and target version through approved workflows', async () => {
  await write([{entity:'project',action:'create',values:{code:'COST-BASELINE',name:'器件基线与版本',category:'鼠标'}}]);
  await write([{entity:'part',action:'create',values:{name:'成本样本开关',cost:8}}]);
  const d = host.sql!;
  const project = Number(d.prepare("SELECT id FROM projects WHERE code='COST-BASELINE'").get()!.id);
  const part = Number(d.prepare("SELECT id FROM parts WHERE name='成本样本开关'").get()!.id);
  await write([{entity:'project_bom',action:'create',values:{project_id:project,part_id:part,part_name:'成本样本开关',module_name:'按键',part_cost:5,quantity:2}}]);
  const apply = (entity:string, values:Record<string,unknown> = {}) => write([{entity,action:'create',values:{project_id:project,...values}}]);
  await write([{entity:'part_price_baseline',action:'update',id:part,values:{rationale:'原表逐行核对'}}]);
  expect(d.prepare('SELECT value FROM cost_baseline_decisions WHERE scope_key=?').get(`part:${part}`)?.value).toBe(5);
  expect(d.prepare('SELECT cost FROM parts WHERE id=?').get(part)?.cost).toBe(8);
  const first = await apply('project_spec_baseline');
  expect(first.result.project_id).toBe(project);
  const stale = { operations:[{entity:'project_spec_baseline',action:'create',values:{project_id:project}}] };
  const approval = await context('write_business_data',stale);
  d.prepare('UPDATE projects SET specs=? WHERE id=?').run('新规格',project);
  expect((await executeBusinessWrite('write_business_data',stale,approval)).ok).toBe(false);
  const next = await apply('project_spec_baseline');
  expect(next.result.id).not.toBe(first.result.id);
  const change = await apply('project_change_package',{title:'更换包装'});
  expect(change.result).toMatchObject({status:'draft',project_id:project,lines:[]});
  const target = await apply('project_target_version',{target_cost:9.5});
  expect(target.result).toMatchObject({project_id:project,baselineCost:10,decomposableTarget:9.5});
  const interrupted = {operations:[{entity:'project_change_package',action:'create',values:{project_id:project,title:'回滚的变更包'}}]};
  const approved = await context('write_business_data',interrupted);
  d.exec("CREATE TRIGGER reject_version_audit BEFORE INSERT ON data_change_history WHEN NEW.field_label='业务依据与版本' BEGIN SELECT RAISE(ABORT, 'fixture audit'); END;");
  try {
    expect((await executeBusinessWrite('write_business_data',interrupted,approved)).data).toMatchObject({writeStatus:'blocked'});
    expect(d.prepare("SELECT id FROM project_change_packages WHERE title='回滚的变更包'").get()).toBeUndefined();
  } finally { d.exec('DROP TRIGGER reject_version_audit'); }
});
it('draws a reconciled saved-quote waterfall with exact source rows and an unallocated difference', async () => {
  const d = host.sql!;
  const project = Number(d.prepare("INSERT INTO projects(code,name,category) VALUES('WATERFALL','报价瀑布样本','鼠标')").run().lastInsertRowid);
  const ids = [0,1].map(index => {
    const round = Number(d.prepare('INSERT INTO tender_rounds(project_id,spec_baseline_id) VALUES(?,1)').run(project).lastInsertRowid);
    const total = index ? 97 : 100;
    const batch = Number(d.prepare("INSERT INTO supplier_quote_batches(project_id,tender_round_id,supplier_name,batch_no,source_file_name,source_file_hash,currency,tax_mode,tax_rate,pricing_mode,freight_mode,freight_amount,terms_confirmed,review_summary_json) VALUES(?,?,'原始供应商',?,?,?,'CNY','exclusive',0,'one_time','included',0,1,?)").run(project,round,index+1,`round${index}.xlsx`,`hash-${index}`,JSON.stringify({baseConfig:'PRO',machineTotal:total})).lastInsertRowid);
    const reviewedRows = ['面板','包装','加工'].map((module_name,i) => ({config:'PRO',raw_name:module_name,module_name,unit_price:(index ? [57,8,31] : [60,10,30])[i],quantity:1,price_state:'confirmed',source_sheet:'原表',source_row:i+2}));
    d.prepare('INSERT INTO quote_import_reviews(batch_id,project_id,source_file_base64,review_json) VALUES(?,?,?,?)').run(batch,project,'dGVzdA==',JSON.stringify({confirmed:true,quantityBasisConfirmed:true,reviewedRows}));
    return batch;
  });
  const chart = await quoteWaterfall(project,ids[0],ids[1],'PRO');
  expect(chart.series[0].values).toEqual([100,-3,-2,1,1,97]);
  expect(chart.evidence?.['模块 · 包装'].map(item => item.quote)).toEqual(ids.map(batchId=>({projectId:project,batchId,config:'PRO',sheet:'原表',row:3})));
  expect(renderAnalysisSvg(chart)).toContain('未解释差额');
  const materialId=Number(d.prepare("INSERT INTO material_price_series(name,spec,unit,currency,basis,frequency) VALUES('铜','T2','吨','CNY','未税','monthly')").run().lastInsertRowid);
  const source=Number(d.prepare("INSERT INTO material_price_imports(source_file_name,source_file_hash,source_file_base64,review_json) VALUES('铜月报.xlsx','source','eA==','{}')").run().lastInsertRowid);
  for(const [period,price,row] of [['2024-01',32,2],['2024-02',null,3],['2024-03',40.5,4],['2025-04',42,5]] as const)d.prepare("INSERT INTO material_price_points(series_id,period,price,import_id,source_sheet,source_row,source_column) VALUES(?,?,?,?,'铜',?,1)").run(materialId,period,price,source,row);
  const selection={projectId:project,config:'PRO',supplier:'原始供应商',beforeId:ids[0],afterId:ids[1],materialIds:[materialId],evidence:{materialId,from:'2024-01',to:'2024-03'}};
  const pack=await loadNegotiationPackage(selection);
  expect(pack.sheets.find(s=>s.name==='原材最近记录')?.rows.slice(1)).toEqual([['铜','2024-01',32,'吨','CNY','铜月报.xlsx','铜',2,'T2','未税'],['铜','2024-02',null,'吨','CNY','铜月报.xlsx','铜',3,'T2','未税'],['铜','2024-03',40.5,'吨','CNY','铜月报.xlsx','铜',4,'T2','未税']]);
  await expect(loadNegotiationPackage({...selection,evidence:{materialId,from:'2023-12',to:'2024-03'}})).rejects.toThrow('起止月份');
  const opportunity={project_id:project,main_category:'铜',measure:'核对传导比例',opportunitySource:JSON.stringify(['material',materialId,4,'2024-01','2024-03'])};
  const followId=await saveMeasure(opportunity);
  await expect(saveMeasure(opportunity)).rejects.toThrow('同一依据已有跟进');
  await saveMeasure({...opportunity,id:followId,measure:'补充研发意见'});
  expect(await getOpportunityMeasure(project,opportunity.opportunitySource)).toMatchObject({id:followId,measure:'补充研发意见',realized_saving:0});
  d.prepare("UPDATE supplier_quote_batches SET supplier_name='另一供应商' WHERE id=?").run(ids[1]);
  await expect(quoteWaterfall(project,ids[0],ids[1],'PRO')).rejects.toThrow('同一项目、供应商');
});
it('shows the whole competitor cost interval without treating overlaps as savings', () => {
  const project = {id:1,code:'RANGE',skuCode:'PRO',category:'鼠标',specs:''};
  const competitor = {id:1,brand:'对标',model:'鼠标',category:'鼠标',specs:''};
  const facts = { project, competitor, mapping:{}, sameCategory:true, basisStale:false, basisConfirmed:true,warning:'',ourTotal:84,competitorRange:null,gaps:{ourMissing:0,competitorUnknown:0,unmapped:0}};
  const row = {ourCost:42,ourRows:1,competitorRows:1,weakEvidence:0};
  const chart = competitorRangeChart({...facts,rows:[
    {...row,module:'重叠',competitorMin:38,competitorMax:46,deltaMin:-4,deltaMax:4},
    {...row,module:'高于区间',competitorMin:30,competitorMax:35,deltaMin:7,deltaMax:12},
  ]},[])!;
  expect(chart.evidence?.['重叠'][0].label).toContain('落在');
  expect(chart.evidence?.['高于区间'][0].label).toContain('至少高 7');
  expect(analysisChartOption(chart).series[0].data[0].value).toEqual([0,38,46,42]);
  expect(renderAnalysisSvg(chart)).toContain('竞品模块成本区间');
});
it('catalog and templates reject protected tables, arbitrary SQL/code, hidden fields and mixed workflows',async()=>{
  expect((await queryBusinessData({action:'catalog'})).entities.length).toBe(Object.keys(BUSINESS_ENTITIES).length);
  for(const entity of Object.keys(BUSINESS_ENTITIES)){const schema=await queryBusinessData({action:'schema',entity});expect(schema.fields.length,entity).toBeGreaterThan(0);}
  for(const entity of ['settings','api_providers','data_change_history','write_audit_logs','quote_import_reviews','sku_diffs','__proto__'])expect(()=>validateOperations([{entity,action:'create',values:{name:'x'}}])).toThrow();
  expect(()=>validateOperations([{entity:'project',action:'update',id:1,values:{auth_password_hash:'x'}}])).toThrow();
  expect(()=>validateOperations([{entity:'project',action:'update',id:1,values:{name:'x'},sql:'DELETE FROM projects'}])).toThrow();
  expect(()=>validateOperations([{entity:'sku',action:'delete',id:1},{entity:'project',action:'delete',id:1}])).toThrow('分次');
  expect(()=>validateRecipe({name:'exec_code',description:'绕过审批',operations:[{entity:'settings',action:'update',id:1,values:{}}]})).toThrow();
  expect(()=>validateRecipe({name:'test',description:'用途',operations:[{entity:'project',action:'update',id:{$input:'project_id',code:'secret'},values:{name:'x'}}]})).toThrow();
});

it('actual schema, strict unknown/numeric guards, category inheritance and exact project/part/BOM writes',async()=>{
  await write([{entity:'product_category',action:'create',values:{name:'测试品类'}}]);
  projectId=(await write([{entity:'project',action:'create',values:{code:'AI-P',name:'准确项目',category:'测试品类',quote_date:'2026-10-10',base_config:'基础',expected_quantity:123.456}}])).records[0].id;
  partId=(await write([{entity:'part',action:'create',values:{name:'精准器件',model:'P-1',cost:preciseCost,main_category:'硬件类',price_date:'2026-10-09'}}])).records[0].id;
  bomId=(await write([{entity:'project_bom',action:'create',values:{project_id:projectId,part_id:partId,part_name:'精准器件',part_model:'P-1',module_name:'主板',part_cost:preciseCost,quantity:2.5}}])).records[0].id;
  expect((await getProjectBOMs(projectId))[0]).toMatchObject({part_cost:preciseCost,quantity:2.5});
  const schema=await queryBusinessData({action:'schema',entity:'part_supplier'});expect(schema.fields.some((f:any)=>f.key==='price')).toBe(true);
  for(const cost of [null,'',true,NaN,Infinity,-1])await expect(previewBusinessWrite('write_business_data',{operations:[{entity:'part',action:'create',values:{name:'非法',cost}}]})).rejects.toThrow();
  for(const quantity of [0,NaN,true,'',-2])await expect(previewBusinessWrite('write_business_data',{operations:[{entity:'project_bom',action:'update',id:bomId,values:{quantity}}]})).rejects.toThrow();
  await expect(previewBusinessWrite('write_business_data',{operations:[{entity:'project_bom',action:'update',id:bomId,values:{project_id:9999}}]})).rejects.toThrow('归属');
});
it('batch audit failure and incorrect readback roll back every record without losing precision',async()=>{
  const args={operations:[{entity:'part',action:'update',id:partId,values:{remark:'应回滚'}},{entity:'project_bom',action:'update',id:bomId,values:{quantity:preciseQuantity}}]};
  const approved=await context('write_business_data',args);
  host.sql!.exec("CREATE TRIGGER fail_ai_audit BEFORE INSERT ON data_change_history WHEN NEW.source='ai_business_review' BEGIN SELECT RAISE(ABORT,'private audit failure'); END");
  const failed=await executeBusinessWrite('write_business_data',args,approved);expect(failed.ok).toBe(false);expect(failed.summary).toContain('回滚');expect((failed.data as any).writeStatus).toBe('blocked');
  expect(host.sql!.prepare('SELECT remark FROM parts WHERE id=?').get(partId)!.remark).toBe('');expect((await getProjectBOMs(projectId))[0].quantity).toBe(2.5);
  host.sql!.exec('DROP TRIGGER fail_ai_audit');
  host.sql!.exec('CREATE TRIGGER corrupt_bom AFTER UPDATE OF quantity ON project_boms BEGIN UPDATE project_boms SET quantity=999 WHERE id=NEW.id; END');
  const wrong=await executeBusinessWrite('write_business_data',args,await context('write_business_data',args));expect(wrong.ok).toBe(false);expect(wrong.summary).toContain('quantity');expect((await getProjectBOMs(projectId))[0].quantity).toBe(2.5);
  host.sql!.exec('DROP TRIGGER corrupt_bom');
  await write(args.operations);expect((await getProjectBOMs(projectId))[0].quantity).toBe(preciseQuantity);
});
it('stale approval, read-only and repeated action cannot mutate any data',async()=>{
  const args={operations:[{entity:'part',action:'update',id:partId,values:{remark:'审核目标'}}]},approved=await context('write_business_data',args);
  host.sql!.prepare('UPDATE parts SET remark=? WHERE id=?').run('别人修改',partId);
  expect((await executeBusinessWrite('write_business_data',args,approved)).ok).toBe(false);
  host.mode='read_only';expect((await executeBusinessWrite('write_business_data',args,await context('write_business_data',args))).ok).toBe(false);host.mode='review';
  const actual=await context('write_business_data',args);expect((await executeBusinessWrite('write_business_data',args,actual)).ok).toBe(true);expect((await executeBusinessWrite('write_business_data',args,actual)).ok).toBe(false);
  expect(host.sql!.prepare('SELECT remark FROM parts WHERE id=?').get(partId)!.remark).toBe('审核目标');
});
it('custom business tools are stored without execution, strict typed inputs are approved per run and definition changes invalidate approval',async()=>{
  supplierId=(await write([{entity:'part_supplier',action:'create',values:{part_id:partId,supplier_name:'准确供应商',price:4.123456789012345,share_ratio:100,is_active:1}}])).records[0].id;
  const recipe={action:'create',name:'supplier_price',description:'修改已选供应商的准确价格',operations:[{entity:'part_supplier',action:'update',id:{$input:'supplier_id'},values:{price:{$input:'price'}}}]};
  const created=await executeBusinessWrite('save_business_tool',recipe,await context('save_business_tool',recipe));expect(created.ok,created.summary).toBe(true);
  expect(host.sql!.prepare('SELECT price FROM part_suppliers WHERE id=?').get(supplierId)!.price).toBe(4.123456789012345);
  const tools=await queryBusinessData({action:'custom_tools'});expect(tools.tools[0].inputs).toEqual(['supplier_id','price']);
  const args={custom_tool:'supplier_price',inputs:{supplier_id:supplierId,price:preciseNewQuote}},approved=await context('write_business_data',args);
  const updated=await executeBusinessWrite('write_business_data',args,approved);expect(updated.ok,updated.summary).toBe(true);expect(host.sql!.prepare('SELECT price FROM part_suppliers WHERE id=?').get(supplierId)!.price).toBe(preciseNewQuote);
  await expect(context('write_business_data',{custom_tool:'supplier_price',inputs:{supplier_id:supplierId,price:true}})).rejects.toThrow('数字');
  const stale=await context('write_business_data',args);
  const changed={...recipe,action:'update',description:'已修改用途'};expect((await executeBusinessWrite('save_business_tool',changed,await context('save_business_tool',changed))).ok).toBe(true);
  expect((await executeBusinessWrite('write_business_data',args,stale)).ok).toBe(false);
  const second={...recipe,name:'supplier_price_second'};expect((await executeBusinessWrite('save_business_tool',second,await context('save_business_tool',second))).ok).toBe(true);
  expect((await queryBusinessData({action:'custom_tools',limit:1}))).toMatchObject({totalRows:2,nextOffset:1});expect((await queryBusinessData({action:'custom_tools',id:'supplier_price_second'})).tools[0].name).toBe('supplier_price_second');
});
it('SKU changes preserve the parent BOM and duplicate rows; invalid parent changes and stale row basis are blocked',async()=>{
  await write([{entity:'project_bom',action:'create',values:{project_id:projectId,part_id:partId,part_name:'精准器件',part_model:'P-1',module_name:'主板',part_cost:preciseCost,quantity:preciseQuantity}}]);
  const parent=await getProjectBOMs(projectId),basis=await queryBusinessData({action:'read',entity:'sku_bom',project_id:projectId});
  await expect(context('write_business_data',{operations:[{entity:'sku_bom',action:'update',values:{project_id:projectId,basis:basis.basis,sku_code:'FAIL',sku_name:'未保存',changes:[{action:'update',row_index:1,values:{cost_layer:'unsupported'}}]}}]})).rejects.toThrow('器件可修改');
  const args={operations:[{entity:'sku_bom',action:'update',values:{project_id:projectId,basis:basis.basis,sku_code:'NEW-S',sku_name:'新配置',changes:[{action:'update',row_index:1,values:{part_model:'SKU-ONLY',part_cost:preciseNewCost}}]}}]};
  const saved=await executeBusinessWrite('write_business_data',args,await context('write_business_data',args));expect(saved.ok,saved.summary).toBe(true);
  expect(await getProjectBOMs(projectId)).toEqual(parent);
  const sku=(saved.data as any).result.skuId;
  expect(saved.data).toMatchObject({location:{kind:'project',id:projectId,skuId:sku,skuCode:'NEW-S',tab:'bom'}});
  expect((await queryBusinessData({action:'read',entity:'sku_bom',project_id:projectId,id:sku})).rows).toHaveLength(2);
  await expect(previewBusinessWrite('write_business_data',{operations:parent.map(row=>({entity:'project_bom',action:'delete',id:row.id}))})).rejects.toThrow('SKU');
  expect((await executeBusinessWrite('write_business_data',args,await context('write_business_data',args))).ok).toBe(false); // Duplicate target code cannot overwrite another SKU implicitly.
});

it('approved SKU edits reuse their checkpoint, preserve intervening unrelated edits and reject later concurrent changes',async()=>{
  const sku=Number(host.sql!.prepare("INSERT INTO project_skus(project_id,sku_code,sku_name,remark) VALUES(?,'SAFE-CONCURRENT','原名','原备注')").run(projectId).lastInsertRowid);
  const args={project_code:'AI-P',sku_code:'SAFE-CONCURRENT',sku_name:'已审核名称'};
  const approved={confirmed:true,actionId:`test-${++host.sequence}`,previewToken:(await previewStructuredWrite('save_project_sku',args)).token};
  host.onBegin=()=>{host.sql!.prepare('UPDATE project_skus SET remark=? WHERE id=?').run('建恢复点期间的人工作业',sku);};
  const saved=await executeStructuredTool({name:'save_project_sku',args},approved);expect(saved.ok,saved.summary).toBe(true);
  expect(host.sql!.prepare('SELECT sku_name,remark FROM project_skus WHERE id=?').get(sku)).toEqual({sku_name:'已审核名称',remark:'建恢复点期间的人工作业'});
  const later={...args,sku_name:'不得覆盖'};
  const second={confirmed:true,actionId:`test-${++host.sequence}`,previewToken:(await previewStructuredWrite('save_project_sku',later)).token};
  host.onDomainBackup=()=>{host.sql!.prepare('UPDATE project_skus SET remark=? WHERE id=?').run('读取后人工又修改',sku);};
  const blocked=await executeStructuredTool({name:'save_project_sku',args:later},second);expect(blocked.ok).toBe(false);expect((blocked.data as any).error).toContain('SKU 信息已变化');
  expect(host.sql!.prepare('SELECT sku_name,remark FROM project_skus WHERE id=?').get(sku)).toEqual({sku_name:'已审核名称',remark:'读取后人工又修改'});
});

it('dates, references and category deletion preserve actual project ownership',async()=>{
  await expect(context('write_business_data',{operations:[{entity:'project_bom',action:'create',values:{project_id:0,part_name:'无归属',module_name:'结构',part_cost:1,quantity:1}}]})).rejects.toThrow('ID');
  await expect(context('write_business_data',{operations:[{entity:'project',action:'update',id:projectId,values:{quote_date:'2026-10-10 arbitrary'}}]})).rejects.toThrow('日期');
  const category=host.sql!.prepare('SELECT id FROM product_categories WHERE name=?').get('测试品类')!;
  await expect(context('write_business_data',{operations:[{entity:'product_category',action:'delete',id:category.id}]})).rejects.toThrow('仍有项目');
  const measure=(await write([{entity:'project_measure',action:'create',values:{project_id:projectId,main_category:'结构',measure:'跟进价格',due_date:'2030-01-01'}}])).records[0].id;
  expect(host.sql!.prepare('SELECT due_date FROM project_measures WHERE id=?').get(measure)!.due_date).toBe('2030-01-01');
});

it('later write and audit triggers cannot silently change an already checked earlier row',async()=>{
  const before=host.sql!.prepare('SELECT remark FROM parts WHERE id=?').get(partId)!.remark;
  host.sql!.exec(`CREATE TRIGGER corrupt_earlier AFTER UPDATE OF owner ON project_measures BEGIN UPDATE parts SET remark='unexpected later change' WHERE id=${partId}; END`);
  const measure=host.sql!.prepare('SELECT id FROM project_measures WHERE project_id=?').get(projectId)!.id;
  const args={operations:[{entity:'part',action:'update',id:partId,values:{remark:'应保留审核值'}},{entity:'project_measure',action:'update',id:measure,values:{owner:'新负责人'}}]};
  const output=await executeBusinessWrite('write_business_data',args,await context('write_business_data',args));expect(output.ok).toBe(false);expect(output.summary).toContain('remark');
  expect(host.sql!.prepare('SELECT remark FROM parts WHERE id=?').get(partId)!.remark).toBe(before);expect(host.sql!.prepare('SELECT owner FROM project_measures WHERE id=?').get(measure)!.owner).toBe('');
  host.sql!.exec('DROP TRIGGER corrupt_earlier');
});

it('supplier share batch has one final weighted price; map categories use actual profile with atomic audit',async()=>{
  const second=(await write([{entity:'part_supplier',action:'create',values:{part_id:partId,supplier_name:'供应商二',price:20,share_ratio:0,is_active:0}}])).records[0].id;
  await write([{entity:'part_supplier',action:'update',id:supplierId,values:{share_ratio:40}},{entity:'part_supplier',action:'update',id:second,values:{share_ratio:60,is_active:1}}]);
  expect(host.sql!.prepare('SELECT cost FROM parts WHERE id=?').get(partId)!.cost).toBe(preciseNewQuote*40/100+20*60/100);
  const profile=(await write([{entity:'supplier_profile',action:'create',values:{supplier_name:'准确供应商'}}])).records[0].id;
  const args={operations:[{entity:'supplier_categories',action:'update',id:profile,values:{categories:['测试品类','PC']}}]};
  host.sql!.exec("CREATE TRIGGER category_audit_failure BEFORE INSERT ON data_change_history WHEN NEW.source='ai_business_review' AND NEW.field_key='categories' BEGIN SELECT RAISE(ABORT,'category audit failed'); END");
  expect((await executeBusinessWrite('write_business_data',args,await context('write_business_data',args))).ok).toBe(false);expect((await queryBusinessData({action:'read',entity:'supplier_categories'})).mapping['准确供应商']).toBeUndefined();
  host.sql!.exec('DROP TRIGGER category_audit_failure');await write(args.operations);expect((await queryBusinessData({action:'read',entity:'supplier_categories'})).mapping['准确供应商']).toEqual(['测试品类','PC']);
});

it('competitor evidence, matching, quote correction and effective annual savings reuse original factual validation',async()=>{
  const competitor=(await write([{entity:'competitor',action:'create',values:{brand:'仿真',model:'AI-C',market_price:null,bom_cost:null}}])).records[0].id;
  const row=(await write([{entity:'competitor_bom',action:'create',values:{competitor_id:competitor,part_name:'可核对件',module_name:'主板',quantity:1,estimated_cost:null}}])).records[0].id;
  const evidence={kind:'quote',min:8,max:8,date:'2026-10-09',source:'仿真供应商原报价',assumption:''};
  await write([{entity:'competitor_bom',action:'update',id:row,values:{cost_evidence_json:JSON.stringify(evidence)}}]);
  expect(host.sql!.prepare('SELECT estimated_cost FROM competitor_boms WHERE id=?').get(row)!.estimated_cost).toBe(8);
  await expect(context('write_business_data',{operations:[{entity:'competitor_bom',action:'update',id:row,values:{cost_evidence_json:JSON.stringify({...evidence,min:true})}}]})).rejects.toThrow('数字');
  await write([{entity:'competitor_module_map',action:'update',values:{project_id:projectId,competitor_id:competitor,mapping:{'主板':'主板'}}}]);
  expect((await queryBusinessData({action:'read',entity:'competitor_module_map',id:competitor,project_id:projectId})).current.mapping).toEqual({'主板':'主板'});
  const batch=Number(host.sql!.prepare("INSERT INTO supplier_quote_batches(project_id,tender_round_id,supplier_name,batch_no,source_file_name,source_file_hash) VALUES(?,1,'准确供应商',1,'仿真报价.xlsx','private-test-source')").run(projectId).lastInsertRowid);
  const line=Number(host.sql!.prepare("INSERT INTO supplier_quote_lines(batch_id,source_row,raw_name,raw_model,quantity,unit_price,line_total,price_state) VALUES(?,2,'可核对件','A1',1,8,8,'confirmed')").run(batch).lastInsertRowid);
  await write([{entity:'quote_terms',action:'update',id:batch,values:{currency:'CNY',tax_mode:'exclusive',pricing_mode:'one_time',freight_mode:'included'}}]);
  await write([{entity:'quote_line',action:'update',id:line,values:{quantity:2.5,unit_price:8}}]);
  expect(host.sql!.prepare('SELECT line_total FROM supplier_quote_lines WHERE id=?').get(line)!.line_total).toBe(20);
  const measure=(await write([{entity:'project_measure',action:'create',values:{project_id:projectId,main_category:'主板',measure:'真实价格生效'}}])).records[0].id;
  const args={operations:[{entity:'measure_outcome',action:'update',id:measure,values:{detail:{phase:'effective',beforePrice:10,afterPrice:8,plannedQuantity:100,purchasedQuantity:null,effectiveDate:'2026-10-09',sameBasisConfirmed:true,purchaseEvidence:''},source_type:'quote_line',source_id:line,annual_sync:{enabled:true,year:2026,quantity:100}}}]};
  await write(args.operations);expect(host.sql!.prepare('SELECT unit_saving,annual_shipments FROM production_cost_savings WHERE project_id=?').get(projectId)).toMatchObject({unit_saving:2,annual_shipments:100});
  const actual={...args.operations[0],values:{...args.operations[0].values,detail:{...args.operations[0].values.detail,phase:'purchased'}}};
  await expect(context('write_business_data',{operations:[actual]})).rejects.toThrow('实际收益');
  await expect(context('write_business_data',{operations:[{entity:'project_measure',action:'delete',id:measure}]})).rejects.toThrow('年度');
});

it('freezing a current BOM retains earlier versions and exact fractional rows, rejecting stale basis',async()=>{
  const read=await queryBusinessData({action:'read',entity:'bom_version',project_id:projectId});
  const args={operations:[{entity:'bom_version',action:'create',values:{project_id:projectId,basis:read.current_basis,version_name:'AI 审核冻结',quote_date:'2026-10-09'}}]};
  const output=await write(args.operations),id=output.result.versionId;
  const parent=await getProjectBOMs(projectId),lines=host.sql!.prepare('SELECT quantity,unit_cost FROM project_bom_version_lines WHERE version_id=?').all(id);
  expect(lines).toHaveLength(parent.length);expect(lines[0].quantity).toBe(parent[0].quantity);
  await expect(context('write_business_data',args)).rejects.toThrow('已变化');
  expect(host.sql!.prepare('SELECT status FROM project_bom_versions WHERE id=?').get(id)!.status).toBe('frozen');
});

it('source-based outcome copies exact frozen prices, rejects unknown quantities, mismatched totals and changed old evidence before writing',async()=>{
  const ids:number[]=[];
  for(const [version,price]of [[901,1.255],[902,.955]]){
    const id=Number(host.sql!.prepare("INSERT INTO project_bom_versions(project_id,version_no,version_name,status,total_cost,cost_status,project_snapshot_json) VALUES(?,?,'价格依据','frozen',?,'confirmed',?)").run(projectId,version,price,'{"category":"Dock","specs":"USB4","base_config":"标准"}').lastInsertRowid);ids.push(id);
    host.sql!.prepare("INSERT INTO project_bom_version_lines(version_id,module_name,part_name,part_model,quantity,unit_cost,line_total,price_state) VALUES(?,'整机','Dock','D1',1,?,?,'confirmed')").run(id,price,price);
  }
  const before=await getMeasurePriceBasis(projectId,'bom_version',ids[0]),after=await getMeasurePriceBasis(projectId,'bom_version',ids[1]);
  const prices=comparableMeasurePrices(before,after);
  const detail={phase:'effective',...prices,plannedQuantity:250,purchasedQuantity:null,effectiveDate:'2026-10-13',sameBasisConfirmed:true,purchaseEvidence:''};
  const measure=await saveMeasure({project_id:projectId,main_category:'整机',measure:'准确来源填价',saving_detail_json:JSON.stringify(detail),realized_source_type:'bom_version',realized_source_id:ids[1]});
  expect(JSON.parse(host.sql!.prepare('SELECT saving_detail_json FROM project_measures WHERE id=?').get(measure)!.saving_detail_json as string).beforeSource.id).toBe(ids[0]);
  const snapshot=host.sql!.prepare('SELECT * FROM project_measures WHERE id=?').get(measure);
  host.sql!.prepare("UPDATE project_bom_version_lines SET quantity=NULL WHERE version_id=?").run(ids[0]);await expect(getMeasurePriceBasis(projectId,'bom_version',ids[0])).rejects.toThrow('待补价格或数量');
  host.sql!.prepare("UPDATE project_bom_version_lines SET quantity=1 WHERE version_id=?").run(ids[0]);host.sql!.prepare('UPDATE project_bom_versions SET total_cost=2 WHERE id=?').run(ids[0]);await expect(getMeasurePriceBasis(projectId,'bom_version',ids[0])).rejects.toThrow('逐项核算不一致');
  host.sql!.prepare('UPDATE project_bom_versions SET total_cost=1.255,version_name=? WHERE id=?').run('来源已变',ids[0]);
  await expect(saveMeasure({id:measure,project_id:projectId,remark:'不得更新'})).rejects.toThrow('价格已变化');expect(host.sql!.prepare('SELECT * FROM project_measures WHERE id=?').get(measure)).toEqual(snapshot);
});

it('quote autofill requires reviewed configuration and quantity basis, binds actual unit/configuration to its fingerprint',async()=>{
  const line=host.sql!.prepare('SELECT l.*,b.project_id FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id WHERE b.project_id=? ORDER BY l.id DESC LIMIT 1').get(projectId)!;
  await expect(getMeasurePriceBasis(projectId,'quote_line',Number(line.id))).rejects.toThrow('缺少配置审核依据');
  const row={source_sheet:line.source_sheet,source_row:line.source_row,config:'标准',unit:'颗'};
  host.sql!.prepare('INSERT INTO quote_import_reviews(batch_id,project_id,source_file_base64,review_json) VALUES(?,?,?,?)').run(line.batch_id,projectId,'aXNvbGF0ZWQtdGVzdA==',JSON.stringify({quantityBasisConfirmed:true,reviewedRows:[row]}));
  const first=await getMeasurePriceBasis(projectId,'quote_line',Number(line.id));expect(first.price).toBe(Number(line.unit_price));expect(first.identity).toContain('标准');expect(first.identity).toContain('颗');
  host.sql!.prepare('UPDATE quote_import_reviews SET review_json=? WHERE batch_id=?').run(JSON.stringify({quantityBasisConfirmed:true,reviewedRows:[{...row,config:'高配'}]}),line.batch_id);
  const changed=await getMeasurePriceBasis(projectId,'quote_line',Number(line.id));expect(changed.fingerprint).not.toBe(first.fingerprint);expect(changed.identity).not.toBe(first.identity);
  host.sql!.prepare('UPDATE quote_import_reviews SET review_json=? WHERE batch_id=?').run(JSON.stringify({quantityBasisConfirmed:false,reviewedRows:[row]}),line.batch_id);await expect(getMeasurePriceBasis(projectId,'quote_line',Number(line.id))).rejects.toThrow('单台用量尚未审核');
});


it('AI insight saves the real prepared result and complete evidence, creates missing material, rejects changed/ambiguous targets and rolls back audit failure',async()=>{
  const {prepareMaterialInsightSave}=await import('../ai/materialInsightWrite');
  const research={trend_direction:'信号不明确',confidence_level:'低',magnitude_min:null,magnitude_max:null,summary:'公开依据尚不足；未知涨跌幅保留。',suggested_action:'核对市场来源',infoSufficiency:{sufficient:false,missing_dimensions:['近期成交价格'],reason:'缺少已核实价格'},allSources:[{title:'公开工艺资料',url:'https://example.test/hdi',snippet:'HDI 工艺原文',pageContent:'original'.repeat(360000),publishedDate:'2026-10-14'}],searchRounds:2};
  const ref=await prepareMaterialInsightSave('HDI PCB 隔离验证','硬件类',research),operations=[{entity:'material_insight',action:'create',values:{review_id:ref.review_id}}];
  const read=await queryBusinessData({action:'read',entity:'material_insight',id:ref.review_id});expect(read.after).toMatchObject({material:'HDI PCB 隔离验证',confidence:'低',sourceCount:1});expect(read.candidates).toEqual([]);
  const args={operations},approval=await context('write_business_data',args);
  expect((await executeBusinessWrite('write_business_data',args,{...approval,confirmed:false})).ok).toBe(false);
  const result=await executeBusinessWrite('write_business_data',args,approval);expect(result.ok,result.summary).toBe(true);
  const ids=(result.data as any).result;const snapshot=host.sql!.prepare('SELECT * FROM trend_snapshots WHERE id=?').get(ids.snapshotId)!;
  expect(snapshot.confidence_level).toBe('低');expect(String(snapshot.query_time).slice(0,10)).toBe(new Date().toLocaleDateString('sv-SE'));expect(JSON.parse(snapshot.result_json as string).research).toEqual(research);
  expect(JSON.parse(snapshot.result_json as string).evidenceIds).toHaveLength(1);expect(host.sql!.prepare('SELECT * FROM trend_sources WHERE trend_item_id=?').get(ids.trendItemId)).toMatchObject({source_url:research.allSources[0].url,excerpt:research.allSources[0].snippet});
  await write(operations);expect(host.sql!.prepare('SELECT COUNT(*) AS n FROM trend_snapshots WHERE trend_item_id=?').get(ids.trendItemId)!.n).toBe(1);
  const next=await prepareMaterialInsightSave('HDI PCB 隔离验证','',{...research,summary:'第二次实际研判'}),nextArgs={operations:[{...operations[0],values:{review_id:next.review_id}}]},approved=await context('write_business_data',nextArgs);
  host.sql!.prepare('UPDATE trend_items SET summary=? WHERE id=?').run('人工修改保留',ids.trendItemId);
  expect((await executeBusinessWrite('write_business_data',nextArgs,approved)).ok).toBe(false);expect(host.sql!.prepare('SELECT summary FROM trend_items WHERE id=?').get(ids.trendItemId)!.summary).toBe('人工修改保留');
  host.sql!.prepare('INSERT INTO trend_items(query_category,category_type) VALUES(?,?)').run('HDI PCB 隔离验证','硬件类');
  await expect(previewBusinessWrite('write_business_data',nextArgs)).rejects.toThrow('多个');
  const explicit={operations:[{...operations[0],values:{review_id:next.review_id,trend_item_id:ids.trendItemId}}]};
  host.sql!.exec("CREATE TRIGGER insight_audit_abort BEFORE INSERT ON data_change_history WHEN NEW.source='ai_business_review' AND NEW.entity_type='trend_snapshots' BEGIN SELECT RAISE(ABORT,'insight audit rollback'); END");
  const before=host.sql!.prepare('SELECT * FROM trend_items WHERE id=?').get(ids.trendItemId),failed=await executeBusinessWrite('write_business_data',explicit,await context('write_business_data',explicit));
  expect(failed.ok).toBe(false);expect((failed.data as any).writeStatus).toBe('blocked');expect(host.sql!.prepare('SELECT * FROM trend_items WHERE id=?').get(ids.trendItemId)).toEqual(before);expect(host.sql!.prepare('SELECT COUNT(*) AS n FROM trend_snapshots WHERE trend_item_id=?').get(ids.trendItemId)!.n).toBe(1);
  host.sql!.exec('DROP TRIGGER insight_audit_abort');
  host.sql!.exec("CREATE TRIGGER insight_confidence_corrupt AFTER INSERT ON trend_snapshots BEGIN UPDATE trend_snapshots SET confidence_level='高' WHERE id=NEW.id; END");
  const corrupt=await executeBusinessWrite('write_business_data',explicit,await context('write_business_data',explicit));expect(corrupt.ok).toBe(false);expect((corrupt.data as any).writeStatus).toBe('blocked');expect(host.sql!.prepare('SELECT COUNT(*) AS n FROM trend_snapshots WHERE trend_item_id=?').get(ids.trendItemId)!.n).toBe(1);
  host.sql!.exec('DROP TRIGGER insight_confidence_corrupt');await write(explicit.operations);expect(host.sql!.prepare('SELECT COUNT(*) AS n FROM trend_snapshots WHERE trend_item_id=?').get(ids.trendItemId)!.n).toBe(2);
  await expect(previewBusinessWrite('write_business_data',{operations:[{...operations[0],values:{review_id:next.review_id,summary:'模型不能覆写'}}]})).rejects.toThrow('不能覆写');
});
