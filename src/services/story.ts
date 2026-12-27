// 连载小故事：每天一集，用要复习的词写成，边读边填。这里决定拿哪些词给模型用、写好的一集合不合格、填空时给哪几个选项。
// 填空就是复习这个词，记入同一份排期；剧情和进度的保存见 storyStore.ts。
import type { EpisodeContent, StoryGap, StoryScript, StoryWord, Word } from '../types';
import type { ReviewState } from './srs';
import { addDays } from './srs';
import { dayFormatter } from './dailyPlan';
import { CLAUSE_END, findTargets, inLatinText, locateParts, withoutArticle, type Span } from './cloze';
import { AI_CONTENT_ERROR } from './openai';
import { checkEpisode, explainWords, findOffered, proofread, stageEpisode, writeEpisode, type EpisodeDraft, type EpisodeLevel } from './storyWriter';

export interface StoryEpisode {
    number: number;
    language: 'en' | 'de';
    content: EpisodeContent;
    /** 哪天读完的（YYYY-MM-DD），null 表示还没读完。 */
    readOn: string | null;
}
export interface Story { id: string; script: StoryScript; episodes: StoryEpisode[] }

/** 每集一种语言，德语、英语 6:4，与每天的一份相同。 */
const LANGUAGE_PATTERN = ['de', 'en', 'de', 'de', 'en'] as const;
/** 给模型挑的词数。要从里面找出七八个能一起放进同一场戏的，少了只能硬凑。 */
const OFFERED = 80;
/** 没想起来的、正在学的、刚存的各最多这么多，请模型优先用；多了就挤掉挑选的余地。 */
const OFFERED_MISSED = 10;
const OFFERED_LEARNING = 12;
const OFFERED_FRESH = 10;
/** 存进来不到这么多天的算刚存的：读故事时点词存下的，过几集就会再碰到。 */
const FRESH_DAYS = 14;
/** 要复习的词少于这么多，就从记牢了的词里补，免得硬凑。先补没到期的，那些只读不计。 */
const ENOUGH = 12;
const MAX_WORD_LENGTH = 3;
/** 连续答对这么多次后改成看中文说整句，比选词难，不再放进故事。与 dailyPlan 相同。 */
const SAY_AFTER = 3;
/** 一集少于这么多个空就重写。存的词还不多时挑不出那么多，放宽些。 */
const MIN_GAPS = 4;
const MIN_GAPS_FEW = 2;
/** 给多半没想起来的人写得短、简单，也就少问一个；照四个卡，短的十回有几回要整集重写。 */
const MIN_GAPS_EASIER = 3;
const MAX_CN = 12;
/** 前几集问过的词拿最近几集的，请模型让其中几个再出现一次。 */
const MET_EPISODES = 3;
/** 同一个词在一个故事里最多问这么多回，之后交给平时的复习。没有上限时，十集里八集都有同一面镜子。 */
const MAX_ASKED = 3;

const countWords = (text: string) => text.trim().split(/\s+/).length;
function shuffled<T>(items: T[], random: () => number): T[] {
    const pool = items.slice();
    for (let index = pool.length - 1; index > 0; index--) {
        const swap = Math.floor(random() * (index + 1));
        [pool[index], pool[swap]] = [pool[swap], pool[index]];
    }
    return pool;
}

/** 至少一种语言里存够了词，才写得成故事：一集要从里面挑好几个，还得放得进剧情。 */
export function hasStoryWords(words: Word[], states: ReviewState[]): boolean {
    const tracked = new Set(states.map((state) => state.wordId)), count = { en: 0, de: 0 };
    for (const word of words) if (tracked.has(word.id) && countWords(word.word) <= MAX_WORD_LENGTH) count[word.language]++;
    return Math.max(count.en, count.de) >= ENOUGH;
}

