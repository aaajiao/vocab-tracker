import { useCallback, useEffect, useMemo, useRef, useState, memo } from 'react';
import type { EpisodeContent, ReviewGrade, StoryGap, Word } from '../types';
import SpeakButton, { type SpeechProps } from './SpeakButton';
import { GRADE_GUARD, LANGUAGE_CONFIG } from '../constants';
import { locateParts } from '../services/cloze';
import { gapOptions, shortMeaning, type Story, type StoryEpisode } from '../services/story';

interface StoryCardProps extends SpeechProps {
    story: Story;
    episode: StoryEpisode;
    answers: Record<number, boolean>;
    words: Word[];
    /** 把这个词记进复习。存不下时返回 false，空格保持原样。 */
    gradeWord: (wordId: string, grade: ReviewGrade) => Promise<boolean>;
    onAnswer: (gap: number, right: boolean) => void;
    onFinish: () => void;
}

const LANG_PILL = {
    en: 'bg-blue-50 text-blue-600 dark:bg-blue-900/20 dark:text-blue-400',
    de: 'bg-green-50 text-green-600 dark:bg-green-900/20 dark:text-green-400',
} as const;

interface StoryTextProps extends SpeechProps {
    /** 区分同一页上的几段文字。 */
    id: string;
    language: 'en' | 'de';
    content: EpisodeContent;
    /** 显示到第几句为止。 */
    count: number;
    /** 各句里的空：undefined 是正在问的，true/false 是答过的。没列出来的照常显示。 */
    gaps?: Map<number, { gap: StoryGap; right: boolean | undefined; note?: string }>;
    /** 刚填好的那一句。 */
    solvedRef?: React.Ref<HTMLButtonElement>;
    solved?: number;
}
/** 故事正文。点一句话可以看中文、听朗读；正在问的那句挖空，空里写着中文意思。 */
export function StoryText({ id, language, content, count, gaps, solved, solvedRef, ...speech }: StoryTextProps) {
    const [open, setOpen] = useState<Set<number>>(new Set());
    const toggle = (index: number) => setOpen((before) => { const next = new Set(before); if (!next.delete(index)) next.add(index); return next; });
    const render = (index: number) => {
        const { text } = content.sentences[index], entry = gaps?.get(index);
        if (!entry) return text;
        const nodes: React.ReactNode[] = [];
        let cursor = 0;
        locateParts(text, entry.gap.parts, entry.gap.word).forEach((span, part) => {
            nodes.push(text.slice(cursor, span.start));
            nodes.push(entry.right === undefined
                ? <span key={part} role="img" aria-label={part === 0 ? `空格：${entry.gap.cn}` : '空格'} className="mx-0.5 px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400 text-base">{part === 0 ? entry.gap.cn : '…'}</span>
                : <mark key={part} className={`bg-transparent font-semibold ${entry.right ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>{text.slice(span.start, span.end)}</mark>);
            cursor = span.end;
        });
        nodes.push(text.slice(cursor));
        // 对错在屏幕上只看得出颜色；答错的下面另有一行说明
        if (entry.right) nodes.push(<span key="right" lang="zh" className="sr-only">（填对了）</span>);
        return nodes;
    };
    return (
        <div className="space-y-2.5">
            {content.sentences.slice(0, count).map(({ text, cn }, index) => {
                const entry = gaps?.get(index), asking = entry && entry.right === undefined;
                return (
                    <div key={index} className="animate-slide-up">
                        <button ref={index === solved ? solvedRef : undefined} type="button" className="block w-full text-left rounded-lg -mx-1 px-1 hover:bg-slate-50 dark:hover:bg-slate-700/40 focus-visible:ring-2 focus-visible:ring-blue-400 outline-none" aria-expanded={open.has(index)} onClick={() => toggle(index)}>
                            <span lang={language} className="text-lg leading-relaxed text-slate-800 dark:text-slate-100 wrap-anywhere">{render(index)}</span>
                        </button>
                        {entry?.note && <div role="status" className="text-sm text-slate-500 dark:text-slate-400 break-words">{entry.note}</div>}
                        {open.has(index) && (
                            <div className="flex items-start gap-1 text-sm text-slate-500 dark:text-slate-400">
                                <span className="flex-1 min-w-0 py-1 break-words">{cn}</span>
                                {/* 读出来就是答案 */}
                                {!asking && <span className="-my-1"><SpeakButton id={`story-${id}-${index}`} text={text} language={language} kind="sentence" label="朗读这句" {...speech} /></span>}
                            </div>
                        )}
                    </div>
                );
            })}
        </div>
    );
}

// 今天这一集：读到空格停一下，从自己存过的词里选一个，接着往下讲。填空就是复习这个词。
function StoryCard({ story, episode, answers, words, gradeWord, onAnswer, onFinish, ...speech }: StoryCardProps) {
    const { content, language, number } = episode;
    /** 答错时选的是哪个词。只在这次打开期间说明，刷新后不再显示。 */
    const [picked, setPicked] = useState<Record<number, Word | null>>({});
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);
    const changedAt = useRef(0);
    const footRef = useRef<HTMLDivElement>(null);
    const solvedRef = useRef<HTMLButtonElement>(null);
    /** 刚填好的是第几句。 */
    const [solved, setSolved] = useState<number>();
    const acted = useRef(false);

    // 写好之后又删掉的词不再问，照原文显示
    const asked = useMemo(() => {
        const known = new Set(words.map((word) => word.id));
        return content.gaps.map((gap, index) => ({ gap, index })).filter(({ gap }) => known.has(gap.wordId));
    }, [content, words]);
    const current = asked.find(({ index }) => !(index in answers));
    const count = current ? current.gap.sentence + 1 : content.sentences.length;
    // 一个空的选项摆出来就不动：读到一半存了或同步来一个新词，也不在手指下面换位置。选项里的词删掉了才重新挑
    const [offered, setOffered] = useState({ gap: '', ids: [] as string[] });
    const gapId = current ? `${story.id}-${number}-${current.index}` : '';
    let options = offered.gap === gapId ? offered.ids.flatMap((id) => words.filter((word) => word.id === id)) : [];
    if (current && (offered.gap !== gapId || options.length < offered.ids.length)) {
        options = gapOptions(current.gap, words);
        setOffered({ gap: gapId, ids: options.map(({ id }) => id) });
    }
    const gaps = new Map(asked.filter(({ index }) => index in answers || index === current?.index).map(({ gap, index }) => {
        const right = answers[index], wrong = picked[index], word = words.find(({ id }) => id === gap.wordId);
        const note = right === false ? `${wrong ? `${wrong.word} 是「${shortMeaning(wrong)}」，` : ''}这里是 ${word?.word}：${gap.cn}` : undefined;
        return [gap.sentence, { gap, right, note }] as const;
    }));

    // 往下讲之后，按钮和新的一段都要看得见；键盘和读屏用户从刚填好的那句接着往下读，后面才是新的选项
    const step = current?.index ?? 'end';
    useEffect(() => {
        changedAt.current = Date.now();
        if (!acted.current) return;
        acted.current = false;
        (solvedRef.current ?? footRef.current)?.focus({ preventScroll: true });
        footRef.current?.scrollIntoView?.({ block: 'nearest', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }, [step]);
    useEffect(() => { changedAt.current = Date.now(); }, [offered]);

    const choose = useCallback(async (word: Word | null) => {
        // 选项就在手指下面换了内容：连点的第二下不算
        if (!current || busyRef.current || Date.now() - changedAt.current < GRADE_GUARD) return;
        busyRef.current = true; setBusy(true);
        const right = word?.id === current.gap.wordId;
        try {
            if (!await gradeWord(current.gap.wordId, right ? 'known' : 'forgot')) return;
            acted.current = true;
            setSolved(current.gap.sentence);
            setPicked((before) => ({ ...before, [current.index]: right ? null : word }));
            onAnswer(current.index, right);
        } finally { busyRef.current = false; setBusy(false); }
    }, [current, gradeWord, onAnswer]);

    const before = story.episodes.find((entry) => entry.number === number - 1)?.content.sentences.at(-1)?.cn;
    const last = number === story.script.beats.length;
    const missed = asked.filter(({ index }) => answers[index] === false).map(({ gap }) => words.find(({ id }) => id === gap.wordId)!);
    return (
        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm scroll-mt-24">
            <div className="px-4 pt-4 pb-3 flex flex-col gap-3">
                <div className="flex items-center gap-2 flex-wrap text-sm text-slate-500 dark:text-slate-400">
                    <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${LANG_PILL[language]}`}>{LANGUAGE_CONFIG[language].label}</span>
                    <span>第 {number} 集，共 {story.script.beats.length} 集</span>
                </div>
                <h3 className="text-xl font-bold text-slate-800 dark:text-slate-100 break-words">{content.title}</h3>
                <p className="text-sm text-slate-500 dark:text-slate-400 break-words">{before ? `上集最后：${before}` : story.script.tease}</p>
                <StoryText id={`${story.id}-${number}`} language={language} content={content} count={count} gaps={gaps} solved={solved} solvedRef={solvedRef} {...speech} />
            </div>
            <div ref={footRef} tabIndex={-1} className="px-4 pb-4 outline-none scroll-mb-6">
                {current ? (
                    <>
                        <div role="group" aria-label={`选一个词：${current.gap.cn}`} className="grid grid-cols-2 gap-2">
                            {options.map((word) => (
                                <button
                                    key={word.id}
                                    type="button"
                                    lang={language}
                                    disabled={busy}
                                    className="min-h-12 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 text-slate-800 dark:text-slate-100 font-medium hyphens-auto wrap-anywhere hover:border-amber-400 dark:hover:border-amber-500 active:scale-95 transition-all"
                                    onClick={() => void choose(word)}
                                >
                                    {word.word}
                                </button>
                            ))}
                        </div>
                        <div className="mt-1 -mb-2 flex items-center justify-between text-sm">
                            <span className="text-xs text-slate-400 dark:text-slate-500">点一句话可以看中文</span>
                            <button type="button" disabled={busy} className="min-h-11 px-2 -mr-2 rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200" onClick={() => void choose(null)}>不知道</button>
                        </div>
                    </>
                ) : (
                    <>
                        {missed.length > 0 && <p className="mb-3 text-sm text-slate-500 dark:text-slate-400 break-words">没想起来的：{missed.map((word, index) => <span key={word.id}>{index > 0 && '、'}<span lang={language} className="font-medium text-slate-700 dark:text-slate-200">{word.word}</span> {shortMeaning(word)}</span>)}</p>}
                        <button type="button" className="w-full py-3 rounded-xl bg-slate-800 text-white hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 font-medium active:scale-[0.98] transition-all" onClick={() => { if (Date.now() - changedAt.current >= GRADE_GUARD) onFinish(); }}>
                            {last ? '读完了' : '读完了，明天接着讲'}
                        </button>
                    </>
                )}
            </div>
        </div>
    );
}

export default memo(StoryCard);
