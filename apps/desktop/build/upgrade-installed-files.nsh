!ifndef CODEFLOW_UPGRADE_FILES_INCLUDED
!define CODEFLOW_UPGRADE_FILES_INCLUDED

!ifndef BUILD_UNINSTALLER
Var d16UpgradePath
Var d16UpgradeRelative
Var d16UpgradeHandle
Var d16UpgradeEntry
Var d16UpgradeFailure
Var d16UpgradeMode
Var d16UpgradeRegisteredRoot
Var d16UpgradeUninstallString
Var d16UpgradeRegistryRoot
Var d16UpgradeRootAbsent
Var d16UpgradeExpectedType
Var d16UpgradeFindBuffer
Var d16UpgradeBase
Var d16UpgradeTarget
Var d16UpgradeTargetBase
Var d16UpgradeRoot
Var d16UpgradePrepared
Var d16UpgradeBackup
Var d16UpgradeRestore
Var d16UpgradeState
Var d16UpgradeSchema
Var d16UpgradeSnapshotRequest
Var d16UpgradeSavedCause
Var d16UpgradeRecognized
Var d16UpgradeSnapshotHasPayload

; Validate, copy or remove only owned paths; reject reparse points in every traversal.
Function D16UpgradeWalk
  System::Call 'kernel32::GetFileAttributesW(w "$d16UpgradePath") i.r0 ?e'
  Pop $d16InstallNativeError
  ${If} $0 == -1
    ${If} $d16InstallNativeError != 2
    ${AndIf} $d16InstallNativeError != 3
      StrCpy $d16UpgradeFailure PROGRAM_PATH_UNAVAILABLE
    ${EndIf}
    Return
  ${EndIf}
  IntOp $1 $0 & 0x400
  ${If} $1 != 0
    StrCpy $d16UpgradeFailure PROGRAM_PATH_REPARSE
    Return
  ${EndIf}
  IntOp $1 $0 & 0x10
  ${If} $d16UpgradeExpectedType != -1
  ${AndIf} $1 != $d16UpgradeExpectedType
    StrCpy $d16UpgradeFailure PROGRAM_PATH_TYPE_INVALID
    Return
  ${EndIf}
  ${If} $1 == 0
    ${If} $d16UpgradeMode == snapshot
    ${OrIf} $d16UpgradeMode == install
    ${OrIf} $d16UpgradeMode == restore
    System::Call 'kernel32::CopyFileW(w "$d16UpgradePath", w "$d16UpgradeTarget", i 1) i.r0 ?e'
      Pop $d16InstallNativeError
      ${If} $0 == 0
        StrCpy $d16UpgradeFailure PROGRAM_FILE_COPY_FAILED
      ${EndIf}
    ${EndIf}
    ${If} $d16UpgradeMode == remove
      ClearErrors
      Delete "$d16UpgradePath"
      ${If} ${Errors}
        StrCpy $d16UpgradeFailure PROGRAM_FILE_REMOVE_FAILED
      ${EndIf}
    ${EndIf}
    Return
  ${EndIf}
  ${If} $d16UpgradeMode == install-move
    System::Call 'kernel32::MoveFileExW(w "$d16UpgradePath", w "$d16UpgradeTarget", i 8) i.r0 ?e'
    Pop $d16InstallNativeError
    ${If} $0 == 0
      StrCpy $d16UpgradeFailure PROGRAM_DIRECTORY_PUBLISH_FAILED
    ${EndIf}
    Return
  ${EndIf}
  ${If} $d16UpgradeMode == snapshot
  ${OrIf} $d16UpgradeMode == install
  ${OrIf} $d16UpgradeMode == restore
    ClearErrors
    CreateDirectory "$d16UpgradeTarget"
    ${If} ${Errors}
      StrCpy $d16UpgradeFailure PROGRAM_DIRECTORY_CREATE_FAILED
      Return
    ${EndIf}
  ${EndIf}
  System::Alloc 592
  Pop $d16UpgradeFindBuffer
  ${If} $d16UpgradeFindBuffer == 0
    StrCpy $d16UpgradeFailure PROGRAM_ENUMERATION_ALLOCATION_FAILED
    Return
  ${EndIf}
  System::Call 'kernel32::FindFirstFileW(w "$d16UpgradePath\*", p $d16UpgradeFindBuffer) p.s ?e'
  Pop $d16InstallNativeError
  Pop $d16UpgradeHandle
  ${If} $d16UpgradeHandle == -1
    StrCpy $d16UpgradeFailure PROGRAM_DIRECTORY_READ_FAILED
    System::Free $d16UpgradeFindBuffer
    Return
  ${EndIf}
  upgrade_walk_next:
    IntOp $0 $d16UpgradeFindBuffer + 44
    System::Call 'kernel32::lstrcpynW(w .r1, p r0, i 260) p'
    StrCpy $d16UpgradeEntry $1
    StrCmp $d16UpgradeEntry "." upgrade_walk_continue
    StrCmp $d16UpgradeEntry ".." upgrade_walk_continue
    ${If} $d16UpgradeMode == validate
    ${AndIf} $d16UpgradePath == $d16UpgradeBackup
      Call D16RecognizeSnapshotEntry
      StrCmp $d16UpgradeFailure "" 0 upgrade_walk_done
    ${EndIf}
    StrLen $0 $d16UpgradePath
    StrLen $1 $d16UpgradeEntry
    IntOp $0 $0 + $1
    IntOp $0 $0 + 2
    ${If} $0 >= ${NSIS_MAX_STRLEN}
      StrCpy $d16UpgradeFailure PROGRAM_PATH_TOO_LONG
      Goto upgrade_walk_done
    ${EndIf}
    Push $d16UpgradePath
    Push $d16UpgradeHandle
    Push $d16UpgradeEntry
    Push $d16UpgradeExpectedType
    Push $d16UpgradeFindBuffer
    Push $d16UpgradeTarget
    StrCpy $d16UpgradeExpectedType -1
    StrCpy $d16UpgradePath "$d16UpgradePath\$d16UpgradeEntry"
    StrCpy $d16UpgradeTarget "$d16UpgradeTarget\$d16UpgradeEntry"
    Call D16UpgradeWalk
    Pop $d16UpgradeTarget
    Pop $d16UpgradeFindBuffer
    Pop $d16UpgradeExpectedType
    Pop $d16UpgradeEntry
    Pop $d16UpgradeHandle
    Pop $d16UpgradePath
    StrCmp $d16UpgradeFailure "" 0 upgrade_walk_done
  upgrade_walk_continue:
    System::Call 'kernel32::FindNextFileW(p $d16UpgradeHandle, p $d16UpgradeFindBuffer) i.r0 ?e'
    Pop $d16InstallNativeError
    ${If} $0 == 0
      ${If} $d16InstallNativeError != 18
        StrCpy $d16UpgradeFailure PROGRAM_DIRECTORY_READ_FAILED
      ${EndIf}
      Goto upgrade_walk_done
    ${EndIf}
    Goto upgrade_walk_next
  upgrade_walk_done:
    System::Call 'kernel32::FindClose(p $d16UpgradeHandle) i.r0 ?e'
    Pop $d16InstallNativeError
    ${If} $0 == 0
      StrCpy $d16UpgradeFailure PROGRAM_ENUMERATION_CLOSE_FAILED
    ${EndIf}
    System::Free $d16UpgradeFindBuffer
    ${If} $d16UpgradeMode == remove
    ${AndIf} $d16UpgradeFailure == ""
      ClearErrors
      RMDir "$d16UpgradePath"
      ${If} ${Errors}
        StrCpy $d16UpgradeFailure PROGRAM_DIRECTORY_REMOVE_FAILED
      ${EndIf}
    ${EndIf}
