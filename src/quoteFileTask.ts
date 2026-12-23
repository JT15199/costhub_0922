import {breakEven,decisionNotes} from './quoteDecision';
import { applyQuoteFormats, loadQuoteFormats } from './quoteFormats';
import { addQuoteInsights, estimateDeviations, estimateTotals, type QuoteInsights } from './quoteInsights';
import { runWorkbookTask } from './workbookTask';
export type { QuoteComparisonSheet } from './workbookAnalysis';
import { above, quoteQuestions, quoteReadout, negotiationLeads } from './quoteView';
import { archiveExcelAttachment } from './attachmentArchive';
import { buildWorkbookBase64 } from './aiReport';
import { collectHistoricalPrices, estimatePriceEvidence, loadPriceAliases } from './db/historicalPrices';
import { getProjects } from './db/projects';
import { estimatePriceLines, extractPriceLines, priceSheetKey, type PriceAlias, type PriceLine, type PriceSheetChoice } from './priceHistory';
import { saveProjectFile } from './projectFiles';
import { quoteSubmissionInput, type QuoteWorkbook } from './quoteImportReview';
import { resolveQuotePrice } from './tenderQuote';

export type UploadedQuote = { name:string; sourceBase64:string };
export type PriceTaskMode = 'compare'|'estimate';
export type QuoteFileWorkspaceRequest = {
  projectId?:number; files?:UploadedQuote[]; mode?:PriceTaskMode; prepared?:PreparedQuoteComparison; intake?:boolean;
  onPrepared?:(prepared:PreparedQuoteComparison)=>void; onSaved?:(text:string)=>void;
};
export const QUOTE_FILE_WORKSPACE_EVENT='costhub-open-quote-file-workspace';

export function openQuoteFileWorkspace(request:QuoteFileWorkspaceRequest={}) {
  window.dispatchEvent(new CustomEvent(QUOTE_FILE_WORKSPACE_EVENT,{detail:request}));
}

const maxFiles = 12;
const parsedUploads = new WeakMap<UploadedQuote, { name:string; sourceBase64:string; book:QuoteWorkbook }>();

export async function readPriceTaskFiles(files: (File|UploadedQuote)[]) {
  if (!files.length || files.length>maxFiles) throw new Error(`一次选择 1–${maxFiles} 份 Excel / CSV`);
  const books: QuoteWorkbook[]=[];
  const errors: string[]=[];
  for (const input of files) {
    try {
      if (!/\.(?:xlsx?|csv|tsv)$/i.test(input.name)) throw new Error('请选择 Excel 或 CSV');
      let book: QuoteWorkbook;
      if ('sourceBase64' in input) {
        const {name,sourceBase64}=input;
        const cached=parsedUploads.get(input);
        if (cached?.sourceBase64===sourceBase64 && cached.name===name) book=cached.book;
        else {
          const encoded=sourceBase64.replace(/^data:[^,]*,/,'');
          if(encoded.length>14*1024*1024) throw new Error('附件超过 10MB');
          const file=new File([Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0))],name);
          book=await runWorkbookTask({kind:'read',file});
          parsedUploads.set(input,{name,sourceBase64,book});
        }
      } else book=await runWorkbookTask({kind:'read',file:input});
      if (books.some(b=>b.hash===book.hash)) continue;
      books.push(book);
    } catch(error) {
      errors.push(`${input.name} · ${error instanceof Error?error.message:String(error)}`);
    }
  }
  return {books,errors};
}

export async function planPriceTask(books: QuoteWorkbook[], choices: Record<string,PriceSheetChoice>, mode: PriceTaskMode, currency='', localAliases:PriceAlias[]=[], context?:{projectId?:number;notes?:string[]}) {
  const aliases=[...await loadPriceAliases(),...localAliases];
  if(mode==='compare'){
    const plan=await runWorkbookTask({kind:'compare',books,choices,aliases});
    return context ? addQuoteInsights(plan,aliases,context.projectId,context.notes) : plan as QuoteComparisonPlan;
  }
  const lines=books.flatMap(book=>extractPriceLines(book,choices));
  if(!lines.length) throw new Error('未识别到物料明细。请检查描述、型号或价格列');
  const pending=lines.filter(line=>line.unitPrice===null && line.issue==='单价待补');
  const estimates=estimatePriceLines(pending,await estimatePriceEvidence(pending,aliases),aliases,currency);
  return {mode,lines,estimates} as const;
}

