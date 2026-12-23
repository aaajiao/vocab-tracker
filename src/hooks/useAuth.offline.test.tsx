import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ getSession: vi.fn(), onAuthStateChange: vi.fn(), signOut: vi.fn() }));
vi.mock('../supabaseClient', () => ({ supabase: { auth }, AUTH_STORAGE_KEY: 'sb-test-auth-token' }));
import { useAuth } from './useAuth';

type Listener = (event: string, session: unknown) => void;
const user = { id: 'user-a', email: 'a@example.invalid' };

describe('useAuth', () => {
    let root: Root; let host: HTMLDivElement; let emit: Listener; let state: ReturnType<typeof useAuth>;
    function Probe() { state = useAuth(); return null; }
    const mount = async () => { await act(async () => root.render(<Probe />)); };
    beforeEach(() => {
        vi.useFakeTimers();
        const storage = new Map<string, string>();
        vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
        auth.onAuthStateChange.mockImplementation((listener: Listener) => { emit = listener; return { data: { subscription: { unsubscribe: vi.fn() } } }; });
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    });
    afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });
    const storeSession = () => localStorage.setItem('sb-test-auth-token', JSON.stringify({ refresh_token: 'refresh', expires_at: 1, user }));

    it('keeps the signed-in account when an expired session cannot be refreshed offline', async () => {
        storeSession();
        auth.getSession.mockResolvedValue({ data: { session: null }, error: { name: 'AuthRetryableFetchError' } });
        await mount();
        await act(async () => emit('INITIAL_SESSION', null));
        expect(state).toMatchObject({ loading: false, unconfirmed: true, user: { id: 'user-a' } });
        await act(async () => emit('TOKEN_REFRESHED', { user }));
        expect(state).toMatchObject({ unconfirmed: false, user: { id: 'user-a' } });
    });

    it('opens cached content without waiting for the full refresh retry window', async () => {
        storeSession();
        auth.getSession.mockReturnValue(new Promise(() => {}));
        await mount();
        expect(state.loading).toBe(true);
        await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
        expect(state).toMatchObject({ loading: false, user: { id: 'user-a' } });
    });

    it('returns to the login form after sign-out or when nothing is stored', async () => {
        auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
        await mount();
        expect(state).toMatchObject({ loading: false, user: null });
        await act(async () => emit('SIGNED_IN', { user }));
        expect(state.user?.id).toBe('user-a');
        await act(async () => emit('SIGNED_OUT', null));
        expect(state.user).toBeNull();
    });

    it('signs out at once while an expired login is still being renewed, and stays signed out if the renewal succeeds late', async () => {
        storeSession();
        auth.getSession.mockReturnValue(new Promise(() => {}));
        let finish!: () => void;
        auth.signOut.mockReturnValue(new Promise<void>(done => { finish = done; }));
        await mount();
        await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
        expect(state).toMatchObject({ unconfirmed: true, user: { id: 'user-a' } });
        await act(async () => { void state.logout(); });
        expect(state).toMatchObject({ user: null, unconfirmed: false });
        expect(localStorage.getItem('sb-test-auth-token')).toBeNull();
        await act(async () => emit('TOKEN_REFRESHED', { user }));
        expect(state.user).toBeNull();
        await act(async () => { finish(); await vi.advanceTimersByTimeAsync(0); });
        expect(auth.signOut).toHaveBeenCalledExactlyOnceWith({ scope: 'local' });
        await act(async () => emit('SIGNED_IN', { user }));
        expect(state.user?.id).toBe('user-a');
    });

    // 使用真实的登录客户端：过期会话续期时，服务器拒绝与连不上要有不同结果。
    it.each([['rejected by the server', 400, null], ['unreachable', 503, 'user-a']])('handles an expired login whose refresh is %s', async (_name, status, expected) => {
        vi.useRealTimers();
        const stored = JSON.stringify({ access_token: 'a.b.c', refresh_token: 'refresh', token_type: 'bearer', expires_in: 3600, expires_at: 1, user });
        localStorage.setItem('sb-test-auth-token', stored);
        const client = createClient('https://project-ref.supabase.co', 'anon', {
            auth: { storageKey: 'sb-test-auth-token', storage: localStorage, autoRefreshToken: false, detectSessionInUrl: false },
            global: { fetch: (async () => Response.json({ code: status, error_code: 'refresh_token_not_found', msg: 'x' }, { status })) as unknown as typeof fetch },
        });
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
        auth.getSession.mockImplementation(() => client.auth.getSession());
        auth.onAuthStateChange.mockImplementation((listener: Listener) => client.auth.onAuthStateChange(listener as never));
        await mount();
        for (let waited = 0; state.loading && waited < 4500; waited += 50) await act(async () => { await new Promise(done => setTimeout(done, 50)); });
        expect(state.loading).toBe(false);
        expect(state.user?.id ?? null).toBe(expected);
        expect(localStorage.getItem('sb-test-auth-token') === null).toBe(expected === null);
        vi.restoreAllMocks();
    }, 10_000);

    it('keeps the storage key that Supabase uses by default, so existing logins survive', async () => {
        vi.stubEnv('VITE_SUPABASE_URL', 'https://project-ref.supabase.co'); vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon');
        const actual = await vi.importActual<typeof import('../supabaseClient')>('../supabaseClient');
        const standard = createClient('https://project-ref.supabase.co', 'anon') as unknown as { storageKey: string };
        expect(actual.AUTH_STORAGE_KEY).toBe('sb-project-ref-auth-token');
        expect(standard.storageKey).toBe(actual.AUTH_STORAGE_KEY);
        vi.unstubAllEnvs();
    });
});
