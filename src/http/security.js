const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function portOf(urlOrHost) {
  try {
    return new URL(`http://${urlOrHost}`).port || '80';
  } catch {
    return '';
  }
}

function hostnameOf(hostHeader) {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function isAllowedHost(hostHeader, port) {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) return false;
  const hostname = hostnameOf(hostHeader);
  const normalized = hostname === '::1' ? '[::1]' : hostname;
  return LOOPBACK_HOSTNAMES.has(normalized) && portOf(hostHeader) === String(port);
}

export function isAllowedOrigin(origin, port) {
  if (!origin) return true;
  let url;
  try { url = new URL(origin); } catch { return false; }
  if (url.protocol !== 'http:') return false;
  const hostname = url.hostname.toLowerCase();
  const normalized = hostname === '::1' ? '[::1]' : hostname;
  return LOOPBACK_HOSTNAMES.has(normalized) && (url.port || '80') === String(port);
}

export function setCommonHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

export function setStaticHeaders(res) {
  setCommonHeaders(res);
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' ws: wss:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; '));
}
