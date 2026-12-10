using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// Each narrow edge and the cursor have their own click-through, per-pixel-alpha
// surface. No full-desktop bitmap or system cursor settings are needed.
public sealed class StodexFeedbackSurface : NativeWindow, IDisposable {
    [StructLayout(LayoutKind.Sequential)] struct BitmapInfo {
        public int size, width, height;
        public short planes, bitCount;
        public int compression, sizeImage, xPixelsPerMeter, yPixelsPerMeter, colorsUsed, colorsImportant;
    }
    [StructLayout(LayoutKind.Sequential, Pack = 1)] struct Blend {
        public byte operation, flags, opacity, alphaFormat;
    }
    [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr window, IntPtr screen, ref Point at,
        ref Size size, IntPtr source, ref Point origin, int colorKey, ref Blend blend, int flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr bitmap);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
    [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, ref BitmapInfo info, uint usage,
        out IntPtr bits, IntPtr section, uint offset);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Point point, uint flags);
    [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor, int mode, out uint x, out uint y);

    readonly IntPtr dc, dib, old, pixels;
    readonly Bitmap bitmap;
    readonly int edge;
    readonly float scale;
    bool shown;
    Point at;
    Size size;
    byte lastOpacity;
    public static float ScaleAt(Point at) {
        uint x,y;
        return GetDpiForMonitor(MonitorFromPoint(at,2),0,out x,out y)==0 && x>0 ? x/96f : 1f;
    }

    public StodexFeedbackSurface(Rectangle bounds, int edge, float scale) {
        this.edge = edge;
        this.scale = scale;
        at = bounds.Location;
        size = bounds.Size;
        var info = new BitmapInfo { size = 40, width = size.Width, height = -size.Height, planes = 1, bitCount = 32 };
        dc = CreateCompatibleDC(IntPtr.Zero);
        dib = CreateDIBSection(dc,ref info,0,out pixels,IntPtr.Zero,0);
        if (dc == IntPtr.Zero || dib == IntPtr.Zero) throw new InvalidOperationException("Desktop indicator surface unavailable.");
        old = SelectObject(dc,dib);
        bitmap = new Bitmap(size.Width,size.Height,size.Width*4,PixelFormat.Format32bppPArgb,pixels);
        CreateHandle(new CreateParams { Caption = edge < 0 ? "Stodex control pointer" : "Stodex control edge",
            Style = unchecked((int)0x80000000), ExStyle = 0x080800A8,
            X=bounds.X, Y=bounds.Y, Width=size.Width, Height=size.Height });
        if (edge < 0) DrawPointer();
    }

    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x0084) { m.Result = new IntPtr(-1); return; }
        if (m.Msg == 0x0021) { m.Result = new IntPtr(3); return; }
        base.WndProc(ref m);
    }

    void DrawPointer() {
        // Premultiplied alpha fades the blue softly into any application beneath it.
        int w = size.Width, h = size.Height;
        var rgba = new int[w*h];
        for (int y=0;y<h;y++) for (int x=0;x<w;x++) {
            double dx=(x+.5-w*.5)/(w*.5), dy=(y+.5-h*.5)/(h*.5);
            double r2=dx*dx+dy*dy;
            int a=(int)Math.Round(92*Math.Exp(-3.9*r2)*Math.Max(0,1-r2));
            rgba[y*w+x] = (a<<24) | (51*a/255<<16) | (158*a/255<<8) | 248*a/255;
        }
        Marshal.Copy(rgba,0,pixels,rgba.Length);
        using (var g=Graphics.FromImage(bitmap))
        using (var shape=new GraphicsPath())
        using (var rim=new Pen(Color.FromArgb(250,255,255,255),1.55f))
        using (var fill=new SolidBrush(Color.FromArgb(23,24,26))) {
            g.SmoothingMode=SmoothingMode.AntiAlias;
            g.TranslateTransform(w*.5f-6*scale,h*.5f-7*scale);
            g.ScaleTransform(scale,scale);
            shape.StartFigure();
            shape.AddBezier(0,1.5f,-.4f,-.3f,.7f,-.8f,2.1f,-.25f);
            shape.AddLine(2.1f,-.25f,16.1f,5.2f);
            shape.AddBezier(16.1f,5.2f,17.8f,5.9f,17.5f,7.3f,16,7.9f);
            shape.AddLine(16,7.9f,10,10);
            shape.AddLine(10,10,7.6f,16.1f);
            shape.AddBezier(7.6f,16.1f,7,17.8f,5.5f,17.6f,5,15.9f);
            shape.CloseFigure();
            rim.LineJoin=LineJoin.Round;
            g.FillPath(fill,shape);
            g.DrawPath(rim,shape);
        }
    }

    public void DrawEdge(double phase, byte opacity) {
        bool horizontal=edge<2;
        int length=horizontal?size.Width:size.Height, depth=horizontal?size.Height:size.Width;
        using (var g=Graphics.FromImage(bitmap)) {
            g.CompositingMode=CompositingMode.SourceCopy;
            var positions=new[] {0f,.25f,.5f,.75f,1f};
            for (int i=0;i<depth;i++) {
                var colors=new Color[positions.Length];
                double inward=1d-(double)i/depth;
                for (int k=0;k<colors.Length;k++) {
                    double wave=.5+.5*Math.Cos(phase+positions[k]*Math.PI*2+edge);
                    colors[k]=Color.FromArgb((int)((80+115*wave)*inward*inward),51,(int)(142+48*wave),255);
                }
                int band=edge==0 || edge==2 ? i : depth-1-i;
                var start=horizontal?new Point(0,band):new Point(band,0);
                var end=horizontal?new Point(length,band):new Point(band,length);
                using (var brush=new LinearGradientBrush(start,end,colors[0],colors[4])) {
                    brush.InterpolationColors=new ColorBlend { Positions=positions, Colors=colors };
                    g.FillRectangle(brush,horizontal?0:band,horizontal?band:0,horizontal?length:1,horizontal?1:length);
                }
            }
        }
        Present(opacity);
    }

    public void MovePointer(Point hotspot, byte opacity) {
        var position=new Point(hotspot.X-size.Width/2+(int)Math.Round(6*scale),
                               hotspot.Y-size.Height/2+(int)Math.Round(7*scale));
        if (shown && at==position && lastOpacity==opacity) return;
        at=position;
        Present(opacity);
    }

    void Present(byte opacity) {
        var origin=Point.Empty;
        var blend=new Blend { opacity=opacity, alphaFormat=1 };
        if (!UpdateLayeredWindow(Handle,IntPtr.Zero,ref at,ref size,dc,ref origin,0,ref blend,2)) return;
        if (!shown) { ShowWindow(Handle,4); shown=true; }
        lastOpacity=opacity;
    }

    public void Dispose() {
        DestroyHandle();
        bitmap.Dispose();
        SelectObject(dc,old);
        DeleteObject(dib);
        DeleteDC(dc);
    }
}

