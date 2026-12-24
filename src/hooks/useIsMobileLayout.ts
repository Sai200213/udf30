import { useEffect, useState } from 'react';
import { isNativeApp } from '../utils/capacitor-utils';

/**
 * Returns true for Capacitor native apps and mobile browser viewports (< breakpointPx).
 * Updates reactively on viewport resize or device orientation change.
 */
export function useIsMobileLayout(breakpointPx = 768): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (isNativeApp()) return true;
    return typeof window !== 'undefined' ? window.innerWidth < breakpointPx : false;
  });

  useEffect(() => {
    if (isNativeApp() || typeof window === 'undefined') return;
    const mq = window.matchMedia(`(max-width: ${breakpointPx - 1}px)`);
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [breakpointPx]);

  return isMobile;
}
