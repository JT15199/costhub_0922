import { quoteTermsKey, quoteTermsIssues, resolveQuotePrice, type QuoteTerms } from './tenderQuote';
import type { ReviewLine } from './quoteImportReview';
type QuoteLine = Record<string, any>;

export type QuoteComparisonSource = QuoteTerms & { id:number; supplierName:string; sourceFileHash:string; sourceFileName:string; quotedDate:string; configs:string[] };
export function quoteReviewReference(history:QuoteComparisonSource[], current:{hash:string;batchId:number;supplier:string;config:string;terms:QuoteTerms;quoteDate:string}) {
  const eligible=history.filter(q=>!!current.supplier.trim() && q.sourceFileHash!==current.hash && (!current.batchId || q.id<current.batchId) && q.supplierName.trim()===current.supplier.trim() && q.configs.some(c=>c.trim().toLowerCase()===current.config.trim().toLowerCase()) && (!current.quoteDate || !q.quotedDate || q.quotedDate<=current.quoteDate)).sort((a,b)=>b.id-a.id);
  const latest=eligible[0],reference=eligible.find(q=>q.terms_confirmed && quoteTermsKey(q)===quoteTermsKey(current.terms));
  const labels:Partial<Record<keyof QuoteTerms,string>>={currency:'币种',tax_mode:'税费',tax_rate:'税率',pricing_mode:'报价方式',freight_mode:'运费口径',freight_amount:'运费金额',order_quantity:'批量',lead_time:'交期',valid_until:'有效期'};
  const names:Record<string,string>={inclusive:'含税',exclusive:'未税',unknown:'待确认',one_time:'单次',volume:'阶梯',included:'含运费',excluded:'另计运费'};
  const display=(value:unknown)=>value==null || value===''?'未约定':names[String(value)] || String(value);
  const conditionChanges=latest ? (Object.keys(labels) as (keyof QuoteTerms)[]).filter(k=>(latest[k]??'')!==(current.terms[k]??'')).map(k=>`${labels[k]}：${display(latest[k])} → ${display(current.terms[k])}`) : [];
  return {reference,latest,conditionChanges};
}
export function compareReviewedQuotes(current:ReviewLine[], reference:ReviewLine[]|null, config:string, currentTerms:QuoteTerms, referenceTerms?:QuoteTerms, quantityConfirmed=false) {
  const rows=(lines:ReviewLine[])=>lines.filter(l=>l.included!==false && (l.config||'').trim().toLowerCase()===config.trim().toLowerCase()).map(l=>{const p=resolveQuotePrice(l);return {part_name:l.raw_name,part_model:l.raw_model,part_specs:l.raw_specs,quantity:p.quantity,unit_cost:p.unitPrice,price_state:p.priceState,module_name:''};});
  // Without board identity, duplicate name/model rows remain ambiguous rather than being paired by order.
  const basisIssues=[...quoteTermsIssues(currentTerms).filter(s=>!s.includes('报价已过期')), ...(!quantityConfirmed?['本轮单台用量待确认']:[])];
  const comparable=reference!==null && !!referenceTerms?.terms_confirmed && quoteTermsKey(currentTerms)===quoteTermsKey(referenceTerms) && basisIssues.every(s=>s==='报价条件待确认' || s==='本轮单台用量待确认');
  return {...explainQuoteChange(rows(current),comparable?rows(reference!):null),basisIssues,comparable,confirmed:comparable && basisIssues.length===0};
}

