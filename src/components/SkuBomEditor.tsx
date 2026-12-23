import { Alert, message, validateForm } from '../uiFeedback';
import {useEffect,useMemo,useRef,useState} from 'react';
import { Button, Collapse, Form, Input, InputNumber, Modal, Popconfirm, Segmented, Select, Space, Table, Tag } from 'antd';
import {PlusOutlined,DeleteOutlined,EditOutlined,FileSearchOutlined,InfoCircleOutlined} from '@ant-design/icons';
import {getSkuBomBasis,saveSkuBomSnapshot,saveBaseBomSnapshot} from '../db';
import {planSkuBom,skuBomFacts,skuDiffChanges,getSkuBomIssues,skuBomInputIssues,skuBomIssueValue,type SkuBomIssue,type SkuBomField} from '../quoteImportReview';
import {MAIN_CATEGORIES} from '../constants';
import QuoteImportReviewButton from './QuoteImportReviewButton';
import SkuBomValidationIssues from './SkuBomValidationIssues';
import {costWithPlatformFee,platformMoney} from '../platformFee';
import {skuModuleSummaries} from '../skuCalc';
import {usePageActivity} from '../pageActivity';
import {watchProjectOverviews} from '../projectOverviewData';
import {sumBomCostStrict} from '../ai/contracts';
import {SKU_TABLE_FIELDS,SKU_TABLE_LABELS,skuTableValue,pasteSkuTable,type SkuTableField} from '../skuTableEditing';
import {bomQuoteSource} from '../quoteProvenance';
import QuoteImportHistoryButton from './QuoteImportHistoryButton';

const editorFacts=(rows:any[],base:boolean)=>base?JSON.stringify(rows.map(row=>JSON.stringify([row.id || 0,skuBomFacts([row]),row.price_state || ''])).sort()):skuBomFacts(rows);
const columnWidths: Record<SkuTableField,number> = {part_name:176,part_model:140,part_specs:146,module_name:112,quantity:68,part_cost:120,main_category:92,sub_category:100};
const actionWidth = 76;
const tableWidth = Object.values(columnWidths).reduce((sum,width)=>sum+width,actionWidth);

