/**
 * Imports the official ArcGIS Enterprise documentation (which contains the Portal for ArcGIS
 * help since 12.1) from doc.esri.com into "JSONL 版/enterprise/".
 *
 *   npx tsx scripts/import-enterprise.ts            # full import
 *   npx tsx scripts/import-enterprise.ts --probe    # print the raw structure of a few pages
 *
 * Pages are discovered by following links that stay inside /en/arcgis-enterprise/latest/.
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
const CONCURRENCY = 6;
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

/** Simplified → Taiwan Traditional, undoing phrase conversions that are wrong for ArcGIS terms. */
function toTraditional(text: string): string {
  return toTaiwan(text)
    .replaceAll('釋出', '發布')
    .replaceAll('許可權', '權限')
    .replaceAll('專案', '項目') // 项目 is a portal "item", not a project
    .replaceAll('模板', '範本');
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
      if (rel?.startsWith(PREFIX)) found.add(rel);
    } catch {
      // not a URL
    }
  });
  return [...found];
}

async function probe(): Promise<void> {
  for (const p of ['enterprise/share/publish-features.html', 'enterprise/deploy/web-adaptor/install-arcgis-web-adaptor.html']) {
    for (const lang of ['en', 'zh-cn'] as const) {
      const { status, html } = await fetchHtml(esriDocUrl(p, lang));
      console.log(`\n===== ${lang} ${p} status=${status} bytes=${html.length} lang=${html.match(/<html[^>]*>/)?.[0]}`);
      const $ = cheerio.load(html);
      $('script:not([type="application/json"]), style, svg').remove();
      if (lang === 'en') console.log($.html().replace(/\s+/g, ' ').slice(0, 45_000));
      else console.log($('main').text().replace(/\s+/g, ' ').slice(0, 800));
    }
  }
}

if (process.argv.includes('--probe')) {
  await probe();
  process.exit(0);
}
