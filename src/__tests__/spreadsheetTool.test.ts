import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { calculateSheet, createSpreadsheetTool, type SheetSource } from '../ai/spreadsheetTool';
const source: SheetSource = { path:'quote.xlsx',sheet:'报价',startRow:2,endRow:4,priceColumn:'D',quantityColumn:'C',keyColumns:['A'],groupColumn:'B',subtotalColumn:'E',basis:'CNY 含税 元/台' };
const workbook = (rows: unknown[][]) => { const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(rows),'报价');return book; };
const fixture = () => workbook([['型号','模块','数量','单价','小计'],['A','电源',2,3.25,6.5],['B','结构',1,0,0],['C','结构','',8,8]]);
function host(book: XLSX.WorkBook) {
  let binary = new Uint8Array(XLSX.write(book,{type:'array',bookType:'xlsx'}));
  const files=new Map<string,string>();let denied=false;
  const execution:any={env:{absolutePath:async(path:string)=>denied?{ok:false,error:new Error('任务目录外路径')}:{ok:true,value:path},readBinaryFile:async()=>({ok:true,value:binary}),writeFile:async(path:string,content:string)=>{files.set(path,content);return {ok:true,value:undefined};}}};
  const tool=createSpreadsheetTool(execution);
  return {files,tool,change:(book:XLSX.WorkBook)=>{binary=new Uint8Array(XLSX.write(book,{type:'array',bookType:'xlsx'}));},deny:()=>{denied=true;},call:async(args:any)=>{const result=await tool.execute('call',args);return JSON.parse((result.content[0] as any).text);}};
}
describe('bulk spreadsheet analysis',()=>{
 it('keeps missing values unknown, accepts explicit zero and does not trust formulas',()=>{
  const book=fixture();book.Sheets['报价'].D3={t:'n',v:999,f:'1+1'};
  const result=calculateSheet(book,source);
  expect(result.summary.total).toBeNull();expect(result.summary.knownSubtotal).toBe(6.5);expect(result.summary.missingAmounts).toBe(2);
  expect(calculateSheet(fixture(),source).rows[1].amount).toBe(0);
  expect(()=>calculateSheet(book,{...source,endRow:99})).toThrow();
  expect(()=>calculateSheet(book,{...source,priceColumn:'D;fetch()'})).toThrow();
 });
 it('flags duplicate identifiers and mismatched quoted subtotals',()=>{
  const book=fixture();book.Sheets['报价'].A3.v='A';book.Sheets['报价'].E2.v=99;
  const result=calculateSheet(book,source);
  expect(result.rows[0].issues).toContain('报价小计与单价×数量不一致');
  expect(result.rows[1].issues).toContain('匹配标识重复，不自动配对');
 });
 it('computes 10000 rows with compact output, reuses identical results and invalidates changed bytes',async()=>{
  const rows=[['型号','模块','数量','单价','小计'],...Array.from({length:10000},(_,i)=>['PART-'+i,'电源',2,3.25,6.5])];
  const h=host(workbook(rows)), mapping={...source,endRow:10001};
  const inspect=await h.call({action:'inspect',path:'quote.xlsx'});expect(inspect.sample).toHaveLength(6);
  const result=await h.call({action:'calculate',source:mapping});expect(result.current.total).toBe(65000);expect(result.current.rowCount).toBe(10000);expect(result.cacheHit).toBe(true);
  const text=JSON.stringify(result);expect(text.length).toBeLessThan(2500);expect(h.files.get(result.fullResultPath)?.split('\n')).toHaveLength(10001);
  expect((await h.call({action:'calculate',source:mapping})).reused).toBe(true);expect(h.files.size).toBe(1);
  const repeated=await h.tool.execute('repeat',{action:'calculate',source:mapping});expect((repeated.details as any).stopLoop).toBe(true);
  rows[1]=['PART-0','电源',2,4,8];h.change(workbook(rows));
  expect((await h.call({action:'calculate',source:mapping})).current.total).toBe(65001.5);
  console.log('10000 rows: model summary chars',text.length,'vs full table JSON chars',JSON.stringify(rows).length);
 });
 it('compares only unambiguous equal-quantity equal-basis rows and retains reference-only rows',async()=>{
  const h=host(fixture());
  const result=await h.call({action:'calculate',source:{...source,endRow:2},reference:{...source,endRow:3}});
  expect(result.comparableRows).toBe(1);expect(result.comparisonCount).toBe(2);expect(result.comparisonPreview[1].amountDifference).toBeNull();
  const different=await h.call({action:'calculate',source:{...source,endRow:2},reference:{...source,endRow:2,basis:'USD 未税'}});
  expect(different.comparableRows).toBe(0);
  const formulas=fixture();formulas.Sheets['报价'].E2={t:'n',v:999,f:'C2*D2'};h.change(formulas);
  const computed=await h.call({action:'calculate',source:{...source,endRow:2},reference:{...source,endRow:2}});expect(computed.comparableRows).toBe(1);expect(computed.current.total).toBe(6.5);expect(computed.current.issueRows).toBe(1);
 });
 it('keeps original row references and leaves missing-price rows unknown',async()=>{
  const rows=[['source_id','material','spec','unit_price','quantity','round'],['R1-17','DDR3','512MB',12,1,'R1'],['R2-29','DDR3','512MB',13.8,1,'R2'],['R3-41','DDR3','512MB','',2,'R3']];
  const h=host(workbook(rows));
  const current={path:'quotes.xlsx',sheet:'报价',startRow:3,endRow:3,priceColumn:'D',quantityColumn:'E',keyColumns:['B','C'],basis:'CNY 含税 元/台'};
  const reference={...current,startRow:2,endRow:2};
  const result=await h.call({action:'calculate',source:current,reference});
  expect(result.comparableRows).toBe(1);
  expect(result.comparisonPreview.find((row:any)=>row.amountDifference===1.8)).toMatchObject({currentRow:3,referenceRow:2,key:['DDR3','512MB']});
  const missing=await h.call({action:'calculate',source:{...current,startRow:4,endRow:4}});
  expect(missing.issuesPreview[0]).toMatchObject({row:4,price:null});
  expect(missing.issuesPreview[0].issues).toContain('单价缺失/格式不明确/公式未核算');
  const inspected=await h.call({action:'inspect',path:'quotes.xlsx',sheet:'报价'});
  expect(inspected.sample[1]).toMatchObject({row:2});
  expect(inspected.sample[1].cells[0].value).toBe('R1-17');
 });
 it('preserves backend path denial and cancellation before reading or saving',async()=>{
  const h=host(fixture());h.deny();await expect(h.call({action:'inspect',path:'../outside.xlsx'})).rejects.toThrow('任务目录外');
  const controller=new AbortController();controller.abort();
  await expect(h.tool.execute('cancel',{action:'inspect',path:'quote.xlsx'},controller.signal)).rejects.toThrow();expect(h.files.size).toBe(0);
 });
 it('reads arbitrary ranges with hash and performs full-range filtered grouping without trusting formulas or missing values',async()=>{
  const book=fixture();book.Sheets['报价'].D2={t:'n',v:999,f:'1+1'};const h=host(book);
  const read=await h.call({action:'read',path:'quote.xlsx',sheet:'报价',range:'A2:E4',offset:0,limit:2});
  expect(read.sha256).toMatch(/^[a-f\d]{64}$/);expect(read.nextOffset).toBe(2);expect(read.rows[0].cells[3]).toMatchObject({address:'D2',value:null,formula:'1+1',needsRecalculation:true});
  const grouped=await h.call({action:'aggregate',path:'quote.xlsx',sheet:'报价',range:'A2:E4',groupBy:['B'],metrics:[{column:'C',operation:'sum',name:'数量'},{column:'D',operation:'mean'}]});
  expect(grouped.matchedRows).toBe(3);expect(grouped.groupCount).toBe(2);
  expect(grouped.groups.find((g:any)=>g.group[0]==='结构').metrics['数量']).toMatchObject({value:null,knownValue:1,unknown:1});
  expect(grouped.groups.find((g:any)=>g.group[0]==='电源').metrics.mean_D).toMatchObject({value:null,knownValue:null,unknown:1});
  const filtered=await h.call({action:'aggregate',path:'quote.xlsx',sheet:'报价',range:'A2:E4',filters:[{column:'B',op:'eq',value:'结构'}],metrics:[{column:'D',operation:'min'},{column:'A',operation:'count'}]});
  expect(filtered.matchedRows).toBe(2);expect(filtered.groups[0].metrics.min_D.value).toBe(0);expect(filtered.groups[0].metrics.count_A.value).toBe(2);
  await expect(h.call({action:'aggregate',path:'quote.xlsx',sheet:'报价',range:'A2:D4',metrics:[{column:'Z',operation:'sum'}]})).rejects.toThrow('范围');
 });
 it('keeps uncertain filters separate from definite exclusions and marks every filtered aggregate incomplete without losing unknown rows',async()=>{
  const book=workbook([['名称','类别','数量','价格'],['kept','wanted',1,3],['formula','wanted',1,999],['error','wanted',1,999],['excluded-formula','other',1,999],['text','wanted',1,'12'],['excluded-known','wanted',1,-1],...Array.from({length:25},(_,i)=>['formula-'+i,'wanted',1,999])]);
  book.Sheets['报价'].D3={t:'n',f:'1+1',v:999};book.Sheets['报价'].D4={t:'e',v:7};book.Sheets['报价'].D5={t:'n',f:'1+1',v:999};
  for(let row=8;row<=32;row++)book.Sheets['报价']['D'+row]={t:'n',f:'1+1',v:999};
  const h=host(book),base={path:'quote.xlsx',sheet:'报价',range:'A2:D32',filters:[{column:'D',op:'gt',value:0},{column:'B',op:'eq',value:'wanted'}]};
  const aggregate=await h.call({...base,action:'aggregate',groupBy:['B'],metrics:[{column:'D',operation:'sum'},{column:'A',operation:'count'}]});
  expect(aggregate).toMatchObject({matchedRows:1,filterUnknownRows:28,filterExcludedRows:2,filterComplete:false,scannedRows:31});
  expect(aggregate.filterUnknownRowNumbers).toHaveLength(20);expect(aggregate.filterUnknownRowNumbers.slice(0,3)).toEqual([3,4,6]);
  expect(aggregate.groups[0].metrics.sum_D).toMatchObject({value:null,knownValue:3});expect(aggregate.groups[0].metrics.count_A).toMatchObject({value:null,knownValue:1});
  const aggregateFile=h.files.get(aggregate.fullResultPath)!.split('\n').map(line=>JSON.parse(line));
  expect(aggregateFile.filter(row=>row.kind==='filter_unknown')).toHaveLength(28);expect(aggregateFile.at(-1)).toMatchObject({kind:'filter_unknown',row:32,columns:['D']});
  const read=await h.call({...base,action:'read',limit:1});expect(read).toMatchObject({matchedRows:1,filterUnknownRows:28,filterExcludedRows:2,filterComplete:false,nextOffset:null});expect(read.rows.map((row:any)=>row.row)).toEqual([2]);
  expect(h.files.get(read.fullResultPath)!.split('\n')).toHaveLength(29);
  const excluded=await h.call({...base,action:'aggregate',filters:[{column:'B',op:'eq',value:'other'},{column:'C',op:'gt',value:5}],metrics:[{column:'A',operation:'count'}]});
  expect(excluded).toMatchObject({matchedRows:0,filterUnknownRows:0,filterExcludedRows:31,filterComplete:true});
  const error=await h.call({action:'read',path:'quote.xlsx',sheet:'报价',range:'D4'});expect(error.rows[0].cells[0]).toMatchObject({value:null,error:'#DIV/0!'});
 });
});
