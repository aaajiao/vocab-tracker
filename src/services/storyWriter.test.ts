import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Word } from '../types';
import { checkEpisode, writeEpisode, writeScript, type EpisodeDraft } from './storyWriter';
import { STORY_SCRIPTS } from './storyScripts';

const word = (id: string, name: string, meaning: string): Word => ({ id, word: name, meaning, language: 'de', example: '', exampleCn: '', category: '', date: '2026-01-01', timestamp: 0 });
const request = { script: STORY_SCRIPTS[0], number: 2, language: 'de' as const, last: [{ text: 'Eins.', cn: '上一集的末句。' }], offered: [word('a', 'anklopfen', '敲门'), word('b', 'zuverlässig', '可靠的')] };
const draft: EpisodeDraft = { title: '敲门', sentences: [{ text: 'Es ist neun.', cn: '九点了。' }, { text: 'Er klopft leise an.', cn: '他轻轻敲门。' }, { text: 'Milo ist zuverlässig.', cn: '米洛很守时。' }],
    gaps: [{ word: 'anklopfen', sentence: 1, parts: ['klopft', 'an'], cn: '敲门' }, { word: 'zuverlässig', sentence: 2, parts: ['zuverlässig'], cn: '守时' }] };
const reply = (...answers: unknown[]) => {
    const send = vi.spyOn(globalThis, 'fetch');
    for (const answer of answers) send.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), { status: 200 }));
    return { send, prompt: (index = 0) => JSON.parse(String(send.mock.calls[index][1]!.body)).messages[1].content as string };
};
afterEach(() => { vi.restoreAllMocks(); });

describe('写一集', () => {
    it('读出句子和空，去掉汉字中间多出来的空格；给出的词、前情和上集末句都在提示词里', async () => {
        const { send, prompt } = reply({ title: '敲门', sentences: [{ text: 'Es ist neun.', cn: '九点 了。' }, { text: 'Er klopft an.', cn: '他敲 Milo 的门。' }], gaps: [{ word: 'anklopfen', sentence: 2, text: ['klopft', 'an'], cn: '敲门' }, { word: 'zuverlässig', sentence: '?', text: 'x' }, { word: '', sentence: 1, text: 'neun' }] });
        expect(await writeEpisode(request, 'sk-test')).toEqual({ title: '敲门', sentences: [{ text: 'Es ist neun.', cn: '九点了。' }, { text: 'Er klopft an.', cn: '他敲 Milo 的门。' }], gaps: [{ word: 'anklopfen', sentence: 1, parts: ['klopft', 'an'], cn: '敲门' }] });
        for (const part of ['zuverlässig = 可靠的', '上一集的末句。', STORY_SCRIPTS[0].beats[0], `THIS EPISODE: ${STORY_SCRIPTS[0].beats[1]}`]) expect(prompt()).toContain(part);
        expect(prompt()).not.toContain(STORY_SCRIPTS[0].beats[2]);
        // 思考也算在里面，默认的上限有时不够用，整集就白写了
        expect(JSON.parse(String(send.mock.calls[0][1]!.body)).max_completion_tokens).toBe(16_384);
    });
    it('有一句读不出来就整集不要，免得空对错句子', async () => {
        reply({ title: '', sentences: [{ text: 'Es ist neun.', cn: '九点了。' }, { text: 'Er klopft an.' }], gaps: [] });
        expect(await writeEpisode(request, 'sk-test')).toBeNull();
    });
    it('词名多抄了释义也认得，存成词库里的写法；没给过的词不要；标题里的引号留着', async () => {
        const sentences = [{ text: 'Es ist neun.', cn: '九点了。' }, { text: 'Er klopft an.', cn: '他敲门。' }];
        reply({ title: '《“九点”见》', sentences, gaps: [{ word: 'Anklopfen = 敲门', sentence: 2, text: ['klopft', 'an'], cn: '敲门' }, { word: 'neun', sentence: 1, text: ['neun'], cn: '九' }] });
        expect(await writeEpisode(request, 'sk-test')).toMatchObject({ title: '“九点”见', gaps: [{ word: 'anklopfen' }] });
        // 编号数错了一句，照句子里真有的来；哪句都没有的留给后面核对
        vi.restoreAllMocks(); reply({ title: 'x', sentences, gaps: [{ word: 'anklopfen', sentence: 1, text: ['klopft', 'an'], cn: '敲门' }, { word: 'zuverlässig', sentence: 2, text: ['zuverlässig'], cn: '可靠' }] });
        expect((await writeEpisode(request, 'sk-test'))!.gaps.map(({ sentence }) => sentence)).toEqual([1, 1]);
        for (const [title, kept] of [['“九点”和“十点”', '“九点”和“十点”'], ['「回家」', '回家'], ['《》', '《》']]) { vi.restoreAllMocks(); reply({ title, sentences, gaps: [] }); expect((await writeEpisode(request, 'sk-test'))!.title).toBe(kept); }
    });
});

