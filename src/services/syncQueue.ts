import { syncMaterialOperations, getMaterialSyncStatus, retryFailedMaterialOperations } from './materialQueue';
import { syncReviewEvents, getPendingReviewEventCount } from './reviewEventQueue';
/** deadLettered 是云端拒绝的词句，在设置里处理；refusedReviews 是云端拒绝的作答，在复习页处理。都已计入 failed。 */
export interface SyncResult { success: boolean; synced: number; merged: number; failed: number; deadLettered: number; refusedReviews: number; errors: string[] }
const running = new Map<string, Promise<SyncResult>>();
export async function syncPendingOperations(userId: string, options: { retryFailed?: boolean } = {}): Promise<SyncResult> {
    if (!userId) return { success: false, synced: 0, merged: 0, failed: 0, deadLettered: 0, refusedReviews: 0, errors: ['No user ID'] };
    if (options.retryFailed) await retryFailedMaterialOperations(userId);
    const previous = running.get(userId); if (previous) return previous;
    const promise = (async () => {
        try {
            // 两个队列互不依赖，同时开始：恢复网络时复习也会自己补发作答，晚一步就数不到它们了。
            const [materials, reviews] = await Promise.all([syncMaterialOperations(userId), syncReviewEvents(userId)]);
            return { success: materials.failed + reviews.failed === 0, synced: materials.synced + reviews.synced, merged: materials.merged,
                failed: materials.failed + reviews.failed, deadLettered: materials.deadLettered, refusedReviews: reviews.deadLettered,
                errors: [...materials.errors, ...reviews.errors] };
        } catch { return { success: false, synced: 0, merged: 0, failed: 1, deadLettered: 0, refusedReviews: 0, errors: ['本机同步未完成，请重试或导出待同步数据。'] }; }
    })();
    running.set(userId, promise);
    try { return await promise; } finally { if (running.get(userId) === promise) running.delete(userId); }
}
// 明确失败仍计入可见总数；自动重试判断应另看 pending，而不是把失败数据藏起来。
export async function getPendingCount(userId?: string): Promise<number> {
    if (!userId) return 0;
    const [status, reviews] = await Promise.all([getMaterialSyncStatus(userId), getPendingReviewEventCount(userId)]);
    return status.pending + status.failed + reviews;
}
