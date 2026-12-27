import { useLayoutEffect, useMemo, useRef, useState, memo } from 'react';
import type { EpisodeContent, SentenceKeyword, StoryGap, StoryWord } from '../types';
import SpeakButton, { type SpeechProps } from './SpeakButton';
import { sentencePieces, type SentencePiece } from '../services/story';

/** 点开的词能存进生词本，状态由 App 统一管理。 */
export interface SaveWordProps {
    keywordStatus: (word: string, language: 'en' | 'de') => 'saved' | 'pending' | null;
    /** 用这句话作例句，把词存进生词本。 */
    saveWord: (keyword: SentenceKeyword, source: { language: 'en' | 'de'; sentence: string; sentenceCn: string }) => void;
    savingKeywords: string[];
    /** 这个词就是从这句话存下的时，返回它在生词本里的 id：只有这样的能在故事里移出去。 */
    savedFrom: (word: string, language: 'en' | 'de', sentence: string) => string | null;
    removeWord: (id: string) => void;
}
/** 今天这一集里，点开一个早就存过的词看意思，就算没想起来。idOf 找出是哪个词，不算的返回空。 */
export interface LookUp { idOf: (word: string) => string | undefined; marks: Record<string, boolean>; mark: (id: string, forgot: boolean) => void }
export interface GapState { gap: StoryGap; right: boolean | undefined; note?: string }
interface StoryTextProps extends SpeechProps, SaveWordProps {
    /** 区分同一页上的几段文字。 */
    id: string;
    language: 'en' | 'de';
    content: EpisodeContent;
    /** 显示到第几句为止。 */
    count: number;
    /** 各句里的空：right 是 undefined 的正在问，true/false 是答过的。没列出来的照常显示。 */
    gaps?: Map<number, GapState>;
    /** 刚填好的那一句。 */
    solvedRef?: React.Ref<HTMLDivElement>;
    solved?: number;
    /** 这一集还没有逐词的意思，正在后台准备。 */
    preparing?: boolean;
    /** 翻回去看以前的几集时没有。 */
    look?: LookUp;
}
const SMALL = 'min-h-11 px-2 rounded-lg text-sm text-slate-500 hover:text-slate-700 hover:bg-slate-200/60 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-700 transition-all';
/** 德语名词查词时存的是不带冠词的，冠词写在释义开头。这里照样存，同一个词不会有两种写法。 */
const asKeyword = ({ base, cn }: StoryWord, language: 'en' | 'de'): SentenceKeyword => {
    const bare = language === 'de' ? base.replace(/^(?:der|die|das)(?:\/(?:der|die|das))*\s+(?=\p{Lu}\S*$)/u, '') : base;
    return bare === base ? { word: base, meaning: cn } : { word: bare, meaning: `${base}; ${cn}` };
};

/** 在生词本里查点开的这个词时用的写法。 */
const lookupOf = (word: StoryWord, language: 'en' | 'de') => word.base.includes('/') ? asKeyword(word, language).word : word.base;

