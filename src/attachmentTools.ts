// 附件文件工具（v2.3.19，2026-08-19 用户：都加上——CSV/TXT/PDF 报价读取 + OCR 拍照提取）
// 提供：文本→表格尝试、PDF 文本提取、OCR 图片识别；配合 AiPanel 附件流程（detectSheetType 识别类型 → import_* 工具处理）
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import ocrWorkerUrl from 'tesseract.js/dist/worker.min.js?url';
import ocrCoreUrl from 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js?url';

/** 文本 → 表格尝试：按 多个空格/tab/逗号 拆行；若每行列数一致且 ≥2 列 → 返回表格，否则 null（当纯文本） */
export function textToRows(text: string): any[][] | null {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const parsed = lines.map(l => l.split(/\t+| {2,}|,/).map(c => c.trim()).filter(Boolean));
  const firstLen = parsed[0]?.length || 0;
  if (firstLen >= 2 && parsed.every(p => p.length === firstLen)) return parsed;
  return null;
}

/** PDF 文本提取（pdfjs-dist，按 y 坐标聚合行——报价单表格每行一条） */
export async function extractPdfText(buf: ArrayBuffer): Promise<string> {
  const pdfjs = await import('pdfjs-dist');
  (pdfjs as any).GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  const doc = await (pdfjs as any).getDocument({ data: buf }).promise;
  try {
    if (!Number.isInteger(doc.numPages) || doc.numPages < 1) throw new Error('PDF 没有可读页面，请核对原文件');
    if (doc.numPages > 500) throw new Error(`PDF 共 ${doc.numPages} 页，单次最多完整读取 500 页，请按章节拆分；未只取前 20 页`);
    const pages: string[] = [];
    let bytes = 0;
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      try {
        const tc = await page.getTextContent();
        let lastY: number | null = null, line = '';
        const lines: string[] = [];
        for (const item of (tc.items || []) as any[]) {
          if (typeof item.str !== 'string') continue;
          const y = item.transform?.[5] ?? 0;
          if (lastY !== null && Math.abs(y - lastY) > 2) { if (line.trim()) lines.push(line.trim()); line = ''; }
          line += item.str + ' ';
          lastY = y;
          if (item.hasEOL) { if (line.trim()) lines.push(line.trim()); line = ''; lastY = null; }
        }
        if (line.trim()) lines.push(line.trim());
        const text = `【第${i}页】\n${lines.join('\n') || '此页没有可提取文字，可能为扫描图片；请另拖入该页截图用本地视觉识别'}\n`;
        bytes += new TextEncoder().encode(text).length;
        if (bytes > 20 * 1024 * 1024) throw new Error('PDF 文字超过 20 MiB，请按章节拆分后重试；未截断内容');
        pages.push(text);
      } finally { page.cleanup(); }
    }
    return pages.join('\n');
  } finally { await doc.destroy(); }
}

/** OCR 图片识别：worker、WASM 引擎、语言包全部随应用打包，不触发 CDN。 */
export async function ocrImage(base64: string): Promise<string> {
  const Tesseract = await import('tesseract.js');
  const result = await Tesseract.recognize(base64, 'eng+chi_sim', {
    workerPath: ocrWorkerUrl,
    corePath: ocrCoreUrl,
    langPath: '/tessdata',
    logger: () => {},
  });
  return String(result?.data?.text || '');
}
