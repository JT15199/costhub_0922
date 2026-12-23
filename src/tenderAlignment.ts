export interface TenderMaterial {
  id: string;
  batchId: number;
  lineId: number;
  supplier: string;
  file: string;
  sheet: string;
  row: number;
  config: string;
  name: string;
  model: string;
  specs: string;
  module: string;
  manufacturer: string;
  companyPart: string;
  supplierPart: string;
  unit: string;
  quantity: number | null;
  total: number | null;
  unitPrice: number | null;
  priceState: string;
}

export type TenderAlignmentKind = 'exact' | 'equivalent' | 'module';
export interface TenderAlignment {
  id: string;
  kind: TenderAlignmentKind;
  label: string;
  note: string;
  members: { supplier: string; rows: { id: string; signature: string }[] }[];
}

const asText = (value: unknown) => String(value ?? '').normalize('NFKC').trim();
export const materialText = (value: unknown) => asText(value).replace(/\s+/g, ' ').toLowerCase();
const evidenceText = (value: unknown) => {
  const normalized = materialText(value);
  return /^(?:-+|—+|n\/?a|无|未知|待补|通用|无型号|见备注)$/i.test(normalized) ? '' : normalized;
};

// Move the decimal point as text, so equivalent decimal values keep the same key.
function scaleDecimal(value: string, shift: number) {
  const sign = value.startsWith('-') ? '-' : '';
  const [whole, fraction = ''] = value.replace(/^[+-]/, '').split('.');
  const digits = whole + fraction;
  const point = whole.length + shift;
  const integer = point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0');
  const decimals = (point < 0 ? '0'.repeat(-point) + digits : digits.slice(point)).replace(/0+$/, '');
  const normalized = integer.replace(/^0+(?=\d)/, '') + (decimals ? '.' + decimals : '');
  return normalized === '0' ? normalized : sign + normalized;
}

