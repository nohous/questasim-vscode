// Wire protocol message types (adapter <-> QuestaSim Tcl bridge)

export interface BridgeResponse {
  id: number;
  type: "response";
  success: boolean;
  body: Record<string, string>;
}

export interface BridgeEvent {
  type: "event";
  event: string;
  body: Record<string, string>;
}

export type BridgeMessage = BridgeResponse | BridgeEvent;

// Breakpoint info returned from the bridge
export interface BridgeBreakpoint {
  verified: boolean;
  line: number;
}

// Stack frame from `where` command
export interface BridgeStackFrame {
  index: number;
  name: string;
  file: string;
  line: number;
}

// Variable/signal info from `find` + `examine` + `describe`
export interface BridgeVariable {
  name: string;
  value: string;
  type: string;
  hasChildren: boolean;
  path: string;
}

// Launch configuration
export interface LaunchConfig {
  toplevel: string;
  workDir: string;
  vsimPath: string;
  vsimArgs: string[];
  compileCommands: string[];
  port: number;
  stopOnEntry: boolean;
  doFileBeforeRun?: string;
  timeoutMs: number;
}

// Attach configuration
export interface AttachConfig {
  host: string;
  port: number;
  timeoutMs: number;
}

// Runtime events emitted by QuestaRuntime
export interface StoppedEventBody {
  reason: "breakpoint" | "step" | "pause" | "entry";
  file?: string;
  line?: number;
  hitBreakpointIds?: number[];
}

export interface OutputEventBody {
  category: "console" | "stderr" | "stdout";
  output: string;
}
