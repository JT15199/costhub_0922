import * as XLSX from 'xlsx';
import type { QuoteWorkbook } from './quoteImportReview';
import { quoteNumber } from './tenderQuote';

export type ComparisonColumns = Partial<Record<'name'|'model'|'specs'|'quantity'|'price'|'amount'|'remark',number>>;
export interface ComparisonSideMapping { columns: ComparisonColumns; amount_basis: 'unit_price'|'per_machine'; }
export interface ComparisonLayout {
  sheet: string; header_row: number; start_row: number; end_row: number;
  module_column?: number; granularity: 'module'|'detail'; exclude_rows?: number[];
  our?: ComparisonSideMapping; competitor?: ComparisonSideMapping;
}
export interface ComparisonItem {
  name: string; model: string; specs: string; remark: string; quantity: number|null;
  price: number|null; amount: number|null;
}
export interface ComparisonRow {
  key: string; sheet: string; row: number; module: string; granularity: 'module'|'detail';
  our: ComparisonItem|null; competitor: ComparisonItem|null; paired: boolean; issues: string[];
}
export interface SheetComparison {
  layouts: ComparisonLayout[]; rows: ComparisonRow[]; excluded: {sheet:string;row:number;reason:string}[];
}
const fields = new Set(['name','model','specs','quantity','price','amount','remark']);
const norm = (v:unknown) => String(v ?? '').normalize('NFKC').replace(/[\s_()（）]/g,'').toLowerCase();
const totalLabel = (text:string) => /^(?:合计|总计|小计|总成本|总价|整机总价|总金额|subtotal|grandtotal|total)$|(?:合计|小计)$/.test(norm(text).replace(/[：:]$/,''));
const unknown = (v:unknown) => v==null || String(v).trim()==='' || /^(?:[-—–/]|待补|待定|未知|未报价|待核实|n\/?a)$/i.test(String(v).trim());

export function validateComparisonLayouts(book:QuoteWorkbook,layouts:ComparisonLayout[]) {
  if(!Array.isArray(layouts) || !layouts.length || layouts.length>100)throw new Error('请指定 1–100 个真实原表区域');
  const seen=new Set<string>(),moneyCells=new Map<string,string>();
  for(const layout of layouts){
    if(!layout || typeof layout!=='object')throw new Error('对照区域须指定原工作表与真实列位置');
    const sheet=book.sheets.find(s=>s.name===layout.sheet);
    if(!sheet || !['module','detail'].includes(layout.granularity) ||
      ![layout.header_row,layout.start_row,layout.end_row].every(Number.isSafeInteger) ||
      layout.header_row<1 || layout.start_row<=layout.header_row || layout.end_row<layout.start_row || layout.end_row>sheet.rows.length ||
      !layout.our && !layout.competitor || Object.keys(layout).some(k=>!['sheet','header_row','start_row','end_row','module_column','granularity','exclude_rows','our','competitor'].includes(k)))
      throw new Error('对照区域须指定原工作表、表头与明细行范围，请重读原表后修改');
    const header=sheet.rows[layout.header_row-1],validColumn=(c:unknown)=>Number.isSafeInteger(c) && Number(c)>=0 && Number(c)<header.length;
    if(layout.module_column!=null && !validColumn(layout.module_column))throw new Error('模块列不在真实表头范围内');
    if(layout.exclude_rows && (!Array.isArray(layout.exclude_rows) || layout.exclude_rows.some(r=>!Number.isSafeInteger(r)||r<layout.start_row||r>layout.end_row)))throw new Error('排除行须位于本次区域内');
    if(layout.our?.columns && layout.competitor?.columns){
      const own=[layout.our.columns.price,layout.our.columns.amount].filter(c=>c!=null);
      if([layout.competitor.columns.price,layout.competitor.columns.amount].some(c=>c!=null && own.includes(c)))throw new Error('双方金额引用了同一原列，请核对我方与竞品各自的金额列');
    }
    for(const [side,mapping] of [['our',layout.our],['competitor',layout.competitor]] as const){
      if(!mapping)continue;
      if(typeof mapping!=='object' || !['unit_price','per_machine'].includes(mapping.amount_basis) || !mapping.columns || typeof mapping.columns!=='object' || Object.keys(mapping).some(k=>!['columns','amount_basis'].includes(k)) ||
        Object.keys(mapping.columns).some(k=>!fields.has(k)) || Object.values(mapping.columns).some(c=>!validColumn(c)) ||
        new Set(Object.values(mapping.columns)).size!==Object.values(mapping.columns).length ||
        mapping.columns.name==null && layout.module_column==null)throw new Error('双方列须对应原表中的名称或模块，数值列须互不重复');
      for(const [key,col] of Object.entries(mapping.columns)){
        if(key==='remark')continue;
        const text=norm(header[col!]);
        if(side==='competitor' && /我方|我司|新品|本品|^our/.test(text) || side==='our' && /竞品|竞争产品|^competitor/.test(text))throw new Error('我方与竞品列对应相反，请核对真实表头');
      }
      for(let r=layout.start_row;r<=layout.end_row;r++){
        if(layout.exclude_rows?.includes(r))continue;
        const key=JSON.stringify([sheet.name,r,side]);
        if(seen.has(key))throw new Error('同一侧原行被多个区域重复纳入，请排除重叠区域');
        seen.add(key);
        for(const col of [mapping.columns.price,mapping.columns.amount].filter(c=>c!=null)){
          const cell=JSON.stringify([sheet.name,r,col]);
          if(moneyCells.has(cell) && moneyCells.get(cell)!==side)throw new Error('双方金额引用了同一原列，请核对我方与竞品各自的金额列');
          moneyCells.set(cell,side);
        }
      }
    }
  }
  if(seen.size>40000)throw new Error('本次超过两万行对照，请按产品拆分区域');
}

