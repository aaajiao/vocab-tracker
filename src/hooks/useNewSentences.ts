import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Word } from '../types';
import { SENTENCE_WRITING_DELAY } from '../constants';
import { chooseSentence, composeSentence, countFailure, countWriting, hasUnused, loadNewSentences, mayWrite, offerWords, saveNewSentence, stillUsable, type NewSentence } from '../services/newSentences';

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
    choose: (word: Word, later: Word[]) => NewSentence | undefined;
    /** 按编号取回一句；被否掉或单词改过之后取不到。 */
    find: (id: string, word: Word) => NewSentence | undefined;
    markShown: (id: string) => void;
    reject: (id: string) => void;
    prepare: (request: SentenceRequest | null) => void;
}

/** 本机备好的新句子。都在后台准备，不出现加载状态：没备好时复习照常进行。ready 表示本机存的已经读过。 */
export function useNewSentences(userId: string | undefined): { shelf: NewSentenceShelf; ready: boolean } {
    const [readyFor, setReadyFor] = useState<string>();
    const shelf = useRef<{ userId?: string; sentences: NewSentence[] }>({ sentences: [] });
    const request = useRef<SentenceRequest | null>(null);
    const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
    const working = useRef(new Set<string>());
    const workers = useRef(0);
    const pausedUntil = useRef(0);
    const lastKey = useRef('');
    /** 每改动一次就加一，用来发现读取期间又有改动。 */
    const changes = useRef(0);

    /** 重新读本机存的句子：别的窗口可能刚写了几句，或说了哪句不对。读不到时用手上的。 */
    const reload = useCallback(async () => {
        const own = shelf.current;
        while (own.userId) {
            const before = changes.current;
            const saved = await loadNewSentences(own.userId).catch(() => null);
            if (before !== changes.current) continue;
            if (saved) own.sentences = saved;
            return;
        }
    }, []);

    useEffect(() => {
        const own = shelf.current = { userId, sentences: [] };
        pausedUntil.current = 0;
        void reload().then(() => { if (shelf.current === own) setReadyFor(userId); });
        return () => { shelf.current = { sentences: [] }; request.current = null; clearTimeout(timer.current); };
    }, [userId, reload]);

    const update = useCallback((id: string, change: Partial<NewSentence>) => {
        const own = shelf.current, entry = own.sentences.find((item) => item.id === id);
        if (!entry) return;
        const next = { ...entry, ...change };
        changes.current++;
        own.sentences = own.sentences.map((item) => item.id === id ? next : item);
        void saveNewSentence(next).catch(() => { /* 没存上时，下次打开可能再看到这一句 */ });
    }, []);

    const work = useCallback(async () => {
        for (;;) {
            await reload();
            const now = request.current, own = shelf.current;
            if (!now || own.userId !== now.userId || Date.now() < pausedUntil.current) return;
            const word = now.targets.find((target) => !working.current.has(target.id) && !hasUnused(target, own.sentences) && mayWrite(now.userId, target.id));
            if (!word) return;
            working.current.add(word.id);
            countWriting(now.userId);
            try {
                const wanted = () => request.current?.userId === now.userId && request.current.apiKey === now.apiKey;
                const written = await composeSentence(now.userId, word, own.sentences, offerWords(word, now.words, now.soon), now.apiKey, wanted);
                if (written === 'unfit') countFailure(now.userId, word.id);
                else if (written === 'unavailable') pausedUntil.current = wanted() ? Date.now() + PAUSE_MS : pausedUntil.current;
                else if (written !== 'stopped') {
                    changes.current++;
                    own.sentences = [...own.sentences, written];
                    await saveNewSentence(written);
                }
            } catch {
                // 本机存不下：不为同一个词反复请求
                countFailure(now.userId, word.id);
            } finally {
                working.current.delete(word.id);
            }
        }
    }, [reload]);

    const actions = useMemo<NewSentenceShelf>(() => ({
        choose: (word, later) => chooseSentence(word, shelf.current.sentences, later),
        find: (id, word) => shelf.current.sentences.find((entry) => entry.id === id && stillUsable(word, entry)),
        markShown: (id) => update(id, { shownAt: new Date().toISOString() }),
        reject: (id) => update(id, { rejected: true }),
        prepare: (next) => {
            request.current = next;
            clearTimeout(timer.current);
            void reload();
            if (!next) return;
            // 换了新 Key 就不用等旧 Key 的停顿
            if (next.apiKey !== lastKey.current) { lastKey.current = next.apiKey; pausedUntil.current = 0; }
            timer.current = setTimeout(() => {
                while (workers.current < PARALLEL) {
                    workers.current++;
                    void work().finally(() => { workers.current--; });
                }
            }, SENTENCE_WRITING_DELAY);
        },
    }), [update, work, reload]);
    return { shelf: actions, ready: userId !== undefined && readyFor === userId };
}
