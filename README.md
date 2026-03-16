# Daily News Reporter

An AI-powered daily news briefing generator built with [Mastra](https://mastra.ai). Give it a topic, get back a structured Morning Brew-style edition with sourced, researched stories.

Inspired by how real newsrooms work: discover what's on the wire, cluster into stories, score for newsworthiness, assign a journalist to research and write each one, then compose the edition.

## Setup

```bash
nvm use 22              # Mastra requires Node 22+
npm install
cp env.template .env    # Add your API keys
npm run seed            # Create evaluation dataset
npm run dev             # Opens Mastra Studio at localhost:4111
```

### API Keys

| Key | Where to get it | What it does |
|-----|----------------|--------------|
| `OPENAI_API_KEY` | [platform.openai.com](https://platform.openai.com) | Powers both agents (gpt-5-mini for editing, gpt-5.4 for writing) |
| `PERPLEXITY_API_KEY` | [perplexity.ai](https://www.perplexity.ai/settings/api) | Story research via sonar-pro and sonar models |

Story discovery uses Google News RSS and entity lookups use Wikipedia REST (both free, no keys needed).

## Architecture

### The Pipeline

```
[Input: { topic }]
  -> discoverArticles    Google News RSS, 48hr recency filter
  -> clusterStories      Newsroom Editor groups articles by event
  -> scoreStories        Newsroom Editor rates impact/timeliness/novelty
  -> rankAndSelect       Filter stale stories, sort by score, top 5
  -> BRANCH:
       hasNews  -> writeEdition   Story Writer x N stories in parallel
       !hasNews -> writeRecap     Story Writer, "State of" landscape mode
  -> mergeBranch
  -> [EditionOutput JSON]
```

### Two Agents, Four Tools

**Newsroom Editor** (gpt-5-mini) handles editorial judgment: clustering wire feed articles into distinct stories, scoring newsworthiness. Fast and cheap because it's doing structured analysis, not prose.

**Story Writer** (gpt-5.4) is an autonomous journalist with a 3-tool research toolkit. Each story assignment follows a 4-step journalistic process:

1. **RESEARCH** (mandatory) -- `researchStory` via Perplexity sonar-pro for deep investigation with citable URLs
2. **VERIFY** (judgment call) -- `searchWeb` via Perplexity sonar for fact-checking and second sources
3. **CONTEXTUALIZE** (when needed) -- `lookupEntity` via Wikipedia for background on companies, people, orgs
4. **WRITE** -- 300-500 words, inverted pyramid, Morning Brew voice, inline `[Source](URL)` citations

Tool descriptions include journalistic reasoning ("Good journalism means not relying on a single source") so the agent understands *why* to use each tool, not just *how*.

### Newsworthiness Scoring

Every story is scored on three dimensions before it makes the cut:

| Dimension | LOW | MEDIUM | HIGH |
|-----------|-----|--------|------|
| **Impact** | Niche community | An industry | Millions of people |
| **Timeliness** | >48hrs or no news peg | Last 48hrs | Breaking / just happened |
| **Novelty** | Rehash of known info | New development | First report |

Stories with LOW timeliness are filtered. If nothing passes, the workflow branches to a "State of [Topic]" recap.

### Source Pipeline

Three layers prevent junk URLs (YouTube, Google News redirects, PDFs) from reaching the output:

1. **Perplexity prompt** -- system instructions prefer text sources over video
2. **Citation filter** -- `researchStory` strips YouTube/PDF from Perplexity's citation array before returning to the Writer
3. **Body scrubbing** -- `cleanOutput()` catches anything that slipped through: `[Name](youtube-url)` becomes `Name`

## Evaluation

Four custom scorers registered on the Mastra instance, mixing LLM judges with deterministic code:

| Scorer | Type | What It Measures |
|--------|------|-----------------|
| `reportQuality` | LLM judge (gpt-5-mini) | End-to-end: fresh pegs, lede quality, depth, voice, sourcing. 8 boolean dimensions. |
| `sourceQuality` | Code-based | URL hygiene: junk/suspicious URLs, inline citation rate. |
| `writingDepth` | Code-based | Per-story structural analysis: word count, paragraphs, data points, quotes, forward look. |
| `freshnessPeg` | Mixed (code + LLM) | Classifies each lede as REAL_PEG (specific event) vs GENERIC_CLAIM (vague trend). |

### Running Evals

```bash
npm run seed            # Create dataset (5 topics) -- only needed once
npm run experiment      # Run all topics through workflow + score with all 4 scorers
```

Results persist to the database and appear in Studio's Datasets > Experiments tab. You can also run experiments directly from Studio's UI.

## Usage

### In Studio

1. `npm run dev` -- opens Studio at localhost:4111
2. **Workflows** > **report-workflow** > Run with `{ "topic": "AI regulation" }`
3. Watch each step execute. Click any step to see inputs/outputs.
4. **Agents** > Chat with either agent directly (they have tools attached).
5. **Datasets** > Run experiments, compare results across runs.

### CLI

```bash
npm run experiment                          # Auto-named with timestamp
npm run experiment -- --name "v6-baseline"  # Custom experiment name
```

## Project Structure

```
src/mastra/
  index.ts              Mastra instance (2 agents, 1 workflow, 4 scorers)
  agents/index.ts       Newsroom Editor (gpt-5-mini) + Story Writer (gpt-5.4)
  tools/index.ts        discoverNews + researchStory + searchWeb + lookupEntity
  workflows/index.ts    6-step pipeline with branching + cleanOutput
  evals/index.ts        4 scorers (1 LLM judge, 2 code-based, 1 mixed)
src/scripts/
  seed-dataset.ts       Seeds 5 test topics
  run-experiment.ts     Runs experiments via Mastra's native API
docs/
  SPEC.md               Architecture spec and changelog
  EVALS-AUDIT.md        Evaluation strategy design
  TOOLS-AUDIT.md        Tool capability analysis
  PROMPT-AUDIT.md       Prompt engineering audit
```

## Design Decisions

- **Two agents, not one.** Editing and writing are different skills.  The Writer gets the flagship model (gpt-5.4) because prose quality matters there.
- **Workflow orchestrates, agents decide.** Deterministic pipeline for predictable steps (fetch, sort, filter). LLM judgment for editorial decisions (cluster, score, write).
- **Branching for "no news."** Not every topic has breaking news every day. The recap branch produces a useful "State of" piece instead of a bad edition.
- **Code-based scorers where possible.** LLM judges are expensive and drift. Word count, URL patterns, citation presence are deterministic. Only use LLM judges for genuinely subjective dimensions (voice, freshness pegs).
- **Tools explain WHY, not just WHAT.** Agent tool descriptions include journalistic reasoning so the model understands editorial purpose, not just API mechanics.

## Extending

Ideas for the pair session:

- **Add a news source** -- Create a tool in `tools/`, register on an agent
- **Add a workflow step** -- `createStep()` with typed schemas, insert in the chain
- **Homepage URL detection** -- Add path-depth check to `sourceQualityScorer`
- **A/B comparison** -- Run same topics with different models, compare scorer deltas
- **Configurable story count** -- `{ topic: "AI news", maxStories: 3 }`
