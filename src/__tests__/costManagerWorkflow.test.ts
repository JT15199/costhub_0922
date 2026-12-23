import { expect,it } from 'vitest';
import { readQuoteWorkbook,reviewSheet,importReviewIssues,reviewIssueRows,reviewTotals,reviewReconciliation,reviewedLines,analyzeQuoteSheets,validateQuoteSheetChoices } from '../quoteImportReview';
import { buildSkuBom,calcSkuCost } from '../skuCalc';
import * as XLSX from 'xlsx';
import { explainQuoteChange, quoteReviewReference, compareReviewedQuotes, type QuoteComparisonSource } from '../quoteComparison';
import { savingDetail,savingAmounts,validateSaving } from '../savingConfirmation';
import { competitorCostRange,validateCostEvidence } from '../competitorEvidence';
import { projectDecisionQueue } from '../projectDecisionQueue';
import { PENDING_MODULE,supplementModules,referenceModuleSuggestions,moduleAssignmentSheet,readModuleAssignments,planQuoteSkus,quoteReviewWorkbookSheets } from '../quoteImportReview';
import { buildWorkbookBase64 } from '../aiReport';
import { type QuoteTerms } from '../tenderQuote';

it('历史非电子整件只给唯一事实匹配建议，复核 Excel 分配置并保留重复行、原始金额与未知值',async()=>{
  const sheet={name:'标准',rows:[['名称','型号','规格','数量','单价'],['绒布片','F1','软布',.5,1.235],['绒布片','F1','软布',.5,1.235],['未知电子料','IC1','',1,null],['免费件','Z1','',1,0]],formulaGaps:[],mapping:{row:0,map:{name:0,model:1,specs:2,quantity:3,unitPrice:4}}};
  const original=reviewSheet(sheet).map(l=>({...l,config:'基础'})),reference=[{part_name:'绒布片',part_model:'F1',part_specs:'软布',module_name:'外壳',main_category:'结构类'}, {part_name:'未知电子料',part_model:'IC1',module_name:'主板',main_category:'硬件类'}];
  const suggestions=referenceModuleSuggestions(original,reference,'OLD');expect(suggestions).toHaveLength(2);
  expect(referenceModuleSuggestions(original,[...reference,{...reference[0],module_name:'底座'}],'OLD')).toHaveLength(0);
  const lines=supplementModules(original,suggestions,'已有项目参考').lines;expect(lines[2].module_name).toBe('');expect(lines[0]).toMatchObject({module_name:'外壳',main_category:'结构类',suggested:true,acknowledged:false});
  const book={name:'原报价.xlsx',hash:'a'.repeat(64),base64:'original',sheets:[sheet]},sheets=quoteReviewWorkbookSheets(book,[...lines,{...lines[0],config:'配置/二'}],'revision');
  const workbook=XLSX.read(buildWorkbookBase64(sheets),{type:'base64'}),rows=XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]],{header:1,defval:''}) as unknown[][];
  expect(workbook.SheetNames).toEqual(['基础','配置_二']);expect(rows).toHaveLength(5);expect(rows[1].slice(4,8)).toEqual([.5,'',1.235,.6175]);expect(rows[2].slice(0,9)).toEqual(rows[1].slice(0,9));expect(rows[3][6]).toBe('');expect(rows[4][6]).toBe(0);
  expect(rows[1].slice(rows[0].indexOf('原文件SHA256'))).toEqual([book.hash,'标准',2,book.name,'revision']);expect(rows[1][rows[0].indexOf('备注')]).toContain('待复核建议');
  const bytes=XLSX.write(workbook,{type:'array',bookType:'xlsx'}),parsed=await readQuoteWorkbook(new File([bytes],'复核模板.xlsx')),roundtrip=reviewSheet(parsed.sheets[0]);
  expect(roundtrip).toHaveLength(4);expect(roundtrip[0]).toMatchObject({raw_name:'绒布片',module_name:'外壳',quantity:.5,unit_price:1.235,line_total:.6175});expect(roundtrip[2].unit_price).toBeNull();expect(roundtrip[3].unit_price).toBe(0);
});

