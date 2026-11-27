$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, UIAutomationClientsideProviders
# The .NET Framework proxy loader walks the managed call stack. A direct
# PowerShell dynamic call has no declaring type and loses the Win32 proxies.
$providers = [UIAutomationClientsideProviders.UIAutomationClientSideProviders].Assembly.GetName()
[Windows.Automation.ClientSettings].GetMethod("RegisterClientSideProviderAssembly").Invoke($null, @($providers))

function WindowInfo($window) {
  $info = $window.Current
  if ($info.NativeWindowHandle -ne 0 -and $info.Name -and !$info.IsOffscreen) {
    [pscustomobject]@{ window = "$($info.ProcessId):$($info.NativeWindowHandle)"; title = $info.Name }
  }
}
function ControlId($element) { return ($element.GetRuntimeId() -join '.') }
function Respond($value) { [Console]::WriteLine((ConvertTo-Json -InputObject @{ value = $value } -Depth 7 -Compress)) }
function Invoke-DesktopControl($req) {
  $root = [Windows.Automation.AutomationElement]::RootElement
  $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
  if ($req.operation -eq 'list_windows') {
    $windows = $root.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
    Respond @($windows | ForEach-Object { try { WindowInfo $_ } catch [Windows.Automation.ElementNotAvailableException] {} })
    return
  }
  $owner, $hwnd = $req.window.Split(':')
  $window = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]([int64]$hwnd))
  if ($null -eq $window -or $window.Current.ProcessId -ne [int]$owner -or
      !$walker.GetParent($window).Equals($root) -or $window.Current.IsOffscreen) { throw 'Window changed or is no longer visible. List windows again.' }
  if ($req.operation -eq 'capture_window') {
    Add-Type -AssemblyName System.Drawing
    if (-not ('StodexWindowCapture' -as [type])) {
      Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class StodexWindowCapture {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int left, top, right, bottom; }
}
"@
    }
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
    return
  }
  $queue = [Collections.Generic.Queue[Windows.Automation.AutomationElement]]::new()
  $queue.Enqueue($window)
  $rows = [Collections.Generic.List[object]]::new()
  $visited = 0
  $truncated = $false
  if ($req.operation -in 'click_control', 'set_text', 'move_pointer') {
    if (-not ('StodexPointer' -as [type])) {
      Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class StodexPointer {
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X,Y; }
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr window, IntPtr child);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int length);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetStyle(IntPtr window, int index);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr arg, string value, uint flags, uint timeout, out UIntPtr result);
  public static bool Editable(IntPtr root, IntPtr edit, uint owner) {
    uint actual;
    if (edit == IntPtr.Zero || !IsChild(root,edit) || !IsWindowEnabled(edit) || !IsWindowVisible(edit)) return false;
    GetWindowThreadProcessId(edit,out actual);
    if (actual != owner || (GetStyle(edit,-16) & (0x0800 | 0x0020)) != 0) return false;
    var name = new StringBuilder(256);
    GetClassName(edit,name,name.Capacity);
    switch (name.ToString().ToLowerInvariant()) {
      case "edit": case "richedit": case "richedit20w": case "richedit50w": case "richeditd2dpt": return true;
      default: return false;
    }
  }
  public static void Replace(IntPtr root, IntPtr edit, uint owner, string value) {
    UIntPtr result;
    if (!Editable(root,edit,owner) || SendMessageTimeout(edit,0x000c,UIntPtr.Zero,value,3,1000,out result)==IntPtr.Zero || result==UIntPtr.Zero)
      throw new InvalidOperationException("This text control cannot be edited.");
  }
  public static void Move(IntPtr window, int x, int y) {
    if (GetForegroundWindow() != window) SetForegroundWindow(window);
    Point start;
    if (!GetCursorPos(out start)) throw new InvalidOperationException("The interactive desktop is unavailable.");
    var dx = x - start.X;
    var dy = y - start.Y;
    if (dx==0 && dy==0) return;
    var duration = Math.Min(490, 160 + Math.Sqrt((double)dx*dx + (double)dy*dy)*.20);
    var clock = Stopwatch.StartNew();
    int lastX = start.X, lastY = start.Y;
    for (;;) {
      Point current;
      if (!GetCursorPos(out current) || Math.Abs(current.X-lastX)>2 || Math.Abs(current.Y-lastY)>2)
        throw new OperationCanceledException("Pointer movement interrupted.");
      var t = Math.Min(1d, clock.Elapsed.TotalMilliseconds / duration);
      var progress = t*t*(3-2*t);
      if (!SetCursorPos(start.X + (int)Math.Round(dx*progress), start.Y + (int)Math.Round(dy*progress)) ||
          !GetCursorPos(out current)) throw new InvalidOperationException("The pointer could not move.");
      // Windows clips intermediate positions in the gap between unequal monitors.
      // Compare the next sample against the position Windows actually applied.
      lastX=current.X; lastY=current.Y;
      if (t >= 1) {
        if (Math.Abs(lastX-x)>2 || Math.Abs(lastY-y)>2) throw new InvalidOperationException("The target is outside the available desktop.");
        return;
      }
      Thread.Sleep(12);
    }
  }
}
"@
    }
    [void][StodexPointer]::SetThreadDpiAwarenessContext([IntPtr](-4))
  }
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
      $pattern = $null
      $rootHandle = [IntPtr]([int64]$hwnd)
      $edit = [IntPtr]$info.NativeWindowHandle
      if ($req.operation -eq 'set_text') {
        if ($element.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
          if ($pattern.Current.IsReadOnly) { throw 'The control is read-only.' }
        } elseif (![StodexPointer]::Editable($rootHandle, $edit, [uint32]$owner)) { throw 'This control does not support editable text.' }
      }
      if ($req.operation -eq 'click_control') {
        foreach ($type in [Windows.Automation.InvokePattern], [Windows.Automation.TogglePattern], [Windows.Automation.SelectionItemPattern]) {
          if ($element.TryGetCurrentPattern($type::Pattern, [ref]$pattern)) { break }
        }
        if ($null -eq $pattern) { throw 'This control does not support activation.' }
      }
      $point = [Windows.Point]::new(0, 0)
      if (!$element.TryGetClickablePoint([ref]$point)) {
        $bounds = $info.BoundingRectangle
        if ($bounds.IsEmpty -or $bounds.Width -lt 1 -or $bounds.Height -lt 1) { throw 'The control has no visible bounds.' }
        $point = [Windows.Point]::new($bounds.X + $bounds.Width/2, $bounds.Y + $bounds.Height/2)
      }
      [StodexPointer]::Move($rootHandle, [int]$point.X, [int]$point.Y)
      $current = $element.Current
      if (!$current.IsEnabled -or $current.IsOffscreen -or $current.IsPassword) { throw 'The control changed. Inspect the window again.' }
      switch ($req.operation) {
        'set_text' {
          if ($null -ne $pattern) { $pattern.SetValue([string]$req.text) }
          else { [StodexPointer]::Replace($rootHandle, $edit, [uint32]$owner, [string]$req.text) }
        }
        'click_control' {
          if ($pattern -is [Windows.Automation.InvokePattern]) { $pattern.Invoke() }
          elseif ($pattern -is [Windows.Automation.TogglePattern]) { $pattern.Toggle() }
          else { $pattern.Select() }
        }
        'move_pointer' {}
        default { throw 'Unknown operation.' }
      }
      Respond @{ completed=$true }
      return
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
}

while ($null -ne ($line = [Console]::ReadLine())) {
  try { Invoke-DesktopControl (ConvertFrom-Json -InputObject $line -ErrorAction Stop) }
  catch { [Console]::WriteLine((ConvertTo-Json -InputObject @{ error = $_.Exception.Message } -Compress)) }
}
