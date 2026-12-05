import type { RegressionForwarderChannel } from "./forwarder.ts";

export type Json = null | boolean | number | string | Json[] | JsonObject;
export type JsonObject = { [key: string]: Json };

export interface RestResponse {
  status: number;
  body: Json;
}

export interface RegressionClient {
  rest(
    method: string,
    path: string,
    body?: Json,
    token?: string,
  ): Promise<RestResponse>;
  instance(name: string): RegressionInstanceClient;
  restart(name: string, whileStopped?: () => Promise<Json>): Promise<Json>;
  forwarder(name: string): RegressionForwarderControl;
  sseClientId(name: string): string;
  waitForSseReconnect(name: string, previousClientId: string): Promise<string>;
  waitForSseFrame(
    name: string,
    clientId: string,
    expected: JsonObject,
  ): Promise<void>;
}

export interface RegressionForwarderControl {
  connect(channel: RegressionForwarderChannel): void;
  disconnect(channel: RegressionForwarderChannel): void;
  dropNextResponse(channel: RegressionForwarderChannel): void;
  pendingResponseDrops(channel: RegressionForwarderChannel): number;
  attemptedEntryIds(channel: RegressionForwarderChannel): string[];
  holdNextResponse(channel: RegressionForwarderChannel): Promise<void>;
  release(channel: RegressionForwarderChannel): void;
}

export interface RegressionInstanceClient {
  rest(
    method: string,
    path: string,
    body?: Json,
    token?: string,
  ): Promise<RestResponse>;
}

export interface RegressionContext extends RegressionClient {
  root: string;
  token: string;
  instances: Record<string, RegressionInstanceContext>;
}

export interface RegressionInstanceContext {
  root: string;
  origin: string;
  forwarders: Record<string, string>;
}

export interface RegressionInstanceSpec {
  mock: MockBehavior;
  extraConfig?: (
    instances: Record<string, RegressionInstanceContext>,
  ) => string[];
}

export interface McpAction {
  tool: string;
  arguments?: JsonObject;
}

export interface PromptBehavior {
  match: string;
  actions: Array<
    | { type: "reply"; text: string }
    | { type: "wait"; label: string }
    | { type: "permission"; title: string; command: string }
    | {
        type: "mcp";
        calls: McpAction[];
        capability?: "current" | "first" | "missing";
      }
    | { type: "fail"; message: string }
  >;
}

export interface MockBehavior {
  onNew?: { calls?: McpAction[] };
  prompts: PromptBehavior[];
}

export interface ScenarioStep<State> {
  name: string;
  ignoreSql?: boolean;
  projectSse?: (
    instanceName: string,
    sse: Array<{ taskId: string; events: Json[] }>,
  ) => Array<{ taskId: string; events: Json[] }>;
  action: (
    client: RegressionClient,
    state: State,
  ) => Promise<RestResponse | RestResponse[] | Json>;
}

export interface RegressionScenario<State> {
  mock: MockBehavior;
  instances?: Record<string, RegressionInstanceSpec>;
  forwarders?: Record<
    string,
    { target: string; postPath: string; watchPath: string }
  >;
  setup(context: RegressionContext): Promise<State> | State;
  steps: (client: RegressionClient, state: State) => ScenarioStep<State>[];
}

export function scenario<State>(
  definition: RegressionScenario<State>,
): RegressionScenario<State> {
  return definition;
}
