/**
 * Imports the official ArcGIS Enterprise documentation (which contains the Portal for ArcGIS
 * help since 12.1) from doc.esri.com into "JSONL 版/enterprise/".
 *
 *   npm run import:enterprise
 *
 * Pages come from each section's table of contents, plus links that stay inside the doc set.
 * Each page uses Esri's Simplified Chinese edition, converted to Traditional Chinese, when one
 * exists, and the English original otherwise. The import refuses to replace an existing corpus
 * with a much smaller one, so an outage at Esri cannot wipe the chapter.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { Converter } from 'opencc-js/cn2t';
import { parseEsriHtmlToCards } from '../src/lib/docFormatter';
import type { CatalogEntry, CollectionReport, DocCard } from '../src/lib/types';
import { esriDocUrl, isAllowedEsriFetchUrl, normalizeEsriDocPath } from '../src/lib/urlSafety';

const OUT_DIR = path.join(process.cwd(), 'JSONL 版', 'enterprise');
const PREFIX = 'enterprise/';
const CONCURRENCY = 5;
const MAX_PAGES = 5000;
const MAX_SHARD_BYTES = 15 * 1024 * 1024;
const MAX_FAILED_RATIO = 0.02;
const MIN_SIZE_RATIO = 0.8;

const SEEDS = [
  'introduction/what-is-arcgis-enterprise-.html',
  'plan/what-is-portal-for-arcgis-.html',
  'deploy/arcgis-enterprise-software-setup-guide.html',
  'administer/administer-organization.html',
  'create/create-maps-and-apps.html',
  'analyze/perform-analysis-mv.html',
  'share/get-started-with-sharing.html',
  'share/publishing-in-arcgis-enterprise.html',
  'share/publish-features.html',
  'share/data-publishing-and-enterprise.html',
  'apps/get-started-with-apps.html',
].map((p) => PREFIX + p);

const SECTIONS: Record<string, [en: string, zh: string]> = {
  introduction: ['Introduction', '簡介'],
  plan: ['Plan', '規劃'],
  deploy: ['Deploy', '部署'],
  administer: ['Administer', '管理'],
  create: ['Create', '建立地圖與應用程式'],
  analyze: ['Analyze', '分析'],
  share: ['Share', '發布與共用'],
  apps: ['Apps', '應用程式'],
};

const toTaiwan = Converter({ from: 'cn', to: 'twp' });

/**
 * Repairs for the phrase-based converter: words it splits wrongly (e.g. "被发布" → "被髮布") and
 * general IT wording that does not fit ArcGIS terms. Applied in order.
 */
const REPAIRS: Array<[RegExp, string]> = [
  [/髮/g, '發'],
  [/麵/g, '面'],
  [/錶/g, '表'],
  [/隻/g, '只'],
  [/閤/g, '合'],
  [/瞭(?=解決)/g, '了'],
  [/瞭(?!解|望|然)/g, '了'],
  [/捲(?![動雲起])/g, '卷'],
  [/乾管/g, '幹管'],
  [/釋出/g, '發布'],
  [/托管/g, '託管'],
  [/併發布/g, '並發布'],
  [/許可權/g, '權限'],
  [/專案/g, '項目'], // 项目 is a portal "item", not a project
  [/模板/g, '範本'],
  [/型別/g, '類型'],
  [/引數/g, '參數'],
  [/例項/g, '實例'],
  [/字段/g, '欄位'],
  [/賬戶/g, '帳戶'],
  [/計算機/g, '電腦'],
  [/區域性/g, '局部'],
  [/全域性/g, '全域'],
  [/高階/g, '進階'],
  [/嚮導/g, '精靈'],
  [/相簿/g, '圖庫'],
  [/安裝程序/g, '安裝程式'],
  [/(?<!Esri )社群/g, '社區'],
  [/門戶網站|門戶/g, '入口網站'],
];

/** Simplified Chinese → Traditional Chinese with Taiwan wording. */
function toTraditional(text: string): string {
  return REPAIRS.reduce((out, [pattern, value]) => out.replace(pattern, value), toTaiwan(text));
}

