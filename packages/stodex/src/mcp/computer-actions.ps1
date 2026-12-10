# Loaded before the worker. No desktop observation is started until capture or
# actions is called, and the physical-input hooks exist only during a sequence.
function Initialize-DesktopActions {
  if ('StodexActionGuard' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class StodexActionGuard {
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int left,top,right,bottom; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint size,tick; }
  [StructLayout(LayoutKind.Sequential)] struct Message { public IntPtr window; public uint message; public UIntPtr w; public IntPtr l; public uint time; public int x,y; }
  delegate IntPtr Hook(int code,IntPtr w,IntPtr l);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Input input);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window,out Rect bounds);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out uint owner);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr GetProp(IntPtr window,string name);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool SetProp(IntPtr window,string name,IntPtr value);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int kind,Hook callback,IntPtr module,uint thread);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook,int code,IntPtr w,IntPtr l);
  [DllImport("user32.dll")] static extern int GetMessage(out Message message,IntPtr window,uint first,uint last);
  [DllImport("user32.dll")] static extern bool PeekMessage(out Message message,IntPtr window,uint first,uint last,uint remove);
  [DllImport("user32.dll")] static extern bool PostThreadMessage(uint thread,uint message,UIntPtr w,IntPtr l);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  const string property="Stodex.ObservedActions.v1";
  static Thread thread;
  static uint threadID;
  static int physical;
  static bool observing;
  static readonly ManualResetEvent ready=new ManualResetEvent(false);
  static readonly Hook mouse=(code,w,l)=>{
    if(code>=0 && (Marshal.ReadInt32(l,12)&1)==0) Interlocked.Increment(ref physical);
    return CallNextHookEx(IntPtr.Zero,code,w,l);
  };
  static readonly Hook keyboard=(code,w,l)=>{
    if(code>=0 && (Marshal.ReadInt32(l,8)&16)==0) Interlocked.Increment(ref physical);
    return CallNextHookEx(IntPtr.Zero,code,w,l);
  };
  public static uint InputTick() {
    var input=new Input {size=(uint)Marshal.SizeOf(typeof(Input))};
    if(!GetLastInputInfo(ref input)) throw new InvalidOperationException("The input desktop is unavailable.");
    return input.tick;
  }
  public static long Observe(IntPtr window) {
    var cookie=GetProp(window,property);
    if(cookie==IntPtr.Zero) {
      var bytes=Guid.NewGuid().ToByteArray();
      cookie=IntPtr.Size==8?new IntPtr(BitConverter.ToInt64(bytes,0)|1L):new IntPtr(BitConverter.ToInt32(bytes,0)|1);
      if(!SetProp(window,property,cookie)) throw new InvalidOperationException("Cannot identify the captured window.");
    }
    return cookie.ToInt64();
  }
  public static void Begin() {
    if(thread!=null) throw new InvalidOperationException("An action sequence is already active.");
    physical=0; threadID=0; observing=false; ready.Reset();
    thread=new Thread(()=>{
      IntPtr mh=IntPtr.Zero,kh=IntPtr.Zero;
      try {
        threadID=GetCurrentThreadId();
        Message message;
        PeekMessage(out message,IntPtr.Zero,0,0,0);
        mh=SetWindowsHookEx(14,mouse,GetModuleHandle(null),0);
        kh=SetWindowsHookEx(13,keyboard,GetModuleHandle(null),0);
        observing=mh!=IntPtr.Zero && kh!=IntPtr.Zero;
        ready.Set();
        if(!observing) return;
        while(GetMessage(out message,IntPtr.Zero,0,0)>0) {}
      } finally {
        if(mh!=IntPtr.Zero)UnhookWindowsHookEx(mh);
        if(kh!=IntPtr.Zero)UnhookWindowsHookEx(kh);
      }
    });
    thread.IsBackground=true; thread.Start();
    if(!ready.WaitOne(1000) || !observing || !thread.IsAlive) { End(); throw new InvalidOperationException("Physical input observation is unavailable."); }
    if(Volatile.Read(ref physical)!=0) { End(); throw new OperationCanceledException("Manual mouse or keyboard input interrupted the action sequence."); }
  }
  public static void End() {
    var active=thread;
    if(active==null)return;
    if(threadID!=0)PostThreadMessage(threadID,0x0012,UIntPtr.Zero,IntPtr.Zero);
    if(!active.Join(1000)) throw new InvalidOperationException("Physical input observation did not stop.");
    thread=null;
  }
  public static void Check(IntPtr window,uint owner,long identity,int left,int top,int right,int bottom,bool requireForeground) {
    if(Volatile.Read(ref physical)!=0) throw new OperationCanceledException("Manual mouse or keyboard input interrupted the action sequence.");
    uint actual; Rect bounds;
    if(GetWindowThreadProcessId(window,out actual)==0 || actual!=owner || GetProp(window,property).ToInt64()!=identity ||
       !IsWindowVisible(window) || IsIconic(window) || !IsWindowEnabled(window) || (requireForeground && GetForegroundWindow()!=window) ||
       !GetWindowRect(window,out bounds) || bounds.left!=left || bounds.top!=top || bounds.right!=right || bounds.bottom!=bottom)
      throw new InvalidOperationException("The observed window, focus or geometry changed. Remaining actions were not executed.");
  }
}
'@
}

