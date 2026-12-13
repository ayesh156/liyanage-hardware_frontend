import React from 'react';
import { cn } from '@/lib/utils';
import { useTheme } from '../../contexts/ThemeContext';
import { CardSkeleton } from './CardSkeleton';
import { TableSkeleton } from './TableSkeleton';

export interface PageSkeletonProps {
  /** Whether to include the 4-card summary row */
  showCards?: boolean;
  /** Number of skeleton table rows */
  rows?: number;
  /** Number of skeleton table columns */
  columns?: number;
  className?: string;
}

/**
 * Non-blocking route/page skeleton used as React `Suspense` fallback
 * and initial page shell placeholder. Mounts immediately inside AdminLayout
 * without blocking the main thread or flashing a full-screen overlay.
 */
export const PageSkeleton: React.FC<PageSkeletonProps> = ({
  showCards = true,
  rows = 7,
  columns = 6,
  className,
}) => {
  const { theme } = useTheme();
  const isDark = theme === 'dark';

  return (
    <div className={cn('space-y-5 w-full animate-pulse', className)}>
      {/* Page Header Skeleton */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="space-y-2">
          <div className={cn('h-6 w-48 rounded-lg', isDark ? 'bg-slate-800' : 'bg-slate-200')} />
          <div className={cn('h-3.5 w-72 rounded-md', isDark ? 'bg-slate-800/70' : 'bg-slate-200/80')} />
        </div>
        <div className="flex items-center gap-2">
          <div className={cn('h-9 w-24 rounded-lg', isDark ? 'bg-slate-800' : 'bg-slate-200')} />
          <div className={cn('h-9 w-32 rounded-lg', isDark ? 'bg-slate-800' : 'bg-slate-200')} />
        </div>
      </div>

      {/* Optional Summary Cards Skeleton */}
      {showCards && <CardSkeleton count={4} theme={theme} />}

      {/* Table / Main Content Skeleton */}
      <TableSkeleton
        rows={rows}
        columns={columns}
        showSearchFilter
        theme={theme}
      />
    </div>
  );
};

export default PageSkeleton;
