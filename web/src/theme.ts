export type ThemeMode = 'auto' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'dusk.relay.theme';
const LIGHT_META_COLOR = '#eaf5f0';
const DARK_META_COLOR = '#09110e';

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'auto' || value === 'light' || value === 'dark';
}

export function getStoredThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return isThemeMode(raw) ? raw : 'auto';
  } catch {
    return 'auto';
  }
}

export function saveThemeMode(mode: ThemeMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    /* storage unavailable */
  }
}

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  return mode === 'auto' ? getSystemTheme() : mode;
}

export function cycleThemeMode(current: ThemeMode): ThemeMode {
  if (current === 'auto') return 'light';
  if (current === 'light') return 'dark';
  return 'auto';
}

export function themeLabel(mode: ThemeMode, resolved: ResolvedTheme): string {
  if (mode === 'auto') return `自动（${resolved === 'dark' ? '深色' : '浅色'}）`;
  return mode === 'dark' ? '深色' : '浅色';
}

export function applyTheme(mode: ThemeMode): ResolvedTheme {
  const resolved = resolveTheme(mode);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.classList.toggle('dark', resolved === 'dark');
    root.classList.toggle('light', resolved === 'light');
    root.dataset.themeMode = mode;
    root.dataset.theme = resolved;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = resolved === 'dark' ? DARK_META_COLOR : LIGHT_META_COLOR;
  }
  return resolved;
}

export function initTheme(): { mode: ThemeMode; resolved: ResolvedTheme } {
  const mode = getStoredThemeMode();
  const resolved = applyTheme(mode);
  return { mode, resolved };
}

export function subscribeSystemTheme(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const listener = () => onChange();
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }
  return () => {};
}

type ViewTransitionDoc = Document & {
  startViewTransition?: (callback: () => void) => { ready: Promise<void> };
};

export function transitionTheme(
  nextMode: ThemeMode,
  origin?: { x: number; y: number },
): ResolvedTheme {
  saveThemeMode(nextMode);
  const nextResolved = resolveTheme(nextMode);
  const currentResolved =
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
      ? 'dark'
      : 'light';

  const reduceMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const doc = typeof document !== 'undefined' ? (document as ViewTransitionDoc) : null;

  if (!doc?.startViewTransition || reduceMotion || nextResolved === currentResolved) {
    return applyTheme(nextMode);
  }

  const x = origin?.x ?? window.innerWidth / 2;
  const y = origin?.y ?? window.innerHeight / 2;
  const maxRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );

  doc.documentElement.style.setProperty('--theme-switch-x', `${x}px`);
  doc.documentElement.style.setProperty('--theme-switch-y', `${y}px`);
  doc.documentElement.style.setProperty('--theme-switch-r', `${Math.ceil(maxRadius)}px`);

  try {
    const transition = doc.startViewTransition(() => {
      applyTheme(nextMode);
    });
    transition.ready
      .then(() => {
        doc.documentElement.animate(
          {
            clipPath: [
              `circle(0px at ${x}px ${y}px)`,
              `circle(${Math.ceil(maxRadius)}px at ${x}px ${y}px)`,
            ],
          },
          {
            duration: 420,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            pseudoElement: '::view-transition-new(root)',
          },
        );
      })
      .catch(() => { /* ignore aborted transition */ });
  } catch {
    applyTheme(nextMode);
  }
  return nextResolved;
}
