import { message } from '../uiFeedback';
﻿import { useState } from 'react';
import { Button } from 'antd';
import { ExportOutlined, FileExcelOutlined, FileTextOutlined, FolderOpenOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';

export interface GeneratedFileMeta {
  name: string;
  type: string;
  dir: string;
  path: string;
  archivedOriginal?: true;
}

export function isGeneratedFileMeta(value: unknown): value is GeneratedFileMeta {
  return !!value && typeof value === 'object' && ['name', 'type', 'dir', 'path'].every(key => typeof (value as any)[key] === 'string' && (value as any)[key].trim());
}

export function isArchivedOriginal(file: GeneratedFileMeta) {
  return file.archivedOriginal || (/^附件_.+_[\da-f]{16}\.[a-z]+$/i.test(file.name) && /(?:^|[\\/])资料归档[\\/]/.test(file.dir));
}

export default function GeneratedFileCard({ file }: { file: GeneratedFileMeta }) {
  const [busy, setBusy] = useState(false);
  if (!isGeneratedFileMeta(file)) return null;
  const open = async () => {
    setBusy(true);
    try {
      await invoke('open_exported_file', { targetDir: file.dir, fileName: file.name });
    } catch (error) {
      message.error('打开文件失败：' + String((error as Error)?.message || error));
    } finally { setBusy(false); }
  };
  const reveal = async () => {
    setBusy(true);
    try {
      await invoke('reveal_exported_file', { targetDir: file.dir, fileName: file.name });
    } catch (error) {
      message.error('定位文件失败：' + String((error as Error)?.message || error));
    } finally { setBusy(false); }
  };
  const spreadsheet = /^(xlsx?|xlsm|csv|tsv)$/i.test(file.type);
  return (
    <div className={`ai-file-result${spreadsheet ? ' is-spreadsheet' : ''}`}>
      <div className="ai-file-result-row">
        <span className="ai-file-result-icon" aria-hidden="true">{spreadsheet ? <FileExcelOutlined /> : <FileTextOutlined />}</span>
        <div className="ai-file-result-name">
          <b title={file.name}>{file.name}</b><span>{spreadsheet && file.type.toLowerCase().startsWith('xls') ? 'Excel 工作簿' : file.type.toUpperCase()}</span>
        </div>
        <div className="ai-file-result-actions">
          <Button type="text" size="small" icon={<ExportOutlined />} onClick={() => void open()} disabled={busy}>打开文件</Button>
          <Button type="text" size="small" icon={<FolderOpenOutlined />} onClick={() => void reveal()} disabled={busy} title="在文件夹中显示" aria-label="在文件夹中显示" />
        </div>
      </div>
      <details><summary>保存位置</summary><div>{file.path}</div></details>
    </div>
  );
}
