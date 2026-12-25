// 每天一小份复习的出题规则。纯函数：同样的词库、排期和日期总是得到同样的一份。
// 排期算法不在这里（见 srs.ts），这里只决定今天从到期内容里拿哪些、拿多少。
import type { SavedSentence, Word } from '../types';
import type { ReviewState } from './srs';
import type { NewSentence } from './newSentences';
import { findTargets, stripArticle } from './cloze';
import { sentenceIdentity } from './sameText';

/** 平时一份的题数。欠下再多也只拿这么多。 */
export const DAILY_SIZE = 10;
const DAILY_SENTENCES = 2;
const DAILY_FRESH = 3;
/** 摸底期间一份 = 3 道练习 + 30 个从没复习过的旧词快速过一遍。 */
const TRIAGE_PRACTICE = 3;
const TRIAGE_SENTENCES = 1;
const TRIAGE_FRESH = 30;
/** 积压的旧词少到连同练习凑不出平时一份的题数时，就并入平时的一份。摸底的一份也至少有平时那么多题，两边在这里正好接上，换设备后认错了也只差几题。 */
const TRIAGE_MIN_BACKLOG = DAILY_SIZE - TRIAGE_PRACTICE;
/** 只有这个时间以前存的词算积压。之后存的词由平时每份里的几个新词消化，不会重新进入摸底。 */
export const TRIAGE_BACKLOG_BEFORE = Date.UTC(2027, 0, 1);
/** 德语、英语大约 6:4，按固定顺序轮换；某一种不够时由另一种补上。摸底的旧词另按剩余比例取。 */
const LANGUAGE_PATTERN = ['de', 'en', 'de', 'en', 'de'] as const;
/** 整句回忆从短句开始，超过这个词数的排在后面。 */
const SHORT_SENTENCE_WORDS = 12;
const INITIAL_EASE = 2.5;
/** 第一次答「认识」的间隔，见 srs.ts；「模糊」是 1 天。 */
const FIRST_KNOWN_DAYS = 3;
/** 连续答对这么多次之后，从填空换成看中文说整句。 */
const SAY_AFTER = 3;

/** triage 摸底；recall 看词想意思；cloze 例句填空；sentence 看中文说原句；gap 新句子填空；say 看中文说新句子。 */
export type QuestionKind = 'triage' | 'recall' | 'cloze' | 'sentence' | 'gap' | 'say';
export type ReviewItem =
    | { key: string; kind: 'triage' | 'recall' | 'cloze'; word: Word }
    /** 换成新句子来问，记的仍然是这个词。others 是句子里用到的其他已存单词。 */
    | { key: string; kind: 'gap' | 'say'; word: Word; fresh: NewSentence; others: Word[] }
    | { key: string; kind: 'sentence'; sentence: SavedSentence };

export interface DailyPlan {
    mode: 'triage' | 'steady';
    /** 练习题：没想起来的会在当次末尾再来一遍。 */
    practice: ReviewItem[];
    /** 摸底题：只问认不认识，当天不重复。 */
    triage: ReviewItem[];
    /** 今天已经答过的词和句子数，网页和 Codex 都算。 */
    reviewedToday: number;
    /** 其中第一次答就认识的词数。 */
    knownToday: number;
}
export interface DailyPlanInput {
    words: Word[];
    sentences: SavedSentence[];
    /** 词和句子的复习状态。没有状态的内容不出题：可能只是还没取到，不能当成从没复习过。 */
    states: ReviewState[];
    today: string;
    timezone: string;
    pendingWordIds?: Set<string>;
    /** 今天第一次开始时定下的模式，中途不再改变。 */
    mode?: DailyPlan['mode'];
    /** 今天在本机练习时答过、还要再来一遍的题。第一次忘记的旧词，状态和刚学的新词一样，靠它区分。 */
    practised?: Set<string>;
    /** 今天点过「换一题」的，按点的先后。仍算在今天这一份里，排在最后。 */
    later?: string[];
    /** 做完之后再来一份：不扣除今天做过的数量；没有到期内容时提前拿后面的。 */
    extra?: boolean;
    /** 今天在本机已经问过一个记牢的。答了「模糊」以后，只看状态认不出来。 */
    solidAsked?: boolean;
}
/** 记牢了的：答对过，没忘过，也没答过「模糊」。 */
export const isSolid = ({ reps, lapses, ease }: ReviewState) => reps > 0 && lapses === 0 && ease >= INITIAL_EASE;

