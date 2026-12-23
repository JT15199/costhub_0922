import {getProjectBOMs,getTargets,getProjectCostSnapshots,getSkus,getAllSkuDiffs} from './db/projects';
import {isDataLocked} from './db/core';
import {sumBomCostStrict} from './ai/contracts';
import {calcSkuCost,effectiveSkuBom,skuDifferenceSummary} from './skuCalc';
import {costWithPlatformFee} from './platformFee';
import {computeTargetStatuses,detectSnapshotChanges} from './targetInsight';
import {computeProjectStatuses} from './projectStatus';

async function readSummary(project:any) {
  const [boms,targets,snapshots,skus]=await Promise.all([getProjectBOMs(project.id),getTargets(project.id),getProjectCostSnapshots(project.id,false),getSkus(project.id)]);
  const diffs=await getAllSkuDiffs(skus.map(s=>s.id)),base=sumBomCostStrict(boms);
  const cost=boms.length && !base.missing.length && Number.isFinite(base.total)?base.total:null;
  const baseWhole=costWithPlatformFee(cost,project.platform_fee_rate).total;
  return {projectId:Number(project.id),cost,costStatus:cost==null?'unknown':'confirmed',snapshots,
    targets:computeTargetStatuses([project],{[project.id]:targets},{[project.id]:boms}),
    changes:detectSnapshotChanges({[project.id]:snapshots}),
    status:computeProjectStatuses([project],{[project.id]:targets},{[project.id]:boms},[],{[project.id]:snapshots})[project.id],
    skus:skus.map(sku=>{
      const changes=diffs[sku.id] || [],merged=effectiveSkuBom(boms,changes,sku),amount=sumBomCostStrict(merged);
      const valid=merged.length>0 && !amount.missing.length && Number.isFinite(amount.total) && !calcSkuCost(boms,changes,0,sku).issues.length && changes.every(d=>d.diff_type==='remove' || typeof d.unit_cost==='number' && Number.isFinite(d.unit_cost) && d.unit_cost>=0 && typeof d.quantity==='number' && Number.isFinite(d.quantity) && d.quantity>0);
      const bom=valid?amount.total:null,total=costWithPlatformFee(bom,project.platform_fee_rate).total;
      return {...sku,bom,total,delta:total==null || baseWhole==null?null:total-baseWhole,difference:String(sku.spec_desc || '').trim() || skuDifferenceSummary(boms,changes,sku)};
    }),
  };
}

type Summary=Awaited<ReturnType<typeof readSummary>>;
const cache=new Map<number,{fingerprint:string;value:Promise<Summary>}>();
const listeners=new Set<(ids?:number[])=>void>();
const events=['costhub-project-bom-updated','costhub-project-saved','costhub-project-summary-updated','costhub-category-platform-fees-updated'];
let installed=false,timer:ReturnType<typeof setTimeout>|undefined;
let pendingIds:Set<number>|null=new Set();

export function invalidateProjectOverviews(ids?:number[]) {
  if(ids?.length){ids.forEach(id=>{cache.delete(id);pendingIds?.add(id);});}else{cache.clear();pendingIds=null;}
  if(!listeners.size){pendingIds=new Set();return;}
  if(timer)clearTimeout(timer);
  timer=setTimeout(()=>{timer=undefined;const changed=pendingIds?[...pendingIds]:undefined;pendingIds=new Set();listeners.forEach(listener=>listener(changed));},25);
}
function changed(event:Event) {
  const detail=(event as CustomEvent).detail,raw=detail?.projectIds ?? (detail?.projectId!=null?[detail.projectId]:[]);
  const ids=Array.isArray(raw)?raw.map(Number).filter(n=>Number.isInteger(n) && n>0):[];
  invalidateProjectOverviews(ids);
}
export function watchProjectOverviews(listener:(ids?:number[])=>void) {
  if(!installed && typeof window!=='undefined'){events.forEach(event=>window.addEventListener(event,changed));installed=true;}
  listeners.add(listener);
  return ()=>{listeners.delete(listener);};
}
export async function getProjectOverviews(projects:any[],signal?:AbortSignal) {
  if(isDataLocked())throw new Error('数据已锁定，请重新登录');
  const result:Summary[]=[];
  // ponytail: four projects per batch bounds full-BOM reads; cache retains small summaries only.
  for(let offset=0;offset<projects.length;offset+=4){
    if(signal?.aborted)throw new DOMException('页面读取已取消','AbortError');
    const batch=await Promise.all(projects.slice(offset,offset+4).map(async project=>{
      const id=Number(project.id),fingerprint=JSON.stringify([project.code,project.project_type,project.platform_fee_rate]);
      let entry=cache.get(id);
      if(!entry || entry.fingerprint!==fingerprint){
        const next={fingerprint,value:readSummary(project)};entry=next;cache.set(id,next);
        next.value.catch(()=>{if(cache.get(id)===next)cache.delete(id);});
      }
      const value=await entry.value;
      if(isDataLocked())throw new Error('数据已锁定，请重新登录');
      if(cache.get(id)!==entry)return (await getProjectOverviews([project],signal))[0];
      return value;
    }));
    result.push(...batch);
  }
  return result;
}
