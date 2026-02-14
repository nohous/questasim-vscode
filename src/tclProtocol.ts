import * as net from "net";
import { EventEmitter } from "events";
import { BridgeResponse, BridgeEvent, BridgeMessage } from "./types";

// =====================================================================
// Tcl list/dict parser — handles Tcl's string representation format
// =====================================================================

/**
 * Parse a Tcl list string into an array of string elements.
 * Handles: bare words, {braced elements}, "quoted elements", backslash escapes.
 */
export function parseTclList(str: string): string[] {
  const result: string[] = [];
  let i = 0;
  const len = str.length;

  while (i < len) {
    // Skip whitespace
    while (i < len && isSpace(str[i])) i++;
    if (i >= len) break;

    const ch = str[i];
    if (ch === "{") {
      // Brace-delimited element — find matching close brace
      let depth = 1;
      let j = i + 1;
      while (j < len && depth > 0) {
        if (str[j] === "\\") {
          j += 2;
          continue;
        }
        if (str[j] === "{") depth++;
        else if (str[j] === "}") depth--;
        j++;
      }
      result.push(str.substring(i + 1, j - 1));
      i = j;
    } else if (ch === '"') {
      // Quote-delimited element
      let j = i + 1;
      let elem = "";
      while (j < len && str[j] !== '"') {
        if (str[j] === "\\" && j + 1 < len) {
          elem += unescapeTclChar(str[j + 1]);
          j += 2;
        } else {
          elem += str[j];
          j++;
        }
      }
      result.push(elem);
      i = j + 1; // skip closing quote
    } else {
      // Bare word — read until whitespace
      let j = i;
      let elem = "";
      while (j < len && !isSpace(str[j])) {
        if (str[j] === "\\" && j + 1 < len) {
          elem += unescapeTclChar(str[j + 1]);
          j += 2;
        } else {
          elem += str[j];
          j++;
        }
      }
      result.push(elem);
      i = j;
    }
  }

  return result;
}

/**
 * Parse a Tcl dict string into a Record<string, string>.
 * A Tcl dict is a list with an even number of elements: key value key value ...
 */
export function parseTclDict(str: string): Record<string, string> {
  const elements = parseTclList(str);
  if (elements.length % 2 !== 0) {
    throw new Error(`Invalid Tcl dict (odd element count): ${str}`);
  }
  const result: Record<string, string> = {};
  for (let i = 0; i < elements.length; i += 2) {
    result[elements[i]] = elements[i + 1];
  }
  return result;
}

