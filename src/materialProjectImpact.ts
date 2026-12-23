import { parsePricePeriod, priceSeriesKey, priceToday, type MaterialPricePoint, type MaterialPriceSeries } from './materialPrices';

/** Only compare exact calendar periods. A backfill or a missing price is not a market move. */
export function monthlyMove(points: Pick<MaterialPricePoint,'period'|'price'>[], today = priceToday()) {
  const latest = points.at(-1);
  if (!latest?.price || latest.price <= 0 || !Number.isFinite(latest.price)) return;
  const index = (period:string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(period) ? +period.slice(0,4)*12 + +period.slice(5) : NaN;
  const month = index(latest.period), age = index(today.slice(0,7)) - month;
  if (!(age >= 0 && age <= 1)) return;
  for (const [months, threshold] of [[1,5],[3,10]]) {
    const base = points.find(p=>index(p.period)===month-months);
    if (!base?.price || base.price <= 0 || !Number.isFinite(base.price)) continue;
    const change = (latest.price-base.price)/base.price*100;
    if (Number.isFinite(change) && Math.abs(change) >= threshold - 1e-9) return {from:base.period,to:latest.period,change};
  }
}

// 仅生成复核候选，不能用名称推断材质占比或金额。
export function materialClue(name:string, row:Record<string,unknown>) {
  if (row.is_reference || row.is_module_item) return;
  const raw = name.normalize('NFKC').trim().toUpperCase();
  const text = [row.part_name,row.part_specs,row.sub_category].join(' ').normalize('NFKC').toUpperCase();
  if (!raw || !row.part_name || /不含|无铜|非铜|非铝|仿铝|仿铜/.test(text)) return;
  if (/^(?:LME|沪|长江|现货|电解|精炼|阴极|[01]#)?铜(?:价|锭)?$/.test(raw.replace(/\s/g,''))) {
    if (/铜/.test(text)) return '名称或规格含铜';
    if (/\b(?:HDI|PCB|FPC)\b|线路板|电路板|覆铜板|PCB板|印制板/.test(text)) return '核对铜箔用量和板厂调价周期';
    if (/电源线|线束|电缆|数据线|线圈/.test(text) && !/铝线|铝芯|光纤/.test(text)) return '核对导体材质和铜用量';
    return;
  }
  if (/^(?:LME|沪|长江|现货|电解|原|A00)?铝(?:价|锭)?$/.test(raw.replace(/\s/g,''))) {
    if (/铝/.test(text)) return '名称或规格含铝';
    if (/散热片|散热器/.test(text) && !/铜|石墨/.test(text)) return '核对散热件材质和铝净重';
    return;
  }
  const plastic = raw.match(/^(ABS|PC|PP|PET|PA66|POM)(?:树脂|塑料|粒子)?$/)?.[1];
  if (plastic==='PC' && /电脑|主机|PC机|台式机|笔记本/.test(text)) return;
  if (plastic) return new RegExp('(?:^|[^A-Z0-9])'+plastic+'(?![A-Z0-9])').test(text) ? '核对树脂牌号和注塑净重' : undefined;
  if (/^(?:冷轧钢|钢材|钢板|冷轧板)$/.test(raw) && /冷轧|SPCC|SECC|钢板/.test(text)) return '核对钢材牌号和用量';
  if (/^(?:瓦楞原纸|瓦楞纸|箱板纸)$/.test(raw) && /瓦楞|纸箱|彩箱/.test(text)) return '核对纸板克重和层数';
  if (raw.length >= 2 && text.includes(raw) && !/^(材料|塑料|金属|其他|原材|综合|指数)$/.test(raw)) return '名称或规格相符，核对具体牌号';
}

export type MaterialProjectLink = {
  id: string; projectId: number; skuId: number | null; bomKey: string | null;
  baselinePeriod: string; baselinePointId: number; baselinePrice: number; seriesKey: string;
  scopeFingerprint: string; method: 'direction' | 'usage' | 'share';
  min: number | null; max: number | null; basisCost: number | null;
  evidence: string; confirmedAt: string;
};
export type MaterialScope = {
  projectId: number; code: string; name: string; category: string; skuId: number | null;
  skuCode: string; quoteDate: string; rows: Record<string, unknown>[]; platformFee: number;
  quoteRevision: string;
};
export const materialBomKey = (row: Record<string, unknown>) => JSON.stringify([row.part_name || '', row.part_model || '', row.module_name || '', row.part_specs || '']);
export const materialScopeFingerprint = (scope: MaterialScope, bomKey: string | null) => JSON.stringify([
  scope.quoteDate, scope.quoteRevision, bomKey == null ? scope.platformFee : null,
  scope.rows.filter(row => bomKey == null || materialBomKey(row) === bomKey)
    .map(row => [materialBomKey(row), row.quantity, row.part_cost, row.price_state, row.cost_layer, row.is_reference])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
]);
export function validateMaterialLink(link: MaterialProjectLink, series: MaterialPriceSeries) {
  if (!link || typeof link.id !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(link.id)
    || !Number.isSafeInteger(link.projectId) || link.projectId < 1
    || (link.skuId !== null && (!Number.isSafeInteger(link.skuId) || link.skuId < 1))
    || (link.bomKey !== null && (typeof link.bomKey !== 'string' || link.bomKey.length > 4000))
    || !Number.isSafeInteger(link.baselinePointId) || link.baselinePointId < 1
    || typeof link.baselinePeriod !== 'string' || parsePricePeriod(link.baselinePeriod, series.frequency)?.period !== link.baselinePeriod
    || !Number.isFinite(link.baselinePrice) || link.baselinePrice <= 0
    || link.seriesKey !== priceSeriesKey(series) || typeof link.scopeFingerprint !== 'string' || link.scopeFingerprint.length > 2_000_000
    || !['direction', 'usage', 'share'].includes(link.method)
    || typeof link.evidence !== 'string' || link.evidence.length > 2000 || typeof link.confirmedAt !== 'string') throw new Error('原材项目关联资料无效，请重新核对');
  if (link.method === 'direction') {
    if (link.min !== null || link.max !== null || link.basisCost !== null) throw new Error('仅关联项目时不保存测算参数');
    return;
  }
  if (!link.evidence.trim()) throw new Error('请填写用量或占比的研发 / 供应商依据');
  if (link.min == null || link.max == null || !Number.isFinite(link.min) || !Number.isFinite(link.max)
    || link.min <= 0 || link.max < link.min || link.max > (link.method === 'share' ? 100 : 1_000_000_000)) throw new Error('请填写有效的用量 / 占比范围，上限不得小于下限');
  if (link.method === 'usage') {
    if (link.basisCost !== null || !/^[A-Z]{3}$/.test(series.currency) || series.currency === 'IDX' || /指数|index|点|%/i.test(series.unit)) throw new Error('指数 / 非货币序列不按用量测算；可选择已确认成本占比');
  } else if (link.basisCost == null || !Number.isFinite(link.basisCost) || link.basisCost <= 0 || link.basisCost > 1_000_000_000) throw new Error('请填写已核对的参照成本（人民币 / 台）');
}

/** Signed raw-material effect only. Each link keeps its own basis; never sum overlapping links. */
export function materialProjectImpact(link: MaterialProjectLink, series: MaterialPriceSeries, points: MaterialPricePoint[], scope: MaterialScope | null) {
  const baseline = points.find(point => point.period === link.baselinePeriod), latest = points.at(-1);
  const gaps: string[] = [];
  if (!scope) gaps.push('关联项目或 SKU 已不存在');
  else {
    if (link.bomKey != null && scope.rows.filter(row => materialBomKey(row) === link.bomKey).length !== 1) gaps.push('关键物料已变更或对应多行');
    if (materialScopeFingerprint(scope, link.bomKey) !== link.scopeFingerprint) gaps.push('项目报价 / BOM 已变化，请重新核对关联依据');
  }
  if (link.seriesKey !== priceSeriesKey(series)) gaps.push('原材规格或价格口径已变化');
  if (!baseline || baseline.id !== link.baselinePointId || baseline.price !== link.baselinePrice) gaps.push('参照价格已修订或撤回，请重新核对');
  if (!latest || latest.period < link.baselinePeriod || latest.price == null || latest.price <= 0) gaps.push('最新期间价格缺失或待核实');
  const delta = !gaps.length && latest?.price != null ? latest.price - link.baselinePrice : null;
  const change = delta == null ? null : delta / link.baselinePrice * 100;
  let range: { min: number; max: number; currency: string } | null = null;
  if (delta != null && link.method !== 'direction') {
    const factor = link.method === 'usage' ? delta : delta / link.baselinePrice * link.basisCost! / 100;
    const values = [factor * link.min!, factor * link.max!];
    if (values.every(Number.isFinite)) range = { min: Math.min(...values), max: Math.max(...values), currency: link.method === 'usage' ? series.currency : 'CNY' };
    else gaps.push('计算金额超出有效范围');
  }
  return { baseline, latest, delta, change, range, gaps,
    direction: gaps.length ? '待核实' : delta == null ? '待核实' : delta < 0 ? '可复核谈价依据' : delta > 0 ? '复核涨价风险' : '原材价格持平',
    note: link.method === 'usage' ? '每台原材影响，尚未计入加工、损耗和供应商传导' : link.method === 'share' ? '按确认占比的理论传导影响，实际报价仍需谈判核实' : '关联方向；补充确认用量或占比后可测算区间',
  };
}
