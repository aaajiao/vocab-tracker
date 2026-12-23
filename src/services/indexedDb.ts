/**
 * 共用的 IndexedDB 连接：打开失败、版本变化或连接被浏览器断开后都会重新打开。
 * iOS 把后台网页的存储进程回收、或用户清理网站数据时，旧连接会一直抛 InvalidStateError，
 * 若继续复用，本次会话里的保存与读取都会失败，直到刷新页面。
 */
export function createConnection(name: string, version: number, upgrade: (database: IDBDatabase, event: IDBVersionChangeEvent) => void): () => Promise<IDBDatabase> {
    let current: Promise<IDBDatabase> | null = null;
    const open = (): Promise<IDBDatabase> => {
        const opening: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(name, version);
            const forget = () => { if (current === opening) current = null; };
            request.onupgradeneeded = event => upgrade(request.result, event);
            request.onerror = () => { forget(); reject(request.error); };
            request.onsuccess = () => {
                const database = request.result;
                database.onclose = forget;
                database.onversionchange = () => { database.close(); forget(); };
                resolve(database);
            };
        });
        return opening;
    };
    return async () => {
        const opening = current ||= open();
        const database = await opening;
        try {
            // 空的只读事务会立即结束，仅用来确认连接仍然可用。
            database.transaction(database.objectStoreNames[0], 'readonly');
            return database;
        } catch {
            if (current === opening) current = null;
            return current ||= open();
        }
    };
}
