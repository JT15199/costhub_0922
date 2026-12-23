// 由 _tools/split-db.mjs 自动生成（db.ts 按域拆分）
// 手工修改请改对应域文件；新增函数请更新 _tools/split-db.mjs 的 DOMAINS 映射

import { getDb, logDataChange } from './core';
import { costEvidence, validateCostEvidence, competitorCostRange } from '../competitorEvidence';
import { priceDate } from '../priceDate';
import { invoke } from '@tauri-apps/api/core';
import { localNow } from './core';
import { competitorBOMFingerprint, competitorComparison, validateCompetitorDraft, readCompetitorWorkbook, readCompetitorModules, PENDING_MODULE, type CompetitorReviewDraft } from '../competitorImportReview';



// ==================== Competitors ====================
export async function getCompetitors(category = '') {
  const d = await getDb();
  let q = 'SELECT * FROM competitors'; const p: any[] = [];
  if (category) { q += ' WHERE category = ? COLLATE NOCASE'; p.push(category); }
  q += ' ORDER BY COALESCE(sort_order, 0), created_at DESC';
  return d.select<any[]>(q, p);
}


export async function getCompetitor(id: number) { const r = await (await getDb()).select<any[]>('SELECT * FROM competitors WHERE id = ?', [id]); return r[0] || null; }


export async function saveCompetitor(data: any) {
  const d=await getDb();
  const before=data.id ? (await d.select<any[]>('SELECT * FROM competitors WHERE id=?',[data.id]))[0] : null;
  if(data.id && !before) throw new Error('竞品不存在');
  let market=before?.market_evidence_json || '{}';
  if(data.market_date !== undefined || data.market_source !== undefined) market=JSON.stringify({ date:priceDate(data.market_date),source:String(data.market_source || '').trim(),kind:'market_price' });
  else if(before && Number(before.market_price)!==Number(data.market_price)) market='{}';
  if(!String(data.brand || '').trim() || !String(data.model || '').trim())throw new Error('品牌与型号必填');
  for(const key of ['market_price','bom_cost','platform_fee_rate'])if(data[key]!=null && (!Number.isFinite(Number(data[key])) || Number(data[key])<0))throw new Error('价格/费率须为有效非负数字；未知价格请留空');
  const values=[data.brand,data.model,data.tier,data.category || '未分类',data.screen_size || '',data.resolution || '',data.refresh_rate || '',data.panel_type || '',data.specs || '',data.market_price ?? null,data.bom_cost ?? null,data.platform_fee_rate || 0,data.remark || '',market];
  if(data.id) { await d.execute('UPDATE competitors SET brand=?,model=?,tier=?,category=?,screen_size=?,resolution=?,refresh_rate=?,panel_type=?,specs=?,market_price=?,bom_cost=?,platform_fee_rate=?,remark=?,market_evidence_json=? WHERE id=?',[...values,data.id]);return data.id; }
  return (await d.execute('INSERT INTO competitors (brand,model,tier,category,screen_size,resolution,refresh_rate,panel_type,specs,market_price,bom_cost,platform_fee_rate,remark,market_evidence_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',values)).lastInsertId;
}


export async function deleteCompetitor(id: number) {
  const d = await getDb();
  // 级联清理竞品 BOM（避免孤儿行）
  await d.execute('DELETE FROM competitor_boms WHERE competitor_id = ?', [id]);
  await d.execute('DELETE FROM competitors WHERE id = ?', [id]);
}


export async function getCompetitorBOMs(competitorId: number) {
  return (await getDb()).select<any[]>('SELECT * FROM competitor_boms WHERE competitor_id = ? ORDER BY module_name, part_name', [competitorId]);
}


