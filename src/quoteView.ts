import type { QuoteComparisonPlan } from './quoteFileTask';
import { priceVendor, type PriceLine } from './priceHistory';

export type QuoteView = {
  tab:'对比'|'图表'|'疑点'|'原表'|'预览';
  config:string;
  omit:string[];
  order:'差额降序'|'差额升序'|'原表顺序';
  diff:boolean;
  highlight?:number;
};
export const defaultView:QuoteView={tab:'对比',config:'',omit:[],order:'差额降序',diff:false};
export const quoteConfigs=(plan:QuoteComparisonPlan)=>[...new Set(plan.lines.map(row=>row.config || '').filter(Boolean))];
export const spread=(row:{high:number;low:number})=>Number((row.high-row.low).toPrecision(14));
export const above=(row:{high:number;low:number},percent:number)=>row.low>0 && Number((spread(row)/row.low*100).toPrecision(12))>percent;
const patterns:Record<string,RegExp>={包装:/包装|包材|纸箱|彩盒|内衬|packag|packing|carton/i,加工费:/加工费|加工费用|加工成本|组装费|装配费|processing fee|assembly fee/i};
const matches=(r:PriceLine,k:string)=>Object.hasOwn(patterns,k)?patterns[k].test(r.description): (r.description+' '+r.model).toLowerCase().includes(k.toLowerCase());

export function viewPlan(plan:QuoteComparisonPlan,v:QuoteView):QuoteComparisonPlan {
  if(!v.config && !v.omit.length && !v.diff && v.order==='差额降序' && v.highlight==null)return plan;
  const allowed=(lines:PriceLine[])=> (!v.config || lines[0].config===v.config) && !lines.some(line=>v.omit.some(k=>matches(line,k)));
  const comparable=plan.comparable.filter(g=>allowed(g.lines) && (!v.diff || g.high!==g.low || !!g.gap || g.incomplete));
  if(v.order==='差额升序')comparable.reverse();
  if(v.order==='原表顺序'){
    const index=new Map<PriceLine,number>(plan.lines.map((line,i)=>[line,i]));
    comparable.sort((a,b)=>index.get(a.lines[0])!-index.get(b.lines[0])!);
  }
  const unresolved=plan.unresolved.filter(g=>allowed(g.lines));
  const issues=plan.issues.filter(line=>allowed([line]));
  const unmatched=plan.unmatched.filter(line=>allowed([line]));
  // Standalone prices remain evidence even when only the opposite blank cell needs review.
  const grouped=new Set([...plan.comparable,...plan.unresolved].flatMap(g=>g.lines));
  const keep=new Set([...comparable,...unresolved].flatMap(g=>g.lines));
  const visible=(line:PriceLine)=>grouped.has(line)?keep.has(line):allowed([line]);
  const lines=plan.lines.filter(visible);
  const partial=v.omit.length>0 || v.diff;
  const sheets=plan.sheets.filter(s=>!v.config || s.choice.config===v.config).map(s=>partial ?
    {...s,quotedTotal:null,choice:{...s.choice,total:null,lineCount:lines.filter(r=>r.hash===s.hash && r.sheet===s.name).length}}:s);
  const priorLines=(plan.priorLines || []).filter(r=>allowed([r]));
  const visibleRows=new Set<PriceLine>(lines);
  const insights=plan.insights && {...plan.insights,
    rounds:partial?[]:plan.insights.rounds.filter(r=>sheets.some(s=>s.key===r.key)),
    estimates:plan.insights.estimates.filter(e=>visibleRows.has(e.line))};
  return {...plan,insights,priorLines,partial,viewScope:viewLabel(v),highlight:v.highlight,lines,priced:plan.priced.filter(visible),sheets,comparable,unresolved,issues,unmatched,
    checks:{sheets:sheets.filter(s=>!s.previous && (s.issue || s.totalIssue)).length,rows:issues.filter(r=>!sheets.some(s=>s.issue && s.hash===r.hash && s.name===r.sheet)).length,groups:unresolved.length+unmatched.length+comparable.filter(g=>g.gap).length}};
}

export function viewLabel(v:QuoteView){
  return [v.config || '全部配置',...v.omit.map(k=>'排除'+k),v.diff?'只看差异':'',v.order,v.highlight!=null?'标出超过 '+v.highlight+'%':''].filter(Boolean).join(' · ');
}

