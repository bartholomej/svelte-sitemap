import fg from 'fast-glob';
import fs from 'fs';
import path from 'path';
import { create } from 'xmlbuilder2';
import type { XMLBuilder } from 'xmlbuilder2/lib/interfaces.js';
import pkg from '../../package.json' with { type: 'json' };
import { CHANGE_FREQ, CHUNK, OUT_DIR } from '../const.js';
import type { ChangeFreq, Options, OptionsSvelteSitemap, PagesJson } from './../dto/index.js';
import {
  cliColors,
  errorMsgAllExcluded,
  errorMsgFolder,
  errorMsgHtmlFiles,
  errorMsgWrite,
  successMsg
} from './vars.helper.js';

const version = pkg.version;

const getUrl = (page: string, domain: string, options: Options) => {
  let slash: '' | '/' = getSlash(domain);

  let trimmed = removeHtml(page.replace(/^\/+/, '').replace(/(^|\/)index\.html$/, '$1'));

  // Add all traling slashes
  if (options?.trailingSlashes) {
    trimmed = trimmed.length && !trimmed.endsWith('/') ? trimmed + '/' : trimmed;
  } else {
    trimmed = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
    slash = trimmed ? slash : '';
  }

  // URI-encode each path segment to handle special characters (e.g. spaces → %20).
  // Decode first to avoid double-encoding already percent-encoded segments.
  trimmed = trimmed
    .split('/')
    .map((segment) => {
      try {
        return encodeURIComponent(decodeURIComponent(segment));
      } catch {
        return encodeURIComponent(segment);
      }
    })
    .join('/');

  return `${domain}${slash}${trimmed}`;
};

export const removeHtml = (fileName: string) => {
  if (fileName?.endsWith('.html')) {
    return fileName.slice(0, -5);
  }
  return fileName;
};

export async function prepareData(domain: string, options?: Options): Promise<PagesJson[]> {
  const FOLDER = getOutDir(options);

  const ignore = prepareIgnored(options?.ignore);
  const changeFreq = prepareChangeFreq(options);
  const pages: string[] = await fg('**/*.html', { cwd: FOLDER, ignore });

  if (options?.additional) pages.push(...options.additional);

  pages.sort();

  const results: PagesJson[] = [];
  const seen = new Set<string>();

  for (const page of pages) {
    const url = getUrl(page, domain, options);
    const pathUrl = getUrl(page, '', options);
    const path = pathUrl.startsWith('/') ? pathUrl : `/${pathUrl}`;

    const defaultItem: PagesJson = {
      loc: url,
      page: url,
      changeFreq: changeFreq,
      changefreq: changeFreq,
      lastMod: options?.resetTime ? new Date().toISOString().split('T')[0] : '',
      lastmod: options?.resetTime ? new Date().toISOString().split('T')[0] : ''
    };

    let item: PagesJson | null;

    if (options?.transform) {
      const transformed = await options.transform(options as OptionsSvelteSitemap, path);
      if (transformed === null) {
        item = null;
      } else {
        item = transformed ? { ...defaultItem, ...transformed } : defaultItem;
      }
    } else {
      item = defaultItem;
    }

    if (item) {
      if (!item.loc) item.loc = item.page;
      if (!item.page) item.page = item.loc;

      if (item.changefreq === undefined && item.changeFreq !== undefined)
        item.changefreq = item.changeFreq;
      if (item.changeFreq === undefined && item.changefreq !== undefined)
        item.changeFreq = item.changefreq;

      if (item.lastmod === undefined && item.lastMod !== undefined) item.lastmod = item.lastMod;
      if (item.lastMod === undefined && item.lastmod !== undefined) item.lastMod = item.lastmod;

      if (item.loc && item.loc !== url && !/^https?:\/\//.test(item.loc)) {
        const base = domain.endsWith('/') ? domain.slice(0, -1) : domain;
        if (item.loc.startsWith('/')) {
          if (item.loc === '/' && !options?.trailingSlashes) {
            item.loc = base;
          } else {
            item.loc = `${base}${item.loc}`;
          }
        } else {
          const slash = getSlash(domain);
          item.loc = `${domain}${slash}${item.loc}`;
        }
        item.page = item.loc;
      }

      if (seen.has(item.loc)) continue;
      seen.add(item.loc);
      results.push(item);
    }
  }

  results.sort((a, b) => a.page.localeCompare(b.page));

  detectErrors(
    {
      folder: !fs.existsSync(FOLDER),
      htmlFiles: !pages.length,
      ignored: !pages.length && !!ignore && (await fg('**/*.html', { cwd: FOLDER })).length > 0
    },
    FOLDER
  );

  if (pages.length && !results.length) {
    console.error(cliColors.red, errorMsgAllExcluded('transform'));
  }

  await checkPrerenderRoutes(pages, FOLDER, options);

  return results;
}