export async function addCompetitorBOMItem(competitorId: number, partName: string, partModel = '', estimatedCost: number | null = null, quantity: number | null = null, moduleName = '', ourPartName = '', ourPartModel = '', ourCost = 0, ourQuantity = 0) {
  if(!partName.trim() || !await getCompetitor(competitorId))throw new Error('竞品或器件名称无效');
  if(estimatedCost!=null && (!Number.isFinite(estimatedCost) || estimatedCost<0) || quantity!=null && (!Number.isFinite(quantity) || quantity<=0))throw new Error('价格须非负、数量须大于零；未知请留空');
  await (await getDb()).execute('INSERT INTO competitor_boms (competitor_id, part_name, part_model, estimated_cost, quantity, price_state, quantity_state, module_name, our_part_name, our_part_model, our_cost, our_quantity) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [competitorId, partName, partModel, estimatedCost, quantity, estimatedCost==null ? 'unknown' : 'confirmed', quantity==null ? 'unknown' : 'confirmed', moduleName || PENDING_MODULE, ourPartName, ourPartModel, ourCost, ourQuantity]);
}


export async function updateCompetitorBOMItem(id: number, partName: string, partModel: string, estimatedCost: number | null, quantity: number | null, moduleName: string) {
  if(!partName.trim() || estimatedCost!=null && (!Number.isFinite(estimatedCost) || estimatedCost<0) || quantity!=null && (!Number.isFinite(quantity) || quantity<=0))throw new Error('名称、价格或数量无效；未知请留空');
  await (await getDb()).execute("UPDATE competitor_boms SET cost_evidence_json=CASE WHEN estimated_cost IS NOT ? OR part_model<>? OR part_name<>? THEN '{}' ELSE cost_evidence_json END, part_name=?, part_model=?, estimated_cost=?, quantity=?, price_state=?, quantity_state=?, module_name=? WHERE id=?",
    [estimatedCost,partModel,partName,partName, partModel, estimatedCost, quantity, estimatedCost==null ? 'unknown' : 'confirmed', quantity==null ? 'unknown' : 'confirmed', moduleName || PENDING_MODULE, id]);
}

export async function saveCompetitorCostEvidence(competitorId: number, bomId: number, value: unknown) {
  const evidence=costEvidence(value); if (!evidence) throw new Error('请填写成本资料'); validateCostEvidence(evidence);
  const d=await getDb();
  const result=await d.execute('UPDATE competitor_boms SET cost_evidence_json=?,estimated_cost=?,price_state=? WHERE id=? AND competitor_id=?', [JSON.stringify(evidence),evidence.kind === 'unknown' ? null : (evidence.min!+evidence.max!)/2,evidence.kind === 'unknown' ? 'unknown' : 'confirmed',bomId,competitorId]);
  if (!result.rowsAffected) throw new Error('竞品 BOM 明细不存在');
}


export async function deleteCompetitorBOMItem(id: number) { await (await getDb()).execute('DELETE FROM competitor_boms WHERE id = ?', [id]); }

export async function getCompetitorReviewDraft(competitorId: number): Promise<CompetitorReviewDraft | null> {
  const row=(await (await getDb()).select<any[]>('SELECT value FROM settings WHERE key=?',[`competitor_review_draft:${competitorId}`]))[0];
  return row ? JSON.parse(row.value) : null;
}

// ponytail: one working draft per competitor; immutable imports hold all earlier source files.
export async function saveCompetitorReviewDraft(draft: CompetitorReviewDraft, expectedRevision: string) {
  if(!await getCompetitor(draft.competitorId))throw new Error('竞品不存在');
  const d=await getDb(),key=`competitor_review_draft:${draft.competitorId}`;
  const next={...draft,revision:crypto.randomUUID(),savedAt:localNow()},value=JSON.stringify(next);
  if(value.length>60*1024*1024)throw new Error('草稿超过 60MB，请拆分文件');
  await d.execute('BEGIN');
  try{
    const old=await getCompetitorReviewDraft(draft.competitorId);
    if((old?.revision || '')!==expectedRevision)throw new Error('草稿已由另一入口修改，请重新继续审核');
    await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[key,value]);
    await d.execute('COMMIT');return next;
  }catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
}

export async function getCompetitorImportReviews(competitorId: number) {
  return (await getDb()).select<any[]>('SELECT id,competitor_id,source_file_name,source_file_hash,created_at FROM competitor_import_reviews WHERE competitor_id=? ORDER BY id DESC',[competitorId]);
}
export async function getCompetitorImportReview(competitorId: number, reviewId: number) {
  const row=(await (await getDb()).select<any[]>('SELECT * FROM competitor_import_reviews WHERE id=? AND competitor_id=?',[reviewId,competitorId]))[0];
  if(!row)throw new Error('原稿记录不存在');
  return {...row,review:JSON.parse(row.review_json)};
}

