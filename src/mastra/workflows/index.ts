import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';

// --- Shared Schemas ---

const DiscoveredArticleSchema = z.object({
  title: z.string(),
  url: z.string(),
  description: z.string(),
  source: z.string(),
  published: z.string(),
});

const NewsworthinessSchema = z.object({
  impact: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  timeliness: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  novelty: z.enum(['LOW', 'MEDIUM', 'HIGH']),
});

const ClusteredStorySchema = z.object({
  storyId: z.string(),
  headline: z.string(),
  articles: z.array(DiscoveredArticleSchema),
});

const ScoredStorySchema = ClusteredStorySchema.extend({
  newsworthiness: NewsworthinessSchema,
  compositeScore: z.number(),
});

const SourceSchema = z.object({
  name: z.string(),
  url: z.string(),
  citedInline: z.boolean(),
});

const WrittenStorySchema = z.object({
  storyId: z.string(),
  headline: z.string(),
  description: z.string(),
  priority: z.number(),
  newsworthiness: NewsworthinessSchema.extend({
    compositeScore: z.number(),
  }),
  lede: z.string(),
  nutGraf: z.string(),
  body: z.string(),
  sources: z.array(SourceSchema),
  articleCount: z.number(),
  searchStrategy: z.string(),
});

const EditionOutputSchema = z.object({
  topic: z.string(),
  generatedAt: z.string(),
  isRecap: z.boolean(),
  storyCount: z.number(),
  stories: z.array(WrittenStorySchema),
});

// --- Step 1: Discover ---

