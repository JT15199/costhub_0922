import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

it('编辑试算另存 SKU 不动来源与基础配置，旧依据不能复制',async()=>{
  const {saveSkuBomSnapshot,getSkuBomBasis}=await import('../db/tender');
  const d=await getDb();
  await d.execute("INSERT INTO project_boms(project_id,part_id,part_name,part_model,module_name,quantity,part_cost,price_state) VALUES(1,0,'彩盒','P','包装',1,7,'confirmed')");
  const base=await getSkuBomBasis(1);
  const input={projectId:1,code:'A',name:'A',expectedBOM:base.expectedBOM,expectedSku:'new',boms:base.base.map(b=>({...b,part_cost:5}))};
  const a=await saveSkuBomSnapshot(input);
  const current=await getSkuBomBasis(1,a.skuId);
  const proposal={...input,code:'B',name:'B',boms:current.boms.map(b=>({...b,part_cost:3})),fromSku:{id:a.skuId,fingerprint:current.expectedSku}};
  const b=await saveSkuBomSnapshot(proposal);
  expect((await getSkuBomBasis(1,b.skuId)).boms[0].part_cost).toBe(3);
  expect((await getSkuBomBasis(1,a.skuId)).boms[0].part_cost).toBe(5);
  expect((await getSkuBomBasis(1)).base[0].part_cost).toBe(7);
  await saveSkuBomSnapshot({...input,skuId:a.skuId,expectedSku:current.expectedSku,boms:current.boms.map(b=>({...b,part_cost:4}))});
  await expect(saveSkuBomSnapshot({...proposal,code:'C'})).rejects.toThrow('原配置已变化');
  expect(await getSkus(1)).toHaveLength(2);
});
it('共用编辑器保存基础 BOM 保留原行与其他 SKU，精确读回、审计失败回滚和项目撤回闭环',async()=>{
  const {saveBaseBomSnapshot,getSkuBomBasis,saveSkuBomSnapshot}=await import('../db/tender');
  const {skuBomFacts}=await import('../quoteImportReview');
  const {undoBomOperation}=await import('../db/bomOperations');
  const d=await getDb();
  for(const row of [['电阻','R1',2,1.255],['电阻','R1',2,1.255],['免费件','Z1',1,0]])await d.execute("INSERT INTO project_boms(project_id,part_id,part_name,part_model,module_name,quantity,part_cost,price_state,main_category,sub_category,custom_data) VALUES(1,0,?,?,'主板',?,?,'confirmed','硬件类','原子类','{\"quote_batch_id\":9,\"source_row\":2}')",row);
  const basis=await getSkuBomBasis(1),original=await getProjectBOMs(1);
  await saveSkuBomSnapshot({projectId:1,code:'ALT',name:'另一配置',boms:original.map(r=>r.part_name==='免费件'?{...r,part_cost:2.865}:r),expectedBOM:basis.expectedBOM,expectedSku:'new'});
  const sku=(await getSkus(1))[0],other=skuBomFacts((await getSkuBomBasis(1,sku.id)).boms),info=await d.select('SELECT * FROM project_skus'),sources=await d.select("SELECT key,value FROM settings WHERE key LIKE 'sku_current_source:%'");
  const resistor=original.find(r=>r.part_name==='电阻')!,free=original.find(r=>r.part_name==='免费件')!;
  const next=[{...resistor,module_name:'驱动',quantity:.125,part_cost:.955},free,{part_name:'新增包装',part_model:'BOX',module_name:'包装',part_cost:1.355,quantity:3,price_state:'confirmed',sub_category:'纸盒'}];
  const before=await d.select('SELECT * FROM project_boms');
  await d.execute("CREATE TRIGGER editor_audit_rejected BEFORE INSERT ON data_change_history BEGIN SELECT RAISE(ABORT,'editor audit rejected'); END");
  await expect(saveBaseBomSnapshot({projectId:1,boms:next,expectedBOM:basis.expectedBOM})).rejects.toThrow('editor audit rejected');
  expect(await d.select('SELECT * FROM project_boms')).toEqual(before);expect(skuBomFacts((await getSkuBomBasis(1,sku.id)).boms)).toBe(other);await d.execute('DROP TRIGGER editor_audit_rejected');
  const saved=await saveBaseBomSnapshot({projectId:1,boms:next,expectedBOM:basis.expectedBOM});
  expect(saved.operationId).toBeTruthy();expect(skuBomFacts(await getProjectBOMs(1))).toBe(skuBomFacts(next));
  expect((await getProjectBOMs(1)).find(r=>r.part_name==='电阻')?.id).toBe(resistor.id);
  expect((await getProjectBOMs(1)).find(r=>r.part_name==='免费件')).toMatchObject({part_cost:0,price_state:'confirmed'});
  expect(skuBomFacts((await getSkuBomBasis(1,sku.id)).boms)).toBe(other);expect(await d.select('SELECT * FROM project_skus')).toEqual(info);expect(await d.select("SELECT key,value FROM settings WHERE key LIKE 'sku_current_source:%'")).toEqual(sources);
  await undoBomOperation(1,saved.operationId!);expect(await getProjectBOMs(1)).toEqual(original);expect(skuBomFacts((await getSkuBomBasis(1,sku.id)).boms)).toBe(other);
  await expect(saveBaseBomSnapshot({projectId:1,boms:[{...original[0],id:999999}],expectedBOM:(await getSkuBomBasis(1)).expectedBOM})).rejects.toThrow('原行标识');
  await d.execute("INSERT INTO projects(code,name) VALUES('EMPTY','未完成 BOM')");
  const unknown=(await getSkuBomBasis(2,undefined,true)),partial=[{part_name:'价格待补',module_name:'待研发',part_cost:null,quantity:null,price_state:'unknown'}, {part_name:'未确认零价',module_name:'其他',quantity:1,part_cost:0,price_state:'unknown'}];
  await saveBaseBomSnapshot({projectId:2,boms:partial,expectedBOM:unknown.expectedBOM});
  expect((await getProjectBOMs(2)).map(r=>[r.part_cost,r.quantity,r.price_state]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))).toEqual([[0,1,'unknown'],[null,null,'unknown']]);
  const pending=await getSkuBomBasis(2,undefined,true),pendingRows=pending.base;
  await d.execute("CREATE TRIGGER editor_state_rejected AFTER UPDATE ON project_boms WHEN NEW.project_id=2 BEGIN UPDATE project_boms SET price_state='confirmed' WHERE id=NEW.id; END");
  await expect(saveBaseBomSnapshot({projectId:2,boms:pendingRows.map(r=>({...r,sub_category:'补充分类'})),expectedBOM:pending.expectedBOM})).rejects.toThrow('价格确认状态');
  expect(await getProjectBOMs(2)).toEqual(pendingRows);await d.execute('DROP TRIGGER editor_state_rejected');
  expect(skuBomFacts((await getSkuBomBasis(1,sku.id)).boms)).toBe(other);
});

const harness = vi.hoisted(() => ({ db: null as any, beforeBackup:null as null | (()=>void) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: async (command: string, args: any = {}) => {
  if (command === 'create_database_backup'){harness.beforeBackup?.();return {name:'isolated-review-before.db',path:'isolated-review-before.db'};}
  if (command === 'get_db_path') return 'sqlite::memory:';
  if (command === 'sql_load') return args.db;
  if (command === 'sql_close') return true;
  if (command === 'begin_ai_write' || command === 'finish_ai_write') return true;
  const request = args.request || {};
  const stmt = harness.db.prepare(request.query);
  const values = (request.values || []).map((v: unknown) => typeof v === 'boolean' ? Number(v) : v ?? null);
  if (command === 'sql_select') return stmt.all(...values);
  if (command === 'sql_execute') {
    const r = stmt.run(...values);
    return { rowsAffected: Number(r.changes), lastInsertId: Number(r.lastInsertRowid) };
  }
  throw new Error(command);
} }));
vi.mock('../db/worklog', () => ({ recordSystemWorkLog: vi.fn(async () => {}) }));

import { closeDbConnections, getDb, setDataLocked } from '../db/core';
import { importTenderQuoteBatch, getTenderMatrix, getTenderOverview, getTenderQuoteBatches, updateTenderLineMatch, updateTenderLinePrice, updateTenderQuoteTerms, saveNegotiationItems, getNegotiationItems, updateNegotiationItemStatus } from '../db/tender';
import { getMeasures, saveMeasure, deleteMeasure } from '../db/projects';
import { parseTenderRows } from '../tenderImport';
import type { QuoteTerms } from '../tenderQuote';
import { reviewSheet,reviewedLines,PENDING_MODULE,skuImportFingerprint } from '../quoteImportReview';
import { getQuoteReviewDraft,saveQuoteReviewDraft,listQuoteReviewDrafts,getQuoteReviewDraftSummaries,clearQuoteReviewDraft,completeQuoteModules,bomImportFingerprint,getTenderAwardCandidates,confirmTenderAward,getTenderAwardBinding,getTenderDecision,saveTenderDecision,getQuoteComparisonHistory,getQuoteComparisonLines,getPendingTenderQuoteTasks } from '../db/tender';
import { getProjectBOMs,getSkus,getSkuDiffs,getAllSkuDiffs } from '../db/projects';
import { calcSkuCost } from '../skuCalc';
import { readCompetitorWorkbook, competitorReviewRows, competitorBOMFingerprint, competitorModuleSheet, readCompetitorModules, PENDING_MODULE as COMP_PENDING } from '../competitorImportReview';
import { getCompetitorBOMs, importReviewedCompetitor, getCompetitorImportReview, getCompetitorImportReviews, getCompetitorReviewDraft, saveCompetitorReviewDraft, completeCompetitorModules, saveCompetitorModuleMap, compareProjectCompetitor } from '../db/competitors';
import * as XLSX from 'xlsx';
import { getAnalysisLibraryItems, saveAnalysisArtifact } from '../db/artifacts';

it('粗拆解分析保存原表双方与图表依据，正式 BOM 保留，拒绝改值并在审计失败时回滚',async()=>{
  const {prepareCompetitorDraft}=await import('../competitorImportReview');
  const {getSavedCompetitorComparison}=await import('../db/competitors');
  const {summarizeSheetComparison}=await import('../competitorSheetComparison');
  const d=await getDb();
  const cid=Number((await d.execute("INSERT INTO competitors(brand,model,category)VALUES('厂牌','Q27','显示器')")).lastInsertId);
  await d.execute("INSERT INTO competitor_boms(competitor_id,part_name,module_name,estimated_cost,quantity)VALUES(?,'正式面板','显示',399,1)",[cid]);
  const original=await getCompetitorBOMs(cid),own=await getProjectBOMs(1);
  const wb=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([
    ['模块','我方名称','我方单台金额','竞品名称','竞品单台金额'],
    ['显示','QHD 面板',320,'FHD 面板',280],['主板','控制板',38.885,'控制板',null],
    ['包装','纸盒',0,'纸盒',0],['合计','',358.885,'',280],
  ]),'成本对照');
  let draft=await prepareCompetitorDraft(new File([XLSX.write(wb,{bookType:'xlsx',type:'array'})],'竞品对照.xlsx'),cid,1);
  expect(draft.comparison?.rows).toHaveLength(3);
  draft=await saveCompetitorReviewDraft({...draft,basisConfirmed:true,sheetsConfirmed:true},'');
  const changed=structuredClone(draft);changed.comparison!.rows[0].our!.amount=1;
  await expect(importReviewedCompetitor(changed,true)).rejects.toThrow('与原表不一致');
  await d.execute("CREATE TRIGGER reject_analysis_audit BEFORE INSERT ON data_change_history WHEN NEW.field_key='comparison_sheet' BEGIN SELECT RAISE(ABORT,'audit failed'); END");
  await expect(importReviewedCompetitor(draft,true)).rejects.toThrow('audit failed');
  expect(await getSavedCompetitorComparison(cid)).toBeNull();
  await d.execute('DROP TRIGGER reject_analysis_audit');
  draft=await importReviewedCompetitor(draft,true);
  const saved=(await getSavedCompetitorComparison(cid,1))!;
  expect(saved.file).toBe('竞品对照.xlsx');
  expect(summarizeSheetComparison(saved.comparison)).toMatchObject({our:{amount:358.885},competitor:{amount:null,missing:1},delta:null});
  expect((await getCompetitorImportReview(cid,saved.id)).source_file_base64).toBe(draft.workbook.base64);
  const retried=await importReviewedCompetitor(draft,true);
  expect(retried.importedReviewId).toBe(saved.id);
  expect(await getCompetitorImportReviews(cid)).toHaveLength(1);
  expect(await getCompetitorBOMs(cid)).toEqual(original);
  expect(await getProjectBOMs(1)).toEqual(own);
  expect(await getSavedCompetitorComparison(cid,2)).toBeNull();
});

it('仅补分类保留真实重复、后来改价及其他 SKU；撤回按项目校验并保留原稿与其他项目',async()=>{
  const {readQuoteWorkbook,skuBomFacts}=await import('../quoteImportReview');
  const {supplementBomClassification}=await import('../db/bomClassification');
  const {getSkuBomBasis}=await import('../db/tender');
  const {undoBomOperation,getBomOperations}=await import('../db/bomOperations');
  const d=await getDb(),header=['大类','子类','模块','名称','型号','规格','数量','单价'];
  const source=async(supplement=false)=>{
    const wb=XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([header,['硬件类',supplement?'精密电阻':'通用电子料',supplement?'电源板':'主板','电阻','R1','1K',2,1.255],['硬件类',supplement?'片式电阻':'通用电子料','主板','电阻','R1','1K',2,1.255],['包材类',supplement?'纸盒':'','包装','零价附件','F1','',1,0]]),'基础');
    if(!supplement)XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([header,['硬件类','独立分类','主板','电阻','R1','1K',2,1.255],['硬件类','独立分类','主板','电阻','R1','1K',2,1.255],['包材类','旧盒','包装','零价附件','F1','',1,0],['硬件类','晶振','主板','晶振','X1','',3,.955]]),'Pro');
    return readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],'分类测试.xlsx'));
  };
  const book=await source(),lines=book.sheets.flatMap(sheet=>reviewSheet(sheet).map(row=>({...row,config:sheet.name,acknowledged:true})));
  const first=await importTenderQuoteBatch({project_id:1,supplier_name:'仿真厂',source_file_name:book.name,source_file_hash:book.hash,...terms,lines:reviewedLines(lines.filter(row=>row.config==='基础')),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets,reviewedRows:lines,mappings:{},quotedDate:'2026-10-19',machineTotal:null,differenceNote:'',applyBOM:true,expectedBOMFingerprint:bomImportFingerprint(await getProjectBOMs(1)),expectedSkuFingerprint:skuImportFingerprint([],{}),baseConfig:'基础',configurationsComplete:true,updateExistingSkus:true,quoteKind:'bid'}});
  expect(first.operationId).toBeTruthy();
  const sku=(await getSkus(1))[0],bid=await d.select("SELECT * FROM settings WHERE key='project_bid_quote:1'"),originals=await d.select('SELECT * FROM quote_import_reviews');
  // 后续维护过价格、数量，再拿旧价格的研发表补分类不能改回去。
  await d.execute('UPDATE project_boms SET part_cost=9.885,cost=9.885,quantity=5 WHERE project_id=1 AND id=(SELECT MIN(id) FROM project_boms WHERE project_id=1)');
  const before=await getProjectBOMs(1),skuBefore=skuBomFacts((await getSkuBomBasis(1,sku.id)).boms);
  const book2=await source(true),rows=book2.sheets.flatMap(sheet=>reviewSheet(sheet).map(row=>({...row,config:sheet.name})));
  const input={projectId:1,book:book2,lines:rows,expectedBOM:bomImportFingerprint(before),expectedSkus:skuImportFingerprint(await getSkus(1),await getAllSkuDiffs([sku.id]))};
  await expect(supplementBomClassification(input)).rejects.toThrow('不能唯一对应');expect(skuBomFacts(await getProjectBOMs(1))).toBe(skuBomFacts(before));
  const bindings=Object.fromEntries(rows.filter(row=>row.raw_name==='电阻').map(row=>[row.review_id,before.findIndex(bom=>JSON.parse(bom.custom_data || '{}').source_row===row.source_row)]));
  const result=await supplementBomClassification({...input,bindings});expect(result.changed).toBe(3);expect(result.operationId).toBeTruthy();
  const updated=(await getProjectBOMs(1)).sort((a,b)=>a.id-b.id);expect(updated.map(row=>[row.id,row.quantity,row.part_cost])).toEqual([...before].sort((a,b)=>a.id-b.id).map(row=>[row.id,row.quantity,row.part_cost]));expect(updated.map(row=>row.sub_category)).toEqual(['精密电阻','片式电阻','纸盒']);expect(updated[0].module_name).toBe('电源板');
  expect(skuBomFacts((await getSkuBomBasis(1,sku.id)).boms)).toBe(skuBefore);expect(await d.select("SELECT * FROM settings WHERE key='project_bid_quote:1'")).toEqual(bid);expect(await d.select('SELECT * FROM quote_import_reviews')).toEqual(originals);
  const other=Number((await d.execute("INSERT INTO projects(code,name) VALUES('KEEP','其他项目后续工作')")).lastInsertId);await d.execute("INSERT INTO project_boms(project_id,part_id,part_name,module_name,quantity,part_cost,price_state)VALUES(?,0,'不可覆盖','结构',1,11.885,'confirmed')",[other]);
  const otherRows=await getProjectBOMs(other);
  await closeDbConnections();await getDb();
  await undoBomOperation(1,result.operationId!);expect(skuBomFacts(await getProjectBOMs(1))).toBe(skuBomFacts(before));expect(skuBomFacts((await getSkuBomBasis(1,sku.id)).boms)).toBe(skuBefore);expect(await getProjectBOMs(other)).toEqual(otherRows);
  expect((await getBomOperations(1))[0].status).toBe('reverted');await expect(undoBomOperation(1,result.operationId!)).rejects.toThrow('已撤回');
  // 有后续相关修改则停止，不能回放早期整机导入。
  await expect(undoBomOperation(1,first.operationId!)).rejects.toThrow('基础 BOM');expect(await getProjectBOMs(other)).toEqual(otherRows);
});

it('BOM 与 SKU 导入撤回事务保留原 ID、当前招标价和来源；冲突、读回及审计失败均不半写',async()=>{
  const {undoBomOperation,captureBomOperation}=await import('../db/bomOperations');
  const {getSkuBomBasis,saveSkuBomSnapshot}=await import('../db/tender');
  const d=await getDb(),first=await importTenderQuoteBatch(await reviewedInput()),original=await captureBomOperation(1);
  const basis=await getSkuBomBasis(1),rows=basis.boms.map(row=>({...row,part_cost:11.885,quantity:3,sub_category:'SKU 独立'}));
  const saved=await saveSkuBomSnapshot({projectId:1,code:'TEST',name:'测试配置',boms:rows,expectedBOM:basis.expectedBOM,expectedSku:'new'});expect((await getSkus(1))).toHaveLength(1);
  await d.execute("INSERT INTO settings(key,value)VALUES('competitor_module_map:999:1',?)",[JSON.stringify({skuCode:'TEST',mapping:{模块:'显示'}})]);
  await expect(undoBomOperation(1,saved.operationId!)).rejects.toThrow('对标依据');await d.execute("DELETE FROM settings WHERE key='competitor_module_map:999:1'");
  await d.execute("INSERT INTO settings(key,value)VALUES('material_price_project_links_v1:999',?)",[JSON.stringify({version:1,links:[{id:'later',projectId:1,skuId:saved.skuId}]})]);
  await expect(undoBomOperation(1,saved.operationId!)).rejects.toThrow('对标依据');await d.execute("DELETE FROM settings WHERE key='material_price_project_links_v1:999'");
  await d.execute("CREATE TRIGGER undo_audit_abort BEFORE INSERT ON data_change_history WHEN NEW.field_key='bom_operation_undo' BEGIN SELECT RAISE(ABORT,'undo audit failed');END");
  await expect(undoBomOperation(1,saved.operationId!)).rejects.toThrow('undo audit failed');expect(await getSkus(1)).toHaveLength(1);
  await d.execute('DROP TRIGGER undo_audit_abort');await undoBomOperation(1,saved.operationId!);expect(await getSkus(1)).toHaveLength(0);
  const after=await captureBomOperation(1);expect(after.boms).toEqual(original.boms);expect(after.sources).toEqual(original.sources);
  await undoBomOperation(1,first.operationId!);expect(await getProjectBOMs(1)).toHaveLength(0);expect(await d.select('SELECT * FROM quote_import_reviews')).toHaveLength(1);expect((await d.select<any[]>('SELECT status FROM project_bom_versions')).every(row=>row.status==='withdrawn')).toBe(true);
});

it('谈价材料严格绑定项目、配置和两轮；完整原行与精确金额导出，不自动写降本',async()=>{
  const {readQuoteWorkbook}=await import('../quoteImportReview');
  const {loadNegotiationPackage,negotiationQuoteDefaults}=await import('../negotiationPackage');
  const {buildWorkbookBase64}=await import('../aiReport');
  const d=await getDb();await d.execute("UPDATE projects SET category='鼠标',platform_fee_rate=5 WHERE id=1");
  const make=async(price:number,date:string)=>{
    const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['模块','名称','型号','数量','单价'],['主板','器件A','A1',1,price],['主板','器件A','A1',1,price],['包装','零价标签','F1',1,0]]),'基础');
    const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],date+'.xlsx')),lines=book.sheets.flatMap(s=>reviewSheet(s).map(row=>({...row,config:s.name})));
    return importTenderQuoteBatch({project_id:1,supplier_name:'谈价厂',source_file_name:book.name,source_file_hash:book.hash,...terms,lines:reviewedLines(lines),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets,reviewedRows:lines,mappings:{},quotedDate:date,machineTotal:null,differenceNote:'',applyBOM:true,expectedBOMFingerprint:bomImportFingerprint(await getProjectBOMs(1)),expectedSkuFingerprint:skuImportFingerprint([],{}),quoteKind:'bid'}});
  };
  const a=await make(11.885,'2026-09-01'),b=await make(10.955,'2026-10-01'),selection={projectId:1,config:'基础',supplier:'谈价厂',beforeId:a.batchId,afterId:b.batchId,materialIds:[]};
  const snapshot=await loadNegotiationPackage(selection);expect(snapshot.source.comparable).toBe(true);expect(snapshot.sheets.find(s=>s.name==='前轮原行')!.rows).toHaveLength(4);
  const history=await getQuoteComparisonHistory(1);expect(negotiationQuoteDefaults(history,a.batchId)).toEqual({afterId:a.batchId,beforeId:0});expect(negotiationQuoteDefaults([{...history[0],id:b.batchId+10},...history],b.batchId)).toEqual({afterId:b.batchId,beforeId:a.batchId});
  const exported=XLSX.read(buildWorkbookBase64(snapshot.sheets),{type:'base64'});expect(exported.Sheets['前轮原行'].I2.v).toBe(11.885);expect(exported.Sheets['前轮原行'].I3.v).toBe(11.885);expect(exported.Sheets['本轮原行'].J4.v).toBe(0);expect(snapshot.facts[0].text).toContain('多行匹配待确认');
  expect(await getMeasures(1)).toHaveLength(0);await expect(loadNegotiationPackage({...selection,beforeId:b.batchId,afterId:a.batchId})).rejects.toThrow('两份');await expect(loadNegotiationPackage({...selection,config:'错误 SKU'})).rejects.toThrow('两份');
  await d.execute("UPDATE supplier_quote_batches SET currency='USD' WHERE id=?",[b.batchId]);const changed=await loadNegotiationPackage(selection);expect(changed.source.comparable).toBe(false);expect(changed.fingerprint).not.toBe(snapshot.fingerprint);expect(changed.questions.some(q=>q.id==='q-basis')).toBe(true);expect(await getMeasures(1)).toHaveLength(0);
  await d.execute("UPDATE supplier_quote_batches SET currency='CNY' WHERE id=?",[b.batchId]);await d.execute("UPDATE projects SET specs='新的 DPI 配置' WHERE id=1");const third=await make(9.885,'2026-10-02');const specChanged=await loadNegotiationPackage({...selection,afterId:third.batchId});expect(specChanged.source.comparable).toBe(false);expect(specChanged.questions.find(q=>q.id==='q-spec')?.text).toContain('快照不同');
  const otherSku=Number((await d.execute("INSERT INTO project_skus(project_id,sku_code,sku_name)VALUES(1,'OTHER-SKU','其他配置')")).lastInsertId);await expect(loadNegotiationPackage({...selection,skuId:otherSku})).rejects.toThrow('不对应当前配置');
});

