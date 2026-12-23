import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ApiClient, redact } from '../../integrations/codex/vocab-review/scripts/client.ts';
import { sendPending } from '../../integrations/codex/vocab-review/scripts/vocab.ts';
import { SecureStore } from '../../integrations/codex/vocab-review/scripts/storage.ts';

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FIRST = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SECOND = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TOKEN = `vt_${'a'.repeat(43)}`;
const URL_BASE = 'https://example.test/api/v1';
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

async function store() { const directory = await mkdtemp(join(tmpdir(), 'vocab-defects-')); directories.push(directory); return new SecureStore(directory); }
function api(handler: (url: URL) => Response) {
    return new ApiClient('https://example.test', TOKEN, { fetch: (async (input: URL) => handler(new URL(input))) as unknown as typeof fetch, sleep: async () => {} });
}
const pending = (id: string) => ({ id, api_url: URL_BASE, user_id: USER, method: 'POST' as const, path: '/events', body: { id }, created_at: new Date().toISOString() });
async function cli(directory: string, ...args: string[]) {
    const child = Bun.spawn(['bun', resolve('integrations/codex/vocab-review/scripts/vocab.ts'), ...args], {
        env: { ...process.env, VOCAB_API_URL: 'http://127.0.0.1:9', VOCAB_API_TOKEN: TOKEN, VOCAB_CONFIG_DIR: directory }, stdout: 'pipe', stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out: out ? JSON.parse(out) : null, err: err ? JSON.parse(err).error : null };
}

describe('学习内容与凭据遮盖', () => {
    test('例句里的 bearer 原样保留，真正的凭据仍被遮盖', async () => {
        const sentence = 'He proudly signed as the bearer "of light". The bearer Weltanschauungsdiskussion.';
        const result = await api(() => Response.json({ data: [{ sentence, echoed: `Bearer ${TOKEN}` }] })).request('GET', '/sentences');
        expect(result.data).toEqual([{ sentence, echoed: 'Bearer [REDACTED]' }]);
        expect(redact('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln')).toBe('Authorization: Bearer [REDACTED]');
    });

    test('搜索内容可以包含连续的点，路径仍不能跳出目录', async () => {
        const seen: string[] = [];
        const client = api(url => { seen.push(url.searchParams.get('q')!); return Response.json({ data: [] }); });
        await client.request('GET', `/sentences?${new URLSearchParams({ q: 'Na ja...' })}`);
        expect(seen).toEqual(['Na ja...']);
        await expect(client.request('GET', '/words/../tokens')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    });
});

describe('待写入请求', () => {
    test('只有确实保留了写入时才说已保留', async () => {
        const offline = new ApiClient('https://example.test', TOKEN, { fetch: (async () => { throw new Error('offline'); }) as unknown as typeof fetch, sleep: async () => {} });
        const read = await offline.request('GET', '/words').catch(error => error);
        expect(read).toMatchObject({ code: 'NETWORK_ERROR' }); expect(read.message).not.toContain('保留');
        const local = await store(); await local.savePending(pending(FIRST));
        const write = await sendPending(offline, local, pending(FIRST), USER).catch(error => error);
        expect(write).toMatchObject({ code: 'NETWORK_ERROR', requestId: FIRST }); expect(write.message).toContain('已保留');
        expect(await local.pending()).toHaveLength(1);
    });

    test('discard 不会只删一条却报告成功，也不会声称删除了不存在的请求', async () => {
        const local = await store(); await local.savePending(pending(FIRST)); await local.savePending(pending(SECOND));
        expect(await cli(local.directory, 'discard', FIRST, SECOND)).toMatchObject({ code: 1, err: { code: 'INVALID_ARGUMENT' } });
        expect(await local.pending()).toHaveLength(2);
        expect(await cli(local.directory, 'discard', FIRST)).toMatchObject({ code: 0, out: { data: { discarded: FIRST } } });
        expect(await cli(local.directory, 'discard', FIRST)).toMatchObject({ code: 1, err: { code: 'NOT_FOUND' } });
        expect((await local.pending()).map(request => request.id)).toEqual([SECOND]);
    });

    test('词不在会话中时给出可执行的下一步', async () => {
        const client = api(() => Response.json({ error: { code: 'word_not_in_session', message: 'internal' } }, { status: 400 }));
        const error = await client.request('POST', '/events', { id: FIRST }).catch(reason => reason);
        expect(error).toMatchObject({ code: 'word_not_in_session', status: 400 }); expect(error.message).toContain('去掉 session_id');
    });
});
