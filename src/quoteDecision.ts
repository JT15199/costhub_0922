import type {QuoteComparisonPlan} from './quoteFileTask';
import {priceVendor, type PriceLine} from './priceHistory';
import {tenderUnit} from './tenderAlignment';
import {quoteQuestions} from './quoteView';

export const precise=(n:number)=>Number(n.toPrecision(13));
export const fee=/加工费|加工费用|组装费|装配费|测试费|分摊费|模具费|授权费|包材费|包装费|assembly fee|testing fee/i;
const origin=(l:PriceLine)=>l.file+' · '+l.sheet+'!'+l.cell;
export function decisionNotes(plan:QuoteComparisonPlan){
  const notes:{scope:string;reason:string;action:string;source:string}[]=[];
  const fees=new Map<string,PriceLine[]>(),shared=new Map<string,PriceLine[]>();
  const add=(map:Map<string,PriceLine[]>,fields:unknown[],line:PriceLine)=>{
    const key=JSON.stringify(fields);
    if(!map.has(key))map.set(key,[]);
    map.get(key)!.push(line);
  };
  for(const round of plan.insights?.rounds || []){
    const lost=round.change?.rows.filter(r=>r.status==='移除项') || [];
    if(!lost.length)continue;
    const list=lost.slice(0,3).map(r=>r.name+(r.reference==null?'':'（原 '+r.reference+'）')).join('、');
    notes.push({scope:round.label,reason:'本轮未单列 '+list,action:'确认取消、并价或另收，暂不认定为降价',source:round.source});
  }
  for(const sheet of plan.sheets){
    if(sheet.previous || sheet.choice.kind!=='configuration' || !(sheet.issue || sheet.totalIssue))continue;
    notes.push({scope:sheet.supplier+' · '+sheet.choice.config,reason:sheet.issue || sheet.totalIssue || '',action:'核对总价与费用范围',source:sheet.file+' · '+sheet.name});
  }
  for(const l of plan.lines){
    const m=l.name.match(fee);
    if(m)add(fees,[l.hash,l.sheet,l.config,m[0]],l);
    if(!l.issue && l.supplier && l.config && l.model && l.unit && l.currency && l.taxMode && l.taxMode!=='unknown' && l.unitPrice!=null){
      add(shared,[l.supplier,l.name,l.model,l.manufacturer,l.specs,tenderUnit(l.unit),l.currency,l.taxMode],l);
    }
  }
  for(const lines of fees.values()){
    if(lines.length<2)continue;
    const l=lines[0];
    notes.push({scope:priceVendor(l)+' · '+l.config,reason:l.name+' 等同类费用列了 '+lines.length+' 行',action:'核实工序或分摊范围，原行全部保留',source:lines.slice(0,4).map(origin).join(' / ')});
  }
  for(const lines of shared.values()){
    const configs=new Set(lines.map(l=>l.config));
    if(configs.size<2 || configs.size!==lines.length || new Set(lines.map(l=>l.unitPrice)).size<2)continue;
    const l=lines[0];
    notes.push({scope:priceVendor(l)+' · '+l.name+' '+l.model,reason:lines.map(r=>r.config+' '+r.unitPrice).join(' / ')+' '+l.currency+'/'+l.unit,action:'同厂不同配置单价不一致，核实交期、批量和规格',source:lines.map(origin).join(' / ')});
  }
  for(const q of quoteQuestions(plan)){
    const l=q.lines[0];
    notes.push({scope:(l.config || '')+' · '+l.description,reason:q.reason,action:l.issue?'请 '+priceVendor(l)+' 补充原行':'核实供货范围与用量',source:q.lines.slice(0,4).map(origin).join(' / ')});
  }
  return notes;
}

// Only simulate one extra charge against an otherwise aligned scope. No inferred zero prices.
export function breakEven(plan:QuoteComparisonPlan){
  if(plan.partial)return [];
  return plan.sheets.flatMap(s=>{
    if(!s.supplier || !s.choice.config || s.currency==='unknown' || s.previous || s.choice.kind!=='configuration' || s.issue || s.totalIssue || !s.currency || !s.taxMode || s.taxMode==='unknown')return [];
    const round=plan.insights?.rounds.find(r=>r.key===s.key),lost=round?.removed;
    if(!lost || round?.change?.difference==null || !lost.raw_model || !lost.unit)return [];
    const removed=round.change.rows.filter(r=>r.status==='移除项') || [];
    if(removed.length!==1 || !(removed[0].reference!=null && removed[0].reference>0))return [];
    const prior=removed[0].reference, item=removed[0].name;
    const a:PriceLine[]=plan.lines.filter(l=>l.hash===s.hash && l.sheet===s.name);
    const total=s.quotedTotal??s.choice.total;
    if(!a.length || a.some(l=>l.issue || l.name===item) || total==null)return [];
    return plan.sheets.flatMap(t=>{
      if(!t.supplier || t.supplier===s.supplier || t.previous || t.choice.kind!=='configuration' || t.issue || t.totalIssue ||
        t.choice.config!==s.choice.config || s.currency!==t.currency || s.taxMode!==t.taxMode)return [];
      const b:PriceLine[]=plan.lines.filter(l=>l.hash===t.hash && l.sheet===t.name);
      const other=t.quotedTotal??t.choice.total;
      const extra=b.filter(l=>l.name===item);
      if(other==null || b.some(l=>l.issue) || extra.length!==1 || b.length!==a.length+1)return [];
      if(extra[0].model!==lost.raw_model || extra[0].specs!==(lost.raw_specs || '') || tenderUnit(extra[0].unit)!==tenderUnit(lost.unit!) || extra[0].quantity!==lost.quantity)return [];
      const left=new Set(a),right=new Set(b);
      const paired=plan.comparable.filter(g=>!g.gap && g.lines.some(l=>left.has(l)) && g.lines.some(l=>right.has(l) && l!==extra[0]));
      if(paired.length!==a.length || paired.some(g=>g.lines.filter(l=>left.has(l)).length!==1 || g.lines.filter(l=>right.has(l)).length!==1))return [];
      return [{config:s.choice.config,supplier:s.supplier,rival:t.supplier,total,other,prior,item,currency:s.currency,threshold:precise(other-total)}];
    });
  });
}
