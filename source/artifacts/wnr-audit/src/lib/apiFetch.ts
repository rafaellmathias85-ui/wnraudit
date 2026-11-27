export const apiBase = import.meta.env.BASE_URL.replace(/\/$/, "");

export async function apiFetch<T>(path: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(`${apiBase}/api${path}`, {
    ...opts,
    credentials: "include",
    headers: { "Content-Type": "application/json", "Accept": "application/json", ...(opts?.headers ?? {}) },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    const err = new Error(body.error ?? res.statusText) as Error & { status?: number; needsSetup?: boolean };
    err.status = res.status;
    if (typeof body.needsSetup === "boolean") err.needsSetup = body.needsSetup;
    throw err;
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}
