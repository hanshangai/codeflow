import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

const compiler = process.env.CF_NSIS_COMPILER;
const skip = process.platform !== "win32" ? "Windows NSIS runtime required" : !compiler ? "Set CF_NSIS_COMPILER to run native contracts" : false;
const hook = fileURLToPath(new URL("../build/installer.nsh", import.meta.url));
const shellLaunchIni = "[shell]\r\nschema=1\r\nactive=installation\r\nprevious=\r\nbaseline=installation\r\n";

/** 真实安装钩子覆盖默认 semver，只操作夹具私有注册表键并在退出前删除。 */
test("installed display version preserves the two-part shell number", { skip }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nsis-display-version-"));
  const executable = path.join(root, "display.exe"), source = path.join(root, "display.nsi");
  const registryKey = `Software\\CodeFlowInstallerTests\\${path.basename(root)}`;
  await fs.mkdir(path.join(root, "app"));
  await fs.writeFile(source, `Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
Name "CodeFlow display fixture"
OutFile "${nsisPath(executable)}"
!define SHELL_CONTEXT HKCU
!define UNINSTALL_REGISTRY_KEY "${registryKey}"
!define CODEFLOW_SHELL_VERSION "1.4"
!include "${nsisPath(hook)}"
Section
  StrCpy $INSTDIR "$EXEDIR\\app"
  WriteRegStr HKCU "${registryKey}" "DisplayVersion" "1.4.0"
  !insertmacro customInstall
  ReadRegStr $0 HKCU "${registryKey}" "DisplayVersion"
  FileOpen $1 "$EXEDIR\\display.txt" w
  FileWrite $1 "$0"
  FileClose $1
  DeleteRegKey HKCU "${registryKey}"
SectionEnd
`, { encoding: "utf8", flag: "wx" });
  const compiled = await execute(compiler!, ["/V2", "/INPUTCHARSET", "UTF8", source]);
  assert.equal(compiled.code, 0, compiled.stdout + compiled.stderr);
  const installed = await execute(executable, []);
  assert.equal(installed.code, 0, installed.stdout + installed.stderr);
  assert.equal(await fs.readFile(path.join(root, "display.txt"), "utf8"), "1.4");
});

/** 只转义 NSIS 源码路径，不把路径拼接到 shell 命令。 */
function nsisPath(value: string): string {
  assert.doesNotMatch(value, /[\r\n\0]/u);
  return value.replaceAll("$", "$$").replaceAll('"', '$\\"');
}

test("安装诊断保留注册表中自带引号的旧目录值", { skip }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nsis-diagnostic-"));
  const source = path.join(root, "diagnostic.nsi"), executable = path.join(root, "diagnostic.exe");
  const value = '"C:\\旧安装 💾\\with $ sign"';
  await fs.writeFile(source, `Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
Name "Diagnostic fixture"
OutFile "${nsisPath(executable)}"
!include "${nsisPath(hook)}"
Section
 FileOpen $1 "$EXEDIR\\diagnostic.json" w
 FileWrite $1 '{"registeredInstallRoot":'
 StrCpy $d16InstallDiagnosticValue "${nsisPath(value)}"
 Call D16WriteDiagnosticString
 IfErrors write_failed
 FileWrite $1 '}'
 FileClose $1
 Goto done
 write_failed:
 FileClose $1
 SetErrorLevel 1
 done:
SectionEnd
`, "utf8");
  const compiled = await execute(compiler!, ["/V2", "/INPUTCHARSET", "UTF8", source]);
  assert.equal(compiled.code, 0, compiled.stdout + compiled.stderr);
  const result = await execute(executable, []); assert.equal(result.code, 0, root);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, "diagnostic.json"), "utf8")).registeredInstallRoot, value);
});

/** 等待本次 spawn 的实际 close；超时仅终止其原始句柄并保留失败。 */
async function execute(file: string, args: string[], env = process.env) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(file, args, { env, windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", failure: Error | undefined;
    child.stdout.on("data", bytes => { stdout += bytes.toString("utf8"); });
    child.stderr.on("data", bytes => { stderr += bytes.toString("utf8"); });
    child.once("error", error => { failure = error; });
    child.once("close", (code, signal) => {
      if (failure) reject(failure);
      else if (signal) reject(new Error(`NSIS_FIXTURE_INTERRUPTED:${signal}`));
      else resolve({ code, stdout, stderr });
    });
  });
}

