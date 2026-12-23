import { localImageParts } from './localBackend';

export type ComposerImage = { kind: 'image'; name: string; data: string; sourceBase64: string };

export const COMPOSER_FILE_ACCEPT = '.xlsx,.xls,.xlsm,.csv,.tsv,.txt,.md,.json,.pdf,.pptx,.ppt,.png,.jpg,.jpeg,.webp,.gif';
export const isComposerImage = (file: Pick<File, 'name' | 'type'>) => file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.name);
export const isFileTransfer = (data: Pick<DataTransfer, 'types'>) => Array.from(data.types || []).includes('Files');
export function currentComposerFileName(path: string, runId: string): string | null {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized.includes('/')) return normalized;
  const prefix = `attachments-${runId.replace(/[^A-Za-z0-9_-]/g, '_')}/`;
  return normalized.startsWith(prefix) && !normalized.slice(prefix.length).includes('/') ? normalized.slice(prefix.length) : null;
}
export async function composerFileHash(sourceBase64: string) {
  const raw = atob(sourceBase64.replace(/^data:[^,]*,/, ''));
  const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(raw, char => char.charCodeAt(0)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function composerFileName(name: string, existing: { name: string }[]) {
  const safe = (value: string) => value.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').toLocaleLowerCase();
  const names = new Set(existing.map(item => safe(item.name)));
  const original = name || '附件.txt', dot = original.lastIndexOf('.');
  const stem = dot > 0 ? original.slice(0, dot) : original, extension = dot > 0 ? original.slice(dot) : '';
  let result = original;
  const taken = (value: string) => names.has(safe(value)) || names.has(safe(`${value}.extracted.json`)) || /\.pptx$/i.test(value) && [...names].some(name => name.startsWith(safe(`${value}.assets.`)));
  for (let suffix = 2; taken(result); suffix++) result = `${stem} (${suffix})${extension}`;
  return result;
}

export function validateComposerFiles(files: File[], existing: { sourceBase64?: string }[]) {
  if (files.length + existing.length > 20) throw new Error('每轮最多附加 20 个文件，请分批发送');
  let bytes = existing.reduce((sum, item) => sum + (item.sourceBase64?.replace(/^data:[^,]*,/, '').length || 0) * 3 / 4, 0);
  for (const file of files) {
    if (!isComposerImage(file) && !/\.(xlsx?|xlsm|csv|tsv|txt|md|json|pdf|pptx?|ppt)$/i.test(file.name)) throw new Error(`“${file.name}”格式暂不支持，请使用 Excel、PDF、PPTX、文本或图片`);
    if (!file.size || file.size > 32 * 1024 * 1024) throw new Error(`“${file.name}”为空或超过 32 MiB，请缩小或拆分后重试`);
    bytes += file.size;
  }
  if (bytes > 64 * 1024 * 1024) throw new Error('本轮附件合计超过 64 MiB，请分批发送');
}

export function clipboardImageFiles(data: Pick<DataTransfer, 'items' | 'files'>): File[] {
  const items = Array.from(data.items || []).filter(item => item.kind === 'file' && item.type.startsWith('image/'));
  const files = items.map(item => item.getAsFile()).filter((file): file is File => file !== null);
  // Some clipboard providers populate only files. Do not append both representations.
  return files.length ? files : Array.from(data.files || []).filter(file => file.type.startsWith('image/'));
}

export const fileDataUrl = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result || ''));
  reader.onerror = () => reject(reader.error || new Error('读取附件失败'));
  reader.onabort = () => reject(new Error('附件读取已取消'));
  reader.readAsDataURL(file);
});

export async function readComposerWorkbook(file: File) {
  return (await import('./workbookTask')).runWorkbookTask({kind:'attachment',file});
}

export async function prepareComposerImages(
  files: File[], existing: { name: string; kind: string; data?: string }[], read = fileDataUrl,
): Promise<ComposerImage[]> {
  const originals = existing.filter(item => item.kind === 'image').map(item => item.data || '');
  if (originals.length + files.length > 4) throw new Error('图片最多 4 张，请先移除部分图片再粘贴或附加');
  const images: ComposerImage[] = [];
  for (const file of files) {
    if (!file.size || file.size > 21 * 1024 * 1024) throw new Error('图片为空或超过 21 MiB，请重新复制或缩小原图');
    if (file.type && !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error('请使用 PNG、JPEG、WebP 或 GIF 图片');
    let data = await read(file);
    // Explorer can omit a file MIME type; preserve the bytes and use its supported extension.
    if (!file.type && /^data:(?:application\/octet-stream)?;base64,/.test(data)) {
      const extension = file.name.split('.').pop()?.toLowerCase();
      const mime = ({ png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp', gif: 'gif' } as Record<string, string>)[extension || ''];
      if (mime) data = data.replace(/^data:[^,]*,/, `data:image/${mime};base64,`);
    }
    localImageParts([...originals, ...images.map(image => image.data), data]);
    const name = composerFileName(file.name || '截图.png', [...existing, ...images]);
    images.push({ kind: 'image', name, data, sourceBase64: data });
  }
  return images;
}
