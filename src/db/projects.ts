import { formatMoney } from '../formatMoney';
// 由 _tools/split-db.mjs 自动生成（db.ts 按域拆分）
// 手工修改请改对应域文件；新增函数请更新 _tools/split-db.mjs 的 DOMAINS 映射

import { invoke } from '@tauri-apps/api/core';
import { getDb, isDataLocked, logDataChange, sha256 } from './core';
import { priceDate } from '../priceDate';
import { sumBomCostStrict } from '../ai/contracts';
import { effectiveSkuBom, buildSkuBom, skuModuleSummaries } from '../skuCalc';
import { resolveQuotePrice, quoteTermsIssues, quoteTermsLabel, quoteTermsKey } from '../tenderQuote';
import { savingDetail, savingAmounts, validateSaving, comparableMeasurePrices } from '../savingConfirmation';
import { ensureArchitectureData, getCategorySpecFields, saveProjectSpecValues } from './architecture';
import { measureAnnualSync, type MeasureAnnualSync } from '../productionSavingInsight';
import { costWithPlatformFee, platformFeeBasis, validPlatformFeeRate } from '../platformFee';

// 规格值与项目一同读取；保留原始文本，不从名称或备注推断结构化规格。
const PROJECT_SPEC_SUMMARY = `(SELECT group_concat(spec_label, ' / ') FROM
  (SELECT f.field_label || CASE WHEN f.unit<>'' THEN '（'||f.unit||'）' ELSE '' END || '：' || v.value_text AS spec_label
   FROM project_spec_values v JOIN category_spec_fields f ON f.id=v.field_id
   WHERE v.project_id=projects.id AND f.category_name=projects.category COLLATE NOCASE AND f.active=1 AND trim(v.value_text)<>''
     AND (projects.category<>'显示器' OR f.field_key NOT IN ('screen_size','resolution','refresh_rate','panel_type'))
   ORDER BY f.sort_order,f.id)) AS category_specs,(SELECT value FROM settings WHERE key='project_bid_quote:'||projects.id) AS bid_quote_json`;

function withCurrentQuote(row:any) {
  let current:any=null;try{current=JSON.parse(row.bid_quote_json || 'null');}catch{}
  const valid=current && typeof current.price==='number' && Number.isFinite(current.price) && current.price>=0 && Number.isSafeInteger(current.batchId) && current.batchId>0 && typeof current.supplier==='string';
  return {...row,current_quote:valid?current:null};
}



// ==================== Projects ====================
export async function getProjects(status = '', projectType = '', category = '') {
  const d = await getDb(); let q = `SELECT projects.*, ${PROJECT_SPEC_SUMMARY} FROM projects WHERE 1=1`; const p: any[] = [];
  if (status) { q += ' AND status = ?'; p.push(status); }
  if (projectType) { q += ' AND project_type = ?'; p.push(projectType); }
  if (category) { q += ' AND category = ?'; p.push(category); }
  q += ' AND COALESCE(is_deleted, 0) = 0 ORDER BY COALESCE(sort_order, 0), created_at DESC';
  return (await d.select<any[]>(q, p)).map(withCurrentQuote);
}


export async function getProject(id: number) { const r = await (await getDb()).select<any[]>(`SELECT projects.*, ${PROJECT_SPEC_SUMMARY} FROM projects WHERE id = ? AND COALESCE(is_deleted, 0) = 0`, [id]); return r[0] ? withCurrentQuote(r[0]) : null; }


export async function saveProjectQuoteDate(projectId: number, value: string) {
  const date = priceDate(value);
  const project = await getProject(projectId);
  if (!project) throw new Error('项目不存在');
  await (await getDb()).execute('UPDATE projects SET quote_date=? WHERE id=?', [date, projectId]);
  await logDataChange({ entityType: 'project', entityId: projectId, projectId, fieldKey: 'quote_date', fieldLabel: '整机报价日期', oldValue: project.quote_date || '', newValue: date, source: 'quote_review' });
}

export interface ProjectSkuPlan { sku_code: string; sku_name?: string; spec_desc?: string; target_cost?: number | null; }
export function validateSkuPlans(plans: ProjectSkuPlan[]) {
  if (!Array.isArray(plans) || plans.length > 100) throw new Error('请填写有效 SKU 配置，最多 100 个');
  const keys = new Set<string>();
  return plans.map((plan, index) => {
    if(!plan || typeof plan!=='object' || Array.isArray(plan) || ['sku_code','sku_name','spec_desc'].some(key=>plan[key as keyof ProjectSkuPlan]!=null && typeof plan[key as keyof ProjectSkuPlan]!=='string') || Object.keys(plan).some(key=>!['sku_code','sku_name','spec_desc','target_cost'].includes(key)))throw new Error(`第 ${index+1} 个 SKU 字段无效，请填写代号、名称、规格和目标成本`);
    const code = plan.sku_code?.trim(), name = (plan.sku_name || code || '').trim(), specs = (plan.spec_desc || '').trim();
    if (!code || code.length > 160 || name.length > 160 || specs.length > 2000) throw new Error(`第 ${index + 1} 个 SKU：请填写代号，核对名称和规格长度`);
    const key = code.toLowerCase(); if (keys.has(key)) throw new Error(`SKU 代号「${code}」重复，请区分配置`); keys.add(key);
    const target = plan.target_cost ?? null;
    if (target !== null && (typeof target !== 'number' || !Number.isFinite(target) || target < 0)) throw new Error(`SKU「${code}」目标成本无效，未知可留空`);
    return { sku_code: code, sku_name: name, spec_desc: specs, target_cost: target };
  });
}