FunctionEnd

; Keep the root uninstaller usable until the final atomic replacement.
!macro D16UpgradeOwnedFiles
  !insertmacro D16UpgradeDirectory "shells"
  !insertmacro D16UpgradeDirectory "resources"
  !insertmacro D16UpgradeDirectory "locales"
  !insertmacro D16UpgradeEntity "CodeFlowAI.exe"
  ${If} $d16UpgradeMode != remove
  ${OrIf} $d16UpgradeBase != $d16UpgradeRoot
  ${AndIf} $d16UpgradeMode != install
  ${AndIf} $d16UpgradeMode != restore
    !insertmacro D16UpgradeEntity "Uninstall CodeFlowAI.exe"
  ${EndIf}
  ${If} $d16UpgradeMode == validate
  ${OrIf} $d16UpgradeMode == remove
    !insertmacro D16UpgradeEntity ".codeflow-install-uninstaller.exe"
  ${EndIf}
  !insertmacro D16UpgradeEntity "shell-launch.ini"
  !insertmacro D16UpgradeEntity "shell-switch.ini"
  !insertmacro D16UpgradeEntity "installation-completed.ini"
  !insertmacro D16UpgradeEntity "chrome_100_percent.pak"
  !insertmacro D16UpgradeEntity "chrome_200_percent.pak"
  !insertmacro D16UpgradeEntity "d3dcompiler_47.dll"
  !insertmacro D16UpgradeEntity "dxcompiler.dll"
  !insertmacro D16UpgradeEntity "electron_wer.dll"
  !insertmacro D16UpgradeEntity "ffmpeg.dll"
  !insertmacro D16UpgradeEntity "icudtl.dat"
  !insertmacro D16UpgradeEntity "libEGL.dll"
  !insertmacro D16UpgradeEntity "libGLESv2.dll"
  !insertmacro D16UpgradeEntity "resources.pak"
  !insertmacro D16UpgradeEntity "snapshot_blob.bin"
  !insertmacro D16UpgradeEntity "v8_context_snapshot.bin"
  !insertmacro D16UpgradeEntity "vk_swiftshader.dll"
  !insertmacro D16UpgradeEntity "vk_swiftshader_icd.json"
  !insertmacro D16UpgradeEntity "vulkan-1.dll"
  !insertmacro D16UpgradeEntity "LICENSE"
  !insertmacro D16UpgradeEntity "LICENSES.chromium.html"
  !insertmacro D16UpgradeEntity "version"
  !insertmacro D16UpgradeEntity "uninstallerIcon.ico"
