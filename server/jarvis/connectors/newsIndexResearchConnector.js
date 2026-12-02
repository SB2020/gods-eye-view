import { createHash } from 'node:crypto';
import { MissionValidationError, boundedText } from '../missionSchema.js';

const DEFAULT_MAX_SOURCES = 6;
const MAX_SOURCES = 8;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMESPANS = new Set(['24h', '48h', '7d']);

function connectorError(message, statusCode = 502) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function sha256(value) {
  return createHash('sha256').update(String(value || '')).digest('hex');
}

function cleanXmlText(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function rssTag(block, tag) {
  return cleanXmlText(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block)?.[1] || '');
}

function safeHttpUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

function isoDate(value) {
  const raw = String(value || '').trim();
  const compact = /^(\d{8})T(\d{6})Z$/.exec(raw);
  if (compact) {
    return `${compact[1].slice(0, 4)}-${compact[1].slice(4, 6)}-${compact[1].slice(6, 8)}T${compact[2].slice(0, 2)}:${compact[2].slice(2, 4)}:${compact[2].slice(4, 6)}Z`;
  }
  return !raw || Number.isNaN(Date.parse(raw)) ? null : new Date(raw).toISOString();
}

function sourceId({ provider, url, title, published_at: publishedAt }) {
  return `source_${sha256(`${provider}|${url}|${title}|${publishedAt || ''}`).slice(0, 24)}`;
}

function researchSource({ provider, title, url, publisherName, publisherUrl, publishedAt, sourceCountry = null }) {
  const articleUrl = safeHttpUrl(url);
  const publisher = safeHttpUrl(publisherUrl);
  if (!articleUrl || !title) return null;
  const record = {
    provider,
    title: boundedText(title, 'research source title', 300, { required: true }),
    url: articleUrl.href,
    publisher_name: boundedText(publisherName, 'research publisher name', 160) || articleUrl.hostname,
    publisher_url: publisher?.href || null,
    source_domain: (publisher?.hostname || articleUrl.hostname).replace(/^www\./, '').slice(0, 160),
    published_at: isoDate(publishedAt),
    source_country: boundedText(sourceCountry, 'research source country', 80) || null,
    evidence_scope: 'indexed_headline_and_metadata_only',
    authority: 'none',
    truth_status: 'externally_reported_unverified',
  };
  return { source_id: sourceId(record), ...record };
}

export function normalizeResearchRequest(value = {}) {
  const query = boundedText(value.query, 'research query', 240, { required: true });
  const timespan = TIMESPANS.has(value.timespan) ? value.timespan : '48h';
  const requestedMax = Number.parseInt(value.max_sources, 10) || DEFAULT_MAX_SOURCES;
  return {
    query,
    timespan,
    max_sources: Math.max(1, Math.min(MAX_SOURCES, requestedMax)),
  };
}

export function normalizeGoogleNewsRss(xml, limit = DEFAULT_MAX_SOURCES) {
  const records = [];
  const seen = new Set();
  for (const match of String(xml || '').matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = match[1];
    const sourceTag = /<source(?:\s[^>]*)?>([\s\S]*?)<\/source>/i.exec(block);
    const publisherUrl = /\burl=["']([^"']+)["']/i.exec(sourceTag?.[0] || '')?.[1] || '';
    const record = researchSource({
      provider: 'google-news-rss',
      title: rssTag(block, 'title'),
      url: rssTag(block, 'link'),
      publisherName: cleanXmlText(sourceTag?.[1] || ''),
      publisherUrl,
      publishedAt: rssTag(block, 'pubDate'),
    });
    if (!record) continue;
    const signature = `${record.title.toLowerCase()}|${record.source_domain}`;
    if (seen.has(signature)) continue;
    seen.add(signature);
    records.push(record);
    if (records.length >= Math.max(1, Math.min(MAX_SOURCES, limit))) break;
  }
  return records;
}

