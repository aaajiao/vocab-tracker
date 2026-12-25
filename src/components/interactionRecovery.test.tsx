import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import SettingsDialog from './SettingsDialog';
import UndoToast from './UndoToast';
import SettingsPanel from './SettingsPanel';
import type { Word } from '../types';
import { STORAGE_KEYS } from '../constants';
import { addPendingWord, getAllCachedWords, setCachedWords } from '../services/wordsCache';
import { enqueueReviewEvent } from '../services/reviewEventQueue';
import { discardMaterialOperation, getMaterialOperations } from '../services/materialQueue';
import { claimMaterial, failMaterial } from '../services/materialStore';

const request = vi.hoisted(() => vi.fn());
vi.mock('../services/learningApi', async original => ({ ...await original<typeof import('../services/learningApi')>(), learningRequest: request }));
vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('./CodexConnectionPanel', () => ({ default: () => null }));

const word: Word = { id: 'word-a', word: 'Haus', meaning: '房子', language: 'de', example: 'Das Haus ist groß.', exampleCn: '房子很大。', category: '', date: '2026-09-23', timestamp: 1 };

describe('interaction recovery and keyboard access', () => {
    let host: HTMLDivElement;
    let root: Root;
    beforeEach(() => {
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    });
    afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

    it('keeps the undo action visible after failure and awaits retry success', async () => {
        const onUndo = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        await act(async () => root.render(<UndoToast deletedItem={{ id: 'a', label: 'Haus', type: 'word', restore: async () => false }} onUndo={onUndo} onDismiss={() => {}} />));
        await act(async () => host.querySelector<HTMLButtonElement>('button')!.click());
        expect(host.textContent).toContain('恢复失败，请重试');
        const retry = Array.from(host.querySelectorAll('button')).find((item) => item.textContent === '重试撤销')!;
        await act(async () => retry.click());
        expect(onUndo).toHaveBeenCalledTimes(2);
        expect(host.textContent).toBe('');
    });

    it('traps drawer focus, closes on Escape, and restores the opening control and page scrolling', async () => {
        function Harness() {
            const [open, setOpen] = useState(false);
            return <><button onClick={() => setOpen(true)}>设置入口</button>{open && <SettingsDialog onClose={() => setOpen(false)}><input aria-label="测试设置" /><button>最后一个控件</button></SettingsDialog>}</>;
        }
        await act(async () => root.render(<Harness />));
        const trigger = host.querySelector('button')!; trigger.focus();
        await act(async () => trigger.click());
        const dialog = document.querySelector('[role="dialog"]')!;
        const buttons = dialog.querySelectorAll<HTMLButtonElement>('button');
        expect(document.activeElement).toBe(buttons[0]);
        expect(host.inert).toBe(true);
        expect(document.body.style.overflow).toBe('hidden');
        buttons[buttons.length - 1].focus();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        expect(document.activeElement).toBe(buttons[0]);
        await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(host.inert).toBe(false);
        expect(document.activeElement).toBe(trigger);
        expect(document.body.style.overflow).toBe('');
    });
});

