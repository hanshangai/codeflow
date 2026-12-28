/** 保留 PDF 页码、标题、题目与选项等结构行，防止它们被并入相邻正文。 */
const STRUCTURAL_LINE = /^(?:第\s*\d+\s*页|幻灯片\s*\d+|工作表[:：]|#{1,6}\s|[一二三四五六七八九十]+[、.．]|[（(][一二三四五六七八九十\d]+[)）]|\d+(?:\.\d+)*\s+\S|\d+[.、．)）](?!\d)|[A-Za-z][、.．)）]|[-*•·▪◦])/u;
/** 句末或冒号已经表达完整语义，后续换行默认视为新段落。 */
const TERMINAL_PUNCTUATION = /[。！？!?；;：:.）】」』][”’」』）)\]】]*$/u;
/** 中文与全角标点换行拼接时不额外插入空格。 */
const CJK_BOUNDARY = /[⺀-〿぀-鿿豈-﫿＀-￯]/u;
/** CJK 部首补充区中无法通过 NFKC 还原的常用简体部首。 */
const RADICAL_SUPPLEMENT: Record<string, string> = {
  "⼾": "户", "⺠": "民", "⺟": "母", "⻁": "虎", "⻄": "西", "⻅": "见", "⻆": "角", "⻉": "贝", "⻊": "足",
  "⻋": "车", "⻓": "长", "⻑": "長", "⻔": "门", "⻗": "雨", "⻘": "青", "⻙": "韦", "⻚": "页",
  "⻛": "风", "⻜": "飞", "⻝": "食", "⻢": "马", "⻣": "骨", "⻤": "鬼", "⻥": "鱼", "⻦": "鸟",
  "⻧": "卤", "⻨": "麦", "⻩": "黄", "⻪": "黾", "⻫": "齐", "⻬": "齐", "⻮": "齿", "⻰": "龙",
  "⻱": "龟", "⻲": "龟", "⻳": "龟",
};

/** 将 PDF 误提取的部首兼容字符还原为常用汉字，并清理控制字符。 */
function normalizeGlyphs(text: string): string {
  const cleaned = text.replace(/\r\n?/gu, "\n")
    .replace(/[ ]/gu, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, " ");
  let result = "";
  for (const ch of cleaned) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x2E80 && code <= 0x2FDF) || (code >= 0xF900 && code <= 0xFAFF) || (code >= 0x2F800 && code <= 0x2FA1F)) {
      result += RADICAL_SUPPLEMENT[ch] ?? ch.normalize("NFKC");
    } else result += ch;
  }
  return result;
}

/** 合并中文语境下由旧提取器或 PDF 片段间注入的多余空格。 */
function tidyCjkSpaces(line: string): string {
  return line
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/(\d) +(?=[年月日])/gu, "$1")
    .replace(/(?<=[⺀-〿぀-鿿豈-﫿＀-￯]) +(?=[⺀-〿぀-鿿豈-﫿＀-￯])/gu, "");
}

/** 判断前一行是否因 PDF 排版宽度被折断，短标题和完整句子保持独立。 */
function isSoftWrapped(previous: string, next: string): boolean {
  if (previous.replace(/\s+/gu, "").length < 24) return false;
  if (TERMINAL_PUNCTUATION.test(previous)) return false;
  return !STRUCTURAL_LINE.test(next);
}

/** 拼接折断行：中文直接相连，英文等边界保留一个空格。 */
function joinWrappedLines(previous: string, next: string): string {
  const left = previous.at(-1) ?? "";
  const right = next[0] ?? "";
  return CJK_BOUNDARY.test(left) || CJK_BOUNDARY.test(right) ? previous + next : `${previous} ${next}`;
}

/** 整理 PDF 提取文本，修复兼容字符与控制符并合并句内视觉换行。 */
export function normalizeExtractedPdfText(text: string): string {
  const lines = normalizeGlyphs(text).split("\n");
  const result: string[] = [];
  for (const raw of lines) {
    const line = tidyCjkSpaces(raw.trim());
    if (!line) {
      if (result.length && result.at(-1) !== "") result.push("");
      continue;
    }
    const previousIndex = result.length - 1;
    const previous = result[previousIndex];
    if (previous && isSoftWrapped(previous, line)) result[previousIndex] = joinWrappedLines(previous, line);
    else result.push(line);
  }
  return result.join("\n").trim();
}
