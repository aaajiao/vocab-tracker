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
    unreachable: '暂时读不到你的故事，过一会儿会自动再试。',
};
/** 正等着写的时候为什么停着，接在「还没写好，」后面。 */
const WAITING: Record<NonNullable<StoryView['blocked']>, string> = {
    key: '在设置里填好 API Key 就接着写', words: '存的词还不够', offline: '联网以后接着写', limit: '今天写得太多了，明天接着写', loading: '稍等一下', unreachable: '暂时连不上，过一会儿自动再试',
};

/** 首页上有没有要说的：挑故事、第一集正在写、今天的一集。 */
export function hasHomeStory({ phase, story, wish, wishFailed, declined, blocked }: StoryView): boolean {
    if (phase === 'reading' || wish || (wishFailed && !blocked)) return true;
    if (phase === 'writing') return !blocked && story?.episodes.length === 0;
    return !blocked && ((phase === 'none' || phase === 'ended') && !declined);
}

// 连载小故事在页面上的位置：挑故事、正在写、今天这一集、明天再来。没有要说的就什么也不占。
function StorySection({ place, view, words, gradeWord, folded = false, onOpen, onQuiet, ...speech }: StorySectionProps) {
    const { phase, story, episode, answers, wish, wishReady, wishFailed, draft, past, declined, blocked, trouble } = view;
    const [changing, setChanging] = useState(false);
    const [looking, setLooking] = useState(false);
    /** 刚读完的那一下说一声，之后再来首页就不占地方。 */
    const [finished, setFinished] = useState(false);
    const storyId = story?.id;
    useEffect(() => { setChanging(false); setLooking(false); setFinished(false); }, [storyId]);

    // 点过的按钮会跟着换掉，长长的一集读完也会收起来：让焦点落在换出来的内容上，开头在屏幕外时滚回来
    const sectionRef = useRef<HTMLElement>(null), moved = useRef<'scroll' | 'stay' | null>(null);
    useEffect(() => {
        const section = sectionRef.current, asked = moved.current;
        // 换完什么也不剩时就算了，不能留到以后把正在别处打字的焦点抢过来
        moved.current = null;
        if (!asked || !section) return;
        section.focus({ preventScroll: true });
        if (asked === 'stay') return;
        const { top } = section.getBoundingClientRect();
        if (top < 0 || top > window.innerHeight * 0.6) section.scrollIntoView?.({ block: 'start' });
    });
    /** stay：上面摊开的内容没变，人还在读，页面不动。 */
    const move = (change: () => void, how: 'scroll' | 'stay' = 'scroll') => { moved.current = how; change(); };

    const review = place === 'review', total = story?.script.beats.length ?? 0;
    const idle = phase === 'none' || phase === 'ended';
    const picking = !blocked && !wish && (changing || (idle && (wishFailed || !declined)));
    const read = story?.episodes.filter(({ readOn }) => readOn) ?? [];
    const choose = (script: StoryScript) => move(() => { setChanging(false); view.choose(script); });

    const stuck = blocked ? WAITING[blocked] : !trouble ? null : trouble.includes('Key') ? `${trouble}，在设置里换一个就接着写` : `${trouble.replace(/，请.*$/, '')}，过一会儿自动再试`;
    const act = (label: string, change: () => void, how?: 'stay' | false) => <button type="button" className={LINK} onClick={() => move(change, how || 'scroll')}>{label}</button>;
    const stay = phase === 'reading' && 'stay';
    // 手上还有故事时不自己换，也不自己弹出卡片：人可能正读到一半，或正要点选项
    const wishLine = wish ? <>
        <span className="min-w-0">{wishReady ? `《${wishReady}》编好了，${phase === 'reading' ? '读完今天这一集就换过去' : stuck ?? '马上换过去'}。` : stuck ? `你写的那句还没变成故事，${stuck}。` : '正在把你那句变成故事，要两三分钟，不用等在这里。'}</span>
        <span className="ml-auto -my-2 flex shrink-0">{wishReady && !blocked && act('现在就换', view.startWish)}{act('算了', view.cancelWish, stay)}</span>
    </> : wishFailed && !blocked && !picking ? <>
        <span className="min-w-0">你写的那句没写成故事，换个说法再试一次吧。</span>
        <span className="ml-auto -my-2 flex shrink-0">{act('改一改', () => setChanging(true))}{act('算了', view.dismiss, stay)}</span>
    </> : null;
    const line = (() => {
        // 换故事的那句正在写，原来的故事不会接着写了
        if (wish && phase !== 'reading') return null;
        if (phase === 'writing' && story) {
            const next = story.episodes.length + 1;
            // 首页只在第一集说一声：人刚选完，正等着看；以后没写好就照常出题
            if (!review && next > 1) return null;
            if (blocked && !review) return null;
            if (stuck) return `《${story.script.title}》第 ${next} 集还没写好，${stuck}。`;
            return `《${story.script.title}》第 ${next} 集正在写，大约一分钟，写好了会出现在这里。`;
        }
        // 能挑下一个时直接给卡片；挑不了的时候也要说一声讲完了
        if (phase === 'ended' && story && blocked && (review || finished)) return `《${story.script.title}》讲完了。${blocked === 'loading' ? '' : BLOCKED[blocked]}`;
        if (phase === 'tomorrow' && story && (review || finished)) return `《${story.script.title}》第 ${read.length} 集读完了，明天接着讲。`;
        return null;
    })();
    const heading = phase === 'reading' && !folded && !picking && episode;
    if (!heading && !picking && !line && !wishLine && !review && !(folded && episode)) return null;

    return (
        <section ref={sectionRef} tabIndex={-1} aria-label="连载小故事" className="outline-none scroll-mt-20">
            {heading && (
                <div className="flex items-center gap-1 mb-2 pl-1 text-sm">
                    <h2 className="mr-auto font-medium text-slate-600 dark:text-slate-300">今天的故事《{story!.script.title}》</h2>
                    {onQuiet && <button type="button" className={`${LINK} -my-1`} onClick={onQuiet}>今天不练了</button>}
                </div>
            )}
            {picking ? (
                <StoryPicker
                    key={wishFailed ? 'failed' : 'pick'}
                    past={idle && story ? [{ key: story.script.key, title: story.script.title }, ...past] : past}
                    ended={phase === 'ended' ? story?.script.title : undefined}
                    reading={!idle && story ? { key: story.script.key, title: story.script.title, number: read.length } : undefined}
                    wishFailed={wishFailed}
                    draft={draft}
                    onDraft={view.keepDraft}
                    onChoose={choose}
                    onWish={(text) => move(() => { setChanging(false); view.wishFor(text); })}
                    onClose={() => move(() => { setChanging(false); view.dismiss(); })}
                    closeLabel={idle ? '以后再说' : '不换了'}
                />
            ) : heading ? (
                <div className={review ? 'mb-2' : 'mb-6'}>
                    <StoryCard
                        key={`${storyId}-${episode.number}`}
                        story={story!} episode={episode} answers={answers} words={words}
                        gradeWord={gradeWord} onAnswer={view.answer} onFinish={() => move(() => { setFinished(true); view.finish(); })}
                        {...speech}
                    />
                </div>
            ) : folded && episode ? (
                <div className={LINE}>
                    <span className="min-w-0">《{story!.script.title}》第 {episode.number} 集写好了</span>
                    <button type="button" className="ml-auto -my-1 shrink-0 min-h-11 px-3 rounded-lg font-medium text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-900/20 transition-all" onClick={() => move(() => onOpen?.())}>现在读</button>
                </div>
            ) : line ? <div role="status" className={`${LINE} ${review ? '!mb-2' : ''}`}>{line}</div>
            : review && idle && !wish ? (
                blocked
                    ? <p className={`${LINE} !mb-2`}>{BLOCKED[blocked]}</p>
                    : <button type="button" className={`${LINE} !mb-2 w-full text-left hover:border-amber-400 dark:hover:border-amber-500 transition-all`} onClick={() => move(() => setChanging(true))}>📖 {phase === 'ended' ? `《${story!.script.title}》讲完了，挑下一个` : '每天一集小故事，用你存过的词写，边读边填空'}</button>
            ) : null}
            {wishLine && <div role="status" className={`${LINE} flex-wrap ${review ? '!mb-2' : ''}`}>{wishLine}</div>}
            {review && !picking && story && (
                <div className="flex justify-end gap-1">
                    {read.length > 0 && <button type="button" aria-expanded={looking} className={LINK} onClick={() => setLooking((now) => !now)}>{looking ? '收起前面几集' : '看前面几集'}</button>}
                    {!idle && !blocked && !wish && <button type="button" className={LINK} onClick={() => move(() => setChanging(true))}>换个故事</button>}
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