/** Native full restore point plus one transaction for source, BOM, revision and draft. */
export async function importReviewedCompetitor(draft: CompetitorReviewDraft, replaceConfirmed: boolean) {
  const checked=await validateCompetitorDraft(draft),d=await getDb();
  if(!await getCompetitor(draft.competitorId))throw new Error('竞品不存在');
  const before=await getCompetitorBOMs(draft.competitorId);
  if(checked.comparison){
    if(draft.projectId){
      const {getProject,getSkus}=await import('./projects');
      if(!await getProject(draft.projectId))throw new Error('所选我方项目不存在，请重新选择');
      if(draft.skuCode && !(await getSkus(draft.projectId)).some(s=>s.sku_code===draft.skuCode))throw new Error('所选 SKU 已变化，请重新核对');
    }else if(draft.skuCode)throw new Error('请先选择 SKU 所属项目');
    await invoke('create_database_backup',{description:`竞品对照表保存前 · #${draft.competitorId}`});
    await d.execute('BEGIN IMMEDIATE');
    try{
      const prior=await getCompetitorReviewDraft(draft.competitorId);
      if((prior?.revision || '')!==draft.revision)throw new Error('草稿已变化，请重新继续审核');
      const snapshot={...draft,workbook:{...checked.book,base64:''},lines:[],comparison:checked.comparison};
      const existing=await d.select<any[]>(`SELECT id,review_json FROM competitor_import_reviews WHERE competitor_id=? AND source_file_hash=? ORDER BY id DESC`,[draft.competitorId,draft.workbook.hash]);
      const duplicate=existing.find(row=>{const old=JSON.parse(row.review_json);return old.comparison && old.projectId===draft.projectId && old.skuCode===draft.skuCode && JSON.stringify(old.comparison)===JSON.stringify(checked.comparison);});
      const id=duplicate?.id || Number((await d.execute('INSERT INTO competitor_import_reviews(competitor_id,source_file_name,source_file_hash,source_file_base64,review_json) VALUES(?,?,?,?,?)',[draft.competitorId,checked.book.name,checked.book.hash,checked.book.base64,JSON.stringify(snapshot)])).lastInsertId);
      const saved=(await d.select<any[]>('SELECT source_file_base64,review_json FROM competitor_import_reviews WHERE id=? AND competitor_id=?',[id,draft.competitorId]))[0];
      if(saved?.source_file_base64!==draft.workbook.base64 || JSON.stringify(JSON.parse(saved.review_json).comparison)!==JSON.stringify(checked.comparison))throw new Error('对照表保存读回不一致，本次已回滚，请重新读取原稿');
      const next={...draft,comparison:checked.comparison,importedReviewId:id,revision:crypto.randomUUID(),savedAt:localNow()};
      await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`competitor_review_draft:${draft.competitorId}`,JSON.stringify(next)]);
      if(!duplicate)await logDataChange({entityType:'competitor',entityId:draft.competitorId,projectId:draft.projectId || undefined,fieldKey:'comparison_sheet',fieldLabel:'Excel 竞品对照分析',oldValue:'',newValue:JSON.stringify({reviewId:id,file:checked.book.name,hash:checked.book.hash,rows:checked.comparison.rows.length}),source:'competitor_comparison_review'});
      await d.execute('COMMIT');return next;
    }catch(error){await d.execute('ROLLBACK').catch(()=>{});throw error;}
  }
  if(before.length && !replaceConfirmed)throw new Error('请确认将审核稿设为当前 BOM，旧原稿和历史保留');
  if(competitorBOMFingerprint(before)!==draft.expectedBOM)throw new Error('竞品 BOM 已变化，请重新打开审核');
  await invoke('create_database_backup',{description:`竞品审核入库前 · #${draft.competitorId} · ${draft.workbook.name}`});
  await d.execute('BEGIN');
  try{
    const prior=await getCompetitorReviewDraft(draft.competitorId);
    if((prior?.revision || '')!==draft.revision)throw new Error('草稿已变化，请重新继续审核');
    if(competitorBOMFingerprint(await getCompetitorBOMs(draft.competitorId))!==draft.expectedBOM)throw new Error('竞品 BOM 已变化，请刷新');
    const signature=(rows:CompetitorReviewDraft['lines'],name:string)=>JSON.stringify(rows.map(l=>[l.source_sheet,l.source_row,l.raw_name,l.raw_model || '',l.raw_specs || '',l.module_name,l.quantity,l.evidence.kind,l.evidence.min,l.evidence.max,l.evidence.date,l.evidence.source===`${name} / ${l.source_sheet} 第${l.source_row}行`?'原表行':l.evidence.source,l.evidence.assumption,l.remark || '']).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));
    const duplicate=(await d.select<any[]>('SELECT id,review_json FROM competitor_import_reviews WHERE competitor_id=? AND source_file_hash=? ORDER BY id DESC',[draft.competitorId,draft.workbook.hash])).find(r=>{const old=JSON.parse(r.review_json);return !old.supplement && signature(old.lines,old.workbook.name)===signature(checked.lines,draft.workbook.name);});
    if(duplicate)throw new Error('该原稿和审核内容已经导入，请继续模块补充或查看历史');
    const snapshot={...draft,workbook:{...checked.book,base64:''},lines:checked.lines};
    const result=await d.execute('INSERT INTO competitor_import_reviews(competitor_id,source_file_name,source_file_hash,source_file_base64,review_json) VALUES(?,?,?,?,?)',[draft.competitorId,checked.book.name,checked.book.hash,checked.book.base64,JSON.stringify(snapshot)]);
    await d.execute('DELETE FROM competitor_boms WHERE competitor_id=?',[draft.competitorId]);
    for(const line of checked.lines){
      const e=line.evidence,cost=e.kind==='unknown'?null:(e.min!+e.max!)/2;
      await d.execute('INSERT INTO competitor_boms(competitor_id,part_name,part_model,part_specs,module_name,module_origin,estimated_cost,quantity,price_state,quantity_state,cost_evidence_json,source_review_id,source_sheet,source_row,remark) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [draft.competitorId,line.raw_name.trim(),line.raw_model || '',line.raw_specs || '',line.module_name || PENDING_MODULE,line.module_origin || '人工确认',cost,line.quantity,cost==null?'unknown':'confirmed',line.quantity==null?'unknown':'confirmed',JSON.stringify(e),result.lastInsertId,line.source_sheet,line.source_row,line.remark || '']);
    }
    const rows=await getCompetitorBOMs(draft.competitorId),range=competitorCostRange(rows);
    await d.execute('UPDATE competitors SET bom_cost=? WHERE id=?',[range && range.min===range.max?range.min:null,draft.competitorId]);
    const next={...draft,importedReviewId:Number(result.lastInsertId),lines:checked.lines,expectedBOM:competitorBOMFingerprint(rows),revision:crypto.randomUUID(),savedAt:localNow()};
    await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`competitor_review_draft:${draft.competitorId}`,JSON.stringify(next)]);
    // Reuse only this exact header layout; numeric facts always come from the new source.
    for(const sheet of checked.book.sheets.filter(s=>draft.selectedSheets.includes(s.name))){
      const header=JSON.stringify(sheet.rows[sheet.mapping.row]);
      await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`competitor_columns:${header}`,JSON.stringify(sheet.mapping.map)]);
    }
    await d.execute('COMMIT');return next;
  }catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
}

