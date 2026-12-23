import { describe, it, expect } from 'vitest';
import { buildHtmlReportBase64, buildWorkbookBase64,buildPptxBase64 } from './aiReport';
import JSZip from 'jszip';

function decodeB64(b: string): string { return decodeURIComponent(escape(atob(b))); }

describe('aiReport', () => {
  it('HTML 报告含标题与各节要点', () => {
    const html = decodeB64(buildHtmlReportBase64('测试报告', [{ heading: '结论', points: ['要点一', '要点二'] }]));
    expect(html).toContain('测试报告');
    expect(html).toContain('结论');
    expect(html).toContain('要点一');
  });
  it('HTML 转义特殊字符（防注入）', () => {
    const html = decodeB64(buildHtmlReportBase64('A<B', [{ heading: 'H&C', points: ['<script>'] }]));
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });
  it('Excel 工作簿生成 base64（XLSX 魔数 PK）', () => {
    const b64 = buildWorkbookBase64([{ name: 'Sheet1', rows: [['器件', '单价'], ['面板', 610]] }]);
    const bytes = atob(b64);
    expect(bytes.charCodeAt(0)).toBe(0x50); // P
    expect(bytes.charCodeAt(1)).toBe(0x4B); // K
  });
  it('PPTX 是可编辑的真实 Open XML 演示文件，中文标题与依据要点完整保留', async()=>{
    const zip=await JSZip.loadAsync(await buildPptxBase64('报价复核',[{heading:'模块归属',points:['总价 100.25 元，尚未入库','电子料待研发确认']}],'依据：原报价与已审历史'),{base64:true});
    expect(await zip.file('ppt/slides/slide1.xml')!.async('string')).toContain('报价复核');
    const content=await zip.file('ppt/slides/slide2.xml')!.async('string');expect(content).toContain('模块归属');expect(content).toContain('总价 100.25 元，尚未入库');expect(content).toContain('电子料待研发确认');
    expect(zip.file('[Content_Types].xml')).toBeTruthy();expect(zip.file('ppt/presentation.xml')).toBeTruthy();
  });
});
