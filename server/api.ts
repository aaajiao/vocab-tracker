import type { SupabaseClient } from '@supabase/supabase-js';
import { getServiceClient } from './client.js';
import { authenticate, newToken, requireScope, requireSession, TOKEN_COLUMNS, type Identity } from './auth.js';
import { ApiError, DEFAULT_PREFERENCES, calendarDate, choice, createdTimestamp, dbError, integer, invalid, jsonBody, keys, sentenceAnnotations, str, strings, timezone, tokenScopes, uuid, validateEvent, validateSentenceEvent } from './validation.js';
import { listSentenceReviews, recordSentenceEvent } from './sentenceReview.js';
import { MAX_EPISODES, currentStory, markEpisodeRead, saveEpisode, saveNext, saveStory, toldStory, validateEpisode, validateNext, validateStory } from './story.js';

const WORD_COLUMNS = 'id,word,meaning,language,example,example_cn,category,date,created_at,etymology';
const SENTENCE_COLUMNS = 'id,sentence,sentence_cn,language,scene,source_type,source_words,keywords,grammar,created_at';
const SESSION_COLUMNS = 'id,language,mode,topic,word_ids,sentence_ids,target_minutes,status,summary,version,created_at,updated_at,completed_at';
const EVENT_COLUMNS = 'id,word_id,session_id,grade,source,practiced_at,timezone,answer,feedback,error_tags,hint_count,scheduling_applied,state_after,word_snapshot,created_at';

function publicData(data: unknown): unknown {
    if (Array.isArray(data)) return data.map(publicData);
    if (data && typeof data === 'object') return Object.fromEntries(Object.entries(data).filter(([key]) => !['token_hash', 'request_payload', 'initial_payload', 'user_id'].includes(key)).map(([key, value]) => [key, publicData(value)]));
    return data;
}
function result(data: unknown, meta?: Record<string, unknown>, status = 200) { return Response.json({ data: publicData(data), ...(meta ? { meta } : {}) }, { status }); }
function page(data: unknown[], limit: number, offset: number) { return result(data.slice(0, limit), { has_more: data.length > limit, next_offset: data.length > limit ? offset + limit : null }); }
// 先按 LIKE 转义，再按 PostgREST 的双引号规则转义一次；星号在 PostgREST 里总是通配符且无法转义，退而匹配任意单个字符。
function searchPattern(query: string) {
    const like = query.replace(/[\\%_]/g, '\\$&').replace(/\*/g, '_');
    return `"%${like.replace(/[\\"]/g, '\\$&')}%"`;
}
/** 只取请求里给出的字段并逐个校验：没给的保持原值，不会被旧页面里的内容盖掉。 */
function given(body: Record<string, unknown>, checks: Record<string, (value: unknown) => unknown>): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    for (const [key, check] of Object.entries(checks)) if (body[key] !== undefined) patch[key] = check(body[key]);
    if (!Object.keys(patch).length) invalid('请提供需要修改的内容');
    return patch;
}
/** 改写法不能撞上另一个词。与新增用同一条规则：同一语言，忽略大小写和首尾空格。 */
async function rejectDuplicateWord(db: SupabaseClient, userId: string, id: string, word: string) {
    const current = await db.from('words').select('language').eq('id', id).eq('user_id', userId).maybeSingle();
    dbError(current.error); if (!current.data) throw new ApiError(404, 'not_found', '词汇不存在或已删除');
    // PostgREST 把 * 也当通配符，换成匹配单个字符的 _；多匹配到的由下面逐字比较排除。
    const { data, error } = await db.from('words').select('id,word').eq('user_id', userId).eq('language', current.data.language)
        .neq('id', id).ilike('word', word.replace(/[\\%_]/g, '\\$&').replace(/\*/g, '_'));
    dbError(error);
    const same = (text: string) => text.trim().toLowerCase();
    if ((data || []).some(row => same(row.word) === same(word))) throw new ApiError(409, 'duplicate_word', '生词本里已经有这个词');
}
/** 另一台设备已经收藏过同一句时返回那一条，不再存第二份。这个编号本身已有记录时，按重发的规则处理。 */
async function sameSentence(db: SupabaseClient, userId: string, { id, sentence, language }: { id: string; sentence: string; language: string }) {
    // 原文放在查询地址里，太长的不查，照常保存。
    if (sentence.length > 500) return undefined;
    const { data, error } = await db.from('saved_sentences').select(SENTENCE_COLUMNS).eq('user_id', userId).eq('language', language).eq('sentence', sentence).order('created_at').limit(10);
    dbError(error);
    const existing = data?.some(row => row.id === id) ? undefined : data?.[0];
    if (existing) {
        // 记下这个编号已经处理过：原来那句以后删掉了，迟到的重发也不会把它存回来。
        const receipt = await db.from('sentence_write_requests').upsert({ id, user_id: userId, request_payload: { id, duplicate_of: existing.id } }, { onConflict: 'id', ignoreDuplicates: true });
        dbError(receipt.error);
    }
    return existing;
}
async function rpc(db: SupabaseClient, name: string, userId: string, args: Record<string, unknown>) { const { data, error } = await db.rpc(name, { p_user_id: userId, ...args }); dbError(error); return data; }
async function savedPreferences(db: SupabaseClient, userId: string) {
    const { data, error } = await db.from('learning_preferences').select('language,timezone,session_size,duration_minutes,correction_style,interests').eq('user_id', userId).maybeSingle();
    dbError(error); return data;
}
// 明确指定的时区优先，其次是保存过的学习时区；都没有时按调用方设备的日期，而不是把所有人都算到柏林的“今天”。
function reviewZone(params: URLSearchParams, saved: { timezone?: string } | null) {
    return timezone(params.get('timezone') || saved?.timezone || params.get('device_zone') || DEFAULT_PREFERENCES.timezone);
}
async function preferences(db: SupabaseClient, userId: string) { return await savedPreferences(db, userId) || { ...DEFAULT_PREFERENCES }; }

