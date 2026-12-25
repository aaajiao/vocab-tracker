import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StoryScript, Word } from '../types';
import type { ReviewState } from '../services/srs';
import { SENTENCE_WRITING_DELAY } from '../constants';
import { AI_CONTENT_ERROR } from '../services/openai';
import { composeEpisode, hasStoryWords, storyToday, type Story, type StoryEpisode, type StoryPhase } from '../services/story';
import { addEpisode, answerGap, chooseStory, countStoryWriting, dismissStories, dropWish, finishEpisode, loadStory, mayWriteStory, syncStory, watchStory, wishStory } from '../services/storyStore';
import { writeScript } from '../services/storyWriter';

/** 今天读的一集之外，再提前备好一集：明天一打开就能接着读，没有网络也行。 */
const AHEAD = 2;
/** 云端读过之后，切回窗口时隔这么久才再读一次。 */
const SYNC_INTERVAL = 60_000;
/** 服务连不上时先等这么久，连着失败就加倍。 */
const PAUSE_MS = 2 * 60_000;
const MAX_PAUSE_MS = 60 * 60_000;
/** 用户的一句话试了这么多次都变不成剧本，就请他换一句。 */
const MAX_REFUSALS = 2;

interface UseStoryProps {
    userId: string | undefined;
    words: Word[];
    states: ReviewState[];
    /** 学习时区里的今天。 */
    day: string;
    /** 词和排期都读好了。 */
    ready: boolean;
    apiKey: string;
    isOnline: boolean;
}
export interface StoryView {
    phase: StoryPhase;
    story: Story | null;
    /** 今天要读的一集。 */
    episode: StoryEpisode | null;
    /** 这一集里各个空答得怎样。 */
    answers: Record<number, boolean>;
    /** 自己写的一句话，正在变成剧本。 */
    wish: string | null;
    /** 上次写的那句没写成。 */
    wishFailed: boolean;
    past: { key: string; title: string }[];
    /** 点过「以后再说」。 */
    declined: boolean;
    /** 现在为什么不能写新的：没有 Key、离线、存的词太少、今天写的次数到了上限；loading 是还没读完、不知道能不能。null 是可以写。 */
    blocked: 'key' | 'words' | 'offline' | 'limit' | 'loading' | null;
    choose: (script: StoryScript) => void;
    wishFor: (text: string) => void;
    answer: (gap: number, right: boolean) => void;
    finish: () => void;
    /** 不等自己写的那句了。 */
    cancelWish: () => void;
    /** 关掉挑故事的卡片。 */
    dismiss: () => void;
}

const NO_ANSWERS: Record<number, boolean> = {};

