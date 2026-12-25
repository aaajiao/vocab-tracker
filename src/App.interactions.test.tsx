import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import type { HomeQuestion, ReviewSessionData, ReviewToday } from './hooks/useReview';
import type { StoryView } from './hooks/useStory';
import { STORY_SCRIPTS } from './services/storyScripts';
import type { SyncResult } from './services/syncQueue';
import type { Word } from './types';
import { STORAGE_KEYS } from './constants';

const mocks = vi.hoisted(() => ({ today: { mode: 'steady', practice: 0, triage: 0, repeats: 0, remaining: 0, minutes: 1, reviewed: 0, done: false, canPractiseMore: false, knownAlready: 0 } as ReviewToday, home: null as HomeQuestion | null, story: null as unknown as StoryView, gradeWord: vi.fn(async () => true), grade: vi.fn(async () => true), session: null as ReviewSessionData | null, addWord: vi.fn(), addWords: vi.fn(), saveSentence: vi.fn(), showToast: vi.fn(), detectAndAnalyze: vi.fn(), getAIContent: vi.fn(), syncNow: vi.fn(), syncComplete: (() => {}) as (result: SyncResult) => void, applyEdits: vi.fn(), generateVocabularyExpansion: vi.fn(), isOnline: true, pendingWordIds: new Set<string>(), pendingCount: 0, failedCount: 0, wordsLoading: false, syncing: false, savingId: null as string | null, words: [] as unknown[], user: { id: 'user-a', email: 'test@example.invalid' } }));
const stable = vi.hoisted(() => ({ noop: () => {}, refresh: async () => {}, reviewRefresh: vi.fn(async () => {}), getFiltered: () => [], getGrouped: () => ({}) }));
vi.mock('./supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('./hooks/useAuth', () => ({ useAuth: () => ({ user: mocks.user, loading: false, showPasswordUpdate: false, setShowPasswordUpdate: stable.noop, logout: stable.refresh }) }));
vi.mock('./hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: stable.noop }) }));
vi.mock('./hooks/useToast', () => ({ useToast: () => ({ toasts: [], showToast: mocks.showToast, dismissToast: stable.noop }) }));
vi.mock('./hooks/useWords', () => ({ useWords: () => ({ words: mocks.words, loading: mocks.wordsLoading, syncing: mocks.syncing, addWord: mocks.addWord, addWords: mocks.addWords, deleteWord: stable.refresh, updateWordExample: stable.refresh, restoreWord: stable.refresh, getFilteredWords: stable.getFiltered, getGroupedByDate: stable.getGrouped, stats: { total: mocks.words.length, en: mocks.words.length, de: 0, today: 0 }, refreshFromServer: stable.refresh, pendingWordIds: mocks.pendingWordIds }) }));
vi.mock('./hooks/useSentences', () => ({ useSentences: () => ({ savedSentences: [], savingId: mocks.savingId, saveSentence: mocks.saveSentence, unsaveSentence: stable.refresh, restoreSentence: stable.refresh, isSentenceSaved: () => false, getSavedSentenceId: () => null, refreshFromServer: stable.refresh }) }));
vi.mock('./hooks/useNetworkStatus', () => ({ useNetworkStatus: ({ onSyncComplete }: { onSyncComplete: typeof mocks.syncComplete }) => { mocks.syncComplete = onSyncComplete; return { isOnline: mocks.isOnline, pendingCount: mocks.pendingCount, failedCount: mocks.failedCount, isSyncing: false, syncNow: mocks.syncNow, refreshPendingCount: stable.refresh }; } }));
vi.mock('./hooks/useReview', () => ({ useReview: () => ({ loading: false, totalTracked: 0, today: mocks.today, session: mocks.session, currentGroup: mocks.session?.questions.slice(0, 1) ?? [], states: [], day: '2027-03-10', gradeWord: mocks.gradeWord, startSession: stable.noop, startExtraSession: stable.noop, endSession: stable.noop, gradeGroup: mocks.grade, home: mocks.home, holdHome: stable.noop, skipHome: stable.noop, quietHome: stable.noop, rejectSentence: stable.noop, refreshFromServer: stable.reviewRefresh, legacyPendingCount: 0, failedEventCount: 0 }) }));
vi.mock('./hooks/useStory', () => ({ useStory: () => mocks.story }));
vi.mock('./components/PracticeHistoryPanel', () => ({ default: () => <p>练习记录</p> }));
vi.mock('./components/SettingsPanel', () => ({ default: ({ setApiKey }: { setApiKey: (key: string) => void }) => <p>设置内容<button onClick={() => setApiKey('sk-new')}>更换密钥</button></p> }));
vi.mock('./services/materialEdit', async (original) => ({ ...await original<typeof import('./services/materialEdit')>(), applyMaterialEdits: mocks.applyEdits }));
vi.mock('./services/openai', async (original) => ({ ...await original<typeof import('./services/openai')>(), getAIContent: mocks.getAIContent, detectAndAnalyze: mocks.detectAndAnalyze, generateVocabularyExpansion: mocks.generateVocabularyExpansion }));

function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('App draft and save recovery', () => {
    let root: Root;
    let host: HTMLDivElement;
    function button(label: string) { return Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find((item) => item.textContent?.trim() === label)!; }
    async function input(label: string, value: string) {
        const element = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
        expect(element).toBeTruthy();
        await act(async () => setValue(element, value));
    }
    beforeEach(() => {
        vi.clearAllMocks();
        const storage = new Map<string, string>();
        vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, String(value)), removeItem: (key: string) => storage.delete(key), clear: () => storage.clear() });
        mocks.story = { phase: 'none', story: null, episode: null, answers: {}, wish: null, wishReady: null, wishFailed: false, draft: '', past: [], declined: false, blocked: 'key', trouble: null, choose: vi.fn(), wishFor: vi.fn(), keepDraft: vi.fn(), answer: vi.fn(), finish: vi.fn(), cancelWish: vi.fn(), startWish: vi.fn(), dismiss: vi.fn() };
        mocks.home = null; mocks.session = null; mocks.today = { ...mocks.today, remaining: 0, done: false, quiet: false };
        mocks.isOnline = true; mocks.pendingWordIds = new Set(); mocks.words = []; mocks.wordsLoading = false; mocks.syncing = false; mocks.savingId = null; mocks.pendingCount = 0; mocks.failedCount = 0; mocks.syncNow.mockResolvedValue(undefined);
        mocks.user = { id: 'user-a', email: 'test@example.invalid' };
        mocks.addWord.mockResolvedValue(false); mocks.getAIContent.mockResolvedValue(null);
        mocks.saveSentence.mockResolvedValue(false);
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        localStorage.clear(); localStorage.setItem(STORAGE_KEYS.API_KEY_DELETED, 'true');
        host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    });
    afterEach(async () => { await act(async () => root.unmount()); host.remove(); localStorage.clear(); vi.unstubAllGlobals(); });

    it('saves the currently edited sentence and clears stale translation after original text changes', async () => {
        await act(async () => root.render(<App />));
        await act(async () => button('添加').click());
        await act(async () => button('句子').click());
        await input('单词、短语或句子原文', 'I have an appointment.');
        await input('整句中文翻译', '我有一个预约。');
        await input('单词、短语或句子原文', 'I need a new appointment.');
        expect((host.querySelector('[aria-label="整句中文翻译"]') as HTMLTextAreaElement).value).toBe('');
        expect(button('保存到收藏').disabled).toBe(true);
        await input('整句中文翻译', '我需要一个新的预约。');
        await act(async () => button('保存到收藏').click());
        expect(mocks.saveSentence).toHaveBeenCalledWith(expect.objectContaining({ sentence: 'I need a new appointment.', sentenceCn: '我需要一个新的预约。', keywords: [], grammar: [] }), expect.any(String));
        expect((host.querySelector('[aria-label="单词、短语或句子原文"]') as HTMLInputElement).value).toBe('I need a new appointment.');
    });

    it('preserves a failed word draft and retries even when its pending projection appears in the list', async () => {
        await act(async () => root.render(<App />));
        await act(async () => button('添加').click());
        await input('单词、短语或句子原文', 'appointment');
        await input('中文翻译', '预约');
        await act(async () => button('保存').click());
        expect(mocks.addWord).toHaveBeenCalledTimes(1);
        expect((host.querySelector('[aria-label="单词、短语或句子原文"]') as HTMLInputElement).value).toBe('appointment');
        mocks.words = [{ id: 'pending-id', word: 'appointment', language: 'en' }];
        mocks.addWord.mockResolvedValueOnce(true);
        await act(async () => root.render(<App />));
        await act(async () => button('保存').click());
        expect(mocks.addWord).toHaveBeenCalledTimes(2);
        expect(mocks.addWord.mock.calls[1][0]).toEqual(mocks.addWord.mock.calls[0][0]);
        expect(host.querySelector('[aria-label="单词、短语或句子原文"]')).toBeNull();
        expect(mocks.showToast).not.toHaveBeenCalledWith('info', '该单词已存在');
    });

    it('clears another account’s draft and ignores a late AI result after account switch', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        let resolve!: (value: unknown) => void;
        mocks.detectAndAnalyze.mockReturnValue(new Promise((done) => { resolve = done; }));
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'This is private to account A.');
        await act(async () => button('添加').click());
        mocks.user = { id: 'user-b', email: 'second@example.invalid' };
        await act(async () => root.render(<App />));
        expect(host.querySelector('[aria-label="单词、短语或句子原文"]')).toBeNull();
        await act(async () => resolve({ inputType: 'sentence', language: 'en', sentence: 'This is private to account A.', translation: '旧账号的内容', keywords: [], grammar: [] }));
        expect(host.textContent).not.toContain('旧账号的内容');
        expect(host.textContent).not.toContain('This is private to account A.');
    });

    it('shows neutral pending status and gives failed operations an explicit retry and settings action', async () => {
        mocks.pendingCount = 1;
        await act(async () => root.render(<App />));
        expect(host.textContent).toContain('1 项待同步');
        expect(host.textContent).not.toContain('已恢复在线');
        await act(async () => button('立即同步').click());
        expect(mocks.syncNow).toHaveBeenLastCalledWith({ retryFailed: false });
        mocks.failedCount = 1;
        await act(async () => root.render(<App />));
        expect(host.textContent).toContain('1 项需要处理');
        await act(async () => button('重试同步').click());
        expect(mocks.syncNow).toHaveBeenLastCalledWith({ retryFailed: true });
        await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="打开同步设置"]')!.click());
        expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });

    it('keeps the cached application visible while a background collection refresh is pending', async () => {
        mocks.words = [{ id: 'cached-word', word: 'appointment', language: 'en' }];
        mocks.wordsLoading = true;
        await act(async () => root.render(<App />));
        expect(host.querySelector('[aria-label="搜索词汇或输入新内容"]')).toBeTruthy();
        expect(button('添加')).toBeTruthy();
    });

    it('disables original and translation editing while a save is in flight', async () => {
        await act(async () => root.render(<App />));
        await act(async () => button('添加').click());
        await input('单词、短语或句子原文', 'appointment');
        await input('中文翻译', '预约');
        mocks.syncing = true;
        await act(async () => root.render(<App />));
        expect((host.querySelector('[aria-label="单词、短语或句子原文"]') as HTMLInputElement).disabled).toBe(true);
        expect((host.querySelector('[aria-label="中文翻译"]') as HTMLInputElement).disabled).toBe(true);
        mocks.syncing = false;
        await act(async () => root.render(<App />));
        await act(async () => button('句子').click());
        mocks.savingId = 'appointment';
        await act(async () => root.render(<App />));
        expect((host.querySelector('[aria-label="整句中文翻译"]') as HTMLTextAreaElement).disabled).toBe(true);
    });

    it('toggles an expansion checkbox once instead of undoing its own click through bubbling', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.words = [{ id: 'a', word: 'appointment', language: 'en', category: 'daily' }];
        mocks.generateVocabularyExpansion.mockResolvedValue({ theme: '预约', expansions: [{ word: 'meeting', meaning: '会议', sentence: 'We have a meeting.', sentenceCn: '我们有个会议。', relationType: 'thematic' }] });
        await act(async () => root.render(<App />));
        const english = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(item => item.textContent?.includes('🇬🇧 英语'))!;
        await act(async () => english.click());
        const expand = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(item => item.textContent?.includes('词汇扩展') && !item.disabled)!;
        expect(expand).toBeTruthy();
        await act(async () => expand.click());
        const checkbox = host.querySelector<HTMLInputElement>('[aria-label="选择 meeting"]')!;
        expect(checkbox.checked).toBe(true);
        await act(async () => checkbox.click());
        expect(checkbox.checked).toBe(false);
        expect(host.textContent).toContain('添加选中 (0)');
    });

    it('扩展的词只存好一部分时，再点一次只处理剩下的', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.words = [{ id: 'a', word: 'appointment', language: 'en', category: 'daily' }];
        const item = (word: string) => ({ word, meaning: word, sentence: word, sentenceCn: word, relationType: 'thematic' });
        mocks.generateVocabularyExpansion.mockResolvedValue({ theme: '预约', expansions: [item('meeting'), item('agenda')] });
        await act(async () => root.render(<App />));
        const containing = (text: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(element => element.textContent?.includes(text) && !element.disabled)!;
        await act(async () => containing('🇬🇧 英语').click());
        await act(async () => containing('词汇扩展').click());
        mocks.addWords.mockImplementationOnce(async (items: Word[], { onSaved }: { onSaved: (word: Word) => void }) => { onSaved(items[0]); return false; });
        await act(async () => containing('添加选中 (2)').click());
        expect(host.querySelector<HTMLInputElement>('[aria-label="选择 meeting"]')!.checked).toBe(false);
        mocks.addWords.mockResolvedValueOnce(true);
        await act(async () => containing('添加选中 (1)').click());
        expect(mocks.addWords.mock.lastCall![0]).toEqual([expect.objectContaining({ word: 'agenda' })]);
        expect(mocks.showToast).toHaveBeenLastCalledWith('success', '已保存所选词汇');
    });

    it('词句和作答都被云端拒绝时，两处都要说到', async () => {
        await act(async () => root.render(<App />));
        const result = { success: false, synced: 0, merged: 0, failed: 2, deadLettered: 0, refusedReviews: 0, errors: [] };
        mocks.syncComplete({ ...result, deadLettered: 1, refusedReviews: 1 });
        expect(mocks.showToast).toHaveBeenLastCalledWith('error', '1 项没有同步成功，请到设置里处理；另有 1 条作答，请到「复习」里处理');
        mocks.syncComplete({ ...result, refusedReviews: 2 });
        expect(mocks.showToast).toHaveBeenLastCalledWith('error', '2 条作答没有同步成功，请到「复习」里处理');
    });

    it('does not announce a failed keyword addition as successful', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'sentence', language: 'en', sentence: 'I have an appointment.', translation: '我有一个预约。', keywords: [{ word: 'appointment', meaning: '预约' }], grammar: [] });
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'I have an appointment.');
        await act(async () => button('添加').click());
        await act(async () => button('加入生词本').click());
        expect(mocks.addWord).toHaveBeenCalledOnce();
        expect(mocks.showToast).not.toHaveBeenCalledWith('success', '已加入生词本');
        expect(host.querySelector('[aria-label="单词、短语或句子原文"]')).toBeTruthy();
    });

    it('translates again after one small correction to a word the AI already filled in', async () => {
        vi.useFakeTimers();
        try {
            localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
            mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'word', language: 'en', translation: '旧释义', example: '', exampleCn: '', category: 'daily' });
            mocks.getAIContent.mockResolvedValue({ translation: '房子', example: '', exampleCn: '', category: 'daily' });
            await act(async () => root.render(<App />));
            await input('搜索词汇或输入新内容', 'hous');
            await act(async () => button('添加').click());
            await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
            const meaning = () => host.querySelector<HTMLInputElement>('[aria-label="中文翻译"]')!.value;
            expect(meaning()).toBe('旧释义');
            expect(mocks.getAIContent).not.toHaveBeenCalled();
            await input('单词、短语或句子原文', 'house');
            await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
            expect(mocks.getAIContent).toHaveBeenCalledExactlyOnceWith('house', 'en', 'sk-test-only', expect.any(Function));
            expect(meaning()).toBe('房子');
        } finally { vi.useRealTimers(); }
    });

    it('says that nothing matched instead of claiming the word list is empty', async () => {
        vi.useFakeTimers();
        try {
            mocks.words = [{ id: 'a', word: 'appointment', language: 'en' }];
            await act(async () => root.render(<App />));
            await input('搜索词汇或输入新内容', 'zzz');
            await act(async () => { await vi.advanceTimersByTimeAsync(500); });
            expect(host.textContent).toContain('无匹配结果');
            expect(host.textContent).not.toContain('还没有单词');
        } finally { vi.useRealTimers(); }
    });

    const original = () => host.querySelector<HTMLInputElement>('[aria-label="单词、短语或句子原文"]')!;
    const meaning = () => host.querySelector<HTMLInputElement>('[aria-label="中文翻译"]')!;
    const formLanguage = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('button')).filter(item => item.textContent?.trim() === label).at(-1)!;

    it('keeps the running analysis when 添加 is pressed twice', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        let resolve!: (value: unknown) => void;
        mocks.detectAndAnalyze.mockReturnValue(new Promise((done) => { resolve = done; }));
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'house');
        await act(async () => button('添加').click());
        await act(async () => button('添加').click());
        expect(host.textContent).toContain('GPT 分析中');
        await act(async () => resolve({ inputType: 'word', language: 'en', translation: '房子', example: 'A house.', exampleCn: '一座房子。', category: 'daily' }));
        expect(host.textContent).not.toContain('GPT 分析中');
        expect(meaning().value).toBe('房子');
    });

    it('starts a new word with an empty draft instead of the previous word’s meaning', async () => {
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'house');
        await act(async () => button('添加').click());
        await input('中文翻译', '房子');
        await input('搜索词汇或输入新内容', 'tree');
        await act(async () => button('添加').click());
        expect(original().value).toBe('tree');
        expect(meaning().value).toBe('');
        expect(button('保存').disabled).toBe(true);
    });

    it('switches the language without erasing what was typed', async () => {
        await act(async () => root.render(<App />));
        await act(async () => button('添加').click());
        await input('单词、短语或句子原文', 'Gift');
        await input('中文翻译', '毒药');
        await act(async () => formLanguage('🇩🇪 德语').click());
        expect(original().value).toBe('Gift');
        expect(meaning().value).toBe('毒药');
        await act(async () => button('保存').click());
        expect(mocks.addWord).toHaveBeenCalledWith(expect.objectContaining({ word: 'Gift', meaning: '毒药', language: 'de' }));
    });

    it('translates the open word by itself once a working API key replaces a rejected one', async () => {
        vi.useFakeTimers();
        try {
            localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-expired');
            mocks.detectAndAnalyze.mockResolvedValue(null);
            mocks.getAIContent.mockResolvedValue({ translation: '房子', example: '', exampleCn: '', category: 'daily' });
            await act(async () => root.render(<App />));
            await input('搜索词汇或输入新内容', 'house');
            await act(async () => button('添加').click());
            await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
            expect(mocks.getAIContent).not.toHaveBeenCalled();
            await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="设置"], [title="设置"]')!.click());
            await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(item => item.textContent === '更换密钥')!.click());
            await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
            expect(mocks.getAIContent).toHaveBeenCalledExactlyOnceWith('house', 'en', 'sk-new', expect.any(Function));
            expect(meaning().value).toBe('房子');
        } finally { vi.useRealTimers(); }
    });

    it('waits for the new translation before saving after the language is switched', async () => {
        vi.useFakeTimers();
        try {
            localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
            mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'word', language: 'en', translation: '礼物', example: 'A gift.', exampleCn: '礼物。', category: 'daily' });
            mocks.getAIContent.mockResolvedValue({ translation: '毒药', example: '', exampleCn: '', category: 'daily' });
            await act(async () => root.render(<App />));
            await input('搜索词汇或输入新内容', 'Gift');
            await act(async () => button('添加').click());
            expect(meaning().value).toBe('礼物');
            await act(async () => formLanguage('🇩🇪 德语').click());
            expect(button('保存').disabled).toBe(true);
            await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
            expect(meaning().value).toBe('毒药'); expect(button('保存').disabled).toBe(false);
        } finally { vi.useRealTimers(); }
    });

    it('translates in the language chosen during the analysis when a guessed sentence turns out to be a phrase', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        let resolve!: (value: unknown) => void;
        mocks.detectAndAnalyze.mockReturnValue(new Promise((done) => { resolve = done; }));
        mocks.getAIContent.mockResolvedValue({ translation: '德语释义', example: '', exampleCn: '', category: 'daily' });
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'in the nick of time');
        await act(async () => button('添加').click());
        await act(async () => formLanguage('🇩🇪 德语').click());
        await act(async () => resolve({ inputType: 'word', language: 'en', translation: '英语释义', example: 'x', exampleCn: 'x', category: 'daily' }));
        expect(mocks.getAIContent).toHaveBeenCalledExactlyOnceWith('in the nick of time', 'de', 'sk-test-only', expect.any(Function));
        expect(meaning().value).toBe('德语释义');
        await act(async () => button('保存').click());
        expect(mocks.addWord).toHaveBeenCalledWith(expect.objectContaining({ word: 'in the nick of time', meaning: '德语释义', language: 'de', example: '' }));
    });

    it('自己写的释义在换语言后留着，哪怕这时 AI 用不了', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.detectAndAnalyze.mockResolvedValue(null); mocks.getAIContent.mockResolvedValue(null);
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'Blumtopf');
        await act(async () => button('添加').click());
        await input('中文翻译', '花盆');
        await act(async () => formLanguage('🇩🇪 德语').click());
        await act(async () => { await vi.waitFor(() => expect(mocks.getAIContent).toHaveBeenCalled(), { timeout: 2000 }); });
        expect(meaning().value).toBe('花盆');
        await act(async () => button('保存').click());
        expect(mocks.addWord).toHaveBeenCalledWith(expect.objectContaining({ word: 'Blumtopf', meaning: '花盆', language: 'de' }));
    });

    it('没有译成新语言时不能保存：旧释义清掉，中文也不会当成外语存进去', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'word', language: 'en', corrected: 'bucket', translation: '水桶', example: '', exampleCn: '', category: 'daily', etymology: '' });
        mocks.getAIContent.mockResolvedValue(null);
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', '水桶');
        await act(async () => button('添加').click());
        expect(host.textContent).toContain('将保存为 bucket');
        await act(async () => formLanguage('🇩🇪 德语').click());
        await act(async () => { await vi.waitFor(() => expect(mocks.getAIContent).toHaveBeenCalled(), { timeout: 2000 }); });
        expect(meaning().value).toBe(''); expect(button('保存').disabled).toBe(true);
        // 自己补上释义也不行：要存的原文还是中文
        await input('中文翻译', '水桶');
        await act(async () => button('保存').click());
        expect(mocks.addWord).not.toHaveBeenCalled(); expect(mocks.showToast).toHaveBeenLastCalledWith('info', '原文还是中文，没有保存。请先译成德语，或直接输入德语。');
        mocks.detectAndAnalyze.mockResolvedValue(null); await act(async () => button('句子').click());
        await input('整句中文翻译', '水桶'); await act(async () => button('保存到收藏').click());
        expect(mocks.saveSentence).not.toHaveBeenCalled();
    });

    it('中文句子还在解析时换语言：按新语言重新判断，仍然当句子存', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        const waiting: Array<(value: unknown) => void> = [];
        mocks.detectAndAnalyze.mockImplementation(() => new Promise(done => { waiting.push(done); }));
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', '我想买一件T恤。');
        await act(async () => button('添加').click());
        await act(async () => formLanguage('🇩🇪 德语').click());
        expect(mocks.detectAndAnalyze).toHaveBeenLastCalledWith('我想买一件T恤。', 'sk-test-only', expect.any(Function), 'de', true);
        const sentence = { inputType: 'sentence', translation: '我想买一件T恤。', keywords: [], grammar: [] };
        await act(async () => waiting[1]({ ...sentence, language: 'de', corrected: 'Ich möchte ein T-Shirt kaufen.' }));
        await act(async () => waiting[0]({ ...sentence, language: 'en', corrected: 'I want to buy a T-shirt.' }));
        expect(host.textContent).toContain('已译成德语'); expect(button('保留我输入的')).toBeUndefined();
        await act(async () => button('保存到收藏').click());
        expect(mocks.saveSentence).toHaveBeenCalledWith(expect.objectContaining({ sentence: 'Ich möchte ein T-Shirt kaufen.', language: 'de' }), expect.any(String));
        expect(mocks.getAIContent).not.toHaveBeenCalled(); expect(mocks.addWord).not.toHaveBeenCalled();
    });

    it('saves a detected German sentence as German, also after it is edited or its language corrected', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'sentence', language: 'de', sentence: 'Ich bin zu Hause.', translation: '我在家。', keywords: [], grammar: [] });
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'Ich bin zu Hause.');
        await act(async () => button('添加').click());
        expect(formLanguage('🇩🇪 德语').className).toContain('text-green-600');
        await act(async () => button('保存到收藏').click());
        expect(mocks.saveSentence).toHaveBeenLastCalledWith(expect.objectContaining({ language: 'de' }), expect.any(String));
        await act(async () => formLanguage('🇬🇧 英语').click());
        expect(host.querySelector<HTMLTextAreaElement>('[aria-label="整句中文翻译"]')!.value).toBe('我在家。');
        await act(async () => button('保存到收藏').click());
        expect(mocks.saveSentence).toHaveBeenLastCalledWith(expect.objectContaining({ sentence: 'Ich bin zu Hause.', language: 'en' }), expect.any(String));
    });

    it('中文句子解析失败后换语言重试，或直接写在表单里，都重新判断是不是句子', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        const sentence = (corrected: string, language: string) => ({ inputType: 'sentence', language, corrected, translation: '中文。', keywords: [], grammar: [] });
        mocks.detectAndAnalyze.mockResolvedValueOnce(null);
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', '昨天晚上停电了');
        await act(async () => button('添加').click());
        mocks.detectAndAnalyze.mockResolvedValueOnce(sentence('Gestern Abend fiel der Strom aus.', 'de'));
        await act(async () => formLanguage('🇩🇪 德语').click());
        expect(mocks.detectAndAnalyze).toHaveBeenLastCalledWith('昨天晚上停电了', 'sk-test-only', expect.any(Function), 'de', true);
        expect(button('保存到收藏')).toBeTruthy();
        await act(async () => button('单词').click());
        mocks.detectAndAnalyze.mockResolvedValueOnce(sentence('Wir fahren morgen los.', 'de'));
        await input('单词、短语或句子原文', '我们明天出发。');
        await act(async () => { await vi.waitFor(() => expect(mocks.detectAndAnalyze).toHaveBeenCalledTimes(3), { timeout: 2000 }); });
        expect(button('保存到收藏')).toBeTruthy(); expect(host.textContent).toContain('Wir fahren morgen los.');
    });

    it('原句旁边带着中文翻译：换语言就译过去，没译成时不标成另一种语言', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        const sentence = (corrected: string, language: string) => ({ inputType: 'sentence', language, corrected, translation: '我查一下。', keywords: [], grammar: [] });
        mocks.detectAndAnalyze.mockResolvedValueOnce(sentence('I will look it up.', 'en')).mockResolvedValueOnce(sentence('I will look it up.', 'en')).mockResolvedValueOnce(sentence('Ich schlage es nach.', 'de'));
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'I will look it up. 我查一下。');
        await act(async () => button('添加').click());
        for (const saved of [{ sentence: 'I will look it up.', language: 'en' }, { sentence: 'Ich schlage es nach.', language: 'de' }]) {
            await act(async () => formLanguage('🇩🇪 德语').click());
            expect(mocks.detectAndAnalyze).toHaveBeenLastCalledWith('I will look it up. 我查一下。', 'sk-test-only', expect.any(Function), 'de', true);
            await act(async () => button('保存到收藏').click());
            expect(mocks.saveSentence).toHaveBeenLastCalledWith(expect.objectContaining(saved), expect.any(String));
        }
    });

    it('还在解析时连着换语言，以最后选的为准', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        const sentence = (corrected: string, language: string) => ({ inputType: 'sentence', language, corrected, translation: '我查一下。', keywords: [], grammar: [] });
        const waiting: Array<(value: unknown) => void> = [];
        mocks.detectAndAnalyze.mockResolvedValueOnce(sentence('I will look it up.', 'en')).mockImplementation(() => new Promise(done => { waiting.push(done); }));
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'I will look it up. 我查一下。');
        await act(async () => button('添加').click());
        await act(async () => formLanguage('🇩🇪 德语').click());
        await act(async () => formLanguage('🇬🇧 英语').click());
        await act(async () => { waiting[1](sentence('I will look it up.', 'en')); waiting[0](sentence('Ich schlage es nach.', 'de')); });
        await act(async () => button('保存到收藏').click());
        expect(mocks.saveSentence).toHaveBeenLastCalledWith(expect.objectContaining({ sentence: 'I will look it up.', language: 'en' }), expect.any(String));
    });

    it('没有密钥时写下的中文句子，补上密钥后按句子重新判断', async () => {
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', '昨天晚上停电了');
        await act(async () => button('添加').click());
        mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'sentence', language: 'en', corrected: 'The power went out last night.', translation: '昨天晚上停电了。', keywords: [], grammar: [] });
        await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="设置"], [title="设置"]')!.click());
        await act(async () => { await vi.waitFor(() => expect(Array.from(document.querySelectorAll('button')).find(item => item.textContent === '更换密钥')).toBeTruthy()); });
        await act(async () => Array.from(document.querySelectorAll('button')).find(item => item.textContent === '更换密钥')!.click());
        await act(async () => { await vi.waitFor(() => expect(mocks.detectAndAnalyze).toHaveBeenCalled(), { timeout: 2000 }); });
        expect(button('保存到收藏')).toBeTruthy(); expect(mocks.getAIContent).not.toHaveBeenCalled();
    });

    it('外语句子里提到中文，没有 AI 也能存', async () => {
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'I live in 上海 with my sister');
        await act(async () => button('添加').click());
        await input('整句中文翻译', '我和妹妹住在上海。');
        await act(async () => button('保存到收藏').click());
        expect(mocks.saveSentence).toHaveBeenCalledWith(expect.objectContaining({ sentence: 'I live in 上海 with my sister' }), expect.anything());
    });

    it('把笔误改正后的写法存进词库，用户可以改回自己输入的', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'word', language: 'de', corrected: 'Bahnhof', translation: 'der Bahnhof; 火车站', example: 'Der Bahnhof ist groß.', exampleCn: '火车站很大。', category: 'daily', etymology: 'Bahn（铁路）+ Hof（院子）' });
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'bahnhof');
        await act(async () => button('添加').click());
        // 词源以前存进去才看得到，保存前就要能核对
        expect(host.textContent).toContain('词源：Bahn（铁路）+ Hof（院子）');
        expect(host.textContent).toContain('将保存为 Bahnhof');
        expect(original().value).toBe('bahnhof');
        await act(async () => button('保存').click());
        expect(mocks.addWord).toHaveBeenLastCalledWith(expect.objectContaining({ word: 'Bahnhof', etymology: 'Bahn（铁路）+ Hof（院子）' }));
        await act(async () => button('保留我输入的').click());
        await act(async () => button('保存').click());
        expect(mocks.addWord).toHaveBeenLastCalledWith(expect.objectContaining({ word: 'bahnhof' }));
        await act(async () => button('改用改正后的写法').click());
        expect(host.textContent).toContain('将保存为 Bahnhof');
        // 文本一改，针对旧输入的更正就作废
        await input('单词、短语或句子原文', 'bahnhöfe');
        expect(host.textContent).not.toContain('将保存为');
    });

    it('换语言或换成单词后，改正重新给出，不沿用上一份的结果和选择', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'word', language: 'en', corrected: 'hound', translation: '猎犬', example: '', exampleCn: '', category: '', etymology: '' });
        mocks.getAIContent.mockResolvedValue({ corrected: 'Hund', translation: 'der Hund; 狗', example: '', exampleCn: '', category: '', etymology: '' });
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'hund');
        await act(async () => button('添加').click());
        await act(async () => button('保留我输入的').click());
        await act(async () => button('🇩🇪 德语').click());
        await act(async () => { await vi.waitFor(() => expect(mocks.getAIContent).toHaveBeenCalled(), { timeout: 2000 }); });
        expect(host.textContent).toContain('将保存为 Hund');
        await act(async () => button('保存').click());
        expect(mocks.addWord).toHaveBeenLastCalledWith(expect.objectContaining({ word: 'Hund', language: 'de' }));
    });

    it('句子的改正不会在换成单词、重新分析失败后存成单词', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'sentence', language: 'de', sentence: 'guten appetit zusammen', corrected: 'Guten Appetit zusammen!', translation: '大家好胃口！', keywords: [], grammar: [] });
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'guten appetit zusammen');
        await act(async () => button('添加').click());
        expect(host.textContent).toContain('保存下面这句');
        await act(async () => button('单词').click());
        expect(host.textContent).not.toContain('已改正笔误');
    });

    it('句子改正笔误后再收藏，加入生词本的例句也用改正后的', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'sentence', language: 'de', sentence: 'die wand hat eine Riss', corrected: 'Die Wand hat einen Riss.', translation: '墙上有条裂缝。', keywords: [{ word: 'der Riss', meaning: '裂缝' }], grammar: [] });
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'die wand hat eine Riss');
        await act(async () => button('添加').click());
        await act(async () => button('加入生词本').click());
        expect(mocks.addWord).toHaveBeenCalledWith(expect.objectContaining({ example: 'Die Wand hat einen Riss.' }), expect.objectContaining({ silent: true }));
        await act(async () => button('保存到收藏').click());
        expect(mocks.saveSentence).toHaveBeenLastCalledWith(expect.objectContaining({ sentence: 'Die Wand hat einen Riss.' }), expect.any(String));
        await act(async () => button('保留我输入的').click());
        await act(async () => button('保存到收藏').click());
        expect(mocks.saveSentence).toHaveBeenLastCalledWith(expect.objectContaining({ sentence: 'die wand hat eine Riss' }), expect.any(String));
    });

    it('says a keyword added offline is waiting to sync', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.isOnline = false;
        mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'sentence', language: 'en', sentence: 'I have an appointment.', translation: '我有一个预约。', keywords: [{ word: 'appointment', meaning: '预约' }], grammar: [], register: 'casual' });
        mocks.addWord.mockResolvedValue(true);
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'I have an appointment.');
        await act(async () => button('添加').click());
        await act(async () => button('加入生词本').click());
        expect(mocks.addWord).toHaveBeenCalledWith(expect.objectContaining({ category: 'daily' }), expect.objectContaining({ silent: true }));
        expect(mocks.showToast).toHaveBeenCalledWith('info', '已保存到本机，联网后同步');
        mocks.words = [{ id: 'queued', word: 'Appointment', language: 'en' }]; mocks.pendingWordIds = new Set(['queued']);
        await act(async () => root.render(<App />));
        expect(button('待同步')).toBeTruthy();
    });

    describe('复习页面', () => {
        const session: ReviewSessionData = { id: 1, day: '2027-03-10', extra: false, index: 0, page: ['word:a#1'], questions: [{ id: 'word:a#1', attempt: 1, item: { key: 'word:a', kind: 'recall',
            word: { id: 'a', word: 'Haus', meaning: '房子', language: 'de', example: '', exampleCn: '', category: '', date: '2027-01-01', timestamp: 1 } } }] };
        const dot = () => host.querySelector('[aria-label="今天的还没做"]');
        const openReview = async () => { await act(async () => root.render(<App />)); await act(async () => button('📖 复习').click()); };

        it('存好了只说一次；关掉首页的题以后，存完也不再出', async () => {
            mocks.home = { id: 1, grid: false, day: '2027-03-10', held: false, revealed: false, question: session.questions[0], group: session.questions };
            mocks.addWord.mockResolvedValue(true);
            const heading = () => host.querySelector<HTMLElement>('section:not([hidden]) h2')?.textContent;
            const add = async () => { await act(async () => button('添加').click()); await input('单词、短语或句子原文', 'Baum'); await input('中文翻译', '树'); };
            await act(async () => root.render(<App />));
            expect(heading()).toBe('顺手练一题');
            await add(); expect(heading()).toBeUndefined();
            await act(async () => button('保存').click());
            expect(heading()).toBe('存好了，顺手练一题');
            await add(); await act(async () => button('取消').click());
            expect(heading()).toBe('顺手练一题');
            await act(async () => root.unmount()); root = createRoot(host);
            localStorage.setItem(STORAGE_KEYS.HOME_QUESTION_OFF, 'true');
            await act(async () => root.render(<App />)); expect(heading()).toBeUndefined();
            await add(); await act(async () => button('保存').click()); expect(heading()).toBeUndefined();
        });

        it('首页有没读的一集时先读故事，读完才出题', async () => {
            const make = (id: string, word: string) => ({ id, word, meaning: `${word}的意思`, language: 'de' as const, example: '', exampleCn: '', category: '' as const, date: '2027-01-01', timestamp: 1 });
            const story = { id: 'story', script: STORY_SCRIPTS[0], episodes: [{ number: 1, language: 'de' as const, readOn: null, content: { title: '敲门', sentences: [{ text: 'Es ist neun.', cn: '九点了。' }, { text: 'Er klopft.', cn: '他敲门。' }, { text: 'Niemand kommt.', cn: '没人来。' }],
                gaps: [{ wordId: 'a', word: 'klopfen', sentence: 1, parts: ['klopft'], cn: '敲' }, { wordId: 'gone', word: 'kommen', sentence: 2, parts: ['kommt'], cn: '来' }] } }] };
            mocks.words = ['klopfen', 'Baum', 'rennen', 'leise'].map((word, index) => make('abcd'[index], word)); mocks.home = { id: 1, grid: false, day: '2027-03-10', held: false, revealed: false, question: session.questions[0], group: session.questions };
            mocks.story = { ...mocks.story, blocked: null, phase: 'reading', story, episode: story.episodes[0] };
            const headings = () => Array.from(host.querySelectorAll('section:not([hidden]) h2')).map((item) => item.textContent), find = (label: string) => Array.from(host.querySelectorAll('button')).find((item) => (item.getAttribute('aria-label') || item.textContent)!.includes(label));
            await act(async () => root.render(<App />)); expect(headings()).toEqual(['今天的故事《猫的工资》']);
            // 选项刚出来时点了不算，免得误触
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
            await act(async () => find('klopfen')!.click()); expect(mocks.gradeWord).toHaveBeenCalledWith('a', 'known');
            // 搜索时让开
            await input('搜索词汇或输入新内容', 'Baum'); expect(headings()).toEqual([]); await input('搜索词汇或输入新内容', '');
            mocks.story = { ...mocks.story, phase: 'tomorrow', episode: null }; await act(async () => root.render(<App />)); expect(headings()).toEqual(['顺手练一题']);
            // 今天不练了以后，故事和题都不出，复习页里还能读
            mocks.today = { ...mocks.today, quiet: true }; mocks.home = null; mocks.story = { ...mocks.story, phase: 'reading', episode: story.episodes[0] }; await act(async () => root.render(<App />)); expect(headings()).toEqual([]);
            await act(async () => button('📖 复习').click()); expect(headings()).toContain('今天的故事《猫的工资》');
            mocks.session = session; await act(async () => root.render(<App />)); expect(headings()).not.toContain('今天的故事《猫的工资》');
        });
        it('在设置里关掉以后，首页不出故事也不出题', async () => {
            localStorage.setItem(STORAGE_KEYS.HOME_QUESTION_OFF, 'true'); mocks.words = [{ id: 'a', word: 'Baum', meaning: '树', language: 'de' }]; mocks.story = { ...mocks.story, blocked: null };
            await act(async () => root.render(<App />)); expect(host.querySelector('[aria-label="连载小故事"]')).toBeNull();
            await act(async () => button('📖 复习').click()); expect(host.querySelector('[aria-label="连载小故事"]')).toBeTruthy();
        });

        it('同步提示已经在的话，答题时不收起，免得一收一放', async () => {
            mocks.home = { id: 1, grid: false, day: '2027-03-10', held: true, revealed: true, question: session.questions[0], group: session.questions };
            const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
            await act(async () => root.render(<App />)); now.mockReturnValue(Date.now() + 5000);
            await act(async () => button('✅想起来了').click()); expect(mocks.grade).toHaveBeenCalledOnce();
            mocks.pendingCount = 1; await act(async () => root.render(<App />));
            expect(host.textContent).not.toContain('1 项待同步');
            await act(async () => root.unmount()); root = createRoot(host);
            await act(async () => root.render(<App />)); expect(host.textContent).toContain('1 项待同步');
            now.mockReturnValue(Date.now() + 9000);
            await act(async () => button('✅想起来了').click()); expect(host.textContent).toContain('1 项待同步');
            now.mockRestore();
        });

        it('标签只用圆点提醒今天的还没做，不显示欠了多少', async () => {
            mocks.today = { ...mocks.today, remaining: 33 };
            await act(async () => root.render(<App />));
            expect(dot()).toBeTruthy();
            expect(dot()!.closest('button')!.textContent).toBe('📖 复习');
            mocks.today = { ...mocks.today, done: true };
            await openReview();
            expect(dot()).toBeNull();
        });

        it('答题时只留题目，结束后其余内容都回来', async () => {
            mocks.session = session;
            await openReview();
            expect(host.textContent).toContain('这个词是什么意思？');
            for (const hidden of ['总计', '云端同步', '练习记录', '云端生词本']) expect(host.textContent).not.toContain(hidden);
            expect(host.querySelector('input')).toBeNull();
            mocks.session = null;
            await openReview();
            for (const shown of ['添加', '云端同步', '练习记录', '云端生词本']) expect(host.textContent).toContain(shown);
            // 数量统计留在词表页，复习页的开始按钮不用滚动就能看到
            expect(host.textContent).not.toContain('总计');
            await act(async () => button('全部0').click());
            expect(host.textContent).toContain('总计');
        });

        it('翻开答案后可以当场改错；没改成时编辑框留着，改成后回到同一题', async () => {
            mocks.session = session; mocks.words = [];
            await openReview();
            const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
            await act(async () => button('看答案').click());
            await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="编辑单词"]')!.click());
            const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
            const meaning = Array.from(dialog()!.querySelectorAll('label')).find((item) => item.textContent === '释义')!;
            await act(async () => setValue(document.getElementById(meaning.htmlFor) as HTMLTextAreaElement, '房屋'));
            const save = () => act(async () => Array.from(dialog()!.querySelectorAll('button')).find((item) => item.textContent === '保存')!.click());
            mocks.applyEdits.mockResolvedValueOnce({ status: 'rejected', message: '生词本里已经有这个词了', missed: 0 });
            await save();
            expect(dialog()!.textContent).toContain('生词本里已经有这个词了');
            for (const [online, status, missed, type, text] of [[true, 'saved', 0, 'success', '已改好'], [true, 'saved', 1, 'info', '另有 1 处没能一起改'], [true, 'queued', 0, 'info', '稍后自动同步'], [false, 'queued', 2, 'info', '联网后同步；另有 2 处没能一起改']] as const) {
                mocks.isOnline = online; mocks.applyEdits.mockResolvedValueOnce({ status, missed });
                if (!dialog()) {
                    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="编辑单词"]')!.click());
                    const label = Array.from(dialog()!.querySelectorAll('label')).find((item) => item.textContent === '释义')!;
                    await act(async () => setValue(document.getElementById(label.htmlFor) as HTMLTextAreaElement, '房屋'));
                }
                await act(async () => root.render(<App />)); await save();
                expect(mocks.applyEdits).toHaveBeenLastCalledWith('user-a', [expect.objectContaining({ kind: 'word', body: { meaning: '房屋' } })], online);
                expect(dialog()).toBeNull(); expect(mocks.showToast).toHaveBeenLastCalledWith(type, expect.stringContaining(text));
            }
            expect(host.textContent).toContain('房子');
            now.mockRestore();
        });

        it('离线切回窗口也重读本机进度：另一个窗口可能刚答过', async () => {
            const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
            await act(async () => root.render(<App />));
            stable.reviewRefresh.mockClear();
            await act(async () => { window.dispatchEvent(new Event('focus')); });
            expect(stable.reviewRefresh).toHaveBeenCalledOnce();
            onLine.mockRestore();
        });

        it('答题时收起联网同步提示，离线和需要处理的失败仍然显示', async () => {
            mocks.session = session; mocks.pendingCount = 1;
            await openReview();
            expect(host.textContent).not.toContain('待同步');
            mocks.failedCount = 1;
            await act(async () => root.render(<App />));
            expect(host.textContent).toContain('1 项需要处理');
            mocks.isOnline = false;
            await act(async () => root.render(<App />));
            expect(host.textContent).toContain('离线模式');
        });
    });
});
