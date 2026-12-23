import { Checkbox, Input, InputNumber, Select } from 'antd';
import type { QuoteTerms } from '../tenderQuote';

export default function TenderQuoteTermsFields({ value, onChange, showConfirmation=true, showBasis=true }: { value: QuoteTerms; onChange: (value: QuoteTerms) => void; showConfirmation?:boolean;showBasis?:boolean }) {
  const set = (patch: Partial<QuoteTerms>) => onChange({ ...value, terms_confirmed: false, ...patch });
  return <div>
    <div className="quote-follow-grid">
      {showBasis && <><label>币种<Select aria-label="报价币种" value={value.currency} onChange={currency => set({ currency })} options={['CNY', 'USD', 'EUR', 'JPY', 'HKD'].map(v => ({ value: v, label: v }))} style={{ width: '100%' }} /></label><label>税费<Select aria-label="报价税费" value={value.tax_mode} onChange={tax_mode => set({ tax_mode })} options={[{ value: 'unknown', label: '待确认' }, { value: 'exclusive', label: '未税' }, { value: 'inclusive', label: '含税' }]} style={{ width: '100%' }} /></label></>}
      {value.tax_mode === 'inclusive' && <label>税率（%）<InputNumber aria-label="报价税率" min={0} max={100} value={value.tax_rate} onChange={tax_rate => set({ tax_rate })} style={{ width: '100%' }} /></label>}
      <label>报价方式<Select aria-label="报价方式" value={value.pricing_mode} onChange={pricing_mode => set({ pricing_mode })} options={[{ value: 'one_time', label: '一口价' }, { value: 'volume', label: '批量阶梯价' }]} style={{ width: '100%' }} /></label>
      <label>运费<Select aria-label="报价运费" value={value.freight_mode} onChange={freight_mode => set({ freight_mode })} options={[{ value: 'unknown', label: '待确认' }, { value: 'included', label: '已含运费' }, { value: 'excluded', label: '另计运费' }]} style={{ width: '100%' }} /></label>
      {value.freight_mode === 'excluded' && <label>本批次运费（报价币种）<InputNumber aria-label="运费金额" min={0} value={value.freight_amount} onChange={freight_amount => set({ freight_amount })} style={{ width: '100%' }} /></label>}
      <label>适用采购批量（可选）<InputNumber aria-label="适用采购批量" min={1} value={value.order_quantity} onChange={order_quantity => set({ order_quantity })} style={{ width: '100%' }} /></label>
      <label>报价有效至（可选）<Input type="date" aria-label="报价有效至" value={value.valid_until || ''} onChange={e => set({ valid_until: e.target.value })} /></label>
      <label>交期（可选）<Input aria-label="报价交期" placeholder="如：30天" value={value.lead_time || ''} onChange={e => set({ lead_time: e.target.value })} /></label>
    </div>
    {showConfirmation && <Checkbox checked={!!value.terms_confirmed} onChange={e => set({ terms_confirmed: e.target.checked })}>已核对报价条件；可选空白项表示不适用或双方未约定</Checkbox>}
  </div>;
}
