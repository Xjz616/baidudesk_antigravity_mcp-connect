Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
curDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = curDir
sh.Run """" & curDir & "\start-bridge.cmd""", 0, False
