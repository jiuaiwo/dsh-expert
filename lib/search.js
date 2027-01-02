// @ts-check
/**
 * T专家 搜索打分（前后端共用，纯函数、无平台依赖）。
 *
 * 两处消费者：
 *   - 客户端 `src/client/catalog.js` 的 `matchExpert` / `rankExperts`：
 *     设置页专家列表、输入区挑选弹窗、`@` 触发菜单。
 *   - host 侧 `lib/index.js` 的 `list_t_experts(query)`：模型按主题找专家。
 *
 * 2026-12 重做（用户反馈「搜索不精准」）。旧实现是把五个字段拼成一条小写字符串做
 * `includes(query)`，带来四个问题：
 *   1. 多词查询（「前端 开发」「UI设计」）要求整串连续出现 → 大量本该命中的专家被漏掉；
 *   2. 没有任何相关度排序 → 只在简介里顺带提了一句的专家排在名字直接命中的专家前面；
 *   3. 英文短词按子串匹配 →「AI」命中 `email` / `maintain` 里的 `ai`；
 *   4. 分类名（division / divisionZh / divisionEn）不在搜索范围里。
 *
 * 现在的做法：
 *   - 查询按空白（含全角）与常见标点切成词，各词都要命中（AND 语义）；
 *   - 每个词分别看 名字（中/英）→ slug → 分类名 → 简介，取最高分；名字与 slug 还做
 *     「去分隔符」比较（`UI设计` 能命中 `UI 设计师`）；
 *   - 纯 ASCII 词在英文文本里按词边界匹配（前后不是字母数字），中文词直接子串匹配；
 *   - 多词分数相加，按总分降序；同分保持传入顺序（Array.prototype.sort 稳定）。
 */

/** 查询分词符：空白（含全角空格）、中英文逗号/顿号/分号/斜杠/竖线。 */
const QUERY_SEPARATORS = /[\s\u3000,，、;；/|]+/u;
/** 名字/slug 做「压缩比较」时去掉的分隔符：空白、连字符、下划线、中点。 */
const NAME_SEPARATORS = /[\s\u3000\-_·]+/gu;
/** 纯 ASCII 字母数字词才做词边界判断；中文（含中英混排）词直接子串匹配。 */
const ASCII_WORD = /^[a-z0-9]+$/u;

/** 评分权重（同一词在多个字段命中时取最高分，不累加）。 */
const SCORE = {
  NAME_EXACT: 1000,
  NAME_COMPACT_EXACT: 900,
  NAME_PREFIX: 650,
  NAME_COMPACT_PREFIX: 620,
  NAME_COMPACT_CONTAINS: 360,
  NAME_WORD: 520,
  NAME_CONTAINS: 420,
  SLUG_EXACT: 700,
  SLUG_PREFIX: 500,
  SLUG_WORD_EXACT: 380,
  SLUG_WORD_PREFIX: 360,
  SLUG_WORD: 340,
  SLUG_CONTAINS: 220,
  DIVISION_EXACT: 520,
  DIVISION_PREFIX: 300,
  DIVISION_WORD: 240,
  DIVISION_CONTAINS: 160,
  DESCRIPTION: 90,
};

/**
 * 纯 ASCII 且短于 3 个字符的词（`ai` / `ui` / `go` / `c`）只认「完整词」或「词边界」：
 * 前缀匹配会把 `air`、`aid`、`AIOps` 当成「AI」。中文词与 ≥3 字符的英文词照常前缀匹配。
 */
function isStrictWord(token) {
  return token.length < 3 && ASCII_WORD.test(token);
}

/**
 * 搜索字段按专家对象缓存（WeakMap）。快照刷新后旧对象整体回收。
 * 键与 `scoreExpert` / `rankExperts` 收到的专家对象是同一个。
 */
const HAYSTACKS = new WeakMap();

/** 小写字符串；非字符串一律当空串。 */
function lower(value) {
  return typeof value === "string" ? value.toLowerCase() : "";
}

/** 去空、去重（保序）。 */
function unique(list) {
  const out = [];
  for (const item of list) {
    if (item !== "" && !out.includes(item)) out.push(item);
  }
  return out;
}

