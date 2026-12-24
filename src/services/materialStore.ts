import type { Word, SavedSentence } from '../types';
import { createConnection } from './indexedDb';

export type MaterialKind = 'word' | 'sentence';
export type MaterialValue = Word | SavedSentence;
export interface MaterialOperation {
    sequence?: number;
    id: string;
    user_id: string;
    kind: MaterialKind;
    action: 'add' | 'delete' | 'update';
    record_id: string;
    record: MaterialValue;
    body: Record<string, unknown>;
    status: 'pending' | 'failed';
    attempted: boolean;
    attempts: number;
    error?: string;
    created_at: string;
    depends_on?: string;
    restore_of?: string;
    /** 可撤销期限（毫秒时间戳）：到期前不发送，撤销时直接取消，云端记录和复习进度原样保留。 */
    hold_until?: number;
    /** 被这次删除或新修改取代的、云端已拒绝的旧修改；撤销时放回队列。 */
    replaced?: MaterialOperation[];
}
// 撤销期只有几秒；剩余时间过长说明设备时钟被往回调过，按已到期处理。
const MAX_HOLD = 60_000;
export const isHeld = (op: MaterialOperation, now = Date.now()) => (op.hold_until || 0) > now && op.hold_until! - now <= MAX_HOLD;
/** 修改请求用云端的字段名；本机的单词记录只有例句翻译这一项名字不同。 */
export function applyChanges(value: MaterialValue, body: Record<string, unknown>): MaterialValue {
    const { example_cn, ...rest } = body;
    return { ...value, ...rest, ...(example_cn === undefined ? {} : { exampleCn: example_cn }) } as MaterialValue;
}
interface StoredRecord { key: string; user_id: string; kind: MaterialKind; value: MaterialValue }
interface Receipt { key: string; user_id: string; id: string; result_id: string; body: string }
const NAME = 'vocab-tracker-materials-v2';
const key = (owner: string, kind: MaterialKind, id: string) => `${owner}:${kind}:${id}`;
const ownerRequired = (owner: string) => { if (!owner) throw new Error('请先登录，再保存本机数据。'); };
function request<T>(value: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => { value.onsuccess = () => resolve(value.result); value.onerror = () => reject(value.error); });
}
function complete(tx: IDBTransaction): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error || new Error('本机数据未保存')); });
    void promise.catch(() => {}); return promise;
}
const db = createConnection(NAME, 1, database => {
    const records = database.createObjectStore('records', { keyPath: 'key' });
    records.createIndex('owner_kind', ['user_id', 'kind']);
    const operations = database.createObjectStore('operations', { keyPath: 'sequence', autoIncrement: true });
    operations.createIndex('owner', 'user_id');
    operations.createIndex('identity', ['user_id', 'id'], { unique: true });
    database.createObjectStore('revisions', { keyPath: 'key' });
    const receipts = database.createObjectStore('receipts', { keyPath: 'key' });
    receipts.createIndex('owner', 'user_id');
});
/** 从给定操作出发，找出同一批记录里依赖它们的全部后续操作（含自身）。 */
function dependentsOf(entries: MaterialOperation[], ids: string[]): Set<string> {
    const found = new Set(ids);
    for (let changed = true; changed;) { changed = false; for (const op of entries) if (op.depends_on && found.has(op.depends_on) && !found.has(op.id)) { found.add(op.id); changed = true; } }
    return found;
}
async function bump(tx: IDBTransaction, owner: string, kind: MaterialKind) {
    const store = tx.objectStore('revisions'); const id = `${owner}:${kind}`;
    const previous = await request<{ key: string; value: number } | undefined>(store.get(id));
    store.put({ key: id, value: (previous?.value || 0) + 1 });
}
export async function materialRevision(owner: string, kind: MaterialKind): Promise<number> {
    ownerRequired(owner);
    return (await request<{ value: number } | undefined>((await db()).transaction('revisions').objectStore('revisions').get(`${owner}:${kind}`)))?.value || 0;
}
export async function getMaterialOperations(owner: string): Promise<MaterialOperation[]> {
    if (!owner) return [];
    return (await request<MaterialOperation[]>((await db()).transaction('operations').objectStore('operations').index('owner').getAll(owner)))
        .sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
}
export async function materialOperation(owner: string, id: string): Promise<MaterialOperation | undefined> {
    if (!owner) return undefined;
    return request((await db()).transaction('operations').objectStore('operations').index('identity').get([owner, id]));
}
export async function materialConfirmed(owner: string, id: string): Promise<boolean> {
    if (!owner) return false;
    return Boolean(await request((await db()).transaction('receipts').objectStore('receipts').get(`${owner}:${id}`)));
}
export async function readMaterials<T extends MaterialValue>(owner: string, kind: MaterialKind): Promise<T[]> {
    if (!owner) return [];
    const tx = (await db()).transaction(['records', 'operations']);
    const [rows, operations] = await Promise.all([
        request<StoredRecord[]>(tx.objectStore('records').index('owner_kind').getAll([owner, kind])),
        request<MaterialOperation[]>(tx.objectStore('operations').index('owner').getAll(owner)),
    ]);
    const values = new Map(rows.map(row => [row.value.id, row.value]));
    for (const op of operations.sort((a, b) => (a.sequence || 0) - (b.sequence || 0))) {
        if (op.kind !== kind) continue;
        if (op.action === 'delete') values.delete(op.record_id);
        else if (op.action === 'add') values.set(op.record_id, op.record);
        else {
            // 只覆盖这次改动涉及的字段，不让过期的操作快照盖掉别处刚改的内容；清缓存后仍可显示完整的待同步材料。
            values.set(op.record_id, applyChanges(values.get(op.record_id) || op.record, op.body));
        }
    }
    return [...values.values()] as T[];
}
/** 快照只替换当前账号已同步缓存。待新增/删除/更新始终从队列投影。 */
export async function replaceMaterials(owner: string, kind: MaterialKind, values: MaterialValue[], expectedRevision?: number): Promise<boolean> {
    ownerRequired(owner);
    const tx = (await db()).transaction(['records', 'revisions'], 'readwrite'); const done = complete(tx);
    const revisions = tx.objectStore('revisions'); const revisionKey = `${owner}:${kind}`;
    const revision = (await request<{ value: number } | undefined>(revisions.get(revisionKey)))?.value || 0;
    if (expectedRevision !== undefined && revision !== expectedRevision) { await done; return false; }
    const store = tx.objectStore('records');
    const existing = await request<IDBValidKey[]>(store.index('owner_kind').getAllKeys([owner, kind]));
    existing.forEach(id => store.delete(id));
    for (const value of values) store.put({ key: key(owner, kind, value.id), user_id: owner, kind, value });
    revisions.put({ key: revisionKey, value: revision + 1 });
    await done; return true;
}
export async function enqueueMaterial(op: Omit<MaterialOperation, 'sequence' | 'status' | 'attempted' | 'attempts' | 'created_at'>): Promise<void> {
    ownerRequired(op.user_id);
    const tx = (await db()).transaction(['operations', 'receipts', 'revisions'], 'readwrite'); const done = complete(tx);
    const store = tx.objectStore('operations');
    const [existing, receipt] = await Promise.all([
        request<MaterialOperation | undefined>(store.index('identity').get([op.user_id, op.id])),
        request<Receipt | undefined>(tx.objectStore('receipts').get(`${op.user_id}:${op.id}`)),
    ]);
    if (existing || receipt) {
        if ((existing ? JSON.stringify(existing.body) : receipt!.body) !== JSON.stringify(op.body)) { tx.abort(); await done; }
        else await done;
        return;
    }
    const alias = op.action === 'add' ? undefined : await request<Receipt | undefined>(tx.objectStore('receipts').get(`${op.user_id}:${op.record_id}`));
    const resolved = alias ? { ...op, record_id: alias.result_id, record: { ...op.record, id: alias.result_id } } : op;
    let earlier = (await request<MaterialOperation[]>(store.index('owner').getAll(op.user_id)))
        .filter(item => item.kind === resolved.kind && item.record_id === resolved.record_id).sort((a, b) => (b.sequence || 0) - (a.sequence || 0));
    let replaced: MaterialOperation[] = [], { body } = resolved;
    if (resolved.action !== 'add') {
        // 云端已拒绝的旧修改随删除一起作废，否则删除会一直被它挡住。被拒绝的新增由 cancelUnsentMaterial 直接取消。
        const obsolete = dependentsOf(earlier, earlier.filter(item => item.action === 'update' && item.status === 'failed').map(item => item.id));
        replaced = earlier.filter(item => obsolete.has(item.id));
        replaced.forEach(item => store.delete(item.sequence!));
        earlier = earlier.filter(item => !obsolete.has(item.id));
        // 再改一次时把没存上的内容并进来，一次发送；earlier 从新到旧，后改的覆盖先改的。
        if (resolved.action === 'update') body = Object.assign({}, ...replaced.slice().reverse().map(item => item.body), body);
    }
    const prior = earlier[0];
    store.add({ ...resolved, body, ...(replaced.length ? { replaced } : {}), depends_on: resolved.depends_on || prior?.id, status: 'pending', attempted: false, attempts: 0, created_at: new Date().toISOString() });
    await bump(tx, op.user_id, op.kind); await done;
}
/** 与取消操作共享同一个事务锁，已取消的未发送请求绝不会被发送。 */
export async function claimMaterial(owner: string, id: string): Promise<MaterialOperation | undefined> {
    ownerRequired(owner);
    const tx = (await db()).transaction('operations', 'readwrite'); const done = complete(tx);
    const store = tx.objectStore('operations');
    const op = await request<MaterialOperation | undefined>(store.index('identity').get([owner, id]));
    if (!op || op.status !== 'pending') { await done; return undefined; }
    op.attempted = true; op.attempts++; store.put(op); await done; return op;
}
export async function failMaterial(op: MaterialOperation, message: string, permanent: boolean): Promise<void> {
    const tx = (await db()).transaction('operations', 'readwrite'); const done = complete(tx); const store = tx.objectStore('operations');
    const current = await request<MaterialOperation | undefined>(store.index('identity').get([op.user_id, op.id]));
    if (current) store.put({ ...current, status: permanent ? 'failed' : 'pending', error: message });
    await done;
}
/** 回执、缓存和移除队列在同一事务内，磁盘失败时仍能用原 UUID 恢复。 */
export async function acknowledgeMaterial(op: MaterialOperation, value?: MaterialValue): Promise<void> {
    const tx = (await db()).transaction(['records', 'operations', 'receipts', 'revisions'], 'readwrite'); const done = complete(tx);
    const operations = tx.objectStore('operations'); const records = tx.objectStore('records');
    const current = await request<MaterialOperation | undefined>(operations.index('identity').get([op.user_id, op.id]));
    if (!current) { await done; return; }
    if (op.action === 'delete') records.delete(key(op.user_id, op.kind, op.record_id));
    else if (value) {
        records.delete(key(op.user_id, op.kind, op.record_id));
        records.put({ key: key(op.user_id, op.kind, value.id), user_id: op.user_id, kind: op.kind, value });
        if (value.id !== op.record_id) {
            for (const later of await request<MaterialOperation[]>(operations.index('owner').getAll(op.user_id))) {
                if (later.sequence === op.sequence || later.kind !== op.kind || later.record_id !== op.record_id) continue;
                operations.put({ ...later, record_id: value.id, record: { ...later.record, id: value.id } });
            }
        }
    }
    tx.objectStore('receipts').put({ key: `${op.user_id}:${op.id}`, user_id: op.user_id, id: op.id, result_id: value?.id || op.record_id, body: JSON.stringify(op.body) });
    operations.delete(current.sequence!); await bump(tx, op.user_id, op.kind); await done;
}
export async function cancelUnsentMaterial(owner: string, kind: MaterialKind, recordId: string, action: 'add' | 'delete'): Promise<boolean> {
    ownerRequired(owner);
    const tx = (await db()).transaction(['operations', 'revisions'], 'readwrite'); const done = complete(tx); const store = tx.objectStore('operations');
    const entries = await request<MaterialOperation[]>(store.index('owner').getAll(owner));
    const found = entries.find(op => op.kind === kind && op.record_id === recordId && op.action === action);
    // 被云端明确拒绝的新增从未入库，与未发送的新增一样可以直接取消。
    if (!found || (found.attempted && !(action === 'add' && found.status === 'failed'))) { await done; return false; }
    // 取消未发送的新增时，一并移除尚未发送的依赖编辑。
    const removed = new Set(entries.filter(op => op.kind === kind && op.record_id === recordId && (action === 'add' || op.id === found.id)).map(op => op.id));
    for (const op of entries) {
        if (removed.has(op.id)) store.delete(op.sequence!);
        else if (op.depends_on && removed.has(op.depends_on)) store.put({ ...op, depends_on: undefined });
    }
    found.replaced?.forEach(op => store.put(op));
    await bump(tx, owner, kind); await done; return true;
}
/** 撤回一条被云端拒绝的修改：本机恢复成修改前的样子，之前没存上的修改放回队列。 */
export async function revertMaterialUpdate(owner: string, id: string): Promise<void> {
    ownerRequired(owner);
    const tx = (await db()).transaction(['operations', 'revisions'], 'readwrite'); const done = complete(tx); const store = tx.objectStore('operations');
    const op = await request<MaterialOperation | undefined>(store.index('identity').get([owner, id]));
    if (op?.action === 'update' && op.status === 'failed') {
        store.delete(op.sequence!); op.replaced?.forEach(item => store.put(item));
        // 保存期间排在它后面的操作不再等它。
        for (const later of await request<MaterialOperation[]>(store.index('owner').getAll(owner))) if (later.depends_on === id) store.put({ ...later, depends_on: undefined });
        await bump(tx, owner, op.kind);
    }
    await done;
}
/** 结束当前账号全部可撤销期限；返回是否有需要立即发送的删除。 */
export async function releaseHeldMaterials(owner: string): Promise<boolean> {
    if (!owner) return false;
    const tx = (await db()).transaction('operations', 'readwrite'); const done = complete(tx); const store = tx.objectStore('operations');
    const held = (await request<MaterialOperation[]>(store.index('owner').getAll(owner))).filter(op => op.status === 'pending' && isHeld(op));
    held.forEach(op => store.put({ ...op, hold_until: undefined }));
    await done; return held.length > 0;
}
/** 结束可撤销期限，让后续操作不必等待它自然到期。 */
export async function releaseMaterial(owner: string, id: string): Promise<void> {
    ownerRequired(owner);
    const tx = (await db()).transaction('operations', 'readwrite'); const done = complete(tx); const store = tx.objectStore('operations');
    const op = await request<MaterialOperation | undefined>(store.index('identity').get([owner, id]));
    if (op?.hold_until) store.put({ ...op, hold_until: undefined });
    await done;
}
export async function retryFailedMaterialOperations(owner: string): Promise<void> {
    ownerRequired(owner);
    const tx = (await db()).transaction('operations', 'readwrite'); const done = complete(tx); const store = tx.objectStore('operations');
    for (const op of await request<MaterialOperation[]>(store.index('owner').getAll(owner))) if (op.status === 'failed') store.put({ ...op, status: 'pending', error: undefined });
    await done;
}
export async function discardMaterialOperation(owner: string, id: string): Promise<void> {
    ownerRequired(owner);
    const tx = (await db()).transaction(['operations', 'revisions'], 'readwrite'); const done = complete(tx); const store = tx.objectStore('operations');
    const current = await request<MaterialOperation | undefined>(store.index('identity').get([owner, id]));
    if (current) {
        const entries = await request<MaterialOperation[]>(store.index('owner').getAll(owner));
        // 只连带作废同一条记录的后续操作；重新添加的同名词是另一条记录，解除依赖后继续同步。
        const discarded = dependentsOf(entries.filter(op => op.kind === current.kind && op.record_id === current.record_id), [current.id]);
        if (entries.some(op => op.id !== current.id && discarded.has(op.id) && op.attempted)) { tx.abort(); await done; return; }
        for (const op of entries) {
            if (discarded.has(op.id)) store.delete(op.sequence!);
            else if (op.depends_on && discarded.has(op.depends_on)) store.put({ ...op, depends_on: undefined });
        }
        await bump(tx, owner, current.kind);
    }
    await done;
}
export async function updateMaterialCache(owner: string, kind: MaterialKind, id: string, patch: Partial<MaterialValue>): Promise<void> {
    ownerRequired(owner);
    const tx = (await db()).transaction(['records', 'revisions'], 'readwrite'); const done = complete(tx); const store = tx.objectStore('records');
    const current = await request<StoredRecord | undefined>(store.get(key(owner, kind, id)));
    if (current) store.put({ ...current, value: { ...current.value, ...patch } });
    await bump(tx, owner, kind); await done;
}
export async function removeMaterialCache(owner: string, kind: MaterialKind, id: string): Promise<void> {
    ownerRequired(owner);
    const tx = (await db()).transaction(['records', 'revisions'], 'readwrite'); const done = complete(tx);
    tx.objectStore('records').delete(key(owner, kind, id)); await bump(tx, owner, kind); await done;
}