/** 将真实 hook 编进仅写标记的夹具，不包含安装、删除或注册表操作。 */
async function fixture(kind: "missing" | "invalid" | "nonzero" | "success" | "preflight" | "running" | "versioned-running" | "drive-root" | "junction-root" | "marker-directory" | "marker-existing" | "marker-hardlink" | "marker-commit-failure" | "log-unavailable" | "close-failure" | "flush-failure", fault?: "enumeration" | "path" | "termination") {
  const parent = process.env.CF_NSIS_RUNTIME_ROOT ?? os.tmpdir();
  assert.ok(path.isAbsolute(parent));
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, `nsis-${kind}-`));
  const app = path.join(root, "app"), temporary = path.join(root, "temporary");
  await fs.mkdir(app); await fs.mkdir(temporary);
  if (kind === "marker-directory") await fs.mkdir(path.join(app, "installation-completed.ini"));
  await fs.writeFile(path.join(app, "profile.json"), '{"account":"账号","deviceId":"device-keep","tasks":[1]}', "utf8");
  if (kind === "marker-existing") await fs.writeFile(path.join(app, "installation-completed.ini"), "stale fact", { encoding: "ascii", flag: "wx" });
  if (kind === "marker-hardlink") await fs.link(path.join(app, "profile.json"), path.join(app, "installation-completed.ini"));
  const env = { ...process.env, TEMP: temporary, TMP: temporary };
  /** 每个编译输入及诊断均保留于本夹具目录，编译失败立即显式失败。 */
  async function compile(name: string, content: string) {
    const source = path.join(root, `${name}.nsi`), executable = path.join(root, `${name}.exe`);
    await fs.writeFile(source, `Unicode true\nRequestExecutionLevel user\nSilentInstall silent\nAutoCloseWindow true\nName "NSIS contract"\nOutFile "${nsisPath(executable)}"\n${content}`, { encoding: "utf8", flag: "wx" });
    const result = await execute(compiler!, ["/V2", "/INPUTCHARSET", "UTF8", source], env);
    await fs.writeFile(path.join(root, `${name}-compile.log`), result.stdout + result.stderr, { encoding: "utf8", flag: "wx" });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return executable;
  }
  const child = path.join(app, ...(kind === "versioned-running" ? ["shells", "current"] : []), "CodeFlowAI.exe");
  await fs.mkdir(path.dirname(child), { recursive: true });
  if (kind === "invalid") await fs.writeFile(child, "not a PE executable", { encoding: "ascii", flag: "wx" });
  if (["nonzero", "success", "preflight", "running", "versioned-running"].includes(kind)) {
    const executable = await compile("child", `!include "FileFunc.nsh"
Section
  \${GetParameters} $0
  FileOpen $1 "$EXEDIR\\arguments.txt" w
  FileWrite $1 "$0"
  FileClose $1
  FileOpen $1 "$EXEDIR\\order.txt" w
  FileWrite $1 "started$\\r$\\n"
  Sleep ${kind === "running" && !fault ? 3000 : kind === "running" || kind === "versioned-running" ? 20000 : 150}
  FileWrite $1 "closed-work$\\r$\\n"
  FileClose $1
  SetErrorLevel ${kind === "nonzero" ? 7 : 0}
SectionEnd
`);
    await fs.copyFile(executable, child, fs.constants.COPYFILE_EXCL);
  }
  let includedHook = hook;
  if (kind === "marker-commit-failure") {
    const source = await fs.readFile(hook, "utf8"), anchor = 'w "$INSTDIR\\installation-completed.ini", i 9)';
    assert.equal(source.split(anchor).length, 2);
    includedHook = path.join(root, "fault-hook.nsh");
    await fs.writeFile(includedHook, source.replace(anchor, 'w "$INSTDIR\\missing\\installation-completed.ini", i 9)'), { encoding: "utf8", flag: "wx" });
  }
  if (kind === 'log-unavailable') {
    const source = await fs.readFile(hook, 'utf8'), anchor = 'GetTempFileName $d16InstallLog';
    assert.equal(source.split(anchor).length, 2);
    includedHook = path.join(root, 'fault-hook.nsh');
    // 精确让真实临时日志创建命令命中不存在的父目录，避免移动 NSIS 正占用的 TEMP。
    await fs.writeFile(includedHook, source.replace(anchor, `${anchor} "$EXEDIR\\missing-log-directory"`), { encoding: 'utf8', flag: 'wx' });
  }
  if (kind === "close-failure" || kind === "flush-failure") {
    const source = await fs.readFile(hook, "utf8"), anchor = kind === "flush-failure"
      ? "\n  System::Call 'kernel32::FlushFileBuffers(p r1) i.r2'"
      : "\n  System::Call 'kernel32::CloseHandle(p r1) i.r2'";
    assert.equal(source.split(anchor).length, 2, "I/O fault must target the real diagnostic boundary once");
    includedHook = path.join(root, "fault-hook.nsh");
    await fs.writeFile(includedHook, source.replace(anchor, `\n  System::Call 'kernel32::CloseHandle(p r1) i.r2'${anchor}`), { encoding: "utf8", flag: "wx" });
  }
  let nativeInclude = fileURLToPath(new URL("../build/stop-installed-processes.nsh", import.meta.url));
  if (fault) {
    const source = await fs.readFile(nativeInclude, "utf8");
    const anchor = fault === "enumeration"
      ? "kernel32::Process32FirstW(p $d16StopSnapshot, p $d16StopEntry)"
      : fault === "path" ? "kernel32::QueryFullProcessImageNameW(p $d16StopHandle,"
      : "kernel32::TerminateProcess(p $d16StopHandle,";
    assert.equal(source.split(anchor).length, 2, "fault must target exactly one real Windows boundary");
    nativeInclude = path.join(root, "fault-stop.nsh");
    let faultSource = source.replace(anchor, anchor.replace(/p \$d16Stop(?:Snapshot|Handle)/u, "p 0"));
    if (fault === "termination") {
      // 安装只等待正常退出。这个夹具单独进入卸载使用的强制结束分支。
      const entry = "Function ${D16_STOP_PREFIX}D16StopNativeProcesses";
      assert.equal(source.split(entry).length, 2);
      faultSource = faultSource.replace(entry, entry + "\n  StrCpy $d16StopGracefulOnly 0");
    }
    await fs.writeFile(nativeInclude, faultSource, { encoding: "utf8", flag: "wx" });
  }
  if (kind === "junction-root") {
    await fs.rename(app, path.join(root, "actual-app"));
    await fs.symlink(path.join(root, "actual-app"), app, "junction");
  }
  const executable = await compile("parent", `!define CODEFLOW_STOP_INSTALLED_INCLUDE "${nsisPath(nativeInclude)}"
!define CODEFLOW_UPGRADE_INSTALLED_INCLUDE "${nsisPath(fileURLToPath(new URL("../build/upgrade-installed-files.nsh", import.meta.url)))}"
!include "${nsisPath(includedHook)}"
Section
  StrCpy $INSTDIR "$EXEDIR\\app"
  ${kind === "drive-root" ? `StrCpy $INSTDIR "${nsisPath(path.parse(root).root)}"` : ""}
  StrCpy $0 0
  ClearErrors
  ${fault || ["running", "versioned-running", "drive-root", "junction-root"].includes(kind) ? "!insertmacro D16StopInstalledProcesses false" : ""}
  ${["log-unavailable", "close-failure", "flush-failure"].includes(kind) ? `StrCpy $d16InstallErrorCode DESKTOP_INSTALL_PROCESS_STOP_FAILED
  StrCpy $d16InstallStage "installation-process-stop"
  StrCpy $d16InstallCause "PROCESS_STOP_FAILED"
  Call D16FailInstallation` : "!insertmacro customInstall"}
  FileOpen $1 "$INSTDIR\\order.txt" a
  FileSeek $1 0 END
  FileWrite $1 "continued$\\r$\\n"
  FileClose $1
SectionEnd
Function .onInstFailed
  FileOpen $1 "$EXEDIR\\failure-context.json" w
  FileWrite $1 '{"requestId":"$d16InstallRequestId","rootCause":"$d16InstallCause"}'
  FileClose $1
FunctionEnd
`);
  return { root, app, temporary, executable, env, child };
}