export async function saveProject(data: any, specValues?: Array<{ fieldId: number; value: unknown }>, plan?: { skus: ProjectSkuPlan[]; aiActionId?: string }) {
  const initialSkus = plan ? validateSkuPlans(plan.skus) : [];
  if (data.id && initialSkus.length) throw new Error('已有项目请在 SKU 配置中添加，避免重复创建');
  if (initialSkus.length) await invoke('create_database_backup', { description: `项目与 SKU 规划保存前 · ${data.code}`, aiActionId: plan?.aiActionId });
  if (specValues) await ensureArchitectureData();
  const d = await getDb();
  const previousCategory = data.id ? (await getProject(data.id))?.category || '未分类' : '';
  const transactional = !!specValues || initialSkus.length > 0;
  if (transactional) await d.execute('BEGIN');
  try {
  const category = data.category || '未分类';
  const feeRate = (await getCategoryPlatformFeeRate(category)) ?? validPlatformFeeRate(data.platform_fee_rate);
  if (data.expectedPlatformFeeRate !== undefined && data.expectedPlatformFeeRate !== feeRate) throw new Error('品类平台分摊费已变化，请重新读取后审核项目修改');
  let id = Number(data.id || 0);
  if (id && specValues) {
    const current = await getProject(id);
    if (current?.category === '显示器' && data.category !== '显示器') {
      // 切换品类前保留显示器规格，返回该品类时仍可恢复原值。
      const fields = await getCategorySpecFields('显示器');
      await saveProjectSpecValues(id, fields.filter(field => ['screen_size', 'resolution', 'refresh_rate', 'panel_type'].includes(field.field_key)).map(field => ({ fieldId: Number(field.id), value: current[field.field_key] })), true);
    }
  }
  if (data.id) {
    await d.execute(`UPDATE projects SET code=?,name=?,project_type=?,stage=?,tier=?,status=?,category=?,screen_size=?,resolution=?,refresh_rate=?,panel_type=?,specs=?,target_price=?,financial_target_cost=?,charter_assumptions=?,reference_project_id=?,platform_fee_rate=?,profit_rate=?,image=? WHERE id=?`,
      [data.code, data.name, data.project_type || '在研', data.stage || 'Charter', data.tier, data.status, category, data.screen_size || '', data.resolution || '', data.refresh_rate || '', data.panel_type || '', data.specs || '', data.target_price || 0, data.financial_target_cost || 0, data.charter_assumptions || '', data.reference_project_id || 0, feeRate, data.profit_rate || 0, data.image || '', data.id]);
  } else {
    const r = await d.execute(`INSERT INTO projects (code,name,project_type,stage,tier,status,category,screen_size,resolution,refresh_rate,panel_type,specs,target_price,financial_target_cost,charter_assumptions,reference_project_id,platform_fee_rate,profit_rate,image) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [data.code, data.name, data.project_type || '在研', data.stage || 'Charter', data.tier, data.status, category, data.screen_size || '', data.resolution || '', data.refresh_rate || '', data.panel_type || '', data.specs || '', data.target_price || 0, data.financial_target_cost || 0, data.charter_assumptions || '', data.reference_project_id || 0, feeRate, data.profit_rate || 0, data.image || '']);
    id = Number(r.lastInsertId);
  }
  await d.execute('INSERT OR IGNORE INTO product_categories (name, sort_order) VALUES (?,0)', [category]);
  if (specValues) {
    await saveProjectSpecValues(id, specValues, true);
  }
  for (const sku of initialSkus) {
    const saved = await d.execute('INSERT INTO project_skus(project_id,sku_code,sku_name,spec_desc) VALUES(?,?,?,?)', [id,sku.sku_code,sku.sku_name,sku.spec_desc]);
    await d.execute('INSERT INTO settings(key,value) VALUES(?,?)', [`sku_current_source:${saved.lastInsertId}`,JSON.stringify({ kind:'plan', bomState:'planned', targetCost:sku.target_cost })]);
    await logDataChange({entityType:'sku',entityId:Number(saved.lastInsertId),projectId:id,fieldKey:'planning',fieldLabel:'SKU 规格与目标，BOM 待录入',oldValue:null,newValue:JSON.stringify(sku),source:'project_plan'});
  }
  if(initialSkus.length){
    const actual=await getSkus(id);
    if(JSON.stringify(actual.map(sku=>({sku_code:sku.sku_code,sku_name:sku.sku_name,spec_desc:sku.spec_desc,target_cost:sku.target_cost})))!==JSON.stringify(initialSkus) || actual.some(sku=>sku.bom_state!=='planned'))throw new Error('SKU 规划保存读回不一致，本次项目与配置已回滚，请核对高亮的配置资料');
  }
  if(initialSkus.length && isDataLocked())throw new Error('登录状态已变化，项目与 SKU 未保存');
  if (transactional) await d.execute('COMMIT');
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('costhub-project-saved', {detail:{projectId:id,categories:[previousCategory,category].filter(Boolean)}}));
  return id;
  } catch (error) {
    if (transactional) await d.execute('ROLLBACK');
    throw error;
  }
}


export async function deleteProject(id: number) { const project = await getProject(id); await (await getDb()).execute('UPDATE projects SET is_deleted = 1 WHERE id = ?', [id]); if(typeof window !== 'undefined' && project) window.dispatchEvent(new CustomEvent('costhub-project-saved',{detail:{projectId:id,categories:[project.category || '未分类']}})); }

export async function setProjectReference(projectId: number, referenceProjectId: number) { await (await getDb()).execute('UPDATE projects SET reference_project_id=? WHERE id=?', [referenceProjectId || 0, projectId]); }



// ==================== 产品品类（可编辑） ====================
export async function getProductCategories() {
  return (await getDb()).select<any[]>('SELECT * FROM product_categories ORDER BY sort_order, id');
}

export async function getCategoryPlatformFeeRate(category: string): Promise<number | null> {
  const [row] = await (await getDb()).select<any[]>('SELECT platform_fee_rate FROM product_categories WHERE name=?', [category]);
  return row?.platform_fee_rate == null ? null : validPlatformFeeRate(row.platform_fee_rate);
}

export async function getPlatformFeeContext() {
  if (isDataLocked()) throw new Error('请先登录再管理平台分摊费');
  const d = await getDb();
  const [categories, projects] = await Promise.all([getProductCategories(), d.select<any[]>("SELECT id,code,name,category,platform_fee_rate FROM projects WHERE COALESCE(is_deleted,0)=0 ORDER BY id")]);
  return { categories, projects };
}

export async function saveCategoryPlatformFees(categoryIds: number[], rate: number, expectedBasis: string, aiActionId?: string) {
  if (isDataLocked()) throw new Error('请先登录再保存平台分摊费');
  if (typeof rate !== 'number') throw new Error('请输入平台分摊费率，0% 也须明确填写');
  validPlatformFeeRate(rate);
  const ids = [...new Set(categoryIds)];
  if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('请至少选择一个有效品类');
  const context = await getPlatformFeeContext();
  const chosen = context.categories.filter(c => ids.includes(Number(c.id)));
  if (chosen.length !== ids.length || platformFeeBasis(context.categories, context.projects, ids) !== expectedBasis) throw new Error('品类或项目分摊费已变化，请刷新预览后再保存；输入仍保留');
  const names = new Set(chosen.map(c => c.name));
  const affected = context.projects.filter(p => names.has(p.category || '未分类'));
  if (chosen.every(c => c.platform_fee_rate === rate) && affected.every(p => p.platform_fee_rate === rate)) return { categories: 0, projects: 0 };
  await invoke('create_database_backup', { description: `按品类设置平台分摊费 ${rate}%：${chosen.map(c => c.name).join('、')}`, aiActionId });
  if (isDataLocked()) throw new Error('登录状态已变化，请重新登录后保存');
  const d = await getDb();
  await d.execute('BEGIN IMMEDIATE');
  try {
    const current = await getPlatformFeeContext();
    if (platformFeeBasis(current.categories, current.projects, ids) !== expectedBasis) throw new Error('品类或项目分摊费已变化，请刷新预览后再保存；输入仍保留');
    let categoryCount = 0, projectCount = 0;
    for (const cat of chosen) {
      if (cat.platform_fee_rate === rate) continue;
      await d.execute('UPDATE product_categories SET platform_fee_rate=? WHERE id=?', [rate, cat.id]);
      await logDataChange({ entityType: 'product_category', entityId: cat.id, fieldKey: 'platform_fee_rate', fieldLabel: `${cat.name}平台分摊费率(%)`, oldValue: cat.platform_fee_rate, newValue: rate, source: 'category_platform_fee' });
      categoryCount++;
    }
    for (const project of affected) {
      if (project.platform_fee_rate === rate) continue;
      await d.execute('UPDATE projects SET platform_fee_rate=? WHERE id=?', [rate, project.id]);
      await logDataChange({ entityType: 'project', entityId: project.id, projectId: project.id, fieldKey: 'platform_fee_rate', fieldLabel: '平台分摊费率(%)', oldValue: project.platform_fee_rate, newValue: rate, source: 'category_platform_fee' });
      await recordProjectCostSnapshot(project.id, 'platform_fee_change', `按${project.category || '未分类'}品类统一设置平台分摊费 ${rate}%`);
      projectCount++;
    }
    const readback = await getPlatformFeeContext();
    const updated = { categories: current.categories.map(c => ids.includes(Number(c.id)) ? { ...c, platform_fee_rate: rate } : c), projects: current.projects.map(p => names.has(p.category || '未分类') ? { ...p, platform_fee_rate: rate } : p) };
    if (platformFeeBasis(readback.categories, readback.projects, ids) !== platformFeeBasis(updated.categories, updated.projects, ids)) {
      const differences = [...chosen.map(c => { const actual=readback.categories.find(r=>r.id===c.id);return actual?.name===c.name && actual.platform_fee_rate===rate ? '' : `品类「${c.name}」：审核 ${rate}%，读回 ${actual?.platform_fee_rate ?? '缺失'}%`; }),
        ...affected.map(p => { const actual=readback.projects.find(r=>r.id===p.id);return actual?.category===p.category && actual.platform_fee_rate===rate ? '' : `项目「${p.code}」：审核 ${rate}%，读回 ${actual?.platform_fee_rate ?? '缺失'}%，品类 ${actual?.category ?? '缺失'}`; })].filter(Boolean);
      throw new Error(`平台分摊费保存读回不一致，修改已回滚：${differences.slice(0,12).join('；') || '品类或项目列表改变'}。请刷新预览核对后重试；审核值正确时需排查保存程序。`);
    }
    await d.execute('COMMIT');
    if(projectCount && typeof window!=='undefined')window.dispatchEvent(new CustomEvent('costhub-category-platform-fees-updated',{detail:{projectIds:affected.filter(p=>p.platform_fee_rate!==rate).map(p=>p.id)}}));
    return { categories: categoryCount, projects: projectCount };
  } catch (error) { await d.execute('ROLLBACK'); throw error; }
}


export async function saveProductCategory(data: any) {
  const d = await getDb();
  if (data.id) {
    await d.execute('UPDATE product_categories SET name=?, sort_order=? WHERE id=?', [data.name, data.sort_order || 0, data.id]);
    return data.id;
  } else {
    const r = await d.execute('INSERT INTO product_categories (name, sort_order) VALUES (?,?)', [data.name, data.sort_order || 0]);
    return r.lastInsertId;
  }
}


export async function deleteProductCategory(id: number) {
  if (isDataLocked()) throw new Error('请先登录再删除品类');
  const d = await getDb();
  const [cat] = await d.select<any[]>('SELECT name FROM product_categories WHERE id=?', [id]);
  if (!cat) return;
  if (cat.name === '未分类') throw new Error('未分类是兜底品类，不能删除');
  await invoke('create_database_backup', { description: `删除品类 ${cat.name}，项目归回未分类` });
  await d.execute('BEGIN IMMEDIATE');
  try {
    const [current] = await d.select<any[]>('SELECT name FROM product_categories WHERE id=?', [id]);
    if (current?.name !== cat.name) throw new Error('品类已变化，请重新读取后删除');
    const rate = await getCategoryPlatformFeeRate('未分类');
    const projects = await d.select<any[]>('SELECT id,platform_fee_rate FROM projects WHERE category=? AND COALESCE(is_deleted,0)=0', [cat.name]);
    await d.execute("UPDATE projects SET category='未分类' WHERE category=?", [cat.name]);
    if (rate != null) for (const p of projects) {
      await d.execute('UPDATE projects SET platform_fee_rate=? WHERE id=?', [rate, p.id]);
      await logDataChange({ entityType:'project',entityId:p.id,projectId:p.id,fieldKey:'platform_fee_rate',fieldLabel:'平台分摊费率(%)',oldValue:p.platform_fee_rate,newValue:rate,source:'category_platform_fee' });
      await recordProjectCostSnapshot(p.id,'platform_fee_change','品类归回未分类，沿用该品类平台分摊费');
    }
    await d.execute("UPDATE competitors SET category='未分类' WHERE category=?", [cat.name]);
    await d.execute('DELETE FROM product_categories WHERE id=?', [id]);
    await d.execute('COMMIT');
  } catch (error) { await d.execute('ROLLBACK'); throw error; }
}


export async function ensureDefaultCategories() {
  const d = await getDb();
  const existing = await d.select<{ name: string }[]>('SELECT name FROM product_categories');
  const names = existing.map(e => e.name);
  // 只保证"未分类"兜底存在，其余品类由用户自行创建
  if (!names.includes('未分类')) {
    await d.execute('INSERT INTO product_categories (name, sort_order) VALUES (?,?)', ['未分类', 0]);
  }
}


export async function copyProject(id: number, newCode: string, newName: string) {
  const d = await getDb(); const src = await d.select<any[]>('SELECT * FROM projects WHERE id = ? AND COALESCE(is_deleted, 0) = 0', [id]);
  if (!src[0]) return 0;
  await d.execute('BEGIN');
  try {
  const feeRate = (await getCategoryPlatformFeeRate(src[0].category || '未分类')) ?? validPlatformFeeRate(src[0].platform_fee_rate);
  const r = await d.execute(`INSERT INTO projects (code,name,project_type,stage,tier,status,category,screen_size,resolution,refresh_rate,panel_type,specs,target_price,financial_target_cost,charter_assumptions,reference_project_id,platform_fee_rate,profit_rate) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [newCode, newName, '在研', 'Charter', src[0].tier, '进行中', src[0].category || '未分类', src[0].screen_size, src[0].resolution, src[0].refresh_rate, src[0].panel_type, src[0].specs || '', src[0].target_price || 0, src[0].financial_target_cost || 0, src[0].charter_assumptions || '', 0, feeRate, src[0].profit_rate]);
  await d.execute('INSERT INTO project_spec_values (project_id,field_id,value_text) SELECT ?,field_id,value_text FROM project_spec_values WHERE project_id=?', [r.lastInsertId, id]);
  const boms = await d.select<any[]>('SELECT * FROM project_boms WHERE project_id = ? AND COALESCE(is_deleted, 0) = 0', [id]);
  for (const b of boms) {
    // 复制完整快照列（名称/型号/单价/分类/标记），保证复制项目与源项目显示一致
    await d.execute('INSERT INTO project_boms (project_id, part_id, module_name, quantity, remark, part_name, part_model, part_cost, price_state, main_category, sub_category, is_module_item, ref_project_id, is_reference, reference_remark, custom_data) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [r.lastInsertId, b.part_id, b.module_name, b.quantity, b.remark || '', b.part_name || '', b.part_model || '', b.part_cost ?? 0, b.price_state || (b.part_cost == null ? 'unknown' : 'confirmed'), b.main_category || '', b.sub_category || '', b.is_module_item || 0, b.ref_project_id || 0, b.is_reference || 0, b.reference_remark || '', b.custom_data || '{}']);
  }
  const customColumns = await d.select<any[]>('SELECT field_key, title, data_type, sort_order FROM project_bom_custom_columns WHERE project_id = ?', [id]);
  for (const column of customColumns) {
    await d.execute('INSERT INTO project_bom_custom_columns (project_id, field_key, title, data_type, sort_order) VALUES (?,?,?,?,?)', [r.lastInsertId, column.field_key, column.title, column.data_type, column.sort_order || 0]);
  }
  const mods = await d.select<any[]>('SELECT * FROM modules WHERE project_id = ?', [id]);
  for (const m of mods) {
    const mr = await d.execute('INSERT INTO modules (project_id, name, module_category, description) VALUES (?,?,?,?)', [r.lastInsertId, m.name, m.module_category || '未分类', m.description]);
    const items = await d.select<any[]>('SELECT * FROM module_items WHERE module_id = ?', [m.id]);
    for (const mi of items) { await d.execute('INSERT INTO module_items (module_id, part_id, part_name, part_model, main_category, sub_category, cost, quantity, remark) VALUES (?,?,?,?,?,?,?,?,?)', [mr.lastInsertId, mi.part_id, mi.part_name, mi.part_model, mi.main_category, mi.sub_category, mi.cost, mi.quantity, mi.remark]); }
  }
  await d.execute('COMMIT');
  return r.lastInsertId;
  } catch (error) {
    await d.execute('ROLLBACK');
    throw error;
  }
}



// ==================== Project BOMs ====================
export async function getProjectBOMs(projectId: number) {
  return (await getDb()).select<any[]>(`SELECT pb.id, pb.project_id, pb.part_id, pb.module_name, pb.quantity, pb.remark, pb.ref_project_id, pb.cost, pb.cost_layer, pb.is_reference, pb.reference_remark, pb.is_deleted, pb.is_module_item, pb.price_state, pb.part_specs, COALESCE(pb.custom_data, '{}') as custom_data,
    COALESCE(NULLIF(pb.part_name, ''), p.name) as part_name,
    COALESCE(NULLIF(pb.part_model, ''), p.model) as part_model,
    pb.part_cost as part_cost,
    COALESCE(NULLIF(pb.main_category, ''), p.main_category) as main_category,
    CASE WHEN json_extract(CASE WHEN json_valid(pb.custom_data) THEN pb.custom_data ELSE '{}' END, '$.category_snapshot')=1 THEN COALESCE(pb.sub_category,'') ELSE COALESCE(NULLIF(pb.sub_category, ''), p.sub_category, '') END as sub_category,
    p.category
    FROM project_boms pb LEFT JOIN parts p ON pb.part_id = p.id
    WHERE pb.project_id = ? AND COALESCE(pb.is_deleted, 0) = 0
    ORDER BY pb.module_name, main_category, sub_category, part_name`, [projectId]);
}


export async function recordProjectCostSnapshot(projectId: number, snapshotType = 'bom_change', changeReason = '', stage = '') {
  const d = await getDb();
  await d.execute('SAVEPOINT project_cost_snapshot');
  try {
  const project = await d.select<any[]>('SELECT * FROM projects WHERE id = ? AND COALESCE(is_deleted, 0) = 0', [projectId]).then(rows => rows[0]);
  if (!project) { await d.execute('RELEASE project_cost_snapshot'); return 0; }

  // Get current BOM data with part details（单价只用 BOM 行快照，不回读 parts 实时价）
  // LEFT JOIN：虚拟器件（part_id=0）无 parts 对应行，也必须计入成本
  const rows = await d.select<any[]>(
    `SELECT pb.id, pb.module_name, pb.quantity, COALESCE(NULLIF(pb.part_name, ''), p.name) as part_name, COALESCE(NULLIF(pb.part_model, ''), p.model) as part_model,
            pb.part_cost as cost, pb.price_state
     FROM project_boms pb
     LEFT JOIN parts p ON pb.part_id = p.id
     WHERE pb.project_id = ? AND COALESCE(pb.is_deleted, 0) = 0`,
    [projectId]
  );

  // unknown 不等于 0：可确认金额继续计算，但快照明确标记为不完整。
  const costing = sumBomCostStrict(rows.map(row => ({ ...row, part_cost: row.cost })));
  const bomCost = rows.length ? costing.total : null;
  // 标准成本只包含 BOM、包装、ODM 加工费和平台费；利润率保留在项目配置中，但不参与成本事实。
  const whole = costWithPlatformFee(costing.missing.length ? null : bomCost, project.platform_fee_rate);
  if (bomCost != null && !costing.missing.length && whole.error) throw new Error(`${project.code}：${whole.error}`);
  const totalCost = whole.total;
  const modules = new Set(rows.map(row => row.module_name || '未归类'));

  // Get previous snapshot to compare
  const prevSnapshots = await d.select<any[]>(
    'SELECT * FROM project_cost_snapshots WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
    [projectId]
  );
  const prevSnap = prevSnapshots[0];

  // Build change details
  let changeDetails = '';
  if (prevSnap && snapshotType === 'part_changed') {
    // For part changes, extract which part changed from changeReason
    const match = changeReason.match(/调整BOM项：(.+)/);
    if (match) {
      const partName = match[1];
      const currentPart = rows.find(r => r.part_name === partName);
      if (currentPart) {
        changeDetails = `${partName} (${currentPart.part_model || ''}): 成本变化`;
      }
    }
  }

  if (changeDetails === '' && prevSnap) {
    const bomDiff = bomCost == null || prevSnap.bom_cost == null ? null : bomCost - Number(prevSnap.bom_cost);
    if (bomCost != null && bomDiff != null && Math.abs(bomDiff) > 0.01) {
      changeDetails = `BOM总成本: ¥${formatMoney(Number(prevSnap.bom_cost || 0))} → ¥${formatMoney(bomCost)} (${bomDiff > 0 ? '+' : ''}${formatMoney(bomDiff)})`;
    }
  }

  // 无实质变化跳过：成本与费率都未变且非手动记录 → 不产生空快照（避免快照泛滥噪音）
  if (prevSnap && !['manual_snapshot', 'stage_freeze'].includes(snapshotType) && changeDetails === '') {
    const sameBom = bomCost != null && prevSnap.bom_cost != null && Math.abs(bomCost - Number(prevSnap.bom_cost)) <= 0.01;
    const sameTotal = totalCost != null && prevSnap.total_cost != null && Math.abs(totalCost - Number(prevSnap.total_cost)) <= 0.01;
    if (sameBom && sameTotal && Number(prevSnap.platform_fee_rate) === Number(project.platform_fee_rate)) { await d.execute('RELEASE project_cost_snapshot'); return Number(prevSnap.id); }
  }

  const result = await d.execute(
    `INSERT INTO project_cost_snapshots
      (project_id, snapshot_type, change_reason, stage, bom_cost, total_cost, platform_fee_rate, profit_rate, module_count, item_count, change_details, data_fingerprint, bom_snapshot_json, cost_status, missing_cost_count)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      projectId,
      snapshotType,
      changeReason,
      stage,
      bomCost == null ? null : Number(bomCost.toFixed(4)),
      totalCost == null ? null : Number(totalCost.toFixed(4)),
      Number(project.platform_fee_rate) || 0,
      Number(project.profit_rate) || 0,
      modules.size,
      rows.length,
      changeDetails,
      JSON.stringify(rows.map(row => ({ id: row.id, module_name: row.module_name, quantity: row.quantity, part_name: row.part_name, part_model: row.part_model, cost: row.cost, price_state: row.price_state }))),
      JSON.stringify(rows),
      costing.missing.length || !rows.length ? 'unknown' : 'confirmed',
      costing.missing.length,
    ]
  );
  await d.execute('RELEASE project_cost_snapshot');
  return result.lastInsertId;
  } catch (error) {
    await d.execute('ROLLBACK TO project_cost_snapshot').catch(() => { });
    await d.execute('RELEASE project_cost_snapshot').catch(() => { });
    throw error;
  }
}

export async function freezeProjectStage(projectId: number, stage: string) {
  const allowed = ['Charter', 'CDCP', 'PDCP', 'ADCP', '量产后降本'];
  if (!allowed.includes(stage)) throw new Error('无效项目阶段');
  const d = await getDb();
  const project = (await d.select<any[]>('SELECT id FROM projects WHERE id=? AND COALESCE(is_deleted,0)=0', [projectId]))[0];
  if (!project) throw new Error('项目不存在');
  const snapshotId = await recordProjectCostSnapshot(projectId, 'stage_freeze', `冻结阶段：${stage}`, stage);
  await d.execute('UPDATE projects SET stage=? WHERE id=?', [stage, projectId]);
  if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId}}));
  void import('./worklog').then(({ recordSystemWorkLog }) => recordSystemWorkLog(projectId, stage, '项目阶段冻结', `项目已冻结阶段：${stage}。`, [`project_cost_snapshots#${snapshotId}`])).catch(() => { });
  return snapshotId;
}


export async function getProjectCostSnapshots(projectId: number,includeDetails=true) {
  const fields=includeDetails?'*':'id,project_id,snapshot_type,change_reason,stage,bom_cost,total_cost,platform_fee_rate,created_at,cost_status,missing_cost_count';
  return (await getDb()).select<any[]>(`SELECT ${fields} FROM project_cost_snapshots WHERE project_id = ? ORDER BY created_at DESC, id DESC`, [projectId]);
}


export async function getSnapshotBOMDetail(projectId: number, snapshotTime: string) {
  const d = await getDb();
  const snap = (await d.select<any[]>('SELECT bom_snapshot_json FROM project_cost_snapshots WHERE project_id=? AND created_at<=? ORDER BY created_at DESC, id DESC LIMIT 1', [projectId, snapshotTime]))[0];
  if (!snap?.bom_snapshot_json) return [];
  try { return JSON.parse(snap.bom_snapshot_json); } catch { return []; }
}


export async function deleteProjectCostSnapshot(snapshotId: number) {
  const d=await getDb(),row=(await d.select<any[]>('SELECT project_id FROM project_cost_snapshots WHERE id=?',[snapshotId]))[0];
  await d.execute('DELETE FROM project_cost_snapshots WHERE id = ?', [snapshotId]);
  if(row && typeof window!=='undefined')window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:row.project_id}}));
}


