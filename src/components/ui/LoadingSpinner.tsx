import React from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface LoadingSpinnerProps {
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<LoadingSpinnerProps['size']>, string> = {
  xs: 'w-3 h-3',
  sm: 'w-3.5 h-3.5',
  md: 'w-4 h-4',
  lg: 'w-6 h-6',
};

/**
 * Standardized inline spinner for async buttons, modal submit actions, and table row operations.
 */
export const LoadingSpinner: React.FC<LoadingSpinnerProps> = ({
  size = 'sm',
  className,
}) => {
  return <Loader2 className={cn('animate-spin flex-shrink-0', SIZE_CLASSES[size], className)} />;
};

export default LoadingSpinner;
