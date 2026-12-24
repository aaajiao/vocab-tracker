import type { GrammarPoint, SavedSentence, SentenceKeyword, Word } from '../types';
import { deleteCachedAudio, generateCacheKey } from './audioCache';
import { findTargets } from './cloze';
import { applyChanges, discardMaterialOperation, enqueueMaterial, getMaterialOperations, materialOperation, readMaterials, releaseMaterial } from './materialStore';
import { notifyMaterialsChanged, syncMaterialOperations } from './materialQueue';

// 修改已保存的词和句子。原编号不变，所以复习进度跟着留下；只发送真正改过的字段，不会盖掉另一台设备刚改的其他内容。

export type WordDraft = Pick<Word, 'word' | 'meaning' | 'example' | 'exampleCn' | 'category'> & { etymology: string };
export interface SentenceDraft { sentence: string; sentenceCn: string; keywords: SentenceKeyword[]; grammar: GrammarPoint[] }
/** 一处修改。body 用云端的字段名，只含改过的字段。 */
export type MaterialEdit =
    | { kind: 'word'; record: Word; body: Record<string, unknown> }
    | { kind: 'sentence'; record: SavedSentence; body: Record<string, unknown> };

export const wordDraft = (word: Word): WordDraft => ({ word: word.word, meaning: word.meaning, example: word.example, exampleCn: word.exampleCn, category: word.category, etymology: word.etymology || '' });
export const sentenceDraft = (sentence: SavedSentence): SentenceDraft => ({ sentence: sentence.sentence, sentenceCn: sentence.sentence_cn, keywords: sentence.keywords || [], grammar: sentence.grammar || [] });

/** 粘贴时常带进换行和多余空格；比较和保存都用整理后的文本，只多一个空格不算修改。 */
const tidy = (text: string | undefined) => (text || '').replace(/\s+/g, ' ').trim();
const changed = (next: string, before: string | undefined) => tidy(next) !== tidy(before);
const sameSpelling = (a: string, b: string) => tidy(a).toLowerCase() === tidy(b).toLowerCase();
const isEmpty = (body: Record<string, unknown>) => Object.keys(body).length === 0;

function wordBody(word: Word, draft: WordDraft): Record<string, unknown> {
    return {
        ...(changed(draft.word, word.word) ? { word: tidy(draft.word) } : {}),
        ...(changed(draft.meaning, word.meaning) ? { meaning: tidy(draft.meaning) } : {}),
        ...(changed(draft.example, word.example) ? { example: tidy(draft.example) } : {}),
        ...(changed(draft.exampleCn, word.exampleCn) ? { example_cn: tidy(draft.exampleCn) } : {}),
        ...(draft.category !== word.category ? { category: draft.category } : {}),
        ...(changed(draft.etymology, word.etymology) ? { etymology: tidy(draft.etymology) } : {}),
    };
}
function sentenceBody(sentence: SavedSentence, draft: SentenceDraft): Record<string, unknown> {
    const before = sentenceDraft(sentence);
    const keywords = (items: SentenceKeyword[]) => items.map(({ word, meaning, partOfSpeech }) => ({ word: tidy(word), meaning: tidy(meaning), ...(partOfSpeech ? { partOfSpeech } : {}) }));
    const grammar = (items: GrammarPoint[]) => items.map(({ point, explanation }) => ({ point: tidy(point), explanation: tidy(explanation) }));
    const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
    const words = keywords(draft.keywords), wordsChanged = differs(words, keywords(before.keywords));
    return {
        ...(changed(draft.sentence, before.sentence) ? { sentence: tidy(draft.sentence) } : {}),
        ...(changed(draft.sentenceCn, before.sentenceCn) ? { sentence_cn: tidy(draft.sentenceCn) } : {}),
        // 自己输入的句子，来源词就是重点词的单词部分，跟着一起改。
        ...(wordsChanged ? { keywords: words, ...(sentence.source_type === 'input' ? { source_words: words.map(item => item.word) } : {}) } : {}),
        ...(differs(grammar(draft.grammar), grammar(before.grammar)) ? { grammar: grammar(draft.grammar) } : {}),
    };
}

/** 同一句话的原文和译文在别处怎么跟着改。译文只在原来相同的地方改，别处另写的译文保留。 */
function followText(text: { from: string; to: string }, cn: { from: string; to: string }, other: { text: string; cn: string }): { text?: string; cn?: string } {
    if (!tidy(text.from) || !tidy(text.to) || tidy(other.text) !== tidy(text.from)) return {};
    return {
        ...(changed(text.to, text.from) ? { text: tidy(text.to) } : {}),
        ...(changed(cn.to, cn.from) && tidy(cn.to) && tidy(other.cn) === tidy(cn.from) ? { cn: tidy(cn.to) } : {}),
    };
}

