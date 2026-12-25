import { useCallback, useEffect, useRef, useState, memo } from 'react';
import SpeakButton, { type SpeechProps } from './SpeakButton';
import { GRADE_GUARD, LANGUAGE_CONFIG } from '../constants';
import type { ReviewAnswer, ReviewQuestion } from '../hooks/useReview';

interface WordGridProps extends SpeechProps {
    questions: ReviewQuestion[];
    onGrade: (answers: ReviewAnswer[]) => Promise<boolean>;
    /** 放在首页里：排得紧一些，出现时不抢焦点。 */
    inline?: boolean;
    takeFocus?: boolean;
    onProgress?: (revealed: boolean) => void;
}

// 一屏没问过的词：先点出不认识的，再对一下意思，想错了的也能补点。没点的都算认识。
function WordGrid({ questions, onGrade, inline = false, takeFocus = !inline, onProgress, ...speech }: WordGridProps) {
    const [unknown, setUnknown] = useState<Set<string>>(new Set());
    const [revealed, setRevealed] = useState(false);
    const [grading, setGrading] = useState(false);
    const gradingRef = useRef(false);
    const changedAt = useRef(Date.now());
    const cardRef = useRef<HTMLDivElement>(null);
    const wantsFocus = useRef(takeFocus);
    useEffect(() => {
        if (wantsFocus.current) {
            cardRef.current?.focus({ preventScroll: true });
            if (inline) cardRef.current?.scrollIntoView?.({ block: 'nearest', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        }
        wantsFocus.current = true;
    }, [revealed, inline]);

    const toggle = (id: string) => {
        setUnknown((before) => { const next = new Set(before); if (!next.delete(id)) next.add(id); return next; });
        onProgress?.(false);
    };
    const reveal = () => {
        if (Date.now() - changedAt.current < GRADE_GUARD) return;
        changedAt.current = Date.now();
        setRevealed(true);
        onProgress?.(true);
    };
    const save = useCallback(async () => {
        if (gradingRef.current || Date.now() - changedAt.current < GRADE_GUARD) return;
        gradingRef.current = true; setGrading(true);
        try { await onGrade(questions.map(({ id }) => ({ questionId: id, grade: unknown.has(id) ? 'forgot' : 'known' }))); }
        finally { gradingRef.current = false; setGrading(false); }
    }, [questions, unknown, onGrade]);

    const missed = questions.filter(({ id }) => unknown.has(id)).length;
    return (
        <div ref={cardRef} tabIndex={-1} className={`outline-none bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm scroll-mt-24 scroll-mb-4 ${inline ? 'p-4' : 'p-5'}`}>
            <p className="mb-3 text-sm text-slate-500 dark:text-slate-400">{revealed ? '对一下意思，想错了的也点一下' : '这几个还认识吗？点一下不认识的'}</p>
            <ul className="grid grid-cols-2 gap-2">
                {questions.map(({ id, item }) => {
                    if (item.kind === 'sentence') return null;
                    const { word } = item, marked = unknown.has(id);
                    return (
                        <li key={id} className={`relative flex rounded-xl border transition-colors ${marked
                            ? 'border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20'
                            : revealed ? 'border-green-200 dark:border-green-900 bg-green-50/60 dark:bg-green-900/10' : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50'}`}>
                            <button type="button" aria-pressed={marked} disabled={grading} className={`flex-1 min-w-0 text-left px-3 py-2.5 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${revealed ? 'pr-1' : 'min-h-14'}`} onClick={() => toggle(id)}>
                                <span className="flex items-baseline gap-1.5">
                                    <span aria-hidden="true" className="text-xs shrink-0">{LANGUAGE_CONFIG[word.language].shortLabel}</span>
                                    <span lang={word.language} className="min-w-0 font-medium text-slate-800 dark:text-slate-100 hyphens-auto wrap-anywhere">{word.word}</span>
                                </span>
                                {revealed && <span className="block mt-1 text-sm text-slate-600 dark:text-slate-300 break-words line-clamp-3">{word.meaning}</span>}
                                {marked && <span className="block mt-1 text-xs text-red-600 dark:text-red-400">不认识</span>}
                            </button>
                            {revealed && <span className="shrink-0"><SpeakButton id={`review-${item.key}`} text={word.word} language={word.language} kind="word" label={`朗读 ${word.word}`} {...speech} /></span>}
                        </li>
                    );
                })}
            </ul>
            <button type="button" disabled={grading} className={`mt-4 w-full rounded-xl bg-slate-800 text-white hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 font-medium active:scale-[0.98] transition-all disabled:opacity-60 ${inline ? 'py-3' : 'py-4'}`} onClick={revealed ? () => void save() : reveal}>
                {!revealed ? (missed ? `选好了，${missed} 个不认识` : '都认识，对一下意思') : missed ? `记下，${missed} 个要再学` : '记下，都认识'}
            </button>
        </div>
    );
}

export default memo(WordGrid);
