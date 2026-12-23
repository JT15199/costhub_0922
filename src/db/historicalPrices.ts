import type { GeneratedFileMeta } from '../components/GeneratedFileCard';
import { utils } from 'xlsx';
import { normalizeTenderSpec, tenderUnit } from '../tenderAlignment';
import { PRICE_CURRENCIES, priceKey, type PriceAlias, type PriceLine, type PriceRecord } from '../priceHistory';
import { getDb, isDataLocked } from './core';

const changed = () => typeof window!=='undefined' && window.dispatchEvent(new Event('costhub-price-history-updated'));

export async function collectHistoricalPrices(lines: PriceLine[], archives: Map<string,GeneratedFileMeta>) {
  if(isDataLocked()) throw new Error('请先登录');
  const collectionId=crypto.randomUUID();
  const rows=lines.flatMap(line=>{
    const file=archives.get(line.hash);
    if (!file || line.issue || line.unitPrice==null || !Number.isFinite(line.unitPrice) || line.unitPrice<0 ||
        !PRICE_CURRENCIES.includes(line.currency) || !line.cell || !line.description || !/^[a-f0-9]{64}$/i.test(line.hash)) return [];
    return [{description:line.description,model:line.model,unitPrice:line.unitPrice,currency:line.currency,hash:line.hash,file:line.file,sheet:line.sheet,row:line.row,cell:line.cell,
      modelKey:priceKey(line.model),descriptionKey:normalizeTenderSpec(line.description),sourceUnit:tenderUnit(line.unit),archiveName:file.name,archiveDir:file.dir}];
  });
  if(!rows.length) return {collectionId,added:0,duplicates:0};
  const d=await getDb();
  if(isDataLocked()) throw new Error('登录状态已变化，历史价格尚未保存');
  const result=await d.execute(`INSERT INTO historical_prices(
    description,model,unit_price,currency,model_key,description_key,collection_id,
    source_hash,source_name,source_sheet,source_row,source_cell,source_unit,archive_name,archive_dir)
    SELECT value->>'$.description',value->>'$.model',value->>'$.unitPrice',value->>'$.currency',value->>'$.modelKey',value->>'$.descriptionKey',?,
      value->>'$.hash',value->>'$.file',value->>'$.sheet',value->>'$.row',value->>'$.cell',value->>'$.sourceUnit',value->>'$.archiveName',value->>'$.archiveDir'
    FROM json_each(?) WHERE 1
    ON CONFLICT(source_hash,source_sheet,source_row,source_cell) DO NOTHING`,[collectionId,JSON.stringify(rows)]);
  changed();
  return {collectionId,added:result.rowsAffected,duplicates:rows.length-result.rowsAffected};
}

export async function undoHistoricalPrices(collectionId:string) {
  if(isDataLocked()) throw new Error('请先登录');
  const result=await (await getDb()).execute('DELETE FROM historical_prices WHERE collection_id=?',[collectionId]);
  changed();
  return result.rowsAffected;
}

