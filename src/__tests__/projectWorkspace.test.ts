import { describe, expect, it } from 'vitest';
import { resolveProjectView } from '../pages/Projects';

describe('project workspace navigation', () => {
  it('keeps old project and AI deep links usable after reducing primary views', () => {
    expect(resolveProjectView('overview')).toBe('bom');
    expect(resolveProjectView('analysis')).toBe('analysis');
    expect(resolveProjectView('tender')).toBe('tender');
    expect(resolveProjectView('sku')).toBe('sku');
    expect(resolveProjectView('cost-history')).toBe('cost-history');
    expect(resolveProjectView('reviews')).toBe('reviews');
    expect(resolveProjectView('cost-wall')).toBe('competitor');
    expect(resolveProjectView('measures')).toBe('measures');
    expect(resolveProjectView('unknown')).toBe('bom');
  });
});