it('新报价只参照之前同供应商、配置和口径的已审报价，排除本轮和日期更晚的原稿',()=>{
  const terms:QuoteTerms={currency:'CNY',tax_mode:'exclusive',pricing_mode:'one_time',freight_mode:'included',terms_confirmed:true};
  const source=(id:number,extra:Partial<QuoteComparisonSource>={}):QuoteComparisonSource=>({...terms,id,supplierName:'A厂',sourceFileHash:`h${id}`,sourceFileName:`A${id}.xlsx`,quotedDate:'2026-09-01',configs:['标准'],...extra});
  const history=[source(1),source(2,{supplierName:'B厂'}),source(3,{configs:['高配']}),source(4,{currency:'USD'}),source(5,{quotedDate:'2026-11-01'}),source(6,{sourceFileHash:'current'}),source(7),source(8,{terms_confirmed:false})];
  const current={hash:'current',batchId:7,supplier:'A厂',config:'标准',terms,quoteDate:'2026-10-01'};
  const chosen=quoteReviewReference(history,current);expect(chosen.reference?.id).toBe(1);expect(chosen.latest?.id).toBe(4);expect(chosen.conditionChanges).toContain('币种：USD → CNY');
  expect(quoteReviewReference(history,{...current,batchId:0}).reference?.id).toBe(7);
  expect(quoteReviewReference(history,{...current,supplier:''}).reference).toBeUndefined();
  expect(quoteReviewReference(history,{...current,config:'高配'}).reference?.id).toBe(3);
});

it('报价审核按配置算金额，待研发不阻止预览；未审依据和重复硬件不伪装成确认价差',()=>{
  const terms:QuoteTerms={currency:'CNY',tax_mode:'exclusive',pricing_mode:'one_time',freight_mode:'included',terms_confirmed:true};
  const sheet=(price:number)=>({name:'标准',rows:[['名称','型号','模块','数量','单价'],['面板','P1','显示',1,price],['电阻','R1','',2,.01]],formulaGaps:[],mapping:{row:0,map:{name:0,model:1,module:2,quantity:3,unitPrice:4}}});
  const before=reviewSheet(sheet(100)).map(l=>({...l,config:'标准'})),now=reviewSheet(sheet(90)).map(l=>({...l,config:'标准',module_name:PENDING_MODULE}));
  const result=compareReviewedQuotes([...now,...now.map(l=>({...l,config:'高配',unit_price:200,line_total:200*l.quantity!}))],before,'标准',terms,terms,true);
  expect(result.currentTotal).toBeCloseTo(90.02);expect(result.difference).toBeCloseTo(-10);expect(result.priceEffect).toBeCloseTo(-10);expect(result.confirmed).toBe(true);
  expect(compareReviewedQuotes(now,before,'标准',{...terms,terms_confirmed:false},terms,false)).toMatchObject({comparable:true,confirmed:false,difference:-10});
  expect(compareReviewedQuotes(now,before,'标准',{...terms,tax_mode:'unknown'},terms,true).difference).toBeNull();
  const ambiguous=compareReviewedQuotes([...now,now[1]],[...before,before[1]],'标准',terms,terms,true);expect(ambiguous.rows.find(r=>r.name==='电阻')?.status).toBe('多行匹配待确认');
  expect(compareReviewedQuotes(now.map(l=>({...l,unit_price:null,line_total:null,price_state:'unknown'})),before,'标准',terms,terms,true).currentTotal).toBeNull();
  expect(compareReviewedQuotes(now.map(l=>({...l,unit_price:0,line_total:0,price_state:'confirmed'})),before,'标准',terms,terms,true).currentTotal).toBe(0);
});