export async function getSavedCompetitorComparison(competitorId:number,projectId?:number,skuCode='') {
  const rows=await (await getDb()).select<any[]>(`SELECT id,source_file_name,source_file_hash,review_json,created_at FROM competitor_import_reviews
    WHERE competitor_id=? AND json_valid(review_json) AND json_type(review_json,'$.comparison')='object'
    ${projectId===undefined?'':"AND json_extract(review_json,'$.projectId')=? AND COALESCE(json_extract(review_json,'$.skuCode'),'')=?"} ORDER BY id DESC LIMIT 1`,
    projectId===undefined?[competitorId]:[competitorId,projectId,skuCode]);
  if(!rows.length)return null;
  const row=rows[0],review=JSON.parse(row.review_json);
  const project=review.projectId?(await (await getDb()).select<any[]>('SELECT code,name FROM projects WHERE id=?',[review.projectId]))[0]:null;
  return {id:row.id,file:row.source_file_name,hash:row.source_file_hash,date:row.created_at,
    projectId:review.projectId as number|null,projectCode:project?.code as string|undefined,projectName:project?.name as string|undefined,
    skuCode:review.skuCode as string,comparison:review.comparison as import('../competitorSheetComparison').SheetComparison};
}

/** R&D is source-bound and may fill only pending modules in the current imported BOM. */
export async function completeCompetitorModules(draft: CompetitorReviewDraft, assignments: {sheet:string;row:number;module:string}[], research?: {name:string;hash:string;base64:string}) {
  const d=await getDb();
  if(!draft.importedReviewId)throw new Error('请先确认导入，未入库草稿可直接修改');
  if(research){
    const book=await readCompetitorWorkbook(new File([Uint8Array.from(atob(research.base64),c=>c.charCodeAt(0))],research.name));
    if(book.hash!==research.hash || JSON.stringify(book.sheets.flatMap(s=>readCompetitorModules(s.rows,draft)))!==JSON.stringify(assignments))throw new Error('研发原文件与补充内容不一致');
  }
  await invoke('create_database_backup',{description:`竞品研发模块补充前 · #${draft.competitorId}`});
  await d.execute('BEGIN');
  try{
    const prior=await getCompetitorReviewDraft(draft.competitorId),before=await getCompetitorBOMs(draft.competitorId);
    if(prior?.revision!==draft.revision || competitorBOMFingerprint(before)!==draft.expectedBOM)throw new Error('竞品 BOM 或草稿已变化，请重新继续审核');
    const source=await getCompetitorImportReview(draft.competitorId,draft.importedReviewId);
    if(source.source_file_hash!==draft.workbook.hash)throw new Error('原稿不一致');
    const seen=new Set<string>();let changed=0;
    for(const a of assignments){
      const key=`${a.sheet}:${a.row}`,line=source.review.lines.find((l:any)=>l.review_id===key);
      const rows=before.filter(r=>r.source_review_id===draft.importedReviewId && r.source_sheet===a.sheet && r.source_row===a.row);
      if(!line || rows.length!==1 || !a.module?.trim() || a.module===PENDING_MODULE || seen.has(key))throw new Error('研发行标识或模块无效/重复');
      seen.add(key);const row=rows[0];
      if(row.part_name!==line.raw_name.trim() || row.part_model!==(line.raw_model || '') || row.part_specs!==(line.raw_specs || ''))throw new Error('器件身份已变化，请重新核对');
      if(row.module_name && row.module_name!==PENDING_MODULE)continue;
      await d.execute('UPDATE competitor_boms SET module_name=?,module_origin=? WHERE id=?',[a.module.trim(),research?`研发清单 · ${research.name}`:'人工研发归属回填',row.id]);changed++;
    }
    if(!changed)throw new Error('没有待补模块；已确认归属保持原值');
    const rows=await getCompetitorBOMs(draft.competitorId);
    const next={...prior!,lines:prior!.lines.map(l=>{const row=rows.find(r=>r.source_review_id===draft.importedReviewId && r.source_sheet===l.source_sheet && r.source_row===l.source_row);return row?{...l,module_name:row.module_name,module_origin:row.module_origin}:l;}),expectedBOM:competitorBOMFingerprint(rows),revision:crypto.randomUUID(),savedAt:localNow()};
    await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`competitor_review_draft:${draft.competitorId}`,JSON.stringify(next)]);
    // Add an immutable supplement receipt; earlier source/review snapshots stay unchanged.
    await d.execute('INSERT INTO competitor_import_reviews(competitor_id,source_file_name,source_file_hash,source_file_base64,review_json) VALUES(?,?,?,?,?)',[draft.competitorId,`研发补充 · ${research?.name || draft.workbook.name}`,research?.hash || draft.workbook.hash,research?.base64 || draft.workbook.base64,JSON.stringify({...next,workbook:{...next.workbook,base64:''},supplement:true,assignments,researchName:research?.name || ''})]);
    await d.execute('COMMIT');return {draft:next,changed};
  }catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
}