export interface OfferInput {
    words: Word[];
    states: ReviewState[];
    today: string;
    /** today 是哪个时区的今天。 */
    timezone?: string;
    /** 还没读的一集里已经用上的词。 */
    exclude: Set<string>;
    random?: () => number;
}
/** 一种语言里拿给模型挑的词。first 是请它优先用的：没想起来的、正在学的、刚存的；其余从没问过的里面随机拿。 */
export function offerStoryWords(language: 'en' | 'de', { words, states, today, exclude, random = Math.random }: OfferInput): { offered: Word[]; first: Word[] } {
    const stateById = new Map(states.map((state) => [state.wordId, state]));
    // 这一集最早今天读，多半是明天读
    const soon = addDays(today, 1);
    const since = addDays(today, -FRESH_DAYS);
    const missed: Word[] = [], learning: Word[] = [], fresh: Word[] = [], unseen: Word[] = [], solid: Word[] = [], solidDue: Word[] = [];
    for (const word of words) {
        const state = stateById.get(word.id);
        if (word.language !== language || !state || exclude.has(word.id) || countWords(word.word) > MAX_WORD_LENGTH) continue;
        if (state.due > soon) solid.push(word);
        else if (state.reps >= SAY_AFTER) solidDue.push(word);
        else if (state.lastReviewedAt === null) (word.date > since ? fresh : unseen).push(word);
        else (state.reps === 0 ? missed : learning).push(word);
    }
    const newest = shuffled(fresh, random);
    const first = [...shuffled(missed, random).slice(0, OFFERED_MISSED), ...shuffled(learning, random).slice(0, OFFERED_LEARNING), ...newest.slice(0, OFFERED_FRESH)];
    const picked = [...first, ...shuffled([...newest.slice(OFFERED_FRESH), ...unseen], random).slice(0, OFFERED - first.length)];
    if (picked.length < ENOUGH) picked.push(...[...shuffled(solid, random), ...shuffled(solidDue, random)].slice(0, ENOUGH - picked.length));
    // 打乱次序：模型爱用排在前面的
    return { offered: shuffled(picked, random), first };
}
/** 这一集用哪种语言、拿哪些词。轮到的语言词太少时换另一种。 */
export function planEpisode(number: number, input: OfferInput): { language: 'en' | 'de'; offered: Word[]; first: Word[] } {
    const language = LANGUAGE_PATTERN[(number - 1) % LANGUAGE_PATTERN.length], other = language === 'de' ? 'en' : 'de';
    const found = offerStoryWords(language, input);
    if (found.offered.length >= ENOUGH) return { language, ...found };
    const instead = offerStoryWords(other, input);
    return instead.offered.length > found.offered.length ? { language: other, ...instead } : { language, ...found };
}