/** 新旧两句至少一半的词相同，算改正而不是换成另一句。换成另一句时，别处的旧句子默认不动。 */
export function isCorrection(from: string, to: string): boolean {
    const split = (text: string) => tidy(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const before = split(from), after = split(to), rest = before.slice();
    const kept = after.filter(token => { const index = rest.indexOf(token); if (index < 0) return false; rest.splice(index, 1); return true; }).length;
    return kept * 2 >= Math.max(before.length, after.length);
}
/** 新旧写法只差一点，算改正拼写，而不是换成另一个词。冠词、大小写、变音符号和 ß/ss 的差别不计。 */
function isRespelling(from: string, to: string): boolean {
    const fold = (text: string) => tidy(text).toLowerCase().replace(/^(der|die|das) /, '').replaceAll('ß', 'ss').normalize('NFD').replace(/\p{M}/gu, '');
    const a = fold(from), b = fold(to);
    let distances = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 0; i < a.length; i++) {
        const next = [i + 1];
        for (let j = 0; j < b.length; j++) next.push(Math.min(distances[j + 1] + 1, next[j] + 1, distances[j] + (a[i] === b[j] ? 0 : 1)));
        distances = next;
    }
    return distances[b.length] * 3 <= Math.max(a.length, b.length);
}
/** 第一项是正在改的词，其余是别处出现的同样内容：同一句例句，以及收藏的句子里记着的旧写法。没有改动时返回空数组。 */
export function planWordEdit(word: Word, draft: WordDraft, words: Word[], sentences: SavedSentence[]): MaterialEdit[] {
    const body = wordBody(word, draft);
    if (isEmpty(body)) return [];
    const edits: MaterialEdit[] = [{ kind: 'word', record: word, body }];
    const text = { from: word.example, to: draft.example }, cn = { from: word.exampleCn, to: draft.exampleCn };
    for (const other of words) {
        if (other.id === word.id || other.language !== word.language) continue;
        const next = followText(text, cn, { text: other.example, cn: other.exampleCn });
        const change = { ...(next.text ? { example: next.text } : {}), ...(next.cn ? { example_cn: next.cn } : {}) };
        if (!isEmpty(change)) edits.push({ kind: 'word', record: other, body: change });
    }
    const spelling = tidy(draft.word), renamed = Boolean(body.word), respelled = renamed && isRespelling(word.word, spelling);
    for (const sentence of sentences) {
        if (sentence.language !== word.language) continue;
        const next = followText(text, cn, { text: sentence.sentence, cn: sentence.sentence_cn });
        // 收藏的句子里记着的旧写法跟着改。句子里写的就是旧写法，或者换成了另一个词时，那是句子自己的词，留着。
        const has = (value: string) => findTargets(next.text || sentence.sentence, value, sentence.language).length > 0;
        const follows = renamed && (has(spelling) || (respelled && !has(word.word)));
        const isOld = (value: string) => follows && value !== spelling && sameSpelling(value, word.word);
        const keywords = sentence.keywords || [], sourceWords = sentence.source_words || [];
        const change = {
            ...(next.text ? { sentence: next.text } : {}), ...(next.cn ? { sentence_cn: next.cn } : {}),
            ...(sourceWords.some(isOld) ? { source_words: sourceWords.map(value => isOld(value) ? spelling : value) } : {}),
            ...(keywords.some(item => isOld(item.word)) ? { keywords: keywords.map(item => isOld(item.word) ? { ...item, word: spelling } : item) } : {}),
        };
        if (!isEmpty(change)) edits.push({ kind: 'sentence', record: sentence, body: change });
    }
    return edits;
}
/** 第一项是正在改的句子，其余是用这句话当例句的词。 */
export function planSentenceEdit(sentence: SavedSentence, draft: SentenceDraft, words: Word[]): MaterialEdit[] {
    const body = sentenceBody(sentence, draft);
    if (isEmpty(body)) return [];
    const edits: MaterialEdit[] = [{ kind: 'sentence', record: sentence, body }];
    const text = { from: sentence.sentence, to: draft.sentence }, cn = { from: sentence.sentence_cn, to: draft.sentenceCn };
    for (const word of words) {
        if (word.language !== sentence.language) continue;
        const next = followText(text, cn, { text: word.example, cn: word.exampleCn });
        const change = { ...(next.text ? { example: next.text } : {}), ...(next.cn ? { example_cn: next.cn } : {}) };
        if (!isEmpty(change)) edits.push({ kind: 'word', record: word, body: change });
    }
    return edits;
}

