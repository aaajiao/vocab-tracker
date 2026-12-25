import type { SavedSentence, Word } from '../types';
import { groupEntries } from './entries';
import { CATEGORY_CONFIG, LANGUAGE_CONFIG } from '../constants';

/** 整本生词本导出成 Markdown：单词和句子按日期排在一起，和「全部」里看到的一样。收藏的单词例句已经写在那个词下面。 */
export function exportMarkdown(words: Word[], sentences: SavedSentence[], now: Date): string {
    const groups = groupEntries(words, sentences, { tab: 'all', today: '' });
    const listed = groups.flatMap(({ entries }) => entries), sentenceCount = listed.filter(({ kind }) => kind === 'sentence').length;
    const lines: string[] = ['# 词汇本', '', `> 导出时间：${now.toLocaleString('zh-CN')}　共 ${listed.length - sentenceCount} 词${sentenceCount ? `、${sentenceCount} 句` : ''}`, ''];
    const heading = (text: string, tags: string[]) => `### ${text}${tags.filter(Boolean).map((tag) => `　\`${tag}\``).join('')}`;
    for (const { date, entries } of groups) {
        // 按本地时区解析 YYYY-MM-DD，避免以 UTC 解析在负时区少显示一天
        lines.push(`## ${new Date(`${date}T00:00:00`).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })}`, '');
        for (const entry of entries) {
            if (entry.kind === 'word') {
                const { word } = entry;
                lines.push(heading(word.word, [CATEGORY_CONFIG[word.category]?.label || '']), `- **释义**：${word.meaning}　_(${LANGUAGE_CONFIG[word.language].name})_`);
                if (word.example) lines.push(`- **例句**：${word.example}`);
                if (word.exampleCn) lines.push(`- **例句翻译**：${word.exampleCn}`);
                if (word.etymology) lines.push(`- **词源**：${word.etymology}`);
            } else {
                const { sentence } = entry;
                lines.push(heading(sentence.sentence, ['句子', sentence.scene || '']), `- **翻译**：${sentence.sentence_cn}　_(${LANGUAGE_CONFIG[sentence.language].name})_`);
                if (sentence.source_type === 'input' && sentence.keywords?.length) lines.push(`- **重点词**：${sentence.keywords.map(({ word, meaning }) => `${word}（${meaning}）`).join('、')}`);
                if (sentence.source_type === 'input') for (const { point, explanation } of sentence.grammar || []) lines.push(`- **语法**：${point}：${explanation}`);
            }
            lines.push('');
        }
    }
    return lines.join('\n');
}
