import * as XLSX from 'xlsx';
import { analyzeQuoteSheets, inferSupplierName, quoteHeaderFacts, reviewSheet, reviewTotals, readQuoteWorkbook, type QuoteSheetChoice, type QuoteWorkbook } from './quoteImportReview';
import { comparePriceLines, extractPriceLines, priceKey, priceSheetKey, type PriceAlias, type PriceSheetChoice } from './priceHistory';
import { resolveQuotePrice } from './tenderQuote';

export async function readComposerWorkbook(file: File) {
  const book = /\.(csv|tsv)$/i.test(file.name) ? XLSX.read(await file.text(), { type: 'string', sheetStubs: true }) : XLSX.read(await file.arrayBuffer(), { sheetStubs: true });
  if (!book.SheetNames.length) throw new Error('没有可读取的工作表，请检查原文件');
  return book.SheetNames.map(name => {
    const sheet = book.Sheets[name], range = XLSX.utils.decode_range(sheet['!ref'] || 'A1');
    if ((range.e.r + 1) * (range.e.c + 1) > 1000000) throw new Error(`工作表“${name}”有效区域超过 100 万格，请删除远端空白格式或拆分后重试`);
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { defval: '', header: 1, range: 0 });
    for (const [address, cell] of Object.entries(sheet)) if (!address.startsWith('!') && cell?.f) {
      const { r, c } = XLSX.utils.decode_cell(address);
      (rows[r] ||= [])[c] = `=${cell.f}（公式值待核算，不能采用缓存金额）`;
    }
    return { name, rows };
  });
}

function comparisonConfig(value:string) {
  const label=value.normalize('NFKC').trim().replace(/\s+/g,' ');
  if (/^(?:基础|标准|基准|基本)(?:版|配置|款)?$|^(?:base|basic|standard|std)$/i.test(label)) return '基础配置';
  return /^[a-z0-9][a-z0-9 ._-]*$/i.test(label)?label.toUpperCase():label;
}

function comparisonSheets(book:QuoteWorkbook, choices:Record<string,PriceSheetChoice>) {
  const analysis=analyzeQuoteSheets(book.sheets);
  const bookFacts=quoteHeaderFacts(book.sheets,analysis.choices);
  // Sheets from different suppliers can legitimately share a configuration label.
  const byVendor=new Map<string,typeof book.sheets>();
  for(const sheet of book.sheets){
    const facts=quoteHeaderFacts([sheet],[{...analysis.choices.find(c=>c.name===sheet.name)!,kind:'configuration'}]);
    const key=priceKey(choices[priceSheetKey(book.hash,sheet.name)]?.supplier || facts.supplier);
    if(key){const list=byVendor.get(key) || [];list.push(sheet);byVendor.set(key,list);}
  }
  const split=byVendor.size>1 ? new Map([...byVendor.values()].flatMap(group=>analyzeQuoteSheets(group).choices.map(c=>[c.name,c] as const))) : null;
  return analysis.choices.map(original=>{
    const choice=split?.get(original.name) || original;
    const sheet=book.sheets.find(row=>row.name===choice.name)!;
    const key=priceSheetKey(book.hash,sheet.name),override=choices[key];
    const facts=quoteHeaderFacts([sheet],[{...choice,kind:'configuration'}]);
    const supplierTab=/^(?:供应商|厂家|supplier|vendor)[：:\s]+/i.test(sheet.name) ? inferSupplierName(sheet.name) : '';
    const supplier=override?.supplier?.trim() || (!facts.supplierConflict ? facts.supplier || supplierTab || bookFacts.supplier || inferSupplierName(book.name) : '');
    const declaredConfig=sheet.rows.slice(0,sheet.mapping.row).some(row=>row.some(cell=>/^(?:配置(?:名称|代号)?|sku(?:\s*code)?|configuration)(?:$|\s*[:：])/i.test(String(cell ?? '').normalize('NFKC').trim())));
    const implicitBase=(!declaredConfig && !!supplierTab) || choice.config==='未命名配置' && analysis.choices.filter(item=>item.kind==='configuration' || item.kind==='pending').length===1;
    const config=comparisonConfig(override?.config || (implicitBase?'基础配置':choice.config));
    const kind:QuoteSheetChoice['kind']=override?.skip ? 'reference' : override?.config?.trim() && choice.kind==='pending' ? 'configuration' : choice.kind;
    const rows=kind==='configuration'?reviewSheet(sheet).map(row=>({...row,config})):[];
    const totals=reviewTotals(rows,facts.prices[choice.config]);
    const quotedTotal=totals.machine;
    return { key,hash:book.hash,file:book.name,name:sheet.name,choice:{...choice,kind,config},supplier,rows,previous:false,
      currency:override?.currency || facts.currency,taxMode:facts.taxMode,date:facts.date,quotedTotal,
      issue:kind==='pending' ? choice.reason : !override?.supplier && facts.supplierConflict ? '原表供应商标注冲突' : '',
      totalIssue:quotedTotal!=null && (!totals.complete || Math.abs(totals.difference!)>.01)
        ? `原表总价 ${quotedTotal}，${totals.complete?`明细合计 ${totals.known}，请核对差额`:'明细含缺价，请核对口径'}` : '' };
  });
}

