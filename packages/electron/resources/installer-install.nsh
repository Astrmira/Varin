!ifndef BUILD_UNINSTALLER
!define VARIN_INSTALLER_LICENSE "${__FILEDIR__}\..\..\..\LICENSE"
!include "${__FILEDIR__}\installer-directory.nsh"
Var VarinWorkspaceCheckbox

!macro customInit
  StrCpy $VarinShortcut "${BST_CHECKED}"
  ${If} ${isNoDesktopShortcut}
    StrCpy $VarinShortcut "${BST_UNCHECKED}"
  ${EndIf}
  StrCpy $VarinOptionsOpen "0"
  StrCpy $VarinWorkspaceChoice "${BST_UNCHECKED}"
  StrCpy $VarinDesiredDirectory "$INSTDIR"
  ${If} ${UAC_IsInnerInstance}
    !insertmacro UAC_AsUser_GetGlobal $VarinDesiredDirectory $VarinDesiredDirectory
    !insertmacro UAC_AsUser_GetGlobal $VarinShortcut $VarinShortcut
    !insertmacro UAC_AsUser_GetGlobal $VarinWorkspaceChoice $VarinWorkspaceChoice
    !insertmacro setInstallModePerAllUsers
    StrCpy $INSTDIR "$VarinDesiredDirectory"
  ${EndIf}
  Call VarinCheckInstalledVersion
  Call VarinCheckWorkspaceComponent
!macroend

!macro VarinInstallFunctions
!insertmacro VarinDirectoryFunctions

Function VarinCheckInstalledVersion
  StrCpy $VarinIsUpgrade "0"
  StrCpy $VarinInstalledVersion ""
  StrCpy $VarinProgressTitle "$(VarinInstalling)"
  StrCpy $VarinProgressDescription "$(VarinPreparingLocation)"
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    StrCpy $VarinIsUpgrade "1"
    ClearErrors
    ${GetFileVersion} "$INSTDIR\${APP_EXECUTABLE_FILENAME}" $VarinInstalledVersion
    ${IfNot} ${Errors}
      StrCpy $0 "$VarinInstalledVersion" 2 -2
      ${If} $0 == ".0"
        StrCpy $VarinInstalledVersion "$VarinInstalledVersion" -2
      ${EndIf}
    ${EndIf}
    StrCpy $VarinProgressTitle "$(VarinUpdating)"
    StrCpy $VarinProgressDescription "$(VarinRemovingStage)"
  ${EndIf}
FunctionEnd

Function VarinDirectoryBrowse
  Pop $0
  nsDialogs::SelectFolderDialog "$(VarinLocation)" "$INSTDIR"
  Pop $0
  ${If} $0 != error
  ${AndIf} $0 != ""
    StrCpy $VarinDesiredDirectory "$0"
    Call VarinResolveInstallDirectory
    ${If} ${Errors}
      MessageBox MB_ICONEXCLAMATION "$(VarinPathError)"
      Return
    ${EndIf}
    ${NSD_SetText} $VarinDirectoryInput "$INSTDIR"
    Call VarinCheckInstalledVersion
    Call VarinReadyState
  ${EndIf}
FunctionEnd
Function VarinReadOptions
  ${NSD_GetState} $VarinShortcutControl $VarinShortcut
  ${If} $VarinWorkspaceInstalled != "1"
    ${NSD_GetState} $VarinWorkspaceCheckbox $VarinWorkspaceChoice
  ${EndIf}
  ClearErrors
  ${If} $VarinOptionsOpen == "1"
  ${AndIf} $VarinIsUpgrade != "1"
    ${NSD_GetText} $VarinDirectoryInput $VarinDesiredDirectory
    ${GetRoot} "$VarinDesiredDirectory" $0
    ${If} $0 == ""
      SetErrors
      Return
    ${EndIf}
    Call VarinResolveInstallDirectory
    ${If} ${Errors}
      Return
    ${EndIf}
    Call VarinCheckInstalledVersion
    ${NSD_SetText} $VarinDirectoryInput "$INSTDIR"
  ${EndIf}
  StrCpy $VarinDesiredDirectory "$INSTDIR"
  ClearErrors
