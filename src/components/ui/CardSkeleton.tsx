import React from 'react';
import { cn } from '@/lib/utils';
import { useTheme } from '../../contexts/ThemeContext';

export interface CardSkeletonProps {
  /** Number of summary/stat cards to render */
  count?: number;
  /** Responsive grid column class override */
  className?: string;
  /** Optional explicit theme override; defaults to active ThemeContext */
  theme?: 'light' | 'dark';
}

/**
 * Reusable theme-aware skeleton for stat/summary cards.
 * Matches the compact 4-card header layout used across Products, Invoices, Suppliers, and GRN pages.
 */
export const CardSkeleton: React.FC<CardSkeletonProps> = ({
  count = 4,
  className,
  theme: themeProp,
}) => {
  const { theme: contextTheme } = useTheme();
  const isDark = (themeProp ?? contextTheme) === 'dark';

  return (
    <div className={cn('grid grid-cols-2 lg:grid-cols-4 gap-3 animate-pulse', className)}>
      {Array.from({ length: count }).map((_, idx) => (
        <div
          key={idx}
          className={cn(
            'p-3.5 rounded-xl border flex items-center gap-3',
            isDark
              ? 'bg-slate-800/30 border-slate-700/50'
              : 'bg-white border-slate-200 shadow-sm'
          )}
        >
          <div
            className={cn(
              'w-9 h-9 rounded-lg flex-shrink-0',
              isDark ? 'bg-slate-800' : 'bg-slate-200'
            )}
          />
          <div className="flex-1 space-y-2">
            <div
              className={cn(
                'h-5 rounded-md w-20',
                isDark ? 'bg-slate-700/80' : 'bg-slate-300'
              )}
            />
            <div
              className={cn(
                'h-3 rounded-md w-16',
                isDark ? 'bg-slate-800' : 'bg-slate-200'
              )}
            />
          </div>
        </div>
      ))}
    </div>
  );
};

export default CardSkeleton;
