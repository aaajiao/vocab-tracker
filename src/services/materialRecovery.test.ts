import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Word } from '../types';
import { claimMaterial, discardMaterialOperation, enqueueMaterial, getMaterialOperations, isHeld, releaseMaterial } from './materialStore';
import { getMaterialSyncStatus, syncMaterialOperations } from './materialQueue';
import { addPendingWord, getAllCachedWords, markWordDeleted, setCachedWords, wordBody } from './wordsCache';
import { LearningApiError } from './learningApi';

const request = vi.hoisted(() => vi.fn());
vi.mock('./learningApi', async original => ({ ...await original<typeof import('./learningApi')>(), learningRequest: request }));
vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));

const word = (patch: Partial<Word> = {}): Word => ({
    id: crypto.randomUUID(), word: 'Haus', meaning: '房子', language: 'de', example: 'Das Haus.', exampleCn: '房子。',
    category: 'daily', date: '2026-09-23', timestamp: Date.parse('2026-09-23T10:00:00Z'), etymology: '', ...patch,
});
const accept = async (_path: string, options: { method?: string; body?: Record<string, unknown> }) => ({ data: { ...options.body, created_at: '2026-09-23T10:00:00Z' } });
const editExample = (owner: string, value: Word) => enqueueMaterial({ id: crypto.randomUUID(), user_id: owner, kind: 'word', action: 'update',
    record_id: value.id, record: value, body: { example: 'Neu.', example_cn: '新。' } });

describe('同步队列在失败后的恢复', () => {
    let owner: string;
    beforeEach(() => { owner = crypto.randomUUID(); request.mockReset(); request.mockImplementation(accept); });

    it('可撤销期限内的删除不发送、不计入待同步；期限结束后照常发送', async () => {
        const value = word(); await setCachedWords([value], owner);
        const id = await markWordDeleted(value.id, owner, 60_000);
        expect(isHeld((await getMaterialOperations(owner))[0])).toBe(true);
        expect(await getAllCachedWords(owner)).toEqual([]); expect((await getMaterialSyncStatus(owner)).pending).toBe(0);
        expect((await syncMaterialOperations(owner)).synced).toBe(0); expect(request).not.toHaveBeenCalled();
        await releaseMaterial(owner, id!);
        expect((await syncMaterialOperations(owner)).synced).toBe(1); expect(request.mock.calls[0][1].method).toBe('DELETE');
    });
    it('例句更新被拒绝后仍能删除该词，并能重新添加同一个词', async () => {
        const old = word(), again = word(); await setCachedWords([old], owner); await editExample(owner, old);
        request.mockImplementation(async () => { throw new LearningApiError('not_found', '已删除', 404); });
        expect((await syncMaterialOperations(owner)).deadLettered).toBe(1);

        request.mockReset(); request.mockImplementation(accept);
        const deletion = await markWordDeleted(old.id, owner);
        await enqueueMaterial({ id: again.id, user_id: owner, kind: 'word', action: 'add', record_id: again.id, record: again, body: wordBody(again), depends_on: deletion });
        expect(await syncMaterialOperations(owner)).toMatchObject({ synced: 2, failed: 0, pending: 0 });
        expect(request.mock.calls.map(call => call[1].method)).toEqual(['DELETE', 'POST']);
        expect((await getAllCachedWords(owner)).map(item => item.id)).toEqual([again.id]);
    });
    it('被拒绝的新增可以直接删除，修正后的新增不受影响', async () => {
        const rejected = word(), fixed = word(); await addPendingWord(rejected, owner);
        request.mockImplementation(async () => { throw new LearningApiError('invalid_input', '格式', 400); });
        await syncMaterialOperations(owner);
        expect(await markWordDeleted(rejected.id, owner)).toBeUndefined(); expect(await getMaterialOperations(owner)).toEqual([]);

        request.mockReset(); request.mockImplementation(accept); await addPendingWord(fixed, owner);
        expect((await syncMaterialOperations(owner)).synced).toBe(1);
    });
    it('停止重试一条操作时，不丢弃另一条记录里重新添加的词', async () => {
        const old = word(), again = word(); await setCachedWords([old], owner);
        const deletion = await markWordDeleted(old.id, owner);
        await enqueueMaterial({ id: again.id, user_id: owner, kind: 'word', action: 'add', record_id: again.id, record: again, body: wordBody(again), depends_on: deletion });
        await discardMaterialOperation(owner, deletion!);
        expect((await getMaterialOperations(owner)).map(op => op.id)).toEqual([again.id]);
        expect((await syncMaterialOperations(owner)).synced).toBe(1);
    });
    it('一条请求反复遇到服务端错误时，后面的词仍能同步', async () => {
        const broken = word({ word: 'Kaputt' }), healthy = word({ word: 'Gesund' });
        await addPendingWord(broken, owner);
        for (let i = 0; i < 4; i++) await claimMaterial(owner, broken.id);
        await addPendingWord(healthy, owner);
        request.mockImplementation(async (path, options) => {
            if (options.body.word === 'Kaputt') throw new LearningApiError('unavailable', '稍后', 503);
            return accept(path, options);
        });
        expect(await syncMaterialOperations(owner)).toMatchObject({ synced: 1, failed: 1, pending: 1 });
        expect((await getMaterialOperations(owner)).map(op => op.id)).toEqual([broken.id]);
    });
    it('服务整体不可用时只试一条，不逐条等待超时', async () => {
        await addPendingWord(word({ word: 'Eins' }), owner); await addPendingWord(word({ word: 'Zwei' }), owner);
        request.mockImplementation(async () => { throw new LearningApiError('unavailable', '稍后', 503); });
        await syncMaterialOperations(owner); expect(request).toHaveBeenCalledTimes(1);
    });
});