export async function addBOMItem(projectId: number, partId: number, quantity = 1, moduleName = '', remark = '', refProjectId = 0, autoSnapshot = true, snapshot?: { name?: string; model?: string; cost?: number; mainCategory?: string; subCategory?: string; customData?: Record<string, unknown> }) {
  const d = await getDb();
  // 固化快照列：BOM 行写入时记录器件名/型号/单价/分类，保证项目页与模块库读同一份数据
  // （parts 实时价可能被其他项目导入/供应商报价更新覆盖，若只 JOIN parts 会导致同一行两处显示不一致）
  // snapshot 参数：从参照项目导入时传入参照项目的快照值，确保导入后与参照完全一致
  let part: any = null;
  if (snapshot) {
    part = { name: snapshot.name || '', model: snapshot.model || '', cost: snapshot.cost ?? 0, main_category: snapshot.mainCategory || '', sub_category: snapshot.subCategory || '' };
  } else {
    part = await d.select<any[]>('SELECT name, model, cost, main_category, sub_category FROM parts WHERE id = ?', [partId]).then(r => r[0]);
  }
  const result = await d.execute('INSERT INTO project_boms (project_id, part_id, module_name, quantity, remark, ref_project_id, part_name, part_model, part_cost, price_state, main_category, sub_category, is_module_item, custom_data) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [projectId, partId, moduleName, quantity, remark, refProjectId, part?.name || '', part?.model || '', part?.cost ?? 0, snapshot && snapshot.cost == null ? 'unknown' : 'confirmed', part?.main_category || '', part?.sub_category || '', 0, JSON.stringify(snapshot?.customData || {})]);
  if (autoSnapshot) await recordProjectCostSnapshot(projectId, 'part_added', `新增器件到${moduleName || '未归类'}`);
  if (autoSnapshot && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId}}));
  return Number(result.lastInsertId || 0);
}



/**
 * 添加虚拟器件 BOM 行（成本占位）：不建 parts、不占器件库，直接写 BOM 快照列。
 * 用于在研项目测算时预估模块成本（如"预留电源IC"），定型/选型后可替换为真实器件。
 */
export async function addVirtualBOMItem(projectId: number, data: { name: string; model?: string; cost?: number; quantity?: number; moduleName?: string; mainCategory?: string; subCategory?: string; remark?: string }) {
  await (await getDb()).execute(
    'INSERT INTO project_boms (project_id, part_id, module_name, quantity, remark, part_name, part_model, part_cost, price_state, main_category, sub_category, is_module_item) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [projectId, 0, data.moduleName || '未归类', data.quantity ?? 1, data.remark || '', data.name || '虚拟器件', data.model || '', data.cost ?? 0, data.cost == null ? 'unknown' : 'confirmed', data.mainCategory || '硬件类', data.subCategory || '', 1]
  );
  await recordProjectCostSnapshot(projectId, 'part_added', `新增虚拟器件：${data.name || ''}（${data.moduleName || '未归类'}）`);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId}}));
}


export async function updateBOMItem(id: number, quantity: number, moduleName: string, remark: string, autoSnapshot = true, extra?: { partName?: string; partModel?: string; cost?: number; mainCategory?: string; subCategory?: string; costLayer?: string; priceState?: string }) {
  if (!Number.isFinite(quantity) || quantity<=0) throw new Error('单台用量须大于零，请按原资料修改；移除器件请用删除操作');
  if (extra?.cost!=null && (!Number.isFinite(extra.cost) || extra.cost<0)) throw new Error('单价须为有效非负数字，请按原资料修改');
  const d = await getDb();
  await d.execute('BEGIN');
  try {
  const rows = await d.select<any[]>('SELECT * FROM project_boms WHERE id = ?', [id]);
  const before = rows[0];
  if(!before)throw new Error('器件行已不存在，请重新读取项目核对');
  // extra 传入时同步更新快照列（编辑 BOM 器件成本/名称时，快照优先显示会读到旧值）
  if (extra) {
    await d.execute('UPDATE project_boms SET quantity=?, module_name=?, remark=?, part_name=?, part_model=?, part_cost=?, price_state=?, main_category=?, sub_category=?, cost_layer=? WHERE id=?',
      [quantity, moduleName, remark, extra.partName ?? '', extra.partModel ?? '', extra.cost ?? 0, extra.priceState || (extra.cost == null ? before?.price_state || 'unknown' : 'confirmed'), extra.mainCategory ?? '', extra.subCategory ?? '', extra.costLayer ?? before?.cost_layer ?? 'material', id]);
  } else {
    await d.execute('UPDATE project_boms SET quantity=?, module_name=?, remark=? WHERE id=?', [quantity, moduleName, remark, id]);
  }
  const after = {
    quantity,
    module_name: moduleName,
    remark,
    part_name: extra?.partName ?? before?.part_name ?? '',
    part_model: extra?.partModel ?? before?.part_model ?? '',
    part_cost: extra?.cost ?? before?.part_cost ?? 0,
    main_category: extra?.mainCategory ?? before?.main_category ?? '',
    sub_category: extra?.subCategory ?? before?.sub_category ?? '',
    cost_layer: extra?.costLayer ?? before?.cost_layer ?? 'material',
  };
  const bomFields: Array<[string, string]> = [
    ['module_name', '模块'], ['main_category', '大类'], ['sub_category', '子类'],
    ['part_name', '器件名称'], ['part_model', '型号'], ['part_cost', '单价'],
    ['quantity', '数量'], ['cost_layer', '成本层'], ['remark', '备注'],
  ];
  for (const [fieldKey, fieldLabel] of bomFields) {
    await logDataChange({
      entityType: 'bom', entityId: id, projectId: before?.project_id || 0, moduleName,
      fieldKey, fieldLabel, oldValue: before?.[fieldKey], newValue: after[fieldKey as keyof typeof after], source: 'project_bom_inline',
    });
  }
  // 项目 BOM 是唯一业务明细来源；模块库直接派生，不再回写兼容表 module_items。
  if (autoSnapshot && before?.project_id) await recordProjectCostSnapshot(before.project_id, 'part_changed', `调整BOM项：${moduleName || '未归类'}`);
  await d.execute('COMMIT');
  if (autoSnapshot && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId:before.project_id}}));
  return id;
  } catch(error) { await d.execute('ROLLBACK').catch(()=>undefined);throw error; }
}

export async function getDeletedBOMItems(projectId: number) {
  return (await getDb()).select<any[]>(`SELECT pb.id, pb.project_id, pb.part_id, pb.module_name, pb.quantity, pb.remark, pb.deleted_at, pb.deleted_by,
    COALESCE(NULLIF(pb.part_name, ''), p.name) as part_name,
    COALESCE(NULLIF(pb.part_model, ''), p.model) as part_model,
    CASE WHEN pb.part_cost > 0 THEN pb.part_cost ELSE p.cost END as part_cost
    FROM project_boms pb LEFT JOIN parts p ON pb.part_id = p.id
    WHERE pb.project_id = ? AND COALESCE(pb.is_deleted, 0) = 1
    ORDER BY pb.deleted_at DESC, pb.id DESC`, [projectId]);
}

export async function restoreBOMItem(id: number) {
  const d = await getDb();
  const row = (await d.select<any[]>('SELECT project_id FROM project_boms WHERE id=? AND COALESCE(is_deleted,0)=1', [id]))[0];
  if (!row) return false;
  await d.execute("UPDATE project_boms SET is_deleted=0, deleted_at='', deleted_by='' WHERE id=?", [id]);
  await recordProjectCostSnapshot(Number(row.project_id), 'bom_restore', `恢复 BOM 项 ${id}`);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId:Number(row.project_id)}}));
  return true;
}


export async function updateBOMRefProject(moduleName: string, projectId: number, refProjectId: number) {
  await (await getDb()).execute('UPDATE project_boms SET ref_project_id=? WHERE project_id=? AND module_name=?', [refProjectId, projectId, moduleName]);
}


export async function deleteBOMItem(id: number, autoSnapshot = true) {
  const d = await getDb();
  const rows = await d.select<any[]>('SELECT project_id, module_name, part_id FROM project_boms WHERE id = ?', [id]);
  await d.execute("UPDATE project_boms SET is_deleted = 1, deleted_at = datetime('now','localtime'), deleted_by = 'local_user' WHERE id = ?", [id]);
  if (autoSnapshot && rows[0]?.project_id) await recordProjectCostSnapshot(rows[0].project_id, 'part_deleted', `移除器件：${rows[0].module_name || '未归类'}`);
  if (autoSnapshot && rows[0]?.project_id && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId:rows[0].project_id}}));
}



// ==================== Modules ====================
export async function getModules(projectId: number) { return (await getDb()).select<any[]>('SELECT * FROM modules WHERE project_id = ? ORDER BY module_category, name', [projectId]); }


export async function getModuleItems(moduleId: number) { return (await getDb()).select<any[]>('SELECT * FROM module_items WHERE module_id = ? ORDER BY main_category, sub_category, part_name', [moduleId]); }


export async function saveModule(data: any) {
  const d = await getDb();
  if (data.id) { await d.execute('UPDATE modules SET name=?, module_category=?, description=? WHERE id=?', [data.name, data.module_category || '未分类', data.description || '', data.id]); return data.id; }
  else { const r = await d.execute('INSERT INTO modules (project_id, name, module_category, description) VALUES (?,?,?,?)', [data.project_id, data.name, data.module_category || '未分类', data.description || '']); return r.lastInsertId; }
}


export async function getModuleCategories() {
  return (await getDb()).select<{ module_category: string }[]>(
    "SELECT DISTINCT COALESCE(NULLIF(module_category, ''), '未分类') AS module_category FROM modules ORDER BY module_category"
  ).then(rows => rows.map(r => r.module_category));
}



/** 模块分类顺序（存 settings 表，JSON 数组；未设置时按分类名字母序） */
export async function getModuleCategoryOrder(): Promise<string[]> {
  const d = await getDb();
  const rows = await d.select<{ value: string }[]>('SELECT value FROM settings WHERE key = ?', ['module_category_order']);
  try { const arr = JSON.parse(rows[0]?.value || '[]'); return Array.isArray(arr) ? arr.filter((x: any) => typeof x === 'string') : []; }
  catch { return []; }
}