it('通用硬件不猜板卡，研发可分批补唯一原行，已有归属和原价格保留', () => {
  const sheet={name:'报价',rows:[['名称','型号','规格','数量','单价'],['电阻','R0402','10k',1,.01],['电阻','R0402','10k',2,.01],['驱动板','M1','整板',1,10]],formulaGaps:[],mapping:{row:0,map:{name:0,model:1,specs:2,quantity:3,unitPrice:4}}};
  const lines=reviewSheet(sheet);expect(lines[0].module_name).toBe('');expect(lines[1].module_name).toBe('');
  const refs=[{part_name:'电阻',part_model:'R0402',part_specs:'10k',module_name:'电源'}, {part_name:'驱动板',part_model:'M1',part_specs:'整板',module_name:'驱动'}];
  expect(referenceModuleSuggestions(lines,refs,'OLD')).toEqual([{sheet:'报价',row:4,module:'驱动',note:'参考项目 OLD 同名称/型号/规格；仍需核对板卡归属'}]);
  lines[2].module_name='研发已确认驱动';lines[0].module_name=PENDING_MODULE;
  const rows=moduleAssignmentSheet(lines,'hash');rows[1][6]='驱动';
  const assignments=readModuleAssignments(rows,lines,'hash');expect(assignments).toHaveLength(1);
  const updated=supplementModules(lines,assignments,'研发清单');expect(updated.changed).toBe(1);
  expect(updated.lines[0].module_name).toBe('驱动');expect(updated.lines[1].module_name).toBe('');expect(updated.lines[0].unit_price).toBe(.01);
  expect(supplementModules(updated.lines,[{sheet:'报价',row:2,module:'电源'}]).changed).toBe(0);
  expect(()=>readModuleAssignments(rows,lines,'another-file')).toThrow('原稿');
  expect(()=>supplementModules(lines,[{sheet:'报价',row:2,module:'驱动'},{sheet:'报价',row:2,module:'电源'}])).toThrow('唯一');
});

it('晶振/IC/未知硬件保持待分，类别与模块分开；原报价和研发清单可提供真实归属',()=>{
  const sheet={name:'硬件',rows:[['模块','名称','型号','数量','单价'],['','晶振','X24',1,1],['','电源管理IC','IC1',1,2],['','未识别电子料','XYZ',1,3],['研发驱动','晶振','X24',1,1]],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,quantity:3,unitPrice:4}}};
  const lines=reviewSheet(sheet);
  expect(lines[0].main_category).toBe('硬件类');expect(lines[0].module_name).toBe('');expect(lines[1].module_name).toBe('');expect(lines[3].module_name).toBe('研发驱动');
  const boms=lines.map(l=>({part_name:l.raw_name,part_model:l.raw_model,part_specs:'',module_name:'其他项目电源'}));
  expect(referenceModuleSuggestions(lines,boms,'OTHER')).toHaveLength(0);
  const assignments=[{sheet:'硬件',row:2,module:'驱动板'},{sheet:'硬件',row:3,module:'电源板'},{sheet:'硬件',row:4,module:'驱动板'}];
  expect(supplementModules(lines,assignments).changed).toBe(0);
  const researched=supplementModules(lines,assignments,'研发清单');expect(researched.changed).toBe(3);expect(researched.lines[0].unit_price).toBe(1);
  researched.lines[0].acknowledged=true;expect(supplementModules(researched.lines,[{sheet:'硬件',row:2,module:'另一个模块'}],'研发清单').changed).toBe(0);
});

it('完整配置生成替换/新增/移除，待研发模块可保留但同一原行重复纳入拒绝', () => {
  const sheet=(name:string,rows:any[][])=>({name,rows:[['模块','名称','型号','数量','单价'],...rows],formulaGaps:[],mapping:{row:0,map:{module:0,name:1,model:2,quantity:3,unitPrice:4}}});
  const base=reviewSheet(sheet('标准',[['显示','面板','P1',1,100],['结构','支架','S1',1,20],['包装','外箱','BOX',1,5]])).map(l=>({...l,config:'标准'}));
  const alt=reviewSheet(sheet('升降',[['显示','面板','P1',1,100],['结构','支架','S2',1,30],['声学','喇叭','SP1',2,3]])).map(l=>({...l,config:'升降'}));
  const plans=planQuoteSkus([...base,...alt],'标准',true);
  expect(plans[0].total).toBe(136);expect(plans[0].diffs.map(d=>d.diff_type)).toEqual(['replace','remove','add']);
  expect(()=>planQuoteSkus([...base,...alt],'标准',false)).toThrow('完整');
  expect(planQuoteSkus([...base,...alt.map(l=>({...l,module_name:PENDING_MODULE}))],'标准',true)[0].total).toBe(136);
  expect(()=>planQuoteSkus([...base,...alt.map(l=>({...l,module_name:'',quantity:0}))],'标准',true)).toThrow('数量');
  const pending=base.map(l=>({...l,module_name:PENDING_MODULE}));expect(()=>planQuoteSkus([...pending,pending[0],...alt],'标准',true)).toThrow('重复');
  expect(()=>planQuoteSkus([...base,...alt,alt[0]],'标准',true)).toThrow('重复');
});