/** 代码能查的部分：每个空都找得到、答案没有露在别处。空太少或句子不像样时返回 null。 */
export function acceptEpisode({ title, sentences, gaps }: EpisodeDraft, offered: Word[], level: EpisodeLevel = 'same'): EpisodeContent | null {
    if (sentences.length < 4 || sentences.length > 20 || sentences.some(({ text, cn }) => text.length > 400 || cn.length > 400 || !/\p{Script=Han}/u.test(cn))) return null;
    const accepted: StoryGap[] = [];
    for (const gap of gaps) {
        const word = findOffered(gap.word, offered);
        const sentence = sentences[gap.sentence];
        if (!word || !sentence || accepted.some((other) => other.wordId === word.id || other.sentence === gap.sentence)) continue;
        const spans = locateParts(sentence.text, gap.parts, word.word);
        if (!spans.length || gap.parts.reduce((sum, part) => sum + countWords(part), 0) > countWords(word.word) + 2) continue;
        // 同一个词在别处又出现一次，等于把答案写在旁边
        const longest = gap.parts.reduce((found, part) => part.length > found.length ? part : found);
        const elsewhere = [...sentences.filter((other) => other !== sentence).map(({ text }) => text), without(sentence.text, spans)];
        if (elsewhere.some((text) => findTargets(text, withoutArticle(word.word), word.language).length || findTargets(text, longest, 'en').length)) continue;
        // 变了形的也一样：前面讲过 klopft，就不用想 klopfen 了。后面的句子要等填完才出现
        const given = inflected(word);
        if (sentences.slice(0, gap.sentence).some(({ text }) => given(text)) || given(without(sentence.text, spans))) continue;
        const cn = gap.cn.length <= MAX_CN && /\p{Script=Han}/u.test(gap.cn) ? gap.cn : shortMeaning(word);
        // 中文里照写的外文词也会露出答案
        if ([title, sentence.cn, cn].some((text) => inLatinText(text, withoutArticle(word.word)) || inLatinText(text, longest))) continue;
        accepted.push({ wordId: word.id, word: word.word, sentence: gap.sentence, parts: gap.parts, cn });
    }
    if (accepted.length < (offered.length < OFFERED / 2 ? MIN_GAPS_FEW : level === 'easier' ? MIN_GAPS_EASIER : MIN_GAPS)) return null;
    return { title: title.slice(0, 40) || '无题', sentences, gaps: accepted.sort((a, b) => a.sentence - b.sentence) };
}
/** 可分前缀，长的在前。后面剩下的还得像个动词；碰巧这样开头的几个除外。 */
const SEPARABLE = /^(?!antworten$|hindern$|herrschen$|angeln$)(?:zusammen|entgegen|zurück|kennen|weiter|wieder|heraus|herein|herum|hinaus|hinein|herunter|hinunter|vorbei|nieder|statt|durch|fest|fort|hoch|teil|nach|über|unter|auf|aus|bei|ein|her|hin|los|mit|vor|weg|ab|an|um|zu)(?=\p{L}{4})/u;
/** 碰巧和动词变形同形的：mein 不是 meinen，schon 不是 schonen，Buch 不是 buchen。 */
const NOT_VERBS = /^(?:mein(?:e[nrsm]?)?|weil|schon|mehr|während|mal|acht|leid|heiß|buch|schein|fall)$/;
/** 碰巧像是加了词尾的：letter 不是 let，early 不是 ear。 */
const NOT_FORMS = /^(?:early|(?:letter|matter|corner|flower|number|summer|tower|shower|manner|counter|dinner|better)s?)$/;
/** 「Kommst du mit nach Hause?」「Er sieht aus wie ein Clown.」：紧跟着又是一个介词或 wie、als，前面那个也是可分前缀。 */
const PREPOSITION = /^\s+(?:nach|zu|zum|zur|in|ins|im|bei|beim|von|vom|aus|auf|an|am|ans|mit|damit|für|durch|über|unter|vor|gegen|ohne|statt|wegen|wie|als|so)(?!\p{L})/iu;
/** 一句话里有没有这个词的别的形式。按词类各用各的词尾，免得把 sich 当成 sicher、把 store 当成 story。太短的认不准，不查。 */
function inflected(word: Word): (text: string) => boolean {
    const base = withoutArticle(word.word).toLowerCase().replace(/^sich\s+/, '');
    if (base.length < 3 || /\P{L}/u.test(base)) return () => false;
    const test = (forms: string, skip?: RegExp) => {
        const whole = new RegExp(`^(?:${forms})$`, 'u');
        return (text: string) => (text.toLowerCase().match(/\p{L}+/gu) || []).some((token) => whole.test(token) && !skip?.test(token));
    };
    if (word.language === 'en') {
        if (/[^aeiou]y$/.test(base)) return test(`${base.slice(0, -1)}(?:y|ies|ied|ier|iest|ily|ying)`);
        // gentle, gently；lie, lying；see, seeing
        if (base.endsWith('e')) return test(`${base.slice(0, -1)}(?:e|es|ed|er|ers|est|ing|ings|eing|ely${base.endsWith('le') ? '|y' : ''})${base.endsWith('ie') ? `|${base.slice(0, -2)}ying` : ''}`);
        return test(`${base}(?:s|es|${base.at(-1)}?(?:ed|er|ers|est|ing|ings)|ly)?`, base.endsWith('er') ? undefined : NOT_FORMS);
    }
    const kind = wordClass(word);
    // 复数常常变元音：Haus, Häuser。原来就带变音的不会反过来，Küche 不是 Kuchen。名词都大写，wegen 不是 Weg
    if (kind === 'noun') {
        const plain = (text: string) => /[äöü]/.test(base) ? text : text.normalize('NFD').replace(/\u0308/g, ''), found = test(`${plain(base)}(?:e|en|er|ern|ens|es|n|ns|s|se|sen|nen)?`);
        return (text) => found((plain(text).match(/\p{L}+/gu) || []).filter((token) => /^\p{Lu}/u.test(token)).join(' '));
    }
    if (kind !== 'verb') return test(`(?:${base}|${base.replace(/e(?=[lr]$)|e$/, '')})(?:(?:er|e?st)?(?:e[nrsm]?)?)`);
    const rootOf = (text: string) => text.replace(/e?n$/, ''), split = SEPARABLE.exec(base)?.[0] ?? '';
    // zucken 不是 zu 加 cken
    const prefix = rootOf(base.slice(split.length)).length < 3 ? '' : split, root = rootOf(base.slice(prefix.length));
    if (root.length < 3) return () => false;
    // trödeln：ich trödle
    const stem = /e[lr]$/.test(root) ? `(?:${root}|${root.slice(0, -2)}${root.at(-1)})` : root;
    const finite = `${stem}(?:e|en|n|st|est|t|et|e?te|e?ten|e?test|e?tet)?`, joined = test(`${prefix}(?:${finite}|(?:ge|zu)?${stem}(?:e?t|e?n)(?:e[nrsm]?)?|${stem}e?nd(?:e[nrsm]?)?)`, NOT_VERBS);
    if (!prefix) return joined;
    // 拆开写的：「klopfte … an」。前缀站在分句末尾才是，「kaufe ein Brot」里的 ein 不是
    const verb = new RegExp(`(?<!\\p{L})${finite}(?!\\p{L})[^.!?…]*$`, 'iu'), apart = new RegExp(`(?<!\\p{L})${prefix}(?!\\p{L})`, 'giu');
    return (text) => joined(text) || Array.from(text.matchAll(apart)).some(({ index }) => {
        const rest = text.slice(index + prefix.length);
        return (CLAUSE_END.test(rest) || PREPOSITION.test(rest)) && verb.test(text.slice(0, index));
    });
}
function without(text: string, spans: Span[]): string {
    let rest = '', cursor = 0;
    for (const { start, end } of spans) { rest += `${text.slice(cursor, start)}|`; cursor = end; }
    return rest + text.slice(cursor);
}
/** 释义里最前面的一个意思，不带德语名词前面的「der Bahnhof; 」。 */
export function shortMeaning(word: Pick<Word, 'meaning'>): string {
    const parts = word.meaning.split(/[;；,，、]/).map((part) => part.trim()).filter(Boolean);
    return (parts.find((part) => /\p{Script=Han}/u.test(part)) || parts[0] || '').slice(0, 20);
}

