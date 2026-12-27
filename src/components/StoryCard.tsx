import { useCallback, useEffect, useMemo, useRef, useState, memo } from 'react';
import type { ReviewGrade, Word } from '../types';
import StoryText, { type SaveWordProps } from './StoryText';
import type { SpeechProps } from './SpeakButton';
import { GRADE_GUARD, LANGUAGE_CONFIG } from '../constants';
import { gapOptions, shortMeaning, type Story, type StoryEpisode } from '../services/story';
import { wordFinder } from '../services/sameText';
import { withoutArticle } from '../services/cloze';

interface StoryCardProps extends SpeechProps, SaveWordProps {
    story: Story;
    episode: StoryEpisode;
    answers: Record<number, boolean>;
    words: Word[];
    /** 把这个词记进复习。存不下时返回 false，空格保持原样。 */
    gradeWord: (wordId: string, grade: ReviewGrade) => Promise<boolean>;
    onAnswer: (gap: number, right: boolean) => void;
    onFinish: () => void;
    /** 点开看意思就算没想起来的词，和已经点开过的：true 是没想起来，false 是用户说其实记得。 */
    forgettable: Set<string>;
    looked: Record<string, boolean>;
    onLook: (wordId: string, forgot: boolean) => void;
    /** 还没有逐词意思的一集，后台正在补。 */
    preparing?: boolean;
}

const LANG_PILL = {
    en: 'bg-blue-50 text-blue-600 dark:bg-blue-900/20 dark:text-blue-400',
    de: 'bg-green-50 text-green-600 dark:bg-green-900/20 dark:text-green-400',
} as const;

/** 德语名词和拼写一样的动词、副词不是一个词：点的是 morgen（明天），忘的不是 der Morgen（早晨）。 */
const sameKind = (saved: string, tapped: string, language: 'en' | 'de') => {
    const capital = (word: string) => /^\p{Lu}/u.test(withoutArticle(word));
    return language !== 'de' || capital(saved) === capital(tapped);
};

// 今天这一集：读到空格停一下，从自己存过的词里选一个，接着往下讲。填空就是复习这个词。
function StoryCard({ story, episode, answers, words, gradeWord, onAnswer, onFinish, forgettable, looked, onLook, ...text }: StoryCardProps) {
    const { content, language, number } = episode;
    /** 答错时选的是哪个词。只在这次打开期间说明，刷新后不再显示。 */
    const [picked, setPicked] = useState<Record<number, Word | null>>({});
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);
    const changedAt = useRef(0);
    const footRef = useRef<HTMLDivElement>(null);
    const solvedRef = useRef<HTMLDivElement>(null);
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
    /** 读这一集时从文中存下的词。 */
    const kept = useMemo(() => { const texts = new Set(content.sentences.map(({ text: sentence }) => sentence)); return words.filter((word) => word.language === language && texts.has(word.example)); }, [content, words, language]);
    // 点开看了意思的旧词也算没想起来，读完时一起记进复习。这一集填空问的词不算，那边自己会记
    const look = useMemo(() => {
        const find = wordFinder(words), gaps = new Set(content.gaps.map(({ wordId }) => wordId));
        return { marks: looked, mark: onLook, idOf: (word: string) => {
            const found = find(word, language);
            return found && forgettable.has(found.id) && !gaps.has(found.id) && sameKind(found.word, word, language) ? found.id : undefined;
        } };
    }, [words, content, language, forgettable, looked, onLook]);
    const forgotten = words.filter(({ id }) => looked[id] && forgettable.has(id));
    const missed = [...asked.filter(({ index }) => answers[index] === false).map(({ gap }) => words.find(({ id }) => id === gap.wordId)!), ...forgotten];
    const finish = async () => {
        if (busyRef.current || Date.now() - changedAt.current < GRADE_GUARD) return;
        busyRef.current = true; setBusy(true);
        try {
            for (const { id } of forgotten) if (!await gradeWord(id, 'forgot')) return;
            onFinish();
        } finally { busyRef.current = false; setBusy(false); }
    };
    return (
        <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm scroll-mt-24">
            <div className="px-4 pt-4 pb-3 flex flex-col gap-3">
                <div className="flex items-center gap-2 flex-wrap text-sm text-slate-500 dark:text-slate-400">
                    <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${LANG_PILL[language]}`}>{LANGUAGE_CONFIG[language].label}</span>
                    <span>第 {number} 集，共 {story.script.beats.length} 集</span>
                </div>
                <h3 className="text-xl font-bold text-slate-800 dark:text-slate-100 break-words">{content.title}</h3>
                <p className="text-sm text-slate-500 dark:text-slate-400 break-words">{before ? `上集最后：${before}` : story.script.tease}</p>
                <StoryText id={`${story.id}-${number}`} language={language} content={content} count={count} gaps={gaps} solved={solved} solvedRef={solvedRef} look={look} {...text} />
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
                        <div className="mt-1 -mb-2 flex justify-end text-sm">
                            <button type="button" disabled={busy} className="min-h-11 px-2 -mr-2 rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200" onClick={() => void choose(null)}>不知道</button>
                        </div>
                    </>
                ) : (
                    <>
                        {missed.length > 0 && <p className="mb-3 text-sm text-slate-500 dark:text-slate-400 break-words">没想起来的：{missed.map((word, index) => <span key={word.id}>{index > 0 && '、'}<span lang={language} className="font-medium text-slate-700 dark:text-slate-200">{word.word}</span> {shortMeaning(word)}</span>)}</p>}
                        {kept.length > 0 && <p className="mb-3 text-sm text-slate-500 dark:text-slate-400 break-words">这一集存下的：{kept.map((word, index) => <span key={word.id}>{index > 0 && '、'}<span lang={language} className="font-medium text-slate-700 dark:text-slate-200">{word.word}</span> {shortMeaning(word)}</span>)}。明天起会在复习里问到，后面的故事也会用上。</p>}
                        <button type="button" disabled={busy} className="w-full py-3 rounded-xl bg-slate-800 text-white hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 font-medium active:scale-[0.98] transition-all" onClick={() => void finish()}>
                            {last ? '读完了' : '读完了，明天接着讲'}
                        </button>
                    </>
                )}
            </div>
        </div>
    );
}

export default memo(StoryCard);
