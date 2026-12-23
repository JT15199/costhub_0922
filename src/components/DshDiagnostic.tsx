import { useEffect, useRef, useState } from 'react';
import { Button, Space, Table, Tag } from 'antd';
import { Alert } from '../uiFeedback';
import type { LocalBackend } from '../localBackend';
import { runDshDiagnostic, type DshDiagnosticReport } from '../ai/dshDiagnostic';
import { openPiExecutionPath } from '../ai/piExecution';

export default function DshDiagnostic({ backend, baseUrl, model, disabled }: { backend: LocalBackend; baseUrl: string; model: string; disabled?: boolean }) {
  const [report, setReport] = useState<DshDiagnosticReport | null>(null), [running, setRunning] = useState(false), [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => { setReport(null); setError(''); setRunning(false); return () => { const controller=active.current;active.current=null;controller?.abort(); }; }, [backend, baseUrl, model]);
  return <div style={{ marginTop: 12 }}>
    <Space wrap><Button disabled={!running && (disabled || !model)} onClick={async () => {
      if (active.current) { active.current.abort(); return; }
      const controller = new AbortController(); active.current = controller; setRunning(true); setError('');
      try { const value = await runDshDiagnostic({ backend, baseUrl, model }, controller.signal, next => { if (active.current === controller && !controller.signal.aborted) setReport(next); }); if (active.current === controller) setReport(value); }
      catch (e) { setError(String(e)); }
      finally { if (active.current === controller) { active.current = null; setRunning(false); } }
    }}>{running ? '取消 DSH 自检' : 'DSH 全链路自检'}</Button><span>当前模型实际读取仿真 Excel → 程序计算 → 工具续答 → 生成 Excel；业务数据不参与。</span></Space>
    {(report || error) && <div aria-live="polite" style={{ marginTop: 8 }}>
      <Alert type={error || report?.error ? 'error' : report?.ok ? 'success' : 'info'} showIcon message={error || report?.error || (running ? `自检进行中 · ${Math.round((report?.durationMs || 0) / 1000)} 秒` : report?.ok ? 'DSH 全链路通过' : '自检未完成')} description={report?.error ? '失败位置见下表。模型连接失败请核对地址与实际上下文；工具续答失败请检查模型的工具调用支持；文件环境失败请检查随包运行环境。' : '这是当前模型与当前 EXE 的实际结果；API 自检仍可单独检查服务协议。'} />
      <Table size="small" rowKey="name" pagination={false} dataSource={report?.steps || []} columns={[{ title: '位置', dataIndex: 'name' }, { title: '状态', render: (_, row) => <Tag color={row.status === 'ok' ? 'success' : row.status === 'failed' ? 'error' : row.status === 'running' ? 'processing' : 'default'}>{({ waiting: '等待', running: '进行中', ok: '通过', failed: '未通过' })[row.status]}</Tag> }, { title: '耗时', render: (_, row) => row.durationMs ? `${(row.durationMs / 1000).toFixed(1)} 秒` : '—' }, { title: '结果与处理', dataIndex: 'detail' }]} />
      {report?.ok && report.workspace && report.path && <Button onClick={() => void openPiExecutionPath(report.workspace!, report.path!).catch(e => setError(String(e)))}>打开仿真 Excel</Button>}
      {report?.sessionId && <small>本地自检会话 #{report.sessionId} · 完整工具回执和模型收发已记录。</small>}
    </div>}
  </div>;
}
