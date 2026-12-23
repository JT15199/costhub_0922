import { utils } from 'xlsx';
import { isSummaryRow, type QuoteWorkbook } from './quoteImportReview';
import { materialSpecConflicts, materialText, normalizeTenderSpec, tenderUnit } from './tenderAlignment';
import { quoteNumber } from './tenderQuote';
import { detectHeaders } from './tenderImport';
import {currencyColumn, currencyDeclaration, currencyCodes, currencyTerms, PRICE_CURRENCIES} from './priceCurrency';

export {PRICE_CURRENCIES};
export const priceKey = materialText;
const text = (value: unknown) => String(value ?? '').normalize('NFKC').trim();
const currencyPattern='(?:'+currencyTerms.join('|')+')';
const amountWithoutCurrency=new RegExp('^'+currencyPattern+'\\s*|\\s*(?:'+currencyPattern+'|元)$','gi');

export interface PriceLine {
  hash: string;
  file: string;
  sheet: string;
  row: number;
  cell: string;
  description: string;
  name: string;
  model: string;
  manufacturer: string;
  companyPart: string;
  specs: string;
  unit: string;
  unitPrice: number|null;
  currency: string;
  quantity: number|null;
  issue: string;
  config?: string;
  supplier?: string;
  offerKey?: string;
  taxMode?: string;
}
export interface PriceRecord {
  id: number;
  description: string;
  model: string;
  unit_price: number;
  currency: string;
  source_hash: string;
  source_name: string;
  source_sheet: string;
  source_row: number;
  source_cell: string;
  source_unit: string;
  archive_name: string;
  archive_dir: string;
}
export interface PriceAlias { alias_name: string; alias_model: string; canonical_name: string; canonical_model: string; }
export interface PriceSheetChoice { currency?: string; skip?: boolean; config?: string; supplier?: string; }
export const priceSheetKey = (hash: string, sheet: string) => JSON.stringify([hash,sheet]);
const same = (a: string, b: string) => priceKey(a) === priceKey(b);
const unique = <T,>(values: T[]) => [...new Set(values)];
const usableModel = (value: string) => /^(?:-+|—+|n\/?a|无|未知|待补|通用|无型号)$/i.test(value) ? '' : value;
const unitBasis=tenderUnit;
export const priceVendor=(line:PriceLine)=>line.supplier || line.file;
export function offerAmount(lines:PriceLine[]){
  if(!lines.length || lines.some(l=>l.quantity==null || l.quantity<=0 || l.unitPrice==null || !l.unit || /^(?:\d|千|百)/.test(l.unit)))return;
  const qty=Number(lines.reduce((sum,l)=>sum+l.quantity!,0).toPrecision(14));
  const total=qty*lines[0].unitPrice!;
  if(Number.isFinite(total))return {qty,total};
}

