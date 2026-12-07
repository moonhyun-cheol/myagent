/** MCP tools/call timeout — direct command 는 10분+ 걸릴 수 있음. */
/** Default 1 hour; per-tool values and the env override live in the limits ledger. */
import { automatonToolTimeout } from '../runtime/limits-ledger.js';

export function resolveAutomatonToolTimeoutMs(toolId: string): number {
  return automatonToolTimeout(toolId);
}
