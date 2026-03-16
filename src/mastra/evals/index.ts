import { createScorer } from '@mastra/core/evals';
import { z } from 'zod';

export const reportQualityScorer = createScorer({
  id: 'report-quality',
  name: 'Report Quality',
  description:
    'Evaluates a daily news edition across freshness, lede quality, depth, voice, and sourcing',
  judge: {
    model: 'openai/gpt-5-mini',
    instructions: `You are a senior news editor evaluating a daily briefing. Score STRICTLY.

Examples of what PASSES vs FAILS:
- Fresh peg PASS: "Meta announced a $27B deal with Nebius on March 16" — specific event, specific date.
- Fresh peg FAIL: "AI continues to reshape the tech industry" — no event, no date, just vibes.
- Lede PASS: "Nvidia unveiled the Vera Rubin GPU architecture at GTC 2026, claiming 5x performance over Blackwell." (specific, under 30 words)
- Lede FAIL: "In a bold move that has sent shockwaves through the tech industry..." (throat-clearing, no fact)
- Voice PASS: "This deal is a big deal. Like, $27-billion-with-a-B big." (personality, opinion)
- Voice FAIL: "The agreement represents a significant strategic partnership." (corporate, bloodless)`,
  },
})
  .analyze({
    description: 'Evaluate edition quality across journalism dimensions',
    outputSchema: z.object({
      isRecap: z
        .boolean()
        .describe('Is this a "State of" recap (no breaking news) rather than a daily edition?'),
      storiesHaveFreshPegs: z
        .boolean()
        .describe('Does every story lead with a specific recent event? (Skip this check if isRecap=true)'),
      ledesAreFrontLoaded: z
        .boolean()
        .describe('Do ledes front-load the most important new fact in under ~30 words? No throat-clearing.'),
      nutGrafsAnswerSoWhat: z
        .boolean()
        .describe('Does each story have a nut graf that explicitly answers "so what?" / "why should I care?"'),
      bodiesHaveDepth: z
        .boolean()
        .describe('Are story bodies substantive (300+ words, multiple paragraphs, supporting details beyond the lede)?'),
      voiceIsMorningBrew: z
        .boolean()
        .describe('Is the writing punchy, opinionated, uses "we/you", has personality? Not wire-service dry.'),
      sourcesAreCited: z
        .boolean()
        .describe('Are factual claims attributed to named sources with inline [Name](URL) citations?'),
      sourceUrlsLookReal: z
        .boolean()
        .describe('Do the source URLs point to real publication domains (not news.google.com redirects, not made-up URLs)?'),
      storyCount: z
        .number()
        .describe('How many distinct stories are in the edition?'),
      averageBodyWordCount: z
        .number()
        .describe('Approximate average word count of story bodies'),
      issues: z.array(z.string()).describe('Specific quality problems found'),
    }),
    createPrompt: ({ run }) => {
      // The output is an EditionOutput JSON object
      const output = run.output?.text || JSON.stringify(run.output) || '(empty)';

      // Extract topic from input — handles both message format and direct object
      let topic = 'unknown';
      try {
        if (run.input && typeof run.input === 'object' && 'topic' in run.input) {
          // Direct object from experiment: { topic: "AI regulation" }
          topic = (run.input as any).topic;
        } else {
          const input = run.input?.[0]?.content;
          if (typeof input === 'string') {
            const parsed = JSON.parse(input);
            topic = parsed.topic || input;
          }
        }
      } catch {
        topic = String(run.input?.[0]?.content || 'unknown');
      }

      return `Evaluate this daily news edition about "${topic}".

The output is a JSON object with an array of story objects. Each story has: headline, description, lede, nutGraf, body, sources (with citedInline boolean), newsworthiness scores, and metadata.

Edition output:
${output}

Analyze STRICTLY. A story that opens with "In a bold move..." or "In a surprising development..." has a BURIED lede — mark ledesAreFrontLoaded as false. A story under 200 words lacks depth — mark bodiesHaveDepth as false.

Return JSON with these exact fields:
- isRecap (boolean): Is this a "State of" recap rather than a breaking news edition?
- storiesHaveFreshPegs (boolean): Does every story cite a specific recent event? (If isRecap=true, set this to true — recaps don't need news pegs)
- ledesAreFrontLoaded (boolean): Do ledes lead with the most important fact, not buildup?
- nutGrafsAnswerSoWhat (boolean): Does each story explicitly answer "why should I care?"
- bodiesHaveDepth (boolean): Are bodies 300+ words with real detail beyond the lede?
- voiceIsMorningBrew (boolean): Punchy, opinionated, conversational?
- sourcesAreCited (boolean): Inline citations with [Name](URL)?
- sourceUrlsLookReal (boolean): Do URLs point to real domains, not Google redirects or hallucinated URLs?
- storyCount (number): How many stories?
- averageBodyWordCount (number): Approximate average words per story body
- issues (string[]): Specific problems found`;
    },
  })
  .generateScore(({ results }) => {
    const a = results.analyzeStepResult;
    let score = 0;

    // Freshness: 20% (skip for recaps — they get it free)
    if (a.isRecap || a.storiesHaveFreshPegs) score += 0.2;

    // Lede quality: 20%
    if (a.ledesAreFrontLoaded) score += 0.2;

    // Depth: 15%
    if (a.bodiesHaveDepth) score += 0.15;

    // Nut graf: 10%
    if (a.nutGrafsAnswerSoWhat) score += 0.1;

    // Voice: 15%
    if (a.voiceIsMorningBrew) score += 0.15;

    // Source quality: 20% (split between citation and URL validity)
    if (a.sourcesAreCited) score += 0.1;
    if (a.sourceUrlsLookReal) score += 0.1;

    return Math.min(score, 1);
  })
  .generateReason(({ results, score }) => {
    const a = results.analyzeStepResult;
    const parts = [
      `Score: ${(score * 100).toFixed(0)}%`,
      `${a.storyCount} stories, ~${a.averageBodyWordCount} words avg`,
      a.isRecap ? 'Recap mode' : (a.storiesHaveFreshPegs ? 'Fresh pegs' : 'STALE pegs'),
      a.ledesAreFrontLoaded ? 'Good ledes' : 'Buried ledes',
      a.bodiesHaveDepth ? 'Substantive' : 'Thin bodies',
      a.voiceIsMorningBrew ? 'Good voice' : 'Flat voice',
      a.sourcesAreCited ? 'Cited' : 'Uncited claims',
      a.sourceUrlsLookReal ? 'Real URLs' : 'SUSPECT URLs',
    ];
    if (a.issues.length > 0) {
      parts.push(`Issues: ${a.issues.join(', ')}`);
    }
    return parts.join('. ');
  });

