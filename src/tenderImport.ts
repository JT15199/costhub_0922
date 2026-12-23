import * as XLSX from 'xlsx';
import { quoteNumber, resolveQuotePrice } from './tenderQuote';
import type { TenderQuoteLineInput } from './db/tender';
import { makeTenderCanonicalKey } from './tenderAlignment';

export interface ParsedTenderQuote {
  sourceFileName: string;
  sourceFileHash: string;
  supplierName: string;
  lines: TenderQuoteLineInput[];
  totalAmount: number;
  headerRow: number;
  warnings: string[];
}

export type HeaderKey = 'module' | 'name' | 'model' | 'specs' | 'quantity' | 'unitPrice' | 'lineTotal' | 'remark' | 'mainCategory' | 'subCategory' | 'manufacturer' | 'companyPart' | 'supplierPart' | 'unit';

const HEADER_ALIASES: Record<HeaderKey, string[]> = {
  module: ['模块', '功能模块', 'module', 'module name', '模组'],
  name: ['器件名称', '物料名称', '物料', '名称', '品名', 'part name', 'part', 'item'],
  model: ['型号', '料号', '物料编码', '规格型号', '厂家型号', '制造商型号', '原厂型号', 'model', 'mpn', 'manufacturer part number', 'part no'],
  manufacturer: ['制造商', '器件制造商', '原厂', '品牌', '器件品牌', 'manufacturer', 'brand'],
  companyPart: ['我方料号', '客户料号', '客户物料编码', '公司料号', '内部料号', 'customer part number'],
  supplierPart: ['供应商料号', '厂家料号', '供应商物料编码', 'vendor part number', 'supplier part number'],
  unit: ['单位', '计价单位', 'unit', 'uom'],
  specs: ['规格参数', '规格', '参数', '描述', '技术参数', 'spec', 'specs', 'description'],
  quantity: ['数量', '用量', 'qty', 'quantity'],
  unitPrice: ['单价', '含税单价', '未税单价', '成本', '报价', 'unit price', 'price', 'cost'],
  lineTotal: ['小计', '金额', '合计', '总价', 'line total', 'amount', 'total'],
  remark: ['备注', '说明', 'remark', 'note'],
  mainCategory: ['大类', '主类', '一级分类', '物料大类', '器件大类', '主分类', '分类', 'main category', 'category'],
  subCategory: ['子类', '小类', '子分类', '二级分类', '物料子类', '器件子类', '子类名称', 'sub category', 'subcategory'],
};

function clean(value: unknown): string { return String(value ?? '').replace(/\u00a0/g, ' ').trim(); }
function headerNorm(value: unknown): string { return clean(value).toLowerCase().replace(/[\s\u3000_\-（）()【】\[\]:：]/g, ''); }
function isHeaderMatch(actual: string, alias: string) {
  const normalizedAlias = headerNorm(alias);
  return actual === normalizedAlias || actual.includes(normalizedAlias) || normalizedAlias.includes(actual);
}
export function detectHeaders(rows: unknown[][]) {
  let best: { row: number; map: Partial<Record<HeaderKey, number>>; score: number } = { row: 0, map: {}, score: 0 };
  rows.slice(0, 15).forEach((row, rowIndex) => {
    const map: Partial<Record<HeaderKey, number>> = {};
    row.forEach((cell, columnIndex) => {
      const actual = headerNorm(cell);
      if (!actual) return;
      const keys = Object.keys(HEADER_ALIASES) as HeaderKey[];
      const exact = keys.find(key => HEADER_ALIASES[key].some(alias => actual === headerNorm(alias)));
      if (exact) { if (map[exact] === undefined) map[exact] = columnIndex; return; }
      keys.some(key => {
        if (['mainCategory', 'subCategory', 'manufacturer', 'companyPart', 'supplierPart', 'unit'].includes(key)) return false;
        if (map[key] !== undefined) return false;
        if (HEADER_ALIASES[key].some(alias => isHeaderMatch(actual, alias))) { map[key] = columnIndex; return true; }
        return false;
      });
    });
    const score = Object.keys(map).length + (map.name === undefined ? 0 : 2) + (map.unitPrice === undefined && map.lineTotal === undefined ? -1 : 1);
    if (score > best.score) best = { row: rowIndex, map, score };
  });
  return best;
}
function inferSupplierName(fileName: string, knownSuppliers: readonly string[] = []) {
  // 文件名中剩余的项目、SKU、版本文字不是供应商依据。
  const parts = clean(fileName).replace(/\.[^.]+$/, '').split(/[()（）【】\[\]{}_]+/).map(clean).filter(Boolean);
  const candidates = new Map<string, string>();
  for (const [index, part] of parts.entries()) {
    const tagged = part.match(/^(?:供应商|厂家|supplier|vendor|odm)[\s:：=]+(.+)$/i)?.[1]
      || (/^(?:供应商|厂家|supplier|vendor|odm)$/i.test(parts[index - 1] || '') ? part : '')
      || (/^(?:.+供应商|供应商.+)$/.test(part) ? part : '');
    const known = knownSuppliers.find(name => clean(name).toLowerCase() === part.toLowerCase());
    const candidate = clean(known || tagged);
    if (candidate && !/^(?:供应商|厂家|supplier|vendor|odm|报价单?|成本|明细|版本|openbom|bom|rfp|第.+轮|v\d+(?:\.\d+)*)$/i.test(candidate)) candidates.set(candidate.toLowerCase(), candidate);
  }
  return candidates.size === 1 ? [...candidates.values()][0] : '';
}
export { inferSupplierName };