export const wordKey = (id: string) => `word:${id}`;
export const sentenceKey = (id: string) => `sentence:${id}`;
export function itemId(item: ReviewItem): string { return contentOf(item).id; }
const contentOf = (item: ReviewItem) => item.kind === 'sentence' ? item.sentence : item.word;
const textOf = (item: Word | SavedSentence) => ('sentence' in item ? item.sentence : item.example).trim();
/** 列表里的这一条会露出这道题的答案：就是它，用的是同一句例句，同一个名词带冠词又存了一遍，或者是一句话的重点词、造句用的词里有这个词。 */
export function givesAway(item: ReviewItem, other: Word | SavedSentence): boolean {
    const text = sentenceIdentity(textOf(contentOf(item)));
    if (other.id === itemId(item) || (text !== '' && sentenceIdentity(textOf(other)) === text)) return true;
    if (item.kind === 'sentence' || other.language !== item.word.language) return false;
    // 查词存的德语名词不带冠词，句子的重点词带冠词；宁可多遮一条
    const bare = (word: string) => stripArticle(word.trim(), other.language).toLowerCase();
    const asked = bare(item.word.word);
    const shown = 'sentence' in other ? [...(other.keywords || []).map(({ word }) => word), ...(other.source_words || [])] : [other.word];
    return shown.some((word) => bare(word) === asked);
}

/** 不传时区时按这台设备的。 */
export function dayFormatter(timezone?: string): (time: string | number | Date) => string {
    // sv-SE 的日期就是 YYYY-MM-DD；复用同一个格式化对象，几百个词逐个新建会明显变慢。
    const format = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone });
    return (time) => {
        const date = new Date(time);
        return Number.isNaN(date.getTime()) ? '' : format.format(date);
    };
}

interface Candidate { item: ReviewItem; language: 'en' | 'de'; state: ReviewState; createdAt: number }
type Order = (a: Candidate, b: Candidate) => number;

const byDue: Order = (a, b) => a.state.due.localeCompare(b.state.due) || a.createdAt - b.createdAt || a.item.key.localeCompare(b.item.key);
const newestFirst: Order = (a, b) => b.createdAt - a.createdAt || a.item.key.localeCompare(b.item.key);
const byLastReview: Order = (a, b) => (a.state.lastReviewedAt || '').localeCompare(b.state.lastReviewedAt || '') || a.item.key.localeCompare(b.item.key);

/** 做过一次、例句里又能找到这个词，才用填空题；否则先从看词想意思开始。 */
function wordItem(word: Word, state: ReviewState): ReviewItem {
    const kind = state.reps > 0 && findTargets(word.example, word.word, word.language).length > 0 ? 'cloze' : 'recall';
    return { key: wordKey(word.id), kind, word };
}

/** 上次答对的词换一句新的来问：先填空，记牢了再看中文说整句。还没答对过或上次没想起来的，先看词想意思。 */
export function newSentenceKind(item: ReviewItem, state: ReviewState | undefined): 'gap' | 'say' | null {
    if ((item.kind !== 'cloze' && item.kind !== 'recall') || !state || state.reps === 0) return null;
    return state.reps >= SAY_AFTER ? 'say' : 'gap';
}

