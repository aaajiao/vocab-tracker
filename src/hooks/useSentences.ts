import { useState, useCallback, useMemo, useRef } from 'react';
import type { SavedSentence, SentenceInput } from '../types';
import { deleteCachedAudio, generateCacheKey } from '../services/audioCache';
import { addPendingSentence, markSentenceDeleted, sentenceBody, withSentenceDefaults } from '../services/sentencesCache';
import { cancelUnsentMaterial, enqueueMaterial, getMaterialOperations, isHeld, materialConfirmed, materialOperation, confirmedRecordId, readMaterials, releaseMaterial } from '../services/materialStore';
import { retryMaterialOperation, syncMaterialOperations, sentenceFromApi } from '../services/materialQueue';
import { findSentence } from '../services/entries';
import { sentenceIdentity } from '../services/sameText';
import { useMaterialCollection } from './useMaterialCollection';
import { UNDO_HOLD } from '../constants';
const OTHER_VERSION = '这句话已有不同的待同步版本，请先处理或丢弃该版本；当前草稿已保留。';
const NOT_RESTORED = '生词本里已经有这句话了，删掉的那一条没有恢复。';
interface Props { userId: string | undefined; isOnline?: boolean; showToast?: (type: 'success' | 'error' | 'info', message: string) => void; onPendingChange?: () => void }
export function useSentences({ userId, isOnline = true, showToast, onPendingChange }: Props) {
    const { values: savedSentences, valuesRef, pendingIds: pendingSentenceIds, loading, isCurrent, loadLocal, refreshFromServer, sendAfterUndo } = useMaterialCollection<SavedSentence>({ userId, isOnline, kind: 'sentence', decode: sentenceFromApi, onError: message => showToast?.('error', message) });
    const [saving, setSaving] = useState<{ owner?: string; id: string | null }>({ owner: userId, id: null });
    const intents = useRef(new Map<string, SavedSentence>());
    // 撤销提示拿着删除那一刻的函数，期间可能已经断网，要看现在的网络状态
    const online = useRef(isOnline); online.current = isOnline;
    const save = useCallback(async (input: SentenceInput, message = '已收藏', restored?: SavedSentence): Promise<boolean> => {
        if (!userId || !isCurrent()) return false;
        const fingerprint = `${userId}:${restored ? `restore:${restored.id}` : JSON.stringify(input)}`;
        setSaving({ owner: userId, id: input.sentence });
        try {
            const operations = (await getMaterialOperations(userId)).filter(op => op.kind === 'sentence');
            const deletion = operations.filter(op => op.action === 'delete' && (restored ? op.record_id === restored.id
                : (op.record as SavedSentence).sentence === input.sentence && op.record.language === input.language)).slice(-1)[0];
            // 待同步的收藏后来又改过，已经是另一句，不当作这次的请求。
            const edited = new Set(operations.filter(op => op.action === 'update').map(op => op.record_id));
            const queued = operations.find(op => op.action === 'add' && !edited.has(op.record_id) && (op.record as SavedSentence).sentence === input.sentence && op.record.language === input.language
                && (!deletion || (op.sequence || 0) > (deletion.sequence || 0)) && (!restored || op.restore_of === restored.id));
            if (deletion && !queued && isHeld(deletion)) {
                // 刚取消收藏又重新收藏：取消尚未发送的删除，保留原收藏及其解析。
                if (!restored && (deletion.record as SavedSentence).sentence_cn === input.sentenceCn && !operations.some(op => op.action === 'add' && op.record_id === deletion.record_id)
                    && await cancelUnsentMaterial(userId, 'sentence', deletion.record_id, 'delete')) {
                    if (!isCurrent()) return false;
                    await loadLocal(); onPendingChange?.(); showToast?.('success', message); return true;
                }
                await releaseMaterial(userId, deletion.id);
            }
            const intended = deletion ? undefined : intents.current.get(fingerprint);
            const reusable = intended && (restored || (!edited.has(intended.id) && !await materialConfirmed(userId, intended.id)));
            let sentence = queued?.record as SavedSentence | undefined || (reusable ? intended : undefined);
            if (!sentence) sentence = withSentenceDefaults({ id: crypto.randomUUID(), sentence: input.sentence, sentence_cn: input.sentenceCn,
                language: input.language, scene: input.scene, source_type: input.sourceType, source_words: input.sourceWords,
                keywords: input.keywords, grammar: input.grammar, created_at: restored?.created_at || new Date().toISOString() });
            intents.current.set(fingerprint, sentence);
            const requested = withSentenceDefaults({ ...sentence, sentence: input.sentence, sentence_cn: input.sentenceCn, language: input.language,
                scene: input.scene, source_type: input.sourceType, source_words: input.sourceWords, keywords: input.keywords, grammar: input.grammar });
            if (queued && JSON.stringify(sentenceBody(requested)) !== JSON.stringify(queued.body)) { if (isCurrent()) showToast?.('error', OTHER_VERSION); return false; }
            const same = queued || restored ? undefined : findSentence(await readMaterials<SavedSentence>(userId, 'sentence'), input.sentence, input.language);
            if (same) {
                // 那一份还没确认存好，内容又不一样：不能当作存过了，改好的草稿会跟着表单一起关掉
                const unsent = operations.some(op => op.action === 'add' && op.record_id === same.id);
                if (unsent && (same.sentence !== input.sentence || same.sentence_cn !== input.sentenceCn)) { if (isCurrent()) showToast?.('error', OTHER_VERSION); return false; }
                if (isCurrent()) showToast?.('info', '这句话已经存过了'); return isCurrent();
            }
            if (!isCurrent()) return false;
            if (deletion || restored) await enqueueMaterial({ id: sentence.id, user_id: userId, kind: 'sentence', action: 'add', record_id: sentence.id, record: sentence, body: sentenceBody(sentence), depends_on: deletion?.id, restore_of: restored?.id });
            else await addPendingSentence(sentence, userId);
            if (!isCurrent()) return false;
            await loadLocal(); onPendingChange?.();
            // 云端不肯删的，要用户处理后才会同步，不能说会自动同步
            const refused = async () => Boolean(deletion && (await materialOperation(userId, deletion.id))?.status === 'failed');
            if (!(restored ? online.current : isOnline)) {
                showToast?.('info', !restored ? '已保存到本机，联网后同步' : await refused() ? '已恢复到本机。之前的删除没有成功，请到设置里处理' : '已恢复到本机，联网后同步');
                intents.current.delete(fingerprint); return true;
            }
            await retryMaterialOperation(userId, sentence.id);
            const result = await syncMaterialOperations(userId); if (!isCurrent()) return false;
            await loadLocal(); onPendingChange?.();
            const saved = await confirmedRecordId(userId, sentence.id);
            if (!saved && restored && (await materialOperation(userId, sentence.id))?.status === 'pending' && !await refused()) { if (isCurrent()) showToast?.('info', '已恢复到本机，稍后自动同步'); return isCurrent(); }
            if (!saved) { showToast?.('error', result.errors[0] || '尚未确认保存，草稿和原请求已保留，可重试。'); return false; }
            intents.current.delete(fingerprint);
            // 另一台设备已经存过同一句：云端保留原来那一条。
            if (saved === sentence.id) showToast?.('success', message); else showToast?.('info', restored ? NOT_RESTORED : '这句话已经存过了，保留原来的内容');
            return true;
        } catch { if (isCurrent()) showToast?.('error', '保存未完成，草稿已保留，请重试或检查本机存储。'); return false; }
        finally { setSaving(old => old.owner === userId ? { owner: userId, id: null } : old); }
    }, [userId, isCurrent, isOnline, loadLocal, showToast, onPendingChange]);
    const saveSentence = useCallback((input: SentenceInput, message?: string) => save(input, message), [save]);
    const unsaveSentence = useCallback(async (id: string): Promise<SavedSentence | null> => {
        if (!userId || !isCurrent()) return null;
        const sentence = valuesRef.current.find(item => item.id === id); if (!sentence) return null;
        try {
            const operation = await markSentenceDeleted(id, userId, UNDO_HOLD); if (!isCurrent()) return null;
            for (const fingerprint of intents.current.keys()) if (fingerprint.startsWith(`${userId}:`)) intents.current.delete(fingerprint);
            await loadLocal(); onPendingChange?.();
            const forgetAudio = () => { void deleteCachedAudio(generateCacheKey(sentence.language, sentence.sentence)).catch(() => {}); };
            if (operation) sendAfterUndo(operation, forgetAudio); else forgetAudio();
            return sentence;
        } catch { if (isCurrent()) showToast?.('error', '无法保存删除操作，句子仍保留。'); return null; }
    }, [userId, isCurrent, loadLocal, sendAfterUndo, onPendingChange, showToast]);
    const restoreSentence = useCallback(async (sentence: SavedSentence): Promise<boolean> => {
        if (!userId || !isCurrent()) return false;
        try {
            if (await cancelUnsentMaterial(userId, 'sentence', sentence.id, 'delete')) { await loadLocal(); onPendingChange?.(); }
            const operations = (await getMaterialOperations(userId)).filter(op => op.kind === 'sentence');
            // 已经恢复，或撤销前又重新收藏了同一句：不再生成第二份。
            const sentences = await readMaterials<SavedSentence>(userId, 'sentence');
            const existing = sentences.find(item => item.id === sentence.id) || sentences.find(item => item.sentence === sentence.sentence && item.language === sentence.language);
            if (existing && !operations.some(op => op.record_id === existing.id && op.restore_of === sentence.id)) {
                const back = existing.id === sentence.id || existing.sentence_cn === sentence.sentence_cn;
                if (isCurrent()) showToast?.(back ? 'success' : 'info', back ? '已恢复' : NOT_RESTORED); return true;
            }
            return save({ sentence: sentence.sentence, sentenceCn: sentence.sentence_cn, language: sentence.language, scene: sentence.scene,
                sourceType: sentence.source_type, sourceWords: sentence.source_words, keywords: sentence.keywords, grammar: sentence.grammar }, '已恢复，复习进度重新开始', sentence);
        } catch { if (isCurrent()) showToast?.('error', '恢复未完成，请重试。'); return false; }
    }, [userId, isCurrent, loadLocal, onPendingChange, save, showToast]);
    // 与保存时的查重一致：只差句号的一句已经存过，例句旁的星标也要是亮的。同一句既收藏过又自己存过的，先给出收藏的那一条
    const saved = useMemo(() => {
        const copies = new Map<string, SavedSentence>();
        for (const item of savedSentences) {
            const key = `${item.language}:${sentenceIdentity(item.sentence)}`;
            if ((copies.get(key)?.source_type ?? 'input') === 'input') copies.set(key, item);
        }
        return copies;
    }, [savedSentences]);
    const findSaved = useCallback((sentence: string, language: 'en' | 'de') => saved.get(`${language}:${sentenceIdentity(sentence)}`) ?? null, [saved]);
    return { savedSentences, pendingSentenceIds, loading, savingId: saving.owner === userId ? saving.id : null, saveSentence, unsaveSentence, restoreSentence, findSaved, refreshFromServer };
}
export default useSentences;