/** 看最近这么多集答得怎样，来定下一集的难易。故事刚开头、还没读到这么多集时不变。 */
const LEVEL_EPISODES = 3;
/** 每一集都答对这么多就难一点；三集合起来还不到一半就容易一点。 */
const SMOOTH = 0.9;
const ROUGH = 0.5;
/**
 * 下一集写得难一点还是容易一点。由代码数，不让模型自己定：试过，读者一直全对它也没有加难。
 * 每个空当天答得怎样从排期里看，在哪台设备上读的都算：答错的一定会记下，连着对的次数回到 0；后来又复习过的，连着对两次以上才算那天也对。
 * 填完隔了午夜才点「读完了」的，答错记在前一天，也一样看得出来：答错的第二天就到期，之后答对过就不会还是 0。
 * readOn 是学习时区里的日期，排期里的时刻也要按学习时区算成哪一天。
 */
export function levelOf(episodes: StoryEpisode[], states: ReviewState[], timezone?: string): EpisodeLevel {
    const recent = episodes.filter(({ readOn }) => readOn).slice(-LEVEL_EPISODES);
    if (recent.length < LEVEL_EPISODES) return 'same';
    const stateById = new Map(states.map((state) => [state.wordId, state])), dayOf = dayFormatter(timezone);
    const shares = recent.map(({ content, readOn }) => {
        const asked = content.gaps.flatMap(({ wordId }) => stateById.get(wordId) ?? []);
        const right = asked.filter(({ reps, lastReviewedAt }) => {
            const day = lastReviewedAt && dayOf(lastReviewedAt);
            return !day || reps > (day > readOn! ? 1 : 0);
        });
        return { asked: asked.length, right: right.length };
    });
    if (shares.some(({ asked }) => asked < MIN_GAPS_FEW)) return 'same';
    if (shares.every(({ asked, right }) => right / asked >= SMOOTH)) return 'harder';
    const sum = (key: 'asked' | 'right') => shares.reduce((total, share) => total + share[key], 0);
    return sum('right') / sum('asked') < ROUGH ? 'easier' : 'same';
}

/** unfit 写得不合格；unavailable 服务或网络有问题，先停下来；stopped 中途不需要了。 */
export type ComposedEpisode = StoryEpisode | 'unfit' | 'unavailable' | 'stopped';
/**
 * 写一集：先把词织进剧情，再写，核对填空词和句子，换更强的模型校对一遍，最后配好点词看的释义。
 * wanted 在每次请求之间再问一遍：换了故事、删掉 Key 或退出登录后不再发送。
 */
