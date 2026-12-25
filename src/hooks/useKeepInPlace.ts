import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

// 用户自己滚动时，先有这几种输入。只是点一下不算，接着点下一个重点词时还要留在原处
const INPUTS = ['touchmove', 'wheel', 'keydown'] as const;
// 保存结束后同步提示才收起，等页面稳下来
const SETTLE = 600;

/**
 * 操作会在列表上方插入内容时，让刚点过的那一条留在屏幕上原来的位置，可以接着点。
 * 返回的函数在操作前调用；保存结束（busy 变回 false）后不久，或者用户自己开始滚动，就不再管。
 */
export function useKeepInPlace(busy: boolean): (element: Element | null | undefined) => void {
    const held = useRef<{ element: Element; top: number } | null>(null);
    const release = useCallback(() => {
        held.current = null;
        document.documentElement.style.overflowAnchor = '';
        for (const type of INPUTS) window.removeEventListener(type, release);
    }, []);
    const hold = useCallback((element: Element | null | undefined) => {
        // 已经留着这一条：以第一次点的时候为准，中间可能正好在挪
        if (element && held.current?.element === element) return;
        release();
        if (!element) return;
        held.current = { element, top: element.getBoundingClientRect().top };
        // 有的浏览器会自己补偿上方内容的变化，两边都补就过头了
        document.documentElement.style.overflowAnchor = 'none';
        for (const type of INPUTS) window.addEventListener(type, release, { passive: true });
    }, [release]);
    // 每次重新排版后都对一次：插入新卡片、量出它的实际高度、同步提示出现和收起，都会让位置变化
    useLayoutEffect(() => {
        const place = held.current;
        if (!place) return;
        if (!place.element.isConnected) { release(); return; }
        const moved = place.element.getBoundingClientRect().top - place.top;
        if (Math.abs(moved) > 0.5) window.scrollBy({ top: moved, behavior: 'instant' });
    });
    useEffect(() => {
        if (busy || !held.current) return;
        const timer = setTimeout(release, SETTLE);
        return () => clearTimeout(timer);
    }, [busy, release]);
    useEffect(() => release, [release]);
    return hold;
}
