import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import { editAttachedWorkbook, spreadsheetSha256, type SpreadsheetEditSource } from '../ai/spreadsheetEdit';

async function fixture() {
  const book = XLSX.utils.book_new();
  const quote = XLSX.utils.aoa_to_sheet([['型号', '模块', '数量', '单价', '金额'], ['A', '结构', 2, 1.255, 2.51], ['A', '结构', 0, 0, 0]]);
  quote.E2 = { t: 'n', f: 'C2*D2', v: 2.51, z: '0.000' };
  quote['!cols'] = [{ wch: 20 }];
  quote['!merges'] = [XLSX.utils.decode_range('A5:B5')];
  XLSX.utils.book_append_sheet(book, quote, '报价');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['原文'], ['unchanged']]), '说明');
  const zip = await JSZip.loadAsync(new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' })));
  zip.file('customXml/item1.xml', '<retained>原文</retained>');
  zip.file('xl/media/image1.png', Uint8Array.of(1, 2, 3, 0));
  const source = await zip.generateAsync({ type: 'uint8array' });
  const encoded = Buffer.from(source).toString('base64'), sha256 = await spreadsheetSha256(source);
  return { source, zip, attachments: [{ name: '报价.xlsx', sourceBase64: encoded }], edit: { file_name: '报价.xlsx', sha256, patches: [{ sheet: '报价', range: 'D2', values: [[1.355]] }] } as SpreadsheetEditSource };
}

