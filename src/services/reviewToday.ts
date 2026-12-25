// 今天这一份的本机进度：中途退出后还要再看一遍的题，以及今天是否已经做完。
// 作答本身由复习事件队列保存；这里丢了只会少几次当天的重复，不影响长期排期。
import { STORAGE_KEYS } from '../constants';
import type { DailyPlan, QuestionKind } from './dailyPlan';

/** attempt 是接下来要问的第几遍，退出再继续也不会重新数。sentenceId 是用新句子问的那一句。 */
export interface RepeatEntry { key: string; kind: QuestionKind; attempt: number; sentenceId?: string }
export interface TodayRecord {
    userId: string;
    day: string;
    done: boolean;
    /** 在当天第一次开始时记下。 */
    mode?: DailyPlan['mode'];
    repeats: RepeatEntry[];
    /** 首页上点了「换一题」的，按点的先后排到今天的最后。 */
    later: string[];
    /** 点了「今天不练了」：今天不再主动出题，复习页照常。 */
    quiet: boolean;
    /** 今天已经问过一个记牢的。 */
    solidAsked?: boolean;
    /** 以前一直答得上、今天第一次没想起来的。只看状态和刚学的新词一样，靠它区分。 */
    practised?: string[];
}

const KINDS: readonly string[] = ['recall', 'cloze', 'sentence', 'gap', 'say'] satisfies QuestionKind[];
function isRepeat(value: unknown): value is RepeatEntry {
    if (typeof value !== 'object' || value === null || !('key' in value) || !('kind' in value) || !('attempt' in value)) return false;
    return Number.isInteger(value.attempt) && typeof value.key === 'string' && typeof value.kind === 'string' && KINDS.includes(value.kind)
        && (!('sentenceId' in value) || typeof value.sentenceId === 'string');
}

export function loadTodayRecord(userId: string, day: string): TodayRecord {
    const empty: TodayRecord = { userId, day, done: false, repeats: [], later: [], quiet: false };
    const keysOf = (value: unknown) => Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : [];
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEYS.REVIEW_TODAY) || 'null');
        if (typeof saved !== 'object' || saved === null) return empty;
        const record = saved as Partial<Record<keyof TodayRecord, unknown>>;
        // 隔天作废：昨天没补完的题本来就排在今天的到期内容里。
        if (record.userId !== userId || record.day !== day) return empty;
        const mode = record.mode === 'triage' || record.mode === 'steady' ? record.mode : undefined;
        return { userId, day, done: record.done === true, mode, repeats: Array.isArray(record.repeats) ? record.repeats.filter(isRepeat) : [],
            later: keysOf(record.later), quiet: record.quiet === true,
            ...(record.solidAsked === true ? { solidAsked: true } : {}), ...(record.practised ? { practised: keysOf(record.practised) } : {}) };
    } catch { return empty; }
}

export function saveTodayRecord(record: TodayRecord): void {
    try { localStorage.setItem(STORAGE_KEYS.REVIEW_TODAY, JSON.stringify(record)); } catch { /* 存储不可用时只影响中途退出后的续做。 */ }
}
