import type { SkuCostResult } from './skuCalc';
import { formatMoney } from './formatMoney';

export const platformMoney = (value: number | null) => value == null ? '待录入' : formatMoney(value);

export function validPlatformFeeRate(value: unknown): number {
  if (value == null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) throw new Error('平台分摊费率须为 0–100% 的数字，请在「平台分摊费」中核对');
  return value;
}

export function costWithPlatformFee(bomCost: number | null, rate: unknown) {
  try {
    const feeRate = validPlatformFeeRate(rate);
    if (bomCost == null) return { total: null, fee: null, error: 'BOM 成本待核对' };
    const fee = bomCost * (feeRate / 100), total = bomCost + fee;
    if (!Number.isFinite(bomCost) || bomCost < 0 || !Number.isFinite(fee) || !Number.isFinite(total)) throw new Error('整机成本超出有效范围，请核对 BOM 金额及平台分摊费率');
    return { total, fee, error: '' };
  } catch (error) { return { total: null, fee: null, error: (error as Error).message }; }
}

// BOM 差异计算仍保持原值；仅整机核算与展示包含平台分摊费。
export function skuWithPlatformFee(bom: SkuCostResult, rate: unknown) {
  const whole = costWithPlatformFee(bom.issues.length ? null : bom.cost, rate);
  const delta = whole.total == null || bom.delta == null ? 0 : bom.delta * (1 + validPlatformFeeRate(rate) / 100);
  const issues = [...bom.issues];
  if (!issues.length && whole.error) issues.push(whole.error);
  if (!Number.isFinite(delta)) issues.push('配置价差超出有效范围，请核对 BOM 金额');
  return { cost: whole.total ?? 0, delta, issues, bomCost: bom.cost, platformFee: whole.fee, planned:bom.planned };
}

export function platformFeeBasis(categories: any[], projects: any[], ids: number[]) {
  const selected = categories.filter(c => ids.includes(Number(c.id))).sort((a, b) => Number(a.id) - Number(b.id));
  const names = new Set(selected.map(c => c.name));
  return JSON.stringify([
    selected.map(c => [c.id, c.name, c.platform_fee_rate ?? null]),
    projects.filter(p => names.has(p.category || '未分类')).sort((a, b) => Number(a.id) - Number(b.id)).map(p => [p.id, p.code, p.name, p.category || '未分类', p.platform_fee_rate ?? 0]),
  ]);
}
