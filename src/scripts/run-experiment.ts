/**
 * Run a Mastra experiment: execute all dataset items through the workflow,
 * score each output with all 4 registered scorers, persist results.
 *
 * Usage:
 *   npm run experiment                    # uses default dataset
 *   npm run experiment -- --name "v6-baseline"  # custom experiment name
 *
 * Results persist to mastra.db and appear in Studio's Experiments tab.
 */

import { mastra } from '../mastra';

const DATASET_NAME = 'News Reporter Evaluation Set';

async function run() {
  const experimentName =
    process.argv.find((a) => a.startsWith('--name='))?.split('=')[1] ??
    process.argv[process.argv.indexOf('--name') + 1] ??
    `eval-${new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '')}`;

  console.log(`\n🔬 Starting experiment: "${experimentName}"\n`);

  // --- 1. Get or create the dataset ---
  let dataset: Awaited<ReturnType<typeof mastra.datasets.get>>;

  const allDatasets = (await mastra.datasets.list()) as unknown as any[];
  const existing = allDatasets.find((d: any) => d.name === DATASET_NAME);

  if (existing) {
    dataset = await mastra.datasets.get({ id: existing.id });
    console.log(`Using existing dataset: ${existing.id}`);
  } else {
    console.log('Dataset not found. Run "npm run seed" first, then retry.');
    process.exit(1);
  }

  // --- 2. Run the experiment ---
  console.log(`\nRunning workflow for each topic + scoring with 4 scorers...`);
  console.log('(This takes a few minutes — each topic triggers RSS + LLM calls)\n');

  const startTime = Date.now();

  const summary = await dataset.startExperiment({
    name: experimentName,
    targetType: 'workflow',
    targetId: 'reportWorkflow',
    scorers: ['reportQuality', 'sourceQuality', 'writingDepth', 'freshnessPeg'],
    maxConcurrency: 2, // conservative — each run is expensive (multiple LLM calls)
    itemTimeout: 180_000, // 3 min per topic (workflow + scoring)
  });

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

  // --- 3. Print results ---
  console.log(`\n${'='.repeat(60)}`);
  console.log(`EXPERIMENT: ${experimentName}`);
  console.log(`Status: ${summary.status}`);
  console.log(`Succeeded: ${summary.succeededCount} | Failed: ${summary.failedCount} | Skipped: ${summary.skippedCount}`);
  console.log(`Time: ${elapsed}s`);
  console.log(`${'='.repeat(60)}\n`);

  if (summary.results) {
    for (const item of summary.results) {
      const topic =
        typeof item.input === 'object' && item.input !== null && 'topic' in item.input
          ? (item.input as { topic: string }).topic
          : JSON.stringify(item.input);

      console.log(`--- ${topic} ---`);

      if (item.error) {
        console.log(`  ERROR: ${item.error}`);
      }

      if (item.scores) {
        for (const score of item.scores) {
          const pct = ((score.score ?? 0) * 100).toFixed(0);
          console.log(`  ${score.scorerName}: ${pct}%${score.reason ? ` — ${score.reason}` : ''}`);
        }
      }
      console.log('');
    }

    // --- 4. Aggregate scores ---
    const scorerTotals: Record<string, { sum: number; count: number }> = {};

    for (const item of summary.results) {
      if (!item.scores) continue;
      for (const score of item.scores) {
        if (!scorerTotals[score.scorerName]) {
          scorerTotals[score.scorerName] = { sum: 0, count: 0 };
        }
        scorerTotals[score.scorerName].sum += score.score ?? 0;
        scorerTotals[score.scorerName].count += 1;
      }
    }

    console.log('--- AVERAGES ---');
    for (const [name, { sum, count }] of Object.entries(scorerTotals)) {
      console.log(`  ${name}: ${((sum / count) * 100).toFixed(0)}%`);
    }
    console.log('');
  }

  console.log(`Results saved to mastra.db. View in Studio: npm run dev → Datasets → Experiments`);
}

run().catch((err) => {
  console.error('Experiment failed:', err);
  process.exit(1);
});
