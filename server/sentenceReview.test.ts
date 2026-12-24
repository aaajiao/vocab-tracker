// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { createHandler } from './api';
import { sentenceReviewState } from './sentenceReview';
import type { ReviewGrade } from '../src/services/srs';

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SENTENCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const uuid = (n: number) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`;
const PAT = 'vt_' + 'a'.repeat(43);

describe('由作答记录计算句子排期', () => {
    const sentence = { id: SENTENCE, created_at: '2026-01-01T10:00:00Z' };
    const event = (n: number, grade: ReviewGrade, practiced_at: string, timezone = 'Europe/Berlin') => ({ id: uuid(n), sentence_id: SENTENCE, grade, practiced_at, timezone, created_at: `2026-02-01T00:00:0${n}Z` });

    it('没问过的句子有默认状态，更新时间就是收藏时间', () => {
        expect(sentenceReviewState(sentence, [])).toEqual({ word_id: SENTENCE, due: '2026-01-01', interval_days: 0, ease: 2.5, reps: 0, lapses: 0, last_reviewed_at: null, updated_at: sentence.created_at });
    });

    it('早上忘了、晚上想起来：无论哪条先到，都按早上那次算', () => {
        const morning = event(1, 'forgot', '2026-01-10T07:00:00Z'), evening = event(2, 'known', '2026-01-10T19:00:00Z');
        for (const events of [[morning, evening], [evening, morning]]) {
            expect(sentenceReviewState(sentence, events)).toMatchObject({ due: '2026-01-11', interval_days: 1, reps: 0, lapses: 1, last_reviewed_at: morning.practiced_at, updated_at: evening.created_at });
        }
    });

    it('离线设备晚到的记录落回原本的位置', () => {
        const first = event(1, 'known', '2026-01-10T07:00:00Z'), later = event(2, 'known', '2026-01-13T07:00:00Z');
        // 3 天，再 ceil(3 × 2.5) = 8 天
        expect(sentenceReviewState(sentence, [later, first])).toMatchObject({ due: '2026-01-21', interval_days: 8, reps: 2 });
        expect(sentenceReviewState(sentence, [later])).toMatchObject({ due: '2026-01-16', interval_days: 3, reps: 1 });
    });

    it('按作答时所在时区分天', () => {
        // 柏林已是 11 日，洛杉矶还是 10 日
        const times = ['2026-01-10T18:00:00Z', '2026-01-10T23:30:00Z'];
        expect(sentenceReviewState(sentence, times.map((time, i) => event(i + 1, 'known', time))).reps).toBe(2);
        expect(sentenceReviewState(sentence, times.map((time, i) => event(i + 1, 'known', time, 'America/Los_Angeles'))).reps).toBe(1);
        // 换了时区后日期倒退，也不会在同一天里算两次
        expect(sentenceReviewState(sentence, [event(1, 'known', times[1]), event(2, 'known', '2026-01-11T01:00:00Z', 'America/Los_Angeles')]).reps).toBe(1);
    });
});

describe('整句复习接口', () => {
    type Row = Record<string, unknown>;
    let tables: Record<string, Row[]>;
    let broken: boolean;
    let handler: ReturnType<typeof createHandler>;
    let clock: number;

    beforeEach(() => {
        clock = Date.parse('2026-02-01T00:00:00Z'); broken = false;
        tables = { saved_sentences: [{ id: SENTENCE, user_id: USER, created_at: '2026-01-01T10:00:00Z' }], sentence_review_events: [] };
        const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
        // 只模拟用到的 PostgREST 行为：等值与 in 过滤、排序、分页、主键冲突
        const db = createClient('https://test.supabase.co', 'server-only-test-key', {
            auth: { persistSession: false, autoRefreshToken: false },
            global: { fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = new URL(String(input));
                if (url.pathname === '/auth/v1/user') return json({ id: USER, email: 'learner@example.test' });
                const table = url.pathname.split('/').pop()!;
                if (table === 'api_access_tokens') return json({ id: uuid(99), user_id: USER, scopes: ['vocabulary:read', 'practice:write'], expires_at: '2099-01-01T00:00:00Z', revoked_at: null });
                if (broken && table === 'sentence_review_events') return json({ code: 'PGRST205', message: "Could not find the table 'public.sentence_review_events'" }, 404);
                if (init?.method === 'POST') {
                    const row = JSON.parse(String(init.body)) as Row;
                    if (tables[table].some((item) => item.id === row.id)) return json({ code: '23505', message: 'duplicate key' }, 409);
                    clock += 1000; tables[table].push({ ...row, created_at: new Date(clock).toISOString() });
                    return new Response(null, { status: 201 });
                }
                let rows = tables[table].slice();
                for (const [key, value] of url.searchParams) {
                    if (value.startsWith('eq.')) rows = rows.filter((row) => row[key] === value.slice(3));
                    if (value.startsWith('in.')) rows = rows.filter((row) => value.slice(4, -1).split(',').includes(String(row[key])));
                }
                for (const order of (url.searchParams.get('order') || '').split(',').filter(Boolean).reverse()) {
                    const [key, direction] = order.split('.');
                    rows.sort((a, b) => String(a[key]).localeCompare(String(b[key])) * (direction === 'desc' ? -1 : 1));
                }
                const offset = Number(url.searchParams.get('offset') || 0);
                rows = rows.slice(offset, offset + Math.min(1000, Number(url.searchParams.get('limit') || 1000)));
                return json(new Headers(init?.headers).get('accept')?.includes('pgrst.object') ? rows[0] ?? null : rows);
            }) as typeof fetch },
        });
        handler = createHandler(() => db);
    });
    const call = async (path: string, method = 'GET', body?: unknown, bearer = 'session-jwt') => {
        const response = await handler(new Request(`https://vocab.example/api/v1/${path}`, { method, headers: { Authorization: `Bearer ${bearer}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }));
        return { status: response.status, ...await response.json() as { data: any; meta?: any; error?: any } };
    };
    const answer = (overrides: Row = {}) => ({ id: uuid(1), word_id: SENTENCE, kind: 'sentence', grade: 'known', source: 'web', practiced_at: '2026-01-10T07:00:00.000Z', timezone: 'Europe/Berlin', ...overrides });

    it('记录作答并返回与单词同形的排期，重发同一条不重复计入', async () => {
        const first = await call('events', 'POST', answer());
        expect(first).toMatchObject({ status: 200, data: { replayed: false, event: { id: uuid(1), word_id: SENTENCE }, state: { word_id: SENTENCE, reps: 1, due: '2026-01-13' } } });
        expect(JSON.stringify(first)).not.toContain(USER);
        const again = await call('events', 'POST', answer());
        expect(again.data).toEqual({ ...first.data, replayed: true });
        expect(tables.sentence_review_events).toHaveLength(1);
        expect(tables.sentence_review_events[0]).toMatchObject({ user_id: USER, sentence_id: SENTENCE });
        expect(tables.sentence_review_events[0]).not.toHaveProperty('kind');
    });

    it('同一编号换了内容，或编号已被其他账号使用时拒绝', async () => {
        await call('events', 'POST', answer());
        for (const change of [{ grade: 'forgot' }, { practiced_at: '2026-01-10T08:00:00.000Z' }, { timezone: 'Asia/Shanghai' }]) expect(await call('events', 'POST', answer(change))).toMatchObject({ status: 409, error: { code: 'conflict' } });
        tables.sentence_review_events = [{ ...tables.sentence_review_events[0], user_id: OTHER }];
        expect((await call('events', 'POST', answer())).status).toBe(409);
    });

    it('句子已删除或属于他人时返回 404', async () => {
        tables.saved_sentences[0].user_id = OTHER;
        expect((await call('events', 'POST', answer())).status).toBe(404);
        expect(tables.sentence_review_events).toEqual([]);
        expect((await call('sentence-review')).data).toEqual([]);
    });

    it('只接受网页登录和约定的字段，单词作答不受影响', async () => {
        for (const change of [{ kind: 'word' }, { source: 'codex' }, { session_id: uuid(2) }, { answer: 'x' }, { grade: 'good' }, { timezone: 'Mars/Base' }]) expect((await call('events', 'POST', answer(change))).status).toBe(400);
        expect(await call('events', 'POST', answer({ practiced_at: new Date(Date.now() + 3_600_000).toISOString() }))).toMatchObject({ status: 400, error: { code: 'future_timestamp' } });
        expect((await call('events', 'POST', answer({ source: 'codex' }), PAT)).status).toBe(403);
        expect((await call('sentence-review', 'GET', undefined, PAT)).status).toBe(403);
        expect(tables.sentence_review_events).toEqual([]);
    });

    it('列出每个句子的排期并分页，记录超过一千条也不截断', async () => {
        tables.saved_sentences = Array.from({ length: 5 }, (_, i) => ({ id: uuid(100 + i), user_id: USER, created_at: `2026-01-0${i + 1}T00:00:00Z` }));
        tables.sentence_review_events = Array.from({ length: 2100 }, (_, i) => ({ id: uuid(1000 + i), user_id: USER, sentence_id: uuid(104), grade: 'fuzzy', timezone: 'UTC', created_at: '2026-02-01T00:00:00Z',
            practiced_at: new Date(Date.UTC(2020, 0, 1 + i)).toISOString() }));
        const page = await call('sentence-review?limit=3');
        expect(page.meta).toEqual({ has_more: true, next_offset: 3 });
        expect(page.data.map((state: Row) => [state.word_id, state.reps])).toEqual([[uuid(104), 2100], [uuid(103), 0], [uuid(102), 0]]);
        expect(await call('sentence-review?limit=3&offset=3')).toMatchObject({ meta: { has_more: false, next_offset: null }, data: [{ word_id: uuid(101) }, { word_id: uuid(100) }] });
    });

    it('数据表还没建好时返回 503，客户端会保留作答稍后重试', async () => {
        broken = true;
        expect((await call('events', 'POST', answer())).status).toBe(503);
        expect((await call('sentence-review')).status).toBe(503);
    });
});