/** Read numbers from original cells. The model supplies only locations and pricing basis. */
export function readSheetComparison(book:QuoteWorkbook,layouts:ComparisonLayout[]):SheetComparison {
  validateComparisonLayouts(book,layouts);
  const rows:ComparisonRow[]=[],excluded:SheetComparison['excluded']=[];
  for(const layout of layouts){
    const sheet=book.sheets.find(s=>s.name===layout.sheet)!;
    const moduleAt=(r:number)=>{
      const c=layout.module_column;if(c==null)return '';
      const merge=sheet.merges?.find(m=>m.s.c===c && m.e.c===c && m.s.r<=r && m.e.r>=r);
      return String(sheet.rows[merge?.s.r ?? r]?.[c] ?? '').trim();
    };
    for(let row=layout.start_row;row<=layout.end_row;row++){
      if(layout.exclude_rows?.includes(row)){excluded.push({sheet:sheet.name,row,reason:'按原表范围排除'});continue;}
      const original=sheet.rows[row-1],issues:string[]=[];
      const read=(mapping:ComparisonSideMapping|undefined,side:string):ComparisonItem|null=>{
        if(!mapping)return null;
        const c=mapping.columns;
        const text=(key:keyof ComparisonColumns)=>String(original[c[key] ?? -1] ?? '').trim();
        if(Object.values(c).every(col=>unknown(original[col!])))return null;
        const name=text('name') || (layout.granularity==='module'?moduleAt(row-1):'');
        const number=(key:'quantity'|'price'|'amount')=>{
          const col=c[key];if(col==null)return null;
          const address=XLSX.utils.encode_cell({r:row-1,c:col}),value=original[col];
          const header=String(sheet.rows[layout.header_row-1][col] ?? '');
          if(key!=='quantity' && /美元|欧元|日元|港币|\b(?:USD|EUR|JPY|HKD)\b|(?<!未|不)含税/i.test(header)){
            issues.push(`${side} ${address} 价格列口径为「${header}」，请在原表统一为人民币未税单台成本后导入`);
            return null;
          }
          if(sheet.formulaGaps.includes(address)){issues.push(`${side} ${address} 公式尚无有效结果，请在 Excel 重算后重新导入`);return null;}
          if(unknown(value))return null;
          const n=quoteNumber(value);
          if(n==null || !Number.isFinite(n) || n<0 || key==='quantity' && n===0){issues.push(`${side} ${address} ${key==='quantity'?'数量须大于零':'金额须为非负数字'}，请核对原表或列对应`);return null;}
          return n;
        };
        const quantity=number('quantity'),price=number('price'),extended=number('amount');
        let amount=mapping.amount_basis==='per_machine'?extended ?? price:quantity!=null && price!=null?quantity*price:null;
        if(mapping.amount_basis==='unit_price' && extended!=null && amount!=null && Math.abs(amount-extended)>1e-6)issues.push(`${side} 单价乘用量与小计不一致，请核对原表口径`);
        if(amount!=null && !Number.isFinite(amount)){amount=null;issues.push(`${side} 金额超出有效范围`);}
        if(!name)issues.push(`${side} 名称未对应，请补名称列或按模块合价读取`);
        return {name,model:text('model'),specs:text('specs'),remark:text('remark'),quantity,price,amount};
      };
      const our=read(layout.our,'我方'),competitor=read(layout.competitor,'竞品'),module=moduleAt(row-1);
      if(!our && !competitor)continue;
      if(totalLabel(our?.name || '') || totalLabel(competitor?.name || '') || totalLabel(module)){
        excluded.push({sheet:sheet.name,row,reason:'合计或小计行，保留原稿'});continue;
      }
      rows.push({key:JSON.stringify([sheet.name,row,!!layout.our,!!layout.competitor]),sheet:sheet.name,row,
        module:module || (layout.granularity==='module'?our?.name || competitor?.name:'') || '未分模块',
        granularity:layout.granularity,our,competitor,paired:!!layout.our && !!layout.competitor,issues});
    }
  }
  if(!rows.length)throw new Error('所选区域没有可读取的对照行，请核对名称列及范围');
  const grouped=new Map<string,ComparisonRow[]>();
  for(const row of rows){const group=grouped.get(row.module) || [];group.push(row);grouped.set(row.module,group);}
  for(const [module,group] of grouped){
    for(const side of ['our','competitor'] as const){
      const scoped=group.filter(r=>r[side]);
      const hasSummary=scoped.some(r=>r.granularity==='module' || norm(r[side]!.name)===norm(module));
      const hasDetails=scoped.some(r=>r.granularity==='detail' && norm(r[side]!.name)!==norm(module));
      if(module!=='未分模块' && hasSummary && hasDetails)for(const r of scoped)r.issues.push(`${side==='our'?'我方':'竞品'}「${module}」同时纳入模块合价与下属明细，请排除其中一层`);
    }
  }
  return {layouts,rows,excluded};
}