export async function saveModuleCategoryOrder(order: string[]) {
  await (await getDb()).execute('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['module_category_order', JSON.stringify(order)]);
}


export async function deleteModule(id: number) { await (await getDb()).execute('DELETE FROM modules WHERE id = ?', [id]); }


export async function updateModuleCategoryByName(name: string, category: string) {
  if(isDataLocked())throw new Error('请先登录后修改模块分类');
  if(typeof name!=='string' || !name.trim())throw new Error('模块名称不能为空');
  const value=String(category || '').trim() || '未分类',d=await getDb();
  await d.execute('BEGIN IMMEDIATE');
  try{
    // BOM 与 SKU 直接导入的模块可能还没有旧 modules 元数据行。
    await d.execute(`INSERT INTO modules(project_id,name,module_category,description)
      SELECT used.project_id,?,? ,'' FROM (
        SELECT project_id FROM project_boms WHERE COALESCE(is_deleted,0)=0 AND COALESCE(NULLIF(module_name,''),'未归类')=?
        UNION SELECT s.project_id FROM sku_diffs f JOIN project_skus s ON s.id=f.sku_id WHERE COALESCE(NULLIF(f.module_name,''),'未归类')=?
      ) used JOIN projects p ON p.id=used.project_id AND COALESCE(p.is_deleted,0)=0
      WHERE NOT EXISTS(SELECT 1 FROM modules m WHERE m.project_id=used.project_id AND m.name=?)`,[name,value,name,name,name]);
    await d.execute('UPDATE modules SET module_category=? WHERE name=?',[value,name]);
    const saved=await d.select<any[]>('SELECT id,module_category FROM modules WHERE name=?',[name]);
    if(!saved.length || saved.some(row=>row.module_category!==value))throw new Error('模块分类未保存，请重新读取该模块后重试');
    if(isDataLocked())throw new Error('登录状态已变化，分类修改已回滚');
    await d.execute('COMMIT');
  }catch(error){await d.execute('ROLLBACK');throw error;}
}



/**
 * 修复 parts.projects 字段：按 project_boms 实际引用重算每个器件的关联项目代号（去重、逗号分隔）。
 * 历史数据早期导入未更新该字段，导致器件库"项目"列显示不全。幂等。
 */
export async function syncPartsProjectsField() {
  try {
    const d = await getDb();
    // 收集每个 part_id 被哪些项目引用（软删过滤）
    const rows = await d.select<any[]>(`SELECT pb.part_id, p.code FROM project_boms pb
      JOIN projects p ON pb.project_id = p.id
      WHERE pb.part_id > 0 AND COALESCE(pb.is_deleted, 0) = 0 AND COALESCE(p.is_deleted, 0) = 0
      ORDER BY pb.part_id, p.code`);
    const map: Record<number, string[]> = {};
    rows.forEach((r: any) => {
      if (!map[r.part_id]) map[r.part_id] = [];
      if (!map[r.part_id].includes(r.code)) map[r.part_id].push(r.code);
    });
    let fixed = 0;
    for (const [partId, codes] of Object.entries(map)) {
      const joined = codes.join(',');
      const cur = await d.select<any[]>('SELECT projects FROM parts WHERE id = ?', [Number(partId)]).then(r => r[0]);
      if (cur && (cur.projects || '') !== joined) {
        await d.execute('UPDATE parts SET projects = ? WHERE id = ?', [joined, Number(partId)]);
        fixed++;
      }
    }
    if (fixed > 0) console.log(`parts.projects 字段修复完成: ${fixed} 个器件`);
  } catch (e) { console.warn('syncPartsProjectsField 失败:', e); }
}



/**
 * 从 project_boms（权威 BOM 数据源）同步缺失的模块/器件到 modules/module_items。
 * 场景：①历史种子数据直接写 project_boms 没建 modules ②项目定型时只同步 parts 没同步模块库。
 * 幂等：已存在的模块/器件不重复创建，只补齐缺失的。返回新建的模块数。
 */
export async function syncProjectModulesToLibrary() {
  const d = await getDb();
  let created = 0;
  try {
    // 所有项目去重后的模块名（来自 project_boms）
    const projRows = await d.select<any[]>(`SELECT DISTINCT project_id, module_name FROM project_boms
      WHERE COALESCE(is_deleted, 0) = 0 AND COALESCE(NULLIF(module_name, ''), '') != ''`);
    for (const row of projRows) {
      const pid = row.project_id;
      const modName = row.module_name;
      const existing = await d.select<any[]>('SELECT id FROM modules WHERE project_id = ? AND name = ?', [pid, modName]);
      let modId: number;
      if (existing.length > 0) {
        modId = existing[0].id;
      } else {
        const r = await d.execute('INSERT INTO modules (project_id, name, module_category, description) VALUES (?,?,?,?)',
          [pid, modName, '未分类', `从项目BOM自动同步`]);
        modId = r.lastInsertId!;
        created++;
      }
      // 该模块的器件（project_boms 快照列）
      const items = await d.select<any[]>(`SELECT part_id, part_name, part_model, part_cost, main_category, sub_category, quantity, remark
        FROM project_boms WHERE project_id = ? AND module_name = ? AND COALESCE(is_deleted, 0) = 0 AND part_id IS NOT NULL`,
        [pid, modName]);
      for (const it of items) {
        const dup = await d.select<any[]>('SELECT id FROM module_items WHERE module_id = ? AND part_id = ?', [modId, it.part_id]);
        if (dup.length === 0) {
          await d.execute('INSERT INTO module_items (module_id, part_id, part_name, part_model, main_category, sub_category, cost, quantity, remark) VALUES (?,?,?,?,?,?,?,?,?)',
            [modId, it.part_id, it.part_name || '', it.part_model || '', it.main_category || '硬件类', it.sub_category || '', it.part_cost ?? 0, it.quantity ?? 1, it.remark || '']);
        }
      }
    }
    if (created > 0) console.log(`模块库同步完成: 新建 ${created} 个模块`);
  } catch (e) { console.warn('syncProjectModulesToLibrary 失败:', e); }
  return created;
}


export async function saveModuleItem(data: any) {
  const d = await getDb();
  let itemId: number;
  if (data.id) { await d.execute('UPDATE module_items SET part_id=?, part_name=?, part_model=?, main_category=?, sub_category=?, cost=?, quantity=?, remark=? WHERE id=?', [data.part_id, data.part_name, data.part_model, data.main_category || '硬件类', data.sub_category || '', data.cost ?? 0, data.quantity ?? 1, data.remark || '', data.id]); itemId = data.id; }
  else { const r = await d.execute('INSERT INTO module_items (module_id, part_id, part_name, part_model, main_category, sub_category, cost, quantity, remark) VALUES (?,?,?,?,?,?,?,?,?)', [data.module_id, data.part_id, data.part_name, data.part_model, data.main_category || '硬件类', data.sub_category || '', data.cost ?? 0, data.quantity ?? 1, data.remark || '']); itemId = r.lastInsertId!; }
  // 同步 project_boms 快照：模块库编辑器件后，项目页 BOM 显示同一份数据（防止两页偏差）
  try {
    const mod = await d.select<any[]>('SELECT project_id, name FROM modules WHERE id = ?', [data.module_id]).then(r => r[0]);
    if (mod) {
      await d.execute(`UPDATE project_boms SET part_name=?, part_model=?, part_cost=?, price_state='confirmed', main_category=?, sub_category=?, quantity=?, remark=?
        WHERE project_id=? AND module_name=? AND part_id=? AND COALESCE(is_deleted,0)=0`,
        [data.part_name || '', data.part_model || '', data.cost ?? 0, data.main_category || '硬件类', data.sub_category || '', data.quantity ?? 1, data.remark || '', mod.project_id, mod.name, data.part_id]);
    }
  } catch (e) { console.warn('saveModuleItem 同步 project_boms 失败:', e); }
  return itemId;
}


export async function deleteModuleItem(id: number) {
  const d = await getDb();
  const item = await d.select<any[]>('SELECT module_id, part_id, quantity FROM module_items WHERE id = ?', [id]).then(r => r[0]);
  await d.execute('DELETE FROM module_items WHERE id = ?', [id]);
  // 同步 project_boms：模块库删除器件后，项目页 BOM 同步软删（防止两页偏差）
  try {
    if (item?.module_id && item?.part_id) {
      const mod = await d.select<any[]>('SELECT project_id, name FROM modules WHERE id = ?', [item.module_id]).then(r => r[0]);
      if (mod) {
        await d.execute(`UPDATE project_boms SET is_deleted=1
          WHERE project_id=? AND module_name=? AND part_id=? AND COALESCE(is_deleted,0)=0 AND quantity=?`,
          [mod.project_id, mod.name, item.part_id, item.quantity]);
      }
    }
  } catch (e) { console.warn('deleteModuleItem 同步 project_boms 失败:', e); }
}


export async function getModuleCost(moduleId: number) {
  const items = await getModuleItems(moduleId);
  return items.reduce((s, i) => s + (i.cost || 0) * (i.quantity || 1), 0);
}


/**
 * 模块库数据源（单一数据源 = project_boms）：
 * 返回所有项目的模块实例（每项目一个模块 = 一行），含成本/器件数/分类。
 * 模块分类取自 modules 表（有则用之，无则未分类）；模块存在与否、器件、成本全部以 project_boms 为准。
 * 这样模块库与项目管理页天然同源：任何一边改动，另一边自动反映，无需同步。
 */
export async function getLibraryModules(includeSkus = false) {
  const d = await getDb();
  const projs = await d.select<any[]>('SELECT * FROM projects WHERE COALESCE(is_deleted, 0) = 0 ORDER BY id');
  const mods = await d.select<any[]>(`SELECT m.id, m.project_id, m.name, m.module_category, m.description FROM modules m`);
  const catByKey: Record<string, string> = {};
  for (const m of mods) catByKey[`${m.project_id}|${m.name}`] = m.module_category || '未分类';
  const descByKey: Record<string, string> = {};
  for (const m of mods) descByKey[`${m.project_id}|${m.name}`] = m.description || '';

  const all: any[] = [];
  const skus=includeSkus?await getAllSkus():[];
  const differences=includeSkus?await d.select<any[]>('SELECT * FROM sku_diffs ORDER BY id'):[];
  for (const p of projs) {
    // 该项目的全部 BOM 行（快照列，与项目页同一查询口径）
    const boms = await getProjectBOMs(p.id);
    for (const sku of [null,...skus.filter(row=>row.project_id===p.id)]) {
    for (const summary of skuModuleSummaries(boms,sku?differences.filter(row=>row.sku_id===sku.id):[],sku || undefined)) {
      const modName=summary.name,key = `${p.id}|${modName}`;
      all.push({
        // 标识用 project_id+module_name（模块库内部 id 不再依赖 modules 表）
        ...summary, id: `${p.id}:${sku?.id || 0}:${modName}`, configuration_key: `${p.id}:${sku?.id || 0}`, project_id: p.id, module_name: modName, name: modName,
        sku_id:sku?.id ?? null,sku_code:sku?.sku_code || '',sku_name:sku?.sku_name || '',
        module_category: catByKey[key] || '未分类',
        description: descByKey[key] || '',
        project_code: p.code, project_name: p.name, project_type: p.project_type,
        prod_category: p.category || '未分类',
      });
    }
    }
  }
  return all;
}



/** 模块库：取某项目某模块的器件明细（直接读 project_boms） */
export async function getLibraryModuleItems(projectId: number, moduleName: string, skuId?: number | null) {
  let boms = await getProjectBOMs(projectId);
  if(skuId!=null){
    const sku=(await getSkus(projectId)).find(sku=>sku.id===skuId);
    if(!sku)throw new Error('SKU 不属于当前项目，请重新选择配置');
    const diffs=await getSkuDiffs(skuId),merged=buildSkuBom(boms,diffs,sku);
    const module=skuModuleSummaries(boms,diffs,sku).find(row=>row.name===moduleName);
    if(merged.issues.length || module?.issues.length)throw new Error((module?.issues.length?module.issues:merged.issues).join('；'));
    boms=effectiveSkuBom(boms,diffs,sku);
  }
  return boms.filter((b: any) => (b.module_name || '未归类') === moduleName);
}



/** 模块库：编辑模块器件（project_boms 是唯一业务明细来源） */
export async function updateLibraryModuleItem(bomId: number, data: any) {
  const d = await getDb();
  const bom = await d.select<any[]>('SELECT * FROM project_boms WHERE id = ?', [bomId]).then(r => r[0]);
  if (!bom) return;
  await d.execute(`UPDATE project_boms SET part_name=?, part_model=?, part_cost=?, price_state='confirmed', main_category=?, sub_category=?, quantity=?, remark=? WHERE id=?`,
    [data.part_name || '', data.part_model || '', data.cost ?? 0, data.main_category || '硬件类', data.sub_category || '', data.quantity ?? 1, data.remark || '', bomId]);
  const next = {
    part_name: data.part_name || '', part_model: data.part_model || '', part_cost: data.cost ?? 0,
    main_category: data.main_category || '硬件类', sub_category: data.sub_category || '',
    quantity: data.quantity ?? 1, remark: data.remark || '',
  };
  const fields: Array<[string, string]> = [
    ['part_name', '器件名称'], ['part_model', '型号'], ['part_cost', '单价'],
    ['main_category', '大类'], ['sub_category', '子类'], ['quantity', '数量'], ['remark', '备注'],
  ];
  for (const [fieldKey, fieldLabel] of fields) {
    await logDataChange({ entityType: 'bom', entityId: bomId, projectId: bom.project_id || 0, moduleName: bom.module_name || '', fieldKey, fieldLabel, oldValue: bom[fieldKey], newValue: next[fieldKey as keyof typeof next], source: 'module_library_edit' });
  }
}



/** 模块库：删除模块（软删该项目该模块的全部 BOM 行） */
export async function deleteLibraryModule(projectId: number, moduleName: string) {
  const d = await getDb();
  await d.execute('UPDATE project_boms SET is_deleted=1 WHERE project_id=? AND module_name=? AND COALESCE(is_deleted,0)=0', [projectId, moduleName]);
}



/** 模块库：模块改名（同步 project_boms 全部行 + modules 表） */
export async function renameLibraryModule(projectId: number, oldName: string, newName: string) {
  const d = await getDb();
  await d.execute('UPDATE project_boms SET module_name=? WHERE project_id=? AND module_name=?', [newName, projectId, oldName]);
  await d.execute('UPDATE modules SET name=? WHERE project_id=? AND name=?', [newName, projectId, oldName]);
}



export async function getProjectModuleSummary(projectId: number) {
  const d = await getDb();
  const boms = await d.select<any[]>(`SELECT pb.module_name, pb.quantity, CASE WHEN pb.part_cost > 0 THEN pb.part_cost ELSE p.cost END as cost FROM project_boms pb JOIN parts p ON pb.part_id = p.id WHERE pb.project_id = ? AND COALESCE(pb.is_deleted, 0) = 0`, [projectId]);
  const map: Record<string, number> = {};
  boms.forEach(b => {
    const m = b.module_name || '未归类';
    map[m] = (map[m] || 0) + (b.cost || 0) * (b.quantity || 1);
  });
  return Object.entries(map).map(([name, cost]) => ({ name, cost: Math.round(cost * 100) / 100 }));
}



// ==================== SKU 变体（基座项目 + 差异规则）====================
// SKU 不落完整 BOM，只存差异规则（add 加器件 / remove 减基座器件 / replace 换型号单价）
// SKU 成本 = 基座 BOM 成本 + Σ差异 → 基座变则 SKU 自动重算
const SKU_PLAN_COLUMNS = `CASE WHEN json_valid(v.value) THEN json_extract(v.value,'$.targetCost') END AS target_cost,CASE WHEN json_valid(v.value) THEN json_extract(v.value,'$.bidQuote') END AS bid_quote_json,CASE WHEN json_valid(v.value) AND json_extract(v.value,'$.bomState')='planned' THEN 'planned' ELSE 'ready' END AS bom_state`;
export async function getSkus(projectId: number) {
  return (await (await getDb()).select<any[]>(`SELECT s.*,${SKU_PLAN_COLUMNS},CASE WHEN json_valid(v.value) AND json_type(v.value,'$.file') IS NOT NULL THEN json_extract(v.value,'$.file') ELSE b.source_file_name END AS source_file_name,CASE WHEN json_valid(v.value) AND json_type(v.value,'$.quoteDate') IS NOT NULL THEN json_extract(v.value,'$.quoteDate') ELSE b.quoted_at END AS quote_date,CASE WHEN json_valid(v.value) AND json_type(v.value,'$.supplier') IS NOT NULL THEN json_extract(v.value,'$.supplier') ELSE b.supplier_name END AS supplier_name FROM project_skus s LEFT JOIN supplier_quote_batches b ON b.id=s.source_batch_id LEFT JOIN settings v ON v.key='sku_current_source:'||s.id WHERE s.project_id = ? ORDER BY s.id`, [projectId])).map(withCurrentQuote);
}


// 全部 SKU（品类→项目→SKU 树用）
export async function getAllSkus() {
  return (await (await getDb()).select<any[]>(`SELECT s.*,${SKU_PLAN_COLUMNS},CASE WHEN json_valid(v.value) AND json_type(v.value,'$.file') IS NOT NULL THEN json_extract(v.value,'$.file') ELSE b.source_file_name END AS source_file_name,CASE WHEN json_valid(v.value) AND json_type(v.value,'$.quoteDate') IS NOT NULL THEN json_extract(v.value,'$.quoteDate') ELSE b.quoted_at END AS quote_date,CASE WHEN json_valid(v.value) AND json_type(v.value,'$.supplier') IS NOT NULL THEN json_extract(v.value,'$.supplier') ELSE b.supplier_name END AS supplier_name FROM project_skus s LEFT JOIN supplier_quote_batches b ON b.id=s.source_batch_id LEFT JOIN settings v ON v.key='sku_current_source:'||s.id ORDER BY s.project_id,s.id`)).map(withCurrentQuote);
}


export async function saveSku(data: any, aiActionId?: string) {
  if(isDataLocked())throw new Error('请先登录后保存 SKU');
  const code=String(data.sku_code || '').trim();
  const hasSupplier=data.supplier_name!==undefined,supplier=String(data.supplier_name ?? '').trim();
  const hasPlan=data.target_cost!==undefined || data.bom_state!==undefined;
  if(data.target_cost!==undefined && data.target_cost!==null && (typeof data.target_cost!=='number' || !Number.isFinite(data.target_cost) || data.target_cost<0))throw new Error('SKU 目标成本无效，未知可留空');
  if(data.bom_state!==undefined && !['planned','ready'].includes(data.bom_state))throw new Error('SKU BOM 状态无效');
  if(!code || code.length>160 || data.id!=null && (!Number.isSafeInteger(data.id)||data.id<=0))throw new Error('请指定有效父项目和 SKU 代号');
  if(hasSupplier && (data.supplier_name!==null && typeof data.supplier_name!=='string' || supplier.length>160))throw new Error('请填写有效供应商名称，不超过 160 字');
  await invoke('create_database_backup',{description:`SKU 信息保存前 · ${code}`,aiActionId});
  const d=await getDb();await d.execute('BEGIN');let skuId:number,projectId:number;
  try{
    const owner=data.id?(await d.select<any[]>('SELECT project_id FROM project_skus WHERE id=?',[data.id]))[0]:null;
    if(data.id && !owner)throw new Error('SKU 已不存在，请重新打开项目');
    projectId=data.project_id ?? owner?.project_id;
    if(!Number.isSafeInteger(projectId)||projectId<=0 || owner && owner.project_id!==projectId)throw new Error('SKU 不属于指定父项目');
    if(!(await d.select('SELECT id FROM projects WHERE id=? AND COALESCE(is_deleted,0)=0',[projectId])).length)throw new Error('父项目不存在');
    const before=data.id?(await getSkus(projectId)).find(s=>s.id===data.id):null;
    if(before && data.expectedInfo!==undefined && data.expectedInfo!==JSON.stringify([before.sku_code,before.sku_name || '',before.spec_desc || '',before.remark || '']))throw new Error('SKU 信息已变化，请重新读取后核对摘要；本次未保存');
    if(before && data.expectedSupplierName!==undefined && data.expectedSupplierName!==String(before.supplier_name || '').trim())throw new Error('SKU 供应商已变化，请重新打开编辑后核对；本次未保存');
    if(before && data.expectedPlan!==undefined && data.expectedPlan!==JSON.stringify([before.target_cost ?? null,before.bom_state]))throw new Error('SKU 规格目标或 BOM 状态已变化，请重新打开核对；本次未保存');
    if(before && data.bom_state==='planned' && before.bom_state!=='planned')throw new Error('已有 BOM 不能通过编辑规格清空，请在 BOM 管理中明确删除');
    if((await d.select<any[]>('SELECT id FROM project_skus WHERE project_id=? AND lower(trim(sku_code))=lower(?) AND id<>?',[projectId,code,data.id || 0])).length)throw new Error('同一父项目的 SKU 代号已存在');
    const after={sku_code:code,sku_name:data.sku_name || '',spec_desc:data.spec_desc || '',remark:data.remark || '',supplier_name:hasSupplier?supplier:String(before?.supplier_name || '')};
    if(data.id){await d.execute('UPDATE project_skus SET sku_code=?,sku_name=?,spec_desc=?,remark=? WHERE id=?',[code,after.sku_name,after.spec_desc,after.remark,data.id]);skuId=data.id;}
    else skuId=Number((await d.execute('INSERT INTO project_skus(project_id,sku_code,sku_name,spec_desc,remark) VALUES(?,?,?,?,?)',[projectId,code,after.sku_name,after.spec_desc,after.remark])).lastInsertId);
    if(hasSupplier && (!before || supplier!==String(before.supplier_name || ''))){
      let source:any={};try{const parsed=JSON.parse((await d.select<any[]>('SELECT value FROM settings WHERE key=?',[`sku_current_source:${skuId}`]))[0]?.value || '{}');if(parsed && typeof parsed==='object' && !Array.isArray(parsed))source=parsed;}catch{/* 旧来源不可解析时保留原批次提供的可读依据。 */}
      const batch=before?.source_batch_id?(await d.select<any[]>('SELECT source_file_hash FROM supplier_quote_batches WHERE id=?',[before.source_batch_id]))[0]:null;
      await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`sku_current_source:${skuId}`,JSON.stringify({kind:'supplier_correction',file:before?.source_file_name || '',quoteDate:before?.quote_date || '',hash:batch?.source_file_hash || '',...source,supplier})]);
    }
    if(hasPlan && (!before || data.target_cost!==undefined && data.target_cost!==(before.target_cost ?? null) || data.bom_state!==undefined && data.bom_state!==before.bom_state)){
      const row=(await d.select<any[]>('SELECT value FROM settings WHERE key=?',[`sku_current_source:${skuId}`]))[0];
      let source:any={};if(row){try{source=JSON.parse(row.value);}catch{throw new Error('SKU 原来源记录异常，请核对原记录；本次未保存');}}
      if(!source || typeof source!=='object' || Array.isArray(source))throw new Error('SKU 原来源记录异常；本次未保存');
      const target=data.target_cost===undefined?before?.target_cost ?? null:data.target_cost,state=data.bom_state ?? before?.bom_state ?? 'ready';
      await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`sku_current_source:${skuId}`,JSON.stringify({...source,targetCost:target,bomState:state})]);
      await logDataChange({entityType:'sku',entityId:skuId,projectId,fieldKey:'planning',fieldLabel:'SKU 目标与 BOM 状态',oldValue:before?JSON.stringify([before.target_cost ?? null,before.bom_state]):null,newValue:JSON.stringify([target,state]),source:'sku_plan'});
    }
    await logDataChange({entityType:'sku',entityId:skuId,projectId,fieldKey:'info',fieldLabel:'SKU 信息与当前供应商',oldValue:before?JSON.stringify(Object.fromEntries(Object.keys(after).map(key=>[key,before[key] ?? '']))):null,newValue:JSON.stringify(after),source:'sku_review'});
    if(isDataLocked())throw new Error('登录状态已变化，未保存 SKU');await d.execute('COMMIT');
  }catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
  if(typeof window!=='undefined'){window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId}}));window.dispatchEvent(new Event('costhub-data-safety-updated'));}
  return skuId;
}


