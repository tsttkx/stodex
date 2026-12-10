# This prelude is loaded only in the dedicated Windows export worker.
$script:jianyingExport = $true
$script:editorImages = @{}
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class StodexEditorTarget {
  [StructLayout(LayoutKind.Sequential)] struct Point { public int x,y; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int left,top,right,bottom; }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetLastActivePopup(IntPtr window);
  [DllImport("user32.dll",EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr window,int index);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window,uint command);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr w);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr w);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w,out Rect rect);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint owner);
  delegate bool Callback(IntPtr window,IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback visit,IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr root,Callback visit,IntPtr state);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w,StringBuilder name,int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr w,StringBuilder text,int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool SetProp(IntPtr w,string name,IntPtr value);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetProp(IntPtr w,string name);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr w,uint flags);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr w,ref Point point);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr w,out Rect rect);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr w,uint message,UIntPtr wp,IntPtr lp,uint flags,uint timeout,out UIntPtr result);
  // Properties disappear when Windows destroys the HWND, even if the same PID
  // later receives its numeric value for another window.
  // One lifetime marker per editor window, shared across workers. Worker exits
  // (including a hard cancellation) do not accumulate application properties.
  const string property = "Stodex.Jianying.ExportWindow.v1";
  static readonly Dictionary<IntPtr,IntPtr> windows = new Dictionary<IntPtr,IntPtr>();
  static readonly string cancelFile=Environment.GetEnvironmentVariable("STODEX_EDITOR_CANCEL");
  public static void CheckCancellation() {
    if(cancelFile!=null && System.IO.File.Exists(cancelFile)) throw new OperationCanceledException("操作已取消。");
  }
  public static bool EditorClass(IntPtr w) {
    var name = new StringBuilder(256);
    return GetClassName(w,name,name.Capacity)>0 &&
      System.Text.RegularExpressions.Regex.IsMatch(name.ToString(), @"^Qt[0-9]*QWindow(?:Icon|OwnDCIcon)?$");
  }
  public static bool Known(IntPtr w,uint pid) {
    uint actual; IntPtr cookie;
    return GetWindowThreadProcessId(w,out actual)!=0 && actual==pid && EditorClass(w) &&
      windows.TryGetValue(w,out cookie) && cookie!=IntPtr.Zero && GetProp(w,property)==cookie;
  }
  public static string[] Candidates() {
    var list=new List<string>();
    EnumWindows(delegate(IntPtr w,IntPtr state) {
      uint owner;
      if(IsWindowVisible(w) && EditorClass(w) && GetWindowThreadProcessId(w,out owner)!=0) list.Add(owner+":"+w.ToInt64());
      return true;
    },IntPtr.Zero);
    return list.ToArray();
  }
  public static string Title(IntPtr w) {
    var title=new StringBuilder(1024);
    GetWindowText(w,title,title.Capacity);
    return title.ToString();
  }
  public static bool LocalChildren(IntPtr root,uint owner) {
    bool local=true;
    EnumChildWindows(root,delegate(IntPtr w,IntPtr state) {
      if(!IsWindowVisible(w)) return true;
      uint actual; var cls=new StringBuilder(256);
      GetClassName(w,cls,cls.Capacity);
      if(GetWindowThreadProcessId(w,out actual)==0 || actual!=owner || cls.ToString()=="#32770") local=false;
      return local;
    },IntPtr.Zero);
    return local;
  }
  public static bool Observe(IntPtr w) {
    var cookie=GetProp(w,property);
    if (cookie==IntPtr.Zero) {
      var bytes=Guid.NewGuid().ToByteArray();
      cookie=IntPtr.Size==8 ? new IntPtr(BitConverter.ToInt64(bytes,0)|1L) : new IntPtr(BitConverter.ToInt32(bytes,0)|1);
      if(!SetProp(w,property,cookie)) return false;
      cookie=GetProp(w,property);
    }
    windows[w]=cookie; return cookie!=IntPtr.Zero;
  }
  public static void Close() {
    windows.Clear();
  }
  public static bool ManualInput() {
    foreach (var key in new[] {1,2,4,16,17,18,91,92})
      if ((GetAsyncKeyState(key)&0x8000)!=0) return true;
    return false;
  }
  // A non-activating Qt menu belongs to the editor but does not take its
  // keyboard focus. Only the captured window may receive a pointer message.
  public static bool AcceptsForeground(IntPtr root,uint owner,IntPtr foreground) {
    if(!Known(root,owner) || !IsWindowVisible(root) || !IsWindowEnabled(root)) return false;
    if(foreground==root) return true;
    if(!Known(foreground,owner) || !IsWindowVisible(foreground)) return false;
    var parent=GetWindow(root,4);
    for(int i=0;i<16 && parent!=IntPtr.Zero;i++,parent=GetWindow(parent,4)) {
      if(!Known(parent,owner)) return false;
      if(parent==foreground) return true;
    }
    // Some Qt tooltips/menus have no native owner. Require an explicitly
    // nonactivating popup on the very same GUI thread in this case.
    uint a,b;
    return GetWindow(root,4)==IntPtr.Zero && (GetWindowLong(root,-20)&0x08000000)!=0 &&
      (GetWindowLong(root,-16)&0x80000000u)!=0 &&
      GetWindowThreadProcessId(root,out a)==GetWindowThreadProcessId(foreground,out b);
  }
  public static bool Ready(IntPtr root,uint owner) {
    return !ManualInput() && AcceptsForeground(root,owner,GetForegroundWindow());
  }
  public static string Describe(IntPtr window,uint owner) {
    uint actual;
    if(window==IntPtr.Zero || GetWindowThreadProcessId(window,out actual)==0) return "没有可识别的窗口";
    if(actual==owner) return (Known(window,owner) ? "剪映窗口 " : "剪映的其他窗口 ")+actual+":"+window.ToInt64()+"「"+Title(window)+"」";
    try { using(var p=System.Diagnostics.Process.GetProcessById((int)actual)) return "外部应用 "+p.ProcessName+"（进程 "+actual+"）"; }
    catch(ArgumentException) { return "已关闭的外部应用"; }
  }
  public static string Blocker(IntPtr root,uint owner) {
    if(ManualInput()) return "检测到鼠标或修饰键仍被按住。";
    var front=GetForegroundWindow();
    if(!IsWindowEnabled(root)) {
      var popup=GetLastActivePopup(root);
      return "原窗口正被对话框阻塞。当前前台为"+Describe(front,owner)+(popup!=root && IsWindowVisible(popup) ? "，活动弹窗为"+Describe(popup,owner) : "")+"。";
    }
    return "当前前台为"+Describe(front,owner)+"。";
  }
  public static bool CanActivate(IntPtr root,uint owner) {
    if(!Known(root,owner) || !IsWindowEnabled(root) || ManualInput()) return false;
    uint actual; var front=GetForegroundWindow();
    // Never close a menu or move focus off a modal dialog in order to act
    // on the window underneath it.
    if(GetWindowThreadProcessId(front,out actual)==0 || actual!=owner || front==root) return true;
    return Known(front,owner) && GetWindow(front,4)==IntPtr.Zero &&
      (GetWindowLong(front,-20)&0x08000080)==0 && IsWindowEnabled(front);
  }
  // Jianying draws caption controls inside the Qt client, so client hit
  // testing alone also admits minimize, maximize and close.
  public static bool Caption(IntPtr root,int x,int y) {
    Rect rect;
    if (!GetWindowRect(root,out rect)) return true;
    double scale=Math.Max(96u,GetDpiForWindow(root))/96.0;
    return x>=rect.right-100*scale && y<rect.top+36*scale;
  }
  public static IntPtr ExportFolder(IntPtr root,uint owner) {
    if (!Known(root,owner)) return IntPtr.Zero;
    var dialog=GetForegroundWindow();
    uint actual;
    var cls=new StringBuilder(128);
    if(dialog==IntPtr.Zero || GetWindowThreadProcessId(dialog,out actual)==0 || actual!=owner ||
      GetClassName(dialog,cls,cls.Capacity)==0 || cls.ToString()!="#32770" ||
      Title(dialog)!="请选择导出路径" || !IsWindowEnabled(dialog)) return IntPtr.Zero;
    var parent=GetWindow(dialog,4);
    for(int i=0;i<6 && parent!=IntPtr.Zero;i++) {
      if(parent==root) return dialog;
      if(GetWindowThreadProcessId(parent,out actual)==0 || actual!=owner || !EditorClass(parent)) break;
      parent=GetWindow(parent,4);
    }
    return IntPtr.Zero;
  }
  // Return a hint, never an action. Require a single filled cyan button
  // in the title strip or the export sheet footer, in capture pixels.
  public static int[] Button(System.Drawing.Bitmap image) {
    int w=image.Width,h=image.Height;
    int[] candidate=null;
    for(int y=1;y<h;y+=2) {
      bool header=y<Math.Min(65,h/12);
      if(!header && y<h*3/4) continue;
      int start=-1;
      for(int x=header?w*3/4:w/2;x<=w;x++) {
        var c=x==w?System.Drawing.Color.Black:image.GetPixel(x,y);
        if(c.R<60 && c.G>144 && c.B>148 && Math.Abs(c.B-c.G)<55) {
          if(start<0) start=x;
          continue;
        }
        int width=x-start;
        if(start>=0 && width>=21 && width<=180) {
          int cx=start+width/2,cy=y+width/(header?5:7);
          if(cy>=h || (header && x>w-25)) { start=-1; continue; }
          int filled=0,light=0;
          for(int i=start;i<x;i++){
            var p=image.GetPixel(i,cy);
            if(p.R<80 && p.G>140 && p.B>145) filled++;
            if(p.R>155 && p.G>175 && p.B>175) light++;
          }
          if(filled*2>width && light>=2) {
            if(candidate!=null && (Math.Abs(candidate[0]-cx)>width/3 || Math.Abs(candidate[1]-cy)>width/2)) return null;
            if(candidate==null) candidate=new[]{cx,cy,header?1:0};
          }
        }
        start=-1;
      }
    }
    return candidate;
  }
  static void Require(IntPtr root,uint owner) {
    CheckCancellation();
    if (!Ready(root,owner)) throw new InvalidOperationException(Blocker(root,owner)+"请根据当前窗口重新截图，操作未执行。");
  }
  static IntPtr Hit(IntPtr root,uint owner,int x,int y) {
    Require(root,owner);
    if(Caption(root,x,y)) throw new InvalidOperationException("剪映窗口控制区禁止点击。请重新核对截图。");
    var screen = new Point { x=x, y=y };
    var w=WindowFromPoint(screen); uint actual; Rect client;
    var hitRoot=GetAncestor(w,2);
    if(hitRoot!=root) throw new InvalidOperationException("截图中的位置被"+Describe(hitRoot,owner)+"遮挡。请先检查遮挡窗口，操作未执行。");
    if(w==IntPtr.Zero || GetWindowThreadProcessId(w,out actual)==0 || actual!=owner ||
       !EditorClass(w) || !IsWindowEnabled(w) || !ScreenToClient(w,ref screen) || !GetClientRect(w,out client) ||
       screen.x<0 || screen.y<0 || screen.x>=client.right || screen.y>=client.bottom)
      throw new InvalidOperationException("The point is outside the Jianying editor client or is covered by another window.");
    return w;
  }
  public static void CheckPoint(IntPtr root,uint owner,int x,int y) { Hit(root,owner,x,y); }
  static void Send(IntPtr root,uint owner,IntPtr target,int x,int y,uint message,uint buttons) {
    if (Hit(root,owner,x,y)!=target) throw new InvalidOperationException("The Jianying target changed. Capture it again.");
    var point=new Point{x=x,y=y};
    if(message!=0x020a && !ScreenToClient(target,ref point)) throw new InvalidOperationException("Invalid editor coordinates.");
    if(point.x<short.MinValue || point.x>short.MaxValue || point.y<short.MinValue || point.y>short.MaxValue)
      throw new InvalidOperationException("Editor coordinates are out of range.");
    UIntPtr result;
    // Window-addressed delivery prevents a foreground change from redirecting
    // input to another application. Never fall back to SendInput or SetCursorPos.
    if(SendMessageTimeout(target,message,new UIntPtr(buttons),new IntPtr((point.x&65535)|(point.y<<16)),3,500,out result)==IntPtr.Zero)
      throw new InvalidOperationException("The editor did not accept the local pointer message.");
    if(message==0x0200 || message==0x020a)
      Console.WriteLine("{\"pointer\":["+x+","+y+"]}");
  }
  public static void Pointer(IntPtr root,uint owner,string operation,int x,int y,int toX,int toY,int steps,int clicks) {
    var target=Hit(root,owner,x,y);
    if(operation=="scroll_window") { Send(root,owner,target,x,y,0x020a,unchecked((uint)(steps*120)<<16)); return; }
    Send(root,owner,target,x,y,0x0200,0);
    if(operation=="hover_point") return;
    bool pressed=false;
    try {
      if(operation=="click_point") {
        for(int i=0;i<clicks;i++) {
          pressed=true;
          Send(root,owner,target,x,y,i==0?0x0201u:0x0203u,1);
          Send(root,owner,target,x,y,0x0202,0);
          pressed=false;
        }
        return;
      }
      if(operation!="drag_pointer") throw new InvalidOperationException("Unsupported editor input.");
      if(Hit(root,owner,toX,toY)!=target) throw new InvalidOperationException("The drag must stay within one editor surface.");
      pressed=true;
      Send(root,owner,target,x,y,0x0201,1);
      for(int i=1;i<=24;i++) {
        Send(root,owner,target,x+(toX-x)*i/24,y+(toY-y)*i/24,0x0200,1);
        Thread.Sleep(8);
      }
      Send(root,owner,target,toX,toY,0x0202,0);
      pressed=false;
    } catch(InvalidOperationException) {
      if(pressed) throw new InvalidOperationException("操作期间目标发生了变化，可能已收到部分输入。请检查最新窗口，不要重复点击。"+Blocker(root,owner));
      throw;
    } finally {
      uint actual; UIntPtr result;
      if(pressed && Known(root,owner) && GetAncestor(target,2)==root &&
        GetWindowThreadProcessId(target,out actual)!=0 && actual==owner)
        SendMessageTimeout(target,0x001f,UIntPtr.Zero,IntPtr.Zero,3,200,out result); // WM_CANCELMODE
    }
  }
}
"@

