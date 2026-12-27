// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { createHandler } from './api';

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const STORY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WORD = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const uuid = (n: number) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`;
const PAT = 'vt_' + 'a'.repeat(43);
type Row = Record<string, unknown>;

describe('连载小故事接口', () => {
    let tables: Record<string, Row[]>;
    let missing: boolean;
    let clock: number;
    let handler: ReturnType<typeof createHandler>;
    beforeEach(() => {
        clock = Date.parse('2027-01-01T00:00:00Z'); missing = false; vi.useFakeTimers({ now: new Date('2027-01-03T09:00:00Z'), toFake: ['Date'] });
        tables = { stories: [], story_episodes: [] };
        const primary: Record<string, string[]> = { stories: ['id'], story_episodes: ['story_id', 'number'] };
        const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
        // 只模拟用到的 PostgREST 行为：等值与 is.null 过滤、排序、数量上限、主键冲突时忽略
        const db = createClient('https://test.supabase.co', 'server-only-test-key', {
            auth: { persistSession: false, autoRefreshToken: false },
            global: { fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = new URL(String(input));
                if (url.pathname === '/auth/v1/user') return json({ id: USER, email: 'learner@example.test' });
                const table = url.pathname.split('/').pop()!;
                if (table === 'api_access_tokens') return json({ id: uuid(99), user_id: USER, scopes: ['vocabulary:read', 'practice:write'], expires_at: '2099-01-01T00:00:00Z', revoked_at: null });
                if (missing) return json({ code: 'PGRST205', message: `Could not find the table 'public.${table}'` }, 404);
                if (init?.method === 'POST') {
                    const row = JSON.parse(String(init.body)) as Row;
                    expect(new Headers(init.headers).get('prefer')).toContain('resolution=ignore-duplicates');
                    if (!tables[table].some((item) => primary[table].every((key) => item[key] === row[key]))) tables[table].push({ read_on: null, created_at: new Date(clock += 1000).toISOString(), ...row });
                    return new Response(null, { status: 201 });
                }
                let rows = tables[table].slice();
                for (const [key, value] of url.searchParams) {
                    if (value.startsWith('eq.')) rows = rows.filter((row) => String(row[key]) === value.slice(3));
                    if (value.startsWith('neq.')) rows = rows.filter((row) => String(row[key]) !== value.slice(4));
                    if (value === 'is.null') rows = rows.filter((row) => row[key] === null);
                    if (value === 'not.is.null') rows = rows.filter((row) => row[key] !== null);
                }
                if (init?.method === 'PATCH') { rows.forEach((row) => Object.assign(row, JSON.parse(String(init.body)))); return new Response(null, { status: 204 }); }
                for (const order of (url.searchParams.get('order') || '').split(',').filter(Boolean).reverse()) {
                    const [key, direction] = order.split('.');
                    rows.sort((a, b) => (a[key]! < b[key]! ? -1 : a[key]! > b[key]! ? 1 : 0) * (direction === 'desc' ? -1 : 1));
                }
                rows = rows.slice(0, Number(url.searchParams.get('limit') || 1000)).map((row) => Object.fromEntries(url.searchParams.get('select')!.split(',').map((key) => [key, row[key]])));
                return json(new Headers(init?.headers).get('accept')?.includes('pgrst.object') ? rows[0] ?? null : rows);
            }) as typeof fetch },
        });
        handler = createHandler(() => db);
    });
    afterEach(() => { vi.useRealTimers(); });
    const call = async (path: string, method = 'GET', body?: unknown, bearer = 'session-jwt') => {
        const response = await handler(new Request(`https://vocab.example/api/v1/${path}`, { method, headers: { Authorization: `Bearer ${bearer}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }));
        return { status: response.status, ...await response.json() as { data: any; error?: any } };
    };
    const script = { tease: '邻居的猫每天上班。', narrator: 'I', setting: 'Berlin', cast: ['Milo: a cat'], truth: 'It is a debt.', beats: ['One.', 'Two.'] };
    const story = (overrides: Row = {}) => ({ id: STORY, key: 'cat', title: '猫的工资', script, after: null, ...overrides });
    const episode = (overrides: Row = {}) => ({ number: 1, language: 'de', content: { title: '早晨', sentences: [{ text: 'Der Kater geht zur Arbeit.', cn: '猫去上班。' }], gaps: [{ wordId: WORD, word: 'Arbeit', sentence: 0, parts: ['Arbeit'], cn: '工作' }] }, ...overrides });

    it('选故事、存一集、记下读完，再读出来是同一份', async () => {
        expect((await call('stories')).data).toEqual({ story: null, past: [], last_read_on: null, next: null });
        expect(await call('stories', 'POST', story())).toMatchObject({ status: 200, data: { id: STORY, key: 'cat', script } });
        expect(await call(`stories/${STORY}/episodes`, 'POST', episode())).toMatchObject({ status: 200, data: { number: 1, read_on: null } });
        expect((await call(`stories/${STORY}/episodes/1`, 'PATCH', { read_on: '2027-01-02' })).data.read_on).toBe('2027-01-02');
        // 另一台设备晚一天才联网：保留第一次读完的日期
        expect((await call(`stories/${STORY}/episodes/1`, 'PATCH', { read_on: '2027-01-03' })).data.read_on).toBe('2027-01-02');
        const current = await call('stories');
        expect(current.data).toMatchObject({ story: { id: STORY, title: '猫的工资', episodes: [{ number: 1, language: 'de', content: episode().content, read_on: '2027-01-02' }] }, past: [] });
        expect(JSON.stringify(current)).not.toContain(USER);
    });
    it('点词看的释义跟着一集存下来；读过的故事能单独取，没读的几集不给', async () => {
        const gloss = [[{ parts: ['geht'], base: 'gehen', cn: '去' }, { parts: ['zur'], base: 'zu', cn: '到', small: true }]], content = { ...episode().content, gloss };
        await call('stories', 'POST', story());
        expect((await call(`stories/${STORY}/episodes`, 'POST', episode({ content }))).data.content).toEqual(content); await call(`stories/${STORY}/episodes`, 'POST', episode({ number: 2 }));
        for (const wrong of [[], [gloss[0], []], [[{ ...gloss[0][0], cn: '' }]], [[{ ...gloss[0][0], small: false }]], [[{ ...gloss[0][0], extra: 1 }]]]) expect((await call(`stories/${STORY}/episodes`, 'POST', episode({ number: 3, content: { ...content, gloss: wrong } }))).status).toBe(400);
        await call(`stories/${STORY}/episodes/1`, 'PATCH', { read_on: '2027-01-02' });
        const told = await call(`stories/${STORY}`); expect(told.data).toMatchObject({ id: STORY, title: '猫的工资', script, episodes: [{ number: 1, content, read_on: '2027-01-02' }] }); expect(told.data.episodes).toHaveLength(1);
        expect((await call(`stories/${uuid(9)}`)).status).toBe(404); expect((await call('stories/x')).status).toBe(400);
    });
    it('两台设备写了同一集时，后到的拿回先到的那一份', async () => {
        await call('stories', 'POST', story());
        await call(`stories/${STORY}/episodes`, 'POST', episode());
        const second = await call(`stories/${STORY}/episodes`, 'POST', episode({ language: 'en', content: { ...episode().content, title: '后到的' } }));
        expect(second.data).toMatchObject({ language: 'de', content: { title: '早晨' } });
        expect(tables.story_episodes).toHaveLength(1);
    });
    it('最近选的是当前故事，之前的只留名字；重发同一个故事不会变成新的', async () => {
        await call('stories', 'POST', story());
        await call(`stories/${STORY}/episodes`, 'POST', episode()); await call(`stories/${STORY}/episodes/1`, 'PATCH', { read_on: '2027-01-02' });
        await call('stories', 'POST', story({ id: uuid(2), key: 'key', title: '没读就换掉的', after: STORY }));
        // 回应丢了再发一次，还是同一个
        expect((await call('stories', 'POST', story({ id: uuid(2), key: 'key', title: '没读就换掉的', after: STORY }))).status).toBe(200);
        await call('stories', 'POST', story({ id: uuid(3), key: '', title: '机器人面包店', after: uuid(2) }));
        expect((await call('stories')).data).toMatchObject({ story: { id: uuid(3), key: '', episodes: [] }, past: [{ id: STORY, key: 'cat', title: '猫的工资', read: 1 }], last_read_on: '2027-01-02' });
        expect((await call('stories')).data.past).toHaveLength(1);
    });
    it('选的时候不知道别的设备已经换了故事：不接受，那边读到一半的还在', async () => {
        await call('stories', 'POST', story());
        for (const after of [null, uuid(9)]) expect(await call('stories', 'POST', story({ id: uuid(2), after }))).toMatchObject({ status: 409, error: { code: 'story_changed' } });
        expect((await call('stories')).data.story.id).toBe(STORY); expect(tables.stories).toHaveLength(1);
        // 已经被换掉的那个迟到了也不算
        await call('stories', 'POST', story({ id: uuid(2), after: STORY })); expect((await call('stories', 'POST', story())).status).toBe(409);
    });
    it('设备日期走快了时，读完的日期最晚只记到此刻最靠前的时区', async () => {
        await call('stories', 'POST', story()); await call(`stories/${STORY}/episodes`, 'POST', episode()); await call(`stories/${STORY}/episodes`, 'POST', episode({ number: 2 }));
        expect((await call(`stories/${STORY}/episodes/1`, 'PATCH', { read_on: '2031-05-01' })).data.read_on).toBe('2027-01-03');
        vi.setSystemTime(new Date('2027-01-03T11:00:00Z')); expect((await call(`stories/${STORY}/episodes/2`, 'PATCH', { read_on: '2027-01-04' })).data.read_on).toBe('2027-01-04');
    });
    it('讲完接着讲哪个：点的那句随时能改；不会被当成正在读的故事', async () => {
        const next = (body: unknown, id = STORY) => call(`stories/${id}/next`, 'POST', body);
        await call('stories', 'POST', story()); expect((await call('stories')).data.next).toBeNull();
        for (const pick of ['taxi', 'taxi', 'key', 'taxi', 'key']) { vi.advanceTimersByTime(1); expect((await next({ pick })).data).toEqual({ picked: pick }); }
        expect(tables.stories).toHaveLength(6); expect((await call('stories')).data).toMatchObject({ story: { id: STORY }, past: [], next: { picked: 'key' } });
        // 离线时早就点过的，晚传上来也盖不掉后点的；同一句又点了一次，按后一次算
        vi.advanceTimersByTime(10_000); expect((await next({ pick: 'taxi', ago: 60_000 })).data.picked).toBe('key'); expect((await next({ pick: 'key' })).data.picked).toBe('key');
        expect((await next({ pick: 'taxi', ago: 5_000 })).data.picked).toBe('key'); vi.advanceTimersByTime(1); expect((await next({ pick: 'taxi', ago: 0 })).data.picked).toBe('taxi'); vi.advanceTimersByTime(1); expect((await next({ pick: 'key' })).data.picked).toBe('key');
        expect(tables.stories.every(({ id, created_at }) => id === STORY || String(created_at).startsWith('1970-01-'))).toBe(true);
        // 换到下一个以后重新来过，以前那几行也不影响
        expect((await call('stories', 'POST', story({ id: uuid(2), key: 'key', after: STORY }))).status).toBe(200);
        expect((await call('stories')).data).toMatchObject({ story: { id: uuid(2) }, past: [], next: null });
        for (const wrong of [{}, { pick: '' }, { pick: 'x'.repeat(41) }, { pick: 'x', ago: '昨天' }, { pick: 'x', ago: -1 }, { pick: 'x', ago: 1e15 }, { pick: 'x', at: '2026-01-01T00:00:00Z' }, { pick: 'x', extra: 1 }]) expect((await next(wrong)).status).toBe(400);
        expect((await next({ pick: 'key' }, uuid(9))).status).toBe(404); expect((await call(`stories/${STORY}/next`, 'POST', { pick: 'key' }, PAT)).status).toBe(403);
        tables.stories.forEach((row) => { row.user_id = OTHER; }); expect((await next({ pick: 'key' })).status).toBe(404);
    });
    it('别人的故事不能读也不能写', async () => {
        await call('stories', 'POST', story());
        tables.stories[0].user_id = OTHER;
        expect((await call('stories')).data.story).toBeNull();
        expect((await call('stories', 'POST', story())).status).toBe(404);
        expect((await call(`stories/${STORY}/episodes`, 'POST', episode())).status).toBe(404);
        expect((await call(`stories/${STORY}/episodes/1`, 'PATCH', { read_on: '2027-01-02' })).status).toBe(404);
        expect(tables.story_episodes).toEqual([]);
    });
    it('只接受网页登录和约定的内容', async () => {
        for (const [path, method, body] of [['stories', 'GET', undefined], ['stories', 'POST', story()], [`stories/${STORY}/episodes`, 'POST', episode()], [`stories/${STORY}/episodes/1`, 'PATCH', { read_on: '2027-01-02' }]] as const) expect((await call(path, method, body, PAT)).status).toBe(403);
        await call('stories', 'POST', story());
        for (const change of [{ id: 'x' }, { title: '' }, { user_id: OTHER }, { after: 'x' }, { after: undefined }, { script: { ...script, beats: [] } }, { script: { ...script, extra: 1 } }, { script: { ...script, beats: Array(21).fill('x') } }]) expect((await call('stories', 'POST', story(change))).status).toBe(400);
        const content = episode().content;
        for (const change of [{ number: 0 }, { number: 21 }, { language: 'fr' }, { content: { ...content, sentences: [] } }, { content: { ...content, gaps: [{ ...content.gaps[0], sentence: 1 }] } }, { content: { ...content, gaps: [{ ...content.gaps[0], wordId: 'x' }] } }]) expect((await call(`stories/${STORY}/episodes`, 'POST', episode(change))).status).toBe(400);
        expect((await call(`stories/${STORY}/episodes/1`, 'PATCH', { read_on: 'gestern' })).status).toBe(400);
        expect((await call(`stories/${STORY}`, 'DELETE')).status).toBe(404);
        expect(tables.story_episodes).toEqual([]);
    });
    it('数据表还没建好时返回 503', async () => {
        missing = true;
        expect((await call('stories')).status).toBe(503);
        expect((await call('stories', 'POST', story())).status).toBe(503);
    });
});