!macroend

; Walk only a fixed child of the canonical installation root, preserving the first precise failure.
!macro D16UpgradeEntity RELATIVE
  ${If} $d16UpgradeMode == recognize
    ${If} $d16UpgradeEntry == "${RELATIVE}"
      StrCpy $d16UpgradeRecognized 1
    ${EndIf}
  ${ElseIf} $d16UpgradeFailure == ""
    StrCpy $d16UpgradeExpectedType 0
    StrCpy $d16UpgradeRelative "${RELATIVE}"
    StrCpy $d16UpgradePath "$d16UpgradeBase\${RELATIVE}"
    StrCpy $d16UpgradeTarget "$d16UpgradeTargetBase\${RELATIVE}"
    Call D16UpgradeWalk
  ${EndIf}
!macroend

; Publish only validated, same-volume program subtrees by moving them as a unit.
!macro D16UpgradeDirectory RELATIVE
  ${If} $d16UpgradeMode == recognize
    ${If} $d16UpgradeEntry == "${RELATIVE}"
      StrCpy $d16UpgradeRecognized 1
    ${EndIf}
  ${ElseIf} $d16UpgradeFailure == ""
    StrCpy $d16UpgradeExpectedType 16
    StrCpy $d16UpgradeRelative "${RELATIVE}"
    StrCpy $d16UpgradePath "$d16UpgradeBase\${RELATIVE}"
    StrCpy $d16UpgradeTarget "$d16UpgradeTargetBase\${RELATIVE}"
    ${If} $d16UpgradeMode == install
      StrCpy $d16UpgradeMode install-move
      Call D16UpgradeWalk
      StrCpy $d16UpgradeMode install
    ${Else}
      Call D16UpgradeWalk
    ${EndIf}
  ${EndIf}
!macroend

; Snapshot cleanup must reject unknown root entries before deleting any recognized entity.
Function D16RecognizeSnapshotEntry
  StrCpy $d16UpgradeMode recognize
  StrCpy $d16UpgradeRecognized 0
  !insertmacro D16UpgradeOwnedFiles
  ${If} $d16UpgradeEntry == transaction.ini
  ${OrIf} $d16UpgradeEntry == transaction.tmp
    StrCpy $d16UpgradeRecognized 1
  ${Else}
    StrCpy $d16UpgradeSnapshotHasPayload 1
    ${If} $d16UpgradeEntry == prepared
    ${OrIf} $d16UpgradeEntry == completion.tmp
      StrCpy $d16UpgradeRecognized 1
    ${EndIf}
  ${EndIf}
  ${If} $d16UpgradeRecognized != 1
    StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_CONTENT_CONFLICT
  ${EndIf}
  StrCpy $d16UpgradeMode validate
FunctionEnd

; Preflight must not remove any old files before a complete new payload exists.
Function D16UpgradeSameRoot
  !insertmacro D16StopInstalledProcesses false
  StrCpy $d16UpgradeFailure ""
  StrCpy $d16UpgradeMode validate
  StrCpy $d16UpgradeBase $INSTDIR
  !insertmacro D16UpgradeOwnedFiles
  ${If} $d16UpgradeFailure != ""
    StrCpy $d16InstallCause $d16UpgradeFailure
    StrCpy $d16InstallStage program-files-upgrade
    StrCpy $d16InstallErrorCode DESKTOP_INSTALL_PROGRAM_REPLACE_FAILED
    StrCpy $d16InstallExitCode "null"
    DetailPrint "CodeFlow program replacement failed: $d16UpgradeRelative"
    Call D16FailInstallation
  ${EndIf}
FunctionEnd

; Fail explicitly with the original root restored as the diagnostic entity.
Function D16FailProgramReplacement
  StrCpy $INSTDIR $d16UpgradeRoot
  StrCpy $d16InstallCause $d16UpgradeFailure
  StrCpy $d16InstallStage program-files-upgrade
  StrCpy $d16InstallErrorCode DESKTOP_INSTALL_PROGRAM_REPLACE_FAILED
  StrCpy $d16InstallExitCode "null"
  Call D16FailInstallation
FunctionEnd

