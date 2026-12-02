!ifdef BUILD_UNINSTALLER
Var VarinRemovalCode
Var VarinRemovalDetail
Var VarinRemovalFile
Var VarinRemovalReceipt
Var VarinRemovalProgress
!macro customRemoveFiles
  ; The executable runs outside INSTDIR. Release its working directory too.
  SetOutPath $TEMP
varin_remove_retry:
  VarinSetup::Stage "$VarinProgressPage" 0
  ${StdUtils.GetParameter} $VarinRemovalProgress "varin-removal-progress" "$VarinProgressPage"
  VarinSetup::RemoveInstall "$INSTDIR" "$VarinRemovalProgress"
  Pop $VarinRemovalCode
  Pop $VarinRemovalDetail
  ${If} $VarinRemovalCode != "0"
    DetailPrint "$VarinRemovalDetail"
    ${StdUtils.TestParameter} $VarinRemovalReceipt "varin-removal-result"
    ${If} $VarinRemovalReceipt == "true"
      ClearErrors
      FileOpen $VarinRemovalFile "$EXEDIR\varin-removal.txt" w
      ${IfNot} ${Errors}
        FileWriteUTF16LE $VarinRemovalFile "$VarinRemovalDetail"
        FileClose $VarinRemovalFile
      ${EndIf}
    ${EndIf}
    IfSilent varin_remove_failed
    VarinSetup::Retry "$VarinProgressPage" "$(VarinRemoveFailed)" "$VarinRemovalDetail" "$(VarinRetryInstall)" "$(VarinExit)"
    Pop $VarinRemovalCode
    StrCmp "$VarinRemovalCode" "retry" varin_remove_retry
varin_remove_failed:
    ${If} ${isUpdated}
      SetErrorLevel $VarinRemovalCode
      Quit
    ${EndIf}
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

!macro customUnInit
  StrCpy $VarinRemoveData "0"
  StrCpy $VarinDataFailed "0"
  ${If} ${UAC_IsInnerInstance}
    !insertmacro UAC_AsUser_Call Function un.VarinResolveUserData ${UAC_SYNCREGISTERS}
  ${Else}
    Call un.VarinResolveUserData
  ${EndIf}
  StrCpy $VarinUserData "$0"
  ${StdUtils.TestParameter} $0 "delete-app-data"
  ${If} $0 == "true"
  ${AndIfNot} ${isUpdated}
    StrCpy $VarinRemoveData "1"
  ${EndIf}
  StrCpy $VarinProgressTitle "$(VarinUninstalling)"
  StrCpy $VarinProgressDescription "$(VarinRemovingFiles)"
!macroend
!macro customRemoveAppData
  ${If} $VarinRemoveData == "1"
  ${AndIfNot} ${isUpdated}
    Call un.VarinClearData
    ${If} $VarinDataFailed == "1"
      SetErrorLevel 1
    ${EndIf}
  ${EndIf}
!macroend

!macro VarinUninstallFunctions
Function un.VarinResolveUserData
  SetShellVarContext current
  StrCpy $VarinUserData "$APPDATA\${PRODUCT_FILENAME}"
  StrCpy $0 "$VarinUserData"
  ${If} $installMode == "all"
    SetShellVarContext all
  ${EndIf}
FunctionEnd
Function un.VarinToggleData
  Pop $0
  ${NSD_GetState} $VarinDataControl $VarinRemoveData
  GetDlgItem $0 $HWNDPARENT 1
  ${If} $VarinRemoveData == "1"
    ${NSD_SetText} $VarinRetentionTitle "$(VarinDeleteDataTitle)"
    ${NSD_SetText} $VarinRetentionText "$(VarinDataDescription)"
    ShowWindow $VarinDataWarning ${SW_SHOW}
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(VarinUninstallAndData)"
  ${Else}
    ${NSD_SetText} $VarinRetentionTitle "$(VarinKeepData)"
    ${NSD_SetText} $VarinRetentionText "$(VarinKeepDataSubtitle)"
    ShowWindow $VarinDataWarning ${SW_HIDE}
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(VarinUninstall)"
  ${EndIf}
