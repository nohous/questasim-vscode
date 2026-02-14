import {
  DebugSession,
  InitializedEvent,
  StoppedEvent,
  TerminatedEvent,
  OutputEvent,
  Thread,
  StackFrame,
  Scope,
  Source,
  Variable,
} from "@vscode/debugadapter";
import { DebugProtocol } from "@vscode/debugprotocol";
import { QuestaRuntime } from "./questaRuntime";
import { VariableStore } from "./variableStore";
import { LaunchConfig, AttachConfig, StoppedEventBody } from "./types";

const THREAD_ID = 1;

// Scope reference bases to distinguish scope types from variable handles
const SCOPE_SIGNALS = 0x10000000;
const SCOPE_SIMULATION = 0x20000000;

export class QuestaDebugSession extends DebugSession {
  private runtime: QuestaRuntime;
  private variableStore = new VariableStore();
  private currentTopInstance = "";

  // Track breakpoints per source file for diffing
  private breakpointsByFile = new Map<string, number[]>();

  // Last known stop location (from stopped event body)
  private lastStopFile = "";
  private lastStopLine = 0;

  constructor(extensionPath: string) {
    super();

    this.setDebuggerLinesStartAt1(true);
    this.setDebuggerColumnsStartAt1(true);

    this.runtime = new QuestaRuntime(extensionPath);

    this.runtime.on("stopped", (body: StoppedEventBody) => {
      this.variableStore.reset();
      if (body.file) this.lastStopFile = body.file;
      if (body.line) this.lastStopLine = body.line;
      const evt = new StoppedEvent(body.reason, THREAD_ID);
      this.sendEvent(evt);
    });

    this.runtime.on("terminated", () => {
      this.sendEvent(new TerminatedEvent());
    });

    this.runtime.on("output", ({ category, output }) => {
      this.sendEvent(new OutputEvent(output, category));
    });
  }

  // -----------------------------------------------------------------
  // Initialize
  // -----------------------------------------------------------------

  protected initializeRequest(
    response: DebugProtocol.InitializeResponse,
    _args: DebugProtocol.InitializeRequestArguments
  ): void {
    response.body = response.body || {};
    response.body.supportsConfigurationDoneRequest = true;
    response.body.supportsEvaluateForHovers = true;
    response.body.supportsStepBack = false;
    response.body.supportsSetVariable = false;
    response.body.supportsRestartFrame = false;
    response.body.supportsGotoTargetsRequest = false;
    response.body.supportsStepInTargetsRequest = false;
    response.body.supportsCompletionsRequest = false;
    response.body.supportsCancelRequest = false;
    response.body.supportsTerminateRequest = true;
    response.body.supportsDelayedStackTraceLoading = false;

    this.sendResponse(response);
    // Don't send InitializedEvent here — wait until attach/launch connects
    // so VS Code sends breakpoints AFTER we have a connection to forward them.
  }

  // -----------------------------------------------------------------
  // Launch / Attach
  // -----------------------------------------------------------------

  protected async launchRequest(
    response: DebugProtocol.LaunchResponse,
    args: DebugProtocol.LaunchRequestArguments
  ): Promise<void> {
    const config: LaunchConfig = {
      toplevel: (args as any).toplevel,
      workDir: (args as any).workDir || ".",
      vsimPath: (args as any).vsimPath || "vsim",
      vsimArgs: (args as any).vsimArgs || ["-voptargs=+acc"],
      compileCommands: (args as any).compileCommands || [],
      port: (args as any).port || 5100,
      stopOnEntry: (args as any).stopOnEntry ?? true,
      doFileBeforeRun: (args as any).doFileBeforeRun,
      timeoutMs: (args as any).timeoutMs || 10000,
    };

    try {
      await this.runtime.launch(config);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendErrorResponse(response, 1, msg);
      return;
    }

    this.sendResponse(response);
    // Now connected — tell VS Code to send breakpoints
    this.sendEvent(new InitializedEvent());
  }

  protected async attachRequest(
    response: DebugProtocol.AttachResponse,
    args: DebugProtocol.AttachRequestArguments
  ): Promise<void> {
    const config: AttachConfig = {
      host: (args as any).host || "localhost",
      port: (args as any).port || 5100,
      timeoutMs: (args as any).timeoutMs || 5000,
    };

    try {
      await this.runtime.attach(config);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendErrorResponse(response, 1, msg);
      return;
    }

    this.sendResponse(response);
    // Now connected — tell VS Code to send breakpoints
    this.sendEvent(new InitializedEvent());
  }

