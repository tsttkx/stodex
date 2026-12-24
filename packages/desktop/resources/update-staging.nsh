!ifndef BUILD_UNINSTALLER
; The Windows desktop ships one embedded 7z archive per installer.
!ifdef APP_64
  !define STODEX_ARCHIVE "${APP_64}"
  !define STODEX_ARCHIVE_HASH "${APP_64_HASH}"
!else ifdef APP_ARM64
  !define STODEX_ARCHIVE "${APP_ARM64}"
  !define STODEX_ARCHIVE_HASH "${APP_ARM64_HASH}"
!else ifdef APP_32
  !define STODEX_ARCHIVE "${APP_32}"
  !define STODEX_ARCHIVE_HASH "${APP_32_HASH}"
!endif

!macro customHeader
  !ifdef STODEX_ARCHIVE
    ; Override just the two extraction hooks, not the signed uninstaller.
    !system 'node "${PROJECT_DIR}\scripts\installer-staging.mjs" "${STODEX_ARCHIVE}"' = 0
    !ifndef STODEX_FIXTURE
      !addincludedir "${__FILEDIR__}"
      !cd "${STODEX_ARCHIVE}.staging"
    !endif
  !endif
  Var stodexStaging
  Var stodexOldTmp
  Var stodexOldTemp
  Var stodexKeepPayload

  Function StodexRestoreTemp
    StrCmp $stodexStaging "" done
    ${If} $stodexOldTmp == ""
      System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", p 0)'
    ${Else}
      System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", w "$stodexOldTmp")'
    ${EndIf}
    ${If} $stodexOldTemp == ""
      System::Call 'kernel32::SetEnvironmentVariableW(w "TEMP", p 0)'
    ${Else}
      System::Call 'kernel32::SetEnvironmentVariableW(w "TEMP", w "$stodexOldTemp")'
    ${EndIf}
    ; Only discard our private payload. Never erase an incomplete rollback.
    Delete "$stodexStaging\app.7z"
    StrCmp $stodexKeepPayload "1" +2
      RMDir /r "$stodexStaging\new"
    RMDir "$stodexStaging"
    StrCpy $stodexStaging ""
    done:
  FunctionEnd

  Function StodexPrepareTemp
    ; Called after the wizard has selected the target and UAC has completed.
    ${GetParent} "$INSTDIR" $1
    StrCmp $1 "" done
    ; The wizard also accepts an entirely new directory tree.
    IfFileExists "$1\*.*" parentReady
    ClearErrors
    CreateDirectory "$1"
    IfErrors done
    parentReady:
    System::Call 'ole32::CoCreateGuid(g .r2) i.r3'
    StrCmp $3 0 0 done
    StrCpy $1 "$1\.stodex-$2"
    ; A fresh sibling, never a subdirectory of the tree being uninstalled.
    ; Machine installations must still be readable by standard users after rename.
    StrCpy $4 "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;OW)"
    ${If} $installMode == "all"
      StrCpy $4 "$4(A;OICI;GRGX;;;BU)"
    ${Else}
      ; An elevated per-user install can be owned by Administrators. Grant
      ; the installing account access also when it later runs unelevated.
      System::Call 'advapi32::OpenProcessToken(p -1, i 8, *p .r5) i.r3'
      StrCmp $3 0 done
      System::Alloc 128
      Pop $6
      System::Call 'advapi32::GetTokenInformation(p r5, i 1, p r6, i 128, *i .r7) i.r3'
      System::Call 'kernel32::CloseHandle(p r5)'
      ${If} $3 != 0
        System::Call '*$6(p .r7)'
        System::Call 'advapi32::ConvertSidToStringSidW(p r7, *p .r5) i.r3'
      ${EndIf}
      System::Free $6
      StrCmp $3 0 done
      System::Call '*$5(&w128 .r7)'
      System::Call 'kernel32::LocalFree(p r5)'
      StrCpy $4 "$4(A;OICI;FA;;;$7)"
    ${EndIf}
    System::Call 'advapi32::ConvertStringSecurityDescriptorToSecurityDescriptorW(w r4, i 1, *p .r2, p 0) i.r3'
    StrCmp $3 0 done
    ; electron-builder ships the 32-bit Unicode NSIS stub.
    System::Call '*(i 12, p r2, i 0) p.r4'
    System::Call 'kernel32::CreateDirectoryW(w r1, p r4) i.r3'
    System::Free $4
    System::Call 'kernel32::LocalFree(p r2)'
    StrCmp $3 0 done
    StrCpy $stodexStaging "$1"
    ReadEnvStr $stodexOldTmp TMP
    ReadEnvStr $stodexOldTemp TEMP
    ; The old uninstaller moves its files to its own $PLUGINSDIR.
    System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", w "$stodexStaging") i.r2'
    System::Call 'kernel32::SetEnvironmentVariableW(w "TEMP", w "$stodexStaging") i.r3'
    ${If} $2 == 0
    ${OrIf} $3 == 0
      Call StodexRestoreTemp
    ${EndIf}
    done:
  FunctionEnd
