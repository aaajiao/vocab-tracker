import type { ReviewGrade, ReviewState } from './srs';
import { applyGrade, initReviewState } from './srs';
import { createConnection } from './indexedDb';
import { fromReviewRow, upsert as saveReviewState, remove as removeReviewState, type CachedReviewState } from './reviewCache';
import { learningRequest, LearningApiError, learningErrorMessage, type ApiReviewState, type PracticeEvent } from './learningApi';

const DB_NAME = 'vocab-tracker-review-events';
const STORE = 'events';

export interface ReviewEventInput {
    id: string;
    /** 练习对象的编号：单词，或 kind 为 sentence 时收藏的句子。 */
    word_id: string;
    /** 只有整句回忆带这个字段；不认识它的旧服务会明确拒绝，而不会当成单词处理。 */
    kind?: 'sentence';
    grade: ReviewGrade;
    source: 'web';
    practiced_at: string;
    timezone: string;
}
export interface QueuedReviewEvent {
    sequence: number;
    user_id: string;
    event: ReviewEventInput;
    status: 'pending' | 'acknowledged' | 'failed';
    accepted_state?: ApiReviewState | null;
    error?: string;
}
export interface ReviewSyncResult {
    synced: number;
    failed: number;
    deadLettered: number;
    errors: string[];
    pending: number;
}
/** 仍未确认的作答分两类：句子的服务出问题时，不应连带停住单词的排期刷新。 */
export interface UnsettledReviews { words: boolean; sentences: boolean }

const getDB = createConnection(DB_NAME, 1, database => {
    const store = database.createObjectStore(STORE, { keyPath: 'sequence', autoIncrement: true });
    store.createIndex('id', 'event.id', { unique: true });
    store.createIndex('user_id', 'user_id');
});
function done(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error || new Error('离线作答保存失败'));
        transaction.onabort = () => reject(transaction.error || new Error('离线作答保存已取消'));
    });
}

/** 成功仅在 IndexedDB 事务提交后返回；调用方此后才可推进卡片。 */
export async function enqueueReviewEvent(userId: string, event: ReviewEventInput): Promise<void> {
    if (!userId || !event.id || event.word_id.startsWith('temp_')) throw new Error('这张词卡尚未同步，请联网后再复习。');
    const db = await getDB();
    const transaction = db.transaction(STORE, 'readwrite');
    const completion = done(transaction);
    const store = transaction.objectStore(STORE);
    const request = store.index('id').get(event.id);
    request.onsuccess = () => {
        const existing = request.result as QueuedReviewEvent | undefined;
        if (existing) {
            if (existing.user_id !== userId || JSON.stringify(existing.event) !== JSON.stringify(event)) transaction.abort();
        } else {
            try { store.add({ user_id: userId, event, status: 'pending' }); } catch { transaction.abort(); }
        }
    };
    await completion;
}

export async function getReviewEvents(userId: string): Promise<QueuedReviewEvent[]> {
    if (!userId) return [];
    const db = await getDB();
    return new Promise((resolve, reject) => {
        const request = db.transaction(STORE, 'readonly').objectStore(STORE).index('user_id').getAll(userId);
        request.onsuccess = () => resolve((request.result as QueuedReviewEvent[]).sort((a, b) => a.sequence - b.sequence));
        request.onerror = () => reject(request.error);
    });
}
export async function getPendingReviewEventCount(userId: string): Promise<number> {
    return (await getReviewEvents(userId)).filter((entry) => entry.status !== 'failed').length;
}
export async function getUnsettledReviews(userId: string): Promise<UnsettledReviews> {
    const open = (await getReviewEvents(userId)).filter((entry) => entry.status !== 'failed');
    return { words: open.some((entry) => entry.event.kind !== 'sentence'), sentences: open.some((entry) => entry.event.kind === 'sentence') };
}
async function updateEntry(entry: QueuedReviewEvent): Promise<void> {
    const db = await getDB();
    const transaction = db.transaction(STORE, 'readwrite');
    const completion = done(transaction);
    const store = transaction.objectStore(STORE);
    const request = store.get(entry.sequence);
    request.onsuccess = () => {
        const current = request.result as QueuedReviewEvent | undefined;
        // 别的标签页已处理/删除时不把事件重新插回队列。
        if (current?.user_id === entry.user_id && current.event.id === entry.event.id) store.put(entry);
    };
    await completion;
}
async function removeEntry(entry: QueuedReviewEvent): Promise<void> {
    const db = await getDB();
    const transaction = db.transaction(STORE, 'readwrite');
    const completion = done(transaction);
    transaction.objectStore(STORE).delete(entry.sequence);
    await completion;
}
export async function removeReviewEventsForItem(userId: string, itemId: string): Promise<void> {
    for (const entry of await getReviewEvents(userId)) if (entry.event.word_id === itemId) await removeEntry(entry);
}
/** 停止重试的作答保留在本机；由用户决定再次提交还是丢弃。 */
export async function retryFailedReviewEvents(userId: string): Promise<void> {
    for (const entry of await getReviewEvents(userId)) if (entry.status === 'failed') await updateEntry({ ...entry, status: 'pending', error: undefined });
}
export async function discardFailedReviewEvents(userId: string): Promise<void> {
    for (const entry of await getReviewEvents(userId)) if (entry.status === 'failed') await removeEntry(entry);
}
export async function clearReviewEventQueue(): Promise<void> {
    const db = await getDB();
    const transaction = db.transaction(STORE, 'readwrite');
    const completion = done(transaction);
    transaction.objectStore(STORE).clear();
    await completion;
}

