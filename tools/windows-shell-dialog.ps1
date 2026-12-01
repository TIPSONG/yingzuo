param(
  [int]$AppProcess,
  [long]$OwnerWindow,
  [ValidateSet('select', 'cancel')][string]$Action,
  [string]$Fixture
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class OwnedDialog {
  private delegate bool Visit(IntPtr hwnd, IntPtr data);
  [DllImport("user32.dll")] private static extern bool EnumWindows(Visit callback, IntPtr data);
  [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flag);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint process);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int count);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr hwnd, int id);
  [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, Visit callback, IntPtr data);
  [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr hwnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wparam, string text);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr command, IntPtr child);
  public static IntPtr FileNameEdit(IntPtr dialog) {
    IntPtr result = IntPtr.Zero;
    EnumChildWindows(dialog, (hwnd, _) => {
      var name = new StringBuilder(64);
      GetClassName(hwnd, name, name.Capacity);
      if (name.ToString() != "Edit") return true;
      for (var ancestor = hwnd; ancestor != dialog && ancestor != IntPtr.Zero; ancestor = GetAncestor(ancestor, 1)) {
        if (GetDlgCtrlID(ancestor) == 1148) { result = hwnd; return false; }
      }
      return true;
    }, IntPtr.Zero);
    return result;
  }
  public static IntPtr Find(int pid, long owner) {
    IntPtr result = IntPtr.Zero;
    EnumWindows((hwnd, _) => {
      uint process;
      GetWindowThreadProcessId(hwnd, out process);
      if (process != pid || GetAncestor(hwnd, 3).ToInt64() != owner || !IsWindowVisible(hwnd)) return true;
      var name = new StringBuilder(64);
      GetClassName(hwnd, name, name.Capacity);
      if (name.ToString() != "#32770") return true;
      result = hwnd; return false;
    }, IntPtr.Zero);
    return result;
  }
}
'@
$deadline = [DateTime]::UtcNow.AddSeconds(30)
do {
  $hwnd = [OwnedDialog]::Find($AppProcess, $OwnerWindow)
  if ($hwnd -ne [IntPtr]::Zero) {
    $command = if ($Action -eq 'cancel') { 2 } else { 1 }
    $button = [OwnedDialog]::GetDlgItem($hwnd, $command)
    if ($button -ne [IntPtr]::Zero) { break }
  }
  Start-Sleep -Milliseconds 100
} until ([DateTime]::UtcNow -gt $deadline)
if (!$button -or $button -eq [IntPtr]::Zero) { throw "No native $Action button on the dialog owned by the test window." }
if ($Action -eq 'select') {
  $edit = [OwnedDialog]::FileNameEdit($hwnd)
  if ($edit -eq [IntPtr]::Zero) { throw 'The Win32 file-name field is missing.' }
  if ([OwnedDialog]::SendMessage($edit, 0x000C, [IntPtr]::Zero, $Fixture) -eq [IntPtr]::Zero) { throw 'The file name could not be set.' }
}
if (![OwnedDialog]::PostMessage($hwnd, 0x0111, [IntPtr]$command, $button)) { throw 'The file dialog did not accept the button command.' }
