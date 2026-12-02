!ifndef BUILD_UNINSTALLER
Var VarinUpgradeDirectory
Var VarinUpgradeArguments
Var VarinUpgradeResult
Var VarinUpgradeDetail
Var VarinUpgradeFile
Var VarinUpgradeLine

; Run this package's remover for the registered installation. Reusing the old
; embedded remover would also reuse its broken long-path/cross-volume moves.
!macro customUninstallOldVersion DIRECTORY ARGUMENTS RESULT
  StrCpy $VarinUpgradeDirectory "${DIRECTORY}"
  StrCpy $VarinUpgradeArguments "${ARGUMENTS}"
  File "/oname=$PLUGINSDIR\varin-upgrade-uninstaller.exe" "${UNINSTALLER_OUT_FILE}"
  Call VarinRemovePreviousVersion
  StrCpy ${RESULT} $VarinUpgradeResult
!macroend

Function VarinRemovePreviousVersion
  ; NSIS can use the existing install folder as its working directory.
  ; Release that handle in the parent as well as in the embedded remover.
  SetOutPath "$PLUGINSDIR"
  SetDetailsPrint both
  DetailPrint "$(VarinRemovingPrevious) $VarinUpgradeDirectory"
varin_upgrade_retry:
  VarinSetup::Stage "$VarinProgressPage" 0
  Delete "$PLUGINSDIR\varin-removal.txt"
  StrCpy $VarinUpgradeDetail "$(VarinRemoveFailed)$\r$\n$VarinUpgradeDirectory"
  ClearErrors
  ; _?= makes the embedded uninstaller run in place, so both sides address
  ; the diagnostic beside that executable without parsing a quoted path.
  ExecWait '"$PLUGINSDIR\varin-upgrade-uninstaller.exe" /S /KEEP_APP_DATA $VarinUpgradeArguments --varin-removal-result --varin-removal-progress=$VarinProgressPage _?=$VarinUpgradeDirectory' $VarinUpgradeResult
  ${If} ${Errors}
    StrCpy $VarinUpgradeResult "2"
  ${EndIf}
  ${If} $VarinUpgradeResult == "0"
    ClearErrors
    Return
  ${EndIf}
  FileOpen $VarinUpgradeFile "$PLUGINSDIR\varin-removal.txt" r
  ${IfNot} ${Errors}
    StrCpy $VarinUpgradeDetail ""
    ${Do}
      FileReadUTF16LE $VarinUpgradeFile $VarinUpgradeLine
      ${If} ${Errors}
        ${ExitDo}
      ${EndIf}
      StrCpy $VarinUpgradeDetail "$VarinUpgradeDetail$VarinUpgradeLine"
    ${Loop}
    FileClose $VarinUpgradeFile
  ${EndIf}
  DetailPrint "$VarinUpgradeDetail"
  IfSilent varin_upgrade_failed
  ${If} $VarinUpgradeResult == "32"
  ${OrIf} $VarinUpgradeResult == "33"
    StrCpy $VarinUpgradeDetail "$(VarinCloseLockedFiles)$\r$\n$\r$\n$VarinUpgradeDetail"
  ${EndIf}
  VarinSetup::Retry "$VarinProgressPage" "$(VarinRemoveFailed)" "$VarinUpgradeDetail" "$(VarinRetryInstall)" "$(VarinExit)"
  Pop $VarinUpgradeResult
  StrCmp "$VarinUpgradeResult" "retry" varin_upgrade_retry
varin_upgrade_failed:
  SetErrorLevel 2
  Quit
FunctionEnd
!endif
