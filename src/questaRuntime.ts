import { ChildProcess, spawn, execSync } from "child_process";
import { EventEmitter } from "events";
import * as path from "path";
import { QuestaProtocol, parseTclList, parseTclDict } from "./tclProtocol";
import {
  LaunchConfig,
  AttachConfig,
  BridgeEvent,
  BridgeStackFrame,
  BridgeVariable,
  BridgeBreakpoint,
  StoppedEventBody,
  OutputEventBody,
} from "./types";

export interface QuestaRuntime {
  on(event: "stopped", listener: (body: StoppedEventBody) => void): this;
  on(event: "continued", listener: () => void): this;
  on(event: "terminated", listener: () => void): this;
  on(event: "output", listener: (body: OutputEventBody) => void): this;
  on(event: "connected", listener: () => void): this;
}

export class QuestaRuntime extends EventEmitter {
  private protocol = new QuestaProtocol();
  private vsimProcess: ChildProcess | undefined;
  private extensionPath: string;
  private launchMode = false;

  constructor(extensionPath: string) {
    super();
    this.extensionPath = extensionPath;

    this.protocol.on("bridgeEvent", (evt: BridgeEvent) => {
      this.handleBridgeEvent(evt);
    });
    this.protocol.on("close", () => {
      this.emit("terminated");
    });
  }

  get connected(): boolean {
    return this.protocol.connected;
  }

  // -------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------

  async attach(config: AttachConfig): Promise<void> {
    this.launchMode = false;
    await this.protocol.connect(config.host, config.port, config.timeoutMs);
  }