it('真实多 sheet 报价区分迭代版本和配置，候选基准可审，SKU 规格与成本一致', async()=>{
  const wb=XLSX.utils.book_new(),header=['模块','名称','型号','规格','数量','单价'];
  for(const [name,model,spec,price] of [['标准V1','S1','固定',25],['标准V2','S1','固定',20],['升降_V2','S2','升降旋转',30]] as const)XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([header,['显示','面板','P1','27寸',1,100],['结构','支架',model,spec,1,price]]),name);
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([header,['声学','喇叭','SP1','双声道',2,3]]),'新增差异表');
  const book=await readQuoteWorkbook(new File([XLSX.write(wb,{type:'array',bookType:'xlsx'})],'供应商多配置.xlsx'));
  const analysis=analyzeQuoteSheets(book.sheets);expect(analysis.baseConfig).toBe('标准');expect(analysis.choices.map(c=>c.kind)).toEqual(['history','configuration','configuration','pending']);
  const rows=book.sheets.filter(s=>analysis.choices.find(c=>c.name===s.name)?.kind==='configuration').flatMap(s=>reviewSheet(s).map(l=>({...l,config:analysis.choices.find(c=>c.name===s.name)!.config})));
  expect(()=>validateQuoteSheetChoices(analysis.choices,rows,true)).toThrow('待判定');
  const choices=analysis.choices.map(c=>c.kind==='pending'?{...c,kind:'reference' as const}:c);
  expect(()=>validateQuoteSheetChoices(choices,rows,false)).toThrow('核对');expect(()=>validateQuoteSheetChoices(choices,rows,true)).not.toThrow();
  const [plan]=planQuoteSkus(rows,'标准',true),diffs=plan.diffs.map((d,id)=>({...d,id}));
  const base=rows.filter(l=>l.config==='标准').map(l=>({part_name:l.raw_name,part_model:l.raw_model,part_specs:l.raw_specs,module_name:l.module_name,quantity:l.quantity!,part_cost:l.unit_price!}));
  expect(plan.total).toBe(130);expect(calcSkuCost(base,diffs,120).cost).toBe(plan.total);expect(buildSkuBom(base,diffs).rows.find(l=>l.part_name==='支架').part_specs).toBe('升降旋转');
  const ambiguous=book.sheets.slice(0,2).map((s,i)=>({...s,name:`Sheet${i+1}`}));expect(analyzeQuoteSheets(ambiguous).choices.every(c=>c.kind==='pending')).toBe(true);
  const split=[{...book.sheets[1],name:'报价明细'},{...book.sheets[1],name:'包材',rows:[header,['包材','外箱','BOX','纸箱',1,5]]}];
  const splitPlan=analyzeQuoteSheets(split);expect(splitPlan.choices.map(c=>c.kind)).toEqual(['configuration','configuration']);expect(new Set(splitPlan.choices.map(c=>c.config)).size).toBe(1);
});

it('实际 Excel 从 A1 留存原始坐标，稀疏超大区域在展开之前拒绝', async () => {
  const workbook=XLSX.utils.book_new();
  const sheet=XLSX.utils.aoa_to_sheet([]);XLSX.utils.sheet_add_aoa(sheet,[['名称','模块','数量','单价'],['面板','显示',1,100]],{origin:'C6'});
  sheet['!ref']='C6:F7';XLSX.utils.book_append_sheet(workbook,sheet,'报价');
  const file=()=>new File([XLSX.write(workbook,{type:'array',bookType:'xlsx'})],'报价.xlsx');
  const parsed=await readQuoteWorkbook(file());
  const line=reviewSheet(parsed.sheets[0])[0];expect(line.source_row).toBe(7);
  expect(JSON.parse(line.raw_json!).addresses.unitPrice).toBe('F7');
  sheet['!ref']='A1:Z10001';await expect(readQuoteWorkbook(file())).rejects.toThrow('10000');
});

