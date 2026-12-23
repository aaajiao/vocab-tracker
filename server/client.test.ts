import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundedFetch } from './client';

const url = 'https://db.example.invalid/rest/v1/words';
const ok = () => new Response('[]', { status: 200 });

describe('服务端请求的短重试', () => {
    const fetchMock = vi.fn<typeof fetch>();
    const start = () => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); };
    afterEach(() => vi.unstubAllGlobals());

    it('只读请求遇到一次断线或网关故障会自动恢复，持续故障只重试一次', async () => {
        start();
        fetchMock.mockRejectedValueOnce(new TypeError('socket closed')).mockResolvedValueOnce(ok());
        expect((await boundedFetch(url)).status).toBe(200);
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(ok());
        expect((await boundedFetch(url, { method: 'GET' })).status).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(4);
        fetchMock.mockReset().mockImplementation(async () => new Response(null, { status: 503 }));
        expect((await boundedFetch(url)).status).toBe(503);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('写入从不自动重发，明确的错误和已取消的请求也不重试', async () => {
        start();
        fetchMock.mockRejectedValue(new TypeError('socket closed'));
        for (const method of ['POST', 'PATCH', 'DELETE']) await expect(boundedFetch(url, { method })).rejects.toThrow('socket closed');
        expect(fetchMock).toHaveBeenCalledTimes(3);
        fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 400 }));
        expect((await boundedFetch(url)).status).toBe(400);
        await expect(boundedFetch(url, { signal: AbortSignal.abort() }).then(() => fetchMock.mock.calls.length)).resolves.toBe(2);
        fetchMock.mockReset().mockRejectedValue(new DOMException('stop', 'AbortError'));
        await expect(boundedFetch(url, { signal: AbortSignal.abort() })).rejects.toThrow('stop');
        expect(fetchMock).toHaveBeenCalledOnce();
    });
});