; Atomically persist snapshot intent/completion before any original program mutation.
Function D16WriteUpgradeState
  StrCpy $d16UpgradeMode remove
  StrCpy $d16UpgradeExpectedType 0
  StrCpy $d16UpgradePath "$d16UpgradeBackup\transaction.tmp"
  Call D16UpgradeWalk
  StrCmp $d16UpgradeFailure "" 0 upgrade_state_done
  System::Call 'kernel32::CreateFileW(w "$d16UpgradeBackup\transaction.tmp", i 0x40000000, i 0, p 0, i 1, i 0x00200080, p 0) p.s ?e'
  Pop $d16InstallNativeError
  Pop $d16UpgradeHandle
  IntCmp $d16UpgradeHandle -1 upgrade_state_failed
  ClearErrors
  FileWrite $d16UpgradeHandle '[upgrade]$\r$\nschema=$d16UpgradeSchema$\r$\nstate=$d16UpgradeState$\r$\nrequestId=$d16InstallRequestId$\r$\n'
  IfErrors upgrade_state_close_failed
  System::Call 'kernel32::FlushFileBuffers(p $d16UpgradeHandle) i.r0 ?e'
  Pop $d16InstallNativeError
  IntCmp $0 0 upgrade_state_close_failed
  System::Call 'kernel32::CloseHandle(p $d16UpgradeHandle) i.r0 ?e'
  Pop $d16InstallNativeError
  IntCmp $0 0 upgrade_state_failed
  System::Call 'kernel32::MoveFileExW(w "$d16UpgradeBackup\transaction.tmp", w "$d16UpgradeBackup\transaction.ini", i 9) i.r0 ?e'
  Pop $d16InstallNativeError
  IntCmp $0 0 upgrade_state_failed upgrade_state_done upgrade_state_done
  upgrade_state_close_failed:
    System::Call 'kernel32::CloseHandle(p $d16UpgradeHandle) i.r0'
  upgrade_state_failed:
    StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_STATE_WRITE_FAILED
  upgrade_state_done:
FunctionEnd

; Remove only recognized snapshot files; unexpected contents remain an explicit conflict.
Function D16RemoveUpgradeBackup
  StrCpy $d16UpgradeBase $d16UpgradeBackup
  StrCpy $d16UpgradeMode remove
  !insertmacro D16UpgradeOwnedFiles
  StrCmp $d16UpgradeFailure "" 0 upgrade_backup_remove_done
  StrCpy $d16UpgradeExpectedType 16
  StrCpy $d16UpgradePath "$d16UpgradeBackup\prepared"
  Call D16UpgradeWalk
  StrCmp $d16UpgradeFailure "" 0 upgrade_backup_remove_done
  StrCpy $d16UpgradeExpectedType 0
  StrCpy $d16UpgradePath "$d16UpgradeBackup\completion.tmp"
  Call D16UpgradeWalk
  StrCmp $d16UpgradeFailure "" 0 upgrade_backup_remove_done
  StrCpy $d16UpgradePath "$d16UpgradeBackup\transaction.tmp"
  Call D16UpgradeWalk
  StrCmp $d16UpgradeFailure "" 0 upgrade_backup_remove_done
  StrCpy $d16UpgradePath "$d16UpgradeBackup\transaction.ini"
  Call D16UpgradeWalk
  StrCmp $d16UpgradeFailure "" 0 upgrade_backup_remove_done
  ClearErrors
  RMDir "$d16UpgradeBackup"
  ${If} ${Errors}
    StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_REMOVE_FAILED
  ${EndIf}
  upgrade_backup_remove_done:
FunctionEnd

; Restore the complete durable snapshot; retain it on any failure for the next retry.
Function D16RestoreUpgrade
  StrCmp $d16UpgradeRestore 1 0 upgrade_restore_done
  StrCpy $d16UpgradeFailure ""
  ${If} $d16UpgradeState == publishing
    ; Rollback also removes the pending uninstaller, so restore the journal before touching it.
    StrCpy $d16UpgradeState ready
    Call D16WriteRecoveredUpgradeState
    StrCmp $d16UpgradeFailure "" 0 upgrade_restore_done
  ${EndIf}
  StrCpy $d16UpgradeBase $d16UpgradeRoot
  StrCpy $d16UpgradeMode validate
  !insertmacro D16UpgradeOwnedFiles
  StrCmp $d16UpgradeFailure "" 0 upgrade_restore_done
  StrCpy $d16UpgradeMode remove
  !insertmacro D16UpgradeOwnedFiles
  StrCmp $d16UpgradeFailure "" 0 upgrade_restore_done
  StrCpy $d16UpgradeBase $d16UpgradeBackup
  StrCpy $d16UpgradeTargetBase $d16UpgradeRoot
  StrCpy $d16UpgradeMode restore
  !insertmacro D16UpgradeOwnedFiles
  ${If} $d16UpgradeFailure == ""
    StrCpy $d16UpgradeRestore 0
  ${EndIf}
  upgrade_restore_done:
FunctionEnd

; Preserve the transaction ID when the current installer recovers a previous attempt.
Function D16WriteRecoveredUpgradeState
  Push $d16InstallRequestId
  ${If} $d16UpgradeSnapshotRequest != ""
    StrCpy $d16InstallRequestId $d16UpgradeSnapshotRequest
  ${EndIf}
  Call D16WriteUpgradeState
  Pop $d16InstallRequestId
