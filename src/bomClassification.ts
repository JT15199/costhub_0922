import type { BomRow } from './skuCalc';
import { reviewSheet, type QuoteWorkbook, type ReviewLine } from './quoteImportReview';

export const CLASSIFICATION_FIELDS = { main_category: '大类', sub_category: '子类', module_name: '模块' } as const;
export type ClassificationPatch = Partial<Record<keyof typeof CLASSIFICATION_FIELDS, string>>;
export type ClassificationDraft = { skuId:number; config:string; bindings:Record<string,number>; bom:string; skus:string };
const identity = (row: BomRow) => JSON.stringify([row.part_name, row.part_model || '', row.part_specs || ''].map(value => String(value).trim()));
const originalLocation = (row: BomRow) => {
  let source: any = {}; try { source = JSON.parse(row.custom_data || '{}'); } catch { /* 旧行没有来源标识 */ }
  return [row.source_sheet ?? source.source_sheet, row.source_row ?? source.source_row];
};
export function classificationBasis(rows:BomRow[],batches:{id:number;sourceFileHash:string;sourceFileName:string}[]) {
  const sources=new Map(batches.map(batch=>[batch.id,batch]));
  return rows.map(row=>{let metadata:any={};try{metadata=JSON.parse(row.custom_data || '{}');}catch{/* 旧行没有原稿标识 */}return {...row,_classificationSource:sources.get(metadata.quote_batch_id)};});
}
export function classificationRowLabel(row:BomRow,index:number) {
  const [sheet,sourceRow]=originalLocation(row);
  return `当前第 ${index+1} 行 · ${row.module_name || '待研发'} · ${sheet && sourceRow?`原表 ${sheet} 第 ${sourceRow} 行`:row.part_model || '无型号'}`;
}
export function classificationExportRows(rows:BomRow[],config:string) {
  return rows.map(row=>{const [sheet,sourceRow]=originalLocation(row);return {'CostHub用途':'仅补分类／模块',配置:config,模块:row.module_name || '',大类:row.main_category || '',子类:row.sub_category || '',器件名称:row.part_name,型号:row.part_model || '',规格:row.part_specs || '',原文件SHA256:row._classificationSource?.sourceFileHash || '',原工作表:sheet || '',原行:sourceRow || ''};});
}
export function isClassificationWorkbook(book:QuoteWorkbook) {
  const sheets=book.sheets.filter(sheet=>sheet.mapping.map.name!=null);
  return sheets.length>0 && sheets.every(sheet=>{const column=sheet.rows[sheet.mapping.row]?.findIndex(value=>value==='CostHub用途') ?? -1,lines=reviewSheet(sheet).filter(line=>line.included);return column>=0 && lines.length>0 && lines.every(line=>sheet.rows[line.source_row-1]?.[column]==='仅补分类／模块');});
}
export function classificationPatches(book: QuoteWorkbook, lines: ReviewLine[]):{line:ReviewLine;patch:ClassificationPatch;origin?:{hash:string;sheet:string;row:number}}[] {
  const originals = new Map(book.sheets.flatMap(sheet => reviewSheet(sheet)).map(line => [line.review_id, line]));
  return lines.filter(line => line.included).map(line => {
    const sheet = book.sheets.find(s => s.name === line.source_sheet), original = originals.get(line.review_id);
    if (!sheet || !original || original.raw_name !== line.raw_name || (original.raw_model || '') !== (line.raw_model || '') || (original.raw_specs || '') !== (line.raw_specs || '')) throw new Error(`${line.source_sheet} 第 ${line.source_row} 行与原表器件身份不一致，请核对原行`);
    const patch: ClassificationPatch = {};
    for (const [field, header] of [['main_category', 'mainCategory'], ['sub_category', 'subCategory'], ['module_name', 'module']] as const) {
      const column = sheet.mapping.map[header], range = column == null ? undefined : sheet.merges?.find(r => r.s.c === column && r.e.c === column && r.s.r <= line.source_row - 1 && r.e.r >= line.source_row - 1);
      const raw = column == null ? '' : String(sheet.rows[range?.s.r ?? line.source_row - 1]?.[column] ?? '').trim();
      const value = String(line[field] || '').trim();
      // 空格不会清空已有分类；未映射或规则猜测出的字段不会冒充研发结论。
      if (value && (raw || value !== String(original[field] || '').trim()) && value !== '待研发分模块') {
        if (value.length > 160) throw new Error(`${line.source_sheet} 第 ${line.source_row} 行分类超过 160 字`);
        patch[field] = value;
      }
    }
    const columnValue=(names:string[])=>{const index=(sheet.rows[sheet.mapping.row] || []).findIndex(value=>names.includes(String(value ?? '').trim()));return index<0?'':String(sheet.rows[line.source_row-1]?.[index] ?? '').trim();};
    const hash=columnValue(['原文件SHA256','原稿SHA256','原文件哈希']),sourceSheet=columnValue(['原工作表','来源工作表','工作表']),sourceRow=Number(columnValue(['原行','来源行','原始行号']));
    const origin=/^[a-f0-9]{64}$/i.test(hash) && sourceSheet && Number.isSafeInteger(sourceRow) && sourceRow>0 ? {hash:hash.toLowerCase(),sheet:sourceSheet,row:sourceRow} : undefined;
    return { line, patch, origin };
  }).filter(item => Object.keys(item.patch).length);
}

