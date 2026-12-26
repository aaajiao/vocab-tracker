/// <reference types="vite/client" />

// 复习功能类型：单一定义在 services/srs.ts，这里 re-export 供全局按 '../types' 引用
export type { ReviewGrade, ReviewState } from './services/srs';
import type { EntryGroup } from './services/entries';
import type { SpeechKind } from './services/audioCache';

// Word type from database
export interface Word {
    id: string;
    word: string;
    meaning: string;
    language: 'en' | 'de';
    example: string;
    exampleCn: string;
    category: 'daily' | 'professional' | 'formal' | '';
    date: string;
    timestamp: number;
    etymology?: string;
}

// Saved sentence type
export interface SavedSentence {
    id: string;
    sentence: string;
    sentence_cn: string;
    language: 'en' | 'de';
    scene: string | null;
    source_type: 'word' | 'combined' | 'input';
    source_words: string[];
    keywords?: SentenceKeyword[];
    grammar?: GrammarPoint[];
    created_at: string;
}

// 句子中的重点词（学习者最可能不认识的词）
export interface SentenceKeyword {
    word: string;          // 词典原型：动词不定式、德语名词含冠词且首字母大写
    meaning: string;       // 中文释义
    partOfSpeech?: string; // 词性
}

// 句子中的语法点
export interface GrammarPoint {
    point: string;       // 语法点名称
    explanation: string; // 中文讲解
}

// 句子整体分析结果（句子输入分支）
export interface SentenceAnalysis {
    language: 'en' | 'de';
    sentence: string;    // 原句，原样保留大小写与标点
    corrected?: string;  // 改正笔误后的句子，与原句相同时不带
    translation: string; // 整句地道中译
    keywords: SentenceKeyword[];
    grammar: GrammarPoint[];
    register?: 'daily' | 'professional' | 'formal';
}

// AI response types
export interface AIContent {
    corrected?: string;  // 改正拼写和大小写后的写法，与输入相同时不带
    translation: string;
    example: string;
    exampleCn: string;
    category: 'daily' | 'professional' | 'formal' | '';
    etymology?: string;
}

export interface DetectedContent extends AIContent {
    language: 'en' | 'de';
}

// 单次「分类 + 分析」结果：判别联合，按 inputType 区分单词 / 句子
export type DetectResult =
    | ({ inputType: 'word' } & DetectedContent)
    | ({ inputType: 'sentence' } & SentenceAnalysis);

export interface RegeneratedExample {
    example: string;
    exampleCn: string;
}

export interface CombinedSentence {
    scene: string;
    sentence: string;
    sentenceCn: string;
}

/** 模型写的复习句，还没检查过。target 是要复习的词在句子里的样子，拆开的可分动词分成几段。 */
export interface ReviewSentenceDraft {
    sentence: string;
    sentenceCn: string;
    target: string[];
    targetCn: string;
    others: { word: string; text: string }[];
}

// ---- 连载小故事 ----

/** 剧本：谁在讲、真相是什么、每一集发生什么（英文，只给模型看）。title 和 tease 给用户看。 */
export interface StoryScript {
    /** 内置剧本的名字，自己写的为空。 */
    key: string;
    title: string;
    tease: string;
    narrator: string;
    setting: string;
    cast: string[];
    truth: string;
    beats: string[];
}
export interface StorySentence { text: string; cn: string }
/** 要填的一个词。sentence 是第几句（从 0 数），parts 是它在句子里的样子，拆开的词分成几段，cn 是在这里的意思。 */
export interface StoryGap { wordId: string; word: string; sentence: number; parts: string[]; cn: string }
/** 点一个词看到的：它在句子里的样子、词典里的写法、在这一句里的意思。small 是介词、连词这类，不提示存。 */
export interface StoryWord { parts: string[]; base: string; cn: string; small?: true }
/** gloss 按句子排列，每句一组；没写成的先空着，不耽误读。 */
export interface EpisodeContent { title: string; sentences: StorySentence[]; gaps: StoryGap[]; gloss?: StoryWord[][] }

