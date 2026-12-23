import { getQuoteComparisonHistory, getQuoteComparisonLines, verifiedBoardModules } from './db/tender';
import { getDb } from './db/core';
import { estimatePriceEvidence } from './db/historicalPrices';
import { estimatePriceLines, offerAmount, priceSheetKey, type PriceAlias, type PriceLine } from './priceHistory';
import { explainQuoteChange, type QuoteComparisonSource } from './quoteComparison';
import { supplementModules, type ReviewLine } from './quoteImportReview';
import { resolveQuotePrice } from './tenderQuote';
import { tenderUnit } from './tenderAlignment';
import type { QuoteComparisonPlan, QuoteComparisonSheet } from './quoteFileTask';
import { appendPiEvent } from './aiPanelChat';

type Estimate=ReturnType<typeof estimatePriceLines>[number];
type Snapshot={key:string;low:number;high:number;source:string;supplier:string;date:string};
type Round={key:string;source:string;label:string;note:string;removed?:ReviewLine;change?:ReturnType<typeof explainQuoteChange>};
export type QuoteInsights={rounds:Round[];estimates:Estimate[];before:Snapshot[];notes:string[]};
const unitKey=(r:PriceLine)=>JSON.stringify([r.config,r.name.trim(),r.model.trim(),r.specs.trim(),r.manufacturer.trim(),tenderUnit(r.unit),r.currency,r.taxMode || '']);
const number=(v:number)=>Number(v.toPrecision(13));
const display=(v:number|null)=>v===null?'未齐':String(number(v));
const sameConfig=(a:string,b:string)=>a.trim().toLowerCase()===b.trim().toLowerCase();

export function previousRound(sheet:QuoteComparisonSheet,history:QuoteComparisonSource[]){
  const candidates=history.filter(h=>h.sourceFileHash!==sheet.hash && h.supplierName.trim()===sheet.supplier.trim()
    && h.configs.some(c=>sameConfig(c,sheet.choice.config)) && (!sheet.date || !h.quotedDate || h.quotedDate<=sheet.date));
  if(!candidates.length)return;
  const sorted=candidates.sort((a,b)=>b.quotedDate.localeCompare(a.quotedDate));
  if(!sheet.date || !sorted[0].quotedDate || sorted[0].quotedDate===sheet.date || sorted[1]?.quotedDate===sorted[0].quotedDate)
    return '日期不足以区分轮次，请在报价审核选参照';
  return sorted[0];
}

export function compareRound(sheet:QuoteComparisonSheet,prior:Pick<QuoteComparisonSource,'sourceFileName'|'quotedDate'|'currency'|'tax_mode'>,lines:ReviewLine[]):Round{
  const current=sheet.rows.filter(r=>r.included),previous=lines.filter(r=>r.included && sameConfig(r.config || '',sheet.choice.config));
  const label=sheet.supplier+' · '+sheet.choice.config,key=sheet.key,source=prior.sourceFileName+' · '+prior.quotedDate;
  const row=(r:ReviewLine)=>{
    const p=resolveQuotePrice(r);
    return {part_name:r.raw_name,part_model:r.raw_model,part_specs:r.raw_specs,quantity:p.quantity,unit_cost:p.unitPrice,price_state:p.priceState};
  };
  const units=new Map<string,string>();
  for(const r of [...previous,...current]){
    const id=JSON.stringify([r.raw_name.trim().toLowerCase(),(r.raw_model || '').trim().toLowerCase()]);
    const unit=tenderUnit(r.unit || '');
    if(!unit || /^(?:\d|千|百)/.test(unit) || units.has(id) && units.get(id)!==unit)
      return {key,label,source,note:'计价单位缺失、变化或含倍数，请核对'};
    units.set(id,unit);
  }
  if(!previous.length || !sheet.currency || sheet.currency!==prior.currency || !sheet.taxMode || sheet.taxMode!==prior.tax_mode ||
    sheet.taxMode==='unknown' || sheet.currency==='unknown' || sheet.issue || sheet.totalIssue)
    return {key,label,source,note:'币种、税费或总价未对齐，暂不计算价差'};
  const change=explainQuoteChange(current.map(row),previous.map(row));
  const removed=change.rows.filter(r=>r.status==='移除项').map(r=>r.name);
  const note=sheet.currency+' 明细 '+display(change.referenceTotal)+' → '+display(change.currentTotal)+' · 差 '+display(change.difference)
    + (change.difference===null?' · 待补齐价量再核算影响':' · 单价影响 '+display(change.priceEffect)+' · 用量影响 '+display(change.quantityEffect))
    +(removed.length?' · 未找到 '+removed.slice(0,3).join('、')+'，核对是否并价或漏报':'')
    +(change.rows.some(r=>r.status==='多行匹配待确认')?' · 重复行仅对照合计':'')+'。仅对照明细，商务条件待核实。';
  const lost=previous.filter(r=>removed.length===1 && r.raw_name===removed[0]);
  return {key,label,source,note,change,removed:lost.length===1?lost[0]:undefined};
}

