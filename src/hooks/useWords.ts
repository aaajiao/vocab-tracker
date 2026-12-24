import { useState, useCallback, useMemo, useRef } from 'react';
import type { Word } from '../types';
import { deleteCachedAudio, generateCacheKey } from '../services/audioCache';
import { addPendingWord, markWordDeleted, wordBody } from '../services/wordsCache';
import { getMaterialOperations, readMaterials, cancelUnsentMaterial, enqueueMaterial, isHeld, materialConfirmed, materialOperation, confirmedRecordId, releaseMaterial } from '../services/materialStore';
import { retryMaterialOperation, syncMaterialOperations, wordFromApi } from '../services/materialQueue';
import { useMaterialCollection } from './useMaterialCollection';
import { useToday } from './useToday';
import { UNDO_HOLD } from '../constants';

interface UseWordsProps { userId: string | undefined; isOnline?: boolean; onLoadComplete?: () => void; showToast?: (type: 'success' | 'error' | 'info', message: string) => void; onPendingChange?: () => void }
type NewWord = Omit<Word, 'id' | 'timestamp'>;
/** silent：不显示成功提示，由调用方统一说明。onKept：生词本里已经有这个词、保留了原来的内容时调用。 */
interface SaveOptions { silent?: boolean; onKept?: () => void; onSaved?: (word: NewWord) => void }
const sameWord = (a: Pick<Word, 'word' | 'language'>, b: Pick<Word, 'word' | 'language'>) => a.word.trim().toLowerCase() === b.word.trim().toLowerCase() && a.language === b.language;
/** 连大小写也一样。只改了大小写的是在改写法，不能当成原来那一条。 */
const sameContent = (a: NewWord, b: NewWord) => sameWord(a, b) && a.word.trim() === b.word.trim() && a.meaning === b.meaning && a.example === b.example && a.exampleCn === b.exampleCn && (a.etymology || '') === (b.etymology || '');
const notRestored = (word: Pick<Word, 'word'>) => `生词本里已经有「${word.word}」了，删掉的那一条没有恢复。`;
export function useWords({ userId, isOnline = true, onLoadComplete, showToast, onPendingChange }: UseWordsProps) {
    const { values: words, valuesRef, pendingIds: pendingWordIds, loading, isCurrent, loadLocal, refreshFromServer, sendAfterUndo } = useMaterialCollection<Word>({ userId, isOnline, kind: 'word', decode: wordFromApi, onLoadComplete, onError: message => showToast?.('error', message) });
    const [busy, setBusy] = useState<{ owner?: string; count: number }>({ owner: userId, count: 0 });
    const intents = useRef(new Map<string, string>());
    // 撤销提示拿着删除那一刻的函数，期间可能已经断网，要看现在的网络状态
    const online = useRef(isOnline); online.current = isOnline;
    const today = useToday();
    const pendingNotice = () => { if (isCurrent()) onPendingChange?.(); };
    const save = useCallback(async (input: NewWord, options: SaveOptions & { restoreId?: string; dependency?: string } = {}): Promise<boolean> => {
        if (!userId || !isCurrent()) return false;
        const fingerprint = `${userId}:${options.restoreId ? `restore:${options.restoreId}` : JSON.stringify(input)}`;
        setBusy(old => ({ owner: userId, count: (old.owner === userId ? old.count : 0) + 1 }));
        try {
            const operations = (await getMaterialOperations(userId)).filter(op => op.kind === 'word');
            const same = (word: Word) => sameWord(word, input);
            // 待同步的新增后来又改过，已经是另一份内容，不当作这次的请求。
            const edited = new Set(operations.filter(op => op.action === 'update').map(op => op.record_id));
            const deletion = operations.filter(op => op.action === 'delete' && same(op.record as Word)).slice(-1)[0];
            const queued = operations.find(op => op.action === 'add' && !edited.has(op.record_id) && same(op.record as Word)
                && (!deletion || (op.sequence || 0) > (deletion.sequence || 0)) && (!options.restoreId || op.restore_of === options.restoreId));
            if (deletion && !queued && isHeld(deletion)) {
                // 刚删除又原样加回：取消尚未发送的删除，保留原词条和复习进度。
                if (!options.restoreId && sameContent(deletion.record as Word, input) && !operations.some(op => op.action === 'add' && op.record_id === deletion.record_id)
                    && await cancelUnsentMaterial(userId, 'word', deletion.record_id, 'delete')) {
                    if (!isCurrent()) return false;
                    await loadLocal(); onPendingChange?.(); if (!options.silent) showToast?.('success', '已保存'); return true;
                }
                await releaseMaterial(userId, deletion.id);
            }
            const intended = deletion ? undefined : intents.current.get(fingerprint);
            const reusable = intended && (options.restoreId || (!edited.has(intended) && !await materialConfirmed(userId, intended)));
            const id = queued?.id || (reusable ? intended : undefined) || crypto.randomUUID();
            intents.current.set(fingerprint, id);
            let word: Word = { ...input, id, timestamp: Date.now() };
            if (queued) {
                if (JSON.stringify(wordBody(word)) !== JSON.stringify(queued.body)) { if (isCurrent()) showToast?.('error', '此词已有不同的待同步版本，请先处理或丢弃该版本；当前草稿已保留。'); return false; }
                word = queued.record as Word;
            } else if (!options.restoreId) {
                const additions = new Set(operations.filter(op => op.action === 'add' && !edited.has(op.record_id)).map(op => op.record_id));
                const existing = (await readMaterials<Word>(userId, 'word')).find(item => !additions.has(item.id) && same(item));
                if (existing) {
                    // 上次没等到确认、随后自动同步成功的，就是这次要存的这一条；期间改过内容的不算
                    const mine = existing.id === intended && sameContent(existing, input) && await materialConfirmed(userId, existing.id);
                    intents.current.delete(fingerprint); if (!mine) options.onKept?.();
                    if (isCurrent() && !options.silent) showToast?.(mine ? 'success' : 'info', mine ? '已保存' : '该词已在生词本中');
                    return isCurrent();
                }
            }
            if (!isCurrent()) return false;
            const dependency = options.dependency || deletion?.id;
            if (dependency || options.restoreId) {
                await enqueueMaterial({ id, user_id: userId, kind: 'word', action: 'add', record_id: id, record: word, body: wordBody(word), depends_on: dependency, restore_of: options.restoreId });
            } else await addPendingWord(word, userId);
            if (!isCurrent()) return false;
            await loadLocal(); onPendingChange?.();
            // 云端不肯删的，要用户处理后才会同步，不能说会自动同步
            const refused = async () => Boolean(dependency && (await materialOperation(userId, dependency))?.status === 'failed');
            if (!(options.restoreId ? online.current : isOnline)) {
                if (!options.silent) showToast?.('info', !options.restoreId ? '已保存到本机，联网后同步' : await refused() ? '已恢复到本机。之前的删除没有成功，请到设置里处理' : '已恢复到本机，联网后同步');
                intents.current.delete(fingerprint); return true;
            }
            await retryMaterialOperation(userId, id);
            const result = await syncMaterialOperations(userId); if (!isCurrent()) return false;
            await loadLocal(); onPendingChange?.();
            const saved = await confirmedRecordId(userId, id);
            // 撤销时连不上网：已经放回本机并排队，撤销就算完成了
            if (!saved && options.restoreId && (await materialOperation(userId, id))?.status === 'pending' && !await refused()) { if (isCurrent()) showToast?.('info', '已恢复到本机，稍后自动同步'); return isCurrent(); }
            if (!saved) { showToast?.('error', result.errors[0] || '尚未确认保存，已保留草稿和待同步请求，可重试。'); return false; }
            intents.current.delete(fingerprint);
            // 另一台设备已经加过同一个词：云端保留原来那一条，不能说成这次的内容已保存。
            if (saved !== id) { options.onKept?.(); if (!options.silent) showToast?.('info', options.restoreId ? notRestored(word) : '该词已在生词本中，保留原来的内容'); }
            // 删除已经发到云端才会走到这里，复习进度跟着原来那条一起删了
            else if (!options.silent) showToast?.('success', options.restoreId ? '已恢复，复习进度重新开始' : '已保存');
            return true;
        } catch { if (isCurrent()) showToast?.('error', '保存未完成，草稿已保留，请重试或检查本机存储。'); return false; }
        // 中途退出登录也要归还计数，否则同一账号重新登录后表单会一直停在“保存中”。
        finally { setBusy(old => old.owner === userId ? { ...old, count: Math.max(0, old.count - 1) } : old); }
    }, [userId, isCurrent, isOnline, loadLocal, showToast, onPendingChange]);
    const addWord = useCallback((word: NewWord, options?: SaveOptions) => save(word, options), [save]);
    const addWords = useCallback(async (items: NewWord[], options: SaveOptions = {}): Promise<boolean> => {
        if (!userId || !isCurrent() || !items.length) return false;
        let complete = true;
        // 每项都先持久化；部分成功后重试仍通过规范词去重和稳定请求 ID 保留已确认结果。
        for (const item of items) { if (!isCurrent()) return false; if (await save(item, { ...options, silent: true })) options.onSaved?.(item); else complete = false; }
        return complete;
    }, [userId, isCurrent, save]);
    const deleteWord = useCallback(async (id: string): Promise<Word | null> => {
        if (!userId || !isCurrent()) return null;
        const word = valuesRef.current.find(item => item.id === id); if (!word) return null;
        try {
            const operation = await markWordDeleted(id, userId, UNDO_HOLD); if (!isCurrent()) return null;
            for (const fingerprint of intents.current.keys()) if (fingerprint.startsWith(`${userId}:`)) intents.current.delete(fingerprint);
            await loadLocal(); pendingNotice();
            const forgetAudio = () => { void deleteCachedAudio(generateCacheKey(word.language, word.word)).catch(() => {}); };
            if (operation) sendAfterUndo(operation, forgetAudio); else forgetAudio();
            return word;
        } catch { if (isCurrent()) showToast?.('error', '无法保存删除操作，词汇仍保留。'); return null; }
    }, [userId, isCurrent, loadLocal, sendAfterUndo, onPendingChange, showToast]);
    const restoreWord = useCallback(async (word: Word): Promise<boolean> => {
        if (!userId || !isCurrent()) return false;
        try {
            if (await cancelUnsentMaterial(userId, 'word', word.id, 'delete')) { await loadLocal(); pendingNotice(); }
            const operations = (await getMaterialOperations(userId)).filter(op => op.kind === 'word');
            // 已经恢复，或撤销前又手动加回了同一个词：不再生成第二份。
            const words = await readMaterials<Word>(userId, 'word');
            const existing = words.find(item => item.id === word.id) || words.find(item => sameWord(item, word));
            if (existing && !operations.some(op => op.record_id === existing.id && op.restore_of === word.id)) {
                // 期间另一个词改成了同样的写法：删掉的那一条回不来，要照实说。
                const back = existing.id === word.id || sameContent(existing, word);
                if (isCurrent()) showToast?.(back ? 'success' : 'info', back ? '已恢复' : notRestored(word)); return true;
            }
            const deletion = operations.find(op => op.record_id === word.id && op.action === 'delete');
            const { id: _, timestamp: __, ...input } = word;
            return save(input, { restoreId: word.id, dependency: deletion?.id });
        } catch { if (isCurrent()) showToast?.('error', '恢复未完成，请重试。'); return false; }
    }, [userId, isCurrent, loadLocal, onPendingChange, save, showToast]);
    const updateWordExample = useCallback(async (id: string, example: string, exampleCn: string, basis?: Word): Promise<boolean> => {
        if (!userId || !isCurrent()) return false;
        const word = valuesRef.current.find(item => item.id === id); if (!word) return false;
        // AI 写例句要几秒，期间自己改过这个词，就以自己改的为准。
        if (basis && (word.word !== basis.word || word.example !== basis.example)) { showToast?.('info', '这个词刚改过，没有换例句。'); return false; }
        const fingerprint = `${userId}:example:${id}:${example}:${exampleCn}`;
        const requestId = intents.current.get(fingerprint) || crypto.randomUUID(); intents.current.set(fingerprint, requestId);
        try {
            const addition = (await getMaterialOperations(userId)).find(op => op.kind === 'word' && op.record_id === id && op.action === 'add');
            await enqueueMaterial({ id: requestId, user_id: userId, kind: 'word', action: 'update', record_id: id, record: { ...word, example, exampleCn }, body: { example, example_cn: exampleCn }, depends_on: addition?.id });
            if (!isCurrent()) return false;
            await loadLocal(); pendingNotice();
            if (isOnline) { await retryMaterialOperation(userId, requestId); await syncMaterialOperations(userId); if (!isCurrent()) return false; await loadLocal(); pendingNotice(); if (!await materialConfirmed(userId, requestId)) { showToast?.('error', '例句尚未同步，已保留更新供重试。'); return false; } }
            intents.current.delete(fingerprint); return true;
        } catch { if (isCurrent()) showToast?.('error', '更新例句失败，请重试。'); return false; }
    }, [userId, isCurrent, isOnline, loadLocal, onPendingChange, showToast]);
    const getFilteredWords = useCallback((activeTab: string, searchQuery: string, todayFilter: boolean) => {
        // 与收藏句搜索一致：忽略首尾空白（手机输入法常自动补空格）与大小写。
        const query = searchQuery.trim().toLowerCase();
        return words.filter(word =>
            (activeTab === 'all' || activeTab === 'saved' || word.language === activeTab)
            && (!query || word.word.toLowerCase().includes(query) || word.meaning.toLowerCase().includes(query))
            && (!todayFilter || word.date === today));
    }, [words, today]);
    const getGroupedByDate = useCallback((items: Word[]) => items.reduce<Record<string, Word[]>>((groups, word) => { (groups[word.date] ||= []).push(word); return groups; }, {}), []);
    const stats = useMemo(() => ({ total: words.length, en: words.filter(word => word.language === 'en').length, de: words.filter(word => word.language === 'de').length, today: words.filter(word => word.date === today).length }), [words, today]);
    return { words, pendingWordIds, loading, syncing: busy.owner === userId && busy.count > 0, addWord, addWords, deleteWord, updateWordExample, restoreWord, getFilteredWords, getGroupedByDate, stats, refreshFromServer };
}
export default useWords;