describe('original workbook range edits', () => {
  it('preserves original package parts, exact numbers, duplicate/zero rows, formulas and merges while invalidating stale cache', async () => {
    const f = await fixture(), originalHash = await spreadsheetSha256(f.source);
    f.edit.patches.push({ sheet: '报价', range: 'G2:H3', values: [[" =literal & < text", true], [null, { formula: "SUM(报价!D2:D3)" }]] });
    const output = await editAttachedWorkbook(f.attachments, f.edit), bytes = new Uint8Array(Buffer.from(output.base64, 'base64'));
    expect(output.before['报价!D2']).toBe(1.255); expect(output.after['报价!D2']).toBe(1.355);
    expect(output.before['报价!G2']).toBe('（空白单元格）'); expect(output.after['报价!G3']).toBe('（清空单元格）');
    const result = XLSX.read(bytes, { type: 'array', cellFormula: true, cellNF: true, sheetStubs: true });
    expect(result.SheetNames).toEqual(['报价', '说明']);
    expect(result.Sheets['报价'].D2.v).toBe(1.355);
    expect(result.Sheets['报价'].E2.f).toBe('C2*D2');
    expect(result.Sheets['报价'].G2.v).toBe(' =literal & < text');
    expect(result.Sheets['报价'].H2.v).toBe(true);
    expect(result.Sheets['报价'].H3.f).toBe('SUM(报价!D2:D3)');
    expect(result.Sheets['报价'].A3.v).toBe('A'); expect(result.Sheets['报价'].D3.v).toBe(0);
    expect(result.Sheets['报价']['!merges']).toEqual([XLSX.utils.decode_range('A5:B5')]);
    const zip = await JSZip.loadAsync(bytes);
    expect((await zip.file('xl/worksheets/sheet1.xml')!.async('text')).match(/<c\b[^>]*\br="E2"[^>]*>[\s\S]*?<\/c>/)?.[0]).not.toContain('<v>');
    for (const path of ['customXml/item1.xml', 'xl/media/image1.png', 'xl/styles.xml', 'xl/worksheets/sheet2.xml']) expect(await zip.file(path)!.async('uint8array')).toEqual(await f.zip.file(path)!.async('uint8array'));
    expect(await zip.file('xl/workbook.xml')!.async('text')).toContain('fullCalcOnLoad="1"');
    expect(await spreadsheetSha256(f.source)).toBe(originalHash);
    expect(output).toMatchObject({ changedCells: 5, formulaCount: 1, sheetCount: 2 });
  });
  it('rejects changed original, ambiguous file, overlapping ranges, merged non-anchor and executable/external formulas', async () => {
    const f = await fixture();
    await expect(editAttachedWorkbook(f.attachments, { ...f.edit, sha256: 'f'.repeat(64) })).rejects.toThrow('SHA-256');
    await expect(editAttachedWorkbook([...f.attachments, ...f.attachments], f.edit)).rejects.toThrow('唯一');
    for (const patch of [{ sheet: '报价', range: 'D2', values: [[3]] }, { sheet: '报价', range: 'B5', values: [[3]] }, { sheet: '报价', range: 'F1:F2', values: [[3]] }, { sheet: '报价', range: 'A1', values: [[{ formula: 'WEBSERVICE("https://example.com")' }]] }, { sheet: '报价', range: 'A1', values: [[{ formula: "'[other.xlsx]Sheet1'!A1" }]] }]) await expect(editAttachedWorkbook(f.attachments, { ...f.edit, patches: [...f.edit.patches, patch] as SpreadsheetEditSource['patches'] })).rejects.toThrow();
    await expect(editAttachedWorkbook(f.attachments, { ...f.edit, file_name: '报价.xlsm' })).rejects.toThrow('.xlsx');
  });
  it('retains unaffected rows when adding cells in sparse new rows and clearing formula cells', async () => {
    const f = await fixture();
    f.edit.patches = [{ sheet: '报价', range: 'B8:C8', values: [['new row', 1.255]] }, { sheet: '报价', range: 'E2', values: [[null]] }];
    const output = await editAttachedWorkbook(f.attachments, f.edit), book = XLSX.read(Buffer.from(output.base64, 'base64'), { type: 'buffer', sheetStubs: true });
    expect(book.Sheets['报价'].B8.v).toBe('new row'); expect(book.Sheets['报价'].C8.v).toBe(1.255);
    expect(book.Sheets['报价'].E2?.v).toBeUndefined(); expect(book.Sheets['报价'].A2.v).toBe('A');
  });
  it('opens empty worksheets for new values and invalidates an old calculation chain without dropping iteration settings', async () => {
    const f = await fixture(), sourceZip = await JSZip.loadAsync(f.source);
    sourceZip.file('xl/worksheets/sheet2.xml', (await sourceZip.file('xl/worksheets/sheet2.xml')!.async('text')).replace(/<sheetData>[\s\S]*?<\/sheetData>/, '<sheetData/>'));
    sourceZip.file('xl/calcChain.xml', '<calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><c r="E2" i="1"/></calcChain>');
    const wx = await sourceZip.file('xl/workbook.xml')!.async('text');
    sourceZip.file('xl/workbook.xml', wx.replace('</workbook>', '<calcPr iterate="1" iterateCount="10"/></workbook>'));
    sourceZip.file('xl/_rels/workbook.xml.rels', (await sourceZip.file('xl/_rels/workbook.xml.rels')!.async('text')).replace('</Relationships>', '<Relationship Id="calc" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain" Target="calcChain.xml"/></Relationships>'));
    sourceZip.file('[Content_Types].xml', (await sourceZip.file('[Content_Types].xml')!.async('text')).replace('</Types>', '<Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>'));
    const bytes = await sourceZip.generateAsync({ type: 'uint8array' }), output = await editAttachedWorkbook([{ name: '报价.xlsx', sourceBase64: Buffer.from(bytes).toString('base64') }], { file_name: '报价.xlsx', sha256: await spreadsheetSha256(bytes), patches: [{ sheet: '说明', range: 'B3', values: [['added']] }] });
    const zip = await JSZip.loadAsync(Buffer.from(output.base64, 'base64'));
    expect(zip.file('xl/calcChain.xml')).toBeNull(); expect(await zip.file('xl/_rels/workbook.xml.rels')!.async('text')).not.toContain('calcChain');
    expect(await zip.file('xl/workbook.xml')!.async('text')).toContain('iterateCount="10"');
    expect(XLSX.read(Buffer.from(output.base64, 'base64'), { type: 'buffer' }).Sheets['说明'].B3.v).toBe('added');
  });
});
