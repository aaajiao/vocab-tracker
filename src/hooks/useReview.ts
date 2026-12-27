import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { SavedSentence, Word, ReviewGrade } from '../types';
import { REPEAT_LIMIT } from '../constants';
import { getAll as getAllReviewStates, getPending as getLegacyPending, upsert as saveCanonicalState, fromReviewRow, getReviewTimezone, saveReviewTimezone, type CachedReviewState } from '../services/reviewCache';
import { enqueueReviewEvent, getReviewEvents, getUnsettledReviews, projectReviewStates, syncReviewEvents, type ReviewEventInput } from '../services/reviewEventQueue';
import { buildDailyPlan, dayFormatter, estimateMinutes, itemId, isSolid, newSentenceKind, sentenceKey, wordKey, type DailyPlan, type DailyPlanInput, type ReviewItem } from '../services/dailyPlan';
import { addDays } from '../services/srs';
import { loadTodayRecord, saveTodayRecord, type RepeatEntry, type TodayRecord } from '../services/reviewToday';
import type { NewSentence } from '../services/newSentences';
import { learningRequest, learningErrorMessage, LearningApiError, type ApiReviewState } from '../services/learningApi';
import { useNewSentences } from './useNewSentences';
import { useToday } from './useToday';

/** 今天已经开始过的话，本机记下的模式、练过的题、换到最后的题，和问没问过记牢的。 */
function startedPlan(userId: string | undefined, day: string): Pick<DailyPlanInput, 'mode' | 'practised' | 'later' | 'solidAsked'> {
    if (!userId) return {};
    const { mode, repeats, later, solidAsked, practised = [] } = loadTodayRecord(userId, day);
    return { mode, practised: new Set([...repeats.map(({ key }) => key), ...practised]), later, solidAsked };
}

function deviceTimezone(): string { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; }

/** 一道题。attempt 从 1 开始，大于 1 的是当次末尾的重复，只在本机进行。 */
export interface ReviewQuestion { id: string; item: ReviewItem; attempt: number }
export interface ReviewSessionData {
    /** 区分前后两次复习，避免上一组迟到的结果推进新的一组。 */
    id: number;
    /** 开始时的学习日期，跨过午夜后仍记在原来那天。 */
    day: string;
    /** 做完之后多练的一份，不影响今天是否完成。 */
    extra: boolean;
    questions: ReviewQuestion[];
    index: number;
    /** 这一屏摆出来时有哪几题。答完之前只会变少，不补新的：补进来的没问过，却会跟着记成认识。 */
    page: string[];
}
/** 首页上的那一题。和复习页是同一份、同一个进度，一次只拿一道（旧词是一屏），答完再按最新的进度拿下一道。 */
export interface HomeQuestion {
    /** 每拿出一题或一屏换一个。同一屏里删掉一个词，点过的还在。 */
    id: number;
    question: ReviewQuestion;
    /** 同一屏里一起问的，第一个就是 question。只有旧词会多于一个。 */
    group: ReviewQuestion[];
    /** 摆出来时是一屏几个。中途只剩一个也还是那一屏，点过的标记不丢。 */
    grid: boolean;
    day: string;
    /** 已经在写或翻开了答案：别处的变化不再换掉这一题。 */
    held: boolean;
    revealed: boolean;
}
/** 今天这一份的情况。数量都是真正会出的题数，开始页、标签圆点和完成页用同一组数字。 */
export interface ReviewToday {
    mode: DailyPlan['mode'];
    practice: number;
    triage: number;
    repeats: number;
    remaining: number;
    minutes: number;
    /** 今天已经答过的词和句子数。 */
    reviewed: number;
    done: boolean;
    /** 点了「今天不练了」：首页今天不再出题，也不提故事。 */
    quiet: boolean;
    /** 今天的做完或没有到期内容时，是否还能多练一份。 */
    canPractiseMore: boolean;
    /** 今天第一次答就“认识”的词数，按复习记录算，刷新或换设备后一样。 */
    knownAlready: number;
}
export interface ReviewAnswer { questionId: string; grade: ReviewGrade }
interface UseReviewProps {
    userId: string | undefined;
    words: Word[];
    sentences?: SavedSentence[];
    pendingWordIds?: Set<string>;
    wordsLoading?: boolean;
    isOnline?: boolean;
    /** 有网页 AI 时，在后台为近两天要问的词写新句子；没有时一直用原来的例句。 */
    apiKey?: string;
    onLoadComplete?: () => void;
    onPendingChange?: () => void;
    onError?: (message: string) => void;
}
interface UseReviewReturn {
    loading: boolean;
    /** 已有复习记录的词句数量，0 表示还没有可复习的内容。 */
    totalTracked: number;
    today: ReviewToday;
    session: ReviewSessionData | null;
    currentQuestion: ReviewQuestion | null;
    /** 这一屏一起问的，第一个就是 currentQuestion。只有旧词会多于一个。 */
    currentGroup: ReviewQuestion[];
    startSession: () => void;
    startExtraSession: () => void;
    endSession: () => void;
    /** 首页和复习页共用：哪一题正在问，就记到哪一题。 */
    gradeQuestion: (questionId: string, grade: ReviewGrade) => Promise<boolean>;
    /** 一屏旧词一起记。 */
    gradeGroup: (answers: ReviewAnswer[]) => Promise<boolean>;
    /** 在小故事里填出或没填出一个词。 */
    gradeWord: (wordId: string, grade: ReviewGrade) => Promise<boolean>;
    /** 没有要问的、正在复习页里做、今天做完了或说了今天不练，都是 null。 */
    home: HomeQuestion | null;
    /** 开始写（false）或翻开了答案（true）。 */
    holdHome: (revealed: boolean) => void;
    skipHome: () => void;
    quietHome: () => void;
    /** 新句子有错：不再出现。当前这题照常评分，之后换回原来的例句。 */
    rejectSentence: (sentenceId: string) => void;
    refreshFromServer: () => Promise<void>;
    /** 各个词句的排期，含还没同步的作答。 */
    states: CachedReviewState[];
    /** 学习时区里的今天。 */
    day: string;
    /** 学习时区。 */
    timezone: string;
    legacyPendingCount: number;
    failedEventCount: number;
}