export async function addQuoteInsights(plan:QuoteComparisonPlan,aliases:PriceAlias[],projectId?:number,notes:string[]=[]):Promise<QuoteComparisonPlan>{
  const rounds:Round[]=[];
  let estimates:Estimate[]=[],before:Snapshot[]=[];
  const active=plan.sheets.filter(s=>!s.previous && s.choice.kind==='configuration');
  if(projectId || plan.priorLines?.length){
    const history=projectId?await getQuoteComparisonHistory(projectId):[];
    const loaded=new Map<number,ReviewLine[]>();
    for(const sheet of active){
      if(projectId && sheet.rows.some(r=>r.boardRef)){
        const matches=await verifiedBoardModules(projectId,sheet.hash,sheet.rows);
        if(matches.length)sheet.rows=supplementModules(sheet.rows,matches,'历史板卡').lines.map(r=>({...r,config:sheet.choice.config}));
      }
      if(!sheet.supplier || sheet.issue)continue;
      const prior=previousRound(sheet,history);
      const attached=plan.sheets.filter(s=>s.previous && s.supplier===sheet.supplier && s.choice.config===sheet.choice.config && s.date && s.date<sheet.date).sort((a,b)=>b.date.localeCompare(a.date))[0];
      if(!prior && !attached)continue;
      if(typeof prior==='string' || active.some(s=>s!==sheet && s.supplier===sheet.supplier && s.choice.config===sheet.choice.config)){
        rounds.push({key:sheet.key,label:sheet.supplier+' · '+sheet.choice.config,source:'',note:typeof prior==='string'?prior:'同配置多表，需核对范围'});continue;
      }
      if(attached && (!prior || attached.date>=prior.quotedDate)){
        if(attached.totalIssue || attached.issue || prior && attached.date===prior.quotedDate && prior.sourceFileHash!==attached.hash){
          rounds.push({key:sheet.key,label:sheet.supplier+' · '+sheet.choice.config,source:attached.file,note:'上轮原表冲突或合计异常，暂不计算价差'});
        }else rounds.push(compareRound(sheet,{sourceFileName:attached.file,quotedDate:attached.date,currency:attached.currency,tax_mode:attached.taxMode},attached.rows));
        continue;
      }
      if(!projectId || !prior)continue;
      if(!loaded.has(prior.id))loaded.set(prior.id,await getQuoteComparisonLines(projectId,prior.id));
      rounds.push(compareRound(sheet,prior,loaded.get(prior.id)!));
    }
  }
  if(projectId){
    const db=await getDb();
    if((await db.select<unknown[]>("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_ai_session_events'")).length){
      const saved=await db.select<{payload_json:string}[]>('SELECT payload_json FROM local_ai_session_events WHERE event_type=? ORDER BY id DESC LIMIT 12',['quote-estimate:'+projectId]);
      before=saved.flatMap(r=>JSON.parse(r.payload_json) as Snapshot[]);
    }
  }
  const pending=plan.lines.filter(l=>l.issue==='单价待补');
  if(pending.length){
    const hashes=new Set(plan.sheets.map(s=>s.hash));
    const records=(await estimatePriceEvidence(pending,aliases)).filter(r=>!hashes.has(r.source_hash));
    estimates=estimatePriceLines(pending,records,aliases);
  }
  return {...plan,insights:{rounds,estimates,before,notes}};
}

