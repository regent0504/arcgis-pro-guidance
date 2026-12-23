import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { CHAPTER_LABELS, type ChapterKey, type DocCard } from './types';
import { extractChapterFromPath } from './urlSafety';

/**
 * Computes a deterministic SHA-256 hash of a page's structured card contents
 * for change detection during automated syncs.
 */
export function computeCardsContentHash(cards: DocCard[]): string {
  const canonical = cards.map((card) => ({
    section: card.section,
    kind: card.kind,
    text: card.text ?? '',
    steps: card.steps ?? [],
    parameter: card.parameter ?? '',
    headers: card.headers ?? [],
    values: card.values ?? [],
  }));
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex')
    .slice(0, 16);
}

export { formatPageAsLlmMarkdown, generateLlmsTxtIndex } from './markdownFormat';

type CardContent = Pick<DocCard, 'section' | 'kind' | 'text' | 'steps' | 'parameter' | 'headers' | 'values'>;

/** Platform variants shown by the toggle on ArcGIS Enterprise pages. */
const PIVOT_LABELS: Record<string, string> = {
  'os-windows': 'Windows',
  'os-linux': 'Linux',
  iis: 'IIS',
  'java-windows': 'Java on Windows',
  'java-linux': 'Java on Linux',
};

function pivotLabel(raw: string | undefined): string {
  return (raw ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((p) => PIVOT_LABELS[p] ?? p)
    .join(' / ');
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Text of a list item or table cell. Paragraphs, code blocks and nested list items start on their
 * own indented line, and platform-specific parts are marked, e.g. "[Linux] ...".
 */
function blockText($: cheerio.CheerioAPI, el: Parameters<cheerio.CheerioAPI>[0]): string {
  const $copy = $(el).clone();
  $copy.find('[data-pivot]').each((_, node) => {
    const $node = $(node);
    const $target = $node.children('p').first();
    ($target.length > 0 ? $target : $node).prepend(`[${pivotLabel($node.attr('data-pivot'))}] `);
  });
  $copy.find('pre').each((_, node) => {
    $(node).text($(node).text().trim().replace(/\n/g, '\u0001'));
  });
  $copy.find('li').prepend('\u0002');
  $copy.find('p, pre, h5, ul, ol, table, tr, br').before('\u0001');
  return $copy
    .text()
    .replace(/\s+/g, ' ')
    .replace(/\u0002[\s\u0001]*/g, '\u0001- ')
    .split('\u0001')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n   ');
}

/**
 * Collects cards from an ArcGIS Enterprise page. These pages rely on bullet lists, note boxes and
 * per-platform variants, which the ArcGIS Pro rules below do not capture.
 */
function collectEnterpriseCards(
  $: cheerio.CheerioAPI,
  docTitle: string,
  pushCard: (card: CardContent) => void
): void {
  const root = $('article, main, body').first();
  let heading = docTitle;

  root.find('h2, h3, h4, p, pre, ol, ul, table').each((_, el) => {
    const $el = $(el);
    if ($el.parents('li, td, th, pre').length > 0) return; // captured with its container
    const tag = el.tagName.toLowerCase();
    const platform = pivotLabel($el.closest('[data-pivot]').attr('data-pivot'));
    const section = platform ? `${heading} [${platform}]` : heading;

    if (/^h[234]$/.test(tag)) {
      heading = oneLine($el.text()) || heading;
    } else if (tag === 'pre') {
      const text = $el.text().trim();
      if (text) pushCard({ section, kind: '程式或語法', text });
    } else if (tag === 'ol') {
      const steps = $el.children('li').toArray().map((li) => {
        const own = pivotLabel($(li).attr('data-pivot'));
        return (own ? `[${own}] ` : '') + blockText($, li);
      }).filter(Boolean);
      if (steps.length > 0) pushCard({ section, kind: '有序步驟', steps });
    } else if (tag === 'ul') {
      const items = $el.children('li').toArray().map((li) => {
        const own = pivotLabel($(li).attr('data-pivot'));
        return `- ${own ? `[${own}] ` : ''}${blockText($, li)}`;
      });
      if (items.length > 0) pushCard({ section, kind: '說明', text: items.join('\n') });
    } else if (tag === 'table') {
      const rows = $el.find('tr').toArray().filter((tr) => $(tr).closest('table').is($el));
      const isHeader = (tr: (typeof rows)[number]) => $(tr).children('td').length === 0;
      const headers = rows.length > 0 && isHeader(rows[0])
        ? $(rows[0]).children('th').toArray().map((th) => oneLine($(th).text()))
        : [];
      for (const tr of rows.slice(headers.length > 0 ? 1 : 0)) {
        const values = $(tr).children('td, th').toArray().map((cell) => oneLine(blockText($, cell)));
        if (!values.some(Boolean)) continue;
        pushCard({
          section,
          kind: '表格',
          headers: values.map((__, i) => headers[i] || `Col ${i + 1}`),
          values,
        });
      }
    } else {
      const text = oneLine($el.text());
      if (!text) return;
      // Note, Tip, Caution... boxes keep their label on the first paragraph.
      const label = $el.is('.alert > p:first-of-type') ? oneLine($el.siblings('h5').first().text()) : '';
      pushCard({ section, kind: '說明', text: label ? `${label} ${text}` : text });
    }
  });
}

/**
 * Parses an official Esri ArcGIS Pro documentation HTML page into structured DocCards
 * compatible with the existing JSONL corpus schema.
 */
export function parseEsriHtmlToCards(params: {
  html: string;
  relativePath: string;
  sourceUrl: string;
  sourceEnUrl: string;
  language: 'en' | 'zh-cn';
}): { title: string; cards: DocCard[]; detectedVersion: string } {
  const $ = cheerio.load(params.html);

  // Remove non-content navigation, scripts, styles, headers, footers
  $('script, style, noscript, nav, footer, header, .site-nav, .toc-container, .feedback-container').remove();

  const h1Text = $('main h1, article h1, h1').first().text().replace(/\s+/g, ' ').trim();
  const docTitle =
    h1Text ||
    $('title')
      .first()
      .text()
      .replace(/—ArcGIS Pro.*$/i, '')
      .replace(/\|.*$/, '')
      .trim() ||
    params.relativePath;

  // Attempt to detect ArcGIS Pro version mentioned in meta or title
  const metaVersion =
    $('meta[name="version"]').attr('content') ||
    $('meta[name="product-version"]').attr('content') ||
    params.html.match(/ArcGIS Pro (\d+\.\d+)/i)?.[1] ||
    'latest';

  const root = $('main, article, #main-content, .content, body').first();
  const chapterKey: ChapterKey = extractChapterFromPath(params.relativePath);
  const chapterLabel = CHAPTER_LABELS[chapterKey]?.en ?? chapterKey;
  const idPrefix = crypto
    .createHash('sha1')
    .update(params.relativePath)
    .digest('hex')
    .slice(0, 14);

  const cards: DocCard[] = [];
  let currentSection = docTitle;
  let seq = 1;

  const pushCard = (partial: Omit<DocCard, 'id' | 'topic' | 'english' | 'chapter' | 'source' | 'source_en' | 'content_version' | 'source_language'>) => {
    cards.push({
      id: `live-${idPrefix}-${seq++}`,
      topic: docTitle,
      english: docTitle,
      chapter: [chapterLabel],
      source: params.sourceUrl,
      source_en: params.sourceEnUrl,
      content_version: metaVersion,
      source_language: params.language,
      ...partial,
    });
  };

  if (chapterKey === 'enterprise') {
    collectEnterpriseCards($, docTitle, pushCard);
    return { title: docTitle, cards, detectedVersion: metaVersion };
  }

  root.find('h2, h3, p, pre, ol, table').each((_, el) => {
    const tag = el.tagName?.toLowerCase();
    const $el = $(el);

    if (tag === 'h2' || tag === 'h3') {
      const heading = $el.text().replace(/\s+/g, ' ').trim();
      if (heading) {
        currentSection = heading;
      }
      return;
    }

    if (tag === 'pre') {
      const code = $el.text().trim();
      if (code && code.length > 3) {
        pushCard({
          section: currentSection,
          kind: '程式或語法',
          text: code,
        });
      }
      return;
    }

    if (tag === 'ol') {
      const steps: string[] = [];
      $el.children('li').each((__, li) => {
        const text = $(li).text().replace(/\s+/g, ' ').trim();
        if (text) steps.push(text);
      });
      if (steps.length > 0) {
        pushCard({
          section: currentSection,
          kind: '有序步驟',
          steps,
        });
      }
      return;
    }

    if (tag === 'table') {
      const headers: string[] = [];
      $el.find('thead th, tr:first-child th').each((__, th) => {
        const h = $(th).text().replace(/\s+/g, ' ').trim();
        if (h) headers.push(h);
      });

      const rows = $el.find('tbody tr').length > 0 ? $el.find('tbody tr') : $el.find('tr').slice(headers.length > 0 ? 1 : 0);
      rows.each((__, tr) => {
        const values: string[] = [];
        $(tr)
          .find('td')
          .each((___, td) => {
            values.push($(td).text().replace(/\s+/g, ' ').trim());
          });
        if (values.some(Boolean)) {
          const isParamTable =
            headers.some((h) => /parameter|參數|label|標注/i.test(h)) ||
            /parameter|syntax|參數|語法/i.test(currentSection);
          pushCard({
            section: currentSection,
            kind: isParamTable ? '參數' : '表格',
            parameter: isParamTable ? values[0] : '',
            headers: headers.length > 0 ? headers : values.map((_, idx) => `Col ${idx + 1}`),
            values,
          });
        }
      });
      return;
    }

    if (tag === 'p') {
      // Skip paragraphs nested inside li or td (already captured)
      if ($el.closest('li, td, pre').length > 0) return;
      const text = $el.text().replace(/\s+/g, ' ').trim();
      if (text && text.length >= 12) {
        pushCard({
          section: currentSection,
          kind: '說明',
          text,
        });
      }
    }
  });

  return {
    title: docTitle,
    cards,
    detectedVersion: metaVersion,
  };
}