it('竞品原稿审核保留小数/未知和全部 sheet，原子导入、源绑定研发续补与 SKU 模块对照', async () => {
  const db=await getDb();
  await db.execute("UPDATE projects SET category='显示器' WHERE id=1");
  const cid=Number((await db.execute("INSERT INTO competitors(brand,model,category) VALUES('审核仿真','C1','显示器')")).lastInsertId);
  const book=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([
    ['我方成本','器件名称','型号','规格','模块','我方数量','竞品数量','竞品单价','竞品小计'],
    [999,'液晶面板','P1','27寸','显示',88,.5,20,10],
    [888,'晶振','X1','24MHz','',99,2,.5,1],
    [777,'连接器','J1','8pin','',66,'','',''],
    ['', '总计','','','','','','',11],
  ]),'拆解');
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['器件名称','竞品数量','竞品单价'],['旧版',1,999]]),'历史V1');
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['备注','仅留原稿']]),'说明');
  const bytes=XLSX.write(book,{type:'array',bookType:'xlsx'});
  const workbook=await readCompetitorWorkbook(new File([bytes],'竞品仿真.xlsx'));
  expect(workbook.sheets).toHaveLength(3);expect(workbook.sheets[0].mapping.map).toMatchObject({unitPrice:7,quantity:6});
  const lines=workbook.sheets.flatMap(s=>competitorReviewRows(s,workbook.name)).map(l=>({...l,evidence:{...l.evidence,assumption:'拆机物料估算，不含平台费'},acknowledged:true}));
  expect(lines.find(l=>l.raw_name==='液晶面板')).toMatchObject({quantity:.5,unit_price:20});
  expect(lines.find(l=>l.raw_name==='连接器')).toMatchObject({quantity:null,unit_price:null,module_name:COMP_PENDING});
  const makeDraft=()=>({workbook,lines:lines.map(l=>({...l,included:l.included && l.source_sheet==='拆解'})),selectedSheets:['拆解'],competitorId:cid,projectId:1,skuCode:'',expectedBOM:'[]',revision:'',currency:'CNY',taxMode:'exclusive',basisConfirmed:true,sheetsConfirmed:true});
  const bad=structuredClone(makeDraft());bad.lines[0].original[0]=1;
  await expect(importReviewedCompetitor(bad,false)).rejects.toThrow('原表单元格');
  expect(await getCompetitorBOMs(cid)).toHaveLength(0);
  await db.execute("CREATE TRIGGER comp_abort BEFORE INSERT ON competitor_boms WHEN NEW.part_name='连接器' BEGIN SELECT RAISE(ABORT,'comp rollback'); END");
  await expect(importReviewedCompetitor(makeDraft(),false)).rejects.toThrow('comp rollback');
  expect(await getCompetitorBOMs(cid)).toHaveLength(0);expect(await getCompetitorImportReviews(cid)).toHaveLength(0);
  await db.execute('DROP TRIGGER comp_abort');
  let draft=await saveCompetitorReviewDraft(makeDraft(),'');
  await expect(saveCompetitorReviewDraft(makeDraft(),'')).rejects.toThrow('草稿已');
  draft=await importReviewedCompetitor(draft,false);
  const first=await getCompetitorImportReview(cid,draft.importedReviewId!);
  expect(first.source_file_base64).toBe(workbook.base64);expect(first.review.workbook.sheets).toHaveLength(3);
  const bom=await getCompetitorBOMs(cid);expect(bom).toHaveLength(3);expect(bom.find(r=>r.part_name==='连接器')).toMatchObject({estimated_cost:null,quantity:null,price_state:'unknown',quantity_state:'unknown'});
  await expect(importReviewedCompetitor({...draft,importedReviewId:undefined,lines:draft.lines.map(l=>({...l,ai_note:'新建议',acknowledged:true}))},true)).rejects.toThrow('已经导入');
  const rd=competitorModuleSheet(draft);rd.find(r=>r[3]==='晶振')![6]='信号';
  const corrupt=structuredClone(rd);corrupt[1][0]='wrong';corrupt[1][6]='显示';expect(()=>readCompetitorModules(corrupt,draft)).toThrow('不一致');
  const researchBook=XLSX.utils.book_new();XLSX.utils.book_append_sheet(researchBook,XLSX.utils.aoa_to_sheet(rd),'研发模块');const research=await readCompetitorWorkbook(new File([XLSX.write(researchBook,{type:'array',bookType:'xlsx'})],'研发第一批.xlsx'));
  await expect(completeCompetitorModules(draft,readCompetitorModules(rd,draft),{...research,hash:'wrong'})).rejects.toThrow('研发原文件');
  let supplement=await completeCompetitorModules(draft,readCompetitorModules(rd,draft),research);draft=supplement.draft;expect(supplement.changed).toBe(1);const researchReceipt=(await getCompetitorImportReviews(cid))[0];expect((await getCompetitorImportReview(cid,researchReceipt.id)).source_file_base64).toBe(research.base64);
  const second=competitorModuleSheet(draft);second.find(r=>r[3]==='晶振')![6]='错误模块';second.find(r=>r[3]==='连接器')![6]='信号';
  supplement=await completeCompetitorModules(draft,readCompetitorModules(second,draft));draft=supplement.draft;
  expect(supplement.changed).toBe(1);expect((await getCompetitorBOMs(cid)).find(r=>r.part_name==='晶振')).toMatchObject({module_name:'信号',estimated_cost:.5,quantity:2});
  expect((await getCompetitorImportReview(cid,first.id)).review.lines.find((l:any)=>l.raw_name==='晶振').module_name).toBe(COMP_PENDING);
  await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,part_model,quantity,part_cost,price_state) VALUES(1,0,'显示','液晶面板','OUR',1,15,'confirmed')");
  const {getCategoryColor,CATEGORY_COLORS}=await import('../constants');
  expect(getCategoryColor((await getProjectBOMs(1))[0].main_category)).toBe(CATEGORY_COLORS['其他']);
  expect(getCategoryColor(undefined)).toBe(CATEGORY_COLORS['其他']);expect(getCategoryColor('')).toBe(CATEGORY_COLORS['其他']);
  const map=await saveCompetitorModuleMap(cid,1,{'显示':'显示'},true,'');
  let comparison=await compareProjectCompetitor(1,cid);expect(comparison.rows[0]).toMatchObject({ourCost:15,competitorMin:10,deltaMin:5});expect(comparison.competitorRange).toBeNull();expect(comparison.gaps.competitorUnknown).toBe(1);
  const sku=Number((await db.execute("INSERT INTO project_skus(project_id,sku_code,sku_name) VALUES(1,'PRO','PRO')")).lastInsertId);
  await db.execute("INSERT INTO sku_diffs(sku_id,diff_type,module_name,part_name,part_model,new_model,quantity,unit_cost) VALUES(?,'replace','显示','液晶面板','OUR','PRO-PANEL',1,18)",[sku]);
  expect((await compareProjectCompetitor(1,cid,'PRO')).rows[0].deltaMin).toBeNull();
  await saveCompetitorModuleMap(cid,1,{'显示':'显示'},true,map.revision,'PRO');
  comparison=await compareProjectCompetitor(1,cid,'PRO');expect(comparison.rows[0]).toMatchObject({ourCost:18,deltaMin:8});
  await db.execute("UPDATE competitor_boms SET estimated_cost=99 WHERE competitor_id=? AND part_name='液晶面板'",[cid]);
  comparison=await compareProjectCompetitor(1,cid,'PRO');expect(comparison.basisStale).toBe(true);expect(comparison.rows[0].deltaMin).toBeNull();
  await expect(completeCompetitorModules(draft,[{sheet:'拆解',row:3,module:'错误模块'}])).rejects.toThrow('已变化');
  expect((await getCompetitorReviewDraft(cid))?.revision).toBe(draft.revision);expect(draft.expectedBOM).not.toBe(competitorBOMFingerprint(await getCompetitorBOMs(cid)));
});

it('供应商批量写入按字面名称绑定，歧义会回滚全部报价和加权价格',async()=>{
  const db=await getDb();const {importSupplierQuotes}=await import('../db/dataImport');
  const name="O'Brien'); UPDATE parts SET cost=0; --";
  const first=await db.execute("INSERT INTO parts(category,name,model,cost,specs,projects,remark,price_date) VALUES ('测试',?,?,?,'','','',?)",[name,'X',100,'2026-09-01']);
  await db.execute("INSERT INTO parts(category,name,model,specs,cost,projects,remark) VALUES ('测试','重复','R','1K',30,'',''),('测试','重复','R','2K',40,'','')");
  const good={name,model:'X',supplier:'仿真供应商',price:80,share:100};
  await importSupplierQuotes([good]);expect((await db.select<any[]>('SELECT cost,price_date FROM parts WHERE id=?',[first.lastInsertId]))[0]).toMatchObject({cost:80,price_date:''});
  expect((await db.select<any[]>("SELECT cost FROM parts WHERE name='重复' ORDER BY cost")).map(r=>r.cost)).toEqual([30,40]);
  const beforeQuotes=await db.select('SELECT * FROM part_suppliers');
  await expect(importSupplierQuotes([{...good,price:20},{name:'重复',model:'R',supplier:'另一家',price:1,share:100}])).rejects.toThrow('多个器件');
  expect(await db.select('SELECT * FROM part_suppliers')).toEqual(beforeQuotes);expect((await db.select<any[]>('SELECT cost FROM parts WHERE id=?',[first.lastInsertId]))[0].cost).toBe(80);
});

it('项目摘要与报价审核并发读取时，默认规格只补齐一次且保留已有标签', async () => {
  const db = await getDb();
  await db.execute("INSERT INTO category_spec_fields(category_name,field_key,field_label) VALUES('显示器','screen_size','原有屏幕标签')");
  const { getCategorySpecFields } = await import('../db/architecture');
  const [first, second] = await Promise.all([getCategorySpecFields('显示器'), getCategorySpecFields('显示器')]);
  expect(first).toHaveLength(5);
  expect(second.find(row => row.field_key === 'screen_size').field_label).toBe('原有屏幕标签');
  expect(await db.select('SELECT * FROM category_spec_fields')).toHaveLength(42);
});

it('任意产品品类的规格保存、切换和复制保留事实；保存失败整次回滚且两规格入口同步', async () => {
  const { getCategorySpecFields, getProjectSpecProfile, saveProjectSpecValues, freezeProjectSpecBaseline } = await import('../db/architecture');
  const { saveProject, getProject, getProjects, copyProject } = await import('../db/projects');
  const db = await getDb();
  const fields = await getCategorySpecFields('手写笔');
  const input = (entries: Record<string,string>) => fields.filter(field => field.field_key in entries).map(field => ({fieldId:Number(field.id),value:entries[field.field_key]}));
  const id = await saveProject({ code:'PEN', name:'手写笔', category:'手写笔', specs:'旧报价文字 / 蓝牙', tier:'主流级', status:'进行中' }, input({tip_size:'0.7',pressure_levels:'8192'}));
  expect((await getProject(id))).toMatchObject({category:'手写笔',screen_size:'',specs:'旧报价文字 / 蓝牙'});
  expect((await getProject(id)).category_specs).toContain('笔尖尺寸（mm）：0.7');
  expect((await getProjects()).find(row => row.id === id).category_specs).toContain('8192');
  const copy = await copyProject(id,'PEN-COPY','复制手写笔');
  expect(await getProject(copy)).toMatchObject({category:'手写笔',specs:'旧报价文字 / 蓝牙',quote_date:''});
  expect((await getProjectSpecProfile(copy,'手写笔')).map(row => row.value_text)).toEqual(['0.7','8192','']);
  await db.execute("CREATE TRIGGER spec_fail BEFORE INSERT ON project_spec_values WHEN NEW.value_text='abort' BEGIN SELECT RAISE(ABORT,'spec rollback'); END");
  await expect(saveProject({...await getProject(id),name:'错误覆盖'}, input({tip_size:'abort'}))).rejects.toThrow('spec rollback');
  expect((await getProject(id)).name).toBe('手写笔');
  await db.execute('DROP TRIGGER spec_fail');
  const monitorFields = await getCategorySpecFields('显示器');
  await expect(saveProject({...await getProject(id),name:'跨品类覆盖'},[{fieldId:monitorFields[0].id,value:'27'}])).rejects.toThrow('品类');
  expect((await getProject(id)).name).toBe('手写笔');
  const monitor = await saveProject({code:'MONITOR',name:'显示器',category:'显示器',screen_size:'27',resolution:'2K',tier:'主流级',status:'进行中'},[]);
  expect((await getProjectSpecProfile(monitor,'手写笔')).every(row => !row.value_text)).toBe(true);
  await saveProjectSpecValues(monitor,[{fieldId:monitorFields[0].id,value:'32'}]);
  expect((await getProject(monitor)).screen_size).toBe('32');
  await saveProject({...await getProject(monitor),screen_size:'34'});
  expect((await getProjectSpecProfile(monitor,'显示器'))[0].value_text).toBe('34');
  await saveProject({...await getProject(monitor),category:'手写笔',screen_size:'',resolution:'',refresh_rate:'',panel_type:''},[]);
  expect((await getProjectSpecProfile(monitor,'显示器'))[0].value_text).toBe('34');
  expect((await getProjectSpecProfile(monitor,'手写笔')).every(row => !row.value_text)).toBe(true);
  await saveProject({...await getProject(monitor),category:'未分类'},[]);
  expect((await getProjectSpecProfile(monitor,'显示器'))[0].value_text).toBe('34');
  const custom = await saveProject({code:'CUSTOM',name:'自定义产品',category:'家用缝纫机',specs:'电动 / 12针迹 / 原报价依据',tier:'主流级',status:'进行中'},[]);
  expect(await getCategorySpecFields('家用缝纫机')).toEqual([]);
  expect((await getProject(custom)).specs).toBe('电动 / 12针迹 / 原报价依据');
  await freezeProjectSpecBaseline(custom,'家用缝纫机');
  expect(JSON.parse((await db.select<any[]>('SELECT spec_json FROM project_spec_baselines WHERE project_id=?',[custom]))[0].spec_json)).toMatchObject({category:'家用缝纫机',specs:'电动 / 12针迹 / 原报价依据'});
  expect((await getCategorySpecFields('dock')).map(row => row.field_key)).toEqual(['ports','pd_power','display_outputs']);
  expect((await getCategorySpecFields('pc')).map(row => row.field_key)).toContain('processor');
  const { getCompetitors } = await import('../db/competitors');
  await db.execute("INSERT INTO competitors(brand,model,tier,category) VALUES('仿真品牌','D1','主流级','Dock')");
  expect((await getCompetitors('dock')).map(row => row.model)).toEqual(['D1']);
  // 同档、相同补充文字也不能拿显示器作手写笔的成本参考。
  await db.execute("UPDATE projects SET specs='旧报价文字 / 蓝牙' WHERE id=?",[monitor]);
  await db.execute("UPDATE projects SET category='显示器' WHERE id=?",[monitor]);
  for (const ref of [id,copy,monitor]) await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,quantity,part_cost,price_state) VALUES(?,0,'主件','仿真主件',1,10,'confirmed')",[ref]);
  const { estimateSimilarProjects } = await import('../ai/skills/core');
  const estimate = await estimateSimilarProjects({project_code:'PEN'});
  expect(estimate.ok).toBe(true);
  expect(estimate.data.rows.map((row: any) => row.code)).toEqual(['PEN-COPY']);
});

it('分析记录过滤物料结果后再限条数，完整物料历史保留在主入口', async () => {
  const { saveQuoteReviewLog } = await import('../db/projects');
  const db = await getDb();
  const id = await saveQuoteReviewLog('报价原稿', '保留较早的报价分析');
  await db.execute("UPDATE quote_review_logs SET created_at='2026-10-01' WHERE id=?", [id]);
  await saveAnalysisArtifact({ type:'material', title:'新物料结论', data:{} });
  const rows = await getAnalysisLibraryItems(1, false);
  expect(rows.map(row => row.domain)).toEqual(['quote']);
  expect(rows[0].summary).toBe('保留较早的报价分析');
  expect((await getAnalysisLibraryItems(1))[0].domain).toBe('material');
  expect(await db.select('SELECT * FROM analysis_artifacts')).toHaveLength(1);
});

it('侧边工具读取续补稿与请求审核，保护原附件与本机敏感数据，不直接改业务库',async()=>{
  const {getTool}=await import('../aiTools');
  const sheet={name:'BOM',rows:[['名称','型号','数量','单价'],['电阻','R1',1,.01]],formulaGaps:[],mapping:{row:0,map:{name:0,model:1,quantity:2,unitPrice:3}}};
  const rows=reviewSheet(sheet);
  await saveQuoteReviewDraft(1,{book:{name:'原报价.xlsx',hash:'source-hash',sheets:[sheet]},lines:rows},'');
  const query=getTool('query_quote_review_draft')!;expect(query.manifest?.privacyLevel).toBe('sensitive');
  const result=JSON.parse(await query.execute({project_code:'ISO',limit:1}));expect(result.rows[0]).toMatchObject({sheet:'BOM',row:2,model:'R1'});expect(result).toMatchObject({totalRows:1,pendingModuleRows:1,unconfirmedIssueRows:0});
  const events=new EventTarget(),dispatchEvent=vi.fn(event=>events.dispatchEvent(event));vi.stubGlobal('window',{dispatchEvent,addEventListener:events.addEventListener.bind(events),removeEventListener:events.removeEventListener.bind(events)});
  events.addEventListener('costhub-quote-review-request',event=>{const {requestId}=(event as CustomEvent).detail;queueMicrotask(()=>dispatchEvent(new CustomEvent('costhub-quote-review-ready',{detail:{requestId}})));});
  try{
    const ready=JSON.parse(await getTool('prepare_quote_import_review')!.execute({project_code:'ISO',resume:true,suggestions:JSON.stringify([{sheet:'BOM',row:2,module:'待研发分模块'}])}));
    expect(ready).toMatchObject({ready:true,revision:result.revision});
    expect(dispatchEvent.mock.calls.map(([event])=>event.type)).toEqual(['costhub-open-project','costhub-quote-review-request','costhub-quote-review-ready']);
    await expect(getTool('write_excel')!.execute({file_name:'旧审核稿',quote_review:{project_code:'ISO',file_hash:'source-hash',revision:'stale'}})).rejects.toThrow('用户确认');
    expect(await (await getDb()).select('SELECT * FROM project_boms')).toHaveLength(0);
    await expect(getTool('prepare_quote_import_review')!.execute({project_code:'ISO',file_path:'不存在.xlsx'})).rejects.toThrow('原文件');
    const db=await getDb(),cid=Number((await db.execute("INSERT INTO competitors(brand,model) VALUES('工具仿真','C1')")).lastInsertId);
    const workbook=XLSX.utils.book_new();XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([['器件名称','竞品数量','竞品单价'],['晶振',.5,2]]),'BOM');
    XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([['器件名称','竞品数量','竞品单价'],['旧版本晶振',1,9]]),'历史');
    const bytes=XLSX.write(workbook,{type:'base64',bookType:'xlsx'});
    (window as any).__costhub_attachment_data=[{name:'竞品原稿.xlsx',sourceBase64:bytes,type:'competitor'}];
    const prepare=getTool('prepare_competitor_import_review')!;expect(prepare.manifest?.privacyLevel).toBe('sensitive');
    const request=JSON.parse(await prepare.execute({competitor_id:cid,file_path:'竞品原稿.xlsx',project_code:'ISO'}));expect(request.status).toContain('未写竞品 BOM');
    const {executeStructuredTool}=await import('../ai/toolRegistry');
    const page=await executeStructuredTool({name:'query_competitor_review_draft',args:{competitor_id:cid,limit:1}});
    expect(page.ok).toBe(true);expect((page.data as any).rows[0]).toMatchObject({sheet:'BOM',row:2,quantity:.5,module:PENDING_MODULE,evidence:{min:2}});
    const pending=(window as any).__costhub_pending_competitor_draft;pending.selectedSheets=['BOM'];pending.sheetsConfirmed=true;
    const issuesPage=await executeStructuredTool({name:'query_competitor_review_draft',args:{competitor_id:cid,issues_only:true}});
    expect((issuesPage.data as any).rows).toHaveLength(1);expect((issuesPage.data as any).issueCounts['模块待研发']).toBe(1);
    expect(await getCompetitorBOMs(cid)).toHaveLength(0);expect(await getCompetitorImportReviews(cid)).toHaveLength(0);
    await expect(prepare.execute({competitor_id:cid,file_path:'竞品原稿.xlsx',suggestions:[{sheet:'BOM',row:2,cost:0}]})).rejects.toThrow(/additional properties|仅允许模块候选/);
    const {selectedToolIds}=await import('../ai/toolSelection');
    await expect(prepare.execute({competitor_id:cid,resume:true,column_suggestions:[{sheet:'BOM',header_row:1,columns:{name:99}}]})).rejects.toThrow('真实工作表');
    const ids=selectedToolIds('导入竞品 Excel 并补研发模块','',['competitor']);expect(ids).toContain('prepare_competitor_import_review');expect(ids).not.toContain('prepare_quote_import_review');
  }finally{vi.unstubAllGlobals();}
// The first AI registry import loads its Excel/analysis dependencies under the full parallel suite.
},15000);

it('原稿独立草稿、活动读取、旧单稿迁移和逐稿版本冲突，清除不影响其他供应商',async()=>{
  const db=await getDb(),sheet={name:'BOM',rows:[['模块','名称','型号','数量','单价'],[PENDING_MODULE,'电阻','R1',2,.01]],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,quantity:3,unitPrice:4}}},lines=reviewSheet(sheet);
  const legacy={projectId:1,book:{hash:'legacy',name:'旧原稿.xlsx',sheets:[sheet]},lines:lines.map(l=>({...l,config:'标准'})),supplier:'旧供应商',revision:'old',savedAt:'2026-01-01',quoteDate:'2025-12-31'};
  await db.execute('INSERT INTO settings (key,value) VALUES (?,?)',['quote_review_draft:1',JSON.stringify(legacy)]);
  expect((await getQuoteReviewDraft(1))?.book.hash).toBe('legacy');
  const a=await saveQuoteReviewDraft(1,{...legacy,supplier:'A'},'old'),b=await saveQuoteReviewDraft(1,{...legacy,book:{...legacy.book,hash:'second',name:'B报价.xlsx'},supplier:'B'},'');
  expect((await getQuoteReviewDraft(1))?.book.hash).toBe('second');expect((await getQuoteReviewDraft(1,'legacy'))?.supplier).toBe('A');
  expect(await listQuoteReviewDrafts(1)).toHaveLength(2);expect(await db.select('SELECT * FROM settings WHERE key=?',['quote_review_draft:1'])).toHaveLength(0);
  await expect(saveQuoteReviewDraft(1,{...a,supplier:'错'},'old')).rejects.toThrow('另一');
  await expect(clearQuoteReviewDraft(1,a.revision,'second')).rejects.toThrow('另一');
  const summaries=await getQuoteReviewDraftSummaries();expect(summaries).toHaveLength(2);expect(summaries.find(s=>s.hash==='second')).toMatchObject({supplier:'B',quoteDate:'2025-12-31',configs:['标准'],pendingModuleRows:1,totalRows:1,unconfirmedIssueRows:0});expect(JSON.stringify(summaries)).not.toContain('base64');
  await db.execute('INSERT INTO settings(key,value)VALUES (?,?)',['quote_review_draft:1:bad','{bad']);expect(await getQuoteReviewDraftSummaries(1)).toHaveLength(2);
  const classification=await saveQuoteReviewDraft(1,{...b,classificationOnly:true,classificationDraft:{skuId:27,config:'标准',bindings:{'BOM:2':1},bom:'base-before',skus:'sku-before'}},b.revision);
  expect((await getQuoteReviewDraft(1,'second')).classificationDraft).toEqual(classification.classificationDraft);expect(await getQuoteReviewDraftSummaries(1,27)).toMatchObject([{hash:'second',classificationOnly:true}]);expect(await getQuoteReviewDraftSummaries(1,28)).toHaveLength(0);
  await clearQuoteReviewDraft(1,classification.revision,'second');expect((await getQuoteReviewDraft(1))?.book.hash).toBe('legacy');expect(await getQuoteReviewDraft(1,'second')).toBeNull();
});

it('工作稿持久化和版本冲突拒绝，研发补模块不重导价格、不覆盖历史且可重复提交', async()=>{
  const db=await getDb(),input=await reviewedInput();
  const sheet={name:'BOM',rows:[['模块','名称','型号','数量','单价'],[PENDING_MODULE,'电阻','R1',2,.01],[PENDING_MODULE,'电容','C1',1,.02]],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,quantity:3,unitPrice:4}}};
  const lines=reviewSheet(sheet);
  const draft=await saveQuoteReviewDraft(1,{book:{hash:input.source_file_hash},lines},'');expect((await getQuoteReviewDraft(1)).lines).toHaveLength(2);
  await expect(saveQuoteReviewDraft(1,{book:null},'')).rejects.toThrow('另一');
  input.lines=reviewedLines(lines);input.review.reviewedRows=lines;input.review.machineTotal=.04;
  const imported=await importTenderQuoteBatch(input),boms=await getProjectBOMs(1);
  const original=(await db.select<any[]>('SELECT review_json FROM quote_import_reviews'))[0].review_json;
  expect(await completeQuoteModules(1,imported.batchId,input.source_file_hash,bomImportFingerprint(boms),[{sheet:'BOM',row:2,module:'驱动'}])).toBe(1);
  const after=await getProjectBOMs(1);expect(after.find(b=>b.part_name==='电阻').module_name).toBe('驱动');expect(after.find(b=>b.part_name==='电容').module_name).toBe(PENDING_MODULE);expect(after.find(b=>b.part_name==='电阻').part_cost).toBe(.01);
  expect((await db.select<any[]>('SELECT review_json FROM quote_import_reviews'))[0].review_json).toBe(original);
  expect(await db.select('SELECT * FROM project_bom_versions')).toHaveLength(1);
  expect(await completeQuoteModules(1,imported.batchId,input.source_file_hash,bomImportFingerprint(after),[{sheet:'BOM',row:2,module:'电源'}])).toBe(0);
  await expect(completeQuoteModules(1,imported.batchId,'wrong',bomImportFingerprint(after),[{sheet:'BOM',row:3,module:'电源'}])).rejects.toThrow('原稿');
  await expect(completeQuoteModules(1,imported.batchId,input.source_file_hash,bomImportFingerprint(boms),[{sheet:'BOM',row:3,module:'电源'}])).rejects.toThrow('已变化');
  await db.execute("CREATE TRIGGER supplement_fail BEFORE INSERT ON project_process_events WHEN NEW.event_type='modules_completed' BEGIN SELECT RAISE(ABORT,'supplement rollback'); END");
  await expect(completeQuoteModules(1,imported.batchId,input.source_file_hash,bomImportFingerprint(after),[{sheet:'BOM',row:3,module:'电源'}])).rejects.toThrow('rollback');
  expect((await getProjectBOMs(1)).find(b=>b.part_name==='电容').module_name).toBe(PENDING_MODULE);
  expect((await getQuoteReviewDraft(1)).revision).toBe(draft.revision);
});

it('多配置审核基座和 SKU 同事务保存，成本一致且冻结包含 SKU，失败无半份 SKU', async()=>{
  const input=await reviewedInput(),db=await getDb();
  const sheet=(name:string,price:number)=>({name,rows:[['模块','名称','型号','数量','单价'],['显示','面板','P1',1,100],['结构','支架',name,1,price]],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,quantity:3,unitPrice:4}}});
  const base=reviewSheet(sheet('标准',20)).map(l=>({...l,config:'标准'})),alt=reviewSheet(sheet('升降',30)).map(l=>({...l,config:'升降'}));
  input.lines=reviewedLines(base);input.review.reviewedRows=[...base,...alt];input.review.machineTotal=120;
  const review={...input.review,baseConfig:'标准',configurationsComplete:true};
  await db.execute("CREATE TRIGGER sku_fail BEFORE INSERT ON sku_diffs BEGIN SELECT RAISE(ABORT,'sku rollback'); END");
  await expect(importTenderQuoteBatch({...input,review})).rejects.toThrow('rollback');expect(await db.select('SELECT * FROM project_skus')).toHaveLength(0);expect(await db.select('SELECT * FROM supplier_quote_batches')).toHaveLength(0);
  await db.execute('DROP TRIGGER sku_fail');await importTenderQuoteBatch({...input,review});
  const skus=await getSkus(1);expect(skus).toHaveLength(1);expect(calcSkuCost(await getProjectBOMs(1),await getSkuDiffs(skus[0].id),120).cost).toBe(130);
  const snapshot=(await db.select<any[]>('SELECT * FROM project_bom_versions'))[0];expect(JSON.parse(snapshot.sku_snapshot_json)).toHaveLength(1);expect(snapshot.total_cost).toBe(120);
});

