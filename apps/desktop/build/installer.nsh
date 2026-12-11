; D16 NSIS hooks. The parent electron-builder template owns file removal and page order.
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "nsDialogs.nsh"

!ifndef CODEFLOW_STOP_INSTALLED_INCLUDE
  !define CODEFLOW_STOP_INSTALLED_INCLUDE "${__FILEDIR__}\stop-installed-processes.nsh"
!endif
!include "${CODEFLOW_STOP_INSTALLED_INCLUDE}"

; Keep installs and uninstalls of this application mutually exclusive across logon sessions.
!macro D16AcquireProgramMaintenanceLock ERROR
  !ifdef APP_ID
    System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Global\${APP_ID}.ProgramMaintenance") p.s ?e'
  !else
    System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Global\ai.codeflow.codeflowai.ProgramMaintenance") p.s ?e'
  !endif
  Pop ${ERROR}
  Pop $0
  ${If} $0 != 0
    ${If} ${ERROR} == 183
      System::Call 'kernel32::CloseHandle(p r0) i.r0 ?e'
      Pop $1
      ${If} $0 == 0
        StrCpy ${ERROR} $1
      ${EndIf}
    ${Else}
      ; The OS releases the new handle when the maintenance process exits.
      StrCpy ${ERROR} 0
    ${EndIf}
  ${EndIf}
!macroend

; Let users expand the elapsed-time rows without opening details by default.
!macro customHeader
  !ifndef BUILD_UNINSTALLER
    ShowInstDetails hide
  !endif
!macroend

; Native ownership checks and held process handles are independent of Electron, Client and PowerShell.
!macro D16StopInstalledProcesses UNINSTALL
  !if "${UNINSTALL}" == "true"
    StrCpy $d16StopGracefulOnly 0
    StrCpy $d16StopRequest $d16RequestId
    Call un.D16StopNativeProcesses
  !else
    StrCpy $d16StopGracefulOnly 1
    ${If} $d16InstallRequestId == ""
      Call D16NewInstallRequestId
    ${EndIf}
    StrCpy $d16StopRequest $d16InstallRequestId
    !insertmacro D16InstallPhase process-stop "正在检查并关闭旧版本"
    Call D16StopNativeProcesses
  !endif
  DetailPrint "CodeFlow process stop diagnostic: $R8"
  ${If} $d16StopFailure != ""
    !if "${UNINSTALL}" == "true"
      StrCpy $d16FailureCode DESKTOP_INSTALL_PROCESS_STOP_FAILED
      StrCpy $d16FailureDetails '"stage":"installation-process-stop","rootCause":"$d16StopFailure","processId":$d16StopPid,"win32Error":$d16StopError'
      Call un.D16FailUninstall
    !else
      StrCpy $d16InstallExitCode "null"
      StrCpy $d16InstallCause $d16StopFailure
      StrCpy $d16InstallNativeError $d16StopError
      StrCpy $d16InstallStage "installation-process-stop"
      StrCpy $d16InstallErrorCode DESKTOP_INSTALL_PROCESS_STOP_FAILED
      Call D16FailInstallation
    !endif
  ${EndIf}
!macroend

!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    ${If} ${isUpdated}
      Call un.D16NewRequestId
      !insertmacro D16StopInstalledProcesses true
    ${EndIf}
  !else
    !include "${CODEFLOW_UPGRADE_INSTALLED_INCLUDE}"
    ${If} ${FileExists} "$INSTDIR\*.*"
      Call D16NewInstallRequestId
      !insertmacro D16StopInstalledProcesses false
    ${EndIf}
  !endif
!macroend


!ifdef BUILD_UNINSTALLER
  Var d16RequestId
  Var d16Parameters
  Var d16FailureLog
  Var d16FailureCode
  Var d16FailureDetails
  Var d16DeleteRuntimeData
  Var d16RuntimeDataCheckbox
  Var d16PreservedWorkspace

