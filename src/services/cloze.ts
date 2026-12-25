// 例句挖空：在例句中定位目标词的纯函数，供出题与复习卡片共用。

// 去掉德语名词的冠词前缀（der/die/das + 空格），英文原样返回，供整词匹配用。
export function stripArticle(word: string, language: 'en' | 'de'): string {
    if (language === 'de') return word.replace(/^(der|die|das)\s+/i, '').trim();
    return word.trim();
}

/** 去掉写在前面的冠词和不定式的 to。 */
export const withoutArticle = (word: string) => word.trim().replace(/^(der|die|das|to|an?)\s+/i, '');

export interface Span { start: number; end: number }

/** 忽略大小写的整词匹配（按出现顺序逐个找）。整词边界用 Unicode 字母/数字断言，兼顾德语变元音 ä ö ü ß。 */
function wholeWord(text: string): RegExp {
    const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
        return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu');
    } catch {
        // 极老引擎不支持后行断言 / u 标志时的兜底
        return new RegExp(escaped, 'gi');
    }
}

/**
 * 目标词在例句中的全部出现：先去德语冠词，再忽略大小写整词匹配，按顺序返回每处的 [start, end)。
 * 必须找出全部出现（成语、强调、重复使用）：只挖第一处，后面原样留下的就是答案。
 * 空例句或没有命中时返回 []，这样的词不能出填空题。
 */
export function findTargets(example: string, word: string, language: 'en' | 'de'): Span[] {
    if (!example) return [];
    const core = stripArticle(word, language);
    if (!core) return [];
    return Array.from(example.matchAll(wholeWord(core)), (match) => ({ start: match.index, end: match.index + match[0].length }));
}

/** 中文里夹着的外文词。汉字也算字母，不能按整词边界找。 */
export function inLatinText(chinese: string, text: string): boolean {
    const wanted = text.toLowerCase();
    return (chinese.toLowerCase().match(/[\p{Script=Latin}\p{N}]+(?:[ '’-][\p{Script=Latin}\p{N}]+)*/gu) || []).some((found) => ` ${found} `.includes(` ${wanted} `));
}

/** 后面是标点、句末或并列连词：可分前缀就站在这样的位置。 */
export const CLAUSE_END = /^(?:\s*$|\s*[^\p{L}\p{N}\s]|\s+(?:und|oder|aber|sondern|denn)(?!\p{L}))/iu;

/**
 * 按顺序找出每一段在句子里的位置，有一段找不到就返回空数组。紧挨着的几段并成一处，「pass auf dich auf」不会挖成四个空。
 * word 是单词本身：aufpassen 的 auf 是可分前缀，「Pass auf die Stufe auf」里要找的是句末那个，不是介词。
 */
export function locateParts(sentence: string, parts: string[], word = ''): Span[] {
    const spans: Span[] = [];
    let from = 0;
    for (const [index, part] of parts.entries()) {
        const found = part ? Array.from(sentence.matchAll(wholeWord(part)), (match) => ({ start: match.index, end: match.index + match[0].length })).filter(({ start }) => start >= from) : [];
        const prefix = index > 0 && word.split(/\s+/).some((piece) => piece.length > part.length + 2 && piece.toLowerCase().startsWith(part.toLowerCase()));
        const place = (prefix && found.find(({ end }) => CLAUSE_END.test(sentence.slice(end)))) || found[0];
        if (!place) return [];
        from = place.end;
        const last = spans[spans.length - 1];
        if (last && !sentence.slice(last.end, place.start).trim()) last.end = from; else spans.push(place);
    }
    return spans;
}
