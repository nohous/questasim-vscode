import * as vscode from "vscode";
import { QuestaDebugSession } from "./debugAdapter";
import { QuestaConfigProvider } from "./configProvider";

export function activate(context: vscode.ExtensionContext) {
  const provider = new QuestaConfigProvider();
  context.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider("questasim", provider)
  );

  const factory = new InlineDebugAdapterFactory(context);
  context.subscriptions.push(
    vscode.debug.registerDebugAdapterDescriptorFactory("questasim", factory)
  );
}

export function deactivate() {}

class InlineDebugAdapterFactory
  implements vscode.DebugAdapterDescriptorFactory
{
  constructor(private context: vscode.ExtensionContext) {}

  createDebugAdapterDescriptor(
    _session: vscode.DebugSession
  ): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
    const session = new QuestaDebugSession(this.context.extensionPath);
    return new vscode.DebugAdapterInlineImplementation(session);
  }
}