// ---------------------------------------------------------------------------
// Scorer 2: sourceQualityScorer
// Code-based (no LLM). Checks URL hygiene, citation rates, inline citation
// presence. Rewards real sourcing; penalizes junk redirects and hallucinations.
// ---------------------------------------------------------------------------

const JUNK_URL_PATTERNS = [
  /^https?:\/\/news\.google\.com/,
  /^https?:\/\/(www\.)?youtube\.com/,
  /\.pdf(\?.*)?$/i,
];

const SUSPICIOUS_URL_PATTERNS = [
  /^https?:\/\/localhost/,
  /^https?:\/\/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/,
  /\.invalid\b/,
  /^https?:\/\/example\./,
];

export const sourceQualityScorer = createScorer({
  id: 'source-quality',
  name: 'Source Quality',
  description:
    'Checks that sources are real, non-junk, and actually cited inline within story bodies',
})
  // Preprocess: bare FunctionStep — parse edition and audit all source URLs
  .preprocess(({ run }) => {
    let edition: any;
    try {
      const raw = run.output?.text || JSON.stringify(run.output) || '{}';
      edition = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      edition = {};
    }

    const stories: any[] = edition.stories || [];
    let totalSources = 0;
    let junkCount = 0;
    let suspiciousCount = 0;
    let citedInlineCount = 0;
    let inlineCitationCountFromBody = 0;

    for (const story of stories) {
      const sources: any[] = story.sources || [];
      totalSources += sources.length;

      for (const src of sources) {
        const url: string = src.url || '';

        if (JUNK_URL_PATTERNS.some(p => p.test(url))) junkCount++;
        if (SUSPICIOUS_URL_PATTERNS.some(p => p.test(url))) suspiciousCount++;
        if (src.citedInline === true) citedInlineCount++;
      }

      // Count markdown-style inline citations in body: [text](url)
      const body: string = story.body || '';
      const matches = body.match(/\[[^\]]+\]\(https?:\/\/[^)]+\)/g);
      inlineCitationCountFromBody += matches ? matches.length : 0;
    }

    return {
      totalSources,
      junkCount,
      suspiciousCount,
      citedInlineCount,
      inlineCitationCountFromBody,
      storyCount: stories.length,
    };
  })
  .generateScore(({ results }) => {
    const p = results.preprocessStepResult;

    // Edge case: no stories or no sources → neutral low score
    if (p.storyCount === 0 || p.totalSources === 0) return 0.1;

    let score = 0;

    // 20%: has sources at all
    if (p.totalSources > 0) score += 0.2;

    // 35%: inline citation rate >= 0.8
    const citationRate = p.citedInlineCount / p.totalSources;
    if (citationRate >= 0.8) {
      score += 0.35;
    } else {
      score += 0.35 * citationRate;
    }

    // 25%: no junk URLs
    if (p.junkCount === 0) {
      score += 0.25;
    } else {
      const junkRate = p.junkCount / p.totalSources;
      score += 0.25 * (1 - junkRate);
    }

    // 20%: no suspicious URLs
    if (p.suspiciousCount === 0) {
      score += 0.2;
    } else {
      const suspiciousRate = p.suspiciousCount / p.totalSources;
      score += 0.2 * (1 - suspiciousRate);
    }

    return Math.min(score, 1);
  })
  .generateReason(({ results, score }) => {
    const p = results.preprocessStepResult;
    const citationRate = p.totalSources > 0
      ? ((p.citedInlineCount / p.totalSources) * 100).toFixed(0)
      : '0';

    const parts = [
      `Score: ${(score * 100).toFixed(0)}%`,
      `${p.totalSources} sources across ${p.storyCount} stories`,
      `${citationRate}% cited inline`,
    ];
    if (p.junkCount > 0) parts.push(`${p.junkCount} junk URLs (Google News / YouTube / PDF)`);
    if (p.suspiciousCount > 0) parts.push(`${p.suspiciousCount} suspicious URLs (localhost / IP / .invalid)`);
    if (p.inlineCitationCountFromBody > 0) {
      parts.push(`${p.inlineCitationCountFromBody} inline markdown citations found in bodies`);
    }
    return parts.join('. ');
  });

