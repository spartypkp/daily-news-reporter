import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

// Shared: filter junk citations from Perplexity responses
const JUNK_CITATION_PATTERNS = [/youtube\.com/, /youtu\.be/, /\.pdf$/i];
function filterCitations(citations: string[]): { title: string; url: string }[] {
  return citations
    .filter((url) => !JUNK_CITATION_PATTERNS.some((p) => p.test(url)))
    .map((url) => {
      try {
        return { title: new URL(url).hostname.replace('www.', ''), url };
      } catch {
        return { title: url, url };
      }
    });
}

// ============================================================================
// DISCOVERY TOOL — used by workflow step, not agents
// ============================================================================

// Google News RSS: free, no API key, real-time wire feed.
// This is the editorial desk's raw material, not something the Writer uses directly.
export const discoverNews = createTool({
  id: 'discover-news',
  description:
    'Discover recent news articles on a given topic via Google News RSS. Returns timestamped articles from real publications. No API key needed.',
  inputSchema: z.object({
    topic: z.string().describe('The news topic to search for'),
  }),
  outputSchema: z.object({
    articles: z.array(
      z.object({
        title: z.string(),
        url: z.string(),
        description: z.string(),
        source: z.string(),
        published: z.string(),
      }),
    ),
    topic: z.string(),
  }),
  execute: async ({ topic }) => {
    const encoded = encodeURIComponent(topic);
    const rssUrl = `https://news.google.com/rss/search?q=${encoded}&hl=en-US&gl=US&ceid=US:en`;

    const response = await fetch(rssUrl);
    if (!response.ok) {
      throw new Error(`Google News RSS error: ${response.status}`);
    }

    const xml = await response.text();
    const items = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];

    const now = Date.now();
    const FORTY_EIGHT_HOURS = 48 * 60 * 60 * 1000;

    const parsed = items.slice(0, 20).map((item) => {
      const title = item.match(/<title>([\s\S]*?)<\/title>/)?.[1]
        ?.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() || '';
      const link = item.match(/<link>([\s\S]*?)<\/link>/)?.[1]?.trim() || '';
      const description = item.match(/<description>([\s\S]*?)<\/description>/)?.[1]
        ?.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/<[^>]*>/g, '').trim() || '';
      const source = item.match(/<source[^>]*>([\s\S]*?)<\/source>/)?.[1]
        ?.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() || 'Unknown';
      const pubDate = item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1]?.trim() || '';

      return { title, url: link, description, source, published: pubDate };
    }).filter((a) => {
      if (a.title.length === 0) return false;
      if (a.published) {
        const pubTime = new Date(a.published).getTime();
        if (!isNaN(pubTime) && now - pubTime > FORTY_EIGHT_HOURS) return false;
      }
      return true;
    });

    return { articles: parsed, topic };
  },
});

// ============================================================================
// WRITER AGENT TOOLKIT — journalistic research tools
// ============================================================================
// A good journalist doesn't just Google and write. They:
// 1. Research the story deeply (primary reporting)
// 2. Verify claims and find additional angles (supplementary sourcing)
// 3. Look up background on entities (context building)
//
// Each tool maps to a distinct phase of journalistic process.
// The Writer should use them in roughly this order, but has editorial judgment
// about what a story needs.

// --- Tool 1: Deep Research (Perplexity sonar-pro) ---
// PRIMARY REPORTING. This is the main investigation tool.
// Use sonar-pro (200K context, 2x search results) for comprehensive research.
// Returns a narrative synthesis with real, citable source URLs.
//
// Journalistic purpose: This is your reporting. You're building the factual
// foundation of the story. The wire feed tells you WHAT happened; this tool
// tells you the full picture — competing perspectives, expert reactions,
// numbers, timeline, and context you can't get from a headline.

export const researchStory = createTool({
  id: 'research-story',
  description:
    'Deep-research a story using Perplexity sonar-pro (200K context, premium search). This is your PRIMARY reporting tool. Call this FIRST for every story. Returns a detailed narrative with citable source URLs. Use when you need: the full picture behind a headline, competing perspectives, expert reactions, specific numbers/data, or historical context. This is how you get real URLs to cite.',
  inputSchema: z.object({
    headline: z.string().describe('The story headline to research'),
    context: z
      .string()
      .describe('What you already know from the wire feed — helps Perplexity build on existing info rather than repeat it'),
  }),
  outputSchema: z.object({
    findings: z.string(),
    sources: z.array(
      z.object({
        title: z.string(),
        url: z.string(),
      }),
    ),
  }),
  execute: async ({ headline, context }) => {
    const apiKey = process.env.PERPLEXITY_API_KEY;
    if (!apiKey) throw new Error('PERPLEXITY_API_KEY is not set');

    const response = await fetch('https://api.perplexity.ai/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'sonar-pro',
        messages: [
          {
            role: 'system',
            content:
              'You are a news researcher doing primary reporting. Given a story headline and context, find: the key facts and numbers, competing perspectives, expert reactions, historical context, and related developments. Be thorough. Write as a structured narrative, not bullet points. CRITICAL: Cite text article sources (news sites, press releases, official statements) — NEVER cite YouTube or video URLs. Prefer authoritative sources: Reuters, AP, Bloomberg, NYT, WSJ, official company blogs, government sites.',
          },
          {
            role: 'user',
            content: `Research this story in depth:\n\nHeadline: ${headline}\n\nWhat we already know: ${context}\n\nFind: the full picture — additional details, competing perspectives, expert reactions, specific numbers, historical context, and what happens next.`,
          },
        ],
        temperature: 0.1,
        return_citations: true,
        search_recency_filter: 'week',
      }),
    });

    if (!response.ok) throw new Error(`Perplexity API error: ${response.status}`);

    const data = await response.json();
    const findings = data.choices?.[0]?.message?.content || '';
    const citations: string[] = data.citations || [];

    return { findings, sources: filterCitations(citations) };
  },
});