/** saved 云端已确认；queued 已存在本机，联网后自动发送；rejected 没有改成，内容恢复原样。 */
export interface EditResult { status: 'saved' | 'queued' | 'rejected'; message?: string; /** 一起改的内容里没改成的数量。 */ missed: number }

async function conflict(owner: string, { kind, record, body }: MaterialEdit): Promise<string | undefined> {
    const own = (await getMaterialOperations(owner)).filter(op => op.kind === kind && op.record_id === record.id);
    if (own.some(op => op.action === 'delete')) return '这一条已经删除了。';
    if (own.some(op => op.action === 'add' && op.status === 'failed')) return '这一条还没有存进云端。请先在设置的同步状态里处理它，再来修改。';
    if (kind === 'word' && typeof body.word === 'string') {
        const taken = (await readMaterials<Word>(owner, 'word')).find(item => item.id !== record.id && item.language === record.language && sameSpelling(item.word, body.word as string));
        if (taken) return `生词本里已经有「${taken.word}」了，换个写法再保存。`;
    }
    if (kind === 'sentence' && typeof body.sentence === 'string' && (await readMaterials<SavedSentence>(owner, 'sentence')).some(item => item.id !== record.id && item.language === record.language && tidy(item.sentence) === body.sentence)) return '收藏里已经有这句话了。';
    return undefined;
}
async function enqueue(owner: string, edit: MaterialEdit, partOf?: string): Promise<string> {
    const id = crypto.randomUUID();
    await enqueueMaterial({ id, user_id: owner, kind: edit.kind, action: 'update', record_id: edit.record.id, record: applyChanges(edit.record, edit.body), body: edit.body, ...(partOf ? { part_of: partOf } : {}) });
    return id;
}
/** 刚删掉同名的词、还在等撤销时，先把删除发出去，否则云端会当成重复。 */
async function releaseSameWord(owner: string, { kind, record, body }: MaterialEdit): Promise<void> {
    if (kind !== 'word' || typeof body.word !== 'string') return;
    for (const op of await getMaterialOperations(owner)) {
        if (op.kind === 'word' && op.action === 'delete' && op.hold_until && op.record.language === record.language && sameSpelling((op.record as Word).word, body.word)) await releaseMaterial(owner, op.id);
    }
}
async function send(owner: string, ids: string[]): Promise<void> {
    const result = await syncMaterialOperations(owner);
    // 复用的上一轮同步可能已经扫描完队列，再补发一次。连不上服务器时不重复等待，留给自动同步。
    if (result.failed > result.deadLettered) return;
    if ((await getMaterialOperations(owner)).some(op => ids.includes(op.id) && op.status === 'pending' && !op.attempted)) await syncMaterialOperations(owner);
}

/** 保存修改。先存本机再发送；云端明确拒绝时撤回本机的修改，留在编辑框里的内容不受影响。 */
export async function applyMaterialEdits(owner: string, [main, ...others]: MaterialEdit[], isOnline: boolean): Promise<EditResult> {
    const problem = await conflict(owner, main);
    if (problem) return { status: 'rejected', message: problem, missed: 0 };
    try {
        await releaseSameWord(owner, main);
        const id = await enqueue(owner, main), result: EditResult = { status: 'queued', missed: 0 };
        // 别处跟着主要的一处：它确认之后才发送，它被拒绝时一起撤回，免得只有别处变了。
        const followers: string[] = [];
        for (const edit of others) if (await conflict(owner, edit)) result.missed++; else followers.push(await enqueue(owner, edit, id));
        if (isOnline) {
            await send(owner, [id, ...followers]);
            const op = await materialOperation(owner, id);
            if (op?.status === 'failed') {
                await discardMaterialOperation(owner, id);
                return { status: 'rejected', message: op.error || '没有改成，请稍后再试。', missed: 0 };
            }
            if (!op) result.status = 'saved';
            for (const follower of followers) if ((await materialOperation(owner, follower))?.status === 'failed') { await discardMaterialOperation(owner, follower); result.missed++; }
        }
        // 旧写法的录音不会再用到；只改大小写时录音是同一份，留着。
        const { language } = main.record, before = main.kind === 'word' ? main.record.word : main.record.sentence, after = main.body[main.kind];
        const audio = generateCacheKey(language, before);
        if (typeof after === 'string' && generateCacheKey(language, after) !== audio) void deleteCachedAudio(audio).catch(() => {});
        return result;
    } finally { notifyMaterialsChanged(owner); }
}