for (const variant of ["same-root", "junction", "wrong-type", "different-root", "different-root-unicode", "different-scope", "unknown-root", "unknown-root-with-uninstaller", "deleted-root", "deleted-root-with-uninstaller", "deleted-root-all-users", "deleted-root-reparse", "root-access-denied", "repeated-registry-check"] as const) {
  test(`native legacy replacement ${variant} never invokes the old uninstaller`, { skip }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), variant === "wrong-type" ? "nsis-旧安装-💾-$-" : "nsis-legacy-replace-")), app = path.join(root, "app");
    await fs.mkdir(path.join(app, "resources"), { recursive: true });
    await fs.mkdir(path.join(app, "shells/old"), { recursive: true });
    await fs.writeFile(path.join(app, "unknown-user.txt"), "账号、身份、任务原样保留", "utf8");
    await fs.writeFile(path.join(app, "shells/old/obsolete.txt"), "old shell", "ascii");
    if (variant === "wrong-type") await fs.mkdir(path.join(app, "CodeFlowAI.exe"));
    else await fs.writeFile(path.join(app, "CodeFlowAI.exe"), "old executable", "ascii");
    if (variant === "junction") {
      await fs.mkdir(path.join(root, "external"));
      await fs.writeFile(path.join(root, "external/user.txt"), "external", "ascii");
      await fs.symlink(path.join(root, "external"), path.join(app, "resources/alias"), "junction");
    }
    const deleted = variant.startsWith("deleted-root"), success = !["junction", "wrong-type", "root-access-denied"].includes(variant);
    const differentRoot = variant.startsWith("different-root");
    const registeredRoot = path.join(root, variant === "different-root-unicode" ? "旧安装 💾 $" : differentRoot ? "other" : deleted ? "deleted-parent/old-app" : "app");
    if (differentRoot) await fs.mkdir(registeredRoot);
    if (variant === "deleted-root-reparse") {
      await fs.mkdir(path.join(root, "external"));
      await fs.symlink(path.join(root, "external"), path.join(root, "deleted-parent"), "junction");
    }
    const originalHook = await fs.readFile(hook, "utf8");
    const diagnostic = 'GetTempFileName $d16InstallLog';
    assert.equal(originalHook.split(diagnostic).length, 2);
    const includedHook = path.join(root, "fixture-installer.nsh");
    await fs.writeFile(includedHook, originalHook.replace(diagnostic, 'StrCpy $d16InstallLog "$EXEDIR\\failure.json"'), "utf8");
    let upgradeInclude = fileURLToPath(new URL("../build/upgrade-installed-files.nsh", import.meta.url));
    if (variant === "root-access-denied") {
      const original = await fs.readFile(upgradeInclude, "utf8");
      const anchor = `System::Call 'kernel32::GetFileAttributesW(w "$d16UpgradeRegisteredRoot") i.r0 ?e'`;
      assert.equal(original.split(anchor).length, 2, "故障注入必须命中旧目录的真实属性读取");
      upgradeInclude = path.join(root, "denied-upgrade.nsh");
      await fs.writeFile(upgradeInclude, original.replace(anchor, 'StrCpy $0 -1\nPush 5'), "utf8");
    }
    const source = path.join(root, "upgrade.nsi"), executable = path.join(root, "upgrade.exe");
    await fs.writeFile(source, `Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
Name "Legacy replacement fixture"
OutFile "${nsisPath(executable)}"
!define CODEFLOW_UPGRADE_INSTALLED_INCLUDE "${nsisPath(upgradeInclude)}"
!define CODEFLOW_STOP_INSTALLED_INCLUDE "${nsisPath(fileURLToPath(new URL("../build/stop-installed-processes.nsh", import.meta.url)))}"
!include "${nsisPath(includedHook)}"
!define INSTALL_REGISTRY_KEY "fixture-install"
!define UNINSTALL_REGISTRY_KEY "fixture-uninstall"
Var installMode
!macro readReg OUTPUT ROOT KEY NAME
  !if "\${NAME}" == "InstallLocation"
    ${variant === "repeated-registry-check" ? '!if "${ROOT}" == "SHELL_CONTEXT"\n    StrCpy ${OUTPUT} "$EXEDIR\\deleted-old"\n    !else' : ''}
    StrCpy \${OUTPUT} "${variant.startsWith("unknown-root") ? "" : nsisPath(registeredRoot)}"
    ${variant === "repeated-registry-check" ? '!endif' : ''}
  !else
    StrCpy \${OUTPUT} "${deleted && variant !== "deleted-root-with-uninstaller" || variant === "unknown-root" ? "" : "old-uninstaller.exe"}"
  !endif
!macroend
Function uninstallOldVersion
  FileOpen $0 "$EXEDIR\\legacy-ran.txt" w
  FileWrite $0 "legacy executed"
  FileClose $0
FunctionEnd
!macro uninstallOldVersion ROOT
  Call uninstallOldVersion
!macroend
Section
  StrCpy $INSTDIR "$EXEDIR\\app"
  StrCpy $installMode ${variant === "different-scope" || variant === "deleted-root-all-users" ? "all" : "CurrentUser"}
  !insertmacro customCheckAppRunning
  !insertmacro uninstallOldVersion ${variant === "different-scope" || variant === "deleted-root-all-users" ? "HKEY_CURRENT_USER" : "SHELL_CONTEXT"}
  ${variant === "repeated-registry-check" ? '!insertmacro uninstallOldVersion HKEY_CURRENT_USER' : ''}
  Call D16ValidateProgramDestination
  FileOpen $0 "$EXEDIR\\continued.txt" w
  FileWrite $0 "continued"
  FileClose $0
SectionEnd
Function .onInstFailed
  FileOpen $0 "$EXEDIR\\failure.txt" w
  FileWrite $0 "$d16InstallCause"
  FileClose $0
FunctionEnd
`, "utf8");
    const compiled = await execute(compiler!, ["/V2", "/INPUTCHARSET", "UTF8", source]);
    assert.equal(compiled.code, 0, compiled.stdout + compiled.stderr);
    const result = await execute(executable, []);
    assert.equal(result.code, success ? 0 : 1, root);
    await assert.rejects(fs.access(path.join(root, "legacy-ran.txt")), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(app, "unknown-user.txt"), "utf8"), "账号、身份、任务原样保留");
    if (success) {
      assert.equal(await fs.readFile(path.join(root, "continued.txt"), "ascii"), "continued");
      assert.equal(await fs.readFile(path.join(app, "CodeFlowAI.exe"), "ascii"), "old executable", "preflight must preserve the complete old program until the new payload is ready");
      assert.equal(await fs.readFile(path.join(app, "shells/old/obsolete.txt"), "ascii"), "old shell");
    } else {
      assert.equal(await fs.readFile(path.join(app, "shells/old/obsolete.txt"), "ascii"), "old shell", "read-only preflight must reject before deleting any program file");
      const expected = variant === "junction" ? "PROGRAM_PATH_REPARSE" : variant === "wrong-type" ? "PROGRAM_PATH_TYPE_INVALID" : "LEGACY_INSTALL_ROOT_UNAVAILABLE";
      assert.equal(await fs.readFile(path.join(root, "failure.txt"), "ascii"), expected);
      const details = JSON.parse(await fs.readFile(path.join(root, "failure.json"), "utf8"));
      assert.equal(details.registeredInstallRoot, registeredRoot);
      assert.equal(details.targetInstallRoot, app);
      assert.equal(details.registryRoot, variant === "different-scope" ? "HKEY_CURRENT_USER" : "SHELL_CONTEXT");
      if (variant === "root-access-denied") assert.equal(details.win32Error, 5);
      if (variant === "junction") assert.equal(await fs.readFile(path.join(root, "external/user.txt"), "ascii"), "external");
    }
  });
}

for (const scenario of ["deleted-target", "empty-target", "partial-target", "changed-root", "uninstaller-only",
  "legacy-marker-matches", "legacy-marker-missing", "legacy-marker-differs"] as const)