FunctionEnd
Function VarinShowOptions
  Pop $0
  StrCpy $VarinOptionsOpen "1"
  Call VarinReadyState
  System::Call 'user32::SetFocus(p $VarinScopeControl)'
FunctionEnd
Function VarinHideOptions
  Pop $0
  Call VarinReadOptions
  ${If} ${Errors}
    MessageBox MB_ICONEXCLAMATION "$(VarinPathError)"
    System::Call 'user32::SetFocus(p $VarinDirectoryInput)'
    Return
  ${EndIf}
  StrCpy $VarinOptionsOpen "0"
  Call VarinReadyState
  GetDlgItem $0 $HWNDPARENT 1
  System::Call 'user32::SetFocus(p r0)'
FunctionEnd
Function VarinLicense
  Pop $0
  InitPluginsDir
  File "/oname=$PLUGINSDIR\Varin-LICENSE.txt" "${VARIN_INSTALLER_LICENSE}"
  ExecShell "open" "$PLUGINSDIR\Varin-LICENSE.txt"
FunctionEnd
Function VarinScopeChanged
  Pop $0
  ; Retain the draft for each scope so switching between them is reversible.
  ${NSD_GetText} $VarinDirectoryInput $0
  ${If} $installMode == "all"
    StrCpy $VarinAllPath "$0"
  ${Else}
    StrCpy $VarinUserPath "$0"
  ${EndIf}
  ${NSD_GetState} $VarinAllUsersControl $1
  ${If} $1 == "${BST_CHECKED}"
    !insertmacro setInstallModePerAllUsers
    ${If} $VarinAllPath != ""
      StrCpy $INSTDIR "$VarinAllPath"
    ${EndIf}
  ${Else}
    !insertmacro setInstallModePerUser
    ${If} $VarinUserPath != ""
      StrCpy $INSTDIR "$VarinUserPath"
    ${EndIf}
  ${EndIf}
  ${NSD_SetText} $VarinDirectoryInput "$INSTDIR"
  Call VarinCheckInstalledVersion
  Call VarinReadyState
FunctionEnd