public static class StodexDesktopFeedback {
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int x,y; public uint data,flags,time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct KeyboardInput { public ushort key,scan; public uint flags,time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] struct InputData { [FieldOffset(0)] public MouseInput mouse; [FieldOffset(0)] public KeyboardInput keyboard; }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public InputData data; }
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] input, int size);
    static void ReleaseInput(int mouse, ushort[] keys) {
        // This separate process survives termination of a blocked/cancelled
        // automation worker, so an interrupted drag cannot leave a button held.
        var inputs = new List<Input>();
        if (mouse!=0) inputs.Add(new Input { type=0, data=new InputData { mouse=new MouseInput { flags=(uint)mouse } } });
        foreach (var key in keys) inputs.Add(new Input { type=1, data=new InputData { keyboard=new KeyboardInput { key=key, flags=2 } } });
        if (inputs.Count>0) SendInput((uint)inputs.Count,inputs.ToArray(),Marshal.SizeOf(typeof(Input)));
    }

    public static void Run() {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        using (var dispatch=new Control())
        using (var timer=new System.Windows.Forms.Timer { Interval=16 }) {
            var handle=dispatch.Handle;
            var borders=new List<StodexFeedbackSurface>();
            StodexFeedbackSurface pointer=null;
            var clock=Stopwatch.StartNew();
            bool active=false, tracking=false, hasPointer=false;
            int heldMouse=0;
            ushort[] heldKeys=new ushort[0];
            var inputLock=new object();
            Action releaseInput=()=>{
                lock(inputLock) {
                    ReleaseInput(heldMouse,heldKeys);
                    heldMouse=0; heldKeys=new ushort[0];
                }
            };
            var at=Point.Empty;
            var monitor=IntPtr.Zero;
            long released=0, lastEdge=-100;
            Action hide=()=>{
                timer.Stop();
                if (pointer!=null) { pointer.Dispose(); pointer=null; }
                foreach (var edge in borders) edge.Dispose();
                borders.Clear();
                hasPointer=false;
                tracking=false;
                monitor=IntPtr.Zero;
            };
            Action tick=()=>{
                long now=clock.ElapsedMilliseconds;
                double fade=active?1d:Math.Min(1d,(320d-(now-released))/180d);
                if (fade<=0) { hide(); return; }
                byte opacity=(byte)Math.Round(255*fade);
                if (now-lastEdge>=32 || !active) {
                    foreach (var edge in borders) edge.DrawEdge(now/850d,opacity);
                    lastEdge=now;
                }
                if (tracking) at=Cursor.Position;
                if (!hasPointer) return;
                var current=MonitorFromPoint(at,2);
                if (pointer==null || monitor!=current) {
                    if (pointer!=null) pointer.Dispose();
                    float scale=StodexFeedbackSurface.ScaleAt(at);
                    int width=(int)Math.Round(92*scale);
                    pointer=new StodexFeedbackSurface(new Rectangle(at,new Size(width,width)),-1,scale);
                    monitor=current;
                }
                pointer.MovePointer(at,opacity);
            };
            timer.Tick+=(sender,e)=>tick();
            Action begin=()=>{
                active=true;
                if (borders.Count==0) {
                    if(!hasPointer) { at=Cursor.Position; hasPointer=true; }
                    foreach (var screen in Screen.AllScreens) {
                        var b=screen.Bounds;
                        float scale=StodexFeedbackSurface.ScaleAt(b.Location);
                        int n=Math.Max(3,(int)Math.Round(7*scale));
                        var sides=new[] {new Rectangle(b.Left,b.Top,b.Width,n),new Rectangle(b.Left,b.Bottom-n,b.Width,n),
                            new Rectangle(b.Left,b.Top+n,n,b.Height-2*n),new Rectangle(b.Right-n,b.Top+n,n,b.Height-2*n)};
                        for (int i=0;i<sides.Length;i++) borders.Add(new StodexFeedbackSurface(sides[i],i,scale));
                    }
                    lastEdge=-100;
                    timer.Start();
                }
                tick();
            };
            var reader=new Thread(()=>{
                string line;
                while ((line=Console.ReadLine())!=null) {
                    if (line=="+") dispatch.BeginInvoke(begin);
                    if (line==">") dispatch.BeginInvoke((Action)(()=>{ if(!active) return; tracking=true; hasPointer=true; tick(); }));
                    if (line=="<") dispatch.BeginInvoke((Action)(()=>{ if(!active) return; at=Cursor.Position; tracking=false; tick(); }));
                    if (line.StartsWith("@")) {
                        var xy=line.Substring(1).Split(':'); int x,y;
                        if(xy.Length==2 && int.TryParse(xy[0],out x) && int.TryParse(xy[1],out y)) {
                            var target=new Point(x,y);
                            dispatch.BeginInvoke((Action)(()=>{ if(!active) return; tracking=false; hasPointer=true; at=target; tick(); }));
                        }
                    }
                    if (line==".") dispatch.BeginInvoke((Action)(()=>{ active=false; hide(); }));
                    if (line=="-") dispatch.BeginInvoke((Action)(()=>{ active=false; released=clock.ElapsedMilliseconds; }));
                    if (line.StartsWith("=")) {
                        var held=line.Substring(1).Split(':');
                        int mouse=int.Parse(held[0]);
                        var keys=held[1].Length==0 ? new ushort[0] : Array.ConvertAll(held[1].Split(','),ushort.Parse);
                        lock(inputLock) { heldMouse=mouse; heldKeys=keys; }
                        Console.OpenStandardOutput().WriteByte(2);
                    }
                    if (line=="!") { releaseInput(); Console.OpenStandardOutput().WriteByte(3); }
                }
                releaseInput();
                Console.OpenStandardOutput().WriteByte(3);
                dispatch.BeginInvoke((Action)Application.ExitThread);
            }) { IsBackground=true };
            reader.Start();
            Console.OpenStandardOutput().WriteByte(1);
            try { Application.Run(); } finally { releaseInput(); hide(); }
        }
    }
    [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Point point, uint flags);
}