function Write-DesktopReply($reply) {
  if ($script:sequenceActive) { $script:sequenceValue = $reply.value; return }
  [Console]::WriteLine((ConvertTo-Json -InputObject $reply -Depth 8 -Compress))
}

function Get-ActionTarget($step, $seed, [IntPtr]$root, [uint32]$owner) {
  $element = $null
  if ($step.type -in 'set_text','click_control','press_key') {
    if ($script:controlWindow -ne $seed.window -or !$script:controls.ContainsKey($step.control)) { throw 'Inspect each action target in this window before starting actions.' }
    $element = $script:controls[$step.control]
  } else {
    $point = ConvertTo-ScreenPoint $seed $step.x $step.y
    $element = [Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($point.x,$point.y))
  }
  if (!$element) { throw 'The observed action target is unavailable.' }
  $identity = $element.GetRuntimeId() -join '.'
  $current = $element.Current
  if ($current.ProcessId -ne $owner -or $current.IsPassword -or !$current.IsEnabled -or $current.IsOffscreen) { throw 'The action target is outside the enabled non-password window.' }
  $parent = $element
  $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
  while ($parent -and $parent.Current.NativeWindowHandle -ne $root.ToInt64()) {
    if ($parent.Current.IsPassword -or $parent.Current.ProcessId -ne $owner) { throw 'The action target moved outside the observed window.' }
    $parent = $walker.GetParent($parent)
  }
  if (!$parent) { throw 'The action target no longer belongs to this window.' }
  $rect = $current.BoundingRectangle
  return @{ identity=$identity; left=$rect.Left; top=$rect.Top; width=$rect.Width; height=$rect.Height }
}

function Get-ActionMenus([IntPtr]$root) {
  $element = [Windows.Automation.AutomationElement]::FromHandle($root)
  $menus = [Windows.Automation.OrCondition]::new(
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Menu),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Window))
  return (@($element.FindAll([Windows.Automation.TreeScope]::Descendants,$menus) | ForEach-Object { $_.GetRuntimeId() -join '.' }) | Sort-Object) -join '|'
}

function Assert-ActionPixels($step,$seed,[IntPtr]$root) {
  if ($step.type -notin 'click_point','hover_point','drag_pointer','scroll_window') { return }
  $full = [Drawing.Bitmap]::new(($seed.right-$seed.left),($seed.bottom-$seed.top))
  try {
    $graphics = [Drawing.Graphics]::FromImage($full)
    $dc = $graphics.GetHdc()
    try { $ok = [StodexWindowCapture]::PrintWindow($root,$dc,2) }
    finally { $graphics.ReleaseHdc($dc); $graphics.Dispose() }
    if (!$ok) { throw 'The action target cannot be verified against the screenshot.' }
    if ($seed.crop) { $now = Expand-CaptureRegion $full $seed.crop } else { $now = Resize-CaptureBitmap $full }
    try {
      $points = @(@{x=$step.x;y=$step.y})
      if ($step.type -eq 'drag_pointer') { $points += @{x=$step.toX;y=$step.toY} }
      $pixels = [StodexWindowCapture]::Pixels($now)
      foreach ($point in $points) {
        if (![StodexWindowCapture]::Matches($seed.image,$pixels,$seed.width,$seed.height,$point.x,$point.y)) {
          throw 'The observed target pixels changed. Inspect the new layout before continuing.'
        }
      }
    } finally { $now.Dispose() }
  } finally { $full.Dispose() }
}

