import * as XLSX from 'xlsx';
import type { QuoteWorkbook, ReviewSheet } from './quoteImportReview';
import { quoteNumber } from './tenderQuote';

export type PriceFrequency = 'day' | 'month' | 'quarter' | 'year';
export type PriceMeta = { name: string; spec: string; unit: string; currency: string; basis: string; frequency: PriceFrequency };
export type PriceMapping = { header: number; layout: 'wide' | 'long'; date: number; columns: number[]; name: number; price: number; spec: number; unit: number; currency: number; basis: number; frequency: PriceFrequency | 'auto' };
export type PriceReviewRow = { key: string; seriesKey: string; period: string; price: number | null; originalPrice: unknown; originalDate: unknown; source_sheet: string; source_row: number; source_column: number; included: boolean };
export type PriceDraft = { workbook: QuoteWorkbook; mappings: Record<string, PriceMapping>; series: Record<string, PriceMeta>; rows: PriceReviewRow[]; regions?:PriceRegion[] };
export type PriceFieldRef = { cell?:string; column?:string; row?:number; value?:string };
export type PriceRegion = { sheet:string; startRow:number; endRow?:number; layout:'long'|'wide'|'matrix'; dateColumn?:string; dateRow?:number; priceColumn?:string; priceColumns?:string[]; yearCell?:string; frequency?:PriceMapping['frequency']; name?:PriceFieldRef; spec?:PriceFieldRef; unit?:PriceFieldRef; currency?:PriceFieldRef; basis?:PriceFieldRef };
export type RecognizedPriceDraft = PriceDraft & { regions?:PriceRegion[] };
export type MaterialPriceSeries = PriceMeta & { id: number; pinned: number };
export type MaterialPricePoint = { id: number; series_id: number; period: string; price: number | null; import_id: number; source_file_name: string; source_sheet: string; source_row: number; source_column: number };
export const priceSeriesKey = (meta: PriceMeta) => JSON.stringify([meta.name.trim(), meta.spec.trim(), meta.unit.trim(), meta.currency.trim().toUpperCase(), meta.basis.trim(), meta.frequency]);
export const priceToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** Unambiguous calendar periods only; workbook date system is preserved. */
export function parsePricePeriod(value: unknown, frequency: PriceMapping['frequency'] = 'auto', date1904 = false): { period: string; frequency: PriceFrequency } | null {
  let text = String(value ?? '').trim();
  if(/^\d{6}$/.test(text))text=`${text.slice(0,4)}-${text.slice(4)}`;
  else if(/^\d{8}$/.test(text))text=`${text.slice(0,4)}-${text.slice(4,6)}-${text.slice(6)}`;
  else text=text.replace(/^(\d{4})\.(\d{1,2})(?:\.(\d{1,2}))?$/,(_,y,m,d)=>`${y}-${m}${d?`-${d}`:''}`);
  if (typeof value === 'number' && text===String(value) && !(Number.isInteger(value) && value >= 1900 && value <= 2100)) {
    const date = XLSX.SSF.parse_date_code(value, { date1904 });
    if (!date) return null;
    text = `${date.y}-${date.m}-${date.d}`;
  }
  const quarter = text.match(/^(\d{4})\s*[-年]?\s*(?:Q([1-4])|第?([1-4])季度)$/i);
  if (quarter) return frequency === 'auto' || frequency === 'quarter' ? { period: `${quarter[1]}-Q${quarter[2] || quarter[3]}`, frequency: 'quarter' } : null;
  const match = text.match(/^(\d{4})(?:[-/年](\d{1,2})(?:[-/月](\d{1,2})日?)?月?)?(?:年|[ T]00:00:00)?$/);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2] || 1), day = Number(match[3] || 1), date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || year > 2100 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  const actual = frequency === 'auto' ? match[3] ? 'day' : match[2] ? 'month' : 'year' : frequency;
  if ((actual === 'day' && !match[3]) || (['month', 'quarter'].includes(actual) && !match[2])) return null;
  const period = actual === 'year' ? String(year) : actual === 'quarter' ? `${year}-Q${Math.ceil(month / 3)}` : `${year}-${String(month).padStart(2, '0')}${actual === 'day' ? '-' + String(day).padStart(2, '0') : ''}`;
  return { period, frequency: actual };
}