export async function composeEpisode(story: Pick<Story, 'script' | 'episodes'>, input: OfferInput, apiKey: string, wanted: () => boolean = () => true, onError?: (message: string) => void): Promise<ComposedEpisode> {
    const number = story.episodes.length + 1;
    const times = new Map<string, number>();
    for (const { wordId } of story.episodes.flatMap(({ content }) => content.gaps)) times.set(wordId, (times.get(wordId) ?? 0) + 1);
    const worn = new Set([...times].filter(([, count]) => count >= MAX_ASKED).map(([id]) => id));
    let plan = planEpisode(number, { ...input, exclude: new Set([...input.exclude, ...worn]) });
    // 存的词不多时不挑剔
    if (plan.offered.length < ENOUGH) plan = planEpisode(number, input);
    const { language, offered, first } = plan;
    let failure: ComposedEpisode = 'unavailable';
    const fail = (message: string) => { failure = message === AI_CONTENT_ERROR ? 'unfit' : 'unavailable'; onError?.(message); };
    const told = story.episodes.map(({ content }) => content.sentences.map(({ text }) => text).join(' '));
    const level = levelOf(story.episodes, input.states, input.timezone), base = { script: story.script, number, language, told, offered, level };
    const staged = await stageEpisode(base, first, apiKey, fail);
    if (!wanted()) return 'stopped';
    if (!staged) return failure;
    const used = new Set(staged.planned.map(({ word }) => word.id));
    const recent = new Set(story.episodes.filter((episode) => episode.language === language).slice(-MET_EPISODES).flatMap(({ content }) => content.gaps.map(({ wordId }) => wordId)));
    const met = input.words.filter(({ id }) => recent.has(id) && !used.has(id) && !worn.has(id));
    const request = { ...base, ...staged, met };
    const draft = await writeEpisode(request, apiKey, fail, wanted);
    if (!wanted()) return 'stopped';
    if (!draft) return failure;
    if (!acceptEpisode(draft, offered, level)) return 'unfit';
    const checked = await checkEpisode(request, draft, apiKey, fail);
    if (!wanted()) return 'stopped';
    if (!checked) return failure;
    const accepted = acceptEpisode({ ...draft, ...checked }, offered, level);
    if (!accepted) return 'unfit';
    const proofed = await proofread(request, accepted, apiKey, fail, wanted);
    if (!wanted()) return 'stopped';
    if (!proofed) return failure;
    const content = acceptEpisode({ ...accepted, ...proofed }, offered, level);
    if (!content) return 'unfit';
    // 释义没写成不耽误读，之后再补
    const gloss = await explainWords(content.sentences, language, apiKey);
    if (!wanted()) return 'stopped';
    return { number, language, content: gloss ? { ...content, gloss } : content, readOn: null };
}
// ---- 读的时候 ----

export type StoryPhase =
    /** 还没选故事。 */
    | 'none'
    /** 今天这一集还没写好，或用户的一句话还没变成剧本。 */
    | 'writing'
    | 'reading'
    /** 今天的读完了，明天接着讲。 */
    | 'tomorrow'
    /** 上一个今天刚讲完，这个明天开讲。 */
    | 'next'
    /** 全部讲完了，马上接下一个。 */
    | 'ended';
/** 今天读哪一集。一天一集；漏了几天就从上次的地方接着读。lastRead 是以前的故事最后一次读的日期，eager 是不用等到明天的那个故事。 */
export function storyToday(story: Story | null, today: string, { lastRead = null, eager = null }: { lastRead?: string | null; eager?: string | null } = {}): { phase: StoryPhase; episode: StoryEpisode | null } {
    if (!story) return { phase: 'none', episode: null };
    const episode = story.episodes.find(({ readOn }) => !readOn) ?? null;
    const last = story.episodes.reduce((latest, { readOn }) => readOn && readOn > latest ? readOn : latest, '');
    if (!episode && story.episodes.length >= story.script.beats.length) return { phase: 'ended', episode: null };
    if (last >= today) return { phase: 'tomorrow', episode: null };
    if (!last && lastRead && lastRead >= today && eager !== story.id) return { phase: 'next', episode: null };
    return episode ? { phase: 'reading', episode } : { phase: 'writing', episode: null };
}