// Vocabulary expansion types
export interface ExpansionNewWord {
    word: string;
    meaning: string;
    sentence: string;
    sentenceCn: string;
    partOfSpeech?: string;
    relationType: string;  // synonym/antonym/collocation/thematic/related
}

export interface ExpansionPreviewItem extends ExpansionNewWord {
    selected: boolean;
}

// Sentence data for display
export interface SentenceData {
    words: Word[];
    scene: string;
    sentence: string;
    sentenceCn: string;
}

// Component props
export interface SwipeableCardProps {
    children: React.ReactNode;
    onDelete: () => void;
    onEdit: () => void;
    /** 按钮上怎么称呼这一条。 */
    noun?: '单词' | '句子';
    deleteLabel?: string;
    className?: string;
}

export interface VirtualEntryListProps {
    groups: EntryGroup[];
    formatDate: (d: string) => string;
    deleteWord: (id: string) => void;
    editWord: (word: Word) => void;
    editSentence: (sentence: SavedSentence) => void;
    speakWord: (text: string, language: string, kind: SpeechKind, setSpeakingId: (id: string | null) => void, wordId: string, apiKey: string, onCacheUpdate?: (key: string) => void) => Promise<void>;
    setSpeakingId: (id: string | null) => void;
    speakingId: string | null;
    apiKey: string;
    setCachedKeys: React.Dispatch<React.SetStateAction<Set<string>>>;
    cachedKeys: Set<string>;
    getCategoryClass: (cat: string) => string;
    getCategoryLabel: (cat: string) => string;
    handleRegenerate: (wordId: string) => void;
    regeneratingId: string | null;
    // 句子卡片上的删除和例句旁的取消收藏走同一个带撤销的流程（markDeleted → undo toast）
    deleteSentence: (id: string) => void;
    /** 例句旁的星标：这句话存过的那一条，以及点星标。 */
    findSaved: (sentence: string, language: 'en' | 'de') => SavedSentence | null;
    toggleStar: (sentence: SentenceInput) => void;
    savingId: string | null;
    /** 正在上面问的那道题会从这一条里看到答案，答完再显示。 */
    isConcealed: (entry: Word | SavedSentence) => boolean;
    /** 句子卡片上的重点词：是否已在生词本，点一下加进去。 */
    keywordStatus: (word: string, language: 'en' | 'de') => 'saved' | 'pending' | null;
    addKeyword: (keyword: SentenceKeyword, sentence: SavedSentence) => void;
    savingKeywords: string[];
}

export interface SentenceInput {
    sentence: string;
    sentenceCn: string;
    language: 'en' | 'de';
    scene: string | null;
    sourceType: 'word' | 'combined' | 'input';
    sourceWords: string[];
    keywords?: SentenceKeyword[];
    grammar?: GrammarPoint[];
}

export interface SettingsPanelProps {
    /** 首页和存完词句后要不要出一道复习题。 */
    homeQuestion?: boolean;
    onHomeQuestionChange?: (on: boolean) => void;
    /** 待同步、需要处理和词句的数量，有变化就重新读取本机数据。 */
    revision?: string;
    /** 立即同步并重新读取；只有把云端内容读完整才返回 true。 */
    onSyncRequested?: () => Promise<boolean>;
    onAudioCacheCleared?: () => void;
    userId: string;
    apiKey: string;
    setApiKey: (key: string) => void;
    userEmail?: string;
}

export interface UndoToastProps {
    deletedItem: Word | null;
    onUndo: () => void;
    onDismiss: () => void;
    duration?: number;
}

export interface AuthFormProps {
    onAuth: () => void;
}

// Speaker icon props
export interface SpeakerIconProps {
    playing: boolean;
    cached: boolean;
}

export interface StarIconProps {
    filled: boolean;
}