describe('设置里的清理操作', () => {
    let host: HTMLDivElement;
    let root: Root;
    beforeEach(() => {
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        const storage = new Map<string, string>();
        vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
        host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    });
    afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
    const button = (text: string) => Array.from(host.querySelectorAll('button')).find((item) => item.textContent?.includes(text))!;

    it('清空密钥输入框等同于删除，清理缓存后立即重新读取', async () => {
        vi.stubGlobal('confirm', () => true);
        const synced = vi.fn(async (): Promise<boolean> => true); const setApiKey = vi.fn();
        await addPendingWord({ ...word, id: '11111111-1111-4111-8111-111111111111' }, 'user-a');
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-old');
        await act(async () => root.render(<SettingsPanel userId="user-a" apiKey="sk-old" setApiKey={setApiKey} onSyncRequested={synced} />));
        const input = host.querySelector<HTMLInputElement>('#openai-api-key')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(setApiKey).toHaveBeenLastCalledWith('');
        expect(localStorage.getItem(STORAGE_KEYS.API_KEY)).toBeNull();
        expect(localStorage.getItem(STORAGE_KEYS.API_KEY_DELETED)).toBe('true');
        await vi.waitFor(() => expect(button('清理已同步缓存').disabled).toBe(false));
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        await act(async () => button('清理已同步缓存').click());
        expect(synced).not.toHaveBeenCalled();
        online.mockReturnValue(true);
        await vi.waitFor(() => expect(button('清理已同步缓存').disabled).toBe(false));
        // 设备显示有网但连不上云端：什么都不清，也不说已经清理
        await setCachedWords([word], 'user-a');
        request.mockRejectedValueOnce(new Error('offline'));
        await act(async () => button('清理已同步缓存').click());
        await vi.waitFor(() => expect(host.textContent).toContain('没有清理'));
        expect(synced).not.toHaveBeenCalled(); expect(await getAllCachedWords('user-a')).toEqual(expect.arrayContaining([word]));
        const ready = () => vi.waitFor(() => expect(button('清理已同步缓存').disabled).toBe(false));
        request.mockResolvedValue({ data: [] }); await ready();
        await act(async () => button('清理已同步缓存').click());
        await vi.waitFor(() => expect(host.textContent).toContain('并从云端重新读取'));
        expect(synced).toHaveBeenCalledOnce();
        await setCachedWords([word], 'user-a'); await act(async () => { window.dispatchEvent(new Event('focus')); }); await ready(); synced.mockResolvedValueOnce(false);
        await act(async () => button('清理已同步缓存').click());
        await vi.waitFor(() => expect(host.textContent).toContain('没能从云端重新读取完整'));
        expect(host.textContent).not.toContain('已清理当前账号');
        // 当场就能再读一次；读成了，这条提示也收掉
        await ready(); synced.mockResolvedValueOnce(false); await act(async () => button('重新读取').click());
        await ready(); expect(host.textContent).toContain('没能从云端重新读取完整');
        await act(async () => button('重新读取').click());
        await vi.waitFor(() => expect(host.textContent).toContain('已从云端重新读取。'));
        expect(host.textContent).not.toContain('没能从云端重新读取完整');
        // 从别的按钮触发的读取成功了，提示也收掉；没读成的还留着
        await setCachedWords([word], 'user-a'); await act(async () => { window.dispatchEvent(new Event('focus')); }); await ready(); synced.mockResolvedValueOnce(false);
        await act(async () => button('清理已同步缓存').click()); await vi.waitFor(() => expect(host.textContent).toContain('没能从云端重新读取完整'));
        const refuse = async () => {
            await addPendingWord({ ...word, word: 'Baum', id: crypto.randomUUID() }, 'user-a');
            for (const op of await getMaterialOperations('user-a')) await failMaterial((await claimMaterial('user-a', op.id)) ?? op, '无法保存', true);
            await act(async () => { window.dispatchEvent(new Event('focus')); }); await vi.waitFor(() => expect(button('重试失败项目')).toBeDefined()); await ready();
        };
        await refuse(); synced.mockResolvedValueOnce(false); await act(async () => button('停止重试').click());
        await ready(); expect(host.textContent).toContain('没能从云端重新读取完整');
        await refuse(); await act(async () => button('重试失败项目').click());
        await vi.waitFor(() => expect(host.textContent).not.toContain('没能从云端重新读取完整'));
    });
    it('首页的复习题可以在设置里关掉', async () => {
        const change = vi.fn();
        const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;
        await act(async () => root.render(<SettingsPanel userId="user-b" apiKey="" setApiKey={() => {}} onHomeQuestionChange={change} />));
        expect(toggle().getAttribute('aria-checked')).toBe('true');
        await act(async () => toggle().click());
        expect(change).toHaveBeenCalledWith(false);
        await act(async () => root.render(<SettingsPanel userId="user-b" apiKey="" setApiKey={() => {}} homeQuestion={false} onHomeQuestionChange={change} />));
        expect(toggle().getAttribute('aria-checked')).toBe('false');
    });
    it('待同步的数量包含还没发出的复习作答', async () => {
        await enqueueReviewEvent('user-b', { id: crypto.randomUUID(), word_id: 'word-a', grade: 'known', source: 'web', practiced_at: '2026-09-23T10:00:00.000Z', timezone: 'UTC' });
        await addPendingWord({ ...word, id: crypto.randomUUID() }, 'user-b');
        await act(async () => root.render(<SettingsPanel userId="user-b" apiKey="" setApiKey={() => {}} />));
        await vi.waitFor(() => expect(host.textContent).toContain('待同步2 项'));
        expect(button('下载恢复备份')).toBeDefined();
        // 设置开着时后台同步完成，数量跟着更新
        await discardMaterialOperation('user-b', (await getMaterialOperations('user-b'))[0].id);
        await act(async () => root.render(<SettingsPanel userId="user-b" apiKey="" setApiKey={() => {}} revision="1/0/0/0" />));
        await vi.waitFor(() => expect(host.textContent).toContain('待同步1 项'));
    });
});
