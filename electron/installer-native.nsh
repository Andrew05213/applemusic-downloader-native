; Both packages share an upgrade GUID. Inspect the installed Electron executable,
; not the NSIS launcher (x86) or the OS (which may be emulating x64).
!macro amdlReadWord result
  FileReadByte $R2 ${result}
  FileReadByte $R2 $R5
  IfErrors invalidPE
  IntOp $R5 $R5 << 8
  IntOp ${result} ${result} | $R5
!macroend

!macro amdlCheckRegistration hive
  ReadRegStr $R0 ${hive} "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ReadRegStr $R1 ${hive} "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  Call amdlCheckRegistered
!macroend

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    !ifdef APP_ARM64
      !ifdef APP_64
        !error "Expected a single native installer architecture"
      !endif
      !define AMDL_MACHINE 0xAA64
      !define AMDL_ARCH "ARM64"
    !else ifdef APP_64
      !define AMDL_MACHINE 0x8664
      !define AMDL_ARCH "x64"
    !else
      !error "Unsupported native installer architecture"
    !endif

    Function amdlBlockInstall
      MessageBox MB_OK|MB_ICONSTOP "Cannot install the ${AMDL_ARCH} version over a different or unrecognized architecture.$\r$\nUse the installer matching the existing app, or uninstall it first." /SD IDOK
      SetErrorLevel 1638
      Quit
    FunctionEnd

    ; $R0 is an installation directory. Missing or unreadable registered apps
    ; must not fall through to electron-builder's automatic uninstall.
    Function amdlCheckExecutable
      ClearErrors
      FileOpen $R2 "$R0\${APP_EXECUTABLE_FILENAME}" r
      IfErrors blocked
      !insertmacro amdlReadWord $R3
      IntCmp $R3 0x5A4D 0 invalidPE invalidPE
      FileSeek $R2 0x3C SET
      !insertmacro amdlReadWord $R3
      !insertmacro amdlReadWord $R4
      IntOp $R4 $R4 << 16
      IntOp $R3 $R3 | $R4
      IntCmp $R3 64 0 invalidPE 0
      FileSeek $R2 $R3 SET
      !insertmacro amdlReadWord $R3
      IntCmp $R3 0x4550 0 invalidPE invalidPE
      !insertmacro amdlReadWord $R3
      IntCmp $R3 0 0 invalidPE invalidPE
      !insertmacro amdlReadWord $R3
      IntCmp $R3 ${AMDL_MACHINE} 0 invalidPE invalidPE
      FileClose $R2
      Return
    invalidPE:
      FileClose $R2
    blocked:
      Call amdlBlockInstall
    FunctionEnd

    Function amdlCheckRegistered
      ${If} $R0 != ""
        Call amdlCheckExecutable
      ${ElseIf} $R1 != ""
        ; An orphaned uninstall command could still remove the old app.
        Call amdlBlockInstall
      ${EndIf}
    FunctionEnd

    ; electron-builder inserts customHeader before its install section. This
    ; runs after directory selection (also /S /D=), before CHECK_APP_RUNNING
    ; and uninstallOldVersion. A different target never bypasses registration.
    Section -CheckArchitecture
      Push $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R5
      SetRegView 32
      !insertmacro amdlCheckRegistration HKCU
      !insertmacro amdlCheckRegistration HKLM
      SetRegView 64
      !insertmacro amdlCheckRegistration HKCU
      !insertmacro amdlCheckRegistration HKLM
      ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        StrCpy $R0 "$INSTDIR"
        Call amdlCheckExecutable
      ${EndIf}
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      ClearErrors
    SectionEnd
  !endif
!macroend

!macro customInstall
  DetailPrint "Apple Music Downloader 2.0 local build installed. Public redistribution remains disabled."
!macroend

!macro customUnInstall
  DetailPrint "Saved account sessions, task data and downloaded music are preserved."
!macroend
