import { describe, expect, it } from 'vitest';
import { findTargets } from './cloze';

const found = (example: string, word: string, language: 'en' | 'de' = 'de') => findTargets(example, word, language).map(({ start, end }) => example.slice(start, end));

describe('例句中的目标词', () => {
    it('找出每一处出现，忽略大小写和冠词', () => {
        expect(found('Das Haus neben dem Haus.', 'das Haus')).toEqual(['Haus', 'Haus']);
        expect(found('Step by step.', 'step', 'en')).toEqual(['Step', 'step']);
    });
    it('只匹配完整的词，变元音也算字母', () => {
        expect(found('Die Hausaufgaben sind fertig.', 'Haus')).toEqual([]);
        expect(found('Er übt täglich.', 'bt')).toEqual([]);
        expect(found('Schöne Grüße!', 'Grüße')).toEqual(['Grüße']);
    });
    it('词里的特殊符号按原文匹配，空内容没有结果', () => {
        expect(found('I like C++ (a lot).', 'c++', 'en')).toEqual(['C++']);
        expect(found('', 'Haus')).toEqual([]);
        expect(found('Das Haus.', 'der ')).toEqual([]);
    });
});
