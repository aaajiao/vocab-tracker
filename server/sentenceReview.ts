import type { SupabaseClient } from '@supabase/supabase-js';
import { applyGrade, initReviewState, type ReviewGrade } from '../src/services/srs.js';
import { ApiError, dbError, type SentenceEvent } from './validation.js';

const EVENT_COLUMNS = 'id,sentence_id,grade,practiced_at,timezone,created_at';
const EVENT_PAGE = 1000;
interface SentenceRow { id: string; created_at: string }
interface SentenceEventRow { id: string; sentence_id: string; grade: ReviewGrade; practiced_at: string; timezone: string; created_at: string }
/** 与单词的复习状态同形，word_id 是句子编号，浏览器可以共用同一套缓存。 */
export interface SentenceReviewState {
    word_id: string; due: string; interval_days: number; ease: number; reps: number; lapses: number;
    last_reviewed_at: string | null; updated_at: string;
}

function localDay(iso: string, zone: string): string { return new Date(iso).toLocaleDateString('sv-SE', { timeZone: zone }); }

/**
 * 由作答记录直接算出句子的排期，不另存一份状态。
 * 按作答时间重算，离线设备晚到的记录会落在它原本的位置；同一天只有第一次作答计入，后面的都是看过答案之后的重复。
 */
export function sentenceReviewState(sentence: SentenceRow, events: SentenceEventRow[]): SentenceReviewState {
    const createdDay = localDay(sentence.created_at, 'UTC');
    let state = { ...initReviewState(sentence.id, createdDay, sentence.created_at), due: createdDay };
    let updatedAt = sentence.created_at;
    let lastDay = '';
    const ordered = events.slice().sort((a, b) => Date.parse(a.practiced_at) - Date.parse(b.practiced_at) || a.id.localeCompare(b.id));
    for (const event of ordered) {
        if (Date.parse(event.created_at) > Date.parse(updatedAt)) updatedAt = event.created_at;
        const day = localDay(event.practiced_at, event.timezone);
        if (day <= lastDay) continue;
        state = applyGrade(state, event.grade, day, event.practiced_at);
        lastDay = day;
    }
    return { word_id: sentence.id, due: state.due, interval_days: state.intervalDays, ease: state.ease, reps: state.reps, lapses: state.lapses,
        last_reviewed_at: state.lastReviewedAt, updated_at: updatedAt };
}

async function sentenceEvents(db: SupabaseClient, userId: string, sentenceIds: string[]): Promise<SentenceEventRow[]> {
    const events: SentenceEventRow[] = [];
    for (let from = 0; ; from += EVENT_PAGE) {
        const { data, error } = await db.from('sentence_review_events').select(EVENT_COLUMNS).eq('user_id', userId).in('sentence_id', sentenceIds)
            .order('practiced_at').order('id').range(from, from + EVENT_PAGE - 1);
        dbError(error);
        const rows = (data || []) as SentenceEventRow[];
        events.push(...rows);
        // PostgREST 单次最多返回 1000 行，取满就继续，不能把截断的记录当成全部。
        if (rows.length < EVENT_PAGE) return events;
    }
}

export async function listSentenceReviews(db: SupabaseClient, userId: string, limit: number, offset: number): Promise<{ states: SentenceReviewState[]; hasMore: boolean }> {
    const { data, error } = await db.from('saved_sentences').select('id,created_at').eq('user_id', userId)
        .order('created_at', { ascending: false }).order('id').range(offset, offset + limit);
    dbError(error);
    const rows = (data || []) as SentenceRow[];
    const sentences = rows.slice(0, limit);
    const events = new Map<string, SentenceEventRow[]>(sentences.map((sentence) => [sentence.id, []]));
    if (sentences.length) for (const event of await sentenceEvents(db, userId, sentences.map((sentence) => sentence.id))) events.get(event.sentence_id)?.push(event);
    return { states: sentences.map((sentence) => sentenceReviewState(sentence, events.get(sentence.id) || [])), hasMore: rows.length > limit };
}

/** 只追加、不修改：同一编号重发返回原结果，内容不同则拒绝。 */
export async function recordSentenceEvent(db: SupabaseClient, userId: string, event: SentenceEvent) {
    const { data: sentence, error } = await db.from('saved_sentences').select('id,created_at').eq('id', event.sentence_id).eq('user_id', userId).maybeSingle();
    dbError(error);
    if (!sentence) throw new ApiError(404, 'not_found', '句子不存在或已删除');
    const inserted = await db.from('sentence_review_events').insert({ ...event, user_id: userId });
    let replayed = false;
    if (inserted.error?.code === '23505') {
        const existing = await db.from('sentence_review_events').select(EVENT_COLUMNS).eq('id', event.id).eq('user_id', userId).maybeSingle();
        dbError(existing.error);
        const saved = existing.data as SentenceEventRow | null;
        if (!saved || saved.sentence_id !== event.sentence_id || saved.grade !== event.grade || saved.timezone !== event.timezone
            || Date.parse(saved.practiced_at) !== Date.parse(event.practiced_at)) throw new ApiError(409, 'conflict', '此作答编号已用于其他内容，请重新读取后处理');
        replayed = true;
    } else dbError(inserted.error);
    const state = sentenceReviewState(sentence as SentenceRow, await sentenceEvents(db, userId, [event.sentence_id]));
    return { event: { id: event.id, word_id: event.sentence_id, kind: 'sentence', grade: event.grade, source: 'web', practiced_at: event.practiced_at, timezone: event.timezone }, state, replayed };
}
