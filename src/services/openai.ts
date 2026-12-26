// OpenAI API service functions
import type { AIContent, RegeneratedExample, CombinedSentence, Word, ExpansionNewWord, DetectResult, SentenceKeyword, GrammarPoint, ReviewSentenceDraft } from '../types';

// Expansion response type
export interface ExpansionResponse {
    theme: string;
    expansions: ExpansionNewWord[];
}

// Constants
const OPENAI_API_ENDPOINT = "/api/openai/v1/chat/completions";
const DEFAULT_MODEL = "gpt-6-luna";
// 思考档位，始终明确写出。用真实词库盲评对照过：要存进词库的单词和整句分析用 medium，
// 词源和语法讲解的毛病约是 low 的一半，中位数多等约半秒；造句和扩展词用 low 就够。
type ReasoningEffort = "low" | "medium";
// 思考也占这个额度，留足余量，避免答案被截断；按实际用量计费，不会多花钱。
const MAX_OUTPUT_TOKENS = 8192;
// 正常几秒内返回；连接挂起时及时结束，避免界面一直停在“分析中”。
const REQUEST_TIMEOUT = 45_000;

// Types for internal use
interface OpenAIMessage {
    role: "system" | "user";
    content: string;
}

interface OpenAIResponse {
    error?: { message: string };
    choices?: Array<{
        message?: {
            content: string;
        };
    }>;
}

// Utility: Convert language code to full language name
export function getLanguageName(langCode: string): string {
    return langCode === 'en' ? 'English' : 'German';
}

// 分类白名单校验：AI 可能返回枚举外的值（如 'casual'），非法一律回退为空串
// 空串在 DB CHECK 约束内合法，避免整条输入因非法 category 被拒绝
export function sanitizeCategory(v: unknown): 'daily' | 'professional' | 'formal' | '' {
    return v === 'daily' || v === 'professional' || v === 'formal' ? v : '';
}

// Utility: Parse and clean JSON response from OpenAI
export function parseJSONResponse<T>(content: string): T | null {
    try {
        // Remove markdown code blocks if present
        const cleanedContent = content.trim().replace(/```json\n?|\n?```/g, '').trim();
        return JSON.parse(cleanedContent);
    } catch (e) {
        console.error('JSON parsing error:', e);
        return null;
    }
}

// ---- 模型输出不可信：字段可能缺失、为 null 或类型不符，先整理成约定的形状再交给界面 ----
export type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

