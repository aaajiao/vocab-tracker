import { useEffect, useRef, useState, memo } from 'react';
import type { ReviewGrade, StoryScript, Word } from '../types';
import StoryCard, { StoryText } from './StoryCard';
import StoryPicker from './StoryPicker';
import type { SpeechProps } from './SpeakButton';
import type { StoryView } from '../hooks/useStory';

interface StorySectionProps extends SpeechProps {
    /** 首页只放今天这一集和挑故事；复习页还能换故事、翻看前面几集。 */
    place: 'home' | 'review';
    view: StoryView;
    words: Word[];
    gradeWord: (wordId: string, grade: ReviewGrade) => Promise<boolean>;
    /** 首页上已经有一道题在问：先只说一声写好了，点了再打开。 */
    folded?: boolean;
    onOpen?: () => void;
    onQuiet?: () => void;
}
const LINK = 'min-h-11 px-2 rounded-lg text-sm text-slate-500 hover:text-slate-700 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-800 transition-all';
const LINE = 'mb-6 px-4 py-3 flex items-center gap-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm text-slate-600 dark:text-slate-300 shadow-sm';
const BLOCKED: Record<NonNullable<StoryView['blocked']>, string> = {
    key: '故事由网页 AI 用你存的词来写，在设置里填好 API Key 就能开始。',
    words: '再多存一些词，就能用它们写成每天一集的小故事。',
    offline: '联网以后可以挑一个小故事，每天一集。',
    limit: '今天写得太多了，明天再来挑故事。',
    loading: '正在看你有没有读到一半的故事…',
};

/** 首页上有没有要说的：挑故事、第一集正在写、今天的一集。 */
export function hasHomeStory({ phase, story, wish, wishFailed, declined, blocked }: StoryView): boolean {
    if (phase === 'reading' || wish) return true;
    if (phase === 'writing') return !blocked && story?.episodes.length === 0;
    return !blocked && (wishFailed || ((phase === 'none' || phase === 'ended') && !declined));
}