export default function SkuBomEditor({projectId,sku,platformFeeRate,onSaved,showImport=true}:{projectId:number;sku?:any;platformFeeRate:unknown;onSaved:()=>void|Promise<void>;showImport?:boolean}) {
  const pageActive=usePageActivity(),isBase=!sku;
  const [basis,setBasis]=useState<Awaited<ReturnType<typeof getSkuBomBasis>>|null>(null);
  const [rows,setRows]=useState<any[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [saveIssues,setSaveIssues]=useState<SkuBomIssue[]>([]);
  const [editing,setEditing]=useState<any|null>(null),[form]=Form.useForm();
  const [importModules,setImportModules]=useState<string[]>([]);
  const [expanded,setExpanded]=useState<string[]>([]);
  const [moduleFilter,setModuleFilter]=useState(''),[onlyChanged,setOnlyChanged]=useState(false);
  const [view,setView]=useState('table'),[tablePage,setTablePage]=useState(1);
  const [inline,setInline]=useState<{id:string;field:SkuTableField;value:string;error:string;touched:boolean}|null>(null);
  const [pasteIssues,setPasteIssues]=useState<{id:string;field:SkuTableField;message:string}[]>([]);
  const gridRoot=useRef<HTMLDivElement>(null);
  const sequence=useRef(0);
  const dirtyRef=useRef(false);
  const draftKey=`costhub-sku-editor:${projectId}:${sku?.id ?? "base"}`;
  const storageWarning=useRef(false);
  const clearDraft=()=>{try{sessionStorage.removeItem(draftKey);}catch{/* 暂存清理失败不改变已确认业务写入。 */}};
  const load=async(restoreDraft=true)=>{const seq=++sequence.current;setBusy(true);setSaveIssues([]);try{const next=await getSkuBomBasis(projectId,sku?.id,isBase);if(isBase)next.boms=next.base;if(seq!==sequence.current)return;let draft:any=null;try{draft=restoreDraft?JSON.parse(sessionStorage.getItem(draftKey) || 'null'):null;}catch{/* 无有效会话稿时读取当前 SKU。 */}const restored=draft&&Array.isArray(draft.rows)&&typeof draft.expectedBOM==='string'&&typeof draft.expectedSku==='string';const current=restored?draft.rows:next.boms;setBasis(restored?{...next,expectedBOM:draft.expectedBOM,expectedSku:draft.expectedSku}:next);setRows(current.map((r:any,i:number)=>({...r,_editId:r._editId || String(i)})));setExpanded(prior=>prior.length?prior:[...new Set<string>(current.map((r:any)=>r.module_name || ''))].slice(0,3));setError(restored&&(draft.expectedBOM!==next.expectedBOM || draft.expectedSku!==next.expectedSku)?'已保留此前未保存编辑，但 BOM / SKU 依据已变化；请核对，撤销本次编辑可重新读取当前数据。':'');}catch(e){if(seq===sequence.current){setBasis(null);setRows([]);setError(String(e));}}finally{if(seq===sequence.current)setBusy(false);}};
  // 信息更正后刷新当前依据；已有会话编辑仍由 load 保留。
  useEffect(()=>{if(pageActive)void load();return()=>{sequence.current++;};},[projectId,sku?.id,sku?.sku_code,sku?.sku_name,sku?.spec_desc,sku?.remark,sku?.source_batch_id,sku?.supplier_name,pageActive]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(()=>{if(!pageActive)return;return watchProjectOverviews(ids=>{if(ids && !ids.includes(projectId))return;if(dirtyRef.current)setError('项目数据已有更新，当前编辑已保留；保存时会重新核对依据，撤销本次编辑可读取最新数据。');else void load();});},[projectId,sku?.id,pageActive]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty=useMemo(()=>!!basis&&editorFacts(rows,isBase)!==editorFacts(basis.boms,isBase),[basis,rows,isBase]);
  useEffect(()=>{if(!basis)return;try{if(dirty)sessionStorage.setItem(draftKey,JSON.stringify({rows,expectedBOM:basis.expectedBOM,expectedSku:basis.expectedSku}));else sessionStorage.removeItem(draftKey);}catch{if(!storageWarning.current){storageWarning.current=true;message.warning('本机会话草稿暂存失败，请保存 BOM 修改后再离开页面。');}}},[basis,rows,dirty,draftKey]);
  useEffect(()=>{if(!pageActive)return;dirtyRef.current=dirty;const state={projectId,skuId:sku?.id,dirty:dirty || !!inline?.touched,flushDraft:()=>{
    if(busy && basis){message.info('请等待当前 BOM 保存或读取完成');return false;}
    const next=applyCell();if(!next)return false;
    if(basis)try{if(editorFacts(next,isBase)!==editorFacts(basis.boms,isBase))sessionStorage.setItem(draftKey,JSON.stringify({rows:next,expectedBOM:basis.expectedBOM,expectedSku:basis.expectedSku}));else sessionStorage.removeItem(draftKey);}catch{message.warning('编辑稿暂存失败，请先保存 BOM 后切换配置');return false;}
    return true;
  }};(window as any).__costhub_sku_editor_state=state;return()=>{if((window as any).__costhub_sku_editor_state===state)delete (window as any).__costhub_sku_editor_state;};});
  useEffect(()=>{
    if(isBase)return;
    const handler=(event:Event)=>{const d=(event as CustomEvent).detail;if(d?.projectId!==projectId || d.skuId!==sku?.id)return;delete (window as any).__costhub_pending_sku_edit;
      if(dirtyRef.current){message.warning('当前 SKU 有未保存编辑，请先保存或撤销，再让 AI 准备增删');return;}
      const token=++sequence.current;setBusy(true);void getSkuBomBasis(projectId,sku?.id).then(fresh=>{if(token!==sequence.current)return;if(fresh.expectedBOM!==d.expectedBOM || fresh.expectedSku!==d.expectedSku)throw new Error('AI 读取后 BOM 已变化，请重新准备差异审核');planSkuBom(fresh.base,d.boms);setBasis(fresh);setRows(d.boms.map((r:any,i:number)=>({...r,_editId:String(i)})));setError('');}).catch(e=>{if(token===sequence.current)setError(String(e));}).finally(()=>{if(token===sequence.current)setBusy(false);});
    };
    window.addEventListener('costhub-sku-edit-request',handler);const pending=(window as any).__costhub_pending_sku_edit;if(pending?.projectId===projectId&&pending.skuId===sku?.id)handler(new CustomEvent('costhub-sku-edit-request',{detail:pending}));return()=>window.removeEventListener('costhub-sku-edit-request',handler);
  },[projectId,sku?.id]);
  const {preview,problem,planIssues}=useMemo(()=>{
    if(!basis)return {preview:null,problem:'',planIssues:[] as SkuBomIssue[]};
    if(isBase){const total=sumBomCostStrict(rows);return {preview:{total:total.missing.length?null:total.total,diffs:[] as ReturnType<typeof planSkuBom>['diffs'],common:0},problem:'',planIssues:[] as SkuBomIssue[]};}
    try{return {preview:planSkuBom(basis.base,rows),problem:'',planIssues:[] as SkuBomIssue[]};}
    catch(e){return {preview:null,problem:String(e),planIssues:getSkuBomIssues(e)};}
  },[basis,rows,isBase]);
  const whole=costWithPlatformFee(preview && rows.length ? preview.total : null,platformFeeRate);
  const [copyCode,setCopyCode]=useState('');
  useEffect(()=>setCopyCode(''),[draftKey]);
  const original=useMemo(()=>{
    if(!basis?.boms.length)return null;
    const sum=sumBomCostStrict(basis.boms);
    return sum.missing.length?null:costWithPlatformFee(sum.total,platformFeeRate).total;
  },[basis,platformFeeRate]);
  const validationIssues=saveIssues.length?saveIssues:planIssues;
  const rowsById=new Map(rows.map(row=>[row._editId,row]));
  const issueRow=(issue:SkuBomIssue)=>{if(issue.expected?._editId!=null)return rowsById.get(issue.expected._editId);const row=issue.expectedIndex!=null?rows[issue.expectedIndex]:undefined;return row && issue.expected && skuBomFacts([row])===skuBomFacts([issue.expected])?row:undefined;};
  const validationById=new Map(validationIssues.map(issue=>[issueRow(issue)?._editId,issue]));
  const rowIssue=(row:any)=>validationById.get(row._editId);
  const editingIssue=editing?rowIssue(editing):undefined;
  const fieldFeedback=(field:SkuBomField)=>editingIssue?.fields.includes(field)?{validateStatus:'error' as const,help:`上次审核 ${skuBomIssueValue(editingIssue,field,'expected')}；读回 ${skuBomIssueValue(editingIssue,field,'actual')}。请对照原表核对。`}:{};
  const modules=[...new Set(rows.map(r=>r.module_name || ''))];
  const planned=(isBase || basis?.sku?.bom_state==='planned') && !rows.length;
  const moduleSummary=useMemo(()=>basis && preview && !planned?skuModuleSummaries(isBase?rows:basis.base,preview.diffs.map((d,i)=>({...d,id:i+1}))):[],[basis,preview,planned,isBase,rows]);
  const inputIssues=useMemo(()=>basis?skuBomInputIssues(rows).map(issue=>isBase?{...issue,fields:Object.fromEntries(Object.entries(issue.fields).filter(([key])=>key==='part_name' || key==='quantity' && issue.row.quantity!=null || key==='part_cost' && issue.row.part_cost!=null && (typeof issue.row.part_cost!=='number'||!Number.isFinite(issue.row.part_cost)||issue.row.part_cost<0)))}:issue).filter(issue=>Object.keys(issue.fields).length):[],[basis,rows,isBase]);
  const inputById=new Map(inputIssues.map(issue=>[issue.row._editId,issue.fields]));
  const errorModules=new Set(rows.filter(row=>inputById.has(row._editId)||rowIssue(row)||pasteIssues.some(issue=>issue.id===row._editId)).map(row=>row.module_name || ''));
  const visibleModules=[...new Set([...modules,...moduleSummary.map(m=>m.name==='未归类'?'':m.name)])].filter(module=>errorModules.has(module) || (!moduleFilter || module.includes(moduleFilter)) && (!onlyChanged || !!problem || moduleSummary.some(m=>m.name===(module || '未归类') && m.status!=='unchanged')));
  const visibleRows=rows.filter(row=>visibleModules.includes(row.module_name || ''));
  const fieldError=(row:any,field:SkuTableField)=>pasteIssues.find(issue=>issue.id===row._editId&&issue.field===field)?.message || inputById.get(row._editId)?.[field as 'part_name'|'module_name'|'quantity'|'part_cost'] || (rowIssue(row)?.fields.includes(field)?'审核与读回不一致，请核对原行':'');
  const applyCell=()=>{
    if(!inline)return rows;
    if(!inline.touched){setInline(null);return rows;}
    try{
      const value=skuTableValue(inline.field,inline.value),next=rows.map(row=>row._editId===inline.id?{...row,[inline.field]:value,...(inline.field==='part_cost'?{price_state:value==null?'unknown':'confirmed'}:{})}:row);
      setRows(next);setInline(null);setSaveIssues([]);setPasteIssues([]);setError('');return next;
    }catch(e){const error=(e as Error).message;setInline({...inline,error});setError(`${SKU_TABLE_LABELS[inline.field]}未修改：${error}`);return null;}
  };
  const focusCell=(id:string,field:SkuTableField)=>requestAnimationFrame(()=>requestAnimationFrame(()=>gridRoot.current?.querySelector<HTMLElement>(`[data-sku-cell="${CSS.escape(id+':'+field)}"]`)?.focus()));
  const moveCell=(row:any,field:SkuTableField,dx:number,dy:number)=>{
    const context=view==='modules'?visibleRows.filter(item=>(item.module_name || '')===(row.module_name || '')):visibleRows;
    const index=context.findIndex(item=>item._editId===row._editId),col=SKU_TABLE_FIELDS.indexOf(field)+dx;
    let nextIndex=index+dy,nextCol=col;
    if(nextCol<0){nextCol=SKU_TABLE_FIELDS.length-1;nextIndex--;}else if(nextCol>=SKU_TABLE_FIELDS.length){nextCol=0;nextIndex++;}
    const next=context[nextIndex];if(!next)return;
    if(view==='table')setTablePage(Math.floor(nextIndex/20)+1);
    focusCell(next._editId,SKU_TABLE_FIELDS[nextCol]);
  };
  const beginCell=(row:any,field:SkuTableField)=>{if(busy || inline && !applyCell())return;setInline({id:row._editId,field,value:row[field]==null?'':String(row[field]),error:'',touched:false});};
  const paste=(event:React.ClipboardEvent,row:any,field:SkuTableField)=>{
    const text=event.clipboardData.getData('text/plain');if(!text)return;event.preventDefault();event.stopPropagation();
    if(busy)return;
    try{const context=view==='modules'?visibleRows.filter(item=>(item.module_name || '')===(row.module_name || '')):visibleRows;const result=pasteSkuTable(rows,context.map(item=>item._editId),row._editId,field,text);setRows(result.rows);setInline(null);setSaveIssues([]);setPasteIssues([]);setError('');message.success(`已放入编辑稿 ${result.count} 行，核对总价后保存一次`);}
    catch(e){setPasteIssues((e as any).pasteIssues || []);setError((e as Error).message);}
  };
  const columns=SKU_TABLE_FIELDS.map(field=>({title:SKU_TABLE_LABELS[field],dataIndex:field,key:field,fixed:field==='part_name'?'left' as const:undefined,width:columnWidths[field],align:field==='quantity'||field==='part_cost'?'right' as const:undefined,
    onCell:(row:any)=>({tabIndex:busy?-1:0,'data-sku-cell':`${row._editId}:${field}`,className:`bom-grid-cell bom-editable-cell${fieldError(row,field)?' costhub-field-error':''}`,onDoubleClick:()=>beginCell(row,field),onPaste:(e:React.ClipboardEvent)=>paste(e,row,field),onKeyDown:(e:React.KeyboardEvent)=>{if(e.target!==e.currentTarget)return;if(e.key==='Enter'||e.key==='F2'){e.preventDefault();beginCell(row,field);}else if(['Tab','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();moveCell(row,field,e.key==='Tab'?(e.shiftKey?-1:1):e.key==='ArrowLeft'?-1:e.key==='ArrowRight'?1:0,e.key==='ArrowUp'?-1:e.key==='ArrowDown'?1:0);}}}),
    render:(value:unknown,row:any)=>{
      const issue=fieldError(row,field);
      if(inline && inline.id===row._editId && inline.field===field)return <div><Input autoFocus size="small" aria-label={`编辑 ${row.part_name} ${SKU_TABLE_LABELS[field]}`} status={inline.error?'error':undefined} aria-invalid={!!inline.error} value={inline.value} onChange={e=>setInline({...inline,value:e.target.value,touched:true,error:''})} onBlur={()=>applyCell()} onPaste={e=>{e.stopPropagation();if(e.clipboardData.getData('text/plain').includes('\t') || e.clipboardData.getData('text/plain').includes('\n'))paste(e,row,field);}} onKeyDown={e=>{e.stopPropagation();if(e.key==='Escape'){e.preventDefault();setInline(null);setError('');focusCell(row._editId,field);}else if(e.key==='Enter'||e.key==='Tab'){e.preventDefault();if(applyCell())moveCell(row,field,e.key==='Tab'?(e.shiftKey?-1:1):0,e.key==='Enter'?1:0);}}} />{inline.error && <small className="costhub-field-help">{inline.error}</small>}</div>;
      const origin=bomQuoteSource(row,sku),display=value==null?'待核对':String(value);
      return <div>{field==='part_cost'?<div className="sku-bom-price"><span className={value==null?'sku-bom-muted':undefined}>{value==null?'待核对':`¥${String(value)}`}</span>{origin.batchId?<QuoteImportHistoryButton projectId={projectId} batchId={origin.batchId} skuId={origin.skuId} locate={{current:row,origin,config:origin.config}} label={<FileSearchOutlined />} ariaLabel={`查看 ${row.part_name} 单价来源`} />:<span className="sku-bom-source-missing" title="来源待补 · 手工新增或旧数据未记录逐行来源"><InfoCircleOutlined aria-label="单价来源待补" /></span>}</div>:<span className={`sku-bom-value sku-bom-value-${field}${value==null||value===''?' sku-bom-muted':''}`} title={value==null||value===''?undefined:String(value)}>{display || '—'}</span>}{issue && <small className="costhub-field-help">{issue}</small>}</div>;
    }
  }));
  const table=(items:any[],flat=false)=><Table className="sku-bom-table" aria-label={flat?isBase?'基础配置连续编辑表格':'SKU 连续编辑表格':undefined} size="small" tableLayout="fixed" rowKey="_editId" rowClassName={row=>rowIssue(row)||inputById.has(row._editId)||pasteIssues.some(issue=>issue.id===row._editId)?'sku-bom-validation-row':''} dataSource={items} pagination={flat?{current:Math.min(tablePage,Math.ceil(items.length/20)||1),pageSize:20,onChange:setTablePage,showSizeChanger:false}:{pageSize:15,hideOnSinglePage:true}} scroll={{x:tableWidth}} columns={[...columns,{title:'操作',key:'actions',width:actionWidth,render:(_:unknown,row:any)=><Space size={4}><Button aria-label={`编辑${row.part_name}`} title="编辑器件" type="text" size="small" icon={<EditOutlined />} disabled={busy} onClick={()=>{const next=applyCell();if(next)edit(next.find(item=>item._editId===row._editId));}} /><Button aria-label={`移除器件${row.part_name}`} title="移除器件" type="text" size="small" danger icon={<DeleteOutlined />} disabled={busy} onClick={()=>{if(!applyCell())return;setRows(prior=>prior.filter(item=>item._editId!==row._editId));setSaveIssues([]);setPasteIssues([]);setError('');}} /></Space>}]} />;
  const edit=(row?:any,module='')=>{const next=row || {_editId:crypto.randomUUID(),module_name:module,quantity:1,part_cost:null,main_category:'其他'};setEditing(next);form.resetFields();form.setFieldsValue(next);};
  const acceptPart=async()=>{try{const value = await validateForm(form); if (!value) return;const next={...editing,...value,part_name:value.part_name.trim(),module_name:value.module_name.trim(),part_model:(value.part_model || '').trim(),part_specs:(value.part_specs || '').trim(),price_state:'confirmed'};setRows(prior=>prior.some(r=>r._editId===next._editId)?prior.map(r=>r._editId===next._editId?next:r):[...prior,next]);setExpanded(prior=>prior.includes(next.module_name)?prior:[...prior,next.module_name]);setEditing(null);setError('');setSaveIssues([]);}catch{/* 字段错误保留在表单。 */}};
  const save=async(copy='')=>{if(!basis || busy)return;if(!dirty && !inline?.touched){setInline(null);message.info('没有需要保存的修改');return;}const nextRows=applyCell();if(!nextRows)return;try{if(!isBase)planSkuBom(basis.base,nextRows);}catch(e){setError(String(e));setSaveIssues(getSkuBomIssues(e));return;}setBusy(true);setError('');setSaveIssues([]);let saved=false;try{
    if(copy){
      if(!nextRows.length)throw new Error('方案没有器件，请先添加 BOM');
      await saveSkuBomSnapshot({projectId,code:copy,name:copy,boms:nextRows,expectedBOM:basis.expectedBOM,expectedSku:'new',
        fromSku:sku?{id:sku.id,fingerprint:basis.expectedSku}:undefined,source:{kind:'manual'}});
      setCopyCode('');
    }else if(isBase)await saveBaseBomSnapshot({projectId,boms:nextRows,expectedBOM:basis.expectedBOM});else await saveSkuBomSnapshot({projectId,skuId:sku.id,code:sku.sku_code,name:sku.sku_name || sku.sku_code,boms:nextRows,expectedBOM:basis.expectedBOM,expectedSku:basis.expectedSku,source:{kind:'manual'}});saved=true;clearDraft();await load(false);await onSaved();message.success(copy?'已另存为 '+copy+'，原配置保留':'BOM 器件与模块已保存，逐项核对通过');}catch(e){setError(saved?`BOM 已保存，但刷新失败，请重新打开项目：${String(e)}`:String(e));if(!saved)setSaveIssues(getSkuBomIssues(e));}finally{setBusy(false);}};
  return <div ref={gridRoot} className="sku-bom-editor" aria-label="SKU 器件与模块编辑">
    <Space className="sku-editor-actions" wrap><Button aria-label="新增模块 / 器件" icon={<PlusOutlined />} disabled={busy || !basis} onClick={()=>{if(applyCell())edit();}}>新增模块 / 器件</Button><Button type="primary" disabled={(!dirty && !inline) || !!problem && !inline || busy} loading={busy} onClick={()=>void save()}>保存 BOM 修改</Button>{dirty && <Popconfirm title="放弃这次尚未保存的编辑，重新读取当前配置？" onConfirm={()=>{setInline(null);setPasteIssues([]);clearDraft();void load(false).then(()=>onSaved());}}><Button disabled={busy}>撤销本次编辑 / 刷新</Button></Popconfirm>}{!dirty && !inline && <Button disabled={busy} onClick={()=>void load()}>刷新</Button>}</Space>
    {showImport && !dirty && <Space wrap><QuoteImportReviewButton showDrafts={false} projectId={projectId} onImported={async()=>{await load();await onSaved();}} returnTab="sku" listenForAiRequests={false} initialSku={sku?{skuId:sku.id,code:sku.sku_code,name:sku.sku_name || sku.sku_code}:undefined} /></Space>}
    {!isBase && !dirty && <details className="bom-module-import"><summary>导入模块 BOM · 替换指定模块</summary><Space wrap><Select aria-label="准备替换的 SKU 模块" mode="tags" placeholder="选择或填写替换模块" value={importModules} onChange={setImportModules} options={modules.map(value=>({value,label:value}))} style={{minWidth:210,maxWidth:'100%'}} /><QuoteImportReviewButton showDrafts={false} projectId={projectId} returnTab="sku" listenForAiRequests={false} onImported={async()=>{await load();await onSaved();}} initialSku={{skuId:sku?.id,code:sku?.sku_code,name:sku?.sku_name || sku?.sku_code,replaceModules:importModules}} /></Space></details>}
    {(error || problem) && !validationIssues.length && <Alert role="alert" type="warning" showIcon message={error || problem} />}
    <SkuBomValidationIssues issues={validationIssues} onLocate={issue=>{const row=issueRow(issue);if(row){setExpanded(prior=>prior.includes(row.module_name)?prior:[...prior,row.module_name]);edit(row);}else message.warning('该差异无法唯一对应当前编辑行，请核对明细位置，不自动选取器件。');}} />
    {preview && <Space wrap><strong>{dirty?'编辑稿':'当前配置'}整机成本 · 含平台分摊费 <span>{whole.total==null?planned?'待录入':'待核对':`¥${platformMoney(whole.total)}`}</span></strong>{whole.total!=null && <span>BOM ¥{platformMoney(preview.total)} + 分摊 ¥{platformMoney(whole.fee!)}（{String(platformFeeRate ?? 0)}%）</span>}<Tag>{rows.length} 个器件</Tag>{!isBase && <Tag>{preview.diffs.length} 项相对基础差异</Tag>}{dirty && <Tag color="orange">{whole.total!=null && original!=null?'试算较原配置 '+(whole.total>original?'+':'')+platformMoney(whole.total-original)+' 元':'有未保存修改'}</Tag>}
      {dirty && rows.length>0 && <details><summary style={{cursor:'pointer'}}>另存为新 SKU</summary><Space wrap>
        <Input size="small" placeholder="新 SKU 代号" aria-label="方案新 SKU 代号" maxLength={160} value={copyCode} onChange={e=>setCopyCode(e.target.value)}/>
        <Button size="small" disabled={!copyCode.trim() || busy || !!problem} onClick={()=>void save(copyCode.trim())}>创建并保留原配置</Button>
      </Space></details>}</Space>}
    {preview && rows.length>0 && whole.error && <Alert type="warning" showIcon message={whole.error} />}
    <div className="sku-bom-view-controls">
      <Space wrap><Input.Search aria-label="SKU 模块名称筛选" allowClear placeholder="筛选模块名称" value={moduleFilter} onChange={e=>setModuleFilter(e.target.value)} style={{width:180}} />{!isBase && <Select aria-label="SKU 模块差异筛选" value={onlyChanged?'changed':'all'} onChange={v=>setOnlyChanged(v==='changed')} options={[{value:'all',label:'全部模块'},{value:'changed',label:'仅有差异的模块'}]} />}</Space>
      <Segmented aria-label="SKU 表格显示方式" value={view} onChange={value=>{if(applyCell()){setView(String(value));setTablePage(1);}}} options={[{value:'table',label:'连续表格'},{value:'modules',label:'按模块'}]} />
    </div>
    <p className="quote-review-note">双击、Enter 或 F2 编辑，Tab 或方向键移动。可粘贴 Excel 多行，切换配置时保留编辑稿。</p>
    {view==='table'?table(visibleRows,true):<Collapse activeKey={expanded} onChange={keys=>setExpanded(Array.isArray(keys)?keys:[keys])} items={visibleModules.map(module=>({key:module,label:<Space wrap><strong>{module || '未分模块'}</strong><span>{rows.filter(row=>(row.module_name || '')===module).length} 项</span>{(()=>{const summary=moduleSummary.find(item=>item.name===(module || '未归类'));return summary && <><Tag color={summary.status==='removed'?'red':summary.status==='unchanged'?undefined:'blue'}>{{added:'新增',removed:'移除',modified:'调整',unchanged:'与基础一致'}[summary.status]}</Tag><span>{summary.cost==null?'成本待核对':`¥${platformMoney(summary.cost)}`}</span>{summary.delta!=null && summary.status!=='unchanged' && <small>较基础 {summary.delta>0?'+':''}¥{platformMoney(summary.delta)}</small>}</>;})()}</Space>,extra:<Space onClick={event=>event.stopPropagation()}><Button aria-label={`向${module}添加器件`} size="small" type="text" icon={<PlusOutlined />} disabled={busy} onClick={()=>{if(applyCell())edit(undefined,module);}}>添加器件</Button><Popconfirm title={`在当前配置移除「${module}」整个模块？保存前可撤销。`} onConfirm={()=>{if(!applyCell())return;setRows(prior=>prior.filter(row=>(row.module_name || '')!==module));setSaveIssues([]);setError('');}}><Button aria-label={`删除模块${module}`} size="small" type="text" danger icon={<DeleteOutlined />} disabled={busy || !rows.some(row=>(row.module_name || '')===module)}>删除模块</Button></Popconfirm></Space>,children:table(rows.filter(row=>(row.module_name || '')===module))}))} />}
    {!rows.length && basis && <p>当前配置尚无器件，新增模块／器件或导入 BOM 即可补齐。</p>}
    {dirty && preview && !isBase && <details><summary>保存前查看完整差异</summary>{preview.diffs.map((d,i)=><p key={i}>{d.diff_type==='add'?'新增':d.diff_type==='remove'?'移除':'变化'} · {d.module_name} / {d.part_name} · {skuDiffChanges(basis!.base,d)}</p>)}</details>}
    <Modal className="sku-bom-part-modal" title={rows.some(r=>r._editId===editing?._editId)?'编辑器件':'添加器件'} open={!!editing} onCancel={()=>setEditing(null)} onOk={()=>void acceptPart()} okText="放入编辑稿" destroyOnHidden>
      <Form form={form} layout="vertical"><Form.Item name="module_name" label="模块" {...fieldFeedback('module_name')} rules={[{required:true,whitespace:true,message:'填写模块名，可直接新增'}]}><Input aria-label="SKU 器件模块" list="sku-editor-modules" /></Form.Item><datalist id="sku-editor-modules">{modules.map(m=><option key={m} value={m} />)}</datalist><Form.Item name="part_name" label="器件名称" {...fieldFeedback('part_name')} rules={[{required:true,whitespace:true}]}><Input aria-label="SKU 器件名称" /></Form.Item><Space align="start"><Form.Item name="quantity" label="单台用量" {...fieldFeedback('quantity')} rules={[{required:true},{type:'number',min:0.000000000001}]}><InputNumber aria-label="SKU 器件用量" min={0.000000000001} /></Form.Item><Form.Item name="part_cost" label="人民币未税单价" {...fieldFeedback('part_cost')} rules={[{required:true},{type:'number',min:0}]}><InputNumber aria-label="SKU 器件单价" min={0} /></Form.Item></Space><details open={!!editingIssue?.fields.some(field=>['part_model','part_specs','main_category','sub_category'].includes(field))}><summary>型号、规格与分类（按需填写）</summary><Form.Item name="part_model" label="型号" {...fieldFeedback('part_model')}><Input aria-label="SKU 器件型号" /></Form.Item><Form.Item name="part_specs" label="规格" {...fieldFeedback('part_specs')}><Input aria-label="SKU 器件规格" /></Form.Item><Form.Item name="main_category" label="分类" {...fieldFeedback('main_category')}><Select aria-label="SKU 器件分类" options={MAIN_CATEGORIES.map(value=>({value,label:value}))} /></Form.Item><Form.Item name="sub_category" label="子类" {...fieldFeedback('sub_category')}><Input aria-label="SKU 器件子类" /></Form.Item></details></Form>
    </Modal>
  </div>;
}