; Persist bounded failure context before exiting; never create a maintenance result.
Function un.D16FailUninstall
    ClearErrors
    GetTempFileName $d16FailureLog
    IfErrors choice_diagnostic_failed
    FileOpen $3 "$d16FailureLog" w
    IfErrors choice_diagnostic_failed
    FileWrite $3 '{"errorCode":"$d16FailureCode","requestId":"$d16RequestId","appId":"ai.codeflow.codeflowai",$d16FailureDetails}$\r$\n'
    IfErrors choice_diagnostic_close_failed
    System::Call 'kernel32::FlushFileBuffers(p r3) i.r2'
    ${If} $2 == 0
      Goto choice_diagnostic_close_failed
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r3) i.r2'
    ${If} $2 == 0
      Goto choice_diagnostic_failed
    ${EndIf}
    SetErrorLevel 1
    MessageBox MB_ICONSTOP|MB_OK "CodeFlow 卸载已中止，请保留日志并重新打开卸载程序（$d16RequestId）。日志：$d16FailureLog" /SD IDOK
    Quit
    choice_diagnostic_close_failed:
      System::Call 'kernel32::CloseHandle(p r3) i.r2'
    choice_diagnostic_failed:
    DetailPrint '{"errorCode":"DESKTOP_UNINSTALL_DIAGNOSTIC_FAILED","requestId":"$d16RequestId","appId":"ai.codeflow.codeflowai","failureCode":"$d16FailureCode",$d16FailureDetails}'
    SetErrorLevel 2
    MessageBox MB_ICONSTOP|MB_OK "CodeFlow 卸载已中止，且诊断日志保存失败（$d16RequestId，$d16FailureCode）。" /SD IDOK
    Quit
FunctionEnd

!endif

; Generate a short request id without reading or writing a result file.
!ifdef BUILD_UNINSTALLER
Function un.D16NewRequestId
  System::Call 'kernel32::GetTickCount() i.r0'
  System::Call 'kernel32::GetCurrentProcessId() i.r2'
  StrCpy $d16RequestId "nsis-$2-$0"
FunctionEnd
!endif

; Use the template's upgrade predicate and actual silent state before any file removal.
!ifdef BUILD_UNINSTALLER
!macro customUnInit
  StrCpy $d16DeleteRuntimeData 0
  ${GetParameters} $d16Parameters
  ClearErrors
  ${GetOptions} $d16Parameters "--delete-app-data" $0
  ${IfNot} ${Errors}
    Call un.D16NewRequestId
    StrCpy $d16FailureCode DESKTOP_UNINSTALL_INVOCATION_REJECTED
    StrCpy $d16FailureDetails '"stage":"uninstall-init","rootCause":"DELETE_APP_DATA_UNSUPPORTED"'
    Call un.D16FailUninstall
  ${EndIf}
  ${If} ${isUpdated}
    !insertmacro customCheckAppRunning
    Return
  ${EndIf}
!macroend

; Program removal preserves all user data unless the user explicitly opts into runtime-data deletion; upgrades skip this page.
!macro customUnWelcomePage
  UninstPage custom un.D16UninstallWelcomePage un.D16UninstallWelcomePageLeave
  ; Explain the exact retention boundary; upgrades skip this page.
  Function un.D16UninstallWelcomePage
    ${If} ${isUpdated}
      Abort
    ${EndIf}
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Call un.D16NewRequestId
      StrCpy $d16FailureCode DESKTOP_UNINSTALL_PAGE_FAILED
      StrCpy $d16FailureDetails '"stage":"uninstall-page","rootCause":"DIALOG_CREATE_FAILED"'
      Call un.D16FailUninstall
    ${EndIf}
    ${NSD_CreateLabel} 0 0u 100% 16u "默认仅卸载程序：账号、设备身份、配置和业务任务原样保留。"
    Pop $0
    ${NSD_CreateCheckBox} 0 26u 100% 16u "同时删除当前 Windows 用户的 CodeFlow 运行时数据（不可恢复）"
    Pop $d16RuntimeDataCheckbox
    ${NSD_CreateLabel} 12u 48u 88% 52u "将删除应用数据目录（默认工作区文件保留），以及所有已登记工作区中的 .codeflowai 目录。工作区中的源码、文档、.git、.codeflow 和其他文件不会删除。"
    Pop $0
    nsDialogs::Show
  FunctionEnd

  Function un.D16UninstallWelcomePageLeave
    ${NSD_GetState} $d16RuntimeDataCheckbox $d16DeleteRuntimeData
  FunctionEnd
