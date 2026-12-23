import { getSetting, setSetting } from './db/settings';
import { detectHeaders, inferSupplierName } from './tenderImport';
import { quoteHeaderFacts, type QuoteWorkbook, type ReviewSheet, type QuoteSheetChoice } from './quoteImportReview';

type Format={header:string;map:ReviewSheet['mapping']['map'];categoryColumns?:boolean;config?:string;projectId?:number};
type Formats=Record<string,Record<string,Format>>;

export async function loadQuoteFormats():Promise<Formats>{
  const raw=await getSetting('quote_import_mappings');
  try{return JSON.parse(raw || '{}') || {};}catch{return {};}
}

// A template identifies columns only. Prices, dates, terms and totals always come from this file.
export function applyQuoteFormats(book:QuoteWorkbook,formats:Formats,projectId?:number,fallback=''){
  const configs=new Map<string,string>();
  const reused:string[]=[],changed:string[]=[];
  const sheets=book.sheets.map(sheet=>{
    const facts=quoteHeaderFacts([sheet],[{name:sheet.name,kind:'configuration',config:''} as QuoteSheetChoice]);
    if(facts.supplierConflict)return sheet;
    const supplier=facts.supplier || fallback || inferSupplierName(book.name);
    const saved=formats[supplier]?.[sheet.name];
    if(!supplier || !saved?.header)return sheet;
    const indices=sheet.rows.slice(0,20).flatMap((r,i)=>JSON.stringify(r)===saved.header?[i]:[]);
    if(indices.length!==1){changed.push(sheet.name);return sheet;}
    const row=indices[0],map={...saved.map};
    if(!saved.categoryColumns){
      const categories=detectHeaders([sheet.rows[row]]).map;
      for(const key of ['mainCategory','subCategory'] as const)map[key]??=categories[key];
    }
    for(const k of Object.keys(map) as (keyof typeof map)[])if(map[k]==null)delete map[k];
    if(!Object.keys(map).length || Object.values(map).some(v=>!Number.isInteger(v) || v<0 || v>=sheet.rows[row].length))return sheet;
    const explicit=sheet.rows.slice(0,row).some(r=>r.some(v=>/^(?:配置(?:名称|代号)?|sku(?:\s*code)?|configuration)(?:$|\s*[:：])/i.test(String(v??'').trim())));
    if(!explicit && projectId && saved.projectId===projectId && saved.config)configs.set(sheet.name,saved.config);
    reused.push(sheet.name);
    return {...sheet,mapping:{row,map}};
  });
  return {book:{...book,sheets},configs,reused,changed};
}

export async function rememberQuoteFormats(projectId:number,sources:{supplier:string;sheets:ReviewSheet[];choices:QuoteSheetChoice[]}[]){
  const formats=await loadQuoteFormats();
  for(const {supplier,sheets,choices} of sources){
    const updates=Object.fromEntries(sheets.flatMap(s=>{
      const c=choices.find(item=>item.kind==='configuration' && item.name===s.name);
      return c?[[s.name,{header:JSON.stringify(s.rows[s.mapping.row]),map:s.mapping.map,categoryColumns:true,projectId,config:c.config}]]:[];
    }));
    if(supplier.trim())Object.defineProperty(formats,supplier.trim(),{enumerable:true,configurable:true,value:{...formats[supplier.trim()],...updates}});
  }
  await setSetting('quote_import_mappings',JSON.stringify(formats));
}
