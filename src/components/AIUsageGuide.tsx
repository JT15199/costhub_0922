import { useEffect, useState, type ReactNode } from 'react';
import { Modal, Tag, Button, Tooltip } from 'antd';
import { RobotOutlined, SettingOutlined, CopyOutlined, BookOutlined, CalculatorOutlined, FileExcelOutlined } from '@ant-design/icons';
import { message } from '../uiFeedback';
import { getAllApiProviders, getSetting } from '../db';
import { listTools } from '../aiTools';
import DataReadiness from './DataReadiness';

interface Props { open: boolean; onClose: () => void; onOpenSettings: () => void; onOpenGuide?: () => void; }

const EXAMPLES: { label: string; prompt: string; note: string; icon: ReactNode }[] = [
  { label: '导入 OpenBOM', prompt: '把附件 OpenBOM 录入当前项目。识别基础版本和其他 SKU，参考已有项目建议模块，未知留待研发，先给我数量与总价对账，再准备一次保存。', note: '先附 Excel；多 Sheet 先分清配置、历史和参考页', icon: <FileExcelOutlined /> },
  { label: '补模块与子类', prompt: '这份研发分类表只补当前配置的模块、大类和子类，先核对原行对应，不改价格和用量，无法唯一对应的行列出来。', note: '项目的“导出当前配置分类表”可保留原行身份', icon: <FileExcelOutlined /> },
  { label: '改一个 SKU', prompt: '读取当前项目及 SKU，把附件完整 BOM 作为这个 SKU 的新版本，列出新增、移除和替换，并核对整机成本；不要改基础配置和其他 SKU。', note: '也可在“配置差异”中连续编辑，最后保存一次', icon: <RobotOutlined /> },
  { label: '对比报价', prompt: '比较当前配置同供应商最近两轮可比报价，先列总价变化、主要变动、商务条件变化和待核实事项，并保留原稿依据。', note: '价格、用量和差额交给程序计算，不凭模型估数', icon: <CalculatorOutlined /> },
  { label: '批量入库', prompt: '请批量导入供应商资料，按原表列识别，整批给我一次确认。', note: '单表拖入可直接导入器件、供应商或竞品档案，原表最多 3000 行，整批一次确认', icon: <FileExcelOutlined /> },
  { label: '比价和询价', prompt: '比较各家报价，估算缺价，生成比价表和分厂询价单。', note: '按厂商分开出表，收到回复直接拖回，原价保留', icon: <FileExcelOutlined /> },
  { label: '记录谈价', prompt: '请记录截图中的供应商谈价反馈和下一步跟进。', note: '在项目对话中粘贴截图，用本地视觉模型核对原话', icon: <FileExcelOutlined /> },
  { label: '整理周报', prompt: '生成本周成本工作周报', note: '也可说“生成上个月的月报 PPT”。默认按会话项目汇总', icon: <FileExcelOutlined /> },
  { label: '准备谈价', prompt: '为当前配置准备可编辑的谈价 Excel 和 PPT，引用真实报价与历史依据，条件不一致的单列，不把理论差额记成实际收益。', note: '也可用“更多项目操作 → 生成谈价 Excel／PPT”', icon: <FileExcelOutlined /> },
  { label: '竞品对标', prompt: '读取当前配置和指定竞品的 BOM，按模块对齐比较，列出规格、数量、单价差异及估值缺口，不把未知当零。', note: '补充竞品名称；估值与真实报价分开', icon: <RobotOutlined /> },
  { label: '原材历史', prompt: '识别附件中的原材名称、月份、价格和单位，先列不确定口径。以新版本更新相同月份，保留未覆盖的历史，准备写入预览和最近一年走势图。', note: '先附 Excel；不确定的日期、单位先核对', icon: <FileExcelOutlined /> },
  { label: '做交互图', prompt: '用当前配置的真实 BOM 做模块成本帕累托图，列出数据来源、币种和缺价项，模块金额不分摊整机平台费。', note: '按分析问题选模板；数字由工具聚合', icon: <CalculatorOutlined /> },
  { label: '保存物料洞察', prompt: '把本轮实际物料研判稿准备保存到对应物料洞察，保留来源、日期和置信度，先给我确认预览；没有完整稿就明确指出。', note: '有真实研判稿才能保存，聊天回答不等于已入库', icon: <RobotOutlined /> },
  { label: '分工复核', prompt: '请用本地子 agent 分别核对报价条件、SKU 差异和计算结果，完成后汇总依据与疑点，先只读分析。', note: '适合复杂任务；分工不能绕过业务写入确认', icon: <RobotOutlined /> },
];