/** Quote a string for inclusion in a Tcl list/dict. */
export function tclQuote(value: string): string {
  if (value === "") return "{}";
  // If it contains no special chars and no whitespace, use bare
  if (/^[^\s{}"\\]+$/.test(value)) return value;
  // Use braces if the value has balanced braces and no backslash-newline
  if (!value.includes("\\") && bracesBalanced(value)) {
    return `{${value}}`;
  }
  // Fall back to quoting with backslash escapes
  return (
    '"' + value.replace(/[\\"]/g, (c) => "\\" + c).replace(/\n/g, "\\n") + '"'
  );
}

/** Serialize a JS object to a Tcl dict string. */
export function toTclDict(obj: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    parts.push(tclQuote(key));
    parts.push(tclQuote(String(val ?? "")));
  }
  return parts.join(" ");
}

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function unescapeTclChar(ch: string): string {
  switch (ch) {
    case "n":
      return "\n";
    case "t":
      return "\t";
    case "r":
      return "\r";
    default:
      return ch; // \{, \}, \\, \", etc.
  }
}

function bracesBalanced(str: string): boolean {
  let depth = 0;
  for (const ch of str) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
}

// =====================================================================
// Bridge protocol — length-prefixed Tcl dict over TCP
// =====================================================================

export class QuestaProtocol extends EventEmitter {
  private socket: net.Socket | undefined;
  private recvBuffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (resp: BridgeResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  private _connected = false;

  get connected(): boolean {
    return this._connected;
  }

  async connect(host: string, port: number, timeoutMs: number): Promise<void> {
    const startTime = Date.now();
    let delay = 200;
    while (Date.now() - startTime < timeoutMs) {
      try {
        await this.tryConnect(host, port);
        return;
      } catch {
        await sleep(delay);
        delay = Math.min(delay * 2, 2000);
      }
    }
    throw new Error(
      `Failed to connect to QuestaSim bridge at ${host}:${port} within ${timeoutMs}ms`
    );
  }

  private tryConnect(host: string, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      const onError = (err: Error) => {
        socket.removeAllListeners();
        socket.destroy();
        reject(err);
      };
      socket.once("error", onError);
      socket.connect(port, host, () => {
        socket.removeListener("error", onError);
        this.socket = socket;
        this._connected = true;
        this.setupSocket();
        resolve();
      });
    });
  }

  private setupSocket(): void {
    const socket = this.socket!;
    socket.on("data", (chunk: Buffer) => {
      this.recvBuffer = Buffer.concat([this.recvBuffer, chunk]);
      this.processBuffer();
    });
    socket.on("close", () => {
      this._connected = false;
      this.rejectAllPending(new Error("Connection closed"));
      this.emit("close");
    });
    socket.on("error", (err: Error) => {
      this.emit("error", err);
    });
  }

  private processBuffer(): void {
    while (this.recvBuffer.length >= 4) {
      const msgLen = this.recvBuffer.readUInt32BE(0);
      const totalLen = 4 + msgLen;
      if (this.recvBuffer.length < totalLen) break;

      const tclStr = this.recvBuffer.subarray(4, totalLen).toString("utf8");
      this.recvBuffer = this.recvBuffer.subarray(totalLen);

      let msg: BridgeMessage;
      try {
        msg = this.parseBridgeMessage(tclStr);
      } catch (e) {
        this.emit(
          "error",
          new Error(`Invalid message from bridge: ${tclStr}: ${e}`)
        );
        continue;
      }

      this.handleMessage(msg);
    }
  }

  /** Parse a Tcl dict string into a typed BridgeMessage. */
  private parseBridgeMessage(tclStr: string): BridgeMessage {
    const d = parseTclDict(tclStr);
    if (d.type === "response") {
      const body = d.body ? parseTclDict(d.body) : {};
      return {
        id: parseInt(d.id, 10),
        type: "response",
        success: d.success === "1",
        body,
      } as BridgeResponse;
    } else if (d.type === "event") {
      const body = d.body ? parseTclDict(d.body) : {};
      return {
        type: "event",
        event: d.event,
        body,
      } as BridgeEvent;
    }
    throw new Error(`Unknown message type: ${d.type}`);
  }

  private handleMessage(msg: BridgeMessage): void {
    if (msg.type === "response") {
      const resp = msg as BridgeResponse;
      const pending = this.pending.get(resp.id);
      if (pending) {
        this.pending.delete(resp.id);
        pending.resolve(resp);
      }
    } else if (msg.type === "event") {
      this.emit("bridgeEvent", msg as BridgeEvent);
    }
  }

  async sendRequest(
    command: string,
    args: Record<string, unknown> = {}
  ): Promise<BridgeResponse> {
    if (!this.socket || !this._connected) {
      throw new Error("Not connected to QuestaSim bridge");
    }

    const id = this.nextId++;
    // Serialize as Tcl dict: id N command CMD args {key val key val}
    const tclArgs = toTclDict(args);
    const msg = `id ${id} type request command ${tclQuote(command)} args ${tclQuote(tclArgs)}`;
    const payload = Buffer.from(msg, "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length, 0);

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket!.write(Buffer.concat([header, payload]));
    });
  }

  disconnect(): void {
    if (this.socket) {
      this.rejectAllPending(new Error("Disconnected"));
      this.socket.destroy();
      this.socket = undefined;
      this._connected = false;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, { reject }] of this.pending) {
      reject(err);
    }
    this.pending.clear();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
