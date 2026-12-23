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
        expect(state.loading).toBe(false);
        expect(state.user?.id).toBe('user-a');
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

    it('keeps the storage key that Supabase uses by default, so existing logins survive', async () => {
        vi.stubEnv('VITE_SUPABASE_URL', 'https://project-ref.supabase.co'); vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon');
        const actual = await vi.importActual<typeof import('../supabaseClient')>('../supabaseClient');
        const standard = createClient('https://project-ref.supabase.co', 'anon') as unknown as { storageKey: string };
        expect(actual.AUTH_STORAGE_KEY).toBe('sb-project-ref-auth-token');
        expect(standard.storageKey).toBe(actual.AUTH_STORAGE_KEY);
        vi.unstubAllEnvs();
    });
});
