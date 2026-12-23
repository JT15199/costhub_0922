import { expect, it } from 'vitest';
import { clipboardImageFiles, composerFileName, currentComposerFileName, isFileTransfer, prepareComposerImages, readComposerWorkbook, validateComposerFiles } from '../aiComposerAttachments';

it('pastes original images once, gives copies distinct names, and preserves attachment limits without a partial result', async () => {
  const file = new File(['original image bytes'], 'image.png', { type: 'image/png' });
  const transfer = { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }], files: [file] } as unknown as DataTransfer;
  expect(clipboardImageFiles(transfer)).toEqual([file]);
  expect(clipboardImageFiles({ items: [], files: [file] } as unknown as DataTransfer)).toEqual([file]);
  expect(clipboardImageFiles({ items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }], files: [] } as unknown as DataTransfer)).toEqual([]);
  const data = 'data:image/png;base64,b3JpZ2luYWw=';
  const read = async () => data;
  const first = await prepareComposerImages([file], [], read);
  const batch = await prepareComposerImages([file, file], first, read);
  expect(first[0]).toEqual({ kind: 'image', name: 'image.png', data, sourceBase64: data });
  expect((await prepareComposerImages([new File(['original image bytes'], 'Explorer.png')], [], async () => 'data:application/octet-stream;base64,b3JpZ2luYWw='))[0].data).toBe(data);
  expect(batch.map(image => image.name)).toEqual(['image (2).png', 'image (3).png']);
  await expect(prepareComposerImages([file, file], [...first, ...batch], read)).rejects.toThrow('最多 4 张');
  await expect(prepareComposerImages([new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' })], [], read)).rejects.toThrow('PNG');
  await expect(prepareComposerImages([file, file], first, async () => 'data:text/html;base64,b3JpZ2luYWw=')).rejects.toThrow('图片格式无效');
  await expect(prepareComposerImages([file], first, async () => 'data:image/png;base64,' + 'a'.repeat(28 * 1024 * 1024))).rejects.toThrow('28 MiB');
  expect(first).toEqual([{ kind: 'image', name: 'image.png', data, sourceBase64: data }]);
});

it('keeps literal zero and original formulas distinct from cached or missing formula results', async () => {
  const XLSX = await import('xlsx');
  const sheet = XLSX.utils.aoa_to_sheet([['名称', '单价', '合计'], ['赠品', 0, 0], ['包装', 1.255, 9.99]]);
  sheet.C2 = { t: 'n', f: 'B2*2' }; sheet.C3.f = 'B3*2';
  const book = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(book, sheet, '原报价');
  const file = new File([XLSX.write(book, { type: 'array', bookType: 'xlsx' })], '原报价.xlsx');
  const sheets = await readComposerWorkbook(file);
  expect(sheets[0].rows[1][1]).toBe(0); expect(sheets[0].rows[2][1]).toBe(1.255);
  expect(sheets[0].rows[1][2]).toContain('B2*2'); expect(sheets[0].rows[2][2]).toContain('公式值待核算');
  expect(sheets[0].rows[2][2]).not.toBe(9.99);
});

it('accepts document drops without treating dragged text as files and protects a mixed batch before reads', () => {
  expect(isFileTransfer({ types: ['Files'] })).toBe(true);
  expect(isFileTransfer({ types: ['text/plain', 'text/html'] })).toBe(false);
  expect(currentComposerFileName('attachments-run1/报价.xlsx', 'run1')).toBe('报价.xlsx');
  expect(currentComposerFileName('attachments-run0/报价.xlsx', 'run1')).toBeNull();
  expect(currentComposerFileName('../报价.xlsx', 'run1')).toBeNull();
  expect(currentComposerFileName('报价.xlsx', 'run1')).toBe('报价.xlsx');
  expect(composerFileName('BOM.xlsx', [{ name: 'bom.xlsx' }, { name: 'bom (2).xlsx' }])).toBe('BOM (3).xlsx');
  expect(composerFileName('a:b.xlsx', [{ name: 'a_b.xlsx' }])).toBe('a:b (2).xlsx');
  expect(composerFileName('方案.pptx', [{ name: '方案.pptx.assets.image1.png' }, { name: '方案 (2).pptx.extracted.json' }])).toBe('方案 (3).pptx');
  const files = ['报价.xlsx', '说明.PPTX', '截图.png', '备注.md', '原材.tsv'].map(name => new File(['source'], name));
  expect(() => validateComposerFiles(files, [])).not.toThrow();
  expect(() => validateComposerFiles([...files, new File(['script'], 'bad.exe')], [])).toThrow('bad.exe');
  expect(() => validateComposerFiles([new File([], '空表.xlsx')], [])).toThrow('为空');
  expect(() => validateComposerFiles(Array.from({ length: 21 }, () => files[0]), [])).toThrow('20');
});