function Add-EditorClickResult($result, [IntPtr]$root, [uint32]$owner) {
  Start-Sleep -Milliseconds 130
  [StodexEditorTarget]::CheckCancellation()
  $folder = Read-JianyingFolder $root $owner
  if ($folder) { $result.exportDirectory = $folder }
  $windows = @(Get-JianyingWindows)
  if ($windows.Count -gt 1) {
    $result.windows = $windows
    $result.instruction = '剪映有多个可见窗口。如果操作打开了菜单或对话框，请使用对应窗口的编号截图后继续。'
  }
}

# A folder label in Qt opens a native picker. Only return its address and
# cancel this specific picker. Never expose its file list or generic input.
function Read-JianyingFolder([IntPtr]$root, [uint32]$owner) {
  $dialog = [StodexEditorTarget]::ExportFolder($root,$owner)
  if ($dialog -eq [IntPtr]::Zero) { return }
  $address = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty,'1001')
  $cancel = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty,'2')
  $folder = $null
  for ($attempt=0; $attempt -lt 8; $attempt++) {
    if ($attempt) { Start-Sleep -Milliseconds 80 }
    if ([StodexEditorTarget]::ExportFolder($root,$owner) -ne $dialog) { throw '剪映目录窗口已切换，请重新检查导出面板。' }
    $element = [Windows.Automation.AutomationElement]::FromHandle($dialog)
    $button = $element.FindFirst([Windows.Automation.TreeScope]::Descendants,$cancel)
    foreach ($row in $element.FindAll([Windows.Automation.TreeScope]::Descendants,$address)) {
      if ($row.Current.ProcessId -eq $owner -and $row.Current.ControlType -eq [Windows.Automation.ControlType]::ToolBar -and
          $row.Current.Name -match '^地址[:：]\s*([A-Za-z]:\\.*)$') { $folder = $Matches[1]; break }
    }
    if ($button -and $folder) { break }
  }
  if (!$button -or $button.Current.ProcessId -ne $owner -or $button.Current.Name -ne '取消' -or
      $button.Current.ControlType -ne [Windows.Automation.ControlType]::Button -or
      [StodexEditorTarget]::ExportFolder($root,$owner) -ne $dialog) { throw '请在剪映导出路径窗口确认目录并返回导出面板。' }
  [StodexEditorTarget]::CheckCancellation()
  $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
  if (!$folder) { throw '无法确认剪映导出目录，请重新核对。' }
  return $folder
}

