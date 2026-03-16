# Architecture Spec

Technical reference for the Daily News Reporter pipeline internals.

---

## Pipeline

```
[Input: { topic }]
  -> discoverArticles    (Google News RSS, 48hr hard filter)
  -> clusterStories      (Newsroom Editor: group by event)
  -> scoreStories        (Newsroom Editor: impact/timeliness/novelty)
  -> rankAndSelect       (filter LOW timeliness, sort by composite, top 5)
  -> BRANCH:
       hasNews  -> writeEdition  (Story Writer x N in parallel)
       !hasNews -> writeRecap    (Story Writer, landscape mode)
  -> mergeBranch
  -> cleanOutput         (scrub junk URLs from body + sources)
  -> [EditionOutput JSON]
```

## Agents

**Newsroom Editor** (`newsReporterAgent`, gpt-5-mini) -- Editorial judgment only. Clusters articles into stories, scores newsworthiness. Focused system prompt: identity and calibration, no task list noise. Has tools for standalone Studio use but doesn't use them in workflow steps.

**Story Writer** (`storyWriterAgent`, gpt-5.4) -- Autonomous journalist with a 3-tool research toolkit. Follows a 4-step journalistic process: RESEARCH, VERIFY, CONTEXTUALIZE, WRITE. Receives rich editorial briefs including editorial assessment, wire feed with hours-ago timestamps, source signals, and reporting guidance. Produces 300-500 word pieces with inline citations. Morning Brew voice.

## Tools

| Tool | API | Model | Used By | Purpose |
|------|-----|-------|---------|---------|
| `discoverNews` | Google News RSS | N/A | Workflow | Wire feed discovery. Free. 48hr recency filter. |
| `researchStory` | Perplexity | sonar-pro | Story Writer | Primary reporting. Deep research with citable URLs. |
| `searchWeb` | Perplexity | sonar | Story Writer | Supplementary sourcing. Fact-checks, second sources. |
| `lookupEntity` | Wikipedia REST | N/A | Story Writer | Entity context on first mention. Free. |

## Scorers

| Scorer | Type | What It Measures |
|--------|------|-----------------|
| `reportQuality` | LLM judge (gpt-5-mini) | Fresh pegs, lede quality, depth, voice, sourcing. 8 boolean dimensions. |
| `sourceQuality` | Code-based | URL hygiene: junk URLs, suspicious URLs, citation rate, inline citations. |
| `writingDepth` | Code-based | Per-story: word count, paragraphs, data points, quotes, forward look. |
| `freshnessPeg` | Mixed (code + LLM) | Each lede classified as REAL_PEG vs GENERIC_CLAIM. Recaps get 0.7 pass. |

## Output Model

```typescript
interface EditionOutput {
  topic: string;
  generatedAt: string;
  isRecap: boolean;
  storyCount: number;
  stories: Story[];
}

interface Story {
  storyId: string;
  headline: string;
  description: string;
  priority: number;
  newsworthiness: {
    impact: 'LOW' | 'MEDIUM' | 'HIGH';
    timeliness: 'LOW' | 'MEDIUM' | 'HIGH';
    novelty: 'LOW' | 'MEDIUM' | 'HIGH';
    compositeScore: number;
  };
  lede: string;
  nutGraf: string;
  body: string;
  sources: Source[];
  articleCount: number;
  searchStrategy: string;
}

interface Source {
  name: string;
  url: string;
  citedInline: boolean;
}
```

## Source Pipeline (3-layer defense)

1. **Perplexity prompt** -- system instructions prefer text sources, never cite YouTube
2. **Citation filter** -- `researchStory` strips YouTube/PDF from Perplexity citations before returning to Writer
3. **Body scrubbing** -- `cleanOutput()` catches leaks: `[Name](youtube-url)` becomes `Name`

## Known Issues

1. **Google News redirect URLs** -- Encrypted protobuf, unresolvable. Workaround: filter out, rely on Perplexity for citable URLs.
2. **Writer may skip tool calls** -- No programmatic enforcement of mandatory researchStory call.
3. **Homepage URLs** -- Perplexity sometimes returns root domain URLs (reuters.com/) instead of article URLs. Not caught by current scorers.

## Pair Session Ideas

- A/B comparison: run same topics with different models, compare scorer deltas
- Clustering quality scorer (needs intermediate step output)
- Homepage URL detection in sourceQualityScorer
- Tavily as 4th tool (independent verification layer)
- Configurable story count: `{ topic, maxStories }`