FunctionEnd

; A previous interrupted attempt restores first; a committed/preparing snapshot only needs cleanup.
Function D16RecoverUpgrade
  StrCpy $d16UpgradeSnapshotHasPayload 0
  StrCpy $d16UpgradeMode validate
  StrCpy $d16UpgradeExpectedType 16
  StrCpy $d16UpgradePath $d16UpgradeBackup
  Call D16UpgradeWalk
  StrCmp $d16UpgradeFailure "" 0 upgrade_recover_done
  IfFileExists "$d16UpgradeBackup\*.*" 0 upgrade_recover_done
  ${IfNot} ${FileExists} "$d16UpgradeBackup\transaction.ini"
    ; Without a published journal, only the initial marker's temporary file may be removed.
    StrCmp $d16UpgradeSnapshotHasPayload 0 +3
      StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_STATE_INVALID
      Return
    StrCpy $d16UpgradeMode remove
    StrCpy $d16UpgradeExpectedType 0
    StrCpy $d16UpgradePath "$d16UpgradeBackup\transaction.tmp"
    Call D16UpgradeWalk
    StrCmp $d16UpgradeFailure "" 0 upgrade_recover_done
    ClearErrors
    RMDir "$d16UpgradeBackup"
    ${If} ${Errors}
      StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_STATE_INVALID
    ${EndIf}
    Return
  ${EndIf}
  ClearErrors
  ReadINIStr $d16UpgradeSchema "$d16UpgradeBackup\transaction.ini" upgrade schema
  ${If} ${Errors}
    StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_STATE_INVALID
    Return
  ${EndIf}
  ${If} $d16UpgradeSchema == 1
    ${If} ${FileExists} "$d16UpgradeBackup\prepared"
    ${OrIf} ${FileExists} "$d16UpgradeBackup\completion.tmp"
      StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_CONTENT_CONFLICT
      Return
    ${EndIf}
  ${ElseIf} $d16UpgradeSchema != 2
    StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_STATE_INVALID
    Return
  ${EndIf}
  ReadINIStr $d16UpgradeState "$d16UpgradeBackup\transaction.ini" upgrade state
  ReadINIStr $d16UpgradeSnapshotRequest "$d16UpgradeBackup\transaction.ini" upgrade requestId
  ${If} $d16UpgradeSnapshotRequest == ""
    StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_STATE_INVALID
    Return
  ${EndIf}
  ${If} $d16UpgradeSchema == 2
  ${AndIf} $d16UpgradeState == publishing
    ; The atomic rename consumes the pending uninstaller at the publication boundary.
    StrCpy $d16UpgradePath "$d16UpgradeRoot\.codeflow-install-uninstaller.exe"
    StrCpy $d16UpgradeExpectedType 0
    Call D16UpgradeWalk
    StrCmp $d16UpgradeFailure "" 0 upgrade_recover_done
    ${If} ${FileExists} "$d16UpgradePath"
      StrCpy $d16UpgradeRestore 1
      Call D16RestoreUpgrade
    ${Else}
      ${IfNot} ${FileExists} "$d16UpgradeRoot\Uninstall CodeFlowAI.exe"
        StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_STATE_INVALID
        Return
      ${EndIf}
      StrCpy $0 $d16UpgradeSnapshotRequest 13
      StrCpy $1 $d16UpgradeSnapshotRequest "" 13
      StrLen $2 $1
      System::Call 'shlwapi::StrSpnW(w r1, w "0123456789-") i.r3'
      ${If} $0 != "nsis-install-"
      ${OrIf} $2 < 3
      ${OrIf} $2 > 32
      ${OrIf} $2 != $3
        StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_STATE_INVALID
        Return
      ${EndIf}
      Push $d16InstallRequestId
      StrCpy $d16InstallRequestId $d16UpgradeSnapshotRequest
      Call D16CompleteProgramReplacement
      Pop $d16InstallRequestId
    ${EndIf}
  ${ElseIf} $d16UpgradeState == ready
    ${If} $d16UpgradeSchema == 1
      ReadINIStr $0 "$d16UpgradeRoot\installation-completed.ini" installation requestId
      StrCmp $0 $d16UpgradeSnapshotRequest upgrade_recover_cleanup
      ; The legacy startup marker may have been consumed after a successful install.
      StrCpy $d16UpgradeFailure LEGACY_INSTALL_COMPLETION_UNCONFIRMED
      StrCpy $d16InstallNativeError 0
      Return
    ${EndIf}
    StrCpy $d16UpgradeRestore 1
    Call D16RestoreUpgrade
  ${ElseIf} $d16UpgradeState != preparing
    StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_STATE_INVALID
  ${EndIf}
  upgrade_recover_cleanup:
  ${If} $d16UpgradeFailure == ""
    ; Once recovery completes, a cleanup interruption must not restore a partially deleted snapshot.
    ${If} $d16UpgradeState != preparing
      StrCpy $d16UpgradeState preparing
      Call D16WriteRecoveredUpgradeState
      StrCmp $d16UpgradeFailure "" 0 upgrade_recover_done
    ${EndIf}
    Call D16RemoveUpgradeBackup
  ${EndIf}
  upgrade_recover_done:
