import { describe, it, expect } from 'vitest';
import { classifyByModule, MODULE_RULES,needsBoardAssignment } from './moduleRules';

describe('classifyByModule', () => {
  it('明确电源整件可建议归电源模块', () => {
    const r = classifyByModule('电源适配器 24V');
    expect(r?.module).toBe('电源模块');
    expect(r?.mainCat).toBe('电源类');
  });
  it('面板器件归显示模块', () => {
    expect(classifyByModule('27寸液晶面板 M270')?.module).toBe('显示模块');
  });
  it('结构件归结构类', () => {
    expect(classifyByModule('后壳注塑件')?.mainCat).toBe('结构类');
  });
  it('通用硬件不能由名称、用途或型号推断板卡，英文大小写相同处理', () => {
    for(const name of ['电阻','电容','磁珠','晶振 24MHz','晶体谐振器','scaler 主控','主控芯片','电源管理IC','背光驱动IC','MOSFET','整流二极管','稳压管','DC-DC','PCB','连接器','保险丝','FLASH','MCU','PWM IC','Oscillator','未识别硬件料 XYZ']) expect(classifyByModule(name),name).toBeNull();
    expect(needsBoardAssignment('CrYsTaL')).toBe(true);
    expect(classifyByModule('驱动板整板')?.module).toBe('驱动板模块');
    expect(classifyByModule('电源板整板')?.module).toBe('电源模块');
  });
  it('未命中返回 null', () => {
    expect(classifyByModule('特殊定制件XYZ')).toBeNull();
  });
  it('规则库非空且关键词有效', () => {
    expect(MODULE_RULES.length).toBeGreaterThan(10);
    for (const r of MODULE_RULES) {
      expect(r.keywords.length).toBeGreaterThan(0);
      expect(r.module.length).toBeGreaterThan(0);
    }
  });
});
