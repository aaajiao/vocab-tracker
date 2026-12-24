import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EditDialog, { type EditTarget } from './EditDialog';
import type { SavedSentence, Word } from '../types';

const ai = vi.hoisted(() => ({ word: vi.fn(), sentence: vi.fn() }));
vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('../services/openai', () => ({ getAIContent: ai.word, detectAndAnalyze: ai.sentence }));

const word: Word = { id: 'a', word: 'Riß', meaning: '裂缝', language: 'de', example: 'Die Wand hat eine Riss.', exampleCn: '墙上有条缝。', category: 'daily', date: '2026-09-23', timestamp: 1, etymology: '编出来的来源' };
const sibling: Word = { ...word, id: 'b', word: 'Wand' };
const sentence: SavedSentence = { id: 's', sentence: word.example, sentence_cn: word.exampleCn, language: 'de', scene: null, source_type: 'input', source_words: [], keywords: [{ word: 'Riss', meaning: '裂缝' }, { word: 'Wand', meaning: '墙' }], grammar: [{ point: '编的', explanation: '不存在' }], created_at: '2026-09-01T00:00:00Z' };

describe('编辑框', () => {
    let host: HTMLDivElement, root: Root;
    const save = vi.fn(), close = vi.fn();
    beforeEach(() => {
        vi.clearAllMocks(); save.mockResolvedValue(null);
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    });
    afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
    const open = async (target: EditTarget, extra: Partial<Parameters<typeof EditDialog>[0]> = {}) => { await act(async () => root.render(<EditDialog target={target} words={[word, sibling]} sentences={[sentence]} apiKey="" isOnline onSave={save} onClose={close} {...extra} />)); };
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
    const field = (label: string) => {
        const named = dialog().querySelector<HTMLInputElement>(`[aria-label="${label}"]`); if (named) return named;
        const tag = Array.from(dialog().querySelectorAll('label')).find(item => item.textContent!.startsWith(label))!;
        return (tag.htmlFor ? document.getElementById(tag.htmlFor) : tag.querySelector('input')) as HTMLInputElement;
    };
    const type = async (label: string, value: string) => { const element = field(label); await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })); }); };
    const button = (text: string) => Array.from(dialog().querySelectorAll('button')).find(item => (item.getAttribute('aria-label') || item.textContent!.trim()) === text)!;
    const click = async (text: string) => { await act(async () => button(text).click()); };

    it('没有改动时不能保存，直接关掉也不追问；改过再关先确认', async () => {
        const confirm = vi.fn().mockReturnValue(false); vi.stubGlobal('confirm', confirm);
        await open({ kind: 'word', word }); expect(button('保存').disabled).toBe(true);
        await click('取消'); expect(close).toHaveBeenCalledTimes(1); expect(confirm).not.toHaveBeenCalled();
        await type('释义', '裂口'); await click('取消'); expect(confirm).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(1);
        await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); }); expect(close).toHaveBeenCalledTimes(1);
        confirm.mockReturnValue(true); await click('关闭编辑单词'); expect(close).toHaveBeenCalledTimes(2);
    });
    it('只交出改过的字段；单词和释义不能留空', async () => {
        await open({ kind: 'word', word }); await type('单词', ' '); expect(dialog().textContent).toContain('单词不能为空'); expect(button('保存').disabled).toBe(true);
        await type('单词', 'Riss'); await type('词源', ''); await click('不分类'); await click('保存');
        expect(save).toHaveBeenCalledWith([{ kind: 'word', record: word, body: { word: 'Riss', category: '', etymology: '' } }]);
    });
    it('同一句例句在别处也有：改正时默认一起改，换成另一句时默认不动，都可以自己选', async () => {
        await open({ kind: 'word', word }); await type('例句', 'Die Wand hat einen Riss.');
        expect(dialog().textContent).toContain('另外 1 个词、收藏的 1 句里有同样的内容，一起改');
        await click('保存'); expect(save.mock.lastCall![0].map((edit: { record: { id: string } }) => edit.record.id)).toEqual(['a', 'b', 's']);
        await type('例句', 'Ich sehe gestern etwas anderes hier.'); await click('保存'); expect(save.mock.lastCall![0]).toHaveLength(1);
        await act(async () => field('另外').click()); await click('保存'); expect(save.mock.lastCall![0]).toHaveLength(3);
    });
    it('没有改成时说明原因，填写的内容还在', async () => {
        save.mockResolvedValueOnce('生词本里已经有「Riss」了').mockRejectedValueOnce(new Error('disk'));
        await open({ kind: 'word', word }); await type('单词', 'Riss'); await click('保存');
        expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('已经有「Riss」'); expect(field('单词').value).toBe('Riss'); expect(button('保存').disabled).toBe(false);
        await click('保存'); expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('内容还在这里');
    });
    it('编辑期间列表刷新，不会冲掉正在写的内容，也不会把没碰过的字段改回去', async () => {
        await open({ kind: 'word', word }); await type('释义', '裂口');
        const newer = { ...word, etymology: '别的设备刚改的' }; await open({ kind: 'word', word: newer }, { words: [newer, sibling] });
        expect(field('释义').value).toBe('裂口'); await click('保存'); expect(save.mock.lastCall![0][0].body).toEqual({ meaning: '裂口' });
    });
    it('AI 只填进表单，不动已有例句；改正的写法由用户决定', async () => {
        await open({ kind: 'word', word }); expect(button('重新填释义和词源')).toBeUndefined();
        ai.word.mockResolvedValue({ corrected: 'Riss', translation: '裂缝；裂痕', example: 'AI 的例句', exampleCn: 'x', category: 'professional', etymology: '来自 reißen' });
        await open({ kind: 'word', word }, { apiKey: 'sk' }); await click('重新填释义和词源');
        expect(ai.word).toHaveBeenCalledWith('Riß', 'de', 'sk', expect.any(Function)); expect(save).not.toHaveBeenCalled();
        expect([field('单词').value, field('释义').value, field('例句').value, field('词源').value]).toEqual(['Riß', '裂缝；裂痕', word.example, '来自 reißen']);
        await click('用这个写法'); expect(field('单词').value).toBe('Riss'); expect(dialog().textContent).not.toContain('AI 觉得');
        await click('保存'); expect(save.mock.lastCall![0][0].body).toEqual({ word: 'Riss', meaning: '裂缝；裂痕', etymology: '来自 reißen' });
        // 没有可靠词源时留着原来的并说明；接着自己改写法，之前的建议就不再出现
        ai.word.mockResolvedValue({ corrected: 'Riß', translation: '裂痕', example: '', exampleCn: '', category: 'daily', etymology: '' }); await click('重新填释义和词源');
        expect(field('词源').value).toBe('来自 reißen'); expect(dialog().textContent).toContain('没有可靠的词源'); expect(dialog().textContent).toContain('AI 觉得');
        await type('单词', 'Rissig'); expect(dialog().textContent).not.toContain('AI 觉得');
    });
    it('输入法里的 Escape、从输入框拖选到外面松手，都不会关掉编辑框', async () => {
        await open({ kind: 'word', word }); const backdrop = dialog().parentElement!;
        const press = async (element: Element, type: string) => { await act(async () => { element.dispatchEvent(new Event(type, { bubbles: true })); }); };
        const composing = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }); Object.defineProperty(composing, 'isComposing', { value: true });
        await act(async () => { document.dispatchEvent(composing); }); await press(field('例句'), 'pointerdown'); await press(backdrop, 'click'); expect(close).not.toHaveBeenCalled();
        await press(backdrop, 'pointerdown'); await press(backdrop, 'click'); expect(close).toHaveBeenCalledTimes(1);
    });
    it('AI 没有给出结果时保持原样并说明', async () => {
        ai.word.mockImplementation(async (_word: string, _language: string, _key: string, onError: (message: string) => void) => { onError('额度用完了'); return null; });
        await open({ kind: 'word', word }, { apiKey: 'sk' }); await click('重新填释义和词源');
        expect(dialog().querySelector('[role="alert"]')!.textContent).toBe('额度用完了'); expect(field('释义').value).toBe('裂缝');
        ai.sentence.mockResolvedValue({ inputType: 'word' }); await act(async () => root.render(null)); await open({ kind: 'sentence', sentence }, { apiKey: 'sk' });
        await click('重新解析这句'); expect(dialog().textContent).toContain('没有把它当成一句话'); expect(field('中文翻译').value).toBe('墙上有条缝。');
    });
    it('句子：改原文，删掉错的语法点，清空的重点词一起去掉', async () => {
        await open({ kind: 'sentence', sentence }); await type('原句', 'Die Wand hat einen Riss.'); await click('删掉语法点 编的');
        await type('重点词 2', ''); expect(dialog().textContent).toContain('重点词和它的意思都要填'); expect(button('保存').disabled).toBe(true);
        await type('重点词 2 的意思', ''); await click('保存');
        expect(save.mock.lastCall![0][0].body).toEqual({ sentence: 'Die Wand hat einen Riss.', sentence_cn: sentence.sentence_cn, keywords: [{ word: 'Riss', meaning: '裂缝' }], source_words: ['Riss'], grammar: [] });
        expect(save.mock.lastCall![0]).toHaveLength(3);
    });
    it('重新解析句子：单词例句只更新译文，自己输入的句子连重点词和语法点一起更新', async () => {
        ai.sentence.mockResolvedValue({ inputType: 'sentence', translation: '墙上有一条裂缝。', keywords: [{ word: 'der Riss', meaning: '裂缝' }], grammar: [] });
        await open({ kind: 'sentence', sentence: { ...sentence, source_type: 'word', keywords: [], grammar: [] } }, { apiKey: 'sk' }); await click('重新解析这句');
        expect(field('中文翻译').value).toBe('墙上有一条裂缝。'); expect(dialog().textContent).not.toContain('重点词');
        await act(async () => root.render(null)); await open({ kind: 'sentence', sentence }, { apiKey: 'sk' }); await click('重新解析这句');
        expect(field('重点词 1').value).toBe('der Riss'); expect(dialog().textContent).not.toContain('语法点');
    });
});
