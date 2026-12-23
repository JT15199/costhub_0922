---
name: analysis-charts
description: CostHub 本机分析绘图，16 种模板：比较、堆叠、趋势、成本瀑布、帕累托、报价热力图、散点/气泡、雷达、模块矩形树图及原始样本箱线图。程序计算累计、占比和分位数，支持交互与完整 SVG。
---

# 分析图表

对库内对象优先用 `render_analysis_chart` 的 `business` 参数。报价差额用 `{kind:"quote",projectId,beforeId,afterId,config}`，先用 `query_business_data(action="read",entity="quote_comparison",project_id)` 核对两轮已审报价与实际配置。竞品模块区间用 `{kind:"competitor",projectId,competitorId,skuCode?}`。原材走势与项目调价用 `{kind:"material",seriesId,projectId}`，先核对人工确认的项目关联。程序读取业务原值并生成证据，调用时只传准确 ID 与配置。

当图表有助于回答问题时，先查询真实业务工具结果或读取用户附件，再调用 `render_analysis_chart({spec: JSON.stringify(对象)})`。无需 Python、Shell、联网或修改业务库；生成可缩放、固定读数、A/B 对照、放大的对话图及完整 SVG。先看数据和问题再选图，不为凑图而造数。

公司原材历史先用 `query_material_price_history` 的 `summary` 获取完整范围统计，绘图读 `chart`（最多40点，程序取实际期末记录并注明采样），核对疑点读 `points` 分页。趋势用 line，缺价保留 null；规格、币种、单位、价格口径和频率不一致的序列不合并。采样点不是均价；原材变动不等于 ODM 整机降本，缺少用量及传导依据不能计算收益。公司原稿、价格与统计仅在本机处理，不外发给云模型或搜索。

## 按问题选图

| type | 适合的问题 | 数据要求 |
| --- | --- | --- |
| bar | 哪个项目、供应商、模块成本高？长名称优先用横条 | 单项或分组比较；可含负差額/null |
| column | 少量 SKU/报价轮次并排比较 | 与 bar 相同，竖向显示 |
| stacked_bar | 各 SKU 成本由哪些模块组成？ | 同单位可相加的完整非负数；横向 |
| stacked_column | 少量配置的成本构成比较 | 同上，竖向 |
| line | 报价轮次/真实日期的成本如何变化？ | 有顺序的真实数据，null 留缺口 |
| area | 单一成本量随时间变化 | 与 line 相同；面积基线为零 |
| stacked_area | 完整模块成本随时间变化 | 同口径可相加的非负已知数 |
| donut | 一个总额如何构成？ | 单系列 2–6 项非负已知值，合计大于零 |
| waterfall | 上轮报价为什么变成本轮报价？ | 起始总额、逐项变动、最终实测总额，程序核对一致 |
| pareto | 优先谈哪几类物料？ | 一个范围完整或明确限定的非负单系列；程序降序、累计占比 |
| scatter | 成本与功耗/规格的观测关系是什么？ | 两个可比数值坐标；没有数据不能画趋势或推因果 |
| bubble | 成本、规格与采购量如何共同分布？ | 同 scatter，加有业务含义的非负大小；气泡面积按大小比例 |
| heatmap | 供应商 × 配置/模块的报价差在哪里？ | labels 为列，series 为行；null 空白，零价单独核实 |
| radar | 已确认评分或实测指标如何对比？ | 3–8 个维度，各有真实尺度 maxima；不得猜评分/上限 |
| treemap | 众多已确认物料/模块的成本构成？ | 同一总额、非负完整单系列；可按确认过的 groups 分模块 |
| boxplot | 同规格可比报价的分布/离散程度？ | 每组 5–200 个原始样本，程序算分位数；数量不够用 bar |

这是 16 个绘图模板，包括方向和堆叠变体。不要用 3D、仪表盘装饰掩盖数据不足。一图回答一个问题；同时提供简短、有依据的文字结论。

## 共用格式

必填：`title`（80 字）、`takeaway`（180 字）、`type`、`unit`（20 字，可空）、`source`（240 字）、`basis`（240 字）、`labels`、`series`。

