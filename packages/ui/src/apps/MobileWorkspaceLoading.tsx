import { motion } from 'motion/react';
import { Icon } from '@/components/icon/Icon';
import { VarinLogo } from '@/components/ui/VarinLogo';
import { useMotionLevel } from '@/hooks/usePrefersReducedMotion';

export function MobileWorkspaceLoading({ status, device }: { status: string; device?: string }) {
  const motionLevel = useMotionLevel();
  return <motion.div
    className="absolute inset-0 z-50 grid place-items-center bg-background px-6 text-center text-foreground"
    initial={false}
    exit={{ opacity: 0 }}
    transition={{ duration: motionLevel === 'off' ? 0 : 0.18, ease: 'easeOut' }}
  >
    <div role="status" aria-atomic="true" className="relative grid w-full max-w-xs justify-items-center gap-5">
      <div className="grid size-20 place-items-center rounded-3xl border border-border bg-surface-elevated text-primary">
        <VarinLogo width={48} height={48} isAnimated decorative />
      </div>
      <div className="grid min-w-0 max-w-full justify-items-center gap-2">
        <p className="typography-ui-header font-medium">{status}</p>
        {device && <p className="flex min-w-0 max-w-full items-center gap-1.5 typography-meta text-muted-foreground">
          <Icon name="computer" className="size-3.5 shrink-0" />
          <span className="truncate">{device}</span>
        </p>}
      </div>
    </div>
  </motion.div>;
}