Function VarinReadyState
  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 ${SW_SHOW}
  ${If} $VarinIsUpgrade == "1"
    ${NSD_SetText} $VarinHeroTitle "$(VarinUpdateTitle)"
    ${NSD_SetText} $VarinHeroSubtitle "$(VarinUpdateSubtitle)"
    ${NSD_SetText} $VarinLocationControl "$(VarinInstalledLocation)"
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(VarinUpdate)"
    ${If} $VarinInstalledVersion != ""
      ${NSD_SetText} $VarinVersionLabel "$VarinInstalledVersion  →  ${VERSION}"
    ${Else}
      ${NSD_SetText} $VarinVersionLabel "${VERSION}"
    ${EndIf}
  ${Else}
    ${NSD_SetText} $VarinHeroTitle "$(VarinInstallTitle)"
    ${NSD_SetText} $VarinHeroSubtitle "$(VarinInstallSubtitle)"
    ${NSD_SetText} $VarinLocationControl "$(VarinLocation)"
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(VarinInstall)"
  ${EndIf}
  ${NSD_SetText} $VarinDirectoryLabel "$INSTDIR"
  ${If} $VarinOptionsOpen == "1"
    StrCpy $VarinScene "options"
    StrCpy $0 ${SW_SHOW}
    StrCpy $1 ${SW_HIDE}
    VarinSetup::Place "$VarinLocationControl" 30 147 350 22
    VarinSetup::Place "$VarinDirectoryLabel" 30 176 361 42
    VarinSetup::Place "$VarinWorkspaceCheckbox" 30 248 361 24
    VarinSetup::Place "$VarinWorkspaceHintControl" 56 274 335 24
  ${Else}
    StrCpy $VarinScene "ready"
    ${If} $VarinIsUpgrade == "1"
      StrCpy $VarinScene "upgrade"
    ${EndIf}
    StrCpy $0 ${SW_HIDE}
    StrCpy $1 ${SW_SHOW}
    VarinSetup::Place "$VarinLocationControl" 82 176 220 23
    VarinSetup::Place "$VarinDirectoryLabel" 82 201 285 39
    VarinSetup::Place "$VarinWorkspaceCheckbox" 30 263 361 24
    VarinSetup::Place "$VarinWorkspaceHintControl" 56 286 335 24
  ${EndIf}
  ShowWindow $VarinTitle $0
  ShowWindow $VarinScopeLabel $0
  ShowWindow $VarinScopeControl $0
  ShowWindow $VarinAllUsersControl $0
  ShowWindow $VarinBackButton $0
  ShowWindow $VarinHeroTitle $1
  ShowWindow $VarinHeroSubtitle $1
  ShowWindow $VarinLicenseControl $1
  ShowWindow $VarinOptionsButton ${SW_HIDE}
  ShowWindow $VarinShortcutControl ${SW_HIDE}
  ShowWindow $VarinWorkspaceCheckbox ${SW_HIDE}
  ShowWindow $VarinWorkspaceHintControl ${SW_HIDE}
  ShowWindow $VarinAdminHint ${SW_HIDE}
  ShowWindow $VarinVersionLabel ${SW_HIDE}
  ShowWindow $VarinDirectoryInput ${SW_HIDE}
  ShowWindow $VarinDirectoryLabel ${SW_SHOW}
  ShowWindow $VarinBrowseButton ${SW_HIDE}

  ${If} $VarinIsUpgrade == "1"
    ${If} $VarinOptionsOpen != "1"
      VarinSetup::Place "$VarinLocationControl" 82 207 244 22
      VarinSetup::Place "$VarinDirectoryLabel" 82 232 300 37
      ShowWindow $VarinVersionLabel ${SW_SHOW}
      ${If} $hasPerMachineInstallation == "1"
      ${AndIf} $hasPerUserInstallation == "1"
      ${AndIfNot} ${isUpdated}
        VarinSetup::Place "$VarinOptionsButton" 318 204 64 25
        ShowWindow $VarinOptionsButton ${SW_SHOW}
      ${EndIf}
    ${EndIf}
  ${Else}
    ShowWindow $VarinWorkspaceCheckbox ${SW_SHOW}
    ${If} $VarinWorkspaceInstalled != "1"
      ShowWindow $VarinWorkspaceHintControl ${SW_SHOW}
    ${EndIf}
    ${If} $VarinOptionsOpen == "1"
      ShowWindow $VarinShortcutControl ${SW_SHOW}
      ShowWindow $VarinDirectoryInput ${SW_SHOW}
      ShowWindow $VarinDirectoryLabel ${SW_HIDE}
      ShowWindow $VarinBrowseButton ${SW_SHOW}
    ${Else}
      VarinSetup::Place "$VarinOptionsButton" 318 172 64 25
      ShowWindow $VarinOptionsButton ${SW_SHOW}
    ${EndIf}
  ${EndIf}
  ${If} $VarinOptionsOpen == "1"
  ${AndIf} $installMode == "all"
    ShowWindow $VarinAdminHint ${SW_SHOW}
  ${EndIf}
  VarinSetup::Page "$VarinPage" "$VarinScene"
  VarinSetup::TextStyle "$VarinTitle" "title"
  VarinSetup::TextStyle "$VarinHeroTitle" "heading"
  VarinSetup::TextStyle "$VarinHeroSubtitle" "muted"
  ${If} $VarinOptionsOpen == "1"
    VarinSetup::TextStyle "$VarinDirectoryLabel" "muted-mono"
    VarinSetup::TextStyle "$VarinLocationControl" "label"
  ${Else}
    VarinSetup::TextStyle "$VarinDirectoryLabel" "muted-mono-card"
    VarinSetup::TextStyle "$VarinLocationControl" "label-card"
  ${EndIf}
  VarinSetup::TextStyle "$VarinScopeLabel" "label"
  VarinSetup::TextStyle "$VarinAdminHint" "muted-small"
  VarinSetup::TextStyle "$VarinWorkspaceHintControl" "muted-small"
  VarinSetup::TextStyle "$VarinVersionLabel" "muted-mono"
FunctionEnd

