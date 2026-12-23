import { afterEach, expect, it, vi } from 'vitest';
import { message as antMessage } from 'antd';
import { errorRemedy, isResizeNotification, reportUiError, reportFormError, validateForm } from '../uiFeedback';
import { costEvidenceFieldErrors, validateCostEvidence } from '../competitorEvidence';
import { priceDraftErrors, priceMetaErrors, reviewedPrices, type PriceDraft } from '../materialPrices';
import { importReviewIssues, reviewFieldErrors, type ReviewLine } from '../quoteImportReview';

afterEach(()=>vi.restoreAllMocks());

it('云端连接错误指向 AI 服务和真实外发日志，不要求修改项目数据', () => {
  const hint = errorRemedy('CLOUD_CONNECT_FAILED: 受控云端请求失败：DNS 解析失败');
  expect(hint).toContain('设置 → 本地 AI → 供应商管理'); expect(hint).toContain('DNS'); expect(hint).toContain('云端外发记录');
});

it('validation stops a write, focuses the actual first field and maps only registered constraint fields',async()=>{
  const notice=vi.spyOn(antMessage,'error').mockImplementation(()=>Object.assign(()=>{}, {then:()=>Promise.resolve()} as any));
  const destroy=vi.spyOn(antMessage,'destroy').mockImplementation(()=>{});
  const form:any={validateFields:vi.fn().mockRejectedValue({errorFields:[{name:['quantity'],errors:['单台用量须大于零']},{name:['cost'],errors:['价格格式错误']}]}),scrollToField:vi.fn(),getFieldsError:()=>[{name:['code']},{name:['name']},{name:['_specValues','id']}],setFields:vi.fn()};
  const save=vi.fn(),values=await validateForm(form);if(values)save(values);
  expect(save).not.toHaveBeenCalled();expect(form.scrollToField).toHaveBeenCalledWith(['quantity'],{block:'nearest',focus:true});
  expect(notice.mock.calls[0][0]).toMatchObject({duration:5,key:'costhub-form-validation'});
  reportFormError(new Error('UNIQUE constraint failed: projects.code'),form);
  expect(form.setFields).toHaveBeenCalledWith([{name:['code'],errors:['该值已存在，请编辑已有记录或填写不同值。']}]);
  form.validateFields.mockResolvedValue({code:'fixed'});expect(await validateForm(form)).toEqual({code:'fixed'});
  expect(destroy.mock.calls).toEqual([['costhub-form-validation']]);
  form.setFields.mockClear();reportFormError(new Error('UNIQUE constraint failed: unrelated.id'),form);expect(form.setFields).not.toHaveBeenCalled();
  form.validateFields.mockRejectedValue(new Error('service failed'));await expect(validateForm(form)).rejects.toThrow('service failed');
});

it('guidance keeps committed, unknown, concurrent and rolled-back outcomes distinct',()=>{
  expect(errorRemedy('报价已保存，刷新失败')).toContain('不要重复');
  expect(errorRemedy('写入结果未知')).toContain('确认是否已写入');
  expect(errorRemedy('基础 BOM 已变化')).toContain('保留当前填写内容');
  expect(errorRemedy('SKU 校验不一致，修改已回滚')).toContain('保留正确值');
  expect(errorRemedy('DSH 模型服务调用失败')).toContain('自检');
  expect(errorRemedy('unexpected failure')).not.toContain('已回滚');
});

it('only exact browser ResizeObserver notifications are recognized; genuine runtime exceptions remain errors',()=>{
  const event={error:null,message:'ResizeObserver loop completed with undelivered notifications.',filename:'',lineno:0,colno:0};
  expect(isResizeNotification(event)).toBe(true);
  expect(isResizeNotification({...event,message:'ResizeObserver loop limit exceeded'})).toBe(true);
  expect(isResizeNotification({...event,filename:'http://tauri.localhost/'},'http://tauri.localhost/')).toBe(true);
  expect(isResizeNotification({...event,filename:'http://tauri.localhost/app.js'},'http://tauri.localhost/')).toBe(false);
  expect(isResizeNotification({...event,error:new Error(event.message)})).toBe(false);
  expect(isResizeNotification({...event,filename:'app.js',lineno:3})).toBe(false);
  expect(isResizeNotification({...event,message:event.message+' invalid price'})).toBe(false);
  expect(isResizeNotification({...event,message:'Cannot read properties of undefined'})).toBe(false);
  expect(errorRemedy(event.message)).toContain('布局');
  expect(errorRemedy(event.message)).not.toContain('保存结果');
});

