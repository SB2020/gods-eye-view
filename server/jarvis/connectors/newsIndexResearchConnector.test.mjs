import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NewsIndexResearchConnector,
  normalizeGdeltArticles,
  normalizeGoogleNewsRss,
  normalizeResearchRequest,
} from './newsIndexResearchConnector.js';

const rss = `<?xml version="1.0"?><rss><channel>
  <item><title>Fresh Chicago finding - Example News</title>
  <link>https://news.google.com/rss/articles/fresh-one?oc=5</link>
  <pubDate>Tue, 25 Aug 2026 21:06:46 GMT</pubDate>
  <source url="https://example.com">Example News</source></item>
</channel></rss>`;

test('Google News normalization creates deterministic, headline-only source records', () => {
  const first = normalizeGoogleNewsRss(rss, 6);
  const second = normalizeGoogleNewsRss(rss, 6);
  assert.deepEqual(first, second);
  assert.match(first[0].source_id, /^source_[a-f0-9]{24}$/);
  assert.equal(first[0].source_domain, 'example.com');
  assert.equal(first[0].evidence_scope, 'indexed_headline_and_metadata_only');
  assert.equal(first[0].truth_status, 'externally_reported_unverified');
});

test('research request and GDELT results are bounded and normalized', () => {
  assert.deepEqual(normalizeResearchRequest({ query: 'Chicago', timespan: 'bad', max_sources: 99 }), {
    query: 'Chicago',
    timespan: '48h',
    max_sources: 8,
  });
  const sources = normalizeGdeltArticles({ articles: [{
    title: 'A source-reported headline',
    url: 'https://publisher.test/story',
    domain: 'publisher.test',
    seendate: '20260825T210646Z',
    sourcecountry: 'United States',
  }] }, 6);
  assert.equal(sources[0].provider, 'gdelt-doc-2');
  assert.equal(sources[0].published_at, '2026-08-25T21:06:46Z');
});

test('connector uses one fixed provider and never fetches returned article URLs', async () => {
  const calls = [];
  const connector = new NewsIndexResearchConnector({
    fetchImpl: async (url) => {
      calls.push(String(url));
      return new Response(rss, { status: 200 });
    },
    googleNewsEndpoint: 'https://fixed-news.test/search',
    gdeltEndpoint: 'https://fixed-gdelt.test/doc',
    now: () => new Date('2026-08-25T21:30:00.000Z'),
  });
  const result = await connector.search({ query: 'Chicago transit', timespan: '48h', max_sources: 4 });
  assert.equal(result.provider, 'google-news-rss');
  assert.equal(result.retrieved_at, '2026-08-25T21:30:00.000Z');
  assert.equal(result.sources.length, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^https:\/\/fixed-news\.test\/search\?/);
  assert.doesNotMatch(calls[0], /example\.com/);
});

test('connector falls back to GDELT and fails visibly when both providers are unusable', async () => {
  let calls = 0;
  const connector = new NewsIndexResearchConnector({
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response('unavailable', { status: 503 });
      return new Response(JSON.stringify({ articles: [{
        title: 'Fallback headline',
        url: 'https://fallback.test/story',
        domain: 'fallback.test',
        seendate: '20260825T213000Z',
      }] }), { status: 200 });
    },
  });
  assert.equal((await connector.search({ query: 'Chicago', max_sources: 3 })).provider, 'gdelt-doc-2');
  assert.equal(calls, 2);

  const failed = new NewsIndexResearchConnector({
    fetchImpl: async () => new Response('not usable', { status: 503 }),
  });
  await assert.rejects(
    () => failed.search({ query: 'Chicago' }),
    /Research sources unavailable: Google News RSS upstream returned 503; GDELT DOC 2.0 upstream returned 503/,
  );
});
