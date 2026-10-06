// IFileOpenDialog is the Windows Common Item Dialog in FOS_PICKFOLDERS mode.
// The program is fixed; all user-controlled values arrive separately through stdin.
export const directoryPickerProgram = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
  $options = [Console]::In.ReadToEnd() | ConvertFrom-Json
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;

public static class StodexDirectoryPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")] class FileOpenDialog {}
  [ComImport, Guid("D57C7288-D4AD-4768-BE02-9D969532D960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SetFileTypes(uint count, IntPtr types);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IntPtr events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem item);
    void SetFolder(IShellItem item);
    void GetFolder(out IShellItem item);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName(out IntPtr name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void GetResult(out IShellItem item);
    void AddPlace(IShellItem item, uint placement);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);
    void Close(int result);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr filter);
    void GetResults(out IShellItemArray items);
    void GetSelectedItems(out IShellItemArray items);
  }
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
    void GetParent(out IShellItem parent);
    void GetDisplayName(uint format, out IntPtr name);
    void GetAttributes(uint mask, out uint attributes);
    void Compare(IShellItem other, uint hint, out int order);
  }
  [ComImport, Guid("B63EA76D-1F85-456F-A19C-48159EFA858B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemArray {
    void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
    void GetPropertyStore(uint flags, ref Guid iid, out IntPtr result);
    void GetPropertyDescriptionList(IntPtr key, ref Guid iid, out IntPtr result);
    void GetAttributes(uint flags, uint mask, out uint attributes);
    void GetCount(out uint count);
    void GetItemAt(uint index, out IShellItem item);
    void EnumItems(out IntPtr items);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);

  public static string[] Pick(string title, string start, bool multiple) {
    var dialog = (IFileOpenDialog)new FileOpenDialog();
    try {
      uint options;
      dialog.GetOptions(out options);
      // Pick folders, require filesystem paths, preserve cwd, and avoid shell recent history.
      dialog.SetOptions(options | 0x20u | 0x40u | 0x8u | 0x800u | 0x02000000u | (multiple ? 0x200u : 0u));
      if (!String.IsNullOrEmpty(title)) dialog.SetTitle(title);
      if (!String.IsNullOrEmpty(start) && Directory.Exists(start)) {
        IShellItem folder;
        var iid = typeof(IShellItem).GUID;
        SHCreateItemFromParsingName(start, IntPtr.Zero, ref iid, out folder);
        try { dialog.SetFolder(folder); }
        finally { Marshal.ReleaseComObject(folder); }
      }
      int result = dialog.Show(IntPtr.Zero);
      if (result == unchecked((int)0x800704C7)) return null;
      Marshal.ThrowExceptionForHR(result);
      IShellItemArray items;
      dialog.GetResults(out items);
      try {
        uint count;
        items.GetCount(out count);
        var paths = new string[count];
        for (uint index = 0; index < count; index++) {
          IShellItem item;
          items.GetItemAt(index, out item);
          try {
            IntPtr name;
            item.GetDisplayName(0x80058000u, out name);
            try { paths[index] = Marshal.PtrToStringUni(name); }
            finally { Marshal.FreeCoTaskMem(name); }
          } finally { Marshal.ReleaseComObject(item); }
        }
        return paths;
      } finally { Marshal.ReleaseComObject(items); }
    } finally { Marshal.ReleaseComObject(dialog); }
  }
}
'@
  $selection = [StodexDirectoryPicker]::Pick($options.title, $options.start, [bool]$options.multiple)
  $result = @{ paths = $null }
  if ($null -ne $selection) { $result.paths = @($selection) }
  [Console]::Out.Write(($result | ConvertTo-Json -Compress))
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`
