import { recordCallMetrics } from '../../sqlite/call-metrics.js';

export function withCliCall<TArgs extends unknown[]>(
  command: string,
  action: (...args: TArgs) => Promise<unknown>,
  baseDir?: string
): (...args: TArgs) => Promise<void> {
  return async (...args: TArgs) => {
    const startedAt = performance.now();
    let outcome: 'ok' | 'error' = 'ok';
    try {
      await action(...args);
    } catch (error) {
      outcome = 'error';
      throw error;
    } finally {
      recordCallMetrics(baseDir ?? process.cwd(), 'cli', command, outcome, performance.now() - startedAt);
    }
  };
}