it('报价小计舍入保留原值，多配置和研发续补按实际单价用量核对 SKU',async()=>{
  const input=await reviewedInput(),db=await getDb();
  const sheet=(name:string,price:number,subtotal:number)=>({name,rows:[['模块','名称','型号','数量','单价','小计'],...Array.from({length:4},()=>[PENDING_MODULE,'电阻','R1',1,price,subtotal])],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,quantity:3,unitPrice:4,lineTotal:5}}});
  const base=reviewSheet(sheet('基础',.014,.01)).map(l=>({...l,config:'基础',acknowledged:true})),alt=reviewSheet(sheet('高配',.015,.02)).map(l=>({...l,config:'高配',acknowledged:true}));
  const result=await importTenderQuoteBatch({...input,lines:reviewedLines(base),review:{...input.review,reviewedRows:[...base,...alt],baseConfig:'基础',configurationsComplete:true,machineTotal:null}});
  const boms=await getProjectBOMs(1),sku=(await getSkus(1))[0];
  expect((await db.select<any[]>('SELECT total_amount FROM supplier_quote_batches WHERE id=?',[result.batchId]))[0].total_amount).toBe(.04);
  expect((await db.select<any[]>('SELECT total_cost FROM project_bom_versions'))[0].total_cost).toBeCloseTo(.056,12);
  expect(calcSkuCost(boms,await getSkuDiffs(sku.id),.056).cost).toBeCloseTo(.06,12);
  expect(await completeQuoteModules(1,result.batchId,input.source_file_hash,bomImportFingerprint(boms),[...base,...alt].map(l=>({sheet:l.source_sheet,row:l.source_row,module:'主板'})))).toBe(8);
  const after=await getProjectBOMs(1);expect(after.every(b=>b.module_name==='主板')).toBe(true);expect(calcSkuCost(after,await getSkuDiffs(sku.id),.056).cost).toBeCloseTo(.06,12);
});

it('溢出的器件金额及总额在写入前拦截',async()=>{
  const {resolveQuotePrice}=await import('../tenderQuote'),{reviewTotals}=await import('../quoteImportReview');
  expect(resolveQuotePrice({unit_price:1e308,quantity:2,price_state:'confirmed'}).priceState).toBe('invalid');
  const input=await reviewedInput(),db=await getDb(),sheet={name:'金额',rows:[['模块','名称','型号','数量','单价'],['主板','电阻','R1',1,1e308],['主板','电阻','R1',1,1e308]],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,quantity:3,unitPrice:4}}};
  const rows=reviewSheet(sheet).map(l=>({...l,acknowledged:true}));expect(reviewTotals(rows,null).complete).toBe(false);
  await expect(importTenderQuoteBatch({...input,lines:reviewedLines(rows),review:{...input.review,reviewedRows:rows,machineTotal:null,applyBOM:false}})).rejects.toThrow('合计超出');
  expect(await db.select('SELECT * FROM supplier_quote_batches')).toHaveLength(0);
});

it('整机差额保留原精度，审核提示与入库采用相同阈值',async()=>{
  const {reviewTotals}=await import('../quoteImportReview'),input=await reviewedInput();
  const small=reviewSheet({name:'小数报价',rows:[['模块','名称','型号','数量','单价'],['主板','电阻','R1',1,.004]],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,quantity:3,unitPrice:4}}});
  const totals=reviewTotals(small,.016);expect(totals.difference).toBeCloseTo(.012,12);
  await expect(importTenderQuoteBatch({...input,lines:reviewedLines(small),review:{...input.review,reviewedRows:small,machineTotal:.016,applyBOM:false}})).rejects.toThrow('差额/口径');
});

it('待研发模块的完整SKU可先录价，基础和非基础原行分批续补，独立归属与成本历史保留',async()=>{
  const input=await reviewedInput(),db=await getDb(),sheet=(name:string,rows:any[][])=>({name,rows:[['模块','名称','型号','数量','单价'],...rows],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,quantity:3,unitPrice:4}}});
  const base=reviewSheet(sheet('基础',[[PENDING_MODULE,'电阻','R1',2,.01],[PENDING_MODULE,'晶振','XT1',1,1]])).map(l=>({...l,config:'基础'})),alt=reviewSheet(sheet('高配',[[PENDING_MODULE,'电阻','R1',2,.02],[PENDING_MODULE,'晶振','XT1',1,1],[PENDING_MODULE,'连接器','CN1',1,2]])).map(l=>({...l,config:'高配'}));
  const imported=await importTenderQuoteBatch({...input,lines:reviewedLines(base),review:{...input.review,reviewedRows:[...base,...alt],baseConfig:'基础',configurationsComplete:true,machineTotal:1.02}}),sku=(await getSkus(1))[0],original=(await db.select<any[]>('SELECT * FROM project_bom_versions'))[0];
  const cost=async()=>calcSkuCost(await getProjectBOMs(1),await getSkuDiffs(sku.id),1.02);expect((await cost()).cost).toBe(3.04);
  expect(await completeQuoteModules(1,imported.batchId,input.source_file_hash,bomImportFingerprint(await getProjectBOMs(1)),[{sheet:'基础',row:2,module:'驱动板'},{sheet:'高配',row:4,module:'主板'}])).toBe(2);
  expect((await cost()).issues).toHaveLength(0);expect((await cost()).cost).toBeCloseTo(3.04);
  const {effectiveSkuBom}=await import('../skuCalc');let current=effectiveSkuBom(await getProjectBOMs(1),await getSkuDiffs(sku.id));expect(current.find(r=>r.part_name==='电阻')?.module_name).toBe(PENDING_MODULE);expect(current.find(r=>r.part_name==='连接器')?.module_name).toBe('主板');
  expect(await completeQuoteModules(1,imported.batchId,input.source_file_hash,bomImportFingerprint(await getProjectBOMs(1)),[{sheet:'高配',row:2,module:'电源板'}])).toBe(1);current=effectiveSkuBom(await getProjectBOMs(1),await getSkuDiffs(sku.id));expect(current.find(r=>r.part_name==='电阻')?.module_name).toBe('电源板');expect((await cost()).cost).toBeCloseTo(3.04);
  const frozen=(await db.select<any[]>('SELECT * FROM project_bom_versions'))[0];expect(frozen.sku_snapshot_json).toBe(original.sku_snapshot_json);expect(await db.select('SELECT * FROM project_bom_versions')).toHaveLength(1);
  const diffs=await getSkuDiffs(sku.id);await db.execute('UPDATE sku_diffs SET unit_cost=99 WHERE id=?',[diffs.find(d=>d.diff_type==='add')!.id]);
  await expect(completeQuoteModules(1,imported.batchId,input.source_file_hash,bomImportFingerprint(await getProjectBOMs(1)),[{sheet:'高配',row:3,module:'信号板'}])).rejects.toThrow('人工修改');expect((await getSkuDiffs(sku.id)).some(d=>d.unit_cost===99)).toBe(true);
});

it('一次定点绑定真实原稿和已有冻结，记录价独立，过期/篡改/事务失败拒绝且历史基准不切当前BOM',async()=>{
  const input=await reviewedInput(),db=await getDb();await importTenderQuoteBatch(input);
  let candidate=(await getTenderAwardCandidates(1))[0];expect(candidate).toMatchObject({recordedQuote:100,bomCost:100,currentBOMMatches:true,canFreezeCurrent:false,issues:[]});
  await db.execute("CREATE TRIGGER award_fail BEFORE INSERT ON project_process_events WHEN NEW.event_type='tender_decision_saved' BEGIN SELECT RAISE(ABORT,'award rollback'); END");
  await expect(confirmTenderAward(1,{batchId:candidate.batchId,config:candidate.config,expectedFingerprint:candidate.fingerprint,confirmed:true,finalQuote:110})).rejects.toThrow('rollback');expect(await getTenderDecision(1)).toBeNull();expect(await getTenderAwardBinding(1)).toBeNull();await db.execute('DROP TRIGGER award_fail');
  const binding=await confirmTenderAward(1,{batchId:candidate.batchId,config:candidate.config,expectedFingerprint:candidate.fingerprint,confirmed:true,finalQuote:110});expect(binding.bomCost).toBe(100);expect((await getTenderDecision(1))?.finalQuote).toBe(110);expect((await getTenderAwardBinding(1))?.valid).toBe(true);expect(await db.select('SELECT * FROM project_bom_versions')).toHaveLength(1);
  await db.execute('UPDATE project_boms SET part_cost=80 WHERE project_id=1');expect((await getTenderAwardBinding(1))?.valid).toBe(true);expect((await getTenderAwardBinding(1))?.currentBOMMatches).toBe(false);
  await expect(confirmTenderAward(1,{batchId:candidate.batchId,config:candidate.config,expectedFingerprint:candidate.fingerprint,confirmed:true,finalQuote:110})).rejects.toThrow('已变化');candidate=(await getTenderAwardCandidates(1))[0];
  await expect(confirmTenderAward(1,{batchId:candidate.batchId,config:candidate.config,expectedFingerprint:candidate.fingerprint,confirmed:true,finalQuote:110})).rejects.toThrow('历史冻结');
  await confirmTenderAward(1,{batchId:candidate.batchId,config:candidate.config,expectedFingerprint:candidate.fingerprint,confirmed:true,finalQuote:null,acceptHistoricalBOM:true});expect((await getTenderDecision(1))?.finalQuote).toBeNull();expect((await getProjectBOMs(1))[0].part_cost).toBe(80);
  await db.execute("UPDATE quote_import_reviews SET source_file_base64='dGFtcGVyZWQ=' WHERE batch_id=?",[candidate.batchId]);await expect(confirmTenderAward(1,{batchId:candidate.batchId,config:candidate.config,expectedFingerprint:candidate.fingerprint,confirmed:true,finalQuote:110,acceptHistoricalBOM:true})).rejects.toThrow('字节');
  await db.execute("UPDATE projects SET specs='新规格' WHERE id=1");expect((await getTenderAwardBinding(1))?.valid).toBe(false);
});

it('定点首次冻结复用精确当前BOM，未知正式价保留空且条件变化撤回有效依据，旧入口不能绕过',async()=>{
  const input=await reviewedInput(),db=await getDb();const imported=await importTenderQuoteBatch(input);
  await db.execute('DELETE FROM project_bom_version_lines');await db.execute('DELETE FROM project_bom_versions');
  const candidate=(await getTenderAwardCandidates(1))[0];expect(candidate).toMatchObject({versionId:null,canFreezeCurrent:true,bomCost:100,issues:[]});
  await expect(saveTenderDecision(1,{status:'selected',selectedSupplier:'随意厂商',finalQuote:1})).rejects.toThrow('确认定点');
  const confirmed=await confirmTenderAward(1,{batchId:imported.batchId,config:candidate.config,expectedFingerprint:candidate.fingerprint,confirmed:true,finalQuote:null});expect(confirmed.versionId).toBeGreaterThan(0);expect((await getTenderDecision(1))?.finalQuote).toBeNull();expect((await getTenderAwardBinding(1))?.valid).toBe(true);
  const current=(await getTenderAwardCandidates(1))[0];await confirmTenderAward(1,{batchId:imported.batchId,config:current.config,expectedFingerprint:current.fingerprint,confirmed:true,finalQuote:null});expect(await db.select('SELECT * FROM project_bom_versions')).toHaveLength(1);
  await updateTenderQuoteTerms(imported.batchId,{...terms,order_quantity:1000});expect((await getTenderAwardBinding(1))?.valid).toBe(false);
  await updateTenderQuoteTerms(imported.batchId,{...terms,currency:'EUR'});const foreign=(await getTenderAwardCandidates(1))[0];expect(foreign.issues).toContain('冻结 BOM 为人民币未税口径，本份报价未提供已确认的相同口径转换依据');await expect(confirmTenderAward(1,{batchId:foreign.batchId,config:foreign.config,expectedFingerprint:foreign.fingerprint,confirmed:true,finalQuote:100})).rejects.toThrow('人民币未税');
  setDataLocked(true);await expect(confirmTenderAward(1,{batchId:imported.batchId,config:current.config,expectedFingerprint:current.fingerprint,confirmed:true,finalQuote:null})).rejects.toThrow('登录');setDataLocked(false);
});

it('SKU正式整机价未知不借用BOM成本，缺价不能定点或冻结，人工版本必须精确对应原稿',async()=>{
  const input=await reviewedInput(),sheet=(config:string,price:number)=>reviewSheet({name:config,rows:[['模块','名称','型号','数量','单价'],['结构','支架',config,1,price]],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,quantity:3,unitPrice:4}}}).map(l=>({...l,config}));
  const base=sheet('基础',20),alt=sheet('高配',30);await importTenderQuoteBatch({...input,lines:reviewedLines(base),review:{...input.review,reviewedRows:[...base,...alt],baseConfig:'基础',configurationsComplete:true,machineTotal:20}});
  const candidate=(await getTenderAwardCandidates(1)).find(c=>c.config==='高配')!;expect(candidate).toMatchObject({recordedQuote:null,bomCost:30,currentBOMMatches:true,issues:[]});
  await confirmTenderAward(1,{batchId:candidate.batchId,config:candidate.config,expectedFingerprint:candidate.fingerprint,confirmed:true,finalQuote:null});expect((await getTenderAwardBinding(1))?.valid).toBe(true);
  const missing=await reviewedInput(),encoded=btoa('new-missing-price');const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('new-missing-price'));missing.source_file_hash=[...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join('');missing.review.workbookBase64=encoded;missing.review.applyBOM=false;missing.review.machineTotal=null;missing.lines=missing.lines.map(l=>({...l,unit_price:null,line_total:null,price_state:'unknown' as const}));missing.review.reviewedRows=missing.lines;
  const saved=await importTenderQuoteBatch(missing),unpriced=(await getTenderAwardCandidates(1)).find(c=>c.batchId===saved.batchId)!;expect(unpriced.bomCost).toBeNull();expect(unpriced.issues).toContain('配置价格或单台用量尚未完整');
  await expect(confirmTenderAward(1,{batchId:unpriced.batchId,config:unpriced.config,expectedFingerprint:unpriced.fingerprint,confirmed:true,finalQuote:null})).rejects.toThrow('尚未完整');
  const mismatched=(await getTenderAwardCandidates(1,candidate.versionId!)).find(c=>c.batchId===saved.batchId)!;expect(mismatched.issues).toContain('冻结 BOM 与所选原稿配置不一致');
});

it('父项目重复报价更新原 SKU，缺少配置和并发改动拒绝，失败回滚且历史不变',async()=>{
  const db=await getDb();let cycle=0;
  const prepare=async(panelPrice:number,configs:string[],update=false)=>{
    const input=await reviewedInput(),original=`isolated quotation ${++cycle}`;
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(original));
    const rows=configs.flatMap(config=>reviewSheet({name:config,rows:[['模块','名称','型号','规格','数量','单价'],['显示','面板','P1','27寸',1,panelPrice],['结构','支架',config==='标准'?'S1':'S2',config==='标准'?'固定':'升降',1,config==='标准'?20:30]],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,specs:3,quantity:4,unitPrice:5}}}).map(l=>({...l,config})));
    const skus=await getSkus(1),diffs=await getAllSkuDiffs(skus.map(s=>s.id));
    return {...input,source_file_hash:[...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,'0')).join(''),source_file_name:`第${cycle}份.xlsx`,lines:reviewedLines(rows.filter(l=>l.config==='标准')),review:{...input.review,workbookBase64:btoa(original),reviewedRows:rows,baseConfig:'标准',configurationsComplete:true,machineTotal:panelPrice+20,expectedSkuFingerprint:skuImportFingerprint(skus,diffs),updateExistingSkus:update}};
  };
  await importTenderQuoteBatch(await prepare(100,['标准','升降']));
  const originalSku=(await getSkus(1))[0],firstSnapshot=(await db.select<any[]>('SELECT * FROM project_bom_versions'))[0];
  await db.execute("UPDATE project_skus SET sku_name='人工名称',spec_desc='人工备注' WHERE id=?",[originalSku.id]);
  await expect(importTenderQuoteBatch(await prepare(90,['标准','新增']))).rejects.toThrow('本次未包含');
  await expect(importTenderQuoteBatch(await prepare(90,['标准','升降']))).rejects.toThrow('明确确认');
  const stale=await prepare(90,['标准','升降'],true);await db.execute('UPDATE sku_diffs SET unit_cost=31 WHERE sku_id=?',[originalSku.id]);
  await expect(importTenderQuoteBatch(stale)).rejects.toThrow('SKU 已变化');
  const next=await prepare(90,['标准','升降'],true);
  await db.execute("CREATE TRIGGER sku_update_fail BEFORE INSERT ON sku_diffs BEGIN SELECT RAISE(ABORT,'update rollback'); END");
  await expect(importTenderQuoteBatch(next)).rejects.toThrow('rollback');expect((await getSkuDiffs(originalSku.id))[0].unit_cost).toBe(31);expect(await db.select('SELECT * FROM supplier_quote_batches')).toHaveLength(1);
  await db.execute('DROP TRIGGER sku_update_fail');await importTenderQuoteBatch(next);
  const current=(await getSkus(1))[0];expect(current).toMatchObject({id:originalSku.id,sku_name:'人工名称',spec_desc:'人工备注',source_file_name:next.source_file_name});
  expect(calcSkuCost(await getProjectBOMs(1),await getSkuDiffs(current.id),110).cost).toBe(120);expect((await getSkuDiffs(current.id))[0].new_specs).toBe('升降');
  const {executeStructuredTool}=await import('../ai/toolRegistry');
  const read=await executeStructuredTool({name:'query_project_bom',args:{project_code:'ISO',sku_code:'升降',view:'summary'}});
  expect(read.ok).toBe(true);expect((read.data as any).total).toBe(120);expect((read.data as any).project.skuId).toBe(current.id);
  expect((await db.select<any[]>('SELECT * FROM project_bom_versions ORDER BY id'))[0].sku_snapshot_json).toBe(firstSnapshot.sku_snapshot_json);
  await importTenderQuoteBatch(await prepare(90,['标准','新增']));expect((await getSkus(1)).map(s=>s.sku_code)).toEqual(['升降','新增']);
});

async function reviewedInput() {
  const { bomImportFingerprint }=await import('../db/tender');
  const { getProjectBOMs }=await import('../db/projects');
  const encoded=btoa('test-original-xlsx');
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('test-original-xlsx'));
  const sourceHash=[...new Uint8Array(hash)].map(b => b.toString(16).padStart(2,'0')).join('');
  const lines=parseTenderRows([['模块','名称','型号','数量','单价'],['显示','测试面板','M1',1,100]]).lines;
  return { project_id:1,supplier_name:'审核供应商',source_file_name:'原稿.xlsx',source_file_hash:sourceHash,...terms,lines,
    review:{ confirmed:true,quantityBasisConfirmed:true,workbookBase64:encoded,originalSheets:[],reviewedRows:lines,mappings:{},quotedDate:'2026-09-01',machineTotal:100 as number|null,differenceNote:'',applyBOM:true,expectedBOMFingerprint:bomImportFingerprint(await getProjectBOMs(1)) } };
}

it('SKU 供应商可人工更正且不改历史原稿；修改 BOM 保留来源，失败或过期修正完整回滚',async()=>{
  const {saveSku}=await import('../db/projects'),{getSkuBomBasis,saveSkuBomSnapshot}=await import('../db/tender');
  const db=await getDb(),input=await reviewedInput();input.supplier_name='隔离项目';
  const batch=await importTenderQuoteBatch(input);
  const id=Number((await db.execute("INSERT INTO project_skus(project_id,sku_code,sku_name,source_batch_id) VALUES(1,'VENDOR','供应商核对配置',?)",[batch.batchId])).lastInsertId);
  const original=JSON.stringify(await db.select('SELECT * FROM supplier_quote_batches WHERE id=?',[batch.batchId]));
  const before=(await getSkus(1)).find(s=>s.id===id)!;
  await saveSku({...before,supplier_name:'真实 ODM',expectedSupplierName:before.supplier_name});
  let sku=(await getSkus(1)).find(s=>s.id===id)!;expect(sku.supplier_name).toBe('真实 ODM');expect(sku.source_file_name).toBe(before.source_file_name);expect(sku.quote_date).toBe(before.quote_date);
  const current=JSON.stringify(await db.select('SELECT * FROM settings WHERE key=?',[`sku_current_source:${id}`]));
  await expect(saveSku({...before,supplier_name:'过期修正',expectedSupplierName:before.supplier_name})).rejects.toThrow('供应商已变化');
  await db.execute("CREATE TRIGGER sku_supplier_abort BEFORE INSERT ON data_change_history WHEN NEW.entity_type='sku' AND NEW.field_key='info' BEGIN SELECT RAISE(ABORT,'supplier audit rollback'); END");
  await expect(saveSku({...sku,sku_name:'不能半保存',supplier_name:'不能半保存厂家',expectedSupplierName:sku.supplier_name})).rejects.toThrow('supplier audit rollback');
  expect(JSON.stringify(await db.select('SELECT * FROM settings WHERE key=?',[`sku_current_source:${id}`]))).toBe(current);expect((await getSkus(1)).find(s=>s.id===id)).toMatchObject({sku_name:before.sku_name,supplier_name:'真实 ODM'});
  await db.execute('DROP TRIGGER sku_supplier_abort');
  const basis=await getSkuBomBasis(1,id);await saveSkuBomSnapshot({projectId:1,skuId:id,code:sku.sku_code,name:sku.sku_name,boms:basis.boms.map(b=>({...b,quantity:2})),expectedBOM:basis.expectedBOM,expectedSku:basis.expectedSku,source:{kind:'manual'}});
  sku=(await getSkus(1)).find(s=>s.id===id)!;expect(sku).toMatchObject({supplier_name:'真实 ODM',source_batch_id:batch.batchId,source_file_name:before.source_file_name,quote_date:before.quote_date});
  await saveSku({...sku,supplier_name:'',expectedSupplierName:sku.supplier_name});expect((await getSkus(1)).find(s=>s.id===id)?.supplier_name).toBe('');
  expect(JSON.stringify(await db.select('SELECT * FROM supplier_quote_batches WHERE id=?',[batch.batchId]))).toBe(original);
  expect(await db.select("SELECT * FROM data_change_history WHERE entity_type='sku' AND entity_id=? AND field_key='info'",[id])).toHaveLength(2);
  const {previewStructuredWrite,executeStructuredTool}=await import('../ai/toolRegistry');
  const args={project_code:'ISO',sku_code:sku.sku_code,sku_name:'AI 只修改名称'},preview=await previewStructuredWrite('save_project_sku',args);
  harness.beforeBackup=()=>{harness.beforeBackup=null;const source=JSON.parse(harness.db.prepare('SELECT value FROM settings WHERE key=?').get(`sku_current_source:${id}`).value);harness.db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({...source,supplier:'并发确认厂家'}),`sku_current_source:${id}`);};
  const renamed=await executeStructuredTool({name:'save_project_sku',args},{confirmed:true,actionId:'supplier-rename:guard',previewToken:preview.token});expect(renamed.ok,renamed.summary).toBe(true);
  expect((await getSkus(1)).find(s=>s.id===id)).toMatchObject({sku_name:'AI 只修改名称',supplier_name:'并发确认厂家'});
});

it('首页编辑 SKU 摘要保留价格和来源，审计失败回滚、并发信息不被旧摘要覆盖',async()=>{
  const {saveSku,saveSkuDiff}=await import('../db/projects'),db=await getDb();
  const id=Number(await saveSku({project_id:1,sku_code:'SUMMARY',sku_name:'专业配置',spec_desc:'原说明',remark:'原备注',supplier_name:'真实 ODM'}));
  await saveSkuDiff({sku_id:id,diff_type:'add',module_name:'包装',part_name:'彩盒',quantity:1,unit_cost:.12345678901234568});
  const original=(await getSkus(1)).find(s=>s.id===id)!,diffs=JSON.stringify(await getSkuDiffs(id)),source=JSON.stringify(await db.select('SELECT * FROM settings WHERE key=?',[`sku_current_source:${id}`]));
  const expectedInfo=JSON.stringify([original.sku_code,original.sku_name,original.spec_desc,original.remark]);
  await saveSku({...original,supplier_name:undefined,spec_desc:'包装换彩盒；主板保留',expectedInfo});
  const current=(await getSkus(1)).find(s=>s.id===id)!;
  expect(current).toMatchObject({sku_code:original.sku_code,sku_name:original.sku_name,remark:original.remark,spec_desc:'包装换彩盒；主板保留',supplier_name:'真实 ODM'});
  expect(JSON.stringify(await getSkuDiffs(id))).toBe(diffs);expect(JSON.stringify(await db.select('SELECT * FROM settings WHERE key=?',[`sku_current_source:${id}`]))).toBe(source);
  await db.execute("CREATE TRIGGER summary_audit_fail BEFORE INSERT ON data_change_history WHEN NEW.entity_type='sku' BEGIN SELECT RAISE(ABORT,'summary audit rollback'); END");
  await expect(saveSku({...current,supplier_name:undefined,spec_desc:'不能半保存',expectedInfo:JSON.stringify([current.sku_code,current.sku_name,current.spec_desc,current.remark])})).rejects.toThrow('summary audit rollback');
  expect((await getSkus(1)).find(s=>s.id===id)?.spec_desc).toBe(current.spec_desc);await db.execute('DROP TRIGGER summary_audit_fail');
  harness.beforeBackup=()=>{harness.beforeBackup=null;harness.db.prepare('UPDATE project_skus SET sku_name=? WHERE id=?').run('并发新名称',id);};
  await expect(saveSku({...current,supplier_name:undefined,spec_desc:'过期摘要',expectedInfo:JSON.stringify([current.sku_code,current.sku_name,current.spec_desc,current.remark])})).rejects.toThrow('SKU 信息已变化');
  expect((await getSkus(1)).find(s=>s.id===id)).toMatchObject({sku_name:'并发新名称',spec_desc:current.spec_desc,supplier_name:'真实 ODM'});
});

