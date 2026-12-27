import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StoryScript, Word } from '../types';
import type { ReviewState } from '../services/srs';
import { SENTENCE_WRITING_DELAY } from '../constants';
import { AI_CONTENT_ERROR } from '../services/openai';
import { composeEpisode, forgettable, hasStoryWords, nextLines, storyToday, type Story, type StoryEpisode, type StoryPhase } from '../services/story';
import { addEpisode, addGloss, answerGap, chooseStory, countStoryWriting, draftWish, dropWish, finishEpisode, forgetFailure, keepScript, loadStory, lookUpWord, mayWriteStory, pickNext, prepareStory, readTold, startStory, syncStory, watchStory, wishStory, type StoryRecord, type ToldTitle } from '../services/storyStore';
import { explainWords, writeScript } from '../services/storyWriter';

/** 今天读的一集之外，再提前备好一集：明天一打开就能接着读，没有网络也行。 */
const AHEAD = 2;
/** 还剩这么多集没读时，问一声接着想看哪个。 */
const CHOICE_EPISODES = 3;
/** 云端读过之后，切回窗口时隔这么久才再读一次。 */
const SYNC_INTERVAL = 60_000;
/** AI 没写成时先等这么久，连着失败就加倍。 */
const PAUSE_MS = 2 * 60_000;
const MAX_PAUSE_MS = 60 * 60_000;
/** 这台设备还没和云端对过、又连不上时，隔这么久再试，连着失败就加倍。 */
const RECHECK_MS = 5_000;
/** 别的窗口正在写时，隔这么久再看一次：它可能没写完就关掉了。 */
const TURN_MS = 30_000;
/** 对过一次以后又连不上云端：这时不写，对上了马上接着来。 */
const CUT_OFF = '暂时连不上';
/** 用户的一句话试了这么多次都变不成剧本，就请他换一句。 */
const MAX_REFUSALS = 2;
/** 一集的释义试了这么多次都写不成，就不再试：点词时照旧给整句中文。 */
const MAX_GLOSSING = 2;

interface UseStoryProps {
    userId: string | undefined;
    words: Word[];
    states: ReviewState[];
    /** 学习时区里的今天，和那个时区。 */
    day: string;
    timezone?: string;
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
    /** 自己写的一句话，正在变成剧本。原来的故事在它写好之前还能接着读。 */
    wish: string | null;
    /** 那句话编好了，叫这个名字。今天这一集还没读完时先不换。 */
    wishReady: string | null;
    /** 上次写的那句没写成。 */
    wishFailed: boolean;
    /** 输入框里写了一半的，或没写成、不等了的那句。 */
    draft: string;
    /** 快讲完了，可以挑接下来讲哪个：picked 是已经点了的那一句，没点是 null。还没到时候是 null。 */
    next: { picked: string | null } | null;
    /** 以前读过的，最近的在前。 */
    past: ToldTitle[];
    /** 在这一集里点开看意思，就算没想起来的词。 */
    forgettable: Set<string>;
    /** 这一集里点开过的这些词：true 是没想起来，false 是用户说其实记得。 */
    looked: Record<string, boolean>;
    /** 现在为什么不能写新的：没有 Key、离线、存的词太少、今天写的次数到了上限；loading 是还没读完、不知道能不能，unreachable 是读不到云端。null 是可以写。 */
    blocked: 'key' | 'words' | 'offline' | 'limit' | 'loading' | 'unreachable' | null;
    /** 上一次没写成是因为什么，隔一阵会自动再试。null 是没有问题。 */
    trouble: string | null;
    choose: (script: StoryScript) => void;
    wishFor: (text: string) => void;
    answer: (gap: number, right: boolean) => void;
    finish: () => void;
    /** 点开了一个早就存过的词。forgot 是 false：其实记得。 */
    look: (wordId: string, forgot: boolean) => void;
    /** 接下来讲这个。 */
    pick: (key: string) => void;
    /** 下一个故事不等到明天，现在就开讲。 */
    startNow: () => void;
    /** 翻开以前读过的一个故事。 */
    readTold: (id: string) => Promise<Story>;
    /** 不等自己写的那句了，编好的也不要。 */
    cancelWish: () => void;
    /** 不等读完，马上换成编好的那个。 */
    startWish: () => void;
    /** 不换故事了，也不再提没写成的那句。 */
    dismiss: () => void;
    /** 记下写了一半的那句。 */
    keepDraft: (text: string) => void;
}

