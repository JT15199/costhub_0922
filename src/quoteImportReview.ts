import * as XLSX from 'xlsx';
import { detectHeaders, inferSupplierName, parseTenderRows, type HeaderKey } from './tenderImport';
import { quoteNumber, quoteTermsIssues, resolveQuotePrice, type QuoteTerms } from './tenderQuote';
import type { ImportTenderQuoteInput, TenderQuoteLineInput } from './db/tender';
import { classifyByModule, needsBoardAssignment } from './moduleRules';
import { effectiveSkuBom, sameSkuMaterial, type BomRow } from './skuCalc';
import {priceDate} from './priceDate';
import {currencyColumn, currencyDeclaration, currencyCodes} from './priceCurrency';
import { materialText, normalizeTenderSpec } from './tenderAlignment';

export interface ReviewSheet { name: string; rows: unknown[][]; formulaGaps: string[]; merges?: XLSX.Range[]; mapping: { row: number; map: Partial<Record<HeaderKey, number>> }; }
export interface QuoteWorkbook { name: string; hash: string; base64: string; sheets: ReviewSheet[]; date1904?: boolean; }

// Only explicit labels and mapped total cells are adopted; conflicting sheets stay unresolved.
export function quoteHeaderFacts(sheets:ReviewSheet[],choices:QuoteSheetChoice[]) {
  const suppliers=new Set<string>(),dates=new Set<string>(),taxes=new Set<string>(),currencies=new Set<string>(),totals=new Map<string,number[]>();
  const currency=(text:string)=>currencyCodes(text).forEach(code=>currencies.add(code));
  const included=sheets.filter(sheet=>choices.some(choice=>choice.name===sheet.name && choice.kind==='configuration'));
  for(const sheet of included){
    for(const row of sheet.rows.slice(0,sheet.mapping.row))for(let column=0;column<row.length;column++){
      const label=String(row[column] ?? '').normalize('NFKC').trim(),value=String(row[column+1] ?? '').trim();
      if(/^(?:供应商|供应商名称|Supplier(?: Name)?)[：:]?$/i.test(label) && value && value.length<=160)suppliers.add(value);
      const declared=currencyDeclaration(row,column);
      if(declared!==undefined)currency(declared);
      if(/^(?:报价日期|报价时间|Quote Date)[：:]?$/i.test(label)){
        const match=/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(value);if(match){const date=`${match[1]}-${match[2].padStart(2,'0')}-${match[3].padStart(2,'0')}`;try{priceDate(date);dates.add(date);}catch{}}
      }
    }
    const currencyColumns=sheet.rows[sheet.mapping.row]?.flatMap((h,i)=>currencyColumn(h)?[i]:[]) || [];
    for(const row of sheet.rows.slice(sheet.mapping.row+1))for(const i of currencyColumns)if(row[i])currency(String(row[i]));
    const priceColumns=['unitPrice','lineTotal'].flatMap(key=>sheet.mapping.map[key as HeaderKey]==null?[]:[sheet.mapping.map[key as HeaderKey]!]);
    for(const column of priceColumns){const header=String(sheet.rows[sheet.mapping.row]?.[column] || '');currency(header);if(/未税|不含税/.test(header))taxes.add('exclusive');else if(/含税/.test(header))taxes.add('inclusive');}
    const config=choices.find(choice=>choice.name===sheet.name)!.config;
    if(included.filter(other=>choices.find(choice=>choice.name===other.name)?.config===config).length!==1)continue;
    for(let rowIndex=sheet.mapping.row+1;rowIndex<sheet.rows.length;rowIndex++){
      const row=sheet.rows[rowIndex],label=String(row[sheet.mapping.map.name ?? -1] ?? '').trim();
      if(!/^(?:总计|合计|总价|整机总价|整机报价|TOTAL)(?:[\s：:（(].*)?$/i.test(label) || sheet.formulaGaps.some(cell=>XLSX.utils.decode_cell(cell).r===rowIndex))continue;
      const value=quoteNumber(row[sheet.mapping.map.lineTotal ?? sheet.mapping.map.unitPrice ?? -1]);
      if(value!=null && value>=0){const prices=totals.get(config) || [];prices.push(value);totals.set(config,prices);}
    }
  }
  return {supplier:suppliers.size===1?[...suppliers][0]:'',supplierConflict:suppliers.size>1,date:dates.size===1?[...dates][0]:'',currency:currencies.size===1?[...currencies][0]:currencies.size>1?'unknown':'',taxMode:taxes.size===1?[...taxes][0]:taxes.size>1?'unknown':'',prices:Object.fromEntries([...totals].filter(([,values])=>new Set(values).size===1).map(([config,values])=>[config,values[0]])) as Record<string,number>};
}
export interface QuoteSheetChoice {
  name: string;
  kind: 'configuration' | 'history' | 'reference' | 'pending';
  config: string;
  version: string;
  reason: string;
  lineCount: number;
  total: number | null;
}
export interface ReviewLine extends TenderQuoteLineInput {
  review_id: string; source_sheet: string; included: boolean; acknowledged: boolean;
  main_category: string; unit: string; original: unknown[];
  suggested?: boolean; ai_note?: string;
  config?: string; module_origin?: string; boardRef?:string;
}
export interface SkuImportIntent { skuId?:number; code:string; name:string; sourceConfig?:string; replaceModules?:string[]; }
export interface QuoteSubmissionDraft {
  book:QuoteWorkbook; lines:ReviewLine[]; supplier:string; terms:QuoteTerms; quoteDate:string;
  machine:number|null; differenceNote:string; applyBOM:boolean; multiConfig:boolean; baseConfig:string;
  quoteKind:'exploratory'|'bid'; configPrices:Record<string,number>; sheetChoices:QuoteSheetChoice[];
  skuIntent?:SkuImportIntent|null; expectedBOM:string; expectedSkus:string; expectedTarget:string;
}

export function quoteSubmissionInput(projectId:number, draft:QuoteSubmissionDraft):ImportTenderQuoteInput {
  const {book, supplier, terms, skuIntent, multiConfig, baseConfig, applyBOM, quoteKind, sheetChoices}=draft;
  const scope=skuIntent ? draft.lines.filter(row=>row.config===skuIntent.sourceConfig) : draft.lines;
  const {blocking}=reviewIssueRows(scope,importReviewIssues(draft.lines,book.sheets),applyBOM || !!skuIntent);
  const first=blocking[0];
  if(first) throw new Error(`还有 ${blocking.length} 行需修正，首处在「${first.source_sheet}」第 ${first.source_row} 行。请打开报价审核定位`);
  if(book.sheets.length>1)validateQuoteSheetChoices(sheetChoices,draft.lines,true);
  if(!multiConfig && !skuIntent && new Set(scope.filter(row=>row.included).map(row=>row.config || '')).size>1)throw new Error('同一批含多个配置，请指定基础配置并分开保存');
  const approvedRows=draft.lines.map(row=>({...row,module_name:row.module_name?.trim() || PENDING_MODULE,acknowledged:true}));
  const sourceConfig=skuIntent?.sourceConfig || (multiConfig ? baseConfig : undefined);
  const lines=reviewedLines(sourceConfig!==undefined ? approvedRows.filter(row=>row.config===sourceConfig) : approvedRows);
  if(!supplier?.trim() || !lines.length)throw new Error('请到审核稿填写供应商，并选择包含有效明细的来源配置');
  return {...terms,project_id:projectId,supplier_name:supplier.trim(),source_file_name:book.name,source_file_hash:book.hash,
    stage:quoteKind==='bid'?'招标报价':'摸底报价',terms_confirmed:quoteTermsIssues({...terms,terms_confirmed:true}).length===0,lines,
    review:{confirmed:true,quantityBasisConfirmed:true,workbookBase64:book.base64,
      originalSheets:book.sheets.map(({name,rows,formulaGaps})=>({name,rows,formulaGaps})),
      reviewedRows:approvedRows,mappings:book.sheets.map(({name,mapping})=>({name,mapping})),quotedDate:draft.quoteDate,
      machineTotal:draft.machine,differenceNote:draft.differenceNote,applyBOM,expectedBOMFingerprint:draft.expectedBOM,
      baseConfig:multiConfig && !skuIntent?baseConfig:undefined,configurationsComplete:true,
      sheetChoices:book.sheets.length>1?sheetChoices:undefined,sheetRelationshipsConfirmed:true,expectedSkuFingerprint:draft.expectedSkus,updateExistingSkus:true,
      quoteKind,configPrices:Object.fromEntries(Object.entries(draft.configPrices || {}).filter(([config])=>scope.some(row=>row.included && row.config===config))),
      skuTarget:skuIntent?{...skuIntent,sourceConfig:skuIntent.sourceConfig || '',expectedFingerprint:draft.expectedTarget,completeConfirmed:true}:undefined}};
}
export const PENDING_MODULE = '待研发分模块';
const canSuggestModule = (l:ReviewLine) => !l.module_name?.trim() || l.module_name===PENDING_MODULE || (l.module_origin==='规则建议' && l.suggested && !l.acknowledged);

/** 只按原稿位置补尚未确认的模块；名称/型号无法替代原行身份。 */
export function supplementModules(lines: ReviewLine[], assignments: { sheet:string; row:number; module:string; note?:string;main_category?:string }[], origin = 'AI补充建议') {
  const seen = new Set<string>();
  for (const a of assignments) {
    const key = `${a.sheet}:${a.row}`;
    if (!Number.isSafeInteger(a.row) || a.row < 1 || !a.module?.trim() || seen.has(key) || !lines.some(l => l.review_id === key)) throw new Error('模块补充须对应唯一的原工作表和原行号');
    seen.add(key);
  }
  let changed = 0;
  const next = lines.map(l => {
    const a = assignments.find(a => `${a.sheet}:${a.row}` === l.review_id);
    if (!a || !l.included || !canSuggestModule(l)) return l;
    if (origin === 'AI补充建议' && a.module.trim()!==PENDING_MODULE && !classifyByModule(l.raw_name)) return l;
    changed++;
    return { ...l,module_name:a.module.trim(),main_category:l.main_category || (origin==='已有项目参考'?a.main_category || '':''),module_origin:origin,suggested:true,acknowledged:false,ai_note:a.note || origin };
  });
  return { lines:next, changed };
}

export function referenceModuleSuggestions(lines: ReviewLine[], boms: any[], code: string) {
  return lines.flatMap(l => {
    if (!l.included || !canSuggestModule(l)) return [];
    // 型号相同不能证明板卡归属；非电子整件可参考真实历史分类，仍须人工确认。
    if (needsBoardAssignment(l.raw_name)) return [];
    if (!l.raw_model?.trim()) return [];
    const matches = boms.filter(b => b.part_name === l.raw_name && b.part_model === l.raw_model && (b.part_specs || '') === (l.raw_specs || '') && b.module_name && b.module_name !== PENDING_MODULE && (classifyByModule(l.raw_name) || ['结构类','包材类','线材类','加工费类','电源类','软件类'].includes(b.main_category)));
    const modules = [...new Set(matches.map(b => b.module_name))];
    const categories=[...new Set(matches.map(b=>b.main_category).filter(Boolean))];
    return modules.length === 1 ? [{ sheet:l.source_sheet,row:l.source_row,module:modules[0] as string,...(categories.length===1?{main_category:categories[0] as string}:{}),note:`参考项目 ${code} 同名称/型号/规格；仍需核对板卡归属` }] : [];
  });
}

export function boardModuleSuggestions(lines:ReviewLine[], confirmed:ReviewLine[]) {
  const exactKey=(row:ReviewLine)=>row.boardRef && (row.raw_model?.trim() || row.raw_specs?.trim()) ?
    JSON.stringify([row.boardRef,materialText(row.raw_model),normalizeTenderSpec(row.raw_specs),row.raw_model?'':materialText(row.raw_name)]) : '';
  const modules=new Map<string,Set<string>>();
  for(const row of confirmed){
    const key=exactKey(row),module=row.module_name?.trim();
    if(!key || !row.included || !row.acknowledged || !module || module===PENDING_MODULE ||
        !['原报价','人工编辑','研发清单'].includes(row.module_origin || ''))continue;
    const matches=modules.get(key) || new Set<string>();
    matches.add(module);modules.set(key,matches);
  }
  return lines.flatMap(row=>{
    const matches=modules.get(exactKey(row));
    return row.included && canSuggestModule(row) && matches?.size===1 ?
      [{sheet:row.source_sheet,row:row.source_row,module:[...matches][0],note:'同板卡料号、版本、位号与物料的已确认归属'}] : [];
  });
}

/** 交付件只从真实审核行生成，不由模型转录财务事实；配置分表、重复原行保留。 */
export function quoteReviewWorkbookSheets(book: QuoteWorkbook, lines: ReviewLine[], revision: string) {
  const issues=importReviewIssues(lines,book.sheets), groups=new Map<string,ReviewLine[]>(), used=new Set<string>();
  for(const line of lines.filter(l=>l.included)){const config=line.config || '基础配置';if(!groups.has(config))groups.set(config,[]);groups.get(config)!.push(line);}
  if(!groups.size)throw new Error('审核稿没有纳入的 BOM 行，请先核对工作表');
  return [...groups].map(([config,rows])=>{
    const base=config.replace(/[\[\]*?:/\\']/g,'_').slice(0,25) || '基础配置';let name=base;
    for(let suffix=2;used.has(name.toLowerCase());suffix++)name=base+'_'+suffix;used.add(name.toLowerCase());
    return {name,rows:[['模块','名称','型号','规格','数量','单位','单价','小计','大类','子类','备注','配置','原文件SHA256','原工作表','原行号','原文件','草稿版本'],...rows.map(l=>[l.module_name || PENDING_MODULE,l.raw_name,l.raw_model || '',l.raw_specs || '',l.quantity,l.unit || '',l.unit_price,l.line_total,l.main_category,l.sub_category || '',[l.remark,l.ai_note,l.suggested&&!l.acknowledged?'模块为待复核建议':'',...(issues.get(l.review_id)||[])].filter(Boolean).join('；'),config,book.hash,l.source_sheet,l.source_row,book.name,revision])]};
  });
}

export function notifyQuoteReviewReady(requestId: string | undefined, error?: unknown) {
  if(requestId)window.dispatchEvent(new CustomEvent('costhub-quote-review-ready',{detail:{requestId,error:error?String((error as Error)?.message || error):''}}));
}

/** 等审核页完成真实解析／保存再返回，后续导出不与初始草稿保存竞跑。 */
export function requestQuoteReview(detail: Record<string,unknown>, signal?: AbortSignal): Promise<void> {
  if(signal?.aborted)return Promise.reject(new Error('本轮已取消，审核请求未发送'));
  return new Promise((resolve,reject)=>{
    const requestId=crypto.randomUUID();
    const finish=(error?:unknown)=>{clearTimeout(timer);window.removeEventListener('costhub-quote-review-ready',ready);signal?.removeEventListener('abort',abort);if((window as any).__costhub_pending_quote_review?.requestId===requestId)delete (window as any).__costhub_pending_quote_review;error?reject(error):resolve();};
    const ready=(event:Event)=>{const result=(event as CustomEvent).detail;if(result?.requestId===requestId)finish(result.error?new Error(result.error):undefined);};
    const abort=()=>finish(new Error('本轮已取消；已打开的审核稿保留，未提交业务 BOM'));
    const timer=setTimeout(()=>finish(new Error('审核入口尚未确认完成，请查看项目审核页；原附件保留，未提交业务 BOM')),30_000);
    window.addEventListener('costhub-quote-review-ready',ready);signal?.addEventListener('abort',abort,{once:true});
    const request={...detail,requestId};(window as any).__costhub_pending_quote_review=request;
    window.dispatchEvent(new CustomEvent('costhub-open-project',{detail:{pid:detail.projectId,tab:'analysis'}}));
    window.dispatchEvent(new CustomEvent('costhub-quote-review-request',{detail:request}));
  });
}

export function moduleAssignmentSheet(lines: ReviewLine[], hash: string) {
  return [['原文件SHA256','工作表','原行号','器件名称','型号','规格','模块'], ...lines.filter(l => l.included && (!l.module_name || l.module_name === PENDING_MODULE)).map(l => [hash,l.source_sheet,l.source_row,l.raw_name,l.raw_model || '',l.raw_specs || '',''])];
}

export function readModuleAssignments(rows: unknown[][], lines: ReviewLine[], hash: string) {
  const assignments: {sheet:string;row:number;module:string}[] = [];
  if (JSON.stringify(rows[0]) !== JSON.stringify(moduleAssignmentSheet([],hash)[0])) throw new Error('请使用导出的研发分模块清单，保留表头与原稿标识');
  for (const row of rows.slice(1)) {
    if (!String(row[6] || '').trim()) continue; // 研发可以只填写一部分。
    const line=lines.find(l => l.source_sheet === row[1] && l.source_row === Number(row[2]));
    if (row[0] !== hash || !line || line.raw_name !== row[3] || (line.raw_model || '') !== String(row[4] || '') || (line.raw_specs || '') !== String(row[5] || '')) throw new Error('研发清单与原稿不一致，请核对文件、工作表、原行及器件信息');
    assignments.push({sheet:line.source_sheet,row:line.source_row,module:String(row[6]).trim()});
  }
  return assignments;
}

/** 固定规则只提出工作表关系；完整 BOM、版本去向和基准仍由用户审核。 */
export function analyzeQuoteSheets(sheets: ReviewSheet[]) {
  const versionPattern=/(?:^|(?<=[\u4e00-\u9fff])|[\s_（(\-])(?:v(?:er(?:sion)?)?\.?|rev\.?|版本)\s*(\d+(?:\.\d+)*|[A-Z])(?=$|[\s_）)\-])/i;
  const datePattern=/20\d{2}(?:[-/.年](?:1[0-2]|0?[1-9])[-/.月](?:3[01]|[12]\d|0?[1-9])日?|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))(?!\d)/;
  const baseHint=(value:string)=>/(基础|基准|标准|基本|(?:^|[\s_\-])(base|basic|standard)(?:$|[\s_\-]))/i.test(value);
  const rowsBySheet=sheets.map(s=>reviewSheet(s).filter(l=>l.included));
  const choices=sheets.map((sheet,index):QuoteSheetChoice=>{
    const rows=rowsBySheet[index], preamble=sheet.rows.slice(0,sheet.mapping.row);
    let explicit='';
    for(const row of preamble)for(let i=0;i<row.length;i++){
      const value=String(row[i] ?? '').trim();
      const inline=value.match(/^(?:配置(?:名称|代号)?|sku(?:\s*code)?|configuration)\s*[:：]\s*(.+)$/i);
      if(inline)explicit=inline[1].trim();
      else if(/^(?:配置(?:名称|代号)?|sku(?:\s*code)?|configuration)[:：]?$/i.test(value) && row[i+1])explicit=String(row[i+1]).trim();
    }
    const version=sheet.name.match(versionPattern), date=sheet.name.match(datePattern);
    const config=explicit || sheet.name.replace(versionPattern,' ').replace(datePattern,' ').replace(/(?:open\s*bom|bom|报价单?|成本明细|副本|copy)/gi,' ').replace(/[\s_\-（）()]+/g,' ').trim();
    const generic=!config || /^(?:sheet\s*\d*|工作表\s*\d*|明细|版本|最终|定稿)$/i.test(config);
    const recognizable=sheet.mapping.map.name!=null && (sheet.mapping.map.unitPrice!=null || sheet.mapping.map.lineTotal!=null) && rows.length>0;
    const partial=/差异(?:表|清单|bom)?|增减|变更(?:清单|表)|\b(?:delta|difference)\b/i.test(sheet.name+' '+preamble.flat().join(' '));
    const total=rows.length && rows.every(l=>resolveQuotePrice(l).priceState==='confirmed') ? rows.reduce((sum,l)=>sum+resolveQuotePrice(l).lineTotal!,0) : null;
    return {name:sheet.name,kind:!recognizable ? 'reference' : partial ? 'pending' : 'configuration',config:generic ? '未命名配置' : config,version:version?.[1] || date?.[0] || '',lineCount:rows.length,total,
      reason:!recognizable ? '未识别为器件报价明细，保留原稿' : partial ? '可能仅列差异；须补成完整 BOM，不能将缺失行视为删除' : explicit ? '原表明确标注配置，版本去向待核对' : '按工作表名称提出配置，仍需核对是否同一项目'};
  });
  const signature=(rows:ReviewLine[])=>JSON.stringify(rows.map(l=>JSON.stringify([l.raw_name,l.raw_model,l.raw_specs,l.module_name,l.quantity,l.unit_price,l.line_total])).sort());
  const moduleSheets=new Set(choices.filter(c=>c.kind==='configuration' && /^(包材|包装|加工费|费用|结构|电源|驱动)(?:明细)?$/.test(c.config) && rowsBySheet[choices.indexOf(c)].every(l=>l.module_name && c.config.startsWith(l.module_name))).map(c=>c.name));
  const unnamed=choices.filter(c=>c.kind==='configuration' && c.config==='未命名配置');
  if(unnamed.length && moduleSheets.size && choices.filter(c=>c.kind==='configuration').every(c=>c.config==='未命名配置' || moduleSheets.has(c.name)))for(const c of choices.filter(c=>c.kind==='configuration')){c.config='基础配置';c.reason=moduleSheets.has(c.name)?'可能为同一配置的模块分表，请核对后合并明细':'未标配置，模块分表暂归基础配置；请核对';}
  else moduleSheets.clear();
  for(const config of new Set(choices.filter(c=>c.kind==='configuration').map(c=>c.config))){
    const group=choices.filter(c=>c.kind==='configuration' && c.config===config && !moduleSheets.has(c.name));
    if(group.length<2)continue;
    const signatures=group.map(c=>signature(rowsBySheet[choices.indexOf(c)]));
    // 不用金额高低推断新旧，只有同一种显式版本编号才提出先后关系。
    const numeric=group.every(c=>/^\d+(?:\.\d+)*$/.test(c.version)), letters=group.every(c=>/^[A-Z]$/i.test(c.version));
    const dated=group.every(c=>/^20\d{2}/.test(c.version));
    const order=(c:QuoteSheetChoice)=>dated ? c.version.replace(/\d+/g,n=>n.length===4?n:n.padStart(2,'0')).replace(/\D/g,'') : letters ? c.version.toUpperCase() : c.version.split('.').map(n=>n.padStart(8,'0')).join('.');
    if((numeric || letters || dated) && new Set(group.map(order)).size===group.length){
      const latest=[...group].sort((a,b)=>order(b).localeCompare(order(a)))[0];
      for(const c of group){c.kind=c===latest?'configuration':'history';c.reason=c===latest ? '同一配置中版本编号较新；请确认它是本次有效报价' : `同一配置的较早版本，本次不用；较新候选为 ${latest.name}`;}
    }else if(new Set(signatures).size===1){for(const c of group.slice(1)){c.kind='history';c.reason=`与 ${group[0].name} 内容相同，作为重复原稿保留`;}}
    else for(const c of group){c.kind='pending';c.reason='同配置多张表的先后/分表关系不明确，请指定本次配置与历史版本';}
  }
  const candidates=choices.filter(c=>c.kind==='configuration');
  if(candidates.length>1 && candidates.some(c=>c.config==='未命名配置'))for(const c of candidates.filter(c=>c.config==='未命名配置')){c.kind='pending';c.reason='缺少配置标识，不能仅凭报价差异认定为 SKU';}
  const keys=rowsBySheet.map(rows=>new Set(rows.map(l=>JSON.stringify([l.raw_name,l.raw_model,l.raw_specs]))));
  const named=choices.filter(c=>c.kind==='configuration');
  if(named.length>1)for(const c of named){const names=new Set(rowsBySheet[choices.indexOf(c)].map(l=>l.raw_name));if(!named.some(other=>other!==c && (other.config===c.config || rowsBySheet[choices.indexOf(other)].some(l=>names.has(l.raw_name))))){c.kind='pending';c.reason='与其他配置没有同名器件，请核对是否同一父项目；不能直接当 SKU';}}
  // ponytail: 工作表之间按器件交集选候选基准；完整性无法从行数推断，交由审核确认。
  const active=choices.filter(c=>c.kind==='configuration');
  const commonScore=(c:QuoteSheetChoice)=>active.reduce((sum,other)=>other===c?sum:sum+[...keys[choices.indexOf(c)]].filter(k=>keys[choices.indexOf(other)].has(k)).length,0);
  const ranked=[...active].sort((a,b)=>Number(baseHint(b.config))-Number(baseHint(a.config)) || commonScore(b)-commonScore(a) || sheets.findIndex(s=>s.name===a.name)-sheets.findIndex(s=>s.name===b.name));
  const base=ranked[0];
  return {choices,baseConfig:base?.config || '',reason:base ? `${base.name}：${baseHint(base.config)?'名称含基础/标准标识':'共同器件较多，仅作候选'}；基准可修改，不以最便宜为依据` : '请先确认有效配置工作表'};
}

export function validateQuoteSheetChoices(choices: QuoteSheetChoice[], rows: ReviewLine[], confirmed: boolean) {
  if(!confirmed)throw new Error('请先核对工作表的配置、历史版本与参考资料去向');
  if(new Set(choices.map(c=>c.name)).size!==choices.length || choices.some(c=>!['configuration','history','reference','pending'].includes(c.kind)))throw new Error('工作表关系无效或重复');
  if(choices.some(c=>c.kind==='pending'))throw new Error('仍有工作表关系待判定，请指定本次配置、历史版本或参考资料');
  if(choices.some(c=>c.kind==='configuration' && !c.config.trim()))throw new Error('请补充本次工作表的配置名称');
  if(rows.filter(l=>l.included).some(l=>choices.find(c=>c.name===l.source_sheet)?.kind!=='configuration'))throw new Error('审核行含未纳入本次配置的工作表');
}

export const skuImportFingerprint=(skus:any[],diffs:Record<number,any[]>)=>JSON.stringify(skus.map(s=>({id:s.id,code:s.sku_code,name:s.sku_name,spec:s.spec_desc,remark:s.remark,source:s.source_batch_id ?? null,...(s.bom_state==='planned'?{planned:true}:{}),diffs:(diffs[s.id] || []).map(d=>({id:d.id,type:d.diff_type,module:d.module_name,name:d.part_name,model:d.part_model,newModel:d.new_model,spec:d.new_specs ?? null,category:d.main_category || '',subcategory:d.sub_category ?? null,quantity:d.quantity,cost:d.unit_cost,remark:d.remark}))})));
export function quoteBaseMatches(lines: ReviewLine[], boms: any[]) {
  const ordered=(rows:unknown[])=>JSON.stringify(rows.map(r=>JSON.stringify(r)).sort());
  return ordered(reviewedLines(lines).map(l=>[l.module_name,l.raw_name,l.raw_model || '',l.raw_specs || '',l.quantity,l.unit_price,l.price_state,l.main_category || '其他',l.sub_category || '']))===ordered(boms.map(b=>[b.module_name,b.part_name,b.part_model || '',b.part_specs || '',b.quantity,b.part_cost,b.price_state,b.main_category || '其他',b.sub_category || '']));
}

export interface QuoteSkuPlan { code:string; diffs: { diff_type:'add'|'remove'|'replace';module_name:string;part_name:string;part_model:string;new_model:string;new_specs:string|null;main_category:string;sub_category?:string;quantity:number;unit_cost:number;remark:string }[]; total:number; }
const quoteSkuKey = (l:ReviewLine) => JSON.stringify([l.module_name,l.raw_name,l.raw_model || '']);
function quoteSkuGroups(rows:ReviewLine[],config:string) {
  const groups=new Map<string,ReviewLine[]>();
  for(const row of rows){const key=quoteSkuKey(row);if(!groups.has(key))groups.set(key,[]);groups.get(key)!.push(row);}
  return [...groups.values()].map(sourceRows=>{
    const first=sourceRows[0];
    // 子类可按原行不同；整组移除后逐行重建，不把分类差异当财务身份歧义。
    if(sourceRows.length>1 && !sameSkuMaterial(sourceRows.map(l=>({module_name:l.module_name,part_name:l.raw_name,part_model:l.raw_model,part_specs:l.raw_specs,part_cost:l.unit_price!,main_category:l.main_category,unit:l.unit})))) {
      throw new Error(`${config} · ${first.module_name} / ${first.raw_name} ${first.raw_model || ''}：同名同型号分行的规格、单位、单价或分类不一致，不能按同料比较。原行：${sourceRows.slice(0,12).map(l=>`${l.source_sheet} 第 ${l.source_row} 行`).join('、')}${sourceRows.length>12?` 等共 ${sourceRows.length} 行`:''}；请核对实际规格或明确不同位置，不能猜对应关系`);
    }
    const quantity=sourceRows.reduce((sum,l)=>sum+l.quantity!,0),line_total=quantity*first.unit_price!;
    if(!Number.isFinite(quantity)||!Number.isFinite(line_total))throw new Error(`${config} · ${first.raw_name}：同料总用量或金额超出有效数值范围`);
    return {...first,quantity,line_total,sourceRows};
  });
}
export function planQuoteSkus(lines: ReviewLine[], baseConfig: string, completeConfirmed: boolean): QuoteSkuPlan[] {
  baseConfig=baseConfig.trim();
  const included = reviewedLines(lines);
  if (!completeConfirmed || !baseConfig || included.some(l => !l.config?.trim())) throw new Error('请指定每行配置、基准配置，并确认各配置均为完整单台 BOM');
  if(new Set(included.map(l=>l.review_id)).size!==included.length)throw new Error('同一原稿行被重复纳入，请核对工作表和行号；不同原行的同料分行可以保留');
  if (included.some(l => !l.raw_name?.trim() || !l.module_name?.trim() || resolveQuotePrice(l).priceState !== 'confirmed')) throw new Error('生成 SKU 前须补齐各配置名称、数量及价格，未分模块请明确标记待研发');
  const codes=[...new Set(included.map(l=>l.config!))];
  if(new Set(codes.map(c=>c.toLowerCase())).size!==codes.length)throw new Error('配置代号仅大小写不同，请使用可区分的 SKU 代号');
  const groups=new Map(codes.map(code=>[code,quoteSkuGroups(included.filter(l=>l.config===code),code)]));
  const base=groups.get(baseConfig) || [];
  if (!base.length) throw new Error('基准配置没有器件');
  const key = quoteSkuKey;
  return codes.filter(c => c !== baseConfig).map(code => {
    const current=groups.get(code)!, remaining=new Set(current);
    const diffs: QuoteSkuPlan['diffs'] = [];
    const addRows=(rows:ReviewLine[],note='')=>{for(const l of rows)diffs.push({diff_type:'add',module_name:l.module_name!,part_name:l.raw_name,part_model:l.raw_model || '',new_model:'',new_specs:l.raw_specs || '',main_category:l.main_category || '其他',sub_category:l.sub_category || '',quantity:l.quantity!,unit_cost:l.unit_price!,remark:`原稿 ${l.review_id}；配置 ${code}${note}`});};
    for (const old of base) {
      let candidates=current.filter(l => key(l) === key(old));
      // 已确认原行的模块可不同；跨模块只连接唯一同名称/型号/规格，不猜板卡归属。
      if(!candidates.length){const exact=current.filter(l=>remaining.has(l)&&l.raw_name===old.raw_name&&(l.raw_model||'')===(old.raw_model||'')&&(l.raw_specs||'')===(old.raw_specs||''));if(exact.length===1&&base.filter(l=>l.raw_name===old.raw_name&&(l.raw_model||'')===(old.raw_model||'')&&(l.raw_specs||'')===(old.raw_specs||'')).length===1)candidates=exact;}
      if (!candidates.length) {
        candidates=current.filter(l => remaining.has(l) && l.module_name === old.module_name && l.raw_name === old.raw_name && !base.some(b=>key(b)===key(l)));
        const unmatchedBase=base.filter(b=>b.module_name===old.module_name && b.raw_name===old.raw_name && !current.some(l=>key(l)===key(b)));
        if(candidates.length && unmatchedBase.length>1)throw new Error(`${code} 的 ${old.raw_name} 对应多个基准器件，请人工区分型号/名称，不能猜替换关系`);
      }
      if (candidates.length > 1) throw new Error(`${code} 的 ${old.raw_name} 替换关系不明确，请人工调整名称/模块`);
      const next=candidates[0];
      if (next && !remaining.has(next)) throw new Error(`${code} 的 ${old.raw_name} 出现多个基准行对应同一器件，请人工调整`);
      if (next) remaining.delete(next);
      const before=resolveQuotePrice(old),after=next ? resolveQuotePrice(next) : null;
      if(old.sourceRows.length>1 || (next?.sourceRows.length || 0)>1) {
        if(next && skuBomFacts(reviewSkuBom(old.sourceRows))===skuBomFacts(reviewSkuBom(next.sourceRows)))continue;
        for(const row of old.sourceRows)diffs.push({diff_type:'remove',module_name:row.module_name!,part_name:row.raw_name,part_model:row.raw_model || '',new_model:'',new_specs:null,main_category:row.main_category,sub_category:row.sub_category || '',quantity:row.quantity!,unit_cost:row.unit_price!,remark:`原稿 ${row.review_id}；配置 ${code}；同料 ${old.sourceRows.length} 行整组更新，逐行保留用量`});
        if(next)addRows(next.sourceRows,'；同料分行按目标原行保留');
        continue;
      }
      if(next && (next.module_name!==old.module_name || !!old.raw_model && !next.raw_model)){
        diffs.push({diff_type:'remove',module_name:old.module_name!,part_name:old.raw_name,part_model:old.raw_model||'',new_model:'',new_specs:null,main_category:old.main_category,sub_category:old.sub_category || '',quantity:old.quantity!,unit_cost:before.unitPrice!,remark:`原稿 ${old.review_id}；配置 ${code}；归属分别保留`});
        diffs.push({diff_type:'add',module_name:next.module_name!,part_name:next.raw_name,part_model:next.raw_model||'',new_model:'',new_specs:next.raw_specs||'',main_category:next.main_category,sub_category:next.sub_category || '',quantity:next.quantity!,unit_cost:after!.unitPrice!,remark:`原稿 ${next.review_id}；配置 ${code}；归属分别保留`});continue;
      }
      if (next && (old.raw_model || '') === (next.raw_model || '') && (old.raw_specs || '') === (next.raw_specs || '') && before.quantity === after!.quantity && before.unitPrice === after!.unitPrice && old.main_category===next.main_category && (old.sub_category || '')===(next.sub_category || '')) continue;
      diffs.push({ diff_type:next ? 'replace' : 'remove',module_name:old.module_name!,part_name:old.raw_name,part_model:old.raw_model || '',new_model:next && next.raw_model !== old.raw_model ? next.raw_model || '' : '',new_specs:next?.raw_specs ?? old.raw_specs ?? null,main_category:next?.main_category || old.main_category || '',sub_category:next ? next.sub_category || '' : old.sub_category || '',quantity:next?.quantity ?? old.quantity!,unit_cost:after?.unitPrice ?? before.unitPrice!,remark:`原稿 ${next?.review_id || old.review_id}；配置 ${code}` });
    }
    for (const l of remaining) addRows(l.sourceRows);
    const baseBom=reviewSkuBom(base.flatMap(l=>l.sourceRows)),targetBom=reviewSkuBom(current.flatMap(l=>l.sourceRows));
    const composed=effectiveSkuBom(baseBom,diffs.map((d,id)=>({...d,id})));
    if(skuBomFacts(composed)!==skuBomFacts(targetBom))throw skuBomMismatchError(targetBom,composed,`${code} 差异合成`);
    const total=current.reduce((s,l)=>s+l.line_total,0);
    if(!Number.isFinite(total))throw new Error(`${code} BOM 合计超出有效数值范围`);
    return {code,diffs,total};
  });
}
/** 比较实际器件事实；顺序、数据库 ID 和来源备注不参与差异。未知价格不补零。 */
export const SKU_BOM_FIELDS={module_name:'模块',part_name:'器件名称',part_model:'型号',part_specs:'规格',quantity:'单台数量',part_cost:'单价',main_category:'大类',sub_category:'子类'} as const;
export type SkuBomField=keyof typeof SKU_BOM_FIELDS;
const skuBomKeys=Object.keys(SKU_BOM_FIELDS) as SkuBomField[];
const skuBomValues=(b:BomRow)=>[b.module_name || '',b.part_name,b.part_model || '',b.part_specs || '',b.quantity,b.part_cost,b.main_category || '其他',b.sub_category || ''];
export function skuBomFacts(boms: BomRow[]) {
  return JSON.stringify(boms.map(b=>JSON.stringify(skuBomValues(b))).sort());
}
export interface SkuBomIssue {
  kind:'changed'|'missing'|'extra';expectedIndex:number|null;actualIndex:number|null;
  expected:BomRow|null;actual:BomRow|null;fields:SkuBomField[];
}
/** 先消除逐项相同的真实行，再仅对应双方都唯一的器件；歧义行分别列出，不猜对应关系。 */
export function skuBomMismatches(expected:BomRow[],actual:BomRow[]):SkuBomIssue[] {
  const available=new Map<string,number[]>(),used=new Set<number>(),left=new Map<number,BomRow>();
  actual.forEach((row,index)=>{const key=JSON.stringify(skuBomValues(row));if(!available.has(key))available.set(key,[]);available.get(key)!.push(index);});
  expected.forEach((row,index)=>{const match=available.get(JSON.stringify(skuBomValues(row)))?.pop();if(match==null)left.set(index,row);else used.add(match);});
  const remaining=new Map(actual.map((row,index)=>[index,row] as const).filter(([index])=>!used.has(index))),issues:SkuBomIssue[]=[];
  for(const fields of [['module_name','part_name','part_model'],['module_name','part_name'],['part_name','part_model']] as SkuBomField[][]){
    const group=(rows:Map<number,BomRow>)=>{const grouped=new Map<string,number[]>();for(const [index,row] of rows){const key=JSON.stringify(fields.map(field=>row[field] || ''));if(!grouped.has(key))grouped.set(key,[]);grouped.get(key)!.push(index);}return grouped;};
    const before=group(left),after=group(remaining);
    for(const [key,indices] of before){const matches=after.get(key);if(indices.length!==1 || matches?.length!==1)continue;
      const expectedIndex=indices[0],actualIndex=matches[0],e=left.get(expectedIndex)!,a=remaining.get(actualIndex)!,ev=skuBomValues(e),av=skuBomValues(a);
      issues.push({kind:'changed',expectedIndex,actualIndex,expected:e,actual:a,fields:skuBomKeys.filter((_,i)=>JSON.stringify(ev[i])!==JSON.stringify(av[i]))});left.delete(expectedIndex);remaining.delete(actualIndex);
    }
  }
  for(const [expectedIndex,row] of left)issues.push({kind:'missing',expectedIndex,actualIndex:null,expected:row,actual:null,fields:skuBomKeys});
  for(const [actualIndex,row] of remaining)issues.push({kind:'extra',expectedIndex:null,actualIndex,expected:null,actual:row,fields:skuBomKeys});
  return issues.sort((a,b)=>(a.expectedIndex ?? expected.length+(a.actualIndex || 0))-(b.expectedIndex ?? expected.length+(b.actualIndex || 0)));
}
export function skuBomIssueLocation(issue:SkuBomIssue) {
  const row=issue.expected || issue.actual!;
  return issue.expected && row.source_sheet && Number.isSafeInteger(row.source_row) && row.source_row>0 ? `${row.source_sheet} 第 ${row.source_row} 行` : `${issue.expected?'审核稿':'读回 BOM'}第 ${(issue.expectedIndex ?? issue.actualIndex ?? 0)+1} 行`;
}
export function skuBomIssueValue(issue:SkuBomIssue,field:SkuBomField,side:'expected'|'actual') {
  const row=issue[side];if(!row)return '没有该行';const value=skuBomValues(row)[skuBomKeys.indexOf(field)];
  return value==null?'未知':value===''?'空':typeof value==='string' && (field==='quantity'||field==='part_cost')?`${JSON.stringify(value)}（文本）`:String(value);
}
export function skuBomMismatchError(expected:BomRow[],actual:BomRow[],context:string,saved=false) {
  const skuBomIssues=skuBomMismatches(expected,actual);
  const detail=skuBomIssues.slice(0,5).map(issue=>`${skuBomIssueLocation(issue)} · ${(issue.expected || issue.actual)?.part_name || '未命名器件'}：${issue.kind==='missing'?'读回未找到该行':issue.kind==='extra'?'读回多出该行':issue.fields.map(field=>`${SKU_BOM_FIELDS[field]} 审核 ${skuBomIssueValue(issue,field,'expected')} / 读回 ${skuBomIssueValue(issue,field,'actual')}`).join('；')}`).join('\n');
  return Object.assign(new Error(`${context}与审核稿不一致，${saved?'本次修改已回滚':'未保存'}（${skuBomIssues.length} 行）。\n${detail}${skuBomIssues.length>5?'\n其余差异请在校验明细中查看。':''}\n请核对原行；审核值正确时保留原值，不要照读回值修改。`),{skuBomIssues,skuBomStage:saved?'saved':'plan'});
}
export function getSkuBomIssues(error:unknown):SkuBomIssue[] {
  return error && typeof error==='object' && Array.isArray((error as any).skuBomIssues)?(error as any).skuBomIssues:[];
}
export function reviewSkuBom(lines: ReviewLine[]) {
  return reviewedLines(lines).map(l=>({part_name:l.raw_name,part_model:l.raw_model || '',part_specs:l.raw_specs || '',module_name:l.module_name || '',quantity:l.quantity!,part_cost:l.unit_price!,price_state:l.price_state,main_category:l.main_category || '其他',sub_category:l.sub_category || '',remark:l.remark || '',source_sheet:l.source_sheet,source_row:l.source_row}));
}
/** Excel 是目标完整 BOM，程序生成差异并逐项验证合成结果，模型不转录或重算。 */
export function skuBomInputIssues(rows: BomRow[]) {
  return rows.flatMap((row,index)=>{
    const fields:Partial<Record<'part_name'|'module_name'|'quantity'|'part_cost',string>>={};
    const price=resolveQuotePrice({quantity:row.quantity,unit_price:row.part_cost,price_state:row.price_state});
    if(typeof row.part_name!=='string' || !row.part_name.trim())fields.part_name='请填写实际器件名称';
    if(typeof row.module_name!=='string' || !row.module_name.trim())fields.module_name='请填写已确认模块；归属未知时先由研发确认';
    if(price.quantity==null || price.quantity<=0)fields.quantity='请填写大于 0 的单台用量';
    const unitPrice=quoteNumber(row.part_cost);
    if(unitPrice==null || unitPrice<0 || row.price_state==='unknown' || row.price_state==='invalid' || unitPrice===0 && row.price_state!=='confirmed')fields.part_cost=unitPrice===0?'旧数据的 0 尚未确认为真实零价，请填实际单价或明确确认零价':'单价缺失、未确认或无效，请核对原报价；未知不能填 0';
    if(!Object.keys(fields).length && !Number.isFinite(row.quantity!*row.part_cost!))fields.part_cost='单价乘用量超出有效数值范围，请核对单位和数值';
    return Object.keys(fields).length?[{index,row,fields}]:[];
  });
}
export type SkuSourceCorrection={rowId:number;values:Partial<Pick<BomRow,'part_name'|'module_name'|'quantity'|'part_cost'>> & {price_state?:'confirmed'}};
export function applySkuSourceCorrections(rows:BomRow[],corrections:SkuSourceCorrection[]) {
  if(!Array.isArray(corrections) || corrections.length>rows.length)throw new Error('来源修正须对应实际 BOM 行号，不得重复修正同一行');
  const seen=new Set<number>(),allowed=new Set(['part_name','module_name','quantity','part_cost','price_state']);
  const counts=new Map<number,number>(),patches=new Map<number,SkuSourceCorrection['values']>();for(const row of rows)counts.set(row.id,(counts.get(row.id)||0)+1);
  for(const c of corrections){
    if(!Number.isSafeInteger(c?.rowId) || c.rowId<=0 || seen.has(c.rowId) || counts.get(c.rowId)!==1 || !c.values || !Object.keys(c.values).length || Object.keys(c.values).some(k=>!allowed.has(k)))throw new Error('来源修正的行号或字段无效，不能增加、删除或猜配原行');
    for(const [key,value] of Object.entries(c.values))if(key==='quantity' || key==='part_cost' ? typeof value!=='number' || !Number.isFinite(value) || (key==='quantity'?value<=0:value<0) : key==='price_state'?value!=='confirmed':typeof value!=='string' || !value.trim() || value.length>200)throw new Error('来源修正字段无效，请填写已核对的名称、模块、数量或单价');
    seen.add(c.rowId);patches.set(c.rowId,c.values);
  }
  return rows.map(row=>({...row,...patches.get(row.id)}));
}
export function planSkuBom(base: BomRow[], target: BomRow[]) {
  for(const [config,rows] of [['父项目',base],['目标 SKU',target]] as const){
    const issues=skuBomInputIssues(rows);
    if(issues.length)throw Object.assign(new Error(issues.map(({index,row,fields})=>`${config} 第 ${index+1} 行 · ${row.module_name || '未分模块'} / ${row.part_name || '未命名器件'}：${Object.values(fields).join('；')}`).slice(0,12).join('\n')+(issues.length>12?`\n另有 ${issues.length-12} 行，请查看完整问题明细。`:'')),{skuBomInputIssues:issues,skuBomInputScope:config});
  }
  const toLines=(boms:BomRow[],config:string):ReviewLine[]=>boms.map((b,i)=>{
    const price=resolveQuotePrice({quantity:b.quantity,unit_price:b.part_cost,price_state:b.price_state});
    return {review_id:`${config}:${i+1}`,source_sheet:b.source_sheet || config,source_row:Number.isSafeInteger(b.source_row) && b.source_row>0 ? b.source_row : i+1,included:true,acknowledged:true,original:[],unit:'',config,raw_name:b.part_name,raw_model:b.part_model || '',raw_specs:b.part_specs || '',module_name:b.module_name,quantity:price.quantity,unit_price:price.unitPrice,price_state:'confirmed',main_category:b.main_category || '其他',sub_category:b.sub_category || ''};
  });
  const before=toLines(base,'父项目'),after=toLines(target,'目标 SKU');
  let diffs:QuoteSkuPlan['diffs'];
  if(before.length && after.length)diffs=planQuoteSkus([...before,...after],'父项目',true)[0].diffs;
  else {
    const rows=after.length?after:quoteSkuGroups(before,'父项目').flatMap(group=>group.sourceRows);
    diffs=rows.map(l=>({diff_type:after.length?'add':'remove',module_name:l.module_name!,part_name:l.raw_name,part_model:l.raw_model || '',new_model:'',new_specs:l.raw_specs || '',main_category:l.main_category,sub_category:l.sub_category || '',quantity:l.quantity!,unit_cost:l.unit_price!,remark:'SKU 完整 BOM 核对'}));
  }
  const composed=effectiveSkuBom(base,diffs.map((d,id)=>({...d,id})));
  if(skuBomFacts(composed)!==skuBomFacts(target))throw skuBomMismatchError(target,composed,'SKU 差异合成');
  const total=target.reduce((sum,b)=>sum+b.part_cost!*b.quantity!,0);
  if(!Number.isFinite(total))throw new Error('BOM 合计超出有效数值范围');
  return {diffs,total,common:target.length-diffs.filter(d=>d.diff_type!=='remove').length};
}
export function replaceSkuModules(current:BomRow[], imported:BomRow[], modules:string[]) {
  if(!modules.length || modules.some(m=>typeof m!=='string' || !m.trim()) || new Set(modules).size!==modules.length)throw new Error('请选择要完全替换的模块');
  if(imported.some(b=>!modules.includes(b.module_name || '')))throw new Error('导入行含未选定的模块；请调整纳入范围或模块，其他模块不会被覆盖');
  return [...current.filter(b=>!modules.includes(b.module_name || '')),...imported];
}
export function skuDiffChanges(base:BomRow[],diff:QuoteSkuPlan['diffs'][number]) {
  if(diff.diff_type==='add')return '新增器件';
  if(diff.diff_type==='remove'){const rows=base.filter(b=>b.module_name===diff.module_name && b.part_name===diff.part_name && (b.part_model || '')===diff.part_model);return rows.length>1?`移除 1 行，用量 ${diff.quantity}；同料共 ${rows.length} 行，逐行核对`:'移除器件';}
  const old=base.find(b=>b.module_name===diff.module_name && b.part_name===diff.part_name && (b.part_model || '')===diff.part_model);
  if(!old)return '原器件待核对';
  return [diff.new_model && diff.new_model!==old.part_model?`型号 ${old.part_model || '空'} → ${diff.new_model}`:'',diff.new_specs!=null && diff.new_specs!==(old.part_specs || '')?`规格 ${old.part_specs || '空'} → ${diff.new_specs || '空'}`:'',diff.quantity!==old.quantity?`数量 ${old.quantity} → ${diff.quantity}`:'',diff.unit_cost!==old.part_cost?`单价 ${old.part_cost} → ${diff.unit_cost}`:'',diff.main_category!==(old.main_category || '其他')?`大类 ${old.main_category || '其他'} → ${diff.main_category}`:'',(diff.sub_category || '')!==(old.sub_category || '')?`子类 ${old.sub_category || '空'} → ${diff.sub_category || '空'}`:''].filter(Boolean).join('；');
}
export function prepareSkuBomEdits(current:BomRow[],edits:{remove_modules?:string[];remove_items?:{module:string;name:string;model?:string}[];add_items?:{module:string;name:string;model?:string;specs?:string;quantity:number;unit_price:number;main_category?:string;sub_category?:string}[]}) {
  const modules=edits.remove_modules || [],remove=edits.remove_items || [],add=edits.add_items || [];
  if(!modules.length&&!remove.length&&!add.length)throw new Error('请明确要增删的模块或器件');
  if(modules.length+remove.length+add.length>100)throw new Error('一次最多准备 100 项增删，完整文件请使用 Excel 审核');
  if(new Set(modules).size!==modules.length || modules.some(m=>typeof m!=='string'||!current.some(b=>b.module_name===m)))throw new Error('要移除的模块不存在或重复，请先读取当前 SKU');
  const selected=new Set<BomRow>();
  for(const item of remove){const matches=current.filter(b=>b.module_name===item.module && b.part_name===item.name && (b.part_model || '')===(item.model || ''));if(matches.length!==1 || selected.has(matches[0]))throw new Error(`${item.module} / ${item.name} ${item.model || ''} 无法唯一定位或重复，请先读取实际器件身份`);selected.add(matches[0]);}
  const added=add.map(item=>{
    if(!item.name?.trim()||!item.module?.trim()||!Number.isFinite(item.quantity)||item.quantity<=0||!Number.isFinite(item.unit_price)||item.unit_price<0)throw new Error('新增器件必须明确模块、名称、单台数量和人民币未税单价；未知不得按零');
    return {module_name:item.module.trim(),part_name:item.name.trim(),part_model:(item.model || '').trim(),part_specs:(item.specs || '').trim(),quantity:item.quantity,part_cost:item.unit_price,main_category:item.main_category || '其他',sub_category:item.sub_category || '',price_state:'confirmed'};
  });
  return [...current.filter(b=>!modules.includes(b.module_name || '')&&!selected.has(b)),...added];
}
export const REVIEW_COLUMNS: Record<HeaderKey, string> = { module: '模块', mainCategory:'大类', subCategory:'子类', name: '名称', model: '型号', specs: '规格', quantity: '数量', unitPrice: '单价', lineTotal: '小计', remark: '备注', manufacturer: '制造商 / 品牌', companyPart: '我方 / 客户料号', supplierPart: '供应商料号', unit: '计价单位' };
export const isSummaryRow = (name: string) => /^(?:总计|合计|小计|总价|整机总价|整机报价|含税总价|未税总价|TOTAL|SUBTOTAL)(?:[\s：:（(].*)?$/i.test(name.trim());

export async function readQuoteWorkbook(file: File): Promise<QuoteWorkbook> {
  if (file.size > 10 * 1024 * 1024) throw new Error('报价文件超过 10MB，请先移除无关图片或拆分文件');
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  const book = XLSX.read(buffer, { type: 'array', cellFormula: true });
  const sheets = book.SheetNames.map(name => {
    const sheet = book.Sheets[name];
    const bounds=XLSX.utils.decode_range(sheet['!ref'] || 'A1');
    if (bounds.e.r >= 10000 || bounds.e.c >= 100) throw new Error('工作表超过 10000 行或 100 列，请拆分后导入');
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: '', range:{s:{r:0,c:0},e:bounds.e} });
    const formulaGaps = Object.keys(sheet).filter(key => !key.startsWith('!') && sheet[key]?.f && (sheet[key].v == null || sheet[key].v === ''));
    return { name, rows, formulaGaps, merges:sheet['!merges'] || [], mapping: detectHeaders(rows) };
  });
  if (!sheets.length) throw new Error('文件没有工作表');
  return { name: file.name, hash: [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join(''), base64: btoa(binary), sheets, ...(book.Workbook?.WBProps?.date1904 ? { date1904: true } : {}) };
}

export function reviewSheet(sheet: ReviewSheet): ReviewLine[] {
  const parsed = parseTenderRows(sheet.rows, sheet.name, sheet.mapping);
  const seen=new Set(parsed.lines.map(l => l.source_row));
  for (let i=sheet.mapping.row+1;i<sheet.rows.length;i++) {
    const cells=sheet.rows[i];
    if (seen.has(i+1) || !cells.some(v => v!=='' && v!=null)) continue;
    const get=(key:HeaderKey) => cells[sheet.mapping.map[key] ?? -1];
    parsed.lines.push({ source_row:i+1,raw_name:String(get('name') || ''),raw_model:String(get('model') || ''),raw_specs:String(get('specs') || ''),module_name:String(get('module') || ''),quantity:quoteNumber(get('quantity')),unit_price:quoteNumber(get('unitPrice')),line_total:quoteNumber(get('lineTotal')),price_state:'unknown',remark:String(get('remark') || '') });
  }
  parsed.lines.sort((a,b) => a.source_row-b.source_row);
  const header=sheet.rows[sheet.mapping.row] || [];
  const boardColumns=[/^(板卡料号|板卡编号|PCB\s*(?:PN|料号)|Board\s*(?:PN|Part Number))$/i,
    /^(板卡版本|PCB\s*(?:版本|Rev(?:ision)?)|Board\s*Rev(?:ision)?)$/i,
    /^(位号|器件位号|Ref(?:erence)?\s*Des(?:ignator)?)$/i].map(pattern=>header.findIndex(value=>pattern.test(String(value ?? '').trim())));
  const unitCol = sheet.mapping.map.unit ?? (sheet.rows[sheet.mapping.row]?.findIndex(v => /^(单位|unit|uom)$/i.test(String(v).trim())) ?? -1);
  return parsed.lines.map(line => {
    const original = sheet.rows[line.source_row - 1] || [];
    const name = String(line.raw_name || '');
    const raw = { sheet: sheet.name, row: line.source_row, cells: original,
      addresses: Object.fromEntries(Object.entries(sheet.mapping.map).map(([key, col]) => [key, XLSX.utils.encode_cell({ r: line.source_row - 1, c: col! })])) };
    const repeatedHeader = name === String(sheet.rows[sheet.mapping.row]?.[sheet.mapping.map.name ?? -1] || '');
    const suggested=!line.module_name?.trim() ? classifyByModule(name) : null;
    const boardIdentity=boardColumns.map(column=>materialText(original[column]));
    const categoryCell=(key:'mainCategory'|'subCategory')=>{
      const column=sheet.mapping.map[key];if(column==null)return '';
      const merged=sheet.merges?.find(range=>range.s.c===column && range.e.c===column && range.s.r>sheet.mapping.row && range.s.r<=line.source_row-1 && range.e.r>=line.source_row-1);
      return String(sheet.rows[merged?.s.r ?? line.source_row-1]?.[column] ?? '').trim();
    };
    return { ...line, raw_json: JSON.stringify(raw), review_id: `${sheet.name}:${line.source_row}`, source_sheet: sheet.name,
      module_name:line.module_name || suggested?.module || '',suggested:!!suggested,module_origin:line.module_name ? '原报价' : suggested ? '规则建议' : '待研发',
      included: !!name.trim() && !isSummaryRow(name) && !repeatedHeader, acknowledged: false, main_category: categoryCell('mainCategory') || suggested?.mainCat || (needsBoardAssignment(name) ? '硬件类' : ''), sub_category:categoryCell('subCategory'),
      unit: String(unitCol < 0 ? '' : original[unitCol] || ''), original,
      ...(boardIdentity.every(value=>value && !/^(?:[-—]+|未知|待补|无|n\/?a)$/.test(value))?{boardRef:JSON.stringify(boardIdentity)}:{}) };
  });
}

export function importReviewIssues(lines: ReviewLine[], sheets: ReviewSheet[]) {
  const issues = new Map<string, string[]>();
  const keys = new Map<string, number>();
  for (const line of lines.filter(l => l.included)) {
    const key = [line.config || '',line.raw_name, line.raw_model, line.raw_specs, line.module_name].map(v => String(v || '').trim()).join('|');
    keys.set(key, (keys.get(key) || 0) + 1);
  }
  for (const line of lines) {
    if (!line.included) continue;
    const found: string[] = [];
    const price = resolveQuotePrice(line);
    if (!String(line.raw_name).trim()) found.push('名称必填');
    if (!line.module_name?.trim()) found.push('待研发补充模块（不影响原价格）');
    if (line.module_name === PENDING_MODULE) found.push('待研发补充模块（不影响原价格）');
    if (line.suggested) found.push('规则/AI建议模块与分类待核对');
    if (line.quantity == null || !Number.isFinite(line.quantity) || line.quantity <= 0) found.push('数量无效');
    if (price.priceState === 'invalid') found.push('价格/小计冲突');
    if (price.priceState === 'unknown') found.push('价格待补');
    if (line.unit && !/^(个|件|只|套|台|pcs?|sets?|ea)$/i.test(line.unit)) found.push(`单位 ${line.unit} 需核对折算`);
    const key = [line.config || '',line.raw_name, line.raw_model, line.raw_specs, line.module_name].map(v => String(v || '').trim()).join('|');
    if ((keys.get(key) || 0) > 1) found.push(`同料分 ${keys.get(key)} 行，全部计入用量和成本；请核对是否误重复导入`);
    const sheet = sheets.find(s => s.name === line.source_sheet);
    if (sheet?.formulaGaps.some(cell => XLSX.utils.decode_cell(cell).r === line.source_row - 1)) found.push('公式缺缓存，需在 Excel 重算或手填');
    if (isSummaryRow(line.raw_name)) found.push('汇总行，可能重复计费');
    issues.set(line.review_id, found);
  }
  return issues;
}

export function reviewIssueRows(lines: ReviewLine[], issues: Map<string,string[]>, requireKnownPrice=false) {
  const required = ['名称必填','数量无效','价格/小计冲突','汇总行，可能重复计费',...(requireKnownPrice?['价格待补']:[])];
  const blocking: ReviewLine[] = [], notices: ReviewLine[] = [];
  for (const line of lines) {
    if (!line.included) continue;
    const flags = issues.get(line.review_id) || [];
    if (flags.some(issue=>required.includes(issue))) blocking.push(line);
    else if (!line.acknowledged && flags.some(flag=>!flag.startsWith('待研发补充模块') && !flag.startsWith('同料分 ') && flag!=='规则/AI建议模块与分类待核对')) notices.push(line);
  }
  return { blocking, pending: [...blocking,...notices], confirmable: [] as ReviewLine[] };
}

const issueSheetHeader=['原稿 SHA-256','项目 ID','草稿版本','原工作表','原行','问题','器件名称','单台用量','单价','纳入（1 或 0）','原值校验','审核稿小计（供核对）'];
const issueRowBasis=(line:ReviewLine)=>JSON.stringify([line.raw_name,line.quantity ?? null,line.unit_price ?? null,line.line_total ?? null,line.included]);
type IssueSheetScope={hash:string; projectId:number; revision:string};

export function quoteIssueSheet(scope:IssueSheetScope,rows:ReviewLine[],issues:Map<string,string[]>) {
  return [issueSheetHeader,...rows.map(row=>[scope.hash,scope.projectId,scope.revision,row.source_sheet,row.source_row,
    (issues.get(row.review_id) || []).join('；'),row.raw_name,row.quantity ?? null,row.unit_price ?? null,Number(row.included),issueRowBasis(row),row.line_total ?? null])];
}

export function applyQuoteIssueSheet(scope:IssueSheetScope,cells:unknown[][],current:ReviewLine[],eligible:Set<string>) {
  if(!issueSheetHeader.every((column,i)=>cells[0]?.[i]===column))throw new Error('请选择本项目导出的「报价疑点」工作表');
  const byId=new Map(current.map(row=>[row.review_id,row])),changed=new Map<string,ReviewLine>();
  const seen=new Set<string>();
  for(const row of cells.slice(1)){
    if(!row.some(value=>value!=='' && value!=null))continue;
    const id=`${row[3]}:${row[4]}`,source=byId.get(id);
    if(row[0]!==scope.hash || Number(row[1])!==scope.projectId || row[2]!==scope.revision || !source || !eligible.has(id) || seen.has(id) || row[10]!==issueRowBasis(source))
      throw new Error(`原行 ${id} 与当前审核稿不一致，请重新导出疑点；本次没有修改`);
    seen.add(id);
    const name=String(row[6] ?? '').trim(),quantity=quoteNumber(row[7]),unitPrice=quoteNumber(row[8]),included=row[9]===1 || row[9]==='1';
    if(![0,1,'0','1'].includes(row[9] as string|number) ||
      row[7]!=null && row[7]!=='' && (quantity==null || quantity<=0 && quantity!==source.quantity) ||
      row[8]!=null && row[8]!=='' && (unitPrice==null || unitPrice<0 && unitPrice!==source.unit_price))
      throw new Error(`原行 ${id} 的纳入、用量或单价无效，请核对 Excel 输入；本次没有修改`);
    const changedAmount=quantity!==(source.quantity ?? null) || unitPrice!==(source.unit_price ?? null);
    if(name===source.raw_name && included===source.included && !changedAmount)continue;
    const lineTotal=unitPrice!=null && quantity!=null?unitPrice*quantity:null;
    if(changedAmount && lineTotal!=null && !Number.isFinite(lineTotal))throw new Error(`原行 ${id} 小计超出金额范围；本次没有修改`);
    changed.set(id,{...source,raw_name:name,quantity,unit_price:unitPrice,included,acknowledged:false,
      ...(changedAmount?{line_total:lineTotal,price_state:unitPrice==null?'unknown' as const:'confirmed' as const}:{})});
  }
  return {lines:current.map(row=>changed.get(row.review_id) || row),changed:changed.size};
}

/** Field hints consume the same validation results used to block import. */
export function reviewFieldErrors(issues: string[]) {
  const errors: Partial<Record<'raw_name'|'module_name'|'quantity'|'unit_price'|'line_total', string>> = {};
  if (issues.includes('汇总行，可能重复计费')) errors.raw_name='此行是汇总，不应重复计入 BOM；取消纳入，保留原表。';
  if (issues.includes('名称必填')) errors.raw_name = '填写原表中的器件名称；若为标题或汇总行，可取消纳入。';
  if (issues.includes('模块待确认')) errors.module_name = '填写真实模块；暂不清楚可标记“待研发”，不要猜归属。';
  if (issues.includes('数量无效')) errors.quantity = '按原表填写大于零的单台用量，检查是否对应错列。';
  if (issues.includes('价格/小计冲突')) errors.unit_price = errors.line_total = '核对单价 × 单台用量与小计，按原资料改正；不要为了通过而凑数。';
  return errors;
}

export function reviewedLines(lines: ReviewLine[]) {
  return lines.filter(l => l.included).map(line => {
    const price = resolveQuotePrice(line);
    return { ...line, raw_name:line.raw_name.trim(),raw_model:line.raw_model?.trim(),raw_specs:line.raw_specs?.trim(),module_name:line.module_name?.trim() || PENDING_MODULE,config:line.config?.trim(),main_category:line.main_category?.trim() || '',sub_category:line.sub_category?.trim() || '',quantity: price.quantity, unit_price: price.unitPrice, line_total: price.lineTotal,
      price_state: price.priceState, canonical_key: '' }; // Recompute from edited fields at the write boundary.
  });
}

export function reviewTotals(lines: ReviewLine[], machineTotal: unknown) {
  const included = reviewedLines(lines);
  const known = included.reduce((sum, l) => sum + (l.line_total ?? 0), 0);
  const complete = included.length > 0 && Number.isFinite(known) && included.every(l => l.price_state === 'confirmed');
  const machine = quoteNumber(machineTotal);
  return { complete, known, machine, difference: complete && machine != null ? machine - known : null };
}

/** Reconcile each configuration separately; actual duplicate source rows remain counted. */
export function reviewReconciliation(lines: ReviewLine[], sheets: ReviewSheet[]) {
  const source = sheets.flatMap(reviewSheet);
  const configs = [...new Set(lines.map(line => line.config || '基础配置'))];
  const totals = (rows: ReviewLine[]) => {
    const included = rows.filter(row => row.included), amount = reviewTotals(rows, null);
    const quantity = included.every(row => typeof row.quantity === 'number' && Number.isFinite(row.quantity) && row.quantity > 0)
      ? included.reduce((sum, row) => sum + row.quantity!, 0) : null;
    const computed=included.reduce((sum,row)=>sum+(resolveQuotePrice(row).unitPrice ?? 0)*(row.quantity ?? 0),0);
    return { rows: included.length, quantity: quantity != null && Number.isFinite(quantity) ? quantity : null, amount: amount.complete ? amount.known : null,known:amount.known,bomAmount:amount.complete && Number.isFinite(computed)?computed:null };
  };
  return configs.map(config => {
    const current = lines.filter(line => (line.config || '基础配置') === config), ids = new Set(current.map(line => line.review_id));
    const original = totals(source.filter(line => ids.has(line.review_id))), reviewed = totals(current);
    return { config, sourceSheets:[...new Set(current.map(line=>line.source_sheet))], original, reviewed, matches: original.rows === reviewed.rows && original.quantity != null && reviewed.quantity != null
      && Math.abs(original.quantity - reviewed.quantity) < 1e-9 && original.amount != null && reviewed.amount != null && Math.abs(original.amount - reviewed.amount) <= .01 };
  });
}

export { inferSupplierName };
