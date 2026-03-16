/**
 * Seed script: creates the evaluation dataset in the local SQLite DB.
 * Run once with `npm run seed`. Dataset appears in Studio's Experiments tab.
 *
 * Each item has:
 *   - input: the topic string fed to the workflow
 *   - groundTruth: expectations the scorer can compare against
 */

import { mastra } from '../mastra';
import { z } from 'zod';

async function seedDataset() {
  console.log('Creating dataset...');

  const dataset = await mastra.datasets.create({
    name: 'News Reporter Evaluation Set',
    description: '5 diverse topics for evaluating report quality across different news domains',
    inputSchema: z.object({
      topic: z.string(),
    }),
    groundTruthSchema: z.object({
      expectedMinSources: z.number(),
      expectedKeyTerms: z.array(z.string()),
    }),
  });

  console.log(`Dataset created: ${dataset.id}`);

  await dataset.addItems({
    items: [
      {
        input: { topic: 'AI regulation' },
        groundTruth: {
          expectedMinSources: 4,
          expectedKeyTerms: ['EU AI Act', 'regulation', 'safety'],
        },
      },
      {
        input: { topic: 'climate tech startups' },
        groundTruth: {
          expectedMinSources: 3,
          expectedKeyTerms: ['funding', 'carbon', 'renewable'],
        },
      },
      {
        input: { topic: 'quantum computing breakthroughs' },
        groundTruth: {
          expectedMinSources: 3,
          expectedKeyTerms: ['qubit', 'error correction', 'quantum'],
        },
      },
      {
        input: { topic: 'US economic policy' },
        groundTruth: {
          expectedMinSources: 4,
          expectedKeyTerms: ['Fed', 'interest rates', 'inflation'],
        },
      },
      {
        input: { topic: 'open source AI models' },
        groundTruth: {
          expectedMinSources: 3,
          expectedKeyTerms: ['Llama', 'open source', 'model'],
        },
      },
    ],
  });

  console.log('5 items added to dataset.');
  console.log('Done. Run experiments in Studio to evaluate report quality.');
}

seedDataset().catch(console.error);
