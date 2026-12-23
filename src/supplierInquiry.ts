import { buildWorkbookBase64 } from './aiReport';
import { appendPiEvent } from './aiPanelChat';
import { getDb } from './db/core';
import { saveProjectFile } from './projectFiles';
import { priceSheetKey, type PriceLine } from './priceHistory';
import type { QuoteComparisonPlan } from './quoteFileTask';
import type { QuoteWorkbook } from './quoteImportReview';
import { fee } from './quoteDecision';
import { quoteQuestions } from './quoteView';

const sheetName='询价回复';
const columns=['询价编号','序号','供应商','配置','原行','品名','型号','单位','用量','原单价','币种','请核实','回复单价','供应商说明'];
type Cell=number|string;
type Inquiry={supplier:string;rows:Cell[][];sources:string[]};
const key=(r:PriceLine)=>JSON.stringify([r.hash,r.sheet,r.row]);
export const isInquiry=(book:QuoteWorkbook)=>book.sheets.some(s=>s.name===sheetName && s.rows[0]?.[0]==='询价编号');

// Never copy original sheets, free-form notes, internal targets, comparison text or rival prices.
export function supplierQuestions(plan:QuoteComparisonPlan){
  const groups=new Map<string,Inquiry>();
  const reasons=new Map<string,string>();
  const sheets=new Map(plan.sheets.map(s=>[s.key,s]));
  for(const {lines} of quoteQuestions(plan))for(const line of lines){
    const ask=line.issue==='单价待补'?'请补充单价及币种':line.issue?'请核对单价、计价单位及币种':'请确认型号、规格、单台用量和报价范围';
    reasons.set(key(line),ask);
  }
  for(const g of plan.comparable){
    if(g.high<=g.low || g.gap)continue;
    for(const l of g.lines)if(l.unitPrice===g.high)reasons.set(key(l),'请核实当前单价及可优化空间');
  }
  function append(s:QuoteComparisonPlan['sheets'][number],ask:string,l?:PriceLine){
    if(!s.supplier || s.issue || s.previous || s.choice.kind!=='configuration')return;
    const group=groups.get(s.supplier) || {supplier:s.supplier,rows:[],sources:[]};
    group.rows.push([group.rows.length+1,s.supplier,s.choice.config,l?.row ?? '',l?.name ?? '',l?.model ?? '',l?.unit ?? '',
      l?.quantity ?? '',l?.unitPrice ?? '',l?.currency || s.currency,ask]);
    group.sources.push(s.file+' · '+s.name+(l?' 第 '+l.row+' 行':''));
    groups.set(s.supplier,group);
  }
  for(const l of plan.lines){
    const ask=reasons.get(key(l)),s=sheets.get(priceSheetKey(l.hash,l.sheet));
    const charge=l.name.match(fee)?.[0];
    if(!ask && charge && plan.lines.some(o=>o!==l && o.hash===l.hash && o.sheet===l.sheet && o.name.match(fee)?.[0]===charge))
      reasons.set(key(l),'请说明同类费用的工序、计费范围及是否已含在其他项中');
    if(s && reasons.has(key(l)))append(s,reasons.get(key(l))!,l);
  }
  for(const s of plan.sheets){
    if(!plan.partial && s.totalIssue)append(s,'请核对整机报价和分项合计差额，注明费用范围');
    const previous=plan.insights?.rounds.find(r=>r.key===s.key);
    if(previous?.change?.rows.some(r=>r.status==='移除项'))append(s,'请说明与上次相比本轮取消、合并或另计的项目');
    if(!groups.get(s.supplier)?.rows.some(r=>r[2]===s.choice.config))append(s,'请确认本配置的报价范围、有效期和可优化空间');
  }
  return [...groups.values()];
}

export function inquirySheets(group:Inquiry,id:string){
  return [{name:sheetName,rows:[columns,...group.rows.map(r=>[id,...r,'',''])]},
    {name:'沟通说明',rows:[[group.supplier+'，您好，请按询价回复页逐项核实报价。'],['仅填写最后两列，空白表示待补，零价请明确填写 0。请保留序号及原有内容。'],['如涉及配置、用量或范围变更，请在说明中列明依据和生效时间。']]}];
}

