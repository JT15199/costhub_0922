import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';

vi.mock('echarts-for-react/esm/core',()=>({default:()=>createElement('div',{'data-chart-canvas':true})}));
vi.mock('../theme/ThemeContext',()=>({useTheme:()=>({currentTheme:'liquidLight',motionEnabled:true,theme:{colors:{textPrimary:'#222',textSecondary:'#666',border:'#ddd',elevated:'#fff'}}})}));
vi.mock('../uiFeedback',()=>({reportUiError:vi.fn()}));
import InteractiveChart from '../components/InteractiveChart';

it('closed chart details keep 10,000 original data rows out of the DOM without hiding their count or controls',()=>{
  vi.stubGlobal('document',{documentElement:{dataset:{},getAttribute:()=> 'liquidLight'}});
  try{
    const render=(count:number)=>renderToStaticMarkup(createElement(InteractiveChart,{option:{xAxis:{type:'category',data:Array.from({length:count},(_,i)=>`真实分类${i}`)},series:[{name:'原始报价',type:'bar',data:Array.from({length:count},(_,i)=>i===0?0:i===1?null:1.255+i)}]},'aria-label':'仿真密集报价'}));
    const small=render(3),large=render(10000);
    expect(large).toContain('10000');expect(large).toContain('查看数据');expect(large).toContain('复位');expect(large).toContain('放大');expect(large).not.toContain('<tbody');expect(large).not.toContain('真实分类9999');expect(large.length-small.length).toBeLessThan(100);
  }finally{vi.unstubAllGlobals();}
});