export function estimateSnapshots(plan:QuoteComparisonPlan,source:string){
  const snapshots:Snapshot[]=[];
  for(const {line,ranges} of plan.insights?.estimates || []){
    if(!line.model || !line.currency || !line.unit || ranges.length!==1)continue;
    const sheet=plan.sheets.find(s=>s.hash===line.hash && s.name===line.sheet);
    if(!sheet || sheet.issue)continue;
    snapshots.push({key:unitKey(line),low:ranges[0].low,high:ranges[0].high,source,supplier:sheet.supplier,date:sheet.date});
  }
  return snapshots;
}
export async function rememberEstimates(plan:QuoteComparisonPlan,sessionId:number,projectId:number|undefined,name:string){
  if(!projectId)return;
  const snapshots=estimateSnapshots(plan,name);
  if(snapshots.length)await appendPiEvent(sessionId,crypto.randomUUID(),'quote',0,'quote-estimate:'+projectId,snapshots);
}

export function estimateTotals(lines:PriceLine[],estimates:Estimate[]){
  const lookup=new Map(estimates.map(e=>[e.line,e]));
  const groups=new Map<string,{label:string;known:number;low:number;high:number;missing:number;estimated:number}>();
  for(const l of lines){
    const key=JSON.stringify([l.hash,l.sheet,l.currency]);
    const g=groups.get(key) || {label:[l.supplier || l.file,l.config || l.sheet,l.currency || '币种待核'].join(' · '),known:0,low:0,high:0,missing:0,estimated:0};
    groups.set(key,g);
    const range=lookup.get(l)?.ranges;
    const amount=offerAmount([l]);
    if(!l.currency || !l.unit || !l.quantity || l.quantity<0 || /^(?:\d|千|百)/.test(l.unit))g.missing++;
    else if(!l.issue && amount)g.known+=amount.total;
    else if(l.issue==='单价待补' && range?.length===1 && range[0].currency===l.currency &&
      Number.isFinite(l.quantity*range[0].high)){
      g.low+=l.quantity*range[0].low;g.high+=l.quantity*range[0].high;g.estimated++;
    }else g.missing++;
  }
  return [...groups.values()].map(g=>({...g,known:number(g.known),low:number(g.known+g.low),high:number(g.known+g.high)}));
}

export function insightSummary(plan:QuoteComparisonPlan){
  const insights=plan.insights;
  if(!insights)return [];
  const lines=insights.rounds.map(r=>r.label+' · '+r.note);
  if(insights.estimates.length)for(const g of estimateTotals(plan.lines,insights.estimates).filter(g=>g.missing || g.estimated))
    lines.push(g.label+' · 已有价 '+g.known+' · 参考小计 '+g.low+'～'+g.high+'（估 '+g.estimated+' 行，未计 '+g.missing+' 行）');
  const drift=estimateDeviations(plan);
  if(drift.length)lines.push('对照此前估价 '+drift.length+' 行，超出区间 '+drift.filter(r=>r.delta!==0).length+' 行。详见出表。');
  return [...lines,...insights.notes];
}

export function estimateDeviations(plan:QuoteComparisonPlan){
  if(!plan.insights?.before.length)return [];
  const index=new Map<string,Snapshot[]>();
  for(const row of plan.insights.before){
    if(!index.has(row.key))index.set(row.key,[]);
    index.get(row.key)!.push(row);
  }
  const sheets=new Map(plan.sheets.map(s=>[s.key,s]));
  return plan.priced.flatMap(l=>{
    const sheet=sheets.get(priceSheetKey(l.hash,l.sheet));
    if(!sheet || sheet.issue || sheet.totalIssue || l.unitPrice==null)return [];
    const candidates=index.get(unitKey(l))?.filter(r=>(!r.supplier || r.supplier===sheet.supplier) && (!r.date || !!sheet.date && r.date<=sheet.date));
    if(!candidates?.length)return [];
    const s=candidates[0];
    if(candidates.some(r=>r.source===s.source && (r.low!==s.low || r.high!==s.high)))return [];
    const delta=number(l.unitPrice-Math.min(s.high,Math.max(s.low,l.unitPrice)));
    return [{l,s,delta}];
  });
}
