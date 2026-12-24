// 复习用的新句子：每个词换着句子练，不总是同一句。写好、检查过的句子只存在本机，
// 丢了会重新写；写不出来或没有网络时，照旧用存词时的例句。
import type { ReviewSentenceDraft, Word } from '../types';
import { findTargets, locateParts } from './cloze';
import { checkReviewSentences, writeReviewSentences } from './openai';
import { createConnection } from './indexedDb';

export interface NewSentence {
    id: string;
    userId: string;
    wordId: string;
    /** 写这句话时单词的写法和释义。改过之后，旧句子不再使用。 */
    basis: string;
    sentence: string;
    sentenceCn: string;
    target: string[];
    /** 中文里对应这个词的部分，找不到时为空。 */
    targetCn: string;
    /** 句子里用到的其他已存单词。 */
    others: { wordId: string; text: string }[];
    createdAt: string;
    /** 最近一次拿来出题的时间，null 表示还没用过。 */
    shownAt: string | null;
    /** 用户说这句不对，不再出现。 */
    rejected: boolean;
}

const DB_NAME = 'vocab-tracker-new-sentences';
const STORE = 'sentences';
/** 一个词最多留这么多句，够轮换就行。 */
const KEEP_PER_WORD = 5;
const MAX_WORDS = 16;
/** 每次随机带上这么多已存的词给模型挑。全带上时它总是挑中同样几个。 */
const OFFERED_WORDS = 80;
const OFFERED_WORD_LENGTH = 3;

const getDB = createConnection(DB_NAME, 1, (database) => {
    database.createObjectStore(STORE, { keyPath: 'id' }).createIndex('userId', 'userId');
});

const basisOf = (word: Word) => `${word.word.trim()}\n${word.meaning.trim()}`;
const countWords = (text: string) => text.trim().split(/\s+/).length;

// ---- 挑句子 ----

/** 这个词现在能用的句子：没被否掉，也没因为改过单词而作废。 */
function usableFor(word: Word, sentences: NewSentence[]): NewSentence[] {
    const basis = basisOf(word);
    return sentences.filter((entry) => entry.wordId === word.id && entry.basis === basis && !entry.rejected);
}

/** 这一句还能不能拿来问这个词。 */
export function stillUsable(word: Word, entry: NewSentence): boolean { return usableFor(word, [entry]).length > 0; }

/** 还有没出过的句子，就不用再写。 */
export function hasUnused(word: Word, sentences: NewSentence[]): boolean {
    return usableFor(word, sentences).some((entry) => entry.shownAt === null);
}

/** 先用没出过的，都出过就用隔得最久的。avoid 是这次后面还要问的词：句子里带着它们，等于提前看到。 */
export function chooseSentence(word: Word, sentences: NewSentence[], avoid: Set<string>): NewSentence | undefined {
    return usableFor(word, sentences)
        .filter((entry) => !entry.others.some((other) => avoid.has(other.wordId)))
        .sort((a, b) => (a.shownAt || '').localeCompare(b.shownAt || '') || a.createdAt.localeCompare(b.createdAt))[0];
}

// ---- 写句子 ----

/** 随机挑一批同语言的已存单词给模型选。长短语和同一句例句里的词不合适；exclude 是近两天要问的词。 */
export function offerWords(word: Word, words: Word[], exclude: Set<string>, random: () => number = Math.random): Word[] {
    const pool = words.filter((other) => other.id !== word.id && other.language === word.language && !exclude.has(other.id)
        && !other.id.startsWith('temp_') && other.example !== word.example && countWords(other.word) <= OFFERED_WORD_LENGTH);
    for (let index = pool.length - 1; index > 0; index--) {
        const swap = Math.floor(random() * (index + 1));
        [pool[index], pool[swap]] = [pool[swap], pool[index]];
    }
    return pool.slice(0, OFFERED_WORDS);
}

type Accepted = Pick<NewSentence, 'sentence' | 'sentenceCn' | 'target' | 'targetCn' | 'others'>;