export async function exportInquiry(group:Inquiry,sid:number,projectId?:number){
  const id=crypto.randomUUID();
  await appendPiEvent(sid,id,'quote',0,'supplier-inquiry',{...group,projectId:projectId || 0});
  const label=group.supplier.replace(/[<>:"/\\|?*]/g,'_').replace(/\.\.+/g,'_').slice(0,65);
  return saveProjectFile('询价_'+label+'_'+id.slice(0,8)+'.xlsx',buildWorkbookBase64(inquirySheets(group,id)),projectId);
}

export function matchInquiry(book:QuoteWorkbook,group:Inquiry,id:string){
  const sheet=book.sheets.find(s=>s.name===sheetName);
  if(!sheet || sheet.formulaGaps.length || columns.some((v,i)=>sheet.rows[0]?.[i]!==v))throw new Error('请保留原询价表头，回复请粘贴为值');
  const answers=new Map<number,string>();
  const seen=new Set<number>();
  for(const [i,row] of sheet.rows.slice(1).entries()){
    if(row.every(v=>v==='' || v==null))continue;
    const index=Number(row[1])-1,original=group.rows[index];
    if(row[0]!==id || !original || seen.has(index) || original.some((v,j)=>String(v)!==String(row[j+1]??'')))
      throw new Error('询价回复第 '+(i+2)+' 行与原清单不符，请保留原列和唯一序号，只填最后两列');
    seen.add(index);
    const raw=String(row[12]??'').trim(),note=String(row[13]??'').trim();
    if(raw && (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || !Number.isFinite(Number(raw))))throw new Error('询价回复第 '+(i+2)+' 行请填非负单价，未回复请留空');
    const delta=raw && typeof original[8]==='number' && typeof original[7]==='number' && original[7]>0 && original[6] && original[9] && original[9]!=='unknown' ?
      '按原用量试算变化 '+Number(((Number(raw)-original[8])*original[7]).toPrecision(12))+' '+original[9]:'';
    if(raw || note)answers.set(index,['第 '+(index+1)+' 项',group.sources[index],original[2],original[4],original[5],original[10],delta,
      raw && '回复 '+raw+' '+(original[9] || '币种待核'),note].filter(Boolean).join(' · '));
  }
  const pending=group.rows.flatMap((row,i)=>answers.has(i)?[]:[['第 '+(i+1)+' 项',group.sources[i],row[2],row[4],row[10]].filter(Boolean).join(' · ')]);
  return {id,supplier:group.supplier,answers:[...answers.values()],missing:pending.length,pending};
}
export type InquiryReply=ReturnType<typeof matchInquiry>;

export async function readInquiry(book:QuoteWorkbook,projectId?:number){
  const sheet=book.sheets.find(s=>s.name===sheetName);
  const id=String(sheet?.rows.slice(1).find(r=>r[0])?.[0] || '');
  const [row]=await (await getDb()).select<{payload_json:string}[]>("SELECT payload_json FROM local_ai_session_events WHERE event_type='supplier-inquiry' AND event_id=?",[id]);
  if(!row)throw new Error('未找到这份询价单，请在生成清单的本地库中核对原件');
  const group=JSON.parse(row.payload_json);
  if(group.projectId!==(projectId || 0))throw new Error('回复与当前项目不一致，请回到原询价项目或原对话');
  return matchInquiry(book,group,id);
}

export async function inquiryLog(reply:InquiryReply,projectId?:number){
  const title=reply.supplier+' · 询价反馈 '+reply.id.slice(0,8);
  const rows=await (await getDb()).select<{id:number;content:string;next_action:string}[]>('SELECT id,content,next_action FROM work_logs WHERE COALESCE(project_id,0)=? AND tags=?',[projectId || 0,'询价-'+reply.id]);
  if(rows.length>1)throw new Error('同一询价有多条记录，请先核对手账');
  const content=[...new Set([...(rows[0]?.content || '').split('\n').filter(Boolean),...reply.answers])].join('\n');
  if(!reply.answers.length || content===rows[0]?.content)throw new Error('没有新增回复，原记录已保留');
  const answered=new Set(content.split('\n').map(line=>line.split(' · ')[0]));
  const pending=reply.pending.filter(line=>!answered.has(line.split(' · ')[0]));
  const next_action=[...(rows[0]?.next_action || '').split('\n').filter(line=>line && !line.startsWith('询价待补 · 第 ')),...pending.map(line=>'询价待补 · '+line)].join('\n');
  return {operations:[{entity:'worklog',...(rows[0]?{action:'update',id:rows[0].id,values:{content,next_action}}:
    {action:'create',values:{...(projectId?{project_id:projectId}:{}),title,content,next_action,category:'供应商沟通',log_date:new Date().toLocaleDateString('sv-SE'),tags:'询价-'+reply.id}})}]};
}