it('SKU 保存读回不一致指出原行和字段，完整回滚后保留审核稿可重试',async()=>{
  const {getSkuBomBasis,saveSkuBomSnapshot}=await import('../db/tender'),db=await getDb();
  const basis=await getSkuBomBasis(1),rows=[{module_name:'包装',part_name:'外箱',part_model:'BOX',part_specs:'纸箱',main_category:'其他',quantity:2,part_cost:.25,price_state:'confirmed',source_sheet:'报价明细',source_row:37,_editId:'box'}];
  const initial=await saveSkuBomSnapshot({projectId:1,code:'CHECK',name:'校验配置',boms:rows,expectedBOM:basis.expectedBOM,expectedSku:'new'}),current=await getSkuBomBasis(1,initial.skuId);
  const snapshot=async()=>JSON.stringify(await Promise.all(['project_skus','sku_diffs','settings','data_change_history','project_process_events'].map(table=>db.select(`SELECT * FROM ${table} ORDER BY rowid`))));
  const before=await snapshot(),review=JSON.stringify(rows);
  await db.execute("CREATE TRIGGER sku_readback_drift AFTER INSERT ON sku_diffs WHEN NEW.part_name='外箱' BEGIN UPDATE sku_diffs SET unit_cost=unit_cost+0.125 WHERE id=NEW.id; END");
  let failure:any;try{await saveSkuBomSnapshot({projectId:1,skuId:initial.skuId,code:'CHECK',name:'校验配置',boms:rows,expectedBOM:current.expectedBOM,expectedSku:current.expectedSku});}catch(e){failure=e;}
  expect(failure?.message).toMatch(/报价明细.*37.*单价/);expect(failure?.skuBomIssues).toHaveLength(1);expect(failure.skuBomIssues[0]).toMatchObject({kind:'changed',expectedIndex:0,fields:['part_cost'],expected:{part_cost:.25},actual:{part_cost:.375}});
  expect(await snapshot()).toBe(before);expect(JSON.stringify(rows)).toBe(review);await db.execute('DROP TRIGGER sku_readback_drift');
  await saveSkuBomSnapshot({projectId:1,skuId:initial.skuId,code:'CHECK',name:'校验配置',boms:rows,expectedBOM:current.expectedBOM,expectedSku:current.expectedSku});expect((await getSkuBomBasis(1,initial.skuId)).boms[0].part_cost).toBe(.25);
});

it('仅更正 SKU 供应商不阻断原报价研发续补，供应商和原始价格保留',async()=>{
  const {saveSku}=await import('../db/projects'),{getSkuBomBasis}=await import('../db/tender'),{readQuoteWorkbook}=await import('../quoteImportReview');
  const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['模块','名称','型号','数量','单价'],['显示','面板','P1',1,100],['','电阻','R1',2,.1]]),'配置');
  const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],'项目_OpenBOM.xlsx'));
  const rows=reviewSheet(book.sheets[0]).map(l=>({...l,module_name:l.module_name || PENDING_MODULE,config:'原配置',included:true,acknowledged:true})),basis=await getSkuBomBasis(1);
  const result=await importTenderQuoteBatch({project_id:1,supplier_name:'误填项目名',source_file_name:book.name,source_file_hash:book.hash,...terms,lines:reviewedLines(rows),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets,reviewedRows:rows,mappings:{},quotedDate:'2026-09-01',machineTotal:100.2,differenceNote:'',applyBOM:false,expectedBOMFingerprint:basis.expectedBOM,skuTarget:{code:'RD',name:'研发续补',sourceConfig:'原配置',expectedFingerprint:'new',completeConfirmed:true}}});
  const sku=(await getSkus(1)).find(s=>s.id===result.skuId)!;await saveSku({...sku,supplier_name:'真实 ODM',expectedSupplierName:sku.supplier_name});
  const completed=await completeQuoteModules(1,result.batchId,book.hash,(await getSkuBomBasis(1)).expectedBOM,[{sheet:'配置',row:3,module:'主板'}],sku.id);expect(completed).toBe(1);
  const saved=await getSkuBomBasis(1,sku.id);expect(saved.sku?.supplier_name).toBe('真实 ODM');expect(saved.boms.find(b=>b.part_name==='电阻')).toMatchObject({module_name:'主板',quantity:2,part_cost:.1});expect(calcSkuCost(saved.base,saved.diffs,0).cost).toBeCloseTo(100.2);
});

it('同一原稿建立 SKU 后改名或删除，可重新审核新目标，重复提交仍不重复入库',async()=>{
  const {getSkuBomBasis,getQuoteImportReview}=await import('../db/tender'),{saveSku,deleteSku}=await import('../db/projects');
  const {readQuoteWorkbook,reviewSkuBom,skuBomFacts}=await import('../quoteImportReview');
  const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['模块','名称','型号','数量','单价'],['包装','新箱','BOX',1,3]]),'包装配置');
  const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],'可重新使用原稿.xlsx'));
  const lines=reviewSheet(book.sheets[0]).map(l=>({...l,config:'供应商配置',included:true,acknowledged:true}));
  const input={project_id:1,supplier_name:'ODM',source_file_name:book.name,source_file_hash:book.hash,...terms,lines:reviewedLines(lines),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets,reviewedRows:lines,mappings:{},quotedDate:'2026-09-01',machineTotal:3,differenceNote:'',applyBOM:false,expectedBOMFingerprint:(await getSkuBomBasis(1)).expectedBOM,skuTarget:{code:'BOX',name:'包装版',sourceConfig:'供应商配置',expectedFingerprint:'new',completeConfirmed:true}}};
  const first=await importTenderQuoteBatch(input),original=await getQuoteImportReview(first.batchId,1);
  await saveSku({... (await getSkus(1))[0],sku_code:'BOX-OLD'});
  const second=await importTenderQuoteBatch(input);expect(second.duplicate).toBe(false);expect(second.skuId).not.toBe(first.skuId);
  expect((await importTenderQuoteBatch(input)).duplicate).toBe(true);
  await deleteSku(second.skuId!);
  const third=await importTenderQuoteBatch(input);expect(third.duplicate).toBe(false);expect(third.skuId).not.toBe(second.skuId);
  expect(skuBomFacts((await getSkuBomBasis(1,third.skuId)).boms)).toBe(skuBomFacts(reviewSkuBom(lines)));
  expect((await getTenderQuoteBatches(1))).toHaveLength(1);expect((await getQuoteImportReview(first.batchId,1)).review_json).toBe(original.review_json);
  expect((await importTenderQuoteBatch(input)).duplicate).toBe(true);
  const db=await getDb();await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,part_model,quantity,part_cost,price_state) VALUES(1,0,'包装','新箱','BOX',1,5,'confirmed')");
  const fresh=await getSkuBomBasis(1,third.skuId),updated={...input,review:{...input.review,expectedBOMFingerprint:fresh.expectedBOM,skuTarget:{...input.review.skuTarget,skuId:third.skuId,expectedFingerprint:fresh.expectedSku}}};
  expect((await importTenderQuoteBatch(updated)).duplicate).toBe(false);expect(skuBomFacts((await getSkuBomBasis(1,third.skuId)).boms)).toBe(skuBomFacts(reviewSkuBom(lines)));
  expect((await importTenderQuoteBatch(updated)).duplicate).toBe(true);expect(await getTenderQuoteBatches(1)).toHaveLength(1);expect((await getQuoteImportReview(first.batchId,1)).review_json).toBe(original.review_json);
});

it('基础 BOM 变化导致 SKU 原差异失效时，阻止沿用部分 BOM 增删，完整 Excel 可审核修复',async()=>{
  const {getSkuBomBasis,saveSkuBomSnapshot}=await import('../db/tender'),{readQuoteWorkbook,skuBomFacts,reviewSkuBom}=await import('../quoteImportReview');
  const db=await getDb();await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,part_model,quantity,part_cost,price_state) VALUES(1,0,'包装','原箱','BOX',1,5,'confirmed')");
  const base=await getSkuBomBasis(1),saved=await saveSkuBomSnapshot({projectId:1,code:'PRO',name:'高配',boms:base.base.map(b=>({...b,part_cost:3})),expectedBOM:base.expectedBOM,expectedSku:'new'});
  await db.execute("UPDATE project_boms SET part_model='BOX2' WHERE project_id=1");
  const before=await getSkuDiffs(saved.skuId);await expect(getSkuBomBasis(1,saved.skuId)).rejects.toThrow('SKU 原差异');
  const {executeTool}=await import('../aiTools');vi.stubGlobal('window',{dispatchEvent:vi.fn()});
  const advice=await executeTool('prepare_sku_bom_review',{project_code:'ISO',sku_code:'PRO',add_items:[{module:'包装',name:'标签',quantity:1,unit_price:1}]});expect(advice.ok).toBe(false);expect((window as any).__costhub_pending_sku_edit).toBeUndefined();expect(await getSkuDiffs(saved.skuId)).toEqual(before);
  const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['模块','名称','型号','数量','单价'],['包装','新箱','BOX3',1,4]]),'完整修订配置');
  const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],'完整修订.xlsx')),lines=reviewSheet(book.sheets[0]).map(l=>({...l,config:'新配置',included:true,acknowledged:true}));
  const parent=await getProjectBOMs(1),sku=(await getSkus(1))[0];
  const input={project_id:1,supplier_name:'ODM',source_file_name:book.name,source_file_hash:book.hash,...terms,lines:reviewedLines(lines),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets,reviewedRows:lines,mappings:{},quotedDate:'2026-09-01',machineTotal:4,differenceNote:'',applyBOM:false,expectedBOMFingerprint:bomImportFingerprint(parent),skuTarget:{skuId:sku.id,code:'PRO',name:'修复配置',sourceConfig:'新配置',expectedFingerprint:skuImportFingerprint([sku],{[sku.id]:before}),completeConfirmed:true}}};
  await expect(importTenderQuoteBatch({...input,review:{...input.review,skuTarget:{...input.review.skuTarget,replaceModules:['包装']}}})).rejects.toThrow('SKU 原差异');expect(await getSkuDiffs(sku.id)).toEqual(before);expect(await getTenderQuoteBatches(1)).toHaveLength(0);
  await importTenderQuoteBatch(input);
  expect(skuBomFacts((await getSkuBomBasis(1,sku.id)).boms)).toBe(skuBomFacts(reviewSkuBom(lines)));expect(skuBomFacts(await getProjectBOMs(1))).toBe(skuBomFacts(parent));
});

it('删除 SKU、差异和当前来源同事务留痕；失败完整回滚，历史原稿保留',async()=>{
  const {saveSku,saveSkuDiff,deleteSku}=await import('../db/projects'),db=await getDb();
  const id=Number(await saveSku({project_id:1,sku_code:'DELETE',sku_name:'删除验证'}));await saveSkuDiff({sku_id:id,diff_type:'add',module_name:'包装',part_name:'箱',quantity:1,unit_cost:3});
  for(const [key,value] of [[`sku_current_source:${id}`,{file:'历史.xlsx'}],['sku_project_link:88',{projectId:1,skuId:id}],[`quote_sku_review:77:${id}`,{original:'不可变历史'}]] as const)await db.execute('INSERT INTO settings(key,value) VALUES(?,?)',[key,JSON.stringify(value)]);
  const diffs=await getSkuDiffs(id),settings=await db.select('SELECT * FROM settings ORDER BY key');
  await db.execute("CREATE TRIGGER sku_delete_fail BEFORE DELETE ON project_skus BEGIN SELECT RAISE(ABORT,'sku delete rejected'); END");
  await expect(deleteSku(id)).rejects.toThrow('sku delete rejected');expect(await getSkuDiffs(id)).toEqual(diffs);expect(await getSkus(1)).toHaveLength(1);expect(await db.select('SELECT * FROM settings ORDER BY key')).toEqual(settings);await db.execute('DROP TRIGGER sku_delete_fail');
  await db.execute("CREATE TRIGGER sku_delete_audit_fail BEFORE INSERT ON data_change_history BEGIN SELECT RAISE(ABORT,'delete audit rejected'); END");
  await expect(deleteSku(id)).rejects.toThrow('delete audit rejected');expect(await getSkuDiffs(id)).toEqual(diffs);expect(await getSkus(1)).toHaveLength(1);expect(await db.select('SELECT * FROM settings ORDER BY key')).toEqual(settings);await db.execute('DROP TRIGGER sku_delete_audit_fail');
  setDataLocked(true);await expect(deleteSku(id)).rejects.toThrow('登录');setDataLocked(false);
  await deleteSku(id);expect(await getSkus(1)).toHaveLength(0);expect(await getSkuDiffs(id)).toHaveLength(0);
  expect(await db.select("SELECT key FROM settings WHERE key LIKE 'sku_current_source:%' OR key LIKE 'sku_project_link:%'")).toHaveLength(0);expect(await db.select('SELECT value FROM settings WHERE key=?',[`quote_sku_review:77:${id}`])).toHaveLength(1);
  const audit=(await db.select<any[]>("SELECT * FROM data_change_history WHERE entity_type='sku' AND field_key='deleted'"))[0];expect(JSON.parse(audit.old_value).diffs).toEqual(diffs);expect(audit.project_id).toBe(1);
  await db.execute("UPDATE projects SET category='显示器' WHERE id=1");const source=Number((await db.execute("INSERT INTO projects(code,name,category) VALUES('OLD-LINK','旧合并记录','显示器')")).lastInsertId);
  for(const projectId of [1,source])await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,quantity,part_cost,price_state) VALUES(?,0,'包装','箱',1,3,'confirmed')",[projectId]);
  await db.execute('INSERT INTO settings(key,value) VALUES(?,?)',[`sku_project_link:${source}`,JSON.stringify({projectId:1,skuId:id})]);
  const {getSkuMergeCandidates}=await import('../db/tender');expect((await getSkuMergeCandidates(1,source)).rows[0]).toMatchObject({ready:true,linkedSku:null});
});

it('完整 SKU BOM 不要求与 sheet 同名：父项保留、模块替换、逐项差异、冲突回滚和已有项目合并',async()=>{
  const {getSkuBomBasis,saveSkuBomSnapshot,getSkuMergeCandidates}=await import('../db/tender');
  const {readQuoteWorkbook,reviewSkuBom,planSkuBom,replaceSkuModules,skuBomFacts}=await import('../quoteImportReview');
  const {effectiveSkuBom}=await import('../skuCalc');
  const db=await getDb();await db.execute("UPDATE projects SET category='显示器' WHERE id=1");
  for(const [module,name,model,spec,qty,price] of [['显示','面板','P1','27寸',1,100],['包装','外箱','BOX','旧箱',1,5],['包装','泡棉','FOAM','旧内衬',2,.5]] as const)await db.execute('INSERT INTO project_boms(project_id,part_id,module_name,part_name,part_model,part_specs,quantity,part_cost,price_state,main_category) VALUES(1,0,?,?,?,?,?,?,\'confirmed\',\'其他\')',[module,name,model,spec,qty,price]);
  const original=await getProjectBOMs(1),originalFacts=skuBomFacts(original);
  const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['模块','名称','型号','规格','数量','单价'],['显示','面板','P1','27寸',1,100],['包装','内箱','IN','新内箱',1,3],['包装','免费标签','LABEL','贴纸',1,0]]),'供应商工作表V3');
  const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],'配置报价.xlsx'));
  const lines=reviewSheet(book.sheets[0]).map(l=>({...l,config:'供应商配置',included:true,acknowledged:true}));
  const basis=await getSkuBomBasis(1);
  const input={project_id:1,supplier_name:'ODM',source_file_name:book.name,source_file_hash:book.hash,...terms,lines:reviewedLines(lines),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets,reviewedRows:lines,mappings:{},quotedDate:'2026-09-01',machineTotal:103,differenceNote:'',applyBOM:false,expectedBOMFingerprint:basis.expectedBOM,skuTarget:{code:'简包装-PRO',name:'用户自己的 SKU 名称',sourceConfig:'供应商配置',expectedFingerprint:'new',completeConfirmed:true}}};
  const imported=await importTenderQuoteBatch(input),sku=(await getSkus(1))[0];
  expect(imported.duplicate).toBe(false);expect(sku).toMatchObject({sku_code:'简包装-PRO',sku_name:'用户自己的 SKU 名称'});
  expect(skuBomFacts(await getProjectBOMs(1))).toBe(originalFacts);
  expect(skuBomFacts((await getSkuBomBasis(1,sku.id)).boms)).toBe(skuBomFacts(reviewSkuBom(lines)));
  expect((await getSkuDiffs(sku.id)).map(d=>d.diff_type)).toEqual(['remove','remove','add','add']);
  expect((await importTenderQuoteBatch({...input,review:{...input.review,skuTarget:{...input.review.skuTarget,skuId:sku.id}}})).duplicate).toBe(true);
  const second=await importTenderQuoteBatch({...input,review:{...input.review,skuTarget:{...input.review.skuTarget,code:'第二SKU',name:'第二名称'}}});expect(second.duplicate).toBe(false);
  const current=await getSkuBomBasis(1,sku.id),next=replaceSkuModules(current.boms,[{part_name:'新外箱',part_model:'BOX2',part_specs:'新的',module_name:'包装',quantity:1,part_cost:4,price_state:'confirmed',main_category:'其他'}],['包装']);
  const write={projectId:1,skuId:sku.id,code:sku.sku_code,name:sku.sku_name,boms:next,expectedBOM:current.expectedBOM,expectedSku:current.expectedSku};
  harness.beforeBackup=()=>harness.db.exec("UPDATE sku_diffs SET unit_cost=8 WHERE sku_id="+sku.id+" AND diff_type='add' AND part_name='内箱'");
  await expect(saveSkuBomSnapshot(write)).rejects.toThrow('SKU 已变化');harness.beforeBackup=null;
  const fresh=await getSkuBomBasis(1,sku.id);await db.execute("CREATE TRIGGER sku_atomic_fail BEFORE INSERT ON sku_diffs BEGIN SELECT RAISE(ABORT,'atomic rollback'); END");
  await expect(saveSkuBomSnapshot({...write,expectedSku:fresh.expectedSku})).rejects.toThrow('atomic rollback');expect((await getSkuBomBasis(1,sku.id)).expectedSku).toBe(fresh.expectedSku);await db.execute('DROP TRIGGER sku_atomic_fail');
  await saveSkuBomSnapshot({...write,expectedSku:fresh.expectedSku});expect((await getSkuBomBasis(1,sku.id)).boms.filter(b=>b.module_name==='包装')).toHaveLength(1);
  expect(skuBomFacts(await getProjectBOMs(1))).toBe(originalFacts);
  const specNext=original.map(b=>b.part_name==='面板'?{...b,part_specs:'同型号更新规格',quantity:.5,part_cost:101}:b),plan=planSkuBom(original,specNext);
  expect(plan.diffs[0]).toMatchObject({diff_type:'replace',new_specs:'同型号更新规格',quantity:.5,unit_cost:101});expect(skuBomFacts(effectiveSkuBom(original,plan.diffs.map((d,id)=>({...d,id}))))).toBe(skuBomFacts(specNext));
  const repeated=[...specNext,specNext[0]],repeatPlan=planSkuBom(original,repeated);expect(skuBomFacts(effectiveSkuBom(original,repeatPlan.diffs.map((d,id)=>({...d,id}))))).toBe(skuBomFacts(repeated));
  expect(()=>planSkuBom(original,[{...specNext[0],price_state:'unknown'}])).toThrow('未知');
  const named=original[0],pair=[{...named,part_model:'A'},{...named,part_model:'B'}];
  expect(()=>planSkuBom(pair,[{...named,part_model:'C'}])).toThrow('多个基准');
  expect(skuBomFacts(effectiveSkuBom(pair,planSkuBom(pair,[{...named,part_model:'C'},pair[1]]).diffs.map((d,id)=>({...d,id}))))).toBe(skuBomFacts([{...named,part_model:'C'},pair[1]]));
  expect(skuBomFacts(effectiveSkuBom([named],planSkuBom([named],[{...named,part_model:''}]).diffs.map((d,id)=>({...d,id}))))).toBe(skuBomFacts([{...named,part_model:''}]));
  const sourceId=Number((await db.execute("INSERT INTO projects(code,name,category) VALUES('FULL-SOURCE','已入全量配置','显示器')")).lastInsertId);
  for(const b of specNext)await db.execute('INSERT INTO project_boms(project_id,part_id,module_name,part_name,part_model,part_specs,quantity,part_cost,price_state,main_category) VALUES(?,0,?,?,?,?,?,?,\'confirmed\',\'其他\')',[sourceId,b.module_name,b.part_name,b.part_model,b.part_specs,b.quantity,b.part_cost]);
  const candidates=await getSkuMergeCandidates(1,sourceId);expect(candidates.rows[0]).toMatchObject({ready:true,commonItems:2,differentItems:1});
  const sourceRows=await getProjectBOMs(sourceId),newBasis=await getSkuBomBasis(1);
  await saveSkuBomSnapshot({projectId:1,code:'已有配置',name:'由项目合并',boms:sourceRows,expectedBOM:newBasis.expectedBOM,expectedSku:'new',sourceProjectId:sourceId,expectedSourceBOM:bomImportFingerprint(sourceRows)});
  expect(skuBomFacts(await getProjectBOMs(sourceId))).toBe(skuBomFacts(sourceRows));expect((await getSkus(1)).map(s=>s.sku_code)).toContain('已有配置');
  expect(await db.select("SELECT * FROM data_change_history WHERE field_key='bom_snapshot'")).toHaveLength(4);
  const {getTool,executeTool}=await import('../aiTools'),{prepareSkuBomEdits}=await import('../quoteImportReview');
  vi.stubGlobal('window',{dispatchEvent:vi.fn()});
  const beforeAdvice=(await getSkuBomBasis(1,sku.id)).expectedSku;
  const advice=await executeTool('prepare_sku_bom_review',{project_code:'ISO',sku_code:sku.sku_code,remove_modules:['包装'],add_items:[{module:'包装',name:'AI 待审箱',model:'AI-BOX',quantity:1,unit_price:2}]});
  expect(advice.ok).toBe(true);expect(advice.text).toContain('等待人工');expect((window as any).__costhub_pending_sku_edit.boms.some((b:any)=>b.part_name==='AI 待审箱')).toBe(true);expect((await getSkuBomBasis(1,sku.id)).expectedSku).toBe(beforeAdvice);
  expect(()=>prepareSkuBomEdits(fresh.boms,{remove_items:[{module:'显示',name:'不存在'}]})).toThrow('无法唯一');
  const request=await getTool('prepare_sku_bom_review')!.execute({project_code:'ISO',source_project_code:'FULL-SOURCE',sku_code:'待审合并',sku_name:'另一个名字'});expect(request).toContain('未写业务');expect((await getSkus(1)).map(s=>s.sku_code)).not.toContain('待审合并');
  const {previewStructuredWrite,executeStructuredTool}=await import('../ai/toolRegistry');
  const rename={project_code:'ISO',sku_code:sku.sku_code,new_sku_code:'人工新代号',sku_name:'改名后'},preview=await previewStructuredWrite('save_project_sku',rename);
  const renamed=await executeStructuredTool({name:'save_project_sku',args:rename},{confirmed:true,actionId:'sku-workflow:rename',previewToken:preview.token});expect(renamed.ok,renamed.summary).toBe(true);expect((await getSkus(1)).find(s=>s.id===sku.id)).toMatchObject({sku_code:'人工新代号',sku_name:'改名后'});
  setDataLocked(true);await expect(saveSkuBomSnapshot(write)).rejects.toThrow('登录');setDataLocked(false);
});

it('真实 Excel 同料分行逐行保留：完整 SKU、单行删除、来源、父 BOM 和原子保护一致',async()=>{
  const {getSkuBomBasis,saveSkuBomSnapshot,getQuoteImportReview}=await import('../db/tender');
  const {readQuoteWorkbook,reviewSkuBom,skuBomFacts}=await import('../quoteImportReview');
  const db=await getDb();
  for(const [module,name,model,spec,qty,price] of [['显示','面板','P1','27寸',1,100],['主板','电阻','R10K','10kΩ',1,.25],['主板','电阻','R10K','10kΩ',1,.25]] as const)await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,part_model,part_specs,quantity,part_cost,price_state,main_category) VALUES(1,0,?,?,?,?,?,?,'confirmed','其他')",[module,name,model,spec,qty,price]);
  const parent=skuBomFacts(await getProjectBOMs(1)),basis=await getSkuBomBasis(1);
  const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['模块','名称','型号','规格','数量','单价'],['显示','面板','P1','27寸',1,100],['主板','电阻','R10K','10kΩ',1,.2],['主板','电阻','R10K','10kΩ',1,.2],['主板','电阻','R10K','10kΩ',1,.2]]),'供应商同料分行');
  const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],'实际分行.xlsx'));
  const lines=reviewSheet(book.sheets[0]).map(l=>({...l,config:'实际配置',included:true,acknowledged:true,main_category:'其他'}));
  const input={project_id:1,supplier_name:'ODM',source_file_name:book.name,source_file_hash:book.hash,...terms,lines:reviewedLines(lines),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets,reviewedRows:lines,mappings:{},quotedDate:'2026-09-01',machineTotal:100.6,differenceNote:'',applyBOM:false,expectedBOMFingerprint:basis.expectedBOM,skuTarget:{code:'REPEAT',name:'实际分行配置',sourceConfig:'实际配置',expectedFingerprint:'new',completeConfirmed:true}}};
  const saved=await importTenderQuoteBatch(input),sku=(await getSkus(1)).find(s=>s.id===saved.skuId)!;
  const fresh=await getSkuBomBasis(1,sku.id);
  expect(skuBomFacts(fresh.boms)).toBe(skuBomFacts(reviewSkuBom(lines)));expect(fresh.boms).toHaveLength(4);expect(fresh.boms.filter(b=>b.part_name==='电阻')).toHaveLength(3);
  expect(calcSkuCost(fresh.base,fresh.diffs,100.5)).toEqual({cost:100.6,delta:expect.closeTo(.1,12),issues:[]});
  const original=await getQuoteImportReview(saved.batchId,1,sku.id);expect(original.source_file_base64===book.base64).toBe(true);expect(JSON.parse(original.review_json).reviewedRows).toHaveLength(4);expect(original.currentModules).toHaveLength(4);
  const removeOne=fresh.boms.filter((_,index)=>index!==fresh.boms.findIndex(b=>b.part_name==='电阻'));
  await saveSkuBomSnapshot({projectId:1,skuId:sku.id,code:sku.sku_code,name:sku.sku_name,boms:removeOne,expectedBOM:fresh.expectedBOM,expectedSku:fresh.expectedSku,source:{kind:'manual'}});
  const after=await getSkuBomBasis(1,sku.id);expect(after.boms.filter(b=>b.part_name==='电阻')).toHaveLength(2);expect(calcSkuCost(after.base,after.diffs,100.5).cost).toBeCloseTo(100.4,12);
  await expect(saveSkuBomSnapshot({projectId:1,skuId:sku.id,code:sku.sku_code,name:sku.sku_name,boms:fresh.boms,expectedBOM:fresh.expectedBOM,expectedSku:fresh.expectedSku})).rejects.toThrow('SKU 已变化');
  expect(skuBomFacts(await getProjectBOMs(1))).toBe(parent);expect((await getTenderQuoteBatches(1))).toHaveLength(1);expect((await getQuoteImportReview(saved.batchId,1,sku.id)).source_file_base64===book.base64).toBe(true);
});