/** 代码能查的部分：找得到要挖空的位置、长度合适、答案没有露在别处。不合格返回 null。 */
export function acceptDraft(word: Word, draft: ReviewSentenceDraft, offered: Word[], known: string[] = []): Accepted | null {
    const { sentence, sentenceCn, target } = draft;
    const spans = locateParts(sentence, target);
    if (!spans.length || countWords(sentence) > MAX_WORDS || !/\p{Script=Han}/u.test(sentenceCn)) return null;
    // 挖空的应该只有这个词：反身代词、可分前缀会多出一两个词，再多就是把整句当成了答案
    if (target.reduce((sum, part) => sum + countWords(part), 0) > countWords(word.word) + 2) return null;
    if ([word.example.trim(), ...known].includes(sentence)) return null;
    let rest = '', cursor = 0;
    for (const span of spans) { rest += `${sentence.slice(cursor, span.start)}|`; cursor = span.end; }
    rest += sentence.slice(cursor);
    if (findTargets(rest, word.word, word.language).length) return null;
    const others: NewSentence['others'] = [];
    for (const { word: name, text } of draft.others) {
        const match = offered.find((other) => other.word.toLowerCase() === name.toLowerCase());
        const [place] = locateParts(sentence, [text]);
        if (match && place && !others.some((other) => other.wordId === match.id) && !spans.some((span) => place.start < span.end && span.start < place.end)) others.push({ wordId: match.id, text });
    }
    return { sentence, sentenceCn, target, targetCn: sentenceCn.includes(draft.targetCn) ? draft.targetCn : '', others };
}

/**
 * 写三句，挑一句没有毛病的，优先用到其他已存单词的。一句都不行时返回 null，可以再试；
 * AI 服务本身出错时抛出，让调用方停下来，不接着浪费请求。
 */
export async function composeSentence(userId: string, word: Word, sentences: NewSentence[], offered: Word[], apiKey: string): Promise<NewSentence | null> {
    let failure = '';
    const fail = (message: string) => { failure = message; };
    const before = sentences.filter((entry) => entry.wordId === word.id);
    const known = [word.example, ...before.filter((entry) => !entry.rejected).map((entry) => entry.sentence)].map((text) => text.trim()).filter(Boolean);
    const drafts = await writeReviewSentences(word, known, offered.map((other) => other.word), apiKey, fail);
    if (!drafts) throw new Error(failure);
    const accepted = drafts.map((draft) => acceptDraft(word, draft, offered, before.map((entry) => entry.sentence))).filter((draft): draft is Accepted => draft !== null);
    if (!accepted.length) return null;
    const good = await checkReviewSentences(word, accepted, apiKey, fail);
    if (!good) throw new Error(failure);
    const sound = good.map((index) => accepted[index]);
    const best = sound.find((draft) => draft.others.length > 0) || sound[0];
    if (!best) return null;
    return { ...best, id: crypto.randomUUID(), userId, wordId: word.id, basis: basisOf(word), createdAt: new Date().toISOString(), shownAt: null, rejected: false };
}

// ---- 本机保存 ----

function finished(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = transaction.onabort = () => reject(transaction.error || new Error('新句子没有存上'));
    });
}

export async function loadNewSentences(userId: string): Promise<NewSentence[]> {
    const database = await getDB();
    return new Promise((resolve, reject) => {
        const request = database.transaction(STORE, 'readonly').objectStore(STORE).index('userId').getAll(userId);
        request.onsuccess = () => resolve(request.result as NewSentence[]);
        request.onerror = () => reject(request.error);
    });
}

/** 存一句，同一个词的旧句子只留最近的几句。被否掉的也算在内，这样同样的句子不会马上又被当成新的。 */
export async function saveNewSentence(entry: NewSentence): Promise<void> {
    const database = await getDB();
    const transaction = database.transaction(STORE, 'readwrite');
    const done = finished(transaction);
    const store = transaction.objectStore(STORE);
    store.put(entry);
    const request = store.index('userId').getAll(entry.userId);
    request.onsuccess = () => {
        const same = (request.result as NewSentence[]).filter((other) => other.wordId === entry.wordId && other.id !== entry.id)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        for (const old of same.slice(KEEP_PER_WORD - 1)) store.delete(old.id);
    };
    await done;
}

export async function clearNewSentences(userId: string): Promise<void> {
    const database = await getDB();
    const transaction = database.transaction(STORE, 'readwrite');
    const done = finished(transaction);
    const store = transaction.objectStore(STORE);
    const request = store.index('userId').getAllKeys(userId);
    request.onsuccess = () => { for (const key of request.result) store.delete(key); };
    await done;
}
