import { expect, it, vi } from 'vitest';
const mock=vi.hoisted(()=>({invoke:vi.fn()}));
vi.mock('@tauri-apps/api/core',()=>({invoke:mock.invoke}));
vi.mock('../db',()=>({getProjects:async()=>[{id:7,code:'P7'},{id:8,code:'P8'}],getSetting:async()=>''}));
import { archiveExcelAttachment, archiveUsedExcelAttachments } from '../attachmentArchive';
import { isGeneratedFileMeta } from '../components/GeneratedFileCard';

it('审核结果里的原文件名与损坏旧记录不是可打开的生成文件',()=>{
  expect(isGeneratedFileMeta('竞品原稿.xlsx')).toBe(false);expect(isGeneratedFileMeta({name:'竞品原稿.xlsx'})).toBe(false);expect(isGeneratedFileMeta(null)).toBe(false);
  expect(isGeneratedFileMeta({name:'归档.xlsx',type:'xlsx',dir:'D:/资料归档',path:'D:/资料归档/归档.xlsx'})).toBe(true);
});

it('实际报价目标优先于当前页面；失败附件可重试，非表格不归档',async()=>{
  const source={name:'研发.xlsx',sourceBase64:'data:application/octet-stream;base64,YWJj',type:'other'};
  vi.stubGlobal('window',{__costhub_attachment_data:[source]});
  mock.invoke.mockResolvedValue({name:'归档.xlsx',path:'archive/归档.xlsx'});
  await archiveExcelAttachment(source,{projectId:7,kind:'research',stage:'待审核'});
  await archiveUsedExcelAttachments([source,{name:'image.png'}],{projectId:8,sessionId:2,runId:'run1',stage:'AI未完成'});
  expect(mock.invoke).toHaveBeenCalledTimes(2);
  expect(mock.invoke.mock.calls[1][1].request).toMatchObject({projectId:7,projectCode:'P7',kind:'research',stage:'AI未完成',base64Data:'YWJj',sessionId:2,runId:'run1'});
  mock.invoke.mockRejectedValue(new Error('readonly folder'));
  const log=vi.spyOn(console,'error').mockImplementation(()=>{});
  const result=await archiveUsedExcelAttachments([source],{stage:'AI已处理'});
  expect(result.files).toEqual([]);expect(result.failed).toEqual([source]);
  log.mockRestore();vi.unstubAllGlobals();
});