export function extractPriceLines(book: QuoteWorkbook, choices: Record<string,PriceSheetChoice> = {}): PriceLine[] {
  return book.sheets.flatMap(sheet => {
    const choice = choices[priceSheetKey(book.hash,sheet.name)];
    if (choice?.skip) return [];
    // Each sheet declares its own currency. A different sheet's currency is not evidence.
    const mapping = sheet.mapping ? {...sheet.mapping,score:Object.keys(sheet.mapping.map).length} : detectHeaders(sheet.rows);
    const header = sheet.rows[mapping.row] || [];
    const c = mapping.map;
    const currencyColumns = header.flatMap((v,i)=>currencyColumn(v)?[i]:[]);
    const priceUnitColumn=header.findIndex(v=>/^(?:计价单位|报价单位|Pricing Unit|Price Unit)$/i.test(text(v)));
    const priceHeader=text(header[c.unitPrice ?? -1]);
    const priceBasis=priceHeader.match(/(?:\/|每|\bper\s*)\s*(\d+\s*[a-z件只颗套克]*|千件|百件|吨|公斤|kg|sqm|m²|卷|箱|盒)/i)?.[1];
    const hidden = /(?:汇总|总览|说明|封面|目录|价格条款|报价条件|^\s*(?:summary|cover|contents|instructions?|terms)\s*$)/i.test(sheet.name);
    if (hidden || (c.name===undefined && c.specs===undefined && c.model===undefined) || mapping.score<2) return [];
    const headerCurrency = c.unitPrice===undefined ? [] : currencyCodes(header[c.unitPrice]);
    if (c.unitPrice!==undefined && /[（(]\s*元(?:\s*\/[^）)]*)?\s*[）)]|\bCNY\b/i.test(text(header[c.unitPrice]))) headerCurrency.push('CNY');
    const quotedCurrency = sheet.rows.slice(0,mapping.row).flatMap(row=>row.flatMap((_,i)=>currencyCodes(currencyDeclaration(row,i))));
    return sheet.rows.slice(mapping.row+1).flatMap((cells,index)=>{
      const row = mapping.row+index+2, sourceCell = c.unitPrice===undefined ? '' : utils.encode_cell({r:row-1,c:c.unitPrice});
      const name = text(cells[c.name ?? -1]), spec = text(cells[c.specs ?? -1]), model = usableModel(text(cells[c.model ?? -1]));
      const description = unique([name,spec].filter(Boolean)).join(' · ');
      if ((!description && !model) || [name,spec].filter(Boolean).some(isSummaryRow) || (name && same(name,text(header[c.name ?? -1])))) return [];
      const source = cells[c.unitPrice ?? -1];
      const value = typeof source==='string' ? text(source).replace(amountWithoutCurrency,'').trim() : source;
      const amount = quoteNumber(value);
      const unitPrice = amount!=null && amount>=0 && !sheet.formulaGaps.includes(sourceCell) ? amount : null;
      const direct = unique([...currencyColumns.flatMap(i=>currencyCodes(cells[i])),
        ...currencyCodes(source),...(/\d\s*元$/.test(text(source))?['CNY']:[])]);
      const codes = direct.length ? direct : unique([...headerCurrency,...quotedCurrency]);
      const currency = codes.length===1 ? codes[0] : codes.length===0 && PRICE_CURRENCIES.includes(choice?.currency || '') ? choice!.currency! : '';
      const issue = sheet.formulaGaps.includes(sourceCell) ? '单价公式缺少结果' : unitPrice===null ? (/^(?:[-—]+|n\/?a|待补(?:价)?|待询价|未报价|未知)?$/i.test(text(source)) ? '单价待补' : '单价无法读取') :
        currency ? '' : codes.length>1 ? '币种冲突' : '币种待核对';
      return [{hash:book.hash,file:book.name,sheet:sheet.name,row,cell:sourceCell,description:description || model,
        name:name || spec || model,model,manufacturer:text(cells[c.manufacturer ?? -1]),companyPart:text(cells[c.companyPart ?? -1]),
        specs:spec,unit:text(cells[priceUnitColumn]) || priceBasis || text(cells[c.unit ?? -1]),unitPrice,currency,quantity:quoteNumber(cells[c.quantity ?? -1]),issue}];
    });
  });
}

type Identity = Pick<PriceLine,'description'|'name'|'model'|'specs'|'manufacturer'|'companyPart'>;
const quoteIdentity = (row: Identity) => ({
  name:row.description, model:row.model, specs:row.specs, manufacturer:row.manufacturer, companyPart:row.companyPart
});
function namesMatch(a: Identity, b: Identity) {
  return normalizeTenderSpec(a.description)===normalizeTenderSpec(b.description) || (!!a.specs && !!b.specs && normalizeTenderSpec(a.specs)===normalizeTenderSpec(b.specs));
}
function aliasTarget(row: Identity, aliases: PriceAlias[]) {
  const targets = unique(aliases.filter(a=>same(a.alias_name,row.name) && same(a.alias_model,row.model) && !!a.canonical_name)
    .map(a=>JSON.stringify([priceKey(a.canonical_name),priceKey(a.canonical_model)])));
  return targets.length===1 ? targets[0] : '';
}
function identityKey(row: Identity) {
  return JSON.stringify([priceKey(row.name),priceKey(row.model)]);
}
function exactPriceMatch(a: Identity,b: Identity, aliases: PriceAlias[]) {
  if (materialSpecConflicts(quoteIdentity(a),quoteIdentity(b)).length) return false;
  const keyA=aliasTarget(a,aliases),keyB=aliasTarget(b,aliases);
  const compatibleSpecs=!a.specs || !b.specs || normalizeTenderSpec(a.specs)===normalizeTenderSpec(b.specs);
  if (compatibleSpecs && ((keyA && keyA===(keyB || identityKey(b))) || (keyB && keyB===identityKey(a)))) return true;
  if (a.companyPart && b.companyPart && same(a.companyPart,b.companyPart)) return true;
  if (a.model && b.model) return same(a.model,b.model) && (namesMatch(a,b) || !!a.manufacturer && same(a.manufacturer,b.manufacturer));
  return !!a.specs && !!b.specs && normalizeTenderSpec(a.description)===normalizeTenderSpec(b.description);
}
function addTo<K,V>(map: Map<K,V[]>, key: K, value: V) {
  const group=map.get(key);
  if (group) group.push(value);
  else map.set(key,[value]);
}

