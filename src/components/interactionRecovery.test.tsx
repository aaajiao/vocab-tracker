import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import SettingsDialog from './SettingsDialog';
import UndoToast from './UndoToast';
import SettingsPanel from './SettingsPanel';
import type { Word } from '../types';
import { STORAGE_KEYS } from '../constants';
import { addPendingWord } from '../services/wordsCache';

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
        const synced = vi.fn(async () => {}); const setApiKey = vi.fn();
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
        await act(async () => button('清理已同步缓存').click());
        await vi.waitFor(() => expect(synced).toHaveBeenCalledOnce());
    });
});