/** 讲完这个接着讲哪个：没看过的按顺序来，从手上这个往后数，换掉过的要转一圈才再轮到。都看过了就重讲最久以前的那个，词不同，写出来也不同。 */
export function nextScript(scripts: readonly StoryScript[], current: string, past: { key: string }[]): StoryScript {
    const from = scripts.findIndex(({ key }) => key === current) + 1, others = [...scripts.slice(from), ...scripts.slice(0, from)].filter(({ key }) => key !== current);
    // 最近的在前，找不到的（-1）是没看过
    const since = ({ key }: StoryScript) => past.findIndex((entry) => entry.key === key);
    return others.find((script) => since(script) < 0) ?? others.reduce((oldest, script) => since(script) > since(oldest) ? script : oldest);
}

/** 在今天这一集里点开看了意思，就算没想起来、要早点再考的词：今天以前存的，今天还没答过。 */
export function forgettable(words: Word[], states: ReviewState[], day: string, timezone?: string): Set<string> {
    const dayOf = dayFormatter(timezone), asked = new Map(states.map(({ wordId, lastReviewedAt }) => [wordId, lastReviewedAt]));
    return new Set(words.flatMap(({ id, timestamp }) => { const last = asked.get(id); return dayOf(timestamp) < day && last !== undefined && (!last || dayOf(last) < day) ? [id] : []; }));
}

/** 快讲完时给几句话挑。 */
const LINES = 3;
/** 接下来能讲哪几个，按次序拿还没看过的。第一个是没点时会接着讲的。 */
export function nextLines(scripts: readonly StoryScript[], current: string, past: { key: string }[]): StoryScript[] {
    const lines: StoryScript[] = [];
    while (lines.length < LINES) lines.push(nextScript(scripts, current, [...lines, ...past]));
    return lines;
}

/** 一句话里的一段。word 是点它看第几个词；blank 是正在问的空（第一处写中文意思，拆开的其余几处是空字符串）；都没有就是普通文字。 */
export interface SentencePiece { text: string; word?: number; blank?: string }
const nameOf = (word: string) => withoutArticle(word.replace(/^(?:(?:der|die|das)\/)+/, '')).toLowerCase().replace(/^sich\s+/, '');
/**
 * 把一句话切成能点的词、空和其余文字。asked 是填过的那个词。正在问的空连同和它连在一起的词都点不开，免得露出答案；
 * secret 是正在问的词（不管空在哪一句）：前面偶尔用过它的不规则变化（rief … an），点开就是 anrufen，这时也点不开；带着介词的（sprechen mit）一样。
 */
export function sentencePieces(text: string, gloss: StoryWord[] = [], state?: { gap: StoryGap; right: boolean | undefined }, secret?: string): { pieces: SentencePiece[]; words: (StoryWord & { asked?: true })[] } {
    const words: (StoryWord & { asked?: true })[] = [], marks: (Span & { entry?: StoryWord; blank?: string })[] = [];
    const clear = (spans: Span[]) => spans.every(({ start, end }) => !marks.some((mark) => start < mark.end && mark.start < end));
    if (state) {
        // 存的德语名词不带冠词，释义里有的话带上：正在学的词更该看到是 der 还是 die
        const { gap, right } = state, known = gloss.find(({ base }) => /^(?:der|die|das)[ /]/.test(base) && base.replace(/^(?:der|die|das)(?:\/(?:der|die|das))*\s+/, '') === gap.word);
        const entry = { parts: gap.parts, base: known?.base ?? gap.word, cn: gap.cn, asked: true as const };
        locateParts(text, gap.parts, gap.word).forEach((span, index) => marks.push(right === undefined ? { ...span, blank: index ? '' : gap.cn } : { ...span, entry }));
    }
    const shown = secret ? gloss.filter(({ base }) => nameOf(base) !== nameOf(secret) && !nameOf(base).split(/\s+/).includes(nameOf(secret))) : gloss;
    // 已经有主的地方盖住再找：「Ich gehe zu Ben und mache die Tür zu」里，后一个 zu 要留给 zumachen
    const free = () => marks.reduce((rest, { start, end }) => rest.slice(0, start) + '0'.repeat(end - start) + rest.slice(end), text);
    // 释义按句子里的顺序列：从上一条往后找，后面没有再从头找。「Sie stellt sie auf den Tisch」里的 sie 是后面那个
    let from = 0;
    for (const entry of shown) {
        const rest = free(), ahead = locateParts('0'.repeat(from) + rest.slice(from), entry.parts, entry.base);
        const spans = ahead.length ? ahead : locateParts(rest, entry.parts, entry.base);
        if (ahead.length) from = ahead[0].start;
        marks.push(...spans.map((span) => ({ ...span, entry })));
    }
    // 同一个词在一句里出现两次，只列了一次的，两处都点得开。Sie 和 sie、不定式的 to、zu 多半是另一个意思，不算
    for (const entry of shown) if (entry.parts.length === 1 && !/^(?:sie|to|zu)$/i.test(entry.parts[0])) marks.push(...findTargets(text, entry.parts[0], 'en').filter((span) => clear([span])).map((span) => ({ ...span, entry })));
    const pieces: SentencePiece[] = [];
    let cursor = 0;
    for (const { start, end, entry, blank } of marks.sort((a, b) => a.start - b.start)) {
        if (start > cursor) pieces.push({ text: text.slice(cursor, start) });
        if (entry && !words.includes(entry)) words.push(entry);
        pieces.push({ text: text.slice(start, end), ...(entry ? { word: words.indexOf(entry) } : { blank }) });
        cursor = end;
    }
    if (cursor < text.length) pieces.push({ text: text.slice(cursor) });
    return { pieces, words };
}

