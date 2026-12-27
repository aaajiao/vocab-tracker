import { useEffect, useRef, useState, memo } from 'react';
import type { ReviewGrade, StoryScript, Word } from '../types';
import StoryCard from './StoryCard';
import StoryNext from './StoryNext';
import StoryPicker from './StoryPicker';
import ToldStories, { EpisodeList } from './ToldStories';
import type { SaveWordProps } from './StoryText';
import type { SpeechProps } from './SpeakButton';
import type { StoryView } from '../hooks/useStory';

interface StorySectionProps extends SpeechProps, SaveWordProps {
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

/** 一个故事讲完了，却接不上下一个的原因。 */
const NOT_YET: Record<NonNullable<StoryView['blocked']>, string> = {
    key: '在设置里填好 API Key，就接着讲下一个', words: '再多存一些词，就接着讲下一个', offline: '联网以后接着讲下一个', limit: '下一个明天接着讲', loading: '稍等一下', unreachable: '暂时连不上，过一会儿自动接着讲下一个',
};

// 「故事」页：今天这一集、正在写或明天再来、讲完了接下一个，下面是读过的几集和讲过的故事。
function StorySection({ view, words, gradeWord, ...text }: StorySectionProps) {
    const { phase, story, episode, answers, wish, wishReady, wishFailed, draft, next, past, blocked, trouble } = view;
    const [changing, setChanging] = useState<false | 'pick' | 'write'>(false);
    const storyId = story?.id, title = story?.script.title;
    useEffect(() => { setChanging(false); }, [storyId]);

    // 点过的按钮会跟着换掉，长长的一集读完也会收起来：让焦点落在换出来的内容上，开头在屏幕外时滚回来
    const sectionRef = useRef<HTMLElement>(null), moved = useRef<'scroll' | 'stay' | null>(null);
    useEffect(() => {
        const section = sectionRef.current, asked = moved.current;
        moved.current = null;
        if (!asked || !section) return;
        // 「自己写一句」一打开，光标已经在输入框里
        if (!section.querySelector('textarea:focus')) section.focus({ preventScroll: true });
        if (asked === 'stay') return;
        const { top } = section.getBoundingClientRect();
        if (top < 0 || top > window.innerHeight * 0.6) section.scrollIntoView?.({ block: 'start' });
    });
    /** stay：上面摊开的内容没变，人还在读，页面不动。 */
    const move = (change: () => void, how: 'scroll' | 'stay' = 'scroll') => { moved.current = how; change(); };

    // 没有故事时先挑一个；讲完了自己接下一个，不用挑
    const picking = !blocked && !wish && (!!changing || phase === 'none');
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
        <span className="ml-auto -my-2 flex shrink-0">{act('改一改', () => setChanging('write'))}{act('算了', view.dismiss, stay)}</span>
    </> : null;
    const line = (() => {
        // 换故事的那句正在写，原来的故事不会接着写了
        if (wish && phase !== 'reading') return null;
        if (phase === 'writing') {
            const next = story!.episodes.length + 1;
            return stuck ? `《${title}》第 ${next} 集还没写好，${stuck}。` : `《${title}》第 ${next} 集正在写，大约两分钟，写好了会出现在这里。`;
        }
        if (phase === 'tomorrow') return `《${title}》第 ${read.length} 集读完了，明天接着讲。`;
        if (phase === 'ended') return `《${title}》讲完了，${blocked ? NOT_YET[blocked] : trouble ? stuck : '下一个故事马上就来'}。`;
        // 能挑的时候直接给卡片；挑不了时说明原因
        if (phase === 'none' && blocked) return BLOCKED[blocked];
        return null;
    })();

    /** 以前写的几集没有逐词的意思，能写的时候后台会补上。 */
    const preparing = !blocked && !trouble;
    /** 刚讲完的那个，或今天读了一集就换掉的那个。 */
    const told = past[0];
    return (
        <section ref={sectionRef} tabIndex={-1} aria-label="连载小故事" className="outline-none scroll-mt-20 space-y-2">
            {picking ? (
                <StoryPicker
                    key={wishFailed ? 'failed' : 'pick'}
                    past={past}
                    writeOwn={changing === 'write'}
                    reading={story ? { key: story.script.key, title: story.script.title, number: read.length, tomorrow: phase === 'next' } : undefined}
                    wishFailed={wishFailed}
                    draft={draft}
                    onDraft={view.keepDraft}
                    onChoose={(script: StoryScript) => move(() => { setChanging(false); view.choose(script); })}
                    onWish={(text) => move(() => { setChanging(false); view.wishFor(text); })}
                    onClose={phase === 'none' ? undefined : () => move(() => { setChanging(false); view.dismiss(); })}
                />
            ) : phase === 'reading' && episode ? <>
                <h2 className={HEADING}>今天的故事《{title}》</h2>
                <StoryCard
                    key={`${storyId}-${episode.number}`}
                    story={story!} episode={episode} answers={answers} words={words}
                    gradeWord={gradeWord} onAnswer={view.answer} onFinish={() => move(view.finish)} preparing={preparing}
                    forgettable={view.forgettable} looked={view.looked} onLook={view.look}
                    {...text}
                />
            </> : phase === 'next' && story ? (
                <div className="p-4 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm">
                    {told && <p className="mb-2 text-sm text-slate-500 dark:text-slate-400">{told.read === story.script.beats.length ? `《${told.title}》讲完了。` : `今天读过《${told.title}》了。`}</p>}
                    <h2 className="font-semibold text-slate-800 dark:text-slate-100">明天开讲《{title}》</h2>
                    <p className="mt-1 text-sm leading-relaxed text-slate-500 dark:text-slate-400">{story.script.tease}</p>
                    <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1">
                        <button type="button" className="min-h-11 px-4 rounded-xl bg-slate-800 text-white hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 text-sm font-medium active:scale-95 transition-all" onClick={() => move(view.startNow)}>现在就看</button>
                        {!blocked && !wish && <>{act('换一个', () => setChanging('pick'))}{act('自己写一句', () => setChanging('write'))}</>}
                    </div>
                    <p className="mt-2 text-xs text-slate-400 dark:text-slate-500">什么都不点，明天也会自己开讲。</p>
                </div>
            ) : line && <div role="status" className={LINE}>{line}</div>}
            {wishLine && <div role="status" className={`${LINE} flex-wrap`}>{wishLine}</div>}
            {!picking && <>
                {story && next && !wish &&
                    <StoryNext current={{ key: story.script.key, title: story.script.title, left: story.script.beats.length - read.length }} past={past} picked={next.picked} onPick={view.pick} />}
                {story && phase !== 'next' && <div className="flex items-center min-h-11">
                    {read.length > 0 && <h2 className={HEADING}>{phase === 'ended' ? `再看一遍《${title}》` : '读过的几集'}</h2>}
                    {phase !== 'ended' && !blocked && !wish && <button type="button" className={`${LINK} ml-auto`} onClick={() => move(() => setChanging('pick'))}>换个故事</button>}
                </div>}
                {read.length > 0 && <EpisodeList id={storyId!} episodes={read} preparing={preparing} {...text} />}
                <ToldStories past={past} readTold={view.readTold} {...text} />
            </>}
        </section>
    );
}

export default memo(StorySection);