  async launch(config: LaunchConfig): Promise<void> {
    this.launchMode = true;

    // Run compile commands sequentially
    if (config.compileCommands.length > 0) {
      for (const cmd of config.compileCommands) {
        this.emit("output", {
          category: "console",
          output: `> ${cmd}\n`,
        } as OutputEventBody);
        try {
          const result = execSync(cmd, {
            cwd: config.workDir,
            encoding: "utf8",
            timeout: 60000,
          });
          if (result) {
            this.emit("output", {
              category: "stdout",
              output: result,
            } as OutputEventBody);
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Compile command failed: ${cmd}\n${msg}`);
        }
      }
    }

    // Build vsim command
    const tclScript = path.join(
      this.extensionPath,
      "tcl",
      "questa_bridge.tcl"
    );
    const doCommands: string[] = [];
    if (config.doFileBeforeRun) {
      doCommands.push(`do ${config.doFileBeforeRun}`);
    }
    doCommands.push(`do ${tclScript} ${config.port}`);

    const args = [
      "-c",
      config.toplevel,
      ...config.vsimArgs,
      "-do",
      doCommands.join("; "),
    ];

    this.emit("output", {
      category: "console",
      output: `> ${config.vsimPath} ${args.join(" ")}\n`,
    } as OutputEventBody);

    // Spawn vsim
    this.vsimProcess = spawn(config.vsimPath, args, {
      cwd: config.workDir,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.vsimProcess.stdout?.on("data", (data: Buffer) => {
      this.emit("output", {
        category: "stdout",
        output: data.toString(),
      } as OutputEventBody);
    });

    this.vsimProcess.stderr?.on("data", (data: Buffer) => {
      this.emit("output", {
        category: "stderr",
        output: data.toString(),
      } as OutputEventBody);
    });

    this.vsimProcess.on("exit", (code) => {
      this.emit("output", {
        category: "console",
        output: `vsim exited with code ${code}\n`,
      } as OutputEventBody);
      this.vsimProcess = undefined;
      this.emit("terminated");
    });

    // Connect to the bridge socket (with retry)
    await this.protocol.connect("localhost", config.port, config.timeoutMs);
  }

  disconnect(): void {
    this.protocol.disconnect();
    if (this.vsimProcess) {
      this.vsimProcess.kill("SIGTERM");
      this.vsimProcess = undefined;
    }
  }

  // -------------------------------------------------------------------
  // Breakpoints
  // -------------------------------------------------------------------

  async setBreakpoints(
    file: string,
    lines: number[]
  ): Promise<BridgeBreakpoint[]> {
    const results: BridgeBreakpoint[] = [];
    for (const line of lines) {
      const resp = await this.protocol.sendRequest("set_breakpoint", {
        file,
        line,
      });
      if (resp.success) {
        results.push({
          verified: resp.body.verified === "1",
          line: parseInt(resp.body.line, 10) || line,
        });
      } else {
        results.push({ verified: false, line });
      }
    }
    return results;
  }

  async removeBreakpoints(file: string, lines: number[]): Promise<void> {
    for (const line of lines) {
      await this.protocol.sendRequest("remove_breakpoint", { file, line });
    }
  }

  // -------------------------------------------------------------------
  // Execution control
  // -------------------------------------------------------------------

  async continue_(): Promise<void> {
    await this.protocol.sendRequest("continue", {});
  }

  async stepOver(): Promise<void> {
    await this.protocol.sendRequest("step_over", {});
  }

  async stepIn(): Promise<void> {
    await this.protocol.sendRequest("step_in", {});
  }

  async stepOut(): Promise<void> {
    await this.protocol.sendRequest("step_out", {});
  }

  pause(): void {
    if (this.launchMode && this.vsimProcess?.pid) {
      // Send SIGINT to interrupt running simulation
      process.kill(this.vsimProcess.pid, "SIGINT");
    } else {
      // In attach mode, try the pause command (may not work if run is blocking)
      this.protocol
        .sendRequest("pause", {})
        .catch(() => {});
    }
  }

  // -------------------------------------------------------------------
  // State inspection
  // -------------------------------------------------------------------

  async getStackTrace(): Promise<BridgeStackFrame[]> {
    const resp = await this.protocol.sendRequest("get_stacktrace", {});
    if (!resp.success || !resp.body.frames) return [];
    // frames is a Tcl list of dicts
    const frameStrs = parseTclList(resp.body.frames);
    return frameStrs.map((fs) => {
      const d = parseTclDict(fs);
      return {
        index: parseInt(d.index, 10) || 0,
        name: d.name || "",
        file: d.file || "",
        line: parseInt(d.line, 10) || 0,
      };
    });
  }

  async getVariables(path: string): Promise<BridgeVariable[]> {
    const resp = await this.protocol.sendRequest("get_variables", { path });
    if (!resp.success || !resp.body.variables) return [];
    // variables is a Tcl list of dicts
    const varStrs = parseTclList(resp.body.variables);
    return varStrs.map((vs) => {
      const d = parseTclDict(vs);
      return {
        name: d.name || "",
        value: d.value || "",
        type: d.type || "unknown",
        hasChildren: d.hasChildren === "1" || d.hasChildren === "true",
        path: d.path || "",
      };
    });
  }

  async examine(path: string, radix?: string): Promise<string> {
    const args: Record<string, unknown> = { path };
    if (radix) args.radix = radix;
    const resp = await this.protocol.sendRequest("examine_signal", args);
    if (!resp.success) return "???";
    return String(resp.body.value ?? "???");
  }

  async evaluate(expression: string): Promise<string> {
    const resp = await this.protocol.sendRequest("evaluate", { expression });
    if (!resp.success) {
      throw new Error(String(resp.body.error ?? "Evaluation failed"));
    }
    return String(resp.body.result ?? "");
  }

  async getToplevel(): Promise<string> {
    const resp = await this.protocol.sendRequest("get_toplevel", {});
    if (resp.success && resp.body.toplevel) {
      const instances = parseTclList(String(resp.body.toplevel));
      if (instances.length > 0) return instances[0];
    }
    return "/";
  }

  async getStatus(): Promise<{ state: string; time: string }> {
    const resp = await this.protocol.sendRequest("get_status", {});
    return {
      state: String(resp.body.state ?? "unknown"),
      time: String(resp.body.time ?? ""),
    };
  }

  // -------------------------------------------------------------------
  // Bridge event handling
  // -------------------------------------------------------------------

  private handleBridgeEvent(evt: BridgeEvent): void {
    switch (evt.event) {
      case "stopped":
        this.emit("stopped", {
          reason: String(evt.body.reason ?? "breakpoint"),
          file: evt.body.file ? String(evt.body.file) : undefined,
          line: evt.body.line ? Number(evt.body.line) : undefined,
        } as StoppedEventBody);
        break;
      case "terminated":
        this.emit("terminated");
        break;
      case "connected":
        this.emit("connected");
        break;
      default:
        break;
    }
  }
}