async function fetchHtml(url: string): Promise<{ status: number; html: string }> {
  let last = 'unknown error';
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    try {
      let target = url;
      for (let hop = 0; hop < 4; hop++) {
        if (!isAllowedEsriFetchUrl(target)) return { status: 403, html: '' };
        const res = await fetch(target, {
          redirect: 'manual',
          signal: AbortSignal.timeout(20_000),
          headers: { 'User-Agent': 'ArcGIS-Pro-Docs-AI-Gateway/1.0 (+https://doc.esri.com)', Accept: 'text/html' },
        });
        const location = res.headers.get('location');
        if (res.status >= 300 && res.status < 400 && location) {
          target = new URL(location, target).toString();
          continue;
        }
        if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
        return { status: res.status, html: res.ok ? await res.text() : '' };
      }
      return { status: 310, html: '' };
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(last);
}

function extractLinks(html: string, pageUrl: string): string[] {
  const $ = cheerio.load(html);
  const found = new Set<string>();
  $('a[href]').each((_, a) => {
    try {
      const url = new URL($(a).attr('href') ?? '', pageUrl);
      if (!/^\/en\/arcgis-enterprise\/(?:latest|\d+\.\d+)\//.test(url.pathname)) return;
      const rel = normalizeEsriDocPath(url.origin + url.pathname);
      if (rel?.startsWith(PREFIX) && rel !== `${PREFIX}index.html`) found.add(rel);
    } catch {
      // not a URL
    }
  });
  return [...found];
}

interface TocNode {
  name?: string;
  href?: string;
  topicHref?: string;
  items?: TocNode[];
}

/** Reads one section's table of contents: page path → titles from the top level down to the page. */
async function readToc(section: string, language: 'en' | 'zh-cn'): Promise<Map<string, string[]>> {
  const url = `https://doc.esri.com/${language}/arcgis-enterprise/latest/${section}/toc.json`;
  const trails = new Map<string, string[]>();
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!res?.ok) {
    console.warn(`[enterprise] no table of contents at ${url} (${res?.status ?? 'unreachable'})`);
    return trails;
  }
  const walk = (nodes: TocNode[], parents: string[]): void => {
    for (const node of nodes) {
      const trail = node.name ? [...parents, node.name.trim()] : parents;
      const href = node.href ?? node.topicHref;
      const rel = href ? normalizeEsriDocPath(new URL(href, url).toString()) : null;
      if (rel?.startsWith(PREFIX) && !trails.has(rel)) trails.set(rel, trail);
      if (node.items) walk(node.items, trail);
    }
  };
  walk(((await res.json()) as TocNode).items ?? [], []);
  return trails;
}

interface ImportedPage {
  entry: CatalogEntry;
  cards: DocCard[];
  language: string;
}

const hasChinese = (text: string): boolean => /[\u4e00-\u9fff]/.test(text);

function localizeCard(card: DocCard): DocCard {
  const zh = (value: string): string => toTraditional(value);
  return {
    ...card,
    section: zh(card.section),
    ...(card.text !== undefined && { text: card.kind === '程式或語法' ? card.text : zh(card.text) }),
    ...(card.steps && { steps: card.steps.map(zh) }),
    ...(card.headers && { headers: card.headers.map(zh) }),
    ...(card.values && { values: card.values.map(zh) }),
  };
}

function buildPage(
  rel: string,
  html: { en: string; zh: string },
  toc: { en: Map<string, string[]>; zh: Map<string, string[]> }
): ImportedPage | null {
  const sourceEnUrl = esriDocUrl(rel);
  const parse = (language: 'en' | 'zh-cn') =>
    parseEsriHtmlToCards({
      html: language === 'en' ? html.en : html.zh,
      relativePath: rel,
      sourceUrl: esriDocUrl(rel, language),
      sourceEnUrl,
      language,
    });

  const en = parse('en');
  const zh = html.zh ? parse('zh-cn') : null;
  // Untranslated pages are served in English under /zh-cn/ as well.
  const translated = zh !== null && zh.cards.some((c) => hasChinese(c.text ?? c.steps?.join('') ?? ''));
  const cards = translated ? zh.cards.map(localizeCard) : en.cards;
  if (cards.length === 0) return null;

  const titleZh = translated ? toTraditional(zh.title) : en.title;
  const [sectionEn, sectionZh] = SECTIONS[rel.split('/')[1]] ?? ['Other', '其他'];
  const english = ['ArcGIS Enterprise & Portal', sectionEn, ...(toc.en.get(rel) ?? []).slice(0, -1), en.title];
  const chapter = [
    'ArcGIS Enterprise 與 Portal',
    sectionZh,
    ...(toc.zh.get(rel) ?? toc.en.get(rel) ?? []).slice(0, -1).map(toTraditional),
    titleZh,
  ];
  const idPrefix = crypto.createHash('sha1').update(rel).digest('hex').slice(0, 18);
  return {
    entry: { path: rel, english, chapter, included: true },
    cards: cards.map((card, i) => ({
      ...card,
      id: `${idPrefix}-${i + 1}`,
      topic: titleZh,
      english: en.title,
      chapter: chapter.slice(0, -1),
    })),
    language: translated ? '官方中文轉繁體' : '官方英文原文',
  };
}

function writeCorpus(pages: ImportedPage[], missing: string[]): void {
  const count = (keys: string[]): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  };
  const cards = pages.flatMap((p) => p.cards);
  const report: CollectionReport = {
    official_pages: pages.length + missing.length,
    indexed_pages: pages.length,
    cards: cards.length,
    by_chapter: { enterprise: pages.length },
    by_type: count(cards.map((c) => c.kind)),
    by_language: count(pages.map((p) => p.language)),
    missing,
    excluded: [],
    content_pages: pages.length,
    sdk_member_urls: 0,
  };

  const reportFile = path.join(OUT_DIR, '收錄報告.json');
  if (fs.existsSync(reportFile)) {
    const before = (JSON.parse(fs.readFileSync(reportFile, 'utf8')) as CollectionReport).indexed_pages;
    if (pages.length < before * MIN_SIZE_RATIO) {
      throw new Error(`Only ${pages.length} pages found, ${before} before; keeping the existing corpus.`);
    }
  }

  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let shard: string[] = [];
  let bytes = 0;
  let index = 1;
  const flush = (): void => {
    if (shard.length === 0) return;
    fs.writeFileSync(path.join(OUT_DIR, `${String(index++).padStart(3, '0')}.jsonl`), shard.join(''));
    shard = [];
    bytes = 0;
  };
  for (const page of pages) {
    // A page never spans two shards, so it can be read with one byte range.
    const block = page.cards.map((c) => `${JSON.stringify(c)}\n`).join('');
    const size = Buffer.byteLength(block);
    if (bytes + size > MAX_SHARD_BYTES) flush();
    shard.push(block);
    bytes += size;
  }
  flush();
  fs.writeFileSync(path.join(OUT_DIR, '目錄.json'), JSON.stringify(pages.map((p) => p.entry), null, 1));
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(`[enterprise] ${JSON.stringify({ ...report, missing: missing.length })}`);
}