FunctionEnd
Function un.VarinReadyCreate
  !insertmacro VarinPageHeader "$(VarinUninstallTitle)" "$(VarinUninstallSubtitle)"
  ${NSD_CreateLabel} 0 0 8u 8u "$(VarinKeepData)"
  Pop $VarinRetentionTitle
  VarinSetup::Place "$VarinRetentionTitle" 30 135 361 24
  ${NSD_CreateLabel} 0 0 8u 8u "$(VarinKeepDataSubtitle)"
  Pop $VarinRetentionText
  VarinSetup::Place "$VarinRetentionText" 30 162 361 38
  ${NSD_CreateCheckbox} 0 0 8u 8u "$(VarinRemoveData)"
  Pop $VarinDataControl
  VarinSetup::Place "$VarinDataControl" 30 201 369 27
  ${NSD_SetState} $VarinDataControl $VarinRemoveData
  ${NSD_OnClick} $VarinDataControl un.VarinToggleData
  ${NSD_CreateLabel} 0 0 8u 8u "$VarinUserData"
  Pop $0
  VarinSetup::Place "$0" 30 231 361 25
  ${NSD_CreateLabel} 0 0 8u 8u "$(VarinDataWarning)"
  Pop $VarinDataWarning
  VarinSetup::Place "$VarinDataWarning" 30 257 361 34
  ${NSD_CreateLabel} 0 0 8u 8u "$(VarinKeepProjects)"
  Pop $0
  VarinSetup::Place "$0" 30 295 361 39
  Call un.VarinStylePage
  VarinSetup::TextStyle "$VarinRetentionTitle" "label"
  VarinSetup::TextStyle "$VarinRetentionText" "muted"
  Push 0
  Call un.VarinToggleData
  nsDialogs::Show
FunctionEnd
Function un.VarinReadyLeave
  ${NSD_GetState} $VarinDataControl $VarinRemoveData
FunctionEnd
Function un.VarinDeleteUserData
  Call un.VarinResolveUserData
  VarinSetup::RemoveData "$VarinUserData"
  Pop $0
  Pop $1
  ${If} $0 != "0"
    DetailPrint "$1"
  ${EndIf}
FunctionEnd
Function un.VarinClearData
  ${If} ${UAC_IsInnerInstance}
    !insertmacro UAC_AsUser_Call Function un.VarinDeleteUserData ${UAC_SYNCREGISTERS}
  ${Else}
    Call un.VarinDeleteUserData
  ${EndIf}
  StrCpy $VarinDataFailed "0"
  ${If} $0 != "0"
    StrCpy $VarinDataFailed "1"
  ${EndIf}
FunctionEnd
Function un.VarinRetryData
  Pop $0
  Call un.VarinClearData
  ${If} $VarinDataFailed == "0"
    ${NSD_SetText} $VarinSubtitle "$(VarinDataRemoved)"
    ShowWindow $VarinDataControl ${SW_HIDE}
    SetErrorLevel 0
  ${EndIf}
FunctionEnd
Function un.VarinFinishCreate
  !insertmacro VarinPageHeader "$(VarinUninstalled)" "$(VarinDataKept)"
  StrCpy $VarinScene "complete"
  ${If} $VarinRemoveData == "1"
    ${NSD_SetText} $VarinSubtitle "$(VarinDataRemoved)"
  ${EndIf}
  ${If} $VarinDataFailed == "1"
    ${NSD_SetText} $VarinSubtitle "$(VarinDataFailed)"
    StrCpy $VarinScene "standard"
    ${NSD_CreateLabel} 0 0 8u 8u "$VarinUserData"
    Pop $0
    VarinSetup::Place "$0" 30 152 361 32
    ${NSD_CreateButton} 0 0 8u 8u "$(VarinRetry)"
    Pop $VarinDataControl
    VarinSetup::Place "$VarinDataControl" 30 191 200 34
    ${NSD_OnClick} $VarinDataControl un.VarinRetryData
    SetErrorLevel 1
  ${EndIf}
  Call un.VarinStylePage
  ${If} $VarinDataFailed != "1"
    VarinSetup::Place "$VarinTitle" 30 120 361 47
    VarinSetup::Place "$VarinSubtitle" 30 176 361 57
  ${EndIf}
  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 ${SW_SHOW}
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(VarinFinish)"
  GetDlgItem $0 $HWNDPARENT 2
  ShowWindow $0 ${SW_HIDE}
  nsDialogs::Show
FunctionEnd
!macroend
!endif
