'use client';
// The stained-glass window between the 3D scene and the panels. Where a page marks a scene gap
// (data-scene-gap, the home page's island view), the glass is cut away so the animation shows clear.
import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';

export function WindowGlass() {
  const ref = useRef<HTMLDivElement>(null);
  const path = usePathname();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const gap = document.querySelector('[data-scene-gap]')?.getBoundingClientRect();
      const base = el.getBoundingClientRect();
      const s = el.style;
      s.setProperty('--gx', gap ? `${gap.left - base.left}px` : '0px');
      s.setProperty('--gy', gap ? `${gap.top - base.top}px` : '0px');
      s.setProperty('--gw', gap ? `${gap.width}px` : '0px');
      s.setProperty('--gh', gap ? `${gap.height}px` : '0px');
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(document.body);
    return () => ro.disconnect();
  }, [path]);
  return <div ref={ref} className="window-glass" aria-hidden />;
}