/** AI supplies small extraction rules; every price is read from the original cells by the program. */
export function prepareRecognizedPrices(workbook:QuoteWorkbook,regions:PriceRegion[]):RecognizedPriceDraft {
  if(!Array.isArray(regions) || !regions.length || regions.length>100)throw new Error('请提供 1–100 个原表区域；不转录价格行');
  const draft:RecognizedPriceDraft={workbook,mappings:{},regions,series:{},rows:[]},seen=new Set<string>();
  const column=(value:unknown)=>{if(typeof value!=='string' || !/^[A-Z]{1,2}$/i.test(value))throw new Error('列号使用 A、B 等原 Excel 列名');const c=XLSX.utils.decode_col(value.toUpperCase());if(c>=100)throw new Error('原表最多读取 100 列');return c;};
  const canonical=(value:string)=>value.normalize('NFKC').replace(/[\s，,、：:（）()\[\]/_-]/g,'').toUpperCase();
  for(const region of regions){
    const sheet=workbook.sheets.find(s=>s.name===region?.sheet);
    if(!sheet || !['long','wide','matrix'].includes(region.layout) || !Number.isSafeInteger(region.startRow) || region.startRow<1 || !Number.isSafeInteger(region.endRow ?? sheet.rows.length) || (region.endRow ?? sheet.rows.length)>sheet.rows.length || (region.endRow ?? sheet.rows.length)<region.startRow || !['auto','day','month','quarter','year'].includes(region.frequency || 'auto'))throw new Error('区域工作表、起止原行、排布或频率无效');
    const cell=(address:string)=>{if(address==='sheet')return sheet.name;if(!/^[A-Z]{1,2}[1-9]\d*$/i.test(address))throw new Error('字段依据使用实际单元格 A1 或 sheet');const p=XLSX.utils.decode_cell(address.toUpperCase());if(p.r>=sheet.rows.length || p.c>=100)throw new Error('字段依据超出原表');return sheet.rows[p.r]?.[p.c];};
    let year:number|undefined;
    if(region.yearCell){const raw=String(cell(region.yearCell) ?? ''),match=raw.match(/(?:^|\D)(19\d{2}|20\d{2}|2100)(?:年|$|\D)/g);if(match?.length!==1)throw new Error('年份依据不唯一，请使用明确年份单元格');year=Number(match[0].match(/\d{4}/)![0]);}
    const field=(ref:PriceFieldRef|undefined,r:number,c:number,key:string)=>{
      if(!ref)return '';
      if(typeof ref!=='object' || Array.isArray(ref) || [ref.cell!=null,ref.column!=null,ref.row!=null].filter(Boolean).length!==1)throw new Error(`${key}须关联唯一原单元格、原列或原行`);
      if(ref.row!=null && (!Number.isSafeInteger(ref.row) || ref.row<1 || ref.row>sheet.rows.length))throw new Error(`${key}依据原行无效`);
      const raw=ref.cell!=null?cell(ref.cell):ref.column!=null?sheet.rows[r]?.[column(ref.column)]:sheet.rows[ref.row!-1]?.[c],text=String(raw ?? '').trim();
      if(ref.value==null)return text;
      if(typeof ref.value!=='string' || ref.value.length>300)throw new Error(`${key}识别值无效`);
      const value=ref.value.trim(),aliases:Record<string,string[]>={CNY:['CNY','RMB','人民币','元','￥','¥'],USD:['USD','美元','美金','$'],EUR:['EUR','欧元','€'],INDEX:['指数','INDEX']};
      const candidates=key==='currency'?aliases[value.toUpperCase()] || [value]:[value];
      if(key==='currency' && value){const hits=new Set<string>();if(/USD|美元|美金|\$/i.test(text))hits.add('USD');if(/EUR|欧元|€/i.test(text))hits.add('EUR');if(/CNY|RMB|人民币|￥|¥|(?<!美|欧)元/i.test(text))hits.add('CNY');if(/INDEX|指数/i.test(text))hits.add('INDEX');if(hits.size && (hits.size!==1 || !hits.has(value.toUpperCase())))throw new Error(`${sheet.name} 币种依据有歧义，请使用单一币种原单元格`);}
      if(key==='unit' && value && /[万千]/.test(text) && !/[万千]/.test(value) && new RegExp(`[万千]\\s*${value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}`,'i').test(text))throw new Error('单位的万/千数量级不能省略；价格保持原单位，不自动换算');
      if(value && !candidates.some(v=>canonical(text).includes(canonical(v))))throw new Error(`${sheet.name} ${key}“${value}”在指定来源中没有依据，请保持原文或留空待确认`);
      return value;
    };
    const dates=region.layout==='matrix'?region.dateRow:null;
    if(region.layout==='matrix' && (!Number.isSafeInteger(dates) || dates!<1 || dates!>sheet.rows.length))throw new Error('横向月份须提供真实日期表头行');
    const prices=region.layout==='long'?[column(region.priceColumn)]:region.priceColumns?.map(column);
    if(!prices?.length || new Set(prices).size!==prices.length)throw new Error('请指定实际价格列，不纳入合计、序号或备注列');
    const dc=region.layout==='matrix'?null:column(region.dateColumn);
    if(dc!=null && prices.includes(dc))throw new Error('日期列不能同时作为价格列');
    for(let r=region.startRow-1;r<(region.endRow ?? sheet.rows.length);r++)for(const c of prices){
      const source=sheet.rows[r];if(!source?.some(v=>v!=='' && v!=null))continue;
      const originalDate=region.layout==='matrix'?sheet.rows[dates!-1]?.[c]:source[dc!];
      if((originalDate==null || originalDate==='') && (source[c]==null || source[c]===''))continue;
      let date=originalDate;
      if(year!=null && /^(?:[1-9]|1[0-2])月?$/.test(String(date).trim()))date=`${year}-${String(date).trim().replace(/月$/,'')}`;
      const parsed=parsePricePeriod(date,region.frequency || 'auto',workbook.date1904),meta:PriceMeta={name:field(region.name,r,c,'name'),spec:field(region.spec,r,c,'spec'),unit:field(region.unit,r,c,'unit'),currency:field(region.currency,r,c,'currency'),basis:field(region.basis,r,c,'basis'),frequency:parsed?.frequency || (region.frequency==='auto' || !region.frequency?'month':region.frequency)};
      const key=`${sheet.name}:${r+1}:${c}`;if(seen.has(key))throw new Error(`${sheet.name} 第 ${r+1} 行 ${XLSX.utils.encode_col(c)} 列被重复提取，请缩小区域`);seen.add(key);
      const seriesKey=priceSeriesKey(meta);draft.series[seriesKey]=meta;
      draft.rows.push({key,seriesKey,period:parsed?.period || String(date ?? ''),price:quoteNumber(source[c]),originalDate,originalPrice:source[c],source_sheet:sheet.name,source_row:r+1,source_column:c,included:true});
      if(draft.rows.length>50000)throw new Error('一次最多 50000 个价格点，请按年份拆分');
    }
  }
  if(!draft.rows.length)throw new Error('指定区域没有日期价格记录，请核对原行列');
  return draft;
}

