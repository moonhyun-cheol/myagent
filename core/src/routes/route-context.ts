// Shared request context for the route-group modules (N5).
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiContext } from '../http/api-context.js';

/** Returned by a route group that did not answer the request; dispatch tries the next group. */
export const NEXT_ROUTE: unique symbol = Symbol('next-route');

/** void = the group answered (or threw); NEXT_ROUTE = not this group. */
export type RouteOutcome = void | typeof NEXT_ROUTE;

export interface RouteContext {
  ctx: ApiContext;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  /** Filesystem root for this request: the conversation's project tree, else the PC default. */
  workspaceRootForRequest: () => string | null;
}

export type RouteHandler = (rc: RouteContext) => Promise<RouteOutcome>;
