import { getDb } from '../db/core';
import { loadPriceAliases } from '../db/historicalPrices';
import { attachmentSheets, catalogKeys, catalogSheets, MAX_SHEET_ROWS, sheetOperations } from './sheetOperations';

type Row = Record<string,any>;
type Change = {entity:string; action:'create'|'update'|'delete'; id?:number; values?:Row};
export type BatchInfo = {sources:string[]; issues:string[]; unchanged:number; files:Record<string,string>; matched:number};
const tables:Record<string,string>={part:'parts',supplier_profile:'supplier_profiles',competitor:'competitors'};
const keyOf=(entity:string,row:Row)=>JSON.stringify(catalogKeys[entity].map(k=>String(row[k]??'').trim()));
const text=(v:unknown)=>String(v??'').trim();
export function catalogChanges(values:Row,before:Row,keys:string[]){
  const changes=Object.fromEntries(Object.entries(values).filter(([k,v])=>!keys.includes(k) && v!==before[k]));
  // An explicitly dated revision may have the very same date as the previous price.
  if('cost' in changes && values.price_date)changes.price_date=values.price_date;
  return changes;
}
export async function organizeCatalog(files:string[],fields:(entity:string)=>Promise<Row[]>){
  if(!Array.isArray(files)||!files.length||files.length>12||files.some(f=>typeof f!=='string'||!f)||new Set(files).size!==files.length)
    throw Error('请附上 1–12 份名称不同的资料表');
  const info:BatchInfo={sources:[],issues:[],unchanged:0,files:{},matched:0};
  const rows:{entity:string;values:Row;where:string;error?:string}[]=[];
  for(const file of files){
    const {sheets,hash}=await attachmentSheets(file);
    info.files[file]=hash;
    const ranges=catalogSheets(file,sheets);
    for(const [i,sheet] of sheets.entries()){
      const range=ranges[i];
      if(!range){info.issues.push(file+' · '+sheet.name+' 未识别为档案，未写入。报价或 BOM 请用原表比价');continue;}
      const errors=new Map<number,string>();
      const parsed=await sheetOperations(range,(await fields(range.entity)).map(c=>({name:c.name,type:c.type})),{sheet,hash,errors});
      parsed.operations.forEach(({entity,values},j)=>{
        const n=parsed.rows[j];
        rows.push({entity,values,where:file+' · '+sheet.name+' 第 '+n+' 行',error:errors.get(n)});
      });
      if(rows.length>MAX_SHEET_ROWS)throw Error('一次最多整理 '+MAX_SHEET_ROWS+' 行，请分文件处理');
    }
  }
  const db=await getDb(),operations:Change[]=[],indexes=new Map<string,Map<string,Row[]>>();
  for(const entity of new Set(rows.map(r=>r.entity))){
    const keys=catalogKeys[entity],index=new Map<string,Row[]>(),aliases=new Map<string,Set<string>>();
    indexes.set(entity,index);
    const modelNames=new Set<string>(),categories=new Map<string,Map<string,Set<string>>>();
    const cols=entity==='part'?'id,name,model,main_category,sub_category,cost,specs,remark,price_date':
      entity==='competitor'?'id,brand,model,category,market_price,bom_cost,remark':'id,supplier_name,category,contact,phone,province,city,address,remark';
    for(const item of await db.select<Row[]>('SELECT '+cols+' FROM '+tables[entity])){
      const key=keyOf(entity,item).toLowerCase();
      const list=index.get(key) || [];list.push(item);index.set(key,list);
      if(entity!=='part'||!text(item.model))continue;
      modelNames.add(text(item.model).toLowerCase());
      if(!item.main_category||!item.sub_category)continue;
      const group=categories.get(item.name)||new Map<string,Set<string>>();
      const pair=JSON.stringify([item.main_category,item.sub_category]);
      const models=group.get(pair)||new Set<string>();models.add(item.model);group.set(pair,models);categories.set(item.name,group);
    }
    if(entity==='part')for(const a of [...await loadPriceAliases(),...await db.select<Row[]>(
      "SELECT DISTINCT alias_name,alias_model,canonical_name,alias_model AS canonical_model FROM part_aliases WHERE source='user_confirmed' AND canonical_model='' AND canonical_name<>'' AND alias_model<>''")]){
      const from=keyOf(entity,{name:a.alias_name,model:a.alias_model}),to=keyOf(entity,{name:a.canonical_name,model:a.canonical_model});
      const links=aliases.get(from)||new Set<string>();links.add(to);aliases.set(from,links);
    }
    const seen=new Map<string,string[]>();
    const unseenModels=new Map<string,Set<string>>();
    const candidates=rows.filter(r=>r.entity===entity).map(row=>{
      const raw=keyOf(entity,row.values),links=aliases.get(raw);
      const target=links?.size===1?[...links][0]:raw;
      const key=target.toLowerCase(),matches=index.get(key)||[];
      if(entity==='part' && !matches.length && row.values.model){
        const model=text(row.values.model).toLowerCase(),names=unseenModels.get(model)||new Set<string>();
        names.add(raw);unseenModels.set(model,names);
      }
      const sources=seen.get(key)||[];sources.push(row.where);seen.set(key,sources);
      return {...row,raw,links,target,matches,sources};
    });
    for(const {values,where,error,raw,links,target,matches,sources} of candidates){
      const skip=(reason:string)=>info.issues.push(where+' · '+reason);
      if(error){skip(error);continue;}
      if(keys.some(k=>!text(values[k]))){skip('请补齐'+({part:'器件名称和型号',competitor:'品牌和型号',supplier_profile:'供应商名称'} as Row)[entity]);continue;}
      if(sources.length>1){skip('多行指向同一档案，请对照 '+(sources[0]===where?sources[1]:sources[0]));continue;}
      if(links && (links.size!==1 || target!==raw && (index.has(raw.toLowerCase())||!matches.length))){
        skip('已确认的别名存在冲突或缺少目标档案，请核对名称和型号');continue;
      }
      if(matches.length>1 || matches.length && keyOf(entity,matches[0])!==target){skip('库内重名或大小写不一致，请核对准确档案');continue;}
      const before=matches[0];
      let origin=where;
      if(before){
        if(entity==='part' && values.specs && before.specs && text(values.specs)!==text(before.specs)){
          skip(values.name+' / '+values.model+' 规格与库内不一致，请确认是否同料');continue;
        }
        if(entity==='part' && values.price_date && before.price_date && values.price_date<before.price_date){
          skip(values.name+' 的原价日期早于库内依据，请保留至历史成本库');continue;
        }
        if(target!==raw){origin+=' · 已确认别名 '+values.name+' / '+values.model;info.matched++;}
        const changed=catalogChanges(values,before,keys);
        if(!Object.keys(changed).length){info.unchanged++;continue;}
        operations.push({entity,action:'update',id:before.id,values:changed});
      }else{
        if(entity==='part'){
          const model=text(values.model).toLowerCase();
          if(modelNames.has(model)||(unseenModels.get(model)?.size||0)>1){skip(values.name+' / '+values.model+' 同型号有其他名称，请核对同料关系后再导入');continue;}
          if(values.cost==null){skip('缺少参考单价，未知价格不会填零');continue;}
          const group=categories.get(values.name);
          if(group?.size===1){
            const [pair,models]=[...group][0], [main,sub]=JSON.parse(pair);
            if(models.size>=2 && !values.sub_category && (!values.main_category||values.main_category===main)){
              values.main_category=main;values.sub_category=sub;origin+=' · 同名历史分类建议 '+main+' / '+sub;
            }
          }
          values.main_category||='待分类';
        }
        if(entity==='competitor' && (values.market_price==null||values.bom_cost==null)){skip('新增竞品请补齐市场价和拆解成本');continue;}
        operations.push({entity,action:'create',values});
      }
      info.sources.push(origin);
    }
  }
  return {operations,info,indexes};
}