/**
 * 归一化后的搜索字段。
 *
 * 同时吃两套对象形状：
 *   - 客户端快照：`name` 是中文名、`nameEn` 是英文名、`description` 是中文简介、`descriptionEn` 是英文简介，
 *     另有 `divisionZh` / `divisionEn`；
 *   - host 原始专家：`nameZh` 是中文名、`name` 是英文原文、`descriptionZh` 是中文简介、`description` 是英文原文。
 * 两套取并集后去重即可。
 */
function haystackOf(expert) {
  let cached = HAYSTACKS.get(expert);
  if (cached === undefined) {
    const names = unique([lower(expert?.nameZh), lower(expert?.name), lower(expert?.nameEn)]);
    const descriptions = unique([lower(expert?.descriptionZh), lower(expert?.description), lower(expert?.descriptionEn)]);
    const divisions = unique([lower(expert?.division), lower(expert?.divisionZh), lower(expert?.divisionEn)]);
    const slug = lower(expert?.slug);
    cached = {
      names,
      namesCompact: unique(names.map((name) => name.replace(NAME_SEPARATORS, ""))),
      slug,
      slugCompact: slug.replace(/[-_\s]+/gu, ""),
      slugWords: slug.split(/[-_\s]+/u).filter(Boolean),
      divisions,
      divisionsCompact: unique(divisions.map((name) => name.replace(NAME_SEPARATORS, ""))),
      descriptions,
    };
    HAYSTACKS.set(expert, cached);
  }
  return cached;
}

/** 把查询切成小写词；空查询返回空数组。 */
export function tokenizeQuery(query) {
  return lower(query).split(QUERY_SEPARATORS).filter(Boolean);
}

