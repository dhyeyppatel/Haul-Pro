[Setup]
AppId={{8E7E1C4A-4B5F-4D6A-9E3B-7F8D2C1A9B01}
AppName=Telegram Personal Backup
AppVersion=1.0.0
AppPublisher=Dhyey Patel
AppPublisherURL=https://github.com/dhyeyppatel/Auto-Backup-Local-TG-
DefaultDirName={localappdata}\Programs\TelegramBackup
DefaultGroupName=Telegram Personal Backup
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=TelegramBackupSetup
SetupIconFile=..\app_icon.ico
UninstallDisplayIcon={app}\TelegramBackup.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a &Desktop shortcut"; GroupDescription: "Additional shortcuts:"
Name: "autostart"; Description: "Start automatically when Windows starts"; GroupDescription: "Startup:"

[Files]
Source: "..\dist\TelegramBackup\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\Telegram Personal Backup"; Filename: "{app}\TelegramBackup.exe"
Name: "{group}\Uninstall Telegram Personal Backup"; Filename: "{uninstallexe}"
Name: "{userdesktop}\Telegram Personal Backup"; Filename: "{app}\TelegramBackup.exe"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "TelegramPersonalBackup"; ValueData: """{app}\TelegramBackup.exe"""; Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "{app}\TelegramBackup.exe"; Description: "Launch Telegram Personal Backup"; Flags: nowait postinstall skipifsilent