!macroend

!else
Var d16InstallLog
Var d16InstallRequestId
Var d16InstallCause
Var d16InstallExitCode
Var d16InstallStage
Var d16InstallErrorCode
Var d16InstallNativeError
Var d16InstallMarkerHandle
Var d16InstallMarkerTemporary
Var d16InstallDiagnosticValue
Var d16InstallPhase
Var d16InstallPhaseStarted

; Show the active stage and keep one elapsed-time row per completed stage in NSIS details.
!macro D16InstallPhase PHASE MESSAGE
  Push $0
  System::Call 'kernel32::GetTickCount() i.r0'
  ${If} $d16InstallPhase != ""
    Push $1
    IntOp $1 $0 - $d16InstallPhaseStarted
    SetDetailsPrint listonly
    DetailPrint "CodeFlow installation: requestId=$d16InstallRequestId stage=$d16InstallPhase elapsedMs=$1"
    Pop $1
  ${EndIf}
  StrCpy $d16InstallPhase "${PHASE}"
  StrCpy $d16InstallPhaseStarted $0
  SetDetailsPrint textonly
  DetailPrint "${MESSAGE}"
  SetDetailsPrint none
  Pop $0
!macroend

!ifndef CODEFLOW_UPGRADE_INSTALLED_INCLUDE
  !define CODEFLOW_UPGRADE_INSTALLED_INCLUDE "${__FILEDIR__}\upgrade-installed-files.nsh"
!endif
!include "${CODEFLOW_UPGRADE_INSTALLED_INCLUDE}"

Function D16NewInstallRequestId
  System::Call 'kernel32::GetCurrentProcessId() i.r0'
  System::Call 'kernel32::GetTickCount() i.r2'
  StrCpy $d16InstallRequestId "nsis-install-$0-$2"
FunctionEnd

; Emit UTF-16 code units as JSON escapes so paths remain exact across Windows code pages and quotes.
Function D16WriteDiagnosticString
  Push $0
  Push $2
  Push $3
  Push $4
  Push $5
  FileWrite $1 '$\"'
  IfErrors diagnostic_string_failed
  StrCpy $0 $d16InstallDiagnosticValue
  System::Call '*(&w${NSIS_MAX_STRLEN} r0) p.r2'
  ${If} $2 == 0
    Goto diagnostic_string_failed
  ${EndIf}
  StrCpy $4 $2
  StrLen $3 $d16InstallDiagnosticValue
  diagnostic_string_next:
    IntCmp $3 0 diagnostic_string_done
    System::Call '*$4(&i2 .r5)'
    IntFmt $5 '\u%04x' $5
    FileWrite $1 $5
    IfErrors diagnostic_string_free_failed
    IntOp $4 $4 + 2
    IntOp $3 $3 - 1
    Goto diagnostic_string_next
  diagnostic_string_done:
    System::Free $2
    FileWrite $1 '$\"'
    Goto diagnostic_string_return
  diagnostic_string_free_failed:
    System::Free $2
  diagnostic_string_failed:
    SetErrors
  diagnostic_string_return:
    Pop $5
    Pop $4
    Pop $3
    Pop $2
  Pop $0
FunctionEnd