/** 字符码是否为 ASCII 字母或数字（词边界判断用）。 */
function isAsciiWordChar(code) {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

/**
 * 在 `hay` 里找按词边界出现的 `token`：token 前后都不能紧挨 ASCII 字母或数字。
 * 中文紧邻时算边界（如 `由AI理性解读` 里的 `AI` 命中「ai」）；`email` 里的 `ai` 不算。
 */
function hasWord(hay, token) {
  let from = 0;
  while (from <= hay.length - token.length) {
    const at = hay.indexOf(token, from);
    if (at === -1) return false;
    const before = at > 0 ? hay.charCodeAt(at - 1) : 0;
    const after = at + token.length < hay.length ? hay.charCodeAt(at + token.length) : 0;
    if (!isAsciiWordChar(before) && !isAsciiWordChar(after)) return true;
    from = at + 1;
  }
  return false;
}

/** 单词 `token` 在名字字段上的得分。 */
function scoreNames(hay, token) {
  const ascii = ASCII_WORD.test(token);
  const strict = isStrictWord(token);
  let best = 0;
  for (const name of hay.names) {
    if (name === token) return SCORE.NAME_EXACT;
    if (!strict && name.startsWith(token)) best = Math.max(best, SCORE.NAME_PREFIX);
    else if (ascii) {
      // 纯 ASCII 词只认词边界，不做裸子串：否则「AI」命中 `paid` / `maintain` 里的 ai。
      if (hasWord(name, token)) best = Math.max(best, SCORE.NAME_WORD);
    } else if (name.includes(token)) {
      best = Math.max(best, SCORE.NAME_CONTAINS);
    }
  }
  // 压缩形式：`UI设计` ↔ `UI 设计师`、`front end` ↔ `frontend` 这类空格/连字符差异。
  const compactToken = token.replace(NAME_SEPARATORS, "");
  if (compactToken !== "") {
    for (const name of hay.namesCompact) {
      if (name === compactToken) best = Math.max(best, SCORE.NAME_COMPACT_EXACT);
      else if (!strict && name.startsWith(compactToken)) best = Math.max(best, SCORE.NAME_COMPACT_PREFIX);
      else if (!ascii && name.includes(compactToken)) best = Math.max(best, SCORE.NAME_COMPACT_CONTAINS);
    }
  }
  return best;
}

/** 单词 `token` 在 slug 上的得分（slug 形如 `engineering-frontend-developer`）。 */
function scoreSlug(hay, token) {
  const slug = hay.slug;
  if (slug === "") return 0;
  const ascii = ASCII_WORD.test(token);
  const strict = isStrictWord(token);
  if (slug === token) return SCORE.SLUG_EXACT;
  if (!strict && slug.startsWith(token)) return SCORE.SLUG_PREFIX;
  let best = 0;
  if (hay.slugWords.includes(token)) best = SCORE.SLUG_WORD_EXACT;
  else if (!strict && hay.slugWords.some((word) => word.startsWith(token))) best = SCORE.SLUG_WORD_PREFIX;
  else if (ascii) {
    if (hasWord(slug, token)) best = Math.max(best, SCORE.SLUG_WORD);
  } else if (slug.includes(token)) best = SCORE.SLUG_CONTAINS;
  // 纯 ASCII 词只认词边界（已经在上面的 slugWords / hasWord 里判过）：
  // 再做裸子串会重蹈 `email`、`maintain` 里命中「ai」的覆辙。非 ASCII 词（如中文）在 slug 里
  // 不可能出现，兜底 includes 只为保持旧行为对混合符号的宽容度。
  return best;
}

/** 单词 `token` 在分类名（key / 中文标签 / 英文标签）上的得分。 */
function scoreDivisions(hay, token) {
  const ascii = ASCII_WORD.test(token);
  let best = 0;
  for (const division of hay.divisions) {
    if (division === token) return SCORE.DIVISION_EXACT;
    if (!ascii && division.startsWith(token)) best = Math.max(best, SCORE.DIVISION_PREFIX);
    else if (ascii) {
      if (hasWord(division, token)) best = Math.max(best, SCORE.DIVISION_WORD);
    } else if (division.includes(token)) {
      best = Math.max(best, SCORE.DIVISION_CONTAINS);
    }
  }
  return best;
}

/** 单词 `token` 在简介上的得分：只做「是否提到」级别的弱命中，不压过名字/分类。 */
function scoreDescriptions(hay, token) {
  // 单字符查询噪声太大（中文「的」「人」、英文「a」满屏都是），简介不参与。
  if (token.length < 2) return 0;
  const ascii = ASCII_WORD.test(token);
  for (const description of hay.descriptions) {
    if (ascii) {
      if (hasWord(description, token)) return SCORE.DESCRIPTION;
    } else if (description.includes(token)) {
      return SCORE.DESCRIPTION;
    }
  }
  return 0;
}

/** 单个词在一位专家上的最高分；0 表示不命中。 */
function scoreToken(hay, token) {
  return Math.max(
    scoreNames(hay, token),
    scoreSlug(hay, token),
    scoreDivisions(hay, token),
    scoreDescriptions(hay, token),
  );
}

/**
 * 查询命中专家的得分：每个词都要至少命中一个字段（AND），总分为各词得分之和。
 * 空查询返回 0（调用方按「不过滤」处理）。
 */
export function scoreExpert(expert, query) {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return 0;
  const hay = haystackOf(expert);
  let total = 0;
  for (const token of tokens) {
    const score = scoreToken(hay, token);
    if (score === 0) return 0;
    total += score;
  }
  return total;
}

/**
 * 布尔命中判断（`@` 菜单等只需要过滤、不需要排序的地方用它）。
 *
 * 签名沿用历史调用 `(expert, active, query)`（客户端一直这么传）；也容忍只给两个参数的
 * `(expert, query)`（单测/脚本用）。`active` 只占位不参与匹配：索引同时含中英两套字段。
 */
export function matchExpert(expert, active, query) {
  const text = query === undefined ? active : query;
  const tokens = tokenizeQuery(text);
  if (tokens.length === 0) return true;
  return scoreExpert(expert, text) > 0;
}

/**
 * 带分数的搜索：返回 `[{ expert, score }]`，按相关度降序，同分保持输入顺序。
 * 空查询返回空数组（调用方自行处理「不过滤」）。
 */
export function searchExperts(experts, query) {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];
  const list = Array.isArray(experts) ? experts : [];
  const scored = [];
  for (let index = 0; index < list.length; index += 1) {
    const expert = list[index];
    const score = scoreExpert(expert, query);
    if (score > 0) scored.push({ expert, score, index });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map(({ expert, score }) => ({ expert, score }));
}

/**
 * 过滤并按相关度排序（不修改传入数组）。空查询原样返回（保持调用方的原有顺序）。
 *
 * @param experts - 候选专家数组。
 * @param active - 当前语言（签名与旧 `matchExpert` 保持一致；索引同时含中英两套字段，语言不影响命中）。
 * @param query - 用户输入。
 */
export function rankExperts(experts, active, query) {
  const text = query === undefined ? active : query;
  const list = Array.isArray(experts) ? experts : [];
  if (tokenizeQuery(text).length === 0) return list;
  return searchExperts(list, text).map(({ expert }) => expert);
}
