import { useCallback, useEffect, useRef, useState } from 'react';

interface UseHomeSlotProps {
    /** 首页那个位置现在看得见。 */
    visible: boolean;
    /** 在哪个标签下。换了标签就重新决定。 */
    place: string;
    /** 小故事有要说的：挑一个、正在写、今天的一集。 */
    hasStory: boolean;
    /** 有一集今天没读的。 */
    hasEpisode: boolean;
    /** 有一道题可以问。 */
    hasQuestion: boolean;
    /** 题已经动过：开始写了、点了不认识的，或翻开了答案。 */
    held: boolean;
}
interface HomeSlot {
    /** 今天这一集摊开来读，题先收起。 */
    storyOpen: boolean;
    /** 小故事放在题的上面。 */
    storyFirst: boolean;
    openStory: () => void;
}

/** 首页上故事和题怎么摆。没读的故事优先；题已经摆出来以后故事才写好或才从云端读到的，
 *  不把题换掉也不把它往下推，只在下面说一声，点了再打开。 */
export function useHomeSlot({ visible, place, hasStory, hasEpisode, hasQuestion, held }: UseHomeSlotProps): HomeSlot {
    /** 先摆出来的是哪一样。 */
    const [first, setFirst] = useState<'story' | 'question' | null>(null);
    /** 在没有故事可读的时候，题已经摆出来了。 */
    const [asking, setAsking] = useState(false);
    const [opened, setOpened] = useState(false);
    const decidedAt = useRef<string | null>(null);
    useEffect(() => {
        // 离开再回来、或换了标签时重新决定：在别的标签下只出题，不能因此把故事收起来
        const fresh = decidedAt.current !== place;
        decidedAt.current = visible ? place : null;
        if (!visible) { setFirst(null); setAsking(false); return; }
        const now = hasStory ? 'story' : hasQuestion ? 'question' : null;
        setFirst((before) => fresh ? now : before ?? now);
        setAsking((before) => (hasQuestion && !hasEpisode) || (!fresh && before));
    }, [visible, place, hasStory, hasEpisode, hasQuestion]);
    useEffect(() => { if (!hasEpisode) setOpened(false); }, [hasEpisode]);
    const openStory = useCallback(() => setOpened(true), []);
    return { storyOpen: hasEpisode && (opened || (!asking && !held)), storyFirst: first !== 'question', openStory };
}