const discoverArticles = createStep({
  id: 'discoverArticles',
  inputSchema: z.object({ topic: z.string() }),
  outputSchema: z.object({
    articles: z.array(DiscoveredArticleSchema),
    topic: z.string(),
    articleCount: z.number(),
  }),
  execute: async ({ inputData }) => {
    const encoded = encodeURIComponent(inputData.topic);
    const rssUrl = `https://news.google.com/rss/search?q=${encoded}&hl=en-US&gl=US&ceid=US:en`;

    const response = await fetch(rssUrl);
    if (!response.ok) {
      throw new Error(`Google News RSS error: ${response.status}`);
    }

    const xml = await response.text();
    const items = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];

    const now = Date.now();
    const FORTY_EIGHT_HOURS = 48 * 60 * 60 * 1000;

    const articles = items.slice(0, 20).map((item) => {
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

    return {
      articles,
      topic: inputData.topic,
      articleCount: articles.length,
    };
  },
});

// --- Step 2: Cluster ---

const clusterStories = createStep({
  id: 'clusterStories',
  inputSchema: z.object({
    articles: z.array(DiscoveredArticleSchema),
    topic: z.string(),
    articleCount: z.number(),
  }),
  outputSchema: z.object({
    stories: z.array(ClusteredStorySchema),
    topic: z.string(),
    hasNews: z.boolean(),
  }),
  execute: async ({ inputData, mastra }) => {
    if (inputData.articles.length === 0) {
      return { stories: [], topic: inputData.topic, hasNews: false };
    }

    const agent = mastra?.getAgent('newsReporterAgent');
    if (!agent) throw new Error('newsReporterAgent not found');

    const articlesJson = JSON.stringify(
      inputData.articles.map((a, i) => ({
        index: i,
        title: a.title,
        description: a.description,
        source: a.source,
        published: a.published,
      })),
      null,
      2,
    );

    const response = await agent.generate(
      `You are an editor at the morning meeting. You're looking at today's wire feed for "${inputData.topic}" and deciding: what are the DISTINCT stories here?

Wire feed (${inputData.articleCount} articles):
${articlesJson}

Your job:
1. Group articles that cover the SAME event or development into one story
2. Be aggressive about merging. If 3 articles are about the same bill passing, that's ONE story, not three.
3. Give each story a punchy Morning Brew-style headline
4. Aim for 3-5 stories max. Fewer is fine if the articles are all about the same thing.

Return ONLY a JSON array:
[{"storyId": "eu-ai-act-vote", "headline": "The EU Just Dropped the Hammer on AI", "articleIndices": [0, 3, 5]}]

Rules:
- Each article goes in exactly one story
- storyId is kebab-case
- Headlines should make someone want to read more
- If all articles are basically the same story, return just ONE story. That's fine.`,
    );

    let clusters: {
      storyId: string;
      headline: string;
      articleIndices: number[];
    }[] = [];
    try {
      const text = response.text
        .replace(/```json?\n?/g, '')
        .replace(/```/g, '')
        .trim();
      clusters = JSON.parse(text);
    } catch {
      clusters = [
        {
          storyId: 'main-story',
          headline: `Latest on ${inputData.topic}`,
          articleIndices: inputData.articles.map((_, i) => i),
        },
      ];
    }

    const stories = clusters.map((cluster) => ({
      storyId: cluster.storyId,
      headline: cluster.headline,
      articles: cluster.articleIndices
        .filter((i) => i < inputData.articles.length)
        .map((i) => inputData.articles[i]!),
    }));

    return {
      stories,
      topic: inputData.topic,
      hasNews: stories.length > 0,
    };
  },
});

// --- Step 3: Score ---

const scoreStories = createStep({
  id: 'scoreStories',
  inputSchema: z.object({
    stories: z.array(ClusteredStorySchema),
    topic: z.string(),
    hasNews: z.boolean(),
  }),
  outputSchema: z.object({
    stories: z.array(ScoredStorySchema),
    topic: z.string(),
    hasNews: z.boolean(),
  }),
  execute: async ({ inputData, mastra }) => {
    if (!inputData.hasNews || inputData.stories.length === 0) {
      return { stories: [], topic: inputData.topic, hasNews: false };
    }

    const agent = mastra?.getAgent('newsReporterAgent');
    if (!agent) throw new Error('newsReporterAgent not found');

    const now = new Date();
    const storySummaries = inputData.stories.map((s) => {
      const articlesWithAge = s.articles.map((a) => {
        const pubTime = new Date(a.published).getTime();
        const hoursAgo = isNaN(pubTime) ? 'unknown' : Math.round((now.getTime() - pubTime) / (1000 * 60 * 60));
        return { title: a.title, source: a.source, published: a.published, hoursAgo };
      });

      return {
        storyId: s.storyId,
        headline: s.headline,
        articleCount: s.articles.length,
        articles: articlesWithAge,
        snippets: s.articles.map((a) => a.description).join(' | '),
      };
    });

    const response = await agent.generate(
      `You are a news editor deciding what goes on the front page. Today is ${now.toISOString().split('T')[0]}.

Score each story on three dimensions:

- **Impact**: Who cares?
  LOW = niche community or single company. MEDIUM = an industry or platform's user base. HIGH = affects millions, systemic change.
  Examples: LOW = a startup's Series A. MEDIUM = a major platform changes its API policy. HIGH = Fed rate decision, landmark legislation.

- **Timeliness**: How fresh?
  LOW = >48hrs or no clear news peg. MEDIUM = follow-up within last 48hrs. HIGH = breaking, just happened.
  Examples: LOW = a weekly column on AI trends. MEDIUM = coverage of a company's response to yesterday's news. HIGH = first reports of a launch or outage.

- **Novelty**: Is this new?
  LOW = rehash of known info. MEDIUM = new development in ongoing story. HIGH = first report, genuinely new.
  Examples: LOW = "AI is still transforming the industry." MEDIUM = company reversed its earlier stance. HIGH = first disclosure of a previously unknown event.

CRITICAL: Look at the "hoursAgo" field for each article. If ALL articles in a story are >24 hours old, timeliness MUST be LOW. "Topic is important" is not a news peg. "Bill passed today" IS a news peg.

Stories:
${JSON.stringify(storySummaries, null, 2)}

Return ONLY a JSON array:
[{"storyId": "...", "impact": "HIGH", "timeliness": "HIGH", "novelty": "MEDIUM"}]`,
    );

    const scoreMap: Record<string, number> = { LOW: 1, MEDIUM: 2, HIGH: 3 };

    let scores: { storyId: string; impact: string; timeliness: string; novelty: string }[] = [];
    try {
      const text = response.text.replace(/```json?\n?/g, '').replace(/```/g, '').trim();
      scores = JSON.parse(text);
    } catch {
      scores = inputData.stories.map((s) => ({
        storyId: s.storyId, impact: 'MEDIUM', timeliness: 'MEDIUM', novelty: 'MEDIUM',
      }));
    }

    const scoredStories = inputData.stories.map((story) => {
      const storyScore = scores.find((s) => s.storyId === story.storyId) || {
        impact: 'MEDIUM', timeliness: 'MEDIUM', novelty: 'MEDIUM',
      };
      const impact = storyScore.impact as 'LOW' | 'MEDIUM' | 'HIGH';
      const timeliness = storyScore.timeliness as 'LOW' | 'MEDIUM' | 'HIGH';
      const novelty = storyScore.novelty as 'LOW' | 'MEDIUM' | 'HIGH';

      const composite =
        ((scoreMap[impact] || 2) + (scoreMap[timeliness] || 2) + (scoreMap[novelty] || 2)) / 3;

      return {
        ...story,
        newsworthiness: { impact, timeliness, novelty },
        compositeScore: Math.round(composite * 100) / 100,
      };
    });

    return { stories: scoredStories, topic: inputData.topic, hasNews: true };
  },
});

// --- Step 4: Rank and Select ---

const rankAndSelect = createStep({
  id: 'rankAndSelect',
  inputSchema: z.object({
    stories: z.array(ScoredStorySchema),
    topic: z.string(),
    hasNews: z.boolean(),
  }),
  outputSchema: z.object({
    stories: z.array(ScoredStorySchema),
    topic: z.string(),
    hasNews: z.boolean(),
  }),
  execute: async ({ inputData }) => {
    if (!inputData.hasNews) {
      return { stories: [], topic: inputData.topic, hasNews: false };
    }

    const fresh = inputData.stories.filter((s) => s.newsworthiness.timeliness !== 'LOW');

    if (fresh.length === 0) {
      return { stories: [], topic: inputData.topic, hasNews: false };
    }

    const ranked = [...fresh].sort((a, b) => b.compositeScore - a.compositeScore);
    return { stories: ranked.slice(0, 5), topic: inputData.topic, hasNews: true };
  },
});

// --- Step 5a: Write Edition (has fresh news) ---
// The Writer agent owns both research and writing.
// It gets a story brief from the wire feed, uses researchStory tool
// to go deep, then writes the full piece. One agent call per story.

const writeEdition = createStep({
  id: 'writeEdition',
  inputSchema: z.object({
    stories: z.array(ScoredStorySchema),
    topic: z.string(),
    hasNews: z.boolean(),
  }),
  outputSchema: EditionOutputSchema,
  execute: async ({ inputData, mastra }) => {
    const writer = mastra?.getAgent('storyWriterAgent');
    if (!writer) throw new Error('storyWriterAgent not found');

    // Write all stories in parallel — each agent call is independent
    const writtenStories = await Promise.all(
      inputData.stories.map(async (story, i) => {
        const priority = i + 1;

        // Build a rich story brief from the editorial pipeline
        const articleDetails = story.articles
          .map((a, j) => {
            const pubTime = new Date(a.published).getTime();
            const hoursAgo = isNaN(pubTime) ? 'unknown' : `${Math.round((Date.now() - pubTime) / (1000 * 60 * 60))}h ago`;
            return `  ${j + 1}. "${a.title}"\n     Source: ${a.source} | Published: ${a.published} (${hoursAgo})\n     Summary: ${a.description}`;
          })
          .join('\n\n');

        // Extract unique source publications for the brief
        const uniqueSources = [...new Set(story.articles.map((a) => a.source))];

        const assignment = `Return ONLY a JSON object with these exact fields (no markdown, no prose wrapper):
{
  "description": "One punchy sentence. What happened + why it matters. Under 25 words.",
  "lede": "The most important NEW fact. Under 30 words. Must contain the fresh news peg.",
  "nutGraf": "Why this matters. Answer 'so what?' explicitly. 2-3 sentences.",
  "body": "Full story, 300-500 words. Inverted pyramid. Cite with [Name](URL).",
  "sources": [{"name": "Publication Name", "url": "https://..."}]
}

ASSIGNMENT: Write story #${priority} for today's edition on "${inputData.topic}".

EDITORIAL BRIEF (from the newsroom):
Our editors reviewed today's wire feed and identified this as a distinct story worth covering. Here's what they found:

HEADLINE (editor-assigned): "${story.headline}"

EDITORIAL ASSESSMENT:
- Impact: ${story.newsworthiness.impact} — ${story.newsworthiness.impact === 'HIGH' ? 'affects millions or represents systemic change' : story.newsworthiness.impact === 'MEDIUM' ? 'affects an industry or major user base' : 'niche community impact'}
- Timeliness: ${story.newsworthiness.timeliness} — ${story.newsworthiness.timeliness === 'HIGH' ? 'breaking or happened today' : story.newsworthiness.timeliness === 'MEDIUM' ? 'developing in last 48hrs' : 'older story'}
- Novelty: ${story.newsworthiness.novelty} — ${story.newsworthiness.novelty === 'HIGH' ? 'first report, genuinely new' : story.newsworthiness.novelty === 'MEDIUM' ? 'new development in ongoing story' : 'rehash of known info'}
- Priority: #${priority} in today's edition

RAW WIRE FEED (${story.articles.length} articles from ${uniqueSources.length} sources: ${uniqueSources.join(', ')}):
These are the original articles our editors clustered into this story. Read them carefully — they tell you what angle different publications are taking, what facts are established, and where the gaps are. Their URLs are Google News redirects and CANNOT be cited.

${articleDetails}

KEY SIGNALS FROM THE WIRE:
- ${story.articles.length} publications covered this, suggesting ${story.articles.length >= 4 ? 'high media interest — look for the consensus view AND the contrarian angle' : story.articles.length >= 2 ? 'moderate coverage — make sure you have the core facts right' : 'limited coverage — your research needs to fill significant gaps'}
- Sources reporting: ${uniqueSources.join(', ')}

YOUR REPORTING PROCESS:
1. RESEARCH: Call researchStory with headline "${story.headline}" and summarize what you learned from the wire feed above as context. The wire feed tells you WHAT happened; research gives you citable sources and the full picture.
2. VERIFY: Call searchWeb to fact-check key claims, especially numbers, quotes, and dates. If the wire feed articles disagree on a fact, use this to find the truth.
3. CONTEXTUALIZE: Call lookupEntity for any company, person, or org your reader might not recognize on first mention.
4. WRITE: Using only URLs from your tool results. 300-500 words, inverted pyramid, Morning Brew voice. Cite with [Source Name](URL).`;

        const written = await callWriter(writer, assignment);
        const cleaned = cleanOutput(written.sources || [], written.body || '');
        return {
          storyId: story.storyId,
          headline: story.headline,
          description: written.description || story.headline,
          priority,
          newsworthiness: { ...story.newsworthiness, compositeScore: story.compositeScore },
          lede: written.lede || '',
          nutGraf: written.nutGraf || '',
          body: cleaned.body,
          sources: cleaned.sources,
          articleCount: story.articles.length,
          searchStrategy: 'discovery' as const,
        };
      }),
    );

    return {
      topic: inputData.topic,
      generatedAt: new Date().toISOString(),
      isRecap: false,
      storyCount: writtenStories.length,
      stories: writtenStories,
    };
  },
});

// --- Step 5b: Write Recap (no fresh news) ---
// Writer agent researches the topic landscape and writes a "State of" piece.

const writeRecap = createStep({
  id: 'writeRecap',
  inputSchema: z.object({
    stories: z.array(ScoredStorySchema),
    topic: z.string(),
    hasNews: z.boolean(),
  }),
  outputSchema: EditionOutputSchema,
  execute: async ({ inputData, mastra }) => {
    const writer = mastra?.getAgent('storyWriterAgent');
    if (!writer) throw new Error('storyWriterAgent not found');

    const assignment = `Return ONLY a JSON object with these exact fields (no markdown, no prose wrapper):
{
  "description": "One sentence: what's the current state of this topic. Under 25 words.",
  "lede": "The most important context someone needs right now. Not a news peg — this is a recap. Under 30 words.",
  "nutGraf": "Why someone should care about the current state. 2-3 sentences.",
  "body": "Comprehensive recap, 400-600 words. Cite with [Name](URL).",
  "sources": [{"name": "Publication Name", "url": "https://..."}]
}

ASSIGNMENT: Write a "State of ${inputData.topic}" recap.

There's no breaking news today, so we're doing a landscape overview. Frame it as "here's where things stand" for someone who hasn't been following closely.

YOUR REPORTING PROCESS:
1. RESEARCH: Call researchStory to investigate the current state of "${inputData.topic}". Ask for recent developments, key players, and what to watch next.
2. VERIFY: Call searchWeb to check any specific claims or find additional angles.
3. CONTEXTUALIZE: Call lookupEntity for key entities your reader should know about.
4. WRITE: Using only URLs from your tool results. 400-600 words, Morning Brew voice. Cite with [Source Name](URL).`;

    const written = await callWriter(writer, assignment);
    const cleaned = cleanOutput(written.sources || [], written.body || '');

    const recapStory: z.infer<typeof WrittenStorySchema> = {
      storyId: 'state-of-recap',
      headline: `State of ${inputData.topic}: Where Things Stand`,
      description: written.description || `Current landscape of ${inputData.topic}`,
      priority: 1,
      newsworthiness: { impact: 'MEDIUM', timeliness: 'LOW', novelty: 'LOW', compositeScore: 1 },
      lede: written.lede || '',
      nutGraf: written.nutGraf || '',
      body: cleaned.body,
      sources: cleaned.sources,
      articleCount: 0,
      searchStrategy: 'recap',
    };

    return {
      topic: inputData.topic,
      generatedAt: new Date().toISOString(),
      isRecap: true,
      storyCount: 1,
      stories: [recapStory],
    };
  },
});

// --- Merge branch results ---

const mergeBranch = createStep({
  id: 'mergeBranch',
  inputSchema: z.object({
    writeEdition: EditionOutputSchema.optional(),
    writeRecap: EditionOutputSchema.optional(),
  }),
  outputSchema: EditionOutputSchema,
  execute: async ({ inputData }) => {
    const result = inputData.writeEdition ?? inputData.writeRecap;
    if (!result) throw new Error('No branch result available');
    return result;
  },
});

// --- Helpers ---

// Call the writer agent and parse its JSON response
async function callWriter(
  writer: { generate: (prompt: string) => Promise<{ text: string }> },
  assignment: string,
): Promise<{
  description?: string;
  lede?: string;
  nutGraf?: string;
  body?: string;
  sources?: { name: string; url: string }[];
}> {
  const response = await writer.generate(assignment);
  try {
    const text = response.text.replace(/```json?\n?/g, '').replace(/```/g, '').trim();
    return JSON.parse(text);
  } catch {
    // If JSON parse fails, try to salvage what we can
    return {
      description: '',
      lede: response.text.slice(0, 200),
      nutGraf: '',
      body: response.text,
      sources: [],
    };
  }
}

// Junk URL patterns — used in both source filtering and body scrubbing
const JUNK_URL_PATTERNS = [
  /news\.google\.com\/rss\/articles\//i,
  /youtube\.com/i,
  /youtu\.be/i,
  /\.pdf(\?.*)?$/i,
];

function isJunkUrl(url: string): boolean {
  return JUNK_URL_PATTERNS.some((p) => p.test(url));
}

// Scrub junk inline citations from body text: [Name](junk-url) → [Name]
function scrubBodyUrls(body: string): string {
  return body.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
    (full, label, url) => isJunkUrl(url) ? label : full,
  );
}