export const detectErrors = (
  { folder, htmlFiles, ignored }: { folder: boolean; htmlFiles: boolean; ignored?: boolean },
  outDir: string = OUT_DIR
) => {
  if (folder && htmlFiles) {
    console.error(cliColors.red, errorMsgFolder(outDir));
  } else if (htmlFiles && ignored) {
    console.error(cliColors.red, errorMsgAllExcluded('ignore'));
  } else if (htmlFiles) {
    // If no page exists, then the static adapter is probably not used
    console.error(cliColors.red, errorMsgHtmlFiles(outDir));
  }
};

export const checkPrerenderRoutes = async (pages: string[], outDir: string, options?: Options) => {
  // Check if it's a SvelteKit build by checking for the '_app' directory in output folder
  const appDirExists = fs.existsSync(path.join(outDir, '_app'));

  if (appDirExists && pages.length > 0) {
    const hasOnlyRootOrFallback = pages.every(
      (page) => page === 'index.html' || page === 'fallback.html'
    );

    const hasNoAdditional = !options?.additional || options.additional.length === 0;

    if (hasOnlyRootOrFallback && hasNoAdditional) {
      console.warn(
        cliColors.yellow,
        `  ⚠️ Warning: Only the homepage or fallback page was found in '${outDir}/'.\n` +
          `    If your SvelteKit site has multiple routes, make sure you enabled prerendering for them.\n` +
          `    For SPA (Single Page Apps), you can add routes manually using the 'additional' option.`
      );
    }
  }
};

export const writeSitemap = (items: PagesJson[], options: Options, domain: string): void => {
  const outDir = getOutDir(options);

  if (items?.length <= CHUNK.maxSize) {
    createFile(items, options, outDir);
  } else {
    // If the number of pages is greater than the chunk size, then we split the sitemap into multiple files
    // and create an index file that links to all of them
    // https://support.google.com/webmasters/answer/183668?hl=en
    const numberOfChunks = Math.ceil(items.length / CHUNK.maxSize);

    console.log(
      cliColors.cyanAndBold,
      `> Oh, your site is huge! Writing ${numberOfChunks} sitemaps of up to ${CHUNK.maxSize} pages and their index sitemap.xml`
    );

    for (let i = 0; i < items.length; i += CHUNK.maxSize) {
      const chunk = items.slice(i, i + CHUNK.maxSize);
      createFile(chunk, options, outDir, i / CHUNK.maxSize + 1);
    }
    createIndexFile(numberOfChunks, outDir, options, domain);
  }
};

