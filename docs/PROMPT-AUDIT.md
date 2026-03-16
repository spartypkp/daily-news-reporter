# Prompt Engineering Audit — Daily News Reporter

**Audited:** 2026-03-16
**Files:** `agents/index.ts`, `workflows/index.ts`, `evals/index.ts`

---

## Summary Verdict

The prompts are mostly solid. The voice is consistent, the structure is sensible, and the JSON output instructions are clearer than average. But there are four real problems that will cause silent failures in production: a fragile JSON parsing path that silently swallows bad output, a hallucination surface in the writer that nobody's guarding, a scoring dimension that the eval measures but the pipeline never produces, and a bias toward leniency baked into the eval judge instructions. Each is fixable.

---

## Agent Prompts (`agents/index.ts`)

### newsReporterAgent

**What's good:** The instructions are tight. "Decisive, opinionated, efficient" is the right framing for an editorial task. The tool guidance (use `discoverNews` for initial discovery, `researchStory` after choosing) is unambiguous and prevents the common failure of over-using the research tool on every candidate.

**Problem 1: The agent is told what it does but not how it thinks.**

The system prompt lists editorial tasks:
```
- Group articles into distinct stories (clustering)
- Score newsworthiness (impact, timeliness, novelty)
- Rank stories for the edition
- Decide if something is truly new or a rehash
```

But the agent never has to do all four of these in a single generation. Each workflow step calls it for exactly one task — cluster or score. The system prompt's list of capabilities reads like a job description and adds noise without helping the model focus. Worse, it may cause the model to attempt all four steps when only one was requested.

**Suggested fix:** Strip the list from the system prompt. Let the per-call prompt (which already handles task specificity) do the work. The system prompt should establish identity and calibration:

```
You are a senior news editor running the morning meeting. Your job is editorial
judgment: what are the stories, which ones matter, how should they rank.

You are decisive, opinionated, and efficient. You call things clearly. When asked
to cluster, you cluster. When asked to score, you score. You don't pad output or
explain your reasoning unless asked.

You do NOT write final stories. You prepare story briefs for the writer.
```

---

### storyWriterAgent

**What's good:** The voice description is specific enough to be actionable ("slightly sarcastic friend who knows what they're talking about"). The inverted pyramid structure with labeled sections (LEDE, NUT GRAF, DETAILS, CONTEXT, FORWARD LOOK) gives the model a scaffolding that actually helps. The word count ranges (300-500 words) are concrete.

**Problem 2: "Use ONLY URLs from the citable sources provided" — but who provides them?**

The system prompt says:
```
- A list of citable sources with real URLs
```

And:
```
Use ONLY URLs from the citable sources provided.
```

But the actual workflow prompt (`writeEdition`) instructs the writer to call `researchStory` FIRST, then write using "citations you get back." The citable sources come FROM the tool call, not from the initial assignment. The system prompt's framing creates a mental model mismatch: the writer is briefed as if sources will be handed to it, but in practice it has to generate them via tool use first.

This is a recipe for hallucinated URLs. The model may pattern-match on "here are citable sources" and invent plausible-looking ones without actually calling the tool.

**Suggested fix:** Reframe the system prompt to match the actual workflow:

```
When you receive a story assignment:
1. Call your researchStory tool. This is mandatory, not optional.
   You cannot write a sourced story without doing research first.
2. Write the story using ONLY the URLs returned by the research tool.
   Do not invent URLs. If a URL isn't in the tool response, don't cite it.
```

The current wording "Don't be afraid to call it, but don't call it just to pad word count" creates the wrong default. Research is not optional padding — it's the source of all citable material.

**Problem 3: The JSON output schema in the system prompt conflicts with the workflow prompt.**

The system prompt specifies the output as a JSON object with fields: `description`, `lede`, `nutGraf`, `body`, `sources`.

The workflow prompt (`writeEdition`) specifies the same schema, but with slightly different field descriptions (e.g. the body word count instructions differ between the two). Two sources of truth for the same schema. When they diverge, the model will follow whichever it saw more recently — the workflow prompt, since it appears later in context. The system prompt's schema is dead weight that creates contradiction risk.

**Suggested fix:** Remove the JSON schema entirely from the system prompt. It belongs only in the per-call prompt, where it can be tailored per task (edition vs recap have different word counts). The system prompt should describe voice, approach, and tool use — not output format.

---

## Workflow Prompts (`workflows/index.ts`)

### clusterStories prompt

**What's good:** The aggressive merging instruction is exactly right:
```
Be aggressive about merging. If 3 articles are about the same bill passing, that's ONE story, not three.
```
This fights the most common clustering failure — over-segmentation. The few-shot example in the return format is valuable:
```
[{"storyId": "eu-ai-act-vote", "headline": "The EU Just Dropped the Hammer on AI", "articleIndices": [0, 3, 5]}]
```

**Problem 4: No constraint on what happens when `articleIndices` are wrong.**

The code does handle this with:
```typescript
.filter((i) => i < inputData.articles.length)
```