export function parseTenderRows(rows: unknown[][], sourceFileName = '报价.xlsx', mapping?: { row: number; map: Partial<Record<HeaderKey, number>> }): Omit<ParsedTenderQuote, 'sourceFileHash'> {
  const detected = mapping || detectHeaders(rows);
  const warnings: string[] = [];
  if (detected.map.name === undefined) warnings.push('未识别到器件名称列，请检查表头');
  if (detected.map.unitPrice === undefined && detected.map.lineTotal === undefined) warnings.push('未识别到单价/金额列，价格标为待补，不参与比价');
  const lines: TenderQuoteLineInput[] = [];
  let totalAmount = 0;
  rows.slice(detected.row + 1).forEach((row, offset) => {
    const get = (key: HeaderKey) => detected.map[key] === undefined ? '' : row[detected.map[key] as number];
    const name = clean(get('name'));
    const model = clean(get('model'));
    const specs = clean(get('specs'));
    const moduleName = clean(get('module'));
    const quantity = quoteNumber(get('quantity'));
    const price = resolveQuotePrice({ quantity, unit_price: get('unitPrice'), line_total: get('lineTotal'), price_state: 'confirmed' });
    const unitPrice = price.unitPrice;
    const lineTotal = price.lineTotal;
    if (name && price.priceState !== 'confirmed') warnings.push(`第${detected.row + offset + 2}行价格${price.priceState === 'unknown' ? '待补' : '或数量无效/小计不一致'}，不参与比价`);
    if (!name && !model && !specs && !unitPrice && !lineTotal) return;
    if (!name) { warnings.push(`第${detected.row + offset + 2}行缺少器件名称，已跳过`); return; }
    const raw: Record<string, unknown> = {};
    row.forEach((value, index) => { raw[`col_${index + 1}`] = value; });
    const identity = { manufacturer: clean(get('manufacturer')), company_part: clean(get('companyPart')), supplier_part: clean(get('supplierPart')), unit: clean(get('unit')) };
    Object.assign(raw, identity);
    lines.push({ ...identity, source_row: detected.row + offset + 2, raw_name: name, raw_model: model, raw_specs: specs, module_name: moduleName, main_category: clean(get('mainCategory')), sub_category: clean(get('subCategory')), quantity, unit_price: unitPrice, line_total: lineTotal, price_state: price.priceState, remark: clean(get('remark')), raw_json: JSON.stringify(raw), canonical_key: makeTenderCanonicalKey(name, specs, model, moduleName) });
    totalAmount += lineTotal ?? 0;
  });
  return { sourceFileName, supplierName: inferSupplierName(sourceFileName), lines, totalAmount, headerRow: detected.row, warnings };
}

async function hashBuffer(buffer: ArrayBuffer) {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest)).map(value => value.toString(16).padStart(2, '0')).join('');
  }
  // 仅作为无 WebCrypto 环境的幂等回退，不用于安全认证。
  let hash = 2166136261;
  for (const value of new Uint8Array(buffer)) { hash ^= value; hash = Math.imul(hash, 16777619); }
  return `fnv-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export async function parseTenderQuoteFile(file: File): Promise<ParsedTenderQuote> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array', cellDates: false });
  const firstSheet = workbook.SheetNames[0];
  if (!firstSheet) throw new Error('报价文件没有可读取的工作表');
  const rows = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[firstSheet], { header: 1, raw: true, defval: '' });
  const parsed = parseTenderRows(rows, file.name);
  return { ...parsed, sourceFileHash: await hashBuffer(buffer) };
}
