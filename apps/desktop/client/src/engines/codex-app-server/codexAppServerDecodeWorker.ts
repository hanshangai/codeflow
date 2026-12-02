import { parentPort } from "node:worker_threads";
import { CODEX_APP_SERVER_MAX_LINE_BYTES } from "./codexAppServerLineReader.js";
import { parseCodexProtocolLine } from "./codexAppServerProtocolReader.js";

if (!parentPort) throw new Error("codex_app_server_decode_parent_required");
const port = parentPort;
let chunks: Buffer[] = [], bytes = 0;
/** 单帧拼接、UTF-8与JSON解析全部在线程内执行，原错误通过Error克隆保留。 */
port.on("message", (command: { type: string; bytes?: Uint8Array; textOnly?: boolean }) => {
  if (command.type === "chunk" && command.bytes instanceof Uint8Array) {
    bytes += command.bytes.byteLength;
    if (bytes > CODEX_APP_SERVER_MAX_LINE_BYTES) throw new Error("codex_app_server_protocol_line_too_large");
    chunks.push(Buffer.from(command.bytes.buffer, command.bytes.byteOffset, command.bytes.byteLength));
    return;
  }
  if (command.type !== "decode") throw new Error("codex_app_server_decode_protocol_invalid");
  let response;
  try {
    const text = Buffer.concat(chunks, bytes).toString("utf8").replace(/\r$/, "");
    response = { type: "result", message: command.textOnly ? text : parseCodexProtocolLine(text) };
  }
  catch (error) { response = { type: "failed", error }; }
  chunks = []; bytes = 0;
  port.postMessage(response);
});