; Persist bounded NSIS diagnostics and exact conflicting roots; logging failure is a distinct failed install.
Function D16FailInstallation
  StrCpy $d16UpgradeSavedCause $d16InstallCause
  Push $d16InstallNativeError
  Call D16RestoreUpgrade
  Pop $d16InstallNativeError
  StrCpy $d16InstallCause $d16UpgradeSavedCause
  ${If} $d16InstallNativeError == ""
    StrCpy $d16InstallNativeError 0
  ${EndIf}
  System::Call 'kernel32::GetCurrentProcessId() i.r0'
  System::Call 'kernel32::GetTickCount() i.r2'
  ${If} $d16InstallRequestId == ""
    StrCpy $d16InstallRequestId "nsis-install-$0-$2"
  ${EndIf}
  ClearErrors
  GetTempFileName $d16InstallLog
  IfErrors diagnostic_failed
  FileOpen $1 "$d16InstallLog" w
  IfErrors diagnostic_failed
  FileWrite $1 '{"errorCode":"$d16InstallErrorCode","requestId":"$d16InstallRequestId","appId":"ai.codeflow.codeflowai","stage":"$d16InstallStage","rootCause":"$d16InstallCause","recoveryRootCause":"$d16UpgradeFailure","exitCode":$d16InstallExitCode,"win32Error":$d16InstallNativeError,"registryRoot":'
  IfErrors diagnostic_close_failed
  StrCpy $d16InstallDiagnosticValue $d16UpgradeRegistryRoot
  Call D16WriteDiagnosticString
  IfErrors diagnostic_close_failed
  FileWrite $1 ',"registeredInstallRoot":'
  IfErrors diagnostic_close_failed
  StrCpy $d16InstallDiagnosticValue $d16UpgradeRegisteredRoot
  Call D16WriteDiagnosticString
  IfErrors diagnostic_close_failed
  FileWrite $1 ',"targetInstallRoot":'
  IfErrors diagnostic_close_failed
  StrCpy $d16InstallDiagnosticValue $INSTDIR
  Call D16WriteDiagnosticString
  IfErrors diagnostic_close_failed
  FileWrite $1 '}$\r$\n'
  IfErrors diagnostic_close_failed
  System::Call 'kernel32::FlushFileBuffers(p r1) i.r2'
  ${If} $2 == 0
    Goto diagnostic_close_failed
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p r1) i.r2'
  ${If} $2 == 0
    Goto diagnostic_failed
  ${EndIf}
  SetErrorLevel 1
  ${If} $d16InstallCause == "GRACEFUL_CLOSE_TIMEOUT"
    MessageBox MB_ICONSTOP|MB_OK "升级准备超时，请手工关闭仍在运行的会话并正常退出 CodeFlow 后重新安装（$d16InstallRequestId）。日志：$d16InstallLog" /SD IDOK
  ${ElseIf} $d16InstallCause == "LEGACY_INSTALL_COMPLETION_UNCONFIRMED"
    MessageBox MB_ICONSTOP|MB_OK "无法确认上一次安装是否完成，本次安装已停止。请保留当前安装目录和日志以便排查（$d16InstallRequestId）。日志：$d16InstallLog" /SD IDOK
  ${Else}
    MessageBox MB_ICONSTOP|MB_OK "CodeFlow 安装失败（$d16InstallRequestId）。日志：$d16InstallLog" /SD IDOK
  ${EndIf}
  Abort
  diagnostic_close_failed:
    System::Call 'kernel32::CloseHandle(p r1) i.r2'
  diagnostic_failed:
    DetailPrint '{"errorCode":"DESKTOP_INSTALL_DIAGNOSTIC_FAILED","requestId":"$d16InstallRequestId","appId":"ai.codeflow.codeflowai","stage":"$d16InstallStage","rootCause":"$d16InstallCause","exitCode":$d16InstallExitCode}'
    SetErrorLevel 2
    MessageBox MB_ICONSTOP|MB_OK "CodeFlow 安装失败，且诊断日志保存失败（$d16InstallCause）。" /SD IDOK
    Abort
FunctionEnd

