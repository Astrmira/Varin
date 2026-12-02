; The MSI is the unmodified, checksum-pinned upstream WinFsp installer.
!ifndef BUILD_UNINSTALLER
!include "WordFunc.nsh"
!include "x64.nsh"
!include "StdUtils.nsh"
!include "${__FILEDIR__}\workspace-component\component.nsh"
!define VARIN_WINFSP_MSI "${__FILEDIR__}\workspace-component\${VARIN_WINFSP_FILE}"
Var VarinWorkspaceChoice
Var VarinWorkspaceCheckbox
Var VarinWorkspaceResult
Var VarinWorkspaceInstalled

!macro customInstall
  Call VarinInstallWorkspaceComponent
  VarinSetup::Stage "$VarinProgressPage" 4
!macroend

!macro VarinWorkspaceFunctions
Function VarinCheckWorkspaceComponent
  StrCpy $VarinWorkspaceInstalled "0"
  SetRegView 64
  ReadRegStr $0 HKLM "SOFTWARE\WinFsp" "InstallDir"
  ${If} $0 == ""
    ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\WinFsp" "InstallDir"
  ${EndIf}
  SetRegView lastused
  ${If} $0 == ""
    Return
  ${EndIf}
  ClearErrors
  ${If} ${IsNativeARM64}
    ${GetFileVersion} "$0\bin\winfsp-a64.dll" $0
  ${ElseIf} ${RunningX64}
    ${GetFileVersion} "$0\bin\winfsp-x64.dll" $0
  ${Else}
    ${GetFileVersion} "$0\bin\winfsp-x86.dll" $0
  ${EndIf}
  ${IfNot} ${Errors}
    ${VersionCompare} "$0" "${VARIN_WINFSP_VERSION}" $1
    ${If} $1 != 2
      StrCpy $VarinWorkspaceInstalled "1"
      StrCpy $VarinWorkspaceChoice "${BST_UNCHECKED}"
    ${EndIf}
  ${EndIf}
  ClearErrors
FunctionEnd

Function VarinInstallWorkspaceComponent
  IfSilent varin_workspace_done
  ${If} $VarinWorkspaceChoice != "${BST_CHECKED}"
  ${OrIf} $VarinIsUpgrade == "1"
    Return
  ${EndIf}
  Call VarinCheckWorkspaceComponent
  ${If} $VarinWorkspaceInstalled == "1"
    Return
  ${EndIf}
  VarinSetup::Stage "$VarinProgressPage" 3
  DetailPrint "$(VarinWinFsp)"
  InitPluginsDir
  File "/oname=$PLUGINSDIR\${VARIN_WINFSP_FILE}" "${VARIN_WINFSP_MSI}"
  ${StdUtils.ExecShellWaitEx} $0 $1 "$SYSDIR\msiexec.exe" "runas" '/i "$PLUGINSDIR\${VARIN_WINFSP_FILE}" /passive /norestart'
  ${If} $0 == "ok"
    ${StdUtils.WaitForProcEx} $0 $1
    StrCpy $VarinWorkspaceResult "$0"
  ${Else}
    StrCpy $VarinWorkspaceResult "$0: $1"
  ${EndIf}
  DetailPrint "WinFsp: $VarinWorkspaceResult"
varin_workspace_done:
FunctionEnd
!macroend
!endif