it('审核保留原单元格、排除汇总/重复表头并保留无名称说明，公式和重复疑点可见', () => {
  const sheet={ name:'BOM',rows:[['名称','型号','模块','数量','单价','小计'],['面板','M1','显示',1,100,100],['面板','M1','显示',1,100,100],['合计','','',null,null,200],['名称','型号','模块','数量','单价','小计'],['备注：试产','',''],['','','',1,40,40]],formulaGaps:['E2'],mapping:{ row:0,map:{ name:0,model:1,module:2,quantity:3,unitPrice:4,lineTotal:5 } } };
  const lines=reviewSheet(sheet);
  expect(lines).toHaveLength(6);
  expect(lines.filter(l => l.included)).toHaveLength(3); // two items + named note, explicitly reviewed before exclusion
  expect(lines[2].included).toBe(false);
  expect(lines.at(-1)?.included).toBe(false);
  const original=JSON.parse(lines[0].raw_json!);
  expect(original).toMatchObject({ sheet:'BOM',row:2,addresses:{ unitPrice:'E2' } });
  lines[0].unit_price=90;expect(JSON.parse(lines[0].raw_json!).cells[4]).toBe(100);
  const issues=importReviewIssues(lines,[sheet]);
  expect(issues.get(lines[0].review_id)?.join()).toContain('公式');
  expect(issues.get(lines[0].review_id)?.join()).toContain('全部计入用量和成本');
  expect(reviewTotals(lines,200).complete).toBe(false);
});

it('一次总数确认保留同料分行与待研发，真实数量和价格错误仍阻断', () => {
  const sheet={name:'完整报价',rows:[['名称','型号','模块','数量','单价','小计'],['电阻','R1','主板',1,.25,.25],['电阻','R1','主板',1,.25,.25],['待研发硬件','H1',PENDING_MODULE,1,2,2],['缺模块','H2','',1,2,2],['坏用量','H3','主板',0,2,0],['冲突价格','H4','主板',1,2,3],['未定价','H5','主板',1,null,null]],formulaGaps:[],mapping:{row:0,map:{name:0,model:1,module:2,quantity:3,unitPrice:4,lineTotal:5}}};
  const lines=reviewSheet(sheet).map(line=>({...line,config:'本次'})),issues=importReviewIssues(lines,[sheet]);
  const before=reviewTotals(lines,null);
  const {confirmable,pending}=reviewIssueRows(lines,issues);
  expect(confirmable).toEqual([]);
  expect(pending.map(line=>line.raw_name)).toEqual(['坏用量','冲突价格','未定价']);
  expect(reviewedLines(lines).find(line=>line.raw_name==='缺模块')?.module_name).toBe(PENDING_MODULE);
  const confirmed=lines.map(line=>({...line,acknowledged:true}));
  expect(reviewIssueRows(confirmed,issues).blocking.map(line=>line.raw_name)).toEqual(['坏用量','冲突价格']);
  expect(reviewIssueRows(confirmed,issues).pending.map(line=>line.raw_name)).toEqual(['坏用量','冲突价格']);
  expect(reviewIssueRows(confirmed,issues).confirmable).toHaveLength(0);
  expect(reviewIssueRows(lines,issues,true).confirmable.map(line=>line.raw_name)).not.toContain('未定价');
  expect(reviewIssueRows(confirmed,issues,true).blocking.map(line=>line.raw_name)).toContain('未定价');
  expect(reviewTotals(confirmed,null)).toEqual(before);
  expect(confirmed.filter(line=>line.raw_name==='电阻')).toHaveLength(2);
  expect(lines.every(line=>!line.acknowledged)).toBe(true);
  const correct=lines.filter(line=>['电阻','待研发硬件','缺模块'].includes(line.raw_name));
  const reconciled=reviewReconciliation(correct,[sheet]);expect(reconciled).toHaveLength(1);expect(reconciled[0]).toMatchObject({matches:true,original:{rows:4,quantity:4,amount:4.5},reviewed:{rows:4,quantity:4,amount:4.5}});
  expect(reviewReconciliation(correct.map((line,i)=>i?line:{...line,included:false}),[sheet])[0].matches).toBe(false);
  expect(reviewReconciliation(lines,[sheet])[0].reviewed.amount).toBeNull();
  expect(reviewIssueRows(lines.map(line=>({...line,included:false})),issues).blocking).toHaveLength(0);
});

