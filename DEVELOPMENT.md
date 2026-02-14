# Development Guide

## Architecture

```
VS Code  ←DAP→  debugAdapter.ts  ←→  questaRuntime.ts  ←TCP→  questa_bridge.tcl  ←→  QuestaSim
```

| Layer | File | Runs in | Role |
|-------|------|---------|------|
| DAP session | `src/debugAdapter.ts` | VS Code extension host | Translates DAP protocol ↔ runtime calls |
| Runtime | `src/questaRuntime.ts` | VS Code extension host | Socket client, process management |
| Wire protocol | `src/tclProtocol.ts` | VS Code extension host | Length-prefixed Tcl dict messages |
| Bridge | `tcl/questa_bridge.tcl` | QuestaSim Tcl interpreter | Socket server, runs sim commands |

## Quick Start (Dev)

```bash
npm install
npm run compile        # type-check + bundle
# F5 in VS Code → Extension Development Host
```

In a separate terminal:
```bash
cd test/fixtures
vlog -sv tb_top.sv     # or tb_class.sv
vsim -voptargs=+acc work.tb_top -c -do "do ../../tcl/questa_bridge.tcl 5100"
```

In the Extension Development Host: open `test/fixtures`, Run & Debug → "Attach to QuestaSim".

## Wire Protocol

Messages are **length-prefixed Tcl dict strings** over TCP. No JSON — QuestaSim's Tcl interpreter IS the serializer.

```
[4 bytes: big-endian uint32 payload length][payload: UTF-8 Tcl dict string]
```

### Request (TypeScript → Tcl)
```tcl
id 1 type request command get_status args {}
```

### Response (Tcl → TypeScript)
```tcl
id 1 type response success 1 body {state ready time {100 ns}}
```

### Event (Tcl → TypeScript, no request ID)
```tcl
type event event stopped body {reason breakpoint file tb_top.sv line 16}
```

## How to: Add a New Bridge Command

End-to-end example: adding a `get_sim_time` command.

### Step 1: Tcl bridge — add the command handler

In `tcl/questa_bridge.tcl`, add the proc inside `namespace eval ::qbridge`:

```tcl
proc cmd_get_sim_time {} {
    set time ""
    catch {set time [now]}
    return [dict create time $time]
}
```

Register it in `process_message`'s switch:

```tcl
switch -- $cmd {
    ...
    get_sim_time      { set result [cmd_get_sim_time] }
    ...
}
```

**Blocking commands** (run, step) are special — they send the response BEFORE calling the sim command, because the command blocks the Tcl event loop:

```tcl
switch -- $cmd {
    continue - step_in - step_over - step_out {
        send_response $id 1 {}
        cmd_$cmd          ;# blocks until sim stops
        return            ;# after_sim_command sends the event
    }
}
```

Non-blocking commands (examine, describe, find, etc.) return a result dict that gets sent as the response body.

### Step 2: Runtime — add the TypeScript method

In `src/questaRuntime.ts`:

```typescript
async getSimTime(): Promise<string> {
    const resp = await this.protocol.sendRequest("get_sim_time", {});
    if (!resp.success) return "???";
    return String(resp.body.time ?? "???");
}
```

`sendRequest` handles serialization, framing, and response correlation automatically. The `resp.body` is already a parsed Tcl dict (key-value object).

### Step 3: Debug adapter — expose via DAP

In `src/debugAdapter.ts`, call the runtime method from the appropriate DAP handler. For example, to show sim time in the Variables panel (already done for the Simulation scope):

```typescript
if (ref === SCOPE_SIMULATION) {
    const time = await this.runtime.getSimTime();
    variables.push(new Variable("$now", time, 0));
}
```

Or to expose it via the Debug Console (evaluate):

```typescript
protected async evaluateRequest(response, args) {
    if (args.expression === "$time") {
        const time = await this.runtime.getSimTime();
        response.body = { result: time, variablesReference: 0 };
        this.sendResponse(response);
        return;
    }
    // ... existing evaluate logic
}
```

### Step 4: Rebuild and test

```bash
npm run compile   # rebuilds dist/extension.js
```

The Tcl script doesn't need rebuilding — just restart vsim with `do questa_bridge.tcl`.

## How to: Add a DAP Feature

### Example: Support "Set Variable" (editing signal values)

1. **Declare capability** in `debugAdapter.ts` → `initializeRequest`:
   ```typescript
   response.body.supportsSetVariable = true;
   ```

2. **Add the DAP handler**:
   ```typescript
   protected async setVariableRequest(
       response: DebugProtocol.SetVariableResponse,
       args: DebugProtocol.SetVariableArguments
   ): Promise<void> {
       const path = this.variableStore.getPath(args.variablesReference);
       // ... call runtime to force signal value
   }
   ```