; Commit only a durable program-copy fact; business repair and marker consumption belong to normal startup.
Function D16RecordInstallation
  StrCpy $d16InstallStage installation-files-completed
  StrCpy $d16InstallErrorCode DESKTOP_INSTALL_COMPLETION_FAILED
  StrCpy $d16InstallExitCode "null"
  StrCpy $d16InstallNativeError 0
  ${If} $d16InstallRequestId == ""
    Call D16NewInstallRequestId
  ${EndIf}
  StrCpy $d16StopFailure ""
  Call D16ValidateStopRoot
  ${If} $d16StopFailure != ""
    StrCpy $d16InstallCause $d16StopFailure
    Call D16FailInstallation
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\installation-completed.ini") i.r0 ?e'
  Pop $d16InstallNativeError
  ${If} $0 == -1
    IntCmp $d16InstallNativeError 2 marker_create marker_path_invalid marker_path_invalid
  ${EndIf}
  IntOp $0 $0 & 0x410
  IntCmp $0 0 +1 marker_path_invalid marker_path_invalid
  System::Call 'kernel32::CreateFileW(w "$INSTDIR\installation-completed.ini", i 0x80000000, i 1, p 0, i 3, i 0x00200080, p 0) p.s ?e'
  Pop $d16InstallNativeError
  Pop $d16InstallMarkerHandle
  IntCmp $d16InstallMarkerHandle -1 marker_path_invalid
  System::Alloc 52
  Pop $2
  StrCmp $2 0 marker_identity_close
  System::Call 'kernel32::GetFileInformationByHandle(p $d16InstallMarkerHandle, p r2) i.r0 ?e'
  Pop $d16InstallNativeError
  StrCpy $3 0
  ${If} $0 != 0
    IntOp $0 $2 + 40
    System::Call '*$0(i .r3)'
    System::Call '*$2(i .r0)'
    IntOp $0 $0 & 0x410
    ${If} $0 != 0
      StrCpy $3 0
    ${EndIf}
  ${EndIf}
  System::Free $2
  System::Call 'kernel32::CloseHandle(p $d16InstallMarkerHandle) i.r0 ?e'
  Pop $d16InstallNativeError
  IntCmp $0 0 marker_path_invalid
  IntCmp $3 1 marker_create marker_path_invalid marker_path_invalid
  marker_identity_close:
    System::Call 'kernel32::CloseHandle(p $d16InstallMarkerHandle) i.r0'
    Goto marker_path_invalid
  marker_create:
    ${If} $d16UpgradeState == publishing
      ; Recovery reuses the transaction's marker and removes a partial write before retrying.
      StrCpy $d16InstallMarkerTemporary "$d16UpgradeBackup\completion.tmp"
      StrCpy $d16UpgradeMode remove
      StrCpy $d16UpgradeExpectedType 0
      StrCpy $d16UpgradePath $d16InstallMarkerTemporary
      Call D16UpgradeWalk
      StrCmp $d16UpgradeFailure "" 0 marker_write_failed
    ${Else}
      StrCpy $d16InstallMarkerTemporary "$INSTDIR\installation-completed.ini.$d16InstallRequestId.tmp"
    ${EndIf}
    System::Call 'kernel32::CreateFileW(w "$d16InstallMarkerTemporary", i 0x40000000, i 0, p 0, i 1, i 0x00200080, p 0) p.s ?e'
    Pop $d16InstallNativeError
    Pop $d16InstallMarkerHandle
    IntCmp $d16InstallMarkerHandle -1 marker_write_failed
    ClearErrors
    FileWrite $d16InstallMarkerHandle "[installation]$\r$\nschema=1$\r$\nrequestId=$d16InstallRequestId$\r$\n"
    IfErrors marker_write_close_failed
    System::Call 'kernel32::FlushFileBuffers(p $d16InstallMarkerHandle) i.r0 ?e'
    Pop $d16InstallNativeError
    IntCmp $0 0 marker_write_close_failed
    System::Call 'kernel32::CloseHandle(p $d16InstallMarkerHandle) i.r0 ?e'
    Pop $d16InstallNativeError
    IntCmp $0 0 marker_write_failed
    System::Call 'kernel32::MoveFileExW(w "$d16InstallMarkerTemporary", w "$INSTDIR\installation-completed.ini", i 9) i.r0 ?e'
    Pop $d16InstallNativeError
    IntCmp $0 0 marker_write_failed
    Return
  marker_write_close_failed:
    System::Call 'kernel32::CloseHandle(p $d16InstallMarkerHandle) i.r0'
  marker_write_failed:
    StrCpy $d16InstallCause INSTALLATION_MARKER_WRITE_FAILED
    Call D16FailInstallation
  marker_path_invalid:
    StrCpy $d16InstallCause INSTALLATION_MARKER_PATH_INVALID
    Call D16FailInstallation
FunctionEnd