!macroend

!macro stodexFullPath INPUT OUTPUT REG
  GetFullPathName ${OUTPUT} "${INPUT}"
  ${If} ${OUTPUT} == ""
    ; NSIS returns an empty string if several parent directories don't exist.
    System::Call 'kernel32::GetFullPathNameW(w "${INPUT}", i ${NSIS_MAX_STRLEN}, w .${REG}, p 0) i.r5'
    IntCmp $5 ${NSIS_MAX_STRLEN} stodexStageFailed 0 stodexStageFailed
    StrCmp $5 0 stodexStageFailed
  ${EndIf}
!macroend

!macro stodexCheckTarget OLD
  ${If} ${OLD} != ""
    !insertmacro stodexFullPath ${OLD} $2 r2
    ${If} $2 == $3
      StrCpy $4 1
    ${Else}
      ; A nested target would put the new files inside the old uninstall tree.
      System::Call 'shlwapi::PathIsPrefixW(w r2, w r3) i.r5'
      StrCmp $5 0 0 stodexStageFailed
    ${EndIf}
  ${EndIf}
!macroend

!macro stodexCheckFile NAME DIGEST
  ${StdUtils.HashFile} $1 "SHA2-256" "$stodexStaging\new\${NAME}"
  StrCmp $1 "${DIGEST}" 0 stodexStageFailed
!macroend

!macro stodexStagePackage
  !define STODEX_STAGE_WIRED
  !ifdef INSTALL_REGISTRY_KEY
    !insertmacro stodexFullPath $INSTDIR $3 r3
    StrCpy $4 0
    ReadRegStr $1 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    !insertmacro stodexCheckTarget $1
    ${If} $installMode == "all"
      ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      !insertmacro stodexCheckTarget $1
    ${EndIf}
    ; Never uninstall a working version if the destination is already occupied.
    StrCmp $4 1 stodexTargetReady
    IfFileExists "$INSTDIR\*.*" 0 stodexTargetReady
    System::Call 'shlwapi::PathIsDirectoryEmptyW(w r3) i.r5'
    StrCmp $5 0 stodexStageFailed
    stodexTargetReady:
  !endif
  Call StodexPrepareTemp
  StrCmp $stodexStaging "" stodexStageFailed
  ClearErrors
  SetOutPath "$stodexStaging\new"
  IfErrors stodexStageFailed
  SetCompress off
  File "/oname=$stodexStaging\app.7z" "${STODEX_ARCHIVE}"
  SetCompress auto
  IfErrors stodexStageFailed
  ${StdUtils.HashFile} $1 "SHA2-512" "$stodexStaging\app.7z"
  StrCmp $1 "${STODEX_ARCHIVE_HASH}" 0 stodexStageFailed
  Nsis7z::Extract "$stodexStaging\app.7z"
  ; The plugin can return normally after a short write. Verify every file
  ; before touching the existing installation, shortcuts or registry.
  !include "${STODEX_ARCHIVE}.staging\files.nsh"
  SetOutPath "$TEMP"
  Delete "$stodexStaging\app.7z"
  Goto stodexStageReady
  stodexStageFailed:
    SetOutPath "$TEMP"
    Call StodexRestoreTemp
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(decompressionFailed)" /SD IDOK
    SetErrorLevel 2
    Quit
  stodexStageReady:
!macroend

!macro stodexCommitPackage
  !define STODEX_COMMIT_WIRED
  ; The builder recreates an empty $INSTDIR after uninstall. Do not remove
  ; anything else if another process wrote to it during the upgrade.
  SetOutPath "$TEMP"
  StrCpy $1 20
  stodexTryCommit:
    RMDir "$INSTDIR"
    ClearErrors
    Rename "$stodexStaging\new" "$INSTDIR"
    IfErrors 0 stodexInstalled
    Sleep 250
    IntOp $1 $1 - 1
    StrCmp $1 0 0 stodexTryCommit
    ; Keep the verified files for recovery if the destination stays locked.
    StrCpy $stodexKeepPayload "1"
    Call StodexRestoreTemp
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(decompressionFailed)" /SD IDOK
    SetErrorLevel 2
    Quit
  stodexInstalled:
  SetOutPath "$INSTDIR"
  Call StodexRestoreTemp
!macroend

!macro customUnInstallCheck
  IfErrors 0 +2
    StrCpy $R0 2
  ${If} $R0 != 0
    Call StodexRestoreTemp
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro customUnInstallCheck
!macroend

!macro customInstall
  !ifndef STODEX_STAGE_WIRED
    !error "Missing pre-uninstall package verification"
  !endif
  !ifndef STODEX_COMMIT_WIRED
    !error "Missing staged package install"
  !endif
!macroend
!endif