export async function deleteSku(id: number, aiActionId?: string) {
  if(isDataLocked())throw new Error('请先登录后删除 SKU');
  if(!Number.isSafeInteger(id)||id<=0)throw new Error('SKU 标识无效');
  await invoke('create_database_backup',{description:`SKU 删除前 · #${id}`,aiActionId});
  const d=await getDb();await d.execute('BEGIN');let projectId:number|undefined;
  try{
    const sku=(await d.select<any[]>('SELECT * FROM project_skus WHERE id=?',[id]))[0];
    if(sku){
      projectId=sku.project_id;
      const diffs=await getSkuDiffs(id);
      await d.execute('DELETE FROM sku_diffs WHERE sku_id=?',[id]);
      await d.execute('DELETE FROM project_skus WHERE id=?',[id]);
      await d.execute("DELETE FROM settings WHERE key=? OR (key LIKE 'sku_project_link:%' AND CASE WHEN json_valid(value) THEN json_extract(value,'$.skuId') END=? AND CASE WHEN json_valid(value) THEN json_extract(value,'$.projectId') END=?)",[`sku_current_source:${id}`,id,sku.project_id]);
      await logDataChange({entityType:'sku',entityId:id,projectId:sku.project_id,fieldKey:'deleted',fieldLabel:'删除 SKU 与差异',oldValue:JSON.stringify({sku,diffs}),newValue:null,source:'sku_review'});
    }
    if(isDataLocked())throw new Error('登录状态已变化，未删除 SKU');await d.execute('COMMIT');
  }catch(e){await d.execute('ROLLBACK').catch(()=>{});throw e;}
  if(typeof window!=='undefined' && projectId){window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId}}));window.dispatchEvent(new Event('costhub-data-safety-updated'));}
}


export async function getSkuDiffs(skuId: number) {
  return (await getDb()).select<any[]>('SELECT * FROM sku_diffs WHERE sku_id = ? ORDER BY id', [skuId]);
}


