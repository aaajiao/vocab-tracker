import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { learningRequest, learningErrorMessage } from '../services/learningApi';
import { getMaterialOperations, materialConfirmed, materialOperation, materialRevision, replaceMaterials, readMaterials, type MaterialKind, type MaterialValue } from '../services/materialStore';
import { notifyMaterialsChanged, syncMaterialOperations } from '../services/materialQueue';
import { UNDO_HOLD } from '../constants';

const REFRESH_ATTEMPTS = 3;

export function useMaterialCollection<T extends MaterialValue>({ userId, isOnline, kind, decode, onError, onLoadComplete }: {
    userId: string | undefined; isOnline: boolean; kind: MaterialKind;
    decode: (row: Record<string, unknown>) => T; onError?: (message: string) => void; onLoadComplete?: () => void;
}) {
    const [view, setView] = useState<{ owner?: string; values: T[]; pendingIds: string[] }>({ owner: userId, values: [], pendingIds: [] });
    const [loading, setLoading] = useState(true);
    const owner = useRef(userId); owner.current = userId;
    const online = useRef(isOnline); online.current = isOnline;
    const undoTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
    const mounted = useRef(true); const controller = useRef<AbortController | null>(null);
    const localGeneration = useRef(0);
    const latestRefresh = useRef<Promise<boolean | undefined> | null>(null);
    const readyOwner = useRef<string | undefined>(undefined);
    const callbacks = useRef({ onError, onLoadComplete }); callbacks.current = { onError, onLoadComplete };
    const values = view.owner === userId ? view.values : [];
    const valuesRef = useRef(values); valuesRef.current = values;
    const isCurrent = useCallback(() => mounted.current && owner.current === userId && Boolean(userId), [userId]);
    const loadLocal = useCallback(async () => {
        if (!userId) return;
        const generation = ++localGeneration.current;
        const next = await readMaterials<T>(userId, kind);
        // 仅新增尚未确认的记录算“未入库”；例句更新或删除等待同步的词早已在云端。
        const pendingIds = (await getMaterialOperations(userId)).filter(op => op.kind === kind && op.action === 'add').map(op => op.record_id);
        next.sort((a, b) => (('timestamp' in b ? b.timestamp : Date.parse(b.created_at)) - ('timestamp' in a ? a.timestamp : Date.parse(a.created_at))));
        if (isCurrent() && generation === localGeneration.current) {
            readyOwner.current = userId; valuesRef.current = next; setView({ owner: userId, values: next, pendingIds }); setLoading(false);
        }
    }, [userId, kind, isCurrent]);
    /** 读取一次。被更新的一次刷新取代时为 undefined。 */
    const load = useCallback(async (): Promise<boolean | undefined> => {
        if (!userId) return undefined;
        let saved = false;
        controller.current?.abort(); const active = new AbortController(); controller.current = active;
        const valid = () => isCurrent() && !active.signal.aborted;
        if (valid() && readyOwner.current !== userId) setLoading(true);
        try {
            await loadLocal(); if (!valid()) return undefined;
            if (!isOnline) return false;
            // 下载期间若本机又有保存或删除，这份快照可能已过期，不能写入；重新下载，而不是悄悄放弃整次刷新。
            for (let attempt = 0; attempt < REFRESH_ATTEMPTS; attempt++) {
                const revision = await materialRevision(userId, kind); const rows: T[] = []; let offset = 0;
                for (;;) {
                    const page = await learningRequest<Record<string, unknown>[]>(`/${kind === 'word' ? 'words' : 'sentences'}?limit=100&offset=${offset}`, { userId, signal: active.signal });
                    if (!valid()) return undefined;
                    rows.push(...page.data.map(decode));
                    if (!page.meta?.has_more) break;
                    const next = page.meta.next_offset;
                    if (typeof next !== 'number' || !Number.isInteger(next) || next <= offset) throw new Error('分页无效');
                    offset = next;
                }
                if (!valid()) return undefined;
                saved = await replaceMaterials(userId, kind, rows, revision);
                if (saved || !valid()) break;
            }
            if (valid()) await loadLocal();
        } catch (error) { if (!valid()) return undefined; callbacks.current.onError?.(learningErrorMessage(error)); return false; }
        finally { if (valid()) { readyOwner.current = userId; setLoading(false); callbacks.current.onLoadComplete?.(); } }
        return saved;
    }, [userId, kind, isOnline, decode, isCurrent, loadLocal]);
    /** true 表示已经把云端的最新内容读到本机，false 表示没有读成。被取代时以取代它的那一次为准；退出登录后没有结果，为 undefined。 */
    const refreshFromServer = useCallback((): Promise<boolean | undefined> => {
        const request: Promise<boolean | undefined> = load().then(done => done === undefined && latestRefresh.current !== request ? latestRefresh.current ?? undefined : done);
        latestRefresh.current = request;
        return request;
    }, [load]);
    /** 撤销期限过后才发送删除；期间撤销只需取消本机请求，云端记录和复习进度不受影响。 */
    const sendAfterUndo = useCallback((operationId: string, onDeleted: () => void) => {
        if (!userId) return;
        const timer = setTimeout(async () => {
            undoTimers.current.delete(timer);
            try {
                const waiting = async () => { const op = await materialOperation(userId, operationId); return op?.status === 'pending' && !op.attempted; };
                if (isCurrent() && online.current && await waiting()) {
                    await syncMaterialOperations(userId);
                    // 复用的上一轮同步可能在期限到达前就已扫描完队列，再补发一次。
                    if (isCurrent() && await waiting()) await syncMaterialOperations(userId);
                } else notifyMaterialsChanged(userId);
                if (await materialOperation(userId, operationId) || await materialConfirmed(userId, operationId)) onDeleted();
            } catch { /* 请求仍在本机队列中，由定时同步继续发送。 */ }
        }, UNDO_HOLD + 50);
        undoTimers.current.add(timer);
    }, [userId, isCurrent]);
    useEffect(() => {
        const timers = undoTimers.current;
        return () => { timers.forEach(clearTimeout); timers.clear(); };
    }, [userId]);
    useEffect(() => {
        mounted.current = true;
        if (userId) void refreshFromServer(); else setLoading(false);
        return () => { mounted.current = false; controller.current?.abort(); };
    }, [userId, refreshFromServer]);
    useEffect(() => {
        const listener = (event: Event) => { const changed = (event as CustomEvent<{ userId?: string }>).detail?.userId; if (!changed || changed === userId) void loadLocal(); };
        window.addEventListener('vocab-material-change', listener);
        return () => window.removeEventListener('vocab-material-change', listener);
    }, [userId, loadLocal]);
    const pendingIds = useMemo(() => new Set(view.owner === userId ? view.pendingIds : []), [view, userId]);
    return { values, valuesRef, pendingIds, loading: userId && readyOwner.current !== userId ? loading || view.owner !== userId : loading, isCurrent, loadLocal, refreshFromServer, sendAfterUndo };
}