async function main(): Promise<void> {
  const toc = { en: new Map<string, string[]>(), zh: new Map<string, string[]>() };
  for (const section of Object.keys(SECTIONS)) {
    for (const [rel, trail] of await readToc(section, 'en')) toc.en.set(rel, trail);
    for (const [rel, trail] of await readToc(section, 'zh-cn')) toc.zh.set(rel, trail);
  }
  console.log(`[enterprise] table of contents: ${toc.en.size} pages (en), ${toc.zh.size} (zh-cn)`);

  const seen = new Set<string>([...toc.en.keys(), ...SEEDS]);
  const queue = [...seen];
  const pages = new Map<string, ImportedPage>();
  const failed: string[] = [];
  const gone: string[] = [];
  let active = 0;

  const worker = async (): Promise<void> => {
    while (queue.length > 0 || active > 0) {
      const rel = queue.shift();
      if (!rel) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      active++;
      try {
        const [en, zh] = await Promise.all([
          fetchHtml(esriDocUrl(rel)),
          fetchHtml(esriDocUrl(rel, 'zh-cn')),
        ]);
        if (!en.html) {
          gone.push(`${rel} (HTTP ${en.status})`);
          continue;
        }
        for (const link of extractLinks(en.html, esriDocUrl(rel))) {
          if (seen.has(link)) continue;
          if (seen.size >= MAX_PAGES) throw new Error(`More than ${MAX_PAGES} pages discovered`);
          seen.add(link);
          queue.push(link);
        }
        const page = buildPage(rel, { en: en.html, zh: zh.html }, toc);
        if (page) pages.set(rel, page);
        else gone.push(`${rel} (no content)`);
      } catch (err) {
        failed.push(rel);
        console.warn(`[enterprise] failed ${rel}: ${err instanceof Error ? err.message : err}`);
      } finally {
        active--;
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  console.log(`[enterprise] skipped ${gone.length} dead or empty links:\n  ${gone.sort().join('\n  ')}`);
  if (failed.length > seen.size * MAX_FAILED_RATIO) {
    throw new Error(`${failed.length} of ${seen.size} pages failed; keeping the existing corpus.`);
  }
  // Table-of-contents order first, then the remaining pages by path, so reruns give small diffs.
  const order = new Map([...toc.en.keys()].map((rel, i) => [rel, i]));
  const sorted = [...pages.values()].sort(
    (a, b) =>
      (order.get(a.entry.path) ?? Infinity) - (order.get(b.entry.path) ?? Infinity) ||
      a.entry.path.localeCompare(b.entry.path)
  );
  writeCorpus(sorted, failed.sort());
}

await main();
