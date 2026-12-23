import { useState } from 'react';
import { Button, Modal, Popconfirm, Space, Table, Tag } from 'antd';
import { Alert, message } from '../uiFeedback';
import { getBomOperations, undoBomOperation } from '../db/bomOperations';

export default function BomUndoButton({ projectId, batchId, skuId, onUndone }: { projectId: number; batchId?: number; skuId?: number; onUndone?: () => void | Promise<void> }) {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [rows, setRows] = useState<Awaited<ReturnType<typeof getBomOperations>>>([]);
  const refresh = async () => setRows(await getBomOperations(projectId, batchId, skuId));
  const [attemptedId,setAttemptedId]=useState('');
  return <><Button size="small" type="text" onClick={async () => { setOpen(true); setBusy(true); setError(''); try { await refresh(); } catch (e) { setError(String(e)); } finally { setBusy(false); } }}>导入记录／撤回</Button>
    <Modal className="workflow-dialog" title="本项目 BOM / SKU 导入记录" open={open} onCancel={() => !busy && setOpen(false)} footer={null} width={760}>
      <p>撤回该次 BOM、SKU 和当前报价指向；原始报价与审计留档。后续相关修改会阻止撤回，其他项目保留。</p>
      {error && <Alert type="error" showIcon role="alert" message={error.startsWith('已撤回')?'已撤回，请重新读取页面':'未撤回，请核对项目中的后续修改'} description={error} />}
      <Table size="small" rowKey="id" rowClassName={row=>error && row.id===attemptedId?'costhub-row-error':''} loading={busy} dataSource={rows} pagination={{ pageSize: 6 }} locale={{ emptyText: '此版本尚无可撤回记录；旧版导入可在设置 → 数据管理中查看恢复点。' }} columns={[
        { title: '导入或保存', dataIndex: 'label' }, { title: '时间', dataIndex: 'createdAt', width: 155 },
        { title: '状态', render: (_, row) => <Tag color={row.status === 'reverted' ? 'default' : 'blue'}>{row.status === 'reverted' ? '已撤回' : '已保存'}</Tag> },
        { title: '操作', width: 110, render: (_, row) => row.status === 'saved' && <Popconfirm title="撤回这次修改？" description="先建立恢复点，再逐项核对；有后续冲突会停止。" okText="撤回" cancelText="取消" onConfirm={async () => { setBusy(true); setError('');setAttemptedId(row.id);let completed=false; try { const result = await undoBomOperation(projectId, row.id);completed=true;message.success(result.message);await refresh();await onUndone?.(); } catch (e) { setError(completed?`已撤回，但页面刷新未完成，请重新打开项目；不要重复撤回。${String(e)}`:String(e)); } finally { setBusy(false); } }}><Space><Button size="small" danger disabled={busy}>撤回本次</Button></Space></Popconfirm> },
      ]} />
    </Modal></>;
}