But there's no instruction in the prompt telling the model that indices must be valid. If the model hallucinates index 47 when there are 20 articles, that article silently disappears from the cluster. The rule "Each article goes in exactly one story" also has no enforcement path — if the model puts article 3 in two clusters, the code doesn't deduplicate, the article gets included twice.

**Suggested fix:** Add explicit constraints:
```
Rules:
- articleIndices must be valid indices from 0 to ${inputData.articleCount - 1}
- Each article index must appear in exactly ONE story. No duplicates across stories.
- Every article index must appear somewhere. Don't drop articles.
```

And add deduplication in the parsing code.

**Problem 5: The fallback is too generous.**

```typescript
} catch {
  clusters = [{
    storyId: 'main-story',
    headline: `Latest on ${inputData.topic}`,
    articleIndices: inputData.articles.map((_, i) => i),
  }];
}
```

If the model returns malformed JSON — which it will occasionally — all articles get lumped into one story with a generic headline. This isn't just a graceful degradation, it's a signal that something went wrong. The caller has no way to distinguish "1 story because it was all the same event" from "1 story because JSON parsing failed." Silent failure.

**Suggested fix:** Track the fallback path. Either set a flag on the output (`clusteredViaFallback: boolean`) or log it. At minimum, the generic headline is a tell — consider a more distinctive fallback headline like `[PARSE ERROR] Latest on ${inputData.topic}` that makes failures visible.

---

### scoreStories prompt

**What's good:** The timeliness override instruction is excellent:
```
CRITICAL: Look at the "hoursAgo" field for each article. If ALL articles in a story
are >24 hours old, timeliness MUST be LOW.
```
This is exactly the kind of anchoring constraint that prevents the model from grading on vibes. The "Topic is important" vs "Bill passed today" contrast is a useful calibration example.

**Problem 6: The scoring criteria have no examples.**

Impact is defined as:
```
LOW = niche community, MEDIUM = an industry, HIGH = affects millions
```

This is functional, but borderline cases will be inconsistent across runs. A story about a major tech company layoff affects maybe 10,000 people directly — is that LOW (niche) or HIGH (affects millions via downstream effects on hiring markets)? The model will answer this differently each time.

**Suggested fix:** Add one concrete example per dimension:

```
Impact: Who cares?
- LOW: A startup's Series A round
- MEDIUM: A major tech platform's policy change that affects developers
- HIGH: Fed rate decision, major legislation, a market crash

Timeliness: How fresh?
- LOW: Analysis piece from last week, ongoing saga with no new development
- MEDIUM: Follow-up reported in last 48hrs on an ongoing story
- HIGH: Breaking news, just happened, first reports

Novelty: Is this new?
- LOW: "AI is still transforming the industry" (we knew this)
- MEDIUM: Company X took a new position on a known issue
- HIGH: First report of an event nobody had covered
```

---

### writeEdition / writeRecap prompts

**Problem 7: Instruction ordering works against the model.**

The writeEdition assignment is:
```
1. FIRST, use your researchStory tool to research "X" in depth.
2. THEN write the story using the research findings.
3. Your body should be 300-500 words...
4. Cite sources inline with [Source Name](URL)...

Return ONLY a JSON object:
{ ... }
```

The return format comes AFTER the instructions. Most LLMs pay more attention to the end of a prompt for format compliance. Burying the JSON schema after four paragraphs means the model may start writing prose before it gets to the schema reminder.

**Suggested fix:** Lead with the output contract, then the instructions:

```
Your output must be ONLY this JSON object (no markdown, no prose, no wrapping):
{
  "description": "...",
  "lede": "...",
  "nutGraf": "...",
  "body": "...",
  "sources": [{"name": "...", "url": "..."}]
}

PROCESS:
1. Call researchStory first — you cannot write without sources.
2. Write the full story using research output only.
...
```

**Problem 8: The recap prompt has no fresh-peg constraint.**

The writeEdition prompt carefully enforces:
```
"lede": "The most important NEW fact. Under 30 words. Must contain the fresh news peg."
```

The writeRecap prompt drops this:
```
"lede": "The single most important thing to know right now. Under 30 words."
```

A recap by definition has no fresh news peg — that's why you're writing it. But the eval scorer (`storiesHaveFreshPegs`) will still evaluate recap stories. The eval will score a well-written recap as FAILING the freshness check. Either the eval should skip freshness scoring on recaps, or the recap lede should be explicitly framed as "most important context" rather than "news peg."

**Suggested fix in the recap prompt:**
```
"lede": "The single most important thing someone needs to understand the current state. Not a news peg — this is context. Under 30 words."
```

**And in the eval, guard the freshness check:**
```
- storiesHaveFreshPegs: Only evaluate if this is NOT a recap (isRecap: false).
  For recaps, mark this true by default since recaps intentionally have no breaking news.
```

---

## Eval Scorer (`evals/index.ts`)

### reportQualityScorer

**Problem 9: hasThreeLayers scores 20% but the pipeline never produces three layers.**