FunctionEnd

; Stage under the install root so published directories inherit its permissions and stay on its volume.
Function D16PrepareProgramReplacement
  StrCpy $d16UpgradeRoot $INSTDIR
  StrCpy $d16UpgradeBackup "$INSTDIR\.codeflow-install-previous"
  StrCpy $d16UpgradePrepared "$d16UpgradeBackup\prepared"
  StrCpy $d16UpgradeRestore 0
  StrCpy $d16UpgradeFailure ""
  StrCpy $d16UpgradeSnapshotRequest ""
  StrCpy $d16StopFailure ""
  Call D16ValidateStopRoot
  ${If} $d16StopFailure != ""
    StrCpy $d16UpgradeFailure $d16StopFailure
    Call D16FailProgramReplacement
  ${EndIf}
  ${If} $d16InstallRequestId == ""
    Call D16NewInstallRequestId
  ${EndIf}
  !insertmacro D16InstallPhase prepare "正在准备安装"
  !insertmacro D16AcquireProgramMaintenanceLock $d16InstallNativeError
  ${If} $d16InstallNativeError != 0
    StrCpy $d16UpgradeFailure PROGRAM_INSTALL_LOCK_UNAVAILABLE
    Call D16FailProgramReplacement
  ${EndIf}
  ClearErrors
  CreateDirectory "$INSTDIR"
  ${If} ${Errors}
    StrCpy $d16UpgradeFailure PROGRAM_PREPARATION_CREATE_FAILED
    Call D16FailProgramReplacement
  ${EndIf}
  Call D16RecoverUpgrade
  ${If} $d16UpgradeFailure != ""
    StrCpy $d16UpgradeRestore 0
    Call D16FailProgramReplacement
  ${EndIf}
  StrCpy $d16UpgradeSnapshotRequest ""
  System::Call 'kernel32::CreateDirectoryW(w "$d16UpgradeBackup", p 0) i.r0 ?e'
  Pop $d16InstallNativeError
  ${If} $0 == 0
    StrCpy $d16UpgradeFailure PROGRAM_SNAPSHOT_CREATE_FAILED
    Call D16FailProgramReplacement
  ${EndIf}
  StrCpy $d16UpgradeState preparing
  StrCpy $d16UpgradeSchema 2
  Call D16WriteUpgradeState
  ${If} $d16UpgradeFailure != ""
    Call D16FailProgramReplacement
  ${EndIf}
  ClearErrors
  CreateDirectory "$d16UpgradePrepared"
  SetOutPath "$d16UpgradePrepared"
  ${If} ${Errors}
    StrCpy $d16UpgradeFailure PROGRAM_PREPARATION_CREATE_FAILED
    Call D16FailProgramReplacement
  ${EndIf}
FunctionEnd

; Snapshot old files before cleanup and publish the validated, same-volume new payload.
Function D16CommitPreparedProgram
  StrCpy $INSTDIR $d16UpgradeRoot
  !insertmacro D16InstallPhase validate "正在检查安装文件"
  StrCpy $d16UpgradeBase $d16UpgradePrepared
  StrCpy $d16UpgradeMode validate
  !insertmacro D16UpgradeOwnedFiles
  ${IfNot} ${FileExists} "$d16UpgradePrepared\CodeFlowAI.exe"
  ${OrIfNot} ${FileExists} "$d16UpgradePrepared\Uninstall CodeFlowAI.exe"
    StrCpy $d16UpgradeFailure PROGRAM_PREPARATION_INCOMPLETE
  ${EndIf}
  StrCmp $d16UpgradeFailure "" 0 upgrade_commit_failed
  ; Recheck the live root after extraction and before gaining any cleanup authority.
  Call D16UpgradeSameRoot
  !insertmacro D16InstallPhase snapshot "正在备份旧程序文件"
  StrCpy $d16UpgradeBase $d16UpgradeRoot
  StrCpy $d16UpgradeTargetBase $d16UpgradeBackup
  StrCpy $d16UpgradeMode snapshot
  !insertmacro D16UpgradeOwnedFiles
  StrCmp $d16UpgradeFailure "" 0 upgrade_commit_failed
  StrCpy $d16UpgradeState ready
  Call D16WriteUpgradeState
  StrCmp $d16UpgradeFailure "" 0 upgrade_commit_failed
  StrCpy $d16UpgradeRestore 1
  !insertmacro D16InstallPhase replace "正在替换程序文件"
  ClearErrors
  SetOutPath "$INSTDIR"
  ${If} ${Errors}
    StrCpy $d16UpgradeFailure PROGRAM_DIRECTORY_OPEN_FAILED
    Goto upgrade_commit_failed
  ${EndIf}
  StrCpy $d16UpgradeMode remove
  !insertmacro D16UpgradeOwnedFiles
  StrCmp $d16UpgradeFailure "" 0 upgrade_commit_failed
  StrCpy $d16UpgradeBase $d16UpgradePrepared
  StrCpy $d16UpgradeTargetBase $d16UpgradeRoot
  StrCpy $d16UpgradeMode install
  !insertmacro D16UpgradeOwnedFiles
  StrCmp $d16UpgradeFailure "" 0 upgrade_commit_failed
  System::Call 'kernel32::MoveFileExW(w "$d16UpgradePrepared\Uninstall CodeFlowAI.exe", w "$d16UpgradeRoot\.codeflow-install-uninstaller.exe", i 8) i.r0 ?e'
  Pop $d16InstallNativeError
  ${If} $0 == 0
    StrCpy $d16UpgradeFailure PROGRAM_UNINSTALLER_PREPARE_FAILED
    Goto upgrade_commit_failed
  ${EndIf}
  StrCpy $d16UpgradeMode remove
  StrCpy $d16UpgradeExpectedType 16
  StrCpy $d16UpgradePath $d16UpgradePrepared
  Call D16UpgradeWalk
  StrCmp $d16UpgradeFailure "" 0 upgrade_commit_failed
  Return
  upgrade_commit_failed:
    Call D16FailProgramReplacement
