import { formatMoney } from '../formatMoney';
import { Alert, message, validateForm } from '../uiFeedback';
import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Empty, Input, InputNumber, Modal, Select, Space, Table, Tabs, Tag, Upload, Form } from 'antd';
import { getCompetitors, saveCompetitor, getCompetitorBOMs, getCompetitorReviewDraft, saveCompetitorReviewDraft, importReviewedCompetitor, completeCompetitorModules, getCompetitorImportReviews, getCompetitorImportReview, getProjects, getProjectBOMs, getSkus, getSkuDiffs, getCompetitorModuleMap, saveCompetitorModuleMap, compareProjectCompetitor } from '../db';
import { readCompetitorWorkbook, competitorReviewRows, competitorReviewIssues, competitorModuleSheet, readCompetitorModules, applyCompetitorModules, REVIEW_COLUMNS, PENDING_MODULE, XLSX, type CompetitorReviewDraft, type CompetitorReviewRequest, type CompetitorColumnSuggestion, prepareCompetitorDraft } from '../competitorImportReview';
import { referenceModuleSuggestions } from '../quoteImportReview';
import { EVIDENCE_KINDS, competitorCostRange, costEvidence, type CompetitorCostEvidence } from '../competitorEvidence';
import { archiveExcelAttachment } from '../attachmentArchive';
import { effectiveSkuBom } from '../skuCalc';
import './QuoteReviewWorkspace.css';
import MeasureFollowUpModal from './MeasureFollowUpModal';
import { reviewFieldErrors } from '../quoteImportReview';
import { costEvidenceFieldErrors } from '../competitorEvidence';
import {readSheetComparison} from '../competitorSheetComparison';
import {CompetitorSheetAnalysis} from './CompetitorSheetAnalysis';

const money=(n:number|null|undefined)=>n==null?'待补':`¥${formatMoney(n)}`;
const download=(base64:string,name:string)=>{const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0));const url=URL.createObjectURL(new Blob([bytes]));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};

