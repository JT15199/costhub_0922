import {expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({boms:vi.fn(),targets:vi.fn(),snapshots:vi.fn(),skus:vi.fn(),diffs:vi.fn(),locked:false}));
vi.mock('../db/projects',()=>({getProjectBOMs:mocks.boms,getTargets:mocks.targets,getProjectCostSnapshots:mocks.snapshots,getSkus:mocks.skus,getAllSkuDiffs:mocks.diffs}));
vi.mock('../db/core',()=>({isDataLocked:()=>mocks.locked}));

it('摘要跨页面复用，只重读变化项目；隐藏订阅停止，失败、锁定及在途更新不会沿用旧金额',async()=>{
  vi.useFakeTimers();vi.stubGlobal('window',new EventTarget());
  const {getProjectOverviews,watchProjectOverviews,invalidateProjectOverviews}=await import('../projectOverviewData');
  const projects=[{id:1,code:'A',platform_fee_rate:5},{id:2,code:'B',platform_fee_rate:0}];
  let price=1.255;
  mocks.boms.mockImplementation(async(id:number)=>id===1?[1,2].map(n=>({id:n,module_name:'硬件',part_name:'电阻',part_model:'R1',part_cost:price,quantity:2})):[{part_name:'缺价',part_cost:null,quantity:1}]);
  mocks.targets.mockResolvedValue([]);mocks.snapshots.mockResolvedValue([]);mocks.skus.mockImplementation(async(id:number)=>id===1?[{id:11,sku_code:'A1'}]:[]);mocks.diffs.mockResolvedValue({});
  const changed=vi.fn(),stop=watchProjectOverviews(changed);
  const first=await getProjectOverviews(projects);expect(first[0].cost).toBe(5.02);expect(first[0].skus[0].total).toBeCloseTo(5.271,12);expect(first[1].cost).toBeNull();
  await getProjectOverviews(projects);expect(mocks.boms).toHaveBeenCalledTimes(2);expect(mocks.snapshots).toHaveBeenCalledWith(1,false);
  price=.955;window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId:1}}));await vi.advanceTimersByTimeAsync(25);
  expect(changed).toHaveBeenCalledTimes(1);expect((await getProjectOverviews(projects))[0].cost).toBe(3.82);expect(mocks.boms).toHaveBeenCalledTimes(3);
  stop();window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:1}}));await vi.advanceTimersByTimeAsync(25);expect(changed).toHaveBeenCalledTimes(1);await getProjectOverviews(projects);expect(mocks.boms).toHaveBeenCalledTimes(4);
  invalidateProjectOverviews([1]);let resolve!:(rows:any[])=>void;mocks.boms.mockImplementationOnce(()=>new Promise<any[]>(done=>{resolve=done;}));
  const pending=getProjectOverviews([projects[0]]);window.dispatchEvent(new CustomEvent('costhub-project-bom-updated',{detail:{projectId:1}}));price=2;resolve([{part_name:'旧数据',part_cost:99,quantity:1}]);
  expect((await pending)[0].cost).toBe(8);
  mocks.locked=true;await expect(getProjectOverviews(projects)).rejects.toThrow('锁定');mocks.locked=false;
  invalidateProjectOverviews([1]);mocks.boms.mockRejectedValueOnce(new Error('controlled read failure'));await expect(getProjectOverviews([projects[0]])).rejects.toThrow('controlled read failure');expect((await getProjectOverviews([projects[0]]))[0].cost).toBe(8);
  vi.useRealTimers();vi.unstubAllGlobals();
});