export function planBomClassification(boms: BomRow[], input: ReturnType<typeof classificationPatches>, bindings: Record<string, number> = {}) {
  const used = new Set<number>(), rows = boms.map(row => ({ ...row }));
  const keys=boms.map(identity),byIdentity=new Map<string,number[]>(),byOrigin=new Map<string,number[]>(),groups=new Map<string,{count:number;patch:string;uniform:boolean}>(),nextUnused=new Map<string,number>();
  const originKey=(key:string,hash:string,sheet:unknown,row:unknown)=>JSON.stringify([key,hash,sheet,row]);
  boms.forEach((row,index)=>{const key=keys[index];if(!byIdentity.has(key))byIdentity.set(key,[]);byIdentity.get(key)!.push(index);const hash=row._classificationSource?.sourceFileHash?.toLowerCase(),[sheet,sourceRow]=originalLocation(row);if(hash&&sheet&&sourceRow){const source=originKey(key,hash,sheet,sourceRow);if(!byOrigin.has(source))byOrigin.set(source,[]);byOrigin.get(source)!.push(index);}});
  for(const {line,patch}of input){const key=identity({part_name:line.raw_name,part_model:line.raw_model,part_specs:line.raw_specs}),value=JSON.stringify(patch),group=groups.get(key);if(group){group.count++;group.uniform&&=group.patch===value;}else groups.set(key,{count:1,patch:value,uniform:true});}
  const changes = input.map(({ line, patch,origin }) => {
    const key = identity({ part_name: line.raw_name, part_model: line.raw_model, part_specs: line.raw_specs });
    const candidates = byIdentity.get(key) || [];
    let index = bindings[line.review_id];
    if (index != null && (!Number.isSafeInteger(index) || keys[index]!==key)) throw new Error(`${line.source_sheet} 第 ${line.source_row} 行的人工对应无效，请重新选择同名、同型号和规格的原行`);
    if (index == null) {
      // 新文件的同名工作表/相同行号不等于同一原稿。重复行只接受完整的来源标识。
      const located = origin?byOrigin.get(originKey(key,origin.hash,origin.sheet,origin.row)) || []:[];
      if (located.length === 1) index = located[0];
      else if (candidates.length === 1) index = candidates[0];
      else if (candidates.length > 1) {
        const group=groups.get(key)!;
        if(group.count===candidates.length && group.uniform){let next=nextUnused.get(key) || 0;while(next<candidates.length && used.has(candidates[next]))next++;index=candidates[next];nextUnused.set(key,next+1);}
      }
    }
    const issue = index == null ? candidates.length ? '同料多行，不能唯一对应；选择原行后再保存' : '未找到同名、同型号和规格的器件（区分大小写）；请核对配置或原表。仅补分类不会新增器件' : used.has(index) ? '多条来源行指向同一原行，请分别选择' : '';
    if (!issue) { used.add(index); Object.assign(rows[index], patch); }
    return { id: line.review_id, sheet: line.source_sheet, row: line.source_row, name: line.raw_name, patch, index: index ?? null, candidates, issue, before: index == null ? null : boms[index], changed: !issue && Object.entries(patch).some(([field, value]) => String(boms[index][field] || '') !== value) };
  });
  return { rows, changes, issues: changes.filter(row => row.issue), changed: changes.filter(row => row.changed).length };
}
