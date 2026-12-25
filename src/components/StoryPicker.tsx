import { useState, memo } from 'react';
import type { StoryScript } from '../types';
import { STORY_SCRIPTS } from '../services/storyScripts';

interface StoryPickerProps {
    past: { key: string; title: string }[];
    /** 刚讲完的那个故事。 */
    ended?: string;
    /** 上次自己写的那句没写成。 */
    wishFailed: boolean;
    /** 正在读的故事讲到第几集，换掉之后不能接着看。 */
    reading?: { title: string; number: number };
    onChoose: (script: StoryScript) => void;
    onWish: (text: string) => void;
    onClose: () => void;
    closeLabel: string;
}
const SHOWN = 3;
const MAX_WISH = 200;

// 挑一个故事：内置的几个，或自己写一句想看的
function StoryPicker({ past, ended, wishFailed, reading, onChoose, onWish, onClose, closeLabel }: StoryPickerProps) {
    const [all, setAll] = useState(false);
    const [writing, setWriting] = useState(wishFailed);
    const [wish, setWish] = useState('');
    const seen = new Set(past.map(({ key }) => key));
    // 没看过的在前
    const scripts = [...STORY_SCRIPTS.filter(({ key }) => !seen.has(key)), ...STORY_SCRIPTS.filter(({ key }) => seen.has(key))];
    const shown = all ? scripts : scripts.slice(0, SHOWN);
    const link = 'min-h-11 px-2 -mx-2 rounded-lg text-sm text-slate-500 hover:text-slate-700 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-700 transition-all';
    return (
        <section aria-label="挑一个连载小故事" className="mb-6 p-4 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm">
            <h2 className="font-semibold text-slate-800 dark:text-slate-100">{ended ? `《${ended}》讲完了，下一个想看哪个？` : '每天一集小故事，想看哪个？'}</h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">用你存过的词写成，边读边填空，一分钟一集，第二天接着讲。</p>
            {reading && <p className="mt-1 text-sm text-amber-700 dark:text-amber-400">《{reading.title}》读到第 {reading.number} 集，换掉以后就不接着讲了。</p>}
            <ul className="mt-3 space-y-2">
                {shown.map((script) => (
                    <li key={script.key}>
                        <button type="button" className="w-full text-left px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-amber-400 dark:hover:border-amber-500 active:scale-[0.99] transition-all" onClick={() => onChoose(script)}>
                            <span className="font-medium text-slate-800 dark:text-slate-100">{script.title}</span>
                            {seen.has(script.key) && <span className="ml-2 text-xs text-slate-400 dark:text-slate-500">看过</span>}
                            <span className="block mt-0.5 text-sm leading-relaxed text-slate-500 dark:text-slate-400">{script.tease}</span>
                        </button>
                    </li>
                ))}
            </ul>
            {writing && (
                <form className="mt-3" onSubmit={(event) => { event.preventDefault(); if (wish.trim()) onWish(wish.trim()); }}>
                    {wishFailed && <p role="alert" className="mb-2 text-sm text-red-600 dark:text-red-400">刚才那句没写成故事，换个说法再试一次。</p>}
                    <textarea rows={2} maxLength={MAX_WISH} value={wish} onChange={(event) => setWish(event.target.value)} aria-label="想看什么样的故事" placeholder="比如：一个机器人在柏林开面包店，谁也不知道"
                        className="w-full px-3 py-2 text-base rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-400 resize-none" />
                    <button type="submit" disabled={!wish.trim()} className="mt-2 px-4 py-2.5 rounded-xl bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 font-medium disabled:opacity-40 active:scale-95 transition-all">就讲这个</button>
                </form>
            )}
            <div className="mt-2 -mb-2 flex flex-wrap items-center gap-x-6">
                {!all && scripts.length > SHOWN && <button type="button" className={link} onClick={() => setAll(true)}>还有 {scripts.length - SHOWN} 个</button>}
                {!writing && <button type="button" className={link} onClick={() => setWriting(true)}>自己写一句</button>}
                <button type="button" className={`${link} ml-auto`} onClick={onClose}>{closeLabel}</button>
            </div>
        </section>
    );
}

export default memo(StoryPicker);