FunctionEnd

; Publish the startup marker and seal the snapshot with the legacy cleanup-only state.
Function D16CompleteProgramReplacement
  Call D16RecordInstallation
  StrCpy $d16UpgradeSchema 1
  StrCpy $d16UpgradeState preparing
  Call D16WriteUpgradeState
  ${If} $d16UpgradeFailure != ""
    Call D16FailProgramReplacement
  ${EndIf}
FunctionEnd

; Write the publication intent before the atomic uninstaller rename.
Function D16FinishProgramReplacement
  ${If} $d16UpgradePrepared == ""
    Call D16RecordInstallation
    Return
  ${EndIf}
  StrCpy $d16UpgradeState publishing
  Call D16WriteUpgradeState
  ${If} $d16UpgradeFailure != ""
    Call D16FailProgramReplacement
  ${EndIf}
  System::Call 'kernel32::MoveFileExW(w "$d16UpgradeRoot\.codeflow-install-uninstaller.exe", w "$d16UpgradeRoot\Uninstall CodeFlowAI.exe", i 9) i.r0 ?e'
  Pop $d16InstallNativeError
  IntCmp $0 0 upgrade_finish_failed
  StrCpy $d16UpgradeRestore 0
  Call D16CompleteProgramReplacement
  Return
  upgrade_finish_failed:
    StrCpy $d16UpgradeFailure PROGRAM_UNINSTALLER_COMMIT_FAILED
    Call D16FailProgramReplacement
FunctionEnd

; Inspect only the selected target. Other historical roots never grant cleanup authority or block a new install.
Function D16InspectRegisteredRoot
  StrCpy $d16UpgradeRootAbsent 0
  System::Call 'kernel32::GetFileAttributesW(w "$d16UpgradeRegisteredRoot") i.r0 ?e'
  Pop $d16InstallNativeError
  ${If} $0 != -1
    StrCpy $d16InstallNativeError 0
    Return
  ${EndIf}
  ${If} $d16InstallNativeError != 2
  ${AndIf} $d16InstallNativeError != 3
    StrCpy $d16InstallCause LEGACY_INSTALL_ROOT_UNAVAILABLE
    Goto registered_root_failed
  ${EndIf}
  ; User-approved: deleted programs may be reinstalled despite stale registry/uninstaller records.
  ; Only this attempt ignores the record; successful normal registration replaces it. No old paths are deleted.
  DetailPrint 'LEGACY_INSTALL_ROOT_ABSENT: requestId=$d16InstallRequestId registry=$d16UpgradeRegistryRoot old=$d16UpgradeRegisteredRoot target=$INSTDIR'
  StrCpy $d16UpgradeRootAbsent 1
  StrCpy $d16InstallNativeError 0
  Return
  registered_root_failed:
    StrCpy $d16InstallStage program-files-upgrade
    StrCpy $d16InstallErrorCode DESKTOP_INSTALL_PROGRAM_REPLACE_FAILED
    StrCpy $d16InstallExitCode "null"
    Call D16FailInstallation
FunctionEnd