const createFile = (
  items: PagesJson[],
  options: Options,
  outDir: string,
  chunkId?: number
): void => {
  const hasAlternateRefs = items.some(
    (item) => item.alternateRefs && item.alternateRefs.length > 0
  );
  const sitemap = createXml('urlset', hasAlternateRefs);
  addAttribution(sitemap, options);

  for (const item of items) {
    const page = sitemap.ele('url');
    // fallbacks for backward compatibility
    const loc = item.loc || item.page;
    if (loc) {
      page.ele('loc').txt(loc);
    }

    const lastmod = item.lastmod || item.lastMod;
    if (lastmod) {
      page.ele('lastmod').txt(lastmod);
    }

    const changefreq = item.changefreq || item.changeFreq;
    if (changefreq) {
      page.ele('changefreq').txt(changefreq);
    }

    if (item.priority !== undefined && item.priority !== null) {
      page.ele('priority').txt(item.priority.toString());
    }

    if (item.alternateRefs && Array.isArray(item.alternateRefs)) {
      for (const ref of item.alternateRefs) {
        page.ele('xhtml:link', {
          rel: 'alternate',
          hreflang: ref.hreflang,
          href: ref.href
        });
      }
    }
  }

  const xml = finishXml(sitemap);

  const fileName = chunkId ? `sitemap-${chunkId}.xml` : 'sitemap.xml';

  try {
    fs.writeFileSync(`${outDir}/${fileName}`, xml);
    console.log(cliColors.green, successMsg(outDir, fileName));
  } catch (e) {
    console.error(cliColors.red, errorMsgWrite(outDir, fileName), e);
  }
};

const createIndexFile = (
  numberOfChunks: number,
  outDir: string,
  options: Options,
  domain: string
): void => {
  const FILENAME = 'sitemap.xml';
  const slash = getSlash(domain);

  const sitemap = createXml('sitemapindex');
  addAttribution(sitemap, options);

  for (let i = 1; i <= numberOfChunks; i++) {
    sitemap.ele('sitemap').ele('loc').txt(`${domain}${slash}sitemap-${i}.xml`);
  }

  const xml = finishXml(sitemap);

  try {
    fs.writeFileSync(`${outDir}/${FILENAME}`, xml);
    console.log(cliColors.green, successMsg(outDir, FILENAME));
  } catch (e) {
    console.error(cliColors.red, errorMsgWrite(outDir, FILENAME), e);
  }
};

const prepareIgnored = (ignored: string | string[]): string[] | undefined => {
  if (!ignored) return undefined;

  const list = Array.isArray(ignored) ? ignored : [ignored];
  const patterns = new Set<string>();

  for (const raw of list) {
    if (!raw) continue;

    const entry = raw.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!entry) continue;

    patterns.add(entry);
    patterns.add(`${entry}/**`);

    // Flat route files (trailingSlash: false, e.g. build/404.html) aren't matched by the folder pattern
    if (!entry.endsWith('.html')) {
      patterns.add(`${entry}.html`);
    }
  }

  return patterns.size ? [...patterns] : undefined;
};

const prepareChangeFreq = (options: Options): ChangeFreq => {
  let result: ChangeFreq = null;

  if (options?.changeFreq) {
    if (CHANGE_FREQ.includes(options.changeFreq)) {
      result = options.changeFreq;
    } else {
      console.log(
        cliColors.red,
        `  × Change frequency '${options.changeFreq}' is not valid, so I ignore it. Allowed values: ${CHANGE_FREQ.join(', ')}`
      );
    }
  }
  return result;
};

const getOutDir = (options: Options): string =>
  path.normalize(options?.outDir ?? OUT_DIR).replace(/(.)[\\/]+$/, '$1');

const getSlash = (domain: string) => (domain.split('/').pop() ? '/' : '');

const createXml = (
  elementName: 'urlset' | 'sitemapindex',
  hasAlternateRefs = false
): XMLBuilder => {
  const attrs: Record<string, string> = {
    xmlns: 'http://www.sitemaps.org/schemas/sitemap/0.9'
  };
  if (hasAlternateRefs) {
    attrs['xmlns:xhtml'] = 'http://www.w3.org/1999/xhtml';
  }
  return create({ version: '1.0', encoding: 'UTF-8' }).ele(elementName, attrs);
};

const finishXml = (sitemap: XMLBuilder): string => {
  return sitemap.end({ prettyPrint: true });
};

const addAttribution = (sitemap: XMLBuilder, options: Options): void => {
  if (options?.attribution !== false) {
    sitemap.com(
      ` This file was automatically generated by https://github.com/bartholomej/svelte-sitemap v${version} `
    );
  }
};
