import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";

const source = await fs.readFile(new URL("../build/installer.nsh", import.meta.url), "utf8");
const builderConfig = await fs.readFile(new URL("../electron-builder.yml", import.meta.url), "utf8");

test("Windows installed name excludes version and display version uses the exact shell plan", () => {
  assert.match(builderConfig, /uninstallDisplayName:\s*CodeFlow\s*$/mu);
  assert.match(source, /WriteRegStr SHELL_CONTEXT "\$\{UNINSTALL_REGISTRY_KEY\}" "DisplayVersion" "\$\{CODEFLOW_SHELL_VERSION\}"/u);
});

test("NSIS program lifecycle runs only the explicit installed runtime-data maintenance when selected", () => {
  assert.match(source, /!include "nsDialogs\.nsh"/u);
  assert.doesNotMatch(source, /StrFunc\.nsh|FUNCTION_STRING_StrStr/u);
  assert.doesNotMatch(source, /--codeflow-register-installation|--codeflow-check-installation/u);
  assert.match(source, /--codeflow-uninstall-maintenance[^\n]*remove-runtime/u);
  assert.match(source, /Function un\.D16NewRequestId[\s\S]*?Call un\.D16NewRequestId/u);
  assert.match(source, /Call un\.D16StopNativeProcesses/u);
  assert.match(source, /ExecWait/u);
  assert.match(source, /MessageBox MB_ICONSTOP\|MB_OK[\s\S]*?Abort/u);
  assert.doesNotMatch(source, /Stop-Process|taskkill/iu);
});

test("NSIS uninstall page explains retention and gates explicit runtime-data maintenance", () => {
  assert.match(source, /!macro customUnWelcomePage[\s\S]*?UninstPage custom/u);
  assert.match(source, /NSD_CreateCheckBox/u);
  assert.match(source, /d16DeleteRuntimeData/u);
  assert.match(source, /默认仅卸载程序/u);
  assert.match(source, /工作区中的源码、文档、\.git、\.codeflow 和其他文件不会删除/u);
  assert.match(source, /DELETE_APP_DATA_UNSUPPORTED/u);
  assert.match(source, /Call un\.D16DeleteRuntimeData/u);
});

test("assisted language contract names all required keys and wires the include", () => {
  const keys = "chooseUninstallationOptions;whichInstallationShouldBeRemoved;whichInstallationRemove;forAll;onlyForMe;loginWithAdminAccount;perUserInstall;uninstall;freshInstallForCurrent;perMachineInstall;freshInstallForAll".split(";");
  for (const key of keys) assert.match(source, new RegExp(key, "u"));
  assert.doesNotMatch(source, /assistedMessages\.yml/u);
  assert.match(builderConfig, /oneClick:\s*false/u);
  assert.match(builderConfig, /include:\s*build\/installer\.nsh/u);
});