test(`原生安装完整写入程序和完成标记，不被历史登记阻断：${scenario}`, { skip }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nsis-fresh-install-"));
  const app = path.join(root, "app"), previous = path.join(root, "previous"), payload = path.join(root, "payload");
  await fs.mkdir(path.join(payload, "resources"), { recursive: true });
  await fs.mkdir(path.join(payload, "shells/installation"), { recursive: true });
  await fs.writeFile(path.join(payload, "CodeFlowAI.exe"), "new launcher", "ascii");
  await fs.writeFile(path.join(payload, "shell-launch.ini"), shellLaunchIni, "ascii");
  await fs.writeFile(path.join(payload, "shells/installation/CodeFlowAI.exe"), "new shell", "ascii");
  await fs.writeFile(path.join(payload, "resources/new.txt"), "new resources", "ascii");
  const uninstaller = path.join(root, "uninstaller.exe");
  await fs.writeFile(uninstaller, "independent uninstaller", "ascii");
  if (scenario === "changed-root") {
    await fs.mkdir(previous); await fs.writeFile(path.join(previous, "old-program.txt"), "preserve old installation", "ascii");
  }
  if (scenario === "empty-target" || scenario === "partial-target") await fs.mkdir(app);
  if (scenario === "partial-target") {
    await fs.writeFile(path.join(app, "CodeFlowAI.exe"), "broken old launcher", "ascii");
    await fs.writeFile(path.join(app, "user-data.txt"), "preserve user data", "ascii");
  }
  const legacyRequest = "nsis-install-123-456";
  const legacyJournal = "[upgrade]\r\nschema=1\r\nstate=ready\r\nrequestId=" + legacyRequest + "\r\n";
  const backup = path.join(app, ".codeflow-install-previous");
  if (scenario.startsWith("legacy-marker-")) {
    await fs.mkdir(backup, { recursive: true });
    await fs.writeFile(path.join(backup, "transaction.ini"), legacyJournal, "ascii");
    await fs.writeFile(path.join(backup, "CodeFlowAI.exe"), "previous launcher", "ascii");
    await fs.writeFile(path.join(app, "CodeFlowAI.exe"), "current launcher", "ascii");
    await fs.writeFile(path.join(app, "Uninstall CodeFlowAI.exe"), "current uninstaller", "ascii");
    await fs.writeFile(path.join(app, "user-data.txt"), "preserve user data", "ascii");
    if (scenario !== "legacy-marker-missing") {
      await fs.writeFile(path.join(app, "installation-completed.ini"),
        "[installation]\r\nschema=1\r\nrequestId=" + (scenario === "legacy-marker-matches" ? legacyRequest : "nsis-install-999-999") + "\r\n", "ascii");
    }
  }
  const source = path.join(root, "install.nsi"), executable = path.join(root, "install.exe");
  const upgrade = fileURLToPath(new URL("../build/upgrade-installed-files.nsh", import.meta.url));
  await fs.writeFile(source, `Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
Name "Fresh installation fixture"
OutFile "${nsisPath(executable)}"
!define APP_ID "ai.codeflow.fixture.${path.basename(root)}"
!define APP_BUILD_DIR "${nsisPath(payload)}"
!define UNINSTALL_FILENAME "Uninstall CodeFlowAI.exe"
!define UNINSTALLER_OUT_FILE "${nsisPath(uninstaller)}"
!define CODEFLOW_UPGRADE_INSTALLED_INCLUDE "${nsisPath(upgrade)}"
!include "${nsisPath(hook)}"
!define INSTALL_REGISTRY_KEY "fixture-install"
!define UNINSTALL_REGISTRY_KEY "fixture-uninstall"
Var installMode
!macro readReg OUTPUT ROOT KEY NAME
 !if "\${NAME}" == "InstallLocation"
  StrCpy \${OUTPUT} "${scenario === "uninstaller-only" ? "" : nsisPath(scenario === "changed-root" ? previous : app)}"
 !else
  StrCpy \${OUTPUT} "missing-old-uninstaller.exe"
 !endif
!macroend
Function uninstallOldVersion
 Abort "old uninstaller must not execute"
FunctionEnd
!macro uninstallOldVersion ROOT
 Call uninstallOldVersion
!macroend
!macro installApplicationFiles
 File /r "${nsisPath(payload)}\\*.*"
!macroend
Section
 InitPluginsDir
 StrCpy $INSTDIR "$EXEDIR\\app"
 StrCpy $installMode all
 !insertmacro customCheckAppRunning
 !insertmacro uninstallOldVersion SHELL_CONTEXT
 !insertmacro uninstallOldVersion HKEY_CURRENT_USER
 SetOutPath $INSTDIR
 !insertmacro installApplicationFiles
 !insertmacro customInstall
SectionEnd
Function .onInstFailed
 FileOpen $1 "$EXEDIR\\failed.txt" w
 FileWrite $1 "$d16InstallCause"
 FileClose $1
FunctionEnd
`, "utf8");
  const compiled = await execute(compiler!, ["/V2", "/INPUTCHARSET", "UTF8", source]);
  assert.equal(compiled.code, 0, compiled.stdout + compiled.stderr);
  const result = await execute(executable, []);
  assert.equal(result.code, 0, result.stdout + result.stderr + "\n" + root);
  assert.equal(await fs.readFile(path.join(app, "CodeFlowAI.exe"), "ascii"), "new launcher");
  assert.equal(await fs.readFile(path.join(app, "shells/installation/CodeFlowAI.exe"), "ascii"), "new shell");
  assert.equal(await fs.readFile(path.join(app, "resources/new.txt"), "ascii"), "new resources");
  await assert.rejects(fs.access(path.join(app, ".codeflow-install-staging")), { code: "ENOENT" });
  if (!scenario.startsWith("legacy-marker-")) {
    await assert.rejects(fs.access(backup), { code: "ENOENT" });
  }
  assert.equal(await fs.readFile(path.join(app, "Uninstall CodeFlowAI.exe"), "ascii"), "independent uninstaller");
  assert.match(await fs.readFile(path.join(app, "installation-completed.ini"), "ascii"), /requestId=nsis-install-/u);
  if (scenario.startsWith("legacy-marker-")) {
    assert.equal(await fs.readFile(path.join(backup, "CodeFlowAI.exe"), "ascii"), "previous launcher");
    assert.equal(await fs.readFile(path.join(backup, "transaction.ini"), "ascii"), legacyJournal);
    assert.equal(await fs.readFile(path.join(app, "user-data.txt"), "ascii"), "preserve user data");
  }
  if (scenario === "changed-root") assert.equal(await fs.readFile(path.join(previous, "old-program.txt"), "ascii"), "preserve old installation");
  if (scenario === "partial-target") assert.equal(await fs.readFile(path.join(app, "user-data.txt"), "ascii"), "preserve user data");
});

