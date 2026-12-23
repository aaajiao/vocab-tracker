import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => ({ logout: (): Promise<Response> => Promise.resolve(new Response(null, { status: 204 })), scopes: [] as (string | null)[] }));
// 使用真实的 Supabase 客户端，只替换网络层，升级依赖后退出行为变化也能被发现。
vi.mock('../supabaseClient', async () => {
    const { createClient } = await import('@supabase/supabase-js');
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const user = { id: 'user-a', aud: 'authenticated', email: 'test@example.invalid', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' };
    const expires = Math.floor(Date.now() / 1000) + 3600;
    const session = { access_token: `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: user.id, exp: expires })}.c2ln`, refresh_token: 'refresh', token_type: 'bearer', expires_in: 3600, expires_at: expires, user };
    return {
        supabase: createClient('https://auth.example.invalid', 'anon', {
            auth: { autoRefreshToken: false },
            global: {
                fetch: (async (input: RequestInfo | URL) => {
                    const url = new URL(String(input));
                    if (url.pathname.endsWith('/logout')) { server.scopes.push(url.searchParams.get('scope')); return server.logout(); }
                    return Response.json(session);
                }) as typeof fetch,
            },
        }),
    };
});

import { supabase } from '../supabaseClient';
import { useAuth } from './useAuth';

let root: Root; let auth: ReturnType<typeof useAuth>;
function Harness() { auth = useAuth(); return null; }

beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    server.scopes = [];
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () => { root.render(<Harness />); });
    await act(async () => { await supabase.auth.signInWithPassword({ email: 'test@example.invalid', password: 'password' }); });
    expect(auth.user?.id).toBe('user-a');
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

const outcomes: [string, () => Promise<Response>, string[]][] = [
    ['正常联网', () => Promise.resolve(new Response(null, { status: 204 })), ['global']],
    ['离线', () => Promise.reject(new TypeError('Failed to fetch')), ['global', 'local']],
    ['服务端故障', () => Promise.resolve(Response.json({ message: 'down' }, { status: 503 })), ['global', 'local']],
];
it.each(outcomes)('%s时点击退出都会清除本机登录状态', async (_name, logout, scopes) => {
    server.logout = logout;
    await act(async () => { await auth.logout(); });
    expect(auth.user).toBeNull();
    expect((await supabase.auth.getSession()).data.session).toBeNull();
    expect(server.scopes).toEqual(scopes);
});
