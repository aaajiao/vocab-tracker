import { describe, expect, it, vi } from 'vitest';
import { createConnection } from './indexedDb';

const connect = (name = `test-${crypto.randomUUID()}`) => createConnection(name, 1, database => { database.createObjectStore('items'); });

describe('IndexedDB 连接恢复', () => {
    it('平时复用同一个连接', async () => {
        const get = connect(); expect(await get()).toBe(await get());
    });
    it('连接被浏览器断开后重新打开，不需要刷新页面', async () => {
        const get = connect(), first = await get(); first.close();
        const second = await get(); expect(second).not.toBe(first);
        expect(() => second.transaction('items')).not.toThrow(); expect(await get()).toBe(second);
    });
    it('并发请求遇到断开的连接时共用一次重连', async () => {
        const get = connect(); (await get()).close();
        const open = vi.spyOn(indexedDB, 'open');
        const [a, b] = await Promise.all([get(), get()]);
        expect(a).toBe(b); expect(open).toHaveBeenCalledTimes(1); open.mockRestore();
    });
    it('首次打开失败后可以重试', async () => {
        const get = connect();
        const open = vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
            const request = { error: new DOMException('blocked', 'UnknownError') } as IDBOpenDBRequest;
            queueMicrotask(() => request.onerror?.(new Event('error'))); return request;
        });
        await expect(get()).rejects.toThrow('blocked'); open.mockRestore();
        await expect(get()).resolves.toBeDefined();
    });
});
