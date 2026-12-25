import { useEffect, useRef, useState, memo } from 'react';
import type { ReviewGrade, StoryScript, Word } from '../types';
import StoryCard, { StoryText } from './StoryCard';
import StoryPicker from './StoryPicker';
import type { SpeechProps } from './SpeakButton';
import type { StoryView } from '../hooks/useStory';

interface StorySectionProps extends SpeechProps {
    view: StoryView;
    words: Word[];
    gradeWord: (wordId: string, grade: ReviewGrade) => Promise<boolean>;
}
const LINK = 'min-h-11 px-2 rounded-lg text-sm text-slate-500 hover:text-slate-700 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-800 transition-all';
const LINE = 'px-4 py-3 flex items-center gap-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm text-slate-600 dark:text-slate-300 shadow-sm';
const HEADING = 'pl-1 text-sm font-medium text-slate-600 dark:text-slate-300';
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

// 「故事」页：今天这一集、挑故事、正在写或明天再来，下面是读过的几集。
function StorySection({ view, words, gradeWord, ...speech }: StorySectionProps) {
    const { phase, story, episode, answers, wish, wishReady, wishFailed, draft, past, blocked, trouble } = view;
    const [changing, setChanging] = useState(false);
    const storyId = story?.id, title = story?.script.title;
    useEffect(() => { setChanging(false); }, [storyId]);

    // 点过的按钮会跟着换掉，长长的一集读完也会收起来：让焦点落在换出来的内容上，开头在屏幕外时滚回来
    const sectionRef = useRef<HTMLElement>(null), moved = useRef<'scroll' | 'stay' | null>(null);
    useEffect(() => {
        const section = sectionRef.current, asked = moved.current;
        moved.current = null;
        if (!asked || !section) return;
        section.focus({ preventScroll: true });
        if (asked === 'stay') return;
        const { top } = section.getBoundingClientRect();
        if (top < 0 || top > window.innerHeight * 0.6) section.scrollIntoView?.({ block: 'start' });
    });
    /** stay：上面摊开的内容没变，人还在读，页面不动。 */
    const move = (change: () => void, how: 'scroll' | 'stay' = 'scroll') => { moved.current = how; change(); };

    const idle = phase === 'none' || phase === 'ended';
    const picking = !blocked && !wish && (changing || idle);
    const read = story?.episodes.filter(({ readOn }) => readOn) ?? [];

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
        if (phase === 'writing') {
            const next = story!.episodes.length + 1;
            return stuck ? `《${title}》第 ${next} 集还没写好，${stuck}。` : `《${title}》第 ${next} 集正在写，大约一分钟，写好了会出现在这里。`;
        }
        if (phase === 'tomorrow') return `《${title}》第 ${read.length} 集读完了，明天接着讲。`;
        // 能挑的时候直接给卡片；挑不了时说明原因，讲完了也要说一声
        if (idle && blocked) return phase === 'ended' && blocked !== 'loading' ? `《${title}》讲完了。${BLOCKED[blocked]}` : BLOCKED[blocked];
        return null;
    })();

    return (
        <section ref={sectionRef} tabIndex={-1} aria-label="连载小故事" className="outline-none scroll-mt-20 space-y-2">
            {picking ? (
                <StoryPicker
                    key={wishFailed ? 'failed' : 'pick'}
                    past={idle && story ? [{ key: story.script.key, title: story.script.title }, ...past] : past}
                    ended={phase === 'ended' ? title : undefined}
                    reading={!idle && story ? { key: story.script.key, title: story.script.title, number: read.length } : undefined}
                    wishFailed={wishFailed}
                    draft={draft}
                    onDraft={view.keepDraft}
                    onChoose={(script: StoryScript) => move(() => { setChanging(false); view.choose(script); })}
                    onWish={(text) => move(() => { setChanging(false); view.wishFor(text); })}
                    onClose={idle ? undefined : () => move(() => { setChanging(false); view.dismiss(); })}
                />
            ) : phase === 'reading' && episode ? <>
                <h2 className={HEADING}>今天的故事《{title}》</h2>
                <StoryCard
                    key={`${storyId}-${episode.number}`}
                    story={story!} episode={episode} answers={answers} words={words}
                    gradeWord={gradeWord} onAnswer={view.answer} onFinish={() => move(view.finish)}
                    {...speech}
                />
            </> : line && <div role="status" className={LINE}>{line}</div>}
            {wishLine && <div role="status" className={`${LINE} flex-wrap`}>{wishLine}</div>}
            {story && (idle || !picking) && <>
                <div className="flex items-center min-h-11">
                    {read.length > 0 && <h2 className={HEADING}>{phase === 'ended' ? `再看一遍《${title}》` : '读过的几集'}</h2>}
                    {!idle && !blocked && !wish && <button type="button" className={`${LINK} ml-auto`} onClick={() => move(() => setChanging(true))}>换个故事</button>}
                </div>
                {read.length > 0 && <ol className="space-y-2">
                    {read.map(({ number, language, content }) => (
                        <li key={number}>
                            <details className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800">
                                <summary className="px-4 py-3 cursor-pointer text-sm text-slate-600 dark:text-slate-300">第 {number} 集：{content.title}</summary>
                                <div className="px-4 pb-3"><StoryText id={`${storyId}-${number}-again`} language={language} content={content} count={content.sentences.length} {...speech} /></div>
                            </details>
                        </li>
                    ))}
                </ol>}
            </>}
        </section>
    );
}

export default memo(StorySection);