  protected configurationDoneRequest(
    response: DebugProtocol.ConfigurationDoneResponse,
    _args: DebugProtocol.ConfigurationDoneArguments
  ): void {
    this.sendResponse(response);
    // All breakpoints are now set — signal paused state
    this.sendEvent(new StoppedEvent("entry", THREAD_ID));
  }

  // -----------------------------------------------------------------
  // Breakpoints
  // -----------------------------------------------------------------

  protected async setBreakPointsRequest(
    response: DebugProtocol.SetBreakpointsResponse,
    args: DebugProtocol.SetBreakpointsArguments
  ): Promise<void> {
    const source = args.source;
    const filePath = source.path || "";
    const requestedLines = (args.breakpoints || []).map((bp) => bp.line);

    // Remove old breakpoints for this file that are no longer requested
    const oldLines = this.breakpointsByFile.get(filePath) || [];
    const toRemove = oldLines.filter((l) => !requestedLines.includes(l));
    if (toRemove.length > 0 && this.runtime.connected) {
      await this.runtime.removeBreakpoints(filePath, toRemove);
    }

    // Set new breakpoints
    let results: Array<{ verified: boolean; line: number }> = [];
    if (requestedLines.length > 0 && this.runtime.connected) {
      results = await this.runtime.setBreakpoints(filePath, requestedLines);
    } else {
      results = requestedLines.map((line) => ({ verified: false, line }));
    }

    this.breakpointsByFile.set(filePath, requestedLines);

    response.body = {
      breakpoints: results.map((r) => ({
        verified: r.verified,
        line: r.line,
        source: new Source(
          source.name || filePath.split("/").pop() || "",
          filePath
        ),
      })),
    };
    this.sendResponse(response);
  }

  // -----------------------------------------------------------------
  // Threads
  // -----------------------------------------------------------------

  protected threadsRequest(response: DebugProtocol.ThreadsResponse): void {
    response.body = {
      threads: [new Thread(THREAD_ID, "Simulation")],
    };
    this.sendResponse(response);
  }

  // -----------------------------------------------------------------
  // Stack Trace
  // -----------------------------------------------------------------

  protected async stackTraceRequest(
    response: DebugProtocol.StackTraceResponse,
    args: DebugProtocol.StackTraceArguments
  ): Promise<void> {
    if (!this.runtime.connected) {
      response.body = { stackFrames: [], totalFrames: 0 };
      this.sendResponse(response);
      return;
    }

    let frames = await this.runtime.getStackTrace();

    // Fallback: if the bridge returned no frames, construct a synthetic one
    // from the last stopped event
    if (frames.length === 0 && this.lastStopFile) {
      frames = [
        {
          index: 0,
          name: this.lastStopFile,
          file: this.lastStopFile,
          line: this.lastStopLine,
        },
      ];
    }

    // Remember the top instance for scopes — use module path for signal lookup
    if (frames.length > 0 && frames[0].name) {
      // If name looks like a module (e.g. "tb_top"), form QuestaSim path
      const name = frames[0].name;
      if (!name.startsWith("/")) {
        this.currentTopInstance = `/${name}`;
      } else {
        this.currentTopInstance = name;
      }
    }

    const stackFrames: StackFrame[] = frames.map((f) => {
      const src = f.file
        ? new Source(f.file.split("/").pop() || f.file, f.file)
        : undefined;
      return new StackFrame(f.index, f.name, src, f.line);
    });

    const startFrame = args.startFrame || 0;
    const levels = args.levels || stackFrames.length;

    response.body = {
      stackFrames: stackFrames.slice(startFrame, startFrame + levels),
      totalFrames: stackFrames.length,
    };
    this.sendResponse(response);
  }

  // -----------------------------------------------------------------
  // Scopes
  // -----------------------------------------------------------------

  protected scopesRequest(
    response: DebugProtocol.ScopesResponse,
    _args: DebugProtocol.ScopesArguments
  ): void {
    const scopes: Scope[] = [
      new Scope("Signals", SCOPE_SIGNALS, false),
      new Scope("Simulation", SCOPE_SIMULATION, true),
    ];
    response.body = { scopes };
    this.sendResponse(response);
  }

