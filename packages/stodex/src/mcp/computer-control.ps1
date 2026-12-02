$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class StodexDesktop {
  delegate bool EnumWindow(IntPtr window, IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindow callback, IntPtr state);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  public class Window { public string window; public string title; }
  public static bool Visible(IntPtr window, uint owner) {
    uint actual; int cloaked;
    GetWindowThreadProcessId(window, out actual);
    return actual == owner && GetAncestor(window, 2) == window && IsWindowVisible(window) && !IsIconic(window) &&
      (DwmGetWindowAttribute(window, 14, out cloaked, 4) != 0 || cloaked == 0);
  }
  public static Window[] Windows(uint excludedOwner) {
    var result = new List<Window>();
    EnumWindows(delegate(IntPtr window, IntPtr state) {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      if (owner == excludedOwner || !Visible(window, owner)) return true;
      var title = new StringBuilder(1024);
      if (GetWindowText(window, title, title.Capacity) > 0)
        result.Add(new Window { window = owner + ":" + window.ToInt64(), title = title.ToString() });
      return true;
    }, IntPtr.Zero);
    return result.ToArray();
  }
}
"@
# GetWindowRect and PrintWindow must agree on physical pixels before the first
# capture, including when no pointer operation has initialized this worker.
[void][StodexDesktop]::SetThreadDpiAwarenessContext([IntPtr](-4))
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, UIAutomationClientsideProviders
# The .NET Framework proxy loader walks the managed call stack. A direct
# PowerShell dynamic call has no declaring type and loses the Win32 proxies.
$providers = [UIAutomationClientsideProviders.UIAutomationClientSideProviders].Assembly.GetName()
[Windows.Automation.ClientSettings].GetMethod("RegisterClientSideProviderAssembly").Invoke($null, @($providers))