export function comparePriceLines(lines: PriceLine[], aliases: PriceAlias[] = []) {
  const groups = new Map<string,PriceLine[]>();
  const vendors=new Map<string,Set<string>>();
  for(const row of lines){
    const key=row.config || '';
    if(!vendors.has(key))vendors.set(key,new Set());
    vendors.get(key)!.add(priceVendor(row));
  }
  const priced=lines.filter(line=>line.unitPrice!=null && !!line.currency && !line.issue);
  const partCodes=new Map<string,string[]>();
  const unpriced=new Map<string,PriceLine[]>();
  const modelKey=(row:PriceLine)=>JSON.stringify([row.config || '',priceKey(row.model)]);
  for(const row of lines)if(row.issue && row.model)addTo(unpriced,modelKey(row),row);
  // An identified row with a bad price already has a question at its own source cell.
  const hasPending=(row:PriceLine,vendor:string)=>unpriced.get(modelKey(row))?.some(r=>
    priceVendor(r)===vendor && exactPriceMatch(row,r,aliases));
  for(const row of priced)if(row.model && usableModel(row.companyPart))addTo(partCodes,modelKey(row),priceKey(row.companyPart));
  for (const row of priced) {
    const alias = aliasTarget(row,aliases);
    const [, canonical] = alias ? JSON.parse(alias) as string[] : [];
    const parts=unique(partCodes.get(modelKey(row)) || []);
    const part=parts.length===1?parts[0]:!row.model?priceKey(usableModel(row.companyPart)):'';
    const key=part?['company',part]:canonical?['model',canonical]:row.model?['model',priceKey(row.model)]:['description',normalizeTenderSpec(row.description)];
    addTo(groups,JSON.stringify([row.config || '',key]),row);
  }
  const comparable: { description:string; model:string; config?:string; currency:string; low:number; high:number; lines:PriceLine[]; gap:string; incomplete:boolean; amounts:Map<string,ReturnType<typeof offerAmount>> }[] = [];
  const unresolved: { reason:string; lines:PriceLine[]; canConfirm:boolean }[] = [];
  const offerKey=(line:PriceLine)=>line.offerKey || priceSheetKey(line.hash,line.sheet);
  for (const group of groups.values()) {
    if (new Set(group.map(offerKey)).size<2) continue;
    const byCurrency=new Map<string,PriceLine[]>();
    for(const row of group)addTo(byCurrency,row.currency,row);
    for(const rows of byCurrency.values()) {
      if (new Set(rows.map(offerKey)).size<2) {
        if (group.some(row=>row.currency!==rows[0].currency && !rows.some(sameCurrency=>offerKey(sameCurrency)===offerKey(row))))
          unresolved.push({reason:'报价币种不同，单价分列',lines:rows,canConfirm:false});
        continue;
      }
      const first=rows[0];
      const units=unique(rows.map(r=>unitBasis(r.unit)));
      const checkpoints=unique(rows.map(r=>JSON.stringify(quoteIdentity(r)))).map(value=>JSON.parse(value) as ReturnType<typeof quoteIdentity>);
      const conflicts=checkpoints.some((a,i)=>checkpoints.slice(i+1).some(b=>materialSpecConflicts(a,b).length));
      const pricesByOffer = new Map<string,PriceLine[]>();
      for(const row of rows)addTo(pricesByOffer,offerKey(row),row);
      const inconsistentPrice=rows.some(row=>row.offerKey) && [...pricesByOffer.values()].some(offers=>new Set(offers.map(row=>row.unitPrice)).size>1);
      const taxModes=unique(rows.map(row=>row.taxMode || ''));
      const taxConflict=taxModes.length>1 || taxModes.includes('unknown');
      const reason=units.length>1?(units.includes('')?'缺少计价单位，请核对原表':'原表计价单位不同'):taxConflict?'含税口径不同或待核对':
        inconsistentPrice?'同一家同配置同料多行单价不同':conflicts?'规格或料号有冲突':'';
      if (reason || !rows.every(row=>row===first || exactPriceMatch(first,row,aliases))) {
        unresolved.push({reason:reason || '身份待确认',lines:rows,
          canConfirm:!reason && new Set(rows.map(row=>normalizeTenderSpec(row.specs)).filter(Boolean)).size<=1
            && !!first.model && rows.every(row=>same(first.model,row.model))});
        continue;
      }
      const prices=rows.map(row=>row.unitPrice!);
      const amounts=new Map([...pricesByOffer.values()].map(lines=>[priceVendor(lines[0]),offerAmount(lines)]));
      const suppliers=vendors.get(first.config || '')!;
      const missing=[...suppliers].filter(name=>!amounts.has(name) && !hasPending(first,name));
      const gap=[
        missing.length?missing.join('、')+' 暂无可比价':'',
        !units[0]?'计价单位未标注':[...amounts.values()].some(a=>!a)?'用量或计价基数待核对':
          new Set([...amounts.values()].map(a=>a!.qty)).size>1?'用量不同 · '+[...amounts].map(([name,a])=>name+' × '+a!.qty).join('，'):'',
      ].filter(Boolean).join(' · ');
      comparable.push({gap,incomplete:amounts.size<suppliers.size,amounts,description:first.description,model:first.model,config:first.config,currency:first.currency,low:Math.min(...prices),high:Math.max(...prices),lines:rows});
    }
  }
  const compared=new Set([...comparable,...unresolved].flatMap(group=>group.lines));
  const unmatched=priced.filter(line=>!compared.has(line) && [...vendors.get(line.config || '')!].some(name=>
    name!==priceVendor(line) && !hasPending(line,name)));
  return {comparable:comparable.sort((a,b)=>b.high-b.low-(a.high-a.low)),unresolved,
    unmatched,issues:lines.filter(line=>!!line.issue),priced};
}