export async function getCompetitorModuleMap(competitorId: number, projectId: number) {
  const row=(await (await getDb()).select<any[]>('SELECT value FROM settings WHERE key=?',[`competitor_module_map:${competitorId}:${projectId}`]))[0];
  return row?JSON.parse(row.value):{mapping:{},basisConfirmed:false,revision:''};
}
export async function saveCompetitorModuleMap(competitorId: number, projectId: number, mapping: Record<string,string>, basisConfirmed: boolean, expectedRevision: string, skuCode = '', aiActionId?: string) {
  const {getProjectBOMs,getProject,getSkus,getSkuDiffs}=await import('./projects');
  const base=await getProjectBOMs(projectId),their=await getCompetitorBOMs(competitorId);let own=base;
  const project=await getProject(projectId);
  const competitor=await getCompetitor(competitorId);
  if(!project || !competitor)throw new Error('项目或竞品不存在');
  let skuFingerprint='';
  if(skuCode){const matches=(await getSkus(projectId)).filter(s=>s.sku_code===skuCode);if(matches.length!==1)throw new Error('SKU 不存在或不唯一');const diffs=await getSkuDiffs(matches[0].id);skuFingerprint=JSON.stringify({diffs,specs:matches[0].spec_desc || ''});own=(await import('../skuCalc')).effectiveSkuBom(base,diffs,matches[0]);}
  for(const [source,target] of Object.entries(mapping)){
    if(source===PENDING_MODULE || !their.some(r=>r.module_name===source) || target===PENDING_MODULE || !own.some(r=>r.module_name===target))throw new Error('请选择两边实际存在且已确认的模块');
  }
  await invoke('create_database_backup',{description:`竞品与项目模块对应前 · #${competitorId} / #${projectId}`,aiActionId});
  const d=await getDb();await d.execute('BEGIN');
  try{
    const before=await getCompetitorModuleMap(competitorId,projectId);
    if(before.revision!==expectedRevision)throw new Error('模块对应已变化，请重新打开');
    if(competitorBOMFingerprint(await getProjectBOMs(projectId))!==competitorBOMFingerprint(base) || competitorBOMFingerprint(await getCompetitorBOMs(competitorId))!==competitorBOMFingerprint(their))throw new Error('BOM 已变化，请重新核对');
    const next={mapping,basisConfirmed,revision:crypto.randomUUID(),ownFingerprint:competitorBOMFingerprint(base),theirFingerprint:competitorBOMFingerprint(their),productSpecs:JSON.stringify([project.category,project.category_specs,project.specs]),competitorSpecs:JSON.stringify([competitor.category,competitor.screen_size,competitor.resolution,competitor.refresh_rate,competitor.panel_type,competitor.specs]),skuCode,skuFingerprint};
    if(skuCode){const current=(await getSkus(projectId)).filter(s=>s.sku_code===skuCode);if(current.length!==1 || JSON.stringify({diffs:await getSkuDiffs(current[0].id),specs:current[0].spec_desc || ''})!==skuFingerprint)throw new Error('SKU 依据已变化，请重新核对');}
    const currentProject=await getProject(projectId),currentCompetitor=await getCompetitor(competitorId);
    if(JSON.stringify([currentProject?.category,currentProject?.category_specs,currentProject?.specs])!==next.productSpecs || JSON.stringify([currentCompetitor?.category,currentCompetitor?.screen_size,currentCompetitor?.resolution,currentCompetitor?.refresh_rate,currentCompetitor?.panel_type,currentCompetitor?.specs])!==next.competitorSpecs)throw new Error('产品规格已变化，请重新核对');
    await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`competitor_module_map:${competitorId}:${projectId}`,JSON.stringify(next)]);
    if(JSON.stringify(await getCompetitorModuleMap(competitorId,projectId))!==JSON.stringify(next))throw new Error('模块对应保存读回不一致，修改已回滚');
    await logDataChange({entityType:'competitor',entityId:competitorId,projectId,fieldKey:'module_map',fieldLabel:'竞品模块对应',oldValue:JSON.stringify(before),newValue:JSON.stringify(next),source:'competitor_module_review'});
    await d.execute('COMMIT');
    if(typeof window!=='undefined'){window.dispatchEvent(new Event('costhub-competitor-updated'));window.dispatchEvent(new Event('costhub-data-safety-updated'));}
    return next;
  }catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
}

