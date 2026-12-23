// PPT 大纲提取（v2.3.19+，演示生成习惯库用）
// .pptx 本质是 zip+XML：jszip 解包 → presentation.xml 拿页序（sldIdLst）→ rels 映射 rId→文件 → 逐页抽文本
// 纯本地解析，文件不出本机；结果为"大纲文本"（每页标题+要点），可存为习惯注入本地模型
import JSZip from 'jszip';

const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PRESENTATION_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const RELS_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export interface PptxSlide { title: string; lines: string[]; }
export interface PptxOutline { slides: PptxSlide[]; text: string; }

function parseXml(xml: string): Document {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('演示文件含不支持的 XML 实体，请用 PowerPoint 另存为新的 .pptx 后重试');
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('演示文件 XML 已损坏，请用 PowerPoint 另存为 .pptx 后重试');
  return doc;
}

export interface PresentationAttachment {
  sheets: { name: string; rows: string[][] }[];
  warnings: string[];
  media: { name: string; dataUrl: string }[];
  slideCount: number;
}

const PACKAGE_RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CHART_NS = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const MAX_XML_BYTES = 20 * 1024 * 1024;
const MAX_MEDIA_BYTES = 28 * 1024 * 1024;

/** Only resolve package-internal relationships; external links are data and never fetched. */
function packagePath(from: string, target: string): string {
  try { target = decodeURIComponent(target); } catch { throw new Error('演示文件含无法解码的内部文件路径，请另存为 .pptx 后重试'); }
  if (!target || /[\\\0?#]/.test(target) || /^[a-z][a-z\d+.-]*:/i.test(target)) throw new Error('演示文件含无效的内部文件路径');
  const parts = target.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const part of target.replace(/^\//, '').split('/')) {
    if (part === '..') { if (!parts.length) throw new Error('演示文件引用超出文件包'); parts.pop(); }
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

function paragraphText(paragraph: Element): string {
  let text = '';
  for (const child of Array.from(paragraph.getElementsByTagNameNS(DRAWING_NS, '*'))) {
    if (child.localName === 't') text += child.textContent || '';
    else if (child.localName === 'br') text += '\n';
    else if (child.localName === 'tab') text += '\t';
  }
  return text;
}

/** Cached chart cells retain their indices, gaps, original strings and source formula; no recalculation. */
function chartField(series: Element, fieldName: string) {
  const field = Array.from(series.children).find(child => child.namespaceURI === CHART_NS && child.localName === fieldName);
  if (!field) return undefined;
  const cache = Array.from(field.getElementsByTagNameNS(CHART_NS, '*')).find(child => ['numCache', 'strCache', 'numLit', 'strLit', 'multiLvlStrCache'].includes(child.localName));
  const points = (node: Element) => Array.from(node.getElementsByTagNameNS(CHART_NS, 'pt')).map(point => ({ index: point.getAttribute('idx'), value: point.getElementsByTagNameNS(CHART_NS, 'v')[0]?.textContent ?? '' }));
  const levels = cache ? Array.from(cache.getElementsByTagNameNS(CHART_NS, 'lvl')) : [];
  const directValue = Array.from(field.children).find(child => child.namespaceURI === CHART_NS && child.localName === 'v')?.textContent;
  return {
    sourceFormula: field.getElementsByTagNameNS(CHART_NS, 'f')[0]?.textContent || undefined,
    directValue: directValue ?? undefined,
    cache: cache ? { type: cache.localName, declaredCount: cache.getElementsByTagNameNS(CHART_NS, 'ptCount')[0]?.getAttribute('val') ?? null, formatCode: cache.getElementsByTagNameNS(CHART_NS, 'formatCode')[0]?.textContent || undefined, ...(levels.length ? { levels: levels.map(points) } : { points: points(cache) }) } : null,
  };
}

/** Extract all pages, including hidden pages, without asking the model to transcribe binary Office files. */
export async function readPresentationAttachment(file: File): Promise<PresentationAttachment> {
  if (/\.ppt$/i.test(file.name)) throw new Error('旧版 .ppt 暂不能直接读取。请在 PowerPoint 或 WPS 中选择“另存为”→“.pptx”，再拖入；原文件未修改');
  if (!/\.pptx$/i.test(file.name)) throw new Error('请选择 .pptx 演示文件');
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(await file.arrayBuffer()); }
  catch { throw new Error('无法打开此 PPTX，可能已加密、损坏或实际为旧版 PPT。请在 PowerPoint 或 WPS 中打开，取消密码并另存为 .pptx 后重试；原文件未修改'); }
  if (Object.keys(zip.files).length > 20000) throw new Error('演示文件内嵌对象过多，请按章节拆分为多个 .pptx 后重试');
  let xmlBytes = 0, mediaBytes = 0;
  const readXml = async (path: string, required = true): Promise<Document | null> => {
    const entry = zip.file(path);
    if (!entry) { if (required) throw new Error(`演示文件缺少 ${path}，请用 PowerPoint 另存为 .pptx 后重试`); return null; }
    const declared = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
    if (declared && xmlBytes + declared > MAX_XML_BYTES) throw new Error('演示文字与表格超过 20 MiB，请按章节拆分后重试；未截断内容');
    const xml = await entry.async('string');
    xmlBytes += new TextEncoder().encode(xml).length;
    if (xmlBytes > MAX_XML_BYTES) throw new Error('演示文字与表格超过 20 MiB，请按章节拆分后重试；未截断内容');
    return parseXml(xml);
  };
  const relations = async (path: string) => {
    const doc = await readXml(path.replace(/([^/]+)$/, '_rels/$1.rels'), false);
    return new Map(Array.from(doc?.getElementsByTagNameNS(PACKAGE_RELS_NS, 'Relationship') || []).map(node => [node.getAttribute('Id') || '', { target: node.getAttribute('Target') || '', type: node.getAttribute('Type') || '', external: node.getAttribute('TargetMode') === 'External' }]));
  };
  const presentation = await readXml('ppt/presentation.xml');
  const presentationRelations = await relations('ppt/presentation.xml');
  const ids = Array.from(presentation!.getElementsByTagNameNS(PRESENTATION_NS, 'sldId'));
  if (!ids.length) throw new Error('演示文件没有幻灯片，请核对原文件后重试');
  if (ids.length > 500) throw new Error(`演示共有 ${ids.length} 页，单次最多完整解析 500 页；请按章节拆分后重试，未只取前几页`);
  const result: PresentationAttachment = { sheets: [], warnings: [], media: [], slideCount: ids.length };
  const mediaNames = new Map<string, string>();
  const safePrefix = file.name.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '') || '演示.pptx';
  let pictureCount = 0, unavailablePictures = 0, chartCount = 0;
  for (let index = 0; index < ids.length; index++) {
    const number = index + 1;
    const id = ids[index].getAttributeNS(RELS_NS, 'id') || ids[index].getAttribute('r:id') || '';
    const rel = presentationRelations.get(id);
    if (!rel || rel.external) throw new Error(`第 ${number} 页缺少有效的内部幻灯片引用，请另存为 .pptx 后重试`);
    const path = packagePath('ppt/presentation.xml', rel.target);
    const doc = await readXml(path);
    const pageRelations = await relations(path);
    const rows: string[][] = [['类型', '位置', '内容', '说明']];
    if (doc!.documentElement.getAttribute('show') === '0') rows.push(['页面属性', `第${number}页`, '隐藏页', '已保留，不跳过']);
    let paragraph = 0, tableNumber = 0, pageChartNumber = 0;
    const tableAncestors = (node: Element) => { for (let p = node.parentElement; p; p = p.parentElement) if (p.namespaceURI === DRAWING_NS && p.localName === 'tbl') return true; return false; };
    for (const node of Array.from(doc!.getElementsByTagNameNS(DRAWING_NS, '*'))) {
      if (node.localName === 'p' && !tableAncestors(node)) {
        const text = paragraphText(node);
        if (text.trim()) rows.push(['正文', `第${number}页 段${++paragraph}`, text, '原文，未推断图像文字']);
      } else if (node.localName === 'tbl') {
        tableNumber++;
        const tableRows = Array.from(node.getElementsByTagNameNS(DRAWING_NS, 'tr'));
        tableRows.forEach((row, rowIndex) => {
          const cells = Array.from(row.getElementsByTagNameNS(DRAWING_NS, 'tc')).map(cell => Array.from(cell.getElementsByTagNameNS(DRAWING_NS, 'p')).map(paragraphText).join('\n'));
          rows.push(['表格', `第${number}页 表${tableNumber} 行${rowIndex + 1}`, JSON.stringify(cells), 'JSON 数组逐列保留；空格、重复值、空单元格不合并']);
        });
      }
    }
    for (const relation of pageRelations.values()) {
      if (relation.type.endsWith('/notesSlide')) {
        if (relation.external) { result.warnings.push(`第 ${number} 页备注为外部链接，未访问`); continue; }
        const notes = await readXml(packagePath(path, relation.target));
        let noteNumber = 0;
        for (const p of Array.from(notes!.getElementsByTagNameNS(DRAWING_NS, 'p'))) {
          const text = paragraphText(p);
          if (text.trim()) rows.push(['演讲者备注', `第${number}页 备注${++noteNumber}`, text, '原备注，非页面正文']);
        }
      }
      if (relation.type.endsWith('/chart')) {
        chartCount++;
        const position = `第${number}页 图表${++pageChartNumber}`;
        rows.push(['图表', position, relation.target, '未渲染图表；下列缓存是原稿存值，可能过期，不能冒充已核实报价或当前数据']);
        const chart = relation.external ? null : await readXml(packagePath(path, relation.target), false);
        const series = Array.from(chart?.getElementsByTagNameNS(CHART_NS, 'ser') || []);
        const chartTitle = chart?.getElementsByTagNameNS(CHART_NS, 'title')[0];
        const title = chartTitle ? Array.from(chartTitle.getElementsByTagNameNS(DRAWING_NS, 'p')).map(paragraphText).join('\n') : '';
        let caches = 0;
        series.forEach((item, seriesIndex) => {
          const data = Object.fromEntries(['tx', 'cat', 'val', 'xVal', 'yVal', 'bubbleSize'].map(field => [field, chartField(item, field)]).filter(([, value]) => value !== undefined));
          const available = ['val', 'xVal', 'yVal', 'bubbleSize'].some(field => {
            const cache = data[field]?.cache;
            return cache && ('points' in cache ? cache.points.length > 0 : cache.levels.some((level: { index: string; value: string }[]) => level.length > 0));
          });
          if (available) caches++;
          rows.push(['图表缓存', `${position} 系列${seriesIndex + 1}`, JSON.stringify({ title, chartType: item.parentElement?.localName || '', ...data }), available ? '原缓存值，未计算公式；index 为原点序号，缺口不填零，类别层级原样保留' : '此系列无数值缓存；请补充图表截图或源表，不根据正文猜测']);
        });
        if (!caches) rows.push(['图表缓存', position, relation.external ? '外链图表，未访问' : '没有可读取的图表缓存', '请补充图表截图或原始 Excel 数据；不编造图表数值']);
      }
    }
    for (const blip of Array.from(doc!.getElementsByTagNameNS(DRAWING_NS, 'blip'))) {
      const mediaId = blip.getAttributeNS(RELS_NS, 'embed') || blip.getAttributeNS(RELS_NS, 'link') || blip.getAttribute('r:embed') || blip.getAttribute('r:link') || '';
      const imageRelation = pageRelations.get(mediaId); pictureCount++;
      if (!imageRelation || imageRelation.external) { unavailablePictures++; rows.push(['图片', `第${number}页`, '外链或缺少内嵌图片', '未访问外链；请将图片嵌入 PPTX 或另外拖入截图']); continue; }
      const mediaPath = packagePath(path, imageRelation.target), extension = /\.(png|jpe?g|webp|gif)$/i.exec(mediaPath)?.[1]?.toLowerCase();
      if (!extension) { unavailablePictures++; rows.push(['图片', `第${number}页`, imageRelation.target, '暂不支持此图片编码；请将该页截图拖入或把图片转为 PNG/JPEG']); continue; }
      let mediaName = mediaNames.get(mediaPath);
      if (!mediaName) {
        const entry = zip.file(mediaPath), declared = (entry as unknown as { _data?: { uncompressedSize?: number } } | null)?._data?.uncompressedSize;
        if (!entry || result.media.length >= 64 || (declared && (declared > 21 * 1024 * 1024 || mediaBytes + declared > MAX_MEDIA_BYTES))) { unavailablePictures++; rows.push(['图片', `第${number}页`, imageRelation.target, '图片缺失或超出本次 64 张／28 MiB 总量／21 MiB 单张限制；请单独拖入该页截图']); continue; }
        const bytes = await entry.async('uint8array');
        if (bytes.length > 21 * 1024 * 1024 || mediaBytes + bytes.length > MAX_MEDIA_BYTES) { unavailablePictures++; rows.push(['图片', `第${number}页`, imageRelation.target, '图片超出本次读取容量，请单独拖入该页截图']); continue; }
        mediaBytes += bytes.length;
        mediaName = `${safePrefix}.assets.image${result.media.length + 1}.${extension}`;
        mediaNames.set(mediaPath, mediaName);
        result.media.push({ name: mediaName, dataUrl: `data:image/${extension === 'jpg' ? 'jpeg' : extension};base64,${await entry.async('base64')}` });
      }
      rows.push(['图片', `第${number}页`, mediaName, '已提取原图；本地视觉模型须调用 read(此相对文件名) 才能识别图内文字，尚未解读']);
    }
    if (rows.length === 1) rows.push(['页面属性', `第${number}页`, '未提取到正文、表格、备注或内嵌图片', '请核对是否只使用母版、SmartArt、嵌入对象或受支持范围外的内容；可另拖该页截图']);
    result.sheets.push({ name: `第${number}页`, rows });
  }
  if (pictureCount) result.warnings.push(`含 ${pictureCount} 处图片引用，已提取 ${result.media.length} 个去重原图；图内文字需本地视觉读取，未直接当作正文识别`);
  if (unavailablePictures) result.warnings.push(`${unavailablePictures} 处图片未提取，具体页码与原因在对应页“图片”行；请单独拖入这些页的截图`);
  if (chartCount) result.warnings.push(`${chartCount} 个图表未渲染；已按系列保留可用原缓存与类别/值/公式依据，缓存可能过期，无缓存处明确标出；需核对当前值时补充截图或原始数据`);
  result.warnings.push('已读取所有幻灯片正文、表格和备注（含隐藏页）；未渲染页面版式、动画、母版、SmartArt 或嵌入对象。完整原稿保留');
  return result;
}

// 单页解析：所有 <a:p> 段落（段内 <a:t> 拼接），第一段非空为标题，其余为要点；隐藏页返回 null
function parseSlide(xml: string): PptxSlide | null {
  const doc = parseXml(xml);
  if (doc.documentElement.getAttribute('show') === '0') return null; // 隐藏幻灯片
  const paras: string[] = [];
  const ps = doc.getElementsByTagNameNS(DRAWING_NS, 'p');
  for (let i = 0; i < ps.length; i++) {
    const ts = ps[i].getElementsByTagNameNS(DRAWING_NS, 't');
    let text = '';
    for (let j = 0; j < ts.length; j++) text += ts[j].textContent || '';
    if (text.trim()) paras.push(text.trim());
  }
  if (paras.length === 0) return { title: '', lines: [] };
  return { title: paras[0], lines: paras.slice(1) };
}

/**
 * 提取 .pptx 大纲。file 必须是已选中文件（或 ArrayBuffer）
 * 返回 { slides, text }——text 为可直接存进习惯库的大纲文本
 */
export async function extractPptxOutline(file: File | ArrayBuffer): Promise<PptxOutline> {
  const zip = await JSZip.loadAsync(file as any);

  // 1. rels：rId → slide 文件路径
  const rels = new Map<string, string>();
  const relsXml = await zip.file('ppt/_rels/presentation.xml.rels')?.async('string');
  if (relsXml) {
    const doc = parseXml(relsXml);
    const nodes = doc.getElementsByTagName('Relationship');
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const id = n.getAttribute('Id');
      const target = n.getAttribute('Target') || '';
      if (id && target.includes('slides/slide')) rels.set(id, target);
    }
  }

  // 2. 页序：presentation.xml 的 sldIdLst（r:id 顺序）
  let order: string[] = [];
  const presXml = await zip.file('ppt/presentation.xml')?.async('string');
  if (presXml) {
    const doc = parseXml(presXml);
    const nodes = doc.getElementsByTagNameNS(PRESENTATION_NS, 'sldId');
    for (let i = 0; i < nodes.length; i++) {
      const rid = nodes[i].getAttributeNS(RELS_NS, 'id') || nodes[i].getAttribute('r:id') || '';
      if (rid) order.push(rid);
    }
  }
  // fallback：无页序信息时按 slide 文件名数字排序（文件本身就在 zip 里）
  const slideFiles = Object.keys(zip.files).filter(f => /^ppt\/slides\/slide\d+\.xml$/.test(f))
    .sort((a, b) => parseInt((a.match(/(\d+)/) || ['', '0'])[1]) - parseInt((b.match(/(\d+)/) || ['', '0'])[1]));

  const slides: PptxSlide[] = [];
  if (order.length > 0) {
    for (const rid of order) {
      const target = rels.get(rid) || '';
      const path = target.startsWith('ppt/') ? target : `ppt/${target.replace(/^\.?\//, '')}`;
      const xml = await zip.file(path)?.async('string');
      if (!xml) continue;
      const slide = parseSlide(xml);
      if (slide) slides.push(slide);
    }
  } else {
    for (const path of slideFiles) {
      const xml = await zip.file(path)?.async('string');
      if (!xml) continue;
      const slide = parseSlide(xml);
      if (slide) slides.push(slide);
    }
  }

  return {
    slides,
    text: slides.map((s, i) => `第${i + 1}页【${s.title || '（无标题）'}】\n${s.lines.map(l => `- ${l}`).join('\n')}`).join('\n\n'),
  };
}