export async function route(request: Request, db: SupabaseClient, identity: Identity): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/v1\/?/, '').replace(/\/$/, '');
    const method = request.method.toUpperCase();
    const params = url.searchParams;
    const limit = integer(params.get('limit'), 'limit', 1, 100, path === 'practice-materials' ? 10 : 20);
    const offset = integer(params.get('offset'), 'offset', 0, 100_000, 0);
    const userId = identity.userId;
    const read = () => requireScope(identity, 'vocabulary:read');
    const write = () => requireScope(identity, 'practice:write');

    if (path === 'me' && method === 'GET') { read(); return result({ id: userId, email: identity.email, scopes: identity.scopes, preferences: await preferences(db, userId) }); }
    if (path === 'tokens' || path.startsWith('tokens/')) {
        requireSession(identity);
        if (path === 'tokens' && method === 'GET') {
            const { data, error } = await db.from('api_access_tokens').select(TOKEN_COLUMNS).eq('user_id', userId).order('created_at', { ascending: false }).order('id').range(offset, offset + limit);
            dbError(error); return page(data || [], limit, offset);
        }
        if (path === 'tokens' && method === 'POST') {
            const body = await jsonBody(request); keys(body, ['name', 'scopes', 'expires_in_days']);
            const scopes = tokenScopes(body.scopes);
            const token = newToken();
            const { data, error } = await db.from('api_access_tokens').insert({ id: token.id, user_id: userId, name: str(body.name, 'name', 80), prefix: token.prefix, token_hash: token.hash, scopes, expires_at: new Date(Date.now() + integer(body.expires_in_days, 'expires_in_days', 1, 365, 90) * 86400_000).toISOString() }).select(TOKEN_COLUMNS).single();
            dbError(error); return result({ token: data, access_token: token.raw }, undefined, 201);
        }
        if (/^tokens\/[^/]+$/.test(path) && method === 'PATCH') {
            const body = await jsonBody(request); keys(body, ['scopes']);
            const scopes = tokenScopes(body.scopes);
            const { data, error } = await db.from('api_access_tokens').update({ scopes })
                .eq('id', uuid(path.split('/')[1])).eq('user_id', userId)
                .is('revoked_at', null).gt('expires_at', new Date().toISOString()).select(TOKEN_COLUMNS).maybeSingle();
            dbError(error); if (!data) throw new ApiError(404, 'not_found', '连接不存在、已撤销或已过期');
            return result(data);
        }
        if (/^tokens\/[^/]+$/.test(path) && method === 'DELETE') {
            const { data, error } = await db.from('api_access_tokens').update({ revoked_at: new Date().toISOString() }).eq('id', uuid(path.split('/')[1])).eq('user_id', userId).select('id').maybeSingle();
            dbError(error); if (!data) throw new ApiError(404, 'not_found', '连接不存在'); return result({ revoked: true, id: data.id });
        }
    }
    if (path === 'words' && method === 'GET') {
        read(); let query = db.from('words').select(WORD_COLUMNS).eq('user_id', userId);
        if (params.has('language')) query = query.eq('language', choice(params.get('language'), 'language', ['en', 'de']));
        if (params.has('category')) query = query.eq('category', choice(params.get('category'), 'category', ['daily', 'professional', 'formal', '']));
        if (params.has('q')) { const pattern = searchPattern(str(params.get('q'), 'q', 150)); query = query.or(`word.ilike.${pattern},meaning.ilike.${pattern}`); }
        if (params.has('ids')) { const ids = str(params.get('ids'), 'ids', 3700).split(',').map(v => uuid(v)); if (ids.length > 100) invalid('一次最多查询 100 个词'); query = query.in('id', ids); }
        for (const name of ['since', 'until']) if (params.has(name)) { const date = calendarDate(params.get(name)); query = name === 'since' ? query.gte('date', date) : query.lte('date', date); }
        const { data, error } = await query.order('created_at', { ascending: false }).order('id').range(offset, offset + limit);
        dbError(error); return page(data || [], limit, offset);
    }
    if (path === 'words' && method === 'POST') {
        requireScope(identity, 'vocabulary:write'); const body = await jsonBody(request);
        keys(body, ['id', 'word', 'meaning', 'language', 'example', 'example_cn', 'category', 'date', 'etymology']);
        const word = {
            id: uuid(body.id), word: str(body.word, 'word', 200), meaning: str(body.meaning, 'meaning', 4000),
            language: choice(body.language, 'language', ['en', 'de']), example: str(body.example, 'example', 4000, true),
            example_cn: str(body.example_cn, 'example_cn', 4000, true),
            category: choice(body.category ?? '', 'category', ['daily', 'professional', 'formal', '']),
            etymology: str(body.etymology, 'etymology', 8000, true),
            ...(body.date === undefined || body.date === null ? {} : { date: calendarDate(body.date) }),
        };
        const data = await rpc(db, 'learning_save_word', userId, { p_word: word });
        return result(data.word, { created: data.created, duplicate: data.duplicate, replayed: data.replayed });
    }
    if (path === 'practice-materials' && method === 'GET') {
        read(); if (offset !== 0) invalid('混合练习自动选取一组材料，不支持分页偏移');
        const saved = await savedPreferences(db, userId);
        const data = await rpc(db, 'learning_get_practice_materials', userId, {
            p_language: params.has('language') ? choice(params.get('language'), 'language', ['en', 'de']) : null,
            p_timezone: reviewZone(params, saved), p_limit: limit,
        });
        return result(data.data, data.meta);
    }
    if (/^(words|sentences)\/[^/]+$/.test(path) && (method === 'DELETE' || method === 'PATCH')) {
        // 网页编辑使用登录会话；新增权限不扩大为外部连接的删除权限。
        requireSession(identity);
        const [kind, rawId] = path.split('/');
        const id = uuid(rawId);
        if (method === 'DELETE') {
            const { error } = await db.from(kind === 'words' ? 'words' : 'saved_sentences').delete().eq('id', id).eq('user_id', userId);
            dbError(error); return result({ id, deleted: true });
        }
        const body = await jsonBody(request);
        if (kind === 'words') {
            keys(body, ['word', 'meaning', 'example', 'example_cn', 'category', 'etymology']);
            const patch = given(body, {
                word: value => str(value, 'word', 200), meaning: value => str(value, 'meaning', 4000),
                example: value => str(value, 'example', 4000, true), example_cn: value => str(value, 'example_cn', 4000, true),
                category: value => choice(value, 'category', ['daily', 'professional', 'formal', '']), etymology: value => str(value, 'etymology', 8000, true),
            });
            if (typeof patch.word === 'string') await rejectDuplicateWord(db, userId, id, patch.word);
            const { data, error } = await db.from('words').update(patch).eq('id', id).eq('user_id', userId).select(WORD_COLUMNS).maybeSingle();
            if (error?.code === '23505') throw new ApiError(409, 'duplicate_word', '生词本里已经有这个词');
            dbError(error); if (!data) throw new ApiError(404, 'not_found', '词汇不存在或已删除');
            return result(data);
        }
        keys(body, ['sentence', 'sentence_cn', 'source_words', 'keywords', 'grammar']);
        const patch = given(body, {
            sentence: value => str(value, 'sentence', 4000), sentence_cn: value => str(value, 'sentence_cn', 4000, true),
            source_words: value => strings(value, 'source_words', 50, 200),
            keywords: value => sentenceAnnotations(value, 'keywords'), grammar: value => sentenceAnnotations(value, 'grammar'),
        });
        const { data, error } = await db.from('saved_sentences').update(patch).eq('id', id).eq('user_id', userId).select(SENTENCE_COLUMNS).maybeSingle();
        dbError(error); if (!data) throw new ApiError(404, 'not_found', '句子不存在或已删除');
        return result(data);
    }
    if (path === 'sentences' && method === 'GET') {
        read(); let query = db.from('saved_sentences').select(SENTENCE_COLUMNS).eq('user_id', userId);
        if (params.has('language')) query = query.eq('language', choice(params.get('language'), 'language', ['en', 'de']));
        if (params.has('q')) { const pattern = searchPattern(str(params.get('q'), 'q', 150)); query = query.or(`sentence.ilike.${pattern},sentence_cn.ilike.${pattern}`); }
        const { data, error } = await query.order('created_at', { ascending: false }).order('id').range(offset, offset + limit);
        dbError(error); return page(data || [], limit, offset);
    }
    if (path === 'sentences' && method === 'POST') {
        requireScope(identity, 'sentences:write'); const body = await jsonBody(request);
        keys(body, ['id', 'sentence', 'sentence_cn', 'language', 'scene', 'source_words', 'source_type', 'keywords', 'grammar', 'created_at']);
        const sentence = { id: uuid(body.id), sentence: str(body.sentence, 'sentence', 4000), sentence_cn: str(body.sentence_cn, 'sentence_cn', 4000, true), language: choice(body.language, 'language', ['en', 'de']), scene: str(body.scene, 'scene', 100, true), source_words: strings(body.source_words ?? [], 'source_words', 50, 200),
            source_type: choice(body.source_type, 'source_type', ['word', 'combined', 'input'], 'combined'),
            keywords: sentenceAnnotations(body.keywords, 'keywords'), grammar: sentenceAnnotations(body.grammar, 'grammar'),
            ...(body.created_at === undefined ? {} : { created_at: createdTimestamp(body.created_at) }) };
        const existing = await sameSentence(db, userId, sentence);
        return result(existing || await rpc(db, 'learning_save_sentence', userId, { p_sentence: sentence }), { duplicate: Boolean(existing) });
    }
    if (path === 'review' && method === 'GET') {
        read(); const saved = await savedPreferences(db, userId);
        const zone = reviewZone(params, saved);
        const data = await rpc(db, 'learning_get_review', userId, { p_language: params.has('language') ? choice(params.get('language'), 'language', ['en', 'de']) : null, p_mode: choice(params.get('mode') ?? undefined, 'mode', ['due', 'ahead', 'all'], 'due'), p_timezone: zone, p_limit: limit, p_offset: offset });
        return result(data.data, { ...data.meta, timezone: zone });
    }
    if (path === 'sentence-review' && method === 'GET') {
        // 整句复习目前只供网页使用，外部连接的接口约定不变。
        requireSession(identity);
        const { states, hasMore } = await listSentenceReviews(db, userId, limit, offset);
        return result(states, { has_more: hasMore, next_offset: hasMore ? offset + limit : null });
    }
    if (path === 'stories' || path.startsWith('stories/')) {
        // 连载小故事只供网页使用。
        requireSession(identity);
        const [, storyId, kind, number] = path.split('/');
        if (path === 'stories' && method === 'GET') return result(await currentStory(db, userId));
        if (path === 'stories' && method === 'POST') return result(await saveStory(db, userId, validateStory(await jsonBody(request))));
        if (/^stories\/[^/]+$/.test(path) && method === 'GET') return result(await toldStory(db, userId, uuid(storyId)));
        if (/^stories\/[^/]+\/episodes$/.test(path) && method === 'POST') return result(await saveEpisode(db, userId, uuid(storyId), validateEpisode(await jsonBody(request))));
        if (/^stories\/[^/]+\/next$/.test(path) && method === 'POST') return result(await saveNext(db, userId, uuid(storyId), validateNext(await jsonBody(request))));
        if (kind === 'episodes' && /^stories\/[^/]+\/episodes\/\d+$/.test(path) && method === 'PATCH') {
            const body = await jsonBody(request); keys(body, ['read_on']);
            return result(await markEpisodeRead(db, userId, uuid(storyId), integer(number, 'number', 1, MAX_EPISODES), calendarDate(body.read_on)));
        }
    }
    if (path === 'preferences' && method === 'GET') { read(); return result(await preferences(db, userId)); }
    if (path === 'preferences' && method === 'PATCH') {
        write(); const body = await jsonBody(request); keys(body, Object.keys(DEFAULT_PREFERENCES));
        const patch: Record<string, unknown> = {};
        if (body.language !== undefined) patch.language = choice(body.language, 'language', ['en', 'de']);
        if (body.timezone !== undefined) patch.timezone = timezone(body.timezone);
        if (body.session_size !== undefined) patch.session_size = integer(body.session_size, 'session_size', 1, 50);
        if (body.duration_minutes !== undefined) patch.duration_minutes = integer(body.duration_minutes, 'duration_minutes', 1, 60);
        if (body.correction_style !== undefined) patch.correction_style = choice(body.correction_style, 'correction_style', ['after_answer', 'end_of_session']);
        if (body.interests !== undefined) patch.interests = strings(body.interests, 'interests', 20, 80);
        // 先保证默认行存在，再局部 UPDATE，避免并发 PATCH 覆盖未修改字段。
        const init = await db.from('learning_preferences').upsert({ user_id: userId }, { onConflict: 'user_id', ignoreDuplicates: true }); dbError(init.error);
        if (Object.keys(patch).length) { const update = await db.from('learning_preferences').update({ ...patch, updated_at: new Date().toISOString() }).eq('user_id', userId); dbError(update.error); }
        return result(await preferences(db, userId));
    }
    if (path === 'sessions' && method === 'GET') {
        read(); let query = db.from('practice_sessions').select(SESSION_COLUMNS).eq('user_id', userId);
        if (params.has('status')) query = query.eq('status', choice(params.get('status'), 'status', ['active', 'completed', 'abandoned']));
        const { data, error } = await query.order('created_at', { ascending: false }).order('id').range(offset, offset + limit); dbError(error); return page(data || [], limit, offset);
    }
    if (path === 'sessions' && method === 'POST') {
        write(); const body = await jsonBody(request); keys(body, ['id', 'language', 'mode', 'topic', 'word_ids', 'sentence_ids', 'target_minutes']);
        const wordIds = strings(body.word_ids ?? [], 'word_ids', 100, 36).map(v => uuid(v, 'word_ids'));
        const sentenceIds = strings(body.sentence_ids ?? [], 'sentence_ids', 100, 36).map(v => uuid(v, 'sentence_ids'));
        if (wordIds.length + sentenceIds.length < 1 || wordIds.length + sentenceIds.length > 100
            || new Set(wordIds).size !== wordIds.length || new Set(sentenceIds).size !== sentenceIds.length) invalid('会话需包含 1–100 项不重复的词汇或句子');
        return result(await rpc(db, 'learning_create_session', userId, { p_session: { id: uuid(body.id), language: choice(body.language, 'language', ['en', 'de', 'mixed']), mode: choice(body.mode, 'mode', ['conversation', 'recall', 'cloze']), topic: str(body.topic, 'topic', 200, true), word_ids: wordIds, sentence_ids: sentenceIds, target_minutes: integer(body.target_minutes, 'target_minutes', 1, 60, 10) } }));
    }
    if (/^sessions\/[^/]+$/.test(path)) {
        const id = uuid(path.split('/')[1]);
        if (method === 'GET') {
            read(); const { data, error } = await db.from('practice_sessions').select(SESSION_COLUMNS).eq('id', id).eq('user_id', userId).maybeSingle(); dbError(error);
            if (!data) throw new ApiError(404, 'not_found', '练习不存在');
            const events = await db.from('review_events').select(EVENT_COLUMNS, { count: 'exact' }).eq('session_id', id).eq('user_id', userId).order('practiced_at').order('id').limit(1000); dbError(events.error);
            return result({ session: data, events: events.data || [] }, { events_truncated: (events.count || 0) > (events.data?.length || 0) });
        }
        if (method === 'PATCH') {
            write(); const body = await jsonBody(request); keys(body, ['status', 'summary', 'expected_version']);
            const patch: Record<string, unknown> = { expected_version: integer(body.expected_version, 'expected_version', 1, 2147483647) };
            if (body.status !== undefined) patch.status = choice(body.status, 'status', ['active', 'completed', 'abandoned']);
            if (body.summary !== undefined) patch.summary = str(body.summary, 'summary', 8000, true);
            return result(await rpc(db, 'learning_update_session', userId, { p_session_id: id, p_patch: patch }));
        }
    }
    if (path === 'events' && method === 'GET') {
        read(); let query = db.from('review_events').select(EVENT_COLUMNS).eq('user_id', userId);
        if (params.has('word_id')) query = query.eq('word_id', uuid(params.get('word_id'), 'word_id'));
        if (params.has('session_id')) query = query.eq('session_id', uuid(params.get('session_id'), 'session_id'));
        const { data, error } = await query.order('practiced_at', { ascending: false }).order('id').range(offset, offset + limit); dbError(error); return page(data || [], limit, offset);
    }
    if (path === 'events' && method === 'POST') {
        write(); const payload = await jsonBody(request);
        if (payload.kind !== undefined) {
            requireSession(identity);
            return result(await recordSentenceEvent(db, userId, validateSentenceEvent(payload)));
        }
        const body = validateEvent(payload);
        if (identity.kind === 'token' && body.source !== 'codex') invalid('外部连接的练习来源必须为 codex');
        return result(await rpc(db, 'learning_record_event', userId, { p_event: body }));
    }
    throw new ApiError(404, 'not_found', '接口不存在或不支持此方法');
}

export function createHandler(getDb: () => SupabaseClient = getServiceClient) {
    return async (request: Request): Promise<Response> => {
        let response: Response;
        try {
            const url = new URL(request.url);
            if (!url.pathname.startsWith('/api/v1/')) throw new ApiError(404, 'not_found', '接口不存在');
            if (request.method === 'OPTIONS') return new Response(null, { status: 405 });
            const db = getDb();
            const identity = await authenticate(request, db);
            response = await route(request, db, identity);
        } catch (error) {
            const safe = error instanceof ApiError ? error : new ApiError(500, 'internal_error', '请求未能完成，请稍后再试');
            response = Response.json({ error: { code: safe.code, message: safe.message } }, { status: safe.status });
            if (safe.status === 401) response.headers.set('WWW-Authenticate', 'Bearer');
        }
        response.headers.set('Cache-Control', 'private, no-store');
        response.headers.set('Vary', 'Authorization');
        response.headers.set('X-Content-Type-Options', 'nosniff');
        return response;
    };
}
export const handleRequest = createHandler();