const NO_SENTENCES: SavedSentence[] = [];
const NO_STATES: CachedReviewState[] = [];
const question = (item: ReviewItem, attempt: number): ReviewQuestion => ({ id: `${item.key}#${attempt}`, item, attempt });
const freshItem = (key: string, kind: 'gap' | 'say', word: Word, fresh: NewSentence, words: Word[]): ReviewItem => ({
    key, kind, word, fresh, others: fresh.others.flatMap(({ wordId }) => words.filter((other) => other.id === wordId)),
});
const repeatEntry = (item: ReviewItem, attempt: number): RepeatEntry => ({ key: item.key, kind: item.kind, attempt, ...('fresh' in item ? { sentenceId: item.fresh.id } : {}) });
/** 旧词一屏问几个：复习页 8 个，首页 6 个。练习题总是一次一道。 */
const PAGE_SIZE = 8, HOME_PAGE_SIZE = 6;
const groupAt = (questions: ReviewQuestion[], index: number, size: number): ReviewQuestion[] => {
    const page = questions.slice(index, index + size), end = page.findIndex(({ item }) => item.kind !== 'triage');
    return page.slice(0, end < 0 ? size : Math.max(1, end));
};
/** 正在问的这一屏：摆出来的那几题里还没去掉的。 */
const pageOf = ({ questions, index, page }: ReviewSessionData): ReviewQuestion[] => {
    const rest = questions.slice(index), end = rest.findIndex(({ id }) => !page.includes(id));
    return end < 0 ? rest : rest.slice(0, end);
};
const planSize = (plan: DailyPlan) => plan.practice.length + plan.triage.length;