for (const scenario of ["to-all-users", "to-current-user", "other-directory", "missing-new-registration", "missing-new-uninstaller", "retire-denied"] as const)
test(`成功切换范围只保留当前目录的一个卸载登记：${scenario}`, { skip }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nsis-registration-")), app = path.join(root, "app");
  await fs.mkdir(app);
  const key = `Software\\CodeFlowInstallerTests\\${path.basename(root)}`;
  const requireBuilder = createRequire(await fs.realpath(fileURLToPath(new URL("../node_modules/electron-builder/package.json", import.meta.url))));
  const builderRoot = path.dirname(requireBuilder.resolve("app-builder-lib/package.json"));
  const upstream = await fs.readFile(path.join(builderRoot, "templates/nsis/include/installer.nsh"), "utf8");
  const registryMacro = upstream.match(/^!macro registryAddInstallInfo\r?\n[\s\S]*?^!macroend/mu)?.[0];
  assert.ok(registryMacro, "使用真实builder登记宏验证安装范围切换");
  const source = path.join(root, "registry.nsi"), executable = path.join(root, "registry.exe");
  const allUsers = scenario !== "to-current-user";
  let includedHook = hook;
  if (scenario === "retire-denied") {
    const original = await fs.readFile(new URL("../build/upgrade-installed-files.nsh", import.meta.url), "utf8");
    const anchor = 'DeleteRegKey ${ROOT_KEY} "${UNINSTALL_REGISTRY_KEY}"';
    assert.equal(original.split(anchor).length, 2);
    const faulty = path.join(root, "denied-retirement.nsh");
    await fs.writeFile(faulty, original.replace(anchor, 'SetErrors'), "utf8");
    includedHook = path.join(root, "denied-installer.nsh");
    await fs.writeFile(includedHook, await fs.readFile(hook, "utf8"), "utf8");
  }
  await fs.writeFile(source, `Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
Name "Registration fixture"
OutFile "${nsisPath(executable)}"
${scenario === "retire-denied" ? `!define CODEFLOW_UPGRADE_INSTALLED_INCLUDE "${nsisPath(path.join(root, "denied-retirement.nsh"))}"\n!define CODEFLOW_STOP_INSTALLED_INCLUDE "${nsisPath(fileURLToPath(new URL("../build/stop-installed-processes.nsh", import.meta.url)))}"` : ''}
!include "${nsisPath(includedHook)}"
!define INSTALL_REGISTRY_KEY "${key}\\Install"
!define UNINSTALL_REGISTRY_KEY "${key}\\Uninstall"
!define SHORTCUT_NAME "CodeFlow test"
!define UNINSTALL_DISPLAY_NAME "CodeFlow test"
!define UNINSTALL_FILENAME "Uninstall CodeFlowAI.exe"
!define VERSION "1.0.0"
!define ESTIMATED_SIZE 1
Var installMode
Var appExe
Var mappedRegistry
${registryMacro}
Section
  ; Map HKLM into this process's private HKCU subtree; no elevation or real machine registration is touched.
  System::Call 'advapi32::RegCreateKeyExW(p 0x80000001, w "${key}\\Machine", i 0, p 0, i 0, i 0xF003F, p 0, *p .r0, p 0) i.r1'
  IntCmp $1 0 +2
    Abort "private registry create failed"
  StrCpy $mappedRegistry $0
  System::Call 'advapi32::RegOverridePredefKey(p 0x80000002, p $mappedRegistry) i.r1'
  IntCmp $1 0 +2
    Abort "private registry mapping failed"
  StrCpy $INSTDIR "$EXEDIR\\app"
  StrCpy $appExe "$INSTDIR\\CodeFlowAI.exe"
  SetShellVarContext ${allUsers ? "all" : "current"}
  StrCpy $installMode ${allUsers ? "all" : "CurrentUser"}
  WriteRegStr ${allUsers ? "HKCU" : "HKLM"} "\${INSTALL_REGISTRY_KEY}" InstallLocation "${scenario === "other-directory" ? '$EXEDIR\\other' : '$INSTDIR'}"
  WriteRegStr ${allUsers ? "HKCU" : "HKLM"} "\${UNINSTALL_REGISTRY_KEY}" UninstallString "old-uninstaller"
  ${scenario === "missing-new-registration" ? '' : '!insertmacro registryAddInstallInfo'}
  ${scenario === "missing-new-uninstaller" ? 'DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString' : ''}
  !insertmacro customInstall
  Call RecordRegistryState
SectionEnd
Function .onInstFailed
  FileOpen $1 "$EXEDIR\\failed.txt" w
  FileWrite $1 $d16InstallCause
  FileClose $1
  Call RecordRegistryState
FunctionEnd
Function RecordRegistryState
  ClearErrors
  ReadRegStr $0 ${allUsers ? "HKCU" : "HKLM"} "\${INSTALL_REGISTRY_KEY}" InstallLocation
  FileOpen $1 "$EXEDIR\\old-root.txt" w
  FileWrite $1 $0
  FileClose $1
  ReadRegStr $0 ${allUsers ? "HKCU" : "HKLM"} "\${UNINSTALL_REGISTRY_KEY}" UninstallString
  FileOpen $1 "$EXEDIR\\old-uninstall.txt" w
  FileWrite $1 $0
  FileClose $1
  ReadRegStr $0 SHELL_CONTEXT "\${INSTALL_REGISTRY_KEY}" InstallLocation
  FileOpen $1 "$EXEDIR\\new-root.txt" w
  FileWrite $1 $0
  FileClose $1
  System::Call 'advapi32::RegOverridePredefKey(p 0x80000002, p 0) i.r0'
  System::Call 'advapi32::RegCloseKey(p $mappedRegistry) i.r0'
  DeleteRegKey HKCU "${key}"
FunctionEnd
`, "utf8");
  const compiled = await execute(compiler!, ["/V2", "/INPUTCHARSET", "UTF8", source]);
  assert.equal(compiled.code, 0, compiled.stdout + compiled.stderr);
  const failed = scenario.startsWith("missing-new-") || scenario === "retire-denied";
  const result = await execute(executable, []); assert.equal(result.code, failed ? 1 : 0, root);
  assert.equal(await fs.readFile(path.join(root, "new-root.txt"), "utf8"), scenario === "missing-new-registration" ? "" : app);
  assert.equal(await fs.readFile(path.join(root, "old-root.txt"), "utf8"), scenario === "other-directory" ? path.join(root, "other") : failed ? app : "");
  assert.equal(await fs.readFile(path.join(root, "old-uninstall.txt"), "utf8"), scenario === "other-directory" || failed ? "old-uninstaller" : "");
  if (failed) assert.equal(await fs.readFile(path.join(root, "failed.txt"), "utf8"), scenario.startsWith("missing-new-")
    ? "CURRENT_SCOPE_REGISTRATION_NOT_CONFIRMED" : "OTHER_SCOPE_REGISTRATION_RETIRE_FAILED");
});