export function text(value: unknown): string {
    // 多个释义有时会以数组返回
    if (Array.isArray(value)) return value.map(text).filter(Boolean).join('; ');
    return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

export function list<T>(value: unknown, read: (item: Fields) => T | null): T[] {
    return Array.isArray(value) ? value.map(item => read(fields(item))).filter((item): item is NonNullable<typeof item> => item !== null) : [];
}

// 只有英语和德语能保存，其余语言视为无法解析
function readLanguage(value: unknown): 'en' | 'de' | null {
    const name = text(value).toLowerCase();
    if (/^(en|eng|english|en[-_].*)$/.test(name)) return 'en';
    if (/^(de|deu|ger|german|deutsch|de[-_].*)$/.test(name)) return 'de';
    return null;
}

// 改正后的写法。只差空格或引号样式不算改动，不打扰用户。
const comparable = (value: string) => value.replace(/[’‘`´]/g, "'").replace(/[“”„]/g, '"').replace(/\s+/g, ' ').trim();
function readCorrection(corrected: string, input: string): { corrected?: string } {
    return corrected && comparable(corrected) !== comparable(input) ? { corrected } : {};
}

// 首字母大小写：德语由词性决定，英语看例句。模型常常照抄用户的小写，或手机键盘自动加上的大写。
// 只处理形状普通的单词：EU-weit、pH-Wert、x-Achse 这类自有写法，以及敬称 Sie、Ihnen 和 Berliner 这类地名形容词，都以模型给的为准。
function readWord(data: Fields, language: 'en' | 'de' | null): string {
    const word = text(data.word), partOfSpeech = text(data.partOfSpeech).toLowerCase();
    if (language !== 'de') {
        // 英语看模型自己的例句：句子里写成小写，说明开头的大写是键盘加的；Monday、French 在例句里仍是大写
        const lower = word.toLowerCase();
        return /^\p{Lu}\p{Ll}+$/u.test(word) && text(data.example).split(/[^\p{L}]+/u).includes(lower) ? lower : word;
    }
    if (/^(proper )?noun/.test(partOfSpeech) && /^\p{Ll}{2,}$/u.test(word)) return word.charAt(0).toUpperCase() + word.slice(1);
    const lowercase = /^(verb|adverb|conjunction|preposition|particle)/.test(partOfSpeech) || /^(adjective|participle)/.test(partOfSpeech) && !/er$/.test(word);
    return lowercase && /^\p{Lu}\p{Ll}+$/u.test(word) ? word.charAt(0).toLowerCase() + word.slice(1) : word;
}

// 德语名词的释义以「der Bahnhof; 」开头。只在提示词里要求时，模型常常漏掉冠词，所以单独取出来再拼上。
// 取的是词典里的整个写法，不是把冠词贴到输入的词形上：Angestellter 要写成 der Angestellte，Kindern 要写成 die Kinder。
function readMeaning(data: Fields, language: 'en' | 'de' | null): string {
    const translation = text(data.translation), noun = text(data.nounWithArticle);
    if (!translation || language !== 'de' || !/^(der|die|das)(\/(der|die|das))* \p{L}/u.test(noun) || translation.includes(noun)) return translation;
    return `${noun}; ${translation}`;
}

// 偶尔会把一半中文写成别的文字（如“ удерж住”），没法读，整条不要。来源语言的原词（спутник、カラオケ）不受影响。
const GARBLED = /[^\p{Script=Han}\p{Script=Latin}\p{Script=Greek}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Common}\p{Script=Inherited}]\p{Script=Han}/u;
function readEtymology(data: Fields): string {
    const etymology = text(data.etymology);
    return GARBLED.test(etymology) ? '' : etymology;
}

const SALUTATION = /^\P{L}*(?:hi|hello|hey|dear|thanks|thank you|sorry|bye|goodbye|welcome|congratulations|cheers|happy birthday|happy new year|merry christmas|good (?:morning|afternoon|evening|night)|mrs?|ms|miss|hallo|liebe[rs]?|danke|tschüss|ciao|moin|servus|prost|grüße|willkommen|entschuldigung|alles gute|frohe weihnachten|guten? (?:morgen|tag|abend|nacht)|herr|frau)(?![\p{L}'’-])/iu;
const SURNAME = '[王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范廖贾夏韦傅方邹孟秦邱尹薛阎段侯陶黎贺顾郝龚邵严覃戴]';
// 以姓开头的常用词，不是人名。前一组后面还能接字（马上去、程序员），后一组只算正好两个字的：王子不是，王子豪是。
const NOT_NAME = '谢谢|谢啦|马上|何[时处]|方便|程序|董事|夏威|顾客|(?:王[子后国]|李子|张[开力]|黄[色瓜金油]|周[围到年末一二三四五六日]|孙[子女]|马[路桶车]|林业|高[手兴级清中考度峰温铁人升楼]|唐诗|宋朝|韩[国语]|曾经|许[多可]|程度|任[务何]|方[法向案式]|夏[天季日]|苏州|罗马)(?!\\p{Script=Han})';
// 像人名的几个字：常见的姓，后面最多两个字（李明、王老师），或小王、老李。大家、同学、房东这些要翻译，不算。
const NAME = `(?:[小老]?${SURNAME}|(?!${NOT_NAME})${SURNAME}\\p{Script=Han}{1,2}|(?:欧阳|司马|诸葛|上官|司徒|慕容)\\p{Script=Han}{0,2})`;
const AFTER_GREETING = new RegExp(`^\\P{Script=Han}+${NAME}\\P{L}*$`, 'u');
const AS_SUBJECT = new RegExp(`^\\P{L}*${NAME}\\s+\\P{Script=Han}+$`, 'u');
/** 含有汉字：中文、中外夹杂，或外语里提到中文的人名地名。 */
export const hasChinese = (value: string): boolean => /\p{Script=Han}/u.test(value);
/**
 * 肯定是中文，要译成外语才能保存。里面可以夹着 PPT、T恤、Google Maps 这类外文词。
 * 「My name is 李明」「google maps 导航」这类只看字面分不清，不算在内，由 AI 判断。
 */
export function isChinese(value: string): boolean {
    const han = value.match(/\p{Script=Han}/gu)?.length ?? 0;
    if (!han) return false;
    const foreign = value.match(/\p{Script=Latin}[\p{Script=Latin}\p{M}\d'’-]*/gu) ?? [];
    // 缩写和品牌名都带大写；有普通的小写词，又以外文开头或外文词不比汉字少，才可能是一句外语。
    const plain = foreign.some((word) => !/\p{Lu}/u.test(word));
    // 「Guten Morgen, 王老师!」「Hallo 李明」：外文后面带一个称呼，用逗号隔开，或招呼后面是人名
    const greeting = /^\P{Script=Han}*\p{Script=Latin}\P{Script=Han}*[,，]\s*\p{Script=Han}{1,4}\P{L}*$/u.test(value)
        || SALUTATION.test(value) && AFTER_GREETING.test(value);
    // 「李小龙 was amazing」：开头是人名，后面全是外语
    return !(greeting || plain && foreign.length > 1 && (AS_SUBJECT.test(value) || /^\P{L}*\p{Script=Latin}/u.test(value) || foreign.length >= han));
}
/** 要保存的外语还是中文，或译了一半还夹着汉字。 */
const untranslated = (result: string, input: string) => isChinese(result || input) || isChinese(input) && hasChinese(result);

// 译成德语的名词有时带冠词、有时不带，同一个词会存成两条。冠词写在释义开头，词本身不带。
// 冠词后面不止一个词的（das Weiße Haus）去掉冠词后词尾也要变，照原样留着。英语的 die casting 不是冠词。
function withoutArticle(word: string, data: Fields, input: string, language: 'en' | 'de' | null): string {
    const noun = /^(proper )?noun/i.test(text(data.partOfSpeech)) || word === text(data.nounWithArticle);
    return language === 'de' && noun && hasChinese(input) ? word.replace(/^(?:der|die|das) (?=\S+$)/u, '') : word;
}

function readContent(data: Fields, input: string, language: 'en' | 'de' | null): AIContent | null {
    const translation = readMeaning(data, language), noun = text(data.nounWithArticle), given = readWord(data, language);
    // 译成德语时，模型有时把中文照抄进 word，德语只写在带冠词的写法里
    const word = withoutArticle(language === 'de' && noun && !hasChinese(noun) && untranslated(given, input) ? noun : given, data, input, language);
    // 输入中文时要的是外语说法；没有给出来就不能用，否则会把中文当成外语词存进去。
    if (!translation || untranslated(word, input)) return null;
    return {
        ...readCorrection(word, input), translation, example: text(data.example), exampleCn: text(data.exampleCn),
        category: sanitizeCategory(data.category), etymology: readEtymology(data)
    };
}

function readKeyword(item: Fields): SentenceKeyword | null {
    const word = text(item.word), meaning = text(item.meaning), partOfSpeech = text(item.partOfSpeech);
    return word && meaning ? { word, meaning, ...(partOfSpeech ? { partOfSpeech } : {}) } : null;
}

function readGrammar(item: Fields): GrammarPoint | null {
    const point = text(item.point), explanation = text(item.explanation);
    return point && explanation ? { point, explanation } : null;
}

function readExpansion(item: Fields): ExpansionNewWord | null {
    const word = text(item.word), meaning = text(item.meaning), partOfSpeech = text(item.partOfSpeech);
    if (!word || !meaning) return null;
    return {
        word, meaning, sentence: text(item.sentence), sentenceCn: text(item.sentenceCn),
        ...(partOfSpeech ? { partOfSpeech } : {}), relationType: text(item.relationType) || 'related'
    };
}

// 统一的错误提示文案（简体中文），供 onError 回调分发到 UI
const AI_GENERIC_ERROR = 'AI 服务暂时不可用，请稍后再试';
const AI_TIMEOUT_ERROR = 'AI 响应超时，请重试';
/** 服务正常，只是这次给的内容不能用；换一个词可以接着请求。 */
export const AI_CONTENT_ERROR = 'AI 返回的内容不完整，请重试';

function isTimeout(error: unknown): boolean {
    return (error as { name?: string } | null)?.name === 'TimeoutError';
}

// Core API call wrapper
// read：把模型返回的 JSON 整理成约定的形状，缺少必要字段时返回 null
// onError：可选回调，失败时以中文提示分发到调用方（保持返回类型 T|null 不变、向后兼容）
export async function callOpenAI<T>(
    messages: OpenAIMessage[],
    apiKey: string,
    effort: ReasoningEffort,
    read: (data: Fields) => T | null,
    onError?: (message: string) => void,
    { timeout = REQUEST_TIMEOUT, tokens = MAX_OUTPUT_TOKENS, model = DEFAULT_MODEL }: { timeout?: number; tokens?: number; model?: string } = {}
): Promise<T | null> {
    try {
        const response = await fetch(OPENAI_API_ENDPOINT, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                model,
                max_completion_tokens: tokens,
                reasoning_effort: effort,
                messages
            }),
            signal: AbortSignal.timeout(timeout)
        });

        // HTTP 层错误：按状态码区分（body 可能不是 JSON，先判 ok 再解析）
        if (!response.ok) {
            let message: string;
            if (response.status === 401) message = 'API Key 无效或已过期';
            else if (response.status === 429) message = '请求过于频繁，请稍后再试';
            else message = AI_GENERIC_ERROR;
            onError?.(message);
            console.error('API HTTP Error:', response.status);
            return null;
        }

        let data: OpenAIResponse;
        try {
            data = await response.json();
        } catch (e) {
            onError?.(isTimeout(e) ? AI_TIMEOUT_ERROR : AI_GENERIC_ERROR);
            console.error('OpenAI API error: failed to parse response body', e);
            return null;
        }

        // 应用层错误信封（HTTP 200 但含 error 字段）
        if (data.error) {
            onError?.(AI_GENERIC_ERROR);
            console.error('API Error:', data.error);
            return null;
        }

        if (data.choices?.[0]?.message?.content) {
            const parsed = parseJSONResponse<unknown>(data.choices[0].message.content);
            if (parsed === null) { onError?.(AI_CONTENT_ERROR); return null; }
            const result = read(fields(parsed));
            if (result === null) onError?.(AI_CONTENT_ERROR);
            return result;
        }

        // 模型拒绝回答，或字数用完了还没写出内容
        onError?.(AI_CONTENT_ERROR);
        return null;
    } catch (e) {
        onError?.(isTimeout(e) ? AI_TIMEOUT_ERROR : AI_GENERIC_ERROR);
        console.error('OpenAI API error:', e);
        return null;
    }
}

// 单词的整理规则，两个入口（自动识别、手动选单词）共用，避免各写一套后互相走样。
// 词源和语法点宁缺毋滥：旧提示词要求每条都写，模型拿不准时只能编（词库里约五分之一的词源因此写错）。
const WORD_RULES = `- word: the input with ONLY its mistakes corrected: spelling, capitalisation, missing umlauts or ß, and in a phrase also wrong word forms. German nouns start with a capital letter; other German words do not, even if they were typed with one ("Wichtig" → "wichtig", "guten appetit" → "guten Appetit"), except the polite forms Sie, Ihnen, Ihr and words such as "Berliner". English words are lowercase except proper names and words derived from them ("Monday", "French"). Otherwise keep the words, their form and their order as typed: do not add an article, do not turn an inflected form into the dictionary form, do not complete or shorten a phrase. If the input is already an existing, correctly written word or phrase, copy it unchanged, even if it is rare or colloquial.
- partOfSpeech: the word class of this word as typed; "phrase" for more than one word.
- nounWithArticle: for a German noun or noun phrase, its dictionary form with the nominative article, exactly as a dictionary would print it: "der Bahnhof", "die Eltern", "die Erste Hilfe"; for an inflected or adjectival noun the correct basic form ("Kindern" → "die Kinder", "Angestellter" → "der Angestellte"). For everything else and for English: "".
- All other fields describe this corrected word.
- translation: 简体中文释义，对应这个词形本身；最常用的义项在前，最多 3 个，用分号分隔，如 "单位; 统一; 团结"。只写中文，不带冠词。
- example: one idiomatic, grammatically correct sentence in the word's language that uses the word in its first listed meaning. Match the context to the word: casual words in daily life, technical terms in a professional context, formal words in a formal context.
- exampleCn: 例句的自然中文翻译，不逐字直译，不漏译。
- category: "daily", "professional" or "formal".
- etymology: 用简体中文写一句帮助记忆的构词或来源说明。优先拆解看得见的构词：复合词、前缀、后缀、固定搭配里各部分的意思，只拆真正存在的成分。没有可拆的构词时，只在来源有定论且你确定时写出来源语言和原词。不要写年代、构拟形式、古代拼写，也不要列举同源词。拿不准就返回空字符串 ""，空着比猜错好。`;

const WORD_SHAPE = '"word":"","partOfSpeech":"noun|proper noun|verb|adjective|adverb|phrase|...","nounWithArticle":"","translation":"","example":"","exampleCn":"","category":"","etymology":""';

// 输入的是中文：用户想知道外语怎么说
// chosen：语言是用户亲手选定的，外语加中文注释的也要译成这种语言
const chineseInput = (input: string, target: string, chosen = false) => {
    if (!hasChinese(input)) return '';
    const name = getLanguageName(target), other = getLanguageName(target === 'de' ? 'en' : 'de');
    const kept = chosen ? `but the answer must be ${name}: if that text is ${other}, translate it and use only the ${name} translation, also in "word" or "corrected"` : 'in its own language';
    const wanted = `the learner wants to know how to say it in ${name}. So language is "${target}", and wherever the rules below say "the input", use the most natural ${name} way to say it. "word" or "corrected" holds this ${name} text without any Chinese characters${target === 'de' ? ', a noun in the form used without an article ("Leuchtturm", "Weißes Haus", "Deutscher")' : ''}; "translation" holds the Chinese.`;
    const glossed = `English or German text with its Chinese translation beside it ("Haus 房子", "spill the beans 泄密")`;
    if (!isChinese(input)) return `The input mixes Chinese with English or German. Decide first what it is:
(1) an English or German sentence or greeting that only mentions a Chinese name, place or word ("My name is 李明", "Hallo 李明", "I live in 上海", "What does 你好 mean?"): ordinary foreign text. Keep it in its own language, with the Chinese part exactly as typed. A complete foreign sentence belongs here even if it addresses or mentions someone by an ordinary Chinese word ("Lieber 房东, die Heizung ist kaputt", "老板 is angry today", "See you later, 同学们!").
(2) ${glossed}: the input is just that foreign text, ${kept}.
(3) a Chinese phrase or sentence with foreign names in it ("google maps 导航", "app store 打不开了"), or nothing but a bare foreign greeting word followed by ordinary Chinese words that are not a name ("Hi, 房东", "Bye, 路上小心"; say the greeting too): ${wanted}\n`;
    // 没有外文字母就不会是「外语词加中文注释」，不必多说
    const note = /\p{Script=Latin}/u.test(input)
        ? ` Latin letters inside it (APP, PPT, WiFi, T恤, K歌, a brand) belong to the Chinese text: say the whole thing in ${name}. Only if the input is ${glossed}, the input is just that foreign text, ${kept}.` : '';
    return `The input is Chinese: ${wanted}${note}\n`;
};

// Get translation and contextual example
export async function getAIContent(input: string, sourceLang: string, apiKey: string, onError?: (message: string) => void): Promise<AIContent | null> {
    const langName = getLanguageName(sourceLang);

    return callOpenAI<AIContent>(
        [
            { role: "system", content: "You are an English/German learning assistant for native Chinese speakers. Always respond with valid JSON only. All Chinese output must be Simplified Chinese." },
            {
                role: "user",
                content: `Explain this ${langName} word or phrase to a learner: "${input}"
${chineseInput(input, sourceLang, true)}
Rules:
${WORD_RULES}

Respond in this exact JSON format only, no other text:
{${WORD_SHAPE}}`
            }
        ],
        apiKey,
        "medium",
        data => readContent(data, input, readLanguage(sourceLang)),
        onError
    );
}

// 单次调用完成「分类 + 分析」：判断输入是单词还是句子，并返回对应的结构化结果
// target：输入中文时译成哪种语言，用界面上当前选中的语言；chosen：这种语言是用户在表单里亲手选的
export async function detectAndAnalyze(input: string, apiKey: string, onError?: (message: string) => void, target: 'en' | 'de' = 'en', chosen = false): Promise<DetectResult | null> {
    return callOpenAI<DetectResult>(
        [
            {
                role: "system",
                content: "You are an English/German learning assistant for native Chinese speakers. Always respond with valid JSON only. All Chinese output must be Simplified Chinese."
            },
            {
                role: "user",
                content: `Analyze this input and respond with valid JSON only: "${input}"

STEP 1 — Classify inputType:
- "word": a single word, fixed phrase, or collocation (e.g. "cool", "hang out", "guten Morgen", "Rechtsschutzversicherung").
- "sentence": a complete sentence or clause with a subject and predicate, OR text ending with sentence-final punctuation, OR 5+ words.

STEP 2 — Detect language: "en" (English) or "de" (German).
${chineseInput(input, target, chosen)}
STEP 3 — Produce output based on inputType.

If inputType is "word", respond EXACTLY in this shape:
{"inputType":"word","language":"en|de",${WORD_SHAPE}}

Rules for the "word" branch:
${WORD_RULES}

If inputType is "sentence", respond EXACTLY in this shape:
{"inputType":"sentence","language":"en|de","corrected":"","translation":"","keywords":[{"word":"","meaning":"","partOfSpeech":"noun/verb/adjective/adverb/..."}],"grammar":[{"point":"语法点名称","explanation":"中文讲解"}],"register":"daily|professional|formal"}

Rules for the "sentence" branch:
- corrected: the input sentence with real spelling, capitalisation and grammar mistakes fixed and nothing else changed. Colloquial but common usage is not a mistake. If there is no mistake, copy the input unchanged. All other fields describe the corrected sentence.
- translation: 整句地道的中文翻译。
- keywords: 2-5 items, the words a learner is MOST likely not to know. word 用词典原型：动词用不定式（可分动词带前缀，反身动词带 sich），德语名词含冠词且首字母大写。meaning 写它在这句话里的意思。
- grammar: 0-3 points. 只写这句话里真实出现、对学习者有用的语法现象，讲解时引用句中的原词，并先核对格、语序、动词形式和词性是否真是如此。拿不准或没有值得讲的，就返回空数组 []，不要凑数。

Respond with the single matching JSON object only, no other text.`
            }
        ],
        apiKey,
        "medium",
        data => {
            const language = readLanguage(data.language);
            if (!language) return null;
            if (data.inputType === 'word') {
                const content = readContent(data, input, language);
                return content && { inputType: 'word', language, ...content };
            }
            if (data.inputType !== 'sentence' || !text(data.translation) || untranslated(text(data.corrected), input)) return null;
            return {
                inputType: 'sentence', language, sentence: input, ...readCorrection(text(data.corrected), input), translation: text(data.translation),
                keywords: list(data.keywords, readKeyword), grammar: list(data.grammar, readGrammar),
                register: sanitizeCategory(data.register) || undefined
            };
        },
        onError
    );
}

// Regenerate example
export async function regenerateExample(word: string, meaning: string, sourceLang: string, apiKey: string, onError?: (message: string) => void): Promise<RegeneratedExample | null> {
    const langName = getLanguageName(sourceLang);

    return callOpenAI<RegeneratedExample>(
        [
            { role: "system", content: "You are a translation assistant. Always respond with valid JSON only." },
            {
                role: "user",
                content: `Generate a NEW, different example sentence for this ${langName} word: "${word}" (meaning: ${meaning})

Match the context to the word's nature:
- Everyday words → casual, daily-life scenarios
- Technical terms → professional/academic context
- Formal words → formal context

Respond in this exact JSON format only:
{"example": "New example sentence in ${langName}", "exampleCn": "例句中文翻译"}`
            }
        ],
        apiKey,
        "low",
        data => {
            const example = text(data.example), exampleCn = text(data.exampleCn);
            return example && exampleCn ? { example, exampleCn } : null;
        },
        onError
    );
}

// Generate combined sentence using multiple words
export async function generateCombinedSentence(selectedWords: Word[], language: string, apiKey: string, onError?: (message: string) => void): Promise<CombinedSentence | null> {
    const langName = getLanguageName(language);
    const wordList = selectedWords.map(w => {
        const cat = w.category ? ` [${w.category}]` : '';
        return `"${w.word}" (${w.meaning})${cat}`;
    }).join(', ');

    return callOpenAI<CombinedSentence>(
        [
            { role: "system", content: "You are a language learning assistant. Always respond with valid JSON only." },
            {
                role: "user",
                content: `Create a natural, grammatically correct ${langName} sentence that uses ALL of these words/phrases: ${wordList}

Requirements:
- The sentence must use each word correctly according to its meaning
- The sentence should be natural and make logical sense
- Keep the sentence concise but meaningful
- Choose an appropriate scene/context based on the word categories (daily, professional, formal)

Respond in this exact JSON format only:
{"scene": "场景名称（如：日常对话/职场交流/正式写作/学术讨论等，用中文）", "sentence": "The ${langName} sentence", "sentenceCn": "中文翻译"}`
            }
        ],
        apiKey,
        "low",
        data => {
            const sentence = text(data.sentence), sentenceCn = text(data.sentenceCn);
            return sentence && sentenceCn ? { scene: text(data.scene), sentence, sentenceCn } : null;
        },
        onError
    );
}

// Generate vocabulary expansion from a source word
export async function generateVocabularyExpansion(
    sourceWord: Word,
    apiKey: string,
    onError?: (message: string) => void
): Promise<ExpansionResponse | null> {
    const langName = getLanguageName(sourceWord.language);

    return callOpenAI<ExpansionResponse>(
        [
            {
                role: "system",
                content: "You are a vocabulary learning assistant. Generate expansion vocabulary based on a source word. Always respond with valid JSON only."
            },
            {
                role: "user",
                content: `Based on this ${langName} word: "${sourceWord.word}" (meaning: ${sourceWord.meaning})

Generate 2-3 daily-use sentences that:
1. Each sentence uses the source word naturally
2. Each sentence introduces ONE new ${langName} word that the learner should know
3. New words should be related to the source word (synonyms, antonyms, collocations, or thematically related)
4. New words should be at a similar difficulty level and commonly used in daily life
5. Sentences should be practical and represent real-world usage scenarios

IMPORTANT:
- Focus on HIGH-FREQUENCY vocabulary that learners will encounter often
- Avoid overly technical or rare words
- Each new word should appear naturally in its sentence context
- Provide relationship type: "synonym", "antonym", "collocation", "thematic", or "related"

Respond in this exact JSON format only:
{
    "theme": "主题名称（用中文，如：工作效率/社交场景/日常生活）",
    "expansions": [
        {
            "word": "the new ${langName} word",
            "meaning": "中文翻译（简洁，德语名词需包含冠词）",
            "sentence": "A natural sentence using BOTH the source word and the new word",
            "sentenceCn": "例句中文翻译",
            "partOfSpeech": "noun/verb/adjective/adverb",
            "relationType": "synonym/antonym/collocation/thematic/related"
        }
    ]
}`
            }
        ],
        apiKey,
        "low",
        data => {
            const expansions = list(data.expansions, readExpansion);
            return expansions.length ? { theme: text(data.theme), expansions } : null;
        },
        onError
    );
}

// 复习用的新句子：围绕一个要复习的词，尽量用上用户存过的其他词。
// 一次写三句，由 checkReviewSentences 另外挑错；盲评过真实词库，只写一句时错得更多，也更少用上存过的词。
export async function writeReviewSentences(word: Word, known: string[], others: string[], apiKey: string, onError?: (message: string) => void): Promise<ReviewSentenceDraft[] | null> {
    const langName = getLanguageName(word.language);

    return callOpenAI<ReviewSentenceDraft[]>(
        [
            { role: "system", content: "You write practice sentences for native Chinese speakers who learn English and German. Always respond with valid JSON only. All Chinese output must be Simplified Chinese." },
            {
                role: "user",
                content: `Write THREE different ${langName} sentences for reviewing a saved word. An editor will pick the best one.

Word to review: "${word.word}" (${word.meaning})
${known.length ? `The learner already knows ${known.length > 1 ? 'these sentences' : 'this sentence'}. Use the word in the same sense, but in different situations: ${known.map(sentence => `"${sentence}"`).join(' ')}\n` : ''}The learner's other saved words: ${others.join('; ') || '(none)'}

Rules for every sentence:
- Use the word to review exactly once, in whatever inflected form the sentence needs.
- Write something a native speaker would really say or write. Use the word in its most typical construction and with its most common partners. Keep a fixed idiom or exclamation in its usual form. If the word links to something said before (nämlich, trotzdem, however), put that in the sentence too.
- 5 to 12 words, one main clause, at most one short subordinate clause. The rest of the sentence must make clear which word is meant. If the word to review is itself a whole sentence, leave it as it is and put one short sentence before or after it.
- All other words are basic everyday vocabulary (CEFR A1-A2). Keep the content ordinary and harmless.
- Look through the learner's other saved words for ones that belong in the same everyday situation as the word to review, and build each sentence around one or two of them, a different one each time. Never bend a sentence to fit a saved word in: if you cannot find a natural match for a sentence, write that sentence without one. Do not use words that give the answer away, such as a synonym or a word from the same family.
- Check article and gender, case, adjective endings, verb form and position, prepositions and separable prefixes.
- sentenceCn: 自然、完整的中文翻译，不增不减，读起来像中文母语者说的话。
- target: the word to review as it stands in the sentence, copied exactly, without article. A separable verb or a phrase may be split: then list every part in order, e.g. ["ruft", "an"].
- targetCn: the one continuous part of sentenceCn that expresses this word alone, without its subject or object, copied exactly.
- others: the other saved words you used, each as {"word": spelled as in the list, "text": as it stands in the sentence}; [] if none. Do not list words that are not in the list.

Respond in this exact JSON format only:
{"sentences":[{"sentence":"","sentenceCn":"","target":[""],"targetCn":"","others":[]}]}`
            }
        ],
        apiKey,
        "low",
        data => {
            const drafts = list(data.sentences, readReviewSentence);
            return drafts.length ? drafts : null;
        },
        onError
    );
}

function readReviewSentence(item: Fields): ReviewSentenceDraft | null {
    const sentence = text(item.sentence), sentenceCn = text(item.sentenceCn);
    const target = (Array.isArray(item.target) ? item.target : [item.target]).map(text).filter(Boolean);
    return sentence && sentenceCn && target.length ? {
        sentence, sentenceCn, target, targetCn: text(item.targetCn),
        others: list(item.others, other => { const name = text(other.word), used = text(other.text); return name && used ? { word: name, text: used } : null; })
    } : null;
}

/** 另外请求一次，只挑错。返回可以直接拿来背的几句（在 drafts 里的位置），最自然的在前；一句都不行时返回空数组。 */
export async function checkReviewSentences(word: Word, drafts: Pick<ReviewSentenceDraft, 'sentence' | 'sentenceCn'>[], apiKey: string, onError?: (message: string) => void): Promise<number[] | null> {
    return callOpenAI<number[]>(
        [
            { role: "system", content: "You are a strict native-level editor for English and German who also reads Chinese. Always respond with valid JSON only." },
            {
                role: "user",
                content: `A learner will memorise one of these ${getLanguageName(word.language)} sentences to review the word "${word.word}" (${word.meaning}), so it must be flawless.

${drafts.map((draft, index) => `${index + 1}. ${draft.sentence}\n   ${draft.sentenceCn}`).join('\n')}

For each sentence, first think how a native speaker would say this in real life, then compare. Look for:
- grammar: gender, case, endings, verb form and position, prepositions, missing words, spelling, capitalisation, punctuation.
- natural: a wrong collocation, an idiom changed from its usual form, a word that needs something the sentence does not give, a situation that makes no sense.
- meaning: "${word.word}" is not used in the meaning given above.
- translation: the Chinese says something else, leaves something out, adds something, or does not sound like natural Chinese.

Report real defects that a careful teacher would correct, not matters of taste. In "good" list the numbers of the sentences that are entirely free of defects and that you would print in a textbook as they are, the most natural one first; [] if there is none. Respond in this exact JSON format only:
{"defects":[{"sentence":1,"detail":""}],"good":[1]}`
            }
        ],
        apiKey,
        "medium",
        data => {
            if (!Array.isArray(data.good)) return null;
            // 同一句既说有错又说可以用时，按有错算
            const faulty = new Set(list(data.defects, item => Number(item.sentence) || null));
            return [...new Set(data.good.map(Number))].filter(number => Number.isInteger(number) && number >= 1 && number <= drafts.length && !faulty.has(number)).map(number => number - 1);
        },
        onError
    );
}