/** One application-level reviewer, including hidden project/competitor pages. */
export default function CompetitorImportReview() {
  const [newOpen,setNewOpen]=useState(false);const [newForm]=Form.useForm();
  const [contextLoading,setContextLoading]=useState(false);
  const [contextError,setContextError]=useState(''),[follow,setFollow]=useState<{projectId:number;value:Record<string,unknown>}>();
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[tab,setTab]=useState('review');
  const [competitors,setCompetitors]=useState<any[]>([]),[projects,setProjects]=useState<any[]>([]);
  const [cid,setCid]=useState<number>(),[pid,setPid]=useState<number>(),[draft,setDraft]=useState<CompetitorReviewDraft|null>(null);
  const [sheetName,setSheetName]=useState(''),[onlyIssues,setOnlyIssues]=useState(false),[selected,setSelected]=useState<React.Key[]>([]),[bulkModule,setBulkModule]=useState('');
  const [ourBOM,setOurBOM]=useState<any[]>([]),[theirBOM,setTheirBOM]=useState<any[]>([]),[skus,setSkus]=useState<any[]>([]),[skuCode,setSkuCode]=useState('');
  const [moduleMap,setModuleMap]=useState<any>({mapping:{},basisConfirmed:false,revision:''}),[comparison,setComparison]=useState<any>(null),[history,setHistory]=useState<any[]>([]),[source,setSource]=useState<any>(null);
  const [batchAssumption,setBatchAssumption]=useState(''),[batchDate,setBatchDate]=useState(''),[batchKind,setBatchKind]=useState<CompetitorCostEvidence['kind']>('teardown');
  const [columnSuggestions,setColumnSuggestions]=useState<CompetitorColumnSuggestion[]>([]);
  const [operationError,setOperationError]=useState(''),[reviewPage,setReviewPage]=useState(1),[focusIssue,setFocusIssue]=useState(0);
  const reviewHost=useRef<HTMLFieldSetElement>(null),pendingIssue=useRef<string|null>(null);
  const [researchSource,setResearchSource]=useState<{name:string;hash:string;base64:string}|undefined>();
  const [research,setResearch]=useState<{sheet:string;row:number;module:string}[]>([]);
  const serial=useRef(0),locked=useRef(false),current=useRef(draft);
  useEffect(()=>{current.current=draft;},[draft]);
  useEffect(()=>{(window as any).__costhub_competitor_review_busy=busy;return()=>{(window as any).__costhub_competitor_review_busy=false;};},[busy]);
  useEffect(()=>{(window as any).__costhub_competitor_review_draft=open?draft:null;return()=>{(window as any).__costhub_competitor_review_draft=null;};},[open,draft]);
  const run=async (fn:()=>Promise<void>)=>{if(locked.current)return;locked.current=true;(window as any).__costhub_competitor_review_busy=true;setBusy(true);setOperationError('');try{await fn();}catch(e){const text=String((e as Error).message || e);setOperationError(text);message.error(text);}finally{locked.current=false;(window as any).__costhub_competitor_review_busy=false;setBusy(false);}};
  useEffect(()=>{
    const handler=(event:Event)=>{
      const detail=(event as CustomEvent<CompetitorReviewRequest>).detail || {};
      if(locked.current){message.info('请等待当前审核操作完成');return;}
      if(current.current){
        if(!detail.resume || current.current.competitorId!==detail.competitorId){message.info('请先完成或关闭当前竞品审核');return;}
        void run(async()=>{
          const d=current.current!;if(detail.columnSuggestions)setColumnSuggestions(detail.columnSuggestions);
          if(detail.draft?.comparison){setDraft(detail.draft);setPid(detail.draft.projectId ?? undefined);setSkuCode(detail.draft.skuCode);setTab('review');}
          if(detail.researchFile){const book=await readCompetitorWorkbook(detail.researchFile),assignments=book.sheets.flatMap(s=>readCompetitorModules(s.rows,d));if(d.importedReviewId){setResearch(assignments);setResearchSource(book);}else setDraft({...d,lines:applyCompetitorModules(d,assignments)});}
          if(detail.suggestions?.length)setDraft(prev=>prev?{...prev,lines:prev.lines.map(line=>{const s=detail.suggestions!.find(s=>s.sheet===line.source_sheet && s.row===line.source_row);return s?{...line,ai_note:[s.module?`AI 建议模块：${s.module}（需人工核对）`:'',s.note].filter(Boolean).join('；')}:line;})}:prev);
          (window as any).__costhub_pending_competitor_draft=null;
        });return;
      }
      const request=++serial.current;
      void run(async()=>{
        const [cs,ps]=await Promise.all([getCompetitors(),getProjects()]);
        if(request!==serial.current)return;
        setCompetitors(cs);setProjects(ps);setCid(detail.competitorId);setPid(detail.projectId);setOpen(true);setTab(detail.tab || 'review');setDraft(null);setSource(null);setSelected([]);setComparison(null);setSkuCode(detail.skuCode || '');setResearch([]);setColumnSuggestions(detail.columnSuggestions || []);
        let next:CompetitorReviewDraft|null=null;
        if(detail.competitorId){
          if(detail.draft)next=detail.draft;
          else if(detail.file)next=await prepareCompetitorDraft(detail.file,detail.competitorId,detail.projectId || null);
          else if(detail.resume)next=await getCompetitorReviewDraft(detail.competitorId);
        }
        if(detail.resume && !next)throw new Error('没有已保存草稿，请导入原始 Excel');
        if(next && detail.suggestions?.length){
          next.lines=next.lines.map(line=>{const s=detail.suggestions!.find(s=>s.sheet===line.source_sheet && s.row===line.source_row);return s?{...line,ai_note:[s.module?`AI 建议模块：${s.module}（需人工核对）`:'',s.note].filter(Boolean).join('；')}:line;});
        }
        if(next && detail.researchFile){
          const book=await readCompetitorWorkbook(detail.researchFile),assignments=book.sheets.flatMap(s=>readCompetitorModules(s.rows,next!));
          if(next.importedReviewId){setResearch(assignments);setResearchSource(book);}
          else next={...next,lines:applyCompetitorModules(next,assignments)};
        }
        if(request!==serial.current)return;
        setDraft(next);setSheetName(next?.workbook.sheets[0]?.name || '');setPid(detail.projectId ?? next?.projectId ?? undefined);setSkuCode(detail.skuCode ?? next?.skuCode ?? '');
        (window as any).__costhub_pending_competitor_draft=null;
      });
    };
    window.addEventListener('costhub-competitor-review-request',handler);
    return()=>{serial.current++;window.removeEventListener('costhub-competitor-review-request',handler);};
  },[]);
  useEffect(()=>{
    let active=true;setOurBOM([]);setSkus([]);setTheirBOM([]);setComparison(null);setModuleMap({mapping:{},basisConfirmed:false,revision:''});setHistory([]);setContextError('');setFollow(undefined);
    if(!open){setContextLoading(false);return;}setContextLoading(true);
    void (async()=>{
      try{
        const [own,sku,their,hist,map]=await Promise.all([pid?getProjectBOMs(pid):[],pid?getSkus(pid):[],cid?getCompetitorBOMs(cid):[],cid?getCompetitorImportReviews(cid):[],cid&&pid?getCompetitorModuleMap(cid,pid):{mapping:{},basisConfirmed:false,revision:''}]);
        const matches=sku.filter(s=>s.sku_code===skuCode);if(skuCode && matches.length!==1)throw new Error('所选 SKU 不存在或不唯一，请重新选择配置');
        const selectedSku=matches[0];const actual=skuCode?effectiveSkuBom(own,await getSkuDiffs(selectedSku.id),selectedSku):own;
        const checked=cid&&pid?await compareProjectCompetitor(pid,cid,skuCode):null;
        if(active){setOurBOM(actual);setSkus(sku);setTheirBOM(their);setHistory(hist);setModuleMap({...map,basisConfirmed:!!checked?.basisConfirmed});setComparison(checked);}
      }catch(e){if(active){setContextError(String((e as Error).message));message.error(String((e as Error).message));}}finally{if(active)setContextLoading(false);}
    })();return()=>{active=false;};
  },[open,cid,pid,skuCode,draft?.importedReviewId,draft?.revision]);
  const update=(id:string,values:any)=>setDraft(d=>d?{...d,lines:d.lines.map(l=>l.review_id===id?{...l,...values,acknowledged:false}:l)}:d);
  const patchEvidence=(line:any,values:Partial<CompetitorCostEvidence>)=>update(line.review_id,{evidence:{...line.evidence,...values}});
  const loadFile=async (file:File)=>{
    if(!cid)throw new Error('请先选择竞品');
    const next=await prepareCompetitorDraft(file,cid,pid || null);setDraft(next);setSheetName(next.workbook.sheets[0]?.name || '');setSelected([]);setResearch([]);setColumnSuggestions([]);
  };
  const resume=async()=>{if(!cid)return;const next=await getCompetitorReviewDraft(cid);if(!next)throw new Error('没有已保存草稿');setDraft(next);setSheetName(next.workbook.sheets[0]?.name || '');};
  const refresh=async()=>{if(!cid)return;setTheirBOM(await getCompetitorBOMs(cid));setHistory(await getCompetitorImportReviews(cid));if(pid)setComparison(await compareProjectCompetitor(pid,cid,skuCode));window.dispatchEvent(new Event('costhub-competitor-updated'));window.dispatchEvent(new Event('costhub-competitor-review-updated'));};
  const sheet=draft?.workbook.sheets.find(s=>s.name===sheetName),issues=draft?competitorReviewIssues(draft.lines,draft.workbook.sheets):new Map<string,string[]>();
  const visible=draft?.lines.filter(l=>l.source_sheet===sheetName && (!onlyIssues || (issues.get(l.review_id)?.length || 0)>0)) || [];
  const fieldsFor=(line:CompetitorReviewDraft['lines'][number])=>({...reviewFieldErrors((issues.get(line.review_id) || []).filter(issue=>issue!=='价格/小计冲突' && (issue!=='数量无效' || line.quantity!=null))),...costEvidenceFieldErrors(line.evidence)});
  const feedbackFor=(line:CompetitorReviewDraft['lines'][number],field:keyof ReturnType<typeof fieldsFor>)=>fieldsFor(line)[field]?{status:'error' as const,'aria-invalid':true}:{};
  const helpFor=(line:CompetitorReviewDraft['lines'][number],field:keyof ReturnType<typeof fieldsFor>)=>fieldsFor(line)[field]?<small className="costhub-field-help">{fieldsFor(line)[field]}</small>:null;
  const problemRows=draft?.lines.filter(line=>line.included && draft.selectedSheets.includes(line.source_sheet) && Object.keys(fieldsFor(line)).length) || [];
  const locateProblem=(line:CompetitorReviewDraft['lines'][number])=>{pendingIssue.current=line.review_id;setSheetName(line.source_sheet);setOnlyIssues(false);setFocusIssue(value=>value+1);setTab('review');};
  useEffect(()=>{if(busy)return;const id=pendingIssue.current;if(!id)return;const index=visible.findIndex(line=>line.review_id===id);if(index<0)return;const page=Math.floor(index/20)+1;if(page!==reviewPage){setReviewPage(page);return;}const frame=requestAnimationFrame(()=>{const row=reviewHost.current?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(id)}"]`);if(!row)return;pendingIssue.current=null;const input=row.querySelector<HTMLElement>('[aria-invalid="true"] input,[aria-invalid="true"],input:not(:disabled)');(input || row).scrollIntoView({block:'nearest',inline:'nearest'});input?.focus({preventScroll:true});});return()=>cancelAnimationFrame(frame);},[visible,reviewPage,focusIssue,busy]);
  const moduleNames=[...new Set(ourBOM.map(r=>r.module_name).filter(m=>m && m!==PENDING_MODULE))] as string[];
  const trackComparison=(row:any)=>{
    if(!pid || !cid || comparison?.project?.id!==pid || comparison.project.skuCode!==skuCode || comparison.competitor.id!==cid)return;
    const facts=theirBOM.filter(line=>comparison.mapping[line.module_name]===row.module).slice(0,10).map(line=>{const evidence=costEvidence(line.cost_evidence_json);return `${line.part_name || ''} ${line.part_model || ''} · ${evidence?EVIDENCE_KINDS[evidence.kind]:'来源待补'} · ${evidence?.source || '来源待补'} · ${evidence?.date || '日期待补'}${line.source_review_id?` · 原稿 #${line.source_review_id} / ${line.source_sheet} / 第${line.source_row}行`:''}${evidence?.assumption?` · 假设 ${evidence.assumption}`:''}`;}).join('\n');
    setFollow({projectId:pid,value:{main_category:row.module,measure:`复核${row.module}与${comparison.competitor.brand} ${comparison.competitor.model}的成本差异`,use_confirmation:false,remark:`项目 ${comparison.project.code}${skuCode?` / SKU ${skuCode}`:' / 基础配置'}；竞品 #${cid} ${comparison.competitor.brand} ${comparison.competitor.model}\n我方 ${money(row.ourCost)}；竞品 ${money(row.competitorMin)}～${money(row.competitorMax)}；我方减竞品 ${money(row.deltaMin)}～${money(row.deltaMax)}。\n${comparison.warning || ''} 未对应 ${comparison.gaps.unmapped} 行，竞品未知 ${comparison.gaps.competitorUnknown} 行。\n${facts}\n此差额是复核依据；研发确认功能与规格后再与供应商谈价，收益保持待核实。`}});
  };
  const included=draft?.lines.filter(l=>l.included && draft.selectedSheets.includes(l.source_sheet)) || [];
  const range=competitorCostRange(included.map(l=>({quantity:l.quantity,quantity_state:l.quantity==null?'unknown':'confirmed',cost_evidence_json:l.evidence})));
  const readonly=!!draft?.importedReviewId;
  const close=()=>{if(busy)return;serial.current++;setOpen(false);setDraft(null);setSource(null);setOperationError('');pendingIssue.current=null;(window as any).__costhub_pending_competitor_draft=null;};
  const columns:any[]=[
    {title:'纳入',width:60,render:(_:unknown,l:any)=><Checkbox aria-label={`纳入 ${l.review_id}`} disabled={readonly} checked={l.included} onChange={e=>update(l.review_id,{included:e.target.checked})}/>},
    {title:'原表行',dataIndex:'source_row',width:65},
    ...([['名称','raw_name'],['型号','raw_model'],['规格','raw_specs']] as const).map(([title,key])=>({title,width:140,render:(_:unknown,l:any)=><div><Input {...(key==='raw_name'?feedbackFor(l,key):{})} aria-label={`${title} ${l.review_id}`} disabled={readonly} value={l[key]} onChange={e=>update(l.review_id,{[key]:e.target.value})}/>{key==='raw_name' && helpFor(l,key)}</div>})),
    {title:'功能模块',width:160,render:(_:unknown,l:any)=><><Input {...feedbackFor(l,'module_name')} aria-label={`模块 ${l.review_id}`} disabled={readonly} list="competitor-review-modules" value={l.module_name} onChange={e=>update(l.review_id,{module_name:e.target.value,module_origin:'人工确认'})}/>{helpFor(l,'module_name')}<small>{l.module_origin}</small></>},
    {title:'单台用量',width:140,render:(_:unknown,l:any)=><div><InputNumber {...feedbackFor(l,'quantity')} aria-label={`用量 ${l.review_id}`} disabled={readonly} min={0} value={l.quantity} onChange={v=>update(l.review_id,{quantity:v})}/>{helpFor(l,'quantity')}</div>},
    {title:'资料类型',width:170,render:(_:unknown,l:any)=><div><Select {...feedbackFor(l,'kind')} aria-label={`资料类型 ${l.review_id}`} disabled={readonly} value={l.evidence.kind} options={Object.entries(EVIDENCE_KINDS).map(([value,label])=>({value,label}))} onChange={kind=>patchEvidence(l,{kind,min:kind==='unknown'?null:l.unit_price ?? null,max:kind==='unknown'?null:l.unit_price ?? null})}/>{helpFor(l,'kind')}</div>},
    {title:'单价下界 / 上界',width:260,render:(_:unknown,l:any)=><><Space><InputNumber {...feedbackFor(l,'min')} aria-label={`成本下界 ${l.review_id}`} disabled={readonly || l.evidence.kind==='unknown'} min={0} value={l.evidence.min} onChange={v=>patchEvidence(l,{min:v})}/><InputNumber {...feedbackFor(l,'max')} aria-label={`成本上界 ${l.review_id}`} disabled={readonly || l.evidence.kind==='unknown'} min={0} value={l.evidence.max} onChange={v=>patchEvidence(l,{max:v})}/></Space>{helpFor(l,'min') || helpFor(l,'max')}</>},
    {title:'依据日期 / 来源 / 假设',width:280,render:(_:unknown,l:any)=><Space orientation="vertical"><div><Input {...feedbackFor(l,'date')} type="date" aria-label={`依据日期 ${l.review_id}`} disabled={readonly} value={l.evidence.date} onChange={e=>patchEvidence(l,{date:e.target.value})}/>{helpFor(l,'date')}</div><div><Input {...feedbackFor(l,'source')} aria-label={`来源 ${l.review_id}`} disabled={readonly} value={l.evidence.source} onChange={e=>patchEvidence(l,{source:e.target.value})}/>{helpFor(l,'source')}</div><div><Input {...feedbackFor(l,'assumption')} aria-label={`假设 ${l.review_id}`} disabled={readonly} placeholder="估算假设及缺口" value={l.evidence.assumption} onChange={e=>patchEvidence(l,{assumption:e.target.value})}/>{helpFor(l,'assumption')}</div></Space>},
    {title:'疑点 / AI 建议',width:250,render:(_:unknown,l:any)=><><div>{(issues.get(l.review_id) || []).join('；') || '无待核对项'}</div>{l.ai_note && <small>{l.ai_note}</small>}</>},
  ];
  return <><Modal title="竞品 Excel 审核与成本对照" open={open} width="min(1360px, 96vw)" className="quote-import-modal competitor-import-modal" onCancel={close} maskClosable={false} keyboard={!busy} footer={<Space wrap>
    <Button disabled={busy} onClick={close}>关闭</Button>
    {draft && tab==='review' && <Button disabled={busy || contextLoading || readonly} onClick={()=>void run(async()=>{const next=await saveCompetitorReviewDraft(draft,draft.revision);setDraft(next);window.dispatchEvent(new Event('costhub-competitor-review-updated'));message.success('草稿已保存，可继续审核');})}>保存草稿</Button>}
    {draft && tab==='review' && <Button type="primary" disabled={contextLoading || readonly} loading={busy} onClick={()=>{if(problemRows[0])locateProblem(problemRows[0]);void run(async()=>{
      const next=await importReviewedCompetitor({...draft,projectId:pid || null,skuCode,sheetsConfirmed:true,basisConfirmed:true,lines:draft.lines.map(l=>({...l,acknowledged:true,included:l.included && draft.selectedSheets.includes(l.source_sheet)}))},true);setDraft(next);await refresh();message.success(next.comparison?'对照分析已保存，图表已更新':'已导入当前竞品 BOM，原稿及审核快照保留');
      try{await archiveExcelAttachment({name:next.workbook.name,sourceBase64:next.workbook.base64},{projectId:pid,kind:'competitor',stage:'竞品审核已确认入库'});}catch(e){message.warning(`入库成功，目录归档失败：${String(e)}；原稿仍可下载`);}
    });}}>{draft.comparison?'核对范围与金额，保存分析':theirBOM.length ? '总数无误，更新竞品 BOM' : '总数无误，保存竞品 BOM'}</Button>}
  </Space>}>
    <fieldset ref={reviewHost} className="quote-import-review" disabled={busy || contextLoading} style={{border:0,padding:0,margin:0,minWidth:0}}>
    {operationError && <Alert type="error" title="本次操作遇到问题" description={operationError} closable onClose={()=>setOperationError('')} />}
    {contextError && <Alert type="error" message={contextError} />}
    <Space wrap style={{marginBottom:12}}>
      <Button disabled={busy || contextLoading || !!draft} onClick={()=>{newForm.resetFields();newForm.setFieldsValue({category:projects.find(p=>p.id===pid)?.category || '未分类'});setNewOpen(true);}}>新增竞品资料</Button>
      <Select aria-label="审核目标竞品" placeholder="选择已建竞品" style={{width:240}} disabled={busy || contextLoading || !!draft} value={cid} options={competitors.map(c=>({value:c.id,label:`${c.brand} ${c.model}`}))} onChange={v=>{setCid(v);setSource(null);}}/>
      <Select aria-label="对照我方项目" disabled={busy || contextLoading} allowClear placeholder="参考我方项目（可选）" style={{width:230}} value={pid} options={projects.map(p=>({value:p.id,label:`${p.code} · ${p.name}`}))} onChange={v=>{setPid(v);setSkuCode('');}}/>
    </Space>
    <Tabs activeKey={tab} onChange={v=>{if(!busy)setTab(v);}} items={[
      {key:'review',label:'导入审核',children:<>
        <Space wrap><Upload disabled={busy || !cid} showUploadList={false} accept=".xlsx,.xls,.xlsm,.csv" beforeUpload={file=>{void run(()=>loadFile(file));return false;}}><Button disabled={busy || !cid}>选择竞品 Excel</Button></Upload><Button disabled={busy || !cid} onClick={()=>void run(resume)}>继续已保存草稿 / 补模块</Button>{draft && <Button onClick={()=>download(draft.workbook.base64,draft.workbook.name)}>下载原文件</Button>}</Space>
        {!draft?<Empty description="选竞品并上传原始 Excel；也可将附件交给右侧 AI 准备审核稿"/>:<>
          {draft.comparison?<>
            <p className="competitor-sheet-note">{readonly?'本次分析已保存。':'核对双方、单台口径和本表范围后保存一次。'}我方资料按 Excel 当时的对照快照留存。</p>
            <Space wrap><Select aria-label="对照表关联 SKU" value={skuCode} onChange={setSkuCode} disabled={readonly || !pid} options={[{value:'',label:'基础配置'},...skus.map(s=>({value:s.sku_code,label:`${s.sku_code} · ${s.sku_name}`}))]}/>
              <Select aria-label="竞品币种" disabled={readonly} value={draft.currency} options={['CNY','USD','EUR','其他'].map(value=>({value,label:value}))} onChange={currency=>setDraft({...draft,currency,basisConfirmed:false})}/>
              <Select aria-label="竞品税口径" disabled={readonly} value={draft.taxMode} options={[{value:'exclusive',label:'未税'},{value:'inclusive',label:'含税'},{value:'unknown',label:'待核对'}]} onChange={taxMode=>setDraft({...draft,taxMode,basisConfirmed:false})}/>
              <Button disabled={readonly} onClick={()=>void run(async()=>{
                const next=await saveCompetitorReviewDraft({...draft,projectId:pid || null,skuCode},draft.revision);
                window.dispatchEvent(new CustomEvent('costhub-ai-attach-file',{detail:{name:next.workbook.name,sourceBase64:next.workbook.base64,prompt:`请在本机整理这份新品与竞品对照表，竞品 ID ${cid}，${pid?`我方项目 ${projects.find(p=>p.id===pid)?.code}，${skuCode?'SKU '+skuCode:'基础配置'}，`:''}使用 prepare_competitor_import_review(resume=true) 的 comparison_layouts 从原格读取。核对双方列、原行与单台口径，模块合价与明细只选一层，缺价保留未知，准备一次确认的图表预览。`}}));
                setOpen(false);setDraft(null);
              })}>交给本地 AI 整理</Button>
            </Space>
            <CompetitorSheetAnalysis comparison={draft.comparison} file={draft.workbook.name} onExclude={readonly?undefined:(sheet,row)=>{
              try{const layouts=draft.comparison!.layouts.map(l=>l.sheet===sheet && row>=l.start_row && row<=l.end_row?{...l,exclude_rows:[...new Set([...(l.exclude_rows || []),row])]}:l);setDraft({...draft,comparison:readSheetComparison(draft.workbook,layouts),sheetsConfirmed:false});}
              catch(error){message.warning(String((error as Error).message));}
            }}/>
            <details className="competitor-sheet-layouts"><summary>原表范围与识别口径</summary>{draft.comparison.layouts.map((l,i)=><p key={i}>{l.sheet} · 第 {l.start_row}–{l.end_row} 行 · {l.granularity==='module'?'模块合价':'明细'} · 我方 {l.our?.amount_basis==='per_machine'?'单台金额':l.our?'单价 × 用量':'未纳入'} · 竞品 {l.competitor?.amount_basis==='per_machine'?'单台金额':l.competitor?'单价 × 用量':'未纳入'}</p>)}
              {!readonly && <Button onClick={()=>{try{setDraft({...draft,comparison:readSheetComparison(draft.workbook,draft.comparison!.layouts.map(l=>({...l,exclude_rows:[]})))});}catch(e){message.warning(String(e));}}}>恢复本表排除行</Button>}
            </details>
          </>:<>
          <Alert type="info" showIcon style={{marginBlock:12}} message={`${draft.workbook.name} · ${included.length} 行 · 成本区间 ${range?`${money(range.min)}～${money(range.max)}`:'待补证据'}`} description={readonly?'当前已入库。研发清单只补待分模块；修改价格/器件请从原 Excel 重新审核，保留新旧版本。':'核对本次工作表，其他表保留原稿。估算成本须写明假设；缺价和缺模块可保留待补。通用硬件不凭名称猜板卡。'}/>
          <Space wrap>{draft.workbook.sheets.map(s=><Checkbox key={s.name} disabled={readonly} checked={draft.selectedSheets.includes(s.name)} onChange={e=>setDraft(d=>d?{...d,selectedSheets:e.target.checked?[...d.selectedSheets,s.name]:d.selectedSheets.filter(n=>n!==s.name),sheetsConfirmed:false}:d)}>{s.name}{s.mapping.map.name==null?'（列待对应）':''}</Checkbox>)}<small>仅纳入所选表；原稿完整保留，待研发及未知成本可以留待后续补充。</small></Space>
          <Space wrap style={{marginBlock:12}}><Select aria-label="查看工作表" value={sheetName} options={draft.workbook.sheets.map(s=>({value:s.name,label:s.name}))} onChange={v=>{setSheetName(v);setSelected([]);}}/><Checkbox checked={onlyIssues} onChange={e=>setOnlyIssues(e.target.checked)}>只看疑点</Checkbox><Button onClick={()=>{const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(competitorModuleSheet(draft)),'研发模块');XLSX.writeFile(book,'竞品_待研发模块.xlsx');}}>导出研发模块清单</Button><Upload disabled={busy} showUploadList={false} accept=".xlsx,.xls,.csv" beforeUpload={file=>{void run(async()=>{const book=await readCompetitorWorkbook(file),assignments=book.sheets.flatMap(s=>readCompetitorModules(s.rows,draft));if(readonly){setResearch(assignments);setResearchSource(book);}else setDraft({...draft,lines:applyCompetitorModules(draft,assignments)});});return false;}}><Button disabled={busy}>接收研发分批补充</Button></Upload></Space>
          {research.length>0 && <><Alert type="info" message="研发模块补充预览：仅填当前待分模块，已确认归属跳过"/><Table size="small" rowKey={r=>`${r.sheet}:${r.row}`} dataSource={research} columns={[{title:'工作表',dataIndex:'sheet'},{title:'原行',dataIndex:'row'},{title:'研发模块',dataIndex:'module'}]}/><Button type="primary" disabled={busy} onClick={()=>void run(async()=>{const result=await completeCompetitorModules(draft,research,researchSource);setDraft(result.draft);setResearch([]);await refresh();message.success(`已补充 ${result.changed} 行`);if(researchSource)try{await archiveExcelAttachment({name:researchSource.name,sourceBase64:researchSource.base64},{projectId:pid,kind:'research',stage:'竞品研发模块已确认补入'});}catch(e){message.warning(`模块已补充，目录归档失败：${String(e)}；研发原稿仍可下载`);}})}>确认补入研发模块</Button></>}
          {!readonly && columnSuggestions.map(s=>{const actual=draft.workbook.sheets.find(w=>w.name===s.sheet)!;return <Alert key={s.sheet} type="info" message={`AI 列对应候选 · ${s.sheet} · 表头第 ${s.header_row} 行`} description={<><div>{Object.entries(s.columns).map(([key,col])=>`${REVIEW_COLUMNS[key as keyof typeof REVIEW_COLUMNS]} → ${XLSX.utils.encode_col(col!)} · ${String(actual.rows[s.header_row-1]?.[col!] || '')}`).join('；')}</div><Button onClick={()=>{const nextSheet={...actual,mapping:{row:s.header_row-1,map:s.columns}};setDraft({...draft,workbook:{...draft.workbook,sheets:draft.workbook.sheets.map(w=>w.name===s.sheet?nextSheet:w)},lines:[...draft.lines.filter(l=>l.source_sheet!==s.sheet),...competitorReviewRows(nextSheet,draft.workbook.name)],sheetsConfirmed:false});setColumnSuggestions(list=>list.filter(v=>v.sheet!==s.sheet));setSheetName(s.sheet);}}>人工确认列对应，重新读取本表（会替换本表整理编辑）</Button></>}/>;})}
          {sheet && !readonly && <details><summary>列映射与表头行（程序识别，可修正）</summary><Space wrap style={{marginBlock:8}}><InputNumber aria-label="竞品表头行" min={1} max={sheet.rows.length} value={sheet.mapping.row+1} onChange={v=>{if(v)setDraft(d=>{if(!d)return d;const nextSheet={...sheet,mapping:{...sheet.mapping,row:v-1}};return {...d,workbook:{...d.workbook,sheets:d.workbook.sheets.map(s=>s.name===sheet.name?nextSheet:s)},lines:[...d.lines.filter(l=>l.source_sheet!==sheet.name),...competitorReviewRows(nextSheet,d.workbook.name)],sheetsConfirmed:false};});}}/>{Object.entries(REVIEW_COLUMNS).map(([key,label])=><label key={key}>{label}<Select aria-label={`竞品列 ${label}`} allowClear style={{width:150}} value={sheet.mapping.map[key as keyof typeof REVIEW_COLUMNS]} options={(sheet.rows[sheet.mapping.row] || []).map((v,i)=>({value:i,label:`${XLSX.utils.encode_col(i)} · ${String(v || '')}`}))} onChange={v=>setDraft(d=>{if(!d)return d;const nextSheet={...sheet,mapping:{...sheet.mapping,map:{...sheet.mapping.map,[key]:v}}};if(v==null)delete nextSheet.mapping.map[key as keyof typeof REVIEW_COLUMNS];return {...d,workbook:{...d.workbook,sheets:d.workbook.sheets.map(s=>s.name===sheet.name?nextSheet:s)},lines:[...d.lines.filter(l=>l.source_sheet!==sheet.name),...competitorReviewRows(nextSheet,d.workbook.name)],sheetsConfirmed:false};})}/></label>)}</Space></details>}
          {sheet && <details><summary>查看原表（不可改动，原行/列保留）</summary><Table size="small" pagination={{pageSize:10}} scroll={{x:'max-content'}} rowKey="row" dataSource={sheet.rows.map((cells,i)=>({row:i+1,cells}))} columns={[{title:'原行',dataIndex:'row',width:70},...Array.from({length:Math.max(...sheet.rows.map(r=>r.length),0)},(_,i)=>({title:XLSX.utils.encode_col(i),width:140,render:(_:unknown,r:any)=>String(r.cells[i] ?? '')}))]}/></details>}
          {!readonly && <Space wrap style={{marginBlock:12}}><Input list="competitor-review-modules" aria-label="批量竞品模块" value={bulkModule} placeholder="人工确认功能模块" onChange={e=>setBulkModule(e.target.value)}/><Button onClick={()=>setSelected(draft.lines.filter(l=>l.included && l.source_sheet===sheetName && (issues.get(l.review_id)?.length || 0)>0).map(l=>l.review_id))}>选择本表疑点</Button><Button disabled={!selected.length || !bulkModule.trim()} onClick={()=>setDraft(d=>d?{...d,lines:d.lines.map(l=>selected.includes(l.review_id)?{...l,module_name:bulkModule.trim(),module_origin:'人工确认',acknowledged:false}:l)}:d)}>设置所选行模块</Button><Button disabled={!pid} onClick={()=>{const suggestions=referenceModuleSuggestions(draft.lines,ourBOM,projects.find(p=>p.id===pid)?.code || '');setDraft({...draft,lines:draft.lines.map(l=>{const s=suggestions.find(s=>s.sheet===l.source_sheet && s.row===l.source_row);return s?{...l,ai_note:`参考项目建议：${s.module}；请人工核对功能，输入模块后生效`}:l;})});message.info('参考建议已标出；通用硬件仍待研发');}}>参考项目提出建议</Button><Select aria-label="批量资料类型" value={batchKind} options={Object.entries(EVIDENCE_KINDS).map(([value,label])=>({value,label}))} onChange={setBatchKind}/><Input type="date" aria-label="批量依据日期" value={batchDate} onChange={e=>setBatchDate(e.target.value)}/><Input aria-label="批量竞品估算假设" value={batchAssumption} placeholder="本表成本假设及缺口" onChange={e=>setBatchAssumption(e.target.value)}/><Button onClick={()=>setDraft(d=>d?{...d,lines:d.lines.map(l=>(selected.length?selected.includes(l.review_id):l.source_sheet===sheetName && l.included)?{...l,evidence:{...l.evidence,kind:batchKind!=='unknown' && l.evidence.min==null && l.unit_price==null?'unknown':batchKind,date:batchDate,assumption:batchAssumption,min:batchKind==='unknown'?null:l.evidence.min ?? l.unit_price ?? null,max:batchKind==='unknown'?null:l.evidence.max ?? l.unit_price ?? null},acknowledged:false}:l)}:d)}>应用到所选行 / 本表</Button></Space>}
          <datalist id="competitor-review-modules">{moduleNames.map(m=><option key={m} value={m}/>)}</datalist>
          {problemRows.length>0 && !readonly && <div className="costhub-error-locator"><span className="costhub-field-help">{problemRows.length} 行有错误，请修改高亮字段；未知成本可以留空。</span><Button size="small" onClick={()=>locateProblem(problemRows[0])}>定位首个问题行</Button></div>}

          <Table data-testid="competitor-review-table" size="small" rowKey="review_id" rowClassName={line=>problemRows.includes(line)?'costhub-row-error':''} pagination={{current:reviewPage,pageSize:20,onChange:setReviewPage}} scroll={{x:1920}} rowSelection={readonly?undefined:{selectedRowKeys:selected,onChange:setSelected}} dataSource={visible} columns={columns}/>
          <Space wrap style={{marginBlock:12}}><Select aria-label="竞品币种" disabled={readonly} value={draft.currency} options={['CNY','USD','EUR','其他'].map(value=>({value,label:value}))} onChange={currency=>setDraft({...draft,currency,basisConfirmed:false})}/><Select aria-label="竞品税口径" disabled={readonly} value={draft.taxMode} options={[{value:'exclusive',label:'未税'},{value:'inclusive',label:'含税'},{value:'unknown',label:'待核对'}]} onChange={taxMode=>setDraft({...draft,taxMode,basisConfirmed:false})}/><span>按完整单台 BOM 保存，点击保存即确认当前数量与金额；已有 BOM 更新为本稿，历史原稿保留。</span></Space>
          </>}
        </>}
      </>},
      {key:'compare',label:'模块成本对照',children:!cid || !pid?<Empty description="选择竞品及我方项目，确认模块对应和口径后计算差额"/>:<>
        <Alert type="info" message="模块对应按本项目保存，可多对一合并；拆分归属先在审核稿中明确，不让 AI 猜分摊。"/>
        <Table size="small" rowKey="module" pagination={false} dataSource={[...new Set(theirBOM.map(r=>r.module_name || PENDING_MODULE))].map(module=>({module}))} columns={[{title:'竞品实际模块',dataIndex:'module'},{title:'对应我方功能模块（人工确认）',render:(_:unknown,r:any)=>r.module===PENDING_MODULE?<Tag>待研发</Tag>:<Select aria-label={`对应模块 ${r.module}`} disabled={contextLoading} allowClear value={moduleMap.mapping[r.module]} style={{width:220}} options={moduleNames.map(value=>({value,label:value}))} onChange={v=>{setComparison(null);setModuleMap((m:any)=>{const mapping={...m.mapping};if(v)mapping[r.module]=v;else delete mapping[r.module];return {...m,mapping,basisConfirmed:false};});}}/>}]} />
        <Space wrap style={{marginBlock:12}}><Checkbox disabled={contextLoading} checked={moduleMap.basisConfirmed} onChange={e=>setModuleMap({...moduleMap,basisConfirmed:e.target.checked})}>已核对模块功能、规格差异及同一成本口径</Checkbox><Select aria-label="对照我方 SKU" disabled={contextLoading} value={skuCode} options={[{value:'',label:'基础 BOM'},...skus.map(s=>({value:s.sku_code,label:`${s.sku_code} · ${s.sku_name}`}))]} onChange={v=>{setSkuCode(v);setComparison(null);setModuleMap((m:any)=>({...m,basisConfirmed:false}));}}/><Button type="primary" disabled={contextLoading} loading={busy} onClick={()=>void run(async()=>{const map=await saveCompetitorModuleMap(cid,pid,moduleMap.mapping,moduleMap.basisConfirmed,moduleMap.revision,skuCode);setModuleMap(map);setComparison(await compareProjectCompetitor(pid,cid,skuCode));})}>保存对应并计算</Button></Space>
        <details><summary>查看双方器件、规格与成本依据</summary><Table size="small" rowKey="key" pagination={{pageSize:20}} scroll={{x:1100}} dataSource={[...ourBOM.map(r=>({...r,key:`our:${r.id}:${r.part_name}:${r.part_model}`,side:'我方',actualModule:r.module_name,ourModule:r.module_name,unitCost:r.part_cost,source:'当前项目 / SKU BOM'})),...theirBOM.map(r=>{const e=costEvidence(r.cost_evidence_json);return {...r,key:`their:${r.id}`,side:'竞品',actualModule:r.module_name,ourModule:moduleMap.mapping[r.module_name] || '待对应',unitCost:r.estimated_cost,source:e?`${EVIDENCE_KINDS[e.kind]} · ${e.source} · ${e.assumption}`:'来源待补'};})]} columns={[{title:'对象',dataIndex:'side',width:70},{title:'实际模块',dataIndex:'actualModule',width:110},{title:'对应我方模块',dataIndex:'ourModule',width:110},{title:'名称',dataIndex:'part_name',width:140},{title:'型号',dataIndex:'part_model',width:140},{title:'规格',dataIndex:'part_specs',width:150},{title:'单台用量',render:(_:unknown,r:any)=>r.quantity ?? '未知',width:90},{title:'单价参考',render:(_:unknown,r:any)=>money(r.unitCost),width:100},{title:'依据（估算须核验）',dataIndex:'source'}]}/></details>
        {comparison && <><Alert type={comparison.sameCategory?'info':'warning'} message={`${comparison.project.code}${skuCode?' / '+skuCode:''} · 我方 ${money(comparison.ourTotal)} · 竞品 ${comparison.competitorRange?`${money(comparison.competitorRange.min)}～${money(comparison.competitorRange.max)}`:'待补证据'}`} description={`${comparison.warning} 未对应 ${comparison.gaps.unmapped} 行；竞品成本未知 ${comparison.gaps.competitorUnknown} 行${comparison.sameCategory?'':'；品类不同，差额不计算'}`}/><Table size="small" pagination={false} rowKey="module" dataSource={comparison.rows} columns={[{title:'我方模块',dataIndex:'module'},{title:'我方成本',render:(_:unknown,r:any)=>money(r.ourCost)},{title:'竞品区间',render:(_:unknown,r:any)=>r.competitorMin==null?'待补':`${money(r.competitorMin)}～${money(r.competitorMax)}`},{title:'我方减竞品区间',render:(_:unknown,r:any)=>r.deltaMin==null?'待对应/核对':`${money(r.deltaMin)}～${money(r.deltaMax)}`},{title:'双方明细行',render:(_:unknown,r:any)=>`${r.ourRows} / ${r.competitorRows}`},{title:'下一步',render:(_:unknown,r:any)=><Button type="link" onClick={()=>trackComparison(r)}>记录谈价跟进</Button>}]}/></>}
      </>},
      {key:'history',label:'原稿与历史',children:<><Table size="small" rowKey="id" dataSource={history} columns={[{title:'原文件 / 研发回执',dataIndex:'source_file_name'},{title:'保存时间',dataIndex:'created_at'},{title:'操作',render:(_:unknown,r:any)=><Space><Button onClick={()=>void run(async()=>setSource(await getCompetitorImportReview(cid!,r.id)))}>查看快照</Button><Button onClick={()=>void run(async()=>{const s=await getCompetitorImportReview(cid!,r.id),book=await readCompetitorWorkbook(new File([Uint8Array.from(atob(s.source_file_base64),c=>c.charCodeAt(0))],s.review.researchName || s.review.workbook.name));if(book.hash!==s.source_file_hash)throw new Error('原文件校验失败');download(s.source_file_base64,s.review.researchName || s.review.workbook.name);})}>下载原文件</Button></Space>}]} locale={{emptyText:'尚未导入审核原稿'}}/>{source && <><Tag>历史只读 · {source.source_file_name}</Tag>{source.review.comparison?<CompetitorSheetAnalysis comparison={source.review.comparison} file={source.source_file_name}/>:<Table size="small" rowKey="review_id" dataSource={source.review.lines} columns={[{title:'工作表',dataIndex:'source_sheet'},{title:'原行',dataIndex:'source_row'},{title:'名称',dataIndex:'raw_name'},{title:'型号',dataIndex:'raw_model'},{title:'规格',dataIndex:'raw_specs'},{title:'模块',dataIndex:'module_name'},{title:'用量',dataIndex:'quantity'},{title:'成本资料',render:(_:unknown,r:any)=>`${EVIDENCE_KINDS[r.evidence.kind as keyof typeof EVIDENCE_KINDS]} ${money(r.evidence.min)}～${money(r.evidence.max)} · ${r.evidence.source}`}]} />}</>}</>},
    ]}/>
    </fieldset>
  </Modal>
  {follow && <MeasureFollowUpModal projectId={follow.projectId} value={follow.value} onClose={()=>setFollow(undefined)} onSaved={()=>setFollow(undefined)} />}
  <Modal title="新建竞品资料" open={newOpen} confirmLoading={busy} onCancel={()=>{if(!busy)setNewOpen(false);}} onOk={()=>void run(async()=>{const data = await validateForm(newForm); if (!data) return;const id=await saveCompetitor({...data,tier:'主流级',market_price:null,bom_cost:null});setCompetitors(await getCompetitors());setCid(Number(id));setNewOpen(false);message.success('竞品资料已建，可继续选择 Excel');})}>
    <Form form={newForm} layout="vertical"><Form.Item label="品牌" name="brand" rules={[{required:true,whitespace:true}]}><Input/></Form.Item><Form.Item label="型号" name="model" rules={[{required:true,whitespace:true}]}><Input/></Form.Item><Form.Item label="产品品类" name="category"><Input/></Form.Item><Form.Item label="关键规格（原文）" name="specs"><Input.TextArea/></Form.Item></Form>
  </Modal></>;
}