export async function readCatalogBatch(id:number){
  const db=await getDb();
  const [batch]=await db.select<Row[]>("SELECT new_value FROM data_change_history WHERE id=? AND entity_type='ai_catalog_batch' AND field_key='save' AND source='ai_business_review'",[id]);
  if(!batch)throw Error('未找到本次资料保存记录');
  const {changeIds,info}=JSON.parse(batch.new_value) as {changeIds:number[];info:BatchInfo};
  if(!changeIds.length||changeIds.length>MAX_SHEET_ROWS||changeIds.some(n=>!Number.isSafeInteger(n)||n<=0||n>=id))throw Error('原始审计记录不完整');
  const logs=await db.select<Row[]>("SELECT * FROM data_change_history WHERE id BETWEEN ? AND ? AND source='ai_business_review'",[Math.min(...changeIds),Math.max(...changeIds)]);
  const byId=new Map(logs.map(r=>[r.id,r]));
  const records=changeIds.map((n,i)=>{
    const row=byId.get(n);
    const entity=Object.keys(tables).find(k=>tables[k]===row?.entity_type);
    if(!row||!entity||!['create','update'].includes(row.field_key))throw Error('本批记录不完整，请查看审计日志');
    const before=JSON.parse(row.old_value),after=JSON.parse(row.new_value);
    if(!after||after.id!==row.entity_id||before && before.id!==row.entity_id)throw Error('变更身份不一致，禁止撤销');
    const name=catalogKeys[entity].map(k=>after[k]).filter(Boolean).join(' / ');
    return {entity,id:row.entity_id as number,before,after,name,source:info.sources[i]};
  });
  const undone=!!(await db.select("SELECT id FROM data_change_history WHERE entity_type='ai_catalog_batch' AND field_key='undo' AND entity_id=? AND source='ai_business_review'",[id])).length;
  return {info,records,undone};
}

export async function reverseCatalog(id:number){
  const {records,undone}=await readCatalogBatch(id);
  if(undone)throw Error('这批资料已经撤销');
  const operations:Change[]=records.map(({entity,id,before,after})=>{
    if(!before)return {entity,id,action:'delete'};
    const values=catalogChanges(before,after,['updated_at']);
    return {entity,id,action:'update',values};
  });
  return {operations,records};
}
