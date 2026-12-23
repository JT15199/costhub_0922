// 模块分类规则引擎（v2.3.19，2026-08-18：从原 LocalAIAssistant 提取，供 AI 数据工程工具复用）
// 只给明确模组/整件提供建议；器件类别不能证明板卡归属。
export interface ModuleRule { keywords: string[]; module: string; mainCat: string; sub: string; }

/** 通用电子料需要板卡/原稿/研发归属，不因用途关键词或同型号自动分模块。 */
export function needsBoardAssignment(name: string): boolean {
  return /电阻|电容|电感|磁珠|晶振|晶体|振荡器|谐振器|芯片|主控|处理器|存储|内存|二极管|三极管|晶体管|整流|稳压|变压器|保险丝|连接器|母座|插座|端子|灯珠|蜂鸣器|传感器|光耦|运放|比较器|逻辑门|继电器|resistor|capacitor|inductor|ferrite|crystal|oscillator|resonator|transistor|diode|connector|sensor|opto|transformer|regulator|\b(?:ic|mos(?:fet)?|mcu|soc|ddr\d*|e?eprom|emmc|flash|scaler|tcon|ldo|pwm|led|fuse|pcb|[rcl]\d+)\b/i.test(name);
}

export const MODULE_RULES: ModuleRule[] = [
  { keywords: ['面板', '液晶模组', '显示模组', '液晶屏', '偏光片', '导光板', '光学膜', 'panel'], module: '显示模块', mainCat: '硬件类', sub: '面板' },
  { keywords: ['背光模组', '背光组件', '灯条', '导光'], module: '背光模块', mainCat: '硬件类', sub: '背光模组' },
  { keywords: ['电源板', '电源模块', '适配器', '外置电源'], module: '电源模块', mainCat: '电源类', sub: '电源组件' },
  { keywords: ['驱动板', '主板', '主控板', 'hub板', 'wifi模组', '蓝牙模组'], module: '驱动板模块', mainCat: '硬件类', sub: '板卡模组' },
  { keywords: ['按键板', '控制板', '触控板', 'osd板'], module: '控制板模块', mainCat: '硬件类', sub: '控制板' },
  { keywords: ['接口板', '接口模组'], module: '接口模块', mainCat: '硬件类', sub: '接口组件' },
  { keywords: ['前框', '后壳', '底座', '立柱', '中框', '支架', '螺丝', '挂架', '外壳', '卡扣', '脚垫', '装饰条'], module: '结构件', mainCat: '结构类', sub: '结构件' },
  { keywords: ['外箱', '内卡', '珍珠棉', '泡沫', 'pe袋', '防静电袋', '说明书', '标签', '贴纸', '彩盒', '纸箱', '缓冲', '保修卡'], module: '包装材料', mainCat: '包材类', sub: '包材' },
  { keywords: ['hdmi线', 'dp线', '电源线', '排线', 'ffc', 'lvds', '线缆', '线材', 'usb线', 'type-c线'], module: '连接线材', mainCat: '线材类', sub: '线材' },
  { keywords: ['喇叭', '扬声器', '麦克风'], module: '声学模块', mainCat: '硬件类', sub: '声学' },
  { keywords: ['散热片', '散热器', '风扇', '导热垫', '导热', '均热板'], module: '散热组件', mainCat: '结构类', sub: '散热' },
  { keywords: ['smt', '贴片加工', '组装', '测试费', '老化', '包装费', '加工费', '校准', 'dip', '烧录', '彩印'], module: '其他', mainCat: '加工费类', sub: '加工费' },
  { keywords: ['firmware', '固件', '软件', 'osd菜单', '驱动软件'], module: '控制板模块', mainCat: '软件类', sub: '软件' },
];

/** 明确整件的待确认模块建议；null 保持未分配，等待原稿或研发依据。 */
export function classifyByModule(name: string): { module: string; mainCat: string; sub: string } | null {
  const n = (name || '').toLowerCase();
  if (needsBoardAssignment(n)) return null;
  for (const rule of MODULE_RULES) {
    for (const kw of rule.keywords) {
      if (n.includes(kw)) return { module: rule.module, mainCat: rule.mainCat, sub: rule.sub };
    }
  }
  return null;
}
