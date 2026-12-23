import { expect, it } from 'vitest';
import { costWithPlatformFee, skuWithPlatformFee,platformMoney } from '../platformFee';

it('整机和 SKU 价差包含平台分摊费，保持原 BOM 精度并保留未知/无效/溢出', () => {
  const bom={cost:113,delta:-2,issues:[]};
  expect(skuWithPlatformFee(bom,10)).toMatchObject({cost:124.3,delta:-2.2,bomCost:113,platformFee:11.3,issues:[]});
  expect(bom).toEqual({cost:113,delta:-2,issues:[]});
  expect(platformMoney(3.575)).toBe('3.58');expect(platformMoney(10.325)).toBe('10.33');
  expect(skuWithPlatformFee(bom,0)).toMatchObject({cost:113,delta:-2,platformFee:0,issues:[]});
  expect(costWithPlatformFee(.12345678901234568,1.75).total).toBe(.12345678901234568+(.12345678901234568*.0175));
  expect(costWithPlatformFee(null,10).total).toBeNull();
  expect(costWithPlatformFee(1e308,100).total).toBeNull();
  expect(costWithPlatformFee(1e308,1).total).toBe(1.01e308);
  for(const rate of [NaN,Infinity,-1,101,'3',''])expect(costWithPlatformFee(10,rate).total).toBeNull();
  expect(skuWithPlatformFee({...bom,issues:['缺价']},10).issues).toEqual(['缺价']);
  expect(skuWithPlatformFee(bom,NaN).issues[0]).toContain('平台分摊费率');
});
