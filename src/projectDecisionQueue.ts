export function projectDecisionQueue(project: any, boms: any[], missing: any[], batches: any[], measures: any[], today = new Date().toLocaleDateString('sv-SE')) {
  const tasks: { key:string; title:string; detail:string; tab:string }[]=[];
  if (!boms.length) tasks.push({ key:'import',title:'导入第一份报价',detail:'上传供应商原 Excel，核对数量和总价后保存。',tab:'analysis' });
  if (missing.length) tasks.push({ key:'missing',title:`补 ${missing.length} 行价格或数量`,detail:'当前成本不能完整核算；缺价保留为空。',tab:'bom' });
  const pending=batches.filter(b => b.priceComplete === false || (b.reviewSummary?.quoteKind ? b.currency!=='CNY' || b.tax_mode!=='exclusive' : !b.terms_confirmed));
  if (pending.length) tasks.push({ key:'terms',title:`核对 ${pending.length} 批报价条件/缺价`,detail:'处理币种、税运、批量、交期和价格依据后再比价。',tab:'tender' });
  if (boms.length && !project.quote_date) tasks.push({ key:'date',title:'补整机报价日期',detail:'只填原报价或生效日期；未知可以留空。',tab:'analysis' });
  const open=measures.filter(m => !['已完成','已实现','已取消','未实现','放弃','closed'].includes(m.status));
  const overdue=open.filter(m => m.due_date && m.due_date<=today);
  if (open.length) tasks.push({ key:'follow',title:overdue.length ? `${overdue.length} 条跟进已到期` : `继续 ${open.length} 条谈价跟进`,detail:'记录供应商反馈、价格生效和实际采购依据。',tab:'measures' });
  return tasks;
}
