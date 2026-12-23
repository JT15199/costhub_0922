// 仅用于展示；计算、指纹和入库始终使用原始数值。
const formats = new Map<number, Intl.NumberFormat>();
export function formatMoney(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '待补证据';
  if (!Number.isInteger(digits) || digits < 0 || digits > 8) throw new Error('金额展示精度应为 0–8 位');
  if (!formats.has(digits)) formats.set(digits, new Intl.NumberFormat('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false }));
  return formats.get(digits)!.format(Object.is(value, -0) ? 0 : value);
}
