import type { ReactNode } from 'react';

export type IconName =
  | 'plus' | 'search' | 'pause' | 'play' | 'plug' | 'close' | 'send' | 'copy'
  | 'reply' | 'file' | 'refresh' | 'edit' | 'menu' | 'check' | 'alert' | 'clock'
  | 'sliders' | 'hash' | 'chevron' | 'inbox' | 'rotate' | 'at' | 'sun' | 'moon' | 'monitor';

const paths: Record<IconName, ReactNode> = {
  plus: <path d="M12 5v14M5 12h14" />,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></>,
  pause: <path d="M9 5v14M15 5v14" />,
  play: <path d="m8 5 11 7-11 7Z" />,
  plug: <path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0ZM12 17v4" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  send: <path d="m4 4 17 8-17 8 4-8ZM8 12h13" />,
  copy: <><rect x="8" y="8" width="11" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h2" /></>,
  reply: <path d="M9 7 4 12l5 5M4 12h8a7 7 0 0 1 7 7v1" />,
  file: <><path d="M6 3h8l4 4v14H6Z" /><path d="M14 3v5h5" /></>,
  refresh: <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M6.1 8a7 7 0 0 1 11.6-1L20 12M4 12l2.3 5a7 7 0 0 0 11.6-1" /></>,
  edit: <path d="m5 16-1 4 4-1L19 8l-3-3ZM14 7l3 3" />,
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  check: <path d="m5 12 4 4L19 6" />,
  alert: <><path d="M12 4 3 20h18ZM12 9v5M12 17h.01" /></>,
  clock: <><circle cx="12" cy="12" r="8" /><path d="M12 7v5l3 2" /></>,
  sliders: <><path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" /></>,
  hash: <path d="M9 4 7 20M17 4l-2 16M4 9h16M3 15h16" />,
  chevron: <path d="m8 10 4 4 4-4" />,
  inbox: <><path d="M4 5h16v14H4Z" /><path d="M4 14h5l1 2h4l1-2h5" /></>,
  rotate: <><path d="M4 5v6h6M20 19v-6h-6" /><path d="M5.5 15a7.5 7.5 0 0 0 12.3 2L20 13M4 11l2.2-4a7.5 7.5 0 0 1 12.3 2" /></>,
  at: <><circle cx="12" cy="12" r="3.6" /><path d="M15.6 8.4v4.2a2.7 2.7 0 0 0 5.4 0v-.6a9 9 0 1 0-3.5 7.1" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <path d="M20.2 14.8A8.5 8.5 0 0 1 9.2 3.8a8.5 8.5 0 1 0 11 11Z" />,
  monitor: <><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></>,
};

export function Icon({ name, size = 18, className = '' }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg className={'icon ' + className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}
