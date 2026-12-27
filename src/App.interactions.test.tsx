import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import type { HomeQuestion, ReviewSessionData, ReviewToday } from './hooks/useReview';
import type { StoryView } from './hooks/useStory';
import { STORY_SCRIPTS } from './services/storyScripts';
import type { SyncResult } from './services/syncQueue';
import type { SavedSentence, Word } from './types';
import { STORAGE_KEYS } from './constants';

const mocks = vi.hoisted(() => ({ deleteWord: vi.fn(async (_id: string) => null), findSaved: vi.fn((_sentence: string, _language: 'en' | 'de') => null as SavedSentence | null), unsaveSentence: vi.fn(async (_id: string) => null as SavedSentence | null), today: { mode: 'steady', practice: 0, triage: 0, repeats: 0, remaining: 0, minutes: 1, reviewed: 0, done: false, canPractiseMore: false, knownAlready: 0 } as ReviewToday, home: null as HomeQuestion | null, story: null as unknown as StoryView, gradeWord: vi.fn(async () => true), grade: vi.fn(async () => true), session: null as ReviewSessionData | null, addWord: vi.fn(), addWords: vi.fn(), saveSentence: vi.fn(), showToast: vi.fn(), detectAndAnalyze: vi.fn(), getAIContent: vi.fn(), syncNow: vi.fn(), syncComplete: (() => {}) as (result: SyncResult) => void, applyEdits: vi.fn(), generateVocabularyExpansion: vi.fn(), isOnline: true, pendingWordIds: new Set<string>(), sentences: [] as SavedSentence[], pendingSentenceIds: new Set<string>(), pendingCount: 0, failedCount: 0, wordsLoading: false, syncing: false, savingId: null as string | null, words: [] as unknown[], user: { id: 'user-a', email: 'test@example.invalid' } }));
const stable = vi.hoisted(() => ({ noop: () => {}, refresh: async () => {}, reviewRefresh: vi.fn(async () => {}) }));
const speak = vi.hoisted(() => vi.fn());
vi.mock('./supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('./services/tts', async (original) => ({ ...await original<typeof import('./services/tts')>(), speakWord: speak }));
vi.mock('./hooks/useAuth', () => ({ useAuth: () => ({ user: mocks.user, loading: false, showPasswordUpdate: false, setShowPasswordUpdate: stable.noop, logout: stable.refresh }) }));
vi.mock('./hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: stable.noop }) }));
vi.mock('./hooks/useToast', () => ({ useToast: () => ({ toasts: [], showToast: mocks.showToast, dismissToast: stable.noop }) }));
vi.mock('./hooks/useWords', () => ({ useWords: () => ({ words: mocks.words, loading: mocks.wordsLoading, syncing: mocks.syncing, addWord: mocks.addWord, addWords: mocks.addWords, deleteWord: mocks.deleteWord, updateWordExample: stable.refresh, restoreWord: stable.refresh, refreshFromServer: stable.refresh, pendingWordIds: mocks.pendingWordIds }) }));
vi.mock('./hooks/useSentences', () => ({ useSentences: () => ({ savedSentences: mocks.sentences, pendingSentenceIds: mocks.pendingSentenceIds, savingId: mocks.savingId, saveSentence: mocks.saveSentence, unsaveSentence: mocks.unsaveSentence, restoreSentence: stable.refresh, findSaved: mocks.findSaved, refreshFromServer: stable.refresh }) }));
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
        mocks.story = { phase: 'none', story: null, episode: null, answers: {}, wish: null, wishReady: null, wishFailed: false, draft: '', next: null, past: [], forgettable: new Set(), looked: {}, blocked: 'key', trouble: null, look: vi.fn(), pick: vi.fn(), choose: vi.fn(), wishFor: vi.fn(), keepDraft: vi.fn(), answer: vi.fn(), finish: vi.fn(), cancelWish: vi.fn(), startWish: vi.fn(), startNow: vi.fn(), readTold: vi.fn(), dismiss: vi.fn() };
        mocks.home = null; mocks.session = null; mocks.today = { ...mocks.today, remaining: 0, done: false, quiet: false };
        mocks.isOnline = true; mocks.pendingWordIds = new Set(); mocks.words = []; mocks.sentences = []; mocks.pendingSentenceIds = new Set(); mocks.wordsLoading = false; mocks.syncing = false; mocks.savingId = null; mocks.pendingCount = 0; mocks.failedCount = 0; mocks.syncNow.mockResolvedValue(undefined);
        mocks.user = { id: 'user-a', email: 'test@example.invalid' };
        mocks.addWord.mockResolvedValue(false); mocks.getAIContent.mockResolvedValue(null);
        mocks.saveSentence.mockResolvedValue(false);
        mocks.findSaved.mockReturnValue(null);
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
        expect(button('保存句子').disabled).toBe(true);
        await input('整句中文翻译', '我需要一个新的预约。');
        await act(async () => button('保存句子').click());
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
            mocks.words = [{ id: 'a', word: 'appointment', language: 'en', meaning: '预约' }];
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
        await input('整句中文翻译', '水桶'); await act(async () => button('保存句子').click());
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
        await act(async () => button('保存句子').click());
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
        await act(async () => button('保存句子').click());
        expect(mocks.saveSentence).toHaveBeenLastCalledWith(expect.objectContaining({ language: 'de' }), expect.any(String));
        await act(async () => formLanguage('🇬🇧 英语').click());
        expect(host.querySelector<HTMLTextAreaElement>('[aria-label="整句中文翻译"]')!.value).toBe('我在家。');
        await act(async () => button('保存句子').click());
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
        expect(button('保存句子')).toBeTruthy();
        await act(async () => button('单词').click());
        mocks.detectAndAnalyze.mockResolvedValueOnce(sentence('Wir fahren morgen los.', 'de'));
        await input('单词、短语或句子原文', '我们明天出发。');
        await act(async () => { await vi.waitFor(() => expect(mocks.detectAndAnalyze).toHaveBeenCalledTimes(3), { timeout: 2000 }); });
        expect(button('保存句子')).toBeTruthy(); expect(host.textContent).toContain('Wir fahren morgen los.');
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
            await act(async () => button('保存句子').click());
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
        await act(async () => button('保存句子').click());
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
        expect(button('保存句子')).toBeTruthy(); expect(mocks.getAIContent).not.toHaveBeenCalled();
    });

    it('外语句子里提到中文，没有 AI 也能存', async () => {
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'I live in 上海 with my sister');
        await act(async () => button('添加').click());
        await input('整句中文翻译', '我和妹妹住在上海。');
        await act(async () => button('保存句子').click());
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

    it('句子改正笔误后再保存，加入生词本的例句也用改正后的', async () => {
        localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
        mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'sentence', language: 'de', sentence: 'die wand hat eine Riss', corrected: 'Die Wand hat einen Riss.', translation: '墙上有条裂缝。', keywords: [{ word: 'der Riss', meaning: '裂缝' }], grammar: [] });
        await act(async () => root.render(<App />));
        await input('搜索词汇或输入新内容', 'die wand hat eine Riss');
        await act(async () => button('添加').click());
        await act(async () => button('加入生词本').click());
        expect(mocks.addWord).toHaveBeenCalledWith(expect.objectContaining({ example: 'Die Wand hat einen Riss.' }), expect.objectContaining({ silent: true }));
        await act(async () => button('保存句子').click());
        expect(mocks.saveSentence).toHaveBeenLastCalledWith(expect.objectContaining({ sentence: 'Die Wand hat einen Riss.' }), expect.any(String));
        await act(async () => button('保留我输入的').click());
        await act(async () => button('保存句子').click());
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

    describe('单词和句子在同一本里', () => {
        const words: Word[] = [
            { id: 'w-de', word: 'die Sorge', meaning: '担心', language: 'de', example: 'Der Bus kommt gleich.', exampleCn: '公交车快来了。', category: 'daily', date: '2027-01-02', timestamp: Date.parse('2027-01-02T10:00:00') },
            { id: 'w-en', word: 'ferry', meaning: '渡轮', language: 'en', example: '', exampleCn: '', category: '', date: '2027-01-01', timestamp: Date.parse('2027-01-01T10:00:00') },
        ];
        const sentence = (id: string, value: Partial<SavedSentence>): SavedSentence => ({ id, sentence: '', sentence_cn: '', language: 'de', scene: '正式', source_type: 'input', source_words: [], keywords: [], grammar: [], created_at: new Date('2027-01-02T12:00:00').toISOString(), ...value });
        const sentences = [
            sentence('s-de', { sentence: 'Mach dir keine Sorgen.', sentence_cn: '别担心。', keywords: [{ word: 'Die Sorge', meaning: '忧虑' }, { word: 'sich lohnen', meaning: '值得' }], grammar: [{ point: '命令式', explanation: '对 du 说' }] }),
            sentence('s-en', { sentence: 'It slipped my mind.', sentence_cn: '我一时忘了。', language: 'en' }),
            sentence('s-star', { sentence: 'Der Bus kommt gleich.', source_type: 'word' }),
        ];
        const tab = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find((item) => item.textContent?.includes(label) && item.parentElement?.className.includes('overflow-x-auto'))!;
        const current = () => host.querySelector('[aria-current="true"]')?.textContent;
        const search = async (value: string) => {
            await input(tab('句子').getAttribute('aria-current') ? '搜索句子或输入新内容' : '搜索词汇或输入新内容', value);
            await act(async () => { await new Promise((done) => setTimeout(done, 350)); });
        };
        /** 列表里看得到的词句，按先后。 */
        const listed = () => Array.from(host.querySelectorAll('[data-index]')).map((row) => row.querySelector('[aria-label^="朗读 "]')?.getAttribute('aria-label')?.slice(3) ?? row.textContent?.trim());
        beforeEach(() => { mocks.words = words; mocks.sentences = sentences; });

        it('全部里按日期排在一起，数量和列表一致；收藏的例句只在句子页另列', async () => {
            await act(async () => root.render(<App />));
            expect(listed()).toEqual(['1月2日(3)', 'Mach dir keine Sorgen.', 'It slipped my mind.', 'die Sorge', '1月1日(1)', 'ferry']);
            expect([tab('全部'), tab('英语'), tab('德语'), tab('句子')].map((item) => item.textContent)).toEqual(['全部4', '🇬🇧 英语2', '🇩🇪 德语2', '💬 句子3']);
            await act(async () => tab('句子').click());
            expect(listed()).toEqual(['1月2日(3)', 'Mach dir keine Sorgen.', 'It slipped my mind.', 'Der Bus kommt gleich.']);
            expect(host.querySelectorAll('[aria-label="删除句子"]')).toHaveLength(2); expect(host.querySelectorAll('[aria-label="取消收藏"]')).toHaveLength(1);
        });

        it('首页搜得到存过的句子，单词在前', async () => {
            await act(async () => root.render(<App />));
            await search('担心'); expect(listed()).toEqual(['1月2日(1)', 'die Sorge', '句子(1)', 'Mach dir keine Sorgen.']);
            await search('It slipped my mind'); expect(listed()).toEqual(['句子(1)', 'It slipped my mind.']);
            await search('没有的'); expect(host.textContent).toContain('无匹配结果');
        });

        it('存过的句子再点添加，直接列出那一条，不重新分析', async () => {
            localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
            await act(async () => root.render(<App />));
            await act(async () => tab('英语').click());
            await search('mach dir keine Sorgen');
            await act(async () => button('添加').click());
            expect(mocks.showToast).toHaveBeenLastCalledWith('info', '这句话已经存过了'); expect(mocks.detectAndAnalyze).not.toHaveBeenCalled();
            expect(host.querySelector('[aria-label="单词、短语或句子原文"]')).toBeNull();
            expect(current()).toContain('全部'); expect(listed()).toEqual(['句子(1)', 'Mach dir keine Sorgen.']);
        });

        it('改正后才发现存过时，保存按钮说明原因；没确认存好的那一份仍可重试', async () => {
            localStorage.setItem(STORAGE_KEYS.API_KEY, 'sk-test-only');
            mocks.detectAndAnalyze.mockResolvedValue({ inputType: 'sentence', language: 'de', sentence: 'mach dir kein sorgen', corrected: 'Mach dir keine Sorgen!', translation: '别担心。', keywords: [], grammar: [] });
            await act(async () => root.render(<App />));
            await input('搜索词汇或输入新内容', 'mach dir kein sorgen'); await act(async () => button('添加').click());
            expect(button('这句话已经存过了').disabled).toBe(true);
            mocks.pendingSentenceIds = new Set(['s-de']); await act(async () => root.render(<App />));
            expect(button('保存句子').disabled).toBe(false);
        });

        it('存完句子留在原来的标签；这里看不到时才换到全部', async () => {
            mocks.saveSentence.mockResolvedValue(true); mocks.addWord.mockResolvedValue(true);
            const add = async (german: boolean, asWord = false) => {
                await act(async () => button('添加').click());
                await act(async () => button(asWord ? '单词' : '句子').click());
                await act(async () => Array.from(host.querySelectorAll('button')).find((item) => item.textContent === (german ? '🇩🇪 德语' : '🇬🇧 英语') && item.className.includes('px-3 py-1.5'))!.click());
                await input('单词、短语或句子原文', 'neu'); await input(asWord ? '中文翻译' : '整句中文翻译', '新的');
                await act(async () => button(asWord ? '保存' : '保存句子').click());
                expect(host.querySelector('[aria-label="单词、短语或句子原文"]')).toBeNull();
            };
            await act(async () => root.render(<App />));
            await add(true); expect(current()).toContain('全部');
            await act(async () => tab('德语').click()); await add(true); expect(current()).toContain('德语');
            await add(false); expect(current()).toContain('全部');
            // 句子页筛着英语时存了德语，筛选要放开；存的是单词就换到全部
            await act(async () => tab('句子').click());
            const pill = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-pressed]:nth-child(${['全部', '英语', '德语'].indexOf(label) + 1})`)!;
            await act(async () => pill('英语').click()); expect(listed()).toEqual(['1月2日(1)', 'It slipped my mind.']);
            await add(false); expect(current()).toContain('句子'); expect(pill('英语').getAttribute('aria-pressed')).toBe('true');
            await add(true); expect(current()).toContain('句子'); expect(pill('全部').getAttribute('aria-pressed')).toBe('true');
            await add(true, true); expect(current()).toContain('全部');
        });

        it('还没存好就去了别的标签或开始复习，存好后不把人拉回来', async () => {
            let finish = (_ok: boolean) => {};
            mocks.addWord.mockImplementation(() => new Promise<boolean>((done) => { finish = done; }));
            await act(async () => root.render(<App />));
            await act(async () => button('添加').click()); await input('单词、短语或句子原文', 'neu'); await input('中文翻译', '新的');
            await act(async () => button('保存').click());
            await act(async () => tab('复习').click()); await act(async () => finish(true));
            expect(current()).toContain('复习');
            await act(async () => tab('全部').click()); expect(host.querySelector('[aria-label="单词、短语或句子原文"]')).toBeNull();
            // 在别的标签里接着搜的内容也留着
            await act(async () => button('添加').click()); await input('单词、短语或句子原文', 'neu'); await input('中文翻译', '新的'); await act(async () => button('保存').click());
            await act(async () => tab('德语').click()); await search('Sorge'); await act(async () => finish(true));
            expect(current()).toContain('德语'); expect(host.querySelector<HTMLInputElement>('[aria-label="搜索词汇或输入新内容"]')!.value).toBe('Sorge');
        });

        it('存过「Vorsicht!」这样一句话，仍然可以把 Vorsicht 当单词添加', async () => {
            mocks.sentences = [sentence('s-short', { sentence: 'Vorsicht!' })];
            await act(async () => root.render(<App />));
            await search('Vorsicht'); await act(async () => button('添加').click());
            expect(host.querySelector<HTMLInputElement>('[aria-label="单词、短语或句子原文"]')!.value).toBe('Vorsicht'); expect(button('保存')).toBeTruthy();
        });

        it('例句旁的星标：没存过的收藏，收藏过的取消，自己存的句子不会从这里删掉', async () => {
            const star = (title: string) => host.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
            await act(async () => root.render(<App />));
            await act(async () => star('收藏例句').click());
            expect(mocks.saveSentence).toHaveBeenCalledWith({ sentence: 'Der Bus kommt gleich.', sentenceCn: '公交车快来了。', language: 'de', scene: null, sourceType: 'word', sourceWords: ['die Sorge'] });
            mocks.findSaved.mockImplementation((text) => text === 'Der Bus kommt gleich.' ? sentences[2] : null); mocks.words = [...words]; await act(async () => root.render(<App />));
            await act(async () => star('取消收藏').click()); expect(mocks.unsaveSentence).toHaveBeenCalledExactlyOnceWith('s-star');
            const own = sentence('s-own', { sentence: 'Der Bus kommt gleich' }); mocks.findSaved.mockReturnValue(own); mocks.words = [...words];
            await act(async () => root.unmount()); root = createRoot(host); await act(async () => root.render(<App />));
            await act(async () => star('你自己存的句子').click());
            expect(mocks.unsaveSentence).toHaveBeenCalledOnce(); expect(mocks.showToast).toHaveBeenLastCalledWith('info', '这是你自己存的句子，要删除请到「句子」里');
        });

        it('重点词带冠词、生词本里存的不带，也算已经有了；还没同步的照实说', async () => {
            mocks.words = [{ ...words[0], word: 'Sorge' }]; mocks.pendingWordIds = new Set(['w-de']);
            await act(async () => root.render(<App />));
            expect(host.querySelector('[aria-label="把 Die Sorge 加入生词本"]')).toBeNull(); expect(host.querySelectorAll('[aria-label="已加入，待同步"]')).toHaveLength(1);
        });

        it('手指从句子或重点词上开始也能滑动删除，从小喇叭上开始不算', async () => {
            mocks.words = []; mocks.sentences = [sentences[0]];
            await act(async () => root.render(<App />));
            const swipe = async (target: Element) => {
                const touch = async (type: string, clientX: number) => { const event = new Event(type, { bubbles: true }); Object.assign(event, { touches: [{ clientX, clientY: 5 }] }); await act(async () => { target.dispatchEvent(event); }); };
                await touch('touchstart', 200); for (const x of [180, 150, 110]) await touch('touchmove', x); await touch('touchend', 110);
                await act(async () => { await new Promise((done) => setTimeout(done, 230)); });
            };
            const speaker = host.querySelector('[aria-label="朗读 Mach dir keine Sorgen."]')!;
            await swipe(speaker); expect(mocks.unsaveSentence).not.toHaveBeenCalled();
            await swipe(speaker.parentElement!); expect(mocks.unsaveSentence).toHaveBeenCalledTimes(1);
            await swipe(host.querySelector('[aria-label="把 sich lohnen 加入生词本"]')!); expect(mocks.unsaveSentence).toHaveBeenCalledTimes(2);
            expect(mocks.addWord).not.toHaveBeenCalled();
        });

        it('列表里点单词按单词朗读，点句子按句子朗读，各用各的录音', async () => {
            mocks.words = [{ id: 'w1', word: 'Sorge', meaning: '担忧', language: 'de', example: '', exampleCn: '', category: '', date: '2027-03-10', timestamp: 1 }]; mocks.sentences = [sentences[0]];
            await act(async () => root.render(<App />));
            for (const text of ['Sorge', 'Mach dir keine Sorgen.']) await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="朗读 ${text}"]`)!.click());
            expect(speak.mock.calls.map((call) => call.slice(0, 3))).toEqual([['Sorge', 'de', 'word'], ['Mach dir keine Sorgen.', 'de', 'sentence']]);
            // 录音存好后，喇叭变成“已缓存”的样子
            const icon = () => host.querySelector('[aria-label="朗读 Sorge"] span[aria-hidden]')!.className, before = icon();
            await act(async () => speak.mock.calls[0][6]('word_de_sorge')); expect(icon()).not.toBe(before);
        });

        it('存过的句子里，还没存的重点词点一下就加进生词本，用这句话作例句', async () => {
            mocks.addWord.mockResolvedValue(true);
            await act(async () => root.render(<App />));
            // 已经有的只打勾，不分大小写
            expect(host.querySelector('[aria-label="把 Die Sorge 加入生词本"]')).toBeNull(); expect(host.querySelectorAll('[aria-label="已在生词本"]')).toHaveLength(1);
            await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="把 sich lohnen 加入生词本"]')!.click());
            expect(mocks.addWord).toHaveBeenCalledWith(expect.objectContaining({ word: 'sich lohnen', meaning: '值得', language: 'de', example: 'Mach dir keine Sorgen.', exampleCn: '别担心。', category: 'formal' }), expect.objectContaining({ silent: true }));
            expect(mocks.showToast).toHaveBeenLastCalledWith('success', '已加入生词本');
        });

        it('接连点几个重点词，一个一个都存上；没轮到就换了账号的不存', async () => {
            mocks.sentences = [sentence('s-many', { sentence: 'Ich brauche Mehl und Zucker.', keywords: ['das Mehl', 'der Zucker', 'brauchen'].map((word) => ({ word, meaning: word })) })];
            const finish: ((ok: boolean) => void)[] = [];
            mocks.addWord.mockImplementation(() => new Promise<boolean>((done) => finish.push(done)));
            await act(async () => root.render(<App />));
            const chip = (word: string) => host.querySelector<HTMLButtonElement>(`[aria-label="把 ${word} 加入生词本"]`)!, added = () => mocks.addWord.mock.calls.map(([{ word }]) => word);
            await act(async () => chip('das Mehl').click()); await act(async () => { chip('das Mehl').click(); chip('der Zucker').click(); });
            expect(added()).toEqual(['das Mehl']); expect([chip('das Mehl').disabled, chip('der Zucker').disabled, chip('brauchen').disabled]).toEqual([true, true, false]);
            await act(async () => finish[0](true)); expect(added()).toEqual(['das Mehl', 'der Zucker']); expect(chip('das Mehl').disabled).toBe(false);
            await act(async () => chip('brauchen').click());
            mocks.user = { id: 'user-b', email: 'b@example.invalid' }; await act(async () => root.render(<App />)); expect(chip('brauchen').disabled).toBe(false);
            mocks.showToast.mockClear(); await act(async () => finish[1](true)); expect(added()).toHaveLength(2); expect(mocks.showToast).not.toHaveBeenCalled();
        });

        it('首页正在问的词，重点词里写着它意思的句子先遮住', async () => {
            const question = { id: 'word:w-de#1', attempt: 1, item: { key: 'word:w-de', kind: 'recall' as const, word: words[0] } };
            const home: HomeQuestion = { id: 1, grid: false, day: '2027-03-10', held: false, revealed: false, question, group: [question] }; mocks.home = home;
            await act(async () => root.render(<App />));
            expect(listed()).toEqual(['1月2日(3)', '和上面正在练的有关，答完再显示', 'It slipped my mind.', '和上面正在练的有关，答完再显示', '1月1日(1)', 'ferry']);
            mocks.home = { ...home, revealed: true }; await act(async () => root.render(<App />));
            expect(listed()).toContain('Mach dir keine Sorgen.');
        });

        it('只存过句子也能导出和筛选今日新增', async () => {
            mocks.words = []; mocks.sentences = [sentence('s-de', { sentence: 'Mach dir keine Sorgen.' })];
            await act(async () => root.render(<App />));
            expect(button('导出')).toBeTruthy(); expect(listed()).toHaveLength(2);
            await act(async () => button('0今日新增').click());
            expect(host.textContent).toContain('今天还没有新增');
            mocks.sentences = []; await act(async () => root.render(<App />)); await act(async () => tab('全部').click());
            expect(host.textContent).toContain('还没有单词和句子'); expect(button('导出')).toBeUndefined();
        });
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

        it('故事有自己的标签：首页照常出题，只提一句今天的一集，点了过去读', async () => {
            const make = (id: string, word: string) => ({ id, word, meaning: `${word}的意思`, language: 'de' as const, example: '', exampleCn: '', category: '' as const, date: '2027-01-01', timestamp: 1 });
            const story = { id: 'story', script: STORY_SCRIPTS[0], episodes: [{ number: 1, language: 'de' as const, readOn: null, content: { title: '敲门', sentences: [{ text: 'Es ist neun.', cn: '九点了。' }, { text: 'Er klopft.', cn: '他敲门。' }, { text: 'Niemand kommt.', cn: '没人来。' }],
                gaps: [{ wordId: 'a', word: 'klopfen', sentence: 1, parts: ['klopft'], cn: '敲' }, { wordId: 'gone', word: 'kommen', sentence: 2, parts: ['kommt'], cn: '来' }] } }] };
            mocks.words = ['klopfen', 'Baum', 'rennen', 'leise'].map((word, index) => make('abcd'[index], word)); mocks.home = { id: 1, grid: false, day: '2027-03-10', held: false, revealed: false, question: session.questions[0], group: session.questions };
            mocks.story = { ...mocks.story, blocked: null, phase: 'reading', story, episode: story.episodes[0] };
            const headings = () => Array.from(host.querySelectorAll('section:not([hidden]) h2')).map((item) => item.textContent), find = (label: string) => Array.from(host.querySelectorAll('button')).find((item) => (item.getAttribute('aria-label') || item.textContent)!.includes(label));
            const unread = () => host.querySelector('[aria-label="今天的还没读"]'), line = () => find('今天的故事：');
            await act(async () => root.render(<App />)); expect(headings()).toEqual(['顺手练一题']); expect(line()!.textContent).toBe('今天的故事：《猫的工资》第 1 集去读'); expect(unread()).toBeTruthy();
            // 搜索时让开
            await input('搜索词汇或输入新内容', 'Baum'); expect(line()).toBeUndefined(); await input('搜索词汇或输入新内容', '');
            await act(async () => line()!.click()); expect(headings()).toEqual(['今天的故事《猫的工资》']); expect(document.activeElement!.textContent).toBe('📚 故事');
            // 不列词句，也不出题；在这里查词、存词，存完还在这一页
            expect(host.querySelector('[data-index]')).toBeNull(); expect(host.textContent).not.toContain('今日新增');
            mocks.addWord.mockResolvedValue(true); await act(async () => button('添加').click()); await input('单词、短语或句子原文', 'Zaun'); await input('中文翻译', '篱笆'); expect(headings()).toEqual(['今天的故事《猫的工资》']);
            await act(async () => button('保存').click()); expect(mocks.addWord).toHaveBeenCalledOnce(); expect(headings()).toEqual(['今天的故事《猫的工资》']);
            // 搜存过的词：列出搜到的，故事先收起；清空以后还在原处
            const card = host.querySelector('section[aria-label=连载小故事]')!; await input('搜索词汇或输入新内容', 'renn'); await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
            expect(host.querySelectorAll('[data-index]').length).toBeGreaterThan(0); expect(card.closest('[hidden]')).toBeTruthy(); await input('搜索词汇或输入新内容', ''); expect(host.querySelector('[data-index]')).toBeNull(); expect(card.isConnected && !card.closest('[hidden]')).toBe(true);
            // 在别处搜剩下的不挡住故事；正在搜时再点一下「故事」也回到故事
            for (const from of ['📖 复习', '📚 故事']) { await act(async () => button(from).click()); await input('搜索词汇或输入新内容', 'renn'); await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); }); await act(async () => button('📚 故事').click()); expect(headings()).toContain('今天的故事《猫的工资》'); expect(host.querySelector('[data-index]')).toBeNull(); expect(host.querySelector('section[aria-label=连载小故事]')!.closest('[hidden]')).toBeNull(); }
            // 选项刚出来时点了不算，免得误触
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
            await act(async () => find('klopfen')!.click()); expect(mocks.gradeWord).toHaveBeenCalledWith('a', 'known');
            // 复习页里没有故事；读完以后首页不再提
            await act(async () => button('📖 复习').click()); expect(headings()).not.toContain('今天的故事《猫的工资》');
            await act(async () => host.querySelector<HTMLButtonElement>('.overflow-x-auto button')!.click()); expect(line()).toBeTruthy();
            // 在故事页存的词，回到首页时不再说「存好了」
            expect(headings()).toEqual(['顺手练一题']);
            // 答完一题换上下一题，那一句移到了刚才的按钮底下：连点的第二下不算
            mocks.home = { ...mocks.home!, id: 2 }; await act(async () => root.render(<App />)); await act(async () => line()!.click()); expect(headings()).toEqual(['顺手练一题']);
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); }); await act(async () => line()!.click()); expect(headings()).toEqual(['今天的故事《猫的工资》']); await act(async () => host.querySelector<HTMLButtonElement>('.overflow-x-auto button')!.click());
            mocks.story = { ...mocks.story, phase: 'tomorrow', episode: null }; await act(async () => root.render(<App />)); expect(line()).toBeUndefined(); expect(unread()).toBeNull(); expect(headings()).toEqual(['顺手练一题']);
            // 今天不练了以后首页也不提，标签上的圆点还在
            mocks.today = { ...mocks.today, quiet: true }; mocks.home = null; mocks.story = { ...mocks.story, phase: 'reading', episode: story.episodes[0] }; await act(async () => root.render(<App />)); expect(line()).toBeUndefined(); expect(unread()).toBeTruthy();
        });
        it('词还没读好时故事先等一等，不能照原文摊开；一个词也没有时说明怎么开始', async () => {
            const episode = { number: 1, language: 'de' as const, readOn: null, content: { title: '敲门', sentences: [{ text: 'Er klopft.', cn: '他敲门。' }], gaps: [{ wordId: 'a', word: 'klopfen', sentence: 0, parts: ['klopft'], cn: '敲' }] } };
            mocks.words = []; mocks.story = { ...mocks.story, blocked: null, phase: 'reading', story: { id: 'story', script: STORY_SCRIPTS[0], episodes: [episode] }, episode };
            await act(async () => root.render(<App />)); await act(async () => button('📚 故事').click()); expect(host.textContent).toContain('没有读到你的生词'); expect(host.textContent).not.toContain('Er klopft.');
            mocks.story = { ...mocks.story, phase: 'none', story: null, episode: null, blocked: 'words' }; await act(async () => root.render(<App />)); expect(host.textContent).toContain('再多存一些词');
        });
        it('从故事存下的词能在故事里移出去；改过例句或早就有的不能', async () => {
            const gloss = [[{ parts: ['Tür'], base: 'die Tür', cn: '门' }, { parts: ['knarrt'], base: 'knarren', cn: '嘎吱作响' }]], episode = { number: 1, language: 'de' as const, readOn: null, content: { title: '敲门', sentences: [{ text: 'Die Tür knarrt.', cn: '门嘎吱响。' }], gaps: [], gloss } };
            const word = (id: string, text: string, example: string) => ({ id, word: text, meaning: '意思', language: 'de' as const, example, exampleCn: '', category: '' as const, date: '2027-01-01', timestamp: 1 });
            mocks.words = [word('new', 'Tür', 'Die Tür knarrt.'), word('old', 'knarren', 'Die Treppe knarrt.')]; mocks.story = { ...mocks.story, blocked: null, phase: 'reading', story: { id: 'story', script: STORY_SCRIPTS[0], episodes: [episode] }, episode };
            const tap = async (text: string) => { await act(async () => Array.from(host.querySelectorAll<HTMLElement>('[data-word]')).find((item) => item.textContent === text)!.click()); }, out = () => Array.from(host.querySelectorAll('button')).find((item) => item.textContent === '移出');
            await act(async () => root.render(<App />)); await act(async () => button('📚 故事').click());
            await tap('knarrt'); expect(host.textContent).toContain('已在生词本'); expect(out()).toBeUndefined();
            await tap('Tür'); await act(async () => out()!.click()); expect(mocks.deleteWord).toHaveBeenCalledExactlyOnceWith('new');
        });
        it('在设置里关掉以后，首页不提故事也不出题', async () => {
            localStorage.setItem(STORAGE_KEYS.HOME_QUESTION_OFF, 'true'); mocks.words = [{ id: 'a', word: 'Baum', meaning: '树', language: 'de' }]; const episode = { number: 1, language: 'de' as const, readOn: null, content: { title: '敲门', sentences: [{ text: 'Er klopft.', cn: '他敲门。' }], gaps: [] } }; mocks.story = { ...mocks.story, blocked: null, phase: 'reading', story: { id: 'story', script: STORY_SCRIPTS[0], episodes: [episode] }, episode };
            await act(async () => root.render(<App />)); expect(host.textContent).not.toContain('今天的故事');
            await act(async () => button('📚 故事').click()); expect(host.textContent).toContain('Er klopft.');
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
