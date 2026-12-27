import { useEffect, useMemo, useState, memo } from 'react';
import type { StoryScript } from '../types';
import { nextLines } from '../services/story';

interface StoryNextProps {
    /** 正在讲的：剧本的名字，还剩几集没读。 */
    current: { key: string; title: string; left: number };
    /** 看过的。 */
    past: { key: string }[];
    /** 点了哪一句。 */
    picked: string | null;
    onPick: (key: string) => void;
}

// 快讲完时的三句话：点哪一句，讲完就接着讲哪个。讲完之前随时能改
function StoryNext({ current, past, picked, onPick }: StoryNextProps) {
    // 剧本都是长长的文字，用到时才读进来
    const [library, setLibrary] = useState<readonly StoryScript[]>();
    useEffect(() => { let open = true; import('../services/storyScripts').then(({ STORY_SCRIPTS }) => { if (open) setLibrary(STORY_SCRIPTS); }, () => { /* 不挑也会接着讲 */ }); return () => { open = false; }; }, []);
    const lines = useMemo(() => library ? nextLines(library, current.key, past) : [], [library, current.key, past]);
    if (!lines.length) return null;
    const chosen = lines.find(({ key }) => key === picked);
    return (
        <section aria-label="接下来讲哪个" className="p-4 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm">
            <h2 className="font-semibold text-slate-800 dark:text-slate-100">《{current.title}》{current.left > 1 ? `还有 ${current.left} 集` : '只剩最后一集'}，接下来想看哪个？</h2>
            <ul className="mt-3 space-y-2">
                {lines.map(({ key, title, tease }) => (
                    <li key={key}>
                        <button type="button" aria-pressed={key === chosen?.key} onClick={() => onPick(key)}
                            className={`w-full text-left px-3 py-2.5 rounded-xl border active:scale-[0.99] transition-all ${key === chosen?.key ? 'border-amber-400 dark:border-amber-500 bg-amber-50 dark:bg-amber-900/20' : 'border-slate-200 dark:border-slate-700 hover:border-amber-400 dark:hover:border-amber-500'}`}>
                            <span className="font-medium text-slate-800 dark:text-slate-100">{title}</span>
                            <span className="block mt-0.5 text-sm leading-relaxed text-slate-500 dark:text-slate-400">{tease}</span>
                        </button>
                    </li>
                ))}
            </ul>
            <p role="status" className="mt-3 text-sm text-slate-500 dark:text-slate-400">{chosen ? `好，讲完就接着讲《${chosen.title}》。在那之前随时能改。` : '点一句，讲完就接着讲它。不点也行，到时候会自己挑一个。'}</p>
        </section>
    );
}

export default memo(StoryNext);