3. **Add bridge command** (`cmd_force_signal` → calls QuestaSim's `force` command)

4. **Add runtime method** (`forceSignal(path, value)`)

## QuestaSim Tcl Gotchas

These are hard-won lessons. Read before touching the bridge script.

| Gotcha | Details |
|--------|---------|
| `namespace code` is broken | Returns strings with `--` that poison commands like `socket -server`. Use fully-qualified proc names (`::qbridge::on_accept`). |
| `onbreak` is macro-only | Only works inside `.do` file execution, not as a persistent callback. We detect stops when `run`/`step` returns instead. |
| `where` shows CWD, not stack | Returns current directory + project path. We parse the transcript file for stop location. |
| `after idle` never fires during `vwait` | Blocking `run`/`step` prevents `after idle` scripts from executing. Send the response first, then call the blocking command. |
| `find signals` misses class objects | Use `examine -name $path/*` to discover all variables (signals + class handles). |
| `find instances /*` returns junk | Includes `/std`, `/#vsim_capacity#`, `*_sv_unit`. Filter these in `cmd_get_toplevel`. |
| `+acc` required | Without `-voptargs=+acc`, signals are optimized away. `examine` and `find signals` return nothing. |
| `info script` is useless | Returns `/mtitcl/vsim`, not the actual script path. Can't resolve relative paths from it. |
| `do` script args | Passed as `$1`, `$2`, etc. — NOT via `argc`/`argv`. Check `[info exists 1]`. |
| Glob character classes broken | `string match {[chars]}` doesn't work. Use explicit `eq` checks instead. |
| Breakpoint paths | QuestaSim's `bp` command needs just the filename, not full paths. Use `file tail`. |
| `describe` on classes | Returns full class definition with members and methods. Parse with `parse_class_members` (skip `function`/`task` lines). |
| `describe` on signals | Returns just `Register [7:0]` or `Register` — much simpler than expected. |
| `runStatus` values | Returns `ready` or `break` when sim is stopped. Other values mean terminated. |
| Transcript is source of truth | Stop location comes from parsing `Stopped at <file> line <N>` in the transcript file. Must match LAST occurrence. |

## Variable Discovery Cheat Sheet

| What | Command | Notes |
|------|---------|-------|
| All variables in scope | `examine -name $path/*` | Finds signals + class objects + ints |
| Sub-instances | `find instances $path/*` | Module hierarchy |
| Signal type | `describe $path` | `Register [7:0]`, `Net`, `int` |
| Class structure | `describe $path` | Full class def with members |
| Class member value | `examine $path.member` | Dot notation |
| Signal value | `examine $path` | Returns e.g. `8'hab` |
| Top-level instances | `find instances /*` | Filter system junk |

## Key State

### Debug Adapter (`debugAdapter.ts`)
- `breakpointsByFile: Map<string, number[]>` — tracks BP lines per file for diffing
- `currentTopInstance: string` — root path for Signals scope (e.g. `/tb_top`)
- `lastStopFile / lastStopLine` — fallback for stack trace
- `variableStore` — numeric handle ↔ QuestaSim path mapping

### Variable References
- `0x10000000` (`SCOPE_SIGNALS`) — top-level signals scope
- `0x20000000` (`SCOPE_SIMULATION`) — sim time/status
- Other values — expandable compound variable handles from `variableStore`

### DAP Lifecycle
```
initializeRequest → capabilities (NO InitializedEvent)
    ↓
attach/launch → connect to bridge
    ↓
InitializedEvent → VS Code sends setBreakpoints
    ↓
configurationDoneRequest → StoppedEvent("entry")
    ↓
User clicks Continue → bridge calls run -all → blocks
    ↓
Breakpoint hit → run returns → bridge reads transcript → stopped event
    ↓
VS Code asks for stackTrace, variables → bridge responds
```

### Blocking Command Flow (continue/step)
```
1. TypeScript sends "continue" request
2. Bridge receives, sends response immediately (ack)
3. Bridge calls `run -all` (BLOCKS)
4. Simulation runs... hits breakpoint
5. `run -all` returns
6. `after_sim_command` reads transcript, checks runStatus
7. Sends "stopped" or "terminated" event
8. TypeScript receives event, notifies VS Code
```

## File Reference

| File | Lines | Purpose |
|------|-------|---------|
| `src/extension.ts` | ~30 | Activation, registers debug adapter factory |
| `src/debugAdapter.ts` | ~420 | DAP protocol handler (all request/response) |
| `src/questaRuntime.ts` | ~300 | Socket client, process lifecycle, bridge commands |
| `src/tclProtocol.ts` | ~320 | Tcl list/dict parser, wire protocol, connection |
| `src/types.ts` | ~75 | TypeScript interfaces |
| `src/configProvider.ts` | ~75 | Debug configuration defaults |
| `src/variableStore.ts` | ~35 | Handle ↔ path bidirectional map |
| `tcl/questa_bridge.tcl` | ~370 | Socket server, command handlers, sim interaction |
| `package.json` | | Extension manifest, contributes debuggers/breakpoints/languages |