function Invoke-DesktopActions($req) {
  $seed = $script:capture
  if (!$seed -or $seed.window -ne $req.window -or $seed.token -ne $req.capture -or !$seed.image -or !$seed.identity) { throw 'Capture this window before starting actions.' }
  $steps = @($req.actions)
  if ($steps.Count -lt 1 -or $steps.Count -gt 8 -or ($steps | Where-Object { $_.type -notin 'hover_point','click_point','drag_pointer','scroll_window','press_key','click_control','set_text' })) { throw 'Invalid action sequence.' }
  if ($script:jianyingExport -and ($steps | Where-Object { $_.type -eq 'press_key' -or ($_.type -eq 'click_point' -and $_.button -ne 'left') })) { throw 'This action sequence exceeds the editor scope.' }
  if ((($steps | ForEach-Object { [string]$_.text }) -join '').Length -gt 256) { throw 'Use separate text input for more than 256 characters.' }
  $owner, $hwnd = $req.window.Split(':')
  $root = [IntPtr]([int64]$hwnd)
  $done = [Collections.Generic.List[object]]::new()
  $completed = 0; $failed = $null; $uncertain = $false; $error = $null
  $clock = [Diagnostics.Stopwatch]::StartNew()
  try {
    if ($script:jianyingExport) {
      if (![StodexEditorTarget]::Ready($root,[uint32]$owner)) {
        if ([StodexEditorTarget]::CanActivate($root,[uint32]$owner)) { [void][StodexDesktop]::Activate($root,[uint32]$owner,$false) }
        if (![StodexEditorTarget]::Ready($root,[uint32]$owner)) { throw "$([StodexEditorTarget]::Blocker($root,[uint32]$owner))本次操作未执行。请检查当前窗口，不要重试。" }
      }
    } else {
      if (![StodexDesktop]::Activate($root,[uint32]$owner,$false)) { throw 'The target window could not receive focus. Capture the window again.' }
    }
    [StodexActionGuard]::Begin()
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $targets = @($steps | ForEach-Object { Get-ActionTarget $_ $seed $root ([uint32]$owner) })
    $menus = Get-ActionMenus $root
    for ($index=0; $index -lt $steps.Count; $index++) {
      $failed = $index
      if ($clock.ElapsedMilliseconds -gt 10000) { throw 'The bounded action sequence expired. Remaining actions were not executed.' }
      if ($script:jianyingExport) {
        [StodexEditorTarget]::CheckCancellation()
        if (![StodexEditorTarget]::Ready($root,[uint32]$owner)) { throw "$([StodexEditorTarget]::Blocker($root,[uint32]$owner))Remaining actions were not executed." }
      }
      [StodexActionGuard]::Check($root,[uint32]$owner,[long]$seed.identity,$seed.left,$seed.top,$seed.right,$seed.bottom,(!$script:jianyingExport))
      if ((Get-ActionMenus $root) -cne $menus) { throw 'A menu or dialog changed the observed layout. Remaining actions were not executed.' }
      $target = Get-ActionTarget $steps[$index] $seed $root ([uint32]$owner)
      foreach ($key in 'identity','left','top','width','height') {
        if ($target[$key] -cne $targets[$index][$key]) { throw 'The observed control or bounds changed. Remaining actions were not executed.' }
      }
      Assert-ActionPixels $steps[$index] $seed $root
      if ($steps[$index].type -eq 'press_key') {
        $focus = [Windows.Automation.AutomationElement]::FocusedElement
        if (!$focus -or ($focus.GetRuntimeId() -join '.') -cne $target.identity) { throw 'The key target is not the observed focused control.' }
      }
      $action = @{ operation=$steps[$index].type; window=$req.window; capture=$req.capture; feedbackProcess=$req.feedbackProcess; requiredScope=$req.requiredScope }
      foreach ($property in $steps[$index].PSObject.Properties) { if ($property.Name -ne 'type') { $action[$property.Name] = $property.Value } }
      $script:capture = $seed
      $script:sequenceActive = $true
      $script:sequenceValue = $null
      $uncertain = $true
      Invoke-DesktopControl ([pscustomobject]$action)
      if (!$script:sequenceValue -or $script:sequenceValue.completed -ne $true) { throw 'The action was not confirmed. Inspect the window before continuing.' }
      $completed++
      $done.Add(@{type=$steps[$index].type;completed=$true})
      $uncertain = $false
      if ($script:jianyingExport -and ![StodexEditorTarget]::Ready($root,[uint32]$owner)) { throw "$([StodexEditorTarget]::Blocker($root,[uint32]$owner))Remaining actions were not executed." }
      [StodexActionGuard]::Check($root,[uint32]$owner,[long]$seed.identity,$seed.left,$seed.top,$seed.right,$seed.bottom,(!$script:jianyingExport))
    }
    $failed = $null
  } catch { $error = $_.Exception.Message }
  finally {
    $script:sequenceActive = $false
    $script:sequenceValue = $null
    $script:capture = $null
    if ('StodexPointer' -as [type]) { [StodexPointer]::ReleaseOwned() }
    [StodexActionGuard]::End()
  }
  $result = @{ completed=(!$error); completedCount=$completed; total=$steps.Count; actions=@($done); recapture=$true; window=$req.window }
  if ($error) { $result.error=$error;$result.failedIndex=$failed;$result.failedStepMayHaveRun=$uncertain;$result.instruction='Do not replay completed actions. Inspect the returned screenshot before continuing.' }
  if ($script:jianyingExport) { $result.scope='jianying-export' }
  Respond ([pscustomobject]$result)
}