export type QuoteComparisonSheet = ReturnType<typeof comparisonSheets>[number];

function compareBooks(books:QuoteWorkbook[], choices:Record<string,PriceSheetChoice>, aliases:PriceAlias[]) {
  const lines=books.flatMap(book=>extractPriceLines(book,choices));
  if(!lines.length)throw new Error('未识别到物料明细。请检查描述、型号或价格列');
  const sheets=books.flatMap(book=>comparisonSheets(book,choices));
  // Only collapse separate dated offers. Multiple rows within an offer remain distinct.
  const rounds=new Map<string,QuoteComparisonSheet[]>();
  for(const sheet of sheets){
    if(!sheet.supplier || sheet.choice.kind!=='configuration')continue;
    const key=JSON.stringify([priceKey(sheet.supplier),sheet.choice.config]);
    const list=rounds.get(key) || [];list.push(sheet);rounds.set(key,list);
  }
  for(const group of rounds.values()){
    if(new Set(group.map(s=>s.hash)).size<2)continue;
    const latest=group.map(s=>s.date).sort().at(-1);
    const certain=group.every(s=>s.date && !s.issue && s.taxMode===group[0].taxMode && s.currency===group[0].currency)
      && new Set(group.map(s=>s.date)).size===group.length;
    for(const sheet of group){
      if(certain)sheet.previous=sheet.date!==latest;
      else sheet.issue ||= '同厂同配置有多份原稿，日期或口径不明确，请只勾选本轮工作表';
    }
  }
  const scope=new Map(sheets.map(sheet=>[sheet.key,sheet]));
  const invalidRows=new Map(books.flatMap(book=>book.sheets.map(sheet=>{
    const key=priceSheetKey(book.hash,sheet.name);
    return [key,new Set(scope.get(key)!.rows.filter(row=>row.included &&
      (sheet.mapping.map.quantity!=null || sheet.mapping.map.lineTotal!=null) &&
      (row.quantity==null || row.quantity<=0 || resolveQuotePrice(row).priceState==='invalid')).map(row=>row.source_row))] as const;
  })));
  const priorLines:typeof lines=[];
  const scopedLines=lines.flatMap(line=>{
    const sheet=scope.get(priceSheetKey(line.hash,line.sheet))!;
    // Price-list worksheets without a recognized quote relation stay usable for independent unit-price lookup.
    if(sheet.choice.kind==='history' || choices[sheet.key]?.skip) return [];
    const row={...line,config:sheet.choice.config,supplier:sheet.supplier || line.file,
      offerKey:sheet.supplier ? priceKey(sheet.supplier) : line.hash,taxMode:sheet.taxMode,
      issue:line.issue || sheet.issue || (invalidRows.get(sheet.key)?.has(line.row) ? '用量、价格或小计不一致' : '')};
    if(sheet.previous){priorLines.push(row);return [];}
    return [row];
  });
  const result=comparePriceLines(scopedLines,aliases);
  const affectedSheets=new Set(sheets.filter(sheet=>sheet.issue).map(sheet=>sheet.key));
  return {mode:'compare',lines:scopedLines,priorLines,sheets,...result,checks:{
    sheets:sheets.filter(sheet=>!sheet.previous && (sheet.issue || sheet.totalIssue)).length,
    rows:result.issues.filter(line=>!affectedSheets.has(priceSheetKey(line.hash,line.sheet))).length,
    groups:result.unresolved.length+result.unmatched.length+result.comparable.filter(g=>g.gap).length,
  }} as const;
}


export type WorkbookJob =
  | {kind:'attachment';file:File}
  | {kind:'read';file:File}
  | {kind:'compare';books:QuoteWorkbook[];choices:Record<string,PriceSheetChoice>;aliases:PriceAlias[]};
export type WorkbookResults = {
  attachment:Awaited<ReturnType<typeof readComposerWorkbook>>;
  read:QuoteWorkbook;
  compare:ReturnType<typeof compareBooks>;
};
export async function processWorkbook(job:WorkbookJob){
  if(job.kind==='attachment')return readComposerWorkbook(job.file);
  if(job.kind==='read')return readQuoteWorkbook(job.file);
  return compareBooks(job.books,job.choices,job.aliases);
}