export type PriceTaskPlan = QuoteComparisonPlan | Extract<Awaited<ReturnType<typeof planPriceTask>>, {mode:'estimate'}>;
export type QuoteComparisonPlan = import('./workbookAnalysis').WorkbookResults['compare'] & {viewScope?:string;highlight?:number;partial?:boolean;insights?:QuoteInsights};
export type PreparedQuoteComparison = {
  books:QuoteWorkbook[]; plan:QuoteComparisonPlan; errors:string[];
  choices?:Record<string,PriceSheetChoice>; localAliases?:PriceAlias[];
};
export async function prepareQuoteComparison(files:UploadedQuote[],saved:Record<string,PriceSheetChoice>={},projectId?:number):Promise<PreparedQuoteComparison|null> {
  const {books:raw,errors}=await readPriceTaskFiles(files);
  if(!raw.length)return null;
  const formats=await loadQuoteFormats();
  const notes:string[]=[],choices={...saved};
  const books=raw.map(book=>{
    const learned=applyQuoteFormats(book,formats,projectId);
    for(const [sheet,config] of learned.configs){
      const key=priceSheetKey(book.hash,sheet);
      choices[key]??={config};
    }
    if(learned.reused.length)notes.push(book.name+' · 已沿用核对过的表头 '+learned.reused.join('、'));
    if(learned.changed.length)notes.push(book.name+' · '+learned.changed.join('、')+' 表头变化，已按本次原表重新识别');
    return learned.book;
  });
  if(!books.some(book=>book.sheets.some(({mapping:{map}})=>(map.unitPrice!=null || map.lineTotal!=null || map.quantity!=null && map.model!=null)
    && (map.name!=null || map.model!=null))))return null;
  const plan=await planPriceTask(books,choices,'compare','',[],{projectId,notes});
  return plan.mode==='compare'?{books,plan,errors,choices}:null;
}