// Clean and deduplicate sources, filtering junk URLs.
// Also scrubs junk URLs from body text so inline citations match.
function cleanOutput(
  rawSources: { name: string; url: string }[],
  bodyText: string,
): { sources: z.infer<typeof SourceSchema>[]; body: string } {
  const cleanBody = scrubBodyUrls(bodyText);

  // Find which URLs are actually cited in the clean body
  const citedUrls = new Set<string>();
  const citePattern = /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g;
  let match;
  while ((match = citePattern.exec(cleanBody)) !== null) {
    citedUrls.add(match[2]!);
  }

  // Filter, deduplicate by domain+path, cap at 8
  const seen = new Set<string>();
  const sources = rawSources
    .filter((s) => !isJunkUrl(s.url))
    .map((s) => ({
      name: s.name,
      url: s.url,
      citedInline: citedUrls.has(s.url),
    }))
    .filter((s) => {
      try {
        const u = new URL(s.url);
        const key = u.hostname.replace('www.', '') + u.pathname.replace(/\/$/, '');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      } catch { return true; }
    })
    .sort((a, b) => (b.citedInline ? 1 : 0) - (a.citedInline ? 1 : 0))
    .slice(0, 8);

  return { sources, body: cleanBody };
}

// --- Build the Workflow ---
// discover -> cluster -> score -> rank -> branch(write edition | write recap) -> merge

export const reportWorkflow = createWorkflow({
  id: 'report-workflow',
  inputSchema: z.object({ topic: z.string() }),
  outputSchema: EditionOutputSchema,
})
  .then(discoverArticles)
  .then(clusterStories)
  .then(scoreStories)
  .then(rankAndSelect)
  .branch([
    [async ({ inputData }) => inputData.hasNews === true, writeEdition],
    [async ({ inputData }) => inputData.hasNews === false, writeRecap],
  ])
  .then(mergeBranch)
  .commit();
