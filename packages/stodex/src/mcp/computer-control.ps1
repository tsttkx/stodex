$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, UIAutomationClientsideProviders
# The .NET Framework proxy loader walks the managed call stack. A direct
# PowerShell dynamic call has no declaring type and loses the Win32 proxies.
$providers = [UIAutomationClientsideProviders.UIAutomationClientSideProviders].Assembly.GetName()
[Windows.Automation.ClientSettings].GetMethod("RegisterClientSideProviderAssembly").Invoke($null, @($providers))
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
$root = [Windows.Automation.AutomationElement]::RootElement
$walker = [Windows.Automation.TreeWalker]::ControlViewWalker

function WindowInfo($window) {
  $info = $window.Current
  if ($info.NativeWindowHandle -ne 0 -and $info.Name -and !$info.IsOffscreen) {
    [pscustomobject]@{ window = "$($info.ProcessId):$($info.NativeWindowHandle)"; title = $info.Name }
  }
}
function ControlId($element) { return ($element.GetRuntimeId() -join '.') }
function Respond($value) { [Console]::WriteLine((ConvertTo-Json -InputObject $value -Depth 5 -Compress)) }
if ($req.operation -eq 'list_windows') {
  $windows = $root.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
  Respond @($windows | ForEach-Object { try { WindowInfo $_ } catch [Windows.Automation.ElementNotAvailableException] {} })
  exit 0
}
$owner, $hwnd = $req.window.Split(':')
$window = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]([int64]$hwnd))
if ($null -eq $window -or $window.Current.ProcessId -ne [int]$owner -or
    !$walker.GetParent($window).Equals($root) -or $window.Current.IsOffscreen) { throw 'Window changed or is no longer visible. List windows again.' }
if ($req.operation -eq 'capture_window') {
  Add-Type -AssemblyName System.Drawing
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class StodexWindowCapture {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int left, top, right, bottom; }
}
"@
  $rect = [StodexWindowCapture+Rect]::new()
  if (![StodexWindowCapture]::GetWindowRect([IntPtr]([int64]$hwnd), [ref]$rect)) { throw 'Window bounds unavailable.' }
  $width = $rect.right - $rect.left
  $height = $rect.bottom - $rect.top
  if ($width -lt 1 -or $height -lt 1 -or [long]$width * $height -gt 24000000) { throw 'Unsupported window size.' }
  $bitmap = [Drawing.Bitmap]::new($width, $height)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $dc = $graphics.GetHdc()
  try { $ok = [StodexWindowCapture]::PrintWindow([IntPtr]([int64]$hwnd), $dc, 2) }
  finally { $graphics.ReleaseHdc($dc); $graphics.Dispose() }
  if (!$ok) { throw 'This window cannot be captured.' }
  $scale = [Math]::Min(1, 1280 / [Math]::Max($width, $height))
  $small = [Drawing.Bitmap]::new($bitmap, [Math]::Max(1, [int]($width*$scale)), [Math]::Max(1, [int]($height*$scale)))
  $stream = [IO.MemoryStream]::new()
  try {
    $small.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
    Respond ([Convert]::ToBase64String($stream.ToArray()))
  } finally { $stream.Dispose(); $small.Dispose(); $bitmap.Dispose() }
  exit 0
}
$queue = [Collections.Generic.Queue[Windows.Automation.AutomationElement]]::new()
$queue.Enqueue($window)
$rows = [Collections.Generic.List[object]]::new()
$visited = 0
$truncated = $false
while ($queue.Count -gt 0 -and $visited -lt 400) {
  $element = $queue.Dequeue()
  $visited++
  $info = $element.Current
  if ($info.IsPassword) { continue }
  $id = ControlId $element
  if ($req.operation -eq 'inspect_window') {
    $rows.Add([pscustomobject]@{ control=$id; role=$info.ControlType.ProgrammaticName.Replace('ControlType.', ''); name=$info.Name; enabled=$info.IsEnabled })
  } elseif ($id -eq $req.control) {
    if (!$info.IsEnabled -or $info.IsOffscreen) { throw 'The control is unavailable. Inspect the window again.' }
    if ($req.operation -eq 'set_text') {
      $pattern = $element.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
      if ($pattern.Current.IsReadOnly) { throw 'The control is read-only.' }
      $pattern.SetValue([string]$req.text)
    } elseif ($req.operation -eq 'click_control') {
      $pattern = $null
      if ($element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
      elseif ($element.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { $pattern.Toggle() }
      elseif ($element.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select() }
      else { throw 'This control does not support activation.' }
    } else { throw 'Unknown operation.' }
    Respond @{ completed=$true }
    exit 0
  }
  $child = $walker.GetFirstChild($element)
  while ($null -ne $child) {
    if ($visited + $queue.Count -ge 400) { $truncated = $true; break }
    $queue.Enqueue($child)
    $child = $walker.GetNextSibling($child)
  }
}
if ($req.operation -ne 'inspect_window') { throw 'Control not found. Inspect the window again.' }
Respond @{ controls=$rows; truncated=$truncated }