const cost=(items:(ComparisonItem|null)[],unlisted=0)=>{
  const present=items.filter((v):v is ComparisonItem=>v!=null),known=present.filter(v=>v.amount!=null);
  const subtotal=known.reduce((n,v)=>n+v.amount!,0);
  return {amount:present.length && known.length===present.length && !unlisted && Number.isFinite(subtotal)?subtotal:null,
    known:known.length && Number.isFinite(subtotal)?subtotal:null,missing:present.length-known.length+unlisted,count:present.length+unlisted};
};
export function summarizeSheetComparison(comparison:SheetComparison){
  const groups=new Map<string,ComparisonRow[]>();
  for(const row of comparison.rows){const rows=groups.get(row.module) || [];rows.push(row);groups.set(row.module,rows);}
  const sideCost=(rows:ComparisonRow[],side:'our'|'competitor')=>cost(rows.map(r=>r[side]),rows.filter(r=>r.paired && !r[side]).length);
  const modules=[...groups].map(([module,rows])=>{
    const our=sideCost(rows,'our'),competitor=sideCost(rows,'competitor');
    return {module,our,competitor,delta:our.amount!=null && competitor.amount!=null?our.amount-competitor.amount:null};
  });
  const our=sideCost(comparison.rows,'our'),competitor=sideCost(comparison.rows,'competitor');
  return {our,competitor,modules,delta:our.amount!=null && competitor.amount!=null && modules.every(m=>m.delta!=null)?our.amount-competitor.amount:null,
    issues:comparison.rows.filter(r=>r.issues.length).length,excluded:comparison.excluded.length};
}

/** Only explicit side-prefixed headers qualify for automatic side-by-side extraction. */
export function detectComparisonLayouts(book:QuoteWorkbook):ComparisonLayout[] {
  const layouts:ComparisonLayout[]=[];
  const suffixes:Record<keyof ComparisonColumns,string[]>={name:['名称','器件名称','物料名称','物料','模块','name'],model:['型号','料号','model'],
    specs:['规格','参数','规格参数','specs'],quantity:['数量','用量','quantity','qty'],price:['单价','成本','单台成本','price','cost'],
    amount:['小计','金额','单台金额','模块成本','amount','total'],remark:['备注','说明','remark']};
  for(const sheet of book.sheets){
    for(let header=0;header<Math.min(15,sheet.rows.length-1);header++){
      const row=sheet.rows[header],columns=(prefixes:string[])=>{
        const map:ComparisonColumns={};
        for(const [field,suffix] of Object.entries(suffixes)){
          const matches=row.flatMap((v,i)=>prefixes.some(p=>suffix.some(s=>norm(v)===norm(p+s)))?[i]:[]);
          if(matches.length===1)map[field as keyof ComparisonColumns]=matches[0];
        }
        return map;
      };
      const our=columns(['我方','我司','新品','本品','our']),competitor=columns(['竞品','竞争产品','competitor']);
      if(our.name==null || competitor.name==null)continue;
      const modules=row.flatMap((v,i)=>['模块','功能模块','成本模块'].includes(String(v).trim())?[i]:[]);
      const side=(c:ComparisonColumns):ComparisonSideMapping=>{
        const monetary=String(row[c.amount ?? c.price ?? -1] || '');
        return {columns:c,amount_basis:c.quantity==null && /单台|模块成本/.test(monetary)?'per_machine':'unit_price'};
      };
      layouts.push({sheet:sheet.name,header_row:header+1,start_row:header+2,end_row:sheet.rows.length,
        granularity:/模块$/.test(String(row[our.name]))?'module':'detail',...(modules.length===1?{module_column:modules[0]}:{}),our:side(our),competitor:side(competitor)});
      break;
    }
  }
  return layouts;
}