export function previousComparableQuoteVersion(versions:any[],batches:any[],current:QuoteLine[],versionLines:Map<number,QuoteLine[]>) {
  const facts=(rows:QuoteLine[])=>JSON.stringify(rows.map(r=>JSON.stringify([r.part_name,r.part_model || '',r.part_specs ?? r.specs ?? '',r.module_name || '',r.quantity,r.unit_cost ?? r.part_cost,r.price_state || 'unknown'])).sort());
  const ordered=[...versions].sort((a,b)=>b.version_no-a.version_no);
  const currentVersion=ordered.find(v=>v.source_type==='supplier_quote' && versionLines.has(v.id) && facts(versionLines.get(v.id)!)===facts(current));
  const quote=batches.find(b=>b.id===Number(currentVersion?.source_ref_id));
  if(!quote?.terms_confirmed || !quote.reviewSummary)return undefined;
  return ordered.find(v=>{
    const old=batches.find(b=>b.id===Number(v.source_ref_id));
    if(!old?.reviewSummary || !old.terms_confirmed || v.version_no>=currentVersion.version_no || v.source_type!=='supplier_quote')return false;
    const spec=(value:string)=>{try{const p=JSON.parse(value || '{}');return JSON.stringify([p.category,p.category_specs,p.specs,...(p.category==='显示器'?[p.screen_size,p.resolution,p.refresh_rate,p.panel_type]:[])]);}catch{return null;}};
    const currentSpec=spec(currentVersion.project_snapshot_json);
    return old.supplierName===quote.supplierName && (old.reviewSummary.baseConfig || '')===(quote.reviewSummary.baseConfig || '') && quoteTermsKey(old)===quoteTermsKey(quote) && currentSpec!==null && spec(v.project_snapshot_json)===currentSpec;
  })?.id;
}
/** Only the newest supplier-backed version can be the current quote; older lines are loaded on selection. */
export async function loadPreviousComparableQuoteVersion(versions:any[],batches:any[],current:QuoteLine[],readLines:(id:number)=>Promise<QuoteLine[]>) {
  if (!current.length) return undefined;
  const latest = [...versions].filter(v => ['frozen','superseded'].includes(v.status) && v.source_type === 'supplier_quote' && batches.some(b => b.id === Number(v.source_ref_id))).sort((a,b) => b.version_no-a.version_no)[0];
  if (!latest) return undefined;
  const quote = batches.find(b => b.id === Number(latest.source_ref_id));
  if (!quote?.terms_confirmed || !quote.reviewSummary) return undefined;
  const rows = await readLines(latest.id);
  return previousComparableQuoteVersion(versions,batches,current,new Map([[latest.id,rows]]));
}
export function buildQuoteReviewRows(current: QuoteLine[], reference: QuoteLine[] | null) {
  const group = (lines: QuoteLine[]) => {
    const groups = new Map<string, { total: number; complete: boolean }>();
    for (const line of lines) {
      const name = String(line.module_name || line.main_category || '未分类');
      const row = groups.get(name) || { total: 0, complete: true };
      const known = line.line_total != null && Number.isFinite(Number(line.line_total)) && Number.isFinite(Number(line.quantity)) && Number(line.quantity) >= 0
        && (!line.quantity_state || line.quantity_state === 'confirmed')
        && (line.price_state ? line.price_state === 'confirmed' : Number(line.unit_cost) > 0);
      row.complete &&= known;
      if (known) row.total += Number(line.line_total);
      groups.set(name, row);
    }
    return groups;
  };
  const now = group(current), before = group(reference || []);
  return [...new Set([...now.keys(), ...before.keys()])].map(module => {
    const a = now.get(module), b = before.get(module);
    const currentCost = a?.complete ? a.total : null;
    const referenceCost = b?.complete ? b.total : null;
    const difference = currentCost !== null && referenceCost !== null ? Math.round((currentCost - referenceCost) * 100) / 100 : null;
    const status = !a ? '本轮无此模块' : !a.complete ? '本轮待补价格/数量' : reference === null ? '待询价' : !b ? '参考无此模块' : !b.complete ? '参考信息不完整' : difference! > 0 ? '高于参考' : difference! < 0 ? '低于参考' : '与参考一致';
    return { module, current: currentCost, reference: referenceCost, difference, status };
  });
}