// ---------------------------------------------------------------------------
// Scorer 3: writingDepthScorer
// Code-based (no LLM). Evaluates each story body for structural depth signals:
// word count, paragraph count, data points, quotes, forward-looking language,
// and inline citations. Averages per-story scores.
// ---------------------------------------------------------------------------

export const writingDepthScorer = createScorer({
  id: 'writing-depth',
  name: 'Writing Depth',
  description:
    'Evaluates structural depth of story bodies: word count, paragraphs, data, quotes, forward look, inline cites',
})
  // Preprocess: bare FunctionStep — analyze each story body for depth signals
  .preprocess(({ run }) => {
    let edition: any;
    try {
      const raw = run.output?.text || JSON.stringify(run.output) || '{}';
      edition = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      edition = {};
    }

    const stories: any[] = edition.stories || [];

    const perStory = stories.map((story: any) => {
      const body: string = story.body || '';

      // Word count
      const wordCount = body.split(/\s+/).filter(Boolean).length;

      // Paragraph count: split on blank lines
      const paragraphCount = body
        .split(/\n\s*\n/)
        .map((p: string) => p.trim())
        .filter(Boolean).length;

      // Data point: numbers, percentages, dollar amounts, years
      const hasDataPoint = /\d+(\.\d+)?%|\$\d[\d,]*|\b\d[\d,]*\s*(million|billion|trillion|percent|%)\b|\b\d{4}\b/.test(body);

      // Quote: double-quoted speech or attribution pattern
      const hasQuote = /[""][^""]{10,}[""]|(?:said|told|wrote|announced)\s+\w/.test(body);

      // Forward-looking language in last 30% of body
      const lastThirty = body.slice(Math.floor(body.length * 0.7));
      const hasForwardLook = /\b(will|expect|plan|next|upcoming|forecast|predict|anticipate|going forward|watch for|to come)\b/i.test(lastThirty);

      // Inline markdown citations: [text](url)
      const inlineCiteMatches = body.match(/\[[^\]]+\]\(https?:\/\/[^)]+\)/g);
      const inlineCiteCount = inlineCiteMatches ? inlineCiteMatches.length : 0;

      return {
        headline: story.headline || '(untitled)',
        wordCount,
        paragraphCount,
        hasDataPoint,
        hasQuote,
        hasForwardLook,
        inlineCiteCount,
      };
    });

    return { storyCount: stories.length, perStory };
  })
  .generateScore(({ results }) => {
    const p = results.preprocessStepResult;
    if (p.storyCount === 0) return 0;

    const TARGET_MIN = 300;
    const TARGET_MAX = 600;

    const storyScores = p.perStory.map((s: {
      wordCount: number;
      paragraphCount: number;
      hasDataPoint: boolean;
      hasQuote: boolean;
      hasForwardLook: boolean;
      inlineCiteCount: number;
    }) => {
      let storyScore = 0;

      // 30%: word count in target range (300-600)
      if (s.wordCount >= TARGET_MIN && s.wordCount <= TARGET_MAX) {
        storyScore += 0.3;
      } else if (s.wordCount > TARGET_MAX) {
        // Over the max: full credit — still substantive
        storyScore += 0.3;
      } else if (s.wordCount > 0) {
        // Partial credit proportional to how close to minimum
        storyScore += 0.3 * (s.wordCount / TARGET_MIN);
      }

      // 20%: paragraph count >= 4
      if (s.paragraphCount >= 4) {
        storyScore += 0.2;
      } else if (s.paragraphCount > 0) {
        storyScore += 0.2 * (s.paragraphCount / 4);
      }

      // 15%: has at least one data point
      if (s.hasDataPoint) storyScore += 0.15;

      // 10%: has at least one quote
      if (s.hasQuote) storyScore += 0.1;

      // 10%: has forward-looking language in last 30%
      if (s.hasForwardLook) storyScore += 0.1;

      // 15%: inline citation count >= 2
      if (s.inlineCiteCount >= 2) {
        storyScore += 0.15;
      } else if (s.inlineCiteCount === 1) {
        storyScore += 0.075;
      }

      return storyScore;
    });

    const avg = storyScores.reduce((sum: number, s: number) => sum + s, 0) / storyScores.length;
    return Math.min(avg, 1);
  })
  .generateReason(({ results, score }) => {
    const p = results.preprocessStepResult;
    if (p.storyCount === 0) return 'No stories found.';

    const avgWords = Math.round(
      p.perStory.reduce((sum: number, s: { wordCount: number }) => sum + s.wordCount, 0) / p.storyCount
    );
    const avgParas = (
      p.perStory.reduce((sum: number, s: { paragraphCount: number }) => sum + s.paragraphCount, 0) / p.storyCount
    ).toFixed(1);
    const withData = p.perStory.filter((s: { hasDataPoint: boolean }) => s.hasDataPoint).length;
    const withQuotes = p.perStory.filter((s: { hasQuote: boolean }) => s.hasQuote).length;
    const withForward = p.perStory.filter((s: { hasForwardLook: boolean }) => s.hasForwardLook).length;
    const withCites = p.perStory.filter((s: { inlineCiteCount: number }) => s.inlineCiteCount >= 2).length;

    return [
      `Score: ${(score * 100).toFixed(0)}%`,
      `${p.storyCount} stories, avg ${avgWords} words, avg ${avgParas} paragraphs`,
      `Data points: ${withData}/${p.storyCount}`,
      `Quotes: ${withQuotes}/${p.storyCount}`,
      `Forward look: ${withForward}/${p.storyCount}`,
      `Inline cites (≥2): ${withCites}/${p.storyCount}`,
    ].join('. ');
  });