it('已有项目转 SKU 具体定位旧零价与缺用量，显式修正进入 SKU 而原项目保留，来源并发/审计失败回滚',async()=>{
  const db=await getDb(),{getSkuBomBasis,saveSkuBomSnapshot}=await import('../db/tender'),{skuBomInputIssues,planSkuBom,applySkuSourceCorrections}=await import('../quoteImportReview');
  await db.execute("UPDATE projects SET category='显示器' WHERE id=1");await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,quantity,part_cost,price_state) VALUES(1,0,'包装','纸箱',1,2,'confirmed')");
  const sourceId=Number((await db.execute("INSERT INTO projects(code,name,category) VALUES('FIX-SOURCE','旧完整配置','显示器')")).lastInsertId);
  await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,quantity,part_cost,price_state) VALUES(?,0,'包装','纸箱',NULL,0,'unknown')",[sourceId]);
  const basis=await getSkuBomBasis(1),rows=await getProjectBOMs(sourceId),rowId=rows[0].id,issues=skuBomInputIssues(rows);expect(issues).toHaveLength(1);expect(issues[0].fields).toHaveProperty('quantity');expect(issues[0].fields.part_cost).toContain('0');expect(()=>planSkuBom(basis.base,rows)).toThrow('第 1 行');
  const corrections=[{rowId,values:{quantity:1,part_cost:0,price_state:'confirmed' as const}}],boms=applySkuSourceCorrections(rows,corrections),original=JSON.stringify(rows);
  const input={projectId:1,code:'FIXED',name:'核对后的配置',boms,expectedBOM:basis.expectedBOM,expectedSku:'new',sourceProjectId:sourceId,expectedSourceBOM:bomImportFingerprint(rows),sourceCorrections:corrections};
  expect(()=>applySkuSourceCorrections(rows,[...corrections,...corrections])).toThrow('行号');expect(()=>applySkuSourceCorrections(rows,[{rowId,values:{quantity:0}}])).toThrow('字段');
  await expect(saveSkuBomSnapshot({...input,sourceCorrections:[]})).rejects.toThrow('明确修正');
  await db.execute("CREATE TRIGGER sku_fix_abort BEFORE INSERT ON data_change_history WHEN NEW.source='sku_review' BEGIN SELECT RAISE(ABORT,'fix audit rollback'); END");await expect(saveSkuBomSnapshot(input)).rejects.toThrow('fix audit rollback');expect(await getSkus(1)).toHaveLength(0);expect(JSON.stringify(await getProjectBOMs(sourceId))).toBe(original);await db.execute('DROP TRIGGER sku_fix_abort');
  const saved=await saveSkuBomSnapshot(input),after=await getSkuBomBasis(1,saved.skuId);expect(after.boms[0]).toMatchObject({quantity:1,part_cost:0,price_state:'confirmed'});expect(after.base[0].part_cost).toBe(2);expect(JSON.stringify(await getProjectBOMs(sourceId))).toBe(original);
  expect(JSON.parse((await db.select<any[]>("SELECT new_value FROM data_change_history WHERE source='sku_review'"))[0].new_value).source.corrections).toEqual([{...corrections[0],before:{quantity:null,part_cost:0,price_state:'unknown'}}]);
  await db.execute('UPDATE project_boms SET quantity=2 WHERE id=?',[rowId]);await expect(saveSkuBomSnapshot({...input,code:'CONCURRENT'})).rejects.toThrow('来源项目 BOM 已变化');expect(await getSkus(1)).toHaveLength(1);
});

it('父项目与多配置同一次 Excel 导入保留重复实际行、完整 SKU 用量和金额',async()=>{
  const {getSkuBomBasis}=await import('../db/tender'),{readQuoteWorkbook}=await import('../quoteImportReview');
  const basis=await getSkuBomBasis(1),wb=XLSX.utils.book_new(),header=['模块','名称','型号','规格','数量','单价'];
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([header,['显示','面板','P1','27寸',1,100],['主板','电阻','R10K','10kΩ',1,.25],['主板','电阻','R10K','10kΩ',1,.25]]),'基础');
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([header,['显示','面板','P1','27寸',1,100],['主板','电阻','R10K','10kΩ',1,.2],['主板','电阻','R10K','10kΩ',1,.2],['主板','电阻','R10K','10kΩ',1,.2]]),'高配');
  const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],'母子均分行.xlsx'));
  const rows=book.sheets.flatMap(s=>reviewSheet(s).map(l=>({...l,config:s.name,included:true,acknowledged:true,main_category:'其他'})));
  const result=await importTenderQuoteBatch({project_id:1,supplier_name:'ODM',source_file_name:book.name,source_file_hash:book.hash,...terms,lines:reviewedLines(rows.filter(l=>l.config==='基础')),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets,reviewedRows:rows,mappings:{},quotedDate:'2026-09-01',machineTotal:100.5,differenceNote:'基础和高配分别报价，不相加',applyBOM:true,expectedBOMFingerprint:basis.expectedBOM,expectedSkuFingerprint:skuImportFingerprint([],{}),baseConfig:'基础',configurationsComplete:true,sheetRelationshipsConfirmed:true,sheetChoices:book.sheets.map(s=>({name:s.name,kind:'configuration' as const,config:s.name,version:'',reason:'人工确认',lineCount:s.rows.length-1,total:null}))}});
  expect(result.duplicate).toBe(false);const parent=await getProjectBOMs(1);expect(parent).toHaveLength(3);expect(parent.filter(b=>b.part_name==='电阻')).toHaveLength(2);
  const sku=(await getSkus(1)).find(s=>s.sku_code==='高配')!,current=await getSkuBomBasis(1,sku.id);expect(current.boms).toHaveLength(4);expect(current.boms.filter(b=>b.part_name==='电阻')).toHaveLength(3);expect(calcSkuCost(parent,current.diffs,100.5).cost).toBeCloseTo(100.6,12);
});

it('同一 SKU 原稿分目标续补研发模块，保留其他目标和原报价，人工改动后阻止旧稿覆盖',async()=>{
  const {getSkuBomBasis,getQuoteImportReview}=await import('../db/tender');
  const {readQuoteWorkbook,skuBomFacts}=await import('../quoteImportReview');
  const db=await getDb();
  await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,part_model,quantity,part_cost,price_state) VALUES(1,0,'显示','面板','P1',1,100,'confirmed')");
  const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['模块','名称','型号','数量','单价'],['显示','面板','P1',1,100],['','晶振','X1',2,.5]]),'研发尚未分配');
  const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],'待研发.xlsx'));
  const lines=reviewSheet(book.sheets[0]).map(l=>({...l,config:'原配置',module_name:l.module_name || PENDING_MODULE,acknowledged:true}));
  const basis=await getSkuBomBasis(1),input={project_id:1,supplier_name:'ODM',source_file_name:book.name,source_file_hash:book.hash,...terms,lines:reviewedLines(lines),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets,reviewedRows:lines,mappings:{},quotedDate:'2026-09-01',machineTotal:101,differenceNote:'',applyBOM:false,expectedBOMFingerprint:basis.expectedBOM,skuTarget:{code:'A',name:'配置 A',sourceConfig:'原配置',expectedFingerprint:'new',completeConfirmed:true}}};
  const first=await importTenderQuoteBatch(input),second=await importTenderQuoteBatch({...input,review:{...input.review,skuTarget:{...input.review.skuTarget,code:'B',name:'配置 B'}}});
  const original=await getQuoteImportReview(first.batchId,1,first.skuId),parent=skuBomFacts(await getProjectBOMs(1));
  expect(await completeQuoteModules(1,first.batchId,book.hash,basis.expectedBOM,[{sheet:book.sheets[0].name,row:3,module:'信号'}],second.skuId)).toBe(1);
  expect((await getSkuBomBasis(1,second.skuId)).boms.find(b=>b.part_name==='晶振')).toMatchObject({module_name:'信号',quantity:2,part_cost:.5});
  expect((await getSkuBomBasis(1,first.skuId)).boms.find(b=>b.part_name==='晶振')?.module_name).toBe(PENDING_MODULE);
  expect((await getQuoteImportReview(first.batchId,1,first.skuId)).review_json).toBe(original.review_json);
  expect((await db.select<any[]>("SELECT module_name FROM supplier_quote_lines WHERE raw_name='晶振'"))[0].module_name).toBe(PENDING_MODULE);
  expect(await completeQuoteModules(1,first.batchId,book.hash,basis.expectedBOM,[{sheet:book.sheets[0].name,row:3,module:'电源'}],first.skuId)).toBe(1);
  expect(skuBomFacts(await getProjectBOMs(1))).toBe(parent);
  await db.execute('UPDATE sku_diffs SET unit_cost=2 WHERE sku_id=? AND part_name=\'晶振\'',[first.skuId]);
  await expect(completeQuoteModules(1,first.batchId,book.hash,basis.expectedBOM,[{sheet:book.sheets[0].name,row:3,module:'信号'}],first.skuId)).rejects.toThrow('SKU 已修改');
});

it('审核原稿、报价、BOM和新轮次同事务保存，共用器件价格不被覆盖', async () => {
  const db=await getDb();
  await db.execute("INSERT INTO parts (name,model,specs,category,cost) VALUES ('测试面板','M1','','面板',777)");
  const input=await reviewedInput();
  const result=await importTenderQuoteBatch(input);
  expect((await db.select<any[]>('SELECT * FROM parts'))[0].cost).toBe(777);
  const bom=(await db.select<any[]>('SELECT * FROM project_boms'))[0];
  expect(bom.part_cost).toBe(100);
  const version=(await db.select<any[]>('SELECT * FROM project_bom_versions'))[0];
  expect(version).toMatchObject({ quote_date:'2026-09-01',total_cost:100,source_ref_id:result.batchId });
  expect(JSON.parse(version.project_snapshot_json).quote_date).toBe('2026-09-01');
  expect((await db.select<any[]>('SELECT * FROM quote_import_reviews'))[0].source_file_base64).toBe(input.review.workbookBase64);
  expect((await importTenderQuoteBatch(input)).duplicate).toBe(true);
});

it('只有一个具名配置的原稿仍是基础 BOM，可直接核对其冻结版本和正式报价',async()=>{
  const input=await reviewedInput();input.review.reviewedRows=input.review.reviewedRows.map(l=>({...l,config:'标准配置'}));
  const imported=await importTenderQuoteBatch(input),candidate=(await getTenderAwardCandidates(1)).find(c=>c.batchId===imported.batchId)!;
  expect(candidate).toMatchObject({config:'标准配置',isBaseConfig:true,issues:[],currentBOMMatches:true});
  await confirmTenderAward(1,{batchId:candidate.batchId,config:candidate.config,versionId:candidate.versionId!,expectedFingerprint:candidate.fingerprint,confirmed:true,finalQuote:98});
  expect(await getTenderAwardBinding(1)).toMatchObject({valid:true,isBaseConfig:true,finalQuote:98});
});

it('原文件篡改、并发 BOM 编辑或中途失败不产生半份导入', async () => {
  const db=await getDb();
  const input=await reviewedInput();
  await expect(importTenderQuoteBatch({ ...input,source_file_hash:'tampered' })).rejects.toThrow('哈希');
  await db.execute("INSERT INTO parts (name,model,category,cost) VALUES ('旧面板','OLD','面板',80)");
  await db.execute("INSERT INTO project_boms (project_id,part_id,part_name,part_model,part_cost,quantity,price_state,module_name) VALUES (1,1,'旧面板','OLD',80,1,'confirmed','显示')");
  await expect(importTenderQuoteBatch(input)).rejects.toThrow('已变化');
  expect(await db.select('SELECT * FROM supplier_quote_batches')).toHaveLength(0);
  const fresh=await reviewedInput();
  await db.execute("CREATE TRIGGER test_import_fail BEFORE INSERT ON project_bom_version_lines BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  await expect(importTenderQuoteBatch(fresh)).rejects.toThrow('rollback');
  expect(await db.select('SELECT * FROM quote_import_reviews')).toHaveLength(0);
  expect(await db.select('SELECT * FROM supplier_quote_batches')).toHaveLength(0);
  expect((await db.select<any[]>('SELECT * FROM project_boms'))[0].is_deleted).toBe(0);
  expect(await db.select('SELECT * FROM parts')).toHaveLength(1);
  expect(await db.select('SELECT * FROM project_bom_versions')).toHaveLength(0);
});

it('实际采购成果核验新价格与来源，失败不覆盖旧成果', async () => {
  const offer=await quote('B',80);
  const detail={ phase:'purchased',beforePrice:100,afterPrice:80,plannedQuantity:1000,purchasedQuantity:400,effectiveDate:'2026-09-01',sameBasisConfirmed:true,purchaseEvidence:'隔离测试订单汇总' };
  const id=await saveMeasure({ project_id:1,main_category:'显示',measure:'谈价',realized_source_type:'quote_line',realized_source_id:offer.line.id,saving_detail_json:JSON.stringify(detail) });
  expect((await getMeasures(1))[0]).toMatchObject({ realized_saving:20,forecast_saving:20 });
  await expect(saveMeasure({ id,saving_detail_json:JSON.stringify({ ...detail,afterPrice:79 }) })).rejects.toThrow('一致');
  expect(JSON.parse((await getMeasures(1))[0].saving_detail_json).afterPrice).toBe(80);
});

it('谈价成果年度同步绑定同一记录与手账，独立实际采购并阻断重复、未确认、过期来源和写入失败', async () => {
  vi.stubGlobal('window',{dispatchEvent:vi.fn()});
  const {getMeasureSyncContext,getProductionCostSavings,saveProductionCostSaving,deleteMeasure}=await import('../db/projects');
  const db=await getDb(),offer=await quote('年度源',80),detail={phase:'effective',beforePrice:100,afterPrice:80,effectiveDate:'2026-09-01',sameBasisConfirmed:true};
  const data={project_id:1,main_category:'显示',measure:'已生效谈价',realized_source_type:'quote_line',realized_source_id:offer.line.id,saving_detail_json:JSON.stringify(detail)};
  const manualId=await saveProductionCostSaving({project_id:1,project_code:'ISO',project_name:'隔离项目',part_id:9,part_name:'原人工条目',saving_year:2026,unit_saving:3,annual_shipments:10});
  let context=await getMeasureSyncContext(1,'quote_line',offer.line.id);
  await expect(saveMeasure(data,{...context,enabled:true,year:2026,quantity:250,confirmed:false})).rejects.toThrow('人工确认');
  await expect(saveMeasure({...data,saving_detail_json:JSON.stringify({...detail,phase:'agreed'})},{...context,enabled:true,year:2026,quantity:250,confirmed:true})).rejects.toThrow('已生效');
  const id=Number(await saveMeasure(data,{...context,enabled:true,year:2026,quantity:250,confirmed:true}));
  let measure=(await getMeasures(1)).find(row=>row.id===id);const sync=JSON.parse(measure.saving_detail_json).annualSync;
  expect((await getProductionCostSavings(2026)).find(row=>row.id===sync.savingId)).toMatchObject({unit_saving:20,annual_shipments:250,annual_benefit:5000,source_measure_id:id,quantity_unit:'件'});
  expect(await db.select('SELECT * FROM work_logs WHERE id=?',[sync.workLogId])).toHaveLength(1);
  await expect(deleteMeasure(id)).rejects.toThrow('撤回');
  await expect(saveProductionCostSaving({id:sync.savingId,project_id:1,project_name:'隔离项目',saving_year:2026,unit_saving:99,annual_shipments:99})).rejects.toThrow('原跟进');
  await expect(saveProductionCostSaving({project_id:1,project_bom_id:123,part_id:1,part_name:'面板',part_model:'M1',project_name:'隔离项目',saving_year:2026,unit_saving:20,annual_shipments:250})).rejects.toThrow('避免重复');
  await expect(saveMeasure({project_id:1,main_category:'显示',measure:'伪造',saving_detail_json:measure.saving_detail_json})).rejects.toThrow('审核入口');
  context=await getMeasureSyncContext(1,'quote_line',offer.line.id,id);
  await saveMeasure({...data,id,saving_detail_json:JSON.stringify({...detail,phase:'purchased',purchasedQuantity:100,purchaseEvidence:'订单100件'})},{...context,enabled:true,year:2026,quantity:300,confirmed:true});
  measure=(await getMeasures(1)).find(row=>row.id===id);const next=JSON.parse(measure.saving_detail_json);
  expect(next.annualSync).toMatchObject({savingId:sync.savingId,workLogId:sync.workLogId,quantity:300});
  expect((await getProductionCostSavings(2026)).find(row=>row.id===sync.savingId)?.annual_benefit).toBe(6000);
  expect(next.purchasedQuantity).toBe(100);expect((await db.select<any[]>('SELECT * FROM work_logs WHERE id=?',[sync.workLogId]))[0].content).toContain('6000.00');
  expect((await db.select<any[]>('SELECT unit_saving FROM production_cost_savings WHERE id=?',[manualId]))[0].unit_saving).toBe(3);
  const duplicateContext=await getMeasureSyncContext(1,'quote_line',offer.line.id);
  await expect(saveMeasure({...data,measure:'重复成果'},{...duplicateContext,enabled:true,year:2026,quantity:100,confirmed:true})).rejects.toThrow('同一报价依据');
  expect(await getMeasures(1)).toHaveLength(1);
  context=await getMeasureSyncContext(1,'quote_line',offer.line.id,id);
  harness.beforeBackup=()=>{harness.beforeBackup=null;harness.db.prepare('UPDATE supplier_quote_batches SET source_file_name=? WHERE id=?').run('已改源文件.xlsx',offer.line.batch_id);};
  await expect(saveMeasure({...data,id},{...context,enabled:true,year:2026,quantity:400,confirmed:true})).rejects.toThrow('变化');
  expect((await getProductionCostSavings(2026)).find(row=>row.id===sync.savingId)?.annual_benefit).toBe(6000);
  context=await getMeasureSyncContext(1,'quote_line',offer.line.id,id);
  await db.execute("CREATE TRIGGER saving_log_abort BEFORE UPDATE ON work_logs BEGIN SELECT RAISE(ABORT,'saving log rollback'); END");
  await expect(saveMeasure({...data,id,remark:'不得部分保存'},{...context,enabled:true,year:2026,quantity:400,confirmed:true})).rejects.toThrow('saving log rollback');
  expect((await getMeasures(1))[0].remark).not.toBe('不得部分保存');expect((await getProductionCostSavings(2026)).find(row=>row.id===sync.savingId)?.annual_benefit).toBe(6000);
  await db.execute('DROP TRIGGER saving_log_abort');
  context=await getMeasureSyncContext(1,'quote_line',offer.line.id,id);
  await expect(saveMeasure({...data,id},{...context,enabled:true,year:2027,quantity:300,confirmed:true})).rejects.toThrow('明确确认');
  await saveMeasure({...data,id},{...context,enabled:true,year:2027,quantity:300,confirmed:true,yearChangeConfirmed:true});
  expect((await getProductionCostSavings(2026)).some(row=>row.id===sync.savingId)).toBe(false);expect((await getProductionCostSavings(2027))[0].id).toBe(sync.savingId);
  context=await getMeasureSyncContext(1,'quote_line',offer.line.id,id);
  await saveMeasure({...data,id},{...context,enabled:false,year:2027,quantity:300,confirmed:false});
  expect(await getProductionCostSavings(2027)).toHaveLength(0);expect(JSON.parse((await getMeasures(1))[0].saving_detail_json).annualSync).toBeUndefined();
  expect((await db.select<any[]>('SELECT content FROM work_logs WHERE id=?',[sync.workLogId]))[0].content).toContain('撤回');
});

const terms: QuoteTerms = { currency: 'CNY', tax_mode: 'exclusive', pricing_mode: 'one_time', freight_mode: 'included', terms_confirmed: true };

it('真实 Excel 分类经基础 BOM、SKU、重导、重启与逐项校验完整保留；空子类不借用库值',async()=>{
  const {readQuoteWorkbook,reviewSkuBom,skuBomFacts,planSkuBom,quoteReviewWorkbookSheets}=await import('../quoteImportReview');
  const {getSkuBomBasis,saveSkuBomSnapshot}=await import('../db/tender');
  const d=await getDb(),wb=XLSX.utils.book_new();
  const headers=['大类','子类','模块','名称','型号','规格','数量','单价'];
  const baseRows=[headers,['硬件类','无源器件','主板','电阻','R1','1K',2,1.255],['','','主板','电阻','R1','1K',2,1.255],['包材类','','包装','附件','F1','',1,0]];
  const baseSheet=XLSX.utils.aoa_to_sheet(baseRows);baseSheet['!merges']=[{s:{r:1,c:0},e:{r:2,c:0}},{s:{r:1,c:1},e:{r:2,c:1}}];
  XLSX.utils.book_append_sheet(wb,baseSheet,'基础');
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([headers,['硬件类','通用电子料','主板','电阻','R1','1K',2,1.255],['硬件类','通用电子料','主板','电阻','R1','1K',2,1.255],['包材类','纸盒','包装','附件','F1','',1,0],['硬件类','磁珠','主板','滤波器件','L1','',3,.955]]),'高配');
  const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],'分类仿真.xlsx'));
  const rows=book.sheets.flatMap(sheet=>reviewSheet(sheet).map(l=>({...l,config:sheet.name,acknowledged:true})));
  expect(rows.filter(l=>l.config==='基础').map(l=>l.sub_category)).toEqual(['无源器件','无源器件','']);
  await d.execute("INSERT INTO parts(name,model,specs,category,main_category,sub_category,cost) VALUES('附件','F1','','包材类','包材类','器件库旧分类',0)");
  const make=async()=>({project_id:1,supplier_name:'仿真 ODM',source_file_name:book.name,source_file_hash:book.hash,...terms,lines:reviewedLines(rows.filter(l=>l.config==='基础')),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets,reviewedRows:rows,mappings:{},quotedDate:'2026-10-19',machineTotal:null,differenceNote:'',applyBOM:true,expectedBOMFingerprint:bomImportFingerprint(await getProjectBOMs(1)),baseConfig:'基础',configurationsComplete:true,expectedSkuFingerprint:skuImportFingerprint(await getSkus(1),await getAllSkuDiffs((await getSkus(1)).map(s=>s.id))),updateExistingSkus:true,quoteKind:'bid' as const}});
  const saved=await importTenderQuoteBatch(await make()),sku=(await getSkus(1))[0];
  const verify=async()=>{
    expect(skuBomFacts(await getProjectBOMs(1))).toBe(skuBomFacts(reviewSkuBom(rows.filter(l=>l.config==='基础'))));
    expect(skuBomFacts((await getSkuBomBasis(1,sku.id)).boms)).toBe(skuBomFacts(reviewSkuBom(rows.filter(l=>l.config==='高配'))));
  };
  await verify();expect((await d.select<any[]>("SELECT sub_category FROM parts WHERE name='滤波器件'"))).toHaveLength(0); // SKU 新增行不伪造库器件。
  expect((await d.select<any[]>("SELECT sub_category FROM parts WHERE name='电阻'"))[0].sub_category).toBe('无源器件');
  expect((await d.select<any[]>("SELECT sub_category FROM parts WHERE name='附件'"))[0].sub_category).toBe('器件库旧分类');
  expect((await d.select<any[]>('SELECT sub_category FROM project_bom_version_lines WHERE version_id=(SELECT MAX(id) FROM project_bom_versions)'))).toEqual(expect.arrayContaining([{sub_category:'无源器件'},{sub_category:''}]));
  const exported=quoteReviewWorkbookSheets(book,rows,'v1');expect(exported[0].rows[0]).toContain('子类');expect(exported[0].rows[1][9]).toBe('无源器件');
  await closeDbConnections();await verify();expect((await importTenderQuoteBatch(await make())).duplicate).toBe(true);
  rows.find(l=>l.config==='基础' && l.raw_name==='附件')!.sub_category='附件包';
  rows.find(l=>l.config==='基础' && l.raw_name==='电阻')!.sub_category='精密电阻';
  const updated=await importTenderQuoteBatch(await make());expect(updated.duplicate).toBe(false);expect(updated.batchId).not.toBe(saved.batchId);await verify();
  let basis=await getSkuBomBasis(1,sku.id);
  const target=basis.boms.map(r=>({...r,sub_category:r.part_name==='附件'?'':r.sub_category}));
  expect(planSkuBom(basis.base,target).diffs.some(diff=>diff.part_name==='附件' && diff.sub_category==='')).toBe(true);
  await d.execute("CREATE TRIGGER lose_subcategory AFTER INSERT ON sku_diffs WHEN NEW.diff_type<>'remove' BEGIN UPDATE sku_diffs SET sub_category='错误分类' WHERE id=NEW.id; END");
  await expect(saveSkuBomSnapshot({projectId:1,skuId:sku.id,code:sku.sku_code,name:sku.sku_name,boms:target,expectedBOM:basis.expectedBOM,expectedSku:basis.expectedSku})).rejects.toThrow(/子类.*错误分类/);
  await d.execute('DROP TRIGGER lose_subcategory');await verify();
  basis=await getSkuBomBasis(1,sku.id);await saveSkuBomSnapshot({projectId:1,skuId:sku.id,code:sku.sku_code,name:sku.sku_name,boms:target,expectedBOM:basis.expectedBOM,expectedSku:basis.expectedSku});
  expect((await getSkuBomBasis(1,sku.id)).boms.find(r=>r.part_name==='附件')!.sub_category).toBe('');
});

