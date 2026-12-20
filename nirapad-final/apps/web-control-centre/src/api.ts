export type ApiHealth = {
  status: string;
  phase: string;
  dispatch_enabled: boolean;
};

export async function fetchHealth(signal?: AbortSignal): Promise<ApiHealth> {
  const response = await fetch('/api/health', {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) {
    throw new Error(`API health check failed (${response.status})`);
  }
  return (await response.json()) as ApiHealth;
}