$script:controlWindow = $null
$script:controls = @{}
$script:capture = $null
$cache = [Windows.Automation.CacheRequest]::new()
$cache.TreeScope = [Windows.Automation.TreeScope]::Element
foreach ($property in @('Name', 'ControlType', 'IsEnabled', 'IsOffscreen', 'IsPassword', 'ProcessId')) {
  $cache.Add([Windows.Automation.AutomationElement]::("${property}Property"))
}
function ControlId($element) { return ($element.GetRuntimeId() -join '.') }
function Respond($value) { [Console]::WriteLine((ConvertTo-Json -InputObject @{ value = $value } -Depth 7 -Compress)) }
function Invoke-DesktopControl($req) {
  if ($req.operation -eq 'list_windows') {
    Respond @([StodexDesktop]::Windows([uint32]$req.feedbackProcess))
    return
  }
  $owner, $hwnd = $req.window.Split(':')
  if (![StodexDesktop]::Visible([IntPtr]([int64]$hwnd), [uint32]$owner)) { throw 'Window changed or is no longer visible. List windows again.' }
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
    try {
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
      $script:capture = @{ token=[Guid]::NewGuid().ToString(); window=$req.window; left=$rect.left; top=$rect.top; right=$rect.right; bottom=$rect.bottom; width=$small.Width; height=$small.Height }
      Respond @{ data=[Convert]::ToBase64String($stream.ToArray()); capture=$script:capture.token; width=$small.Width; height=$small.Height }
    } finally { $stream.Dispose(); $small.Dispose() }
    } finally { $bitmap.Dispose() }
    return
  }
  if ($req.operation -in 'click_control', 'set_text', 'move_pointer', 'click_point', 'drag_pointer', 'scroll_window', 'press_key') {
    if (-not ('StodexPointer' -as [type])) {
      Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class StodexPointer {
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X,Y; }
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetTopWindow(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
  [StructLayout(LayoutKind.Sequential)] struct Bounds { public int left,top,right,bottom; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Bounds bounds);
  public static uint FeedbackProcess;
  static readonly List<ushort> HeldKeys = new List<ushort>();
  static int HeldMouse;
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int x,y; public uint data,flags,time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KeyboardInput { public ushort key,scan; public uint flags,time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct InputData { [FieldOffset(0)] public MouseInput mouse; [FieldOffset(0)] public KeyboardInput keyboard; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public InputData data; }
  [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] input, int size);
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
    Focus(window);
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
        if (Math.Abs(lastX-x)>2 || Math.Abs(lastY-y)>2) throw new InvalidOperationException("The target is outside the available desktop. Requested "+x+","+y+"; Windows applied "+lastX+","+lastY+".");
        return;
      }
      Thread.Sleep(12);
    }
  }
  public static void Focus(IntPtr window) {
    // AttachThreadInput resets thread keyboard state. Reject manual input
    // before joining input queues, including keyboard-only operations.
    foreach (var key in new[] {1,2,4,16,17,18})
      if ((GetAsyncKeyState(key)&0x8000)!=0) throw new OperationCanceledException("The user is holding a mouse button or modifier key.");
    if (GetForegroundWindow() != window) {
      uint owner;
      uint foreground = GetWindowThreadProcessId(GetForegroundWindow(),out owner), current = GetCurrentThreadId();
      bool attached = foreground != 0 && foreground != current && AttachThreadInput(current,foreground,true);
      try { SetForegroundWindow(window); }
      finally { if (attached) AttachThreadInput(current,foreground,false); }
    }
    if (GetForegroundWindow() != window) throw new InvalidOperationException("The target window could not receive focus. Capture the window again.");
  }
  public static void At(IntPtr window, int x, int y) {
    var hit = GetAncestor(WindowFromPoint(new Point { X=x, Y=y }),2);
    uint owner;
    GetWindowThreadProcessId(hit,out owner);
    // Our click-through cursor is a separate top-level window. It must not
    // obscure the target for hit testing, while every other overlay still does.
    if (owner == FeedbackProcess) {
      for (hit=GetTopWindow(IntPtr.Zero);hit!=IntPtr.Zero;hit=GetWindow(hit,2)) {
        Bounds bounds; int cloaked; GetWindowThreadProcessId(hit,out owner);
        if (owner==FeedbackProcess || !IsWindowVisible(hit) || IsIconic(hit) || !GetWindowRect(hit,out bounds) ||
            (DwmGetWindowAttribute(hit,14,out cloaked,4)==0 && cloaked!=0)) continue;
        if (x>=bounds.left && x<bounds.right && y>=bounds.top && y<bounds.bottom) break;
      }
    }
    if (GetForegroundWindow() != window || hit != window)
      throw new InvalidOperationException("The observed point is covered by another window. Capture the window again.");
  }
  static void Guard() {
    Console.WriteLine("{\"input\":{\"mouse\":"+HeldMouse+",\"keys\":["+string.Join(",",HeldKeys)+"]}}");
    Console.Out.Flush();
    if (Console.ReadLine()!="ack") throw new OperationCanceledException("Desktop input guard disconnected.");
  }
  static void Mouse(uint flags, int data) {
    if ((flags==4 || flags==16) && HeldMouse!=(int)flags) return;
    if (flags==2 || flags==8) {
      if ((GetAsyncKeyState(flags==2 ? 1 : 2)&0x8000)!=0) throw new OperationCanceledException("The user is holding this mouse button.");
      HeldMouse=flags==2 ? 4 : 16; Guard();
    }
    var input = new Input { type=0, data=new InputData { mouse=new MouseInput { flags=flags, data=unchecked((uint)data) } } };
    if (SendInput(1,new[] { input },Marshal.SizeOf(typeof(Input))) != 1) throw new InvalidOperationException("Windows rejected the pointer input.");
    if (flags==4 || flags==16) { HeldMouse=0; Guard(); }
  }
  public static void Click(IntPtr window, int x, int y, bool right, int count) {
    Move(window,x,y);
    for (int i=0;i<count;i++) {
      At(window,x,y);
      try { Mouse(right ? 8u : 2u,0); }
      finally { Mouse(right ? 16u : 4u,0); }
      if (i+1<count) Thread.Sleep(70);
    }
  }
  public static void Scroll(IntPtr window, int x, int y, int steps) {
    Move(window,x,y); At(window,x,y); Mouse(0x0800,steps*120);
  }
  public static void Drag(IntPtr window, int x, int y, int toX, int toY) {
    Move(window,x,y); At(window,x,y); At(window,toX,toY);
    int lastX=x,lastY=y;
    try {
      Mouse(2,0);
      for (int i=1;i<=30;i++) {
        Point current;
        if (!GetCursorPos(out current) || Math.Abs(current.X-lastX)>2 || Math.Abs(current.Y-lastY)>2)
          throw new OperationCanceledException("Pointer movement interrupted.");
        int nextX=x+(int)Math.Round((toX-x)*i/30d), nextY=y+(int)Math.Round((toY-y)*i/30d);
        At(window,nextX,nextY);
        if (!SetCursorPos(nextX,nextY)) throw new InvalidOperationException("The pointer could not move.");
        lastX=nextX; lastY=nextY; Thread.Sleep(12);
      }
    } finally { Mouse(4,0); }
  }
  static void Key(ushort key, bool release) {
    if (release && !HeldKeys.Contains(key)) return;
    if (!release) {
      if ((GetAsyncKeyState(key)&0x8000)!=0) throw new OperationCanceledException("The user is holding this keyboard key.");
      HeldKeys.Add(key); Guard();
    }
    var input = new Input { type=1, data=new InputData { keyboard=new KeyboardInput { key=key, flags=release ? 2u : 0u } } };
    if (SendInput(1,new[] { input },Marshal.SizeOf(typeof(Input))) != 1) throw new InvalidOperationException("Windows rejected the keyboard input.");
    if (release) { HeldKeys.Remove(key); Guard(); }
  }
  public static void ReleaseOwned() {
    var keys=HeldKeys.ToArray(); Array.Reverse(keys);
    foreach (var key in keys) Key(key,true);
    if (HeldMouse!=0) Mouse((uint)HeldMouse,0);
  }
  public static void Press(IntPtr window, ushort key, ushort[] modifiers) {
    foreach (var modifier in new[] {16,17,18})
      if ((GetAsyncKeyState(modifier)&0x8000)!=0) throw new OperationCanceledException("The user is holding a modifier key.");
    var held = new List<ushort>();
    try {
      foreach (var modifier in modifiers) {
        if (GetForegroundWindow()!=window) throw new OperationCanceledException("Window focus changed during keyboard input.");
        Key(modifier,false); held.Add(modifier);
      }
      if (GetForegroundWindow()!=window) throw new OperationCanceledException("Window focus changed during keyboard input.");
      try { Key(key,false); } finally { Key(key,true); }
    } finally { held.Reverse(); foreach (var modifier in held) Key(modifier,true); }
  }
}
"@
    }
    [StodexPointer]::FeedbackProcess = [uint32]$req.feedbackProcess
  }
  $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
  $rootHandle = [IntPtr]([int64]$hwnd)
  if ($req.operation -in 'click_point', 'drag_pointer', 'scroll_window', 'press_key') {
    $observed = $script:capture
    if ($null -eq $observed -or $observed.window -ne $req.window -or $observed.token -ne $req.capture) { throw 'Capture this window again before acting on screenshot coordinates or keys.' }
    $script:capture = $null
    [StodexPointer]::Focus($rootHandle)
    $actual = [StodexWindowCapture+Rect]::new()
    if (![StodexWindowCapture]::GetWindowRect($rootHandle, [ref]$actual) -or $actual.left -ne $observed.left -or $actual.top -ne $observed.top -or $actual.right -ne $observed.right -or $actual.bottom -ne $observed.bottom) { throw 'Window geometry changed. Capture this window again.' }
    if ($req.operation -eq 'press_key') {
      $element = [Windows.Automation.AutomationElement]::FocusedElement
      if ($null -eq $element -or $element.Current.ProcessId -ne [int]$owner) { throw 'The focused control is outside the target window.' }
      $keys = @{ Enter=13; Escape=27; Tab=9; Space=32; Backspace=8; Delete=46; Home=36; End=35; PageUp=33; PageDown=34; ArrowLeft=37; ArrowUp=38; ArrowRight=39; ArrowDown=40 }
      $modifiers = @($req.modifiers)
      if (($req.key -eq 'Escape' -and ($modifiers -contains 'Control' -or $modifiers -contains 'Alt')) -or ($req.key -eq 'Tab' -and $modifiers -contains 'Alt') -or ($req.key -eq 'Delete' -and $modifiers -contains 'Control' -and $modifiers -contains 'Alt')) { throw 'System keyboard shortcuts are not supported.' }
      $code = if ($keys.ContainsKey($req.key)) { $keys[$req.key] } elseif ($req.key -cmatch '^[A-Z]$') { [int][char]$req.key } else { throw 'Unsupported key.' }
    } else {
      $points = @(@{ x=$req.x; y=$req.y })
      if ($req.operation -eq 'drag_pointer') { $points += @{ x=$req.toX; y=$req.toY } }
      foreach ($point in $points) {
        if ($point.x -lt 0 -or $point.y -lt 0 -or $point.x -ge $observed.width -or $point.y -ge $observed.height) { throw 'Point is outside the captured image.' }
        $point.x = $observed.left + [int][Math]::Floor(($point.x + 0.5) * ($observed.right - $observed.left) / $observed.width)
        $point.y = $observed.top + [int][Math]::Floor(($point.y + 0.5) * ($observed.bottom - $observed.top) / $observed.height)
        [StodexPointer]::At($rootHandle, $point.x, $point.y)
        $element = [Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($point.x, $point.y))
        while ($null -ne $element) {
          if ($element.Current.IsPassword) { throw 'Password controls cannot be operated through screenshot coordinates.' }
          if ($element.Current.NativeWindowHandle -eq [int64]$hwnd) { break }
          $element = $walker.GetParent($element)
        }
        if ($null -eq $element) { throw 'The observed control could not be verified within the target window.' }
      }
    }
    if ($req.operation -eq 'press_key') {
      while ($null -ne $element) {
        if ($element.Current.IsPassword) { throw 'Keyboard input into password controls is not supported.' }
        if ($element.Current.NativeWindowHandle -eq [int64]$hwnd) { break }
        $element = $walker.GetParent($element)
      }
      if ($null -eq $element) { throw 'The focused control could not be verified within the target window.' }
      $modifierKeys = @{ Control=17; Shift=16; Alt=18 }
      [StodexPointer]::Press($rootHandle, [uint16]$code, [uint16[]]@($modifiers | Select-Object -Unique | ForEach-Object { $modifierKeys[$_] }))
    } elseif ($req.operation -eq 'click_point') {
      [StodexPointer]::Click($rootHandle, $points[0].x, $points[0].y, ($req.button -eq 'right'), [int]$req.clicks)
    } elseif ($req.operation -eq 'scroll_window') {
      [StodexPointer]::Scroll($rootHandle, $points[0].x, $points[0].y, [int]$req.steps)
    } else {
      [StodexPointer]::Drag($rootHandle, $points[0].x, $points[0].y, $points[1].x, $points[1].y)
    }
    Respond @{ completed=$true; recapture=$true }
    return
  }
  $window = [Windows.Automation.AutomationElement]::FromHandle($rootHandle)
  $queue = [Collections.Generic.Queue[Windows.Automation.AutomationElement]]::new()
  if ($req.operation -ne 'inspect_window' -and $script:controlWindow -eq $req.window -and $script:controls.ContainsKey($req.control)) {
    $cached = $script:controls[$req.control].GetUpdatedCache($cache)
    $ancestor = $cached
    while ($null -ne $ancestor) {
      if ($ancestor.Current.IsPassword) { throw 'Password controls cannot be operated.' }
      if ($ancestor.Current.NativeWindowHandle -eq [int64]$hwnd) { break }
      $ancestor = $walker.GetParent($ancestor)
    }
    if ($null -eq $ancestor) { throw 'The control moved outside the target window. Inspect the window again.' }
    $queue.Enqueue($cached)
  } else {
    $queue.Enqueue($window.GetUpdatedCache($cache))
  }
  if ($req.operation -eq 'inspect_window') {
    $script:controlWindow = $req.window
    $script:controls = @{}
  }
  $rows = [Collections.Generic.List[object]]::new()
  $visited = 0
  $truncated = $false
  while ($queue.Count -gt 0 -and $visited -lt 400) {
    $element = $queue.Dequeue()
    $visited++
    $info = $element.Cached
    if ($info.IsPassword) { continue }
    $id = ControlId $element
    if ($req.operation -eq 'inspect_window') {
      $script:controls[$id] = $element
      $rows.Add([pscustomobject]@{ control=$id; role=$info.ControlType.ProgrammaticName.Replace('ControlType.', ''); name=$info.Name; enabled=$info.IsEnabled })
    } elseif ($id -eq $req.control) {
      $script:capture = $null
      if (!$info.IsEnabled -or $info.IsOffscreen -or $info.ProcessId -ne [int]$owner) { throw 'The control is unavailable. Inspect the window again.' }
      $pattern = $null
      $rootHandle = [IntPtr]([int64]$hwnd)
      $edit = [IntPtr]$element.Current.NativeWindowHandle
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
        $bounds = $element.Current.BoundingRectangle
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
    $child = $walker.GetFirstChild($element, $cache)
    while ($null -ne $child) {
      if ($visited + $queue.Count -ge 400) { $truncated = $true; break }
      $queue.Enqueue($child)
      $child = $walker.GetNextSibling($child, $cache)
    }
  }
  if ($req.operation -ne 'inspect_window') { throw 'Control not found. Inspect the window again.' }
  Respond @{ controls=$rows; truncated=$truncated }
}

while ($null -ne ($line = [Console]::ReadLine())) {
  try { Invoke-DesktopControl (ConvertFrom-Json -InputObject $line -ErrorAction Stop) }
  catch {
    $message = $_.Exception.Message
    if ('StodexPointer' -as [type]) { try { [StodexPointer]::ReleaseOwned() } catch {} }
    [Console]::WriteLine((ConvertTo-Json -InputObject @{ error = $message } -Compress))
  }
}