; Retire only the other scope's same-root registration after the replacement has committed.
!macro D16RetireInstallRegistration ROOT_KEY
  ReadRegStr $R1 ${ROOT_KEY} "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R1 == $INSTDIR
  ${AndIf} $R1 != ""
    StrCpy $d16UpgradeRegistryRoot "${ROOT_KEY}"
    StrCpy $d16UpgradeRegisteredRoot $R1
    ReadRegStr $R2 ${ROOT_KEY} "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ClearErrors
    StrCpy $R3 0
    ${If} $R2 != ""
      DeleteRegKey ${ROOT_KEY} "${UNINSTALL_REGISTRY_KEY}"
      ${If} ${Errors}
        StrCpy $R3 1
      ${EndIf}
    ${EndIf}
    ${If} $R3 == 0
      DeleteRegKey ${ROOT_KEY} "${INSTALL_REGISTRY_KEY}"
      ${If} ${Errors}
        StrCpy $R3 1
      ${EndIf}
    ${EndIf}
    ${If} $R3 == 1
      StrCpy $d16InstallStage installation-registration
      StrCpy $d16InstallErrorCode DESKTOP_INSTALL_REGISTRATION_FAILED
      StrCpy $d16InstallCause OTHER_SCOPE_REGISTRATION_RETIRE_FAILED
      StrCpy $d16InstallExitCode "null"
      StrCpy $d16InstallNativeError 0
      Call D16FailInstallation
    ${EndIf}
    DetailPrint 'LEGACY_INSTALL_SCOPE_RETIRED: requestId=$d16InstallRequestId registry=$d16UpgradeRegistryRoot target=$INSTDIR'
  ${EndIf}
  ClearErrors
!macroend

; Upgrade the selected target only; other-root and unknown records do not block installation.
!macro D16NativeUninstallOldVersion ROOT_KEY
      ; Keep upstream's function symbol referenced for warnings-as-errors builds; never call its code.
      GetFunctionAddress $R0 uninstallOldVersion
      ClearErrors
      StrCpy $R0 0
      ${If} $d16InstallRequestId == ""
        Call D16NewInstallRequestId
      ${EndIf}
      StrCpy $d16UpgradeRegistryRoot "${ROOT_KEY}"
      StrCpy $d16UpgradeRootAbsent 0
      !insertmacro readReg $d16UpgradeRegisteredRoot "${ROOT_KEY}" "${INSTALL_REGISTRY_KEY}" InstallLocation
      !insertmacro readReg $d16UpgradeUninstallString "${ROOT_KEY}" "${UNINSTALL_REGISTRY_KEY}" UninstallString
      ${If} $d16UpgradeRegisteredRoot == $INSTDIR
      ${AndIf} $d16UpgradeRegisteredRoot != ""
        Call D16InspectRegisteredRoot
        ${If} $d16UpgradeRootAbsent != 1
          Call D16UpgradeSameRoot
        ${EndIf}
      ${ElseIf} $d16UpgradeRegisteredRoot != ""
      ${OrIf} $d16UpgradeUninstallString != ""
        ; User-approved: preserve unrelated/unknown old programs and let normal registration bind this target.
        DetailPrint 'LEGACY_INSTALL_REGISTRATION_PRESERVED: requestId=$d16InstallRequestId registry=$d16UpgradeRegistryRoot old=$d16UpgradeRegisteredRoot target=$INSTDIR'
      ${EndIf}
      ClearErrors
      StrCpy $R0 0
!macroend
!endif
!else
; The second include runs after upstream installUtil definitions, before their first expansion in installSection.
  !ifmacrodef installApplicationFiles
    !macroundef installApplicationFiles
    ; Prepare bundled files independently; web installers are outside this product's supported target.
    !macro installApplicationFiles
      Call D16PrepareProgramReplacement
      StrCpy $INSTDIR $d16UpgradePrepared
      !insertmacro D16InstallPhase extract "正在解包安装文件"
      ClearErrors
      !ifdef APP_BUILD_DIR
        File /r "${APP_BUILD_DIR}\*.*"
      !else
        !ifdef APP_PACKAGE_URL
          !error "CodeFlow transactional installation requires a bundled application payload"
        !else
          !insertmacro extractEmbeddedAppPackage
        !endif
      !endif
      File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
      ${If} ${Errors}
        StrCpy $d16UpgradeFailure PROGRAM_PREPARATION_COPY_FAILED
        Call D16FailProgramReplacement
      ${EndIf}
      Call D16CommitPreparedProgram
      !insertmacro D16InstallPhase finalize "正在完成安装登记"
    !macroend
  !endif
  !ifmacrodef extractUsing7za
    !macroundef extractUsing7za
    ; Extract only into the independent prepared directory; never use upstream's ignore-error overwrite fallback.
    !macro extractUsing7za FILE
      ClearErrors
      Nsis7z::Extract "${FILE}"
      ${If} ${Errors}
        StrCpy $d16UpgradeFailure PROGRAM_PREPARATION_EXTRACT_FAILED
        Call D16FailProgramReplacement
      ${EndIf}
    !macroend
  !endif
  !ifmacrodef uninstallOldVersion
    !macroundef uninstallOldVersion
    !macro uninstallOldVersion ROOT_KEY
      !insertmacro D16NativeUninstallOldVersion "${ROOT_KEY}"
    !macroend
  !endif
!endif
