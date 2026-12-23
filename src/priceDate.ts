// 只接受用户提供的报价/生效日期，不从导入或编辑时间推断。
export function priceDate(value: unknown, now = new Date()): string {
  if (value == null || value === '') return '';
  const text = String(value).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const date = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
  if (!date || date.getFullYear() !== Number(match![1]) || date.getMonth() + 1 !== Number(match![2]) || date.getDate() !== Number(match![3]) || date > now) {
    throw new Error('价格依据日期须为真实且不晚于今天的 YYYY-MM-DD 日期');
  }
  return text;
}
