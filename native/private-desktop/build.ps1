$ErrorActionPreference = 'Stop'
$fx = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319'
$bin = Join-Path $PSScriptRoot 'build'
[void][IO.Directory]::CreateDirectory($bin)
& "$fx\csc.exe" /nologo /optimize+ /target:exe "/out:$bin\private-app.exe" /r:System.Drawing.dll /r:System.Web.Extensions.dll "/r:$fx\WPF\WindowsBase.dll" "/r:$fx\WPF\UIAutomationClient.dll" "/r:$fx\WPF\UIAutomationTypes.dll" "$PSScriptRoot\PrivateApp.cs" "$PSScriptRoot\SidebarWindow.cs"
exit $LASTEXITCODE
