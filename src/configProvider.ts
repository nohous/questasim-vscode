import * as vscode from "vscode";

export class QuestaConfigProvider
  implements vscode.DebugConfigurationProvider
{
  resolveDebugConfiguration(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
    _token?: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.DebugConfiguration> {
    // If launch.json is missing or empty, provide defaults
    if (!config.type && !config.request && !config.name) {
      const editor = vscode.window.activeTextEditor;
      if (
        editor &&
        (editor.document.languageId === "systemverilog" ||
          editor.document.languageId === "verilog")
      ) {
        config.type = "questasim";
        config.request = "launch";
        config.name = "Debug SystemVerilog";
        config.toplevel = "tb_top";
        config.stopOnEntry = true;
      }
    }

    if (config.request === "launch") {
      if (!config.toplevel) {
        return vscode.window
          .showInformationMessage("toplevel module is required for launch mode")
          .then(() => undefined);
      }
      // Apply defaults
      config.workDir =
        config.workDir || folder?.uri.fsPath || "${workspaceFolder}";
      config.vsimPath = config.vsimPath || "vsim";
      config.vsimArgs = config.vsimArgs || ["-voptargs=+acc"];
      config.compileCommands = config.compileCommands || [];
      config.port = config.port || 5100;
      config.stopOnEntry = config.stopOnEntry ?? true;
      config.timeoutMs = config.timeoutMs || 10000;
    } else if (config.request === "attach") {
      config.host = config.host || "localhost";
      config.port = config.port || 5100;
      config.timeoutMs = config.timeoutMs || 5000;
    }

    return config;
  }

  provideDebugConfigurations(
    _folder: vscode.WorkspaceFolder | undefined,
    _token?: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.DebugConfiguration[]> {
    return [
      {
        type: "questasim",
        request: "launch",
        name: "Debug SystemVerilog",
        toplevel: "tb_top",
        stopOnEntry: true,
      },
      {
        type: "questasim",
        request: "attach",
        name: "Attach to QuestaSim",
        host: "localhost",
        port: 5100,
      },
    ];
  }
}