Function VarinReadyCreate
  ${If} ${UAC_IsInnerInstance}
  ${AndIf} ${UAC_IsAdmin}
    Abort
  ${EndIf}
  ${If} ${isUpdated}
  ${AndIf} ${isForceRun}
  ${AndIf} $VarinIsUpgrade == "1"
  ${AndIf} $installMode != "all"
    Abort
  ${EndIf}
  !insertmacro VarinPageHeader "$(VarinOptions)" ""
  VarinSetup::Place "$VarinTitle" 30 23 361 41
  ShowWindow $VarinSubtitle ${SW_HIDE}
  ${NSD_CreateLabel} 0 0 8u 8u ""
  Pop $VarinHeroTitle
  VarinSetup::Place "$VarinHeroTitle" 30 68 361 45
  ${NSD_CreateLabel} 0 0 8u 8u ""
  Pop $VarinHeroSubtitle
  VarinSetup::Place "$VarinHeroSubtitle" 30 121 361 43
  ${NSD_CreateLabel} 0 0 8u 8u ""
  Pop $VarinVersionLabel
  VarinSetup::Place "$VarinVersionLabel" 30 164 361 27
  ${NSD_CreateLabel} 0 0 8u 8u ""
  Pop $VarinLocationControl
  ${NSD_CreateText} 0 0 8u 8u "$INSTDIR"
  Pop $VarinDirectoryInput
  VarinSetup::Place "$VarinDirectoryInput" 30 170 281 34
  ${NSD_CreateLabel} 0 0 8u 8u "$INSTDIR"
  Pop $VarinDirectoryLabel
  ${NSD_CreateBrowseButton} 0 0 8u 8u "$(VarinBrowse)"
  Pop $VarinBrowseButton
  VarinSetup::Place "$VarinBrowseButton" 320 170 71 34
  ${NSD_OnClick} $VarinBrowseButton VarinDirectoryBrowse
  ${NSD_CreateCheckbox} 0 0 8u 8u "$(VarinShortcut)"
  Pop $VarinShortcutControl
  VarinSetup::Place "$VarinShortcutControl" 30 214 361 26
  ${NSD_SetState} $VarinShortcutControl $VarinShortcut
  ${NSD_CreateButton} 0 0 8u 8u "$(VarinChange)"
  Pop $VarinOptionsButton
  ${NSD_OnClick} $VarinOptionsButton VarinShowOptions
  VarinSetup::Link "$VarinOptionsButton" "card"
  ${NSD_CreateButton} 0 0 8u 8u "$(VarinCloseOptions)"
  Pop $VarinBackButton
  VarinSetup::Place "$VarinBackButton" 23 350 78 34
  ${NSD_OnClick} $VarinBackButton VarinHideOptions
  VarinSetup::Link "$VarinBackButton" "footer"
  ${NSD_CreateButton} 0 0 8u 8u "$(VarinLicense)"
  Pop $VarinLicenseControl
  VarinSetup::Place "$VarinLicenseControl" 23 350 146 34
  ${NSD_OnClick} $VarinLicenseControl VarinLicense
  VarinSetup::Link "$VarinLicenseControl" "footer"
  ${NSD_CreateLabel} 0 0 8u 8u "$(VarinScope)"
  Pop $VarinScopeLabel
  VarinSetup::Place "$VarinScopeLabel" 30 64 361 23
  ${NSD_CreateRadioButton} 0 0 8u 8u "$(VarinCurrentUser)"
  Pop $VarinScopeControl
  VarinSetup::Place "$VarinScopeControl" 30 91 150 32
  ${NSD_CreateRadioButton} 0 0 8u 8u "$(VarinAllUsers)"
  Pop $VarinAllUsersControl
  VarinSetup::Place "$VarinAllUsersControl" 189 91 145 32
  ${NSD_OnClick} $VarinScopeControl VarinScopeChanged
  ${NSD_OnClick} $VarinAllUsersControl VarinScopeChanged
  ${If} $installMode == "all"
    ${NSD_SetState} $VarinAllUsersControl ${BST_CHECKED}
  ${Else}
    ${NSD_SetState} $VarinScopeControl ${BST_CHECKED}
  ${EndIf}
  ${NSD_CreateLabel} 0 0 8u 8u "$(VarinAdminPrompt)"
  Pop $VarinAdminHint
  VarinSetup::Place "$VarinAdminHint" 30 126 361 20
  ${NSD_CreateCheckbox} 0 0 8u 8u "$(VarinWinFsp)"
  Pop $VarinWorkspaceCheckbox
  ${NSD_CreateLabel} 0 0 8u 8u "$(VarinWinFspHint)"
  Pop $VarinWorkspaceHintControl
  ${If} $VarinWorkspaceInstalled == "1"
    ${NSD_SetText} $VarinWorkspaceCheckbox "$(VarinWinFspPresent)"
    ${NSD_SetState} $VarinWorkspaceCheckbox ${BST_CHECKED}
    EnableWindow $VarinWorkspaceCheckbox 0
  ${Else}
    ${NSD_SetState} $VarinWorkspaceCheckbox $VarinWorkspaceChoice
  ${EndIf}
  Call VarinStylePage
  Call VarinReadyState
  GetDlgItem $0 $HWNDPARENT 2
  ShowWindow $0 ${SW_SHOW}
  EnableWindow $0 1
  GetDlgItem $0 $HWNDPARENT 1
  System::Call 'user32::SetFocus(p r0)'
  nsDialogs::Show
