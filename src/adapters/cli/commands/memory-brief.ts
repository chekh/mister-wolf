import { Command } from 'commander';
import { scanProjectCached } from '../../../app/use-cases/scan-project.js';
import { projectTreeSignature } from '../../fs/heuristic-project-scanner.js';
import { openScanSnapshotCache } from '../../fs/scan-snapshot-cache.js';
import { generateAgentBrief } from '../../../app/use-cases/generate-agent-brief.js';
import { createCliContainer } from '../../../bootstrap/container.js';
import { JsonlMicroNoteDeliveryLog } from '../../../adapters/fs/jsonl-micro-note-delivery-log.js';
import { getWolfVersion } from '../../version.js';
import { withCliCall } from './with-cli-call.js';

export function memoryBriefCommand(): Command {
  return new Command('brief')
    .description('Generate the agent brief from the latest scan and memory')
    .option('--topic <query>', 'Include matching knowledge references')
    .action(
      withCliCall('brief', async ({ topic }: { topic?: string }) => {
        const { store, log, clock, idGen, scanner, fs, index, memoryRoot, knowledge, guidance } = createCliContainer(
          process.cwd()
        );
        // T013 → P105: инкрементальный скан; кэш персистный (.wolf/cache/scan-snapshot.json),
        // hit по сигнатуре дерева → ноль обходов и ноль записей в памяти
        const scanResult = await scanProjectCached(
          {
            store,
            log,
            clock,
            idGen,
            scanner,
            index,
            treeSignature: projectTreeSignature,
            snapshotCache: openScanSnapshotCache(process.cwd()),
          },
          process.cwd()
        );
        // 3.2.0 T-10/F-2 (REQ-09): the brief is the lead's route for project
        // knowledge — deliver addressed micro-notes under the same real context
        // as `wolf call`: project = the wolf memory root, version = the wolf
        // version (brief has no topic, so no target). 3.3.1 (REQ-331-2): the log
        // is the persistent JSONL journal (outside .wolf/cache); S-27 suppressions
        // are read from it, so a contradicted note stays out of the brief until
        // resolved.
        const brief = await generateAgentBrief(
          { store, fs, clock, noteLog: new JsonlMicroNoteDeliveryLog(process.cwd()) },
          process.cwd(),
          scanResult.snapshot,
          {
            guidance: (admission) => guidance(topic, undefined, admission),
            knowledgeReferences: topic ? (objects) => knowledge.briefReferences(topic, objects) : undefined,
            microNotes: { context: { projectId: memoryRoot, version: getWolfVersion() } },
          }
        );
        console.log(brief.content);
        console.error(`Brief saved to ${brief.path}`);
      })
    );
}
