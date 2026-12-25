// 生词本里存着单词和句子两种内容。列表、搜索和计数都在这里一起算，不管存的是哪一种，在同一个地方都找得到。
import type { SavedSentence, Word } from '../types';
import { dayFormatter } from './dailyPlan';
import { sentenceIdentity } from './sameText';

export type SentenceLanguageFilter = 'all' | 'en' | 'de';
/** 全部、英语、德语里单词和句子排在一起；saved 是只看句子的那一页。 */
export type EntryTab = 'all' | 'en' | 'de' | 'saved';
export type Entry =
    | { kind: 'word'; id: string; date: string; timestamp: number; word: Word }
    | { kind: 'sentence'; id: string; date: string; timestamp: number; sentence: SavedSentence };
/** 列表里的一段：某一天存的内容，或者搜到的句子。 */
export interface EntryGroup { key: string; date?: string; title?: string; entries: Entry[] }
export interface EntryFilter {
    tab: EntryTab;
    /** 只对 saved 这一页有效。 */
    sentenceLanguage?: SentenceLanguageFilter;
    query?: string;
    todayOnly?: boolean;
    today: string;
}

/** 已经存过的同一句。不知道语言时不传。 */
export function findSentence(sentences: SavedSentence[], text: string, language?: 'en' | 'de'): SavedSentence | undefined {
    const identity = sentenceIdentity(text);
    return identity ? sentences.find((item) => (!language || item.language === language) && sentenceIdentity(item.sentence) === identity) : undefined;
}

const plain = (text: string) => text.toLowerCase().trim();
const LETTER = /\p{L}/u;
/** 词中间的撇号，像 I'm、geht's。两端的是引号。 */
const innerApostrophe = (text: string, at: number) => LETTER.test(text.charAt(at - 1)) && LETTER.test(text.charAt(at + 1));
/**
 * 搜句子时不计较标点和大小写：整句贴进来，差一个句号也要能搜到。# 留着，不然搜 C# 会列出所有带 c 的句子。
 * 撇号平时也不计较，搜 its 找得到 it's；搜的内容里写了撇号就照着找，不然 I'm 会变成 im，搜出一堆德语句子。
 */
const loose = (text: string, apostrophes: boolean) => text.normalize('NFC').toLowerCase()
    .replace(/['’‘´`]/g, (_mark, at: number, all: string) => apostrophes && innerApostrophe(all, at) ? "'" : '')
    .replace(/[^\p{L}\p{M}\p{N}\p{S}'#]+/gu, ' ').trim();
const matchesWord = (word: Word, query: string) => plain(word.word).includes(query) || plain(word.meaning).includes(query);
function sentenceMatcher(query: string): (sentence: SavedSentence) => boolean {
    // 中文连空格也不计较
    const chinese = /\p{Script=Han}/u.test(query);
    const apostrophes = Array.from(query.matchAll(/['’‘´`]/g)).some(({ index }) => innerApostrophe(query, index));
    const fold = (text: string) => chinese ? loose(text, apostrophes).replace(/ /g, '') : loose(text, apostrophes);
    const wanted = fold(query);
    return ({ sentence, sentence_cn, keywords, source_words }) => {
        const texts = [sentence, sentence_cn, ...(source_words || []), ...(keywords || []).flatMap(({ word, meaning }) => [word, meaning])];
        // 只搜标点时按原样找
        return texts.some((text) => Boolean(text) && (wanted ? fold(text).includes(wanted) : plain(text).includes(query)));
    };
}

/** 选出一页上要列的单词和句子。收藏的单词例句已经在那个词的卡片上，不再单独占一条。 */
function select(words: Word[], sentences: SavedSentence[], { tab, sentenceLanguage = 'all', query = '', todayOnly = false, today }: EntryFilter) {
    const search = plain(query);
    const language = tab === 'saved' ? sentenceLanguage : tab;
    const inLanguage = (item: { language: 'en' | 'de' }) => language === 'all' || item.language === language;
    const dayOf = dayFormatter();
    const shownWords = tab === 'saved' ? [] : words.filter((word) => inLanguage(word) && (!todayOnly || word.date === today) && (!search || matchesWord(word, search)));
    const examples = new Set(shownWords.filter((word) => word.example).map((word) => `${word.language}:${sentenceIdentity(word.example)}`));
    const matches = search ? sentenceMatcher(search) : () => true;
    const shownSentences = sentences.filter((sentence) => inLanguage(sentence)
        && !(sentence.source_type === 'word' && examples.has(`${sentence.language}:${sentenceIdentity(sentence.sentence)}`))
        && (!todayOnly || dayOf(sentence.created_at) === today) && matches(sentence));
    return {
        words: shownWords.map((word): Entry => ({ kind: 'word', id: word.id, date: word.date, timestamp: word.timestamp, word })),
        sentences: shownSentences.map((sentence): Entry => ({ kind: 'sentence', id: sentence.id, date: dayOf(sentence.created_at), timestamp: Date.parse(sentence.created_at) || 0, sentence })),
    };
}
const newestFirst = (a: Entry, b: Entry) => b.timestamp - a.timestamp;

/** 按日期从新到旧分段。首页主要用来查词，搜索时单词排在前面，搜到的句子合成一段放在后面。 */
export function groupEntries(words: Word[], sentences: SavedSentence[], filter: EntryFilter): EntryGroup[] {
    const found = select(words, sentences, filter);
    const apart = Boolean(filter.query?.trim()) && filter.tab !== 'saved';
    const days = new Map<string, Entry[]>();
    for (const entry of apart ? found.words : [...found.words, ...found.sentences]) {
        const day = days.get(entry.date);
        if (day) day.push(entry); else days.set(entry.date, [entry]);
    }
    const groups: EntryGroup[] = [...days].sort(([a], [b]) => b.localeCompare(a)).map(([date, entries]) => ({ key: `day-${date}`, date, entries: entries.sort(newestFirst) }));
    if (apart && found.sentences.length > 0) groups.push({ key: 'sentences', title: '句子', entries: found.sentences.sort(newestFirst) });
    return groups;
}

export interface EntryCounts { total: number; en: number; de: number; today: number; saved: number }
/** 各个标签上的数量，和点进去看到的条数一致。 */
export function countEntries(words: Word[], sentences: SavedSentence[], today: string): EntryCounts {
    const count = (filter: Omit<EntryFilter, 'today'>) => { const found = select(words, sentences, { ...filter, today }); return found.words.length + found.sentences.length; };
    return { total: count({ tab: 'all' }), en: count({ tab: 'en' }), de: count({ tab: 'de' }), today: count({ tab: 'all', todayOnly: true }), saved: sentences.length };
}
