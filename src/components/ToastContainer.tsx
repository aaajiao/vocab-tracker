import { memo } from 'react';
import { Icons } from './Icons';
import type { Toast as ToastType } from '../hooks/useToast';

interface ToastContainerProps {
    toasts: ToastType[];
    onDismiss: (id: string) => void;
    belowBanner?: boolean; // 顶部有离线或同步横幅时下移，避免提示被遮住
}

function ToastContainer({ toasts, onDismiss, belowBanner = false }: ToastContainerProps) {
    if (toasts.length === 0) return null;

    return (
        <div aria-live="polite" aria-atomic="false" className={`fixed ${belowBanner ? 'top-14' : 'top-4'} right-4 z-50 flex flex-col gap-2 max-w-[min(24rem,calc(100vw-2rem))]`}>
            {toasts.map(toast => (
                <div
                    key={toast.id}
                    role={toast.type === 'error' ? 'alert' : 'status'}
                    className={`
                        flex items-center gap-3 px-4 py-3 rounded-xl shadow-lg animate-slide-in
                        ${toast.type === 'success' ? 'bg-emerald-500 text-white' : ''}
                        ${toast.type === 'error' ? 'bg-red-500 text-white' : ''}
                        ${toast.type === 'info' ? 'bg-slate-700 text-white dark:bg-slate-200 dark:text-slate-800' : ''}
                    `}
                >
                    <span className="text-sm flex-1">{toast.message}</span>
                    <button
                        onClick={() => onDismiss(toast.id)}
                        aria-label="关闭提示"
                        className="p-1 rounded-lg hover:bg-white/20 transition-colors"
                    >
                        <Icons.Close />
                    </button>
                </div>
            ))}
        </div>
    );
}

export default memo(ToastContainer);