// Fixed arithmetic decomposes price and quantity effects; spec changes remain a
// separate observation until a supplier or engineering explanation is recorded.
export function explainQuoteChange(current: QuoteLine[], reference: QuoteLine[] | null, currentRate = 0, referenceRate = 0) {
  const unit = (r: QuoteLine) => Number(r.unit_cost ?? r.part_cost);
  const known = (r: QuoteLine) => r.price_state === 'confirmed' && (!r.quantity_state || r.quantity_state === 'confirmed') &&
    r.quantity != null && Number.isFinite(Number(r.quantity)) && Number(r.quantity) >= 0 &&
    (r.unit_cost != null || r.part_cost != null) && Number.isFinite(unit(r)) && unit(r) >= 0;
  const total = (rows: QuoteLine[]) => rows.length && rows.every(known) ? rows.reduce((s,r) => s + unit(r)*Number(r.quantity),0) : null;
  const identity = (r: QuoteLine) => {
    const id = Number(r.canonical_part_id || r.part_id);
    return id > 0 ? `id:${id}` : `name:${String(r.part_name || '').trim().toLowerCase()}|${String(r.part_model || '').trim().toLowerCase()}|${r.module_name || ''}`;
  };
  const spec = (r: QuoteLine) => `${r.part_model || ''}|${r.part_specs ?? r.specs ?? ''}`.trim();
  const groups = (rows: QuoteLine[]) => {
    const result = new Map<string,QuoteLine[]>();
    for (const row of rows) result.set(identity(row),[...(result.get(identity(row)) || []),row]);
    return result;
  };
  const now = groups(current), before = groups(reference || []);
  const rows = [...new Set([...now.keys(),...before.keys()])].map(key => {
    const ns = now.get(key) || [], bs = before.get(key) || [];
    const n = ns[0], b = bs[0];
    const row = { key, name:n?.part_name || b?.part_name || '未命名', module:n?.module_name || b?.module_name || '未分类',
      current:n ? (known(n) ? unit(n)*Number(n.quantity) : null) : 0,
      reference:b ? (known(b) ? unit(b)*Number(b.quantity) : null) : 0,
      priceEffect:0, quantityEffect:0, observedSpecEffect:0, scopeEffect:0, unexplained:0, status:'', note:'' };
    if (reference === null) { row.reference=null;row.status='待选择参考报价'; }
    else if (ns.length > 1 || bs.length > 1) {
      const sum = (rs: QuoteLine[]) => rs.every(known) ? rs.reduce((s,r) => s+unit(r)*Number(r.quantity),0) : null;
      row.current = sum(ns); row.reference = sum(bs);
      row.status = '多行匹配待确认'; row.unexplained = row.current != null && row.reference != null ? row.current-row.reference : 0;
    } else if (row.current == null || row.reference == null) row.status = '价格/数量待补';
    else if (!n || !b) { row.scopeEffect = row.current-row.reference; row.status = n ? '新增项' : '移除项'; }
    else if (spec(n) !== spec(b)) { row.observedSpecEffect = row.current-row.reference; row.status = '规格变化伴随价差'; row.note = `${spec(b)} → ${spec(n)}；需核实规格增减成本`; }
    else {
      row.priceEffect = (unit(n)-unit(b))*Number(b.quantity);
      row.quantityEffect = (Number(n.quantity)-Number(b.quantity))*unit(n);
      row.status = row.priceEffect || row.quantityEffect ? '单价/用量变化' : '无金额变化';
      if (n.module_name !== b.module_name) row.note = `${b.module_name} → ${n.module_name}（模块调整）`;
    }
    return row;
  });
  const currentTotal = total(current), referenceTotal = reference === null ? null : total(reference);
  const difference = currentTotal != null && referenceTotal != null ? currentTotal-referenceTotal : null;
  const sum = (key: 'priceEffect'|'quantityEffect'|'observedSpecEffect'|'scopeEffect'|'unexplained') => rows.reduce((s,r) => s+r[key],0);
  const platformEffect = currentTotal != null && referenceTotal != null && [currentRate,referenceRate].every(Number.isFinite)
    ? currentTotal*currentRate/100-referenceTotal*referenceRate/100 : null;
  return { rows, currentTotal, referenceTotal, difference, priceEffect:sum('priceEffect'), quantityEffect:sum('quantityEffect'),
    observedSpecEffect:sum('observedSpecEffect'), scopeEffect:sum('scopeEffect'), unexplained:sum('unexplained'), platformEffect,
    standardDifference:difference != null && platformEffect != null ? difference+platformEffect : null };
}
