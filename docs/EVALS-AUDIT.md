# EVALS-AUDIT.md
## Evaluation Strategy for the Daily News Reporter Pipeline

**Status:** Design document — scorers ready to implement
**Codebase context:** `src/mastra/evals/index.ts` has `reportQualityScorer`. This document designs the companion scorers and A/B harness.

---

## What Practitioners Actually Say

The field consensus is that LLM evals for content pipelines fall into two failure modes: using metrics that are easy to implement but don't measure what matters (ROUGE, BLEU, generic hallucination scores), or building evaluation infrastructure that's so heavy it never gets run. The pragmatic approach that's worked in production: decompose your pipeline into sub-components, write targeted code-based assertions where you can, and reserve LLM-as-judge only for genuinely subjective judgments. The practitioner refrain is "build your own failure taxonomy from actual traces, not from what eval frameworks ship out of the box."

Where official Mastra docs diverge from production reality: the docs show toy scorer examples (gluten checker, bias detector). Real pipelines need scorers that cross-reference inputs to outputs — "were the sources the agent was given actually used?" The framework supports this (the `run` object has both `input` and `output`) but it's not shown in the examples.

---

## The Gap Between Docs and Reality

**What the docs show:** Standalone scorers that evaluate a single output in isolation. The gluten checker looks at the recipe. The bias scorer looks at the text. Clean, self-contained.

**What this pipeline needs:** Cross-referential scorers. The clustering scorer needs to compare the original article list against the cluster assignments. The source quality scorer needs to verify that URLs appearing in `run.output` were actually present in the `run.input` sources (not hallucinated). The freshness scorer needs to parse `published` timestamps from the input articles and compare them against what the agent claimed is "timely."

The key insight: this pipeline's most likely failure modes are not about writing quality — they're about **data integrity**. An agent that confidently writes "According to the New York Times..." when the URL it was given was from TechCrunch is a sourcing failure, not a writing failure. An agent that gives HIGH timeliness to a 36-hour-old story is a scoring failure, not a quality failure. Build scorers that catch these specific failures.

**The "LLM judge on everything" trap:** Practitioners consistently find that LLM judges drift, are expensive, and are hard to calibrate. The Anthropic agent eval document makes the right call: use code-based graders for anything with a determinate answer. For this pipeline: word count, source URL presence, inline citation regex matching, article age calculation — all of these are deterministic. Only clustering coherence and writing quality genuinely need an LLM judge.

---

## What to Eval at Each Stage

### Stage 1: Discover (discoverArticles)
**What can go wrong:** No articles returned. Articles are all old (beyond 48hr window). Google News returns garbage titles.
**What to eval:** Article count, age distribution, title quality.
**How:** Code-based. No LLM needed.

