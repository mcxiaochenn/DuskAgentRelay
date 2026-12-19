export class ApiError extends Error {
  code: string;
  status: number;

  constructor(message: string, { code = 'API_ERROR', status = 0 }: { code?: string; status?: number } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

export async function api<T>(path: string, { method = 'GET', body }: { method?: string; body?: unknown } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('连不上本地服务，请确认 DuskAgentRelay 仍在运行。', { code: 'NETWORK_ERROR' });
  }
  let payload: unknown = null;
  try { payload = await response.json(); } catch { /* non-JSON error page */ }
  if (!response.ok) {
    const error = (payload as { error?: { message?: string; code?: string } } | null)?.error;
    throw new ApiError(error?.message || `请求失败（HTTP ${response.status}）`, {
      code: error?.code || 'HTTP_ERROR', status: response.status,
    });
  }
  return payload as T;
}