export async function compareProjectCompetitor(projectId: number, competitorId: number, skuCode = '') {
  const {getProject,getProjectBOMs,getSkus,getSkuDiffs}=await import('./projects');
  const {calcSkuCost,effectiveSkuBom}=await import('../skuCalc');
  const {sumBomCostStrict}=await import('../ai/contracts');
  const project=await getProject(projectId),competitor=await getCompetitor(competitorId);
  if(!project || !competitor)throw new Error('项目或竞品不存在');
  let own=await getProjectBOMs(projectId);
  const ownFingerprint=competitorBOMFingerprint(own);let skuFingerprint='';
  if(skuCode){
    const skus=(await getSkus(projectId)).filter(s=>s.sku_code===skuCode);
    if(skus.length!==1)throw new Error('SKU 不存在或不唯一');
    const diffs=await getSkuDiffs(skus[0].id),check=calcSkuCost(own,diffs,sumBomCostStrict(own).total,skus[0]);
    skuFingerprint=JSON.stringify({diffs,specs:skus[0].spec_desc || ''});
    if(!check.planned && check.issues.length)throw new Error(check.issues.join('；'));
    own=effectiveSkuBom(own,diffs,skus[0]);
  }
  const their=await getCompetitorBOMs(competitorId),map=await getCompetitorModuleMap(competitorId,projectId);
  const sameCategory=!!project.category && project.category.toLowerCase()===String(competitor.category || '').toLowerCase() && project.category!=='未分类';
  const currentBasis=map.basisConfirmed && map.competitorSpecs===JSON.stringify([competitor.category,competitor.screen_size,competitor.resolution,competitor.refresh_rate,competitor.panel_type,competitor.specs]) && map.ownFingerprint===ownFingerprint && map.theirFingerprint===competitorBOMFingerprint(their) && map.productSpecs===JSON.stringify([project.category,project.category_specs,project.specs]) && map.skuCode===skuCode && map.skuFingerprint===skuFingerprint;
  return {...competitorComparison(own,their,map.mapping,currentBasis && sameCategory),basisStale:!!map.basisConfirmed && !currentBasis,project:{id:project.id,code:project.code,skuCode,category:project.category,specs:[project.category_specs,project.specs].filter(Boolean).join(' / ')},competitor:{id:competitor.id,brand:competitor.brand,model:competitor.model,category:competitor.category,specs:competitor.specs},sameCategory,mapping:map.mapping};
}