it('v12 旧 SKU 子类升级先备份，NULL 继续继承基座，明确子类及清空独立保存',async()=>{
  const {addBOMItem,saveSku,saveSkuDiff}=await import('../db/projects');
  const {getSkuBomBasis}=await import('../db/tender');const d=await getDb();
  const part=(await d.execute("INSERT INTO parts(name,model,category,main_category,sub_category,cost) VALUES('晶振','X1','硬件类','硬件类','晶振',1.255)")).lastInsertId;
  await addBOMItem(1,part,2,'主板');const sku=await saveSku({project_id:1,sku_code:'旧SKU',sku_name:'旧SKU'});
  const diff=await saveSkuDiff({sku_id:sku,diff_type:'replace',module_name:'主板',part_name:'晶振',part_model:'X1',unit_cost:.955,quantity:3});
  await d.execute('ALTER TABLE sku_diffs DROP COLUMN sub_category');await d.execute('PRAGMA user_version=12');await closeDbConnections();
  harness.beforeBackup=()=>{throw Error('备份模拟失败');};await expect(getDb()).rejects.toThrow('自动备份未成功');
  expect(harness.db.prepare('PRAGMA table_info(sku_diffs)').all().some((c:any)=>c.name==='sub_category')).toBe(false);expect(harness.db.prepare('PRAGMA user_version').get().user_version).toBe(12);
  harness.beforeBackup=null;await closeDbConnections();await getDb();expect((await getSkuDiffs(sku))[0].sub_category).toBeNull();
  expect((await getSkuBomBasis(1,sku)).boms[0]).toMatchObject({sub_category:'晶振',part_cost:.955,quantity:3});
  const old=(await getSkuDiffs(sku))[0];await saveSkuDiff({...old,id:diff,sub_category:''});expect((await getSkuBomBasis(1,sku)).boms[0].sub_category).toBe('');
  await saveSkuDiff({...old,id:diff,sub_category:'时钟器件'});await saveSkuDiff({id:diff,...old,sub_category:undefined});expect((await getSkuBomBasis(1,sku)).boms[0].sub_category).toBe('时钟器件');
});

it('v11 报价唯一约束升级保留原列、ID、原稿、关联、索引、触发器和序号；备份失败不改原报价表',async()=>{
  let db=await getDb();const input=await reviewedInput();const imported=await importTenderQuoteBatch(input);
  const sql=(await db.select<any[]>("SELECT sql FROM sqlite_master WHERE name='supplier_quote_batches'"))[0].sql as string;
  const legacy=sql.replace('supplier_quote_batches','quote_v11').replace(/\)\s*$/,', UNIQUE(project_id, source_file_hash))');
  await db.execute(legacy);await db.execute('INSERT INTO quote_v11 SELECT * FROM supplier_quote_batches');await db.execute('DROP TABLE supplier_quote_batches');await db.execute('ALTER TABLE quote_v11 RENAME TO supplier_quote_batches');
  await db.execute("UPDATE sqlite_sequence SET seq=999 WHERE name='supplier_quote_batches'");await db.execute('CREATE INDEX quoted_supplier_fixture ON supplier_quote_batches(supplier_name)');await db.execute("CREATE TRIGGER quote_fixture_guard BEFORE DELETE ON supplier_quote_batches BEGIN SELECT RAISE(ABORT,'original rows protected'); END");await db.execute('PRAGMA user_version=11');
  const before=JSON.stringify(await db.select('SELECT * FROM supplier_quote_batches')),relations=JSON.stringify(await db.select('SELECT * FROM supplier_quote_lines')),source=JSON.stringify(await db.select('SELECT * FROM quote_import_reviews'));
  await closeDbConnections();harness.beforeBackup=()=>{throw new Error('fixture backup failed');};await expect(getDb()).rejects.toThrow('自动备份未成功');
  expect(harness.db.prepare('PRAGMA user_version').get().user_version).toBe(11);expect(harness.db.prepare("SELECT sql FROM sqlite_master WHERE name='supplier_quote_batches'").get().sql).toContain('UNIQUE(project_id, source_file_hash)');
  harness.beforeBackup=null;await closeDbConnections();db=await getDb();expect((await db.select<any[]>('PRAGMA user_version'))[0].user_version).toBe(14);
  expect(JSON.stringify(await db.select('SELECT * FROM supplier_quote_batches'))).toBe(before);expect(JSON.stringify(await db.select('SELECT * FROM supplier_quote_lines'))).toBe(relations);expect(JSON.stringify(await db.select('SELECT * FROM quote_import_reviews'))).toBe(source);
  expect(await db.select("SELECT name FROM sqlite_master WHERE name IN ('quoted_supplier_fixture','quote_fixture_guard')")).toHaveLength(2);await expect(db.execute('DELETE FROM supplier_quote_batches WHERE id=?',[imported.batchId])).rejects.toThrow('original rows protected');
  const next=await db.execute("INSERT INTO supplier_quote_batches(project_id,tender_round_id,supplier_name,source_file_hash) VALUES(1,1,'另一个用途',?)",[input.source_file_hash]);expect(next.lastInsertId).toBeGreaterThan(999);expect(await db.select('SELECT * FROM supplier_quote_batches')).toHaveLength(2);
});

it('先建空 SKU，再一次对账保存摸底/招标；换基础配置保留其他 SKU、目标、零价、重复行及可回滚历史',async()=>{
  const {saveProject,getProject,saveSku,validateSkuPlans}=await import('../db/projects');
  const {readQuoteWorkbook,skuBomFacts}=await import('../quoteImportReview');
  const {getSkuBomBasis}=await import('../db/tender');
  const {effectiveSkuBom,skuModuleSummaries}=await import('../skuCalc');
  const db=await getDb();
  expect(()=>validateSkuPlans([{sku_code:'Pro'},{sku_code:' pro '}])).toThrow('重复');
  expect(()=>validateSkuPlans([{sku_code:'X',target_cost:NaN}])).toThrow('目标成本');
  await db.execute("CREATE TRIGGER plan_abort BEFORE INSERT ON project_skus WHEN NEW.sku_code='Pro' BEGIN SELECT RAISE(ABORT,'plan rollback'); END");
  const data={code:'SKU-PLAN',name:'待招标项目',category:'演示品类',platform_fee_rate:10};
  const plan={skus:[{sku_code:'基础版',spec_desc:'基础规格',target_cost:120},{sku_code:'Pro',spec_desc:'研发指定规格',target_cost:140},{sku_code:'未来版',target_cost:null}]};
  await expect(saveProject(data,undefined,plan)).rejects.toThrow('plan rollback');expect(await db.select("SELECT id FROM projects WHERE code='SKU-PLAN'")).toHaveLength(0);
  await db.execute('DROP TRIGGER plan_abort');const pid=await saveProject(data,undefined,plan);let skus=await getSkus(pid);
  expect(skus.map(s=>[s.sku_code,s.target_cost,s.bom_state])).toEqual([['基础版',120,'planned'],['Pro',140,'planned'],['未来版',null,'planned']]);expect(await getProjectBOMs(pid)).toHaveLength(0);
  expect((await getSkuBomBasis(pid,skus[1].id)).boms).toEqual([]);expect(calcSkuCost([{part_name:'测试基座',part_cost:999,quantity:1}],[],999,skus[1]).cost).toBeNull();expect(skuModuleSummaries([{part_name:'测试基座',module_name:'显示',part_cost:999,quantity:1}],[],skus[1])).toEqual([]);
  const make=async(price:number,multi=true)=>{
    const wb=XLSX.utils.book_new();for(const code of multi?['基础版','Pro']:['基础版'])XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['模块','名称','型号','规格','数量','单价','小计'],['显示','面板','P1','27寸',1,price+(code==='Pro'?10:0),price+(code==='Pro'?10:0)],['待研发','电阻','R1','10k',1,.125,.125],['待研发','电阻','R1','10k',1,.125,.125],['包装','盒','BOX','纸盒',1,5,5],['包装','免费标签','L0','贴纸',1,0,0]]),code);
    const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],`仿真_${price}_${multi}.xlsx`)),lines=book.sheets.flatMap(reviewSheet).map(line=>({...line,acknowledged:true,config:line.source_sheet})),base=await getProjectBOMs(pid),current=await getSkus(pid),diffs=await getAllSkuDiffs(current.map(s=>s.id));
    return {project_id:pid,supplier_name:'真实 ODM',source_file_name:book.name,source_file_hash:book.hash,...terms,freight_mode:'unknown',terms_confirmed:false,lines:reviewedLines(lines.filter(l=>l.config==='基础版')),review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,originalSheets:book.sheets.map(s=>({name:s.name,rows:s.rows})),reviewedRows:lines,mappings:{},quotedDate:'2026-01-10',machineTotal:null,differenceNote:'',applyBOM:true,expectedBOMFingerprint:bomImportFingerprint(base),baseConfig:multi?'基础版':undefined,configurationsComplete:true,expectedSkuFingerprint:skuImportFingerprint(current,diffs),updateExistingSkus:true,quoteKind:'exploratory' as 'exploratory'|'bid'}};
  };
  const rough=await importTenderQuoteBatch(await make(100));skus=await getSkus(pid);
  expect((await getProject(pid)).current_quote).toBeNull();expect(skus[1]).toMatchObject({sku_name:'Pro',spec_desc:'研发指定规格',target_cost:140,bom_state:'ready'});expect(skus[2].bom_state).toBe('planned');expect((await getSkuBomBasis(pid,skus[2].id)).boms).toEqual([]);
  const base=await getProjectBOMs(pid);expect(base).toHaveLength(5);expect(base.filter(row=>row.part_name==='电阻')).toHaveLength(2);expect(base.find(row=>row.part_name==='免费标签')).toMatchObject({part_cost:0,price_state:'confirmed'});
  expect(base.filter(row=>row.module_name==='包装').every(row=>row.cost_layer==='packaging')).toBe(true);
  const bidInput={...await make(100),review:{...(await make(100)).review,quoteKind:'bid' as const,machineTotal:107,differenceNote:'供应商整机价包含服务费',configPrices:{'基础版':107,'Pro':117}}};
  const bid=await importTenderQuoteBatch(bidInput);expect(bid.batchId).not.toBe(rough.batchId);skus=await getSkus(pid);
  const {getSupplierResources,getSupplierProjectCoverage}=await import('../db/suppliers');
  expect((await getSupplierResources()).find(row=>row.supplier_name==='真实 ODM')?.sources).toContain('报价');
  expect((await getSupplierProjectCoverage('真实 ODM')).currentQuotes.map(row=>[row.config,row.price])).toEqual([['基础版',107],['Pro',117]]);
  expect((await getProject(pid)).current_quote).toMatchObject({price:107,bomTotal:105.25,supplier:'真实 ODM',date:'2026-01-10'});expect(skus[0].current_quote.price).toBe(107);expect(skus[1].current_quote.price).toBe(117);expect(skus[2].current_quote).toBeNull();
  const proBefore=skuBomFacts((await getSkuBomBasis(pid,skus[1].id)).boms),frozen=(await db.select<any[]>('SELECT * FROM project_bom_versions WHERE id=?',[(await getProject(pid)).current_quote.versionId]))[0];
  expect((await importTenderQuoteBatch(bidInput)).duplicate).toBe(true);
  const next=await make(90,false);next.review.quoteKind='bid';await importTenderQuoteBatch(next);skus=await getSkus(pid);
  expect((await getProject(pid)).current_quote).toMatchObject({price:95.25,bomTotal:95.25,priceBasis:'detail_sum'});expect(skuBomFacts((await getSkuBomBasis(pid,skus[1].id)).boms)).toBe(proBefore);expect(skus[1]).toMatchObject({target_cost:140,spec_desc:'研发指定规格',source_batch_id:bid.batchId});expect(skus[1].current_quote.price).toBe(117);expect(skus[2].bom_state).toBe('planned');expect(effectiveSkuBom(await getProjectBOMs(pid),[],skus[2])).toEqual([]);
  expect((await db.select<any[]>('SELECT sku_snapshot_json FROM project_bom_versions WHERE id=?',[frozen.id]))[0].sku_snapshot_json).toBe(frozen.sku_snapshot_json);
  const formal=JSON.stringify((await getProject(pid)).current_quote);await importTenderQuoteBatch(await make(80,false));expect(JSON.stringify((await getProject(pid)).current_quote)).toBe(formal);
  const before=JSON.stringify([await getProjectBOMs(pid),await getSkus(pid),await db.select('SELECT * FROM supplier_quote_batches'),await db.select('SELECT * FROM project_bom_versions')]);
  await db.execute("CREATE TRIGGER bid_abort BEFORE INSERT ON data_change_history WHEN NEW.field_key='bid_quote' BEGIN SELECT RAISE(ABORT,'bid rollback'); END");
  const failing=await make(70,false);failing.review.quoteKind='bid';await expect(importTenderQuoteBatch(failing)).rejects.toThrow('bid rollback');await db.execute('DROP TRIGGER bid_abort');expect(JSON.stringify([await getProjectBOMs(pid),await getSkus(pid),await db.select('SELECT * FROM supplier_quote_batches'),await db.select('SELECT * FROM project_bom_versions')])).toBe(before);
  await expect(importTenderQuoteBatch({...failing,currency:'USD'})).rejects.toThrow('人民币未税');
  await expect(saveSku({...skus[1],bom_state:'planned'})).rejects.toThrow('已有 BOM');
  await saveSku({...skus[2],target_cost:0});expect((await getSkus(pid))[2]).toMatchObject({target_cost:0,bom_state:'planned'});expect((await getSkuBomBasis(pid,skus[2].id)).boms).toEqual([]);
  const legacyId=Number((await db.execute("INSERT INTO project_skus(project_id,sku_code,sku_name,source_batch_id) VALUES(?,'旧配置','旧配置',?)",[pid,bid.batchId])).lastInsertId);
  await saveSku({...((await getSkus(pid)).find(sku=>sku.id===legacyId)),supplier_name:undefined,target_cost:150});expect((await getSkus(pid)).find(sku=>sku.id===legacyId)).toMatchObject({supplier_name:'真实 ODM',source_file_name:bidInput.source_file_name,quote_date:'2026-01-10'});
  await db.execute("UPDATE settings SET value='{bad json' WHERE key=?",[`sku_current_source:${legacyId}`]);expect((await getSkus(pid)).find(sku=>sku.id===legacyId).supplier_name).toBe('真实 ODM');
  expect((await getSupplierProjectCoverage('真实 ODM')).currentQuotes.map(row=>[row.config,row.price])).toEqual([['基础版',95.25],['Pro',117]]);
  const {updateModuleCategoryByName,getLibraryModules}=await import('../db/projects');
  expect(await db.select('SELECT id FROM modules WHERE project_id=?',[pid])).toHaveLength(0);
  const financialFacts=JSON.stringify([await getProjectBOMs(pid),await getAllSkuDiffs(skus.map(sku=>sku.id))]);
  await updateModuleCategoryByName('包装','鼠标模组');await updateModuleCategoryByName('包装','鼠标模组');
  const classified=(await getLibraryModules(true)).filter(row=>row.project_id===pid&&row.name==='包装');expect(classified.length).toBeGreaterThanOrEqual(2);expect(classified.every(row=>row.module_category==='鼠标模组')).toBe(true);
  expect(await db.select("SELECT id FROM modules WHERE project_id=? AND name='包装'",[pid])).toHaveLength(1);expect(JSON.stringify([await getProjectBOMs(pid),await getAllSkuDiffs(skus.map(sku=>sku.id))])).toBe(financialFacts);
  await db.execute("CREATE TRIGGER module_class_abort BEFORE INSERT ON modules WHEN NEW.name='显示' BEGIN SELECT RAISE(ABORT,'module class rollback'); END");
  await expect(updateModuleCategoryByName('显示','鼠标模组')).rejects.toThrow('module class rollback');expect(await db.select("SELECT id FROM modules WHERE project_id=? AND name='显示'",[pid])).toHaveLength(0);
  await db.execute('DROP TRIGGER module_class_abort');await expect(updateModuleCategoryByName('不存在的模块','分类')).rejects.toThrow('未保存');
});

it('重新初始化保留有效的人工成本层及历史行，导入推断沿用现有分层规则',async()=>{
  const {ensureArchitectureData,inferredLayer}=await import('../db/architecture'),db=await getDb();
  const row=await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,quantity,part_cost,price_state,cost_layer,is_deleted) VALUES(1,0,'包装','有意保留物料分类',1,7,'confirmed','material',1)");
  const original=await db.select('SELECT * FROM project_boms WHERE id=?',[row.lastInsertId]);await ensureArchitectureData();expect(await db.select('SELECT * FROM project_boms WHERE id=?',[row.lastInsertId])).toEqual(original);
  await closeDbConnections();await ensureArchitectureData();expect(await (await getDb()).select('SELECT * FROM project_boms WHERE id=?',[row.lastInsertId])).toEqual(original);
  expect(inferredLayer({main_category:'其他',module_name:'包装'})).toBe('packaging');expect(inferredLayer({cost_layer:'material',module_name:'包装'})).toBe('material');
});

it('轻量报价历史保留审核数值，按供应商及配置取最新待办；原稿不加载、过期批次不串项目',async()=>{
  const db=await getDb();
  const reviewed=async(config:string,date:string,price:number)=>{
    const input=await reviewedInput(),bytes=new TextEncoder().encode(`${config}:${date}:${price}`);
    input.source_file_hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');input.review.workbookBase64=btoa(String.fromCharCode(...bytes));
    const sheet={name:config,rows:[['名称','型号','数量','单价'],['面板','M1',1,price]],formulaGaps:[],mapping:{row:0,map:{name:0,model:1,quantity:2,unitPrice:3}}},lines=reviewSheet(sheet).map(l=>({...l,config}));
    input.lines=reviewedLines(lines);input.review.reviewedRows=lines;input.review.quotedDate=date;input.review.applyBOM=false;input.review.machineTotal=price;
    return importTenderQuoteBatch(input);
  };
  const a=await reviewed('标准','2026-09-01',100),b=await reviewed('高配','2026-09-02',120),c=await reviewed('标准','2026-10-01',90);
  await db.execute('UPDATE supplier_quote_batches SET terms_confirmed=0 WHERE id IN (?,?)',[a.batchId,b.batchId]);
  expect((await getPendingTenderQuoteTasks()).map(t=>[t.batchId,t.config])).toEqual([[b.batchId,'高配']]);
  await db.execute('UPDATE supplier_quote_batches SET terms_confirmed=0 WHERE id=?',[c.batchId]);
  expect((await getPendingTenderQuoteTasks()).map(t=>[t.batchId,t.config])).toEqual([[c.batchId,'标准'],[b.batchId,'高配']]);
  const history=await getQuoteComparisonHistory(1);expect(history.map(q=>q.id)).toEqual([c.batchId,b.batchId,a.batchId]);expect(history[0]).toMatchObject({configs:['标准'],quotedDate:'2026-10-01'});expect(JSON.stringify(history)).not.toContain('source_file_base64');
  const original=await getQuoteComparisonLines(1,a.batchId);expect(original[0].unit_price).toBe(100);
  const line=(await db.select<any[]>('SELECT id FROM supplier_quote_lines WHERE batch_id=?',[a.batchId]))[0];await updateTenderLinePrice(line.id,1,95);
  expect((await getTenderMatrix(1,a.batchId))[0].offers['审核供应商']).toMatchObject({batchId:a.batchId,unitPrice:95});await expect(getTenderMatrix(2,a.batchId)).rejects.toThrow('本项目');await expect(getTenderMatrix(1,0)).rejects.toThrow('无效');
  expect((await getQuoteComparisonLines(1,a.batchId))[0].unit_price).toBe(100);
  await expect(getQuoteComparisonLines(2,a.batchId)).rejects.toThrow('不存在');
  await db.execute("UPDATE quote_import_reviews SET review_json='{bad' WHERE batch_id=?",[b.batchId]);expect(await getQuoteComparisonHistory(1)).toHaveLength(2);await expect(getQuoteComparisonLines(1,b.batchId)).rejects.toThrow('不存在');expect(await getPendingTenderQuoteTasks()).toHaveLength(2);
  await db.execute("UPDATE supplier_quote_batches SET terms_confirmed=1,valid_until='2000-01-01' WHERE id=?",[c.batchId]);expect((await getPendingTenderQuoteTasks()).find(t=>t.batchId===c.batchId)?.needsTerms).toBe(1);
});

it('普通跟进和条件提交成功后刷新待办，失败不发成功事件',async()=>{
  const target=new EventTarget(),measureEvents:unknown[]=[],quoteEvents:unknown[]=[];vi.stubGlobal('window',target);
  target.addEventListener('costhub-project-measures-updated',e=>measureEvents.push((e as CustomEvent).detail));target.addEventListener('costhub-quote-review-updated',e=>quoteEvents.push((e as CustomEvent).detail));
  const id=await saveMeasure({project_id:1,measure:'跟供应商核对数量',status:'跟进中',due_date:'2026-10-08'});expect(measureEvents).toEqual([{projectId:1}]);
  await deleteMeasure(id);expect(measureEvents).toHaveLength(2);
  const a=await quote('A',100,{terms_confirmed:false});const before=quoteEvents.length;
  await updateTenderQuoteTerms(a.batchId,terms);expect(quoteEvents).toHaveLength(before+1);
  const db=await getDb();await db.execute("CREATE TRIGGER reject_terms BEFORE UPDATE ON supplier_quote_batches BEGIN SELECT RAISE(ABORT,'failed terms'); END");
  await expect(updateTenderQuoteTerms(a.batchId,{...terms,order_quantity:1000})).rejects.toThrow('failed terms');expect(quoteEvents).toHaveLength(before+1);
});

let file = 0;
it('器件行内保存失败不留下半份价格历史、引用或审计，兼容导入事务',async()=>{
  const {savePart,getPart}=await import('../db/parts');const db=await getDb(),id=await savePart({name:'器件错误仿真',model:'X-PART',cost:2.125,price_date:'2026-01-01'},false);
  await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,part_model,quantity,part_cost,price_state) VALUES(1,?,'主板','器件错误仿真','X-PART',1,2.125,'confirmed')",[id]);
  const state=async()=>JSON.stringify(await Promise.all([db.select('SELECT * FROM parts WHERE id=?',[id]),db.select('SELECT * FROM project_boms WHERE project_id=1'),db.select('SELECT * FROM part_price_history WHERE part_id=?',[id]),db.select('SELECT * FROM data_change_history WHERE entity_id=?',[id]),db.select('SELECT * FROM project_cost_snapshots WHERE project_id=1')])),before=await state(),part=await getPart(id);
  await db.execute("CREATE TRIGGER part_audit_fail BEFORE INSERT ON data_change_history WHEN NEW.entity_type='part' BEGIN SELECT RAISE(ABORT,'part audit rejected'); END");
  await expect(savePart({...part,name:'已修改名称',cost:3},true,true,'parts_inline')).rejects.toThrow('part audit rejected');expect(await state()).toBe(before);await db.execute('DROP TRIGGER part_audit_fail');
  await db.execute('BEGIN');await savePart({...part,cost:3},true,true,'parts_inline');await db.execute('ROLLBACK');expect(await state()).toBe(before);
  await savePart({...part,cost:3},true,true,'parts_inline');expect((await getPart(id)).cost).toBe(3);expect((await db.select<any[]>('SELECT part_cost FROM project_boms WHERE part_id=?',[id]))[0].part_cost).toBe(3);expect(await db.select('SELECT * FROM part_price_history WHERE part_id=?',[id])).toHaveLength(1);
});
it('BOM 字段、审计和快照一起回滚，保留精确原值并允许同稿重试',async()=>{
  const {updateBOMItem}=await import('../db/projects');const db=await getDb();
  const id=Number((await db.execute("INSERT INTO project_boms(project_id,part_id,module_name,part_name,part_model,quantity,part_cost,price_state) VALUES(1,0,'主板','晶振','X1',0.3333333333333333,0.12345678901234568,'confirmed')")).lastInsertId);
  const facts=async()=>JSON.stringify(await Promise.all([db.select('SELECT * FROM project_boms WHERE id=?',[id]),db.select('SELECT * FROM data_change_history WHERE project_id=1'),db.select('SELECT * FROM project_cost_snapshots WHERE project_id=1')]));const before=await facts();
  await db.execute("CREATE TRIGGER bom_audit_fail BEFORE INSERT ON data_change_history WHEN NEW.entity_type='bom' BEGIN SELECT RAISE(ABORT,'bom audit rejected'); END");
  await expect(updateBOMItem(id,2,'主板','原值保留',true,{partName:'晶振',partModel:'X1',cost:.3})).rejects.toThrow('bom audit rejected');expect(await facts()).toBe(before);await db.execute('DROP TRIGGER bom_audit_fail');
  await db.execute("CREATE TRIGGER bom_snapshot_fail BEFORE INSERT ON project_cost_snapshots BEGIN SELECT RAISE(ABORT,'snapshot rejected'); END");
  await expect(updateBOMItem(id,2,'主板','原值保留')).rejects.toThrow('snapshot rejected');expect(await facts()).toBe(before);await db.execute('DROP TRIGGER bom_snapshot_fail');
  await expect(updateBOMItem(id,0,'主板','')).rejects.toThrow('用量');await expect(updateBOMItem(id,1,'主板','',true,{cost:NaN})).rejects.toThrow('单价');expect(await facts()).toBe(before);
  await updateBOMItem(id,.3333333333333333,'主板','已核对',true,{partName:'晶振',partModel:'X1',cost:.12345678901234568});
  expect((await db.select<any[]>('SELECT quantity,part_cost,remark FROM project_boms WHERE id=?',[id]))[0]).toMatchObject({quantity:.3333333333333333,part_cost:.12345678901234568,remark:'已核对'});expect(await db.select('SELECT * FROM project_cost_snapshots WHERE project_id=1')).toHaveLength(1);
});
beforeEach(async () => {
  harness.beforeBackup=null;
  harness.db = new DatabaseSync(':memory:');
  setDataLocked(false);
  const db = await getDb();
  await db.execute("INSERT INTO projects (code,name) VALUES ('ISO','隔离项目')");
});
afterEach(async () => { await closeDbConnections(); harness.db?.close(); harness.db = null; setDataLocked(true);vi.unstubAllGlobals(); });

const quoteFile = (name:string,rows:(string|number|null)[][]) => {
  const book=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(rows),'报价明细');
  return new File([XLSX.write(book,{type:'array',bookType:'xlsx'})],name);
};

