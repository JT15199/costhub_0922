import { expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ pages: 22, destroy: vi.fn(), cleanup: vi.fn() }));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({ promise: Promise.resolve({
    numPages: fixture.pages, destroy: fixture.destroy,
    getPage: async (number: number) => ({ cleanup: fixture.cleanup, getTextContent: async () => ({ items: number === 2 ? [] : [{ str: `完整原文 ${number}：1.255`, transform: [0, 0, 0, 0, 0, 30], hasEOL: true }] }) }),
  }) }),
}));
import { extractPdfText } from '../attachmentTools';

it('PDF 全页保留来源页码，扫描页明确说明，超限整次拒绝且释放文档', async () => {
  const text = await extractPdfText(new ArrayBuffer(1));
  expect(text).toContain('【第22页】\n完整原文 22：1.255');
  expect(text).toContain('【第2页】\n此页没有可提取文字');
  expect(fixture.cleanup).toHaveBeenCalledTimes(22);
  expect(fixture.destroy).toHaveBeenCalledTimes(1);
  fixture.pages = 501;
  await expect(extractPdfText(new ArrayBuffer(1))).rejects.toThrow(/501.*拆分/);
  expect(fixture.destroy).toHaveBeenCalledTimes(2);
});
