import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHomeSlot } from './useHomeSlot';

type Props = Parameters<typeof useHomeSlot>[0];
const nothing: Props = { visible: true, place: 'all', hasStory: false, hasEpisode: false, hasQuestion: false, held: false };

describe('首页上故事和题怎么摆', () => {
    let root: Root, current: ReturnType<typeof useHomeSlot>;
    function Probe(props: Props) { current = useHomeSlot(props); return null; }
    const show = (props: Partial<Props>) => act(() => root.render(<Probe {...nothing} {...props} />));
    beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); root = createRoot(document.createElement('div')); });
    afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

    it('有没读的一集时先读故事', () => {
        show({}); show({ hasStory: true, hasEpisode: true, hasQuestion: true });
        expect(current).toMatchObject({ storyOpen: true, storyFirst: true });
    });
    it('题已经摆出来以后才写好的一集只在下面说一声，点了再打开', () => {
        show({ hasQuestion: true }); show({ hasQuestion: true, hasStory: true, hasEpisode: true });
        expect(current).toMatchObject({ storyOpen: false, storyFirst: false });
        act(() => current.openStory());
        expect(current).toMatchObject({ storyOpen: true, storyFirst: false });
        // 读完以后，明天那集不会因为今天点过就自己打开
        show({ hasQuestion: true, hasStory: true }); show({ hasQuestion: true, hasStory: true, hasEpisode: true });
        expect(current.storyOpen).toBe(false);
    });
    it('还没问别的时，故事从正在写变成写好，直接摊开', () => {
        show({ hasStory: true }); show({ hasStory: true, hasEpisode: true });
        expect(current).toMatchObject({ storyOpen: true, storyFirst: true });
    });
    it('题答到一半不打断', () => {
        show({ hasStory: true, hasEpisode: true, hasQuestion: true, held: true });
        expect(current.storyOpen).toBe(false);
    });
    it('离开首页再回来时重新决定', () => {
        show({ hasQuestion: true }); show({ hasQuestion: true, hasStory: true, hasEpisode: true });
        show({ visible: false, hasQuestion: true, hasStory: true, hasEpisode: true }); show({ hasQuestion: true, hasStory: true, hasEpisode: true });
        expect(current).toMatchObject({ storyOpen: true, storyFirst: true });
    });
    it('换了标签时也重新决定：别的标签下只出题，回来仍然先读故事', () => {
        const story = { hasStory: true, hasEpisode: true, hasQuestion: true };
        show({ hasQuestion: true }); show(story); expect(current).toMatchObject({ storyOpen: false, storyFirst: false });
        show({ ...story, place: 'saved', hasStory: false, hasEpisode: false }); expect(current.storyOpen).toBe(false);
        show(story); expect(current).toMatchObject({ storyOpen: true, storyFirst: true });
    });
});