// 旧库无账号字段，只能导出或由用户明确丢弃。绝不自动上传、合并或归给当前账号。
async function legacyDatabase(name: string): Promise<IDBDatabase | null> {
    if (indexedDB.databases && !(await indexedDB.databases()).some(item => item.name === name)) return null;
    const opening = indexedDB.open(name);
    return new Promise((resolve, reject) => { opening.onsuccess = () => resolve(opening.result); opening.onerror = () => reject(opening.error); });
}
export async function readLegacyMaterialData(): Promise<{ words: unknown[]; word_operations: unknown[]; sentences: unknown[]; sentence_operations: unknown[]; local_storage_words: unknown }> {
    const read = async (name: string, store: string) => {
        const database = await legacyDatabase(name); if (!database) return [];
        try { return database.objectStoreNames.contains(store) ? await request<unknown[]>(database.transaction(store).objectStore(store).getAll()) : []; }
        finally { database.close(); }
    };
    let local: unknown = null;
    if (typeof localStorage !== 'undefined') { const text = localStorage.getItem('vocab-words-v4'); if (text) { try { local = JSON.parse(text); } catch { local = text; } } }
    const [words, word_operations, sentences, sentence_operations] = await Promise.all([
        read('vocab-tracker-words-cache', 'words'), read('vocab-tracker-words-cache', 'pending_operations'),
        read('vocab-tracker-sentences-cache', 'sentences'), read('vocab-tracker-sentences-cache', 'pending_operations'),
    ]);
    return { words, word_operations, sentences, sentence_operations, local_storage_words: local };
}
export async function discardLegacyMaterialData(): Promise<void> {
    for (const name of ['vocab-tracker-words-cache', 'vocab-tracker-sentences-cache']) {
        const database = await legacyDatabase(name); if (!database) continue;
        try { const stores = [...database.objectStoreNames]; if (stores.length) { const tx = database.transaction(stores, 'readwrite'); const done = complete(tx); stores.forEach(store => tx.objectStore(store).clear()); await done; } }
        finally { database.close(); }
    }
    if (typeof localStorage !== 'undefined') localStorage.removeItem('vocab-words-v4');
}
