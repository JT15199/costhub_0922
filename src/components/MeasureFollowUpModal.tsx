import { formatMoney } from '../formatMoney';
import { Alert, message, validateForm } from '../uiFeedback';
import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Form, Input, InputNumber, Modal, Select } from 'antd';
import { getProjectBOMVersions, getQuoteEvidenceOptions, saveMeasure } from '../db';
import { MEASURE_STATUSES } from '../constants';
import { savingDetail, savingAmounts, SAVING_PHASES, comparableMeasurePrices, type SavingDetail } from '../savingConfirmation';
import './QuoteReviewWorkspace.css';
import { getOpportunityMeasure, getMeasureSyncContext, getMeasurePriceBasis, measureRevision } from '../db/projects';
import { measureAnnualSync } from '../productionSavingInsight';

const statusLabels: Record<string, string> = { '待执行': '待跟进', '执行中': '跟进中' };

type MeasureProps = { projectId: number; value: any; onClose: () => void; onSaved: () => void | Promise<void> };
export default function MeasureFollowUpModal(props:MeasureProps) {
  const source=props.value?.opportunitySource, projectId=props.projectId;
  const [match,setMatch]=useState<{source:string;projectId:number;row?:unknown;error?:string}>();
  useEffect(()=>{
    if(!source)return;
    let active=true;
    getOpportunityMeasure(projectId,source).then(row=>{if(active)setMatch({source,projectId,row});}).catch(e=>{if(active)setMatch({source,projectId,error:String(e)});});
    return ()=>{active=false;};
  },[source,projectId]);
  if(source && (match?.source!==source || match?.projectId!==projectId || match.error))return <Modal open title="核对已有谈价跟进" onCancel={props.onClose} footer={null}>{match?.source===source && match?.projectId===projectId && match.error ? `读取失败，请关闭后重试。${match.error}` : '正在读取同一来源的跟进事项…'}</Modal>;
  return <MeasureForm {...props} value={source && match?.row || props.value} />;
}
function MeasureForm({ projectId, value, onClose, onSaved }:MeasureProps) {
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  const locked = useRef(false);
  const priceReadGeneration=useRef(0);
  const selectedSource = Form.useWatch('realized_source', form);
  const beforeSource = Form.useWatch('before_source',form);
  const fields = Form.useWatch([], form) || {};
  const draft = savingDetail({ phase:fields.saving_phase || 'opportunity', beforePrice:fields.before_price, afterPrice:fields.after_price,
    plannedQuantity:fields.annual_sync?fields.annual_quantity:fields.planned_quantity, purchasedQuantity:fields.purchased_quantity, effectiveDate:fields.effective_date,
    sameBasisConfirmed:fields.same_basis_confirmed, purchaseEvidence:fields.purchase_evidence })!;
  const amounts = savingAmounts(draft);
  const [sources, setSources] = useState<{ value: string; label: string }[]>([]);
  const [oldSources,setOldSources] = useState<{value:string;label:string}[]>([]);
  const [priceEvidence,setPriceEvidence] = useState<SavingDetail['beforeSource']>();
  const [fillingPrice,setFillingPrice] = useState(false);
  const [priceError,setPriceError] = useState('');
  const [sourceError, setSourceError] = useState('');
  const [syncContext,setSyncContext] = useState<Awaited<ReturnType<typeof getMeasureSyncContext>> | null>(null), [syncError,setSyncError] = useState(''), [syncLoading,setSyncLoading] = useState(false);
  const priorSync = value ? measureAnnualSync(value.saving_detail_json) : null;
  useEffect(() => {
    if (!value) return;
    priceReadGeneration.current++;
    setFillingPrice(false);
    let active = true;
    form.resetFields();
    const detail = savingDetail(value.saving_detail_json);
    const initialSync = measureAnnualSync(value.saving_detail_json);
    form.setFieldsValue({ status: '待执行', ...value, use_confirmation:value.use_confirmation ?? (!value.id || !!detail), saving_phase:detail?.phase || 'opportunity',
      before_price:detail?.beforePrice,after_price:detail?.afterPrice,planned_quantity:detail?.plannedQuantity,purchased_quantity:detail?.purchasedQuantity,
      effective_date:detail?.effectiveDate,same_basis_confirmed:detail?.sameBasisConfirmed,purchase_evidence:detail?.purchaseEvidence,
      realized_source: value.realized_source_type && value.realized_source_id ? `${value.realized_source_type}:${value.realized_source_id}` : undefined,
      before_source:detail?.beforeSource ? `${detail.beforeSource.type}:${detail.beforeSource.id}` : undefined,
      annual_sync:!!initialSync, annual_year:initialSync?.year || new Date().getFullYear(), annual_quantity:initialSync?.quantity, annual_confirmed:false, annual_year_change_confirmed:false });
    setSources([]);setOldSources([]);setPriceEvidence(detail?.beforeSource);setPriceError(''); setSourceError('');
    Promise.all([getQuoteEvidenceOptions(projectId), getProjectBOMVersions(projectId),getQuoteEvidenceOptions(projectId,true)])
      .then(([quotes, versions,historical]) => { if (active) {const boms=versions.filter(v => ['frozen','superseded'].includes(v.status)).map(v => ({ value: `bom_version:${v.id}`, label: `BOM · ${v.version_name || `v${v.version_no}`} · ¥${v.cost_status==='unknown'?'待补价格':v.total_cost}` }));setSources([...quotes,...boms]);setOldSources([...historical,...boms]);} })
      .catch(e => { if (active) setSourceError(String(e)); });
    return () => { active = false; priceReadGeneration.current++; };
  }, [value, projectId, form]);
  useEffect(() => {
    if (!value) return;
    let active = true; const [type='',id=''] = String(selectedSource || '').split(':');
    setSyncContext(null);setSyncError('');setSyncLoading(true);
    getMeasureSyncContext(projectId,type,id?Number(id):null,value.id).then(next=>{
      if (!active) return;
      if (value.id && next.measureFingerprint!==measureRevision(value)) { setSyncError('跟进已被修改，请关闭后重新打开核对');return; }
      setSyncContext(next);
    }).catch(e=>{if(active)setSyncError(String(e instanceof Error?e.message:e));}).finally(()=>{if(active)setSyncLoading(false);});
    return()=>{active=false;};
  },[projectId,selectedSource,value]);
  useEffect(()=>{form.setFieldValue('annual_confirmed',false);},[form,fields.annual_sync,fields.annual_year,fields.annual_quantity,fields.before_price,fields.after_price,fields.effective_date,fields.saving_phase,selectedSource]);
  useEffect(()=>{form.setFieldValue('annual_year_change_confirmed',false);},[form,fields.annual_year]);

  const fillPrices = async () => {
    if (fillingPrice) return;
    const [oldType,oldId]=String(beforeSource || '').split(':'),[newType,newId]=String(selectedSource || '').split(':');
    const generation=++priceReadGeneration.current;
    setFillingPrice(true);setPriceError('');
    try {
      const [before,after]=await Promise.all([getMeasurePriceBasis(projectId,oldType,Number(oldId)),getMeasurePriceBasis(projectId,newType,Number(newId),fields.effective_date || new Date().toLocaleDateString('sv-SE'))]);
      if (generation!==priceReadGeneration.current || form.getFieldValue('before_source')!==beforeSource || form.getFieldValue('realized_source')!==selectedSource || form.getFieldValue('effective_date')!==fields.effective_date) return;
      const prices=comparableMeasurePrices(before,after);
      form.setFields([{name:'before_source',errors:[]},{name:'realized_source',errors:[]}]);
      form.setFieldsValue({before_price:prices.beforePrice,after_price:prices.afterPrice,same_basis_confirmed:false,annual_confirmed:false});setPriceEvidence(prices.beforeSource);
      message.success('已从两份真实依据填入价格，请核对商业口径及生效期间');
    } catch(e) {if(generation===priceReadGeneration.current){const error=String(e instanceof Error ? e.message : e);setPriceError(error);form.setFields([{name:'before_source',errors:[error]},{name:'realized_source',errors:[error]}]);}}
    finally {if(generation===priceReadGeneration.current)setFillingPrice(false);}
  };

  const save = async () => {
    if (locked.current) return; locked.current=true;
    let saved=false;
    try {
      const fields = await validateForm(form); if (!fields) return;
      const [sourceType = '', sourceId = ''] = String(fields.realized_source || '').split(':');
      if (fields.use_confirmation && beforeSource && !priceEvidence) throw new Error('请先点击“从报价依据填入价格”，核对同一对象后再保存');
      const latestDraft=savingDetail({ phase:fields.saving_phase || 'opportunity',beforePrice:fields.before_price,afterPrice:fields.after_price,plannedQuantity:fields.annual_sync?fields.annual_quantity:fields.planned_quantity,purchasedQuantity:fields.purchased_quantity,effectiveDate:fields.effective_date,sameBasisConfirmed:fields.same_basis_confirmed,purchaseEvidence:fields.purchase_evidence,...(priceEvidence ? {beforeSource:priceEvidence}: {}) });
      setSaving(true);
      const syncRequested = !!fields.annual_sync || !!priorSync;
      if (syncRequested && (!syncContext || syncError || syncLoading)) throw new Error(syncError || '请等待年度测算依据读取完成');
      await saveMeasure({ ...value, ...fields, ...(fields.use_confirmation ? { saving_detail_json:JSON.stringify(latestDraft) } : {}), project_id: projectId, realized_source_type: sourceType, realized_source_id: sourceId ? Number(sourceId) : null }, syncRequested ? { ...syncContext!,enabled:!!fields.annual_sync,year:Number(fields.annual_year),quantity:Number(fields.annual_quantity),confirmed:fields.annual_confirmed===true,yearChangeConfirmed:fields.annual_year_change_confirmed===true } : undefined);
      saved=true;
      onClose(); await onSaved(); message.success('跟进已保存，议价清单状态同步更新');
    } catch (e: any) { if (!e?.errorFields) message.error(`${saved?'跟进已保存，但页面刷新失败；重新进入即可查看':'保存失败，填写内容保留'}：${String(e?.message || e)}`); }
    finally { locked.current=false;setSaving(false); }
  };
  return <Modal className="quote-import-modal" open={!!value} title={value?.id ? '更新谈价跟进' : '添加谈价跟进'} okText="保存跟进" cancelText="取消" confirmLoading={saving} okButtonProps={{disabled:fillingPrice || (!!fields.annual_sync || !!priorSync) && (syncLoading || !syncContext || !!syncError)}} onCancel={() => !saving && onClose()} onOk={() => void save()} width={620} destroyOnHidden>
    <Form form={form} layout="vertical">
      <p className="quote-review-note">先记录供应商反馈和下一次跟进。价格谈妥后切换阶段，选择报价依据并填入价格，再确认生效期和数量。</p>
      {value?.negotiation_item_id && <Alert type="info" showIcon message="与招标议价清单共用同一条跟进；已实现金额须选择确认报价或冻结 BOM。" style={{ marginBottom: 12 }} />}
      <div className="quote-follow-grid"><Form.Item label="模块 / 范围" name="main_category" rules={[{ required: true, whitespace: true, message: '请填写模块' }]}><Input /></Form.Item><Form.Item label="状态" name="status"><Select options={MEASURE_STATUSES.map(v => ({ value: v, label: statusLabels[v] || v }))} /></Form.Item></div>
      <Form.Item label="要跟进什么" name="measure" rules={[{ required: true, whitespace: true, message: '请填写事项' }]}><Input /></Form.Item>
      <Form.Item label="报价依据 / 供应商反馈" name="remark"><Input.TextArea rows={3} placeholder="记录核对条件、供应商回复和下一步动作" /></Form.Item>
      <Form.Item name="use_confirmation" valuePropName="checked" hidden={!value?.id}><Checkbox>分阶段确认价差与采购收益</Checkbox></Form.Item>
      {fields.use_confirmation ? <>
        <Form.Item label="跟进阶段" name="saving_phase"><Select onChange={phase=>{if(['effective','purchased'].includes(phase))form.setFieldValue('annual_sync',true);}} options={Object.entries(SAVING_PHASES).map(([value,label]) => ({ value,label:value==='opportunity'?'谈价讨论':label }))} /></Form.Item>
        <details className="quote-follow-price-details" open={draft.phase!=='opportunity'}><summary>{draft.phase==='opportunity'?'按需补充谈价价格（讨论阶段可不填）':'确认前后价格与生效期'}</summary>
        <div className="quote-follow-grid"><Form.Item label="原价格依据（含历史已审报价）" name="before_source"><Select aria-label="原价格依据" showSearch optionFilterProp="label" allowClear options={oldSources} placeholder="选择原已审报价 / BOM" disabled={fillingPrice || saving} onChange={()=>{setPriceEvidence(undefined);setPriceError('');form.setFields([{name:'before_source',errors:[]},{name:'realized_source',errors:[]}]);form.setFieldValue('same_basis_confirmed',false);}} /></Form.Item><Form.Item label="新价格依据" name="realized_source"><Select aria-label="新价格依据" showSearch optionFilterProp="label" allowClear options={sources} placeholder="选择新已审报价 / BOM" disabled={fillingPrice || saving} onChange={()=>{setPriceEvidence(undefined);setPriceError('');form.setFields([{name:'before_source',errors:[]},{name:'realized_source',errors:[]}]);form.setFieldValue('same_basis_confirmed',false);}} /></Form.Item></div>
        <Button loading={fillingPrice} disabled={!beforeSource || !selectedSource || saving} onClick={()=>void fillPrices()}>从报价依据填入价格</Button>
        {priceError && <Alert type="error" showIcon message="两份依据暂不能自动填价" description={priceError} />}
        <p className="quote-review-note">相同配置、规格、用量及商业口径才自动填价；整机 BOM 总额不含平台费。已有人工确认记录可沿用原价格依据。</p>
        <div className="quote-follow-grid"><Form.Item label="同一对象原单价 / 原整机 BOM 总额（¥）" name="before_price"><InputNumber min={0} /></Form.Item><Form.Item label="新价格（须对应所关联报价 / BOM，¥）" name="after_price"><InputNumber min={0} /></Form.Item></div>
        <Form.Item name="same_basis_confirmed" valuePropName="checked"><Checkbox>已核对同规格、同数量和商业口径；价差不含重复收益</Checkbox></Form.Item>
        <div className="quote-follow-grid"><Form.Item hidden={!!fields.annual_sync} label="同一价格对象预计数量（可留空）" name="planned_quantity"><InputNumber min={0} /></Form.Item><Form.Item label="价格生效日期" name="effective_date"><Input type="date" /></Form.Item></div>
        </details>
        {draft.phase === 'purchased' && <><Form.Item label="同一价格对象实际数量" name="purchased_quantity"><InputNumber min={0} /></Form.Item><Form.Item label="订单 / 实际采购汇总依据" name="purchase_evidence"><Input.TextArea rows={2} placeholder="订单号、期间、实际采购量及核对人；器件按件数，整机按台数，不混用" /></Form.Item></>}
        {draft.phase!=='opportunity' && <Alert type="info" message={`同一对象单位价差 ${amounts.unit == null ? '待补' : amounts.unit.toFixed(6)} 元 · 预计采购影响 ${amounts.forecast == null ? '待核对口径/数量' : formatMoney(amounts.forecast)} 元 · 实际采购收益 ${amounts.actual == null ? '尚未确认' : formatMoney(amounts.actual)} 元`} />}
      </> : <><Alert type="info" message="历史金额沿用原口径；没有实际采购依据，不视为实际采购收益。可勾选上方选项完善成果阶段。" /><div className="quote-follow-grid"><Form.Item label="预计争取（原口径 ¥）" name="forecast_saving"><InputNumber min={0} precision={2} /></Form.Item><Form.Item label="已确认降本（原口径 ¥）" name="realized_saving"><InputNumber min={0} precision={2} /></Form.Item></div></>}
      {sourceError && <Alert type="error" message="报价依据读取失败" description={sourceError} />}
      {!fields.use_confirmation && <Form.Item label="关联确认报价 / 冻结 BOM" name="realized_source"><Select showSearch optionFilterProp="label" allowClear options={sources} placeholder="选择来源，保存时核验项目、价格和报价有效性" /></Form.Item>}
      <Form.Item hidden={fields.use_confirmation && draft.phase==='opportunity'} label="实现依据说明" name="realized_evidence"><Input disabled={!!selectedSource} placeholder="关联来源后自动记录文件、批次、明细行和确认价格；其他事项可手写依据" /></Form.Item>
      {((fields.use_confirmation && draft.phase!=='opportunity') || priorSync) && <>
        <Form.Item name="annual_sync" valuePropName="checked"><Checkbox disabled={!priorSync && !['effective','purchased'].includes(draft.phase)}>同步年度测算与手账</Checkbox></Form.Item>
        {fields.annual_sync && <>
          <Alert type="info" message="沿用已确认前后价，只需核对本年度生效期间的预计数量；实际采购收益仍按订单单独确认。修改会更新同一条测算和手账。" />
          <div className="quote-follow-grid"><Form.Item label="测算年度" name="annual_year" rules={[{required:true,message:'请选择测算年度'}]}><InputNumber min={2000} max={2100} precision={0} /></Form.Item><Form.Item label={`该价格对象生效期内预计采购数量（${String(selectedSource || '').startsWith('bom_version:')?'台':'件'}）`} name="annual_quantity" rules={[{required:true,type:'number',min:0.000001,message:'请填写对应价格对象的有效数量'}]}><InputNumber min={0} /></Form.Item></div>
          {priorSync && Number(fields.annual_year)!==priorSync.year && <Form.Item name="annual_year_change_confirmed" valuePropName="checked"><Checkbox>更换年度会调整这条测算的年度，不保留两年并列测算；已确认更换</Checkbox></Form.Item>}
          {String(selectedSource || '').startsWith('bom_version:') && syncContext?.projectExpectedQuantity != null && <Button type="link" disabled={saving} onClick={()=>form.setFieldValue('annual_quantity',syncContext.projectExpectedQuantity)}>采用项目预计数量 {syncContext.projectExpectedQuantity} 台，仍须核对年度与生效期间</Button>}
          <Form.Item name="annual_confirmed" valuePropName="checked"><Checkbox>已确认年度、生效期间及数量对象，且未重复计入其他成果</Checkbox></Form.Item>
          <Alert type="info" message={`本年度预计采购影响：${amounts.unit!=null && Number(fields.annual_quantity)>0 ? `¥${formatMoney((amounts.unit*Number(fields.annual_quantity)))}`:'待核对数量和前后价'}；采用关联报价 / BOM 的已确认价格，属于测算。`} />
        </>}
        {priorSync && !fields.annual_sync && <Alert type="warning" message="保存后撤回该条年度测算，原跟进和手账证据保留。" />}
        {syncError && (fields.annual_sync || priorSync) && <Alert type="error" message={syncError} />}
      </>}
      <div className="quote-follow-grid"><Form.Item label="负责人（可选）" name="owner"><Input /></Form.Item><Form.Item label="下次跟进日期（可选）" name="due_date"><Input type="date" /></Form.Item></div>
    </Form>
  </Modal>;
}
