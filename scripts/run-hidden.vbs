' Launch a command completely hidden (no console window flash).
Set shell = CreateObject("WScript.Shell")
If WScript.Arguments.Count >= 1 Then
    WScript.Quit shell.Run("""" & WScript.Arguments(0) & """", 0, True)
End If