/** Prepare ordinary quote records using the same validated original workbook review as the project importer. */
export function quoteBatchInputs(projectId:number,books:QuoteWorkbook[],plan:QuoteComparisonPlan) {
  // Preserve every selected original, with older rounds inserted first regardless of drop order.
  const dateOf=(book:QuoteWorkbook)=>plan.sheets.find(s=>s.hash===book.hash && s.choice.kind==='configuration')?.date || '';
  return [...books].sort((a,b)=>dateOf(a).localeCompare(dateOf(b))).map(book=>{
    const sheets=plan.sheets.filter(sheet=>sheet.hash===book.hash);
    const active=sheets.filter(sheet=>sheet.choice.kind==='configuration');
    const suppliers=[...new Set(active.map(sheet=>sheet.supplier).filter(Boolean))];
    const lines=active.flatMap(sheet=>sheet.rows);
    const configured=[...new Set(active.map(sheet=>sheet.choice.config))];
    const baseConfig=configured.includes('基础配置')?'基础配置':configured[0];
    const prices=[...plan.lines,...plan.priorLines].filter(line=>line.hash===book.hash && active.some(sheet=>sheet.name===line.sheet));
    const currencies=[...new Set([...prices.map(line=>line.currency),...active.map(sheet=>sheet.currency)].filter(Boolean))];
    const taxModes=[...new Set(active.map(sheet=>sheet.taxMode).filter(Boolean))];
    const dates=[...new Set(active.map(sheet=>sheet.date).filter(Boolean))];
    try {
      const issue=sheets.find(sheet=>sheet.issue || sheet.totalIssue);
      if(issue)throw new Error(`${issue.name} · ${issue.issue || issue.totalIssue}`);
      if(!active.length)throw new Error('请选择包含报价明细的工作表');
      if(suppliers.length!==1 || active.some(sheet=>!sheet.supplier))throw new Error(suppliers.length>1?'同一原稿含多家供应商，请分别整理报价':'请补充供应商名称');
      if(currencies.length>1 || prices.some(line=>line.issue==='币种冲突'))throw new Error('原稿包含不同币种，请按币种分开处理');
      if(taxModes.length>1 || dates.length>1)throw new Error('原稿包含不同税费口径或报价日期，请按批次分开处理');
      const bySource=new Map(lines.map(row=>[row.review_id,row]));
      const invalid=prices.find(line=>{
        const row=bySource.get(`${line.sheet}:${line.row}`);
        return !row?.included || ['单价公式缺少结果','单价无法读取'].includes(line.issue) ||
          (line.unitPrice!=null && resolveQuotePrice(row).unitPrice!==line.unitPrice);
      });
      if(invalid)throw new Error(`${invalid.sheet} 第 ${invalid.row} 行 · 请核对物料名称、用量和原价`);
      const input=quoteSubmissionInput(projectId,{
        book,lines,supplier:suppliers[0],terms:{currency:currencies[0] || 'unknown',tax_mode:taxModes[0] || 'unknown',pricing_mode:'unknown',freight_mode:'unknown'},
        quoteDate:dates[0] || '',machine:null,differenceNote:'',applyBOM:false,multiConfig:true,baseConfig,quoteKind:'exploratory',
        configPrices:Object.fromEntries(active.filter(sheet=>sheet.quotedTotal!=null).map(sheet=>[sheet.choice.config,sheet.quotedTotal!])),
        sheetChoices:sheets.map(sheet=>sheet.choice),expectedBOM:'',expectedSkus:'',expectedTarget:'',
      });
      return {book,active,input};
    }catch(error){return {book,active,error:error instanceof Error?error.message:String(error)};}
  });
}
const location = (r:{file:string;sheet:string;row:number;cell:string;hash:string}) => [r.file,r.sheet,r.row,r.cell,r.hash];
const sourceColumns=['原文件','原工作表','原行','价格单元格','原文件 SHA-256'];