export function suggestPriceMapping(sheet: ReviewSheet): PriceMapping {
  const dateHeader = /^(日期|时间|月份|年月|年份|期间|date|month|year|period)(?:[（(].*)?$/i;
  const header = Math.max(0, sheet.rows.slice(0, 20).findIndex(row => row.some(cell => dateHeader.test(String(cell).trim()))));
  const labels = (sheet.rows[header] || []).map(cell => String(cell).trim());
  const find = (pattern: RegExp) => labels.findIndex(label => pattern.test(label));
  const name = find(/^(原材|原材料|物料|材料|品种|名称|material|name)$/i), price = find(/^(价格|单价|均价|price|value)(?:[（(].*)?$/i);
  const date = labels.findIndex(label => dateHeader.test(label));
  return { header, layout: name >= 0 && price >= 0 ? 'long' : 'wide', date, name, price, spec: find(/^(规格|牌号|spec|grade)$/i), unit: find(/^(单位|unit)$/i), currency: find(/^(币种|货币|currency)$/i), basis: find(/^(口径|价格口径|basis)$/i), frequency: 'auto',
    columns: labels.flatMap((label, column) => column !== date && label && sheet.rows.slice(header + 1, header + 6).some(row => quoteNumber(row[column]) != null) ? [column] : []) };
}

export function preparePriceDraft(workbook: QuoteWorkbook, mappings: Record<string, PriceMapping>, existing: MaterialPriceSeries[] = []): PriceDraft {
  const rows: PriceReviewRow[] = [], series: Record<string, PriceMeta> = {};
  for (const sheet of workbook.sheets) {
    const mapping = mappings[sheet.name];
    if (!mapping) continue;
    if (!Number.isInteger(mapping.header) || mapping.header < 0 || mapping.header >= sheet.rows.length || mapping.date < 0 || (mapping.layout === 'long' && (mapping.name < 0 || mapping.price < 0))) throw new Error(`${sheet.name} 的表头或列映射不完整`);
    const columns = mapping.layout === 'long' ? [mapping.price] : mapping.columns;
    if (!columns.length || columns.some(column => !Number.isInteger(column) || column < 0 || column >= 100 || column === mapping.date)) throw new Error(`${sheet.name} 请选择正确的价格列`);
    for (let index = mapping.header + 1; index < sheet.rows.length; index++) {
      const original = sheet.rows[index];
      if (!original?.some(cell => cell !== '' && cell != null)) continue;
      for (const column of columns) {
        const parsed = parsePricePeriod(original[mapping.date], mapping.frequency, workbook.date1904);
        const label = mapping.layout === 'long' ? original[mapping.name] : sheet.rows[mapping.header]?.[column];
        const name = /^(价格|单价|均价|price|value)$/i.test(String(label).trim()) ? sheet.name : String(label || '').trim();
        const get = (column: number) => mapping.layout === 'long' && column >= 0 ? String(original[column] ?? '').trim() : '';
        const meta: PriceMeta = { name, spec: get(mapping.spec), unit: get(mapping.unit), currency: get(mapping.currency), basis: get(mapping.basis), frequency: parsed?.frequency || (mapping.frequency === 'auto' ? 'day' : mapping.frequency) };
        const candidates = existing.filter(item => item.name === name && item.spec === meta.spec && item.frequency === meta.frequency);
        // Existing metadata is only a visible suggestion; the reviewer confirms the actual price basis.
        if (candidates.length === 1) for (const key of ['unit', 'currency', 'basis'] as const) if (!meta[key]) meta[key] = candidates[0][key];
        const seriesKey = `${sheet.name}:${mapping.layout === 'wide' ? column : priceSeriesKey(meta)}`;
        series[seriesKey] = meta;
        rows.push({ key: `${sheet.name}:${index + 1}:${column}`, seriesKey, period: parsed?.period || String(original[mapping.date] ?? ''), price: quoteNumber(original[column]), originalPrice: original[column], originalDate: original[mapping.date], source_sheet: sheet.name, source_row: index + 1, source_column: column, included: true });
      }
    }
  }
  if (!rows.length) throw new Error('没有识别到价格记录，请调整表头、排布和列映射');
  if (rows.length > 50000) throw new Error('单次最多 50000 个价格点，请按年份或物料拆分文件');
  return { workbook, mappings, rows, series };
}

export function priceMetaErrors(meta: PriceMeta) {
  const errors: Partial<Record<'name'|'spec'|'unit'|'currency'|'basis',string>> = {};
  for (const [field,label,limit] of [['name','物料名称',120],['spec','规格',200],['unit','单位',40],['currency','币种',20],['basis','价格口径',300]] as const) {
    if (field!=='spec' && !meta?.[field]?.trim()) errors[field]=`请填写${label}；以原资料为准。`;
    else if (meta?.[field]?.length>limit) errors[field]=`${label}最多 ${limit} 个字，请精简。`;
  }
  return errors;
}
export function priceRowIssue(row: PriceReviewRow, meta: PriceMeta, today = priceToday()): string {
  const metaIssues=priceMetaErrors(meta);
  if (Object.values(metaIssues).some(issue=>issue?.startsWith('请填写'))) return '补齐物料、单位、币种和价格口径';
  if (Object.keys(metaIssues).length) return '物料或价格口径文字过长，请精简';
  const parsed = parsePricePeriod(row.period, meta.frequency);
  if (!parsed || parsed.period !== row.period) return '日期须与频率一致：YYYY-MM-DD / YYYY-MM / YYYY-Q1 / YYYY';
  const current = meta.frequency === 'quarter' ? `${today.slice(0, 4)}-Q${Math.ceil(Number(today.slice(5, 7)) / 3)}` : today.slice(0, row.period.length);
  if (row.period > current) return '未来期间不作为实际价格导入';
  if (row.price != null && !Number.isFinite(row.price)) return '价格必须为有限数字';
  if (row.price == null && String(row.originalPrice ?? '').trim() && quoteNumber(row.originalPrice) == null && !/^(?:N\/A|NA|#N\/A|暂无|缺价|待补|未报价|未发布|空|[-—–])$/i.test(String(row.originalPrice).trim())) return '原价不是有效数字，请填价格或明确排除此行';
  return '';
}

export function priceDraftErrors(draft: PriceDraft) {
  const errors=new Map<string,{field:'meta'|'period'|'price';message:string}>(), groups=new Map<string,PriceReviewRow[]>();
  for (const row of draft.rows.filter(row=>row.included)) {
    const meta=draft.series[row.seriesKey],issue=priceRowIssue(row,meta);
    if (issue) { errors.set(row.key,{field:Object.keys(priceMetaErrors(meta)).length?'meta':/日期|期间/.test(issue)?'period':'price',message:issue}); continue; }
    const identity=`${priceSeriesKey(meta)}|${row.period}`;
    const group=groups.get(identity) || [];group.push(row);groups.set(identity,group);
  }
  for (const group of groups.values()) if (group.some(row=>row.price!==group[0].price)) for (const row of group) errors.set(row.key,{field:'price',message:`${draft.series[row.seriesKey].name} / ${row.period} 同一文件有不同价格，请修改或排除冲突行`});
  return errors;
}

export function reviewedPrices(draft: PriceDraft) {
  const errors=priceDraftErrors(draft);
  for (const row of draft.rows) if (errors.has(row.key)) throw new Error(`${row.source_sheet} 第${row.source_row}行：${errors.get(row.key)!.message}`);
  const result: { row: PriceReviewRow; meta: PriceMeta; identity: string }[] = [], seen = new Map<string, number | null>();
  for (const row of draft.rows.filter(row => row.included)) {
    const meta = draft.series[row.seriesKey];
    const identity = `${priceSeriesKey(meta)}|${row.period}`;
    if (seen.has(identity)) continue;
    seen.set(identity, row.price); result.push({ row, meta, identity });
  }
  if (!result.length) throw new Error('没有纳入的价格记录');
  return result;
}

/** Local preview only: missing metadata stays visible; conflicting/invalid prices never become observations. */
export function priceDraftCharts(draft: PriceDraft) {
  const groups = new Map<string, { key: string; meta: PriceMeta; points: Map<string, { period: string; price: number | null }>; issues: number; conflicts: Set<string> }>();
  for (const row of draft.rows) {
    if (!row.included) continue;
    const meta = draft.series[row.seriesKey], identity = meta.name.trim() ? priceSeriesKey(meta) : row.seriesKey;
    if (!groups.has(identity)) groups.set(identity, { key: row.seriesKey, meta, points: new Map(), issues: 0, conflicts: new Set() });
    const group = groups.get(identity)!;
    const issue = priceRowIssue(row, { ...meta, name: meta.name.trim() || '待确认', unit: meta.unit.trim() || '待确认', currency: meta.currency.trim() || '待确认', basis: meta.basis.trim() || '待确认' });
    if (issue) group.issues++;
    const parsed = parsePricePeriod(row.period, meta.frequency);
    if (!parsed || parsed.period !== row.period) continue;
    const price = issue ? null : row.price, previous = group.points.get(row.period);
    if (previous && previous.price !== price) group.conflicts.add(row.period);
    group.points.set(row.period, { period: row.period, price: group.conflicts.has(row.period) ? null : price });
  }
  return [...groups.values()].map(group => ({ ...group, conflicts: group.conflicts.size, points: [...group.points.values()].sort((a, b) => a.period.localeCompare(b.period)) }));
}

export function priceSummary(points: Pick<MaterialPricePoint, 'period' | 'price'>[]) {
  const latest = points.at(-1), previous = points.at(-2), first = points.find(point => point.price != null);
  const change = (base?: number | null) => latest?.price != null && base != null && base > 0 ? (latest.price - base) / base * 100 : null;
  return { latest, previous, first, change: change(previous?.price), rangeChange: change(first?.price), count: points.filter(point => point.price != null).length };
}

/** Ascending canonical periods of one frequency; anchor the year to the latest record. */
export function priceRecentYear<T extends { period: string }>(points: T[]): T[] {
  const latest = points.at(-1)?.period;
  if (!latest) return points;
  const cutoff = `${Number(latest.slice(0, 4)) - 1}${latest.slice(4)}`;
  return points.filter(point => point.period > cutoff);
}

/** Keep actual observations, including null; never turn a selected period into an average. */
export function priceChartSample<T extends { period: string; price: number | null }>(points: T[], limit = 40) {
  if (points.length <= limit) return { points, sampling: '全部实际记录', truncated: false };
  for (const [length, label] of [[7, '每月'], [4, '每年']] as const) {
    const groups = new Map<string, T>();
    for (const point of points) groups.set(point.period.slice(0, length), point);
    if (groups.size <= limit) return { points: [...groups.values()], sampling: `${label}最后一条实际记录（非均价）`, truncated: false };
  }
  const years = new Map<string, T>();
  for (const point of points) years.set(point.period.slice(0, 4), point);
  return { points: [...years.values()].slice(-limit), sampling: `最近 ${limit} 年的年末实际记录（非均价）`, truncated: true };
}

export function openMaterialPrices(seriesId?: number) {
  sessionStorage.setItem('costhub-material-price-pending', JSON.stringify({ seriesId }));
  window.dispatchEvent(new CustomEvent('costhub-open-material-prices', { detail: { seriesId } }));
}
