import { message } from '../uiFeedback';
import { useEffect, useMemo, useState } from 'react';
import { Button } from 'antd';
import CatalogReceipt from './ai/CatalogReceipt';
import { CheckCircleOutlined, ClockCircleOutlined, ExclamationCircleOutlined, LoadingOutlined } from '@ant-design/icons';
import { listTools } from '../aiTools';
import { businessReviewKey, businessTaskProgress, type BusinessReview, type BusinessStep, type BusinessTaskState } from '../ai/businessTask';
import { getProjects, getQuoteReviewDraft, getQuoteImportReview, getTenderQuoteBatches, getCompetitorReviewDraft, getCompetitorImportReview, getCompetitorImportReviews } from '../db';
import { requestCompetitorReview } from '../competitorImportReview';
import { openMaterialPrices } from '../materialPrices';
import QuoteImportHistoryButton from './QuoteImportHistoryButton';
import { getBomOperations } from '../db/bomOperations';
import { PENDING_MODULE } from '../quoteImportReview';
import {getMaterialPriceImportState} from '../db/materialPrices';
import {currentMaterialPriceReview,showMaterialPriceReview} from '../materialPriceReview';
import {priceDraftErrors} from '../materialPrices';

const tools = listTools();
const openQuoteDraft = (projectId: number, hash?: string) => {
  const detail = { projectId, resume: true, hash };
  (window as unknown as { __costhub_pending_quote_review?: unknown }).__costhub_pending_quote_review = detail;
  window.dispatchEvent(new CustomEvent('costhub-open-project', { detail: { pid: projectId, tab: 'analysis' } }));
  window.dispatchEvent(new CustomEvent('costhub-quote-review-request', { detail }));
};
type ReviewCurrent = { label: string; imported: boolean; draftPresent: boolean; pending: number; projectId?: number; batchId?: number; historical?: boolean; reverted?:boolean; configurations?:{id:number;code:string}[]; error?: string };
const readReviewCurrent = async (review: BusinessReview): Promise<ReviewCurrent> => {
  if(review.material){const imported=review.fileHash?await getMaterialPriceImportState(review.fileHash):undefined,draft=currentMaterialPriceReview(),present=draft?.workbook.hash===review.fileHash;return {label:present?imported?.status==='active'?'原材新审核稿待确认，既有入库历史保留':'原材审核稿已准备，待人工确认':imported?.status==='active'?`原材价格已入库 · ${imported.points} 条 · 历史与原稿保留`:imported?'该导入已撤回，历史原稿保留':'原材尚未入库，请重新附加原文件继续',imported:!present&&imported?.status==='active',draftPresent:present,pending:present?priceDraftErrors(draft!).size:0};}
  if (review.competitorId) {
    const draft = await getCompetitorReviewDraft(review.competitorId);
    const matching = draft && (!review.fileHash || draft.workbook.hash === review.fileHash);
    if (matching && !draft.importedReviewId) return { label: '竞品审核稿待确认', imported: false, draftPresent: true, pending: 0 };
    const records = await getCompetitorImportReviews(review.competitorId);
    const record = records.find((row: { id: number; source_file_hash: string }) => matching && draft.importedReviewId ? row.id === draft.importedReviewId : review.fileHash && row.source_file_hash === review.fileHash);
    if (!record) return { label: '该原稿暂无可继续审核的草稿', imported: false, draftPresent: false, pending: 0 };
    const saved = await getCompetitorImportReview(review.competitorId, record.id);
    if (review.fileHash && saved.source_file_hash !== review.fileHash) throw new Error('竞品原稿已变化，请核对历史记录');
    const lines = matching ? draft.lines : saved.review.lines || [];
    const pending = lines.filter((line: { included?: boolean; module_name?: string }) => line.included && (!line.module_name || line.module_name === PENDING_MODULE)).length;
    return { label: matching ? '竞品 BOM 已保存' : '该竞品原稿已入库并保留历史', imported: true, draftPresent: !!matching, pending: matching ? pending : 0, historical: !matching };
  }
  const projectId = review.projectId || (await getProjects()).find(project => project.code === review.projectCode)?.id;
  if (!projectId) throw new Error('原项目已不存在，请核对项目记录');
  const draft = await getQuoteReviewDraft(projectId, review.fileHash);
  const matching = draft?.book && (!review.fileHash || draft.book.hash === review.fileHash) && (!review.batchId || draft.batchId===review.batchId);
  let batchId = review.batchId || (matching ? draft.batchId : undefined);
  if (!batchId && review.fileHash && !matching) {
    const batches=(await getTenderQuoteBatches(projectId)).filter(batch=>batch.sourceFileHash===review.fileHash);
    if(batches.length>1)return {label:'同一原稿有多个报价批次，请在项目报价历史核对',imported:false,draftPresent:false,pending:0,projectId};
    batchId=batches[0]?.id;
  }
  if (!batchId) return { label: matching ? '报价审核稿待确认' : '该原稿暂无可继续审核的草稿', imported: false, draftPresent: !!matching, pending: 0, projectId };
  const record = await getQuoteImportReview(batchId, projectId), saved = JSON.parse(record.review_json);
  if(review.fileHash && record.source_file_hash!==review.fileHash)throw new Error('报价原稿已变化，请核对该批次历史记录');
  const operations=await getBomOperations(projectId,batchId,saved.skuTarget?.skuId);
  if(operations.length && operations.every(operation=>operation.status==='reverted'))return {label:'本次导入已撤回，原稿已归档',imported:false,draftPresent:false,reverted:true,pending:0,projectId,batchId};
  const pending = record.currentModules.filter((line: { module?: string }) => !line.module || line.module === PENDING_MODULE).length;
  return { label: saved.applyBOM === true || saved.skuTarget ? '报价已保存 · 本轮已更新 BOM' : '报价已保存', configurations:record.configurations, imported: true, draftPresent: !!matching, pending, projectId, batchId };
};
export default function BusinessTaskProgress({ steps, state, live, waiting, onContinue, attachmentsMissing, onUndoCatalog }: {
  onUndoCatalog?:(id:number)=>void;
  steps: BusinessStep[]; state?: BusinessTaskState; live: boolean; waiting: boolean; onContinue?: () => void; attachmentsMissing?: boolean;
}) {
  const [opening, setOpening] = useState(false);
  const [current, setCurrent] = useState<Record<string, ReviewCurrent>>({});
  const busy = live || state?.outcome === 'running';
  const progress = useMemo(() => businessTaskProgress(steps, tools), [steps]);
  const locations = new Map<string, { id:number; kind:'project'|'competitor'|'part'; tab?:string;skuId?:number;skuCode?:string }>();
  const batches=new Set<number>();
  for (const step of steps) {
    const data = step.result?.data as { writeStatus?:string; location?:{id:number;kind:'project'|'competitor'|'part';tab?:string;skuId?:number;skuCode?:string};records?:{ id:number; entity:string; action:string; after?:Record<string,unknown> }[]; after?:Record<string,unknown>; result?:Record<string,unknown>; id?:number } | undefined;
    if (!step.ok || data?.writeStatus !== 'succeeded') continue;
    if('catalogBatchId' in data && typeof data.catalogBatchId==='number'){
      batches.add(data.catalogBatchId);
      if((data.records?.length||0)>1)continue;
    }
    if('undoneBatchId' in data)continue;
    if(step.toolId==='save_part' && data.id)locations.set('part:'+data.id,{kind:'part',id:data.id});
    if (data.location && ['project','competitor','part'].includes(data.location.kind) && Number.isSafeInteger(data.location.id) && data.location.id > 0) {
      locations.set([data.location.kind,data.location.id,data.location.skuId || 0,data.location.tab || ''].join(':'),data.location);
      continue;
    }
    const records = data.records || [{ id:data.id || 0, entity:step.toolId === 'save_competitor' ? 'competitor' : '', action:'update', after:data.after || data.result }];
    for (const row of records) {
      if(row.entity==='part' && row.action!=='delete'){locations.set('part:'+row.id,{kind:'part',id:row.id});continue;}
      const kind = row.entity === 'competitor' || row.entity === 'competitor_bom' ? 'competitor' : 'project';
      const id = Number(kind === 'competitor' ? row.entity === 'competitor' ? row.id : row.after?.competitor_id : row.entity === 'project' ? row.id : row.after?.project_id);
      if (row.action !== 'delete' && Number.isSafeInteger(id) && id > 0) locations.set(kind+':'+id,{kind,id});
    }
  }
  useEffect(() => {
    if (busy || !progress.reviews.length) return;
    let disposed = false, sequence = 0;
    const refresh = async () => {
      const request = ++sequence;
      const entries = await Promise.all(progress.reviews.map(async review => {
        try { return [businessReviewKey(review), await readReviewCurrent(review)] as const; }
        catch (error) { return [businessReviewKey(review), { label: '当前审核状态读取失败', imported: false, draftPresent: false, pending: 0, error: String(error instanceof Error ? error.message : error) }] as const; }
      }));
      if (!disposed && sequence === request) setCurrent(Object.fromEntries(entries));
    };
    void refresh();
    const events = ['focus', 'app-page-active', 'costhub-quote-review-updated', 'costhub-project-bom-updated', 'costhub-competitor-review-updated','costhub-material-prices-updated'];
    for (const event of events) window.addEventListener(event, refresh);
    return () => { disposed = true; for (const event of events) window.removeEventListener(event, refresh); };
  }, [busy, progress.reviews]);
  if (!progress.hasProgress && !state) return null;
  const incomplete = state && ['failed', 'cancelled', 'incomplete'].includes(state.outcome) && !live;
  const warning = progress.unknown > 0 || progress.failed > 0 || incomplete;
  if (!warning && !progress.writes && !progress.reviews.length && !progress.facts.length && !progress.materials.length && !locations.size) return null;
  const title = live ? waiting ? '等待你确认本次操作' : progress.activeStage || '正在形成结论' : state?.outcome === 'running' ? '正在保存本轮结果' : progress.unknown ? '写入结果需核对' : incomplete ? '本轮未完成，已有结果保留' : warning ? '本轮已结束，有待处理项' : state ? '本轮处理完成' : '已记录的工具结果';
  const resume = async (review: typeof progress.reviews[number]) => {
    if (opening || busy) return;
    setOpening(true);
    try {
      if(review.material){if(currentMaterialPriceReview()?.workbook.hash===review.fileHash)showMaterialPriceReview();else openMaterialPrices();return;}
      if (review.competitorId) {
        const draft = await getCompetitorReviewDraft(review.competitorId);
        if (current[businessReviewKey(review)]?.historical) { requestCompetitorReview({ competitorId: review.competitorId, tab: 'history' }); return; }
        if (!draft || review.fileHash && draft.workbook.hash !== review.fileHash) throw new Error('该原稿的工作草稿已切换，请查看对应历史原稿');
        requestCompetitorReview({ competitorId: review.competitorId, draft, resume: true });
      } else {
        const projectId = review.projectId || (await getProjects()).find(project => project.code === review.projectCode)?.id;
        const draft = projectId ? await getQuoteReviewDraft(projectId, review.fileHash) : null;
        if (!projectId || !draft?.book || review.fileHash && draft.book.hash !== review.fileHash) throw new Error('没有该原稿的已保存报价草稿，请从对应归档原稿继续准备审核');
        openQuoteDraft(projectId, review.fileHash);
      }
    } catch (error) { message.error(String(error instanceof Error ? error.message : error)); }
    finally { setOpening(false); }
  };
  return <section className={`local-ai-business-progress ${live ? 'is-running' : warning ? 'needs-review' : ''}`} aria-label="AI 业务进度与结果">
    <div className="local-ai-business-progress-title" role="status" aria-live="polite">{live ? waiting ? <ClockCircleOutlined /> : <LoadingOutlined /> : warning ? <ExclamationCircleOutlined /> : <CheckCircleOutlined />}<strong>{title}</strong></div>
    {!!progress.stages.length && <p className="local-ai-business-stages">{progress.stages.join(' → ')}</p>}
    {!!progress.facts.length && <ul>{progress.facts.map(fact => <li key={fact}>{fact}</li>)}</ul>}
    {!live && <p className="local-ai-business-write-state">本轮 AI 工具已核实业务写入 {progress.writes} 次{progress.unknown ? ` · ${progress.unknown} 次结果待核对` : ''}{progress.reviews.some(review => current[businessReviewKey(review)]?.draftPresent && !current[businessReviewKey(review)]?.imported) ? ' · 未入库审核稿仍需人工确认' : ''}</p>}
    {!live && progress.reviews.map(review => { const value = current[businessReviewKey(review)]; return value && <p className="local-ai-review-current" key={businessReviewKey(review)} title={value.error}>{review.projectCode || (review.competitorId ? `竞品 #${review.competitorId}` : review.material ? '公司原材' : '本次报价')} · {value.label}{value.pending > 0 ? ` · ${value.pending} 行${review.material ? '待核对' : '模块待研发'}` : ''}</p>; })}
    {incomplete && attachmentsMissing && <p>这轮在复制附件前中断。请重新附上原文件后发送。</p>}
    {incomplete && progress.unknown > 0 && <p>有写入结果待核对。可以查看恢复点和已有工具回执。</p>}
    <div className="local-ai-business-actions">{!busy && [...batches].map(id=><CatalogReceipt key={id} id={id} onUndo={onUndoCatalog?()=>onUndoCatalog(id):undefined}/>)}{progress.reviews.map(review => { const value = current[businessReviewKey(review)]; return <span key={businessReviewKey(review)}>{!busy && value?.batchId && value.projectId && <QuoteImportHistoryButton projectId={value.projectId} batchId={value.batchId} />}{value?.configurations?.filter(sku=>!locations.has(`project:${value.projectId}:${sku.id}:bom`)).map(sku=><Button type="text" key={sku.id} disabled={busy} onClick={()=>window.dispatchEvent(new CustomEvent('costhub-open-project',{detail:{pid:value.projectId,skuId:sku.id,tab:'bom'}}))}>打开 {sku.code} BOM</Button>)}{!value?.reverted && (!value?.imported || value.draftPresent && value.pending > 0 || review.competitorId || review.material) && <Button type="text" disabled={busy || opening || !!value && !value.draftPresent && !value.historical && !(review.material && value.imported)} loading={opening} onClick={() => void resume(review)}>{value?.imported ? review.material ? '查看原材走势' : review.competitorId && !value.pending ? '查看竞品审核记录' : '继续补模块' : review.label}</Button>}</span>; })}{progress.materials.map(id => <Button type="text" disabled={busy || opening} key={id} onClick={() => openMaterialPrices(id)}>查看原材关联</Button>)}
      {incomplete && onContinue && <Button size="small" onClick={onContinue}>继续任务</Button>}
      {(progress.writes > 0 || progress.unknown > 0) && <Button type="text" disabled={busy} onClick={() => window.dispatchEvent(new CustomEvent('costhub-open-settings', { detail: { section: 'data' } }))}>查看恢复点</Button>}
      {!busy && [...locations].map(([key,{id,kind,tab,skuId,skuCode}]) => <Button key={key} type="text" onClick={() => window.dispatchEvent(new CustomEvent(kind==='part'?'costhub-open-part-record':kind==='competitor'?'costhub-open-competitor':'costhub-open-project',{detail:kind==='project'?{pid:id,tab,skuId}:{id}}))}>{skuId?`打开 ${skuCode || 'SKU #'+skuId} BOM`:`查看记录 · ${{competitor:'竞品',project:'项目',part:'器件'}[kind]} #${id}`}</Button>)}
      {!live && <Button type="text" disabled={busy} onClick={() => window.dispatchEvent(new CustomEvent('costhub-open-settings', { detail: { section: 'audit', auditView: 'write' } }))}>查看审计记录</Button>}
    </div>
  </section>;
}