export async function listHistoricalPrices(query: string, offset=0, limit=30) {
  const db=await getDb();
  const params=[priceKey(query),normalizeTenderSpec(query)];
  const where='WHERE instr(model_key,?)>0 OR instr(description_key,?)>0';
  const [{total}]=await db.select<{total:number}[]>(`SELECT count(*) AS total FROM historical_prices ${where}`,params);
  const rows=await db.select<PriceRecord[]>(`SELECT id,description,model,unit_price,currency,source_hash,source_name,source_sheet,source_row,source_cell,source_unit,archive_name,archive_dir
    FROM historical_prices ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,[...params,Math.min(100,Math.max(1,limit)),Math.max(0,offset)]);
  return {rows,total};
}

export async function loadPriceAliases() {
  return (await getDb()).select<PriceAlias[]>(`SELECT DISTINCT alias_name,alias_model,canonical_name,canonical_model
    FROM part_aliases WHERE source IN ('user_confirmed','研发物料对照') AND alias_model<>'' AND canonical_model<>''`);
}

export async function estimatePriceEvidence(lines: PriceLine[], aliases:PriceAlias[]) {
  if(!lines.length)return [];
  const terms=new Set(lines.map(line=>JSON.stringify([priceKey(line.name),priceKey(line.model)])));
  const models=[...new Set([...lines.map(line=>priceKey(line.model)),...aliases.filter(alias=>terms.has(JSON.stringify([priceKey(alias.alias_name),priceKey(alias.alias_model)]))).map(row=>priceKey(row.canonical_model))].filter(Boolean))];
  const descriptions=[...new Set(lines.map(line=>normalizeTenderSpec(line.description)))];
  const d=await getDb();
  // ponytail: retain the full library, but use the latest 40 records per identity and currency in calculations.
  const local=await d.select<PriceRecord[]>(`WITH candidates AS (
    SELECT * FROM historical_prices WHERE model_key IN (SELECT value FROM json_each(?))
    UNION
    SELECT * FROM historical_prices WHERE description_key IN (SELECT value FROM json_each(?))
  ), ranked AS (
    SELECT *,row_number() OVER (PARTITION BY CASE WHEN model_key='' THEN description_key ELSE model_key END,currency,source_unit ORDER BY id DESC) AS priority
    FROM candidates
  ) SELECT * FROM ranked WHERE priority<=40 ORDER BY id DESC`,[JSON.stringify(models),JSON.stringify(descriptions)]);
  const fromQuotes=await d.select<(PriceRecord & {name:string;specs:string;raw_json:string|null})[]>(`WITH candidates AS (
    SELECT -l.id AS id,l.raw_name AS name,l.raw_model AS model,l.raw_specs AS specs,l.unit_price,b.currency,l.raw_json,
      b.source_file_hash AS source_hash,b.source_file_name AS source_name,l.source_row,
      row_number() OVER (PARTITION BY lower(trim(l.raw_model)),b.currency ORDER BY l.id DESC) AS priority
    FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id
    JOIN quote_import_reviews r ON r.batch_id=b.id AND r.project_id=b.project_id
    WHERE l.price_state='confirmed' AND l.unit_price>=0 AND l.quantity>0 AND b.source_file_hash<>''
      AND CASE WHEN json_valid(r.review_json) THEN json_extract(r.review_json,'$.confirmed') AND json_extract(r.review_json,'$.quantityBasisConfirmed') ELSE 0 END
      AND lower(trim(l.raw_model)) IN (SELECT value FROM json_each(?))
  ) SELECT * FROM candidates WHERE priority<=40 ORDER BY priority,id`,[JSON.stringify(models)]);
  const key=(row:PriceRecord)=>JSON.stringify([row.source_hash,row.source_sheet,row.source_row,row.source_cell,row.currency,row.unit_price]);
  const seen=new Set(local.map(key));
  for(const row of fromQuotes){
    if(!PRICE_CURRENCIES.includes(row.currency) || !Number.isFinite(row.unit_price) || !row.raw_json)continue;
    let source;
    try{source=JSON.parse(row.raw_json);}catch{continue;}
    const cell=source?.addresses?.unitPrice || source?.addresses?.lineTotal;
    if(!source?.sheet || typeof cell!=='string' || !/^[A-Z]+[1-9]\d*$/.test(cell))continue;
    const unitCell=source.addresses.unit;
    const source_unit=typeof unitCell==='string' && /^[A-Z]+[1-9]\d*$/.test(unitCell)?String(source.cells?.[utils.decode_cell(unitCell).c] || ''):'';
    const evidence:PriceRecord={id:row.id,description:[row.name,row.specs].filter(Boolean).join(' · '),model:row.model,unit_price:row.unit_price,currency:row.currency,
      source_hash:row.source_hash,source_name:row.source_name+' · 已审报价',source_sheet:source.sheet,source_row:row.source_row,source_cell:cell,source_unit,
      archive_dir:'',archive_name:''};
    if(!seen.has(key(evidence))){seen.add(key(evidence));local.push(evidence);}
  }
  return local;
}