/** 连载小故事：选了哪个、读到哪里，以及在后台写下一集。没写好时不出现加载状态，首页照常出题。 */
export function useStory({ userId, words, states, day, ready, apiKey, isOnline }: UseStoryProps): StoryView {
    const [version, setVersion] = useState(0);
    const [retry, setRetry] = useState(0);
    const live = useRef({ userId, words, states, day, ready, apiKey, isOnline });
    live.current = { userId, words, states, day, ready, apiKey, isOnline };
    const mounted = useRef(false);
    const syncing = useRef<Promise<boolean> | null>(null);
    const syncedAt = useRef(0);
    const working = useRef(false);
    const pause = useRef({ until: 0, length: PAUSE_MS, key: '' });

    useEffect(() => {
        mounted.current = true;
        const stop = watchStory(() => setVersion((current) => current + 1));
        return () => { mounted.current = false; stop(); };
    }, []);
    const record = useMemo(() => userId ? loadStory(userId) : null, [userId, version]);

    /** 与云端对一遍。同时只进行一次；已经在进行时，等它结束后再来一次，免得漏掉刚改的。 */
    const sync = useCallback(async (): Promise<boolean> => {
        while (syncing.current) await syncing.current;
        const owner = live.current.userId;
        if (!owner || !live.current.isOnline || !mounted.current) return false;
        const run = syncStory(owner).then(() => true, () => false);
        syncing.current = run;
        const done = await run;
        if (syncing.current === run) syncing.current = null;
        if (done && mounted.current && live.current.userId === owner) syncedAt.current = Date.now();
        return done;
    }, []);
    useEffect(() => {
        if (!userId || !isOnline) return;
        syncedAt.current = 0;
        void sync();
        const check = () => { if (document.visibilityState === 'visible' && Date.now() - syncedAt.current > SYNC_INTERVAL) void sync(); };
        window.addEventListener('focus', check); document.addEventListener('visibilitychange', check);
        return () => { window.removeEventListener('focus', check); document.removeEventListener('visibilitychange', check); };
    }, [userId, isOnline, sync]);

    /** 把缺的写出来：先把用户的一句话变成剧本，再写到比今天多备一集为止。 */
    const work = useCallback(async () => {
        const owner = live.current.userId;
        const wanted = () => mounted.current && live.current.userId === owner && !!live.current.apiKey;
        const failed = () => {
            pause.current = { ...pause.current, until: Date.now() + pause.current.length, length: Math.min(MAX_PAUSE_MS, pause.current.length * 2) };
            setTimeout(() => { if (mounted.current) setRetry((count) => count + 1); }, pause.current.until - Date.now());
        };
        let refusals = 0;
        while (owner && wanted() && live.current.ready && live.current.isOnline && Date.now() >= pause.current.until && mayWriteStory(owner)) {
            // 别的设备可能已经写好了
            if (!await sync()) { if (wanted()) failed(); return; }
            const { story, wish } = loadStory(owner), key = live.current.apiKey;
            if (wish) {
                let unfit = false;
                const script = await writeScript(wish, key, (message) => { unfit = message === AI_CONTENT_ERROR; });
                if (!wanted() || loadStory(owner).wish !== wish) return;
                if (!script && !unfit) { failed(); return; }
                countStoryWriting(owner);
                if (script) chooseStory(owner, script);
                else if (++refusals >= MAX_REFUSALS) { dropWish(owner, true); return; }
                continue;
            }
            const unread = story?.episodes.filter(({ readOn }) => !readOn) ?? [];
            if (!story || unread.length >= AHEAD || story.episodes.length >= story.script.beats.length) return;
            const current = () => { const now = loadStory(owner).story; return wanted() && now?.id === story.id && now.episodes.length === story.episodes.length; };
            const { words: library, states: schedule, day: today } = live.current;
            if (!hasStoryWords(library, schedule)) return;
            const written = await composeEpisode(story, { words: library, states: schedule, today, exclude: new Set(unread.flatMap(({ content }) => content.gaps.map(({ wordId }) => wordId))) }, key, current);
            if (written === 'stopped' || !current()) continue;
            if (written === 'unavailable') { failed(); return; }
            pause.current.length = PAUSE_MS;
            countStoryWriting(owner);
            if (written !== 'unfit') { addEpisode(owner, story.id, written); void sync(); }
        }
    }, [sync]);

    const enough = useMemo(() => hasStoryWords(words, states), [words, states]);
    // 选了故事、读完一集、换了 Key 或恢复网络时，看看要不要接着写
    const { story = null, wish = null } = record ?? {};
    const unread = story?.episodes.filter(({ readOn }) => !readOn).length ?? 0;
    const missing = !!wish || (!!story && unread < AHEAD && story.episodes.length < story.script.beats.length);
    useEffect(() => {
        if (!userId || !apiKey || !isOnline || !ready || !enough || !missing) return;
        if (pause.current.key !== apiKey) pause.current = { until: 0, length: PAUSE_MS, key: apiKey };
        const timer = setTimeout(() => {
            if (working.current) return;
            working.current = true;
            // 同时开着几个窗口时只由一个来写
            const run = navigator.locks ? navigator.locks.request('vocab-story', { ifAvailable: true }, (lock) => lock ? work() : undefined) : work();
            void Promise.resolve(run).catch(() => { /* 下次再写 */ }).finally(() => { working.current = false; });
        }, SENTENCE_WRITING_DELAY);
        return () => clearTimeout(timer);
    }, [userId, apiKey, isOnline, ready, missing, story?.id, unread, wish, retry, day, enough, work]);

    const { phase, episode } = useMemo(() => wish ? { phase: 'writing' as const, episode: null } : storyToday(story, day), [story, day, wish]);
    const progress = record?.progress;
    const answers = episode && progress && progress.storyId === story?.id && progress.number === episode.number ? progress.answers : NO_ANSWERS;
    const actions = useMemo(() => {
        const act = (change: (owner: string) => void) => { const owner = live.current.userId; if (owner) { change(owner); void sync(); } };
        return {
            choose: (script: StoryScript) => act((owner) => chooseStory(owner, script)),
            wishFor: (text: string) => act((owner) => wishStory(owner, text)),
            cancelWish: () => { const owner = live.current.userId; if (owner) dropWish(owner, false); },
            dismiss: () => { const owner = live.current.userId; if (owner) dismissStories(owner, ['none', 'ended'].includes(storyToday(loadStory(owner).story, live.current.day).phase)); },
        };
    }, [sync]);
    const number = episode?.number;
    const answer = useCallback((gap: number, right: boolean) => { if (userId && number) answerGap(userId, number, gap, right); }, [userId, number]);
    const finish = useCallback(() => { if (userId && number) { finishEpisode(userId, number, live.current.day); void sync(); } }, [userId, number, sync]);
    const past = record?.past ?? [], declined = record?.declined ?? false, wishFailed = record?.wishFailed ?? false;
    const blocked = !apiKey ? 'key' as const : !isOnline ? 'offline' as const : !record?.checked ? 'loading' as const : !enough ? (ready ? 'words' as const : 'loading' as const) : userId && !mayWriteStory(userId) ? 'limit' as const : null;
    return useMemo(() => ({ phase, story, episode, answers, wish, wishFailed, past, declined, blocked, ...actions, answer, finish }), [record, phase, story, episode, answers, wish, blocked, actions, answer, finish]);
}

export default useStory;