The scorer checks:
```
hasThreeLayers (boolean): Does the report have briefing, middle, and deep cut layers?
```

The workflow output (`EditionOutputSchema`) has no concept of layers. Every story is a flat object with `lede`, `nutGraf`, and `body`. The eval will evaluate the serialized JSON output of the whole edition and try to find "three depth layers" — but the pipeline doesn't produce them. This check will score `false` on every run, permanently penalizing 20% of every score.

This either means:
1. The three-layer architecture was planned but never built, and this eval is testing the wrong thing.
2. The eval is trying to detect whether the body itself has three distinct depth registers, but the instructions don't say that.

**Suggested fix:** Either remove `hasThreeLayers` and redistribute its 20% weight to the dimensions that map to real output, OR define what three layers means in terms of the actual schema:
```
hasThreeLayers: Does each story body move through (1) key facts, (2) context, (3) forward-look?
This is evaluated per-story, not at the edition level.
```

**Problem 10: The judge instructions are too lenient.**

The judge system prompt:
```
You are a senior news editor evaluating a daily briefing. Be rigorous about
journalism fundamentals: fresh news pegs, front-loaded ledes, clear nut grafs.
Also evaluate voice (should be Morning Brew style: punchy, opinionated, factual).
```

"Be rigorous" is an instruction the model ignores under social pressure. LLMs default to charitable evaluation. When the output is almost-but-not-quite Morning Brew voice, the model will mark `voiceIsMorningBrew: true` to avoid being harsh.

The binary boolean format makes this worse. Everything is pass/fail, which pushes the model toward "mostly passes = true."

**Suggested fix — two options:**

Option A: Add explicit calibration to the judge prompt:
```
Evaluation standards:
- voiceIsMorningBrew: ONLY true if the writing uses "we/you", has at least one opinionated framing
  ("this is the big one" / "here's why this actually matters"), and avoids passive wire-service
  constructions. "According to reports, the company announced..." = false. "The company just nuked
  its pricing model. Here's what that means." = true.
- ledesAreFrontLoaded: ONLY true if the first sentence of every story leads with the specific new
  fact, not with context or framing. Count the words — if it's over 35 words, it's false.
- storiesHaveFreshPegs: ONLY true if every story explicitly names something that happened recently
  (date, event, action). "Ongoing concerns about AI safety" = false. "OpenAI released X on Tuesday" = true.
```

Option B: Switch from boolean to 0-2 scale (none/partial/full) per dimension, which gives the model a "partial credit" option that prevents inflated all-true responses.

**Problem 11: The eval reads `run.output?.text` but the workflow returns structured JSON.**

```typescript
${run.output?.text || '(empty)'}
```

The workflow returns an `EditionOutputSchema` object, not a text string. `run.output?.text` will be the raw serialized form of whatever the agent last said — which in an agentic pipeline may be the final agent turn's text, not the structured edition. This means the eval may be scoring the agent's conversational wrapper ("Here is your story...") rather than the actual structured output.

The eval should either:
1. Accept the typed edition object and extract story content directly, or
2. Serialize the edition deliberately with clear field labels so the judge LLM can parse it:

```typescript
createPrompt: ({ run }) => {
  const edition = run.output as z.infer<typeof EditionOutputSchema>;
  const editionText = edition.stories.map((s, i) =>
    `STORY ${i + 1}: ${s.headline}\nLEDE: ${s.lede}\nNUT GRAF: ${s.nutGraf}\nBODY:\n${s.body}`
  ).join('\n\n---\n\n');

  return `Evaluate this daily news edition about "${edition.topic}".\n\n${editionText}\n\n...`;
}
```

---

## Quick Reference: Issues by Severity

| # | Location | Severity | Issue |
|---|----------|----------|-------|
| 2 | storyWriterAgent system prompt | HIGH | Hallucination path: URL sourcing mental model doesn't match actual tool-first workflow |
| 9 | eval scorer | HIGH | hasThreeLayers (20% weight) tests a structure the pipeline doesn't produce — every run loses 20% |
| 11 | eval scorer | HIGH | `run.output?.text` likely reads wrong field; eval may be scoring agent wrapper text, not the edition |
| 5 | clusterStories | MEDIUM | Silent fallback swallows JSON parse failures; caller can't detect clustering failure |
| 7 | writeEdition prompt | MEDIUM | JSON schema buried after instructions; format compliance degrades |
| 8 | writeRecap vs eval | MEDIUM | Recap lede has no fresh-peg constraint, but eval penalizes recaps for lacking fresh pegs |
| 3 | storyWriterAgent system prompt | MEDIUM | Duplicate JSON schema between system prompt and workflow prompts — two sources of truth |
| 10 | eval judge | MEDIUM | Judge instructions too lenient; binary booleans push toward charitable scoring |
| 1 | newsReporterAgent system prompt | LOW | Task list creates noise; agent is only ever used for one task at a time |
| 4 | clusterStories | LOW | No constraint on index validity or deduplication across clusters |
| 6 | scoreStories | LOW | Scoring criteria lack concrete examples; borderline cases will be inconsistent |
