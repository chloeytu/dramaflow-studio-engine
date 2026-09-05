import test from 'node:test';
import assert from 'node:assert/strict';
import {recallNovelChapters, KNOWLEDGE_RETRIEVAL_VERSION} from '../build-local/server/knowledge-retrieval.js';

const chapter = (number, content) => ({number, title: `章节${number}`, content, unitId: `unit-${number}`});
const scene = (episodeNumber, sceneNumber, lines) => ({episodeNumber, sceneNumber, lines});

test('scene recall searches the complete chapter set without chapter/episode proximity', () => {
  const chapters = [chapter(1, '今天大家在山路旁谈话。'), chapter(900, '密探在茶铺用口味暗号接头，对接情报据点。'), chapter(50, '大雨冲垮桥梁，商人放弃过河。')];
  const scenes = [scene(1, '1-1', ['人物甲：茶铺是情报对接据点，按口味暗号接头。'])];
  const result = recallNovelChapters(chapters, scenes, 1);
  assert.equal(result.version, KNOWLEDGE_RETRIEVAL_VERSION);
  assert.equal(result.novelChaptersSearched, 3);
  assert.equal(result.exhaustiveSemanticSearch, false);
  assert.equal(result.selected[0], chapters[1]);
  assert.ok(result.scenes[0].candidates[0].matchedTerms.length);
  assert.deepEqual(recallNovelChapters([...chapters].reverse(), scenes, 1), result);
});

test('separate scenes and the end of a long query get recall opportunities', () => {
  const chapters = [chapter(3, '粮仓起火，守卫灭火。'), chapter(27, '受伤的信鸽带回军情密信。'), chapter(8, '许多人在房里等待。')];
  const long = Array.from({length: 400}, (_, i) => `【字幕】讨论事项${i}。`);
  const result = recallNovelChapters(chapters, [scene(4, '4-1', ['△ 粮仓起火，守卫灭火。']), scene(4, '4-2', [...long, '人物乙：信鸽带来军情密信。'])], 2);
  assert.deepEqual(result.selected.map(item => item.number), [3, 27]);
  assert.equal(result.scenes[1].queryLineCount, 401);
  assert.equal(result.scenes[1].candidates[0].chapterNumber, 27);
});

test('repeated captions and speaker labels do not amplify recall', () => {
  const chapters = [chapter(1, '王某在家中睡觉。'), chapter(20, '茶铺通过口味暗号交接密信。')];
  const a = recallNovelChapters(chapters, [scene(1, '1-1', ['王某：茶铺通过口味暗号交接密信。'])]);
  const b = recallNovelChapters(chapters, [scene(1, '1-1', ['李某：茶铺通过口味暗号交接密信。', '【字幕】茶铺通过口味暗号交接密信。', '李某：茶铺通过口味暗号交接密信。'])]);
  assert.deepEqual(a.selected, b.selected);
  assert.deepEqual(a.scenes[0].candidates, b.scenes[0].candidates);
  assert.equal(a.scenes[0].candidates[0].chapterNumber, 20);
});

test('zero-hit scenes are explicit and receive no numbered fallback', () => {
  const result = recallNovelChapters([chapter(1, '鲸鱼穿过海洋。'), chapter(2, '渔船停在码头。')], [scene(1, '1-1', ['◆ Quasar pulsar neutrino']), scene(2, '2-1', [])]);
  assert.deepEqual(result.selected, []);
  assert.deepEqual(result.scenes.map(item => item.candidates), [[], []]);
  assert.equal(result.exhaustiveSemanticSearch, false);
});

test('retrieval keeps original text and rejects ambiguous chapter/scene identities', () => {
  const chapters = [chapter(700, '茶铺暗号\n\n不得截断的章节后半部分。')];
  const frozen = JSON.stringify(chapters);
  const result = recallNovelChapters(chapters, [scene(1, '1-1', ['【字幕】茶铺暗号'])], 1);
  assert.equal(JSON.stringify(chapters), frozen);
  assert.equal(result.selected[0].content, chapters[0].content);
  assert.throws(() => recallNovelChapters([...chapters, ...chapters], []), /重复章节/);
  assert.throws(() => recallNovelChapters(chapters, [scene(1, '1-1', []), scene(1, '1-1', [])]), /重复集场/);
  assert.throws(() => recallNovelChapters(chapters, [], 0), /正整数/);
});
