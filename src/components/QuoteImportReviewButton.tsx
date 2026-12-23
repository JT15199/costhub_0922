import { formatMoney } from '../formatMoney';
import { Alert, message } from '../uiFeedback';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Drawer, Input, InputNumber, Modal, Popconfirm, Select, Space, Table, Tag, Upload, Segmented } from 'antd';
import * as XLSX from 'xlsx';
import { classifyByModule, needsBoardAssignment } from '../moduleRules';
import { archiveExcelAttachment } from '../attachmentArchive';
import { UploadOutlined } from '@ant-design/icons';
import { bomImportFingerprint, getProjectBOMs, getProjects, getSkus, getAllSkuDiffs, getSetting, importTenderQuoteBatch, getQuoteReviewDraft, getQuoteReviewDraftSummaries, clearQuoteReviewDraft, getTenderQuoteBatches, getProjectSuppliers, saveQuoteReviewDraft, completeQuoteModules, getQuoteImportReview } from '../db';
import { emptyQuoteTerms, type QuoteTerms } from '../tenderQuote';
import { REVIEW_COLUMNS, PENDING_MODULE, supplementModules, referenceModuleSuggestions, moduleAssignmentSheet, readModuleAssignments, notifyQuoteReviewReady, analyzeQuoteSheets, validateQuoteSheetChoices, skuImportFingerprint, planQuoteSkus, planSkuBom,skuDiffChanges,reviewSkuBom,replaceSkuModules, importReviewIssues, reviewIssueRows, inferSupplierName, readQuoteWorkbook, reviewedLines, reviewSheet, reviewTotals, reviewReconciliation, type QuoteWorkbook, type ReviewLine, type QuoteSheetChoice, type SkuImportIntent } from '../quoteImportReview';
import { calcSkuCost, effectiveSkuBom } from '../skuCalc';
import { reviewFieldErrors } from '../quoteImportReview';
import {ensureArchitectureData} from '../db/architecture';
import { MAIN_CATEGORIES } from '../constants';
import TenderQuoteTermsFields from './TenderQuoteTermsFields';
import QuoteReviewChanges from './QuoteReviewChanges';
import SkuBomValidationIssues from './SkuBomValidationIssues';
import {getSkuBomIssues,type SkuBomIssue,type SkuBomField} from '../quoteImportReview';
import { priceDate } from '../priceDate';
import {quoteHeaderFacts} from '../quoteImportReview';
import './QuoteReviewWorkspace.css';
import {SupplierNameInput} from './SupplierResourcePool';
import {applyQuoteFormats,rememberQuoteFormats} from '../quoteFormats';
import BomUndoButton from './BomUndoButton';
import BomClassificationReview from './BomClassificationReview';
import {isClassificationWorkbook,type ClassificationDraft} from '../bomClassification';
import { applyQuoteIssueSheet, quoteIssueSheet, quoteSubmissionInput } from '../quoteImportReview';
import { verifiedBoardModules } from '../db/tender';
import { saveProjectFile } from '../projectFiles';
import { buildWorkbookBase64 } from '../aiReport';
import GeneratedFileCard from './GeneratedFileCard';