// ---------------------------------------------------------------------------
// Scorer 4: freshnessPegScorer
// Mixed: code preprocess + LLM judge.
// Evaluates whether each story's lede is anchored to a REAL, SPECIFIC event
// (REAL_PEG) vs a vague trend claim (GENERIC_CLAIM).
// Recaps automatically get a neutral 0.7 pass.
// ---------------------------------------------------------------------------

export const freshnessPegScorer = createScorer({
  id: 'freshness-peg',
  name: 'Freshness Peg',
  description:
    'Evaluates whether each story lede is anchored to a real, specific recent event vs a generic trend claim',
  judge: {
    model: 'openai/gpt-5-mini',
    instructions: `You are a hard-nosed fact-checking editor. Your ONLY job is to determine whether each story lede is pegged to a REAL, SPECIFIC event or whether it opens with a vague, generic claim.

REAL_PEG examples:
- "OpenAI launched GPT-5 on March 15, claiming 3x reasoning gains over GPT-4." — specific product, specific date, specific claim.
- "The Fed held rates at 5.25% on Wednesday, surprising markets expecting a cut." — specific decision, specific date.
- "Apple's $3.5B acquisition of Pixelmator closed last Thursday." — specific deal, specific date.

GENERIC_CLAIM examples:
- "AI is transforming the way we work." — no event, no date, just trend commentary.
- "The tech industry continues to grapple with regulatory pressure." — vague ongoing situation.
- "Investors remain cautious amid economic uncertainty." — no specific event.

A lede that hedges ("reportedly", "sources say") but still references a specific named event qualifies as REAL_PEG.
A lede that mentions a specific company but no specific event is GENERIC_CLAIM.`,
  },
})
  // Preprocess: bare FunctionStep — extract isRecap, generatedAt, and per-story ledes
  .preprocess(({ run }) => {
    let edition: any;
    try {
      const raw = run.output?.text || JSON.stringify(run.output) || '{}';
      edition = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      edition = {};
    }

    const stories: any[] = edition.stories || [];

    return {
      isRecap: Boolean(edition.isRecap),
      generatedAt: edition.generatedAt || '',
      storyCount: stories.length,
      stories: stories.map((s: any) => ({
        storyId: s.storyId || '',
        headline: s.headline || '',
        lede: s.lede || '',
      })),
    };
  })
  .analyze({
    description: 'LLM evaluates each lede for REAL_PEG vs GENERIC_CLAIM',
    outputSchema: z.object({
      evaluations: z.array(
        z.object({
          storyId: z.string(),
          headline: z.string(),
          verdict: z.enum(['REAL_PEG', 'GENERIC_CLAIM']),
          reason: z.string(),
        })
      ),
    }),
    createPrompt: ({ run, results }) => {
      const p = results.preprocessStepResult;

      if (p.isRecap) {
        // Signal to LLM to pass all — but we'll short-circuit in generateScore anyway
        return `This is a recap edition (isRecap=true). Return evaluations with REAL_PEG for all stories.

Stories:
${p.stories.map((s: { storyId: string; headline: string; lede: string }) => `- storyId: ${s.storyId}\n  headline: ${s.headline}\n  lede: ${s.lede}`).join('\n\n')}`;
      }

      return `Evaluate each story lede below. Return "REAL_PEG" if the lede opens with a specific, named event anchored to a real recent development. Return "GENERIC_CLAIM" if it opens with vague trend language, broad generalizations, or no specific dateable event.

Edition generated at: ${p.generatedAt}

Stories to evaluate:
${p.stories.map((s: { storyId: string; headline: string; lede: string }) => `storyId: ${s.storyId}
headline: ${s.headline}
lede: ${s.lede}`).join('\n\n---\n\n')}

Return a JSON array of evaluations with: storyId, headline, verdict (REAL_PEG or GENERIC_CLAIM), reason (one sentence).`;
    },
  })
  .generateScore(({ results }) => {
    const p = results.preprocessStepResult;

    // Recaps: neutral pass at 0.7
    if (p.isRecap) return 0.7;

    if (p.storyCount === 0) return 0;

    const evals: { verdict: string }[] = results.analyzeStepResult?.evaluations || [];
    if (evals.length === 0) return 0;

    const realPegs = evals.filter((e: { verdict: string }) => e.verdict === 'REAL_PEG').length;
    return realPegs / p.storyCount;
  })
  .generateReason(({ results, score }) => {
    const p = results.preprocessStepResult;

    if (p.isRecap) {
      return `Score: ${(score * 100).toFixed(0)}% (recap edition — freshness peg check waived)`;
    }

    const evals: { verdict: string; headline: string; reason: string }[] =
      results.analyzeStepResult?.evaluations || [];
    const realPegs = evals.filter((e: { verdict: string }) => e.verdict === 'REAL_PEG');
    const genericClaims = evals.filter((e: { verdict: string }) => e.verdict === 'GENERIC_CLAIM');

    const parts = [
      `Score: ${(score * 100).toFixed(0)}%`,
      `${realPegs.length}/${p.storyCount} stories have real news pegs`,
    ];

    if (genericClaims.length > 0) {
      parts.push(
        `Generic claims: ${genericClaims.map((e: { headline: string; reason: string }) => `"${e.headline}" — ${e.reason}`).join('; ')}`
      );
    }

    return parts.join('. ');
  });
