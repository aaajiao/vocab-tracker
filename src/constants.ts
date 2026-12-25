// ==================== Timing Constants ====================
export const DEBOUNCE_DELAY = 300;          // Search debounce in ms
export const AI_TYPING_DELAY = 800;         // AI fetch delay after typing in ms
export const UNDO_DURATION = 5000;          // Undo toast auto-dismiss in ms
export const UNDO_HOLD = UNDO_DURATION + 1000; // Deletes stay local this long, so undo never needs the server
export const LOGOUT_FLUSH_MS = 3000;       // Longest wait for just-deleted items to reach the cloud before signing out
export const GRADE_GUARD = 350;             // Ignore a second tap this soon after the review buttons change
export const SENTENCE_WRITING_DELAY = 1500;  // 数据和手输的 API Key 停下来这么久，才开始在后台写新句子
export const REPEAT_LIMIT = 4;              // Most times one question is asked in a session, first try included
export const ANSWER_SYNC_QUIET = 6000;       // Answering on the home page syncs each time; the sync banner waits this long before speaking up
export const PROGRESS_INTERVAL = 50;        // Progress bar update interval in ms

// ==================== Language Configuration ====================
export const LANGUAGES = ['en', 'de'] as const;
export type Language = typeof LANGUAGES[number];

export const LANGUAGE_CONFIG = {
    en: { label: '🇬🇧 英语', shortLabel: '🇬🇧', name: '英语' },
    de: { label: '🇩🇪 德语', shortLabel: '🇩🇪', name: '德语' }
} as const;

// ==================== Category Configuration ====================
export const CATEGORIES = ['daily', 'professional', 'formal', ''] as const;
export type Category = typeof CATEGORIES[number];

export const CATEGORY_CONFIG = {
    daily: {
        label: '日常',
        style: 'bg-green-50 text-green-600 dark:bg-green-500/10 dark:text-green-400'
    },
    professional: {
        label: '专业',
        style: 'bg-purple-50 text-purple-600 dark:bg-purple-500/10 dark:text-purple-400'
    },
    formal: {
        label: '正式',
        style: 'bg-amber-50 text-amber-600 dark:bg-amber-500/10 dark:text-amber-400'
    },
    '': {
        label: '',
        style: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
    }
} as const;

// ==================== LocalStorage Keys ====================
export const STORAGE_KEYS = {
    API_KEY: 'vocab-api-key',
    API_KEY_DELETED: 'vocab-api-key-deleted',
    THEME: 'theme',
    REVIEW_TODAY: 'vocab-review-today',  // 今天这一份复习的本机进度
    HOME_QUESTION_OFF: 'vocab-home-question-off',  // 关掉了首页上的复习题
    STORY: 'vocab-story',  // 连载小故事：选了哪个、写好的几集、读到哪里
    SENTENCE_WRITING: 'vocab-sentence-writing'  // 今天写了几次新句子，防止反复请求
} as const;

// ==================== Tab Configuration ====================
export const TABS = [
    { id: 'all', icon: '', label: '全部' },
    { id: 'review', icon: '📖', label: '复习' },
    { id: 'story', icon: '📚', label: '故事' },
    { id: 'en', icon: '🇬🇧', label: '英语' },
    { id: 'de', icon: '🇩🇪', label: '德语' },
    { id: 'saved', icon: '💬', label: '句子' }
] as const;

export type TabId = typeof TABS[number]['id'];

// ==================== Sentence Source Types ====================
// 句子来源类型的展示文案（含用户直接输入的句子 input）
export const SOURCE_TYPE_LABELS = {
    combined: '组合造句',
    word: '单词例句',
    input: '我的句子'
} as const;

// 句子输入的语域(register) → 保存时 scene 字段的中文标签。
// 复用 CATEGORY_CONFIG 的中文标签（日常/专业/正式），非法或缺省时返回 null。
export function sceneFromRegister(register?: 'daily' | 'professional' | 'formal' | null): string | null {
    if (register === 'daily' || register === 'professional' || register === 'formal') {
        return CATEGORY_CONFIG[register].label;
    }
    return null;
}
/** 反过来：scene 里写的是语域时返回对应的分类；组合造句的场景（如「在厨房」）不是，返回 null。 */
export function registerFromScene(scene: string | null): 'daily' | 'professional' | 'formal' | null {
    return (['daily', 'professional', 'formal'] as const).find(register => CATEGORY_CONFIG[register].label === scene) ?? null;
}

// ==================== Sentence Heuristic Thresholds ====================
// classifyInput 用的 token 阈值（见 src/services/inputHeuristic.ts）
export const SENTENCE_MIN_TOKENS = 5;        // token 数 >= 5 直接判句子
export const SENTENCE_PUNCT_MIN_TOKENS = 3;  // 含句末标点时，token 数 >= 3 判句子
export const SENTENCE_COMMA_MIN_TOKENS = 4;  // 含逗号时，token 数 >= 4 判句子