; Commit program files, then retire same-root registration in the other scope; profiles are never opened.
!macro customInstall
  ; The template registers builder semver first; retain the exact planned shell display version.
  !ifdef CODEFLOW_SHELL_VERSION
    ClearErrors
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion" "${CODEFLOW_SHELL_VERSION}"
    ${If} ${Errors}
      StrCpy $d16InstallStage installation-display-version
      StrCpy $d16InstallErrorCode DESKTOP_INSTALL_COMPLETION_FAILED
      StrCpy $d16InstallCause DISPLAY_VERSION_WRITE_FAILED
      Call D16FailInstallation
    ${EndIf}
  !endif
  !ifmacrodef registryAddInstallInfo
    ; The builder has registered this scope before customInstall. Never retire the old entry without that fact.
    ReadRegStr $R1 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $R2 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${If} $installMode == "all"
      StrCpy $R3 '$\"$INSTDIR\${UNINSTALL_FILENAME}$\" /allusers'
    ${Else}
      StrCpy $R3 '$\"$INSTDIR\${UNINSTALL_FILENAME}$\" /currentuser'
    ${EndIf}
    ${If} $R1 != $INSTDIR
    ${OrIf} $R2 != $R3
      StrCpy $d16InstallStage installation-registration
      StrCpy $d16InstallErrorCode DESKTOP_INSTALL_REGISTRATION_FAILED
      StrCpy $d16InstallCause CURRENT_SCOPE_REGISTRATION_NOT_CONFIRMED
      StrCpy $d16InstallExitCode "null"
      StrCpy $d16InstallNativeError 0
      Call D16FailInstallation
    ${EndIf}
  !endif
  Call D16FinishProgramReplacement
  !ifmacrodef registryAddInstallInfo
    ${If} $installMode == "all"
      !insertmacro D16RetireInstallRegistration HKCU
    ${Else}
      !insertmacro D16RetireInstallRegistration HKLM
    ${EndIf}
  !endif
  !insertmacro D16InstallPhase "" "安装完成"
!macroend
!endif

!ifdef BUILD_UNINSTALLER
; Stop this installation, then optionally run the explicit runtime-data maintenance before program removal.
!macro customUnInstall
  !insertmacro D16AcquireProgramMaintenanceLock $d16StopError
  ${If} $d16StopError != 0
    Call un.D16NewRequestId
    StrCpy $d16FailureCode DESKTOP_UNINSTALL_PROGRAM_LOCK_FAILED
    StrCpy $d16FailureDetails '"stage":"uninstall-program-lock","rootCause":"PROGRAM_INSTALL_LOCK_UNAVAILABLE","win32Error":$d16StopError'
    Call un.D16FailUninstall
  ${EndIf}
  ${IfNot} ${isUpdated}
    Call un.D16NewRequestId
    !insertmacro D16StopInstalledProcesses true
    ${If} $d16DeleteRuntimeData == 1
      Call un.D16DeleteRuntimeData
    ${EndIf}
  ${EndIf}
!macroend

