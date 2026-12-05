export type ParsedSearchQuery = {
  raw: string;
  jmId: string | null;
  coreTitle: string;
  authors: string[];
  isComplex: boolean;
};

const NOISE_TAGS = new Set([
  "中国翻訳", "中文", "汉化", "漢化", "无修正", "無修正", "全彩", "dl版", "单行本", "單行本",
  "同人", "短篇", "长篇", "長篇", "cg", "生肉", "日文", "嵌字", "机翻", "機翻", "去码", "去碼",
  "步兵", "骑兵", "digital", "decensored", "uncensored", "chinese", "english",
]);

const BRACKETED = /\[[^\]]*\]|【[^】]*】|\([^()]*(?:\([^()]*\)[^()]*)*\)|\{[^}]*\}/g;
const URL = /(?:https?:\/\/|www\.)[^\s[\]【】(){}<>"「」『』]+/gi;
const AUTHOR = /作者[:：]\s*([^\s/|,，[\]【】(){}]+)/g;
const ORNAMENTS = /[★☆♥♡♦♣♪♫◆◇●○]/g;
const TRAILING_NOISE = /(?:[\s/|,，-]*(?:汉化|漢化|中国翻訳|无修正|無修正|dl版|全彩|单行本|單行本|去码|去碼))+$/i;

function isNoise(text: string): boolean {
  return NOISE_TAGS.has(text.toLowerCase()) || /^(?:c\d{2,3}$|comic1|ff\d+$|\d{4}$)/i.test(text);
}

function cleanText(text: string): string {
  return text.replace(ORNAMENTS, " ").replace(/\s+/g, " ").trim();
}

export function parseShareQuery(rawInput: string): ParsedSearchQuery {
  const raw = rawInput.normalize("NFKC").trim();
  const jmId = raw.match(/^(?:jm)?\s*(\d{3,10})$/i)?.[1]
    ?? raw.match(/(?:album|photo)\/(\d{3,10})\b/i)?.[1]
    ?? raw.match(/\bjm[\s:#-]*(\d{4,10})\b/i)?.[1]
    ?? null;

  const text = raw.replace(URL, " ").replace(/\bjm[\s:#-]*\d+\b/gi, " ");
  const segments = Array.from(text.matchAll(BRACKETED), ([segment]) => cleanText(segment.slice(1, -1)));
  const candidates = [
    ...Array.from(text.matchAll(AUTHOR), ([, author]) => author),
    ...segments.flatMap((segment) => segment.replace(/^作者[:：]\s*/, "").split(/[()]/)),
  ];
  const authors: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const author = cleanText(candidate);
    const key = author.toLowerCase();
    if (author.length < 2 || isNoise(author) || seen.has(key)) continue;
    authors.push(author);
    seen.add(key);
    if (authors.length === 2) break;
  }

  let coreTitle = cleanText(text.replace(BRACKETED, " ").replace(AUTHOR, " "))
    .replace(/[\s/|,，-]+$/, "").replace(TRAILING_NOISE, "").trim();
  if (coreTitle.length < 2) {
    coreTitle = segments.filter((segment) => segment.length >= 2 && !isNoise(segment))
      .reduce((longest, segment) => segment.length > longest.length ? segment : longest, "")
      || cleanText(text);
  }

  return {
    raw,
    jmId,
    coreTitle,
    authors,
    isComplex: Boolean(!jmId && coreTitle.length >= 2 && (coreTitle !== raw || authors.length > 0)),
  };
}