for (const interruption of ["copy-failure", "shells-publish-failure", "shells-temporarily-in-use", "commit-interrupted", "preparation-interrupted", "publish-interrupted", "uninstaller-interrupted"] as const) {
  test(`real NSIS replacement retries a full overwrite without rollback after ${interruption}`, { skip }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "nsis-transaction-"));
    const app = path.join(root, "app"), payload = path.join(root, "payload");
    const shellExecutable = "shells/installation/CodeFlowAI.exe";
    await fs.mkdir(path.join(app, "resources"), { recursive: true });
    await fs.mkdir(path.join(app, "shells/old"), { recursive: true });
    await fs.mkdir(path.join(payload, "resources"), { recursive: true });
    await fs.mkdir(path.dirname(path.join(payload, shellExecutable)), { recursive: true });
    await fs.writeFile(path.join(app, "resources/old.txt"), "old resource", "ascii");
    await fs.writeFile(path.join(app, "shells/old/runtime.txt"), "old shell", "ascii");
    await fs.writeFile(path.join(app, "unknown-user.txt"), "账号、设备、任务保留", "utf8");
    await fs.writeFile(path.join(payload, "resources/new.txt"), "new resource", "ascii");
    await fs.writeFile(path.join(payload, "shell-launch.ini"), shellLaunchIni, "ascii");
    /** 每个独立程序都在隔离目录内编译，失败保留实际编译诊断。 */
    async function compile(name: string, body: string) {
      const source = path.join(root, `${name}.nsi`), output = path.join(root, `${name}.exe`);
      await fs.writeFile(source, `Unicode true\nRequestExecutionLevel user\nSilentInstall silent\nAutoCloseWindow true\nName "Transaction fixture"\nOutFile "${nsisPath(output)}"\n${body}`, "utf8");
      const result = await execute(compiler!, ["/V2", "/INPUTCHARSET", "UTF8", source]);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      return output;
    }
    const old = await compile("old", `Section
  IfFileExists "$EXEDIR\\resources\\old.txt" +3
    SetErrorLevel 9
    Quit
  IfFileExists "$EXEDIR\\shells\\old\\runtime.txt" +3
    SetErrorLevel 10
    Quit
SectionEnd`);
    const oldUninstaller = await compile("old-uninstaller", `Section
  Delete "$EXEDIR\\CodeFlowAI.exe"
  RMDir /r "$EXEDIR\\resources"
  RMDir /r "$EXEDIR\\shells"
  FileOpen $0 "$EXEDIR\\old-uninstalled.txt" w
  FileWrite $0 "old uninstaller completed"
  FileClose $0
SectionEnd`);
    const next = await compile("next", `Section
  IfFileExists "$EXEDIR\\resources\\new.txt" +3
    SetErrorLevel 11
    Quit
  FileOpen $0 "$EXEDIR\\new-launched.txt" w
  FileWrite $0 "new program started"
  FileClose $0
SectionEnd`);
    await fs.copyFile(old, path.join(app, "CodeFlowAI.exe"));
    await fs.copyFile(oldUninstaller, path.join(app, "Uninstall CodeFlowAI.exe"));
    await fs.copyFile(next, path.join(payload, "CodeFlowAI.exe"));
    await fs.copyFile(next, path.join(payload, shellExecutable));
    const include = fileURLToPath(new URL("../build/upgrade-installed-files.nsh", import.meta.url));
    const original = (await fs.readFile(include, "utf8")).replaceAll("\r\n", "\n");
    const anchor = {
      "copy-failure": "    System::Call 'kernel32::CopyFileW(w \"$d16UpgradePath\"",
      "shells-publish-failure": '  StrCpy $d16UpgradePath "$d16UpgradeRoot\\shells"',
      "shells-temporarily-in-use": '  StrCpy $d16UpgradePath "$d16UpgradeRoot\\shells"',
      "commit-interrupted": "  StrCpy $d16UpgradeMode install\n  !insertmacro D16UpgradeOwnedFiles",
      "preparation-interrupted": "      Call D16CommitPreparedProgram",
      "publish-interrupted": "  System::Call 'kernel32::MoveFileExW(w \"$d16UpgradePrepared\\Uninstall CodeFlowAI.exe\"",
      "uninstaller-interrupted": "  System::Call 'kernel32::MoveFileExW(w \"$d16UpgradeRoot\\.codeflow-install-uninstaller.exe\"",
    }[interruption];
    assert.equal(original.split(anchor).length, 2, "fault must target exactly one production transaction boundary");
    let injection = interruption === "copy-failure"
      ? '    ${If} $d16UpgradeEntry == "new.txt"\n      StrCpy $d16UpgradePath "$PLUGINSDIR\\missing-copy-source"\n    ${EndIf}\n'
      : interruption === "shells-publish-failure"
        ? '  CreateDirectory "$d16UpgradeRoot\\shells"\n'
      : '  FileOpen $0 "$EXEDIR\\commit-waiting.txt" w\n  FileClose $0\n  Sleep 20000\n';
    if (interruption === "shells-temporarily-in-use") {
      await compile("hold-staged-shell", `Section
  System::Call 'kernel32::CreateFileW(w "$EXEDIR\\app\\.codeflow-install-staging\\shells\\installation\\CodeFlowAI.exe", i 0x80000000, i 1, p 0, i 3, i 0, p 0) p.r1'
  IntCmp $1 -1 lock_failed
  FileOpen $0 "$EXEDIR\\shell-locked.txt" w
  FileClose $0
  Sleep 1200
  System::Call 'kernel32::CloseHandle(p r1)'
  Goto lock_done
  lock_failed:
    SetErrorLevel 91
  lock_done:
SectionEnd`);
      injection = [
        `  Exec '"$EXEDIR\\hold-staged-shell.exe"'`,
        "  StrCpy $4 100",
        "  wait_for_shell_lock:",
        '  IfFileExists "$EXEDIR\\shell-locked.txt" shell_lock_ready',
        "  Sleep 20",
        "  IntOp $4 $4 - 1",
        "  IntCmp $4 0 shell_lock_timeout wait_for_shell_lock wait_for_shell_lock",
        "  shell_lock_timeout:",
        "    SetErrorLevel 92",
        "    Quit",
        "  shell_lock_ready:",
        "",
      ].join("\n");
    }
    const fault = path.join(root, "fault-upgrade.nsh");
    let interruptedSource = original.replace(anchor, injection + anchor);
    if (interruption === "publish-interrupted") {
      const beforeCommit = "      Call D16CommitPreparedProgram";
      assert.equal(original.split(beforeCommit).length, 2);
      // 在提交前保留暂存文件的硬链接，发布后用文件身份辨别移动和复制。
      interruptedSource = interruptedSource.replace(beforeCommit, [
        `      System::Call 'kernel32::CreateHardLinkW(w "$EXEDIR\\staged-shell.exe", w "$d16UpgradePrepared\\shells\\installation\\CodeFlowAI.exe", p 0) i.r0'`,
        "      IntCmp $0 0 0 +2 +2",
        '        Abort "staged shell hard link failed"',
        beforeCommit,
      ].join("\n"));
    }
    await fs.writeFile(fault, interruptedSource, "utf8");
    const stopInclude = path.join(root, "trace-stop.nsh");
    const stop = await fs.readFile(new URL("../build/stop-installed-processes.nsh", import.meta.url), "utf8");
    const stopEntry = "Function ${D16_STOP_PREFIX}D16StopNativeProcesses";
    assert.equal(stop.split(stopEntry).length, 2);
    await fs.writeFile(stopInclude, stop.replace(stopEntry, `${stopEntry}\n  FileOpen $0 "$EXEDIR\\stop-called.txt" a\n  FileWrite $0 "stop$\\n"\n  FileClose $0`), "utf8");
    /** 使用与 builder 相同的两次 include 和文件宏顺序，不访问系统安装登记。 */
    async function installer(name: string, upgrade: string) {
      return await compile(name, `!define CODEFLOW_UPGRADE_INSTALLED_INCLUDE "${nsisPath(upgrade)}"
!define CODEFLOW_STOP_INSTALLED_INCLUDE "${nsisPath(stopInclude)}"
!define APP_ID "ai.codeflow.fixture.${path.basename(root)}"
!define APP_BUILD_DIR "${nsisPath(payload)}"
!define UNINSTALL_FILENAME "Uninstall CodeFlowAI.exe"
!define UNINSTALLER_OUT_FILE "${nsisPath(oldUninstaller)}"
!include "${nsisPath(hook)}"
!macro installApplicationFiles
  SetOutPath $INSTDIR
  File /r "${nsisPath(payload)}\\*.*"
!macroend
Section "install" INSTALL_SECTION_ID
  InitPluginsDir
  StrCpy $INSTDIR "$EXEDIR\\app"
  !insertmacro customCheckAppRunning
  !insertmacro installApplicationFiles
  !insertmacro customInstall
SectionEnd
Function .onInstFailed
  FileOpen $0 "$EXEDIR\\failed.txt" w
  FileWrite $0 "$d16InstallCause"
  FileClose $0
  FileOpen $0 "$EXEDIR\\native-error.txt" w
  FileWrite $0 "$d16InstallNativeError"
  FileClose $0
FunctionEnd`);
    }
    const executable = await installer("fault-install", fault);
    if (interruption === "shells-temporarily-in-use") {
      const result = await execute(executable, []);
      const failure = await fs.readFile(path.join(root, "failed.txt"), "ascii").catch(() => "");
      const nativeError = await fs.readFile(path.join(root, "native-error.txt"), "ascii").catch(() => "");
      assert.equal(result.code, 0, `${root}: ${failure} ${nativeError}`);
      assert.deepEqual(await fs.readFile(path.join(app, shellExecutable)), await fs.readFile(next));
      await fs.access(path.join(app, "installation-completed.ini"));
      await assert.rejects(fs.access(path.join(app, ".codeflow-install-staging")), { code: "ENOENT" });
      return;
    }
    const retry = await installer("retry-install", include);
    if (interruption === "copy-failure") {
      const result = await execute(executable, []);
      assert.equal(result.code, 1, root);
      assert.equal(await fs.readFile(path.join(root, "failed.txt"), "ascii"), "PROGRAM_FILE_COPY_FAILED");
      assert.equal(await fs.readFile(path.join(root, "native-error.txt"), "ascii"), "2");
    } else if (interruption === "shells-publish-failure") {
      assert.equal((await execute(executable, [])).code, 1, root);
      assert.equal(await fs.readFile(path.join(root, "failed.txt"), "ascii"), "PROGRAM_SHELLS_PUBLISH_FAILED");
      assert.ok(Number(await fs.readFile(path.join(root, "native-error.txt"), "ascii")) > 0);
      await assert.rejects(fs.access(path.join(app, "CodeFlowAI.exe")), { code: "ENOENT" });
      assert.deepEqual(await fs.readFile(path.join(app, ".codeflow-install-staging", shellExecutable)), await fs.readFile(next));
    } else {
      const running = spawn(executable, [], { windowsHide: true, stdio: "ignore" });
      const closed = new Promise<void>((resolve, reject) => { running.once("error", reject); running.once("close", () => resolve()); });
      t.after(async () => { if (running.exitCode === null) running.kill(); await closed; });
      const deadline = Date.now() + 10_000;
      for (;;) {
        try { await fs.access(path.join(root, "commit-waiting.txt")); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        assert.ok(Date.now() < deadline, `replacement did not reach interruption boundary: ${root}`);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (interruption === "preparation-interrupted") {
        await assert.rejects(fs.access(path.join(root, "stop-called.txt")), { code: "ENOENT" });
        assert.equal((await execute(retry, [])).code, 1, "第二个安装器须拒绝接管仍在运行的安装事务");
        await assert.rejects(fs.access(path.join(root, "stop-called.txt")), { code: "ENOENT" });
        assert.equal(await fs.readFile(path.join(app, ".codeflow-install-staging/resources/new.txt"), "ascii"), "new resource");
        assert.equal(await fs.readFile(path.join(root, "failed.txt"), "ascii"), "PROGRAM_INSTALL_LOCK_UNAVAILABLE");
      }
      if (interruption === "publish-interrupted") {
        const staged = await fs.stat(path.join(root, "staged-shell.exe"), { bigint: true });
        const installed = await fs.stat(path.join(app, shellExecutable), { bigint: true });
        assert.equal(installed.ino, staged.ino, "发布后的壳应保留暂存文件身份");
        await assert.rejects(fs.access(path.join(app, ".codeflow-install-staging", "shells")), { code: "ENOENT" });
      }
      running.kill();
      await closed;
    }
    await assert.rejects(fs.access(path.join(app, ".codeflow-install-previous")), { code: "ENOENT" });
    if (interruption === "preparation-interrupted") {
      assert.equal((await execute(path.join(app, "CodeFlowAI.exe"), [])).code, 0);
    } else {
      await assert.rejects(fs.access(path.join(app, "resources/old.txt")), { code: "ENOENT" });
      await assert.rejects(fs.access(path.join(app, "installation-completed.ini")), { code: "ENOENT" });
    }
    await assert.rejects(fs.access(path.join(app, "old-uninstalled.txt")), { code: "ENOENT" });
    assert.equal((await execute(retry, [])).code, 0, `reinstall must replace the partial program: ${root}`);
    if (interruption === "preparation-interrupted") {
      assert.equal(await fs.readFile(path.join(root, "stop-called.txt"), "ascii"), "stop\n");
    }
    assert.equal((await execute(path.join(app, "CodeFlowAI.exe"), [])).code, 0);
    assert.equal(await fs.readFile(path.join(app, "new-launched.txt"), "ascii"), "new program started");
    assert.equal(await fs.readFile(path.join(app, "unknown-user.txt"), "utf8"), "账号、设备、任务保留");
    assert.deepEqual(await fs.readFile(path.join(app, shellExecutable)), await fs.readFile(next));
    await assert.rejects(fs.access(path.join(app, "shells/old")), { code: "ENOENT" });
    if (interruption === "copy-failure") {
      // 模拟应用首次启动消费完成标记，再让后续安装在准备后失败。
      await fs.unlink(path.join(app, "installation-completed.ini"));
      const beforeCommit = "      Call D16CommitPreparedProgram";
      assert.equal(original.split(beforeCommit).length, 2);
      const stopCalls = path.join(root, "stop-called.txt");
      const previousStops = await fs.readFile(stopCalls, "ascii");
      const stagedShell = '$d16UpgradePrepared\\shells\\installation\\CodeFlowAI.exe';
      const malformedPayloads = {
        "missing-shell": `Delete "${stagedShell}"`,
        "shell-is-directory": `Delete "${stagedShell}"\n      CreateDirectory "${stagedShell}"`,
        "missing-launch-state": 'Delete "$d16UpgradePrepared\\shell-launch.ini"',
      };
      for (const [scenario, commands] of Object.entries(malformedPayloads)) {
        const badPayload = path.join(root, `${scenario}.nsh`);
        await fs.writeFile(badPayload, original.replace(beforeCommit, `      ${commands}\n${beforeCommit}`), "utf8");
        const followup = await installer(scenario, badPayload);
        assert.equal((await execute(followup, [])).code, 1, scenario);
        assert.equal(await fs.readFile(path.join(root, "failed.txt"), "ascii"), "PROGRAM_PREPARATION_INCOMPLETE", scenario);
        assert.equal(await fs.readFile(stopCalls, "ascii"), previousStops, scenario);
        assert.equal(await fs.readFile(path.join(app, "resources/new.txt"), "ascii"), "new resource", scenario);
        assert.equal(await fs.readFile(path.join(app, "shell-launch.ini"), "ascii"), shellLaunchIni, scenario);
        await assert.rejects(fs.access(path.join(app, "installation-completed.ini")), { code: "ENOENT" });
      }
      await assert.rejects(fs.access(path.join(app, "resources/old.txt")), { code: "ENOENT" });

      const noSpace = path.join(root, "no-space.nsh");
      const diskQuery = `System::Call 'kernel32::GetDiskFreeSpaceExW(w "$d16UpgradeRoot", *l .r1, p 0, p 0) i.r0 ?e'`;
      assert.equal(original.split(diskQuery).length, 2);
      await fs.writeFile(noSpace, original.replace(diskQuery, "StrCpy $1 0\nStrCpy $0 1\nPush 0"), "utf8");
      assert.equal((await execute(await installer("no-space-install", noSpace), [])).code, 1);
      assert.equal(await fs.readFile(path.join(root, "failed.txt"), "ascii"), "PROGRAM_SPACE_INSUFFICIENT");
      assert.equal(await fs.readFile(stopCalls, "ascii"), previousStops);
      assert.equal(await fs.readFile(path.join(app, "resources/new.txt"), "ascii"), "new resource");
    }
  });
}