// --- Tool 2: Quick Search (Perplexity sonar) ---
// SUPPLEMENTARY SOURCING. Lightweight, fast, cheap.
// Use for: verifying a specific claim, finding one additional source,
// answering a quick factual question, filling a gap in your reporting.
//
// Journalistic purpose: Good journalists don't publish with one source.
// After your deep research, use this to spot-check claims, find a second
// source for a key number, or answer a specific question that came up
// during writing. "Is this acquisition price correct?" "When was this
// company founded?" "What did the CEO say in response?"

export const searchWeb = createTool({
  id: 'search-web',
  description:
    'Quick web search using Perplexity sonar (fast, lightweight). Use for SUPPLEMENTARY sourcing after your main research: verify a specific claim, find a second source for a key fact, answer a quick question that came up during writing, or fill a gap. NOT for primary research — use researchStory for that. Good journalism means checking your facts with multiple sources.',
  inputSchema: z.object({
    query: z.string().describe('A specific, focused search query — not a broad topic, but a precise question or fact to verify'),
  }),
  outputSchema: z.object({
    answer: z.string(),
    sources: z.array(
      z.object({
        title: z.string(),
        url: z.string(),
      }),
    ),
  }),
  execute: async ({ query }) => {
    const apiKey = process.env.PERPLEXITY_API_KEY;
    if (!apiKey) throw new Error('PERPLEXITY_API_KEY is not set');

    const response = await fetch('https://api.perplexity.ai/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'sonar',
        messages: [
          {
            role: 'system',
            content:
              'You are a fact-checker. Answer the question concisely with specific facts, numbers, and dates. Cite text sources only — never YouTube or video URLs. Be precise, not comprehensive.',
          },
          {
            role: 'user',
            content: query,
          },
        ],
        temperature: 0.1,
        return_citations: true,
        search_recency_filter: 'week',
      }),
    });

    if (!response.ok) throw new Error(`Perplexity API error: ${response.status}`);

    const data = await response.json();
    const answer = data.choices?.[0]?.message?.content || '';
    const citations: string[] = data.citations || [];

    return { answer, sources: filterCitations(citations) };
  },
});

// --- Tool 3: Entity Lookup (Wikipedia REST API) ---
// CONTEXT BUILDING. Free, instant, no API key.
// Returns background on people, companies, and organizations.
//
// Journalistic purpose: When you mention an entity for the first time,
// your reader needs context. "Nebius" means nothing without "the cloud
// computing company spun out of Yandex in 2023." "Jensen Huang" needs
// "Nvidia CEO and co-founder." This tool gives you that grounding so
// your story reads like it was written by a beat reporter, not someone
// who just discovered the topic.

export const lookupEntity = createTool({
  id: 'lookup-entity',
  description:
    'Look up background on a person, company, or organization via Wikipedia. Free, instant. Use for CONTEXT BUILDING: when an entity appears in your story for the first time and your reader needs to know who/what they are. Returns a summary, description, and Wikipedia URL. "Nebius" → "cloud computing company spun out of Yandex." Good journalists always identify entities on first mention.',
  inputSchema: z.object({
    entity: z.string().describe('The name of the person, company, or organization to look up'),
  }),
  outputSchema: z.object({
    title: z.string(),
    summary: z.string(),
    description: z.string(),
    url: z.string(),
    found: z.boolean(),
  }),
  execute: async ({ entity }) => {
    const endpoint = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(entity)}`;

    const response = await fetch(endpoint, {
      headers: { Accept: 'application/json' },
    });

    if (response.status === 404) {
      return {
        title: entity,
        summary: '',
        description: 'No Wikipedia article found',
        url: '',
        found: false,
      };
    }

    if (!response.ok) {
      throw new Error(`Wikipedia API error: ${response.status}`);
    }

    const data = await response.json();

    return {
      title: data.title ?? entity,
      summary: data.extract ?? '',
      description: data.description ?? '',
      url: data.content_urls?.desktop?.page ?? '',
      found: true,
    };
  },
});