// Only consume complete view commands. Other requests keep their normal agent and approval flow.
export function readViewCommand(text:string,plan:QuoteComparisonPlan,current:QuoteView):QuoteView|'undo'|string|null{
  const raw=text.normalize('NFKC').replace(/[\s。！!]+/g,'').replace(/^(?:请|再|帮我|麻烦|请帮我)+/,'');
  if(/^(?:撤销|回到上一步|撤销上一步|上一步)$/.test(raw))return 'undo';
  if(/^(?:重置|恢复全部|清除筛选|重置筛选|恢复原表)$/.test(raw))return defaultView;
  const next={...current};
  const configs=quoteConfigs(plan);
  for(const part of raw.split(/[,，;；]/)){
    if(!part)return null;
    const term=part.replace(/^再/,'');
    const config=term.match(/^(?:只|仅|切换到|切到|查看)(?:看|对比|比较|显示|分析)?(.{1,45}?)$/i);
    const threshold=term.match(/^(?:把|将)?(?:价差|差异|差额)?(?:标出|标记|高亮)?(?:大于|超过|高于|>)(\d+(?:\.\d+)?)%(?:的)?(?:差异|价差|项目|物料)?(?:标出来|标出|高亮|标记)?$/);
    const exclude=term.match(/^(?:把|将)?(.{1,50}?)(?:排除|去掉)$|^(?:排除|去掉|不含|不比较)(.{1,50})$/);
    if(/^(?:查看|切到|显示|看|打开|只看|切换到)?(表格|对比|图表|瀑布图|疑点|原表|预览|文件预览)$/.test(term)){
      next.tab=/图/.test(term)?'图表':/疑点/.test(term)?'疑点':/原表/.test(term)?'原表':/预览/.test(term)?'预览':'对比';
    }else if(/^(只看差异|仅看差异|只显示差异|显示全部行)$/.test(term)){
      next.diff=term!=='显示全部行';next.tab='对比';
    }else if(/^(?:按)?(?:差额|差价|价差|差异)(?:从大到小|降序|从小到大|升序)(?:排序|排列)?$/.test(term)){
      next.order=/升序|从小到大/.test(term)?'差额升序':'差额降序';next.tab='对比';
    }else if(threshold){if(!Number.isFinite(Number(threshold[1])))return '请输入有效百分比';next.highlight=Number(threshold[1]);next.tab='对比';}
    else if(exclude){
      if(/写入|导出|保存|入库|删除|报价单/.test(term))return null;
      const keys=(exclude[1] || exclude[2]).split(/[和、与及+]/).map(k=>k==='包材'?'包装':k);
      if(keys.some(k=>!k || !plan.lines.some(r=>matches(r,k))))return '有排除项未匹配到原表描述或型号，请核对名称。当前结果已保留。';
      next.omit=[...new Set([...next.omit,...keys])];
    }else if(/^(?:显示|看|比较|对比)?全部(?:配置|SKU)$/i.test(term))next.config='';
    else if(config && !/[?？]|为什么|入库|导出|保存|成本|供应商|写入|分析一下/.test(config[1])){
      const key=config[1].replace(/^(?:SKU[:：]?)|(?:版本|版|配置)$/gi,'').toUpperCase();
      const target=configs.find(c=>c.toUpperCase().replace(/\s/g,'')===config[1].toUpperCase()) ||
        configs.find(c=>c.toUpperCase()===key || c==='基础配置' && /^(基础|标准|STD|BASE)$/.test(key));
      if(!target)return /(?:版本|配置|SKU|版)$/i.test(term)?'原表中找不到这个配置，可选 '+configs.join('、'):null;
      next.config=target;
    }else return null;
  }
  return next;
}

// The same exception set drives the desk, Excel and the local explanation.
export function quoteQuestions(plan:QuoteComparisonPlan){
  return [
    ...plan.issues.map(r=>({lines:[r],reason:r.issue})),
    ...plan.unresolved,
    ...plan.unmatched.map(r=>({lines:[r],reason:'仅 '+priceVendor(r)+' 有可读单价，核对异名或漏项'})),
    ...plan.comparable.filter(g=>g.gap).map(g=>({lines:g.lines,reason:g.gap})),
  ];
}

export function quoteReadout(plan:QuoteComparisonPlan){
  return quoteConfigs(plan).map(config=>{
    const lines=plan.lines.filter(r=>r.config===config);
    const sheets=plan.sheets.filter(s=>!s.previous && s.choice.config===config && s.choice.kind==='configuration');
    const names=new Set(lines.map(priceVendor));
    const common=plan.comparable.filter(g=>g.config===config && !g.gap && g.amounts.size===names.size);
    const covered=common.reduce((sum,g)=>sum+g.lines.length,0);
    const currencies=new Set(lines.map(l=>l.currency)),tax=new Set(lines.map(l=>l.taxMode));
    const totals=sheets.map(s=>({name:s.supplier || s.file,total:s.quotedTotal ?? s.choice.total}));
    const complete=!plan.partial && covered===lines.length && names.size>1 && currencies.size===1 &&
      tax.size===1 && !!lines[0].taxMode && sheets.length===names.size && sheets.every(s=>s.supplier && !s.issue && !s.totalIssue
        && s.choice.total!=null && s.choice.lineCount===lines.filter(l=>l.sheet===s.name && l.hash===s.hash).length)
      && new Set(totals.map(r=>r.name)).size===names.size;
    const min=complete?Math.min(...totals.map(t=>t.total!)):null;
    const title=min!=null?'同范围最低 '+totals.filter(t=>t.total===min).map(t=>t.name).join('、')+' '+lines[0].currency+' '+min.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:12})
      :plan.partial?'当前筛选 · 不排整机价':names.size<2 && plan.insights?.rounds.some(r=>sheets.some(s=>s.key===r.key))?'本轮明细':names.size<2?'缺少对照供应商':covered<lines.length?'范围未齐 · 暂不排整机价':'仅比同料 · 整机口径待核对';
    return {config,title,covered,total:lines.length};
  });
}

export function negotiationLeads(plan:QuoteComparisonPlan){
  const opportunities=plan.comparable.flatMap(group=>{
    if(!group.lines[0].taxMode || group.high===group.low || group.low===0)return [];
    const offers=[...group.amounts.entries()];
    const first=offers[0]?.[1];
    if(!first || offers.some(([,v])=>v?.qty!==first.qty))return [];
    const low=group.lines.find(l=>l.unitPrice===group.low)!,high=group.lines.find(l=>l.unitPrice===group.high)!;
    const delta=Number((spread(group)*first.qty).toPrecision(14));
    return [{group,low,high,delta,text:group.config+' · '+group.description+' · '+priceVendor(high)+' 比 '+priceVendor(low)+' 高 '+group.currency+' '+delta+' / 台'}];
  });
  // Do not rank absolute amounts across currencies or configurations.
  const best=new Map<string,typeof opportunities[number]>();
  for(const row of opportunities){
    const key=JSON.stringify([row.group.config,row.group.currency]);
    if((best.get(key)?.delta ?? 0)<row.delta)best.set(key,row);
  }
  return [...best.values()];
}