for (const kind of ["missing", "invalid", "nonzero", "success", "preflight", "marker-existing"] as const) {
  test(`real NSIS install continues without running ${kind} business executable`, { skip }, async () => {
    const f = await fixture(kind);
    const result = await execute(f.executable, [], f.env);
    await fs.writeFile(path.join(f.root, "result.json"), JSON.stringify(result, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    assert.equal(result.code, 0, `program installation must be independent: ${f.root}`);
    const marker = path.join(f.app, "installation-completed.ini");
    assert.equal(await fs.access(marker).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; }), true, "program file copy must leave its independent completion fact");
    assert.match(await fs.readFile(marker, "ascii"), /^\[installation\]\r\nschema=1\r\nrequestId=nsis-install-[0-9-]+\r\n$/u);
    assert.equal(await fs.readFile(path.join(f.app, "order.txt"), "ascii"), "continued\r\n");
    await assert.rejects(fs.access(path.join(f.app, "arguments.txt")), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(f.app, "profile.json"), "utf8"), '{"account":"账号","deviceId":"device-keep","tasks":[1]}');
  });
}

for (const kind of ["marker-directory", "marker-hardlink", "marker-commit-failure"] as const) {
  test(`installation completion refuses ${kind} without touching profile or claiming completion`, { skip }, async () => {
    const f = await fixture(kind), result = await execute(f.executable, [], f.env);
    assert.equal(result.code, 1, f.root);
    const context = JSON.parse(await fs.readFile(path.join(f.root, "failure-context.json"), "utf8"));
    assert.equal(context.rootCause, kind === "marker-commit-failure" ? "INSTALLATION_MARKER_WRITE_FAILED" : "INSTALLATION_MARKER_PATH_INVALID");
    assert.equal(await fs.readFile(path.join(f.app, "profile.json"), "utf8"), '{"account":"账号","deviceId":"device-keep","tasks":[1]}');
    await assert.rejects(fs.access(path.join(f.app, "order.txt")), { code: "ENOENT" });
    if (kind === "marker-commit-failure") await assert.rejects(fs.access(path.join(f.app, "installation-completed.ini")), { code: "ENOENT" });
  });
}

