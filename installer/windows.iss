; Compiled by installer/build.mjs, which passes Version, Source and Out.
[Setup]
AppId={{6E0B8E0C-4B7B-4E0E-9C55-2B9F6C1D7A34}
AppName=LocalSync
AppVersion={#Version}
AppPublisher=Semiki93
DefaultDirName={localappdata}\Programs\LocalSync
DisableProgramGroupPage=yes
DisableDirPage=auto
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir={#Out}
OutputBaseFilename=LocalSync-Setup-{#Version}
SetupIconFile=localsync.ico
UninstallDisplayIcon={app}\localsync.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=no

[Tasks]
Name: autostart; Description: "Start LocalSync in the background when I sign in"
Name: desktopicon; Description: "Create a desktop shortcut"; Flags: unchecked

[InstallDelete]
Type: filesandordirs; Name: "{app}\server"
Type: filesandordirs; Name: "{app}\shared"
Type: filesandordirs; Name: "{app}\dist"
Type: filesandordirs; Name: "{app}\node_modules"

[Files]
Source: "{#Source}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\LocalSync"; Filename: "{app}\LocalSync.exe"; Parameters: """{app}\server\index.ts"""; WorkingDir: "{app}"; IconFilename: "{app}\localsync.ico"
Name: "{autodesktop}\LocalSync"; Filename: "{app}\LocalSync.exe"; Parameters: """{app}\server\index.ts"""; WorkingDir: "{app}"; IconFilename: "{app}\localsync.ico"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "LocalSync"; ValueData: """{app}\LocalSync.exe"" ""{app}\server\index.ts"" --background"; Flags: uninsdeletevalue; Tasks: autostart
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "LocalSync"; Flags: deletevalue; Tasks: not autostart

[Run]
Filename: "{app}\LocalSync.exe"; Parameters: """{app}\server\index.ts"""; WorkingDir: "{app}"; Description: "Open LocalSync"; Flags: nowait postinstall skipifsilent

[Code]
procedure StopLocalSync;
var
  Code: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM LocalSync.exe', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Sleep(500);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopLocalSync;
  Result := '';
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
begin
  if Step = usUninstall then
    StopLocalSync;
end;
