import { useState, useCallback, useRef } from 'react';

export interface DeletedItem {
    id: string;
    type: 'word' | 'sentence';
    label: string;
    restore: () => Promise<boolean>;
}

export function useUndo() {
    const [deletedItem, setDeletedItem] = useState<DeletedItem | null>(null);
    const restoringRef = useRef(false);
    const markDeleted = useCallback((item: DeletedItem) => setDeletedItem(item), []);
    const handleUndo = useCallback(async (): Promise<boolean> => {
        if (!deletedItem || restoringRef.current) return false;
        restoringRef.current = true;
        try {
            const restored = await deletedItem.restore();
            if (restored) setDeletedItem((current) => current === deletedItem ? null : current);
            return restored;
        } catch { return false; }
        finally { restoringRef.current = false; }
    }, [deletedItem]);
    const dismiss = useCallback(() => setDeletedItem(null), []);
    // 在设置里停止了那次删除，这一条会自己回到列表，提示就该收掉。刚删除时列表可能还没更新，要先看到它消失过。
    const goneRef = useRef<DeletedItem | null>(null);
    const noteListed = useCallback((item: DeletedItem, listed: boolean) => {
        if (!listed) goneRef.current = item;
        else if (goneRef.current === item) setDeletedItem((current) => current === item ? null : current);
    }, []);
    return { deletedItem, markDeleted, handleUndo, dismiss, noteListed };
}

export default useUndo;
