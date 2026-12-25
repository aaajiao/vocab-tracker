import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useKeepInPlace } from './useKeepInPlace';

let root: Root, host: HTMLDivElement, hold: ReturnType<typeof useKeepInPlace>, top = 100;
const scrollBy = vi.fn(({ top: by }: { top: number }) => { top -= by; });
function Probe({ busy, version }: { busy: boolean; version: number }) { hold = useKeepInPlace(busy); return <p>{version}</p>; }
const render = (busy: boolean, version: number) => act(async () => root.render(<Probe busy={busy} version={version} />));
beforeEach(async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers(); vi.stubGlobal('scrollBy', scrollBy); window.scrollBy = scrollBy as unknown as typeof window.scrollBy; scrollBy.mockClear(); top = 100;
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await render(false, 0);
    host.querySelector('p')!.getBoundingClientRect = () => ({ top }) as DOMRect;
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('上面插入内容时跟着滚动，保存结束后不久就放手', async () => {
    hold(host.querySelector('p')); expect(document.documentElement.style.overflowAnchor).toBe('none');
    await render(true, 1); expect(scrollBy).not.toHaveBeenCalled();
    top += 236; await render(true, 2); expect(scrollBy).toHaveBeenLastCalledWith({ top: 236, behavior: 'instant' }); expect(top).toBe(100);
    top += 40; await render(false, 3); expect(top).toBe(100);
    await act(async () => { await vi.advanceTimersByTimeAsync(700); }); expect(document.documentElement.style.overflowAnchor).toBe('');
    top += 50; await render(false, 4); expect(scrollBy).toHaveBeenCalledTimes(2);
});
it('用户自己开始滚动，或者那一条已经不在了，就不再拉回来', async () => {
    hold(host.querySelector('p')); await render(true, 1);
    // 接着点下一个不算滚动，仍以第一次点的位置为准
    window.dispatchEvent(new Event('touchstart')); top += 40; hold(host.querySelector('p')); await render(true, 2); expect(top).toBe(100); scrollBy.mockClear();
    window.dispatchEvent(new Event('touchmove')); top += 300; await render(true, 3); expect(scrollBy).not.toHaveBeenCalled();
    const gone = document.createElement('p'); hold(gone); await render(true, 4); expect(scrollBy).not.toHaveBeenCalled(); expect(document.documentElement.style.overflowAnchor).toBe('');
    hold(null); expect(document.documentElement.style.overflowAnchor).toBe('');
});