export default function QuoteImportReviewButton({ projectId, onImported,returnTab='analysis', compact=false, listenForAiRequests=returnTab==='analysis',initialSku,showDrafts=true }: { projectId: number; onImported: () => void | Promise<void>;returnTab?:string;compact?:boolean;listenForAiRequests?:boolean;initialSku?:SkuImportIntent;showDrafts?:boolean }) {
  const [classificationOnly,setClassificationOnly]=useState(false);
  const [classificationDraft,setClassificationDraft]=useState<ClassificationDraft>();
  const [book, setBook] = useState<QuoteWorkbook | null>(null);
  const [lines, setLines] = useState<ReviewLine[]>([]);
  const [selectedSheets, setSelectedSheets] = useState<string[]>([]);
  const [sheetName, setSheetName] = useState('');
  const [supplier, setSupplier] = useState('');
  const [terms, setTerms] = useState<QuoteTerms>({ ...emptyQuoteTerms });
  const [quoteDate, setQuoteDate] = useState('');
  const [machine, setMachine] = useState<number | null>(null);
  const [differenceNote, setDifferenceNote] = useState('');
  const [quoteKind,setQuoteKind]=useState<'exploratory'|'bid'>('exploratory');
  const [configPrices,setConfigPrices]=useState<Record<string,number>>({});
  const [rowsOpen,setRowsOpen]=useState(false);
  const [applyBOM, setApplyBOM] = useState(true);
  const [onlyIssues, setOnlyIssues] = useState(true);
  const [editingRow,setEditingRow] = useState('');
  const [ownBusy, setBusy] = useState(false),[classificationBusy,setClassificationBusy]=useState(false);
  const busy=ownBusy || classificationBusy;
  const [selectedRows, setSelectedRows] = useState<React.Key[]>([]);
  const [batchModule, setBatchModule] = useState('');
  const [originalLine, setOriginalLine] = useState<ReviewLine | null>(null);
  const [expectedBOM, setExpectedBOM] = useState('');

  const request = useRef(0);
  const activeBook = useRef(false);
  useEffect(()=>{activeBook.current=!!book;},[book]);
  const [lockedModules,setLockedModules]=useState<Record<string,string>>({});
  const [revision,setRevision] = useState('');
  const [batchId,setBatchId] = useState(0);
  const [projects,setProjects] = useState<any[]>([]);
  const [referenceId,setReferenceId] = useState<number>();
  const [multiConfig,setMultiConfig] = useState(false);
  const [baseConfig,setBaseConfig] = useState('');
  const [draftNotice,setDraftNotice] = useState('');
  const [sheetChoices,setSheetChoices]=useState<QuoteSheetChoice[]>([]);
  const [baseReason,setBaseReason]=useState('');
  const [existingSkus,setExistingSkus]=useState<any[]>([]);
  const [expectedSkus,setExpectedSkus]=useState('');
  const [draftsOpen,setDraftsOpen]=useState(false);
  const [drafts,setDrafts]=useState<Awaited<ReturnType<typeof getQuoteReviewDraftSummaries>>>([]);
  const [showOriginal,setShowOriginal]=useState(false);
  const [skuIntent,setSkuIntent]=useState<SkuImportIntent|null>(null);
  const [baseBoms,setBaseBoms]=useState<any[]>([]);
  const [allDiffs,setAllDiffs]=useState<Record<number,any[]>>({});
  const [submitError,setSubmitError]=useState('');
  const [saveIssues,setSaveIssues]=useState<SkuBomIssue[]>([]);
  const [reviewPage,setReviewPage]=useState(1);
  const [reviewPageSize,setReviewPageSize]=useState(20);
  const pendingValidationRow=useRef<string|null>(null);
  const locateDraftIssues=useRef(false);
  const [locatedRow,setLocatedRow]=useState('');
  const [issueExport,setIssueExport]=useState<Awaited<ReturnType<typeof saveProjectFile>>|null>(null);
  const [validationFocus,setValidationFocus]=useState(0);
  const reviewForm=useRef<HTMLDivElement>(null);
  const reviewFooter=useRef<HTMLDivElement>(null);
  useEffect(()=>{setReviewPage(1);},[sheetName,onlyIssues,skuIntent?.sourceConfig]);
  useEffect(()=>{setSaveIssues([]);setIssueExport(null);},[lines,book,skuIntent?.skuId,skuIntent?.sourceConfig,baseConfig,applyBOM]);
  const readSkus=async()=>{const skus=await getSkus(projectId);const diffs=await getAllSkuDiffs(skus.map(s=>s.id));return {skus,diffs,fingerprint:skuImportFingerprint(skus,diffs)};};
  useEffect(() => { let active=true; void getProjects().then(p => {if(active)setProjects(p);}).catch(() => {});return () => {active=false;}; },[projectId]);
  const persist = async (close=false, importedBatch=batchId, target=skuIntent) => {
    if (!book) return;
    const next=await saveQuoteReviewDraft(projectId,{book,lines,selectedSheets,sheetName,supplier,terms,quoteDate,machine,differenceNote,applyBOM,multiConfig,baseConfig,quoteKind,configPrices,configurationsComplete:false,sheetChoices,baseReason,skuIntent:target,batchId:importedBatch,classificationOnly,classificationDraft,expectedBOM,expectedSkus,expectedTarget},revision);
    setRevision(next.revision);setDraftNotice(`草稿已保存 ${next.savedAt}`);
    if(close)setBook(null);
  };
  const saveDraftAndClose = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await persist(true);
    } catch (error) {
      message.error(`草稿保存失败，窗口保持打开：${String(error)}`);
    } finally {
      setBusy(false);
    }
  };
  const restore = async (draft:any,suggestions:any[]=[],referenceCode='',researchAssignments:any[]=[],relationshipSuggestions:any[]=[],suggestedBase='',intent?:SkuImportIntent,importTarget?:string,requestId?:string,openReview=true) => {
    setClassificationOnly(!!draft?.classificationOnly);setClassificationDraft(draft?.classificationDraft);
    pendingValidationRow.current=null;locateDraftIssues.current=false;setLocatedRow('');
    setRowsOpen(false);setQuoteKind(draft?.quoteKind || 'exploratory');setConfigPrices(draft?.configPrices || {});
    if(!draft?.book) throw new Error('本项目没有审核草稿，请先附加原始 Excel');
    await ensureArchitectureData();
    const boms=await getProjectBOMs(projectId);
    const skuState=await readSkus();setExistingSkus(skuState.skus);setAllDiffs(skuState.diffs);setBaseBoms(boms);setExpectedSkus(skuState.fingerprint);setSubmitError('');
    let restored=(draft.lines as ReviewLine[]).map(l=>l.suggested && !l.acknowledged && !['原报价','人工编辑','研发清单','历史板卡'].includes(l.module_origin || '') && !classifyByModule(l.raw_name) && !(l.module_origin==='已有项目参考' && !needsBoardAssignment(l.raw_name) && l.main_category!=='硬件类') ? {...l,module_name:'',module_origin:'待研发',suggested:false,ai_note:'通用/未知硬件缺少板卡归属，待研发确认'} : l);
    const locked:Record<string,string>={};
    if(draft.batchId && (!draft.skuIntent?.skuId || skuState.skus.some(s=>s.id===draft.skuIntent.skuId))){const saved=await getQuoteImportReview(draft.batchId,projectId,draft.skuIntent?.skuId);for(const r of saved.currentModules){if(r.module && r.module!==PENDING_MODULE)locked[`${r.source.sheet}:${r.source.row}`]=r.module;}restored=restored.map(l=>locked[l.review_id] ? {...l,module_name:locked[l.review_id],acknowledged:true} : l);}
    setLockedModules(locked);
    if(referenceCode){const refs=(await getProjects()).filter(p=>p.code===referenceCode);if(refs.length!==1)throw new Error('参考项目不能唯一定位，请核对项目代号');const explicit=new Set(suggestions.map(s=>`${s.sheet}:${s.row}`));restored=supplementModules(restored,referenceModuleSuggestions(restored,await getProjectBOMs(refs[0].id),refs[0].code).filter(s=>!explicit.has(`${s.sheet}:${s.row}`)),'已有项目参考').lines;}
    if(suggestions.length){const result=supplementModules(restored,suggestions);restored=result.lines;message.info(`补充 ${result.changed} 行模块建议，已分配模块保留`);}
    if(researchAssignments.length){const result=supplementModules(restored,researchAssignments,'研发清单');restored=result.lines;message.info(`按研发清单补充 ${result.changed} 行，请核对原行`);}
    const nextChoices=(draft.sheetChoices || analyzeQuoteSheets(draft.book.sheets).choices.map((c:QuoteSheetChoice)=>({...c,kind:draft.selectedSheets.includes(c.name)?'configuration':'reference',config:restored.find(l=>l.source_sheet===c.name)?.config || c.config}))).map((c:QuoteSheetChoice)=>{const advice=relationshipSuggestions.find(s=>s.sheet===c.name);return advice?{...c,kind:advice.kind,config:String(advice.config || c.config).trim(),reason:'AI 建议，提交前人工核对'}:c;});
    if(relationshipSuggestions.some(s=>!draft.book.sheets.some((w:any)=>w.name===s.sheet)))throw new Error('工作表关系建议引用了不存在的原表');
    const known=new Map(restored.map(l=>[l.review_id,l]));
    if(relationshipSuggestions.length)restored=draft.book.sheets.filter((s:any)=>nextChoices.some((c:QuoteSheetChoice)=>c.name===s.name && c.kind==='configuration')).flatMap((s:any)=>reviewSheet(s).map(l=>({... (known.get(l.review_id) || l),config:nextChoices.find((c:QuoteSheetChoice)=>c.name===s.name)!.config})));
    restored=restored.map(l=>{const s=suggestions.find(s=>s.sheet===l.source_sheet && s.row===l.source_row);return s?.config?{...l,config:String(s.config).trim()}:l;});
    let target=intent || draft.skuIntent || initialSku || null;
    const deletedTarget=!!target?.skuId && !skuState.skus.some(s=>s.id===target.skuId);
    if(deletedTarget){target={...target,skuId:undefined};message.warning('原 SKU 已删除，审核稿已保留；请重新核对后新建 SKU，原报价历史仍保留');}
    const otherTarget=!!intent && JSON.stringify([intent.skuId || intent.code,intent.replaceModules || null,intent.sourceConfig || null])!==JSON.stringify([draft.skuIntent?.skuId || draft.skuIntent?.code,draft.skuIntent?.replaceModules || null,draft.skuIntent?.sourceConfig || null]);
    target=target?{...target,sourceConfig:target.sourceConfig || restored.find(l=>l.included)?.config || ''}:null;
    const restoredSheet=restored.some(l=>l.source_sheet===draft.sheetName && (!target || l.config===target.sourceConfig))?draft.sheetName:restored.find(l=>!target || l.config===target.sourceConfig)?.source_sheet || draft.sheetName;
    setSkuIntent(target);
    setBook(openReview?draft.book:null);setLines(restored);setSelectedSheets(nextChoices.filter((c:QuoteSheetChoice)=>c.kind==='configuration').map((c:QuoteSheetChoice)=>c.name));setSheetName(restoredSheet);setSupplier(draft.supplier);setTerms(draft.terms);setQuoteDate(draft.quoteDate);setMachine(draft.machine);setDifferenceNote(draft.differenceNote);setApplyBOM(target||importTarget==='quote'?false:importTarget==='project'?true:draft.applyBOM);
    setMultiConfig(!!draft.multiConfig);setBaseConfig(draft.baseConfig || '');setBatchId(otherTarget || deletedTarget?0:draft.batchId || 0);if(otherTarget || deletedTarget)setLockedModules({});setRevision(draft.revision);setExpectedBOM(bomImportFingerprint(boms));
    if(suggestedBase)setBaseConfig(suggestedBase);
    setSheetChoices(nextChoices);setBaseReason(draft.baseReason || '已恢复审核稿，基准和工作表关系仍可修改');
    setSelectedRows([]);setOnlyIssues(true);setDraftNotice(deletedTarget?'原 SKU 已删除，已保留原稿并切换为新建 SKU；请重新核对后保存':`已恢复 ${draft.savedAt} 的草稿；最终提交仍需核对`);
    if(requestId){
      const targetSku=skuState.skus.find(sku=>sku.id===target?.skuId);
      const targetFingerprint=targetSku?skuImportFingerprint([targetSku],skuState.diffs):'new';
      const next=await saveQuoteReviewDraft(projectId,{...draft,lines:restored,sheetName:restoredSheet,selectedSheets:nextChoices.filter((c:QuoteSheetChoice)=>c.kind==='configuration').map((c:QuoteSheetChoice)=>c.name),sheetChoices:nextChoices,baseConfig:suggestedBase || draft.baseConfig || '',configurationsComplete:false,skuIntent:target,batchId:otherTarget || deletedTarget?0:draft.batchId || 0,applyBOM:target||importTarget==='quote'?false:importTarget==='project'?true:draft.applyBOM,expectedBOM:bomImportFingerprint(boms),expectedSkus:skuState.fingerprint,expectedTarget:targetFingerprint},draft.revision);
      setRevision(next.revision);notifyQuoteReviewReady(requestId);
    }
  };
  const resume = async (hash?:string, locateIssues=false) => {const seq=++request.current;setBusy(true);try{const draft=await getQuoteReviewDraft(projectId,hash);if(seq!==request.current)return;await restore(draft);locateDraftIssues.current=locateIssues;setDraftsOpen(false);}catch(e){message.error(String(e));}finally{if(seq===request.current)setBusy(false);}};
  const scopedDrafts=async()=>getQuoteReviewDraftSummaries(projectId,initialSku?.skuId);
  const openDrafts = async () => {setBusy(true);try{setDrafts(await scopedDrafts());setDraftsOpen(true);}catch(e){message.error(String(e));}finally{setBusy(false);}};
  const clearDraft = async (hash:string,expectedRevision:string) => {
    await clearQuoteReviewDraft(projectId,expectedRevision,hash);
    setDrafts(await scopedDrafts());message.success('这份工作草稿已清空，原报价仍保留');
  };
  // Invalidate pending file reads when this keyed project component unmounts.
  useEffect(() => { const counter=request; return () => { counter.current++; }; }, [projectId]);
  const open = async (file: File, suggestions: any[] = [], relationshipSuggestions: any[] = [], suggestedBase='', retainForResume=false, intent=initialSku,importTarget?:string,referenceCode='',requestId?:string,openReview=true) => {
    setClassificationOnly(false);setClassificationDraft(undefined);
    pendingValidationRow.current=null;locateDraftIssues.current=false;setLocatedRow('');
    setRowsOpen(false);setQuoteKind('exploratory');setConfigPrices({});
    const seq = ++request.current; setBusy(true);
    try {
      await ensureArchitectureData();
      const [workbook, boms, saved, skuState, quotes, suppliers, projectRows] = await Promise.all([readQuoteWorkbook(file), getProjectBOMs(projectId), getSetting('quote_import_mappings'),readSkus(),getTenderQuoteBatches(projectId),getProjectSuppliers(projectId),getProjects()]);
      const draft=await getQuoteReviewDraft(projectId,workbook.hash);
      if (seq !== request.current) return;
      await archiveExcelAttachment({name:workbook.name,sourceBase64:workbook.base64},{projectId,kind:'quote',stage:'报价原稿待人工审核'});
      if (seq !== request.current) return;
      if(draft?.book && (!draft.batchId || retainForResume || requestId || !openReview)){await restore(draft,suggestions,referenceCode,[],relationshipSuggestions,suggestedBase,intent,importTarget,requestId,openReview);return false;}
      setExistingSkus(skuState.skus);setAllDiffs(skuState.diffs);setBaseBoms(boms);setExpectedSkus(skuState.fingerprint);setSubmitError('');
      setRevision(draft?.revision || '');setBatchId(0);setLockedModules({});setMultiConfig(false);setBaseConfig('');setDraftNotice('请保存草稿，之后可以分批补模块');
      let formats: Record<string, any> = {}; try { formats = JSON.parse(saved || '{}'); } catch { /* fresh mapping */ }
      setExpectedBOM(bomImportFingerprint(boms));
      const currentSku=skuState.skus.find(s=>s.id===intent?.skuId),project=projectRows.find(p=>p.id===projectId);
      const currentSupplier=String(currentSku?.supplier_name || '').trim();
      const inferred = inferSupplierName(file.name,suppliers.map(s=>s.supplier_name)) || (currentSupplier && ![project?.name,project?.code,currentSku?.sku_name,currentSku?.sku_code].includes(currentSupplier) ? currentSupplier : ''); setSupplier(inferred);
      const previous=quotes.find(q=>q.supplierName===inferred && q.terms_confirmed);
      const initialTerms:QuoteTerms=previous ? {...previous,terms_confirmed:false,valid_until:''} : {...emptyQuoteTerms,tax_mode:'exclusive'};
      const learned=applyQuoteFormats(workbook,formats,projectId,inferred);
      workbook.sheets=learned.book.sheets;
      const analysis=analyzeQuoteSheets(workbook.sheets);
      for(const c of analysis.choices)if(c.kind==='configuration' && learned.configs.has(c.name))c.config=learned.configs.get(c.name)!;
      if(relationshipSuggestions.some(s=>!workbook.sheets.some(w=>w.name===s.sheet)))throw new Error('工作表关系建议引用了不存在的原稿工作表');
      const choices=analysis.choices.map(c=>{const suggestion=relationshipSuggestions.find(s=>s.sheet===c.name);return suggestion ? {...c,kind:suggestion.kind,config:String(suggestion.config || c.config).trim(),reason:`本地 AI 建议：${String(suggestion.note || '工作表去向需人工确认')}`} : c;});
      const chosen=choices.filter(choice=>choice.kind==='configuration');
      if(!intent && !relationshipSuggestions.length && !boms.length && skuState.skus.length===1 && skuState.skus[0].bom_state==='planned' && chosen.length===1){chosen[0].config=skuState.skus[0].sku_code;chosen[0].reason='本项目只有一个预建 SKU，原表对应此配置；可在保存前修改';}
      const configSuggested=suggestions.some(s=>s.config);
      if(configSuggested && !relationshipSuggestions.length)for(const c of choices){const configs=[...new Set(suggestions.filter(s=>s.sheet===c.name && s.config).map(s=>String(s.config).trim()))];if(configs.length){c.kind='configuration';c.config=configs[0];c.reason='本地 AI 提出逐行配置，须核对是否为完整 BOM';}}
      const initialSheets=workbook.sheets.filter(s=>choices.some(c=>c.name===s.name && c.kind==='configuration'));
      let starting:ReviewLine[] = initialSheets.flatMap(reviewSheet).map(row => {
        const suggestion=suggestions.find(s => s.sheet===row.source_sheet && s.row===row.source_row);
        const moduleAllowed=!!classifyByModule(row.raw_name);
        const config=String(suggestion?.config || choices.find(c=>c.name===row.source_sheet)?.config || '').trim();
        return suggestion ? { ...row,module_name:row.module_name || (moduleAllowed ? String(suggestion.module || '') : ''),main_category:row.main_category || String(suggestion.main_category || ''),config,suggested:true,ai_note:moduleAllowed ? String(suggestion.note || '') : '通用/未知硬件模块需原稿或研发依据，AI归属建议未采用' } : {...row,config};
      });
      if(referenceCode){const refs=projectRows.filter(p=>p.code===referenceCode);if(refs.length!==1)throw new Error('参考项目不能唯一定位，请核对项目代号');starting=supplementModules(starting,referenceModuleSuggestions(starting,await getProjectBOMs(refs[0].id),refs[0].code),'已有项目参考').lines;setReferenceId(refs[0].id);}
      const boardMatches=await verifiedBoardModules(projectId,workbook.hash,starting);
      if(boardMatches.length)starting=supplementModules(starting,boardMatches,'历史板卡').lines;
      if(seq!==request.current)return;
      const configs=[...new Set(starting.filter(l=>l.included).map(l=>l.config))],multi=configs.length>1;
      const facts=quoteHeaderFacts(workbook.sheets,choices),actualSupplier=facts.supplierConflict?'':facts.supplier || inferred;
      if(actualSupplier!==inferred)Object.assign(initialTerms,{...emptyQuoteTerms,tax_mode:'exclusive'});
      if(facts.taxMode)initialTerms.tax_mode=facts.taxMode;if(facts.currency)initialTerms.currency=facts.currency;
      setSupplier(actualSupplier);setConfigPrices(facts.prices);
      const existingBase=project?.base_config;
      const base=configs.includes(suggestedBase) ? suggestedBase : configs.includes(existingBase) ? existingBase : configs.includes(analysis.baseConfig) ? analysis.baseConfig : configs[0] || '';
      const target=intent?{...intent,sourceConfig:intent.sourceConfig || base}:null;
      const saveToBom = !target && (importTarget === 'project' || (importTarget !== 'quote' && (returnTab !== 'tender' || !!requestId)));
      setSkuIntent(target);
      setBook(openReview?workbook:null);setSheetChoices(choices);setBaseReason(analysis.reason); setSelectedSheets(initialSheets.map(s=>s.name)); setSheetName(starting.find(l=>!target || l.config===target.sourceConfig)?.source_sheet || initialSheets[0]?.name || ''); setLines(starting);
      const initialMachine=facts.prices[target?.sourceConfig || base] ?? null;
      setTerms(initialTerms); setQuoteDate(facts.date); setMachine(initialMachine); setDifferenceNote('');setShowOriginal(false);
      setApplyBOM(saveToBom); setSelectedRows([]); setOnlyIssues(true);
      setMultiConfig(multi);setBaseConfig(base);
      const onlyClassification=isClassificationWorkbook(workbook);setClassificationOnly(onlyClassification);if(onlyClassification)message.info('已识别分类补充表，只更新分类和模块；价格与数量保留');
      const next=await saveQuoteReviewDraft(projectId,{book:workbook,lines:starting,selectedSheets:initialSheets.map(s=>s.name),sheetName:initialSheets[0]?.name || '',supplier:actualSupplier,terms:initialTerms,quoteDate:facts.date,machine:initialMachine,differenceNote:'',applyBOM:saveToBom,multiConfig:multi,baseConfig:base,quoteKind:'exploratory',configPrices:facts.prices,configurationsComplete:false,sheetChoices:choices,baseReason:analysis.reason,skuIntent:target,batchId:0,classificationOnly:onlyClassification,
        expectedBOM:bomImportFingerprint(boms),expectedSkus:skuState.fingerprint,expectedTarget:currentSku?skuImportFingerprint([currentSku],skuState.diffs):'new'},draft?.revision || '');
      if(seq===request.current){setRevision(next.revision);setDraftNotice(`${retainForResume ? 'AI ' : ''}初始审核稿已保存在本机 ${next.savedAt}${previous ? '；沿用上次供应商条件候选，仍需重新核对' : ''}；修改后请保存草稿`);}
      notifyQuoteReviewReady(requestId);
    } catch (e) { message.error(`读取报价失败：${String(e)}`);notifyQuoteReviewReady(requestId,e); }
    finally { if (seq === request.current) setBusy(false); }
    return false;
  };
  useEffect(() => {
    if(!listenForAiRequests) return; // 项目页统一接收 AI 请求，避免隐藏视图重复打开。
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if(detail?.projectId===projectId && activeBook.current){const error='审核窗口已有工作稿，请先保存并关闭，再让 AI 继续补充';message.warning(error);notifyQuoteReviewReady(detail.requestId,error);delete (window as any).__costhub_pending_quote_review;return;}
      if(detail?.projectId===projectId && detail.resume){delete (window as any).__costhub_pending_quote_review;setBusy(true);void getQuoteReviewDraft(projectId,detail.hash).then(async draft => {
        await restore(draft,detail.suggestions || [],detail.referenceCode || '',detail.researchAssignments || [],detail.sheetRelationships || [],detail.baseConfig || '',detail.skuIntent,detail.importTarget,detail.requestId,detail.openReview!==false);
        locateDraftIssues.current=detail.locateIssues===true && detail.openReview!==false;
      }).catch(e=>{message.error(String(e));notifyQuoteReviewReady(detail.requestId,e);}).finally(()=>setBusy(false));return;}
      if (detail?.projectId === projectId && detail.file instanceof File) {
        delete (window as any).__costhub_pending_quote_review;
        void open(detail.file,detail.suggestions || [],detail.sheetRelationships || [],detail.baseConfig || '',!!detail.retainForResume,detail.skuIntent,detail.importTarget,detail.referenceCode || '',detail.requestId,detail.openReview!==false);
      }
    };
    window.addEventListener('costhub-quote-review-request', handler);
    const pending=(window as any).__costhub_pending_quote_review;
    if (pending?.projectId === projectId) handler(new CustomEvent('costhub-quote-review-request',{ detail:pending }));
    return () => window.removeEventListener('costhub-quote-review-request', handler);
    // File opening uses the current project; pending drafts never auto-submit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId,listenForAiRequests]);
  const sheets = useMemo(() => book?.sheets || [],[book]);
  const sheet = sheets.find(s => s.name === sheetName);
  const issues = useMemo(() => importReviewIssues(lines, sheets), [lines, sheets]);
  const reviewScope=skuIntent?lines.filter(l=>l.config===skuIntent.sourceConfig):lines;
  const unassigned=reviewScope.filter(l=>l.included && (!l.module_name?.trim() || l.module_name===PENDING_MODULE));
  const totals = reviewTotals(skuIntent?reviewScope:multiConfig ? lines.filter(l => l.config===baseConfig) : lines, machine);
  const configs=[...new Set(lines.filter(l=>l.included).map(l=>l.config).filter(Boolean))] as string[];
  const updatingSkus=configs.filter(c=>c!==baseConfig && existingSkus.some(s=>s.sku_code.trim().toLowerCase()===c.trim().toLowerCase()));
  const reconciliations=reviewReconciliation(reviewScope,sheets);
  const includedRows=reviewScope.filter(line=>line.included).length;
  const quotePriceLabel=skuIntent?.replaceModules?'本次模块报价':'整机报价';
  const priceForConfig=(config:string)=>configPrices[config] ?? (config===(skuIntent?.sourceConfig || baseConfig)?machine:null);
  const differingQuotes=reconciliations.filter(row=>{
    const price=priceForConfig(row.config);
    return typeof price==='number' && (row.reviewed.amount==null || Math.abs(price-row.reviewed.amount)>.01);
  });
  const chooseSheets=(nextChoices:QuoteSheetChoice[])=>{
    setSubmitError('');
    const names=nextChoices.filter(c=>c.kind==='configuration').map(c=>c.name);
    const priorRows=new Map(lines.map(l=>[l.review_id,l]));
    const nextLines=sheets.filter(s=>names.includes(s.name)).flatMap(s=>reviewSheet(s).map(l=>{
      const prior=priorRows.get(l.review_id),choice=nextChoices.find(c=>c.name===s.name)!;
      const unchangedConfig=sheetChoices.find(c=>c.name===s.name)?.config===choice.config;
      return {...(prior || l),config:unchangedConfig && prior?.config ? prior.config : choice.config};
    }));
    const nextConfigs=[...new Set(nextLines.filter(l=>l.included).map(l=>l.config))];
    setSheetChoices(nextChoices);setSelectedSheets(names);setLines(nextLines);setMultiConfig(nextConfigs.length>1);
    if(skuIntent && !nextConfigs.includes(skuIntent.sourceConfig || ''))setSkuIntent({...skuIntent,sourceConfig:nextConfigs[0] || ''});
    if(!nextConfigs.includes(baseConfig))setBaseConfig(nextConfigs[0] || '');
    if(!names.includes(sheetName))setSheetName(names[0] || '');
    setSelectedRows([]);
  };
  let skuPreview:any[]=[],skuError='',planIssues:SkuBomIssue[]=[];
  if(multiConfig && !skuIntent){try{skuPreview=planQuoteSkus(lines.map(line=>({...line,module_name:line.module_name || PENDING_MODULE})),baseConfig,true);}catch(e){skuError=String(e);planIssues=getSkuBomIssues(e);}}
  const chosenSku=skuIntent?.skuId?existingSkus.find(s=>s.id===skuIntent.skuId):null;
  const expectedTarget=chosenSku?skuImportFingerprint([chosenSku],{[chosenSku.id]:allDiffs[chosenSku.id] || []}):'new';
  let targetPreview:ReturnType<typeof planSkuBom>|null=null,targetError='';
  if(skuIntent){try{const imported=reviewSkuBom(reviewScope);if(!imported.length)throw new Error('请选择含有明细的来源配置');if(skuIntent.replaceModules){const check=calcSkuCost(baseBoms,allDiffs[skuIntent.skuId || 0] || [],0);if(check.issues.length)throw new Error(`SKU 原差异与基础 BOM 不匹配：${check.issues.join('；')}。请导入完整 SKU BOM 重新审核`);}targetPreview=planSkuBom(baseBoms,skuIntent.replaceModules?replaceSkuModules(effectiveSkuBom(baseBoms,allDiffs[skuIntent.skuId || 0] || []),imported,skuIntent.replaceModules):imported);}catch(e){targetError=String(e);planIssues=getSkuBomIssues(e);}}
  const validationIssues=saveIssues.length?saveIssues:planIssues;
  const validationBySource=new Map(validationIssues.filter(issue=>issue.expected?.source_sheet).map(issue=>[JSON.stringify([issue.expected!.source_sheet,issue.expected!.source_row]),issue]));
  const rowValidation=(line:ReviewLine)=>validationBySource.get(JSON.stringify([line.source_sheet,line.source_row]));
  const lineFieldErrors=(line:ReviewLine)=>({...reviewFieldErrors(issues.get(line.review_id) || []),...((applyBOM || skuIntent) && issues.get(line.review_id)?.includes('价格待补')?{unit_price:'原表缺少有效价格，请补充真实单价；零价填 0，未知不能当零价。'}:{})});
  const fieldValidation=(line:ReviewLine,field:SkuBomField)=>{const inputField=({part_name:'raw_name',part_cost:'unit_price'} as Record<string,string>)[field] || field;return rowValidation(line)?.fields.includes(field) || lineFieldErrors(line)[inputField as keyof ReturnType<typeof reviewFieldErrors>]?'error' as const:undefined;};
  const fieldHelp=(line:ReviewLine,field:keyof ReturnType<typeof reviewFieldErrors>)=>lineFieldErrors(line)[field]?<small className="costhub-field-help">{lineFieldErrors(line)[field]}</small>:null;
  const {blocking,pending}=reviewIssueRows(reviewScope,issues,applyBOM || !!skuIntent);
  const blockedRows=new Set([...blocking,...reviewScope.filter(rowValidation)]);
  const reviewQueue=[...blockedRows,...pending.filter(row=>!blockedRows.has(row))];
  const pendingRows=new Set(reviewQueue);
  const pendingBySheet=new Map<string,number>();
  for(const row of reviewQueue)pendingBySheet.set(row.source_sheet,(pendingBySheet.get(row.source_sheet) || 0)+1);
  const visible = reviewScope.filter(l => l.source_sheet === sheetName && (!onlyIssues || pendingRows.has(l) || l.review_id===editingRow));
  const firstReviewRow=reviewQueue[0];
  const issueScope={hash:book?.hash || '',projectId,revision};
  const exportIssues=async()=>{
    if(!revision || !reviewQueue.length)return;
    setBusy(true);
    try {setIssueExport(await saveProjectFile('报价疑点.xlsx',buildWorkbookBase64([{name:'报价疑点',rows:quoteIssueSheet(issueScope,reviewQueue,issues)}]),projectId));}
    catch(error){message.error(String(error));}
    finally{setBusy(false);}
  };
  const importIssues=async(file:File)=>{
    if(busy)return false;
    setBusy(true);
    try {
      const sheet=(await readQuoteWorkbook(file)).sheets.find(row=>row.name==='报价疑点');
      if(!sheet || sheet.formulaGaps.some(cell=>/^[G-J]\d+$/.test(cell)))throw new Error('请选择导出的报价疑点表；编辑列中的公式须先在 Excel 重算保存');
      const updated=applyQuoteIssueSheet(issueScope,sheet.rows,lines,new Set(reviewQueue.map(row=>row.review_id)));
      if(updated.changed)setLines(updated.lines);
      message.info(updated.changed?`报价审核稿已回填 ${updated.changed} 行，请核对总价并保存`:'报价疑点没有更改');
    }catch(error){message.error(String(error));}
    finally{setBusy(false);}
    return false;
  };
  const currentReviewIndex=reviewQueue.findIndex(row=>row.review_id===locatedRow);
  const currentReviewRow=reviewQueue[currentReviewIndex];
  const locateRow=(row:ReviewLine, filter=true)=>{
    setRowsOpen(true);setSheetName(row.source_sheet);setOnlyIssues(filter);setSelectedRows([]);
    pendingValidationRow.current=row.review_id;setLocatedRow(row.review_id);setValidationFocus(value=>value+1);
  };
  useEffect(()=>{
    if(!book || busy || !locateDraftIssues.current)return;
    locateDraftIssues.current=false;
    if(!classificationOnly && firstReviewRow)locateRow(firstReviewRow);
  },[book,busy,classificationOnly,firstReviewRow]);
  useEffect(()=>setEditingRow(''),[sheetName,onlyIssues]);
  useEffect(()=>{
    const id=pendingValidationRow.current;
    if(busy || !id || !rowsOpen)return;
    const index=visible.findIndex(row=>row.review_id===id);
    if(index<0)return;
    const page=Math.floor(index/reviewPageSize)+1;
    if(page!==reviewPage){setReviewPage(page);return;}
    const frame=requestAnimationFrame(()=>{
      const target=reviewForm.current?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(id)}"]`);
      if(!target)return;
      pendingValidationRow.current=null;
      const flags=issues.get(id) || [];
      const preferred=flags.includes('价格待补')?'unit_price'
        :flags.some(flag=>flag.startsWith('待研发补充模块') || flag.startsWith('规则/AI建议'))?'module_name':undefined;
      const invalid=target.querySelector<HTMLElement>('.ant-input-status-error:not(:disabled),.ant-input-number-status-error input:not(:disabled),.ant-select-status-error input:not(:disabled)');
      const field=invalid || (preferred ? target.querySelector<HTMLElement>(`[aria-label="${CSS.escape(`${id}-${preferred}`)}"]:not(:disabled)`) : null);
      const cell=field?.closest('td');
      (cell || target).scrollIntoView({block:'center',inline:cell?'center':'nearest'});
      (field || target).focus({preventScroll:true});
    });
    return()=>cancelAnimationFrame(frame);
  },[visible,issues,reviewPage,reviewPageSize,validationFocus,busy,rowsOpen]);
  const locateValidation=(issue:SkuBomIssue)=>{
    const row=reviewScope.find(line=>issue.expected?.source_sheet===line.source_sheet && issue.expected?.source_row===line.source_row);
    if(row)locateRow(row,false);
    else message.warning('该差异来自当前 SKU 沿用的器件，请在 SKU 器件编辑中核对。');
  };
  const saveSteps: {message:string;section:string}[]=[];
  if(!supplier.trim())saveSteps.push({message:'填写供应商',section:'supplier'});
  if(!Number.isFinite(totals.known))saveSteps.push({message:'明细金额合计超出有效数值范围，请核对数量和价格',section:'rows'});
  if(blocking.length)saveSteps.push({message:`处理 ${blocking.length} 行价格、数量或名称错误`,section:'rows'});
  if(!reviewedLines(skuIntent?reviewScope:multiConfig?lines.filter(l=>l.config===baseConfig):lines).length)saveSteps.push({message:'选择需要纳入的 BOM 明细',section:'rows'});
  if(!batchId){
    try{priceDate(quoteDate);}catch(e){saveSteps.push({message:String(e).replace(/^Error: /,''),section:'date'});}
    if(sheets.length>1){try{validateQuoteSheetChoices(sheetChoices,lines,true);}catch(e){saveSteps.push({message:String(e).replace(/^Error: /,''),section:'sheets'});}}
    if(!skuIntent && !multiConfig && configs.length>1)saveSteps.push({message:'多个配置不能合并报价，请按配置分别保存，或仅纳入同一配置工作表',section:'sheets'});
    if(skuIntent){
      if(!skuIntent.code.trim() || !skuIntent.name.trim())saveSteps.push({message:'填写目标 SKU 代号和名称',section:'target'});
      if(targetError)saveSteps.push({message:targetError.replace(/^Error: /,''),section:'target'});
    }
    if(multiConfig && applyBOM && !skuIntent){
      if(skuError)saveSteps.push({message:skuError.replace(/^Error: /,''),section:'configs'});
    }
    if((applyBOM || skuIntent) && (terms.currency!=='CNY' || terms.tax_mode!=='exclusive'))saveSteps.push({message:'更新 BOM 需要人民币未税口径；请先完成金额转换并保留依据',section:'conditions'});
    if(quoteKind==='bid' && (!applyBOM && !skuIntent || skuIntent?.replaceModules))saveSteps.push({message:'招标报价需完整整机 BOM；模块替换先选择摸底报价',section:'target'});
    if(machine!=null && (!Number.isFinite(machine) || machine<0))saveSteps.push({message:'修正无效整机报价',section:'supplier'});
    else if(machine!=null && (!totals.complete || Math.abs(totals.difference || 0)>.01) && !differenceNote.trim())saveSteps.push({message:'填写整机报价与 BOM 明细差额的口径说明',section:'difference'});
    if(differingQuotes.length && !differenceNote.trim() && !saveSteps.some(step=>step.section==='difference'))saveSteps.push({message:`${differingQuotes.map(row=>row.config).join('、')} 整机价与明细不同，请填差额口径说明`,section:'difference'});
  }
  const focusStep=(section:string)=>{
    if(section==='rows')setRowsOpen(true);
    if(section==='rows' && reviewQueue[0]){locateRow(reviewQueue[0]);return;}
    requestAnimationFrame(()=>{
      const target=reviewForm.current?.querySelector<HTMLElement>(`[data-quote-step="${section}"]`) || reviewFooter.current?.querySelector<HTMLElement>(`[data-quote-step="${section}"]`);
      let ancestor=target?.parentElement;while(ancestor){if(ancestor instanceof HTMLDetailsElement)ancestor.open=true;ancestor=ancestor.parentElement;}
      target?.scrollIntoView({block:'nearest'});
      (target?.querySelector<HTMLElement>('input:not(:disabled),textarea:not(:disabled),button:not(:disabled)') || target)?.focus({preventScroll:true});
    });
  };
  const originalRows=useMemo(() => (sheet?.rows || []).map((cells,row) => ({ row:row+1,cells:cells.map(v => String(v ?? '')).join(' | ') })),[sheet?.rows]);
  const change = (id: string, patch: Partial<ReviewLine>) => {
    if(batchId && lockedModules[id] && 'module_name' in patch)return;
    setLines(rows => rows.map(row => {
      if (row.review_id !== id) return row;
      const next = { ...row, ...patch, acknowledged: patch.acknowledged ?? false,...('module_name' in patch ? {module_origin:'人工编辑',suggested:false} : {}) };
      if ('unit_price' in patch || 'quantity' in patch) {
        next.price_state = next.unit_price == null ? 'unknown' : 'confirmed';
        next.line_total = next.unit_price == null || next.quantity == null ? null : next.unit_price * next.quantity;
      }
      if ('line_total' in patch) next.price_state = 'confirmed';
      return next;
    }));
  };
  const remap = (mapping: { row:number;map:Partial<Record<keyof typeof REVIEW_COLUMNS,number>> }) => {
    if (!sheet || !book) return;
    const nextSheet = { ...sheet, mapping };
    setBook({ ...book, sheets: sheets.map(s => s.name === sheetName ? nextSheet : s) });
    setLines(rows => [...rows.filter(l => l.source_sheet !== sheetName), ...reviewSheet(nextSheet).map(l=>({...l,config:sheetChoices.find(c=>c.name===sheetName)?.config}))]);
     setSelectedRows([]);
  };
  const submit = async () => {
    if (!book) return;
    const stop=(text:string)=>{message.warning(text);};
    if(saveSteps.length){stop(saveSteps.map(step=>step.message).join('；'));focusStep(saveSteps[0].section);return;}
    setBusy(true);setSubmitError('');setSaveIssues([]);
    try {
      if(batchId){
        const assignments=lines.filter(l=>l.included && l.module_name && l.module_name!==PENDING_MODULE).map(l=>({sheet:l.source_sheet,row:l.source_row,module:l.module_name!}));
        const count=await completeQuoteModules(projectId,batchId,book.hash,expectedBOM,assignments,skuIntent?.skuId);
        try{setExpectedBOM(bomImportFingerprint(await getProjectBOMs(projectId)));await persist(false);}catch(e){message.warning(`模块已保存，但审核稿刷新失败，请从历史原稿继续：${String(e)}`);}
        setBook(null);
        try{await onImported();}catch(e){message.warning(`模块已保存，但项目刷新失败，请重新打开项目：${String(e)}`);}
        message.success(`已补充 ${count} 行模块；价格和历史原稿保留`);return;
      }
      const input=quoteSubmissionInput(projectId,{book,lines,supplier,terms,quoteDate,machine,differenceNote,applyBOM,multiConfig,baseConfig,quoteKind,configPrices,sheetChoices,skuIntent,expectedBOM,expectedSkus,expectedTarget});
      const result=await importTenderQuoteBatch(input);
      if (result.duplicate) {const target=skuIntent&&result.skuId?{...skuIntent,skuId:result.skuId}:skuIntent;setSkuIntent(target);setBatchId(result.batchId);await persist(false,result.batchId,target);message.warning('原文件已导入，转为模块补充；不会重复写入');return;}
      setBatchId(result.batchId);
      const savedIntent=skuIntent&&result.skuId?{...skuIntent,skuId:result.skuId}:skuIntent;if(savedIntent)setSkuIntent(savedIntent);
      try{await persist(false,result.batchId,savedIntent);}catch(e){message.warning(`报价已保存，但续补草稿保存失败：${String(e)}；请勿重复导入`);}
      try { await rememberQuoteFormats(projectId,[{supplier,sheets,choices:sheetChoices}]); } catch { message.warning('报价已保存，格式映射未保存，下次需重新选择'); }
      const quoteConfig = skuIntent?.sourceConfig || baseConfig || input.lines[0]?.config;
      window.dispatchEvent(new CustomEvent('costhub-project-bom-updated', { detail:{ projectId, quoteConfig } }));
      window.dispatchEvent(new CustomEvent('costhub-open-project', { detail:{ pid:projectId,tab:result.skuId?'sku':returnTab,skuId:result.skuId } }));
      setBook(null);
      try { await onImported(); } catch(e) { message.warning(`报价已保存，刷新失败，请重新打开项目：${String(e)}`); }
      message.success(skuIntent?`${skuIntent.code} 的 SKU BOM 与差异已保存；原文件和审核历史可追溯`:applyBOM ? '报价原稿与项目 BOM 已保存；完整报价已生成历史轮次' : '审核报价已保存，项目 BOM 保持原样');
    } catch (e) { setSubmitError(String(e));setSaveIssues(getSkuBomIssues(e));message.error(getSkuBomIssues(e).length?'保存校验未通过，本次已回滚，请查看高亮的差异明细。':`提交失败，审核稿保留：${String(e)}`);focusStep('error'); }
    finally { setBusy(false); }
  };
  return <>
    <Space wrap className="quote-import-entry">
      <Upload accept=".xlsx,.xls" showUploadList={false} beforeUpload={file => open(file as File)} disabled={busy}><Button type={compact ? 'primary' : 'default'} icon={<UploadOutlined />} loading={busy}>{initialSku ? initialSku.replaceModules?'导入模块 BOM':'导入完整 SKU BOM':returnTab === 'tender' ? '导入比价报价' : compact ? '导入报价' : '导入并审核报价'}</Button></Upload>
      {showDrafts && <><Button disabled={busy} onClick={()=>void openDrafts()}>{initialSku ? '当前 SKU 草稿' : compact ? '审核草稿' : '继续报价审核 / 补模块'}</Button><BomUndoButton projectId={projectId} skuId={initialSku?.skuId} onUndone={onImported} /></>}
    </Space>
    <Modal className="quote-import-modal" title="本项目报价草稿" open={draftsOpen} footer={null} onCancel={()=>setDraftsOpen(false)} width={880}>
      <p>每份供应商原稿独立保存，可同时进行多家、多轮报价审核。</p>
      <Table size="small" rowKey="hash" dataSource={drafts} pagination={{pageSize:8}} scroll={{x:720}} columns={[
        {title:'供应商 / 原文件',render:(_:unknown,d:any)=><div><strong>{d.supplier || '供应商待核对'}</strong><div>{d.fileName}</div></div>},
        {title:'报价日期 / 配置',render:(_:unknown,d:any)=><div>{d.quoteDate || '报价日期待核对'}<div>{d.configs.map((c:string)=>c || '原稿未命名配置').join('、') || '配置待核对'}</div></div>},
        {title:'当前状态',render:(_:unknown,d:any)=>d.classificationOnly?'仅补分类／模块 · 待继续':<div>
          <span>{d.batchId ? '已入库' : '待审核'} · 待研发 {d.pendingModuleRows} 行</span>
          {d.unconfirmedIssueRows>0 && <div><Button type="link" size="small" className="quote-review-count-link" loading={busy} onClick={()=>void resume(d.hash,true)}>定位 {d.unconfirmedIssueRows} 行待核对</Button></div>}
        </div>},
        {title:'保存时间',dataIndex:'savedAt'},
        {title:'操作',render:(_:unknown,d:any)=><Space><Button type="link" loading={busy} onClick={()=>void resume(d.hash)}>{d.batchId ? '补模块 / 查看' : '继续审核'}</Button><Popconfirm title="清空这份草稿？已入库报价、原稿与 BOM 保留。" onConfirm={()=>clearDraft(d.hash,d.revision).catch(e=>message.error(String(e)))}><Button type="text" danger disabled={busy}>清空</Button></Popconfirm></Space>},
      ]} locale={{emptyText:'尚无草稿，直接导入供应商 Excel 即可'}} />
    </Modal>
    <Modal className="quote-import-modal workflow-dialog" title={batchId ? '补充 BOM 模块' : '导入报价与 BOM'} open={!!book} width="95vw" onCancel={() => void saveDraftAndClose()} onOk={()=>void submit()} confirmLoading={busy} cancelButtonProps={{disabled:busy}} okButtonProps={{disabled:busy}} okText={batchId ? '保存模块' : quoteKind==='bid'?'总数无误，作为招标价保存':skuIntent?'总数无误，保存 SKU':applyBOM ? '总数无误，保存 BOM' : '总数无误，保存报价'} cancelText="保存草稿，稍后继续" destroyOnHidden footer={(_, {OkBtn,CancelBtn})=>classificationOnly ? null : book && <div ref={reviewFooter} className="quote-review-submit" aria-label="保存前检查">
      <div className="quote-review-save-status" role="status"><strong>{busy?'正在处理本次报价…':saveSteps.length?`还需处理：${saveSteps[0].message}`:submitError?`保存未完成：${submitError}`:'数量与金额已列出，核对后保存即可'}</strong>{!!saveSteps.length && (saveSteps[0].section!=='rows' || !reviewQueue.length) && <Button size="small" onClick={()=>focusStep(saveSteps[0].section)}>定位问题</Button>}{!saveSteps.length && !!submitError && <Button size="small" onClick={()=>focusStep('error')}>查看失败原因</Button>}</div>
      {!!saveSteps.length && <details className="quote-review-save-steps"><summary>查看全部保存条件</summary><ul>{saveSteps.map((step,i)=><li key={i}><Button type="link" size="small" onClick={()=>focusStep(step.section)}>{step.message}</Button></li>)}</ul></details>}
      {reviewQueue.length>0 && <div className="quote-review-jump" aria-label="待核对明细定位">
        <Button size="small" disabled={busy} onClick={()=>locateRow(reviewQueue[0])}>定位 {reviewQueue.length} 行待核对</Button>
        <small>{blockedRows.size} 行需修正 · {reviewQueue.length-blockedRows.size} 行提示</small>
        {locatedRow && (reviewQueue.length>1 || currentReviewIndex<0) && <Button type="link" size="small" disabled={busy} onClick={()=>locateRow(reviewQueue[(currentReviewIndex+1)%reviewQueue.length])}>下一处</Button>}
        {currentReviewRow && <small>{currentReviewRow.source_sheet} · 第 {currentReviewRow.source_row} 行{currentReviewRow.raw_name?` · ${currentReviewRow.raw_name}`:''}</small>}
      </div>}
      <div className="quote-review-submit-actions"><CancelBtn /><OkBtn /></div>
    </div>}>
      {book && <div ref={reviewForm} className="quote-import-review">
        {(returnTab !== 'tender' || classificationOnly) && <Segmented disabled={busy} aria-label="本次导入方式" value={classificationOnly?'classification':'quote'} options={[{value:'quote',label:'完整报价／BOM 更新'},{value:'classification',label:'仅补分类／模块'}]} onChange={value=>setClassificationOnly(value==='classification')} />}
        {classificationOnly ? <>
          <details style={{margin:'12px 0'}}><summary>分类列映射（只需对应大类、子类或模块）</summary><Select disabled={busy} aria-label="分类工作表" value={sheetName} onChange={setSheetName} options={sheets.map(s=>({value:s.name,label:s.name}))} />{sheet && <Space wrap>{(['mainCategory','subCategory','module'] as const).map(key=><label key={key}>{REVIEW_COLUMNS[key]}<Select disabled={busy} aria-label={REVIEW_COLUMNS[key]+'分类映射'} allowClear value={sheet.mapping.map[key]} options={(sheet.rows[sheet.mapping.row] || []).map((v,i)=>({value:i,label:String(v || '空列')}))} onChange={column=>{const map={...sheet.mapping.map};if(column==null)delete map[key];else map[key]=column;remap({...sheet.mapping,map});}} style={{minWidth:160}} /></label>)}</Space>}</details>
          <BomClassificationReview projectId={projectId} skuId={skuIntent?.skuId || initialSku?.skuId} book={book} lines={lines} draft={classificationDraft} onDraftChange={setClassificationDraft} onSaved={onImported} onSavingChange={setClassificationBusy} onCompleted={async()=>{await clearQuoteReviewDraft(projectId,revision,book.hash);setBook(null);}} />
        </> : <>

        <div className="quote-import-heading">
          <div><strong>{projects.find(p=>p.id===projectId)?.name || projectId}</strong><small>{book.name}</small></div>
          {!batchId && (applyBOM || skuIntent) && <Segmented aria-label="报价用途" value={quoteKind}
            options={[{value:'exploratory',label:'摸底报价'},{value:'bid',label:'招标报价',disabled:!!skuIntent?.replaceModules}]}
            onChange={value=>setQuoteKind(value as 'exploratory'|'bid')} />}
        </div>
        <Space wrap className="quote-import-destination">
          <label data-quote-step="supplier">供应商 <SupplierNameInput status={supplier.trim() ? undefined : 'error'}
            disabled={!!batchId} ariaLabel="审核供应商" value={supplier} onChange={setSupplier} style={{width:240}} /></label>
          <label data-quote-step="date">报价日期 <Input placeholder="未知可留空" disabled={!!batchId}
            type="date" aria-label="导入整机报价日期" value={quoteDate} onChange={event => setQuoteDate(event.target.value)} /></label>
          {!batchId && <>
            <label>保存到 <Select aria-label="BOM 导入目标"
              value={skuIntent ? skuIntent.replaceModules ? 'modules' : 'sku' : applyBOM ? 'project' : 'quote'}
              options={[
                { value:'quote', label:'仅保存报价' }, { value:'project', label:'父项目基础 BOM / 多配置' },
                { value:'sku', label:'一个 SKU 的完整 BOM' }, { value:'modules', label:'替换 SKU 的指定模块' },
              ]}
              onChange={value => {
                setSubmitError('');
                setApplyBOM(value === 'project');
                if (value === 'quote' || value === 'modules') setQuoteKind('exploratory');
                setSkuIntent(value === 'sku' || value === 'modules'
                  ? { ...(skuIntent || {code:'',name:'',sourceConfig:configs[0] || ''}), replaceModules:value==='modules' ? skuIntent?.replaceModules || [] : undefined }
                  : null);
              }} /></label>
            {!applyBOM && !skuIntent && configs.length === 1 && <label>比价配置 <Select aria-label="比价配置"
              value={configs[0]} options={[...new Set([configs[0], projects.find(p => p.id === projectId)?.base_config || '基础配置',
                ...existingSkus.map(s => s.sku_code)])].map(value => ({ value, label:value }))}
              onChange={config => chooseSheets(sheetChoices.map(choice => choice.kind === 'configuration' ? { ...choice, config } : choice))} /></label>}
          </>}
        </Space>
        <p className="quote-review-note">{batchId?'只补模块，价格保持原值':quoteKind==='bid'?'保存后成为本配置当前正式报价；再次导入招标报价将替代当前版，旧版保留。':(applyBOM || skuIntent)?'保留摸底原稿和本次 BOM，用于成本讨论。':'保存原表和报价，供当前项目比价。'}</p>
        <details className="quote-review-note"><summary>草稿与待研发情况</summary><p role="status">{draftNotice}</p>{unassigned.length>0 && <Button type="link" size="small" onClick={()=>locateRow(unassigned[0],false)}>查看待研发 {unassigned.length} 行</Button>}</details>
        {(submitError || validationIssues.length>0) && <div data-quote-step="error" tabIndex={-1}>{validationIssues.length?<SkuBomValidationIssues issues={validationIssues} onLocate={locateValidation} />:<Alert role="alert" type="error" showIcon closable onClose={()=>setSubmitError('')} message="本次尚未保存，请按提示处理" description={submitError} />}</div>}
        <section className="quote-review-final" aria-label="本次保存摘要" data-quote-step="reconciliation">
          <div className="quote-reconciliation-heading">
            <h3>数量与总价对账</h3>
            <small>{reconciliations.length} 个配置 · 纳入 {includedRows} 行 · {terms.currency}</small>
          </div>
          <Table className="quote-reconciliation-table" aria-label="BOM 原表与导入对账" size="small" rowKey="config" pagination={false} dataSource={reconciliations} columns={[
            {title:'配置与去向',render:(_,r)=><><strong>{r.config}</strong><small className="project-config-source">{!applyBOM && !skuIntent?'报价历史':skuIntent?`SKU · ${skuIntent.code || '待指定'}`:r.config===baseConfig || !multiConfig?'基础配置':'SKU'}</small></>},
            {title:'原表行数 → 纳入',render:(_,r)=><>{r.original.rows} → <strong>{r.reviewed.rows}</strong><small className="project-config-source">{r.matches?'与原表一致':'有调整或待核对'}</small></>},
            {title:'明细合计',render:(_,r)=>{
              if(r.reviewed.amount!=null)return <strong>{formatMoney(r.reviewed.amount)}</strong>;
              const isAmountIssue=(line:ReviewLine)=>line.included && (line.config || '基础配置')===r.config && issues.get(line.review_id)?.some(flag=>['价格待补','价格/小计冲突','数量无效'].includes(flag));
              const row=reviewQueue.find(isAmountIssue) || reviewScope.find(isAmountIssue);
              return <>{row?<Button type="link" size="small" className="quote-review-count-link" disabled={busy} aria-label={`定位 ${r.config} 金额疑点`} onClick={()=>locateRow(row,pendingRows.has(row))}>定位金额疑点</Button>
                :<span className="costhub-field-help">明细金额待核对</span>}<small className="project-config-source">已知部分 {formatMoney(r.reviewed.known)}</small></>;
            }},
            {title:quotePriceLabel,render:(_,r)=>{
              const explicit=priceForConfig(r.config);
              const requiresNote=explicit!=null && (r.reviewed.amount==null || Math.abs(explicit-r.reviewed.amount)>.01);
              return <div>
                <InputNumber aria-label={`${r.config} ${quotePriceLabel}`} disabled={!!batchId} min={0} value={explicit}
                  placeholder={r.reviewed.amount==null?'待核对':formatMoney(r.reviewed.amount)} onChange={value=>{
                    setConfigPrices(prior=>{const next={...prior};if(value==null)delete next[r.config];else next[r.config]=value;return next;});
                    if(r.config===(skuIntent?.sourceConfig || baseConfig))setMachine(value);
                  }} />
                <small className={requiresNote && !differenceNote.trim()?'costhub-field-help project-config-source':'project-config-source'}>{explicit==null
                  ? r.reviewed.amount==null?'报价待核对':'按明细计价'
                  : r.reviewed.amount==null?'差额待核对':`报价与明细差额 ${formatMoney(explicit-r.reviewed.amount)}`}</small>
              </div>;
            }},
          ]} />
          <details>
            <summary>查看原表用量、金额与平台分摊</summary>
            <Table size="small" aria-label="原表和核算明细" rowKey="config" pagination={false} scroll={{x:620}} dataSource={reconciliations} columns={[
              {title:'配置 / 工作表',render:(_,r)=><>{r.config}<small className="project-config-source">{r.sourceSheets.join('、')}</small></>},
              {title:'原表 → 纳入单台用量',render:(_,r)=>`${r.original.quantity ?? '未知'} → ${r.reviewed.quantity ?? '未知'}`},
              {title:'原表 → 明细金额',render:(_,r)=>`${r.original.amount==null?'缺价':formatMoney(r.original.amount)} → ${r.reviewed.amount==null?'缺价':formatMoney(r.reviewed.amount)}`},
              {title:skuIntent?.replaceModules?'本次模块费用含分摊':'含平台分摊费的核算',render:(_,r)=>r.reviewed.bomAmount==null?'待核对':formatMoney(r.reviewed.bomAmount*(1+(projects.find(p=>p.id===projectId)?.platform_fee_rate || 0)/100))},
            ]} />
          </details>
          {sheetChoices.some(choice=>choice.kind!=='configuration') && <small>{sheetChoices.filter(choice=>choice.kind!=='configuration').map(choice=>`${choice.name} · ${choice.kind==='pending'?'去向待确认':'留存原稿'}`).join('，')}</small>}
        </section>
        {!batchId && <div data-quote-step="conditions" tabIndex={-1}><Space wrap><label>币种<Select aria-label="报价币种" value={terms.currency} options={['CNY','USD','EUR','JPY','HKD'].map(value=>({value,label:value}))} onChange={currency=>setTerms({...terms,currency,terms_confirmed:false})} /></label><label>税费<Select aria-label="报价税费" status={terms.tax_mode!=='exclusive' && (applyBOM || skuIntent)?'error':undefined} value={terms.tax_mode} options={[{value:'exclusive',label:'未税'},{value:'inclusive',label:'含税（须转换）'},{value:'unknown',label:'未知'}]} onChange={tax_mode=>setTerms({...terms,tax_mode,terms_confirmed:false})} /></label><span>入库核算采用人民币未税口径。</span></Space><details><summary>报价方式、运费和其他条件</summary><TenderQuoteTermsFields showBasis={false} showConfirmation={false} value={terms} onChange={value=>{setTerms(value);}} /></details></div>}

        {(machine!=null && (!totals.complete || Math.abs(totals.difference || 0)>.01) || differingQuotes.length>0 || !!differenceNote) && <label data-quote-step="difference"><Input.TextArea status={!differenceNote.trim()?'error':undefined} aria-label="整机差额说明" rows={2} value={differenceNote} onChange={e => {setDifferenceNote(e.target.value);}} placeholder="整机价与 BOM 不一致：填写费用包含关系或口径依据" /></label>}
        <details className="quote-import-config-options" open={!!skuIntent || sheetChoices.some(choice=>choice.kind==='pending')} aria-label="确认项目与配置"><summary>{skuIntent ? '目标 SKU 与工作表' : '配置与工作表设置'}</summary>
        {!batchId && <section className="quote-sheet-review" aria-label="导入目标" data-quote-step="target">
          <Space wrap>
            <Button disabled={busy} onClick={async()=>{try{const [boms,state]=await Promise.all([getProjectBOMs(projectId),readSkus()]);setBaseBoms(boms);setExpectedBOM(bomImportFingerprint(boms));setExistingSkus(state.skus);setAllDiffs(state.diffs);setExpectedSkus(state.fingerprint);setSubmitError('');message.info('已保留审核稿编辑，并重新读取当前基础和 SKU；请重新核对差异');}catch(e){setSubmitError(String(e));}}}>刷新比较依据</Button>
          </Space>
          {skuIntent && <>
            <Space wrap><label>目标 SKU<Select aria-label="目标 SKU" value={skuIntent.skuId || 'new'} options={[{value:'new',label:'新建 SKU'},...existingSkus.map(s=>({value:s.id,label:`${s.sku_code} · ${s.sku_name}`}))]} onChange={id=>{const selected=existingSkus.find(s=>s.id===id);setSkuIntent({...skuIntent,skuId:selected?.id,code:selected?.sku_code || '',name:selected?.sku_name || selected?.sku_code || '',});}} /></label><label>SKU 代号<Input aria-label="目标 SKU 代号" value={skuIntent.code} onChange={e=>{setSkuIntent({...skuIntent,code:e.target.value});}} /></label><label>SKU 名称<Input aria-label="目标 SKU 名称" value={skuIntent.name} onChange={e=>{setSkuIntent({...skuIntent,name:e.target.value});}} /></label><label>来源配置<Select aria-label="SKU 来源配置" value={skuIntent.sourceConfig || undefined} options={configs.map(value=>({value,label:value}))} onChange={value=>{setSkuIntent({...skuIntent,sourceConfig:value});const first=lines.find(l=>l.config===value);if(first)setSheetName(first.source_sheet);}} /></label></Space>
            <p>原工作表名和来源配置保留原样；目标 SKU 的代号、名称可单独填写，不要求与 sheet 同名。同料分行逐行计入用量和成本，保留原行；程序比较整组变化，疑点仍须人工核对。</p>
            {skuIntent.replaceModules && <label>完全替换的模块<Select aria-label="SKU 替换模块" mode="tags" value={skuIntent.replaceModules} options={[...new Set([...effectiveSkuBom(baseBoms,allDiffs[skuIntent.skuId || 0] || []).map(b=>b.module_name),...reviewScope.map(l=>l.module_name)].filter(Boolean))].map(value=>({value,label:value}))} onChange={value=>{setSkuIntent({...skuIntent,replaceModules:value});}} style={{minWidth:240,maxWidth:'100%'}} /></label>}
            <p>{skuIntent.replaceModules?'所选模块以本次纳入行完全替换，其他模块沿用当前 SKU。可直接输入新增模块名。':'本次纳入行作为完整 SKU BOM：未出现的父项目器件标记移除，重复部分继承，差异保存为最新配置。'}</p>
            {targetError?<Alert type="warning" showIcon message={targetError} />:targetPreview && <><strong>共同器件 {targetPreview.common} 项 · 差异 {targetPreview.diffs.length} 项 · SKU 整机成本 ¥{formatMoney((targetPreview.total*(1+(projects.find(p=>p.id===projectId)?.platform_fee_rate || 0)/100)))}（含平台分摊）</strong><details><summary>查看新增、移除和变化</summary><Table aria-label="SKU 导入差异" size="small" rowKey={(_,i)=>String(i)} dataSource={targetPreview.diffs} pagination={{pageSize:8}} scroll={{x:650}} columns={[{title:'差异',dataIndex:'diff_type',render:(v:string)=>({add:'新增',remove:'移除',replace:'变化'}[v])},{title:'模块',dataIndex:'module_name'},{title:'器件',dataIndex:'part_name'},{title:'具体差异',render:(_:unknown,d:any)=>skuDiffChanges(baseBoms,d)},{title:'最新数量 / 单价',render:(_:unknown,d:any)=>d.diff_type==='remove'?'—':`${d.quantity} / ¥${d.unit_cost}`}]} /></details></>}
          </>}
        </section>}
        {!batchId && sheets.length>1 && <details className="quote-sheet-review" open={sheetChoices.some(choice=>choice.kind==='pending')} aria-label="工作表关系审核" data-quote-step="sheets">
          <summary>识别为 {configs.length} 个配置 · 查看或修改工作表归属</summary>
          <Table size="small" pagination={false} rowKey="name" scroll={{x:850}} dataSource={sheetChoices} columns={[
            {title:'原工作表',width:190,render:(_:unknown,c:QuoteSheetChoice)=><Checkbox aria-label={c.name} checked={c.kind==='configuration'} onChange={e=>chooseSheets(sheetChoices.map(s=>s.name===c.name?{...s,kind:e.target.checked?'configuration':'reference'}:s))}>{c.name}</Checkbox>},
            {title:'本次去向',width:145,render:(_:unknown,c:QuoteSheetChoice)=><Select aria-label={`${c.name}-工作表去向`} value={c.kind} options={[{value:'configuration',label:'本次配置'},{value:'history',label:'历史版本'},{value:'reference',label:'仅留原稿'},{value:'pending',label:'待判定'}]} onChange={kind=>chooseSheets(sheetChoices.map(s=>s.name===c.name?{...s,kind}:s))} />},
            {title:skuIntent?'来源配置':'配置 / SKU 代号',width:170,render:(_:unknown,c:QuoteSheetChoice)=><Input aria-label={`${c.name}-配置代号`} disabled={c.kind!=='configuration'} value={c.config} onChange={e=>chooseSheets(sheetChoices.map(s=>s.name===c.name?{...s,config:e.target.value}:s))} />},
            {title:'版本',width:70,dataIndex:'version'},
            {title:'明细成本',width:110,render:(_:unknown,c:QuoteSheetChoice)=>c.total==null?'缺价待核对':formatMoney(c.total)},
            {title:'识别依据 / 待核对',dataIndex:'reason'},
          ]} />
          <p>各配置分别对账；历史表与参考资料只保留原稿。待判定的工作表需要先指定去向。</p>
        </details>}
        {!batchId && !skuIntent && <>
          {applyBOM && configs.length===1 && existingSkus.length>0 && <label>这份单配置报价对应<Select aria-label="单配置对应 SKU" value={configs[0]} options={[...new Set([configs[0],...existingSkus.map(s=>s.sku_code)])].map(value=>({value,label:existingSkus.some(s=>s.sku_code===value)?`SKU · ${value}`:`基础配置 · ${value}`}))} onChange={config=>chooseSheets(sheetChoices.map(choice=>choice.kind==='configuration'?{...choice,config}:choice))} /></label>}
          {configs.length>1 && <div data-quote-step="sheets"><Checkbox checked={multiConfig} onChange={e=>{const enabled=e.target.checked;setMultiConfig(enabled);setLines(rows=>rows.map(l=>({...l,config:l.config || l.source_sheet})));if(enabled && !configs.includes(baseConfig))setBaseConfig(configs[0] || selectedSheets[0]);}}>按 {configs.length} 个完整配置分别保存</Checkbox></div>}
          {multiConfig && <div className="quote-sku-preview" data-quote-step="configs">
            <label>{applyBOM ? '基础配置' : '本批主配置'}<Select aria-label="基准配置" value={baseConfig || undefined} options={configs.map(value=>({value,label:value}))} onChange={v=>{setBaseConfig(v);setMachine(configPrices[v] ?? null);}} /></label>
{applyBOM ? <><p>按完整单台 BOM 保存；缺失器件视为该配置不包含。仅列变化的差异表需先补全，或选择替换指定模块。</p>
            {skuError ? <p role="status">{skuError}</p> : <details><summary>配置差异 · {skuPreview.length} 个 SKU · {baseReason}</summary><Table size="small" pagination={false} rowKey="code" dataSource={skuPreview} columns={[{title:'子项目 SKU',dataIndex:'code'},{title:'本次操作',render:(_:unknown,r:any)=>existingSkus.some(s=>s.sku_code.trim().toLowerCase()===r.code.toLowerCase())?'更新已有 SKU':'新建 SKU'},{title:'差异条数',render:(_:unknown,r:any)=>r.diffs.length},{title:'独立 BOM 成本',render:(_:unknown,r:any)=>formatMoney(r.total)},{title:'差异审核',render:(_:unknown,r:any)=><details><summary>查看替换 / 新增 / 移除</summary>{r.diffs.map((d:any,i:number)=><p key={i}>{({add:'新增',remove:'移除',replace:'替换'} as Record<string,string>)[d.diff_type]} · {d.module_name} / {d.part_name} {d.part_model} → {d.new_model || d.part_model} {d.new_specs} · 数量 {d.quantity} · 单价 {d.unit_cost}</p>)}</details>}]} /></details>}
            {!!updatingSkus.length && applyBOM && <Tag color="blue">本次更新已有 SKU：{updatingSkus.join('、')}</Tag>}
            {!!existingSkus.length && <p className="quote-review-note">未纳入的 SKU 保留原 BOM；空配置仍待录入。程序重新生成相对新基准的差异并校验，不能唯一对应时会定位问题。</p>}</>
              : <p>每个配置保留独立报价，导入后可在比价矩阵中切换。</p>}
          </div>}
        </>}
        </details>
        <section aria-label="检查变化与疑点">
        {!!batchId && <Alert type="info" showIcon message="本次只补尚未分配的模块，不重导 BOM、不改价格、不覆盖已分模块；审核原稿与历史轮次保留。" />}
        <QuoteReviewChanges key={`${projectId}:${book.hash}`} projectId={projectId} hash={book.hash} batchId={batchId} supplier={supplier} lines={lines} terms={terms} baseConfig={baseConfig} quoteDate={quoteDate} quantityConfirmed={true} />
        <details><summary>补模块 · 参考历史项目或研发清单</summary><Space wrap><Button disabled={busy} onClick={()=>void persist().then(()=>message.success('草稿已保存')).catch(e=>message.error(String(e)))}>保存草稿</Button><Select aria-label="参考模块项目" placeholder="选择参考项目" value={referenceId} options={projects.map(p=>({value:p.id,label:`${p.code} · ${p.name}`}))} onChange={setReferenceId} style={{width:220}} /><Button disabled={!referenceId || busy} onClick={async()=>{try{const p=projects.find(p=>p.id===referenceId);const suggestions=referenceModuleSuggestions(lines,await getProjectBOMs(referenceId!),p.code);const result=supplementModules(lines,suggestions,'已有项目参考');setLines(result.lines);message.info(`建议 ${result.changed} 行；通用硬件电子料未凭型号自动归板`);}catch(e){message.error(String(e));}}}>参考项目补模块建议</Button><Button onClick={()=>{const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(moduleAssignmentSheet(lines,book.hash)),'研发分模块');XLSX.writeFile(wb,'待研发分模块.xlsx');}}>导出待研发清单</Button><Upload accept=".xlsx,.xls" showUploadList={false} beforeUpload={async file=>{try{const source=await readQuoteWorkbook(file as File);const assignments=source.sheets.flatMap(s=>readModuleAssignments(s.rows,lines,book.hash));await archiveExcelAttachment({name:source.name,sourceBase64:source.base64},{projectId,kind:'research',stage:'研发续补待人工审核'});const result=supplementModules(lines,assignments,'研发清单');setLines(result.lines);message.success(`研发清单补充 ${result.changed} 行，请核对确认`);}catch(e){message.error(String(e));}return false;}}><Button disabled={busy}>导入部分研发归属</Button></Upload></Space></details>
        <details open={rowsOpen || blocking.length>0 || !!validationIssues.length} onToggle={e=>setRowsOpen(e.currentTarget.open)}><summary>器件明细与列映射 · {reviewScope.filter(l=>l.included).length} 行{blocking.length?` · ${blocking.length} 行需修正`:''}</summary>
        <Space wrap><span>查看纳入的工作表</span><Select aria-label="当前审核工作表" value={sheetName || undefined} options={selectedSheets.filter(value=>!skuIntent || reviewScope.some(l=>l.source_sheet===value)).map(value => ({ value, label:pendingBySheet.has(value)?`${value} · ${pendingBySheet.get(value)} 行待核对`:value }))} onChange={name => { setSheetName(name); setSelectedRows([]); }} /></Space>
        {!batchId && !!reviewQueue.length && <Space wrap>
          <Button size="small" disabled={busy || !revision} onClick={()=>void exportIssues()}>导出疑点 Excel</Button>
          <Upload accept=".xlsx" showUploadList={false} beforeUpload={importIssues}><Button size="small" disabled={busy || !revision}>回填疑点 Excel</Button></Upload>
        </Space>}
        {issueExport && <GeneratedFileCard file={issueExport}/>}
        {sheet && !batchId && <details><summary>调整列映射（修改后重新识别本工作表，覆盖尚未提交的编辑）</summary><Space wrap><label>表头行<InputNumber min={1} max={sheet.rows.length} value={sheet.mapping.row + 1} onChange={v => v && remap({ ...sheet.mapping, row:v - 1 })} /></label>{Object.entries(REVIEW_COLUMNS).map(([key,label]) => <label key={key}>{label}<Select allowClear aria-label={`${label}列映射`} value={sheet.mapping.map[key as keyof typeof REVIEW_COLUMNS]} options={(sheet.rows[sheet.mapping.row] || []).map((v,i) => ({ value:i, label:`${i + 1}: ${String(v || '空列')}` }))} onChange={col => { const map = { ...sheet.mapping.map }; if (col == null) delete map[key as keyof typeof map]; else map[key as keyof typeof map] = col; remap({ ...sheet.mapping, map }); }} /></label>)}</Space></details>}
        <Space wrap><Checkbox checked={onlyIssues} onChange={e => setOnlyIssues(e.target.checked)}>只看疑点</Checkbox><Input aria-label="批量模块" value={batchModule} onChange={e => setBatchModule(e.target.value)} placeholder="给选中行填模块" /><Button disabled={!selectedRows.length || !batchModule.trim()} onClick={() => { setLines(rows => rows.map(r => selectedRows.includes(r.review_id) && !lockedModules[r.review_id] ? { ...r, module_name:batchModule.trim(), acknowledged:false,suggested:false,module_origin:'人工编辑' } : r));  }}>批量设模块</Button><Button onClick={()=>{setLines(rows=>rows.map(r=>r.included && !r.module_name ? {...r,module_name:PENDING_MODULE,acknowledged:false,module_origin:'待研发'} : r));}}>未分模块标记待研发</Button></Space>
        <Button type="text" onClick={()=>setShowOriginal(v=>!v)}>{showOriginal ? '收起原始工作表' : '查看原始工作表'}</Button>
        <div className={showOriginal ? 'quote-import-columns' : 'quote-import-review-main'}>{showOriginal && <div><strong>原始工作表（原列顺序）</strong><Table size="small" rowKey="row" dataSource={originalRows} pagination={{ pageSize:20 }} scroll={{ x:450 }} columns={[{ title:'原行',dataIndex:'row',width:60 },{ title:'原单元格',dataIndex:'cells' }]} /></div>}<div data-quote-step="rows" tabIndex={-1}><strong>可编辑审核稿 · 排除 {lines.filter(l => l.source_sheet===sheetName && !l.included).length} 行，取消“只看疑点”可核对</strong>
        {blocking.length>0 && <div className="costhub-error-locator"><span className="costhub-field-help">{blocking.length} 行存在错误，请修改高亮字段后保存。</span></div>}
        <Table size="small" aria-label="报价审核明细" rowKey="review_id" onRow={row=>({tabIndex:-1,onFocus:()=>setEditingRow(row.review_id),onBlur:event=>{if(!event.currentTarget.contains(event.relatedTarget as Node|null))setEditingRow('');}})}
          rowClassName={row=>[
            blockedRows.has(row)?'costhub-row-error':pendingRows.has(row)?'quote-review-line-warning':'',
            rowValidation(row)?'sku-bom-validation-row':'',row.review_id===locatedRow?'quote-review-line-located':''
          ].filter(Boolean).join(' ')} dataSource={visible} pagination={{ current:reviewPage, pageSize:reviewPageSize, showSizeChanger:true, onChange:(page,size)=>{setReviewPage(page);setReviewPageSize(size);} }} scroll={{ x:1500 }} rowSelection={{ selectedRowKeys:selectedRows, onChange:setSelectedRows }} columns={[
          { title:'纳入', width:65, fixed:'left', render:(_:unknown,r:ReviewLine) => <Checkbox disabled={!!batchId} aria-label={`纳入${r.source_sheet}第${r.source_row}行`} checked={r.included} onChange={e => change(r.review_id,{ included:e.target.checked })} /> },
          { title:'提示 / 错误', width:235, fixed:'left', render:(_:unknown,r:ReviewLine) => <div className="quote-review-row-issues">{rowValidation(r) && <Tag color="error">SKU 校验差异</Tag>}{(issues.get(r.review_id) || []).map(x => <Tag key={x}>{x}</Tag>)}{r.ai_note && <small>归类依据 {r.ai_note}</small>}</div> },
          { title:'来源', width:100, render:(_:unknown,r:ReviewLine) => <Button type="link" onClick={() => setOriginalLine(r)}>{r.source_sheet} · {r.source_row}</Button> },
          ...(multiConfig ? [{title:skuIntent?'来源配置':'配置 / SKU',width:150,render:(_:unknown,r:ReviewLine)=><Input disabled={!!batchId} aria-label={`${r.review_id}-config`} value={r.config || ''} onChange={e=>{change(r.review_id,{config:e.target.value});}} />}]:[]),
          ...(['module_name','raw_name','raw_model','raw_specs'] as const).map((key,i) => ({ title:['模块','名称','型号','规格'][i], width:180, render:(_:unknown,r:ReviewLine) => <div><Input status={fieldValidation(r,(['module_name','part_name','part_model','part_specs'] as const)[i])} disabled={!!batchId && (key!=='module_name' || !!lockedModules[r.review_id])} placeholder={key==='module_name'?'待研发（自动保留）':undefined} aria-label={`${r.review_id}-${key}`} value={r[key] || ''} onChange={e => change(r.review_id,{ [key]:e.target.value })} />{key==='module_name' || key==='raw_name'?fieldHelp(r,key):null}</div> })),
          { title:'分类', width:125, render:(_:unknown,r:ReviewLine) => <Select status={fieldValidation(r,'main_category')} disabled={!!batchId} value={r.main_category || undefined} placeholder="其他" options={MAIN_CATEGORIES.map(value => ({ value,label:value }))} onChange={value => change(r.review_id,{ main_category:value })} /> },
          { title:'子类', width:140, render:(_:unknown,r:ReviewLine) => <Input status={fieldValidation(r,'sub_category')} disabled={!!batchId} aria-label={`${r.review_id}-sub_category`} placeholder="原表未填写" value={r.sub_category || ''} onChange={e=>change(r.review_id,{sub_category:e.target.value})} /> },
          ...(['quantity','unit_price','line_total'] as const).map((key,i) => ({ title:['数量','单价','小计'][i], width:140, render:(_:unknown,r:ReviewLine) => <div><InputNumber status={key==='line_total'?(lineFieldErrors(r).line_total?'error':undefined):fieldValidation(r,key==='unit_price'?'part_cost':'quantity')} disabled={!!batchId} aria-label={`${r.review_id}-${key}`} value={r[key]} onChange={value => change(r.review_id,{ [key]:value })} />{fieldHelp(r,key)}</div> })),
        ]} locale={{ emptyText:onlyIssues ? '本工作表没有未处理疑点，可取消“只看疑点”查看全部' : '请先选择工作表和名称列' }} />
        </div></div>
        </details></section>
        </>}
      </div>}
    </Modal>
    <Drawer title="原始单元格与整理结果" width={700} open={!!originalLine} onClose={() => setOriginalLine(null)}>{originalLine && <><p>{originalLine.source_sheet} · 第 {originalLine.source_row} 行</p><Table size="small" pagination={false} rowKey="col" dataSource={originalLine.original.map((v,col) => ({ col:col + 1,value:String(v ?? '') }))} columns={[{ title:'原列',dataIndex:'col' },{ title:'原值（未修改）',dataIndex:'value' }]} /><pre>{JSON.stringify(originalLine,null,2)}</pre></>}</Drawer>
  </>;
}

