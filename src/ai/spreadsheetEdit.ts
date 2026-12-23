import * as XLSX from 'xlsx';
import JSZip from 'jszip';

export type SpreadsheetEditCell = string | number | boolean | null | { formula: string };
export type SpreadsheetEditSource = { file_name: string; sha256: string; patches: { sheet: string; range: string; values: SpreadsheetEditCell[][] }[] };
const xmlEscape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[char]!));
const xmlUnescape = (value: string) => value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, entity => entity[1] === '#' ? String.fromCodePoint(parseInt(entity.slice(entity[2].toLowerCase() === 'x' ? 3 : 2, -1), entity[2].toLowerCase() === 'x' ? 16 : 10)) : ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" }[entity] || entity));
const attribute = (tag: string, name: string) => xmlUnescape(tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])(.*?)\\1`))?.[2] || '');
export const spreadsheetSha256 = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))).map(value => value.toString(16).padStart(2, '0')).join('');

function safeFormula(value: string) {
  const formula = value.replace(/^=/, '').trim();
  if (!formula || formula.length > 2000 || /[[\]{}\\|;\r\n]/.test(formula)) throw new Error('公式只支持当前工作簿内的普通引用与常见函数；不允许外链、数组或脚本');
  const tokens = formula.replace(/"(?:[^"]|"")*"/g, '""').replace(/'(?:[^']|'')*'!/g, 'SHEET!');
  let depth = 0;
  for (const char of tokens) { if (char === '(') depth++; else if (char === ')' && --depth < 0) throw new Error('公式括号不匹配'); }
  if (depth || tokens.includes("'") || tokens.split('"').length % 2 === 0) throw new Error('公式引号或括号不匹配');
  if (/[^\p{L}\p{N}_.$!:,+\-*/^%()=<> "?]/u.test(tokens)) throw new Error('公式含不支持的字符，请使用普通单元格引用');
  const functions = [...tokens.matchAll(/([A-Za-z_][A-Za-z_\d.]*)\s*\(/g)].map(match => match[1].toUpperCase());
  if (functions.some(name => !['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNTA', 'ROUND', 'ROUNDUP', 'ROUNDDOWN', 'ABS', 'IF', 'IFERROR', 'AND', 'OR', 'NOT', 'SUMIF', 'COUNTIF'].includes(name))) throw new Error('公式函数不在安全支持范围，请使用 SUM/AVERAGE/MIN/MAX/COUNT/ROUND/IF 等普通函数');
  return formula;
}

/** Patch the original OOXML package, rather than rebuilding it and dropping drawings/styles. */
export async function editAttachedWorkbook(attachments: readonly { name: string; sourceBase64?: string }[], edit: SpreadsheetEditSource) {
  if (!edit || !/\.xlsx$/i.test(edit.file_name || '') || !/^[a-f\d]{64}$/i.test(edit.sha256 || '')) throw new Error('编辑表格需要本轮 .xlsx 原附件名称和实际 SHA-256；先用 analyze_spreadsheet inspect 获取');
  const matches = attachments.filter(item => item.name === edit.file_name && item.sourceBase64);
  if (matches.length !== 1) throw new Error('未能唯一找到本轮原附件，请重新添加正确的 Excel；未生成文件');
  const encoded = matches[0].sourceBase64!.replace(/^data:[^;]+;base64,/, '');
  if (!/^[A-Za-z\d+/]*={0,2}$/.test(encoded) || encoded.length > 28 * 1024 * 1024) throw new Error('原附件编码无效或超过表格编辑大小上限');
  const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0)), hash = await spreadsheetSha256(bytes);
  if (hash !== edit.sha256.toLowerCase()) throw new Error('原附件已变化，SHA-256 不一致；请重新读取当前文件再修改，未生成旧版文件');
  if (!Array.isArray(edit.patches) || !edit.patches.length || edit.patches.length > 100) throw new Error('请指定 1—100 个修改范围');
  const zip = await JSZip.loadAsync(bytes);
  const files = Object.values(zip.files).filter(item => !item.dir);
  if (files.length > 10000) throw new Error('工作簿部件过多，请拆分后修改');
  const entries: { path: string; content: Uint8Array }[] = [];
  let expandedSize = 0;
  for (const item of files) { const content = await item.async('uint8array'); expandedSize += content.length; if (expandedSize > 80 * 1024 * 1024) throw new Error('工作簿展开后过大，请拆分后修改'); entries.push({ path: item.name, content }); }
  if (entries.some(item => /(?:^|\/)(?:vbaProject\.bin|activeX|externalLinks|_xmlsignatures)(?:\/|$)/i.test(item.path))) throw new Error('包含宏、ActiveX、外部工作簿链接或数字签名的文件不能安全定点修改；请先另存为普通 .xlsx');
  const xml = (path: string) => {
    const found = entries.filter(item => item.path.toLowerCase() === path.toLowerCase());
    if (found.length !== 1) throw new Error('工作簿部件缺失或重名：' + path);
    const data = found[0].content, encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8';
    const text = new TextDecoder(encoding, { fatal: true }).decode(data);
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('工作簿包含不支持的 XML 声明');
    return text;
  };
  const workbookXml = xml('xl/workbook.xml'), relationships = xml('xl/_rels/workbook.xml.rels');
  if (!/<workbook\b/.test(workbookXml) || !/<Relationships\b/.test(relationships)) throw new Error('工作簿 XML 格式不受支持，请用 Excel 另存为普通 .xlsx');
  const sheetPaths = new Map<string, string>();
  for (const match of workbookXml.matchAll(/<sheet\s[^>]*\/?\s*>/g)) {
    const name = attribute(match[0], 'name'), relationId = attribute(match[0], 'r:id');
    const relations = [...relationships.matchAll(/<Relationship\s[^>]*\/?\s*>/g)].filter(item => attribute(item[0], 'Id') === relationId);
    if (!name || sheetPaths.has(name) || relations.length !== 1 || attribute(relations[0][0], 'TargetMode').toLowerCase() === 'external') throw new Error('工作表关系无效，未修改');
    const target = attribute(relations[0][0], 'Target').replace(/\\/g, '/');
    const parts: string[] = [];
    for (const part of (target.startsWith('/') ? target.slice(1) : 'xl/' + target).split('/')) {
      if (part === '..') { if (!parts.length) throw new Error('工作表路径越界'); parts.pop(); }
      else if (part && part !== '.') parts.push(part);
    }
    const path = parts.join('/');
    if (!path.startsWith('xl/') || !path.endsWith('.xml')) throw new Error('工作表路径无效');
    sheetPaths.set(name, path);
  }
  const originalBook = XLSX.read(bytes, { type: 'array', cellFormula: true, sheetStubs: true });
  const changes = new Map<string, Map<string, SpreadsheetEditCell>>();
  let changedCells = 0, formulaCount = 0;
  for (const patch of edit.patches) {
    const path = sheetPaths.get(patch.sheet);
    if (!path || !originalBook.Sheets[patch.sheet]) throw new Error('工作表不存在：' + patch.sheet);
    if (!/^[A-Z]{1,3}[1-9]\d*(?::[A-Z]{1,3}[1-9]\d*)?$/i.test(patch.range || '')) throw new Error('修改范围无效：' + patch.range);
    const range = XLSX.utils.decode_range(patch.range.toUpperCase()), rows = range.e.r - range.s.r + 1, cols = range.e.c - range.s.c + 1;
    if (rows < 1 || cols < 1 || range.e.r > 1048575 || range.e.c > 16383 || rows * cols + changedCells > 5000 || !Array.isArray(patch.values) || patch.values.length !== rows || patch.values.some(row => !Array.isArray(row) || row.length !== cols)) throw new Error('范围与二维数据尺寸不一致，或本次超过 5000 个单元格：' + patch.range);
    const target = changes.get(path) || new Map<string, SpreadsheetEditCell>();
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const address = XLSX.utils.encode_cell({ r: range.s.r + r, c: range.s.c + c }), value = patch.values[r][c];
      if (target.has(address)) throw new Error('修改范围重叠：' + patch.sheet + '!' + address);
      if (value !== null && typeof value === 'object') {
        if (Array.isArray(value) || Object.keys(value).length !== 1 || typeof value.formula !== 'string') throw new Error('单元格公式格式无效：' + address);
        target.set(address, { formula: safeFormula(value.formula) }); formulaCount++;
      } else {
        if (!['string', 'number', 'boolean'].includes(typeof value) && value !== null || typeof value === 'number' && !Number.isFinite(value) || typeof value === 'string' && (value.length > 32767 || [...value].some(char => char.charCodeAt(0) < 32 && !'\t\r\n'.includes(char)))) throw new Error('单元格数值或文字无效：' + address);
        target.set(address, value);
      }
      changedCells++;
    }
    for (const merge of originalBook.Sheets[patch.sheet]['!merges'] || []) for (const address of target.keys()) {
      const cell = XLSX.utils.decode_cell(address);
      if (cell.r >= merge.s.r && cell.r <= merge.e.r && cell.c >= merge.s.c && cell.c <= merge.e.c && (cell.r !== merge.s.r || cell.c !== merge.s.c)) throw new Error('合并单元格只能修改左上角：' + patch.sheet + '!' + address);
    }
    changes.set(path, target);
  }
  const modified = new Set<string>();
  const before: Record<string, unknown> = {}, after: Record<string, unknown> = {};
  for (const [sheetName, path] of sheetPaths) for (const [address, value] of changes.get(path) || []) {
    const cell = originalBook.Sheets[sheetName][address], key = `${sheetName}!${address}`;
    before[key] = cell?.f ? `=${cell.f}（公式值待核算）` : cell?.v ?? '（空白单元格）';
    after[key] = value === null ? '（清空单元格）' : typeof value === 'object' ? `=${value.formula}（打开 Excel 后重算）` : value;
  }
  const saveXml = (path: string, value: string) => { zip.file(path, value.replace(/(<\?xml\s[^>]*encoding=["'])UTF-16(?:LE|BE)?(["'])/i, '$1UTF-8$2')); modified.add(path); };
  for (const [sheetName, path] of sheetPaths) {
    let text = xml(path);
    if (!/<worksheet\b/.test(text) || !/<sheetData(?:\s[^>]*)?\/?\s*>/.test(text)) throw new Error('工作表 XML 格式不受支持：' + sheetName);
    text = text.replace(/<sheetData\s*\/>/, '<sheetData></sheetData>');
    if ([...text.matchAll(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/g)].some(item => /\[[^\]]+\][^!<>]*!/.test(xmlUnescape(item[1])))) throw new Error('工作簿包含外部公式引用，请用 Excel 修改此文件');
    const cells = changes.get(path);
    if (cells) {
      for (const [address, value] of cells) {
        const rowNumber = XLSX.utils.decode_cell(address).r + 1;
        const cellPattern = new RegExp(`<c\\b(?=[^>]*\\br=["']${address}["'])[^>]*(?:\\/>|>[\\s\\S]*?<\\/c>)`, 'g');
        const originals = [...text.matchAll(cellPattern)];
        if (originals.length > 1) throw new Error('原表存在重名单元格：' + address);
        const old = originals[0]?.[0] || '', style = attribute(old.match(/^<c\b[^>]*>/)?.[0] || '', 's');
        if (/<f\b[^>]*\b(?:t|ref)=/.test(old)) throw new Error('共享或数组公式不能局部覆盖，请先在 Excel 转为普通公式：' + sheetName + '!' + address);
        const head = `<c r="${address}"${style ? ` s="${xmlEscape(style)}"` : ''}`;
        const replacement = value === null ? `${head}/>` : typeof value === 'object' ? `${head}><f>${xmlEscape(value.formula)}</f></c>` : typeof value === 'string' ? `${head} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>` : `${head}${typeof value === 'boolean' ? ' t="b"' : ''}><v>${typeof value === 'boolean' ? Number(value) : value}</v></c>`;
        if (old) text = text.replace(old, replacement);
        else {
          const rowPattern = new RegExp(`<row\\b(?=[^>]*\\br=["']${rowNumber}["'])[^>]*(?:\\/>|>[\\s\\S]*?<\\/row>)`), row = text.match(rowPattern)?.[0];
          if (row) {
            const rowText = row.endsWith('/>') ? row.slice(0, -2) + '>' + replacement + '</row>' : (() => { const col = XLSX.utils.decode_cell(address).c; const following = [...row.matchAll(/<c\b[^>]*\br=["']([A-Z]+\d+)["'][^>]*(?:\/>|>[\s\S]*?<\/c>)/g)].find(item => XLSX.utils.decode_cell(item[1]).c > col); return following ? row.replace(following[0], replacement + following[0]) : row.replace('</row>', replacement + '</row>'); })();
            text = text.replace(row, rowText);
          } else {
            const following = [...text.matchAll(/<row\b[^>]*\br=["'](\d+)["'][^>]*(?:\/>|>[\s\S]*?<\/row>)/g)].find(item => Number(item[1]) > rowNumber), rowText = `<row r="${rowNumber}">${replacement}</row>`;
            text = following ? text.replace(following[0], rowText + following[0]) : text.replace('</sheetData>', rowText + '</sheetData>');
          }
        }
      }
      const before = XLSX.utils.decode_range(originalBook.Sheets[sheetName]['!ref'] || 'A1');
      for (const address of cells.keys()) { const cell = XLSX.utils.decode_cell(address); before.s.r = Math.min(before.s.r, cell.r); before.s.c = Math.min(before.s.c, cell.c); before.e.r = Math.max(before.e.r, cell.r); before.e.c = Math.max(before.e.c, cell.c); }
      text = text.replace(/<dimension\b[^>]*\/>/, `<dimension ref="${XLSX.utils.encode_range(before)}"/>`);
    }
    // Cached results across sheets may depend on edited inputs. Never retain stale numbers as evidence.
    text = text.replace(/<c\b[^>]*>[\s\S]*?<\/c>/g, cell => /<f(?:\s|>)/.test(cell) ? cell.replace(/<v(?:\s[^>]*)?>[\s\S]*?<\/v>/g, '') : cell);
    if (cells || text !== xml(path)) saveXml(path, text);
  }
  const previousCalc = workbookXml.match(/<calcPr\b([^>]*?)(?:\/?>)/)?.[1].replace(/\s(?:calcId|fullCalcOnLoad|forceFullCalc|calcMode)\s*=\s*(["']).*?\1/g, '').replace(/\/$/, '') || '';
  const calc = `<calcPr${previousCalc} calcId="0" fullCalcOnLoad="1" forceFullCalc="1" calcMode="auto"/>`;
  saveXml('xl/workbook.xml', /<calcPr\b[^>]*(?:\/>|>[\s\S]*?<\/calcPr>)/.test(workbookXml) ? workbookXml.replace(/<calcPr\b[^>]*(?:\/>|>[\s\S]*?<\/calcPr>)/, calc) : workbookXml.replace('</workbook>', calc + '</workbook>'));
  // A removed/added formula invalidates the old calculation order as well as cached values.
  const chains = entries.filter(item => /(?:^|\/)calcChain\.xml$/i.test(item.path));
  for (const item of chains) { zip.remove(item.path); modified.add(item.path); }
  if (chains.length) {
    saveXml('xl/_rels/workbook.xml.rels', relationships.replace(/<Relationship\s[^>]*\/?\s*>/g, tag => /\/calcChain$/.test(attribute(tag, 'Type')) ? '' : tag));
    const types = xml('[Content_Types].xml');
    saveXml('[Content_Types].xml', types.replace(/<Override\s[^>]*\/?\s*>/g, tag => chains.some(item => '/' + item.path === attribute(tag, 'PartName')) ? '' : tag));
  }
  const output = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const check = XLSX.read(output, { type: 'array', cellFormula: true, sheetStubs: true });
  if (JSON.stringify(check.SheetNames) !== JSON.stringify(originalBook.SheetNames)) throw new Error('编辑后工作表校验不一致，未交付文件');
  for (const [name, path] of sheetPaths) {
    for (const [address, value] of changes.get(path) || []) {
      const actual = check.Sheets[name][address];
      if (value !== null && typeof value === 'object' ? actual?.f !== value.formula : value === null ? actual?.v != null : actual?.v !== value) throw new Error('编辑后单元格校验不一致：' + name + '!' + address + '，未交付文件');
    }
    for (const address of Object.keys(originalBook.Sheets[name]).filter(key => /^[A-Z]+\d+$/.test(key) && !changes.get(path)?.has(key))) {
      const original = originalBook.Sheets[name][address], actual = check.Sheets[name][address];
      if (original.f ? actual?.f !== original.f : actual?.v !== original.v) throw new Error('未修改单元格读回不一致：' + name + '!' + address + '，未交付文件');
    }
  }
  const checkedZip = await JSZip.loadAsync(output);
  for (const item of entries) if (!modified.has(item.path)) {
    const actual = checkedZip.file(item.path);
    if (!actual || await spreadsheetSha256(await actual.async('uint8array')) !== await spreadsheetSha256(item.content)) throw new Error('原有格式或附属文件校验失败：' + item.path + '，未交付文件');
  }
  let binary = ''; for (let i = 0; i < output.length; i += 0x8000) binary += String.fromCharCode(...output.subarray(i, i + 0x8000));
  return { base64: btoa(binary), sourceName: edit.file_name, sourceSha256: hash, sheetCount: check.SheetNames.length, changedCells, formulaCount, before, after, instruction: '已按原工作簿生成修改副本，原件保留。原有图片、图表、样式及未修改单元格保留；公式缓存已清除，请用 Excel 打开自动重算，不把未重算公式当作已核实金额。' };
}
