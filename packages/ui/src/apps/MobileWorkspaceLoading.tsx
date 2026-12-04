import { useEffect } from 'react';
import { usePresence } from 'motion/react';
import { VarinSplash } from '@/components/ui/VarinSplash';
import { SPLASH_EXIT_DURATION_MS, SPLASH_REDUCED_EXIT_DURATION_MS } from '@/components/ui/varin-splash-lattice';
import { useMotionLevel } from '@/hooks/usePrefersReducedMotion';

export function MobileWorkspaceLoading({ status }: { status: string }) {
  const [present, safeToRemove] = usePresence();
  const motionLevel = useMotionLevel();
  const fullMotion = motionLevel === 'full';
  useEffect(() => {
    if (present || !safeToRemove) return;
    if (motionLevel === 'off') { safeToRemove(); return; }
    const timeout = window.setTimeout(safeToRemove, fullMotion ? SPLASH_EXIT_DURATION_MS : SPLASH_REDUCED_EXIT_DURATION_MS);
    return () => window.clearTimeout(timeout);
  }, [fullMotion, motionLevel, present, safeToRemove]);

  return <div className="fixed inset-0 z-[9998]" style={{
    pointerEvents: present ? 'auto' : 'none',
    opacity: present || fullMotion ? 1 : 0,
    transition: motionLevel === 'reduced' ? `opacity ${SPLASH_REDUCED_EXIT_DURATION_MS}ms ease` : undefined,
  }}>
    <VarinSplash mode="boot" label={status} status={status} announce={present} leaving={!present && fullMotion}
      reducedMotion={!fullMotion}
      className="[&_.varin-splash-status]:w-[min(32ch,calc(100%_-_2.5rem))] [&_.varin-splash-status]:[overflow-wrap:anywhere]" />
  </div>;
}
