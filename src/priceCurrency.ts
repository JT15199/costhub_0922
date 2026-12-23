export const PRICE_CURRENCIES = ['CNY', 'USD', 'EUR', 'JPY', 'HKD', 'GBP', 'KRW', 'TWD', 'CAD', 'AUD'];
const labels: Record<string, string> = { 人民币:'CNY', 人民币元:'CNY', 元:'CNY', RMB:'CNY', 美元:'USD', 美金:'USD', 欧元:'EUR', 日元:'JPY', 港币:'HKD', 港元:'HKD', 英镑:'GBP', 韩元:'KRW', 台币:'TWD', 加元:'CAD', 澳元:'AUD' };
export const currencyTerms = [...PRICE_CURRENCIES, ...Object.keys(labels).filter(key=>key!=='元')];
const markers=currencyTerms.map(key=>({key,pattern:/^[A-Z]+$/.test(key)?new RegExp('(?:^|[^A-Z])'+key+'(?:$|[^A-Z])'):null}));
export function currencyCodes(value:unknown){
  const raw=String(value??'').normalize('NFKC').trim().toUpperCase();
  if(raw==='元')return ['CNY'];
  return markers.filter(({key,pattern})=>pattern?pattern.test(raw):raw.includes(key)).map(({key})=>labels[key] || key);
}

// Both the history importer and the RMB-only catalog must see the same declarations.
export const currencyColumn = (value: unknown) =>
  /^(?:(?:报价|单价|交易|结算|计价|采购|原)?(?:币种|币别|币制|货币)|(?:price|quote|settlement)?currency|ccy)(?:代码|code)?[:：]?$/i
    .test(String(value ?? '').normalize('NFKC').replace(/[\s_-]+/g,''));

export function currencyDeclaration(row:unknown[],i:number){
  const [key,...tail]=String(row[i]??'').normalize('NFKC').split(':');
  if(!currencyColumn(key))return;
  return tail.join(':').trim() || String(row[i+1]??'').trim();
}
