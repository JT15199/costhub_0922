import { priceDate } from './priceDate';
export interface CompetitorCostEvidence { kind:'quote'|'teardown'|'estimate'|'unknown'; min:number|null; max:number|null; date:string; source:string; assumption:string; }
export const EVIDENCE_KINDS = { quote:'实际报价资料',teardown:'拆机资料 + 成本估算',estimate:'假设估算',unknown:'未知' };
export function costEvidence(value: unknown): CompetitorCostEvidence | null {
  let row: any = value; if (typeof value === 'string') { try { row=JSON.parse(value); } catch { return null; } }
  if (!row?.kind) return null;
  return { kind:row.kind,min:row.min == null ? null : Number(row.min),max:row.max == null ? null : Number(row.max),date:String(row.date || ''),source:String(row.source || '').trim(),assumption:String(row.assumption || '').trim() };
}
export function validateCostEvidence(e: CompetitorCostEvidence) {
  const issue = Object.values(costEvidenceFieldErrors(e))[0];
  if (issue) throw new Error(issue);
}
export function costEvidenceFieldErrors(e: CompetitorCostEvidence) {
  const issues: Partial<Record<keyof CompetitorCostEvidence,string>> = {};
  if (!Object.hasOwn(EVIDENCE_KINDS,e.kind)) { issues.kind='成本资料类型无效'; return issues; }
  if (e.date) try { priceDate(e.date); } catch(error) { issues.date=String((error as Error).message); }
  if (e.kind === 'unknown') return issues;
  if (e.min == null || e.max == null || ![e.min,e.max].every(Number.isFinite) || e.min<0 || e.max<e.min) issues.min=issues.max='成本范围须为有效非负数字，且上界不小于下界';
  if (!e.source) issues.source='请记录来源文件、网址或内部分析依据';
  if (e.kind === 'quote') {
    if (!e.date) issues.date='实际报价须填写报价日期及相同的上下界金额';
    if (e.min !== e.max) { issues.min ||= '实际报价须填写报价日期及相同的上下界金额'; issues.max ||= issues.min; }
  }
  if (['teardown','estimate'].includes(e.kind) && !e.assumption) issues.assumption='估算成本须说明假设与缺口';
  return issues;
}
export function competitorCostRange(rows: any[]) {
  if (!rows.length) return null;
  let min=0,max=0,weak=0;
  for (const row of rows) {
    const qty=Number(row.quantity);
    if (row.quantity == null || !Number.isFinite(qty) || qty<=0 || ['invalid','unknown'].includes(row.quantity_state)) return null;
    const evidence=costEvidence(row.cost_evidence_json);
    if (evidence) {
      try { validateCostEvidence(evidence); } catch { return null; }
      if (evidence.kind === 'unknown') return null;
      min += evidence.min!*qty; max += evidence.max!*qty;
      if (evidence.kind !== 'quote') weak++;
    } else {
      if (row.price_state !== 'confirmed' || row.estimated_cost == null || !Number.isFinite(Number(row.estimated_cost)) || Number(row.estimated_cost)<0) return null;
      min += Number(row.estimated_cost)*qty; max += Number(row.estimated_cost)*qty; weak++;
    }
  }
  return { min,max,weak };
}
