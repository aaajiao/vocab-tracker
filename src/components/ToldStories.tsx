import { useState, memo } from 'react';
import type { SaveWordProps } from './StoryText';
import StoryText from './StoryText';
import type { SpeechProps } from './SpeakButton';
import type { Story, StoryEpisode } from '../services/story';
import type { ToldTitle } from '../services/storyStore';

type TextProps = SpeechProps & SaveWordProps;
const BOX = 'rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800';
const SUMMARY = 'px-4 py-3 cursor-pointer text-sm text-slate-600 dark:text-slate-300';

/** 读过的几集，点开再看。 */
export function EpisodeList({ id, episodes, preparing, ...text }: TextProps & { id: string; episodes: StoryEpisode[]; preparing?: boolean }) {
    return (
        <ol className="space-y-2">
            {episodes.map(({ number, language, content }) => (
                <li key={number}>
                    <details className={BOX}>
                        <summary className={SUMMARY}>第 {number} 集：{content.title}</summary>
                        <div className="px-4 pb-3"><StoryText id={`${id}-${number}-again`} language={language} content={content} count={content.sentences.length} preparing={preparing} {...text} /></div>
                    </details>
                </li>
            ))}
        </ol>
    );
}

interface ToldStoriesProps extends TextProps {
    past: ToldTitle[];
    readTold: (id: string) => Promise<Story>;
}
// 以前讲过的故事：只列名字，点开才去云端取全文
function ToldStories({ past, readTold, ...text }: ToldStoriesProps) {
    const [opened, setOpened] = useState<Record<string, Story | 'loading' | 'failed'>>({});
    const [all, setAll] = useState(false);
    const listed = past.filter((entry): entry is ToldTitle & { id: string } => !!entry.id), shown = all ? listed : listed.slice(0, 5);
    if (!listed.length) return null;
    const open = (id: string) => {
        if (opened[id] && opened[id] !== 'failed') return;
        const set = (state: Story | 'loading' | 'failed') => setOpened((before) => ({ ...before, [id]: state }));
        set('loading');
        void readTold(id).then(set, () => set('failed'));
    };
    return <>
        <h2 className="pl-1 pt-3 pb-1 text-sm font-medium text-slate-600 dark:text-slate-300">讲过的故事</h2>
        <ul className="space-y-2">
            {shown.map(({ id, title, read }) => {
                const story = opened[id];
                return (
                    <li key={id}>
                        <details className={BOX} onToggle={(event) => { if (event.target === event.currentTarget && event.currentTarget.open) open(id); }}>
                            <summary className={SUMMARY}>《{title}》{read ? <span className="ml-1 text-slate-400 dark:text-slate-500">{read} 集</span> : null}</summary>
                            <div className="px-3 pb-3">
                                {typeof story === 'object' ? <EpisodeList id={id} episodes={story.episodes} {...text} />
                                    : <p role="status" className="px-1 text-sm text-slate-500 dark:text-slate-400">{story === 'failed' ? '暂时读不到，联网以后再点开看。' : '正在取…'}</p>}
                            </div>
                        </details>
                    </li>
                );
            })}
        </ul>
        {!all && listed.length > shown.length && <button type="button" className="min-h-11 px-2 rounded-lg text-sm text-slate-500 hover:text-slate-700 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-800 transition-all" onClick={() => setAll(true)}>还有 {listed.length - shown.length} 个</button>}
    </>;
}

export default memo(ToldStories);
