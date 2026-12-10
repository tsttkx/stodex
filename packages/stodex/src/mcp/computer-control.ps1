$ErrorActionPreference = 'Stop'
if ([Console]::InputEncoding.CodePage -ne 65001) { [Console]::InputEncoding = [Text.UTF8Encoding]::new($false) }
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
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr window,int command);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window,uint command);
  [DllImport("user32.dll",EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr window,int index);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint source,uint target,bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  public class Window { public string window; public string title; }
  public static uint Owner(IntPtr w) { uint pid; GetWindowThreadProcessId(w,out pid); return pid; }
  public static bool Visible(IntPtr window, uint owner) {
    uint actual; int cloaked;
    GetWindowThreadProcessId(window, out actual);
    return actual == owner && GetAncestor(window, 2) == window && IsWindowVisible(window) && !IsIconic(window) &&
      (DwmGetWindowAttribute(window, 14, out cloaked, 4) != 0 || cloaked == 0);
  }
  public static string Unavailable(IntPtr window,uint owner) {
    uint actual; int cloaked;
    GetWindowThreadProcessId(window,out actual);
    if(actual!=owner || actual==0) return "window-replaced";
    if(IsIconic(window)) return "minimized";
    if(!IsWindowVisible(window)) return "hidden";
    if(GetAncestor(window,2)!=window) return "not-top-level";
    if(DwmGetWindowAttribute(window,14,out cloaked,4)==0 && cloaked!=0) return "cloaked";
    return "";
  }
  public static IntPtr[] RestoreCandidates(uint[] owners) {
    var found=new List<IntPtr>(); var rank=new Dictionary<IntPtr,int>();
    EnumWindows(delegate(IntPtr window,IntPtr state) {
      uint owner; int cloaked; GetWindowThreadProcessId(window,out owner);
      if(Array.IndexOf(owners,owner)<0 || GetAncestor(window,2)!=window || !IsWindowEnabled(window) ||
        (DwmGetWindowAttribute(window,14,out cloaked,4)==0 && cloaked!=0)) return true;
      var title=new StringBuilder(256);
      var style=GetWindowLong(window,-20);
      if(GetWindowText(window,title,title.Capacity)==0 || (style&0x08000000)!=0) return true;
      if(!IsWindowVisible(window) && (GetWindow(window,4)!=IntPtr.Zero || (style&0x80)!=0 || (GetWindowLong(window,-16)&0x00c00000)==0)) return true;
      rank[window]=(GetForegroundWindow()==window?16:0)+(IsWindowVisible(window)?8:0)+(!IsIconic(window)?4:0)+(GetWindow(window,4)==IntPtr.Zero?2:0);
      found.Add(window); return true;
    },IntPtr.Zero);
    // Stable order for equivalent windows (EnumWindows starts at the top).
    return System.Linq.Enumerable.ToArray(System.Linq.Enumerable.OrderByDescending(found,w=>rank[w]));
  }
  public static bool Activate(IntPtr window,uint owner,bool restore) {
    for(int attempt=0;attempt<3;attempt++) {
      uint actual; int cloaked;
      uint target=GetWindowThreadProcessId(window,out actual);
      if(target==0 || actual!=owner || GetAncestor(window,2)!=window ||
         !IsWindowEnabled(window) || (DwmGetWindowAttribute(window,14,out cloaked,4)==0 && cloaked!=0)) return false;
      foreach(var k in new[]{1,2,4,16,17,18,91,92}) if((GetAsyncKeyState(k)&0x8000)!=0) return false;
      if(restore && (IsIconic(window) || !IsWindowVisible(window))) {
        ShowWindowAsync(window,IsIconic(window)?9:5);
        for(int w=0;w<10 && !Visible(window,owner);w++) System.Threading.Thread.Sleep(20);
      }
      if(Visible(window,owner) && GetForegroundWindow()==window) return true;
      uint own=GetCurrentThreadId(),front=GetWindowThreadProcessId(GetForegroundWindow(),out actual);
      bool attFront=attempt>0 && front!=0 && front!=own && AttachThreadInput(own,front,true);
      bool attTarget=attempt>0 && target!=own && target!=front && AttachThreadInput(own,target,true);
      try {
        if(attempt>0) BringWindowToTop(window);
        SetForegroundWindow(window);
      }
      finally {
        if(attTarget) AttachThreadInput(own,target,false);
        if(attFront) AttachThreadInput(own,front,false);
      }
      for(int i=0;i<8;i++) {
        if(Visible(window,owner) && GetForegroundWindow()==window) return true;
        System.Threading.Thread.Sleep(25);
      }
    }
    return false;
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
$script:controlWindow = $null
$script:controls = @{}
$script:capture = $null
$script:cache = $null
function Respond($value) {
  $reply = @{ value = $value }
  if ($script:jianyingExport) { $reply.scope = 'jianying-export' }
  if ($script:jianyingExport -and $value -is [hashtable]) {
    if (!(Test-JianyingWindow ([IntPtr]([int64]$hwnd)) ([uint32]$owner) $false)) {
      if ($value.completed -eq $true) {
        # A successful click may replace the project window. Do not attest
        # a stale target or tell the model to issue the same input again.
        $reply.value = @{ completed=$true; recapture=$true; windows=@(Get-JianyingWindows); instruction='操作已发出，剪映窗口已切换。请根据返回的窗口重新截图核对，不要重复操作。' }
        Write-DesktopReply $reply
        return
      }
      throw 'The Jianying editor window changed.'
    }
    $value.scope = 'jianying-export'
  }
  Write-DesktopReply $reply
}
function Initialize-DesktopCapture {
    Add-Type -AssemblyName System.Drawing
    if (-not ('StodexWindowCapture' -as [type])) {
      Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
public class StodexWindowCapture {
  // Never compare decoded JPEGs. The per-window action guard needs exact pixels.
  public static byte[] Pixels(Bitmap image) {
    var rect=new Rectangle(0,0,image.Width,image.Height);
    var data=image.LockBits(rect,ImageLockMode.ReadOnly,PixelFormat.Format32bppArgb);
    try {
      var bytes=new byte[rect.Width*rect.Height*4];
      for(int y=0;y<rect.Height;y++)
        Marshal.Copy(IntPtr.Add(data.Scan0,y*data.Stride),bytes,y*rect.Width*4,rect.Width*4);
      return bytes;
    } finally { image.UnlockBits(data); }
  }
  public static bool Black(byte[] pixels,int width,int height) {
    // PrintWindow can include a dim DWM outline even for borderless black windows.
    int rim=Math.Min(16,Math.Min(width,height)/16);
    for(int i=0;i<pixels.Length;i+=4) {
      int b=pixels[i],g=pixels[i+1],r=pixels[i+2];
      if(b<=2 && g<=2 && r<=2) continue;
      if(b>80 || g>80 || r>80 || Math.Abs(r-g)>3 || Math.Abs(g-b)>3) return false;
      int x=(i/4)%width,y=(i/4)/width;
      if(x>=rim && y>=rim && x<width-rim && y<height-rim) return false;
    }
    return true;
  }
  public static bool Changed(byte[] before, byte[] after) {
    if(before.Length!=after.Length) return true;
    int changed=0;
    for(int i=0;i<after.Length;i+=4) {
      if(Math.Abs(before[i]-after[i])>12 || Math.Abs(before[i+1]-after[i+1])>12 || Math.Abs(before[i+2]-after[i+2])>12)
        if(++changed>=32) return true;
    }
    return false;
  }
  public static bool Matches(byte[] before,byte[] after,int width,int height,int x,int y) {
    if(x<0 || y<0 || x>=width || y>=height || before.Length!=after.Length) return false;
    for(int row=Math.Max(0,y-16);row<Math.Min(height,y+16);row++)
      for(int i=4*(row*width+Math.Max(0,x-24));i<4*(row*width+Math.Min(width,x+24));i++)
        if(before[i]!=after[i]) return false;
    return true;
  }
  static readonly ImageCodecInfo Jpeg=Array.Find(ImageCodecInfo.GetImageEncoders(),c=>c.FormatID==ImageFormat.Jpeg.Guid);
  public static string Encode(Bitmap image,long quality) {
    using(var stream=new MemoryStream())
    using(var options=new EncoderParameters(1)) {
      options.Param[0]=new EncoderParameter(Encoder.Quality,quality);
      image.Save(stream,Jpeg,options);
      return Convert.ToBase64String(stream.GetBuffer(),0,(int)stream.Length);
    }
  }
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int left, top, right, bottom; }
}
"@
    }
}
function Get-CaptureRegion($region,$small,$bitmap) {
  if (!$region) { return }
  if ($region.x -lt 0 -or $region.y -lt 0 -or $region.width -lt 1 -or $region.height -lt 1 -or
      $region.x+$region.width -gt $small.Width -or $region.y+$region.height -gt $small.Height) { throw 'Region is outside the full screenshot.' }
  $sx = $bitmap.Width / $small.Width
  $sy = $bitmap.Height / $small.Height
  $x = [int][Math]::Floor($region.x*$sx)
  $y = [int][Math]::Floor($region.y*$sy)
  $right = [Math]::Min($bitmap.Width,[int][Math]::Ceiling(($region.x+$region.width)*$sx))
  $bottom = [Math]::Min($bitmap.Height,[int][Math]::Ceiling(($region.y+$region.height)*$sy))
  return [Drawing.Rectangle]::new($x,$y,$right-$x,$bottom-$y)
}
function Expand-CaptureRegion($bitmap,$crop) {
  $piece = $bitmap.Clone($crop,[Drawing.Imaging.PixelFormat]::Format32bppArgb)
  try {
    $scale = [Math]::Min(3.0,1280.0/[Math]::Max($piece.Width,$piece.Height))
    return [Drawing.Bitmap]::new($piece,[Math]::Max(1,[int]($piece.Width*$scale)),[Math]::Max(1,[int]($piece.Height*$scale)))
  } finally { $piece.Dispose() }
}
function Resize-CaptureBitmap($bitmap) {
  # Integer overloads round the scale to zero for 2560px and larger windows.
  $scale = [Math]::Min(1.0, 1280.0 / [Math]::Max($bitmap.Width, $bitmap.Height))
  return [Drawing.Bitmap]::new($bitmap, [Math]::Max(1, [int]($bitmap.Width * $scale)), [Math]::Max(1, [int]($bitmap.Height * $scale)))
}
function ConvertTo-ScreenPoint($observed, [int]$x, [int]$y) {
  if ($x -lt 0 -or $y -lt 0 -or $x -ge $observed.width -or $y -ge $observed.height) { throw 'Point is outside the captured image.' }
  if ($observed.crop) {
    return @{
      x = $observed.left + $observed.crop.X + [int][Math]::Floor(($x+0.5)*$observed.crop.Width/$observed.width)
      y = $observed.top + $observed.crop.Y + [int][Math]::Floor(($y+0.5)*$observed.crop.Height/$observed.height)
    }
  }
  return @{
    x = $observed.left + [int][Math]::Floor(($x + 0.5) * ($observed.right - $observed.left) / $observed.width)
    y = $observed.top + [int][Math]::Floor(($y + 0.5) * ($observed.bottom - $observed.top) / $observed.height)
  }
}
function Get-DesktopControlSnapshot($window,$walker,$cache,[uint32]$owner) {
  $limit = 400
  $nodes = @{}
  $ancestry = @{}
  $rows = [Collections.Generic.List[object]]::new()
  $queue = [Collections.Generic.Queue[Windows.Automation.AutomationElement]]::new()
  $queue.Enqueue($window.GetUpdatedCache($cache))
  $visited = 0
  $truncated = $false
  $interactive = @('Button','MenuItem','TabItem','ComboBox','Document','CheckBox','RadioButton','ListItem','Hyperlink','Slider','TreeItem','SplitButton','Spinner')
  $collect = {
    param($element,$id,$info)
    if (!$id -or $nodes.ContainsKey($id)) { return }
    $role = $info.ControlType.ProgrammaticName.Substring(12)
    if (!$info.Name -and $role -in 'Pane','Group','Custom','Text') { return }
    $rank = if ($role -eq 'Edit') { 0 } elseif ($role -in $interactive) { 1 } else { 2 }
    if ($info.IsOffscreen) { $rank += 3 }
    $nodes[$id] = $element
    $rows.Add([pscustomobject]@{rank=$rank;row=[pscustomobject]@{control=$id;role=$role;name=$info.Name;enabled=$info.IsEnabled}})
  }
  while ($queue.Count) {
    $element = $queue.Dequeue()
    $visited++
    $info = $element.Cached
    $id = $element.GetCachedPropertyValue([Windows.Automation.AutomationElement]::RuntimeIdProperty) -join '.'
    $ancestry[$id] = !$info.IsPassword -and (!$script:jianyingExport -or $info.ProcessId -eq $owner)
    if (!$ancestry[$id]) { continue }
    & $collect $element $id $info
    $child = $walker.GetFirstChild($element,$cache)
    while ($null -ne $child) {
      if ($visited + $queue.Count -ge $limit) { $truncated=$true; break }
      $queue.Enqueue($child)
      $child = $walker.GetNextSibling($child,$cache)
    }
  }
  if ($truncated) {
    # Search through the provider itself. A long history of text or buttons
    # must not exhaust the budget before the composer is even visited.
    $typeProperty = [Windows.Automation.AutomationElement]::ControlTypeProperty
    $visible = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::IsOffscreenProperty,$false)
    $editType = [Windows.Automation.PropertyCondition]::new($typeProperty,[Windows.Automation.ControlType]::Edit)
    $otherTypes = [Windows.Automation.OrCondition]::new([Windows.Automation.Condition[]]@(
      foreach ($role in $interactive) { [Windows.Automation.PropertyCondition]::new($typeProperty,[Windows.Automation.ControlType]::($role)) }
    ))
    $count = 0
    foreach ($kind in $editType,$otherTypes) {
      $query = [Windows.Automation.AndCondition]::new($kind,$visible,[Windows.Automation.Automation]::ControlViewCondition)
      $request = $cache.Activate()
      try { $found = $window.FindAll([Windows.Automation.TreeScope]::Descendants,$query) }
      finally { $request.Dispose() }
      foreach ($element in $found) {
        $id = $element.GetCachedPropertyValue([Windows.Automation.AutomationElement]::RuntimeIdProperty) -join '.'
        if (!$ancestry.ContainsKey($id)) {
          # A provider search flattens descendants. Recheck ancestors so a
          # password subtree or a foreign editor subtree remains inaccessible.
          $path = [Collections.Generic.List[string]]::new()
          $parent = $element
          $allowed = $false
          while ($null -ne $parent) {
            $key = $parent.GetCachedPropertyValue([Windows.Automation.AutomationElement]::RuntimeIdProperty) -join '.'
            if ($ancestry.ContainsKey($key)) { $allowed=$ancestry[$key]; break }
            $path.Add($key)
            if ($parent.Cached.IsPassword -or ($script:jianyingExport -and $parent.Cached.ProcessId -ne $owner)) { break }
            $parent=$walker.GetParent($parent,$cache)
          }
          foreach ($key in $path) { $ancestry[$key]=$allowed }
        }
        if (!$ancestry[$id]) { continue }
        & $collect $element $id $element.Cached
        if (++$count -ge $limit) { break }
      }
      if ($count -ge $limit) { break }
    }
  }
  $controls = @($rows | Sort-Object rank | Select-Object -First $limit -ExpandProperty row)
  $script:controls = @{}
  foreach ($row in $controls) { $script:controls[$row.control]=$nodes[$row.control] }
  return @{controls=$controls;truncated=$truncated}
}
function Get-WindowStateText([string]$state) {
  return @{'window-replaced'='原窗口已关闭或被替换'; minimized='窗口已最小化'; hidden='窗口已隐藏'; cloaked='窗口不在当前可见桌面'; 'not-top-level'='目标不再是顶层窗口'}[$state]
}
function Resolve-DesktopApp([string]$name) {
  if (!$name -or $name -match '[\\/:*?"<>|\x00-\x1f]|卸载|移除|uninstall|unins\d*|remove|setup|installer') { throw '请使用开始菜单中的应用名称。' }
  if ($name -in '剪映','JianyingPro') { $name = '剪映专业版' }
  if ($script:jianyingExport -and $name -ne '剪映专业版') { throw '本次仅允许启动剪映专业版。' }
  $shell = New-Object -ComObject WScript.Shell
  $paths = foreach ($dir in [Environment]::GetFolderPath('Programs'),[Environment]::GetFolderPath('CommonPrograms')) {
    if (!$dir) { continue }
    foreach ($link in (Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue)) {
      if ($link.BaseName -ne $name) { continue }
      $target = $shell.CreateShortcut($link.FullName).TargetPath
      if ($target -notmatch '^[A-Za-z]:\\.+\.exe$' -or !(Test-Path -LiteralPath $target -PathType Leaf)) { continue }
      $file = Get-Item -LiteralPath $target
      if ($file.BaseName -match '^(unins.*|setup|install.*|remove.*|cmd|powershell.*|pwsh|wscript|cscript|mshta|rundll32|regsvr32)$') { continue }
      if ($name -eq '剪映专业版') {
        $sig = Get-AuthenticodeSignature -LiteralPath $file.FullName
        if ($file.Name -ne 'JianyingPro.exe' -or $sig.Status -ne 'Valid' -or
          $sig.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false) -ne '深圳市脸萌科技有限公司') { continue }
      }
      $file.FullName
    }
  }
  $paths = @($paths | Sort-Object -Unique)
  if ($paths.Count -ne 1) { throw '没有找到唯一可验证的应用，请核对开始菜单中的名称。' }
  return $paths[0]
}
function Invoke-DesktopControl($req) {
  if (($script:jianyingExport -and $req.requiredScope -cne 'jianying-export') -or
    (!$script:jianyingExport -and $null -ne $req.requiredScope)) { throw 'Native editor scope mismatch.' }
  if ($req.operation -eq 'actions') { Invoke-DesktopActions $req; return }
  if ($req.operation -eq 'launch_app') {
    $path = Resolve-DesktopApp $req.app
    $script:capture = $null
    $script:controls = @{}
    $script:controlWindow = $null
    $owners = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($path)) -ErrorAction SilentlyContinue | Where-Object {
      try {
        $image = $_.MainModule.FileName
        if ($script:jianyingExport) {
          $sig = Get-AuthenticodeSignature -LiteralPath $image
          return $sig.Status -eq 'Valid' -and
            $sig.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false) -eq '深圳市脸萌科技有限公司'
        }
        return $image -eq $path
      } catch { return $false }
    } | ForEach-Object { [uint32]$_.Id })
    $candidates = @([StodexDesktop]::RestoreCandidates([uint32[]]$owners))
    if ($req.window) {
      $wantedPid,$wantedHandle = $req.window.Split(':')
      $handle = [IntPtr]([int64]$wantedHandle)
      if ([uint32]$wantedPid -notin $owners -or [StodexDesktop]::Unavailable($handle,[uint32]$wantedPid) -notin '','minimized','hidden' -or
          ($script:jianyingExport -and !(Test-JianyingWindow $handle ([uint32]$wantedPid) $false $true))) { throw '指定的窗口不属于此应用或已被替换。请使用当前可用窗口。' }
      $candidates = @($handle)
    }
    foreach ($handle in $candidates) {
      if ($script:jianyingExport) { [StodexEditorTarget]::CheckCancellation() }
      $pidOfWindow = [StodexDesktop]::Owner($handle)
      if ($pidOfWindow -notin $owners -or ($script:jianyingExport -and !(Test-JianyingWindow $handle $pidOfWindow $true $true))) { continue }
      $active = $script:jianyingExport -and [StodexEditorTarget]::Ready($handle,$pidOfWindow)
      if (!$active -and (!$script:jianyingExport -or [StodexEditorTarget]::CanActivate($handle,$pidOfWindow))) {
        $active = [StodexDesktop]::Activate($handle,$pidOfWindow,$true)
      }
      if ($script:jianyingExport) { $active = [StodexEditorTarget]::Ready($handle,$pidOfWindow) }
      Respond ([pscustomobject]@{ launched=$false; restored=$active; window="${pidOfWindow}:$($handle.ToInt64())"; app=$req.app; instruction=$(if($active){'已核实窗口在前台。'}else{'应用已运行，但目标窗口未能取得焦点。请检查窗口列表，不要重复启动。'}) })
      return
    }
    if ($owners.Count -and $script:jianyingExport -and @(Get-JianyingWindows).Count) {
      Respond ([pscustomobject]@{launched=$false;restored=$false;app=$req.app;instruction='剪映已运行，当前窗口无法激活。请检查现有窗口或弹窗，不要重复启动。'})
      return
    }
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $path
    $start.WorkingDirectory = [IO.Path]::GetDirectoryName($path)
    $start.UseShellExecute = $false
    foreach ($key in @($start.EnvironmentVariables.Keys)) {
      if ($key -match '^(STODEX_|OPENCODE_)|(_TOKEN|_API_KEY|_PASSWORD|_SECRET)$') { $start.EnvironmentVariables.Remove($key) }
    }
    if ($script:jianyingExport) { [StodexEditorTarget]::CheckCancellation() }
    $app = [Diagnostics.Process]::Start($start)
    try { Respond ([pscustomobject]@{ launched=$true; app=$req.app; instruction='已请求启动，请查看窗口列表确认加载完成，不要重复启动。' }) }
    finally { $app.Dispose() }
    return
  }
  if ($req.operation -eq 'list_windows' -or ($script:jianyingExport -and $req.operation -eq 'editor_windows')) {
    if ($script:jianyingExport) {
      if ($req.operation -eq 'list_windows') {
        $script:capture = $null
        $script:controls = @{}
        $script:controlWindow = $null
      }
      Respond @(Get-JianyingWindows)
      return
    }
    Respond @([StodexDesktop]::Windows([uint32]$req.feedbackProcess))
    return
  }
  if ($req.operation -eq 'capture_window') { $script:capture = $null }
  $owner, $hwnd = $req.window.Split(':')
  if ($script:jianyingExport) {
    if (!(Test-JianyingWindow ([IntPtr]([int64]$hwnd)) ([uint32]$owner) $false)) {
      $state = [StodexDesktop]::Unavailable([IntPtr]([int64]$hwnd),[uint32]$owner)
      if ($state) { throw "剪映窗口状态已变化：$(Get-WindowStateText $state)。操作未执行。" }
      throw '此窗口未经过本次窗口列表确认，或包含不允许操作的外部控件。操作未执行。'
    }
    $editor = [IntPtr]([int64]$hwnd)
    if ($req.operation -eq 'editor_ready') {
      Respond @{ ready=[StodexEditorTarget]::Ready($editor,[uint32]$owner) }
      return
    }
    if ($req.operation -notin 'capture_window','inspect_window','set_text','click_control','click_point','scroll_window','hover_point','drag_pointer' -or
      ($req.operation -eq 'click_point' -and $req.button -ne 'left')) { throw 'Unsupported Jianying export operation.' }
    if ($req.operation -in 'set_text','click_control' -and ($script:controlWindow -ne $req.window -or !$script:controls.ContainsKey($req.control))) { throw 'Inspect this Jianying editor window before using a control.' }
    if ($req.operation -notin 'inspect_window','capture_window') {
      if ($req.operation -notin 'set_text','click_control' -and
          (!$script:capture -or $script:capture.window -ne $req.window -or $script:capture.token -ne $req.capture)) {
        throw 'Capture this window again before acting on screenshot coordinates.'
      }
      if (![StodexEditorTarget]::Ready($editor,[uint32]$owner)) {
        # A foreground change can change the layout. Consume the old observation
        # before requesting activation and never replay the original input.
        $script:capture = $null
        $script:controls = @{}
        $script:controlWindow = $null
        if ([StodexEditorTarget]::CanActivate($editor,[uint32]$owner)) { [void][StodexDesktop]::Activate($editor,[uint32]$owner,$false) }
        $ready = [StodexEditorTarget]::Ready($editor,[uint32]$owner)
        if (!$ready) { throw "$([StodexEditorTarget]::Blocker($editor,[uint32]$owner))本次操作未执行。请检查当前窗口，不要重试同一次点击。" }
        Respond @{ focusLost=$true; ready=$true }
        return
      }
    }
  }
  $state = [StodexDesktop]::Unavailable([IntPtr]([int64]$hwnd),[uint32]$owner)
  if ($state) {
    $other = @([StodexDesktop]::Windows([uint32]$req.feedbackProcess) | Where-Object { $_.window -like "${owner}:*" } | ForEach-Object { "$($_.window)「$($_.title)」" })
    $next = if ($other.Count) { "当前同一进程的窗口：$($other -join '、')。" } else { '请用启动应用恢复窗口或重新查看窗口列表。' }
    throw "$(Get-WindowStateText $state)。操作未执行。$next"
  }
  $app = [Diagnostics.Process]::GetProcessById([int]$owner)
  try { $appName = $app.ProcessName } finally { $app.Dispose() }
  if ($req.operation -eq 'capture_window') {
    Initialize-DesktopCapture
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
    $small = Resize-CaptureBitmap $bitmap
    $view = $small
    try {
      $pixels = [StodexWindowCapture]::Pixels($small)
      $blank = [StodexWindowCapture]::Black($pixels,$small.Width,$small.Height)
      $crop = Get-CaptureRegion $req.region $small $bitmap
      if ($crop) { $view = Expand-CaptureRegion $bitmap $crop }
      Initialize-DesktopActions
      $identity = [StodexActionGuard]::Observe([IntPtr]([int64]$hwnd))
      $token = [Guid]::NewGuid().ToString()
      $quality = if ($crop) { 94L } else { 88L }
      $image = @{ data=[StodexWindowCapture]::Encode($view,$quality); capture=$token; width=$view.Width; height=$view.Height; process=$appName; blank=$blank }
      if ($req.after -and $script:frame.token -eq $req.after -and $script:frame.window -eq $req.window) {
        $image.screenChanged = $script:frame.identity -ne $identity -or $script:frame.width -ne $small.Width -or $script:frame.height -ne $small.Height -or [StodexWindowCapture]::Changed($script:frame.pixels,$pixels)
      }
      $script:frame = @{window=$req.window;token=$token;identity=$identity;pixels=$pixels;width=$small.Width;height=$small.Height}
      if ($crop) {
        $image.region = @{x=$req.region.x;y=$req.region.y;width=$req.region.width;height=$req.region.height;fullWidth=$small.Width;fullHeight=$small.Height}
      }
      if (!$blank) {
        $script:capture = @{ token=$token; window=$req.window; left=$rect.left; top=$rect.top; right=$rect.right; bottom=$rect.bottom; width=$view.Width; height=$view.Height; crop=$crop; identity=$identity; inputTick=[StodexActionGuard]::InputTick();image=$pixels }
        if ($crop) { $script:capture.image = [StodexWindowCapture]::Pixels($view) }
      }
      if ($script:jianyingExport -and !$crop -and !$blank) {
        $hint = [StodexEditorTarget]::Button($small)
        if ($hint) { $image.buttonCandidate = @{ x=$hint[0]; y=$hint[1]; header=($hint[2] -eq 1) } }
      }
      Respond $image
    } finally { if ($view -ne $small) { $view.Dispose() }; $small.Dispose() }
    } finally { $bitmap.Dispose() }
    return
  }
  if ($req.operation -in 'click_control', 'set_text', 'move_pointer', 'hover_point', 'click_point', 'drag_pointer', 'scroll_window', 'press_key') {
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
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
  public static uint FeedbackProcess;
  public static bool ReportSequencePointer;
  static void ReportPoint(Point point) {
    if (ReportSequencePointer) Console.WriteLine("{\"pointer\":["+point.X+","+point.Y+"]}");
  }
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
  public static string NormalizeText(string value) {
    var text=value.Replace("\r\n","\n").Replace("\r","\n");
    for(int i=0;i<text.Length;i++) {
      char c=text[i];
      if ((c<32 && c!='\n' && c!='\t') || c==127)
        throw new ArgumentException("Unsupported control character in text.");
      if (char.IsLowSurrogate(c) || (char.IsHighSurrogate(c) &&
          (i+1>=text.Length || !char.IsLowSurrogate(text[++i]))))
        throw new ArgumentException("Invalid Unicode text.");
    }
    return text;
  }
  public static bool MatchesEditText(string expected,string observed) {
    string actual=NormalizeText(observed);
    if(actual==expected) return true;
    if(expected.Length==0) return actual.Trim('\n').Length==0;
    // An empty caret line can render as a second break, or as the Stodex
    // composer's single zero-width caret marker immediately after its <br>.
    // Keep every other character significant, including user-supplied spaces.
    return expected.EndsWith("\n",StringComparison.Ordinal) &&
      (actual==expected+"\n" || actual==expected+"\u200b");
  }
  public static void CheckTextTarget(IntPtr root,uint owner) {
    uint actual;
    var foreground=GetForegroundWindow();
    if (foreground!=root) {
      GetWindowThreadProcessId(foreground,out actual);
      throw new OperationCanceledException("The text target lost foreground ownership to process "+actual+".");
    }
    if (!IsWindowVisible(root) || !IsWindowEnabled(root) || IsIconic(root) ||
        GetWindowThreadProcessId(root,out actual)==0 || actual!=owner)
      throw new OperationCanceledException("The text target is no longer visible and enabled in its original process.");
    foreach(var key in new[] {1,2,4,16,17,18,91,92})
      if ((GetAsyncKeyState(key)&0x8000)!=0) throw new OperationCanceledException("Manual input is in progress.");
  }
  static Input[] TextInput(string value) {
    var text=NormalizeText(value);
    if (text.Length>32) throw new ArgumentException("Text input batch is too large.");
    var input=new Input[text.Length*2];
    for(int i=0;i<text.Length;i++) {
      ushort scan=text[i];
      input[i*2]=new Input { type=1,data=new InputData { keyboard=new KeyboardInput { scan=scan,flags=4 } } };
      input[i*2+1]=new Input { type=1,data=new InputData { keyboard=new KeyboardInput { scan=scan,flags=6 } } };
    }
    return input;
  }
  // These are the leading methods from the Windows SDK COM interfaces.
  // The legacy .NET UIA wrapper does not expose AriaProperties (30102).
  [ComImport,Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface NativeAutomation {
    void CompareElements(IntPtr first,IntPtr second,[MarshalAs(UnmanagedType.Bool)] out bool same);
    void CompareRuntimeIds(IntPtr first,IntPtr second,[MarshalAs(UnmanagedType.Bool)] out bool same);
    void GetRootElement(out NativeElement element);
    void ElementFromHandle(IntPtr window,out NativeElement element);
    void ElementFromPoint(Point point,out NativeElement element);
    void GetFocusedElement(out NativeElement element);
  }
  [ComImport,Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface NativeElement {
    void SetFocus();
    void GetRuntimeId([MarshalAs(UnmanagedType.SafeArray,SafeArraySubType=VarEnum.VT_I4)] out int[] id);
    void FindFirst(int scope,IntPtr condition,out NativeElement element);
    void FindAll(int scope,IntPtr condition,out IntPtr elements);
    void FindFirstBuildCache(int scope,IntPtr condition,IntPtr cache,out NativeElement element);
    void FindAllBuildCache(int scope,IntPtr condition,IntPtr cache,out IntPtr elements);
    void BuildUpdatedCache(IntPtr cache,out NativeElement element);
    void GetCurrentPropertyValue(int property,[MarshalAs(UnmanagedType.Struct)] out object value);
  }
  public static bool IsMultiline(IntPtr root,uint owner,string runtimeId) {
    CheckTextTarget(root,owner);
    var client=(NativeAutomation)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("ff48dba4-60ef-4201-aa87-54103eef594e")));
    NativeElement element=null;
    try {
      client.GetFocusedElement(out element);
      if(element==null) throw new OperationCanceledException("The editable control lost focus.");
      int[] id; object process,password,aria;
      element.GetRuntimeId(out id);
      element.GetCurrentPropertyValue(30002,out process);
      element.GetCurrentPropertyValue(30019,out password);
      element.GetCurrentPropertyValue(30102,out aria);
      CheckTextTarget(root,owner);
      if(string.Join(".",id)!=runtimeId || Convert.ToUInt32(process)!=owner || !(password is bool) || (bool)password)
        throw new OperationCanceledException("The focused text control identity changed.");
      return System.Text.RegularExpressions.Regex.IsMatch(aria as string ?? "",@"(?:^|;)multiline=true(?:;|$)");
    } finally {
      if(element!=null) Marshal.ReleaseComObject(element);
      Marshal.ReleaseComObject(client);
    }
  }
  public static void TypeText(IntPtr root,uint owner,string value) {
    var input=TextInput(value);
    if(input.Length==0) return;
    CheckTextTarget(root,owner);
    Guard();
    CheckTextTarget(root,owner);
    uint sent=SendInput((uint)input.Length,input,Marshal.SizeOf(typeof(Input)));
    if(sent==(uint)input.Length) return;
    // A short insertion can stop after a Unicode down record. Release only
    // that record. No virtual Enter key or clipboard operation is involved.
    if((sent&1)!=0) SendInput(1,new[]{input[sent]},Marshal.SizeOf(typeof(Input)));
    throw new InvalidOperationException("Windows did not accept the complete text input.");
  }
  public static void Move(IntPtr window, int x, int y) {
    Focus(window);
    Point start;
    if (!GetCursorPos(out start)) throw new InvalidOperationException("The interactive desktop is unavailable.");
    var dx = x - start.X;
    var dy = y - start.Y;
    if (dx==0 && dy==0) { ReportPoint(start); return; }
    var duration = Math.Min(90, 30 + Math.Sqrt((double)dx*dx + (double)dy*dy)*.04);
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
      ReportPoint(current);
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
      uint target = GetWindowThreadProcessId(window, out owner);
      uint current = GetCurrentThreadId();
      bool requested = false;
      for (int attempt = 0; attempt < 3 && GetForegroundWindow() != window; attempt++) {
        uint fgOwner;
        uint foreground = GetWindowThreadProcessId(GetForegroundWindow(), out fgOwner);
        bool attFg = foreground != 0 && foreground != current && AttachThreadInput(current, foreground, true);
        bool attTarget = attempt > 0 && target != 0 && target != current && target != foreground && AttachThreadInput(current, target, true);
        try {
          if (attempt > 0) BringWindowToTop(window);
          requested = SetForegroundWindow(window) || requested;
        } finally {
          if (attTarget) AttachThreadInput(current, target, false);
          if (attFg) AttachThreadInput(current, foreground, false);
        }
        if (GetForegroundWindow() != window) {
          UIntPtr result;
          SendMessageTimeout(window, 0, UIntPtr.Zero, null, 3, 250, out result);
        }
        for (int i = 0; i < 6 && GetForegroundWindow() != window; i++) Thread.Sleep(25);
      }
      if (!requested && GetForegroundWindow()!=window)
        throw new InvalidOperationException("Windows did not allow this window to take focus. Bring it to the foreground and capture it again.");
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
        if (!SetCursorPos(nextX,nextY) || !GetCursorPos(out current)) throw new InvalidOperationException("The pointer could not move.");
        if (Math.Abs(current.X-nextX)>2 || Math.Abs(current.Y-nextY)>2) throw new OperationCanceledException("Pointer movement interrupted.");
        ReportPoint(current);
        lastX=current.X; lastY=current.Y; Thread.Sleep(12);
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
    # An actions request can mix real pointer motion with UIA control input.
    # Follow only positions the current ordinary substep actually applied.
    [StodexPointer]::ReportSequencePointer = $script:sequenceActive -and !$script:jianyingExport
  }
  if (!$script:cache) {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, UIAutomationClientsideProviders
    # Register through reflection so the Framework proxy loader has a managed declaring type.
    $providers = [UIAutomationClientsideProviders.UIAutomationClientSideProviders].Assembly.GetName()
    [Windows.Automation.ClientSettings].GetMethod("RegisterClientSideProviderAssembly").Invoke($null, @($providers))
    $request = [Windows.Automation.CacheRequest]::new()
    $request.TreeScope = [Windows.Automation.TreeScope]::Element
    foreach ($property in @('Name', 'ControlType', 'IsEnabled', 'IsOffscreen', 'IsPassword', 'ProcessId', 'RuntimeId', 'NativeWindowHandle')) {
      $request.Add([Windows.Automation.AutomationElement]::("${property}Property"))
    }
    $script:cache = $request
  }
  $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
  $rootHandle = [IntPtr]([int64]$hwnd)
  if ($req.operation -in 'hover_point', 'click_point', 'drag_pointer', 'scroll_window', 'press_key') {
    $observed = $script:capture
    if ($null -eq $observed -or $observed.window -ne $req.window -or $observed.token -ne $req.capture) { throw 'Capture this window again before acting on screenshot coordinates or keys.' }
    $script:capture = $null
    if (!$script:jianyingExport) { [StodexPointer]::Focus($rootHandle) }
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
      $points = @(ConvertTo-ScreenPoint $observed $req.x $req.y)
      if ($req.operation -eq 'drag_pointer') { $points += (ConvertTo-ScreenPoint $observed $req.toX $req.toY) }
      foreach ($point in $points) {
        if ($script:jianyingExport) { [StodexEditorTarget]::CheckPoint($rootHandle, [uint32]$owner, $point.x, $point.y) }
        else { [StodexPointer]::At($rootHandle, $point.x, $point.y) }
        $element = [Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($point.x, $point.y))
        while ($null -ne $element) {
          if ($element.Current.IsPassword) { throw 'Password controls cannot be operated through screenshot coordinates.' }
          if ($element.Current.NativeWindowHandle -eq [int64]$hwnd) { break }
          $element = $walker.GetParent($element)
        }
        if ($null -eq $element) { throw 'The observed control could not be verified within the target window.' }
      }
    }
    if ($script:jianyingExport) {
      $last = $points[-1]
      [StodexEditorTarget]::Pointer($rootHandle, [uint32]$owner, $req.operation, $points[0].x, $points[0].y, $last.x, $last.y, [int]$req.steps, [int]$req.clicks)
    } elseif ($req.operation -eq 'press_key') {
      while ($null -ne $element) {
        if ($element.Current.IsPassword) { throw 'Keyboard input into password controls is not supported.' }
        if ($element.Current.NativeWindowHandle -eq [int64]$hwnd) { break }
        $element = $walker.GetParent($element)
      }
      if ($null -eq $element) { throw 'The focused control could not be verified within the target window.' }
      $modifierKeys = @{ Control=17; Shift=16; Alt=18 }
      [StodexPointer]::Press($rootHandle, [uint16]$code, [uint16[]]@($modifiers | Select-Object -Unique | ForEach-Object { $modifierKeys[$_] }))
    } elseif ($req.operation -eq 'hover_point') {
      [StodexPointer]::Move($rootHandle, $points[0].x, $points[0].y)
    } elseif ($req.operation -eq 'click_point') {
      [StodexPointer]::Click($rootHandle, $points[0].x, $points[0].y, ($req.button -eq 'right'), [int]$req.clicks)
    } elseif ($req.operation -eq 'scroll_window') {
      [StodexPointer]::Scroll($rootHandle, $points[0].x, $points[0].y, [int]$req.steps)
    } else {
      [StodexPointer]::Drag($rootHandle, $points[0].x, $points[0].y, $points[1].x, $points[1].y)
    }
    $result = @{ completed=$true; recapture=$true; process=$appName }
    if ($script:jianyingExport -and $req.operation -eq 'click_point') { Add-EditorClickResult $result $rootHandle ([uint32]$owner) }
    Respond $result
    return
  }
  $window = [Windows.Automation.AutomationElement]::FromHandle($rootHandle)
  if ($req.operation -eq 'inspect_window') {
    $script:controlWindow = $req.window
    $script:controls = @{}
    for ($attempt=0; ; $attempt++) {
      $snapshot = Get-DesktopControlSnapshot $window $walker $cache ([uint32]$owner)
      # Chromium can initially expose only its outer window and toolbar.
      if ($attempt -ge 2 -or $window.Current.ClassName -notlike 'Chrome_WidgetWin*' -or
          $snapshot.truncated -or $snapshot.controls.Count -gt 32 -or
          ($snapshot.controls | Where-Object role -eq 'Edit' | Select-Object -First 1)) { break }
      Start-Sleep -Milliseconds (120 * ($attempt+1))
      $window = [Windows.Automation.AutomationElement]::FromHandle($rootHandle)
    }
    $snapshot.process=$appName
    Respond $snapshot
    return
  }
  $queue = [Collections.Generic.Queue[Windows.Automation.AutomationElement]]::new()
  if ($script:controlWindow -eq $req.window -and $script:controls.ContainsKey($req.control)) {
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
  $visited = 0
  while ($queue.Count -gt 0 -and $visited -lt 400) {
    $element = $queue.Dequeue()
    $visited++
    $info = $element.Cached
    if ($info.IsPassword -or ($script:jianyingExport -and $info.ProcessId -ne [int]$owner)) { continue }
    $id = $element.GetCachedPropertyValue([Windows.Automation.AutomationElement]::RuntimeIdProperty) -join '.'
    if ($id -eq $req.control) {
      $script:capture = $null
      if (!$info.IsEnabled -or $info.IsOffscreen -or $info.ProcessId -ne [int]$owner) { throw 'The control is unavailable. Inspect the window again.' }
      $pattern = $null
      $rootHandle = [IntPtr]([int64]$hwnd)
      $edit = [IntPtr]$element.Current.NativeWindowHandle
      $webText = !$script:jianyingExport -and $req.operation -eq 'set_text' -and
        $info.ControlType -eq [Windows.Automation.ControlType]::Edit -and $element.Current.FrameworkId -eq 'Chrome'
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
      if ($script:jianyingExport) {
        [StodexEditorTarget]::CheckPoint($rootHandle, [uint32]$owner, [int]$point.X, [int]$point.Y)
        if ($req.operation -eq 'set_text' -and $element.Current.ControlType -ne [Windows.Automation.ControlType]::Edit) { throw 'Choose a visible editable Jianying text field.' }
      } elseif ($req.operation -eq 'move_pointer' -or ($req.operation -eq 'set_text' -and $null -eq $pattern)) {
        [StodexPointer]::Move($rootHandle, [int]$point.X, [int]$point.Y)
      }
      $current = $element.Current
      if (!$current.IsEnabled -or $current.IsOffscreen -or $current.IsPassword) { throw 'The control changed. Inspect the window again.' }
      if ($req.operation -in 'click_control','set_text') {
        [Console]::WriteLine(('{"pointer":[' + [int]$point.X + ',' + [int]$point.Y + ']}'))
      }
      switch ($req.operation) {
        'set_text' {
          if ($webText) {
            $value = [StodexPointer]::NormalizeText([string]$req.text)
            [StodexPointer]::Focus($rootHandle)
            $element.SetFocus()
            $assertFocus = {
              [StodexPointer]::CheckTextTarget($rootHandle,[uint32]$owner)
              $focused = [Windows.Automation.AutomationElement]::FocusedElement
              if (!$focused) { throw 'The editable control lost focus.' }
              $focused = $focused.GetUpdatedCache($cache)
              $focusInfo = $focused.Cached
              if (($focused.GetCachedPropertyValue([Windows.Automation.AutomationElement]::RuntimeIdProperty) -join '.') -cne $id -or
                  $focusInfo.ProcessId -ne [int]$owner -or $focusInfo.IsPassword -or
                  !$focusInfo.IsEnabled -or $focusInfo.IsOffscreen -or
                  $focusInfo.ControlType -ne [Windows.Automation.ControlType]::Edit) {
                throw 'The editable control lost focus. Inspect the window again before continuing.'
              }
              $parent = $focused
              while ($parent -and $parent.Cached.NativeWindowHandle -ne [int64]$hwnd) {
                if ($parent.Cached.IsPassword -or $parent.Cached.ProcessId -ne [int]$owner) { throw 'Invalid text control ancestry.' }
                $parent = $walker.GetParent($parent,$cache)
              }
              if (!$parent) { throw 'The text control moved outside the target window.' }
            }
            # UIA SetFocus is acknowledged before Chromium updates its focused
            # accessibility element. Observe that change before selecting text.
            for ($focusWait=0; $focusWait -lt 30; $focusWait++) {
              [StodexPointer]::CheckTextTarget($rootHandle,[uint32]$owner)
              $active = [Windows.Automation.AutomationElement]::FocusedElement
              if ($active -and ($active.GetRuntimeId() -join '.') -ceq $id) { break }
              Start-Sleep -Milliseconds 10
            }
            & $assertFocus
            if ($value.Contains([string][char]10) -and ![StodexPointer]::IsMultiline($rootHandle,[uint32]$owner,$id)) {
              throw 'The editable control does not confirm multiline input. No text was changed.'
            }
            $verifyText = {
              param([string]$expected)
              for ($verify=0; $verify -lt 30; $verify++) {
                if ([StodexPointer]::MatchesEditText($expected,$pattern.Current.Value)) { return }
                Start-Sleep -Milliseconds 10
              }
              throw 'The editable control did not retain the requested text. Inspect it before continuing.'
            }
            $textPattern = $null
            if ($element.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$textPattern)) {
              $textPattern.DocumentRange.Select()
            } else {
              [StodexPointer]::Press($rootHandle,65,[uint16[]]@(17))
            }
            if (!$value.Length) {
              & $assertFocus
              [StodexPointer]::Press($rootHandle,8,[uint16[]]@())
            }
            for ($offset=0; $offset -lt $value.Length; $offset+=$count) {
              $count=1
              & $assertFocus
              if ($value[$offset] -eq [char]10) {
                # Chromium ignores Unicode packet line-feed characters. Its
                # edit command for an in-field line break is Shift+Enter.
                if (![StodexPointer]::IsMultiline($rootHandle,[uint32]$owner,$id)) { throw 'The control no longer allows multiline input.' }
                [StodexPointer]::Press($rootHandle,13,[uint16[]]@(16))
              } else {
                if ([char]::IsHighSurrogate($value[$offset])) { $count=2 }
                [StodexPointer]::TypeText($rootHandle,[uint32]$owner,$value.Substring($offset,$count))
              }
              # SendInput only queues keyboard records. Wait until this edit
              # has processed the character before checking focus for the next.
              & $verifyText $value.Substring(0,$offset+$count)
            }
            & $assertFocus
            if ($pattern) {
              & $verifyText $value
            }
          } elseif ($null -ne $pattern) {
            if ($script:jianyingExport) { [StodexEditorTarget]::CheckCancellation() }
            $pattern.SetValue([string]$req.text)
          }
          else { [StodexPointer]::Replace($rootHandle, $edit, [uint32]$owner, [string]$req.text) }
        }
        'click_control' {
          if ($script:jianyingExport) { [StodexEditorTarget]::Pointer($rootHandle,[uint32]$owner,'click_point',[int]$point.X,[int]$point.Y,0,0,0,1) }
          elseif ($pattern -is [Windows.Automation.InvokePattern]) { $pattern.Invoke() }
          elseif ($pattern -is [Windows.Automation.TogglePattern]) { $pattern.Toggle() }
          else { $pattern.Select() }
        }
        'move_pointer' {}
        default { throw 'Unknown operation.' }
      }
      $result = @{ completed=$true; process=$appName }
      if ($script:jianyingExport -and $req.operation -eq 'click_control') { Add-EditorClickResult $result $rootHandle ([uint32]$owner) }
      Respond $result
      return
    }
    $child = $walker.GetFirstChild($element, $cache)
    while ($null -ne $child) {
      if ($visited + $queue.Count -ge 400) { break }
      $queue.Enqueue($child)
      $child = $walker.GetNextSibling($child, $cache)
    }
  }
  throw 'Control not found. Inspect the window again.'
}

while ($null -ne ($line = [Console]::ReadLine())) {
  $req = $null
  try { $req = ConvertFrom-Json -InputObject $line -ErrorAction Stop; Invoke-DesktopControl $req }
  catch {
    $message = $_.Exception.Message
    if ($script:jianyingExport -and $req.requiredScope -ceq 'jianying-export' -and $req.window) {
      $available = @(Get-JianyingWindows | ForEach-Object { "$($_.window)「$($_.title)」" })
      $message += $(if ($available.Count) { " 可重新截图的剪映窗口：$($available -join '、')。" } else { ' 当前没有可见的剪映窗口，可使用启动应用恢复窗口。' })
    }
    if ('StodexPointer' -as [type]) { try { [StodexPointer]::ReleaseOwned() } catch {} }
    [Console]::WriteLine((ConvertTo-Json -InputObject @{ error = $message } -Compress))
  }
}
if ($script:jianyingExport) { [StodexEditorTarget]::Close() }
