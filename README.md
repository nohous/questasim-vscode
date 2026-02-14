# QuestaSim Debugger for VS Code

Debug SystemVerilog (and Verilog/VHDL) designs in QuestaSim directly from VS Code using the Debug Adapter Protocol.

## Features

- **Breakpoints** in `.sv`, `.svh`, `.v`, `.vh` files
- **Step Over / Step In / Step Out / Continue** execution control
- **Signal inspection** in the Variables panel (values, types, bit widths)
- **Evaluate expressions** via the Debug Console and hover
- **Simulation status** (current time, run state)
- **Attach mode** connect to a running QuestaSim instance
- **Launch mode** start vsim with compilation commands

## Requirements

- QuestaSim (or ModelSim) with Tcl socket support
- Designs must be compiled with **`-voptargs=+acc`** for signal visibility

## Quick Start (Attach Mode)

1. Compile your design and start vsim:

   ```bash
   cd /path/to/your/project
   vlog -sv your_design.sv your_tb.sv
   vsim -voptargs=+acc work.tb_top -c \
     -do "do /path/to/questa-vscode/tcl/questa_bridge.tcl 5100"
   ```

2. In VS Code, create `.vscode/launch.json`:

   ```json
   {
     "version": "0.2.0",
     "configurations": [
       {
         "name": "Attach to QuestaSim",
         "type": "questasim",
         "request": "attach",
         "host": "localhost",
         "port": 5100
       }
     ]
   }
   ```

3. Set breakpoints in your source files, then press **F5** to attach.
4. Click **Continue** (F5) to start the simulation. It will stop at your breakpoints.

## Quick Start (Launch Mode)

Launch mode starts vsim automatically:

```json
{
  "name": "Launch QuestaSim",
  "type": "questasim",
  "request": "launch",
  "toplevel": "work.tb_top",
  "workDir": "${workspaceFolder}",
  "vsimPath": "/path/to/vsim",
  "vsimArgs": ["-voptargs=+acc"],
  "compileCommands": [
    "vlog -sv *.sv"
  ],
  "port": 5100,
  "stopOnEntry": true
}
```

## Configuration Reference

### Attach

| Property    | Type   | Default       | Description                          |
|-------------|--------|---------------|--------------------------------------|
| `host`      | string | `"localhost"` | Hostname of QuestaSim instance       |
| `port`      | number | `5100`        | TCP port of the Tcl bridge           |
| `timeoutMs` | number | `5000`        | Connection timeout in milliseconds   |

### Launch

| Property          | Type     | Default            | Description                                |
|-------------------|----------|--------------------|--------------------------------------------|
| `toplevel`        | string   | *(required)*       | Top-level module (e.g. `work.tb_top`)      |
| `workDir`         | string   | `"${workspaceFolder}"` | Working directory                     |
| `vsimPath`        | string   | `"vsim"`           | Path to vsim executable                    |
| `vsimArgs`        | string[] | `["-voptargs=+acc"]` | Additional vsim arguments               |
| `compileCommands` | string[] | `[]`               | Shell commands to compile before launch    |
| `port`            | number   | `5100`             | TCP port for the bridge                    |
| `stopOnEntry`     | boolean  | `true`             | Pause simulation at time 0                 |
| `doFileBeforeRun` | string   |                    | Optional `.do` file to source before start |
| `timeoutMs`       | number   | `10000`            | Connection timeout in milliseconds         |

## How It Works

The extension runs a Tcl bridge script (`tcl/questa_bridge.tcl`) inside QuestaSim that opens a TCP socket. The VS Code extension connects to this socket and communicates using length-prefixed Tcl dict messages — no JSON serialization needed since QuestaSim's interpreter speaks Tcl natively.

## License

MIT