function Get-JianyingWindows {
  foreach ($candidate in [StodexEditorTarget]::Candidates()) {
    $pidText, $hwndText = $candidate.Split(':')
    $handle = [IntPtr]([int64]$hwndText)
    if (Test-JianyingWindow $handle ([uint32]$pidText) $true) {
      [pscustomobject]@{ window=$candidate; title=[StodexEditorTarget]::Title($handle); scope='jianying-export' }
    }
  }
}
function Test-JianyingWindow([IntPtr]$window, [uint32]$owner, [bool]$observe, [bool]$recover=$false) {
  $state = [StodexDesktop]::Unavailable($window,$owner)
  if (($state -and !($recover -and $state -in 'minimized','hidden')) -or ![StodexEditorTarget]::EditorClass($window)) { return $false }
  try {
    $process = [Diagnostics.Process]::GetProcessById($owner)
    try {
      $image = $process.MainModule.FileName
      if ([IO.Path]::GetFileName($image) -notin 'JianyingPro.exe','Jianying.exe') { return $false }
      $identity = "$($process.StartTime.ToFileTimeUtc())|$image"
      if ($script:editorImages[$owner] -ne $identity) {
        $signature = Get-AuthenticodeSignature -LiteralPath $image -ErrorAction Stop
        if ($signature.Status -ne 'Valid' -or
          $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false) -ne '深圳市脸萌科技有限公司' -or
          $process.MainModule.FileVersionInfo.OriginalFilename -notin @([IO.Path]::GetFileName($image),[IO.Path]::GetFileNameWithoutExtension($image))) { return $false }
        $script:editorImages[$owner] = $identity
      }
    } finally { $process.Dispose() }
    if (![StodexEditorTarget]::LocalChildren($window,$owner)) { return $false }
    if ($observe) { return [StodexEditorTarget]::Observe($window) }
    return [StodexEditorTarget]::Known($window,$owner)
  } catch { return $false }
}
