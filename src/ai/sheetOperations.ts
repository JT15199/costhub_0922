import { runWorkbookTask } from '../workbookTask';
import { currencyColumn, currencyDeclaration, currencyCodes } from '../priceCurrency';

export const MAX_OPERATIONS=500, MAX_SHEET_ROWS=3000;
export type SheetRange={file:string;sheet:string;entity:string;action:'create'|'update'|'merge';header_row:number;columns:Record<string,string>;id_header?:string;project_id?:number};
export const catalogKeys:Record<string,string[]>={part:['name','model'],supplier_profile:['supplier_name'],competitor:['brand','model']};
type Source={name:string;sourceBase64:string};
type Sheet={name:string;rows:unknown[][]};
type Operation={action:'create'|'update';entity:string;values:Record<string,unknown>;id?:number};
const normalize=(v:unknown)=>String(v??'').trim();
const catalogs={
  part:{name:['器件名称','物料名称','名称','品名'],model:['型号','物料型号','MPN'],main_category:['大类','主分类'],sub_category:['子类','子分类'],cost:['参考单价','参考成本','单价','成本','未税单价','单价(元)'],price_date:['价格依据日期','报价日期'],specs:['规格','规格描述'],remark:['备注']},
  supplier_profile:{supplier_name:['供应商名称','供应商','厂商名称'],category:['品类','类别'],contact:['联系人'],phone:['电话','联系电话'],province:['省份','省'],city:['城市','市'],address:['地址'],remark:['备注']},
  competitor:{brand:['品牌'],model:['型号'],category:['品类','产品品类'],market_price:['市场价','市场价格','售价'],bom_cost:['拆解成本','BOM成本','BOM 成本'],remark:['备注']},
};
const required={part:['name','cost'],supplier_profile:['supplier_name'],competitor:['brand','model','market_price','bom_cost']};
export function recognizeCatalog(file:string,sheets:Sheet[],target?:keyof typeof catalogs,action:SheetRange['action']='create'):SheetRange|undefined{
  if(sheets.length!==1)return;
  const options:SheetRange[]=[];
  const sheet=sheets[0];
  for(const [row,cells] of sheet.rows.slice(0,15).entries()){
    const headers=cells.map(v=>normalize(v).normalize('NFKC').toLowerCase());
    for(const entity of Object.keys(catalogs) as (keyof typeof catalogs)[]){
      if(target && target!==entity)continue;
      const columns:Record<string,string>={};
      let ambiguous=false;
      for(const [field,names] of Object.entries(catalogs[entity])){
        const matches=headers.flatMap((h,i)=>[field,...names].some(n=>n.toLowerCase()===h)?[normalize(cells[i])]:[]);
        if(matches.length>1)ambiguous=true;
        if(matches.length===1)columns[field]=matches[0];
      }
      if(ambiguous || !(action==='update'?catalogKeys[entity]:required[entity]).every(k=>columns[k]))continue;
      if(action==='update' && !Object.keys(columns).some(k=>!catalogKeys[entity].includes(k)))continue;
      if(entity==='part' && headers.some(h=>/用量|小计|数量|qty|amount|总价/i.test(h)))continue;
      if(!target && entity==='supplier_profile' && (Object.keys(columns).length<2 || headers.some(h=>/单价|成本|金额|数量|型号|用量|报价|price|amount/.test(h))))continue;
      options.push({file,sheet:sheet.name,entity,action,header_row:row+1,columns});
    }
  }
  if(options.length===1)return options[0];
}

export function catalogSheets(file:string,sheets:Sheet[]){
  return sheets.map(sheet=>{
    const range=recognizeCatalog(file,[sheet]) ?? recognizeCatalog(file,[sheet],undefined,'update');
    if(!range)return;
    const headers=sheet.rows[range.header_row-1].map(normalize);
    if(headers.some(h=>/用量|小计|数量|总价|含税单价|qty|amount|quantity|total/i.test(h) && !h.includes('未税')))return;
    if(range.entity==='part' && headers.some(h=>/供应商|厂商|税率|报价编号/i.test(h)))return;
    return range;
  });
}

export const organizeIntent=(text:string)=>/^(?:请|帮我|请帮我|麻烦|自动|把这些|把这几份|把这些表|把附件|一键|这几份|将附件|给我)*(?:整理|归类)(?:一下|下|这些|这几份|附件|表格|成本资料|成本数据|资料|数据|Excel|并入库|并保存|[\s。，！!])*$/i.test(text.trim());

export function catalogIntent(text:string){
  // A column or row qualifier needs the model to interpret it before a preview.
  if(/更新/.test(text) && text.replace(/请|帮我|把|这份|表格|附件|批量|全部|更新|并|新增|到|器件库|器件成本基线|器件档案|供应商资料|供应商档案|供应商库|竞品档案|竞品库|[，。\s]/g,''))return;
  if(/不|先别|是否|能否|怎么|[?？]|修改|删除|覆盖|替换|历史|比价|报价|项目|汇总|导出|仅|只|部分|跳过|筛选|除了?|指定|如果|按条件/.test(text) || !/批量|新增|入库|写入|录入|导入|存入|更新/.test(text))return;
  if(/器件库|器件成本基线|器件档案/.test(text))return 'part';
  if(/供应商资料|供应商档案|供应商库/.test(text))return 'supplier_profile';
  if(/竞品档案|竞品库/.test(text))return 'competitor';
}

