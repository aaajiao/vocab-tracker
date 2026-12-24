// 今天这一份的本机进度：中途退出后还要再看一遍的题，以及今天是否已经做完。
// 作答本身由复习事件队列保存；这里丢了只会少几次当天的重复，不影响长期排期。
import { STORAGE_KEYS } from '../constants';
import type { QuestionKind } from './dailyPlan';

export interface RepeatEntry { key: string; kind: QuestionKind }
export interface TodayRecord { userId: string; day: string; done: boolean; repeats: RepeatEntry[] }

const KINDS: readonly string[] = ['recall', 'cloze', 'sentence'] satisfies QuestionKind[];
function isRepeat(value: unknown): value is RepeatEntry {
    if (typeof value !== 'object' || value === null || !('key' in value) || !('kind' in value)) return false;
    return typeof value.key === 'string' && typeof value.kind === 'string' && KINDS.includes(value.kind);
}

export function loadTodayRecord(userId: string, day: string): TodayRecord {
    const empty: TodayRecord = { userId, day, done: false, repeats: [] };
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEYS.REVIEW_TODAY) || 'null');
        if (typeof saved !== 'object' || saved === null) return empty;
        const record = saved as Partial<Record<keyof TodayRecord, unknown>>;
        // 隔天作废：昨天没补完的题本来就排在今天的到期内容里。
        if (record.userId !== userId || record.day !== day) return empty;
        return { userId, day, done: record.done === true, repeats: Array.isArray(record.repeats) ? record.repeats.filter(isRepeat) : [] };
    } catch { return empty; }
}

export function saveTodayRecord(record: TodayRecord): void {
    try { localStorage.setItem(STORAGE_KEYS.REVIEW_TODAY, JSON.stringify(record)); } catch { /* 存储不可用时只影响中途退出后的续做。 */ }
}