/** 只用于 UI 预测；永不将预测状态作为权威基线写入缓存。 */
export function projectReviewStates(canonical: ReviewState[], entries: QueuedReviewEvent[]): CachedReviewState[] {
    const states = new Map(canonical.map((state) => [state.wordId, { ...state, syncStatus: 'synced' as CachedReviewState['syncStatus'] }]));
    for (const entry of entries) {
        if (entry.status !== 'acknowledged') continue;
        if (entry.accepted_state === null) { states.delete(entry.event.word_id); continue; }
        if (!entry.accepted_state) continue;
        const accepted = fromReviewRow(entry.accepted_state);
        const previous = states.get(accepted.wordId);
        if (!previous || Date.parse(accepted.updatedAt) >= Date.parse(previous.updatedAt)) states.set(accepted.wordId, { ...accepted, syncStatus: 'synced' });
    }
    for (const entry of entries) {
        if (entry.status !== 'pending') continue;
        const event = entry.event;
        const today = new Date(event.practiced_at).toLocaleDateString('sv-SE', { timeZone: event.timezone });
        const base = states.get(event.word_id) || initReviewState(event.word_id, today, event.practiced_at);
        if (base.lastReviewedAt && Date.parse(event.practiced_at) < Date.parse(base.lastReviewedAt)) continue;
        // 今天已在别的设备上答过：这次只记入历史，不再推迟一次。与云端的规则一致。
        if (base.lastReviewedAt && event.source === 'web' && today <= new Date(base.lastReviewedAt).toLocaleDateString('sv-SE', { timeZone: event.timezone })) continue;
        states.set(event.word_id, { ...applyGrade(base, event.grade, today, event.practiced_at), syncStatus: 'pending_upsert' });
    }
    return Array.from(states.values());
}

const inFlight = new Map<string, Promise<ReviewSyncResult>>();
async function runSync(userId: string): Promise<ReviewSyncResult> {
    const result: ReviewSyncResult = { synced: 0, failed: 0, deadLettered: 0, errors: [], pending: 0 };
    const corrected = new Set<string>();
    for (let processed = 0; processed < 1000; processed++) {
        const open = (await getReviewEvents(userId)).filter((candidate) => candidate.status !== 'failed');
        // 两类作答互不影响，单词先发：句子暂时发不出去时，不会挡住后面的单词。
        const entry = open.find((candidate) => candidate.event.kind !== 'sentence') || open[0];
        if (!entry) break;
        try {
            let acknowledged = entry;
            if (entry.status === 'pending') {
                const response = await learningRequest<{ event: PracticeEvent; state: ApiReviewState | null; replayed: boolean }>('/events', { method: 'POST', userId, body: entry.event });
                acknowledged = { ...entry, status: 'acknowledged', accepted_state: response.data.state };
                // 先落盘回执，再更新基线。任何中途失败均不会让已接受事件再次参与预测。
                await updateEntry(acknowledged);
            }
            if (acknowledged.accepted_state) await saveReviewState(fromReviewRow(acknowledged.accepted_state), 'synced', userId);
            else await removeReviewState(entry.event.word_id, userId);
            await removeEntry(entry);
            result.synced++;
        } catch (error) {
            if (error instanceof LearningApiError && error.status === 404) {
                await removeReviewState(entry.event.word_id, userId);
                await removeEntry(entry);
                continue;
            }
            // 本机时钟偏快：服务器明确没有记录这条作答，按服务器时间换算后用同一编号重发。
            if (error instanceof LearningApiError && error.code === 'future_timestamp' && error.serverTime && !corrected.has(entry.event.id)) {
                corrected.add(entry.event.id);
                const skew = Math.max(0, Date.now() - error.serverTime);
                const practicedAt = Math.min(Date.parse(entry.event.practiced_at) - skew, error.serverTime);
                await updateEntry({ ...entry, event: { ...entry.event, practiced_at: new Date(practicedAt).toISOString() } });
                continue;
            }
            result.failed++;
            if (error instanceof LearningApiError && [400, 403, 409, 422].includes(error.status)) {
                const message = error.status === 409 ? '有一条作答与云端记录冲突，已保留本地备份并停止重试。' : '有一条作答无法提交，已保留本地备份并停止重试。';
                await updateEntry({ ...entry, status: 'failed', error: message });
                result.errors.push(message);
                result.deadLettered++;
                continue;
            }
            result.errors.push(learningErrorMessage(error));
            // 未确定结果、限流或登录失效时停止 FIFO，保留后续作答等待下次同步。
            break;
        }
    }
    result.pending = await getPendingReviewEventCount(userId);
    return result;
}

export async function syncReviewEvents(userId: string): Promise<ReviewSyncResult> {
    const existing = inFlight.get(userId);
    if (existing) return existing;
    const promise = runSync(userId);
    inFlight.set(userId, promise);
    try { return await promise; } finally { if (inFlight.get(userId) === promise) inFlight.delete(userId); }
}
