import { afterEach, expect, it, vi } from 'vitest';
import { observeResize } from '../observeResize';

afterEach(() => vi.unstubAllGlobals());

it('defers and coalesces layout writes, reads current dimensions, settles unchanged sizes and cancels detached views', () => {
  let deliver: ResizeObserverCallback = () => {}, next = 0;
  const frames = new Map<number, FrameRequestCallback>(), disconnect = vi.fn(), observe = vi.fn();
  vi.stubGlobal('ResizeObserver', class { constructor(callback: ResizeObserverCallback) { deliver = callback; } observe = observe; disconnect = disconnect; });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const element = { clientWidth: 100, clientHeight: 80, isConnected: true } as HTMLElement;
  const resize = vi.fn(), stop = observeResize([element], resize);
  const notify = () => deliver([{ target: element, contentRect: { width: 1, height: 1 } }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
  const flush = () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(1)); };
  expect(observe).toHaveBeenCalledWith(element);
  notify(); notify(); expect(resize).not.toHaveBeenCalled(); expect(frames.size).toBe(1);
  Object.assign(element, { clientWidth: 125 }); flush(); expect(resize).toHaveBeenLastCalledWith(element, 125, 80);
  notify(); flush(); expect(resize).toHaveBeenCalledTimes(1);
  Object.assign(element, { clientWidth: 0 }); notify(); flush(); expect(resize).toHaveBeenCalledTimes(1);
  Object.assign(element, { clientWidth: 125 }); notify(); flush(); expect(resize).toHaveBeenCalledTimes(2);
  Object.assign(element, { isConnected: false, clientWidth: 150 }); notify(); flush(); expect(resize).toHaveBeenCalledTimes(2);
  Object.assign(element, { isConnected: true }); notify(); stop(); expect(frames.size).toBe(0); expect(disconnect).toHaveBeenCalledOnce();
  notify(); flush(); expect(resize).toHaveBeenCalledTimes(2);
});