- labels：2–40 个唯一文字标签；series：1–4 个 `{name, values}`，热力图可 1–20 行。每个 values 长度须与 labels 相同。总计最多 2000 个原始数值、spec 不超过 64KB。
- 常规 values 是数字/null。缺价为 null，不补零、不从零价认定免费；不同币种、税率、批量、数量口径或资料时期不能直接混比。构成/堆叠/占比图要求全部已知非负，数据不全改用 bar/line，并说明缺项。
- source 写本轮查询对象和报价版本，或附件名称/工作表/行范围。basis 写币种、税口径、单台/批量、真实日期、覆盖范围及样本筛选条件。未知日期保持未知。
- 金额排序、求和、模块汇总优先业务工具；Excel/CSV 先 `analyze_spreadsheet` inspect，再明确列与计价口径 calculate。不要分页抄全表后口算。图表工具返回 calculated 时直接引用程序结果，不自行重算分位数或累计占比。
- 不得猜硬件模块归属；treemap groups 仅用已确认的研发/人工分类。市场售价、估算成本、实际采购收益分开；雷达评分不是成本实测。相关性不等于因果。
- 系统拒绝格式/总额不一致时，读取错误后核实原数据再修改 spec；禁止改数字迎合图形或反复重复同一错误。

普通结构：`{title,takeaway,type,unit,source,basis,labels:[对象一,对象二],series:[{name:指标,values:[真实数值或null,真实数值或null]}]}`。这是字段说明，不是可照抄的用户数据。

## 高级格式（只在需要时补字段）

- **waterfall**：单系列；labels 首项/末项分别起始/最终报价，中间为单价、用量、新增、移除、费用等明确变动；values 为 `[起始总额,变化一,变化二,…,最终实测总额]`。负数表示减少。系统累计并核对，跨零也可显示；未解释差额只有经数据确认才能单列，不能为了平衡编金额。
- **pareto**：与普通格式相同，单系列。系统排序并计算累计占比。占比分母仅为传入范围，Top N 不能冒充完整 BOM 的占比；说明是否排除了未确认物料。
- **scatter / bubble**：values 的每项是 `[x,y]` / `[x,y,size]`，未知整点为 null；labels 为同一观测对象。增加 `axes:{x:"实际横轴指标及单位",y:"实际纵轴指标及单位",size:"大小指标及单位"}`，size 仅气泡需要。不能把两个不相关排序列表拼成点；多系列必须共用同一坐标及大小口径。
- **heatmap**：labels 为配置/供应商等列标签；每个 series.name 为一个模块/供应商等行名，values 是该行各列金额/null。可增加 axes.x/axes.y 说明维度。空白代表未知；热力色标为真实金额，不自动当作同类排名或评分。
- **radar**：普通标量格式，再增加 `maxima:[维度一真实上限,维度二真实上限,…]`。所有值已知且 0≤值≤上限；不得根据模型印象为竞品打分。不同单位写在维度标签中，上限及评分规则写 basis。
- **treemap**：单系列普通格式。可增加 `groups:[已确认模块一,已确认模块二,…]` 与 labels 一一对应；分组小计由程序生成。每项必须是互不重复的组成，父模块和器件不要一起计总额。
- **boxplot**：单系列，labels 为样本组（同规格/同条件分组），values 为 `[[组一原始报价样本…],[组二原始报价样本…]]`，不是模型算好的五数。程序采用 (n−1)×p 线性插值，须线为样本最小/最大，全部样本保留；不自动剔除异常值，不把极值解释为可成交价。读数/数据展开可核对五数、样本数和原始样本。

SVG 保留完整图、原始规范数据、来源、口径及程序计算方法；当前视图导出仅保存正在查看的范围。历史会话恢复图表与来源。对照模式只对同单位数值算差额，缺失和数组不计算，零基数/评分/累计占比不算百分比变化。

## 参考（随包指南已能离线使用，无需访问）

本指南为 CostHub 成本场景的独立实现。选图及证据呈现参考 [OpenAI visualize-data](https://github.com/openai/plugins/blob/main/plugins/data-analytics/skills/visualize-data/SKILL.md)、[Reaviz 图表技能](https://github.com/reaviz/skills/tree/master/reaviz/charts)；绘图能力参考 [Apache ECharts 官方示例](https://echarts.apache.org/examples/zh/index.html)。未装入第三方技能的命令、云端入口或依赖。

