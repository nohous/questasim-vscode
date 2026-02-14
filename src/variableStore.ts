/**
 * Maps QuestaSim hierarchical signal paths to DAP variablesReference handles.
 *
 * DAP uses numeric variablesReference IDs to identify "containers" of variables.
 * When VS Code requests variables for a reference, we look up the corresponding
 * QuestaSim path and enumerate its children.
 */
export class VariableStore {
  private nextHandle = 1;
  private handleToPath = new Map<number, string>();
  private pathToHandle = new Map<string, number>();

  /** Get (or create) a handle for a signal/instance path. */
  getHandle(path: string): number {
    let handle = this.pathToHandle.get(path);
    if (handle === undefined) {
      handle = this.nextHandle++;
      this.handleToPath.set(handle, path);
      this.pathToHandle.set(path, handle);
    }
    return handle;
  }

  /** Resolve a handle back to a QuestaSim path. */
  getPath(handle: number): string | undefined {
    return this.handleToPath.get(handle);
  }

  /** Clear all mappings. Called when execution resumes (variables may change). */
  reset(): void {
    this.nextHandle = 1;
    this.handleToPath.clear();
    this.pathToHandle.clear();
  }
}
