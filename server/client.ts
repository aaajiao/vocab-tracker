import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { ApiError } from './validation.js';

const REQUEST_LIMIT_MS = 10_000;
const RETRY_DELAY_MS = 200;
/** 单次请求有总时限；只读请求遇到连接中断或网关瞬时故障时快速重试一次，写入从不自动重发。 */
export async function boundedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const signal = init?.signal || AbortSignal.timeout(REQUEST_LIMIT_MS);
    const send = () => fetch(input, { ...init, signal });
    if ((init?.method || 'GET').toUpperCase() !== 'GET') return send();
    try {
        const response = await send();
        if (![502, 503, 504].includes(response.status)) return response;
    } catch (error) { if (signal.aborted) throw error; }
    await new Promise(done => setTimeout(done, RETRY_DELAY_MS));
    return send();
}

let client: SupabaseClient | undefined;
export function getServiceClient(): SupabaseClient {
    if (client) return client;
    const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new ApiError(503, 'not_configured', '学习服务尚未配置，请稍后再试');
    client = createClient(url, key, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        // 浏览器只等 15 秒；关闭内置的多次重试，由 boundedFetch 先于浏览器超时，让用户看到明确结果而不是空等。
        db: { retry: false },
        global: { fetch: boundedFetch as typeof fetch },
    });
    return client;
}
