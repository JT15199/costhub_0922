import {readQuoteWorkbook,type QuoteWorkbook} from './quoteImportReview';
import {getMaterialPriceSeries} from './db/materialPrices';
import {openMaterialPrices,preparePriceDraft,prepareRecognizedPrices,priceDraftErrors,suggestPriceMapping,type PriceDraft,type PriceRegion} from './materialPrices';

let cached:{name:string;bytes:string;book:QuoteWorkbook}|undefined;
let current:{draft:PriceDraft;manual:boolean}|undefined;
export const currentMaterialPriceReview=()=>current?.draft;
export function rememberMaterialPriceReview(draft:PriceDraft,manual=true){current={draft,manual};}
export function clearMaterialPriceReview(hash:string){if(current?.draft.workbook.hash===hash)current=undefined;}
export function showMaterialPriceReview(){if(!current)return;(window as any).__costhub_pending_material_price_review=true;openMaterialPrices();window.dispatchEvent(new Event('costhub-material-price-review-request'));}
export function materialPriceReviewSummary(draft:PriceDraft){
  const errors=priceDraftErrors(draft);
  const counts=new Map<string,number>();for(const row of draft.rows)counts.set(row.seriesKey,(counts.get(row.seriesKey) || 0)+1);
  return {file:draft.workbook.name,hash:draft.workbook.hash,status:'可编辑审核稿已准备，未写入价格库；人工确认后导入并生成走势图',seriesTotal:Object.keys(draft.series).length,series:Object.entries(draft.series).slice(0,50).map(([key,meta])=>({...meta,records:counts.get(key) || 0})),records:draft.rows.length,issues:errors.size,problemRows:[...errors].slice(0,12).map(([key,issue])=>({key,...issue})),note:'价格由原单元格批量提取。缺少名称、日期、单位、币种或口径仍需原资料依据；不能猜价、混单位或用缺价清空历史。'};
}

/** One local file, compact rules and a human review. No model-generated prices or automatic business write. */
export async function prepareMaterialPriceReview(args:Record<string,any>){
  if(args.action==='draft'){
    if(!current)throw new Error('当前没有原材审核稿，请先 prepare');
    const offset=args.offset ?? 0,limit=args.limit ?? 20;
    if(!Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(limit) || limit<1 || limit>200)throw new Error('审核稿分页参数无效');
    return {...materialPriceReviewSummary(current.draft),rows:current.draft.rows.slice(offset,offset+limit).map(row=>({...row,meta:current!.draft.series[row.seriesKey]})),nextOffset:offset+limit<current.draft.rows.length?offset+limit:null,manualEdits:current.manual};
  }
  if(typeof args.file_path!=='string' || !args.file_path.trim())throw new Error('请指定本次会话原 Excel 附件完整名称');
  const sources=((window as any).__costhub_attachment_data || []).filter((item:any)=>item.name===args.file_path);
  if(sources.length!==1 || typeof sources[0].sourceBase64!=='string')throw new Error('未找到唯一原附件；请使用实际附件名称');
  const bytes=sources[0].sourceBase64.replace(/^data:[^,]*,/,''),name=sources[0].name;
  if(bytes.length>14*1024*1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(bytes))throw new Error('原附件无效或超过 10MB');
  if(!cached || cached.name!==name || cached.bytes!==bytes)cached={name,bytes,book:await readQuoteWorkbook(new File([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))],name))};
  const book=cached.book;
  if((args.action || 'inspect')==='inspect'){
    if(args.sheet!=null){const sheet=book.sheets.find(s=>s.name===args.sheet),offset=args.offset ?? 0,limit=args.limit ?? 20;if(!sheet || !Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(limit) || limit<1 || limit>200)throw new Error('原表分页的工作表、offset 或 limit 无效');return {file:book.name,sheet:sheet.name,totalRows:sheet.rows.length,rows:sheet.rows.slice(offset,offset+limit).map((cells,i)=>({row:offset+i+1,cells})),nextOffset:offset+limit<sheet.rows.length?offset+limit:null};}
    return {file:book.name,hash:book.hash,date1904:book.date1904,sheets:book.sheets.map(s=>({name:s.name,rows:s.rows.length,formulaGaps:s.formulaGaps.slice(0,8),head:s.rows.slice(0,12).map((cells,index)=>({row:index+1,cells})),tail:s.rows.length>12?s.rows.slice(-2).map((cells,index)=>({row:s.rows.length-1+index,cells})):[],suggestedMapping:suggestPriceMapping(s)})),instruction:'先理解表头与原单位；inspect 指定 sheet、offset、limit 可补查任意原行。规则 startRow/endRow 是 1 起原行；列用 A/B，日期横向用 matrix/dateRow/priceColumns，日期纵向用 long 或 wide/dateColumn。name/spec/unit/currency/basis 用 {cell:"B1",value:"原文中的值"}、{column:"A"} 或 {row:2}；只提供有原表依据的值，币种可规范为 CNY/USD。yearCell 指向明确年份；不明留空。prepare 批量提取所有价格并返回疑点，可修正规则再次 prepare，draft 分页查看。'};
  }
  if(args.action!=='prepare')throw new Error('action 使用 inspect / prepare / draft');
  if(current?.manual)throw new Error('当前原材审核稿已有人工修改，已保留原稿。请用 draft 读取；先完成当前审核，或在导入窗口明确更换文件，不能由 AI 重新提取覆盖人工价格或口径');
  const regions=typeof args.regions==='string'?JSON.parse(args.regions):args.regions;
  const draft=regions?prepareRecognizedPrices(book,regions as PriceRegion[]):preparePriceDraft(book,Object.fromEntries(book.sheets.map(s=>[s.name,suggestPriceMapping(s)])),await getMaterialPriceSeries());
  rememberMaterialPriceReview(draft,false);showMaterialPriceReview();
  return materialPriceReviewSummary(draft);
}