export function buildDailyPlan({ words, sentences, states, today, timezone, pendingWordIds, mode: startedMode, practised, later = [], extra = false, solidAsked = false }: DailyPlanInput): DailyPlan {
    const dayOf = dayFormatter(timezone);
    const stateById = new Map(states.map((state) => [state.wordId, state]));
    const reviewedToday = (state: ReviewState) => state.lastReviewedAt !== null && dayOf(state.lastReviewedAt) === today;
    const done = { sentences: 0, words: 0, fresh: 0 };
    let backlog = 0, unsureBacklog = 0, solidDone = 0;
    // 今天第一次答又没想起来的词，各道练习题的作答时间，第一个答上来的旧词的时间。
    const unsure: { at: number; old: boolean }[] = [], practisedAt: number[] = [];
    let firstKnown = Infinity, knownToday = 0;
    // 今天已经看过或排进来的原句。从句子里添加的词以这句话为例句，答案一翻开，同一句里的其他题就等于看过了，所以一天只出一个。
    const texts = new Set<string>();
    const noteText = (item: Word | SavedSentence) => { const text = textOf(item); if (text) texts.add(text); };

    const fresh: Candidate[] = [], missed: Candidate[] = [], shaky: Candidate[] = [], solid: Candidate[] = [];
    const dueSentences: Candidate[] = [], newSentences: Candidate[] = [], ahead: Candidate[] = [];
    for (const word of words) {
        const state = stateById.get(word.id);
        if (!state || word.id.startsWith('temp_') || pendingWordIds?.has(word.id)) continue;
        const firstReviewedToday = reviewedToday(state) && state.reps + state.lapses === 1 && !practised?.has(wordKey(word.id));
        // 按今天开始时的数量判断是否还在摸底。答了没想起来的，只凭状态分不清是第一次答还是练过的词第一次忘，另外记数。
        const old = (state.lastReviewedAt === null || firstReviewedToday) && word.timestamp < TRIAGE_BACKLOG_BEFORE && dayOf(word.timestamp) < today;
        if (old) backlog++;
        if (firstReviewedToday) {
            const at = Date.parse(state.lastReviewedAt!);
            if (state.reps === 0) { unsure.push({ at, old }); if (old) unsureBacklog++; }
            else firstKnown = Math.min(firstKnown, at);
            if (state.intervalDays === FIRST_KNOWN_DAYS) knownToday++;
        }
        if (reviewedToday(state)) {
            noteText(word);
            if (firstReviewedToday) done.fresh++; else { done.words++; practisedAt.push(Date.parse(state.lastReviewedAt!)); }
            // 答之前是记牢了的：今天以前没忘过，难度也没降过（今天忘了降 0.2）。今天答「模糊」的和以前模糊过、今天答对的分不清，靠本机记下的 solidAsked。
            if (!firstReviewedToday && (state.reps === 0 ? state.lapses === 1 && state.ease > INITIAL_EASE - 0.21 : state.lapses === 0 && state.reps > 1 && state.ease >= INITIAL_EASE)) solidDone++;
            continue;
        }
        const candidate: Candidate = { item: wordItem(word, state), language: word.language, state, createdAt: word.timestamp || 0 };
        if (state.lastReviewedAt === null) {
            // 当天存的词隔天再问。
            if (dayOf(word.timestamp) < today) fresh.push({ ...candidate, item: { key: wordKey(word.id), kind: 'triage', word } });
        } else if (state.due > today) ahead.push(candidate);
        else if (state.reps === 0) missed.push(candidate);
        else (isSolid(state) ? solid : shaky).push(candidate);
    }
    for (const sentence of sentences) {
        const state = stateById.get(sentence.id);
        // 题面就是中文，没有译文的句子无法提问。
        if (!state || !sentence.sentence_cn.trim()) continue;
        if (reviewedToday(state)) { noteText(sentence); done.sentences++; practisedAt.push(Date.parse(state.lastReviewedAt!)); continue; }
        const candidate: Candidate = { item: { key: sentenceKey(sentence.id), kind: 'sentence', sentence }, language: sentence.language, state, createdAt: Date.parse(sentence.created_at) || 0 };
        if (state.lastReviewedAt === null) { if (dayOf(sentence.created_at) < today) newSentences.push(candidate); }
        else (state.due > today ? ahead : dueSentences).push(candidate);
    }

    const isLong = ({ item }: Candidate) => item.kind === 'sentence' && item.sentence.sentence.trim().split(/\s+/).length > SHORT_SENTENCE_WORDS ? 1 : 0;
    fresh.sort(newestFirst);
    // 今天还能问的旧词。同一句原文里的一天只出一个，其余的不算。
    const oldTexts = new Set<string>();
    const oldFresh = fresh.filter(({ item, createdAt }) => {
        const text = textOf(contentOf(item));
        if (createdAt >= TRIAGE_BACKLOG_BEFORE || texts.has(text) || oldTexts.has(text)) return false;
        if (text) oldTexts.add(text);
        return true;
    });
    shaky.sort(byDue); solid.sort(byDue); dueSentences.sort(byDue); ahead.sort(byDue);
    newSentences.sort((a, b) => isLong(a) - isLong(b) || newestFirst(a, b));
    // 刚忘的趁热先练（昨天的最先）；同时留一个位置给忘了最久的，免得它们一直排不上。
    const recentMisses = missed.slice().sort((a, b) => b.state.due.localeCompare(a.state.due) || byLastReview(a, b));
    const oldMisses = missed.slice().sort((a, b) => a.state.due.localeCompare(b.state.due) || byLastReview(a, b));

    const [year, month, day] = today.split('-').map(Number);
    const dayNumber = Math.round(Date.UTC(year, month - 1, day) / 86_400_000);
    const reviewed = done.sentences + done.words + done.fresh;
    const used = new Set<string>();
    const take = (pool: Candidate[], preferred?: 'en' | 'de'): ReviewItem | undefined => {
        const language = preferred ?? LANGUAGE_PATTERN[(dayNumber + reviewed + used.size) % LANGUAGE_PATTERN.length];
        const left = pool.filter(({ item }) => !used.has(item.key) && !texts.has(textOf(contentOf(item))));
        const picked = left.find((candidate) => candidate.language === language) || left[0];
        if (!picked) return undefined;
        used.add(picked.item.key);
        noteText(contentOf(picked.item));
        return picked.item;
    };
    const takeMany = (count: number, next: (index: number) => ReviewItem | undefined): ReviewItem[] => {
        const items: ReviewItem[] = [];
        while (items.length < count) { const item = next(items.length); if (!item) break; items.push(item); }
        return items;
    };

    // 一份总是先练习、再过旧词：在第一个答上来的旧词之前没想起来的，是练习题。换设备接着答时只能这样分辨。
    const practiceDone = done.sentences + done.words;
    const leading = unsure.filter(({ at }) => at < firstKnown).sort((a, b) => a.at - b.at);
    // 过到旧词时练习还没做满，之后又做了练习、或还有到期的词：前面是昨晚那一份过了零点接着答的，不算今天的练习。
    const practisedFirst = practisedAt.filter((at) => at < firstKnown).length;
    const carriedOver = firstKnown < Infinity && practisedFirst + leading.length < TRIAGE_PRACTICE
        && (practiceDone > practisedFirst || missed.length + shaky.length + solid.length + dueSentences.length + newSentences.length > 0);
    const missedPractice = carriedOver ? [] : leading.slice(0, Math.max(0, TRIAGE_PRACTICE - practiceDone));
    // 本机没有记下模式（换了设备）又分不清时，看已经做了几道练习：摸底只有三道，超过就是平时的一份。
    // 旧词只剩几个的那一两天，连着忘了几道再换设备，仍可能认错，只差几题。
    const triageDay = backlog - unsureBacklog >= TRIAGE_MIN_BACKLOG || (backlog - missedPractice.filter(({ old }) => old).length >= TRIAGE_MIN_BACKLOG
        && practiceDone + unsure.filter(({ at }) => practisedAt.some((practised) => at < practised)).length <= TRIAGE_PRACTICE);
    const mode = startedMode ?? (triageDay ? 'triage' : 'steady');
    const past = extra ? { sentences: 0, words: 0, fresh: 0 } : done;
    let sentenceSlots: number, freshSlots: number, wordSlots: number;
    // 今天真能问的句子有几句：同一段原文答过或排进来了的不能再问。只给它们留位置，不然每答一题重新排，空着的位置会一直占着新词的名额，或者没完没了。
    const askable = () => new Set([...dueSentences, ...newSentences].filter(({ item }) => !used.has(item.key)).map(({ item }) => textOf(contentOf(item))).filter((text) => !texts.has(text))).size;
    // 再来一份时旧词已经过完的，按平时的一份来
    const triaging = mode === 'triage' && (!extra || oldFresh.length >= TRIAGE_MIN_BACKLOG);
    if (triaging) {
        const missedToday = extra ? 0 : missedPractice.length;
        // 在 Codex 里多练的不占旧词的名额。
        const answered = Math.min(past.sentences + past.words + missedToday, TRIAGE_PRACTICE);
        const left = Math.max(0, TRIAGE_PRACTICE + TRIAGE_FRESH - answered - (past.fresh - missedToday));
        const practiceSlots = Math.min(left, TRIAGE_PRACTICE - answered);
        sentenceSlots = Math.min(practiceSlots, Math.max(0, TRIAGE_SENTENCES - past.sentences), askable());
        wordSlots = practiceSlots - sentenceSlots;
        // 剩下的旧词不到 30 个时，这一份只过旧词；之后存的词从第二天起按平时的一份来。
        freshSlots = Math.min(left - practiceSlots, oldFresh.length);
    } else {
        const left = Math.max(0, DAILY_SIZE - past.sentences - past.words - past.fresh);
        sentenceSlots = Math.min(left, Math.max(0, DAILY_SENTENCES - past.sentences), askable());
        freshSlots = Math.min(left - sentenceSlots, Math.max(0, DAILY_FRESH - past.fresh));
        wordSlots = left - sentenceSlots - freshSlots;
    }

    // 小故事里填的也是练习，可以一道句子都没有就把名额用完：还有句子可问时仍留一句。
    const spare = triaging && !extra && sentenceSlots === 0 && past.sentences === 0 && askable() > 0;
    if (spare) sentenceSlots = 1;

    const onlyOld = triaging && freshSlots === oldFresh.length;
    // 换到最后的题先占好位置，不然每答一题重新排的时候会被别的挤掉。
    const postponed: ReviewItem[] = [], due = extra ? [] : [...dueSentences, ...newSentences, ...missed, ...shaky, ...solid, ...fresh];
    for (const key of later) {
        if (sentenceSlots + wordSlots + freshSlots === 0) break;
        const item = take(due.filter((candidate) => candidate.item.key === key));
        if (!item) continue;
        postponed.push(item);
        if (item.kind === 'triage' ? freshSlots > 0 : sentenceSlots + wordSlots === 0) freshSlots--;
        else if (item.kind === 'sentence' ? sentenceSlots > 0 : wordSlots === 0) sentenceSlots--;
        else wordSlots--;
    }
    // 换到最后的那个词和这句话是同一段原文：多出来的位置不转给别的。
    if (spare) sentenceSlots = Math.min(sentenceSlots, askable());

    // 到期的句子和没问过的句子轮流来；一天只有一句时按日期轮换。
    const sentenceTurn = triaging ? dayNumber : past.sentences;
    const nextSentence = (index: number) => (sentenceTurn + index) % 2 === 0
        ? take(dueSentences) || take(newSentences) : take(newSentences) || take(dueSentences);
    const learning = [recentMisses, shaky, oldMisses, shaky];
    // 平时每份的第一个词是已经记牢的，其余都给还在学的。
    // 按答过的是哪一类来算，不按次序：先在小故事里答了几个还在学的，这个位置也还在。
    // 换到最后的就是记牢了的那个，也算有了：不然换一题又是一个，记牢了的越占越多。
    const solidOver = solidDone > 0 || solidAsked, solidLater = solid.some(({ item }) => postponed.some(({ key }) => key === item.key));
    const solidSlot = !triaging && (extra || !(solidOver || solidLater));
    let turn = Math.max(0, past.words - (!triaging && !extra && solidOver ? 1 : 0));
    const nextLearning = () => {
        for (let step = 0; step < learning.length; step++) {
            const item = take(learning[(turn + step) % learning.length]);
            if (item) { turn += step + 1; return item; }
        }
        return undefined;
    };
    const pickedSentences = takeMany(sentenceSlots, nextSentence);
    // 新词从最近存的开始；平时每份留最后一个位置给存得最久的，免得它们一直排不上。
    const oldestFresh = fresh.slice().reverse();
    // 摸底按剩下的比例取两种语言：固定 6:4 会让德语先过完，最后几天只剩英语。
    const triagePool = onlyOld ? oldFresh : fresh;
    const germanShare = triagePool.filter(({ language }) => language === 'de').length / Math.max(1, triagePool.length);
    const triageLanguage = (index: number) => Math.round((index + 1) * germanShare) > Math.round(index * germanShare) ? 'de' : 'en';
    const triage = takeMany(freshSlots, (index) => triaging
        ? take(triagePool, triageLanguage(index))
        : take(past.fresh + index === DAILY_FRESH - 1 ? oldestFresh : fresh));
    // 摸底的一份凑不到平时的题数时，多练几题补足。
    if (!triaging) wordSlots += freshSlots - triage.length;
    else wordSlots += Math.max(0, DAILY_SIZE - past.sentences - past.words - past.fresh - postponed.length - sentenceSlots - wordSlots - triage.length);
    const pickedWords = takeMany(wordSlots + sentenceSlots - pickedSentences.length,
        (index) => (index === 0 && solidSlot ? take(solid) : undefined) || nextLearning() || take(solid));
    const missing = wordSlots + sentenceSlots - pickedSentences.length - pickedWords.length;
    pickedSentences.push(...takeMany(missing, (index) => nextSentence(sentenceSlots + index)));
    // 练习内容不够时用没问过的词补足，一份的总数不变。旧词快过完时只补到平时的题数。
    const picked = pickedSentences.length + pickedWords.length;
    const floor = Math.max(0, DAILY_SIZE - past.sentences - past.words - past.fresh - postponed.length - picked - triage.length);
    triage.push(...takeMany(Math.min(wordSlots + sentenceSlots - picked, onlyOld ? floor : Infinity),
        (index) => take(fresh, triaging ? triageLanguage(freshSlots + index) : undefined)));

    // 句子夹在单词中间，不连着出。
    const practice = pickedWords;
    pickedSentences.forEach((item, index) => practice.splice(Math.min(practice.length, 1 + index * 3), 0, item));
    for (const item of postponed) (item.kind === 'triage' ? triage : practice).push(item);
    if (extra && practice.length + triage.length === 0) practice.push(...takeMany(DAILY_SIZE, () => take(ahead)));
    return { mode, practice, triage, reviewedToday: reviewed, knownToday };
}

/** 练习题约半分钟一道；没问过的词一屏几个，约 4 秒一个。 */
export function estimateMinutes(practice: number, triage: number): number {
    return Math.max(1, Math.round(practice * 0.55 + triage * 0.06));
}
