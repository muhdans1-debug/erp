const DEFAULT_API_BASE = 'https://askar-control-api.layali-askar-pos.workers.dev';

export function getControlApiBase(): string {
  return (
    (import.meta as any).env?.VITE_CONTROL_API_URL ||
    localStorage.getItem('askar_control_api_url') ||
    DEFAULT_API_BASE
  ).replace(/\/$/, '');
}

export function getFounderToken(): string {
  return sessionStorage.getItem('askar_founder_jwt') || '';
}

export function setFounderToken(token: string) {
  if (token) {
    sessionStorage.setItem('askar_founder_jwt', token);
  } else {
    sessionStorage.removeItem('askar_founder_jwt');
  }
}

export async function controlFetch<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getFounderToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string>) || {})
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${getControlApiBase()}${path}`, {
    ...init,
    headers
  });

  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/auth/login') {
    setFounderToken('');
    window.dispatchEvent(new Event('founder-session-expired'));
  }
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data as T;
}
