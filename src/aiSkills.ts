// AI 技能库（v2.3.19，2026-08-19 借鉴 DSH Skills：分析套路固化为可复用模板，按任务注入精炼步骤）
// 设计：send 时按用户提问检测匹配技能 → 追加「当前任务技能」说明（比固定全量提示更聚焦，适配不同本地模型）
export interface AiSkill { id: string; name: string; triggers: string[]; guide: string; }

export const AI_SKILLS: AiSkill[] = [
  {
    id: 'trend', name: '行情洞察', triggers: ['行情', '洞察', '最新.*价格', '走势'],
    guide: '公司原材/价格历史先 query_material_price_history：summary 用程序统计，chart 返回至多40个真实记录点，points 分页追溯；保持规格、单位、币种、价格口径及真实日期，不把原材涨跌当作整机可实现降本。公司价格和原稿只在本机读取，不外发。公开行情先 query_material_insight 查本地洞察，确需更新时调用 insight_material_trend；只发送通用名称/品类/公开问题，先审查及审批，不夹带公司数据。',
  },
  {
    id: 'quote', name: '审价', triggers: ['审价', '审这份', '报价合理', '议价'],
    guide: '用 quote_review：逐项判定 合理/偏高/虚高 + 合理价 + 议价要点，对照器件库参考价；审价记录自动保存到历史。',
  },
  {
    id: 'bom', name: 'BOM 拆解', triggers: ['bom', '拆解', '录入.*项目', '导入.*清单'],
    guide: '原始 Excel 用 prepare_quote_import_review 按原单元格准备项目、配置与正式审核。比较本次附件价格或估算无价 BOM 用 write_excel.quote_analysis，系统保留原币种与来源。只有用户明确要求入库时才准备审核写入；通用电子料需要板卡或研发依据，供料重复行保留。',
  },
  {
    id: 'selling', name: '卖点价值', triggers: ['卖点', '价值分析', '模块价值'],
    guide: '用 query_project_module_value 读模块级价值（成本/声量/好评/类型），分析后可用 save_selling_analysis 把结论记入卖点面板。',
  },
  {
    id: 'health', name: '项目体检', triggers: ['体检', '健康', '哪里贵', '为什么贵'],
    guide: '用 query_project_health 拿深度数据（成本结构/目标/快照），逐模块分析"哪里贵、为什么、怎么降"，结论可用 save_project_analysis 记录到驾驶舱。',
  },
  {
    id: 'report', name: '报告生成', triggers: ['报告', '演示', 'ppt', 'pptx', '导出.*excel'],
    guide: '分析完成后组织 3-6 节（heading+points）→ generate_report（HTML/PPTX）；表格数据 → write_excel。报告保存在 AI 工作文件夹。',
  },
  {
    id: 'data-viz', name: '数据分析与图表', triggers: ['图表', '图标', '画图', '可视化', '柱状图', '饼图', '帕累托', '趋势图', '成本结构图'],
    guide: '先用本地查询工具取得真实数据，再调用 visualize_cost_analysis。图形选择：单项目构成→饼图；多项目同维度→分组柱状图；寻找成本大头→帕累托图。标题必须写清项目与口径，金额从工具结果读取，禁止模型手填或编造。',
  },
  {
    id: 'tender', name: '招标比价', triggers: ['招标', '摸底报价', '供应商报价', '多家报价', '比价', '议价清单', '理论组合底价'],
    guide: '先用 query_tender_analysis 读取当前轮次的本地报价矩阵，再按名称+规格区分 exact（可比）、equivalent（等价待确认）、reference（仅参考）和 unmatched（待确认）。理论组合底价只是跨供应商最低可比价的谈判锚点，不是实际采购篮子；不得覆盖项目 BOM、不得把待确认/参考价计入。需要写入匹配关系或定标结论时先向用户展示证据并请求确认。',
  },
];

/** 按提问检测匹配的技能（命中任一触发词） */
export function detectSkills(text: string): AiSkill[] {
  const t = text || '';
  return AI_SKILLS.filter(s => s.triggers.some(tr => new RegExp(tr, 'i').test(t)));
}

export function getTenderSkill(): AiSkill | undefined {
  return AI_SKILLS.find(skill => skill.id === 'tender');
}
