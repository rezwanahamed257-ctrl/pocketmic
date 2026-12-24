; PocketMic Windows installer (Inno Setup 6).
;
; Build:  ISCC.exe /DMyAppVersion=1.0.1 installer\pocketmic.iss
; Needs:  dist\pocketmic-desktop.exe, dist\pocketmic.exe,
;         dist\PocketMic.apk, dist\PocketMic.apk.version, installer\pocketmic.ico

#ifndef MyAppVersion
  #define MyAppVersion "1.0.1"
#endif

#define MyAppName "PocketMic"
#define MyAppPublisher "PocketMic contributors"
#define MyAppURL "https://github.com/rezwanahamed257-ctrl/pocketmic"
#define MyAppExeName "pocketmic-desktop.exe"

[Setup]
AppId={{B3F1C0A2-6D4E-4F7A-9C58-2E1A7B6D4F30}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}/issues
AppUpdatesURL={#MyAppURL}/releases
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=PocketMic-Setup-{#MyAppVersion}
SetupIconFile=..\installer\pocketmic.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
LicenseFile=..\LICENSE
CloseApplications=yes
RestartApplications=no
VersionInfoVersion={#MyAppVersion}
VersionInfoProductName={#MyAppName}
VersionInfoDescription=Use your phone as your PC microphone

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Shortcuts:"; Flags: unchecked

[Files]
Source: "..\dist\pocketmic-desktop.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\dist\pocketmic.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\installer\pocketmic.ico"; DestDir: "{app}"; Flags: ignoreversion
; The phone app. The setup page on this PC serves it to Android phones, and
; the desktop app keeps it in step with new releases.
Source: "..\dist\PocketMic.apk"; DestDir: "{userappdata}\pocketmic"; Flags: ignoreversion
Source: "..\dist\PocketMic.apk.version"; DestDir: "{userappdata}\pocketmic"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\pocketmic.ico"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\pocketmic.ico"; Tasks: desktopicon

[Run]
; Starts again after a silent update too.
Filename: "{app}\{#MyAppExeName}"; Description: "Launch {#MyAppName}"; Flags: nowait postinstall

[UninstallRun]
; The uninstaller cannot close a running app. Stop it first, or the exe stays locked.
Filename: "{cmd}"; Parameters: "/C taskkill /F /IM {#MyAppExeName} >nul 2>&1 & exit /b 0"; Flags: runhidden waituntilterminated; RunOnceId: "ClosePocketMic"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\{#MyAppExeName}.WebView2"
Type: dirifempty; Name: "{app}"