describe('校对一集', () => {
    it('改好有错的句子，编号不存在的不理会；没写新译文时留用原来的', async () => {
        const { prompt } = reply({ words: [], defects: [{ sentence: 1, text: 'Es ist neun Uhr.', cn: '' }, { sentence: 9, text: 'Fremd.', cn: '多余。' }, { sentence: 3, text: '', cn: '米洛很可靠。' }] });
        const checked = await checkEpisode(request, draft, 'sk-test');
        expect(checked!.sentences).toEqual([{ text: 'Es ist neun Uhr.', cn: '九点了。' }, draft.sentences[1], { text: 'Milo ist zuverlässig.', cn: '米洛很可靠。' }]);
        expect(checked!.gaps).toEqual(draft.gaps);
        expect(prompt()).toContain('zuverlässig (saved as: 可靠的): "zuverlässig" in sentence 3, hint 守时');
    });
    it('用得勉强的词不再拿来考，提示换成词典里有的意思', async () => {
        reply({ words: [{ word: 'anklopfen', ok: false, hint: '敲门' }, { word: 'zuverlässig', ok: true, hint: '可靠' }], defects: [] });
        expect((await checkEpisode(request, draft, 'sk-test'))!.gaps).toEqual([{ ...draft.gaps[1], cn: '可靠' }]);
    });
    it('评语里的词多抄了释义，照样对得上', async () => {
        reply({ words: [{ word: 'anklopfen (敲门)', ok: false, hint: '' }, { word: 'zuverlässig = 可靠的', ok: true, hint: '' }], defects: [] });
        expect((await checkEpisode(request, draft, 'sk-test'))!.gaps).toEqual([draft.gaps[1]]);
    });
    it('同一句报了两处时，两处都改上，照抄原文的那一半不冲掉前一处', async () => {
        reply({ words: [], defects: [{ sentence: 2, text: 'Er klopft leise an die Tür.', cn: '他轻轻敲门。' }, { sentence: 2, text: 'Er klopft leise an.', cn: '他轻声敲了敲门。' }] });
        expect((await checkEpisode(request, draft, 'sk-test'))!.sentences[1]).toEqual({ text: 'Er klopft leise an die Tür.', cn: '他轻声敲了敲门。' });
    });
    it('没有给出校对结果时不当作没有错', async () => {
        reply({ words: [] });
        expect(await checkEpisode(request, draft, 'sk-test')).toBeNull();
    });
});

describe('把一句话变成剧本', () => {
    const { key: _, ...plan } = STORY_SCRIPTS[1];
    it('写完再按读者的眼光改一次；改的那次没成时用第一稿', async () => {
        const { send, prompt } = reply(plan, { ...plan, title: '《改好的》' });
        expect(await writeScript('会说话的电梯', 'sk-test')).toEqual({ ...plan, key: '', title: '改好的' });
        expect(send).toHaveBeenCalledTimes(2); expect(prompt(0)).toContain('会说话的电梯'); expect(prompt(1)).toContain('会说话的电梯');
        vi.restoreAllMocks(); reply(plan, { ...plan, beats: plan.beats.slice(1) });
        expect(await writeScript('会说话的电梯', 'sk-test')).toMatchObject({ title: plan.title });
    });
    it('写第一稿的时候就不需要了，不再请求第二次', async () => {
        const { send } = reply(plan, plan); expect(await writeScript('会说话的电梯', 'sk-test', undefined, () => false)).toBeNull(); expect(send).toHaveBeenCalledOnce();
    });
    it('不足十集的不要；太长的截到云端收得下的长度', async () => {
        const { send } = reply({ ...plan, beats: plan.beats.slice(1) });
        expect(await writeScript('会说话的电梯', 'sk-test')).toBeNull(); expect(send).toHaveBeenCalledOnce();
        vi.restoreAllMocks(); reply({ ...plan, title: '长'.repeat(200), cast: Array.from({ length: 20 }, () => 'Milo') }, {});
        const script = await writeScript('会说话的电梯', 'sk-test'); expect(script!.title).toHaveLength(60); expect(script!.cast).toHaveLength(8);
    });
});