export async function saveSkuDiff(data: any) {
  const d = await getDb();
  const owner=data.id?(await d.select<any[]>('SELECT sku_id FROM sku_diffs WHERE id=?',[data.id]))[0]?.sku_id:data.sku_id;
  const state=(await d.select<any[]>('SELECT value FROM settings WHERE key=?',[`sku_current_source:${owner}`]))[0]?.value;
  if(state && JSON.parse(state).bomState==='planned')throw new Error('该 SKU 的 BOM 待录入，请在「管理 BOM」导入完整清单或新增器件后保存，不沿用基础项目的器件');
  if (data.id) {
    const prior=(await d.select<any[]>('SELECT * FROM sku_diffs WHERE id=?',[data.id]))[0];
    await d.execute('UPDATE sku_diffs SET diff_type=?, module_name=?, part_name=?, part_model=?, new_model=?, quantity=?, unit_cost=?, remark=?,new_specs=?,main_category=?,sub_category=? WHERE id=?',
      [data.diff_type, data.module_name || '', data.part_name || '', data.part_model || '', data.new_model || '', data.quantity ?? 1, data.unit_cost || 0, data.remark || '',data.new_specs === undefined ? prior?.new_specs ?? null : data.new_specs,data.main_category ?? prior?.main_category ?? '',data.sub_category === undefined ? prior?.sub_category ?? null : data.sub_category,data.id]);
    return data.id;
  }
  const r = await d.execute('INSERT INTO sku_diffs (sku_id, diff_type, module_name, part_name, part_model, new_model, quantity, unit_cost, remark,new_specs,main_category,sub_category) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [data.sku_id, data.diff_type, data.module_name || '', data.part_name || '', data.part_model || '', data.new_model || '', data.quantity ?? 1, data.unit_cost || 0, data.remark || '',data.new_specs ?? null,data.main_category || '',data.sub_category ?? null]);
  return r.lastInsertId;
}


export async function deleteSkuDiff(id: number) { await (await getDb()).execute('DELETE FROM sku_diffs WHERE id = ?', [id]); }


// 批量取多个 SKU 的差异（SKU 列表成本计算用）
export async function getAllSkuDiffs(skuIds: number[]) {
  const d = await getDb();
  if (skuIds.length === 0) return {} as Record<number, any[]>;
  const rows = await d.select<any[]>(`SELECT * FROM sku_diffs WHERE sku_id IN (${skuIds.map(() => '?').join(',')}) ORDER BY id`, skuIds);
  const map: Record<number, any[]> = {};
  rows.forEach(r => { (map[r.sku_id] = map[r.sku_id] || []).push(r); });
  return map;
}



// ==================== Cost Reviews & Measures ====================
export async function getCostReviews(projectId: number) { return (await getDb()).select<any[]>('SELECT * FROM project_cost_reviews WHERE project_id = ? ORDER BY reviewed_at DESC', [projectId]); }


export async function saveCostReview(data: any) {
  const d = await getDb();
  if (data.id) { const projectId = Number(data.project_id || (await d.select<any[]>('SELECT project_id FROM project_cost_reviews WHERE id=?', [data.id]))[0]?.project_id || 0); await d.execute('UPDATE project_cost_reviews SET stage=?, reviewed_cost=?, reviewer=?, remark=? WHERE id=?', [data.stage, data.reviewed_cost, data.reviewer || '', data.remark || '', data.id]); if (projectId) void import('./worklog').then(({ recordSystemWorkLog }) => recordSystemWorkLog(projectId, data.stage || '阶段', '阶段评审更新', `更新${data.stage || '阶段'}评审，评审成本 ${formatMoney(Number(data.reviewed_cost || 0))} 元。`, [`project_cost_reviews#${data.id}`])).catch(() => { }); return data.id; }
  else { const r = await d.execute('INSERT INTO project_cost_reviews (project_id, stage, reviewed_cost, reviewer, remark) VALUES (?,?,?,?,?)', [data.project_id, data.stage, data.reviewed_cost, data.reviewer || '', data.remark || '']); if (data.project_id) void import('./worklog').then(({ recordSystemWorkLog }) => recordSystemWorkLog(Number(data.project_id), data.stage || '阶段', '阶段评审记录', `记录${data.stage || '阶段'}评审，评审成本 ${formatMoney(Number(data.reviewed_cost || 0))} 元。`, [`project_cost_reviews#${r.lastInsertId}`])).catch(() => { }); return r.lastInsertId; }
}


export async function deleteCostReview(id: number) { await (await getDb()).execute('DELETE FROM project_cost_reviews WHERE id = ?', [id]); }


export async function getOpportunityMeasure(projectId:number, source:string) {
  return (await (await getDb()).select<any[]>('SELECT m.* FROM settings k JOIN project_measures m ON m.id=CAST(k.value AS INTEGER) WHERE k.key=? AND m.project_id=?',[`measure_opportunity:${projectId}:${source}`,projectId]))[0];
}
export async function getMeasures(projectId: number) { return (await getDb()).select<any[]>('SELECT * FROM project_measures WHERE project_id = ? ORDER BY created_at DESC', [projectId]); }


type AnnualSyncContext = { sourceFingerprint: string; measureFingerprint: string; savingFingerprint: string; workLogFingerprint: string; projectExpectedQuantity: number | null };
type AnnualSyncRequest = AnnualSyncContext & { enabled: boolean; year: number; quantity: number; confirmed: boolean; yearChangeConfirmed?:boolean };
const rowFingerprint = (row: unknown) => JSON.stringify(row || null);
export const measureRevision = (row: any) => row ? JSON.stringify(['id','project_id','main_category','measure','status','due_date','owner','remark','forecast_saving','realized_saving','realized_evidence','negotiation_item_id','realized_source_type','realized_source_id','saving_detail_json'].map(key=>row[key] ?? null)) : 'null';
async function measureSource(d: Awaited<ReturnType<typeof getDb>>, projectId: number, sourceType: string, sourceId: number | null) {
  if (!sourceType || !sourceId) return { row: null, lines: [] as any[], fingerprint: '' };
  if (sourceType === 'quote_line') {
    const row = (await d.select<any[]>('SELECT l.*, b.* , l.id as line_id FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id WHERE l.id=? AND b.project_id=?', [sourceId, projectId]))[0];
    if (!row) throw new Error('报价依据不存在或不属于本项目');
    return { row, lines: [] as any[], fingerprint: rowFingerprint(row) };
  }
  if (sourceType !== 'bom_version') throw new Error('实现依据无效');
  const row = (await d.select<any[]>("SELECT * FROM project_bom_versions WHERE id=? AND project_id=? AND status IN ('frozen','superseded')", [sourceId, projectId]))[0];
  if (!row) throw new Error('请选择本项目已冻结的 BOM 版本');
  const lines = await d.select<any[]>('SELECT * FROM project_bom_version_lines WHERE version_id=? ORDER BY id', [sourceId]);
  return { row, lines, fingerprint: rowFingerprint([row, lines]) };
}
/** Prices come from reviewed local evidence, never a model estimate. Expired old quotes remain historical evidence. */
export async function getMeasurePriceBasis(projectId:number,sourceType:string,sourceId:number,asOf='0000-00-00') {
  const d=await getDb(),source=await measureSource(d,projectId,sourceType,sourceId),row=source.row;
  if (!row) throw new Error('请选择本项目的已审报价或冻结 BOM');
  if (sourceType==='quote_line') {
    const price=resolveQuotePrice(row);
    if (price.priceState!=='confirmed' || !String(row.raw_name || '').trim() || row.currency!=='CNY' || quoteTermsIssues(row,asOf).length) throw new Error('请选择名称、价格完整且商业条件已确认的人民币报价；原、新口径需一致');
    const review=(await d.select<any[]>('SELECT review_json FROM quote_import_reviews WHERE batch_id=? AND project_id=?',[row.batch_id,projectId]))[0];
    if (!review) throw new Error('旧报价缺少配置审核依据，请选择完整已审报价或冻结 BOM；不猜配置对应关系');
    const payload=JSON.parse(review.review_json);
    if (payload.quantityBasisConfirmed!==true) throw new Error('该报价的单台用量尚未审核，请先在报价审核页确认数量口径');
    const match=(payload.reviewedRows || []).find((l:any)=>l.source_sheet===row.source_sheet && l.source_row===row.source_row),config=String(match?.config || payload.baseConfig || ''),unit=String(match?.unit || '');
    const identity=JSON.stringify([config,row.raw_name,row.raw_model || '',row.raw_specs || '',price.quantity,unit]);
    return {type:'quote_line' as const,id:sourceId,price:price.unitPrice!,identity,terms:quoteTermsKey(row),fingerprint:await sha256(JSON.stringify([source.fingerprint,identity])),label:`${row.supplier_name} · 第${row.batch_no}份 · ${row.raw_name}`};
  }
  if (!source.lines.length || source.lines.some(l=>resolveQuotePrice({...l,unit_price:l.unit_cost}).priceState!=='confirmed') || row.cost_status==='unknown' || row.total_cost==null || !Number.isFinite(Number(row.total_cost)) || Number(row.total_cost)<0) throw new Error('该 BOM 版本有待补价格或数量，请选择完整冻结版本');
  const checkedTotal=source.lines.reduce((total,line)=>total+resolveQuotePrice({...line,unit_price:line.unit_cost}).lineTotal!,0);
  if (!Number.isFinite(checkedTotal) || Math.abs(checkedTotal-Number(row.total_cost))>1e-6) throw new Error('BOM 版本总额与逐项核算不一致，请在项目中核对并保存准确版本后再选择');
  const snapshot=JSON.parse(row.project_snapshot_json || 'null');
  if (!snapshot) throw new Error('BOM 版本缺少产品规格依据，请重新冻结确认版');
  return {type:'bom_version' as const,id:sourceId,price:Number(row.total_cost),identity:JSON.stringify([snapshot.category || '',snapshot.base_config || '',snapshot.category_specs || '',snapshot.spec_json || {},snapshot.specs || '',...(snapshot.category==='显示器'?[snapshot.screen_size,snapshot.resolution,snapshot.refresh_rate,snapshot.panel_type]:[])]),terms:'CNY:reviewed-BOM-excluding-platform',fingerprint:await sha256(source.fingerprint),label:row.version_name || `BOM v${row.version_no}`};
}
/** Read-only preview. Model write tools have no annual-sync argument. */
export async function getMeasureSyncContext(projectId: number, sourceType: string, sourceId: number | null, measureId?: number): Promise<AnnualSyncContext> {
  const d = await getDb(), project = await getProject(projectId);
  if (!project) throw new Error('项目不存在');
  const before = measureId ? (await d.select<any[]>('SELECT * FROM project_measures WHERE id=? AND project_id=?', [measureId, projectId]))[0] : null;
  if (measureId && !before) throw new Error('跟进事项不存在或不属于本项目');
  const sync = measureAnnualSync(before?.saving_detail_json), source = await measureSource(d, projectId, sourceType, sourceId);
  const saving = sync ? (await d.select<any[]>('SELECT * FROM production_cost_savings WHERE id=? AND project_id=?', [sync.savingId, projectId]))[0] : null;
  const workLog = sync ? (await d.select<any[]>('SELECT * FROM work_logs WHERE id=? AND project_id=?', [sync.workLogId, projectId]))[0] : null;
  if (sync && (!saving || !workLog)) throw new Error('关联年度测算或手账已变化，请先核对原记录');
  return { sourceFingerprint: source.fingerprint, measureFingerprint: measureRevision(before), savingFingerprint: rowFingerprint(saving), workLogFingerprint: rowFingerprint(workLog), projectExpectedQuantity: project.expected_quantity == null ? null : Number(project.expected_quantity) };
}
async function writeSavingWorkLog(d: Awaited<ReturnType<typeof getDb>>, savingId: number, projectId: number, projectName: string, content: string, measureId?: number, workLogId?: number) {
  const evidence = JSON.stringify([`production_cost_savings#${savingId}`, ...(measureId ? [`project_measures#${measureId}`] : [])]);
  if (workLogId) {
    const changed = await d.execute("UPDATE work_logs SET content=?,evidence_json=?,updated_at=datetime('now','localtime') WHERE id=? AND project_id=?", [content, evidence, workLogId, projectId]);
    if (!changed.rowsAffected) throw new Error('关联手账已变化');
    return workLogId;
  }
  return Number((await d.execute("INSERT INTO work_logs(project_id,work_project,stage,title,content,category,tags,record_type,is_todo,done,evidence_json) VALUES(?,?,'量产后降本','关键成本进展',?,'关键成本进展','量产降本,关键成本进展','cost_progress',0,1,?)", [projectId, projectName, content, evidence])).lastInsertId);
}
export async function saveMeasure(data: any, annualRequest?: AnnualSyncRequest, aiActionId?: string) {
  const d = await getDb();
  const before = data.id ? (await d.select<any[]>('SELECT * FROM project_measures WHERE id=?', [data.id]))[0] : null;
  if (data.id && !before) throw new Error('跟进事项不存在');
  const value = { ...before, ...data };
  if (!Number.isInteger(Number(value.project_id)) || Number(value.project_id) <= 0 || !String(value.measure || '').trim()) throw new Error('请填写项目和跟进事项');
  if (before && data.project_id && Number(data.project_id) !== Number(before.project_id)) throw new Error('不能移动跟进事项所属项目');
  const priorSync = measureAnnualSync(before?.saving_detail_json), suppliedSync = data.saving_detail_json === undefined ? priorSync : measureAnnualSync(data.saving_detail_json);
  if (!annualRequest && rowFingerprint(suppliedSync) !== rowFingerprint(priorSync)) throw new Error('年度测算关联只能在谈价跟进审核入口修改');
  const detail = savingDetail(value.saving_detail_json);
  const amounts = detail ? savingAmounts(detail) : null;
  const forecast = detail ? Math.max(0, amounts?.unit ?? 0) : Number(value.forecast_saving || 0), realized = detail ? (['effective','purchased'].includes(detail.phase) ? amounts?.unit ?? 0 : 0) : Number(value.realized_saving || 0);
  if (![forecast, realized].every(n => Number.isFinite(n) && n >= 0)) throw new Error('节省金额必须是非负有限数字');
  let evidence = String(value.realized_evidence || '').trim();
  const sourceType = String(value.realized_source_type || ''), sourceId = Number(value.realized_source_id) || null;
  if (detail) validateSaving(detail, !!sourceType && !!sourceId);
  if (sourceType && (!['quote_line', 'bom_version'].includes(sourceType) || !sourceId)) throw new Error('实现依据无效');
  const verifySource = !before || sourceType !== before.realized_source_type || sourceId !== before.realized_source_id || realized !== Number(before.realized_saving || 0) || JSON.stringify(detail) !== JSON.stringify(savingDetail(before?.saving_detail_json));
  if (sourceType && !verifySource) evidence = before.realized_evidence;
  const source = await measureSource(d, Number(value.project_id), sourceType, sourceId);
  let beforeEvidence='';
  if (detail?.beforeSource) {
    const [oldBasis,newBasis]=await Promise.all([getMeasurePriceBasis(Number(value.project_id),detail.beforeSource.type,detail.beforeSource.id),getMeasurePriceBasis(Number(value.project_id),sourceType,sourceId!,detail.effectiveDate || new Date().toLocaleDateString('sv-SE'))]);
    comparableMeasurePrices(oldBasis,newBasis);
    if (oldBasis.fingerprint!==detail.beforeSource.fingerprint || oldBasis.price!==detail.beforePrice || newBasis.price!==detail.afterPrice) throw new Error('原、新报价依据或价格已变化，请重新选择依据并填入价格；未保存');
    beforeEvidence = `${oldBasis.label}（${detail.beforeSource.type}#${detail.beforeSource.id}）`;
  }
  if (sourceType === 'quote_line' && (verifySource || annualRequest?.enabled)) {
    const row = source.row;
    if (!row || resolveQuotePrice(row).priceState !== 'confirmed' || quoteTermsIssues(row, detail?.effectiveDate || undefined).length) throw new Error('请选择本项目价格完整、条件已核对且有效的报价明细');
    if (realized > 0 && row.currency !== 'CNY') throw new Error('已实现降本以人民币记录，请选择人民币报价依据；其他币种需先核对换算依据');
    if (detail && detail.phase !== 'opportunity' && (row.currency !== 'CNY' || Math.abs(Number(row.unit_price)-Number(detail.afterPrice)) > 1e-6)) throw new Error('新价格需与所关联人民币报价明细单价一致');
    evidence = `${row.supplier_name} / 第${row.batch_no}份报价 / ${row.source_file_name} / 第${row.source_row}行 / ${row.raw_name} / 数量 ${row.quantity} / 单价 ${row.unit_price} / 小计 ${row.line_total} / ${quoteTermsLabel(row)} / quote_line#${sourceId}`;
  } else if (sourceType === 'bom_version' && (verifySource || annualRequest?.enabled)) {
    const row = source.row, lines = source.lines;
    if (!lines.length || lines.some(line => resolveQuotePrice({ ...line, unit_price: line.unit_cost }).priceState !== 'confirmed')) throw new Error('所选 BOM 版本存在待补价格');
    if (detail && detail.phase !== 'opportunity' && Math.abs(Number(row.total_cost)-Number(detail.afterPrice)) > .01) throw new Error('整机 BOM 成果的新价格须对应所关联版本的 BOM 总额；器件成果请关联报价明细');
    evidence = `${row.version_name || 'BOM v' + row.version_no} / bom_version#${sourceId}`;
  }
  if (beforeEvidence) evidence = `${beforeEvidence} → ${evidence}`;
  if (realized > 0 && !evidence) throw new Error('已实现降本必须提供报价或 BOM 版本依据');
  if (realized > 0 && value.negotiation_item_id && !sourceType) throw new Error('议价事项的已实现金额必须关联确认报价或冻结 BOM');
  if (value.negotiation_item_id) {
    const item = (await d.select<any[]>('SELECT project_id FROM negotiation_items WHERE id=?', [value.negotiation_item_id]))[0];
    if (!item || Number(item.project_id) !== Number(value.project_id)) throw new Error('议价事项不属于当前项目');
  }
  if (priorSync && !annualRequest && (JSON.stringify(detail) !== JSON.stringify(savingDetail(before.saving_detail_json)) || sourceType !== before.realized_source_type || sourceId !== before.realized_source_id)) throw new Error('此成果已同步年度测算，请在谈价跟进中一起复核');
  if (annualRequest) {
    if (isDataLocked()) throw new Error('请先登录后保存年度测算');
    if (annualRequest.enabled && (!annualRequest.confirmed || !detail || !['effective','purchased'].includes(detail.phase) || !detail.sameBasisConfirmed || !(Number(amounts?.unit) > 0) || !Number.isSafeInteger(annualRequest.year) || annualRequest.year < 2000 || annualRequest.year > 2100 || !Number.isFinite(annualRequest.quantity) || annualRequest.quantity <= 0 || !Number.isFinite(Number(amounts?.unit)*annualRequest.quantity) || annualRequest.year < Number(detail.effectiveDate.slice(0, 4)) || !source.row)) throw new Error('同步年度测算需已生效价格、对应来源、年度及人工确认的生效期内预计采购数量');
    if (annualRequest.enabled && priorSync && annualRequest.year!==priorSync.year && annualRequest.yearChangeConfirmed!==true) throw new Error('更换年度会调整这条测算的年度，请明确确认');
    const latest = await getMeasureSyncContext(Number(value.project_id), sourceType, sourceId, before?.id);
    if (['sourceFingerprint','measureFingerprint','savingFingerprint','workLogFingerprint'].some(key => latest[key as keyof AnnualSyncContext] !== annualRequest[key as keyof AnnualSyncContext])) throw new Error('跟进、报价来源或年度测算已变化，请重开核对');
    await invoke('create_database_backup', { description: `谈价成果与年度测算同步前 · ${value.measure}`, aiActionId });
  }
  const values = [value.main_category || '', value.measure || '', value.status || '待执行', value.due_date || '', value.owner || '', value.remark || '', forecast, realized, evidence, value.negotiation_item_id || null, sourceType, sourceId];
  await d.execute('BEGIN');
  try {
  if (rowFingerprint(before) !== rowFingerprint(data.id ? (await d.select<any[]>('SELECT * FROM project_measures WHERE id=?', [data.id]))[0] : null)) throw new Error('跟进事项已被修改，请重开核对');
  if ((verifySource || annualRequest) && source.fingerprint !== (await measureSource(d, Number(value.project_id), sourceType, sourceId)).fingerprint) throw new Error('报价来源已变化，请重开核对');
  if (detail?.beforeSource && (await getMeasurePriceBasis(Number(value.project_id),detail.beforeSource.type,detail.beforeSource.id)).fingerprint!==detail.beforeSource.fingerprint) throw new Error('原价格依据已变化，请重新核对；未保存');
  if(value.opportunitySource){
    const linked=await getOpportunityMeasure(Number(value.project_id),value.opportunitySource);
    if(linked && linked.id!==value.id)throw new Error('同一依据已有跟进，关闭后从原位置重新打开即可继续');
  }
  let nextSync = priorSync;
  let id = value.id;
  if (id) await d.execute("UPDATE project_measures SET main_category=?,measure=?,status=?,due_date=?,owner=?,remark=?,forecast_saving=?,realized_saving=?,realized_evidence=?,negotiation_item_id=?,realized_source_type=?,realized_source_id=?,updated_at=datetime('now','localtime') WHERE id=?", [...values, id]);
  else id = (await d.execute('INSERT INTO project_measures (main_category,measure,status,due_date,owner,remark,forecast_saving,realized_saving,realized_evidence,negotiation_item_id,realized_source_type,realized_source_id,project_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [...values, value.project_id])).lastInsertId;
  if(value.opportunitySource)await d.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[`measure_opportunity:${value.project_id}:${value.opportunitySource}`,String(id)]);
  if (annualRequest) {
    const latest = await getMeasureSyncContext(Number(value.project_id), sourceType, sourceId, before?.id);
    // The measure row has just been written; source and linked records must still match the review.
    if (['sourceFingerprint','savingFingerprint','workLogFingerprint'].some(key => latest[key as keyof AnnualSyncContext] !== annualRequest[key as keyof AnnualSyncContext])) throw new Error('报价来源或年度测算已变化，请重开核对');
    const project = await getProject(Number(value.project_id));
    if (!project) throw new Error('项目不存在');
    if (annualRequest.enabled) {
      const otherMeasures = await d.select<any[]>('SELECT id,saving_detail_json FROM project_measures WHERE project_id=? AND realized_source_type=? AND realized_source_id=? AND id<>?', [value.project_id,sourceType,sourceId,id]);
      if (otherMeasures.some(row => measureAnnualSync(row.saving_detail_json))) throw new Error('同一报价依据已有谈价成果同步年度测算，请核对原跟进，避免重复计入');
      const row = source.row, partName = sourceType === 'quote_line' ? String(row.raw_name || '') : '整机报价', partModel = sourceType === 'quote_line' ? String(row.raw_model || '') : '', quantityUnit = sourceType === 'quote_line' ? '件' : '台';
      const overlaps = await d.select<any[]>('SELECT id,part_id,part_name,part_model FROM production_cost_savings WHERE project_id=? AND saving_year=? AND id<>?', [value.project_id,annualRequest.year,priorSync?.savingId || 0]);
      if (sourceType==='bom_version' ? overlaps.length>0 : overlaps.some(item=> (Number(row.part_id)>0 && Number(item.part_id)===Number(row.part_id)) || (item.part_name===partName && item.part_model===partModel) || item.part_name==='整机报价')) throw new Error('同一价格范围已有年度测算，请先核对已有记录，避免整机与器件或同项成果重复计入');
      const note = `谈价跟进 #${id} · ${evidence} · 生效 ${detail!.effectiveDate} · 仅测算该年度生效期间的预计采购影响；实际采购收益另核验。${value.remark || ''}`;
      const vals = [value.project_id,project.code,project.name,0,Number(row.part_id || 0),partName,partModel,value.main_category || '',annualRequest.year,amounts!.unit,annualRequest.quantity,note];
      let savingId = priorSync?.savingId || 0;
      if (savingId) await d.execute("UPDATE production_cost_savings SET project_id=?,project_code=?,project_name=?,project_bom_id=?,part_id=?,part_name=?,part_model=?,module_name=?,saving_year=?,unit_saving=?,annual_shipments=?,note=?,updated_at=datetime('now','localtime') WHERE id=?", [...vals,savingId]);
      else savingId = Number((await d.execute('INSERT INTO production_cost_savings(project_id,project_code,project_name,project_bom_id,part_id,part_name,part_model,module_name,saving_year,unit_saving,annual_shipments,note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', vals)).lastInsertId);
      const content = `${value.measure}：${detail!.beforePrice} → ${detail!.afterPrice} 元/${quantityUnit}；${annualRequest.year} 年生效期内预计采购 ${annualRequest.quantity.toLocaleString()} ${quantityUnit}，测算影响 ¥${formatMoney((Number(amounts!.unit)*annualRequest.quantity))}。${note}`;
      const workLogId = await writeSavingWorkLog(d,savingId,Number(value.project_id),project.name,content,Number(id),priorSync?.workLogId);
      nextSync = { savingId,workLogId,year:annualRequest.year,quantity:annualRequest.quantity,sourceType:sourceType as MeasureAnnualSync['sourceType'],sourceId:sourceId!,quantityUnit };
    } else if (priorSync) {
      await d.execute('DELETE FROM production_cost_savings WHERE id=? AND project_id=?', [priorSync.savingId,value.project_id]);
      await d.execute("UPDATE work_logs SET content=content || ?,updated_at=datetime('now','localtime') WHERE id=? AND project_id=?", ['\n此年度测算已从原跟进撤回，不再计入看板。',priorSync.workLogId,value.project_id]);
      nextSync = null;
    }
    await logDataChange({ entityType:'project_measure',entityId:Number(id),projectId:Number(value.project_id),fieldKey:'annual_sync',fieldLabel:'年度测算同步',oldValue:rowFingerprint(priorSync),newValue:rowFingerprint(nextSync),source:'measure_review' });
  }
  await d.execute('UPDATE project_measures SET saving_detail_json=? WHERE id=?', [detail ? JSON.stringify({ ...detail, ...(nextSync ? { annualSync:nextSync } : {}) }) : value.saving_detail_json || '{}', id]);
  if (annualRequest) await logDataChange({ entityType:'project_measure',entityId:Number(id),projectId:Number(value.project_id),fieldKey:'saving_detail',fieldLabel:'谈价成果与年度测算',oldValue:measureRevision(before),newValue:measureRevision((await d.select<any[]>('SELECT * FROM project_measures WHERE id=?',[id]))[0]),source:'measure_review' });
  if(data.aiBusinessReview===true){
    const after=(await d.select<any[]>('SELECT * FROM project_measures WHERE id=?',[id]))[0];
    if(!after || after.realized_source_type!==sourceType || after.realized_source_id!==sourceId || after.forecast_saving!==forecast || after.realized_saving!==realized || JSON.stringify(savingDetail(after.saving_detail_json))!==JSON.stringify(detail))throw new Error('谈价成果保存读回不一致，修改已回滚');
    await logDataChange({entityType:'project_measure',entityId:Number(id),projectId:Number(value.project_id),fieldKey:'saving_detail',fieldLabel:'AI 审核谈价成果',oldValue:measureRevision(before),newValue:measureRevision(after),source:'ai_business_review'});
  }
  await d.execute('COMMIT');
  if (annualRequest) { window.dispatchEvent(new Event('costhub-production-saving-updated')); window.dispatchEvent(new Event('costhub-data-safety-updated')); }
  if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent('costhub-project-measures-updated',{detail:{projectId:Number(value.project_id)}}));
  if (value.project_id && data.aiBusinessReview!==true) void import('./worklog').then(({ recordSystemWorkLog }) => recordSystemWorkLog(Number(value.project_id), 'PDCP', before ? '降本措施更新' : '降本措施新增', `${value.measure || '未命名措施'}（${value.status || '待执行'}），预计节省 ${formatMoney(forecast)}，已实现 ${formatMoney(realized)}。${evidence}`, [`project_measures#${id}`, ...(sourceId ? [`${sourceType}#${sourceId}`] : [])])).catch(() => { });
  return id;
  } catch (error) { await d.execute('ROLLBACK').catch(() => {}); throw error; }
}

export async function saveProjectExpectedQuantity(projectId: number, quantity: number | null) {
  if (!Number.isInteger(projectId) || projectId <= 0 || (quantity != null && (!Number.isFinite(quantity) || quantity < 0))) throw new Error('采购量须为非负数字或留空');
  const d = await getDb();
  const result = await d.execute('UPDATE projects SET expected_quantity=? WHERE id=? AND COALESCE(is_deleted,0)=0', [quantity,projectId]);
  if (!result.rowsAffected) throw new Error('项目不存在');
}

export async function deleteMeasure(id: number) {
  const d=await getDb(),row=(await d.select<any[]>('SELECT project_id,saving_detail_json FROM project_measures WHERE id=?',[id]))[0];
  if (measureAnnualSync(row?.saving_detail_json)) throw new Error('此跟进已同步年度测算，请先在编辑中撤回年度同步');
  await d.execute('DELETE FROM project_measures WHERE id = ?', [id]);
  if(row && typeof window!=='undefined')window.dispatchEvent(new CustomEvent('costhub-project-measures-updated',{detail:{projectId:Number(row.project_id)}}));
}

export async function getProductionCostSavings(year = new Date().getFullYear()) {
  const d = await getDb(), linked = new Map<number, { id:number; sync:MeasureAnnualSync }>();
  for (const measure of await d.select<any[]>('SELECT id,saving_detail_json FROM project_measures')) { const sync = measureAnnualSync(measure.saving_detail_json); if (sync) linked.set(sync.savingId, { id:Number(measure.id),sync }); }
  return (await d.select<any[]>(`SELECT s.*,
    COALESCE(NULLIF(s.project_code, ''), p.code, '') AS project_code,
    COALESCE(NULLIF(s.project_name, ''), p.name, '') AS project_name,
    ROUND(COALESCE(s.unit_saving, 0) * COALESCE(s.annual_shipments, 0), 2) AS annual_benefit
    FROM production_cost_savings s LEFT JOIN projects p ON p.id = s.project_id
    WHERE s.saving_year = ? AND COALESCE(p.is_deleted, 0) = 0
    ORDER BY annual_benefit DESC, s.updated_at DESC`, [year])).map(row => ({
      ...row,
      project_code: row.project_code || row.code || '', project_name: row.project_name || row.name || '',
      id: Number(row.id), project_id: Number(row.project_id), saving_year: Number(row.saving_year),
      unit_saving: Number(row.unit_saving || 0), annual_shipments: Number(row.annual_shipments || 0),
      annual_benefit: Number(row.annual_benefit || 0),
      ...(linked.has(Number(row.id)) ? { annual_sync:true, source_measure_id:linked.get(Number(row.id))!.id, quantity_unit:linked.get(Number(row.id))!.sync.quantityUnit } : {}),
    }));
}

export async function saveProductionCostSaving(data: { id?: number; project_id?: number; project_code?: string; project_name?: string; project_bom_id?: number; part_id?: number; part_name?: string; part_model?: string; module_name?: string; saving_year: number; unit_saving: number; annual_shipments: number; note?: string }) {
  if (isDataLocked()) throw new Error('请先登录后录入年度测算');
  const d = await getDb();
  const projectId = Number(data.project_id || 0);
  const projectCode = data.project_code || '';
  const projectName = (data.project_name || '').trim();
  const manualKey = projectName.toLowerCase();
  let manualHash = 0; for (let i = 0; i < manualKey.length; i += 1) manualHash = ((manualHash << 5) - manualHash + manualKey.charCodeAt(i)) | 0;
  const storedProjectId = projectId || -Math.max(1, Math.abs(manualHash));
  const year = Number(data.saving_year || new Date().getFullYear());
  const unitSaving = Number(data.unit_saving || 0);
  const annualShipments = Math.round(Number(data.annual_shipments || 0));
  const projectBomId = Number(data.project_bom_id || 0);
  const partId = Number(data.part_id || 0);
  const partName = data.part_name || '';
  const partModel = data.part_model || '';
  const moduleName = data.module_name || '';
  if ((projectId <= 0 && !projectName) || !Number.isSafeInteger(year) || year < 2000 || year > 2100 || !Number.isFinite(unitSaving) || unitSaving <= 0 || !Number.isSafeInteger(annualShipments) || annualShipments <= 0 || !Number.isFinite(unitSaving*annualShipments)) throw new Error('项目、有效年度、量产降本和年发货量必须填写');
  await invoke('create_database_backup', { description:`关键成本进展保存前 · ${projectName}` });
  await d.execute('BEGIN');
  try {
  if (isDataLocked()) throw new Error('请先登录后录入年度测算');
  let id = Number(data.id || 0);
  const linkedIds = new Set((await d.select<any[]>('SELECT saving_detail_json FROM project_measures')).map(row => measureAnnualSync(row.saving_detail_json)?.savingId).filter(Boolean));
  const linkedScopes = (await d.select<any[]>('SELECT id,part_id,part_name,part_model FROM production_cost_savings WHERE project_id=? AND saving_year=?', [storedProjectId,year])).filter(row=>linkedIds.has(Number(row.id)));
  if (linkedScopes.some(row=>row.part_name==='整机报价' || (partId>0 && Number(row.part_id)===partId) || (row.part_name===partName && row.part_model===partModel))) throw new Error('此范围已有谈价成果年度测算，请从原跟进复核，避免重复计入');
  if (id) {
    if (linkedIds.has(id)) throw new Error('此年度测算来自谈价成果，请从原跟进修改，避免重复维护');
    const changed = await d.execute('UPDATE production_cost_savings SET project_id=?, project_code=?, project_name=?, project_bom_id=?, part_id=?, part_name=?, part_model=?, module_name=?, saving_year=?, unit_saving=?, annual_shipments=?, note=?, updated_at=datetime(\'now\',\'localtime\') WHERE id=?', [storedProjectId, projectCode, projectName, projectBomId, partId, partName, partModel, moduleName, year, unitSaving, annualShipments, data.note || '', id]);
    if (!changed.rowsAffected) throw new Error('年度测算记录不存在');
  } else {
    const matches = projectBomId > 0
      ? await d.select<any[]>('SELECT id FROM production_cost_savings WHERE project_id=? AND saving_year=? AND project_bom_id=?', [storedProjectId, year, projectBomId])
      : await d.select<any[]>('SELECT id FROM production_cost_savings WHERE project_id=? AND saving_year=? AND project_bom_id=0 AND part_id=? AND part_name=? AND part_model=?', [storedProjectId, year, partId, partName, partModel]);
    if (matches.some(row => linkedIds.has(Number(row.id)))) throw new Error('此范围已有谈价成果年度测算，请从原跟进复核，避免重复计入');
    if (matches.length > 1) throw new Error('同一范围有多条年度测算，请先核对已有记录');
    const existing = matches[0];
    if (existing?.id) {
      id = Number(existing.id);
      await d.execute('UPDATE production_cost_savings SET project_code=?, project_name=?, project_bom_id=?, part_id=?, part_name=?, part_model=?, module_name=?, unit_saving=?, annual_shipments=?, note=?, updated_at=datetime(\'now\',\'localtime\') WHERE id=?', [projectCode, projectName, projectBomId, partId, partName, partModel, moduleName, unitSaving, annualShipments, data.note || '', id]);
    } else {
      const result = await d.execute('INSERT INTO production_cost_savings (project_id, project_code, project_name, project_bom_id, part_id, part_name, part_model, module_name, saving_year, unit_saving, annual_shipments, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [storedProjectId, projectCode, projectName, projectBomId, partId, partName, partModel, moduleName, year, unitSaving, annualShipments, data.note || '']);
      id = Number(result.lastInsertId || 0);
    }
  }
  const logs = await d.select<any[]>("SELECT id,evidence_json FROM work_logs WHERE project_id=? AND record_type='cost_progress'", [storedProjectId]);
  const priorLog = logs.find(row => { try { return JSON.parse(row.evidence_json || '[]').includes(`production_cost_savings#${id}`); } catch { return false; } });
  await writeSavingWorkLog(d,id,storedProjectId,projectName,`${moduleName ? `${moduleName} / ` : ''}${partName || '项目器件'}${partModel ? `（${partModel}）` : ''}：单台降本 ¥${formatMoney(unitSaving)}，年度发货量 ${annualShipments.toLocaleString()} 台，预计年度成本收益 ¥${formatMoney((unitSaving * annualShipments))}。${data.note ? ` 原因：${data.note}` : ''}`,undefined,priorLog?.id);
  await d.execute('COMMIT');
  window.dispatchEvent(new Event('costhub-data-safety-updated'));
  return id;
  } catch (error) { await d.execute('ROLLBACK').catch(() => {}); throw error; }
}

export async function deleteProductionCostSaving(id: number) {
  const d=await getDb();
  if ((await d.select<any[]>('SELECT saving_detail_json FROM project_measures')).some(row=>measureAnnualSync(row.saving_detail_json)?.savingId===id)) throw new Error('此年度测算关联谈价成果，请在原跟进中撤回同步');
  await d.execute('DELETE FROM production_cost_savings WHERE id=?', [id]);
}



// ==================== Project Targets ====================
export async function getTargets(projectId: number) { return (await getDb()).select<any[]>("SELECT * FROM project_targets WHERE project_id = ? AND COALESCE(status,'draft') <> 'superseded' ORDER BY domain", [projectId]); }


export async function saveTarget(data: any) {
  const d = await getDb();
  const projectId=data.id?(await d.select<any[]>('SELECT project_id FROM project_targets WHERE id=?',[data.id]))[0]?.project_id:data.project_id;
  let id=data.id;
  if (data.id) await d.execute('UPDATE project_targets SET domain=?, target_cost=?, remark=? WHERE id=?', [data.domain, data.target_cost || 0, data.remark || '', data.id]);
  else { const r = await d.execute('INSERT INTO project_targets (project_id, domain, target_cost, remark) VALUES (?,?,?,?)', [data.project_id, data.domain, data.target_cost || 0, data.remark || '']); id=r.lastInsertId; }
  if(projectId && typeof window!=='undefined')window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId}}));
  return id;
}