const metricUnits: Record<string, [string, number]> = {
  pF: ['pf', 0], nF: ['pf', 3], uF: ['pf', 6], μF: ['pf', 6], mF: ['pf', 9], F: ['pf', 12],
  'mΩ': ['mohm', 0], 'Ω': ['mohm', 3], 'kΩ': ['mohm', 6], 'MΩ': ['mohm', 9],
  V: ['mv', 3], mV: ['mv', 0], kV: ['mv', 6], W: ['mw', 3], mW: ['mw', 0],
  nH: ['nh', 0], uH: ['nh', 3], mH: ['nh', 6], H: ['nh', 9],
  Hz: ['hz', 0], kHz: ['hz', 3], MHz: ['hz', 6], GHz: ['hz', 9],
};
function specUnit(unit: string) {
  if (/[Ωω]$/.test(unit)) return unit.replace(/ω$/, 'Ω').replace(/^K/, 'k');
  if (/^(?:[kKGM])?hz$/i.test(unit)) return unit.length === 2 ? 'Hz' : (unit.startsWith('M') ? 'M' : unit[0].toLowerCase() === 'g' ? 'G' : unit[0].toLowerCase()) + 'Hz';
  if (unit.startsWith('M')) return unit;
  if (/^[uUμ][fh]$/i.test(unit)) return 'u' + unit[1].toUpperCase();
  return unit.length === 1 ? unit.toUpperCase() : unit[0].toLowerCase() + unit[1].toUpperCase();
}
const metricValue = /(?<![A-Za-z0-9_.+-])([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(?:([pPnNuUμmM]?[fF]|[mMkK]?[Ωω]|[mMkK]?[vV]|[mM]?[wW]|[nNuUμmM]?[hH](?![zZ])|[kKMgG]?[hH][zZ]))(?![A-Za-z0-9.])/gu;
export function normalizeTenderSpec(value: unknown) {
  return materialText(asText(value).replace(metricValue, (raw, amount: string, unit: string) => {
    const converted = metricUnits[specUnit(unit)];
    return converted ? scaleDecimal(amount, converted[1]) + '[' + converted[0] + ']' : raw;
  }));
}

export function tenderUnit(value: string) {
  const unit = materialText(value);
  if (/^(pcs?|ea|each|件|个|只|颗)$/.test(unit)) return '件';
  if (/^(sets?|套)$/.test(unit)) return '套';
  return unit;
}

const specProfile = (row: Pick<TenderMaterial,'specs'|'name'>) => normalizeTenderSpec(row.specs || row.name);

export function materialSignature(row: TenderMaterial, kind: TenderAlignmentKind) {
  const identifier = evidenceText(row.supplierPart) || evidenceText(row.companyPart) || evidenceText(row.model);
  return JSON.stringify([
    identifier ? '' : materialText(row.name), identifier, evidenceText(row.model), evidenceText(row.manufacturer),
    evidenceText(row.companyPart), specProfile(row), [...numericSpecs(row)].map(([unit, values]) => [unit, [...values].sort()]).sort(),
    materialText(row.module), tenderUnit(row.unit),
    kind === 'module' ? row.quantity : null,
  ]);
}

export function strongMaterialKey(row: TenderMaterial) {
  const company = evidenceText(row.companyPart);
  const manufacturer = evidenceText(row.manufacturer);
  const model = evidenceText(row.model);
  const scope = materialText(row.module);
  if (!scope || scope === '待研发分模块') return '';
  if (company) return JSON.stringify([scope, 'company', company]);
  return manufacturer && model ? JSON.stringify([scope, 'manufacturer', manufacturer, model]) : '';
}

const specNumbers = /(?<![a-z\d.])([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(?:\[(pf|mohm|mv|mw|nh|hz)\]|(%))(?![a-z\d.])/gu;
type TenderIdentity = Pick<TenderMaterial,'name'|'model'|'specs'|'manufacturer'|'companyPart'>;

function numericSpecs(row: TenderIdentity) {
  const groups = new Map<string, Set<string>>();
  for (const match of normalizeTenderSpec(row.name + ' ' + row.specs).matchAll(specNumbers)) {
    const dimension = match[2] || match[3];
    const values = groups.get(dimension) ?? new Set<string>();
    values.add(scaleDecimal(match[1], 0));
    groups.set(dimension, values);
  }
  return groups;
}
const measureLabels: Record<string, string> = { pf: '电容量', mohm: '阻值', mv: '电压', mw: '功率', nh: '电感量', hz: '频率', '%': '百分比规格' };

function marking(row: TenderIdentity, pattern: RegExp) {
  return [...new Set([...materialText(row.name + ' ' + row.specs).matchAll(pattern)]
    .map(match => match[0] === 'np0' ? 'c0g' : match[0]))];
}

const packageCode = /\b(?:01005|0201|0402|0603|0805|1206|1210|1812|2220)\b/g;
const dielectric = /\b(?:x5r|x7r|x7s|y5v|c0g|np0)\b/g;


export function materialSpecConflicts(a: TenderIdentity, b: TenderIdentity) {
  const conflicts: string[] = [];
  const left = numericSpecs(a), right = numericSpecs(b);
  for (const [unit, values] of left) {
    const other = right.get(unit);
    if (other?.size && ![...values].some(value => other.has(value))) conflicts.push(measureLabels[unit]);
  }
  if (materialType(a) && materialType(a) === materialType(b)) {
    const leftPackage = marking(a, packageCode), rightPackage = marking(b, packageCode);
    if (leftPackage.length === 1 && rightPackage.length === 1 && leftPackage[0] !== rightPackage[0]) conflicts.push('封装');
    const leftMaterial = marking(a, dielectric), rightMaterial = marking(b, dielectric);
    if (leftMaterial.length === 1 && rightMaterial.length === 1 && leftMaterial[0] !== rightMaterial[0]) conflicts.push('介质');
  }
  if (evidenceText(a.companyPart) && evidenceText(b.companyPart) && evidenceText(a.companyPart) !== evidenceText(b.companyPart)) conflicts.push('我方料号');
  if (evidenceText(a.manufacturer) && evidenceText(b.manufacturer) && (evidenceText(a.manufacturer) !== evidenceText(b.manufacturer) || (evidenceText(a.model) && evidenceText(b.model) && evidenceText(a.model) !== evidenceText(b.model)))) conflicts.push('制造商／型号');
  return conflicts;
}

export function strongMaterialAgreement(a: TenderMaterial, b: TenderMaterial) {
  const key = strongMaterialKey(a);
  if (!key || key !== strongMaterialKey(b) || materialSpecConflicts(a, b).length) return false;
  const left = normalizeTenderSpec(a.specs), right = normalizeTenderSpec(b.specs);
  return !left || !right || left === right;
}

const materialTypes: [RegExp, string][] = [
  [/电容|\b(?:cap|capacitor|mlcc)\b/i, '电容'],
  [/电阻|\b(?:res|resistor)\b/i, '电阻'],
  [/电感|\b(?:inductor|inductance)\b/i, '电感'],
  [/磁珠|\b(?:bead|ferrite)\b/i, '磁珠'],
  [/晶振|\b(?:crystal|oscillator)\b/i, '晶振'],
];
const materialType = (row: Pick<TenderMaterial,'name'>) => materialTypes.find(([match]) => match.test(row.name))?.[1];

export function tenderMaterialCandidates(base: TenderMaterial, rows: TenderMaterial[], limit = 12) {
  const baseType = materialType(base);
  const baseSpecs = numericSpecs(base);
  return rows.map(row => {
    const shared = [...numericSpecs(row)].filter(([unit, values]) => [...values].some(value => baseSpecs.get(unit)?.has(value))).map(([unit]) => measureLabels[unit]);
    const sameType = !!baseType && baseType === materialType(row);
    const sameName = materialText(base.name) === materialText(row.name);
    const sameModel = !!evidenceText(base.model) && evidenceText(base.model) === evidenceText(row.model);
    const sameModule = !!base.module && materialText(base.module) === materialText(row.module);
    const score = 6 * Number(sameModel) + 4 * Number(sameName) + 4 * Number(sameType) + shared.length * 3 + Number(sameModule);
    const reasons = [sameModel ? '型号文字相同' : '', sameName ? '名称相同' : sameType ? '属于同类器件' : '', ...shared.map(label => label + '一致')].filter(Boolean);
    return { id: row.id, score, reasons, conflicts: materialSpecConflicts(base, row) };
  }).filter(row => row.score >= 4).sort((a, b) => a.conflicts.length - b.conflicts.length || b.score - a.score).slice(0, limit);
}

export function tenderMaterialBasis(row: TenderMaterial) {
  return JSON.stringify([row.id, materialSignature(row, 'module'), row.total, row.unitPrice, row.priceState]);
}

export function tenderAlignmentResolver(materials: TenderMaterial[]) {
  const byId = new Map(materials.map(row => [row.id, row]));
  const indexByKind = new Map<string, Map<string, TenderMaterial[]>>();
  const index = (kind: TenderAlignmentKind) => {
    const mode = kind === 'module' ? 'module' : 'part';
    const existing = indexByKind.get(mode);
    if (existing) return existing;
    const bySignature = new Map<string, TenderMaterial[]>();
    for (const row of materials) {
      const key = JSON.stringify([row.supplier, materialSignature(row, kind)]);
      const bucket = bySignature.get(key) || [];
      bucket.push(row);
      bySignature.set(key, bucket);
    }
    indexByKind.set(mode, bySignature);
    return bySignature;
  };
  return (rule: TenderAlignment) => rule.members.flatMap(member => {
    const bySignature = index(rule.kind);
    const exactRows = member.rows.map(ref => byId.get(ref.id));
    if (exactRows.every((row, index) => row && row.supplier === member.supplier && materialSignature(row, rule.kind) === member.rows[index].signature)) return [{ supplier: member.supplier, rows: exactRows as TenderMaterial[] }];
    const counts = new Map<string, number>();
    for (const row of member.rows) counts.set(row.signature, 1 + (counts.get(row.signature) || 0));
    const resolved = [...counts].flatMap(([signature, count]) => {
      const matches = bySignature.get(JSON.stringify([member.supplier, signature])) || [];
      return matches.length === count ? matches : [];
    });
    return resolved.length === member.rows.length ? [{ supplier: member.supplier, rows: resolved }] : [];
  });
}

export function makeTenderCanonicalKey(name: string, specs = '', model = '', moduleName = '') {
  return JSON.stringify([materialText(name), normalizeTenderSpec(specs), materialText(model), materialText(moduleName)]);
}
