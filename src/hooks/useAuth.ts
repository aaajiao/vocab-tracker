import { useState, useEffect, useRef } from 'react';
import { supabase, AUTH_STORAGE_KEY } from '../supabaseClient';
import type { User } from '@supabase/supabase-js';

interface UseAuthReturn {
    user: User | null;
    loading: boolean;
    /** 当前账号来自本机保留的登录，尚未得到服务器确认；此时按离线处理。 */
    unconfirmed: boolean;
    showPasswordUpdate: boolean;
    setShowPasswordUpdate: (show: boolean) => void;
    logout: () => Promise<void>;
}

// 网络不稳时，续期登录会反复重试近半分钟；超过这个时间先用本机账号打开已缓存内容。
const AUTH_WAIT_MS = 3000;

/** 读取仍保留在本机的登录账号。退出登录或登录被服务器拒绝后，Supabase 会清除这份数据。 */
function readStoredUser(): User | null {
    try {
        const stored = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || 'null') as { user?: User; refresh_token?: string } | null;
        return stored?.refresh_token && stored.user?.id ? stored.user : null;
    } catch { return null; }
}

export function useAuth(): UseAuthReturn {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(true);
    const [unconfirmed, setUnconfirmed] = useState(false);
    const unconfirmedRef = useRef(false); unconfirmedRef.current = unconfirmed;
    const leaving = useRef(false);
    const [showPasswordUpdate, setShowPasswordUpdate] = useState(false);

    useEffect(() => {
        let active = true;
        const settle = (next: User | null, fromDevice = false) => {
            // 正在退出时，刚好完成的续期不能把账号带回来
            if (!active || (leaving.current && next)) return;
            setUser(next);
            setUnconfirmed(Boolean(next) && fromDevice);
            setLoading(false);
        };
        // 登录凭据过期且暂时连不上服务器，不等于已退出：仍按本机账号显示离线内容，联网后自动续期。
        const showStored = () => { const stored = readStoredUser(); if (stored) settle(stored, true); };
        const timer = setTimeout(showStored, navigator.onLine ? AUTH_WAIT_MS : 0);

        // Get initial session
        supabase.auth.getSession()
            .then(({ data: { session } }) => (session ? settle(session.user) : settle(readStoredUser(), true)))
            .catch(() => settle(readStoredUser(), true))
            .finally(() => clearTimeout(timer));

        // Listen for auth changes
        const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
            if (event === 'PASSWORD_RECOVERY') {
                setShowPasswordUpdate(true);
            }
            if (session) { clearTimeout(timer); settle(session.user); }
            // 初始事件的空会话可能只是续期失败，由上面的 getSession 结果统一判断。
            else if (event !== 'INITIAL_SESSION') { clearTimeout(timer); settle(null); }
        });

        return () => { active = false; clearTimeout(timer); subscription.unsubscribe(); };
    }, []);

    const logout = async () => {
        // 登录已过期又连不上时，正常退出会先反复续期近半分钟：先清除本机登录，立即回到登录页
        if (!navigator.onLine || unconfirmedRef.current) {
            leaving.current = true;
            try { localStorage.removeItem(AUTH_STORAGE_KEY); } catch { /* 下面的本机退出会再次清除 */ }
            setUser(null); setUnconfirmed(false);
            try { await supabase.auth.signOut({ scope: 'local' }); } finally { leaving.current = false; }
            return;
        }
        // 离线或服务端故障时全局退出会失败并保留登录状态，此时改为只退出本机
        const { error } = await supabase.auth.signOut();
        if (error) await supabase.auth.signOut({ scope: 'local' });
    };

    return {
        user,
        loading,
        unconfirmed,
        showPasswordUpdate,
        setShowPasswordUpdate,
        logout
    };
}

export default useAuth;
