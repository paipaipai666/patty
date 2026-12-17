!define PATTY_FOLDER_KEY "Software\Classes\Directory\shell\Patty.OpenDirectory"
!define PATTY_BACKGROUND_KEY "Software\Classes\Directory\Background\shell\Patty.OpenDirectory"

!macro PattyRegisterDirectory KEY PLACEHOLDER
  WriteRegStr HKCU "${KEY}" "" "在 Patty 中打开"
  WriteRegStr HKCU "${KEY}" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "${KEY}\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" --open-dir "${PLACEHOLDER}/."'
!macroend

!macro PattyRemoveDirectory KEY PLACEHOLDER
  Push $0
  ReadRegStr $0 HKCU "${KEY}\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" --open-dir "${PLACEHOLDER}/."'
    DeleteRegKey HKCU "${KEY}"
  ${EndIf}
  Pop $0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro PattyRegisterDirectory "${PATTY_FOLDER_KEY}" "%1"
  !insertmacro PattyRegisterDirectory "${PATTY_BACKGROUND_KEY}" "%V"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro PattyRemoveDirectory "${PATTY_FOLDER_KEY}" "%1"
  !insertmacro PattyRemoveDirectory "${PATTY_BACKGROUND_KEY}" "%V"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