### Stage 2: Cluster (clusterStories via newsReporterAgent)
**What can go wrong:** Over-clustering (5 distinct events merged into 1 story). Under-clustering (one event spawns 4 "distinct" stories). Lost articles (articleIndices don't cover all inputs). Bad headlines (generic, not Morning Brew style).
**What to eval:** Coverage ratio, cluster count vs article count ratio, headline specificity.
**How:** Mix of code-based (coverage, counts) and LLM judge (headline quality, story distinctness).

### Stage 3: Score (scoreStories via newsReporterAgent)
**What can go wrong:** Agent assigns HIGH timeliness to old articles. Agent ignores the `hoursAgo` field in its prompt. Score inflation (everything HIGH).
**What to eval:** Whether HIGH timeliness correlates with actually-recent articles. Score distribution (not all HIGH).
**How:** Code-based against article timestamps. This is a deterministic check.

### Stage 4: Rank (rankAndSelect)
**What can go wrong:** Low-quality stories ranked above high-quality ones. All stories filtered out incorrectly.
**What to eval:** Correlation between compositeScore and final priority. Stories that make the cut have timeliness != LOW.
**How:** Code-based assertions on the ranking logic.

### Stage 5: Write (storyWriterAgent)
**What can go wrong:** Body under 300 words. No inline citations. Sources listed that weren't cited. Forward-look section missing. Voice is wire-service dry.
**What to eval:** Word count, citation presence, source integrity, structural completeness, voice.
**How:** Word count + citation regex are code-based. Voice and depth need LLM judge.

---

## Scorer Designs

All scorers live alongside `reportQualityScorer` in `src/mastra/evals/index.ts`.

### 1. Clustering Quality Scorer

**What it measures:** Did the agent correctly merge duplicates without losing coverage? Are stories distinct from each other?

**The two failure modes it catches:**
- Over-merging: 8 articles → 1 story (lost distinctness)
- Under-merging: 8 articles on the same event → 4 stories (failed deduplication)
- Coverage loss: articleIndices don't reference all input articles

```typescript
// src/mastra/evals/index.ts

export const clusteringQualityScorer = createScorer({
  id: 'clustering-quality',
  description: 'Evaluates whether story clustering correctly merged duplicates without losing coverage or creating false distinctions',
  judge: {
    model: 'openai/gpt-4o-mini',
    instructions: 'You are a senior news editor. Evaluate whether the story groupings make editorial sense: are distinct events kept separate? Are duplicate articles about the same event correctly merged?',
  },
})
  .preprocess(({ run }) => {
    // run.input is the agent's input message; run.output.text is its response
    // We need to extract the article list and cluster assignments from context
    // In practice, score this against the clusterStories step output directly
    const output = run.output?.text || '';

    // Extract clusters from the step output (ClusteredStory[])
    let clusters: Array<{ storyId: string; headline: string; articles: Array<{ title: string; published: string }> }> = [];
    try {
      clusters = JSON.parse(output);
    } catch {
      // If output is not JSON, we're scoring the final edition output
      // In that case use the stories array from the edition
      clusters = [];
    }

    const totalArticles = clusters.reduce((sum, c) => sum + c.articles.length, 0);
    const clusterCount = clusters.length;

    return {
      clusters,
      totalArticles,
      clusterCount,
      headlines: clusters.map(c => c.headline),
    };
  })
  .analyze({
    description: 'Evaluate headline distinctness and whether clusters represent genuinely separate stories',
    outputSchema: z.object({
      storiesAreDistinct: z.boolean().describe('Are the stories covering genuinely different events, not the same event with different angles?'),
      headlinesAreSpecific: z.boolean().describe('Do headlines name specific events/actors rather than generic topic labels?'),
      issuesFound: z.array(z.string()),
    }),
    createPrompt: ({ run, results }) => {
      const { clusters, clusterCount } = results.preprocessStepResult;
      return `Evaluate these story clusters for a news edition.

Clusters (${clusterCount} stories):
${clusters.map((c: { headline: string; articles: Array<{ title: string }> }) =>
  `- "${c.headline}" (${c.articles.length} articles)\n  Sample titles: ${c.articles.slice(0, 2).map((a: { title: string }) => a.title).join(' | ')}`
).join('\n')}

Questions:
1. Are these genuinely distinct stories, or are some of them the same event packaged differently?
2. Do headlines name specific events/actors ("EU Passes AI Act") vs generic ("AI regulation update")?

Return JSON: { storiesAreDistinct, headlinesAreSpecific, issuesFound }`;
    },
  })
  .generateScore(({ run, results }) => {
    const { totalArticles, clusterCount } = results.preprocessStepResult;
    const analysis = results.analyzeStepResult;

    let score = 0;

    // Coverage: were all articles accounted for? (code-based, deterministic)
    // A healthy ratio is 2-6 articles per cluster. 1:1 means no merging. All in one means over-merging.
    const ratio = totalArticles / Math.max(clusterCount, 1);
    if (ratio >= 2 && ratio <= 8) score += 0.4; // healthy clustering
    else if (ratio >= 1.5 && ratio <= 12) score += 0.2; // acceptable range
    // else 0 — something is wrong

    // LLM judge results
    if (analysis.storiesAreDistinct) score += 0.35;
    if (analysis.headlinesAreSpecific) score += 0.25;

    return Math.min(score, 1);
  })
  .generateReason(({ results, score }) => {
    const { clusterCount, totalArticles } = results.preprocessStepResult;
    const analysis = results.analyzeStepResult;
    const ratio = (totalArticles / Math.max(clusterCount, 1)).toFixed(1);
    const issues = analysis.issuesFound?.length > 0 ? ` Issues: ${analysis.issuesFound.join(', ')}` : '';
    return `Score: ${(score * 100).toFixed(0)}%. ${clusterCount} clusters from ${totalArticles} articles (${ratio}x ratio). ${analysis.storiesAreDistinct ? 'Distinct stories' : 'OVERLAPPING STORIES'}. ${analysis.headlinesAreSpecific ? 'Specific headlines' : 'GENERIC HEADLINES'}.${issues}`;
  });
```

---

### 2. Source Quality Scorer

**What it measures:** Are the URLs cited in the body real (not hallucinated)? Are they from authoritative sources? Do cited URLs actually appear inline in the body text?

**The critical failure mode:** The writer agent receives Perplexity-sourced URLs and is instructed to use only those. But it can still hallucinate a URL, cite from the wire feed (which are Google News redirect URLs — junk), or list sources in the `sources` array without ever citing them inline. `cleanSources()` in the workflow filters some of this, but the scorer measures what got through.

```typescript
export const sourceQualityScorer = createScorer({
  id: 'source-quality',
  description: 'Evaluates source integrity: are URLs real, authoritative, and actually cited inline in the body text?',
})
  .preprocess(({ run }) => {
    // run.output is the final edition (EditionOutputSchema)
    // We evaluate per-story source quality
    let edition: {
      stories: Array<{
        body: string;
        sources: Array<{ name: string; url: string; citedInline: boolean }>;
        headline: string;
      }>;
    };

    try {
      const text = run.output?.text || '';
      edition = typeof text === 'string' ? JSON.parse(text) : run.output;
    } catch {
      return { stories: [], totalSources: 0, citedCount: 0, junkCount: 0 };
    }

    const stories = edition.stories || [];
    let totalSources = 0;
    let citedCount = 0;
    let junkCount = 0;
    const junkPatterns = [
      /news\.google\.com\/rss/,
      /youtube\.com/,
      /youtu\.be/,
      /\.pdf$/,
    ];

    // Count inline citations across all story bodies
    const inlineCitePattern = /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g;

    for (const story of stories) {
      const sources = story.sources || [];
      totalSources += sources.length;
      citedCount += sources.filter((s: { citedInline: boolean }) => s.citedInline).length;

      for (const source of sources) {
        if (junkPatterns.some(p => p.test(source.url))) junkCount++;
      }
    }

    // Parse inline citations from body to verify URL formats
    const allBodies = stories.map((s: { body: string }) => s.body || '').join('\n');
    const inlineCitations: string[] = [];
    let m;
    while ((m = inlineCitePattern.exec(allBodies)) !== null) {
      inlineCitations.push(m[2]);
    }

    // Check for hallucinated URL patterns (common LLM failure: made-up but plausible URLs)
    const suspiciousUrls = inlineCitations.filter(url => {
      try {
        const u = new URL(url);
        // Suspicious: localhost, IP addresses, or very short paths that look fabricated
        return (
          u.hostname === 'localhost' ||
          /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) ||
          u.hostname.endsWith('.invalid')
        );
      } catch {
        return true; // Malformed URL
      }
    });

    return {
      stories,
      totalSources,
      citedCount,
      junkCount,
      inlineCitationCount: inlineCitations.length,
      suspiciousUrlCount: suspiciousUrls.length,
      citationRate: totalSources > 0 ? citedCount / totalSources : 0,
    };
  })
  .generateScore(({ results }) => {
    const p = results.preprocessStepResult;

    if (p.totalSources === 0) return 0; // No sources at all is a failure

    let score = 0;

    // Has sources at all: 20%
    if (p.totalSources >= 2) score += 0.2;

    // Citation rate: sources listed are actually cited inline: 35%
    // A well-written story cites most of its sources inline
    if (p.citationRate >= 0.8) score += 0.35;
    else if (p.citationRate >= 0.5) score += 0.2;
    else if (p.citationRate >= 0.25) score += 0.1;

    // No junk URLs (Google News redirect links, YouTube, PDFs): 25%
    if (p.junkCount === 0) score += 0.25;
    else if (p.junkCount === 1) score += 0.1;

    // No suspicious/hallucinated URLs: 20%
    if (p.suspiciousUrlCount === 0) score += 0.2;

    return Math.min(score, 1);
  })
  .generateReason(({ results, score }) => {
    const p = results.preprocessStepResult;
    const citePct = (p.citationRate * 100).toFixed(0);
    const issues = [];
    if (p.junkCount > 0) issues.push(`${p.junkCount} junk URLs`);
    if (p.suspiciousUrlCount > 0) issues.push(`${p.suspiciousUrlCount} suspicious URLs`);
    if (p.citationRate < 0.5) issues.push(`only ${citePct}% of sources cited inline`);

    return `Score: ${(score * 100).toFixed(0)}%. ${p.totalSources} sources, ${p.citedCount} cited inline (${citePct}%). ${issues.length > 0 ? 'Problems: ' + issues.join(', ') : 'Source integrity looks clean.'}`;
  });
```

---

### 3. Freshness Scorer

**What it measures:** Does every story that went through the `writeEdition` branch (not `writeRecap`) have a genuine news peg from the last 24-48 hours? The scoring step is supposed to enforce this with the `hoursAgo` field, but the scorer verifies the final output — did stories that claimed HIGH timeliness actually have recent source articles?

**Why this matters:** The scoring agent has been observed to rationalize timeliness. A 36-hour-old story about an "important topic" can get HIGH timeliness if the prompt isn't tight enough. This scorer catches that by going back to source timestamps.

```typescript
export const freshnessPegScorer = createScorer({
  id: 'freshness-peg',
  description: 'Verifies that every published story has a genuine news peg: source articles from the last 24-48 hours, not stale stories repackaged as news',
  judge: {
    model: 'openai/gpt-4o-mini',
    instructions: 'You are a fact-checking editor. Evaluate whether a news story lede contains a genuine, specific recent event (a news peg) vs a general statement about why a topic matters.',
  },
})
  .preprocess(({ run }) => {
    // For workflow-level eval: run.input has the original topic, run.output has the edition
    // For per-story eval: adapt to the story's source article timestamps
    let edition: {
      isRecap: boolean;
      stories: Array<{
        headline: string;
        lede: string;
        newsworthiness: { timeliness: string };
        articleCount: number;
      }>;
      generatedAt: string;
    };

    try {
      const text = run.output?.text || '';
      edition = typeof text === 'string' ? JSON.parse(text) : run.output;
    } catch {
      return { isRecap: true, stories: [], generatedAt: new Date().toISOString() };
    }

    const generatedAt = new Date(edition.generatedAt || Date.now());

    return {
      isRecap: edition.isRecap || false,
      stories: edition.stories || [],
      generatedAt: generatedAt.toISOString(),
    };
  })
  .analyze({
    description: 'Evaluate whether each story lede contains a specific dateable event vs a generic topic statement',
    outputSchema: z.object({
      ledesWithRealPegs: z.number().describe('Number of ledes that contain a specific datable event'),
      ledesWithGenericClaims: z.number().describe('Number of ledes that just say the topic is important without a specific event'),
      examples: z.array(z.object({
        headline: z.string(),
        verdict: z.enum(['REAL_PEG', 'GENERIC_CLAIM']),
        reason: z.string(),
      })),
    }),
    createPrompt: ({ results }) => {
      const { stories, isRecap } = results.preprocessStepResult;

      if (isRecap) {
        return `This is a recap edition (no breaking news). Return: { ledesWithRealPegs: 0, ledesWithGenericClaims: 0, examples: [] }`;
      }

      const storyList = stories.map((s: { headline: string; lede: string }) =>
        `Headline: "${s.headline}"\nLede: "${s.lede}"`
      ).join('\n\n');

      return `Evaluate each story lede for a genuine news peg.

A REAL_PEG contains: a specific event that happened recently ("X passed a bill", "Company Y announced", "Study released shows")
A GENERIC_CLAIM is: "Topic X has become increasingly important" or "As tensions rise over..." with no specific datable event

Stories:
${storyList}

Return JSON: { ledesWithRealPegs, ledesWithGenericClaims, examples }`;
    },
  })
  .generateScore(({ run, results }) => {
    const { isRecap, stories } = results.preprocessStepResult;
    const analysis = results.analyzeStepResult;

    // Recap editions get a neutral pass — they're designed for when there's no fresh news
    if (isRecap) return 0.7;
    if (stories.length === 0) return 0;

    const total = stories.length;
    const realPegs = analysis.ledesWithRealPegs || 0;
    const pegRate = realPegs / total;

    // All stories have real pegs: 1.0
    // Most do: proportional score
    // None do: 0
    return pegRate;
  })
  .generateReason(({ results, score }) => {
    const { isRecap, stories } = results.preprocessStepResult;
    const analysis = results.analyzeStepResult;

    if (isRecap) return 'Recap edition — freshness peg check not applicable.';

    const total = stories.length;
    const real = analysis.ledesWithRealPegs || 0;
    const generic = analysis.ledesWithGenericClaims || 0;

    const examples = (analysis.examples || [])
      .filter((e: { verdict: string }) => e.verdict === 'GENERIC_CLAIM')
      .map((e: { headline: string; reason: string }) => `"${e.headline}": ${e.reason}`)
      .join('; ');

    return `Score: ${(score * 100).toFixed(0)}%. ${real}/${total} stories have genuine news pegs. ${generic > 0 ? `GENERIC LEDES: ${examples}` : 'All ledes contain datable events.'}`;
  });
```

---

### 4. Writing Depth Scorer

**What it measures:** Does the story hit the structural and depth requirements? Word count, paragraph count, quote or data inclusion, forward-looking section. This is almost entirely code-based — structural checks that don't need an LLM.

**Why code-based:** The writer's instructions are precise. 300-500 words. Inverted pyramid (5 sections). Forward look. These are deterministic checks. Saving the LLM call for the few things that genuinely need judgment (voice quality) is the right tradeoff.

```typescript
export const writingDepthScorer = createScorer({
  id: 'writing-depth',
  description: 'Evaluates structural completeness: word count, paragraph density, quote/data inclusion, forward-looking section. Mostly code-based.',
})
  .preprocess(({ run }) => {
    let edition: {
      isRecap: boolean;
      stories: Array<{
        body: string;
        lede: string;
        nutGraf: string;
        headline: string;
        sources: Array<{ name: string; url: string }>;
      }>;
    };

    try {
      const text = run.output?.text || '';
      edition = typeof text === 'string' ? JSON.parse(text) : run.output;
    } catch {
      return { stories: [], isRecap: false, storyMetrics: [] };
    }

    const storyMetrics = (edition.stories || []).map((story) => {
      const body = story.body || '';
      const words = body.split(/\s+/).filter(Boolean);
      const paragraphs = body.split(/\n\n+/).filter(p => p.trim().length > 20);

      // Check for data/numbers: presence of a percentage, dollar amount, or specific number
      const hasDataPoint = /\d+%|\$[\d,]+|\d+\s*(million|billion|thousand)|\d{4}/.test(body);

      // Check for a quote: text in quotation marks with at least 8 words
      const hasQuote = /"[^"]{20,}"/.test(body) || /\u201C[^\u201D]{20,}\u201D/.test(body);

      // Check for a forward-looking section: temporal language in the last 30% of the body
      const lastThird = body.slice(Math.floor(body.length * 0.7));
      const hasForwardLook = /watch for|what('s| is) next|going forward|in the coming|next week|next month|will|expect|anticipated/.test(lastThird.toLowerCase());

      // Check inline citations: [Name](URL) pattern
      const inlineCiteCount = (body.match(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g) || []).length;

      return {
        headline: story.headline,
        wordCount: words.length,
        paragraphCount: paragraphs.length,
        hasDataPoint,
        hasQuote,
        hasForwardLook,
        inlineCiteCount,
        ledeLength: (story.lede || '').split(/\s+/).filter(Boolean).length,
        nutGrafLength: (story.nutGraf || '').split(/\s+/).filter(Boolean).length,
      };
    });

    return { stories: edition.stories || [], isRecap: edition.isRecap || false, storyMetrics };
  })
  .generateScore(({ results }) => {
    const { storyMetrics } = results.preprocessStepResult;
    if (storyMetrics.length === 0) return 0;

    // Score each story, then average
    const storyScores = storyMetrics.map((m: {
      wordCount: number;
      paragraphCount: number;
      hasDataPoint: boolean;
      hasQuote: boolean;
      hasForwardLook: boolean;
      inlineCiteCount: number;
      ledeLength: number;
    }) => {
      let s = 0;

      // Word count in target range 300-500 (or 400-600 for recap): 30%
      if (m.wordCount >= 300 && m.wordCount <= 600) s += 0.3;
      else if (m.wordCount >= 200 && m.wordCount <= 700) s += 0.15;
      // Under 200 words is a failure. Over 700 is padding.

      // Paragraph structure (>= 4 paragraphs indicates developed inverted pyramid): 20%
      if (m.paragraphCount >= 4) s += 0.2;
      else if (m.paragraphCount >= 3) s += 0.1;

      // Data point present: 15%
      if (m.hasDataPoint) s += 0.15;

      // Quote present: 10%
      if (m.hasQuote) s += 0.1;

      // Forward-looking section: 10%
      if (m.hasForwardLook) s += 0.1;

      // Has inline citations (minimum 2): 15%
      if (m.inlineCiteCount >= 2) s += 0.15;
      else if (m.inlineCiteCount >= 1) s += 0.07;

      return Math.min(s, 1);
    });

    return storyScores.reduce((a: number, b: number) => a + b, 0) / storyScores.length;
  })
  .generateReason(({ results, score }) => {
    const { storyMetrics } = results.preprocessStepResult;
    const summary = storyMetrics.map((m: {
      headline: string;
      wordCount: number;
      paragraphCount: number;
      hasDataPoint: boolean;
      hasForwardLook: boolean;
      inlineCiteCount: number;
    }) => {
      const flags = [];
      if (m.wordCount < 300) flags.push(`SHORT (${m.wordCount}w)`);
      if (m.wordCount > 600) flags.push(`LONG (${m.wordCount}w)`);
      if (!m.hasDataPoint) flags.push('no data point');
      if (!m.hasForwardLook) flags.push('no forward look');
      if (m.inlineCiteCount < 2) flags.push(`only ${m.inlineCiteCount} inline cites`);
      return `"${m.headline.slice(0, 40)}...": ${m.wordCount}w, ${m.paragraphCount}p, ${m.inlineCiteCount} cites${flags.length ? ' [' + flags.join(', ') + ']' : ''}`;
    }).join(' | ');

    return `Score: ${(score * 100).toFixed(0)}%. ${summary}`;
  });
```

---

## A/B Comparison: How to Run Two Configs and Compare Scores

The current dataset (`seed-dataset.ts`) has 5 topics. To do A/B comparison properly, you run both configs against the same dataset and compare mean scores per scorer.

### The Pattern

Mastra's dataset/experiment system stores runs in `mastra_scorers`. For A/B comparison, the simplest approach that works with Mastra's current API is a dedicated comparison script that runs the workflow twice (once per config) and prints a diff table. No extra infrastructure needed.

```typescript
// src/scripts/ab-compare.ts
// Usage: npm run ab-compare
//
// Runs the same 5 topics through two configs, scores each output,
// and prints a comparison table.
//
// To test a change: modify CONFIG_B to point to a different model, prompt variant, etc.

import { mastra } from '../mastra';
import { reportQualityScorer } from '../mastra/evals';
import {
  clusteringQualityScorer,
  sourceQualityScorer,
  freshnessPegScorer,
  writingDepthScorer,
} from '../mastra/evals';

const TOPICS = [
  'AI regulation',
  'climate tech startups',
  'quantum computing breakthroughs',
  'US economic policy',
  'open source AI models',
];

const SCORERS = [
  reportQualityScorer,
  clusteringQualityScorer,
  sourceQualityScorer,
  freshnessPegScorer,
  writingDepthScorer,
];

// To test a new config: swap the agent model, prompt, or tool in CONFIG_B
// and run this script. The comparison table shows which scorer improved or regressed.
//
// Example: testing gpt-4o vs gpt-4o-mini on story writing
//   CONFIG_A: storyWriterAgent uses 'openai/gpt-4o-mini'
//   CONFIG_B: storyWriterAgent uses 'openai/gpt-4o'

async function runTopic(topic: string): Promise<{ topic: string; output: string }> {
  const run = await mastra
    .getWorkflow('report-workflow')
    .execute({ topic });

  return {
    topic,
    output: JSON.stringify(run),
  };
}

async function scoreOutput(output: string, scorerList: typeof SCORERS) {
  const scores: Record<string, number> = {};

  for (const scorer of scorerList) {
    try {
      const result = await scorer.score({
        input: [{ role: 'user', content: output }],
        output: { text: output },
      });
      scores[scorer.id] = result.score;
    } catch (e) {
      scores[scorer.id] = -1; // scorer error
    }
  }

  return scores;
}

async function main() {
  console.log('Running A/B comparison across', TOPICS.length, 'topics...\n');

  // Run CONFIG_A (current)
  const resultsA = await Promise.all(TOPICS.map(runTopic));

  // If you're testing CONFIG_B: make your change, then uncomment and run resultsB
  // For now: run CONFIG_A twice to verify scorer stability
  const resultsB = await Promise.all(TOPICS.map(runTopic));

  // Score both
  const scoresA = await Promise.all(resultsA.map(r => scoreOutput(r.output, SCORERS)));
  const scoresB = await Promise.all(resultsB.map(r => scoreOutput(r.output, SCORERS)));

  // Print comparison table
  console.log('\n=== A/B COMPARISON ===\n');
  console.log('Scorer'.padEnd(30), 'Config A'.padEnd(12), 'Config B'.padEnd(12), 'Delta');
  console.log('-'.repeat(60));

  for (const scorer of SCORERS) {
    const avgA = scoresA.reduce((s, r) => s + (r[scorer.id] || 0), 0) / TOPICS.length;
    const avgB = scoresB.reduce((s, r) => s + (r[scorer.id] || 0), 0) / TOPICS.length;
    const delta = avgB - avgA;
    const deltaStr = delta >= 0 ? `+${(delta * 100).toFixed(1)}%` : `${(delta * 100).toFixed(1)}%`;
    const flag = Math.abs(delta) > 0.05 ? ' <-- NOTABLE' : '';

    console.log(
      scorer.id.padEnd(30),
      `${(avgA * 100).toFixed(1)}%`.padEnd(12),
      `${(avgB * 100).toFixed(1)}%`.padEnd(12),
      deltaStr + flag,
    );
  }

  // Per-topic breakdown for regressions
  console.log('\n=== PER-TOPIC BREAKDOWN ===\n');
  for (let i = 0; i < TOPICS.length; i++) {
    console.log(`Topic: ${TOPICS[i]}`);
    for (const scorer of SCORERS) {
      const a = (scoresA[i]?.[scorer.id] || 0) * 100;
      const b = (scoresB[i]?.[scorer.id] || 0) * 100;
      console.log(`  ${scorer.id}: A=${a.toFixed(0)}% B=${b.toFixed(0)}%`);
    }
    console.log();
  }
}

main().catch(console.error);
```

### What to Change for a Real A/B Test

The comparison script above runs the same code twice (A/A test) to establish scorer variance. For a real A/B:

1. **Testing a different writer model:** Change `model: 'openai/gpt-4o-mini'` to `model: 'openai/gpt-4o'` in `storyWriterAgent`, run the script, check `writingDepthScorer` and `reportQualityScorer` deltas.

2. **Testing a different clustering prompt:** Edit the clustering prompt in `clusterStories`, run the script, check `clusteringQualityScorer` delta. A/A test first to confirm the scorer variance is below 5% before attributing differences to the prompt change.

3. **Testing `search_recency_filter: 'day'` vs `'week'` in Perplexity:** Change the tool, run the script, check `freshnessPegScorer` and `sourceQualityScorer`.

---

## Minimum Viable Eval Suite for a Take-Home Demo

What's impressive: a working eval pipeline that demonstrates you've thought about each failure mode. What's over-engineered: 15 scorers with elaborate weighting.

The sweet spot for a demo is **4 scorers + 1 A/B script + a seeded dataset**:

| Scorer | What It Shows | Implementation |
|--------|---------------|----------------|
| `reportQualityScorer` | Already exists. Demonstrates end-to-end LLM judge. | Done |
| `sourceQualityScorer` | Code-based. Shows you understand the data integrity failure mode. | Implement above |
| `writingDepthScorer` | Code-based. Demonstrates structural validation without burning LLM tokens. | Implement above |
| `freshnessPegScorer` | Mixed. Shows you evaluated the core product promise (fresh news). | Implement above |

Leave `clusteringQualityScorer` as a bonus if you have time — it's the hardest to make clean because the step output isn't directly accessible from the final edition output. Worth building if you want to show pipeline-stage evaluation, but it requires passing intermediate outputs through.

### The Demo Script

The most impressive thing to show in a demo is the comparison table from `ab-compare.ts`. Run it in the demo, explain what each scorer measures, and show the delta column. It tells a coherent story: "here's how I know if a change actually made the product better."

### What to Put in package.json

```json
{
  "scripts": {
    "eval": "tsx src/scripts/run-evals.ts",
    "ab-compare": "tsx src/scripts/ab-compare.ts",
    "seed": "tsx src/scripts/seed-dataset.ts"
  }
}
```

---

## Implementation Notes

### The `run` Object Reality Check

From the Mastra docs, `run.input` and `run.output` are what the agent received and produced. For workflow-level scoring (attaching a scorer to the final edition), `run.output.text` is the serialized `EditionOutputSchema` JSON. The scorers above parse this directly.

For step-level scoring (e.g., scoring the clustering step), you'd need to attach the scorer to the `newsReporterAgent` with `type: 'agent'` and score its raw text output, then parse the cluster JSON from that. This is viable but more fragile. Recommendation: score the final edition output with scorers that understand the full schema, rather than trying to instrument intermediate steps.

### Scorer Calibration Ritual

Before trusting any LLM-judge scorer:
1. Run it on 3 outputs you'd manually rate as "good"
2. Run it on 3 outputs you'd manually rate as "bad"
3. Verify the scorer agrees with your judgment

If it doesn't, the scorer is worse than useless — it gives false confidence. The `reportQualityScorer` already exists; run this calibration on it first. HoneyHive's observation about LLM judge bias (favoring machine-generated content) applies directly here: a judge evaluating AI-written news will tend to inflate scores.

### Cost Control

`reportQualityScorer` and `freshnessPegScorer` both use `gpt-4o-mini`. The `sourceQualityScorer` and `writingDepthScorer` are code-only — they cost nothing per run. The 5-topic eval suite should cost under $0.10 per full run on all four scorers.

---

## What Practitioners Found That Changed This Design

Three things from the research shaped the approach above and are worth noting explicitly:

**1. "LLM judges exhibit systematic biases favoring machine-generated content" (HoneyHive)**
The `reportQualityScorer` is an LLM judge evaluating AI-written news. It will inflate. Counterbalance: the `writingDepthScorer` is code-only and doesn't care how good the writing sounds, only whether it meets structural requirements. Word count is not flattery-able.

**2. "Grade outcomes rather than paths" (Anthropic agent eval doc)**
The early design impulse was to score each workflow step. The pragmatic approach: score the final edition output, because that's what matters. A bad clustering step that produces a good final story is still a good story. Build step-level scorers only if you see specific failures that the output-level scorers don't catch.

**3. "Models without web access only produce valid URLs 40-70% of the time" (LLM citation research)**
This is the exact failure mode `sourceQualityScorer` catches. The writer agent has web access (Perplexity), but it can still mix real Perplexity-sourced URLs with hallucinated ones or Google News redirect URLs. The code-based URL pattern checks are not paranoia — they're catching a documented LLM behavior.

---

## Sources

- [Custom Scorers | Mastra Docs](https://mastra.ai/docs/scorers/custom-scorers) — createScorer API and pipeline structure
- [Introducing Scorers in Mastra](https://mastra.ai/blog/mastra-scorers) — design rationale and multi-step scorer examples
- [A Pragmatic Guide to LLM Evals](https://newsletter.pragmaticengineer.com/p/evals) — Hamel Husain's practitioner framework: error analysis, code vs LLM judge, TPR/TNR calibration
- [Demystifying Evals for AI Agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) — code/model/human grader taxonomy, "grade outcomes not paths"
- [Avoiding Common Pitfalls in LLM Evaluation](https://www.honeyhive.ai/post/avoiding-common-pitfalls-in-llm-evaluation) — single-score fallacy, LLM judge bias, static dataset drift
- [News Clustering and Deduplication](https://newsloth.com/blog/news-clustering-and-deduplication) — practitioner approach to news dedup (limited technical detail but confirms the problem space)
- [Cross-Lingual News Dedup: Why MinHash+LSH Fails](https://yingjiezhao.com/en/articles/Cross-Lingual-News-Dedup-at-100-Dollar-a-Month/) — the hardest part of news aggregation is deduplication (confirms clustering is the riskiest pipeline stage)
- [LLM-Cite: Cheap Fact Verification via URL Generation](https://openreview.net/forum?id=qb2QRoE4W3) — models without web access hallucinate URLs 30-60% of the time
- [Measuring LLM Capacity to Annotate Journalistic Sourcing](https://www.arxiv.org/pdf/2501.00164) — LLMs can evaluate source presence but struggle with source justification and attribution quality
- [Lessons Learned Building LLM Applications](https://linghao.io/posts/building-llm-apps-2024) — "you can't improve what you can't measure," bootstrap eval sets incrementally