test("real NSIS process-stop failure remains explicit when its failure log cannot be created", { skip }, async () => {
  const f = await fixture("log-unavailable"), result = await execute(f.executable, [], f.env);
  assert.equal(result.code, 2, `a diagnostic failure must remain nonzero: ${f.root}`);
  await assert.rejects(fs.access(path.join(f.app, "order.txt")), { code: "ENOENT" });
  await assert.rejects(fs.access(path.join(f.root, 'missing-log-directory')), { code: 'ENOENT' });
  for (const entry of await fs.readdir(f.temporary)) assert.ok((await fs.lstat(path.join(f.temporary, entry))).isDirectory(), 'failed log creation must not publish a file');
  const context = JSON.parse(await fs.readFile(path.join(f.root, "failure-context.json"), "utf8"));
  assert.match(context.requestId, /^nsis-install-[A-Za-z0-9._-]+$/u);
  assert.equal(context.rootCause, "PROCESS_STOP_FAILED");
});

for (const kind of ["close-failure", "flush-failure"] as const) {
  test(`real NSIS process-stop reports native diagnostic ${kind}`, { skip }, async () => {
    const f = await fixture(kind), result = await execute(f.executable, [], f.env);
    assert.equal(result.code, 2, `failed native I/O cannot be reported as a persisted diagnostic: ${f.root}`);
    await assert.rejects(fs.access(path.join(f.app, "order.txt")), { code: "ENOENT" });
  });
}

for (const kind of ["drive-root", "junction-root"] as const) {
  test(`real native process cleanup rejects ${kind} before ownership checks`, { skip }, async () => {
    const f = await fixture(kind), result = await execute(f.executable, [], f.env);
    assert.equal(result.code, 1, f.root);
    const failure = JSON.parse(await fs.readFile(path.join(f.root, "failure-context.json"), "utf8"));
    assert.equal(failure.rootCause, "INSTALL_ROOT_INVALID");
    assert.equal(await fs.readFile(path.join(f.app, "profile.json"), "utf8"), '{"account":"账号","deviceId":"device-keep","tasks":[1]}');
  });
}

test("real native process enumeration failure aborts installation", { skip }, async () => {
  const f = await fixture("preflight", "enumeration"), result = await execute(f.executable, [], f.env);
  assert.equal(result.code, 1, f.root);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.root, "failure-context.json"), "utf8")).rootCause, "PROCESS_ENUMERATION_FAILED");
  await assert.rejects(fs.access(path.join(f.app, "order.txt")), { code: "ENOENT" });
});

for (const fault of [undefined, "path", "termination", "versioned-running"] as const) {
  test(`real native process cleanup ${fault ?? "waits for actual exit"}`, { skip }, async t => {
    const failureExpected = fault === "path" || fault === "termination";
    const f = await fixture(fault === "versioned-running" ? fault : "running", failureExpected ? fault : undefined);
    const child = spawn(f.child, [], { windowsHide: true, stdio: "ignore" });
    const closed = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => resolve()); });
    t.after(async () => { if (child.exitCode === null) child.kill(); await closed; });
    const deadline = Date.now() + 5000;
    for (;;) {
      try { await fs.access(path.join(path.dirname(f.child), "arguments.txt")); break; }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
      assert.ok(Date.now() < deadline, "isolated process did not start");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const result = await execute(f.executable, [], f.env);
    assert.equal(result.code, failureExpected ? 1 : 0, f.root);
    if (failureExpected) {
      const failure = JSON.parse(await fs.readFile(path.join(f.root, "failure-context.json"), "utf8"));
      assert.equal(failure.rootCause, fault === "path" ? "PROCESS_PATH_UNAVAILABLE" : "PROCESS_TERMINATION_FAILED");
      assert.equal(child.exitCode, null, "failed cleanup must not claim that the process exited");
    } else {
      assert.notEqual(child.exitCode, null, "program replacement must stop a versioned shell even if the root executable is missing");
      await closed;
      assert.equal(child.exitCode, 0, "the exact held process must exit before installation continues");
      assert.equal(await fs.readFile(path.join(f.app, "order.txt"), "ascii"),
        fault === "versioned-running" ? "continued\r\n" : "started\r\nclosed-work\r\ncontinued\r\n");
    }
  });
}
