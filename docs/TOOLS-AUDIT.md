# Tools Audit: Daily News Reporter

**Written:** 2026-03-16
**Purpose:** Evaluate tool additions for the Mastra news agent before the walkthrough tomorrow. What's worth building, what's theater, what practitioners actually use.

---

## What Practitioners Actually Say

The field consensus for research agents is: use Perplexity (or Tavily) for web-grounded synthesis, and add Wikipedia as a free, stable fact-anchor for entity context. Everything else — sentiment APIs, social signal tools, financial data feeds — is optional enrichment that impresses in demos but adds failure surface in production.

The gap between docs and demos: official examples show agents with 8-10 tools. Production practitioners trim to 3-5. Every tool is a latency vector and a failure mode. The Elastic/LangChain news assistant post-mortem explicitly calls out "eliminating redundant agents and unnecessary decision points" as a best practice they learned the hard way.

For a take-home walkthrough, the right move is: add 2-3 high-signal tools that demonstrate architectural thinking, not a full toolbox that demonstrates coverage anxiety.

---

## 1. What Other Tools Would Make the Writer Agent More Capable?

### Tier 1: Add These (High Signal, Low Cost)

**Wikipedia Summary Lookup**

The Wikimedia REST API is free, requires no API key, returns clean summaries, and has essentially no rate limit for reasonable use. The endpoint is:

```
GET https://en.wikipedia.org/api/rest_v1/page/summary/{title}
```

What this gives the Writer: when writing about a company, person, or organization mentioned in a story, the agent can pull a clean paragraph of background context. This is the difference between "Anthropic announced..." and "Anthropic (founded 2021 by former OpenAI researchers, focused on AI safety)..." — the kind of contextual grounding that makes a story read like it was written by someone who knows what they're talking about.

In the walkthrough: "The Writer agent checks Wikipedia for entity context on any proper noun in the story" is an easy thing to demonstrate and an easy thing to explain.

**Tavily Web Search (Complementary Signal)**

Tavily's free tier is 1,000 credits/month, no credit card required. It's built specifically for LLM consumption — ranked snippets, source citations, relevance scores — unlike raw SERP APIs where you're doing your own parsing.

Where it fits: Perplexity sonar-pro is the deep research tool. Tavily is a quick second opinion. If Perplexity returns a claim that seems specific or controversial, Tavily can verify it with a fast targeted search. You can also use it for the discovery step as a complement to Google News RSS (different source pool, different freshness).

Benchmark note: Tavily scores 93.3% accuracy on SimpleQA. Independent testing showed it reduces token consumption by 40% vs. raw SERP results because its output is already cleaned and summarized for LLM context windows.

### Tier 2: Worth Considering Depending on the Topic Focus

**Alpha Vantage News + Sentiment API**

Alpha Vantage has a free tier (25 requests/day — tight but workable for a demo) that returns financial news with pre-computed sentiment scores for individual tickers. If the news topic is anything finance-adjacent (AI stocks, earnings, macro), this adds a data dimension that Perplexity doesn't: a sentiment score that came from a separate model, not from the same LLM writing the story.

The MCP integration angle: Alpha Vantage launched an official MCP server in 2025. In a Mastra walkthrough, "the Writer agent can query Alpha Vantage via MCP for ticker sentiment when a company is mentioned" is a clean story about composability.

Free tier reality: 25 requests/day. Fine for a demo. Not fine for production at any scale. Mention this honestly.

**DuckDuckGo Search (Zero-Cost Fallback)**

No API key, no rate limit documentation, free. LangChain ships with `DuckDuckGoSearchRun` natively. Useful as a fallback when Tavily credits run out or for quick lookups that don't need Perplexity depth. The Elastic news assistant architecture uses DuckDuckGo as its web search layer.

The honest caveat: DuckDuckGo's unofficial API has inconsistent availability. It works until it doesn't. Good for prototypes and demos, not something you'd stake a production system on.

### Tier 3: Skip for Now

**Sentiment Analysis APIs (standalone):** The LLM is already doing sentiment analysis as part of writing. Calling a separate sentiment API (like MeaningCloud or TextBlob) to classify what the LLM just wrote is redundant and doesn't add information — it just adds a step.

**Social Media Signal Tools:** Reddit API, Twitter/X API — both require paid access at any useful tier now. Twitter API's free tier is 1,500 tweets/month, which is essentially unusable for a news pipeline. Reddit's API pricing changes in 2023 broke most agent integrations. Skip.