export async function deleteTarget(id: number) {
  const d=await getDb(),row=(await d.select<any[]>('SELECT project_id FROM project_targets WHERE id=?',[id]))[0];
  await d.execute('DELETE FROM project_targets WHERE id = ?', [id]);
  if(row && typeof window!=='undefined')window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:row.project_id}}));
}

// ===== 目标成本分配明细（2026-08-28 用户：目标制定直接做到位——特性级分配持久化，重开不丢） =====
let targetFeatureEnsured = false;
async function ensureTargetFeatureTable() {
  if (targetFeatureEnsured) return;
  try {
    await (await getDb()).execute("CREATE TABLE IF NOT EXISTS project_target_features (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, domain TEXT DEFAULT '', feature_name TEXT DEFAULT '', is_new INTEGER DEFAULT 0, voice INTEGER DEFAULT 0, prev_cost REAL DEFAULT 0, target_cost REAL DEFAULT 0, sort_order INTEGER DEFAULT 0)");
    targetFeatureEnsured = true;
  } catch { }
}

export async function getProjectBOMCustomColumns(projectId: number) {
  return (await getDb()).select<any[]>(
    'SELECT id, project_id, field_key, title, data_type, sort_order FROM project_bom_custom_columns WHERE project_id = ? ORDER BY sort_order, id',
    [projectId]
  );
}

