/** Local recall only. A high retrieval score is never an adaptation verdict. */
export const KNOWLEDGE_RETRIEVAL_VERSION = "scene-bm25-diverse/v1";

export interface RecallChapter { number: number; title: string; content: string }
export interface RecallScene { episodeNumber: number; sceneNumber: string; lines: string[] }
export interface SceneRecall {
  episodeNumber: number; sceneNumber: string; queryLineCount: number; queryTermCount: number;
  candidates: Array<{ chapterNumber: number; score: number; matchedTerms: string[] }>;
}

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const stop = new Set(["一个", "一名", "画面", "男子", "女子", "中年", "年轻", "男人", "女人", "人物", "角色", "近景", "特写", "远景", "字幕", "旁白", "音效", "镜头", "身穿", "身着", "黑色", "白色", "保持", "持续", "切至", "切换", "面向", "画外", "上身", "衣服", "衣物", "左侧", "右侧", "正面", "侧面", "可以", "这个", "那个", "什么", "就是", "这样", "那个", "现在", "一个人", "没有", "自己"]);

function clean(text: string) {
  // Speaker identities and repeated subtitle/dialogue renderings must not
  // outweigh what happens in a scene. Do not alter stored source text.
  return text.normalize("NFKC").toLowerCase()
    .replace(/^\s*[^#△【\s][^:：\n]{0,24}[：:]/u, "")
    .replace(/^\s*(?:△|【(?:字幕|音效)】)\s*/u, "");
}

function queryTerms(lines: string[]) {
  const weights = new Map<string, number>();
  for (const line of lines) {
    // Visual description remains searchable, but stock camera/clothing prose
    // should not displace a short, discriminating utterance late in the scene.
    const weight = /^\s*(?:△|【音效】)/u.test(line) ? .65 : 1.5;
    for (const term of terms(clean(line))) weights.set(term, Math.max(weights.get(term) ?? 0, weight));
  }
  return weights;
}

function terms(text: string) {
  const values: string[] = [];
  for (const part of segmenter.segment(text)) {
    if (part.isWordLike && part.segment.length >= 2 && !stop.has(part.segment) && !/^\d+$/u.test(part.segment)) values.push(part.segment);
  }
  // Character n-grams retain retrieval for uncommon names/phrases that the
  // local dictionary splits differently. There is no first-N query cutoff.
  for (const run of text.match(/[\u3400-\u9fff]{2,}/gu) ?? []) {
    for (const size of [2, 3]) for (let at = 0; at + size <= run.length; at++) {
      const term = run.slice(at, at + size);
      if (!stop.has(term)) values.push(term);
    }
  }
  return values;
}

export function recallNovelChapters<T extends RecallChapter>(chapters: T[], scenes: RecallScene[], maxChapters = 8) {
  if (!Number.isSafeInteger(maxChapters) || maxChapters < 1) throw new Error("候选章节数量必须为正整数");
  if (new Set(chapters.map(chapter => chapter.number)).size !== chapters.length) throw new Error("章节召回不接受重复章节坐标");
  if (new Set(scenes.map(scene => `${scene.episodeNumber}:${scene.sceneNumber}`)).size !== scenes.length) throw new Error("章节召回不接受重复集场坐标");
  const querySets = scenes.map(scene => queryTerms(scene.lines));
  const vocabulary = new Set(querySets.flatMap(set => [...set.keys()]));
  const frequency = new Map<string, number>();
  const documents = chapters.map(chapter => {
    const counts = new Map<string, number>();
    for (const term of terms((chapter.title + "\n" + chapter.content).normalize("NFKC").toLowerCase())) {
      if (vocabulary.has(term)) counts.set(term, (counts.get(term) ?? 0) + 1);
    }
    for (const term of counts.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return { chapter, counts, length: Math.max(1, chapter.content.length) };
  });
  const averageLength = documents.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, documents.length);
  const ranked: SceneRecall[] = scenes.map((scene, index) => {
    const query = [...querySets[index].keys()].filter(term => frequency.has(term));
    const candidates = documents.map(doc => {
      const contributions = query.flatMap(term => {
        const count = doc.counts.get(term) ?? 0;
        if (!count) return [];
        const df = frequency.get(term)!;
        const idf = Math.log(1 + (documents.length - df + .5) / (df + .5));
        const value = querySets[index].get(term)! * idf * count * 2.2 / (count + 1.2 * (.25 + .75 * doc.length / averageLength));
        return [{ term, value }];
      }).sort((a, b) => b.value - a.value || a.term.localeCompare(b.term));
      return { chapterNumber: doc.chapter.number, score: contributions.reduce((sum, term) => sum + term.value, 0), matchedTerms: contributions.slice(0, 12).map(item => item.term) };
    }).filter(candidate => candidate.score > 0).sort((a, b) => b.score - a.score || a.chapterNumber - b.chapterNumber);
    return { episodeNumber: scene.episodeNumber, sceneNumber: scene.sceneNumber, queryLineCount: scene.lines.length, queryTermCount: querySets[index].size,
      candidates: candidates.slice(0, Math.max(8, maxChapters)).map(item => ({ ...item, score: Number(item.score.toFixed(6)) })) };
  });
  // Each scene gets a chance before one long scene consumes the entire packet.
  // Never use episode/chapter-number proximity as evidence or a fallback.
  const selected = new Set<number>();
  const cursors = ranked.map(() => 0);
  while (selected.size < maxChapters) {
    let added = false;
    for (const [index, scene] of ranked.entries()) {
      while (cursors[index] < scene.candidates.length && selected.has(scene.candidates[cursors[index]].chapterNumber)) cursors[index]++;
      const candidate = scene.candidates[cursors[index]++];
      if (candidate) { selected.add(candidate.chapterNumber); added = true; }
      if (selected.size >= maxChapters) break;
    }
    if (!added) break;
  }
  const byNumber = new Map(chapters.map(chapter => [chapter.number, chapter]));
  return { version: KNOWLEDGE_RETRIEVAL_VERSION, selected: [...selected].map(number => byNumber.get(number)!), scenes: ranked, novelChaptersSearched: chapters.length, exhaustiveSemanticSearch: false as const };
}