it('比价复用同一份附件的解析结果，原文件内容变化后重新核验 SHA 和价格', async () => {
  const { readPriceTaskFiles } = await import('../quoteFileTask');
  const { readQuoteWorkbook } = await import('../quoteImportReview');
  const book = (price: number) => readQuoteWorkbook(quoteFile('报价.xlsx', [['器件名称', '型号', '单价', '币种'], ['接口板', 'USB-A', price, 'CNY']]));
  const before = await book(13.8);
  const input = { name: before.name, sourceBase64: before.base64 };
  const first = await readPriceTaskFiles([input]);
  expect((await readPriceTaskFiles([input])).books[0]).toBe(first.books[0]);
  const after = await book(14.2);
  input.sourceBase64 = after.base64;
  expect((await readPriceTaskFiles([input])).books[0]).toMatchObject({ hash: after.hash, sheets: after.sheets });
  expect(after.hash).not.toBe(before.hash);
});

it('多厂原表只按明确日期取最新报价，漏项、用量及计价单位必须在比价和导出中一致',async()=>{
  const {readQuoteWorkbook}=await import('../quoteImportReview');
  const {planPriceTask,priceTaskSheets,quoteBatchInputs}=await import('../quoteFileTask');
  const {quoteReadout,viewPlan,defaultView,quoteQuestions,negotiationLeads}=await import('../quoteView');
  const book=(name:string,date:string,price:number|null,quantity=1,unit='件',extra=false)=>readQuoteWorkbook(quoteFile(name+date+'.xlsx',[
    ['供应商',name],['SKU','PRO'],['币种','CNY'],['报价日期',date],
    ['器件名称','型号','规格','用量','单位','未税单价','小计'],
    ['显示面板','LCD-Q27','27in QHD IPS',1,'件',price,price],['电源板','PSU-65W','65W',quantity,unit,39,39*quantity],
    ...(extra?[['包装彩盒','CB-01','双瓦楞',1,'件',21,21]]:[]),
  ]));
  const daily='2026-12-10';
  const compare=async(...files:Awaited<ReturnType<typeof book>>[])=>{
    const plan=await planPriceTask(files,{},'compare');
    if(plan.mode!=='compare')throw Error('没有执行比价');
    return plan;
  };
  const a=await book('甲厂',daily,270),b=await book('乙厂',daily,283),old=await book('甲厂','2026-12-01',300);
  const plan=await compare(a,old,b);
  expect(plan.priorLines.map(r=>r.unitPrice)).toEqual([300,39]);
  expect(plan.comparable).toHaveLength(2);
  expect(plan.comparable[1].amounts.get('甲厂')).toEqual({qty:1,total:39});
  expect(quoteReadout(plan)[0].title).toContain('甲厂 CNY 309.00');
  expect(quoteBatchInputs(1,[a,old,b],plan).every(row=>row.input)).toBe(true);
  expect(negotiationLeads(plan)[0].delta).toBe(13);
  const {quoteEvidence}=await import('../quoteEvidence');
  const {collectHistoricalPrices}=await import('../db/historicalPrices');
  const earlier=await book('丙厂','2026-11-10',245);
  const archive=(r:typeof a)=>({name:r.name,dir:'private',path:'private/'+r.name,type:'xlsx'});
  await collectHistoricalPrices(plan.priced,new Map([[a.hash,archive(a)],[b.hash,archive(b)]]));
  expect(await quoteEvidence(plan,1)).toEqual([]);
  const history=await compare(earlier,b);
  await collectHistoricalPrices(history.priced,new Map([[earlier.hash,archive(earlier)]]));
  expect(await quoteEvidence(plan,1)).toEqual([expect.stringContaining('历史 245–245 CNY')]);
  expect(priceTaskSheets(plan).at(-1)?.rows).toHaveLength(3);
  const missing=await compare(await book('甲厂',daily,270,1,'件',true),b);
  expect(quoteReadout(missing)[0]).toMatchObject({covered:4,total:5});
  expect(quoteReadout(missing)[0].title).not.toContain('最低');
  expect(quoteQuestions(missing)[0].reason).toContain('漏项');
  expect(missing.checks.groups).toBe(1);
  const blank=await book('乙厂',daily,null);
  const two=viewPlan(await compare(a,blank),{...defaultView,config:'PRO',diff:true});
  expect.soft(quoteQuestions(two).map(q=>q.reason)).toEqual(['单价待补']);
  expect.soft(two.checks).toEqual({sheets:0,rows:1,groups:0});
  expect.soft(two.lines.map(r=>r.unitPrice)).toEqual([270,null]);
  expect.soft(priceTaskSheets(two)[2].rows.slice(1).map(row=>[row[6],row[9]])).toEqual([[blank.name,'F6']]);
  const three=viewPlan(await compare(a,blank,await book('丙厂',daily,270)),{...defaultView,diff:true});
  expect.soft(three.lines.map(r=>r.unitPrice)).toEqual([270,null,270]);
  expect.soft(three.comparable.map(g=>g.model)).toEqual(['LCD-Q27']);
  const solo=viewPlan(await compare(old,a),{...defaultView,config:'PRO'});
  expect.soft(quoteQuestions(solo)).toHaveLength(0);
  expect.soft(quoteReadout(solo)[0]?.title).toContain('缺少对照供应商');
  expect.soft(solo.lines.map(r=>r.unitPrice)).toEqual([270,39]);
  const qty=await compare(a,await book('乙厂',daily,270,2));
  const changes=viewPlan(qty,{...defaultView,diff:true});
  expect(changes.comparable.map(g=>g.model)).toEqual(['PSU-65W']);
  expect(quoteQuestions(changes)[0].reason).toContain('用量不同');
  expect(priceTaskSheets(changes)[0].rows[1]).toContain(78);
  const unknown=await compare(a,await book('乙厂',daily,270,1,''));
  expect(unknown.unresolved[0].reason).toContain('计价单位');
  const ambiguous=await compare(a,await book('甲厂',daily,285),b);
  expect(ambiguous.checks.sheets).toBe(2);
  expect(ambiguous.priorLines).toHaveLength(0);
  expect(quoteReadout(ambiguous)[0].title).not.toContain('最低');
  const {newSession,saveQuoteDraft,loadQuoteDraft,deleteSession,quoteDraftExists}=await import('../aiPanelChat');
  const id=await newSession('本地比价');
  await saveQuoteDraft(id,{hashes:[a.hash,b.hash],views:[defaultView]},[a,b].map(r=>({name:r.name,sourceBase64:r.base64})));
  await saveQuoteDraft(id,{hashes:[a.hash,b.hash],views:[defaultView,{...defaultView,config:'PRO'}]});
  expect((await loadQuoteDraft(id)).files[1].sourceBase64).toBe(b.base64);
  expect((await loadQuoteDraft(id)).state.views[1].config).toBe('PRO');
  await deleteSession(id);
  expect(await quoteDraftExists(id)).toBe(false);
});

it('独立比价与历史成本保留原格、真实零价、重复原行和原币种，缺价估算校验计价单位',async()=>{
  const {readQuoteWorkbook}=await import('../quoteImportReview');
  const {extractPriceLines,comparePriceLines,estimatePriceLines}=await import('../priceHistory');
  const {collectHistoricalPrices,listHistoricalPrices,estimatePriceEvidence,undoHistoricalPrices}=await import('../db/historicalPrices');
  const {queryBusinessData}=await import('../ai/businessData');
  const head=['器件名称','型号','规格','用量','单价','币种','单位'];
  const a=await readQuoteWorkbook(quoteFile('独立A.xlsx',[head,['贴片电容','C10','10uF',3,.0042,'CNY','件'],['贴片电容','C10','10uF',3,.0042,'CNY','件'],
    ['贴片电容','C10','10uF',1,.12,'USD','件'],['赠品','Z0','标配',1,0,'CNY','件'],['未知币种','N0','V1',1,3,'','件'],['合计','','',null,999,'CNY','件']]));
  const b=await readQuoteWorkbook(quoteFile('独立B.xlsx',[head,['贴片电容','C10','10000nF',2,.0065,'CNY','件'],['插块','X20','20针',1,2,'CNY','套']]));
  const lines=[...extractPriceLines(a),...extractPriceLines(b)],compare=comparePriceLines(lines);
  expect(compare.comparable.map(row=>[row.model,row.currency,row.low,row.high,row.lines.length])).toEqual([['C10','CNY',.0042,.0065,3]]);
  expect(compare.issues.map(row=>row.issue)).toEqual(['币种待核对']);
  expect(compare.priced).toHaveLength(6);
  const archives=new Map([a,b].map(book=>[book.hash,{type:'xlsx',name:book.name,dir:'private',path:'private/'+book.name}]));
  const saved=await collectHistoricalPrices(compare.priced,archives);
  expect(saved).toMatchObject({added:6,duplicates:0});
  expect(await collectHistoricalPrices(compare.priced,archives)).toMatchObject({added:0,duplicates:6});
  expect((await listHistoricalPrices('10uF')).total).toBe(4);
  const {getTool,validateArgs}=await import('../aiTools');
  const lookup={action:'read',entity:'historical_price',search:'Z0'};
  expect(validateArgs(getTool('query_business_data')!,lookup)).toBeNull();
  expect(await queryBusinessData(lookup)).toMatchObject({totalRows:1,rows:[{unit_price:0,source_cell:'E5',currency:'CNY'}]});
  expect(Object.keys((await listHistoricalPrices('Z0')).rows[0])).not.toContain('quantity');
  const missing=await readQuoteWorkbook(quoteFile('缺价.xlsx',[head,['贴片电容','C10','10uF',1,null,'CNY','件'],['用套询价','X20','20针',1,null,'CNY','件'],
    ['贴片电容','C10','47uF',1,null,'CNY','件']]));
  const target=extractPriceLines(missing),estimated=estimatePriceLines(target,await estimatePriceEvidence(target,[]));
  expect(estimated.map(row=>row.ranges.length)).toEqual([1,0,0]);
  expect(estimated[0].ranges[0]).toMatchObject({currency:'CNY',low:.0042,high:.0065});
  expect(estimated[1].references).toHaveLength(1);
  expect(await getProjectBOMs(1)).toEqual([]);
  expect(await undoHistoricalPrices(saved.collectionId)).toBe(6);
  expect((await listHistoricalPrices('')).total).toBe(0);
});

it('本地 AI 经一次确认写入同名项目中准确目标，原稿／重复行／零价读回，失败整批回滚',async()=>{
  const {previewBusinessWrite,executeBusinessWrite}=await import('../ai/businessData');
  const {analyzeQuoteSheets,readQuoteWorkbook,quoteHeaderFacts}=await import('../quoteImportReview');
  const {getQuoteImportReview,verifiedBoardModules}=await import('../db/tender');
  const {emptyQuoteTerms}=await import('../tenderQuote');
  const db=await getDb();
  await db.execute("INSERT INTO projects(code,name) VALUES('EXACT-A','隔离同名项目'),('EXACT-B','隔离同名项目')");
  const head=['器件名称','型号','规格','单台用量','未税单价 CNY','模块','板卡料号','板卡版本','位号'];
  const book=await readQuoteWorkbook(quoteFile('指定配置.xlsx',[['供应商','准确厂商'],['报价日期','2026-11-30'],head,
    ['贴片电阻','R-01','10kΩ',2,.0042,'主控','CTRL-01','R2','R10'],
    ['贴片电阻','R-01','10kΩ',2,.0042,'主控','CTRL-01','R2','R11'],['赠品','Z0','标配',1,0,'包材','','','']]));
  const choices=analyzeQuoteSheets(book.sheets).choices,baseConfig=choices[0].config;
  const lines=book.sheets.flatMap(sheet=>reviewSheet(sheet).map(row=>({...row,config:baseConfig})));
  const facts=quoteHeaderFacts(book.sheets,choices);
  const draft=await saveQuoteReviewDraft(3,{book,lines,supplier:facts.supplier,terms:{...emptyQuoteTerms,currency:'CNY',tax_mode:'exclusive'},quoteDate:facts.date,
    machine:null,differenceNote:'',applyBOM:true,multiConfig:false,baseConfig,quoteKind:'exploratory',configPrices:{},sheetChoices:choices,
    expectedBOM:bomImportFingerprint([]),expectedSkus:skuImportFingerprint([],{}),expectedTarget:'new'},'');
  const args={operations:[{entity:'quote_import',action:'create',values:{project_id:3,file_hash:book.hash,revision:draft.revision}}]};
  const approve=async(actionId:string)=>({confirmed:true,actionId,previewToken:(await previewBusinessWrite('write_business_data',args)).token});
  await expect(previewBusinessWrite('write_business_data',{operations:[{...args.operations[0],values:{...args.operations[0].values,project_id:2}}]})).rejects.toThrow('草稿');
  const approved=await approve('quote-audit-failure');
  await db.execute("CREATE TRIGGER reject_quote_audit BEFORE INSERT ON data_change_history WHEN NEW.field_key='quote_import' BEGIN SELECT RAISE(ABORT,'quote audit rejected'); END");
  expect((await executeBusinessWrite('write_business_data',args,approved)).data).toMatchObject({writeStatus:'blocked'});
  expect(await getProjectBOMs(3)).toEqual([]);
  expect((await getQuoteReviewDraft(3,book.hash)).revision).toBe(draft.revision);
  await db.execute('DROP TRIGGER reject_quote_audit');
  const result=await executeBusinessWrite('write_business_data',args,await approve('quote-write-once'));
  expect(result.data).toMatchObject({writeStatus:'succeeded',result:{importedLines:3},location:{id:3}});
  const saved=await getQuoteReviewDraft(3,book.hash);
  expect(saved.batchId).toBeGreaterThan(0);
  expect((await getQuoteImportReview(saved.batchId,3)).source_file_base64).toBe(book.base64);
  expect((await getProjectBOMs(3)).map(row=>row.part_cost).sort()).toEqual([0,.0042,.0042]);
  expect(await getProjectBOMs(2)).toEqual([]);
  expect((await executeBusinessWrite('write_business_data',args,approved)).ok).toBe(false);
  const next=await readQuoteWorkbook(quoteFile('下一轮.xlsx',[head,
    ['贴片电阻','R-01','10kΩ',2,.005,'','CTRL-01','R2','R10'],
    ['贴片电阻','R-01','10kΩ',2,.005,'','OTHER-01','R2','R10']]));
  const matches=await verifiedBoardModules(3,next.hash,reviewSheet(next.sheets[0]));
  expect(matches).toMatchObject([{sheet:'报价明细',row:2,module:'主控'}]);
  expect(await verifiedBoardModules(2,next.hash,reviewSheet(next.sheets[0]))).toEqual([]);
  const {extractPriceLines,estimatePriceLines}=await import('../priceHistory');
  const {estimatePriceEvidence,listHistoricalPrices}=await import('../db/historicalPrices');
  const target=extractPriceLines(next);
  expect((await listHistoricalPrices('')).total).toBe(0);
  const estimated=estimatePriceLines(target,await estimatePriceEvidence(target,[]));
  expect(estimated[0].ranges).toMatchObject([{currency:'CNY',low:.0042,high:.0042,sources:[
    {source_name:'指定配置.xlsx · 已审报价',source_cell:'E5'},{source_name:'指定配置.xlsx · 已审报价',source_cell:'E4'},
  ]}]);
},15000);

it('只导出报价财务疑点，可按原件与版本回填零价，过时或异项目表整份拒绝',async()=>{
  const {readQuoteWorkbook,applyQuoteIssueSheet,quoteIssueSheet,importReviewIssues,reviewIssueRows}=await import('../quoteImportReview');
  const book=await readQuoteWorkbook(quoteFile('缺价待审.xlsx',[
    ['名称','型号','数量','单价'],['电阻','X1',1,.005],['电阻','X1',1,.005],['待确认物料','Z1',1,null],
  ]));
  const lines=reviewSheet(book.sheets[0]),issues=importReviewIssues(lines,book.sheets),scope={hash:book.hash,projectId:1,revision:'r1'};
  const queue=reviewIssueRows(lines,issues,true).pending;
  expect(queue.map(row=>row.source_row)).toEqual([4]);
  const rows=quoteIssueSheet(scope,queue,issues);
  rows[1][8]=0;
  const allowed=new Set(queue.map(row=>row.review_id));
  const updated=applyQuoteIssueSheet(scope,rows,lines,allowed);
  expect(updated.changed).toBe(1);
  expect(updated.lines.at(-1)).toMatchObject({unit_price:0,line_total:0,price_state:'confirmed'});
  expect(updated.lines.slice(0,2)).toEqual(lines.slice(0,2));
  expect(()=>applyQuoteIssueSheet({...scope,projectId:2},rows,lines,allowed)).toThrow('不一致');
  expect(()=>applyQuoteIssueSheet({...scope,revision:'r2'},rows,lines,allowed)).toThrow('不一致');
  expect(()=>applyQuoteIssueSheet(scope,rows,updated.lines,allowed)).toThrow('不一致');
});

it('平台分摊费多品类整批原子保存，继承统一口径、精确读回、并发拦截和历史保留',async()=>{
  const {getPlatformFeeContext,saveCategoryPlatformFees,getProject,saveProject,copyProject,deleteProductCategory}=await import('../db/projects');
  const {platformFeeBasis}=await import('../platformFee');
  const {freezeProjectBOMVersion}=await import('../db/architecture');
  const d=await getDb();
  await d.execute("INSERT INTO product_categories(name) VALUES('显示器'),('鼠标'),('未分类')");
  await d.execute("UPDATE projects SET category='显示器',platform_fee_rate=10 WHERE id=1");
  await d.execute("INSERT INTO projects(code,name,category,platform_fee_rate) VALUES('MOUSE','鼠标一','鼠标',2),('OTHER','其他','未分类',4)");
  await d.execute("INSERT INTO project_boms(project_id,part_id,module_name,quantity,part_name,part_cost,price_state) VALUES(1,0,'显示',1,'屏',.12345678901234568,'confirmed')");
  const version=await freezeProjectBOMVersion(1,{versionName:'原口径'});
  const before=await d.select<any[]>('SELECT * FROM project_bom_versions WHERE id=?',[version]);
  const boms=await d.select<any[]>('SELECT * FROM project_boms');
  let ctx=await getPlatformFeeContext();const ids=ctx.categories.filter(c=>c.name!=='未分类').map(c=>Number(c.id));
  const apply=async(rate:number)=>{const c=await getPlatformFeeContext();return saveCategoryPlatformFees(ids,rate,platformFeeBasis(c.categories,c.projects,ids));};
  await d.execute("CREATE TRIGGER fee_abort BEFORE INSERT ON data_change_history WHEN NEW.project_id=2 BEGIN SELECT RAISE(ABORT,'fee audit failed'); END");
  await expect(apply(1.75)).rejects.toThrow('fee audit failed');
  expect((await getProject(1)).platform_fee_rate).toBe(10);expect((await getProject(2)).platform_fee_rate).toBe(2);
  expect((await getPlatformFeeContext()).categories.every(c=>c.platform_fee_rate==null)).toBe(true);
  expect(await d.select('SELECT * FROM data_change_history')).toHaveLength(0);expect(await d.select('SELECT * FROM project_cost_snapshots')).toHaveLength(0);
  await d.execute('DROP TRIGGER fee_abort');
  await d.execute("CREATE TRIGGER fee_wrong AFTER UPDATE OF platform_fee_rate ON projects WHEN NEW.id=1 BEGIN UPDATE projects SET platform_fee_rate=9 WHERE id=NEW.id; END");
  await expect(apply(1.75)).rejects.toThrow('读回不一致');expect((await getProject(1)).platform_fee_rate).toBe(10);
  expect(await d.select('SELECT * FROM data_change_history')).toHaveLength(0);await d.execute('DROP TRIGGER fee_wrong');
  harness.beforeBackup=()=>harness.db.prepare('UPDATE projects SET platform_fee_rate=11 WHERE id=1').run();
  await expect(apply(1.75)).rejects.toThrow('已变化');expect((await getProject(1)).platform_fee_rate).toBe(11);harness.beforeBackup=null;
  expect(await apply(1.75)).toEqual({categories:2,projects:2});
  expect((await getProject(1)).platform_fee_rate).toBe(1.75);expect((await getProject(2)).platform_fee_rate).toBe(1.75);expect((await getProject(3)).platform_fee_rate).toBe(4);
  const snap=(await d.select<any[]>('SELECT * FROM project_cost_snapshots WHERE project_id=1'))[0];expect(snap.platform_fee_rate).toBe(1.75);expect(snap.total_cost).toBeCloseTo(.12345678901234568*1.0175,4);
  expect((await d.select<any[]>('SELECT * FROM project_cost_snapshots WHERE project_id=2'))[0]).toMatchObject({bom_cost:null,total_cost:null,cost_status:'unknown'});
  const audit=await d.select('SELECT * FROM data_change_history');expect(await apply(1.75)).toEqual({categories:0,projects:0});expect(await d.select('SELECT * FROM data_change_history')).toEqual(audit);
  await saveProject({...await getProject(1),name:'旧编辑窗口',platform_fee_rate:10});expect((await getProject(1)).platform_fee_rate).toBe(1.75);
  const newId=await saveProject({code:'NEW',name:'新增',category:'鼠标',platform_fee_rate:10});expect((await getProject(newId)).platform_fee_rate).toBe(1.75);
  const copied=await copyProject(1,'COPIED','复制');expect((await getProject(copied)).platform_fee_rate).toBe(1.75);
  await saveProject({...await getProject(copied),category:'未分类',platform_fee_rate:4});expect((await getProject(copied)).platform_fee_rate).toBe(4);
  ctx=await getPlatformFeeContext();const defaultId=ctx.categories.find(c=>c.name==='未分类').id;
  await saveCategoryPlatformFees([defaultId],0,platformFeeBasis(ctx.categories,ctx.projects,[defaultId]));
  await deleteProductCategory(ids.find(id=>ctx.categories.find(c=>c.id===id)?.name==='鼠标')!);expect((await getProject(2)).platform_fee_rate).toBe(0);
  expect(await d.select('SELECT * FROM project_bom_versions WHERE id=?',[version])).toEqual(before);expect(await d.select('SELECT * FROM project_boms')).toEqual([...boms,...(await d.select<any[]>('SELECT * FROM project_boms WHERE project_id=?',[copied]))]);
  await expect(apply(101)).rejects.toThrow('0–100%');await expect(apply(null as any)).rejects.toThrow('填写');
  setDataLocked(true);await expect(getPlatformFeeContext()).rejects.toThrow('登录');setDataLocked(false);
});

async function quote(supplier: string, price: unknown, extra: Partial<QuoteTerms> = {}, quantity = 1) {
  const parsed = parseTenderRows([['模块','名称','型号','规格','数量','单价'],['显示','面板','M1','27寸',quantity,price]]);
  const imported = await importTenderQuoteBatch({ project_id: 1, supplier_name: supplier, source_file_name: `${supplier}.xlsx`, source_file_hash: `test-${++file}`, ...terms, ...extra, lines: parsed.lines });
  const db = await getDb();
  const line = (await db.select<any[]>('SELECT * FROM supplier_quote_lines WHERE batch_id=?', [imported.batchId]))[0];
  await updateTenderLineMatch(line.id, 'exact', 1, '测试确认同规格');
  return { ...imported, line };
}

const alignmentHeaders = ['模块', '物料名称', '原厂型号', '规格', '数量', '单价', '计价单位', '制造商', '我方料号', '供应商料号'];
async function alignmentQuote(supplier: string, rows: unknown[][], extra: Partial<QuoteTerms> = {}) {
  return importTenderQuoteBatch({
    ...terms, ...extra, project_id: 1, supplier_name: supplier, source_file_name: supplier + '.xlsx',
    source_file_hash: 'alignment-' + ++file, lines: parseTenderRows([alignmentHeaders, ...rows]).lines,
  });
}

it('跨供应商 BOM 仅凭明确身份自动对齐，规范化单位不丢小数，缺单位或规格冲突时保留原行', async () => {
  const { getTenderComparison, makeTenderCanonicalKey, saveTenderAlignment } = await import('../db/tender');
  const { tenderMaterialBasis, tenderMaterialCandidates, normalizeTenderSpec } = await import('../tenderAlignment');
  await alignmentQuote('供应商 A', [
    ['主板', '贴片电容', 'GR-A', '0.1uF 16V', 2, .15, '个', '原厂 A', '', 'A-01'],
    ['主板', '电阻', 'RES', '1.5 Ω', 1, 2, '件', '', 'RES-01'],
    ['主板', '晶振', 'OSC', '24MHz', 1, 1, '', '原厂 A'],
  ]);
  await alignmentQuote('供应商 B', [
    ['主板', 'CAP MLCC', 'GR-A', '100nF 16000mV', 2, .25, 'pcs', '原厂 A', '', 'B-01'],
    ['主板', '电阻', 'RES', '15 Ω', 1, 1, '件', '', 'RES-01'],
    ['主板', 'Crystal', 'OSC', '24000kHz', 1, 2, 'pcs', '原厂 A'],
  ]);
  expect(normalizeTenderSpec('1MV')).not.toBe(normalizeTenderSpec('1mV'));
  expect(normalizeTenderSpec('1.5mH')).toBe(normalizeTenderSpec('1500uH'));
  expect(makeTenderCanonicalKey('电阻','1.5 Ω','RES','主板')).not.toBe(makeTenderCanonicalKey('电阻','15 Ω','RES','主板'));
  const lookup = await getTenderComparison(1);
  expect(lookup.materials.find(row => row.supplierPart === 'A-01')).toMatchObject({ manufacturer: '原厂 A', unit: '个', row: 2 });
  expect(lookup.matrix.find(row => row.materialName === 'CAP MLCC' || row.materialName === '贴片电容')).toMatchObject({ alignment: { kind: 'exact' }, opportunity: .2 });
  const oscillator = lookup.matrix.find(row => row.materialName === 'Crystal' || row.materialName === '晶振')!;
  expect(oscillator.opportunity).toBe(0);
  expect(oscillator.comparableLow).toBeUndefined();
  expect(oscillator.offers['供应商 B'].comparisonIssues).toContain('原表计价单位待补');
  const resistors = lookup.materials.filter(row => row.name === '电阻');
  expect(lookup.matrix.filter(row => row.materialName === '电阻')).toHaveLength(2);
  expect(tenderMaterialCandidates(resistors[0], [resistors[1]])[0].conflicts).toContain('阻值');
  const edit = { kind: 'exact' as const, label: '', note: '', roundId: lookup.roundId, selection: [[resistors[0].id], [resistors[1].id]] as [string[], string[]],
    bases: Object.fromEntries(resistors.map(row => [row.id, tenderMaterialBasis(row)])) };
  await expect(saveTenderAlignment(1, lookup.config, lookup.revision, edit)).rejects.toThrow('关键规格');
  await expect(saveTenderAlignment(1, lookup.config, lookup.revision, { ...edit, kind: 'equivalent' })).rejects.toThrow('确认依据');
});