**og:image Extraction:** SPEC.md already notes this as a question. The answer: worth adding post-demo. Follow redirects (fixing issue #1) and extract the `og:image` meta tag in the same HTTP request. Cheap, adds a lot of visual polish. But it's a pipeline concern, not a Writer tool.

---

## 2. Should the Newsroom Editor Have Tools?

**Short answer: No. Keep it clean.**

The Editor's job is judgment, not retrieval. It reads clusters of article titles/descriptions/publish dates and makes editorial decisions: which stories are distinct, which are the same event, how to score them. This is pure LLM work — it doesn't need to fetch anything.

The argument for giving the Editor tools: it could do its own quick research to validate whether a story is actually novel. "Is this Nvidia announcement from today, or has this been reported for two weeks?" — a Tavily search would answer that.

The argument against: the Editor runs before the Writer. If you give the Editor a search tool and it calls it for every cluster candidate, you've doubled your API calls before the Writer even starts. The Editor should be fast and decisive. Move the validation work downstream to the Writer, where it happens per-story and can be targeted.

The one exception worth considering: a **quick recency check** on a story before committing to full research. One Tavily call per candidate story to see if this is genuinely new. But this could also be solved architecturally (the 48-hour hard filter already in SPEC.md) without giving the Editor a tool.

For the walkthrough, keeping the two-agent architecture clean is more impressive than a fully-tooled Editor. "The Editor makes editorial judgment calls. The Writer does the research." That separation of concerns is easier to explain and easier to defend.

---

## 3. Perplexity Model Tier Strategy

Use different models for different calls. Here's the breakdown:

| Model | Cost | Latency | Use For |
|-------|------|---------|---------|
| `sonar` | Low | Fast | Quick fact checks, single-question lookups |
| `sonar-pro` | Medium | Medium | Main story research (current use) |
| `sonar-reasoning-pro` | High | Slow | Complex analytical stories requiring chain-of-thought |
| `sonar-deep-research` | Medium (per token) | Very slow | Long-form research on genuinely complex topics |

**Recommendation for this system:**

Keep `sonar-pro` as the default for story research — it's the right balance of depth and speed, with a 200K token context window and 2x more search results than base sonar.

Add `sonar` for the **Editor's preliminary passes**, if you do give the Editor any research capability. Fast, cheap, good enough for "is this story real."

Consider `sonar-reasoning-pro` for stories flagged as analytically complex — policy analysis, technical research breakthroughs, multi-party financial deals. The chain-of-thought output and machine-readable JSON are useful when the story requires explaining causality, not just narrating events.

**Avoid `sonar-deep-research` in the main pipeline.** The latency is severe — it performs "hundreds of web searches" per call. In a synchronous workflow, this will timeout or make the pipeline feel broken. If you want to demonstrate it, do it as an optional "go deeper" step that runs async after the initial edition is published.

The tiered strategy you can describe in the walkthrough: "We match model depth to story complexity. Straightforward news gets sonar-pro. Stories that require analysis and explanation get sonar-reasoning-pro."

---

## 4. Complementary Web Search (Not Perplexity)

**The case for a second search tool:** Perplexity is excellent but it's one model's interpretation of the web. A second tool provides independent signal and catches cases where Perplexity's training or retrieval missed something.

**Best free option: Tavily (1,000 credits/month)**

Already covered above. This is the highest-signal addition with the clearest demo story. The positioning: "The Writer uses Perplexity for deep research, then Tavily to verify key claims with a second independent source."

**Runner-up: DuckDuckGo**

Free, no key, works today. Less reliable than Tavily for structured output, but fine for unstructured lookups. Use as fallback when Tavily credits are exhausted.

**What to skip:**

- NewsData.io (free tier: 200 articles/day, decent coverage) — overlaps with what Google News RSS already provides. Not additive enough.
- Guardian API (free for non-commercial) — good source, but limited to Guardian content. Too narrow for a general news pipeline.
- Bing News API — shut down August 2025. Do not use.
- NewsAPI.org — free tier is 100 requests/day with a 1-month article age cap, and the terms of service explicitly prohibit commercial use. The "free" tier is mostly a trap for demos.

---

## 5. What Practitioners Building News/Content Agents Actually Use

The consistent stack from production writeups:

1. **One deep research tool** (Perplexity or Tavily with depth mode). Single source for well-cited, LLM-ready synthesis.
2. **Wikipedia for entity grounding.** Almost universal. Free, fast, stable.
3. **A routing layer** — not a tool, but an architectural pattern. The Elastic news assistant uses a Router Agent that picks between vector store (past knowledge), web search, or composite. For this system, routing means: fresh news → full Perplexity research. Known entity → Wikipedia lookup. Verification needed → Tavily spot-check.
4. **Hard filters before expensive tools.** The 48-hour recency filter in SPEC.md is the right instinct. Don't let stale articles reach Perplexity. Garbage in, garbage out, and you pay per token.

The pattern practitioners warn about: giving agents too many tools and watching them choose wrong ones. "Every tool is a decision point. Every decision point is a failure mode." The DuckDuckGo + Tavily + Perplexity + Wikipedia stack covers all legitimate retrieval needs without giving the LLM enough rope to hang itself.

---

## Recommended Tool Stack for the Walkthrough

**Writer Agent — Final Tool List:**

| Tool | API | Free Tier | Add? |
|------|-----|-----------|------|
| `discoverNews` | Google News RSS | Free, no key | Already have |
| `researchStory` | Perplexity sonar-pro | Paid (existing) | Already have |
| `lookupEntity` | Wikipedia REST API | Free, no key | **Add** |
| `verifyFact` | Tavily | 1,000/month free | **Add** |

**Newsroom Editor — Tool List:**

None. Keep editorial judgment LLM-only.

**Perplexity Model Routing:**

- Default: `sonar-pro`
- Complex/analytical stories: `sonar-reasoning-pro`
- Skip `sonar-deep-research` in the synchronous pipeline

**What this demonstrates in the walkthrough:**

1. Architectural discipline — you understand when to use different tools and why you didn't add 10 more
2. Multi-model routing — matching Perplexity model depth to story complexity
3. Wikipedia integration — the "how does the agent know background context" question has a clean answer
4. Verification layer — Tavily as a second opinion on Perplexity's claims demonstrates epistemic care about accuracy

---

## Sources

- [Perplexity Improved Sonar Models](https://www.perplexity.ai/hub/blog/new-sonar-search-modes-outperform-openai-in-cost-and-performance) — official comparison of sonar tiers
- [Sonar Deep Research vs Sonar Pro (Galaxy.ai)](https://blog.galaxy.ai/compare/sonar-deep-research-vs-sonar-pro) — independent model comparison
- [Sonar Deep Research vs Reasoning Pro](https://toolkitbyai.com/sonar-deep-research-vs-reasoning-pro-winner/) — practitioner use case breakdown
- [Best SERP API Comparison 2025: SerpAPI vs Exa vs Tavily](https://dev.to/ritza/best-serp-api-comparison-2025-serpapi-vs-exa-vs-tavily-vs-scrapingdog-vs-scrapingbee-2jci) — benchmark data, 40% token reduction finding
- [Tavily vs Exa vs Perplexity vs YOU.com (Humai)](https://www.humai.blog/tavily-vs-exa-vs-perplexity-vs-you-com-the-complete-ai-search-api-comparison-2025/) — accuracy benchmarks by query type
- [Exa vs Tavily vs SerpApi: Pick the Best AI Search Backend](https://tpc.exa.ai/differences-exa-tavily-serpapi-autonomous-agents) — "current events" goes to Perplexity, not Exa
- [LangChain & Elasticsearch: Agentic RAG News Assistant](https://www.elastic.co/search-labs/blog/agentic-rag-news-assistant-langchain-elasticsearch) — production news assistant architecture, DuckDuckGo usage, routing patterns
- [7 Free Web Search APIs for AI Agents (KDnuggets)](https://www.kdnuggets.com/7-free-web-search-apis-for-ai-agents) — free tier comparison
- [Alpha Vantage API Guide](https://alphalog.ai/blog/alphavantage-api-complete-guide) — MCP integration, 25 req/day free tier reality
- [Tavily Credits & Pricing](https://docs.tavily.com/documentation/api-credits) — 1,000 free credits/month confirmed
- [Wikipedia API Guide (Zuplo)](https://zuplo.com/learning-center/wikipedia-api-guide) — REST endpoint documentation
- [Free News APIs That Work in 2026 (Newsdata.io)](https://newsdata.io/blog/best-free-news-api/) — alternatives comparison
- [Ask HN: What AI Agents are in production?](https://news.ycombinator.com/item?id=42485738) — practitioner candor on production deployments
- [Ask HN: AI Agent News Aggregator Idea](https://news.ycombinator.com/item?id=43790056) — community signal on the problem space