interface SentenceProps extends SpeechProps, SaveWordProps {
    id: string;
    language: 'en' | 'de';
    text: string;
    cn: string;
    gloss?: StoryWord[];
    state?: GapState;
    /** 正在问的词，不管空在哪一句。 */
    secret?: string;
    look?: LookUp;
    boxRef?: React.Ref<HTMLDivElement>;
    /** 点开的是这句里的第几个词。 */
    open?: number;
    /** element 是刚点的那个词。 */
    onOpen: (word: number | undefined, element?: Element) => void;
}
// 一句话：点词看它的意思，点别处看整句中文。正在问的词挖空，它的意思写在空里，点不开
function Sentence({ id, language, text, cn, gloss, state, secret, look, boxRef, open, onOpen, keywordStatus, saveWord, savingKeywords, savedFrom, removeWord, ...speech }: SentenceProps) {
    const [whole, setWhole] = useState(false);
    const { pieces, words } = useMemo(() => sentencePieces(text, gloss, state, secret), [text, gloss, state?.gap, state?.right, secret]);
    // 一句话只占一个 Tab 停靠点，左右键在词之间走
    const [stop, setStop] = useState(0);
    const rootRef = useRef<HTMLDivElement>(null);
    const asking = state && state.right === undefined;
    const wordAt = (word: number | undefined) => rootRef.current?.querySelector<HTMLElement>(`[data-word="${word}"]`) ?? undefined;
    /** 点开就算没想起来的那个词。从这一句存下的不算，那是刚学的。 */
    const oldId = ({ small, asked, ...word }: StoryWord & { asked?: boolean }) => small || asked || savedFrom(lookupOf(word, language), language, text) ? undefined : look?.idOf(lookupOf(word, language));
    const toggle = (word: number) => {
        setStop(word); onOpen(open === word ? undefined : word, wordAt(word));
        const id = open === word ? undefined : oldId(words[word]);
        if (id) look!.mark(id, true);
    };
    const onKeyDown = (event: React.KeyboardEvent) => {
        const word = Number((event.target as HTMLElement).dataset.word);
        if (Number.isNaN(word)) return;
        const next = event.key === 'ArrowRight' ? word + 1 : event.key === 'ArrowLeft' ? word - 1 : undefined;
        if (event.key === 'Enter' || event.key === ' ') toggle(word);
        else if (event.key === 'Escape' && open !== undefined) onOpen(undefined);
        else if (next !== undefined && next >= 0 && next < words.length) { setStop(next); wordAt(next)?.focus(); }
        else return;
        event.preventDefault();
    };
    const render = ({ text: part, word, blank }: SentencePiece, index: number) => {
        if (blank !== undefined) return <span key={index} role="img" aria-label={blank ? `空格：${blank}` : '空格'} className="mx-0.5 px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400 text-base">{blank || '…'}</span>;
        if (word === undefined) return part;
        const mine = words[word].asked, kept = !mine && savedFrom(lookupOf(words[word], language), language, text);
        return <span key={index} role="button" data-word={word} tabIndex={word === Math.min(stop, words.length - 1) ? 0 : -1} aria-expanded={open === word}
            className={`py-1 rounded cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${open === word ? 'bg-blue-100 dark:bg-blue-900/50' : 'hover:bg-slate-100 dark:hover:bg-slate-700/60'} ${mine ? `font-semibold ${state?.right ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'}` : kept ? 'underline decoration-dotted decoration-blue-400 dark:decoration-blue-500 decoration-2 underline-offset-4' : ''}`}>{part}</span>;
    };
    const shown = open === undefined ? undefined : words[open], bare = shown && asKeyword(shown, language);
    const status = shown && (shown.asked ? 'saved' : keywordStatus(lookupOf(shown, language), language));
    const keptId = shown && !shown.asked && savedFrom(lookupOf(shown, language), language, text);
    // 存过动词 essen，再存「Essen」会被当成同一个词，什么也存不进去：这时连冠词一起存
    const keyword = shown && !status && keywordStatus(bare!.word, language) ? { word: shown.base, meaning: shown.cn } : bare;
    const forgotId = shown && oldId(shown), forgot = !!forgotId && look!.marks[forgotId];
    const translation = <button type="button" className={SMALL} aria-expanded={whole} onClick={() => setWhole(!whole)}>{whole ? '收起中文' : '看整句中文'}</button>;
    return (
        <div ref={rootRef} className="animate-slide-up">
            {words.length ? (
                <div ref={boxRef} tabIndex={-1} className="rounded-lg -mx-1 px-1 cursor-pointer outline-none" onKeyDown={onKeyDown}
                    onClick={(event) => { const found = (event.target as HTMLElement).closest<HTMLElement>('[data-word]'); if (found) toggle(Number(found.dataset.word)); else setWhole(!whole); }}>
                    <span lang={language} className="text-lg leading-relaxed text-slate-800 dark:text-slate-100 wrap-anywhere">{pieces.map(render)}</span>
                    {state?.right && <span className="sr-only">（填对了）</span>}
                </div>
            ) : (
                // 没有释义的一句（以前写的）：点哪里都给整句中文
                <div ref={boxRef} tabIndex={-1} className="outline-none">
                    <button type="button" className="block w-full text-left rounded-lg -mx-1 px-1 hover:bg-slate-50 dark:hover:bg-slate-700/40 focus-visible:ring-2 focus-visible:ring-blue-400 outline-none" aria-expanded={whole} onClick={() => setWhole(!whole)}>
                        <span lang={language} className="text-lg leading-relaxed text-slate-800 dark:text-slate-100 wrap-anywhere">{pieces.map(render)}</span>
                    </button>
                </div>
            )}
            {state?.note && <div role="status" className="text-sm text-slate-500 dark:text-slate-400 break-words">{state.note}</div>}
            {shown && keyword && (
                <div role="group" aria-label={shown.base} data-meaning="" className="mt-1 mb-1 px-3 py-1 rounded-xl bg-slate-100 dark:bg-slate-900/60 scroll-mb-4"
                    onKeyDown={(event) => { if (event.key !== 'Escape') return; event.preventDefault(); wordAt(open)?.focus({ preventScroll: true }); onOpen(undefined); }}>
                    <div className="flex items-center gap-1 min-h-11">
                        <div role="status" className="flex-1 min-w-0 py-1 wrap-anywhere"><span lang={language} className="font-semibold text-slate-800 dark:text-slate-100">{shown.base}</span><span className="ml-2 text-slate-600 dark:text-slate-300">{shown.cn}</span></div>
                        <SpeakButton id={`story-${id}-${open}-word`} text={bare!.word} language={language} kind="word" label={`朗读 ${bare!.word}`} {...speech} />
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 -mx-2">
                        {shown.small ? null : status ? <>
                            <span className="px-2 text-sm text-slate-500 dark:text-slate-400">{forgot ? '学过的词，会早点再考你' : status === 'pending' ? '已加入，待同步' : keptId ? '已存进生词本' : '已在生词本'}</span>
                            {forgot && <button type="button" className={SMALL} onClick={() => { wordAt(open)?.focus({ preventScroll: true }); look!.mark(forgotId, false); }}>其实记得</button>}
                            {keptId && <button type="button" className={SMALL} onClick={() => { wordAt(open)?.focus({ preventScroll: true }); removeWord(keptId); }}>移出</button>}
                        </>
                            : <button type="button" disabled={savingKeywords.includes(keyword.word)} className="min-h-11 px-2 rounded-lg text-sm font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 disabled:opacity-50 transition-all" onClick={() => {
                                // 存好以后按钮就没了，焦点回到这个词上
                                wordAt(open)?.focus({ preventScroll: true });
                                saveWord(keyword, { language, sentence: text, sentenceCn: cn });
                            }}>存进生词本</button>}
                        {translation}
                    </div>
                </div>
            )}
            {whole && (
                <div className="flex items-start gap-1 text-sm text-slate-500 dark:text-slate-400">
                    <span className="flex-1 min-w-0 py-1 break-words">{cn}</span>
                    {/* 读出来就是答案 */}
                    {!asking && <span className="-my-1"><SpeakButton id={`story-${id}`} text={text} language={language} kind="sentence" label="朗读这句" {...speech} /></span>}
                </div>
            )}
        </div>
    );
}

/** 故事正文，一句一行。 */
function StoryText({ id, content, count, gaps, solved, solvedRef, preparing, look, ...rest }: StoryTextProps) {
    // 只开着一个词：看下一个时前一个自己收起来
    const [open, setOpen] = useState<{ sentence: number; word: number }>();
    // 填好一个空就往下讲了，前面点开的收起来；释义刚补上时也收起来，第几个词已经变了
    const glossed = !!content.gloss, [before, setBefore] = useState({ solved, glossed });
    if (before.solved !== solved || before.glossed !== glossed) { setBefore({ solved, glossed }); setOpen(undefined); }
    const secret = gaps && [...gaps.values()].find(({ right }) => right === undefined)?.gap.word;
    // 上面开着的那条收起来，下面的字会往上跳：刚点的词留在手指下面，它的意思也要整个看得见
    const boxRef = useRef<HTMLDivElement>(null), tapped = useRef<{ element: Element; top: number } | null>(null);
    useLayoutEffect(() => {
        const held = tapped.current;
        tapped.current = null;
        if (!held?.element.isConnected) return;
        // 有的浏览器自己也会补偿上方内容的变化，两边都补就过头了
        const page = document.documentElement;
        page.style.overflowAnchor = 'none';
        requestAnimationFrame(() => requestAnimationFrame(() => { page.style.overflowAnchor = ''; }));
        const moved = held.element.getBoundingClientRect().top - held.top;
        if (Math.abs(moved) > 0.5) window.scrollBy({ top: moved, behavior: 'instant' });
        boxRef.current?.querySelector('[data-meaning]')?.scrollIntoView?.({ block: 'nearest' });
    }, [open]);
    return (
        <div ref={boxRef} className="space-y-2.5">
            <p className="text-sm text-slate-500 dark:text-slate-400">{glossed ? <>不认识的<span className="mx-0.5 px-1 py-0.5 rounded bg-blue-100 dark:bg-blue-900/50 text-slate-700 dark:text-slate-200">词</span>点一下，看意思，也能存进生词本。</>
                : preparing ? '点一句话看中文。逐个词的意思正在准备，好了就能点。' : '点一句话看中文。'}</p>
            {content.sentences.slice(0, count).map(({ text, cn }, index) => (
                <Sentence key={index} id={`${id}-${index}`} text={text} cn={cn} gloss={content.gloss?.[index]} state={gaps?.get(index)} secret={secret} look={look}
                    boxRef={index === solved ? solvedRef : undefined}
                    open={open?.sentence === index ? open.word : undefined} onOpen={(word, element) => {
                        if (element) tapped.current = { element, top: element.getBoundingClientRect().top };
                        setOpen(word === undefined ? undefined : { sentence: index, word });
                    }}
                    {...rest} />
            ))}
        </div>
    );
}

export default memo(StoryText);