const GROUPS = [
  { kind: 'read', title: '查询与准备核对稿', color: 'blue' },
  { kind: 'calculate', title: '计算与分析', color: 'purple' },
  { kind: 'write', title: '确认后写入／生成文件', color: 'green' },
  { kind: 'cloud', title: '公开资料与受控外发', color: 'orange' },
  { kind: 'other', title: '其他已登记工具', color: 'default' },
];

export default function AIUsageGuide({ open, onClose, onOpenSettings, onOpenGuide }: Props) {
  const [cloudName, setCloudName] = useState('');
  const [localModel, setLocalModel] = useState<string | null>(null);
  const [configError, setConfigError] = useState(false);
  const [tools, setTools] = useState<ReturnType<typeof listTools>>([]);
  const [readinessOpen, setReadinessOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setCloudName(''); setLocalModel(null); setConfigError(false);
    setTools(listTools());
    void Promise.all([getAllApiProviders(), getSetting('local_ai_model', '')]).then(([providers, model]) => {
      if (!alive) return;
      const active = providers.find(provider => provider.provider_type === 'llm' && provider.is_active && provider.credential_configured);
      setCloudName(active?.provider_name || ''); setLocalModel(model);
    }).catch(() => { if (alive) setConfigError(true); });
    return () => { alive = false; };
  }, [open]);

  const copyPrompt = async (prompt: string) => {
    try { await navigator.clipboard.writeText(prompt); message.success('已复制，请附好原稿后到右侧 AI 协作窗粘贴'); }
    catch { message.info('未能复制，请选中示例文字手动复制'); }
  };
  const openToolList = () => { onClose(); window.dispatchEvent(new CustomEvent('costhub-open-settings', { detail: { section: 'data' } })); };

  return <Modal
    className="workflow-dialog ai-usage-guide"
    title={<span><RobotOutlined style={{ color: 'var(--color-primary)', marginRight: 8 }} />AI 使用指南</span>}
    open={open} onCancel={onClose} width={800}
    footer={<div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 }}>
      {onOpenGuide && <Button icon={<BookOutlined />} onClick={onOpenGuide}>完整使用说明</Button>}
      <Button onClick={openToolList}>工具与写入权限</Button>
      <Button icon={<SettingOutlined />} onClick={() => { onClose(); onOpenSettings(); }}>本地 AI 设置</Button>
      <Button type="primary" onClick={onClose}>知道了</Button>
    </div>}
  >
    <div style={{ fontSize: 14, lineHeight: 1.75, color: 'var(--color-text-primary)' }}>
      <p style={{ color: 'var(--color-text-secondary)', marginTop: 0 }}>更新于 2026-10-21 · 说目标、附原稿，AI 准备可检查的结果；核对数量与总价后保存。</p>
      <div style={{ padding: '8px 12px', background: 'var(--color-bg-tertiary)', borderRadius: 8, marginBottom: 14 }}>
        {configError ? <Tag color="orange">配置未读出，请到设置核对</Tag> : localModel === null ? <Tag>正在读取已保存配置…</Tag> : <>
          <Tag>{localModel ? `本地模型已配置：${localModel}` : '尚未配置本地模型'}</Tag>
          <Tag>{cloudName ? `云端已配置：${cloudName}` : '云端未配置'}</Tag>
        </>}
        <div style={{ color: 'var(--color-text-secondary)', fontSize: 13 }}>这里显示已保存配置，实际可用性请在设置检测。Strata 等服务选“自定义本地 API”；业务数据由本地模型处理，公开研究另走受控外发。</div>
      </div>

      <h3 style={{ fontSize: 15 }}>常用任务：点击复制，再附文件发送</h3>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 270px), 1fr))', gap: 8 }}>
        {EXAMPLES.map(example => <button key={example.label} type="button" className="sp-suggest-card" onClick={() => void copyPrompt(example.prompt)} style={{ padding: '10px 12px', textAlign: 'left', color: 'inherit', font: 'inherit', cursor: 'pointer', minWidth: 0 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}><span aria-hidden="true">{example.icon}</span><b>{example.label}</b><CopyOutlined aria-label="复制示例" style={{ marginLeft: 'auto', color: 'var(--color-primary)' }} /></span>
          <span style={{ display: 'block', marginTop: 5, fontSize: 13 }}>{example.prompt}</span>
          <span style={{ display: 'block', marginTop: 4, fontSize: 12, color: 'var(--color-text-tertiary)' }}>{example.note}</span>
        </button>)}
      </div>

      <h3 style={{ fontSize: 15, marginTop: 20 }}>附件、补充意见与交付件</h3>
      <ul style={{ paddingLeft: 21 }}>
        <li>可直接粘贴截图或拖入图片、Excel／CSV／TSV、PDF、PPTX 与文本；旧 PPT 先另存为 PPTX。图片与扫描件需要本地模型的视觉或识别能力，Strata 端也要启用对应编码器。</li>
        <li>AI 提问可以点选并补充；运行时可插入当前任务或排队下一轮，看消息旁的读取状态。切换项目时核对对话绑定和附件目标。</li>
        <li>可要求生成可编辑 Excel、Word、PPT 或 PDF；用交付卡打开。编辑附件 Excel 会另存副本，原件保留。工具及思考可展开查看，左侧历史发言标记可定位，放大后两侧可调宽。</li>
        <li>长对话会压缩并保留原始依据。重开 CostHub 会恢复上次对话。任务中断时，可点「继续任务」沿用项目、已保存的工具回执和任务附件。写入结果待核对时先查看恢复点，连接问题可用设置里的「DSH 全链路自检」。</li>
      </ul>
      <h3 style={{ fontSize: 15 }}>记忆和权限</h3>
      <p>设置 → 本地 AI → AI 对你的了解，可管理偏好、习惯和认可做法。记忆不作价格事实或写入授权。业务写入仍要确认实际变更，失败回滚；项目“导入记录／撤回”和设置中的恢复点可追溯。公开研究先检查敏感信息并按条件审批，收发留日志；自主巡查已取消。</p>
      <p>复杂任务可以分派子 agent，但只读分工不能提权写库。常用业务流程可请 AI 准备可复用工具模板；脚本与 Office 运行在隔离任务环境，不拥有任意宿主终端、联网或插件安装权限。</p>

      <details style={{ marginTop: 16 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>实际业务工具 · {tools.length} 项</summary>
        <p style={{ color: 'var(--color-text-secondary)', fontSize: 13 }}>直接读取当前注册表，悬停或聚焦查看用途。DSH 按需发现工具；任务文件、Office、子 agent 的完整清单与权限见“工具与写入权限”。</p>
        {GROUPS.map(group => {
          const items = tools.filter(tool => (tool.manifest?.kind || 'other') === group.kind);
          return items.length ? <div key={group.kind} style={{ marginBottom: 10 }}>
            <b style={{ fontSize: 13 }}>{group.title}（{items.length}）</b>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 5 }}>{items.map(tool => <Tooltip key={tool.id} title={`${tool.id}：${tool.desc}`} trigger={['hover', 'focus']}><Tag tabIndex={0} color={group.color} data-tool-id={tool.id} style={{ margin: 0, maxWidth: '100%', whiteSpace: 'normal' }}>{tool.name}</Tag></Tooltip>)}</div>
          </div> : null;
        })}
      </details>
      <details open={readinessOpen} onToggle={event => setReadinessOpen(event.currentTarget.open)} style={{ marginTop: 16 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>查看本机数据准备情况</summary>
        {readinessOpen && <DataReadiness active={open} />}
      </details>
    </div>
  </Modal>;
}