it('display errors locate only a supplied live element and retain their actual error and specific remedy',()=>{
  const notice=vi.spyOn(antMessage,'error').mockImplementation(()=>Object.assign(()=>{}, {then:()=>Promise.resolve()} as any));
  vi.useFakeTimers();
  try{
    const element={isConnected:true,getClientRects:()=>[{}],scrollIntoView:vi.fn(),classList:{add:vi.fn(),remove:vi.fn()},hasAttribute:()=>false,setAttribute:vi.fn(),removeAttribute:vi.fn(),focus:vi.fn()} as unknown as HTMLElement;
    reportUiError(new Error('actual chart failure'),element,'图表 · 成本分布','收起再展开此图表，保留原数据');
    const content=(notice.mock.calls[0][0] as any).content,children=content.props.children;
    expect(children[0].props.children).toBe('图表 · 成本分布遇到问题');
    expect(children[2].props.children.join('')).toContain('收起再展开');
    const locate=children.find((node:any)=>node?.props?.children==='定位问题位置');
    locate.props.onClick();expect(element.scrollIntoView).toHaveBeenCalledWith({block:'center'});expect(element.classList.add).toHaveBeenCalledWith('costhub-error-target');expect(element.focus).toHaveBeenCalled();
    vi.runAllTimers();expect(element.classList.remove).toHaveBeenCalled();expect(element.removeAttribute).toHaveBeenCalledWith('tabindex');
    notice.mockClear();reportUiError('unknown runtime failure',null,'当前页面');
    expect((notice.mock.calls[0][0] as any).content.props.children.find((node:any)=>node?.props?.children==='定位问题位置')).toBeFalsy();
  }finally{vi.useRealTimers();}
});

it('all evidence errors share the write validator; unknown cost remains valid and is never filled',()=>{
  const value={kind:'estimate' as const,min:-1,max:-2,date:'2026-02-30',source:'',assumption:''},before=JSON.stringify(value);
  expect(Object.keys(costEvidenceFieldErrors(value))).toEqual(['date','max','min','source','assumption']);
  expect(()=>validateCostEvidence(value)).toThrow();expect(JSON.stringify(value)).toBe(before);
  const unknown={...value,kind:'unknown' as const,min:null,max:null,date:''};expect(costEvidenceFieldErrors(unknown)).toEqual({});expect(()=>validateCostEvidence(unknown)).not.toThrow();
  expect(costEvidenceFieldErrors({...value,date:'',min:1,max:1,source:'原表',assumption:'同规格估算'})).toEqual({});
});

it('material validation marks every conflicting original row and clears only the repaired or excluded facts',()=>{
  const meta={name:'铜',spec:'A',unit:'元/吨',currency:'CNY',basis:'未税',frequency:'month' as const};
  const row=(key:string,price:number|null,period='2025-01')=>({key,seriesKey:'copper',period,price,originalPrice:price,originalDate:period,source_sheet:'月价',source_row:Number(key)+2,source_column:1,included:true});
  const draft:PriceDraft={workbook:{name:'仿真.xlsx',hash:'fixture',base64:'',sheets:[]},mappings:{},series:{copper:meta},rows:[row('1',100),row('2',101),row('3',0,'2025-02'),row('4',null,'2025-03')]},before=JSON.stringify(draft);
  expect([...priceDraftErrors(draft).keys()]).toEqual(['1','2']);expect(()=>reviewedPrices(draft)).toThrow('同一文件有不同价格');expect(JSON.stringify(draft)).toBe(before);
  draft.rows[1].included=false;expect(priceDraftErrors(draft).size).toBe(0);expect(reviewedPrices(draft).map(f=>f.row.price)).toEqual([100,0,null]);
  draft.rows[1].included=true;draft.rows[1].price=100;expect(reviewedPrices(draft)).toHaveLength(3);
  draft.rows[1].period='2025-13';expect(priceDraftErrors(draft).get('2')?.field).toBe('period');
  meta.unit='';expect(priceMetaErrors(meta).unit).toContain('单位');expect(priceDraftErrors(draft).get('1')?.field).toBe('meta');
});

it('quote field hints use actual monetary validation without treating legitimate duplicate BOM rows as incorrect values',()=>{
  const line={review_id:'BOM:2',included:true,source_sheet:'BOM',source_row:2,raw_name:'电阻',raw_model:'R1',raw_specs:'1k',module_name:'主板',quantity:2,unit_price:3,line_total:7,unit:'个',acknowledged:false} as ReviewLine;
  const fields=reviewFieldErrors(importReviewIssues([line],[]).get(line.review_id)!);expect(fields.unit_price).toContain('单价');expect(fields.line_total).toContain('小计');expect(fields.quantity).toBeUndefined();
  line.line_total=6;const duplicate={...line,review_id:'BOM:3',source_row:3};const issues=importReviewIssues([line,duplicate],[]);expect(issues.get(line.review_id)?.join('')).toContain('同料分 2 行');expect(reviewFieldErrors(issues.get(line.review_id)!)).toEqual({});
});