export async function getCompetitorParts() { return (await getDb()).select<any[]>('SELECT * FROM competitor_parts ORDER BY main_category, category, name'); }


export async function saveCompetitorPart(data: any) {
  const d = await getDb();
  if (data.id) { await d.execute('UPDATE competitor_parts SET main_category=?,sub_category=?,category=?,name=?,model=?,cost=?,specs=?,remark=?,updated_at=datetime(\'now\',\'localtime\') WHERE id=?', [data.main_category || '硬件类', data.sub_category || '', data.category, data.name, data.model, data.cost || 0, data.specs || '', data.remark || '', data.id]); return data.id; }
  else { const r = await d.execute('INSERT INTO competitor_parts (main_category,sub_category,category,name,model,cost,specs,remark) VALUES (?,?,?,?,?,?,?,?)', [data.main_category || '硬件类', data.sub_category || '', data.category, data.name, data.model, data.cost || 0, data.specs || '', data.remark || '']); return r.lastInsertId; }
}


export async function deleteCompetitorPart(id: number) { await (await getDb()).execute('DELETE FROM competitor_parts WHERE id = ?', [id]); }



// ==================== Product Features & Scores (Radar) ====================
// type: 不传=全部；'custom'=用户自定义（旧对比雷达）；'radar'=竞争力雷达固定五维
export async function getFeatures(type?: string) {
  if (type) return (await getDb()).select<any[]>('SELECT * FROM product_features WHERE type = ? ORDER BY id', [type]);
  return (await getDb()).select<any[]>('SELECT * FROM product_features ORDER BY id');
}


export async function saveFeature(data: any) {
  const d = await getDb();
  if (data.id) { await d.execute('UPDATE product_features SET name=?, weight=? WHERE id=?', [data.name, data.weight || 1, data.id]); return data.id; }
  else { const r = await d.execute('INSERT INTO product_features (name, weight) VALUES (?,?)', [data.name, data.weight || 1]); return r.lastInsertId; }
}


export async function deleteFeature(id: number) { await (await getDb()).execute('DELETE FROM product_features WHERE id = ?', [id]); }


export async function getScores(refType: string, refId: number) {
  const d = await getDb();
  const scores = await d.select<any[]>('SELECT * FROM product_scores WHERE ref_type = ? AND ref_id = ?', [refType, refId]);
  const map: Record<number, number> = {};
  scores.forEach(s => { map[s.feature_id] = s.score; });
  return map;
}


export async function saveScore(refType: string, refId: number, featureId: number, score: number | null) {
  const d = await getDb();
  const existing = await d.select<any[]>('SELECT id FROM product_scores WHERE ref_type = ? AND ref_id = ? AND feature_id = ?', [refType, refId, featureId]);
  if (score === null) { if (existing[0]) await d.execute('DELETE FROM product_scores WHERE id=?', [existing[0].id]); return; }
  if (existing.length > 0) {
    await d.execute('UPDATE product_scores SET score = ? WHERE id = ?', [score, existing[0].id]);
  } else {
    await d.execute('INSERT INTO product_scores (ref_type, ref_id, feature_id, score) VALUES (?,?,?,?)', [refType, refId, featureId, score]);
  }
}


export async function getAllScoresForRefs(refType: string, refIds: number[]) {
  const d = await getDb();
  if (refIds.length === 0) return {} as Record<number, Record<number, number>>;
  const scores = await d.select<any[]>(`SELECT * FROM product_scores WHERE ref_type = ? AND ref_id IN (${refIds.map(() => '?').join(',')})`, [refType, ...refIds]);
  const result: Record<number, Record<number, number>> = {};
  scores.forEach(s => {
    if (!result[s.ref_id]) result[s.ref_id] = {};
    result[s.ref_id][s.feature_id] = s.score;
  });
  return result;
}



// ==================== 模块-特性关联（竞争力雷达）====================
// 模块名 → 特性（多对多，同名模块全局一致）；模块名以 project_boms 为准（与模块库单一数据源一致）
// 返回 [{ name, total }]：所有出现过且未删除的模块名，按 BOM 成本聚合降序（先配置成本高的）
export async function getModuleNames() {
  return (await getDb()).select<any[]>(`SELECT pb.module_name as name,
    SUM((CASE WHEN pb.part_cost > 0 THEN pb.part_cost ELSE p.cost END) * pb.quantity) as total
    FROM project_boms pb LEFT JOIN parts p ON pb.part_id = p.id
    WHERE pb.is_deleted = 0 AND pb.module_name != ''
    GROUP BY pb.module_name ORDER BY total DESC`);
}