it('单价和用量同时变化的分解金额严格对齐，规格变化与多行匹配不冒充价格原因', () => {
  const row=(id:number,unit_cost:number,quantity:number,extra={}) => ({ canonical_part_id:id,part_name:'面板'+id,part_model:'M'+id,specs:'旧规格',module_name:'显示',unit_cost,quantity,price_state:'confirmed',...extra });
  const before=[row(1,100,2),row(2,20,1),row(3,10,1),row(5,8,1),row(5,8,1)];
  const now=[row(1,110,3),row(2,25,1,{ specs:'新规格' }),row(4,15,1),row(5,9,1),row(5,9,1)];
  const result=explainQuoteChange(now,before,4,3);
  expect(result.priceEffect).toBe(20);expect(result.quantityEffect).toBe(110);
  expect(result.observedSpecEffect).toBe(5);expect(result.scopeEffect).toBe(5);expect(result.unexplained).toBe(2);
  expect(result.difference).toBe(142);
  expect(result.priceEffect+result.quantityEffect+result.observedSpecEffect+result.scopeEffect+result.unexplained).toBe(result.difference);
  expect(result.platformEffect).toBeCloseTo(result.currentTotal!*.04-result.referenceTotal!*.03);
  expect(explainQuoteChange(now,null).rows.every(r => r.status==='待选择参考报价')).toBe(true);
});

it('采购量与价格生效分开确认；旧金额不伪装实际收益，小额单价差保留精度', () => {
  const detail=savingDetail({ phase:'purchased',beforePrice:.018,afterPrice:.017,plannedQuantity:200000,purchasedQuantity:100000,effectiveDate:'2026-09-01',sameBasisConfirmed:true,purchaseEvidence:'测试订单数量确认' })!;
  expect(savingAmounts(detail)).toEqual({ unit:.001,forecast:200,actual:100 });
  expect(() => validateSaving(detail,true)).not.toThrow();
  expect(() => validateSaving({ ...detail,purchaseEvidence:'' },true)).toThrow('实际');
  expect(() => validateSaving({ ...detail,sameBasisConfirmed:false },true)).toThrow('口径');
  expect(() => validateSaving(detail,false)).toThrow('依据');
  expect(savingAmounts({ ...detail,phase:'effective' }).actual).toBeNull();
  expect(savingDetail('{}')).toBeNull();
});

it('竞品未知不为零，成本区间按用量聚合；实际报价须有日期和来源', () => {
  const evidence={ kind:'estimate' as const,min:80,max:120,date:'',source:'内部方案估算',assumption:'同规格面板，批量待核对' };
  expect(competitorCostRange([{ quantity:2,cost_evidence_json:JSON.stringify(evidence) }])).toEqual({ min:160,max:240,weak:1 });
  expect(competitorCostRange([{ quantity:1,price_state:'unknown',estimated_cost:0 }])).toBeNull();
  expect(() => validateCostEvidence({ ...evidence,kind:'quote' })).toThrow('日期');
  expect(competitorCostRange([{ quantity:1,cost_evidence_json:JSON.stringify({ kind:'unknown' }) }])).toBeNull();
});

it('旧整机日期保留展示而不重复催办，实际缺日期和到期跟进仍直达处理入口', () => {
  const tasks=projectDecisionQueue({ quote_date:'2026-05-01' },Array(1000).fill({}),[],[],[],'2026-10-01');
  expect(tasks).toHaveLength(0);expect(projectDecisionQueue({},[{}],[],[],[],'2026-10-01')).toEqual([expect.objectContaining({key:'date',tab:'analysis'})]);
  expect(projectDecisionQueue({},[{}],[],[],[{status:'跟进中',due_date:'2026-10-01'}],'2026-10-01').find(t=>t.key==='follow')?.title).toBe('1 条跟进已到期');
});
