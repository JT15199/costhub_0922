import { expect, it } from 'vitest';
import { copyPiAttachment, type PiExecutionContext } from '../ai/piExecution';

it('附件按轮分目录保留原字节，默认旧调用保留；拒绝越界目录且不写文件', async () => {
  const files = new Map<string, Uint8Array>(), directories: string[] = [];
  const context = { env: {
    createDir: async (path: string) => { directories.push(path); return { ok: true, value: undefined }; },
    writeFile: async (path: string, bytes: Uint8Array) => { files.set(path, bytes); return { ok: true, value: undefined }; },
  } } as unknown as PiExecutionContext;
  expect(await copyPiAttachment(context, '报价.xlsx', 'data:application/octet-stream;base64,AP8BAg==', 'attachments-first_1')).toBe('attachments-first_1/报价.xlsx');
  expect(await copyPiAttachment(context, '报价.xlsx', 'AQI=', 'attachments-second_2')).toBe('attachments-second_2/报价.xlsx');
  expect([...files.get('attachments-first_1/报价.xlsx')!]).toEqual([0, 255, 1, 2]);
  expect([...files.get('attachments-second_2/报价.xlsx')!]).toEqual([1, 2]);
  expect(await copyPiAttachment(context, '../旧文件.txt', 'AA==')).toBe('_旧文件.txt');
  expect(directories).toEqual(['attachments-first_1', 'attachments-second_2']);
  for (const path of ['', '..', '../secret', 'a/b', 'a\\b', 'C:\\x', 'a'.repeat(151)]) await expect(copyPiAttachment(context, '新.txt', 'AA==', path)).rejects.toThrow('附件目录无效');
  expect(files.size).toBe(3);
});