export function priceTaskSheets(plan: PriceTaskPlan):{name:string;rows:(string|number|null)[][]}[] {
  const dates=new Map(plan.mode==='compare'?plan.sheets.map(s=>[s.key,s.date] as const):[]);
  const scope=(r:PriceLine)=>plan.mode==='compare'?[r.config || '',r.supplier || '',r.quantity,dates.get(priceSheetKey(r.hash,r.sheet)) || '']:[];
  const detail=[['描述','型号','单价','币种','价格口径','待核对',...sourceColumns,...(plan.mode==='compare'?['配置','供应商或原文件','原表用量','报价日期']:[])],
    ...plan.lines.map(r=>[r.description,r.model,r.unitPrice,r.currency,r.unit,r.issue,...location(r),...scope(r)])];
  if(plan.mode==='estimate'){
    const estimate=[['描述','型号','状态','币种','单价下限','单价上限','BOM 用量','对应小计下限','对应小计上限','历史依据',...sourceColumns,'匹配依据'],
      ...plan.estimates.flatMap(({line,ranges,references})=>{
        const qty=line.quantity && line.quantity>0?line.quantity:null;
        const basis=(rows:typeof references)=>rows.map(r=>`${r.source_name} · ${r.source_sheet}!${r.source_cell} · ${r.currency} ${r.unit_price}${r.source_unit && r.source_unit!=='件'?` / ${r.source_unit}`:''}`).join('\n').slice(0,30000);
        const extended=(amount:number)=>qty!==null && Number.isFinite(qty*amount) && !/^\d/.test(line.unit) ? qty*amount : null;
        return ranges.length ? ranges.map(r=>[line.description,line.model,'历史成本估算',r.currency,r.low,r.high,qty,extended(r.low),extended(r.high),basis(r.sources),...location(line),r.grade])
          : [[line.description,line.model,references.length?'相近记录待核对':'等待询价','',null,null,qty,null,null,basis(references),...location(line),references.length?'C · 相近，不估价':'D · 无依据，需询价']];
      })];
    return [{name:'缺价 BOM 估算',rows:estimate},{name:'BOM 原行',rows:detail}];
  }
  const suppliers=[...new Set(plan.lines.flatMap(line=>line.supplier ? [line.supplier] : []))];
  const summary=[['描述','型号','币种','最低单价','最高单价','单价差','原报价行数','配置','最低价来源','最高价来源',...suppliers.map(name=>name+' · 单价'),...suppliers.flatMap(name=>[name+' · 单台用量',name+' · 单台小计']),'差异说明'],
    ...plan.comparable.map(r=>[r.description,r.model,r.currency,r.low,r.high,Number((r.high-r.low).toPrecision(14)),r.lines.length,r.config || '',
      [...new Set(r.lines.filter(line=>line.unitPrice===r.low).map(line=>line.supplier))].join('、'),
      [...new Set(r.lines.filter(line=>line.unitPrice===r.high).map(line=>line.supplier))].join('、'),
      ...suppliers.map(supplier=>r.lines.find(line=>line.supplier===supplier)?.unitPrice ?? null),
      ...suppliers.flatMap(name=>[r.amounts.get(name)?.qty ?? null,r.amounts.get(name)?.total ?? null]),r.gap])];
  const threshold=plan.highlight;
  if(threshold!=null){
    summary[0].push('差幅超过 '+threshold+'%');
    plan.comparable.forEach((row,index)=>summary[index+1].push(row.low===0?'零价基准':above(row,threshold)?'是':'否'));
  }
  const review=[detail[0],...quoteQuestions(plan).flatMap(({reason,lines})=>lines.map(r=>
    [r.description,r.model,r.unitPrice,r.currency,r.unit,reason,...location(r),...scope(r)]))];
  const sheets=[{name:'同料单价对比',rows:summary},{name:'全部报价与来源',rows:detail},{name:'待核对',rows:review}];
  const configurations=plan.sheets.filter(s=>!s.previous && (s.choice.kind==='configuration' || !!s.issue));
  const overview=quoteReadout(plan),leads=negotiationLeads(plan);
  if(configurations.length) sheets.push({name:'各配置报价',rows:[
    ['配置','供应商或原文件','原文件','原工作表','报价币种','明细行数','明细合计','原表整机报价','待核对','日期','比较口径','同用量可比原行','谈价线索（非收益）'],
    ...configurations.map(sheet=>{
      const entry=overview.find(r=>r.config===sheet.choice.config);
      return [sheet.choice.config,sheet.supplier || sheet.file,sheet.file,sheet.name,sheet.currency,sheet.choice.lineCount,
        sheet.choice.total,sheet.quotedTotal,sheet.issue || sheet.totalIssue,sheet.date,entry?.title || '',entry?entry.covered+' / '+entry.total:'',
        leads.filter(row=>row.group.config===sheet.choice.config).map(r=>r.text).join('；')];
    })
  ]});
  if(plan.priorLines?.length)sheets.push({name:'前轮原行（不参与比价）',rows:[detail[0],...plan.priorLines.map(r=>
    [r.description,r.model,r.unitPrice,r.currency,r.unit,r.issue,...location(r),...scope(r)])]});
  if(plan.insights?.rounds.length){
    sheets.push({name:'上轮变化',rows:[['供应商及配置','上轮依据','本轮分析','物料','变化','上轮小计','本轮小计','单价影响','用量影响','规格影响','范围变化','未归因','说明'],
      ...plan.insights.rounds.flatMap(r=>r.change ? r.change.rows.filter(v=>v.status!=='无金额变化').map(v=>[r.label,r.source,r.note,v.name,v.status,v.status==='新增项'?null:v.reference,v.status==='移除项'?null:v.current,v.priceEffect,v.quantityEffect,v.observedSpecEffect,v.scopeEffect,v.unexplained,v.note]) : [[r.label,r.source,r.note]]),
      ...plan.insights.rounds.filter(r=>r.change?.rows.every(v=>v.status==='无金额变化')).map(r=>[r.label,r.source,r.note,'','无金额变化'])]});
  }
  if(plan.insights?.estimates.length){
    const estimates=plan.insights.estimates;
    sheets.push({name:'估算范围',rows:[['范围','已知小计','含估算下限','含估算上限','估算行数','未计行数','说明'],
      ...estimateTotals(plan.lines,estimates).map(g=>[g.label,g.known,g.low,g.high,g.estimated,g.missing,'仅为有依据行的小计，未计行不能按零处理'])]});
    const item=priceTaskSheets({mode:'estimate',lines:plan.lines,estimates})[0];
    sheets.push(item);
  }
  const drift=estimateDeviations(plan);
  if(drift.length)sheets.push({name:'估价偏差',rows:[['配置','供应商','物料','型号','币种','前次下限','前次上限','本次单价','超出区间单价差','估算表',...sourceColumns],
    ...drift.map(({l,s,delta})=>[l.config || '',l.supplier || '',l.description,l.model,l.currency,s.low,s.high,l.unitPrice,delta,s.source,...location(l)])]});
  const decision=decisionNotes(plan),cases=breakEven(plan);
  if(decision.length)sheets.push({name:'谈价核实',rows:[['范围','观察','建议核实','依据'],...decision.map(n=>[n.scope,n.reason,n.action,n.source])]});
  if(cases.length)sheets.push({name:'同价点试算',rows:[['配置','未单列方','明细','对照方','明细','币种','未单列项','上轮参考','另收同价点（其余条件相同）'],...cases.map(c=>[c.config,c.supplier,c.total,c.rival,c.other,c.currency,c.item,c.prior,c.threshold])]});
  if(plan.viewScope)sheets.push({name:'分析范围',rows:[['本次报价分析','选择范围'],['导出范围',plan.viewScope],['价格差幅','（最高单价 − 最低单价）÷ 最低单价，零价基准不计算百分比'],['说明','当前视图的筛选不改变入库原稿。排除部分物料时不列整机总价。']]});
  return sheets;
}

