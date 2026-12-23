import { Alert, message, validateForm } from '../uiFeedback';
import { useEffect, useState } from 'react';
import { Form, Input, InputNumber, Modal, Select, Table } from 'antd';
import { getCompetitorBOMs, saveCompetitorCostEvidence } from '../db';
import { costEvidence, EVIDENCE_KINDS, costEvidenceFieldErrors } from '../competitorEvidence';

export default function CompetitorCostEvidenceModal({ competitorId, open, onClose, onSaved }: { competitorId:number; open:boolean; onClose:()=>void; onSaved:()=>void|Promise<void> }) {
  const [rows,setRows]=useState<any[]>([]);
  const [selected,setSelected]=useState<any>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [form]=Form.useForm();
  const kind=Form.useWatch('kind',form);
  useEffect(() => {
    if (!open) return;
    let active=true;setRows([]);setSelected(null);setError('');
    getCompetitorBOMs(competitorId).then(r => { if(active) setRows(r); }).catch(e => { if(active) setError(String(e)); });
    return () => { active=false; };
  },[open,competitorId]);
  const select = (row:any) => {
    setSelected(row); form.resetFields();
    form.setFieldsValue(costEvidence(row.cost_evidence_json) || { kind:'estimate',min:row.estimated_cost,max:row.estimated_cost,date:'',source:'',assumption:'' });
  };
  return <Modal open={open} title="竞品 BOM 成本来源与估算区间" width={850} onCancel={() => !busy && onClose()} okText="保存所选明细" confirmLoading={busy} okButtonProps={{ disabled:!selected }} onOk={async () => {
    try {
      const values = await validateForm(form); if (!values) return;setBusy(true);
      const issues=costEvidenceFieldErrors(values);
      if(Object.keys(issues).length){form.setFields(Object.entries(issues).map(([name,error])=>({name,errors:[error!]})));form.scrollToField(Object.keys(issues)[0],{block:'nearest',focus:true});message.error('请修改标红的成本依据后再保存');return;}
      await saveCompetitorCostEvidence(competitorId,selected.id,values);
      const next=await getCompetitorBOMs(competitorId);setRows(next);select(next.find(r => r.id===selected.id));await onSaved();message.success('成本来源已保存');
    } catch(e:any) { if(!e?.errorFields) message.error(String(e)); } finally { setBusy(false); }
  }}>
    <Alert type="info" showIcon message="公开售价、拆机事实与成本估算分别记录。区间为分析假设，来源待补的旧估值不视为已验证报价。" />
    {error && <Alert type="error" message="读取失败" description={error} />}
    <Table size="small" rowKey="id" dataSource={rows} pagination={{ pageSize:6 }} rowSelection={{ type:'radio',selectedRowKeys:selected ? [selected.id] : [],onChange:(_,r) => select(r[0]) }} columns={[
      { title:'模块',dataIndex:'module_name' },{ title:'物料',dataIndex:'part_name' },{ title:'资料类型',render:(_:unknown,r:any) => { const e=costEvidence(r.cost_evidence_json);return e ? EVIDENCE_KINDS[e.kind] : '旧估值，来源待补'; } },
      { title:'单价区间',render:(_:unknown,r:any) => { const e=costEvidence(r.cost_evidence_json);return e?.kind === 'unknown' ? '未知' : e ? `${e.min}～${e.max}` : r.price_state === 'confirmed' ? String(r.estimated_cost) : '待补'; } },
    ]} />
    {selected && <Form layout="vertical" form={form}>
      <p>{selected.part_name} · {selected.part_model || '型号待补'} · 用量 {selected.quantity}</p>
      <Form.Item label="资料类型" name="kind"><Select options={Object.entries(EVIDENCE_KINDS).map(([value,label]) => ({ value,label }))} /></Form.Item>
      {kind !== 'unknown' && <><div className="quote-follow-grid"><Form.Item label="单价下界（人民币）" name="min"><InputNumber min={0} precision={6} /></Form.Item><Form.Item label="单价上界（人民币）" name="max"><InputNumber min={0} precision={6} /></Form.Item></div><Form.Item label="报价 / 资料日期（未知可留空；实际报价必填）" name="date"><Input type="date" /></Form.Item><Form.Item label="来源文件 / 网址 / 内部分析依据" name="source"><Input /></Form.Item><Form.Item label="估算假设、规格对应与缺口" name="assumption"><Input.TextArea rows={3} /></Form.Item></>}
    </Form>}
  </Modal>;
}
