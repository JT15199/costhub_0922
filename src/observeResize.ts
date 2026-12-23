/** Measure the latest DOM size in one animation frame, never write layout inside ResizeObserver delivery. */
export function observeResize(elements: HTMLElement[], onResize: (element: HTMLElement, width: number, height: number) => void) {
  const pending = new Set<HTMLElement>(), sizes = new Map<HTMLElement, [number, number]>();
  let frame = 0, active = true;
  const observer = new ResizeObserver(entries => {
    for (const entry of entries) pending.add(entry.target as HTMLElement);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const targets = [...pending]; pending.clear();
      if (!active) return;
      for (const element of targets) {
        if (!element.isConnected) continue;
        const width = element.clientWidth, height = element.clientHeight, previous = sizes.get(element);
        if (width <= 0 || height <= 0) { sizes.delete(element); continue; }
        if (previous?.[0] === width && previous[1] === height) continue;
        sizes.set(element, [width, height]);
        onResize(element, width, height);
      }
    });
  });
  elements.forEach(element => observer.observe(element));
  return () => { active = false; observer.disconnect(); cancelAnimationFrame(frame); pending.clear(); sizes.clear(); };
}
