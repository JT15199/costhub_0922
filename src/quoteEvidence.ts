import { getDb } from './db/core';
import { estimatePriceEvidence, loadPriceAliases } from './db/historicalPrices';
import { getMaterialProjectImpacts, getMaterialPriceSeries } from './db/materialPrices';
import { estimatePriceLines, priceVendor } from './priceHistory';
import type { QuoteComparisonPlan } from './quoteFileTask';

// Only cite records independent of this batch; never treat these differences as realized savings.
export async function quoteEvidence(plan:QuoteComparisonPlan,projectId?:number){
  const hashes=new Set(plan.sheets.map(sheet=>sheet.hash));
  const candidates=plan.comparable.flatMap(group=>{
    const line=group.lines.find(r=>r.unitPrice===group.high);
    return line?.unit && line.model && group.high>0?[line]:[];
  });
  const notes:string[]=[];
  if(candidates.length){
    const aliases=await loadPriceAliases();
    const evidence=(await estimatePriceEvidence(candidates,aliases)).filter(r=>!hashes.has(r.source_hash) && r.unit_price>0);
    for(const {line,ranges} of estimatePriceLines(candidates,evidence,aliases)){
      const range=ranges.find(r=>r.currency===line.currency && r.high<line.unitPrice!);
      if(!range)continue;
      const source=range.sources.find(r=>r.unit_price===range.high)!;
      notes.push(line.config+' · '+line.description+' · '+priceVendor(line)+' '+line.unitPrice+'，历史 '+range.low+'–'+range.high+' '+line.currency+'/'+line.unit+'（上限见 '+source.source_name+' · '+source.source_sheet+'!'+source.source_cell+'，需核对报价条件）');
      if(notes.length===3)break;
    }
  }
  if(projectId){
    const ids=await (await getDb()).select<{key:string}[]>(`SELECT DISTINCT s.key FROM settings s,
      json_each(CASE WHEN json_valid(s.value) THEN s.value END,'$.links') l
      WHERE s.key GLOB 'material_price_project_links_v1:*' AND l.value->>'$.projectId'=?`,[projectId]);
    const series=ids.length?await getMaterialPriceSeries():[];
    const configs=new Set(plan.lines.map(r=>r.config));
    for(const {key} of ids){
      const id=Number(key.split(':')[1]),material=series.find(s=>s.id===id);
      if(!material)continue;
      for(const impact of (await getMaterialProjectImpacts(id)).items){
        const config=impact.project?.skuCode?.trim().toUpperCase() || '基础配置';
        if(impact.link.projectId!==projectId || !configs.has(config) || impact.change==null || impact.change>=0)continue;
        notes.push(config+' · '+material.name+' '+impact.link.baselinePeriod+' 至 '+impact.latest?.period+' 下跌 '+Math.abs(impact.change).toFixed(1)+'%，可复核'+impact.scopeLabel+'报价。');
      }
    }
  }
  return notes;
}
