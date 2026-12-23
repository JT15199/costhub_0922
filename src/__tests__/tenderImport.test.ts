import { describe, expect, it } from 'vitest';
import { inferSupplierName, parseTenderRows } from '../tenderImport';
import {quoteHeaderFacts} from '../quoteImportReview';

it('只采用明确的原表供应商、报价日期、税口径、币种与总计；冲突和部分模块表不猜整机价',()=>{
  const sheet=(name:string,supplier='实际 ODM',total=10,currency='USD')=>({name,rows:[['供应商',supplier],['报价日期','2026年1月10日'],['币种',currency],['模块','名称','数量','含税单价','小计'],['结构','支架',1,10,10],['','小计','',99,99],['','总计','',total,total]],formulaGaps:[],mapping:{row:3,map:{module:0,name:1,quantity:2,unitPrice:3,lineTotal:4}}});
  const choices=(names:string[],config?:string)=>names.map(name=>({name,kind:'configuration' as const,config:config || name,version:'',reason:'',total:10,lineCount:1}));
  expect(quoteHeaderFacts([sheet('标准')],choices(['标准']))).toMatchObject({supplier:'实际 ODM',date:'2026-01-10',taxMode:'inclusive',currency:'USD',prices:{标准:10}});
  const conflict=quoteHeaderFacts([sheet('标准'),sheet('Pro','另一个 ODM',20,'CNY')],choices(['标准','Pro']));expect(conflict.supplierConflict).toBe(true);expect(conflict.supplier).toBe('');expect(conflict.currency).toBe('unknown');
  expect(quoteHeaderFacts([sheet('模块A'),sheet('模块B')],choices(['模块A','模块B'],'一个SKU')).prices).toEqual({});
});

describe('招标报价 Excel 解析', () => {
  it('大类与子类独立映射，不抢名称/模块列，原值、重复行与空分类保留', () => {
    for (const [main,sub] of [['大类','子类'],['分类','小类'],['main_category','sub_category'],['一级分类','二级分类']]) {
      const parsed=parseTenderRows([[main,sub,'器件名称','模块','型号','数量','单价'],['硬件类','晶振','石英器件','主板','X1',2,1.255],['硬件类','晶振','石英器件','主板','X1',2,1.255],['硬件类','','免费附件','包装','F1',1,0]]);
      expect(parsed.lines.map(l=>[l.main_category,l.sub_category,l.raw_name,l.module_name,l.unit_price])).toEqual([['硬件类','晶振','石英器件','主板',1.255],['硬件类','晶振','石英器件','主板',1.255],['硬件类','','免费附件','包装',0]]);
    }
  });
  it('识别中文表头并计算缺省小计', () => {
    const parsed = parseTenderRows([
      ['供应商报价单'],
      ['模块', '器件名称', '型号', '规格参数', '数量', '单价', '备注'],
      ['灯条', 'LED灯条', 'LB-01', '27寸 6500K', 2, '¥12.50', '样例'],
      ['电源', '电源板', 'PS-01', '90W', 1, 30, ''],
    ], 'A供应商_摸底报价.xlsx');
    expect(parsed.headerRow).toBe(1);
    expect(parsed.lines).toHaveLength(2);
    expect(parsed.lines[0].line_total).toBe(25);
    expect(parsed.totalAmount).toBe(55);
    expect(parsed.supplierName).toContain('A供应商');
  });

  it('保留空价格但不吞掉有名称的行', () => {
    const parsed = parseTenderRows([['名称', '规格', '数量'], ['支架', '铝合金', 1]], '报价.xlsx');
    expect(parsed.lines).toHaveLength(1);
    expect(parsed.lines[0].unit_price).toBeNull();
    expect(parsed.lines[0].price_state).toBe('unknown');
    expect(parsed.warnings.some(item => item.includes('单价'))).toBe(true);
  });
});

describe('供应商文件名推断', () => {
  it('去除报价和轮次后保留供应商名', () => {
    expect(inferSupplierName('B供应商_第2轮_报价单.xlsx')).toContain('B供应商');
    expect(inferSupplierName('报价单.xlsx')).toBe('');
  });
  it('项目、SKU 和版本文件名不能冒充供应商；只采用明确标注或唯一已知名称', () => {
    for (const file of ['星河项目_OpenBOM.xlsx','M270-Pro_包装替换.xlsx','显示器项目_成本报价_V3.xlsx','BOE_2026-10_报价.xlsx']) expect(inferSupplierName(file)).toBe('');
    expect(inferSupplierName('项目A_B供应商_第2轮_报价.xlsx')).toBe('B供应商');
    expect(inferSupplierName('项目A_供应商：华勤科技_报价.xlsx')).toBe('华勤科技');
    expect(inferSupplierName('项目A_供应商：华勤科技_厂家：冠捷_报价.xlsx')).toBe('');
    expect(inferSupplierName('项目A_BOE_2026-10_报价.xlsx',['BOE','冠捷'])).toBe('BOE');
    expect(inferSupplierName('项目A_BOE_冠捷_报价.xlsx',['BOE','冠捷'])).toBe('');
    expect(inferSupplierName('项目A_Supplier: Dell-EMC_报价.xlsx')).toBe('Dell-EMC');
  });
});

it('金额列单独存在时反算单价，缺量/非法价/小计冲突保持待核实，显式零价保留', () => {
  const parsed = parseTenderRows([['名称','数量','单价','金额'],['A',2,'',30],['B','',10,''],['C',1,-3,''],['D',2,5,99],['E',1,0,0]]);
  expect(parsed.lines.map(line => [line.unit_price, line.price_state])).toEqual([[15,'confirmed'],[null,'invalid'],[null,'invalid'],[null,'invalid'],[0,'confirmed']]);
});