export async function sheetSource(file:string){
  const attachments:Source[]=(window as Window & {__costhub_attachment_data?:Source[]}).__costhub_attachment_data || [];
  const matches=attachments.filter(f=>f.name===file && f.sourceBase64);
  if(matches.length!==1 || !/\.(?:xlsx?|csv|tsv)$/i.test(file))throw new Error('请附上唯一的 Excel 或 CSV 原表');
  const base64=matches[0].sourceBase64.replace(/^data:[^,]*,/,'');
  if(base64.length>14*1024*1024)throw new Error('请使用 10 MB 以内的原表');
  const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0));
  const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join('');
  return {bytes,hash,source:matches[0]};
}

const parsed=new WeakMap<Source,{hash:string;sheets:Sheet[]}>();
export async function attachmentSheets(file:string){
  const {bytes,hash,source}=await sheetSource(file);
  const cached=parsed.get(source);
  if(cached?.hash===hash)return cached;
  const sheets=await runWorkbookTask({kind:'attachment',file:new File([bytes],file)});
  const result={hash,sheets};
  parsed.set(source,result);
  return result;
}

export async function sheetOperations(input:SheetRange,fields:{name:string;type:string}[],batch?:{sheet:Sheet;hash:string;errors:Map<number,string>}){
  if(!input || typeof input!=='object' || !input.columns || typeof input.columns!=='object' || Array.isArray(input.columns)
    || Object.keys(input).some(k=>!['file','sheet','entity','action','columns','id_header','project_id','header_row'].includes(k))
    || !['create','update','merge'].includes(input.action) || !Number.isSafeInteger(input.header_row) || input.header_row<1
    || (input.id_header!==undefined ? input.action!=='update' || !input.id_header : input.action!=='create' && !Object.hasOwn(catalogKeys,input.entity)))
    throw new Error('请核对表头与列映射。仅器件、供应商档案和竞品支持无 ID 更新，其他资料更新请提供原记录 ID 列');
  const {hash,sheets}=batch?{hash:batch.hash,sheets:[batch.sheet]}:await attachmentSheets(input.file);
  const sheet=sheets.find(s=>s.name===input.sheet),header=sheet?.rows[input.header_row-1]?.map(normalize);
  if(!sheet || !header)throw new Error('未找到原工作表或表头，请核对工作表名和行号');
  function index(label:string){
    const i=header!.indexOf(label);
    if(!label || typeof label!=='string' || i<0 || header!.lastIndexOf(label)!==i)throw new Error('请核对唯一的列标题「'+label+'」');
    return i;
  }
  const id=input.id_header?index(input.id_header):-1;
  const columns=Object.entries(input.columns).map(([name,label])=>{
    const f=fields.find(v=>v.name===name);
    if(!f || name==='id' || name==='project_id')throw new Error('不接受列 '+name+'，请指定正确字段或独立指定项目');
    return {name,i:index(label),numeric:/INT|REAL|NUM|FLOAT|DOUBLE/i.test(f.type)};
  });
  if(!columns.length || new Set([id,...columns.map(c=>c.i)]).size!==columns.length+1)throw new Error('请逐列指定唯一的来源列');
  const money=['part','competitor','competitor_part'].includes(input.entity) && columns.some(c=>['cost','market_price','bom_cost'].includes(c.name));
  const currencyColumns=money?header.flatMap((label,i)=>currencyColumn(label)?[i]:[]):[];
  const yuan=(v:unknown)=>/^(CNY|RMB|人民币|元|人民币元|¥)$/i.test(normalize(v).normalize('NFKC'));
  const unsafeCurrency=money && (sheet.rows.slice(0,input.header_row-1).some(row=>row.some((_,i)=>{
    const declaration=currencyDeclaration(row,i);
    return declaration!==undefined && !yuan(declaration);
  })) || columns.some(c=>c.numeric && (/[$€£]/.test(header[c.i].normalize('NFKC')) || currencyCodes(header[c.i]).some(code=>code!=='CNY'))));
  const operations:Operation[]=[],rows:number[]=[];
  for(let r=input.header_row;r<sheet.rows.length;r++){
    const cells=sheet.rows[r];
    if(!cells.some(v=>normalize(v)))continue;
    const values:Record<string,unknown>={};
    const problem=(reason:string)=>new Error(batch ? reason : input.sheet+' 第 '+(r+1)+' 行 · '+reason);
    try{
    if(unsafeCurrency || currencyColumns.some(i=>!yuan(cells[i])))
      throw problem('请核对人民币金额。外币或币种不明，未写入人民币档案。外币报价请用历史成本库保留原币种');
    for(const c of columns){
      const v=normalize(cells[c.i]);
      if(!v)continue;
      if(/^=/.test(v))throw problem(header[c.i]+' 是公式，请粘贴为值后重试');
      if(c.numeric && (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v) || !Number.isFinite(Number(v))))throw problem(header[c.i]+' 请填写明确数值');
      values[c.name]=c.numeric?Number(v):v;
    }
    if(!Object.keys(values).length)throw problem('未找到可写字段，请核对表尾和空白内容');
    if(input.project_id!=null)values.project_id=input.project_id;
    if(id>=0 && !/^[1-9]\d*$/.test(normalize(cells[id])))throw problem('请提供原记录的整数 ID');
    }catch(error){
      if(!batch)throw error;
      batch.errors.set(r+1,(error as Error).message);
      for(const c of columns)if(catalogKeys[input.entity].includes(c.name))values[c.name]=normalize(cells[c.i]);
    }
    operations.push({entity:input.entity,action:id>=0?'update':'create',values,...(id>=0?{id:Number(cells[id])}:{})});
    rows.push(r+1);
    if(operations.length>MAX_SHEET_ROWS)throw problem('单次最多 '+MAX_SHEET_ROWS+' 条资料，报价 BOM 请使用「整理报价」');
  }
  return {operations,rows,hash};
}
