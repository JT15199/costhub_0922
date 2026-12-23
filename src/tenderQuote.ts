import { formatMoney } from './formatMoney';
export type QuotePriceState = 'confirmed' | 'unknown' | 'invalid';
export interface QuoteTerms {
  currency: string;
  tax_mode: string;
  tax_rate?: number | null;
  pricing_mode: string;
  freight_mode?: string;
  freight_amount?: number | null;
  order_quantity?: number | null;
  valid_until?: string;
  lead_time?: string;
  terms_confirmed?: number | boolean;
}

export const emptyQuoteTerms: QuoteTerms = { currency: 'CNY', tax_mode: 'unknown', pricing_mode: 'one_time', freight_mode: 'unknown', terms_confirmed: false };

export function bidPriceBasisLabel(basis: unknown): string {
  if (basis === 'detail_sum') return '按明细计价';
  if (basis === 'confirmed_total') return '已确认整机报价';
  return '价格来源待核对';
}

export function quoteNumber(value: unknown): number | null {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return null;
  if(typeof value==='number')return Number.isFinite(value)?value:null;
  const text=value.normalize('NFKC').trim().replace(/^[￥¥$]\s*/,'');
  const plain=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text);
  const grouped=/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text) || /^[+-]?\d{1,3}(?: \d{3})+(?:\.\d+)?$/.test(text);
  if(!plain && !grouped)return null;
  const n = Number(text.replace(/[, ]/g, ''));
  return Number.isFinite(n) ? n : null;
}

export function resolveQuotePrice(line: { unit_price?: unknown; line_total?: unknown; quantity?: unknown; price_state?: string }) {
  const quantity = quoteNumber(line.quantity);
  let unitPrice = quoteNumber(line.unit_price);
  let lineTotal = quoteNumber(line.line_total);
  let state: QuotePriceState = 'confirmed';
  if (line.price_state === 'invalid') state = 'invalid';
  else if (line.price_state === 'unknown' || (unitPrice == null && lineTotal == null)) state = 'unknown';
  else if ( quantity == null || quantity <= 0 || (unitPrice != null && unitPrice < 0) || (lineTotal != null && lineTotal < 0)) state = 'invalid';
  else {
    if (unitPrice == null) unitPrice = lineTotal! / quantity!;
    if (lineTotal == null) lineTotal = unitPrice! * quantity!;
    if (!Number.isFinite(unitPrice) || !Number.isFinite(lineTotal) || !Number.isFinite(unitPrice * quantity!) || Math.abs(lineTotal - unitPrice * quantity!) > 0.01) state = 'invalid';
    // Old imports converted blank prices to zero. Without an explicit state, zero must be rechecked.
    if ((!line.price_state || line.price_state === 'legacy') && unitPrice === 0) state = 'unknown';
  }
  return { quantity, unitPrice: state === 'confirmed' ? unitPrice : null, lineTotal: state === 'confirmed' ? lineTotal : null, priceState: state };
}

export function quoteTermsIssues(terms: QuoteTerms, today = new Date().toLocaleDateString('sv-SE')): string[] {
  const issues: string[] = [];
  if (!terms.terms_confirmed) issues.push('报价条件待确认');
  if (!terms.currency || terms.currency === 'unknown') issues.push('币种待确认');
  if (!['inclusive', 'exclusive'].includes(terms.tax_mode)) issues.push('税费待确认');
  if (terms.tax_mode === 'inclusive' && (terms.tax_rate == null || !Number.isFinite(terms.tax_rate) || terms.tax_rate < 0 || terms.tax_rate > 100)) issues.push('税率待确认');
  if (!['one_time', 'volume'].includes(terms.pricing_mode)) issues.push('报价方式待确认');
  if (!['included', 'excluded'].includes(terms.freight_mode || '')) issues.push('运费待确认');
  if (terms.freight_mode === 'excluded' && (terms.freight_amount == null || !Number.isFinite(terms.freight_amount) || terms.freight_amount < 0)) issues.push('运费金额待确认');
  if (terms.order_quantity != null && (!Number.isFinite(terms.order_quantity) || terms.order_quantity <= 0)) issues.push('批量无效');
  if (terms.valid_until) {
    const date = new Date(terms.valid_until + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(terms.valid_until) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== terms.valid_until || terms.valid_until < today) issues.push('报价已过期或有效期无效');
  }
  return issues;
}

export function quoteTermsKey(terms: QuoteTerms): string {
  return JSON.stringify([terms.currency, terms.tax_mode, terms.tax_mode === 'inclusive' ? terms.tax_rate : 0, terms.pricing_mode, terms.freight_mode, terms.freight_mode === 'excluded' ? terms.freight_amount : 0, terms.order_quantity ?? null, (terms.lead_time || '').trim()]);
}

export function quoteTermsLabel(terms: QuoteTerms): string {
  return `${terms.currency || '币种待确认'} · ${terms.tax_mode === 'inclusive' ? `含税 ${terms.tax_rate ?? '?'}%` : terms.tax_mode === 'exclusive' ? '未税' : '税费待确认'} · ${terms.freight_mode === 'included' ? '含运费' : terms.freight_mode === 'excluded' ? `另计运费 ${terms.freight_amount ?? '?'}` : '运费待确认'}${terms.order_quantity ? ` · 批量 ${terms.order_quantity}` : ''}${terms.lead_time ? ` · 交期 ${terms.lead_time}` : ''}`;
}

export function formatQuoteMoney(value: number | null | undefined, currency = 'CNY'): string {
  return value == null || !Number.isFinite(value) ? '待补证据' : `${currency === 'CNY' ? '¥' : currency + ' '}${formatMoney(value)}`;
}