// 连载小故事在页面上的位置：挑故事、正在写、今天这一集、明天再来。没有要说的就什么也不占。
function StorySection({ place, view, words, gradeWord, folded = false, onOpen, onQuiet, ...speech }: StorySectionProps) {
    const { phase, story, episode, answers, wish, wishFailed, past, declined, blocked } = view;
    const [changing, setChanging] = useState(false);
    const [looking, setLooking] = useState(false);
    /** 刚读完的那一下说一声，之后再来首页就不占地方。 */
    const [finished, setFinished] = useState(false);
    const storyId = story?.id;
    useEffect(() => { setChanging(false); setLooking(false); }, [storyId]);
    const doneRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!finished || !doneRef.current) return;
        // 长长的一集收起来以后，页面停在哪里说不准
        doneRef.current.focus({ preventScroll: true });
        doneRef.current.scrollIntoView?.({ block: 'nearest' });
    }, [finished, phase]);

    const review = place === 'review', total = story?.script.beats.length ?? 0;
    const idle = phase === 'none' || phase === 'ended';
    const picking = !blocked && !wish && (changing || wishFailed || (idle && !declined));
    const read = story?.episodes.filter(({ readOn }) => readOn) ?? [];
    const choose = (script: StoryScript) => { setChanging(false); view.choose(script); };

    const line = (() => {
        if (wish) return <>正在把你那句变成故事，大约两分钟，不用等在这里。<button type="button" className={`${LINK} ml-auto -my-2 shrink-0`} onClick={view.cancelWish}>算了</button></>;
        if (phase === 'writing' && story) {
            const next = story.episodes.length + 1;
            // 首页只在第一集说一声：人刚选完，正等着看；以后没写好就照常出题
            if (!review && next > 1) return null;
            if (blocked === 'key') return review ? `《${story.script.title}》第 ${next} 集还没写，在设置里填好 API Key 就接着写。` : null;
            if (blocked) return review ? `《${story.script.title}》第 ${next} 集还没写好，${blocked === 'limit' ? '明天再试' : blocked === 'words' ? '存的词还不够' : blocked === 'loading' ? '稍等一下' : '联网以后接着写'}。` : null;
            return `《${story.script.title}》第 ${next} 集正在写，大约一分钟，写好了会出现在这里。`;
        }
        if (phase === 'tomorrow' && story && (review || finished)) return `《${story.script.title}》第 ${read.length} 集读完了，明天接着讲。`;
        return null;
    })();
    const heading = phase === 'reading' && !folded && !picking && episode;
    if (!heading && !picking && !line && !review && !(folded && episode)) return null;

    return (
        <section aria-label="连载小故事">
            {heading && (
                <div className="flex items-center gap-1 mb-2 pl-1 text-sm">
                    <h2 className="mr-auto font-medium text-slate-600 dark:text-slate-300">今天的故事《{story!.script.title}》</h2>
                    {onQuiet && <button type="button" className={`${LINK} -my-1`} onClick={onQuiet}>今天不练了</button>}
                </div>
            )}
            {picking ? (
                <StoryPicker
                    key={wishFailed ? 'failed' : 'pick'}
                    past={story ? [{ key: story.script.key, title: story.script.title }, ...past] : past}
                    ended={phase === 'ended' ? story?.script.title : undefined}
                    reading={!idle && story && story.episodes.length ? { title: story.script.title, number: Math.max(1, read.length) } : undefined}
                    wishFailed={wishFailed}
                    onChoose={choose}
                    onWish={(text) => { setChanging(false); view.wishFor(text); }}
                    onClose={() => { setChanging(false); view.dismiss(); }}
                    closeLabel={idle ? '以后再说' : '不换了'}
                />
            ) : heading ? (
                <div className={review ? 'mb-2' : 'mb-6'}>
                    <StoryCard
                        key={`${storyId}-${episode.number}`}
                        story={story!} episode={episode} answers={answers} words={words}
                        gradeWord={gradeWord} onAnswer={view.answer} onFinish={() => { setFinished(true); view.finish(); }}
                        {...speech}
                    />
                </div>
            ) : folded && episode ? (
                <div className={LINE}>
                    <span className="min-w-0">《{story!.script.title}》第 {episode.number} 集写好了</span>
                    <button type="button" className="ml-auto -my-1 shrink-0 min-h-11 px-3 rounded-lg font-medium text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-900/20 transition-all" onClick={onOpen}>现在读</button>
                </div>
            ) : line ? <div ref={doneRef} tabIndex={-1} role="status" className={`${LINE} outline-none scroll-mt-20 ${review ? '!mb-2' : ''}`}>{line}</div>
            : review && idle ? (
                blocked
                    ? <p className={`${LINE} !mb-2`}>{BLOCKED[blocked]}</p>
                    : <button type="button" className={`${LINE} !mb-2 w-full text-left hover:border-amber-400 dark:hover:border-amber-500 transition-all`} onClick={() => setChanging(true)}>📖 每天一集小故事，用你存过的词写，边读边填空</button>
            ) : null}
            {review && !picking && !wish && story && (
                <div className="flex justify-end gap-1">
                    {read.length > 0 && <button type="button" aria-expanded={looking} className={LINK} onClick={() => setLooking((now) => !now)}>{looking ? '收起前面几集' : '看前面几集'}</button>}
                    {!idle && !blocked && <button type="button" className={LINK} onClick={() => setChanging(true)}>换个故事</button>}
                </div>
            )}
            {review && looking && !picking && (
                <ol className="mt-1 space-y-2">
                    {read.map(({ number, language, content }) => (
                        <li key={number}>
                            <details className="px-4 py-3 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800">
                                <summary className="cursor-pointer text-sm text-slate-600 dark:text-slate-300">第 {number} 集，共 {total} 集：{content.title}</summary>
                                <div className="mt-3"><StoryText id={`${storyId}-${number}-again`} language={language} content={content} count={content.sentences.length} {...speech} /></div>
                            </details>
                        </li>
                    ))}
                </ol>
            )}
        </section>
    );
}

export default memo(StorySection);
