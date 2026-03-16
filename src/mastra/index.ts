import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { join } from 'path';

import { newsReporterAgent, storyWriterAgent } from './agents';
import {
  reportQualityScorer,
  sourceQualityScorer,
  writingDepthScorer,
  freshnessPegScorer,
} from './evals';
import { reportWorkflow } from './workflows';

// Resolve DB path so it works from both `mastra dev` (CWD = src/mastra/public/)
// and seed/experiment scripts (CWD = project root). Both land on the same file.
const cwd = process.cwd();
const isStudio = cwd.endsWith('src/mastra/public');
const dbPath = isStudio
  ? join(cwd, 'mastra.db')
  : join(cwd, 'src', 'mastra', 'public', 'mastra.db');

// Entry point for `mastra dev`. Everything registered here shows up in Studio.
// Keys in each record become the IDs used by mastra.getAgent(), getWorkflow(), etc.
export const mastra = new Mastra({
  agents: { newsReporterAgent, storyWriterAgent },
  workflows: { reportWorkflow },
  scorers: {
    reportQuality: reportQualityScorer,
    sourceQuality: sourceQualityScorer,
    writingDepth: writingDepthScorer,
    freshnessPeg: freshnessPegScorer,
  },
  // LibSQLStore required for datasets and experiments
  storage: new LibSQLStore({
    id: 'news-reporter-storage',
    url: `file:${dbPath}`,
  }),
});