export async function saveProjectBOMCustomColumn(projectId: number, data: { title: string; fieldKey: string; dataType?: 'text' | 'number'; sortOrder?: number }) {
  const title = String(data.title || '').trim().slice(0, 40);
  const fieldKey = String(data.fieldKey || '').trim().replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]/g, '_').slice(0, 60);
  if (!title || !fieldKey) throw new Error('自定义列名称不能为空');
  const result = await (await getDb()).execute(
    'INSERT INTO project_bom_custom_columns (project_id, field_key, title, data_type, sort_order) VALUES (?,?,?,?,?) ON CONFLICT(project_id, field_key) DO UPDATE SET title=excluded.title, data_type=excluded.data_type, sort_order=excluded.sort_order',
    [projectId, fieldKey, title, data.dataType === 'number' ? 'number' : 'text', data.sortOrder || 0]
  );
  return result.lastInsertId;
}

export async function deleteProjectBOMCustomColumn(id: number) {
  await (await getDb()).execute('DELETE FROM project_bom_custom_columns WHERE id = ?', [id]);
}

export async function updateBOMCustomData(id: number, customData: Record<string, unknown>) {
  await (await getDb()).execute('UPDATE project_boms SET custom_data = ? WHERE id = ?', [JSON.stringify(customData || {}), id]);
}
export async function getTargetFeatures(projectId: number) {
  try { await ensureTargetFeatureTable(); return (await getDb()).select<any[]>('SELECT * FROM project_target_features WHERE project_id = ? ORDER BY sort_order, id', [projectId]); } catch { return []; }
}
export async function saveTargetFeatures(projectId: number, features: { domain: string; feature_name: string; is_new?: number; voice?: number; prev_cost?: number; target_cost: number; sort_order?: number }[]) {
  try {
    await ensureTargetFeatureTable();
    const d = await getDb();
    await d.execute('DELETE FROM project_target_features WHERE project_id = ?', [projectId]);
    for (const f of features || []) {
      await d.execute('INSERT INTO project_target_features (project_id, domain, feature_name, is_new, voice, prev_cost, target_cost, sort_order) VALUES (?,?,?,?,?,?,?,?)',
        [projectId, f.domain, f.feature_name, f.is_new ? 1 : 0, f.voice || 0, f.prev_cost || 0, f.target_cost || 0, f.sort_order || 0]);
    }
    return true;
  } catch { return false; }
}



// ==================== 整机供应商（ODM） ====================
// ODM 供应商：承接整机生产制造，提供部分或全部物料，报价为整机报价（project_suppliers 表）

export async function getProjectSuppliers(projectId: number) {
  return (await getDb()).select<any[]>(
    'SELECT * FROM project_suppliers WHERE project_id = ? ORDER BY is_active DESC, id DESC',
    [projectId]
  );
}



export async function saveProjectSupplier(data: any) {
  data = { ...data, supplier_name: String(data.supplier_name || '').trim() };
  if (!data.supplier_name) throw new Error('供应商名称不能为空');
  const d = await getDb();
  if (data.id) {
    await d.execute(
      "UPDATE project_suppliers SET supplier_name=?, quoted_price=?, share_ratio=?, is_active=?, remark=?, updated_at=datetime('now','localtime') WHERE id=?",
      [data.supplier_name, data.quoted_price || 0, data.share_ratio || 0, data.is_active ? 1 : 0, data.remark || '', data.id]
    );
    return data.id;
  } else {
    const r = await d.execute(
      'INSERT INTO project_suppliers (project_id, supplier_name, quoted_price, share_ratio, is_active, remark) VALUES (?,?,?,?,?,?)',
      [data.project_id, data.supplier_name, data.quoted_price || 0, data.share_ratio || 0, data.is_active ? 1 : 0, data.remark || '']
    );
    return r.lastInsertId;
  }
}



export async function deleteProjectSupplier(id: number) {
  await (await getDb()).execute('DELETE FROM project_suppliers WHERE id = ?', [id]);
}



// 整机供应商报价历史（project_supplier_price_history 表）
export async function getProjectSupplierPriceHistory(supplierId: number) {
  return (await getDb()).select<any[]>(
    'SELECT * FROM project_supplier_price_history WHERE supplier_id = ? ORDER BY changed_at DESC',
    [supplierId]
  );
}



export async function saveProjectSupplierPriceHistory(data: any) {
  const d = await getDb();
  const r = await d.execute(
    'INSERT INTO project_supplier_price_history (supplier_id, old_price, new_price, change_reason) VALUES (?,?,?,?)',
    [data.supplier_id, data.old_price || 0, data.new_price || 0, data.change_reason || '']
  );
  return r.lastInsertId;
}

// ===== AI 分析结论写回（2026-08-18 用户：AI 分析后结论记录到已有功能） =====
let analysisEnsured = false;
async function ensureAnalysisTables() {
  if (analysisEnsured) return;
  const d = await getDb();
  try { await d.execute(`CREATE TABLE IF NOT EXISTS project_analysis_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    project_code TEXT DEFAULT '',
    conclusion TEXT NOT NULL,
    source TEXT DEFAULT 'ai_analysis',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`); } catch { }
  try { await d.execute(`CREATE TABLE IF NOT EXISTS quote_review_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    quote_input TEXT DEFAULT '',
    verdict_summary TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`); } catch { }
  analysisEnsured = true;
}
export async function saveProjectAnalysis(projectId: number, projectCode: string, conclusion: string) {
  await ensureAnalysisTables();
  const r = await (await getDb()).execute('INSERT INTO project_analysis_logs (project_id, project_code, conclusion) VALUES (?,?,?)', [projectId, projectCode || '', conclusion || '']);
  return Number(r.lastInsertId) || 0;
}
export async function getProjectAnalysis(limit = 8): Promise<any[]> {
  await ensureAnalysisTables();
  return (await getDb()).select<any[]>('SELECT * FROM project_analysis_logs ORDER BY id DESC LIMIT ?', [limit]);
}
export async function saveQuoteReviewLog(quoteInput: string, verdictSummary: string) {
  await ensureAnalysisTables();
  const r = await (await getDb()).execute('INSERT INTO quote_review_logs (quote_input, verdict_summary) VALUES (?,?)', [String(quoteInput || '').slice(0, 2000), String(verdictSummary || '').slice(0, 4000)]);
  return Number(r.lastInsertId) || 0;
}
export async function getQuoteReviewLogs(limit = 10): Promise<any[]> {
  await ensureAnalysisTables();
  return (await getDb()).select<any[]>('SELECT * FROM quote_review_logs ORDER BY id DESC LIMIT ?', [limit]);
}

export async function getProductionSavingYears(): Promise<number[]> {
  const rows = await (await getDb()).select<{ year: number }[]>(`SELECT DISTINCT saving_year AS year FROM production_cost_savings WHERE saving_year IS NOT NULL ORDER BY saving_year DESC`);
  return rows.map(row => Number(row.year)).filter(Number.isInteger);
}
