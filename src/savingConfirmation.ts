import { priceDate } from './priceDate';
export type SavingPhase = 'opportunity' | 'agreed' | 'effective' | 'purchased';
export interface SavingDetail {
  phase: SavingPhase; beforePrice: number | null; afterPrice: number | null; plannedQuantity: number | null;
  purchasedQuantity: number | null; effectiveDate: string; sameBasisConfirmed: boolean; purchaseEvidence: string;
  beforeSource?: { type:'quote_line'|'bom_version'; id:number; fingerprint:string };
}
export const SAVING_PHASES: Record<SavingPhase,string> = { opportunity:'发现机会', agreed:'供应商同意', effective:'新价格生效', purchased:'实际采购发生' };
export function savingDetail(value: unknown): SavingDetail | null {
  let row: any = value;
  if (typeof row === 'string') { try { row = JSON.parse(row); } catch { throw new Error('收益记录格式无效'); } }
  if (!row || !row.phase) return null;
  if (!Object.hasOwn(SAVING_PHASES,row.phase)) throw new Error('收益阶段无效');
  const source = row.beforeSource;
  if (source !== undefined && (!source || !['quote_line','bom_version'].includes(source.type) || !Number.isSafeInteger(source.id) || source.id<=0 || typeof source.fingerprint!=='string' || !/^[a-f0-9]{64}$/i.test(source.fingerprint))) throw new Error('原价格依据无效，请重新选择已审报价或 BOM 版本');
  const number = (v: unknown) => v == null || v === '' ? null : Number(v);
  return { phase:row.phase, beforePrice:number(row.beforePrice),afterPrice:number(row.afterPrice),plannedQuantity:number(row.plannedQuantity),
    purchasedQuantity:number(row.purchasedQuantity),effectiveDate:String(row.effectiveDate || ''),sameBasisConfirmed:row.sameBasisConfirmed === true,purchaseEvidence:String(row.purchaseEvidence || '').trim(),...(source ? {beforeSource:{type:source.type,id:source.id,fingerprint:source.fingerprint}} : {}) };
}
export type MeasurePriceBasis = { type:'quote_line'|'bom_version'; id:number; price:number; identity:string; terms:string; fingerprint:string; label:string };
export function comparableMeasurePrices(before:MeasurePriceBasis,after:MeasurePriceBasis) {
  if (before.type!==after.type || before.id===after.id || !before.identity || before.identity!==after.identity || !before.terms || before.terms!==after.terms) throw new Error('原、新依据不是同一配置、规格、用量或商业口径；请重新选择同一对象，不能自动填价');
  if (![before.price,after.price].every(v=>Number.isFinite(v) && v>=0)) throw new Error('所选依据缺少有效价格，请先审核报价');
  return {beforePrice:before.price,afterPrice:after.price,beforeSource:{type:before.type,id:before.id,fingerprint:before.fingerprint}};
}
export function savingAmounts(detail: SavingDetail) {
  const unit = detail.beforePrice != null && detail.afterPrice != null ? Math.round((detail.beforePrice-detail.afterPrice)*1e6)/1e6 : null;
  return { unit, forecast:detail.sameBasisConfirmed && unit != null && detail.plannedQuantity != null ? unit*detail.plannedQuantity : null,
    actual:detail.phase === 'purchased' && unit != null && detail.purchasedQuantity != null ? unit*detail.purchasedQuantity : null };
}
export function validateSaving(detail: SavingDetail, hasSource: boolean) {
  for (const value of [detail.beforePrice,detail.afterPrice,detail.plannedQuantity,detail.purchasedQuantity]) {
    if (value != null && (!Number.isFinite(value) || value < 0)) throw new Error('价格和采购量须为非负有效数字');
  }
  if (detail.effectiveDate) priceDate(detail.effectiveDate);
  if (detail.phase !== 'opportunity' && (!detail.sameBasisConfirmed || savingAmounts(detail).unit == null || savingAmounts(detail).unit! < 0 || !hasSource)) throw new Error('确认成果需同规格、同商业口径的前后价格及关联报价/BOM依据');
  if (['effective','purchased'].includes(detail.phase) && !detail.effectiveDate) throw new Error('请提供价格生效日期');
  if (detail.phase === 'purchased' && (!(Number(detail.purchasedQuantity) > 0) || !detail.purchaseEvidence)) throw new Error('实际收益需实际采购数量及订单/汇总确认依据');
}
