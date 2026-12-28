; ─────────────────────────────────────────────────────────────────────────
; TokenTracker.iss — Inno Setup script for the Windows tray app.
;
; Builds a per-user installer (no admin / UAC) that matches the app's own
; design: tokentracker:// protocol and launch-at-startup are registered by
; the app at runtime under HKCU, so the installer only lays down files +
; shortcuts and never touches machine-wide state.
;
; Inputs:
;   ISCC.exe /DMyAppVersion=0.31.1 TokenTracker.iss
;
; Expects the self-contained publish output next to this script at
; ..\publish\ (TokenTracker.exe + the .NET runtime + EmbeddedServer\),
; produced by:
;   dotnet publish ... --self-contained true -o TokenTrackerWin\publish
;   Copy-Item TokenTrackerWin\EmbeddedServer  TokenTrackerWin\publish\EmbeddedServer
; ─────────────────────────────────────────────────────────────────────────

#ifndef MyAppVersion
  #define MyAppVersion "0.0.0"
#endif

#define MyAppName "TokenTracker Plus"
#define MyAppPublisher "TokenTracker Plus"
#define MyAppURL "https://github.com/01UNCLEDOG01/TokenTracker-plus"
#define MyAppExeName "TokenTracker.exe"

[Setup]
; Stable per-product GUID — keep constant so upgrades replace in place and
; uninstall stays a single Add/Remove Programs entry.
AppId={{8F2A6C71-4E9D-4B7A-9C3E-1D5F0A2B6E84}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
; The fork owns D:\TokenTrackerPlus; keep the app under app\ next to repo\,
; archive\ and cloud\. UsePreviousAppDir=no prevents Inno from reusing the
; legacy D:\TokenTracker install path.
PrivilegesRequired=lowest
DefaultDirName=D:\TokenTrackerPlus\app
UsePreviousAppDir=no
DisableProgramGroupPage=yes
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}
SetupIconFile=..\assets\trayicon.ico
OutputDir=Output
OutputBaseFilename=TokenTracker-plus-Setup-v{#MyAppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
; Close a running tray instance (and its EmbeddedServer\node.exe child, which
; holds a file lock) before overwriting its files on upgrade. We drive the
; relaunch ourselves after a silent update, so don't let Restart Manager do it.
CloseApplications=yes
RestartApplications=no

; A language picker appears at setup start (Inno shows it automatically when more
; than one language is listed). English ships with Inno; the Chinese message files
; are bundled here (UTF-8 with BOM) since Inno does not include them.
[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"
Name: "chinesetraditional"; MessagesFile: "ChineseTraditional.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[Files]
; The whole self-contained publish folder, including EmbeddedServer\ which
; ServerManager resolves from AppContext.BaseDirectory at runtime.
Source: "..\publish\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{userprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{userdesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#MyAppName}}"; Flags: nowait postinstall skipifsilent
Filename: "{app}\{#MyAppExeName}"; Flags: postinstall nowait skipifnotsilent; Check: IsAppUpdate; BeforeInstall: MarkRelaunchAttempted

[CustomMessages]
english.UpdateWaitFailed=TokenTracker has not finished closing. Setup stopped before replacing files.
english.UpdateRecovery=The update did not complete. Close TokenTracker from its tray menu if it is still running, then download and run the official installer again. Do not assume the update was installed.
english.UpdateNotRelaunched=Setup finished but TokenTracker did not start automatically. If Windows indicates a restart is needed, save your work and restart Windows yourself. Then open TokenTracker from the Start menu and confirm its version.
chinesesimplified.UpdateWaitFailed=TokenTracker 尚未退出，安装程序已在替换文件前停止。
chinesesimplified.UpdateRecovery=更新未完成。如果 TokenTracker 仍在运行，请从托盘菜单退出，然后重新下载并运行官方安装包。
chinesesimplified.UpdateNotRelaunched=安装流程结束，但 TokenTracker 未自动启动。若 Windows 提示需要重启，请保存工作后自行重启电脑，再从开始菜单打开 TokenTracker 并确认版本。
chinesetraditional.UpdateWaitFailed=TokenTracker 尚未結束，安裝程式已在取代檔案前停止。
chinesetraditional.UpdateRecovery=更新未完成。若 TokenTracker 仍在執行，請透過系統匣功能表結束，再重新下載並執行官方安裝程式。
chinesetraditional.UpdateNotRelaunched=安裝程序結束，但 TokenTracker 未自動啟動。若 Windows 提示需要重新啟動，請儲存工作後自行重新啟動電腦，再從開始功能表開啟 TokenTracker 並確認版本。

[Code]
var
  UpdateCompleted: Boolean;
  RelaunchAttempted: Boolean;
  UpdateFailure: String;

function IsAppUpdate: Boolean;
begin
  Result := WizardSilent and (ExpandConstant('{param:RELAUNCHAFTERUPDATE|0}') = '1');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Attempt: Integer;
begin
  Result := '';
  if not IsAppUpdate then
    Exit;

  { The old tray starts Setup before quitting. Its own mutex is released only
    after shutdown. Inno checks for file locks after this event, not before. }
  for Attempt := 1 to 120 do
  begin
    if not CheckForMutexes('TokenTracker.Windows.Tray.SingleInstance') then
      Exit;
    Sleep(250);
  end;
  if CheckForMutexes('TokenTracker.Windows.Tray.SingleInstance') then
  begin
    Result := CustomMessage('UpdateWaitFailed');
    UpdateFailure := Result;
  end;
end;

{ [Run] BeforeInstall is invoked when the entry is actually processed, unlike
  its Check predicate. The flag records an attempt, not proof of app startup. }
procedure MarkRelaunchAttempted;
begin
  RelaunchAttempted := True;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssDone then
    UpdateCompleted := True;
end;

procedure DeinitializeSetup;
begin
  { Ordinary MsgBox is deliberately not suppressible by the old
    /SUPPRESSMSGBOXES switch. The tray may already have exited. }
  if IsAppUpdate and not UpdateCompleted then
  begin
    if UpdateFailure <> '' then
      UpdateFailure := UpdateFailure + #13#10#13#10;
    MsgBox(UpdateFailure + CustomMessage('UpdateRecovery'), mbError, MB_OK);
  end
  else if IsAppUpdate and UpdateCompleted and not RelaunchAttempted then
    MsgBox(CustomMessage('UpdateNotRelaunched'), mbInformation, MB_OK);
end;