export function useReview({ userId, words, sentences = NO_SENTENCES, pendingWordIds, wordsLoading = false, isOnline = true, apiKey = '', onLoadComplete, onPendingChange, onError }: UseReviewProps): UseReviewReturn {
    const [view, setView] = useState<{ userId?: string; states: CachedReviewState[] }>({ states: [] });
    const [loading, setLoading] = useState(true);
    const [sessionView, setSessionView] = useState<{ userId?: string; session: ReviewSessionData | null }>({ session: null });
    const [homeView, setHomeView] = useState<{ userId?: string; home: HomeQuestion | null }>({ home: null });
    const [legacyPendingCount, setLegacyPendingCount] = useState(0);
    const [timezoneView, setTimezoneView] = useState({ userId, timezone: deviceTimezone() });
    const [failedView, setFailedView] = useState<{ userId?: string; count: number }>({ count: 0 });
    const [recordVersion, setRecordVersion] = useState(0);
    const timezoneRef = useRef({ userId, timezone: deviceTimezone() });
    const userRef = useRef(userId);
    const materials = useRef({ words, sentences, pendingWordIds });
    const statesRef = useRef<CachedReviewState[]>([]);
    const sessionRef = useRef<ReviewSessionData | null>(null);
    const homeRef = useRef<HomeQuestion | null>(null);
    const sessionIdRef = useRef(0);
    const homeIdRef = useRef(0);
    const gradingRef = useRef(false);
    const refreshRef = useRef<AbortController | null>(null);
    const callbacks = useRef({ onLoadComplete, onPendingChange, onError });
    const online = useRef(isOnline);
    const mountedRef = useRef(false);
    const accountGeneration = useRef(0);
    /** 每写入一条作答就加一，用来发现读取期间又有新作答。 */
    const localWrites = useRef(0);
    const lastSyncError = useRef('');
    userRef.current = userId;
    materials.current = { words, sentences, pendingWordIds };
    callbacks.current = { onLoadComplete, onPendingChange, onError };
    online.current = isOnline;
    const { shelf, ready: shelfReady } = useNewSentences(userId);
    const states = view.userId === userId ? view.states : NO_STATES;
    const session = sessionView.userId === userId ? sessionView.session : null;
    const home = homeView.userId === userId ? homeView.home : null;

    /** 轮到一道题时才决定用哪一句问，之后不再变：正在看的题不会因为新句子刚写好而换掉。 */
    const settleItem = useCallback(({ item, attempt }: ReviewQuestion, rest: ReviewQuestion[]): ReviewItem => {
        if (item.kind === 'gap' || item.kind === 'say') {
            // 再问一遍时还用同一句，除非刚才说了它不对，或改过这个词的写法和释义
            return shelf.find(item.fresh.id, item.word) ? item : { key: item.key, kind: 'cloze', word: item.word };
        }
        if (attempt > 1 || item.kind === 'sentence') return item;
        const kind = newSentenceKind(item, statesRef.current.find((state) => state.wordId === item.word.id));
        const fresh = kind && shelf.choose(item.word, rest.flatMap((entry) => entry.item.kind === 'sentence' ? [] : [entry.item.word]));
        // 中文里标不出要考的是哪个词时不能只看中文说，仍然填空
        return kind && fresh ? freshItem(item.key, fresh.targetCn ? kind : 'gap', item.word, fresh, materials.current.words) : item;
    }, [shelf]);
    const settleQuestion = useCallback((next: ReviewSessionData): ReviewSessionData => {
        const before = sessionRef.current, asked = next.questions[next.index];
        if (!asked || (before?.id === next.id && before.questions[before.index]?.id === asked.id)) return next;
        const settled = settleItem(asked, next.questions.slice(next.index + 1));
        return settled === asked.item ? next : { ...next, questions: next.questions.map((entry, index) => index === next.index ? { ...entry, item: settled } : entry) };
    }, [settleItem]);
    const commitHome = useCallback((next: HomeQuestion | null) => {
        homeRef.current = next;
        setHomeView({ userId: userRef.current, home: next });
    }, []);
    const commitSession = useCallback((wanted: ReviewSessionData | null) => {
        const settled = wanted && settleQuestion(wanted);
        const next = settled && !pageOf(settled).length ? { ...settled, page: groupAt(settled.questions, settled.index, PAGE_SIZE).map(({ id }) => id) } : settled;
        sessionRef.current = next;
        setSessionView({ userId: userRef.current, session: next });
    }, [settleQuestion]);
    const loadProjection = useCallback(async (owner: string, signal?: AbortSignal) => {
        for (;;) {
            const writes = localWrites.current;
            const [canonical, entries, legacy, savedTimezone] = await Promise.all([getAllReviewStates(owner), getReviewEvents(owner), getLegacyPending(), getReviewTimezone(owner)]);
            if (!mountedRef.current || userRef.current !== owner || signal?.aborted) return;
            // 读取期间又答了一题：这份结果里可能没有它，重新读，避免刚答过的词又变回没答过。
            if (writes !== localWrites.current) continue;
            const timezone = savedTimezone || deviceTimezone();
            timezoneRef.current = { userId: owner, timezone };
            setTimezoneView({ userId: owner, timezone });
            const projected = projectReviewStates(canonical, entries);
            statesRef.current = projected;
            setView({ userId: owner, states: projected });
            setLegacyPendingCount(legacy.length);
            setFailedView({ userId: owner, count: entries.filter((entry) => entry.status === 'failed').length });
            return;
        }
    }, []);

    /** 发送本机作答并更新排期预测。每答一题都会调用，因此不在这里重新下载全部记录。 */
    const pushEvents = useCallback(async (owner: string, signal?: AbortSignal) => {
        const result = await syncReviewEvents(owner);
        if (!mountedRef.current || userRef.current !== owner || signal?.aborted) return;
        await loadProjection(owner, signal);
        if (!mountedRef.current || userRef.current !== owner || signal?.aborted) return;
        callbacks.current.onPendingChange?.();
        // 连续几题遇到同一个错误时只提示一次；作答都在本机，恢复后会自动补发。
        const message = result.errors[0] || '';
        if (message && message !== lastSyncError.current) callbacks.current.onError?.(message);
        lastSyncError.current = message;
    }, [loadProjection]);

    const refreshFromServer = useCallback(async () => {
        if (!userId) return;
        refreshRef.current?.abort();
        const controller = new AbortController();
        refreshRef.current = controller;
        const { signal } = controller;
        const stillCurrent = () => !signal.aborted && mountedRef.current && userRef.current === userId;
        const saveStates = async (rows: ApiReviewState[]) => {
            if (!stillCurrent()) return;
            // 拉取期间可能又保存了作答：还没确认的那几条，快照里可能已包含其结果，只跳过它们，其余照常保存。
            const open = new Set((await getReviewEvents(userId)).filter((entry) => entry.status !== 'failed').map((entry) => entry.event.word_id));
            for (const row of rows) {
                if (!stillCurrent()) return;
                if (open.has(row.word_id)) continue;
                await saveCanonicalState(fromReviewRow(row), 'synced', userId);
            }
        };
        const nextOffset = (meta: { next_offset?: number | null } | undefined, offset: number) => {
            const next = meta?.next_offset;
            if (typeof next !== 'number' || !Number.isInteger(next) || next <= offset) throw new LearningApiError('invalid_response', '复习记录分页无效，请刷新后再试。');
            return next;
        };
        const refreshWords = async () => {
            const rows: ApiReviewState[] = [];
            let timezone: string | undefined;
            for (let offset = 0; ;) {
                const result = await learningRequest<Array<{ word: { id: string }; state: ApiReviewState }>>(`/review?mode=all&limit=100&offset=${offset}${timezone ? `&timezone=${encodeURIComponent(timezone)}` : `&device_zone=${encodeURIComponent(deviceTimezone())}`}`, { userId, signal });
                if (typeof result.meta?.timezone === 'string') timezone = result.meta.timezone;
                rows.push(...result.data.map((item) => item.state));
                if (!result.meta?.has_more) break;
                offset = nextOffset(result.meta, offset);
            }
            if (!stillCurrent()) return;
            if (timezone) await saveReviewTimezone(userId, timezone);
            await saveStates(rows);
        };
        const refreshSentences = async () => {
            const rows: ApiReviewState[] = [];
            for (let offset = 0; ;) {
                const result = await learningRequest<ApiReviewState[]>(`/sentence-review?limit=100&offset=${offset}`, { userId, signal });
                rows.push(...result.data);
                if (!result.meta?.has_more) break;
                offset = nextOffset(result.meta, offset);
            }
            await saveStates(rows);
        };
        setLoading(true);
        try {
            await loadProjection(userId, signal);
            if (!stillCurrent() || !isOnline) return;
            await pushEvents(userId, signal);
            if (!stillCurrent()) return;
            // 若上次写入可能已成功却未拿到回执，先保留本地基线，不能把云端结果再叠加该作答。
            const unsettled = await getUnsettledReviews(userId);
            if (!stillCurrent()) return;
            await Promise.all([
                unsettled.words ? undefined : refreshWords(),
                // 句子的记录取不到时照常复习单词，下次刷新再取，不打扰用户。
                unsettled.sentences ? undefined : refreshSentences().catch(() => {}),
            ]);
            if (stillCurrent()) await loadProjection(userId, signal);
        } catch (cause) {
            if (stillCurrent()) callbacks.current.onError?.(learningErrorMessage(cause));
        } finally {
            if (stillCurrent()) {
                setLoading(false);
                callbacks.current.onLoadComplete?.();
            }
        }
    }, [userId, isOnline, loadProjection, pushEvents]);

    useEffect(() => {
        accountGeneration.current++;
        statesRef.current = [];
        timezoneRef.current = { userId, timezone: deviceTimezone() };
        setTimezoneView(timezoneRef.current);
        sessionRef.current = null;
        setSessionView({ userId, session: null });
        homeRef.current = null;
        setHomeView({ userId, home: null });
        setView({ userId, states: [] });
        gradingRef.current = false;
        lastSyncError.current = '';
    }, [userId]);

    useEffect(() => {
        mountedRef.current = true;
        if (userId) void refreshFromServer(); else setLoading(false);
        return () => { mountedRef.current = false; refreshRef.current?.abort(); };
    }, [userId, refreshFromServer]);

    // 新同步进云端的单词由 /review 原子补齐状态；浏览器不再盲写初始排期。
    // 只看云端已确认的词，这样新增一经确认就会刷新，而不是在确认前刷新一次后不再更新。
    const confirmedWords = useMemo(() => words.filter((word) => !word.id.startsWith('temp_') && !pendingWordIds?.has(word.id)).map((word) => word.id).sort().join(','), [words, pendingWordIds]);
    const previousWords = useRef(confirmedWords);
    useEffect(() => {
        if (wordsLoading) return;
        const changed = previousWords.current !== confirmedWords;
        previousWords.current = confirmedWords;
        if (changed && userId && isOnline) void refreshFromServer();
    }, [confirmedWords, wordsLoading, userId, isOnline, refreshFromServer]);

    const timezone = timezoneView.userId === userId ? timezoneView.timezone : deviceTimezone();
    const today = useToday(timezone);
    /** 按当前内存中的数据出题，不等下一次渲染。 */
    const currentPlan = useCallback((extra = false) => {
        const zone = timezoneRef.current.timezone, day = dayFormatter(zone)(new Date());
        return buildDailyPlan({ ...materials.current, states: statesRef.current, today: day, timezone: zone, ...startedPlan(userRef.current, day), extra });
    }, []);
    const updateRecord = useCallback((day: string, change: Partial<Omit<TodayRecord, 'userId' | 'day'>>) => {
        const owner = userRef.current;
        if (!owner) return;
        saveTodayRecord({ ...loadTodayRecord(owner, day), ...change });
        setRecordVersion((version) => version + 1);
    }, []);

    /** 推进到下一题，或在全部答完后收尾。questions 可能已在末尾加上要再来一遍的题。 */
    const moveTo = useCallback((next: ReviewSessionData) => {
        const finished = next.index >= next.questions.length;
        if (!next.extra) {
            const repeats = next.questions.slice(next.index).filter((entry) => entry.attempt > 1).map(({ item, attempt }) => repeatEntry(item, attempt));
            // 开始时已经把当天剩下的都放进来了，答完就是做完，不再因为别处的变化变回没做完。
            updateRecord(next.day, { repeats, ...(finished ? { done: true } : {}) });
        }
        commitSession(finished ? null : next);
        return finished;
    }, [commitSession, updateRecord]);

    // 复习途中删除的内容不再出现，开始之后在别处（如 Codex）答过的也不再问第二遍；改过的例句以最新内容为准。
    useEffect(() => {
        const current = sessionRef.current;
        if (wordsLoading || !current) return;
        const latest = new Map<string, Word | SavedSentence>();
        words.forEach((word) => latest.set(wordKey(word.id), word));
        sentences.forEach((sentence) => latest.set(sentenceKey(sentence.id), sentence));
        const dayOf = dayFormatter(timezoneRef.current.timezone);
        const elsewhere = statesRef.current.filter((state) => state.lastReviewedAt);
        // 开始时本机的记录可能还是旧的。当天的一份只会排没答过或已到期的题，所以后面的题若前几天答过又没到期，说明整份都排错了：
        // 保留已经答的和正在看的这一题，其余按刚取到的记录重新排。
        const early = new Set(elsewhere.filter((state) => state.due > current.day && dayOf(state.lastReviewedAt!) < current.day).map((state) => state.wordId));
        const isEarly = ({ item, attempt }: ReviewQuestion, index: number) => index > current.index && attempt === 1 && early.has(itemId(item));
        if (!current.extra && words.length > 0 && dayOf(new Date()) === current.day && current.questions.some(isEarly)) {
            updateRecord(current.day, { mode: undefined });
            const plan = currentPlan();
            updateRecord(current.day, { mode: plan.mode });
            const kept = current.questions.slice(0, current.index + pageOf(current).length).filter((entry, index) => !isEarly(entry, index)), keys = new Set(kept.map(({ item }) => item.key));
            const fresh = [...plan.practice, ...plan.triage].filter((item) => !keys.has(item.key)).map((item) => question(item, 1));
            moveTo({ ...current, questions: [...kept, ...fresh, ...current.questions.slice(current.index + 1).filter((entry) => entry.attempt > 1)] });
            return;
        }
        const answered = new Set(elsewhere.filter((state) => dayOf(state.lastReviewedAt!) >= current.day).map((state) => state.wordId));
        const questions: ReviewQuestion[] = [];
        current.questions.forEach((entry, index) => {
            if (index < current.index) { questions.push(entry); return; }
            const { item } = entry;
            // 清理缓存或切换账号时列表会短暂为空，不能据此结束正在进行的复习
            const listReady = item.kind === 'sentence' ? sentences.length > 0 : words.length > 0;
            const value = latest.get(item.key);
            if (listReady && !value) return;
            // 重复题本来就是今天答过的，不能按“已经答过”去掉。
            if (index > current.index && entry.attempt === 1 && answered.has(itemId(item))) return;
            const updated: ReviewItem = !value ? item : item.kind === 'sentence' ? { ...item, sentence: value as SavedSentence } : { ...item, word: value as Word };
            questions.push({ ...entry, item: updated });
        });
        const same = questions.length === current.questions.length && questions.every((entry, index) => {
            const before = current.questions[index].item;
            return entry.item.kind === 'sentence' ? before.kind === 'sentence' && before.sentence === entry.item.sentence : before.kind !== 'sentence' && before.word === entry.item.word;
        });
        if (!same) moveTo({ ...current, questions });
    }, [words, sentences, wordsLoading, states, moveTo, currentPlan, updateRecord]);

    /** 今天还要问的题：计划里剩下的，加上中途退出时还要再来一遍的。 */
    const remainingQuestions = useCallback((owner: string, extra = false) => {
        const plan = currentPlan(extra);
        const day = dayFormatter(timezoneRef.current.timezone)(new Date());
        const repeats: ReviewQuestion[] = [];
        if (!extra) {
            const planned = new Set([...plan.practice, ...plan.triage].map((item) => item.key));
            for (const { key, kind, attempt, sentenceId } of loadTodayRecord(owner, day).repeats) {
                if (planned.has(key)) continue;
                const word = kind === 'sentence' ? undefined : materials.current.words.find((entry) => wordKey(entry.id) === key);
                const sentence = kind === 'sentence' ? materials.current.sentences.find((entry) => sentenceKey(entry.id) === key) : undefined;
                const fresh = word && sentenceId ? shelf.find(sentenceId, word) : undefined;
                if (word && fresh && (kind === 'gap' || kind === 'say')) repeats.push(question(freshItem(key, kind, word, fresh, materials.current.words), attempt));
                else if (word && kind !== 'sentence') repeats.push(question({ key, kind: kind === 'gap' || kind === 'say' ? 'cloze' : kind, word }, attempt));
                else if (sentence) repeats.push(question({ key, kind: 'sentence', sentence }, attempt));
            }
        }
        const questions = [...plan.practice, ...plan.triage].map((item) => question(item, 1)).concat(repeats);
        // 首页上换掉的题排到最后，在复习页接着答时也一样
        const later = extra ? [] : loadTodayRecord(owner, day).later;
        return { day, mode: plan.mode, questions: questions.sort((a, b) => later.indexOf(a.item.key) - later.indexOf(b.item.key)) };
    }, [currentPlan, shelf]);
    const begin = useCallback((extra: boolean) => {
        const owner = userRef.current;
        if (!owner) return;
        const { day, mode, questions } = remainingQuestions(owner, extra);
        if (!questions.length) return;
        if (!extra) updateRecord(day, { mode });
        commitHome(null);
        commitSession({ id: ++sessionIdRef.current, day, extra, questions, index: 0, page: [] });
    }, [commitHome, commitSession, remainingQuestions, updateRecord]);
    const startSession = useCallback(() => begin(false), [begin]);
    const startExtraSession = useCallback(() => begin(true), [begin]);
    const endSession = useCallback(() => {
        commitSession(null);
        if (online.current) void refreshFromServer();
    }, [commitSession, refreshFromServer]);

    /** 拿出今天接下来的一题放到首页。今天的都问完了才返回 false；点了「今天不练了」只是不显示。 */
    const pickHome = useCallback((): boolean => {
        const owner = userRef.current;
        if (!owner) return false;
        const { day, questions } = remainingQuestions(owner);
        const { done, quiet } = loadTodayRecord(owner, day);
        const [asked, ...rest] = done ? [] : questions;
        if (!asked || quiet) commitHome(null);
        else {
            const settled = { ...asked, item: settleItem(asked, rest) };
            const group = [settled, ...groupAt(questions, 0, HOME_PAGE_SIZE).slice(1)];
            commitHome({ id: ++homeIdRef.current, question: settled, group, grid: group.length > 1, day, held: false, revealed: false });
        }
        return asked !== undefined;
    }, [commitHome, remainingQuestions, settleItem]);
    const holdHome = useCallback((revealed: boolean) => {
        const pin = homeRef.current;
        if (pin && (!pin.held || revealed && !pin.revealed)) commitHome({ ...pin, held: true, revealed: pin.revealed || revealed });
    }, [commitHome]);
    const skipHome = useCallback(() => {
        const owner = userRef.current, keys = homeRef.current?.group.map(({ item }) => item.key);
        if (!owner || !keys || gradingRef.current) return;
        const day = dayFormatter(timezoneRef.current.timezone)(new Date());
        updateRecord(day, { later: [...loadTodayRecord(owner, day).later.filter((entry) => !keys.includes(entry)), ...keys] });
        pickHome();
    }, [pickHome, updateRecord]);
    const quietHome = useCallback(() => {
        if (gradingRef.current) return;
        updateRecord(dayFormatter(timezoneRef.current.timezone)(new Date()), { quiet: true });
        commitHome(null);
    }, [commitHome, updateRecord]);

    /** 把几个作答写进本机队列，并立即更新内存里的排期。换了账号时返回 false。 */
    const recordAnswers = useCallback(async (answers: { id: string; sentence?: boolean; grade: ReviewGrade }[], now: Date, zone: string): Promise<boolean> => {
        const owner = userRef.current, generation = accountGeneration.current;
        if (!owner) return false;
        const events: ReviewEventInput[] = answers.map(({ id, sentence, grade }) => ({ id: crypto.randomUUID(), word_id: id, ...(sentence ? { kind: 'sentence' as const } : {}), grade, source: 'web', practiced_at: now.toISOString(), timezone: zone }));
        try {
            for (const event of events) {
                await enqueueReviewEvent(owner, event);
                if (!mountedRef.current || userRef.current !== owner || generation !== accountGeneration.current) return false;
                // 事务已提交，此时才能显示已完成；预测仅留在内存，不把它写回权威缓存。
                localWrites.current++;
                const before = event.kind === 'sentence' ? undefined : statesRef.current.find((state) => state.wordId === event.word_id), day = dayFormatter(zone)(now);
                if (before && isSolid(before)) updateRecord(day, { solidAsked: true });
                if (before && before.lapses === 0 && before.reps > 0 && event.grade === 'forgot') updateRecord(day, { practised: [...loadTodayRecord(owner, day).practised ?? [], wordKey(event.word_id)] });
                statesRef.current = projectReviewStates(statesRef.current, [{ sequence: 0, user_id: owner, event, status: 'pending' }]);
            }
        } finally {
            // 中途存不下时，前面已经写入的几个照样算
            if (mountedRef.current && userRef.current === owner && generation === accountGeneration.current) {
                setView({ userId: owner, states: statesRef.current });
                callbacks.current.onPendingChange?.();
            }
        }
        return true;
    }, [updateRecord]);
    const answeredToday = useCallback((id: string, now: Date, zone: string) => {
        const last = statesRef.current.find((state) => state.wordId === id)?.lastReviewedAt, dayOf = dayFormatter(zone);
        return !!last && dayOf(last) === dayOf(now);
    }, []);

    const gradeGroup = useCallback(async (answers: ReviewAnswer[]) => {
        if (!userId || userRef.current !== userId || gradingRef.current) return false;
        const started = sessionRef.current;
        const asked = started ? pageOf(started) : homeRef.current?.group ?? [];
        const graded = asked.flatMap((entry) => { const answer = answers.find(({ questionId }) => questionId === entry.id); return answer ? [{ ...entry, grade: answer.grade }] : []; });
        if (!graded.length) return false;
        gradingRef.current = true;
        const generation = accountGeneration.current;
        const zone = timezoneRef.current.userId === userId ? timezoneRef.current.timezone : deviceTimezone();
        const now = new Date();
        // 每天只有第一次作答影响长期排期：重复的题，以及今天已在别处答过的词，只在本机推进。
        const counted = graded.filter(({ item, attempt }) => attempt === 1 && !answeredToday(itemId(item), now, zone));
        // 首页的题没有「开始」这一步，在答第一题之前定下今天的模式
        const mode = started ? undefined : currentPlan().mode;
        let finished = false;
        try {
            if (counted.length && !await recordAnswers(counted.map(({ item, grade }) => ({ id: itemId(item), sentence: item.kind === 'sentence', grade })), now, zone)) return false;
            const live = sessionRef.current;
            // 答过才算出过：没答就退出的，回来还问同一句
            for (const { item, attempt } of graded) if (attempt === 1 && 'fresh' in item) shelf.markShown(item.fresh.id);
            // 忘了的在当次末尾再来，答对一次就放过；摸底只问认不认识，不重复。
            const again = graded.filter(({ item, attempt, grade }) => grade === 'forgot' && item.kind !== 'triage' && attempt < REPEAT_LIMIT);
            const done = new Set(graded.map(({ id }) => id));
            if (started) {
                if (live?.id === started.id && done.has(live.questions[live.index]?.id)) {
                    const rest = live.questions.slice(live.index), answered = rest.filter(({ id }) => done.has(id));
                    finished = moveTo({ ...live, index: live.index + answered.length, questions: [...live.questions.slice(0, live.index), ...answered, ...rest.filter(({ id }) => !done.has(id)),
                        ...again.map(({ id, item, attempt }) => question(rest.find((entry) => entry.id === id)?.item ?? item, attempt + 1))] });
                }
            } else {
                const day = dayFormatter(zone)(now), record = loadTodayRecord(userId, day), keys = new Set(graded.map(({ item }) => item.key));
                updateRecord(day, { mode: record.mode ?? mode, repeats: [...record.repeats.filter((entry) => !keys.has(entry.key)), ...again.map(({ item, attempt }) => repeatEntry(item, attempt + 1))] });
                if (!live) {
                    finished = !pickHome();
                    if (finished) updateRecord(day, { done: true });
                }
            }
        } catch {
            if (mountedRef.current && userRef.current === userId) callbacks.current.onError?.('无法保存这次作答，卡片尚未前进。请检查本机存储后重试。');
            return false;
        } finally {
            if (userRef.current === userId && generation === accountGeneration.current) gradingRef.current = false;
        }
        if (online.current) {
            if (finished) void refreshFromServer();
            else if (counted.length) void pushEvents(userId).catch(() => { /* 作答已在本机队列，定时同步会继续发送。 */ });
        }
        return true;
    }, [userId, moveTo, pickHome, currentPlan, updateRecord, refreshFromServer, pushEvents, shelf, recordAnswers, answeredToday]);
    const gradeQuestion = useCallback((questionId: string, grade: ReviewGrade) => {
        // 只认正在问的那一题：连点两下时，第二下不能算到后面的题上
        const asked = sessionRef.current ? sessionRef.current.questions[sessionRef.current.index] : homeRef.current?.question;
        return asked?.id === questionId ? gradeGroup([{ questionId, grade }]) : Promise.resolve(false);
    }, [gradeGroup]);
    const gradeWord = useCallback(async (wordId: string, grade: ReviewGrade) => {
        if (!userId || userRef.current !== userId) return false;
        const zone = timezoneRef.current.timezone, now = new Date(), day = dayFormatter(zone)(now);
        const state = statesRef.current.find((entry) => entry.wordId === wordId);
        if (!state) {
            // 词已经删掉就不用记；记录还没读到时不能当作记下了
            if (!materials.current.words.some(({ id }) => id === wordId)) return true;
            callbacks.current.onError?.('复习记录还没读完，稍等一下再选。');
            return false;
        }
        // 今天已经答过的不再计；还没到期又答对的也不计，不然排期会被提前推远
        if (answeredToday(wordId, now, zone) || (state.due > day && grade !== 'forgot')) return true;
        const record = loadTodayRecord(userId, day);
        if (!record.mode) updateRecord(day, { mode: currentPlan().mode });
        try { if (!await recordAnswers([{ id: wordId, grade }], now, zone)) return false; }
        catch { callbacks.current.onError?.('无法保存这次作答。请检查本机存储后重试。'); return false; }
        if (online.current) void pushEvents(userId).catch(() => { /* 作答已在本机队列，定时同步会继续发送。 */ });
        return true;
    }, [userId, answeredToday, currentPlan, updateRecord, recordAnswers, pushEvents]);

    const totalTracked = useMemo(() => {
        const ids = new Set([...words.map((word) => word.id), ...sentences.map((sentence) => sentence.id)]);
        return states.filter((state) => ids.has(state.wordId) && !state.wordId.startsWith('temp_')).length;
    }, [states, words, sentences]);
    const todayView = useMemo((): ReviewToday => {
        const record = userId ? loadTodayRecord(userId, today) : null;
        const input = { words, sentences, pendingWordIds, states, today, timezone, ...startedPlan(userId, today) };
        const plan = buildDailyPlan(input);
        const keys = new Set([...words.map((word) => wordKey(word.id)), ...sentences.map((sentence) => sentenceKey(sentence.id))]);
        const repeats = record?.repeats.filter((entry) => keys.has(entry.key)).length || 0;
        const remaining = planSize(plan) + repeats;
        const done = record?.done === true || (remaining === 0 && plan.reviewedToday > 0);
        return { mode: plan.mode, practice: plan.practice.length, triage: plan.triage.length, repeats, remaining, done, quiet: record?.quiet === true, reviewed: plan.reviewedToday,
            minutes: estimateMinutes(plan.practice.length + repeats, plan.triage.length),
            canPractiseMore: (done || remaining === 0) && planSize(buildDailyPlan({ ...input, extra: true })) > 0,
            knownAlready: plan.knownToday };
        // recordVersion：本机进度写入后重新读取
    }, [words, sentences, pendingWordIds, states, today, timezone, userId, recordVersion]);

    // 首页的那一题：没有就拿一道；还没动过的，在别处答过、已不用问或过了一天时换掉；内容改过时跟着更新。
    useEffect(() => {
        if (!userId || wordsLoading || !shelfReady || session) return;
        const pin = homeRef.current;
        if (!pin) {
            // 新设备第一次打开时记录是分批到的：还有词句没有记录就先等取完，免得拿残缺的一份来出题
            const known = new Set(states.map((state) => state.wordId));
            const partial = loading && [...words.filter(({ id }) => !id.startsWith('temp_') && !pendingWordIds?.has(id)), ...sentences].some(({ id }) => !known.has(id));
            if (!partial) pickHome();
            return;
        }
        const record = loadTodayRecord(userId, today), dayOf = dayFormatter(timezone);
        const over = !pin.held && (pin.day !== today || todayView.done || todayView.remaining === 0 || record.quiet);
        const group = over ? [] : pin.group.flatMap((entry) => {
            const { item, attempt } = entry, id = itemId(item);
            const updated: ReviewItem | undefined = item.kind === 'sentence'
                ? sentences.filter((value) => value.id === id).map((value) => value === item.sentence ? item : { ...item, sentence: value })[0]
                : words.filter((value) => value.id === id).map((value) => value === item.word ? item : { ...item, word: value })[0];
            if (!updated) return [];
            // 还没翻开就改了这个词：照旧写法或旧释义写的新句子不能再用
            if ('fresh' in item && updated !== item && !pin.revealed && !shelf.find(item.fresh.id, (updated as typeof item).word)) return [];
            const state = states.find((value) => value.wordId === id);
            const outdated = attempt > 1 ? !record.repeats.some((value) => value.key === item.key && value.attempt === attempt)
                : !!state?.lastReviewedAt && (state.due > today || dayOf(state.lastReviewedAt) === today);
            if (!pin.held && outdated) return [];
            return [updated === item ? entry : { ...entry, item: updated }];
        });
        if (!group.length) pickHome();
        else if (group.length !== pin.group.length || group.some((entry, index) => entry !== pin.group[index])) commitHome({ ...pin, question: group[0], group });
    }, [userId, wordsLoading, loading, shelfReady, session, words, sentences, pendingWordIds, states, today, timezone, todayView, shelf, pickHome, commitHome]);

    // 今天和明天要用新句子问的词，提前在后台写好；明天没有网络也能用。
    useEffect(() => {
        if (!userId || !apiKey || !isOnline) { shelf.prepare(null); return; }
        // 只是在刷新：正在写的接着写，刷新完再按新的计划来
        if (loading || wordsLoading) return;
        const input = { words, sentences, pendingWordIds, states, timezone };
        const plans = [buildDailyPlan({ ...input, today, ...startedPlan(userId, today) }), buildDailyPlan({ ...input, today: addDays(today, 1) })];
        const items = plans.flatMap((plan) => [...plan.practice, ...plan.triage]);
        const stateById = new Map(states.map((state) => [state.wordId, state]));
        const targets = new Map<string, Word>();
        for (const item of items) if (item.kind !== 'sentence' && newSentenceKind(item, stateById.get(item.word.id))) targets.set(item.word.id, item.word);
        shelf.prepare({ userId, apiKey, words, targets: [...targets.values()], soon: new Set(items.map(itemId)) });
    }, [userId, apiKey, isOnline, loading, wordsLoading, words, sentences, pendingWordIds, states, today, timezone, shelf]);

    const currentGroup = useMemo(() => session ? pageOf(session) : [], [session]);
    return { loading, totalTracked, today: todayView, session, currentQuestion: currentGroup[0] ?? null, currentGroup, startSession, startExtraSession, endSession, gradeQuestion, gradeGroup, gradeWord, states, day: today, timezone, home: session ? null : home, holdHome, skipHome, quietHome, rejectSentence: shelf.reject, refreshFromServer,
        legacyPendingCount, failedEventCount: failedView.userId === userId ? failedView.count : 0 };
}

export default useReview;