const isNoun = ({ meaning }: Word) => /^(der|die|das)[ /]/.test(meaning.trim());
/** 粗略的词类，只为了让几个选项放进句子里都说得通。 */
function wordClass(word: Word): string {
    const text = word.word.trim();
    if (countWords(text) > 1 && !/^(to|sich|der|die|das|an?)\s/i.test(text)) return 'phrase';
    if (word.language === 'de') return isNoun(word) || /^\p{Lu}/u.test(text) ? 'noun' : /(en|ern|eln)$/.test(text) ? 'verb' : 'other';
    return /^to\s/i.test(text) ? 'verb' : 'other';
}
/** 释义里有实际意思的字，去掉冠词、括号里的说明和「的、地、使」这类虚字。 */
const hanChars = (text: string): Set<string> => new Set((text.replace(/[（(][^）)]*[）)]/g, '').match(/\p{Script=Han}/gu) || []).filter((char) => !'的地得了着过使把被在有不一是人事物子某或和与及等'.includes(char)));
const hanPairs = (text: string): string[] => (text.match(/\p{Script=Han}+/gu) || []).flatMap((run) => Array.from({ length: Math.max(0, run.length - 1) }, (_, index) => run.slice(index, index + 2)));
/** 同一个空每次打开都给同样的选项。 */
function seeded(seed: string): () => number {
    let state = 2166136261;
    for (const char of seed) state = Math.imul(state ^ char.codePointAt(0)!, 16777619);
    return () => {
        state = Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9 | 0;
        return ((state ^ (state >>> 13)) >>> 0) / 4294967296;
    };
}
const OPTIONS = 4;
/** 选项都来自自己存过的词：对的那个，加上几个同类、意思不沾边的。意思相近的混进来，选了它不算错却会记成没想起来。 */
export function gapOptions(gap: StoryGap, words: Word[]): Word[] {
    const answer = words.find(({ id }) => id === gap.wordId);
    if (!answer) return [];
    const random = seeded(`${gap.wordId}${gap.sentence}${gap.parts.join('')}`);
    const meant = `${answer.meaning}；${gap.cn}`, pairs = new Set(hanPairs(meant)), chars = hanChars(meant);
    const shown = withoutArticle(answer.word).toLowerCase(), kind = wordClass(answer);
    const pool = shuffled(words.filter((word) => {
        const other = withoutArticle(word.word).toLowerCase();
        // klopfen 和 anklopfen、Zug 和 Aufzug：一个包着另一个的，多半沾边
        return word.id !== answer.id && word.language === answer.language && countWords(word.word) <= MAX_WORD_LENGTH && !(shown.length >= 3 && other.includes(shown)) && !(other.length >= 3 && shown.includes(other)) && other !== shown
            && !hanPairs(word.meaning).some((pair) => pairs.has(pair));
    }), random);
    // 一个字都不重合的最稳妥；词类其次。存的词少、凑不够时才放宽
    const apart = (word: Word) => ![...hanChars(word.meaning)].some((char) => chars.has(char)), alike = (word: Word) => wordClass(word) === kind;
    const others = [...pool.filter((word) => apart(word) && alike(word)), ...pool.filter((word) => apart(word) && !alike(word)), ...pool.filter((word) => !apart(word))].slice(0, OPTIONS - 1);
    return shuffled([answer, ...others], random);
}