; 运行时数据由已安装应用维护进程删除，避免卸载器直接跟随工作区链接；随后删除应用 profile 根目录。
Function un.D16DeleteRuntimeData
  ${If} $installMode == "all"
    SetShellVarContext current
  ${EndIf}
  Call un.D16NewRequestId
  IfFileExists "$APPDATA\@codeflowai\desktop\desktop-data-location.json" 0 check_default_db
  Goto run_maintenance
  check_default_db:
  IfFileExists "$APPDATA\@codeflowai\desktop\runtime\codeflowai.db" 0 skip_maintenance
  run_maintenance:
  ClearErrors
  ExecWait '"$INSTDIR\CodeFlowAI.exe" --codeflow-uninstall-maintenance "$d16RequestId" remove-runtime --resume-pending' $0
  IfErrors maintenance_start_failed
  ${If} $0 != 0
    StrCpy $d16FailureCode DESKTOP_UNINSTALL_RUNTIME_DATA_FAILED
    StrCpy $d16FailureDetails '"stage":"runtime-data","rootCause":"MAINTENANCE_EXIT_$0"'
    Call un.D16FailUninstall
  ${EndIf}
  Goto skip_maintenance
  maintenance_start_failed:
    StrCpy $d16FailureCode DESKTOP_UNINSTALL_RUNTIME_DATA_FAILED
    StrCpy $d16FailureDetails '"stage":"runtime-data","rootCause":"PROCESS_START_FAILED"'
    Call un.D16FailUninstall
  skip_maintenance:
  IfFileExists "$APPDATA\@codeflowai" 0 no_root
  StrCpy $d16PreservedWorkspace ""
  IfFileExists "$APPDATA\@codeflowai\desktop\runtime\workspace" 0 check_orphan
  StrCpy $d16PreservedWorkspace "$APPDATA\@codeflowai.workspace-preserve"
  IfFileExists "$d16PreservedWorkspace" 0 preserve
    StrCpy $d16PreservedWorkspace "$APPDATA\@codeflowai.workspace-preserve-$d16RequestId"
    IfFileExists "$d16PreservedWorkspace" 0 preserve
      StrCpy $d16FailureCode DESKTOP_UNINSTALL_RUNTIME_DATA_FAILED
      StrCpy $d16FailureDetails '"stage":"runtime-data","rootCause":"WORKSPACE_PRESERVE_COLLISION"'
      Call un.D16FailUninstall
  preserve:
    Rename "$APPDATA\@codeflowai\desktop\runtime\workspace" "$d16PreservedWorkspace"
    IfErrors preserve_failed
    Goto delete_root
  check_orphan:
    StrCpy $d16PreservedWorkspace "$APPDATA\@codeflowai.workspace-preserve"
    IfFileExists "$d16PreservedWorkspace" 0 no_orphan
    Goto delete_root
  no_orphan:
    StrCpy $d16PreservedWorkspace ""
  delete_root:
    RMDir /r "$APPDATA\@codeflowai\desktop"
    IfErrors remove_failed
  StrCmp $d16PreservedWorkspace "" done
    CreateDirectory "$APPDATA\@codeflowai\desktop\runtime"
    Rename "$d16PreservedWorkspace" "$APPDATA\@codeflowai\desktop\runtime\workspace"
    IfErrors restore_failed
  done:
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
    Return
  preserve_failed:
    StrCpy $d16FailureCode DESKTOP_UNINSTALL_RUNTIME_DATA_FAILED
    StrCpy $d16FailureDetails '"stage":"runtime-data","rootCause":"WORKSPACE_PRESERVE_FAILED"'
    Call un.D16FailUninstall
  remove_failed:
    StrCmp $d16PreservedWorkspace "" remove_failed_reported
      CreateDirectory "$APPDATA\@codeflowai\desktop\runtime"
      Rename "$d16PreservedWorkspace" "$APPDATA\@codeflowai\desktop\runtime\workspace"
      IfErrors restore_failed
    remove_failed_reported:
    StrCpy $d16FailureCode DESKTOP_UNINSTALL_RUNTIME_DATA_FAILED
    StrCpy $d16FailureDetails '"stage":"runtime-data","rootCause":"APPDATA_REMOVE_FAILED"'
    Call un.D16FailUninstall
  no_root:
    StrCpy $d16PreservedWorkspace "$APPDATA\@codeflowai.workspace-preserve"
    IfFileExists "$d16PreservedWorkspace" 0 done
    Goto restore_workspace
  restore_workspace:
    CreateDirectory "$APPDATA\@codeflowai\desktop\runtime"
    Rename "$d16PreservedWorkspace" "$APPDATA\@codeflowai\desktop\runtime\workspace"
    IfErrors restore_failed
    Goto done
  restore_failed:
    StrCpy $d16FailureCode DESKTOP_UNINSTALL_RUNTIME_DATA_FAILED
    StrCpy $d16FailureDetails '"stage":"runtime-data","rootCause":"WORKSPACE_RESTORE_FAILED"'
    Call un.D16FailUninstall
FunctionEnd
!endif

; Keep the assisted-installer vocabulary explicit when a bundled template references it.
!ifndef D16_ASSISTED_LANGUAGE_KEYS
  !define D16_ASSISTED_LANGUAGE_KEYS "chooseUninstallationOptions;whichInstallationShouldBeRemoved;whichInstallationRemove;forAll;onlyForMe;loginWithAdminAccount;perUserInstall;uninstall;freshInstallForCurrent;perMachineInstall;freshInstallForAll"
!endif