const NO_ANSWERS: Record<number, boolean> = {};
const NONE_LOOKED: Record<string, boolean> = {};
const phaseOf = (record: StoryRecord, day: string) => storyToday(record.story, day, record).phase;
/** 十集都写好了没有。 */
const complete = (story: Story) => story.episodes.length >= story.script.beats.length;
/** 连载小故事：选了哪个、读到哪里，以及在后台写下一集。没写好时只在「故事」里说一声，别处照常。 */
export function useStory({ userId, words, states, day, timezone, ready, apiKey, isOnline }: UseStoryProps): StoryView {
    const [version, setVersion] = useState(0);
    const [retry, setRetry] = useState(0);
    const live = useRef({ userId, words, states, day, timezone, ready, apiKey, isOnline });
    live.current = { userId, words, states, day, timezone, ready, apiKey, isOnline };
    const mounted = useRef(false);
    const syncing = useRef<Promise<boolean> | null>(null);
    const syncedAt = useRef(0);
    const working = useRef(false);
    /** 正在写的时候又有了新的要写。 */
    const again = useRef(false);
    /** 上一次和云端对的时候连不上。count 让连着几次失败也各触发一次重试。 */
    const [unreachable, setUnreachable] = useState({ owner: '', count: 0 });
    const [trouble, setTrouble] = useState<string | null>(null);
    /** 每一集的释义补写过几次。 */
    const glossed = useRef(new Map<string, number>());
    const unglossed = (story: Story | null) => story?.episodes.filter(({ number, content }) => !content.gloss && (glossed.current.get(`${story.id}-${number}`) ?? 0) < MAX_GLOSSING) ?? [];
    const pause = useRef({ until: 0, length: PAUSE_MS, key: '' });
    /** 因为连不上云端停着的，到点再试；先对上了就不用等。 */
    const cutOff = useRef<ReturnType<typeof setTimeout> | null>(null);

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
        if (mounted.current && live.current.userId === owner) {
            if (done) {
                syncedAt.current = Date.now();
                if (cutOff.current) {
                    clearTimeout(cutOff.current); cutOff.current = null;
                    setTrouble((now) => now === CUT_OFF ? null : now);
                    if (!working.current) setRetry((count) => count + 1);
                }
            // 对上过一次就够了，之后偶尔连不上不影响读
            } else if (!loadStory(owner).checked) setUnreachable((before) => ({ owner, count: before.owner === owner ? before.count + 1 : 1 }));
        }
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
    const checked = record?.checked ?? false, failures = unreachable.owner === userId ? unreachable.count : 0;
    useEffect(() => {
        if (!isOnline || checked || !failures) return;
        const timer = setTimeout(() => void sync(), Math.min(MAX_PAUSE_MS, RECHECK_MS * 2 ** (failures - 1)));
        return () => clearTimeout(timer);
    }, [isOnline, checked, failures, sync]);

    /** 把缺的写出来：先把用户的一句话变成剧本，再写到比今天多备一集为止。讲完了自己接下一个，下一个的第一集也提前备好。 */
    const work = useCallback(async () => {
        const owner = live.current.userId;
        const wanted = () => mounted.current && live.current.userId === owner && !!live.current.apiKey;
        const failed = (message: string) => {
            setTrouble(message);
            pause.current = { ...pause.current, until: Date.now() + pause.current.length, length: Math.min(MAX_PAUSE_MS, pause.current.length * 2) };
            setTimeout(() => { if (mounted.current) setRetry((count) => count + 1); }, pause.current.until - Date.now());
        };
        /** 连不上云端：没有花 AI 的次数，不用越等越久。 */
        const unsynced = () => {
            setTrouble(CUT_OFF);
            if (cutOff.current) clearTimeout(cutOff.current);
            cutOff.current = setTimeout(() => { if (mounted.current) setRetry((count) => count + 1); }, PAUSE_MS);
        };
        let refusals = 0;
        /** 讲完了：换到下一个不用 AI，服务有问题或今天写到上限时也照样接。 */
        const over = () => { const { story, wish } = loadStory(owner!); return !!story && !wish && complete(story) && story.episodes.every(({ readOn }) => readOn); };
        while (owner && wanted() && live.current.ready && live.current.isOnline && (over() || (Date.now() >= pause.current.until && mayWriteStory(owner)))) {
            // 别的设备可能已经写好了
            if (!await sync()) { if (wanted()) unsynced(); return; }
            // 等的时候可能退出了登录或删掉了 Key
            if (!wanted()) return;
            const record = loadStory(owner), { story, wish } = record, key = live.current.apiKey;
            let message = '';
            if (wish) {
                // 写了这句以后，别的设备上换了故事：不能过几天又拿它把那边正在读的顶掉
                if ((story?.id ?? null) !== wish.after) { dropWish(owner, false); continue; }
                // 编好的等今天这一集读完：在哪台设备上读完都算。刚和云端对过，读完的日期已经记上了
                if (wish.script) {
                    const phase = phaseOf(record, live.current.day);
                    if (phase === 'reading') return;
                    chooseStory(owner, wish.script, { wait: phase === 'next' }); continue;
                }
                const waiting = () => wanted() && loadStory(owner).wish?.text === wish.text;
                countStoryWriting(owner);
                const script = await writeScript(wish.text, key, (reason) => { message = reason; }, waiting);
                // 不等了，或换了一句、直接挑了一个：接着写现在要的
                if (!waiting()) continue;
                if (!script && message !== AI_CONTENT_ERROR) {
                    countStoryWriting(owner, -1);
                    // 写的时候换了 Key：旧的出的问题和新的无关，马上用新的再来
                    if (key !== live.current.apiKey) continue;
                    failed(message); return;
                }
                setTrouble(null);
                // 写的这一两分钟里别的设备可能换了故事，先看一眼。这时连不上也不丢掉写好的：传的时候云端还会再核对
                if (script) await sync();
                const now = loadStory(owner);
                if (!waiting() || (now.story?.id ?? null) !== now.wish?.after) continue;
                if (script) {
                    const phase = phaseOf(loadStory(owner), live.current.day);
                    if (phase === 'reading') keepScript(owner, script); else chooseStory(owner, script, { wait: phase === 'next' });
                } else if (++refusals >= MAX_REFUSALS) { dropWish(owner, true); return; }
                continue;
            }
            if (!story) return;
            const unread = story.episodes.filter(({ readOn }) => !readOn), done = complete(story);
            /** 换了故事、写了一句想看的，或正备着下一个时手上这个读完了：不用再写手上这份。 */
            const current = () => { const now = loadStory(owner); return wanted() && !now.wish && now.story?.id === story.id && now.story.episodes.length === story.episodes.length && (!unread.length || phaseOf(now, live.current.day) !== 'ended'); };
            const next = record.next?.after === story.id ? record.next : null;
            /** 接着讲哪个：备好了的，点的那一句，或三句里的第一句。点的那句这个版本里没有时，也讲第一句。 */
            const following = async () => {
                if (record.prepared?.after === story.id) return record.prepared.script;
                const { STORY_SCRIPTS } = await import('../services/storyScripts'), lines = nextLines(STORY_SCRIPTS, story.script.key, record.past);
                return STORY_SCRIPTS.find(({ key }) => key === next?.picked) ?? lines[0];
            };
            /** 这期间没有改点别的一句。 */
            const fits = ({ key }: StoryScript) => { const now = loadStory(owner).next; return now?.after !== story.id || now.picked === key || now.picked === next?.picked; };
            // 都读完了，读完的日期也已经记到云端：接下一个。对的时候才读完的，再对一次
            if (done && !unread.length) { const script = await following(); if (current() && fits(script) && !loadStory(owner).unsent.read.length) { chooseStory(owner, script, { wait: true }); void sync(); } continue; }
            const full = unread.length >= AHEAD || (done && record.prepared?.after === story.id);
            // 先补要读的几集的释义，再写新的；读过的最后补，近的在前
            const lacking = unglossed(story), bare = lacking.find(({ readOn }) => !readOn) ?? (full ? lacking.at(-1) : undefined);
            if (bare) {
                const id = `${story.id}-${bare.number}`;
                glossed.current.set(id, (glossed.current.get(id) ?? 0) + 1);
                const gloss = await explainWords(bare.content.sentences, bare.language, key, (reason) => { message = reason; });
                if (!wanted()) return;
                if (gloss) { setTrouble(null); pause.current.length = PAUSE_MS; addGloss(owner, story.id, bare.number, gloss); }
                else if (message !== AI_CONTENT_ERROR) {
                    // 服务的问题不算这一集试过
                    glossed.current.set(id, (glossed.current.get(id) ?? 1) - 1);
                    if (key === live.current.apiKey) { failed(message); return; }
                }
                continue;
            }
            const { words: library, states: schedule, day: today, timezone: zone } = live.current;
            if (full) return;
            if (!hasStoryWords(library, schedule)) return;
            const script = done ? await following() : story.script;
            if (!current() || (done && !fits(script))) continue;
            countStoryWriting(owner);
            const still = () => current() && (!done || fits(script));
            const written = await composeEpisode(done ? { script, episodes: [] } : story, { words: library, states: schedule, today, timezone: zone, exclude: new Set(unread.flatMap(({ content }) => content.gaps.map(({ wordId }) => wordId))) }, key, still, (reason) => { message = reason; });
            if (written === 'stopped' || !still()) continue;
            if (written === 'unavailable') {
                countStoryWriting(owner, -1);
                if (key !== live.current.apiKey) continue;
                failed(message); return;
            }
            setTrouble(null);
            pause.current.length = PAUSE_MS;
            if (written === 'unfit') continue;
            if (done) prepareStory(owner, story.id, script, written); else { addEpisode(owner, story.id, written); void sync(); }
        }
    }, [sync]);

    const enough = useMemo(() => hasStoryWords(words, states), [words, states]);
    // 选了故事、读完一集、换了 Key 或恢复网络时，看看要不要接着写
    const { story = null, wish = null, next = null, prepared = null, lastRead = null, eager = null } = record ?? {};
    const unread = story?.episodes.filter(({ readOn }) => !readOn).length ?? 0;
    const { phase, episode } = useMemo(() => storyToday(story, day, { lastRead, eager }), [story, day, lastRead, eager]);
    // 编好的那个只等今天这一集读完；这期间别的设备换了故事，就还要去作废它
    const waitingScript = wish?.script && wish.after === (story?.id ?? null) ? wish.script : null;
    const missing = wish ? !waitingScript || phase !== 'reading' : !!story && (phase === 'ended' || (unread < AHEAD && !(complete(story) && prepared?.after === story.id)) || unglossed(story).length > 0);
    useEffect(() => {
        if (!userId || !apiKey || !isOnline || !ready || !enough || !missing) return;
        if (pause.current.key !== apiKey) { pause.current = { until: 0, length: PAUSE_MS, key: apiKey }; setTrouble(null); }
        let turn: ReturnType<typeof setTimeout> | undefined;
        const timer = setTimeout(() => {
            if (working.current) { again.current = true; return; }
            working.current = true;
            // 同时开着几个窗口时只由一个来写
            const taken = () => { turn = setTimeout(() => setRetry((count) => count + 1), TURN_MS); };
            const run = navigator.locks ? navigator.locks.request('vocab-story', { ifAvailable: true }, (lock) => lock ? work() : taken()) : work();
            void Promise.resolve(run).catch(() => { /* 下次再写 */ }).finally(() => {
                working.current = false;
                if (again.current && mounted.current) setRetry((count) => count + 1);
                again.current = false;
            });
        }, SENTENCE_WRITING_DELAY);
        return () => { clearTimeout(timer); clearTimeout(turn); };
    }, [userId, apiKey, isOnline, ready, missing, story?.id, unread, wish, retry, day, enough, work]);

    const progress = record?.progress;
    const mine = episode && progress && progress.storyId === story?.id && progress.number === episode.number ? progress : null;
    const answers = mine?.answers ?? NO_ANSWERS, tapped = mine?.looked;
    // 点开以后又在复习里答过的，以那次答的为准
    const looked = useMemo(() => {
        if (!tapped) return NONE_LOOKED;
        const asked = new Map(states.map(({ wordId, lastReviewedAt }) => [wordId, lastReviewedAt ? Date.parse(lastReviewedAt) : 0]));
        return Object.fromEntries(Object.entries(tapped).filter(([id, at]) => at === false || !((asked.get(id) ?? 0) >= Date.parse(at))).map(([id, at]) => [id, at !== false]));
    }, [tapped, states]);
    const old = useMemo(() => forgettable(words, states, day, timezone), [words, states, day, timezone]);
    const actions = useMemo(() => {
        const act = (change: (owner: string) => void) => { const owner = live.current.userId; if (owner) { change(owner); void sync(); } };
        return {
            choose: (script: StoryScript) => act((owner) => chooseStory(owner, script, { wait: phaseOf(loadStory(owner), live.current.day) === 'next' })),
            startNow: () => act(startStory),
            pick: (key: string) => act((owner) => pickNext(owner, key)),
            readTold: (id: string) => { const owner = live.current.userId; return owner ? readTold(owner, id) : Promise.reject(new Error('signed out')); },
            wishFor: (text: string) => act((owner) => wishStory(owner, text)),
            keepDraft: (text: string) => { if (userId) draftWish(userId, text); },
            startWish: () => act((owner) => { const script = loadStory(owner).wish?.script; if (script) chooseStory(owner, script); }),
            cancelWish: () => { const owner = live.current.userId; if (owner) dropWish(owner, false); },
            dismiss: () => { const owner = live.current.userId; if (owner) forgetFailure(owner); },
        };
    }, [userId, sync]);
    const number = episode?.number;
    const answer = useCallback((gap: number, right: boolean) => { if (userId && number) answerGap(userId, number, gap, right); }, [userId, number]);
    const look = useCallback((wordId: string, forgot: boolean) => { if (userId && number) lookUpWord(userId, number, wordId, forgot); }, [userId, number]);
    const finish = useCallback(() => { if (userId && number) { finishEpisode(userId, number, live.current.day); void sync(); } }, [userId, number, sync]);
    const left = story ? story.script.beats.length - story.episodes.filter(({ readOn }) => readOn).length : 0;
    const past = record?.past ?? [], wishFailed = record?.wishFailed ?? false, draft = record?.draft ?? '';
    /** 这个账号的词和排期都读好过一次。 */
    const settled = useRef<string>(undefined);
    if (ready && words.length > 0) settled.current = userId;
    const blocked: StoryView['blocked'] = !apiKey ? 'key' : !isOnline ? 'offline' : !checked ? (failures ? 'unreachable' : 'loading')
        // 还没读完时不说词不够；读好过以后，切回窗口重新读一遍时也不用改口说正在读
        : !enough ? (ready || settled.current === userId ? 'words' : 'loading') : userId && !mayWriteStory(userId) ? 'limit' : null;
    return useMemo(() => ({ phase, story, episode, answers, wish: wish?.text ?? null, wishReady: waitingScript?.title ?? null, wishFailed, draft, next: left > 0 && left <= CHOICE_EPISODES ? { picked: next?.after === story?.id ? next?.picked ?? null : null } : null, past, forgettable: old, looked, blocked, trouble, ...actions, answer, look, finish }), [record, phase, story, episode, answers, looked, old, wish, blocked, trouble, actions, answer, look, finish]);
}

export default useStory;