export function normalizeGdeltArticles(payload, limit = DEFAULT_MAX_SOURCES) {
  const records = [];
  const seen = new Set();
  for (const row of Array.isArray(payload?.articles) ? payload.articles : []) {
    const article = safeHttpUrl(row?.url || row?.url_mobile);
    const record = researchSource({
      provider: 'gdelt-doc-2',
      title: String(row?.title || '').replace(/\s+/g, ' ').trim(),
      url: article?.href,
      publisherName: row?.domain,
      publisherUrl: article ? `${article.protocol}//${article.hostname}/` : '',
      publishedAt: row?.seendate,
      sourceCountry: row?.sourcecountry,
    });
    if (!record) continue;
    const signature = `${record.title.toLowerCase()}|${record.source_domain}`;
    if (seen.has(signature)) continue;
    seen.add(signature);
    records.push(record);
    if (records.length >= Math.max(1, Math.min(MAX_SOURCES, limit))) break;
  }
  return records;
}

async function readTextCapped(response, maxBytes) {
  if (!response.body?.getReader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw connectorError('Research provider response exceeded the size limit', 502);
    return buffer.toString('utf8');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw connectorError('Research provider response exceeded the size limit', 502);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Fixed-provider, read-only news-index connector. It never fetches returned article URLs. */
export class NewsIndexResearchConnector {
  constructor({
    fetchImpl = globalThis.fetch,
    timeoutMs = 12_000,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    googleNewsEndpoint = 'https://news.google.com/rss/search',
    gdeltEndpoint = 'https://api.gdeltproject.org/api/v2/doc/doc',
    now = () => new Date(),
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = Math.max(1_000, Math.min(30_000, Number.parseInt(timeoutMs, 10) || 12_000));
    this.maxResponseBytes = Math.max(32 * 1024, Math.min(4 * 1024 * 1024, Number.parseInt(maxResponseBytes, 10) || DEFAULT_MAX_RESPONSE_BYTES));
    this.googleNewsEndpoint = googleNewsEndpoint;
    this.gdeltEndpoint = gdeltEndpoint;
    this.now = now;
  }

  availability() {
    return typeof this.fetchImpl === 'function'
      ? { available: true, providers: ['google-news-rss', 'gdelt-doc-2'] }
      : { available: false, providers: [], reason: 'No server-side fetch implementation is available' };
  }

  async fetchText(url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'GodsEyeView-Jarvis/0.1' },
      });
      if (!response.ok) throw connectorError(`upstream returned ${response.status}`);
      return await readTextCapped(response, this.maxResponseBytes);
    } catch (error) {
      if (error?.name === 'AbortError') throw connectorError('timed out', 504);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async search(value) {
    const availability = this.availability();
    if (!availability.available) throw connectorError(availability.reason, 503);
    const request = normalizeResearchRequest(value);
    const errors = [];
    const when = request.timespan === '24h' ? '1d' : request.timespan === '7d' ? '7d' : '2d';
    const googleParams = new URLSearchParams({
      q: `${request.query} when:${when}`,
      hl: 'en-US',
      gl: 'US',
      ceid: 'US:en',
    });
    try {
      const body = await this.fetchText(`${this.googleNewsEndpoint}?${googleParams}`);
      const sources = normalizeGoogleNewsRss(body, request.max_sources);
      if (sources.length) return this.result(request, 'google-news-rss', sources);
      errors.push('Google News RSS returned no usable sources');
    } catch (error) {
      errors.push(`Google News RSS ${String(error?.message || 'failed').slice(0, 120)}`);
    }

    const gdeltParams = new URLSearchParams({
      query: `"${request.query.replace(/["\\]/g, ' ')}"`,
      mode: 'artlist',
      format: 'json',
      maxrecords: String(request.max_sources),
      sort: 'datedesc',
      timespan: request.timespan,
    });
    try {
      const body = await this.fetchText(`${this.gdeltEndpoint}?${gdeltParams}`);
      const sources = normalizeGdeltArticles(JSON.parse(body), request.max_sources);
      if (sources.length) return this.result(request, 'gdelt-doc-2', sources);
      errors.push('GDELT DOC 2.0 returned no usable sources');
    } catch (error) {
      errors.push(`GDELT DOC 2.0 ${String(error?.message || 'failed').slice(0, 120)}`);
    }
    throw connectorError(`Research sources unavailable: ${errors.join('; ')}`);
  }

  result(request, provider, sources) {
    const now = this.now();
    const retrievedAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return {
      provider,
      retrieved_at: retrievedAt,
      request,
      source_count: sources.length,
      sources,
      boundary: 'These are indexed headlines and metadata, not full-article retrieval or independent factual verification.',
    };
  }
}

export { MAX_SOURCES };
