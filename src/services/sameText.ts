// 判断两段文字是不是同一句话、同一个词。查重、星标、首页遮住答案都用这里的规则，免得各处说法不一。
import type { Word } from '../types';
import { stripArticle } from './cloze';

const EDGES = /^[\s"'„“”‚«»‹›]+|[\s"'“”‘«»‹›.!…。！]+$/gu;
/**
 * 用来判断是不是同一句话。多个空格、两端的引号、句末有没有句号或感叹号、句首大小写都不算区别。
 * 问号留着，问句和陈述句意思不同（中文输入法打的「？」一样算问号）；句中的大小写也留着，德语的 Sie 和 sie 不是一个词。
 */
export function sentenceIdentity(text: string): string {
    const tidy = text.normalize('NFC').replace(/[’‘´`]/g, "'").replace(/\s*[?？]/g, '?').replace(/\s+/g, ' ').trim();
    const bare = tidy.replace(EDGES, '') || tidy;
    return bare.charAt(0).toLowerCase() + bare.slice(1);
}

/** 查词存的德语名词，冠词写在释义开头（「das Haus; 房子」「der/das Joghurt; 酸奶」）。没写的返回空。 */
const articlesIn = (meaning: string) => /^((?:der|die|das)(?:\/(?:der|die|das))*) \p{L}/iu.exec(meaning.trim())?.[1].toLowerCase().split('/') ?? [];
/** 去掉不算在词里的开头：德语的冠词，英语动词的 to（to hesitate 和 hesitate 是同一个词）和词组的 a（a stroke of luck）。a while、a few 和 while、few 不是一回事，单个词前面的 a 留着。 */
const coreOf = (text: string, language: 'en' | 'de') => language === 'de' ? stripArticle(text, language) : text.replace(/^(?:to\s+(?=\S)|an?\s+(?=\S+\s+\S))/i, '').toLowerCase();
/**
 * 在生词本里找同一个词。拼写相同就算，不分大小写；德语名词还有带冠词和不带冠词两种存法，das Haus 和 Haus 是同一个词。
 * 去掉冠词以后要分大小写（das Essen 和动词 essen 不是一个词）；知道冠词的要一样（der See 湖和 die See 海不是一个词）。
 */
export function wordFinder(words: Word[]): (text: string, language: 'en' | 'de') => Word | undefined {
    const exact = new Map<string, Word>(), bare = new Map<string, Word>(), articled = new Map<string, Word>();
    for (const word of words) {
        const text = word.word.trim(), core = coreOf(text, word.language);
        exact.set(`${word.language}:${text.toLowerCase()}`, word);
        (core.length === text.length ? bare : articled).set(`${word.language}:${core}`, word);
    }
    return (text, language) => {
        const wanted = text.trim(), core = coreOf(wanted, language);
        const found = exact.get(`${language}:${wanted.toLowerCase()}`);
        if (found || core.length === wanted.length) return found ?? articled.get(`${language}:${core}`);
        const noun = bare.get(`${language}:${core}`), articles = noun ? articlesIn(noun.meaning) : [];
        return articles.length === 0 || articles.includes(wanted.slice(0, 3).toLowerCase()) ? noun : undefined;
    };
}