FunctionEnd
Function VarinReadyLeave
  Call VarinReadOptions
  ${If} ${Errors}
    MessageBox MB_ICONEXCLAMATION "$(VarinPathError)"
    Abort
  ${EndIf}
  ${If} $VarinIsUpgrade == "1"
    StrCpy $VarinWorkspaceChoice "${BST_UNCHECKED}"
  ${EndIf}
  ${If} $installMode == "all"
  ${AndIfNot} ${UAC_IsAdmin}
    ShowWindow $HWNDPARENT ${SW_HIDE}
    !insertmacro UAC_RunElevated
    ${If} $0 == 0
    ${AndIf} $1 == 1
      Quit
    ${EndIf}
    ShowWindow $HWNDPARENT ${SW_SHOW}
    BringToFront
    ${If} $0 != 1223
      MessageBox MB_ICONEXCLAMATION "$(VarinElevationError)"
    ${EndIf}
    Abort
  ${EndIf}
FunctionEnd
Function VarinFinishCreate
  ${If} ${isUpdated}
  ${AndIf} ${isForceRun}
    HideWindow
    Call VarinFinishLeave
    Abort
  ${EndIf}
  !insertmacro VarinPageHeader "$(VarinReady)" "$(VarinReadySubtitle)"
  StrCpy $VarinScene "complete"
  ${If} $VarinIsUpgrade == "1"
    ${NSD_SetText} $VarinTitle "$(VarinUpdated)"
  ${EndIf}
  ${If} $VarinWorkspaceResult == "3010"
  ${OrIf} $VarinWorkspaceResult == "1641"
    ${NSD_SetText} $VarinSubtitle "$(VarinWinFspRestart)"
  ${ElseIf} $VarinWorkspaceResult != ""
  ${AndIf} $VarinWorkspaceResult != "0"
    ${NSD_SetText} $VarinSubtitle "$(VarinWinFspFailed)"
  ${EndIf}
  Call VarinStylePage
  VarinSetup::Place "$VarinTitle" 30 120 361 47
  VarinSetup::TextStyle "$VarinTitle" "heading"
  VarinSetup::Place "$VarinSubtitle" 30 176 361 57
  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 ${SW_SHOW}
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(VarinOpen)"
  GetDlgItem $0 $HWNDPARENT 2
  ShowWindow $0 ${SW_SHOW}
  EnableWindow $0 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(VarinFinish)"
  nsDialogs::Show
FunctionEnd
Function VarinFinishLeave
  VarinSetup::OpenAfterFinish
  Pop $0
  ${If} $0 == "0"
    Return
  ${EndIf}
  ${If} ${isUpdated}
    StrCpy $1 "--updated"
  ${Else}
    StrCpy $1 ""
  ${EndIf}
  ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
FunctionEnd
!macroend
!endif
