import { useEffect, useRef, useState } from 'react';
import { Button, InputNumber, Modal, Select, Spin, Table } from 'antd';
import { Alert, message } from '../uiFeedback';
import { getPlatformFeeContext, saveCategoryPlatformFees } from '../db';
import { platformFeeBasis } from '../platformFee';

export default function PlatformFeeManager({ open, onClose, onChanged }: { open: boolean; onClose: () => void; onChanged: () => Promise<void> }) {
  const [context, setContext] = useState<{ categories: any[]; projects: any[] } | null>(null);
  const [ids, setIds] = useState<number[]>([]), [rate, setRate] = useState<number | null>(null);
  const [loading, setLoading] = useState(false), [saving, setSaving] = useState(false), [error, setError] = useState('');
  const readSeq = useRef(0);
  const load = async () => {
    const seq = ++readSeq.current;
    setLoading(true); setError(''); setContext(null);
    try { const next=await getPlatformFeeContext();if(seq===readSeq.current)setContext(next); }
    catch (e) { if(seq===readSeq.current)setError(`预览读取失败：${String(e)}。请重新读取后继续。`); }
    finally { if(seq===readSeq.current)setLoading(false); }
  };
  useEffect(() => { if (open) { setIds([]); setRate(null); void load(); } return () => { readSeq.current++; }; }, [open]);
  const selected = context?.categories.filter(c => ids.includes(Number(c.id))) || [];
  const projects = context?.projects.filter(p => selected.some(c => c.name === (p.category || '未分类'))) || [];
  const save = async () => {
    if (!context || !ids.length || rate == null) return;
    setSaving(true); setError(''); let saved = false;
    try {
      const result = await saveCategoryPlatformFees(ids, rate, platformFeeBasis(context.categories, context.projects, ids)); saved = true;
      await onChanged();
      message.success(result.categories || result.projects ? `已统一设置 ${selected.length} 个品类，更新 ${result.projects} 个项目及其 SKU 核算` : '已是当前分摊费率，无需重复保存');
      onClose();
    } catch (e) {
      if(saved)setContext(null);
      setError(saved ? `分摊费已保存，页面刷新失败：${String(e)}。请重新读取项目，不必再次保存。` : `分摊费未保存：${String(e)}`);
    } finally { setSaving(false); }
  };
  return <Modal className="platform-fee-modal" title="平台分摊费" open={open} width={640} onCancel={saving ? undefined : onClose} closable={!saving} maskClosable={!saving} keyboard={!saving}
    footer={<><Button disabled={saving} onClick={onClose}>关闭</Button><Button type="primary" loading={saving} disabled={loading || !context || !ids.length || rate == null || !Number.isFinite(rate) || rate < 0 || rate > 100} onClick={() => void save()}>应用到所选品类</Button></>}>
    <p>按品类统一设置，整机成本 = BOM 成本 + BOM 成本 × 平台分摊费率。同类新项目自动沿用。</p>
    {error && <Alert type="error" showIcon message={error} action={<Button size="small" disabled={saving || loading} onClick={() => void load()}>刷新预览</Button>} />}
    {loading ? <Spin /> : context && <>
      <label style={{ display: 'block', marginBottom: 12 }}>选择品类
        <Select aria-label="平台分摊费品类" mode="multiple" style={{ width: '100%', marginTop: 6 }} placeholder="可选择多个品类" value={ids} disabled={saving} onChange={setIds} options={context.categories.map(c => ({ value: Number(c.id), label: c.name }))} />
      </label>
      <label style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>统一分摊费率
        <InputNumber aria-label="统一平台分摊费率" addonAfter="%" min={0} max={100} value={rate} disabled={saving} onChange={setRate} placeholder="例如 3" />
      </label>
      <Table aria-label="平台分摊费预览" size="small" rowKey="id" pagination={false} scroll={{ y: 200 }} dataSource={selected.length ? selected : context.categories} columns={[
        { title: '品类', dataIndex: 'name' },
        { title: '当前统一费率', dataIndex: 'platform_fee_rate', render: (value: number | null) => value == null ? '未统一，沿用项目现值' : `${value}%` },
        { title: '项目数', render: (_: unknown, c: any) => context.projects.filter(p => (p.category || '未分类') === c.name).length },
        { title: '应用后', render: () => selected.length && rate != null ? `${rate}%` : '—' },
      ]} />
      {!!selected.length && <p role="status">将应用到 {selected.length} 个品类、{projects.length} 个项目及其全部 SKU。{projects.some(p => !selected.some(c => c.name === (p.category || '未分类') && c.platform_fee_rate === p.platform_fee_rate)) ? '部分项目现有费率不同，应用后将统一。' : ''}</p>}
      {!!projects.length && <details><summary>查看受影响项目及当前费率</summary><div style={{maxHeight:180,overflow:'auto'}}>{projects.map(p=><p key={p.id} style={{margin:'6px 0'}}>{p.code} · {p.name} · {p.category || '未分类'}：{String(p.platform_fee_rate ?? 0)}% → {rate == null ? '待填写' : `${rate}%`}</p>)}</div></details>}
      <p style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>只更新当前核算。原 BOM、供应商正式报价、已冻结版本和已确认降本成果保留；保存前自动创建完整恢复点。</p>
    </>}
  </Modal>;
}
