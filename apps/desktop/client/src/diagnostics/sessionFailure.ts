import { createHash } from "node:crypto";
import { types } from "node:util";
import { sanitizeClientDbReaderRootCauseMessage } from "../db/clientDbReaderProtocol.js";
import { redactClientStartupText } from "../startup/clientStartupStatus.js";

export type SessionFailureCause = {
  name: string; message?: string; code?: string; sqliteCode?: number; syscall?: string;
  requestId?: string; workspaceId?: string; batchId?: string; phase?: string; commandType?: string;
  fingerprint?: string; cause?: SessionFailureCause; errors?: SessionFailureCause[];
};

/** 描述真实运行异常的有限原因链，不执行未知访问器或保存协议/提示词正文。 */
export function describeSessionFailure(value: unknown, depth = 0, ancestors = new Set<object>()): SessionFailureCause {
  if (depth >= 4) return { name: "DepthLimit" };
  if (value === null || typeof value !== "object" && typeof value !== "function") {
    return { name: value === null ? "null" : typeof value,
      ...(typeof value === "string" ? { fingerprint: createHash("sha256").update(value).digest("hex") } : {}) };
  }
  if (ancestors.has(value)) return { name: "Circular" };
  const own = (key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  };
  const native = types.isNativeError(value);
  const rawName = own("name");
  const name = typeof rawName === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/u.test(rawName) ? rawName
    : native ? value instanceof SyntaxError ? "SyntaxError" : value instanceof TypeError ? "TypeError"
      : value instanceof RangeError ? "RangeError" : value instanceof ReferenceError ? "ReferenceError"
      : value instanceof AggregateError ? "AggregateError" : "Error" : "Object";
  const result: SessionFailureCause = { name };
  const rawMessage = own("message");
  const rawCode = own("code");
  const runtimeMessage = ["SyntaxError", "TypeError", "RangeError", "ReferenceError"].includes(name)
    || typeof rawCode === "string" && (/^(?:ERR_SQLITE_|SQLITE_|CLIENT_DB_)/u.test(rawCode)
      || ["ENOSPC", "EIO", "EACCES", "EPERM", "ENOENT", "EBUSY", "EEXIST"].includes(rawCode));
  const fingerprint = own("fingerprint");
  const serialized = !native && typeof fingerprint === "string" && /^[a-f0-9]{64}$/u.test(fingerprint);
  if (native && typeof rawMessage === "string" || serialized) {
    result.fingerprint = native ? createHash("sha256").update(rawMessage as string).digest("hex") : fingerprint as string;
    const message = !runtimeMessage || typeof rawMessage !== "string" ? null : name === "SyntaxError" ? "Input or protocol parsing failed"
      : ["TypeError", "RangeError", "ReferenceError"].includes(name) ? `Runtime ${name}`
      : sanitizeClientDbReaderRootCauseMessage(redactClientStartupText(rawMessage)
        .replace(/(["'`])(?:\\.|(?!\1)[\s\S])*?\1/gu, "<quoted-value>"));
    if (message) result.message = message;
  }
  for (const key of ["code", "syscall", "requestId", "workspaceId", "batchId", "phase", "commandType"] as const) {
    const field = own(key);
    if (typeof field === "string" && /^[A-Za-z0-9_.:@+-]{1,300}$/u.test(field)) result[key] = field;
  }
  const sqliteCode = own("sqliteCode") ?? own("errcode");
  if (typeof sqliteCode === "number" && Number.isSafeInteger(sqliteCode)) result.sqliteCode = sqliteCode;
  ancestors.add(value);
  const cause = own("cause");
  if (cause !== undefined) result.cause = describeSessionFailure(cause, depth + 1, ancestors);
  const errors = own("errors");
  if (Array.isArray(errors)) {
    result.errors = [];
    for (let index = 0; index < Math.min(errors.length, 5); index++) {
      const descriptor = Object.getOwnPropertyDescriptor(errors, String(index));
      result.errors.push(descriptor && "value" in descriptor ? describeSessionFailure(descriptor.value, depth + 1, ancestors) : { name: "Accessor" });
    }
  }
  ancestors.delete(value);
  return result;
}
