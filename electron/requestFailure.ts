import type { JsonResponse } from '../frontend/src/api/bridge';

/** Preserve the typed visual refusal from chat admission for the renderer. */
export async function readRequestFailure(res: Response): Promise<Omit<Extract<JsonResponse<never>, { ok: false }>, 'ok' | 'status'>> {
  try {
    const body: unknown = await res.json();
    const data = body && typeof body === 'object' ? body : {};
    const detail = 'detail' in data && typeof data.detail === 'string' ? data.detail : `HTTP ${res.status}`;
    const code = 'error_code' in data && typeof data.error_code === 'string' ? data.error_code
      : 'code' in data && typeof data.code === 'string' ? data.code : undefined;
    if (res.status === 422 && (code === 'VISUAL_UNSUPPORTED' || code === 'VISUAL_TEXT_ONLY_UNAVAILABLE')) {
      return { detail, code, errorData: body };
    }
    return code === undefined ? { detail } : { detail, code };
  } catch {
    return { detail: `HTTP ${res.status}` };
  }
}