it('对照可在新轮次复用并撤销，一对多保留重复原行与真实零价，条件变化不产生价差', async () => {
  const { getTenderComparison, saveTenderAlignment, createTenderRound } = await import('../db/tender');
  const { tenderMaterialBasis } = await import('../tenderAlignment');
  const a = [['包装', '包装整体', 'PK', '', 1, 5, '套']];
  const b = [['包装材料', '缓冲垫', 'P1', '聚乙烯', 1, 2, '件'], ['包装材料', '缓冲垫', 'P1', '聚乙烯', 1, 2, '件'], ['包装材料', '免费标签', 'P2', '', 1, 0, '件']];
  await alignmentQuote('甲', a);
  await alignmentQuote('乙', b);
  const d = await getDb();
  const original = await d.select('SELECT * FROM supplier_quote_lines ORDER BY id');
  let view = await getTenderComparison(1);
  const edit = { kind: 'module' as const, label: '同范围包装', note: '整机单台包装含双缓冲垫及标签', roundId: view.roundId,
    selection: ['甲', '乙'].map(supplier => view.materials.filter(row => row.supplier === supplier).map(row => row.id)) as [string[], string[]],
    bases: Object.fromEntries(view.materials.map(row => [row.id, tenderMaterialBasis(row)])) };
  await d.execute("CREATE TRIGGER alignment_abort BEFORE INSERT ON data_change_history WHEN NEW.field_key='tender_alignment' BEGIN SELECT RAISE(ABORT,'alignment audit failed'); END");
  await expect(saveTenderAlignment(1, view.config, view.revision, edit)).rejects.toThrow('alignment audit failed');
  expect((await getTenderComparison(1)).rules).toEqual([]);
  await d.execute('DROP TRIGGER alignment_abort');
  await saveTenderAlignment(1, view.config, view.revision, edit);
  await expect(saveTenderAlignment(1, view.config, view.revision, edit)).rejects.toThrow('关系已变化');
  view = await getTenderComparison(1);
  const rule = view.rules[0];
  expect(view.matrix).toHaveLength(1);
  expect(view.matrix[0]).toMatchObject({ materialName: '同范围包装', opportunity: 1, comparableLow: { lineTotal: 4 } });
  expect(view.matrix[0].offers['乙'].sourceOffers?.map(offer => offer.lineTotal)).toEqual([2, 2, 0]);
  expect(await d.select('SELECT * FROM supplier_quote_lines ORDER BY id')).toEqual(original);
  expect((await getTenderComparison(1, '其他配置')).rules).toEqual([]);
  await d.execute("INSERT INTO projects(code,name) VALUES('ISO2','隔离项目')");
  expect((await getTenderComparison(2)).rules).toEqual([]);

  await createTenderRound(1, '摸底报价');
  expect((await getTenderComparison(1)).matrix).toEqual([]);
  await alignmentQuote('甲', a);
  await alignmentQuote('乙', b, { lead_time: '40天' });
  view = await getTenderComparison(1);
  expect(view.matrix[0].alignment?.id).toBe(rule.id);
  expect(view.matrix[0].comparableLow).toBeUndefined();
  expect(view.matrix[0].opportunity).toBe(0);
  await alignmentQuote('乙', b.map((row, index) => index < 2 ? row.map((value, column) => column === 5 ? 1.5 : value) : row));
  view = await getTenderComparison(1);
  expect(view.matrix[0]).toMatchObject({ comparableLow: { lineTotal: 3 }, opportunity: 2 });
  await alignmentQuote('乙', [...b, b[0]]);
  view = await getTenderComparison(1);
  expect(view.matrix.some(row => row.alignment?.id === rule.id)).toBe(false);
  await saveTenderAlignment(1, view.config, view.revision, { remove: rule.id });
  expect((await getTenderComparison(1)).rules).toEqual([]);
});

it('多工作表报价按配置比较，同一物料人工对应后保留审批原行，不改主 BOM', async () => {
  const { getTenderComparison, saveTenderAlignment } = await import('../db/tender');
  const { tenderMaterialBasis } = await import('../tenderAlignment');
  const { detectHeaders } = await import('../tenderImport');
  const upload = async (supplier: string, name: string, specs: string, price: number) => {
    const input = await reviewedInput(), content = new TextEncoder().encode(supplier + price);
    const base = { ...input, supplier_name: supplier, source_file_hash: Buffer.from(await crypto.subtle.digest('SHA-256',content)).toString('hex') };
    const sheets = ['基础版','长续航'].map((config, index) => {
      const rows = [alignmentHeaders, ['主板', name, '', specs, 1, price + index, 'pcs']];
      return { name: config, mapping: detectHeaders(rows), formulaGaps: [], rows };
    });
    const reviewed = sheets.flatMap(sheet => reviewSheet(sheet).map(line => ({ ...line, config: sheet.name })));
    return importTenderQuoteBatch({ ...base, lines: reviewedLines(reviewed.filter(line => line.config === '基础版')),
      review: { ...input.review, originalSheets: sheets, workbookBase64: Buffer.from(content).toString('base64'),
        reviewedRows: reviewed, applyBOM: false, machineTotal: price, baseConfig: '基础版' } });
  };
  await upload('甲', '贴片电容', '0.1uF', 5);
  const second = await upload('乙', 'CAP', '100nF', 3);
  let view = await getTenderComparison(1, '长续航');
  expect(view.configs.sort()).toEqual(['基础版','长续航'].sort());
  expect(view.materials.find(row => row.batchId === second.batchId)).toMatchObject({ lineId: 0, sheet: '长续航', row: 2, total: 4 });
  const edit = { kind: 'exact' as const, label: '', note: '', roundId: view.roundId,
    selection: view.materials.map(row => [row.id]) as [string[], string[]],
    bases: Object.fromEntries(view.materials.map(row => [row.id, tenderMaterialBasis(row)])) };
  await expect(saveTenderAlignment(1, '基础版', '', edit)).rejects.toThrow('原报价行');
  await saveTenderAlignment(1, view.config, view.revision, edit);
  view = await getTenderComparison(1, '长续航');
  expect(view.matrix[0]).toMatchObject({ comparableLow: { lineTotal: 4 }, opportunity: 2, alignment: { kind: 'exact' } });
  expect((await getTenderComparison(1, '基础版')).matrix.every(row => !row.alignment)).toBe(true);
  expect(await getProjectBOMs(1)).toEqual([]);
  expect((await getQuoteComparisonLines(1, second.batchId)).map(row => [row.source_sheet, row.source_row, row.raw_name])).toEqual([['基础版',2,'CAP'],['长续航',2,'CAP']]);
});

it('缺价不成为零价或节省；原始内容保留，核价后恢复比价', async () => {
  await quote('A', 100);
  const missing = await quote('B', '');
  let matrix = await getTenderMatrix(1);
  expect(matrix[0].comparableLow?.lineTotal).toBe(100);
  expect(matrix[0].opportunity).toBe(0);
  expect(matrix[0].offers.B.priceState).toBe('unknown');
  expect((await getTenderQuoteBatches(1)).find(b => b.id === missing.batchId)?.totalAmount).toBeNull();
  expect((await getTenderOverview(1)).summary.theoreticalLow).toBeNull();
  await updateTenderLinePrice(missing.line.id, 1, 80);
  matrix = await getTenderMatrix(1);
  expect(matrix[0].opportunity).toBe(20);
  const saved = (await (await getDb()).select<any[]>('SELECT * FROM supplier_quote_lines WHERE id=?', [missing.line.id]))[0];
  expect(saved.raw_json).toBe(missing.line.raw_json);
  expect((await getTenderOverview(1)).events.some(e => e.eventType === 'quote_price_corrected')).toBe(true);
});

it('不同数量、币种、税运、批量和交期分组，不能把更少数量当作更低报价', async () => {
  await quote('A', 100);
  await quote('B', 80, {}, 2);
  await quote('C', 80, { currency: 'USD' });
  await quote('D', 80, { tax_mode: 'inclusive', tax_rate: 13 });
  await quote('E', 80, { order_quantity: 1000 });
  await quote('F', 80, { lead_time: '60天' });
  const matrix = await getTenderMatrix(1);
  expect(matrix).toHaveLength(6);
  expect(matrix.every(row => row.opportunity === 0)).toBe(true);
  expect((await getTenderOverview(1)).summary).toMatchObject({ theoreticalLow: null, bestFullQuote: null, opportunity: null });
});

it('过期、条件未确认与旧的零价记录不参与计算；补条件可以恢复', async () => {
  const a = await quote('A', 100, { terms_confirmed: false });
  const b = await quote('B', 80, { valid_until: '2000-01-01', terms_confirmed: false });
  const db = await getDb();
  await db.execute("UPDATE supplier_quote_lines SET price_state='legacy',unit_price=0,line_total=0 WHERE id=?", [b.line.id]);
  expect((await getTenderMatrix(1)).every(row => !row.comparableLow)).toBe(true);
  await updateTenderQuoteTerms(a.batchId, terms);
  expect((await getTenderMatrix(1))[0].comparableLow?.lineTotal).toBe(100);
  await expect(updateTenderQuoteTerms(b.batchId, { ...terms, valid_until: '2000-01-01' })).rejects.toThrow('过期');
});

it('议价和审核共用一条跟进，双向状态同步，重复生成不会覆盖已跟进内容', async () => {
  const a = await quote('A', 100), b = await quote('B', 80);
  const input = { quoteLineId: a.line.id, moduleName: '显示', materialName: '面板', targetSupplier: 'A', currentPrice: 100, benchmarkPrice: 80 };
  await saveNegotiationItems(1, [input]);
  const item = (await getNegotiationItems(1))[0];
  expect(item.measureId).toBeTruthy();
  await updateNegotiationItemStatus(item.id, 'sent');
  expect((await getMeasures(1))[0].status).toBe('执行中');
  await saveMeasure({ id: item.measureId, remark: '供应商回复待确认', status: '已完成' });
  await saveNegotiationItems(1, [input]);
  expect(await getMeasures(1)).toHaveLength(1);
  expect((await getMeasures(1))[0].remark).toBe('供应商回复待确认');
  expect((await getNegotiationItems(1))[0].status).toBe('agreed');
  await expect(saveMeasure({ id: item.measureId, realized_saving: 20, realized_evidence: '随便写的' })).rejects.toThrow('关联');
  await saveMeasure({ id: item.measureId, realized_saving: 20, realized_source_type: 'quote_line', realized_source_id: b.line.id });
  expect((await getMeasures(1))[0].realized_evidence).toContain('B.xlsx');
  await expect(saveMeasure({ id: item.measureId, realized_saving: -1 })).rejects.toThrow('金额');
  await expect(saveMeasure({ id: item.measureId, realized_source_type: 'quote_line', realized_source_id: 999999 })).rejects.toThrow('本项目');
});

it('数量不同即使同币种也不能拼成底价，另计运费不伪造组合成本', async () => {
  await quote('A',100);
  await quote('B',80,{},2);
  expect((await getTenderOverview(1)).summary.theoreticalLow).toBeNull();
  const a = await quote('A',100,{freight_mode:'excluded',freight_amount:30});
  await quote('B',80,{freight_mode:'excluded',freight_amount:30});
  expect((await getTenderOverview(1)).summary.theoreticalLow).toBeNull();
  expect((await getTenderOverview(1)).summary.bestFullQuote).toBe(110);
  await expect(updateTenderQuoteTerms(a.batchId,{...terms,valid_until:'2099-02-31'})).rejects.toThrow('无效');
});

it('旧数据库补列并恢复历史议价到同一跟进；历史零价保持待核实，迁移幂等', async () => {
  const a = await quote('A',100);
  const db = await getDb();
  await db.execute("INSERT INTO negotiation_items (project_id,module_name,material_name,status) VALUES (1,'显示','历史面板','sent')");
  await db.execute('DROP INDEX idx_measure_negotiation');
  for (const [table, columns] of Object.entries({ supplier_quote_lines:['price_state'], supplier_quote_batches:['tax_rate','freight_mode','freight_amount','order_quantity','valid_until','lead_time','terms_confirmed'], project_measures:['negotiation_item_id','realized_source_type','realized_source_id'] })) {
    for (const column of columns) await db.execute(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  await db.execute('UPDATE supplier_quote_lines SET unit_price=0,line_total=0 WHERE id=?',[a.line.id]);
  await closeDbConnections(); await getDb();
  expect((await getTenderMatrix(1))[0].offers.A.priceState).toBe('unknown');
  expect((await getTenderQuoteBatches(1))[0].terms_confirmed).toBe(0);
  expect((await getMeasures(1))[0]).toMatchObject({status:'执行中',measure:'历史面板 谈价'});
  await closeDbConnections(); await getDb();
  expect(await getMeasures(1)).toHaveLength(1);
});

it('修改留痕失败时回滚价格；不能通过错误明细写入已实现收益', async () => {
  const a = await quote('A',100);
  const db = await getDb();
  await db.execute("CREATE TRIGGER fail_audit BEFORE INSERT ON project_process_events BEGIN SELECT RAISE(ABORT,'audit rejected'); END");
  await expect(updateTenderLinePrice(a.line.id,1,80)).rejects.toThrow('audit rejected');
  expect((await getTenderMatrix(1))[0].offers.A.unitPrice).toBe(100);
  await expect(updateTenderQuoteTerms(a.batchId,{...terms,order_quantity:1000})).rejects.toThrow('audit rejected');
  expect((await getTenderQuoteBatches(1))[0].order_quantity).toBeNull();
});


it('价格日期独立保存：信息编辑不重置、换价不继承旧日期、非法日期不落库', async () => {
  const { savePart, getPart, addPartSupplier } = await import('../db/parts');
  const id = await savePart({ name: '日期验证面板', model: 'D1', cost: 100, price_date: '2026-01-10' }, false);
  let part = await getPart(id);
  expect(part.price_date).toBe('2026-01-10');
  await savePart({ ...part, remark: '仅改备注' }, false);
  part = await getPart(id);
  expect(part.price_date).toBe('2026-01-10');
  await expect(savePart({ ...part, cost: 200, price_date: '2026-02-30' }, false)).rejects.toThrow('价格依据日期');
  expect((await getPart(id)).cost).toBe(100);
  expect(await (await getDb()).select('SELECT * FROM part_price_history WHERE part_id=?', [id])).toHaveLength(0);
  await savePart({ ...part, cost: 90 }, false);
  part = await getPart(id);
  expect(part.price_date).toBe('');
  await savePart({ ...part, price_date: '2026-08-01' }, false);
  part = await getPart(id);
  await savePart({ ...part, cost: 85, price_date: '2026-09-01' }, false);
  expect((await getPart(id)).price_date).toBe('2026-09-01');
  await addPartSupplier({ part_id: id, supplier_name: '日期验证厂家', price: 80, is_active: 1 });
  expect((await getPart(id)).price_date).toBe('');
  const undated = await savePart({ name: '历史无日期', model: 'D2', cost: 20 }, false);
  expect((await getPart(undated)).price_date).toBe('');
  const db = await getDb();
  await db.execute("INSERT INTO ai_advisor_insights (insight_type,title,fingerprint) VALUES ('stale_part_price','旧未调价提醒','spp|old|review-only-v2')");
  await db.execute("INSERT INTO ai_recommendations (title,source) VALUES ('物料已100天未调价','auto_advisor')");
  await closeDbConnections();
  const reopened = await getDb();
  expect((await reopened.select<any[]>("SELECT status,detail FROM ai_advisor_insights WHERE fingerprint='spp|old|review-only-v2'"))[0]).toMatchObject({ status: 'dismissed', detail: expect.stringContaining('已撤回') });
  expect((await reopened.select<any[]>("SELECT status FROM ai_recommendations WHERE title='物料已100天未调价'"))[0].status).toBe('dismissed');

});


it('整机统一日期独立维护，保存报价轮次留住当轮日期，后续修改不覆盖历史', async () => {
  const { getProject, saveProjectQuoteDate, copyProject } = await import('../db/projects');
  const { freezeProjectBOMVersion, getProjectBOMVersions } = await import('../db/architecture');
  await saveProjectQuoteDate(1, '2026-01-10');
  const db = await getDb();
  const { savePart } = await import('../db/parts');
  const part = { lastInsertId: await savePart({ name:'日期测试面板', model:'WHOLE', cost:100 }, false) };
  await db.execute("INSERT INTO project_boms (project_id,part_id,module_name,quantity,part_cost,price_state) VALUES (1,?,'显示',1,100,'confirmed')", [part.lastInsertId]);
  const first = await freezeProjectBOMVersion(1, { versionName:'报价 R1', sourceType:'supplier_quote', quoteDate:'2026-02-10' });
  expect((await getProject(1)).quote_date).toBe('2026-02-10');
  await saveProjectQuoteDate(1, '2026-08-10');
  const second = await freezeProjectBOMVersion(1, { versionName:'报价 R2', sourceType:'supplier_quote' });
  const rounds = await getProjectBOMVersions(1);
  expect(rounds.find(r => r.id === first)).toMatchObject({ quote_date:'2026-02-10', status:'superseded' });
  expect(rounds.find(r => r.id === second).quote_date).toBe('2026-08-10');
  expect(JSON.parse(rounds.find(r => r.id === first).project_snapshot_json).quote_date).toBe('2026-02-10');
  await expect(saveProjectQuoteDate(1, '2026-02-30')).rejects.toThrow('日期');
  await expect(freezeProjectBOMVersion(1, { quoteDate:'2999-01-01' })).rejects.toThrow('日期');
  expect(await getProjectBOMVersions(1)).toHaveLength(2);
  const copied = await copyProject(1, 'COPY', '复制项目');
  expect((await getProject(copied)).quote_date).toBe('');
  expect((await db.select<any[]>('SELECT price_date FROM parts WHERE id=?', [part.lastInsertId]))[0].price_date).toBe('');
  await saveProjectQuoteDate(1, '');
  expect((await getProject(1)).quote_date).toBe('');
});

it('单份二轮报价只接续当前项目上轮，价格与漏项分解，筛选后不带整机金额',async()=>{
  const {readQuoteWorkbook}=await import('../quoteImportReview');
  const {prepareQuoteComparison,quoteBatchInputs,priceTaskSheets}=await import('../quoteFileTask');
  const {importTenderQuoteBatches}=await import('../db/tender');
  const {viewPlan,defaultView}=await import('../quoteView');
  const {rememberQuoteFormats}=await import('../quoteFormats');
  const make=async(day:string,price:number,extra=false,unit='件',project=1)=>{
    const book=await readQuoteWorkbook(quoteFile('甲'+day+'.xlsx',[['供应商','甲'],['SKU','PRO'],['币种','CNY'],['报价日期',day],
      ['器件名称','型号','规格','用量','单位','未税单价','小计'],['显示面板','LCD1','IPS',1,unit,price,price],...(extra?[['彩盒','BOX1','纸',1,'件',7,7]]:[])]));
    return (await prepareQuoteComparison([{name:book.name,sourceBase64:book.base64}],{},project))!;
  };
  const old=await make('2026-12-01',313,true);
  const batch=quoteBatchInputs(1,old.books,old.plan)[0];
  await importTenderQuoteBatches([batch.input!]);
  await rememberQuoteFormats(1,[{supplier:'甲',sheets:old.books[0].sheets,choices:batch.active!.map(s=>s.choice)}]);
  const next=await make('2026-12-14',308);
  expect(next.plan.insights?.notes[0]).toContain('沿用');
  const other=await readQuoteWorkbook(quoteFile('乙.xlsx',[['供应商','乙'],['SKU','PRO'],['币种','CNY'],['报价日期','2026-12-14'],
    ['器件名称','型号','规格','用量','单位','未税单价','小计'],['显示面板','LCD1','IPS',1,'件',304,304],['彩盒','BOX1','纸',1,'件',7,7]]));
  const both=(await prepareQuoteComparison([...next.books,other].map(b=>({name:b.name,sourceBase64:b.base64})),{},1))!.plan;
  const {breakEven,decisionNotes}=await import('../quoteDecision');
  expect(breakEven(both)).toMatchObject([{total:308,other:311,prior:7,item:'彩盒',threshold:3}]);
  expect(decisionNotes(both)[0].reason).toContain('彩盒');
  const loose=(await prepareQuoteComparison([...next.books,other,...old.books].map(b=>({name:b.name,sourceBase64:b.base64}))))!.plan;
  expect(breakEven(loose)).toMatchObject([{threshold:3}]);
  loose.lines.find(l=>l.name==='彩盒')!.model='不同型号';
  expect(breakEven(loose)).toEqual([]);
  expect(breakEven({...both,partial:true})).toEqual([]);
  expect(priceTaskSheets(both).find(s=>s.name==='同价点试算')?.rows[1].at(-1)).toBe(3);
  expect(next.plan.insights?.rounds[0].change).toMatchObject({priceEffect:-5,scopeEffect:-7,difference:-12});
  expect(priceTaskSheets(next.plan).find(s=>s.name==='上轮变化')?.rows.find(r=>r[3]==='彩盒')?.slice(4,7)).toEqual(['移除项',7,null]);
  expect(viewPlan(next.plan,{...defaultView,diff:true}).insights?.rounds).toHaveLength(0);
  expect((await make('2026-12-14',308,false,'套')).plan.insights?.rounds[0].change).toBeUndefined();
  expect((await make('2026-12-14',308,false,'件',2)).plan.insights?.rounds).toHaveLength(0);
  expect((await make('2026-12-01',313,true)).plan.insights?.rounds).toHaveLength(0);
});
it('缺价先按已审原格估算，后续真报价对照原区间，不把缺行或估算写成单价',async()=>{
  const {readQuoteWorkbook}=await import('../quoteImportReview');
  const {planPriceTask,quoteBatchInputs,priceTaskSheets}=await import('../quoteFileTask');
  const {importTenderQuoteBatches}=await import('../db/tender');
  const {rememberEstimates,estimateDeviations,estimateTotals}=await import('../quoteInsights');
  const {newSession,deleteSession}=await import('../aiPanelChat');
  const build=async(date:string,price:number|null)=>{
    const book=await readQuoteWorkbook(quoteFile('甲.xlsx',[['供应商','甲'],['SKU','PRO'],['币种','CNY'],['报价日期',date],
      ['器件名称','型号','用量','单位','未税单价'],['面板','LCD',2,'件',price],['配件','F1',1,'件',0]]));
    const plan=await planPriceTask([book],{},'compare','',[],{projectId:1});
    if(plan.mode!=='compare')throw Error('模式');
    return {book,plan};
  };
  const old=await build('2026-12-01',25);
  await importTenderQuoteBatches([quoteBatchInputs(1,[old.book],old.plan)[0].input!]);
  const {plan}=await build('2026-12-04',null);
  expect(plan.lines[0].unitPrice).toBeNull();
  expect(estimateTotals(plan.lines,plan.insights!.estimates)[0]).toMatchObject({known:0,low:50,high:50,missing:0,estimated:1});
  const id=await newSession('估价');
  await rememberEstimates(plan,id,1,'成本测算.xlsx');
  const now=await build('2026-12-10',22);
  expect(estimateDeviations(now.plan).map(r=>r.delta)).toEqual([-3]);
  expect(priceTaskSheets(now.plan).map(s=>s.name)).toContain('估价偏差');
  await deleteSession(id);
  expect(estimateDeviations((await build('2026-12-11',22)).plan)).toEqual([]);
});
it('分厂核价不含其他供应商或内部价格，回填允许乱序、空白和零，拒绝改写原行',async()=>{
  const {readQuoteWorkbook}=await import('../quoteImportReview');
  const {planPriceTask}=await import('../quoteFileTask');
  const {supplierQuestions,inquirySheets,matchInquiry}=await import('../supplierInquiry');
  const make=(name:string,p:number)=>readQuoteWorkbook(quoteFile('内部目标_'+name+'.xlsx',[['供应商',name],['SKU','A'],['币种','CNY'],
    ['器件名称','型号','用量','单位','未税单价'],['面板','LCD',1,'件',p],['线缆','DP',1,'件',null]]));
  const plan=await planPriceTask([await make('一厂',345),await make('二厂',111)],{},'compare');
  if(plan.mode!=='compare')throw Error('模式');
  const group=supplierQuestions(plan).find(r=>r.supplier==='一厂')!;
  const sheets=inquirySheets(group,'abc');
  expect(JSON.stringify(sheets)).not.toMatch(/二厂|111|内部目标/);
  const [header,...body]=sheets[0].rows;
  expect(body).toHaveLength(2);
  body[0][12]=0;
  const book=await readQuoteWorkbook(quoteFile('反馈.xlsx',[header,...body.reverse()]));
  book.sheets[0].name='询价回复';
  const reply=matchInquiry(book,group,'abc');
  expect(reply.missing).toBe(1);expect(reply.answers[0]).toContain('回复 0');expect(reply.pending[0]).toContain('线缆');
  book.sheets[0].rows[1][5]='另一个品名';
  expect(()=>matchInquiry(book,group,'abc')).toThrow('不符');
});
it('谈价截图仅采用原话片段，手账与跟进一次预览，不生成降本结果',async()=>{
  const {parseNegotiation,negotiationRecords,reportPeriod,quoteRequest,negotiationRequest}=await import('../personalAssistant');
  const data=parseNegotiation(JSON.stringify({supplier:'工厂甲',sku:'PRO',item:'包装',before:'88',after:'7元',quote:'包装调至7元，下周一开始'}));
  expect(data.content).not.toContain('88');
  expect(data.content).toContain('新价 7元');
  expect((await negotiationRecords(data,1)).operations.map(o=>o.entity)).toEqual(['worklog','project_measure']);
  expect((await negotiationRecords(data)).operations).toHaveLength(1);
  expect(negotiationRequest('只分析供应商的记录，不要保存',true)).toBe(false);
  expect(quoteRequest('比较三家报价，估一下缺价，生成Excel放到项目文件夹，单价也记下来')).toMatchObject({remember:true,estimate:true,file:true,folder:true});
  expect(quoteRequest('不要入库，也不要记住单价')).toBeUndefined();
  expect(reportPeriod('出一份上个月的月报',new Date(2026,0,4))).toMatchObject({start:'2025-12-01',end:'2025-12-31'});
  expect(reportPeriod('生成上周周报',new Date(2026,11,14))).toMatchObject({start:'2026-12-07',end:'2026-12-13'});
  expect(reportPeriod('生成周报并发给供应商')).toBeUndefined();
});
