import type { CSSProperties } from 'react';
import { initials, safeColor } from '../format';

export function Avatar({ name, color, size = 'md', title }: { name: string; color?: string; size?: 'sm' | 'md' | 'lg' | 'xl'; title?: string }) {
  return (
    <span
      className={'avatar avatar--' + size}
      style={{ '--avatar-color': safeColor(color) } as CSSProperties}
      title={title || name}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}
