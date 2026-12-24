import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { Word } from '../types';
import { chooseSentence, composeSentence, hasUnused, loadNewSentences, offerWords, saveNewSentence, stillUsable, type NewSentence } from '../services/newSentences';

/** 同一个词这次打开期间最多写几回：检查总不通过的词就用原来的例句。 */
const MAX_TRIES = 2;
const PARALLEL = 2;
/** AI 服务出错后隔这么久才再试，不在后台反复请求。 */
const PAUSE_MS = 10 * 60_000;

export interface SentenceRequest {
    userId: string;
    apiKey: string;
    /** 近两天要用新句子问的词，按出题顺序。 */
    targets: Word[];
    /** 近两天要问的全部词，不放进别的词的句子里，免得提前看到。 */
    soon: Set<string>;
    words: Word[];
}
export interface NewSentenceShelf {
    choose: (word: Word, avoid: Set<string>) => NewSentence | undefined;
    /** 按编号取回一句；被否掉或单词改过之后取不到。 */
    find: (id: string, word: Word) => NewSentence | undefined;
    markShown: (id: string) => void;
    reject: (id: string) => void;
    prepare: (request: SentenceRequest | null) => void;
}

/** 本机备好的新句子。都在后台准备，不出现加载状态：没备好时复习照常进行。 */
export function useNewSentences(userId: string | undefined): NewSentenceShelf {
    const shelf = useRef<{ userId?: string; sentences: NewSentence[] }>({ sentences: [] });
    const ready = useRef<Promise<void>>(Promise.resolve());
    const request = useRef<SentenceRequest | null>(null);
    const working = useRef(new Set<string>());
    const workers = useRef(0);
    const tries = useRef(new Map<string, number>());
    const pausedUntil = useRef(0);

    useEffect(() => {
        const own = { userId, sentences: [] as NewSentence[] };
        shelf.current = own;
        tries.current = new Map();
        pausedUntil.current = 0;
        // 读不到时当作没有，复习用原来的例句
        ready.current = userId ? loadNewSentences(userId).then((saved) => { own.sentences = [...saved, ...own.sentences]; }).catch(() => {}) : Promise.resolve();
        return () => { shelf.current = { sentences: [] }; request.current = null; };
    }, [userId]);

    const update = useCallback((id: string, change: Partial<NewSentence>) => {
        const own = shelf.current, entry = own.sentences.find((item) => item.id === id);
        if (!entry) return;
        const next = { ...entry, ...change };
        own.sentences = own.sentences.map((item) => item.id === id ? next : item);
        void saveNewSentence(next).catch(() => { /* 没存上时，下次打开可能再看到这一句 */ });
    }, []);

    const work = useCallback(async () => {
        await ready.current;
        for (;;) {
            const now = request.current, own = shelf.current;
            if (!now || own.userId !== now.userId || Date.now() < pausedUntil.current) return;
            const word = now.targets.find((target) => !working.current.has(target.id) && (tries.current.get(target.id) || 0) < MAX_TRIES && !hasUnused(target, own.sentences));
            if (!word) return;
            working.current.add(word.id);
            tries.current.set(word.id, (tries.current.get(word.id) || 0) + 1);
            try {
                const written = await composeSentence(now.userId, word, own.sentences, offerWords(word, now.words, now.soon), now.apiKey);
                if (written) {
                    own.sentences = [...own.sentences, written];
                    await saveNewSentence(written);
                }
            } catch {
                pausedUntil.current = Date.now() + PAUSE_MS;
            } finally {
                working.current.delete(word.id);
            }
        }
    }, []);

    return useMemo(() => ({
        choose: (word, avoid) => chooseSentence(word, shelf.current.sentences, avoid),
        find: (id, word) => shelf.current.sentences.find((entry) => entry.id === id && stillUsable(word, entry)),
        markShown: (id) => update(id, { shownAt: new Date().toISOString() }),
        reject: (id) => update(id, { rejected: true }),
        prepare: (next) => {
            request.current = next;
            while (next && workers.current < PARALLEL) {
                workers.current++;
                void work().finally(() => { workers.current--; });
            }
        },
    }), [update, work]);
}
