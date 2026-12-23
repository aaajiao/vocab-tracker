import { useEffect, useState } from 'react';

const readToday = (timezone?: string) => new Date().toLocaleDateString('sv-SE', timezone ? { timeZone: timezone } : undefined);

/** 当前日期（YYYY-MM-DD）。应用常驻后台，跨过午夜或重新切回时要主动更新，离线时也一样。 */
export function useToday(timezone?: string): string {
    const today = readToday(timezone);
    const [, setSeen] = useState(today);
    useEffect(() => {
        const check = () => setSeen(readToday(timezone));
        const timer = setInterval(check, 30000);
        window.addEventListener('focus', check); window.addEventListener('pageshow', check); document.addEventListener('visibilitychange', check);
        return () => { clearInterval(timer); window.removeEventListener('focus', check); window.removeEventListener('pageshow', check); document.removeEventListener('visibilitychange', check); };
    }, [timezone]);
    return today;
}

export default useToday;