// 全量关联：{ module_name: feature_id[] }
export async function getModuleFeatureLinks() {
  const rows = await (await getDb()).select<any[]>('SELECT module_name, feature_id FROM module_feature_links');
  const map: Record<string, number[]> = {};
  rows.forEach((r: any) => { (map[r.module_name] = map[r.module_name] || []).push(r.feature_id); });
  return map;
}


// 保存某模块的关联（先删后插，featureIds 传空数组 = 清空该模块关联）
export async function setModuleFeatureLinks(moduleName: string, featureIds: number[]) {
  const d = await getDb();
  await d.execute('DELETE FROM module_feature_links WHERE module_name = ?', [moduleName]);
  for (const fid of featureIds) {
    await d.execute('INSERT INTO module_feature_links (module_name, feature_id) VALUES (?,?)', [moduleName, fid]);
  }
}

// 成本长城配置按项目保存：全局 radar 五维只作为新项目的默认模板。
export async function getProjectCompetitiveDimensions(projectId: number) {
  const d = await getDb();
  let rows = await d.select<any[]>(`SELECT d.id, d.feature_id, d.name, d.sort_order, d.enabled
    FROM project_competitive_dimensions d
    WHERE d.project_id = ? ORDER BY d.sort_order, d.id`, [projectId]);
  if (rows.length === 0) {
    const defaults = await d.select<any[]>(`SELECT id as feature_id, name
      FROM product_features WHERE type = 'radar' AND COALESCE(project_id, 0) = 0 ORDER BY id`);
    for (const feature of defaults) {
      await d.execute(`INSERT OR IGNORE INTO project_competitive_dimensions
        (project_id, feature_id, name, sort_order, enabled) VALUES (?,?,?,?,1)`,
        [projectId, feature.feature_id, feature.name, feature.feature_id]);
    }
    rows = await d.select<any[]>(`SELECT id, feature_id, name, sort_order, enabled
      FROM project_competitive_dimensions WHERE project_id = ? ORDER BY sort_order, id`, [projectId]);
  }
  return rows;
}

export async function updateProjectCompetitiveDimension(projectId: number, featureId: number, name: string, enabled = 1) {
  const label = name.trim();
  if (!label) throw new Error('维度名称不能为空');
  await (await getDb()).execute(`UPDATE project_competitive_dimensions
    SET name = ?, enabled = ? WHERE project_id = ? AND feature_id = ?`, [label, enabled ? 1 : 0, projectId, featureId]);
}

export async function createProjectCompetitiveDimension(projectId: number, name: string) {
  const label = name.trim();
  if (!label) throw new Error('维度名称不能为空');
  const d = await getDb();
  const next = await d.select<any[]>(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_sort
    FROM project_competitive_dimensions WHERE project_id = ?`, [projectId]);
  const sortOrder = Number(next[0]?.next_sort || 1);
  const feature = await d.execute(`INSERT INTO product_features (name, weight, type, project_id)
    VALUES (?, 1.0, 'radar_project', ?)`, [label, projectId]);
  await d.execute(`INSERT INTO project_competitive_dimensions
    (project_id, feature_id, name, sort_order, enabled) VALUES (?,?,?,?,1)`,
    [projectId, feature.lastInsertId, label, sortOrder]);
  return feature.lastInsertId;
}

// 项目级模块映射不改写旧的全局配置，空数组表示明确清空该模块。
export async function getProjectModuleFeatureLinks(projectId: number) {
  const rows = await (await getDb()).select<any[]>(`SELECT module_name, feature_id
    FROM project_module_feature_links WHERE project_id = ?`, [projectId]);
  const map: Record<string, number[]> = {};
  rows.forEach((row: any) => { (map[row.module_name] = map[row.module_name] || []).push(row.feature_id); });
  return map;
}

export async function setProjectModuleFeatureLinks(projectId: number, moduleName: string, featureIds: number[]) {
  const d = await getDb();
  await d.execute('DELETE FROM project_module_feature_links WHERE project_id = ? AND module_name = ?', [projectId, moduleName]);
  for (const featureId of featureIds) {
    await d.execute(`INSERT OR IGNORE INTO project_module_feature_links
      (project_id, module_name, feature_id) VALUES (?,?,?)`, [projectId, moduleName, featureId]);
  }
}