export async function deliverPriceTask(plan: PriceTaskPlan, books: QuoteWorkbook[], projectId?:number, collect:boolean|'verified'=false, fileName?:string, approvedDir?:string) {
  const project=projectId ? (await getProjects()).find(row=>row.id===projectId) : undefined;
  if(projectId && !project) throw new Error('目标项目已不存在');
  const title=plan.mode==='compare'?'原表比价':'缺价 BOM 估算';
  const date=new Date().toLocaleDateString('sv-SE');
  const name=(fileName?.trim().replace(/\.(?:xlsx?|xlsm|csv|tsv)$/i,'') || [project?.code,title,date].filter(Boolean).join('_'))
    .replace(/[<>:"/\\|?*]/g,'_').replace(/\.\.+/g,'_');
  const file=await saveProjectFile(`${name}.xlsx`,buildWorkbookBase64(priceTaskSheets(plan)),projectId,approvedDir);
  if(!collect || plan.mode!=='compare')return {file};
  // Only evidence extracted from original price cells reaches the historical library.
  const excluded=new Set(plan.unresolved.flatMap(g=>g.lines));
  const blocked=new Set(plan.sheets.filter(s=>s.issue || s.totalIssue).map(s=>s.key));
  const priceRows=collect==='verified'?plan.priced.filter(r=>r.unit && !excluded.has(r) && !blocked.has(priceSheetKey(r.hash,r.sheet))):plan.priced;
  const archives=new Map();
  const archiveErrors:string[]=[];
  for(const book of books.filter(book=>priceRows.some(r=>r.hash===book.hash))){
    try {
      const source=await archiveExcelAttachment({name:book.name,sourceBase64:book.base64},{projectId,kind:'quote',stage:'历史单价依据'});
      if(!source)throw new Error('原稿归档不可用');
      archives.set(book.hash,source);
    } catch(error){archiveErrors.push(`${book.name} · ${error instanceof Error?error.message:String(error)}`);}
  }
  try{return {file,history:await collectHistoricalPrices(priceRows,archives),archiveErrors};}
  catch(error){return {file,archiveErrors:[...archiveErrors,`价格记录保存失败 · ${String(error)}`]};}
}

