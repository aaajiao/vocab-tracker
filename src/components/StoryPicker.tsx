import { useEffect, useRef, useState, memo } from 'react';
import type { StoryScript } from '../types';

interface StoryPickerProps {
    /** 看过的。 */
    past: { key: string; title: string }[];
    /** 一打开就是「自己写一句」。 */
    writeOwn?: boolean;
    /** 上次自己写的那句没写成。 */
    wishFailed: boolean;
    /** 正在读的故事讲到第几集（0 是还没开始读，tomorrow 是明天才开讲），换掉之后不能接着看。点它等于不换，不会从头再来。 */
    reading?: { key: string; title: string; number: number; tomorrow?: boolean };
    /** 上次写了一半的，或没写成的那句。 */
    draft: string;
    /** 卡片收起时把写了一半的交出去：去查个词再回来还在。 */
    onDraft: (text: string) => void;
    onChoose: (script: StoryScript) => void;
    onWish: (text: string) => void;
    /** 不换了。手上没有正在读的故事时没有别的可看，卡片不能关。 */
    onClose?: () => void;
}
const SHOWN = 3;
/** 点一下「还有几个」再列出这么多：三十几个一次全摊开，「自己写一句」就找不到了。 */
const MORE = 8;
const MAX_WISH = 200;

// 挑一个故事：内置的几个，或自己写一句想看的
function StoryPicker({ past, writeOwn = false, wishFailed, reading, draft, onDraft, onChoose, onWish, onClose }: StoryPickerProps) {
    const [count, setCount] = useState(SHOWN);
    const [writing, setWriting] = useState(writeOwn || wishFailed || !!draft);
    const [wish, setWish] = useState(draft);
    const latest = useRef(wish);
    latest.current = wish;
    useEffect(() => () => onDraft(latest.current.trim()), [onDraft]);
    // 点了「自己写一句」「还有几个」之后，按钮就没了：焦点交给刚出现的
    const fieldRef = useRef<HTMLTextAreaElement>(null), listRef = useRef<HTMLUListElement>(null), opened = useRef<'field' | 'list' | null>(writeOwn ? 'field' : null);
    useEffect(() => {
        if (opened.current === 'field') fieldRef.current?.focus();
        if (opened.current === 'list') listRef.current?.querySelectorAll('button')[count - MORE]?.focus();
        opened.current = null;
    }, [writing, count]);
    // 剧本都是长长的文字，用到时才读进来
    const [library, setLibrary] = useState<readonly StoryScript[]>();
    useEffect(() => { let open = true; import('../services/storyScripts').then(({ STORY_SCRIPTS }) => { if (open) setLibrary(STORY_SCRIPTS); }, () => { if (open) setLibrary([]); }); return () => { open = false; }; }, []);
    const seen = new Set([...past.map(({ key }) => key), ...(reading ? [reading.key] : [])]);
    // 没看过的在前
    const scripts = library ? [...library.filter(({ key }) => !seen.has(key)), ...library.filter(({ key }) => seen.has(key))] : [];
    const shown = scripts.slice(0, count);
    const link = 'min-h-11 px-2 -mx-2 rounded-lg text-sm text-slate-500 hover:text-slate-700 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-700 transition-all';
    return (
        <section aria-label="挑一个连载小故事" className="p-4 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm">
            <h2 className="font-semibold text-slate-800 dark:text-slate-100">每天一集小故事，想看哪个？</h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">用你存过的词写成，边读边填空。每天一集，讲完了接着讲下一个。</p>
            {reading && (reading.number > 0 || !reading.key) && <p className="mt-1 text-sm text-amber-700 dark:text-amber-400">《{reading.title}》{reading.number > 0 ? `读到第 ${reading.number} 集，换掉以后就不接着讲了` : '是照你写的那句编的，换掉以后就找不回来了'}。</p>}
            {library?.length === 0 && <p role="status" className="mt-3 text-sm text-slate-500 dark:text-slate-400">暂时读不到故事列表，刷新一下再试。</p>}
            <ul ref={listRef} className="mt-3 space-y-2">
                {shown.map((script) => (
                    <li key={script.key}>
                        <button type="button" className="w-full text-left px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-amber-400 dark:hover:border-amber-500 active:scale-[0.99] transition-all" onClick={() => reading?.key === script.key ? onClose?.() : onChoose(script)}>
                            <span className="font-medium text-slate-800 dark:text-slate-100">{script.title}</span>
                            {seen.has(script.key) && <span className="ml-2 text-xs text-slate-400 dark:text-slate-500">{reading?.key !== script.key ? '看过' : reading.tomorrow ? '明天开讲' : '正在读'}</span>}
                            <span className="block mt-0.5 text-sm leading-relaxed text-slate-500 dark:text-slate-400">{script.tease}</span>
                        </button>
                    </li>
                ))}
            </ul>
            {writing && (
                <form className="mt-3" onSubmit={(event) => { event.preventDefault(); if (wish.trim()) onWish(wish.trim()); }}>
                    {wishFailed && <p role="alert" className="mb-2 text-sm text-red-600 dark:text-red-400">刚才那句没写成故事，换个说法再试一次。</p>}
                    <textarea ref={fieldRef} rows={2} maxLength={MAX_WISH} value={wish} onChange={(event) => setWish(event.target.value)} aria-label="想看什么样的故事" placeholder="比如：一个机器人在柏林开面包店，谁也不知道"
                        className="w-full px-3 py-2 text-base rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-400 resize-none" />
                    <button type="submit" disabled={!wish.trim()} className="mt-2 px-4 py-2.5 rounded-xl bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 font-medium disabled:opacity-40 active:scale-95 transition-all">就讲这个</button>
                </form>
            )}
            <div className="mt-2 -mb-2 flex flex-wrap items-center gap-x-6">
                {scripts.length > count && <button type="button" className={link} onClick={() => { opened.current = 'list'; setCount(count + MORE); }}>还有 {scripts.length - count} 个</button>}
                {!writing && <button type="button" className={link} onClick={() => { opened.current = 'field'; setWriting(true); }}>自己写一句</button>}
                {onClose && <button type="button" className={`${link} ml-auto`} onClick={onClose}>不换了</button>}
            </div>
        </section>
    );
}

export default memo(StoryPicker);