  // -----------------------------------------------------------------
  // Variables
  // -----------------------------------------------------------------

  protected async variablesRequest(
    response: DebugProtocol.VariablesResponse,
    args: DebugProtocol.VariablesArguments
  ): Promise<void> {
    const ref = args.variablesReference;
    let variables: Variable[] = [];

    if (!this.runtime.connected) {
      response.body = { variables };
      this.sendResponse(response);
      return;
    }

    if (ref === SCOPE_SIMULATION) {
      // Simulation info: current time, status
      try {
        const status = await this.runtime.getStatus();
        variables.push(new Variable("$now", status.time, 0));
        variables.push(new Variable("state", status.state, 0));
      } catch {
        variables.push(new Variable("$now", "???", 0));
      }
    } else if (ref === SCOPE_SIGNALS) {
      // Top-level signals in the current instance
      const path = this.currentTopInstance || "/";
      variables = await this.fetchVariables(path);
    } else {
      // Expanded compound variable — resolve handle to path
      const path = this.variableStore.getPath(ref);
      if (path) {
        variables = await this.fetchVariables(path);
      }
    }

    response.body = { variables };
    this.sendResponse(response);
  }

  private async fetchVariables(path: string): Promise<Variable[]> {
    const bridgeVars = await this.runtime.getVariables(path);
    return bridgeVars.map((v) => {
      let varRef = 0;
      if (v.hasChildren) {
        varRef = this.variableStore.getHandle(v.path);
      }
      const variable = new Variable(v.name, v.value, varRef);
      (variable as any).type = v.type;
      return variable;
    });
  }

  // -----------------------------------------------------------------
  // Evaluate (hover & watch)
  // -----------------------------------------------------------------

  protected async evaluateRequest(
    response: DebugProtocol.EvaluateResponse,
    args: DebugProtocol.EvaluateArguments
  ): Promise<void> {
    if (!this.runtime.connected) {
      this.sendErrorResponse(response, 1, "Not connected");
      return;
    }

    try {
      const result = await this.runtime.evaluate(args.expression);
      response.body = {
        result,
        variablesReference: 0,
      };
      this.sendResponse(response);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendErrorResponse(response, 1, msg);
    }
  }

  // -----------------------------------------------------------------
  // Execution control
  // -----------------------------------------------------------------

  protected async continueRequest(
    response: DebugProtocol.ContinueResponse,
    _args: DebugProtocol.ContinueArguments
  ): Promise<void> {
    this.variableStore.reset();
    try {
      await this.runtime.continue_();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendErrorResponse(response, 1, msg);
      return;
    }
    response.body = { allThreadsContinued: true };
    this.sendResponse(response);
  }

  protected async nextRequest(
    response: DebugProtocol.NextResponse,
    _args: DebugProtocol.NextArguments
  ): Promise<void> {
    this.variableStore.reset();
    try {
      await this.runtime.stepOver();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendErrorResponse(response, 1, msg);
      return;
    }
    this.sendResponse(response);
  }

  protected async stepInRequest(
    response: DebugProtocol.StepInResponse,
    _args: DebugProtocol.StepInArguments
  ): Promise<void> {
    this.variableStore.reset();
    try {
      await this.runtime.stepIn();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendErrorResponse(response, 1, msg);
      return;
    }
    this.sendResponse(response);
  }

  protected async stepOutRequest(
    response: DebugProtocol.StepOutResponse,
    _args: DebugProtocol.StepOutArguments
  ): Promise<void> {
    this.variableStore.reset();
    try {
      await this.runtime.stepOut();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendErrorResponse(response, 1, msg);
      return;
    }
    this.sendResponse(response);
  }

  protected pauseRequest(
    response: DebugProtocol.PauseResponse,
    _args: DebugProtocol.PauseArguments
  ): void {
    this.runtime.pause();
    this.sendResponse(response);
  }

  // -----------------------------------------------------------------
  // Disconnect / Terminate
  // -----------------------------------------------------------------

  protected disconnectRequest(
    response: DebugProtocol.DisconnectResponse,
    _args: DebugProtocol.DisconnectArguments
  ): void {
    this.runtime.disconnect();
    this.sendResponse(response);
  }

  protected terminateRequest(
    response: DebugProtocol.TerminateResponse,
    _args: DebugProtocol.TerminateArguments
  ): void {
    this.runtime.disconnect();
    this.sendResponse(response);
  }
}
