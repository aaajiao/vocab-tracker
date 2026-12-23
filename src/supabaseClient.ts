import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string;

if (!supabaseUrl || !supabaseAnonKey) {
    console.warn('Supabase credentials not found. Please set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in your .env file.');
}

// 与 Supabase 的默认键名保持一致（已登录的设备不会掉线）；显式写出是为了离线启动时能读取本机保留的登录账号。
function defaultStorageKey(url: string): string {
    try { return `sb-${new URL(url).hostname.split('.')[0]}-auth-token`; } catch { return 'supabase.auth.token'; }
}
export const AUTH_STORAGE_KEY = defaultStorageKey((supabaseUrl || '').trim());

export const supabase = createClient(
    supabaseUrl || '',
    supabaseAnonKey || '',
    { auth: { storageKey: AUTH_STORAGE_KEY } }
);