export function estimatePriceLines(lines: PriceLine[], records: PriceRecord[], aliases: PriceAlias[] = [], currency = '') {
  const models=new Map<string,PriceRecord[]>(), descriptions=new Map<string,PriceRecord[]>();
  for(const record of records){
    if(record.model) addTo(models,priceKey(record.model),record);
    addTo(descriptions,normalizeTenderSpec(record.description),record);
  }
  return lines.map(line=>{
    const alias=aliasTarget(line,aliases);
    const [, canonical]=alias?JSON.parse(alias) as string[]:[];
    const candidates=[...new Map([
      ...(models.get(priceKey(line.model)) || []),...(canonical ? models.get(canonical) || [] : []),
      ...(descriptions.get(normalizeTenderSpec(line.description)) || [])
    ].map(record=>[record.id,record])).values()];
    const targetCurrency=line.currency || currency;
    const candidateModels=new Set(candidates.map(record=>priceKey(record.model)).filter(Boolean));
    const matching=candidates.filter(record=>(!!line.model || candidateModels.size<=1) && (!targetCurrency || targetCurrency===record.currency) &&
      unitBasis(line.unit)===unitBasis(record.source_unit || '') && exactPriceMatch(line,
      {description:record.description,name:record.description.split(' · ')[0],model:record.model,specs:record.description.split(' · ').slice(1).join(' · '),manufacturer:'',companyPart:''},aliases));
    const sameCurrency=new Map<string,PriceRecord[]>();
    for(const row of matching)addTo(sameCurrency,row.currency,row);
    const ranges=[...sameCurrency].map(([code,rows])=>{
      const prices=rows.map(row=>row.unit_price);
      const direct=line.model && line.specs && rows.every(r=>priceKey(r.model)===priceKey(line.model) && normalizeTenderSpec(r.description)===normalizeTenderSpec(line.description));
      return {currency:code,low:Math.min(...prices),high:Math.max(...prices),sources:rows,grade:direct?'A · 同型号同描述及规格':'B · 可比记录，核对规格或别名'};
    });
    const references=candidates.filter(record=>!matching.includes(record)).slice(0,5);
    return {line,ranges,references};
  });
}

