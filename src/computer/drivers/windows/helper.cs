// Windows Computer Use JSON-lines helper (native Win32 API via .NET Framework)
// Build: csc.exe /nologo /optimize+ /target:exe /out:win-helper.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll helper.cs

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Forms;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

internal static class Win32Helper
{
    public const int INPUT_MOUSE = 0;
    public const int INPUT_KEYBOARD = 1;

    public const uint MOUSEEVENTF_MOVE = 0x0001;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint MOUSEEVENTF_HWHEEL = 0x1000;
    public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    public const int SM_XVIRTUALSCREEN = 76;
    public const int SM_YVIRTUALSCREEN = 77;
    public const int SM_CXVIRTUALSCREEN = 78;
    public const int SM_CYVIRTUALSCREEN = 79;

    public const uint DESKTOP_READOBJECTS = 0x0001;

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
        public int type;
        public InputUnion u;
    }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);
    [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

    public const int SW_MAXIMIZE = 3;
    public const int SW_MINIMIZE = 6;
    public const int SW_RESTORE = 9;
    public const uint WM_CLOSE = 0x0010;
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOZORDER = 0x0004;
    public const uint SWP_NOACTIVATE = 0x0010;

    public static void EnableDpiAwareness()
    {
        try
        {
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        }
        catch { }
        try { SetProcessDPIAware(); } catch { }
    }

    public static string CheckInputDesktop()
    {
        IntPtr hDesk = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
        if (hDesk == IntPtr.Zero) return "unavailable";
        try
        {
            var sb = new StringBuilder(256);
            uint needed = 0;
            if (GetUserObjectInformation(hDesk, 2, sb, (uint)(sb.Capacity * 2), out needed))
            {
                return sb.ToString();
            }
            return "unknown";
        }
        finally
        {
            CloseDesktop(hDesk);
        }
    }

    public static void AssertDesktopAccessible()
    {
        string desk = CheckInputDesktop();
        if (desk == "unavailable")
            throw new InvalidOperationException("Windows input desktop is unavailable (session may be non-interactive / Session 0).");
        if (desk != "Default" && desk != "unknown")
            throw new InvalidOperationException("Windows desktop '" + desk + "' is active (screen may be locked or showing UAC/Secure Desktop).");
    }

    public static double GetMonitorScale(int centerX, int centerY)
    {
        try
        {
            var pt = new POINT { X = centerX, Y = centerY };
            IntPtr hMon = MonitorFromPoint(pt, 2);
            uint dpiX, dpiY;
            if (GetDpiForMonitor(hMon, 0, out dpiX, out dpiY) == 0 && dpiX > 0)
            {
                return Math.Round(dpiX / 96.0, 2);
            }
        }
        catch { }
        return 1.0;
    }

    private static void NormalizeVirtualCoords(int x, int y, out int nx, out int ny)
    {
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1);
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1);
        nx = (int)Math.Round(((x - vx) * 65535.0) / vw);
        ny = (int)Math.Round(((y - vy) * 65535.0) / vh);
    }

    private static void SendMouse(int x, int y, uint flags, uint mouseData)
    {
        int nx = 0, ny = 0;
        if ((flags & MOUSEEVENTF_ABSOLUTE) != 0) NormalizeVirtualCoords(x, y, out nx, out ny);
        var inputs = new INPUT[1];
        inputs[0].type = INPUT_MOUSE;
        inputs[0].u.mi = new MOUSEINPUT { dx = nx, dy = ny, mouseData = mouseData, dwFlags = flags };
        if (SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT))) == 0)
            throw new InvalidOperationException("SendInput (mouse) failed. Desktop may be locked or window elevated (UIPI).");
    }

    public static void MoveMouse(int x, int y)
    {
        SendMouse(x, y, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, 0);
    }

    public static void MouseButtonAction(int x, int y, string button, bool down)
    {
        uint flag;
        if (button == "right") flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
        else if (button == "middle") flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
        else flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
        MoveMouse(x, y);
        SendMouse(x, y, flag, 0);
    }

    public static void ClickMouse(int x, int y, string button, int clicks)
    {
        MoveMouse(x, y);
        for (int i = 0; i < clicks; i++)
        {
            MouseButtonAction(x, y, button, true);
            Thread.Sleep(25);
            MouseButtonAction(x, y, button, false);
            if (i < clicks - 1) Thread.Sleep(55);
        }
    }

    public static void DragMouse(int fromX, int fromY, int toX, int toY, string button, int steps)
    {
        if (steps < 1) steps = 12;
        MoveMouse(fromX, fromY);
        Thread.Sleep(20);
        MouseButtonAction(fromX, fromY, button, true);
        try
        {
            for (int i = 1; i <= steps; i++)
            {
                int cx = fromX + (int)Math.Round((toX - fromX) * (i / (double)steps));
                int cy = fromY + (int)Math.Round((toY - fromY) * (i / (double)steps));
                MoveMouse(cx, cy);
                Thread.Sleep(10);
            }
        }
        finally
        {
            MouseButtonAction(toX, toY, button, false);
        }
    }

    public static void ScrollMouse(int deltaX, int deltaY)
    {
        if (deltaY != 0) SendMouse(0, 0, MOUSEEVENTF_WHEEL, unchecked((uint)deltaY));
        if (deltaX != 0) SendMouse(0, 0, MOUSEEVENTF_HWHEEL, unchecked((uint)deltaX));
    }

    public static void SendVk(ushort vk, bool extended, bool keyUp)
    {
        uint flags = 0;
        if (extended) flags |= KEYEVENTF_EXTENDEDKEY;
        if (keyUp) flags |= KEYEVENTF_KEYUP;
        var inputs = new INPUT[1];
        inputs[0].type = INPUT_KEYBOARD;
        inputs[0].u.ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = flags };
        SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void TypeUnicode(string text)
    {
        if (string.IsNullOrEmpty(text)) return;
        foreach (char ch in text)
        {
            if (ch == '\r') continue;
            if (ch == '\n') { SendVk(0x0D, false, false); SendVk(0x0D, false, true); continue; }
            if (ch == '\t') { SendVk(0x09, false, false); SendVk(0x09, false, true); continue; }
            var inputs = new INPUT[2];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].u.ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = KEYEVENTF_UNICODE };
            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].u.ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP };
            if (SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) == 0)
                throw new InvalidOperationException("SendInput (unicode keyboard) failed. Desktop may be locked or elevated (UIPI).");
        }
    }

    public static void PressHotkey(ushort[] vks, bool[] extendedFlags)
    {
        var pressed = new List<int>();
        try
        {
            for (int i = 0; i < vks.Length; i++)
            {
                SendVk(vks[i], extendedFlags[i], false);
                pressed.Add(i);
                Thread.Sleep(15);
            }
            Thread.Sleep(30);
        }
        finally
        {
            for (int j = pressed.Count - 1; j >= 0; j--)
            {
                int idx = pressed[j];
                SendVk(vks[idx], extendedFlags[idx], true);
            }
        }
    }

    public static void WithModifiers(ushort[] vks, bool[] extendedFlags, Action action)
    {
        if (vks == null || vks.Length == 0)
        {
            action();
            return;
        }
        var pressed = new List<int>();
        try
        {
            for (int i = 0; i < vks.Length; i++)
            {
                SendVk(vks[i], extendedFlags[i], false);
                pressed.Add(i);
                Thread.Sleep(15);
            }
            action();
        }
        finally
        {
            Thread.Sleep(15);
            for (int j = pressed.Count - 1; j >= 0; j--)
            {
                int idx = pressed[j];
                SendVk(vks[idx], extendedFlags[idx], true);
            }
        }
    }

    public static List<Dictionary<string, object>> ListWindows()
    {
        var list = new List<Dictionary<string, object>>();
        IntPtr fg = GetForegroundWindow();
        EnumWindows((hWnd, lParam) =>
        {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len == 0) return true;
            var titleSb = new StringBuilder(len + 1);
            GetWindowText(hWnd, titleSb, titleSb.Capacity);
            string title = titleSb.ToString().Trim();
            if (string.IsNullOrEmpty(title)) return true;

            var clsSb = new StringBuilder(256);
            GetClassName(hWnd, clsSb, clsSb.Capacity);

            RECT r;
            if (!GetWindowRect(hWnd, out r)) return true;
            int w = r.Right - r.Left;
            int h = r.Bottom - r.Top;
            if (w <= 0 || h <= 0) return true;

            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string procName = "";
            try
            {
                using (var proc = Process.GetProcessById((int)pid))
                {
                    procName = proc.ProcessName ?? "";
                }
            }
            catch { }
            list.Add(new Dictionary<string, object>
            {
                { "hwnd", "0x" + hWnd.ToInt64().ToString("X") },
                { "title", title },
                { "className", clsSb.ToString() },
                { "processId", pid },
                { "processName", procName },
                { "bounds", new Dictionary<string, object> { { "x", r.Left }, { "y", r.Top }, { "width", w }, { "height", h } } },
                { "minimized", IsIconic(hWnd) },
                { "active", hWnd == fg }
            });
            return true;
        }, IntPtr.Zero);
        return list;
    }

    public static void FocusWindow(long hwndVal)
    {
        var hWnd = new IntPtr(hwndVal);
        if (IsIconic(hWnd))
        {
            ShowWindow(hWnd, 9);
            Thread.Sleep(50);
        }
        SetForegroundWindow(hWnd);
    }
}

internal static class Program
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024 };

    private static int GetInt(Dictionary<string, object> d, string key, int fallback)
    {
        if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
        return Convert.ToInt32(d[key]);
    }

    private static string GetStr(Dictionary<string, object> d, string key, string fallback)
    {
        if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
        return Convert.ToString(d[key]);
    }

    private static bool TryGetVk(string name, out ushort vk, out bool ext)
    {
        ext = false;
        string k = (name ?? "").Trim().ToLowerInvariant();
        switch (k)
        {
            case "ctrl": case "control": vk = 0x11; return true;
            case "alt": case "option": vk = 0x12; return true;
            case "shift": vk = 0x10; return true;
            case "win": case "meta": case "super": case "cmd": vk = 0x5B; ext = true; return true;
            case "enter": case "return": vk = 0x0D; return true;
            case "tab": vk = 0x09; return true;
            case "space": vk = 0x20; return true;
            case "backspace": vk = 0x08; return true;
            case "esc": case "escape": vk = 0x1B; return true;
            case "delete": case "del": vk = 0x2E; ext = true; return true;
            case "insert": vk = 0x2D; ext = true; return true;
            case "home": vk = 0x24; ext = true; return true;
            case "end": vk = 0x23; ext = true; return true;
            case "pageup": vk = 0x21; ext = true; return true;
            case "pagedown": vk = 0x22; ext = true; return true;
            case "up": vk = 0x26; ext = true; return true;
            case "down": vk = 0x28; ext = true; return true;
            case "left": vk = 0x25; ext = true; return true;
            case "right": vk = 0x27; ext = true; return true;
            case "pause": vk = 0x13; return true;
            case "printscreen": vk = 0x2C; ext = true; return true;
            case "capslock": vk = 0x14; return true;
            case "apps": vk = 0x5D; ext = true; return true;
            case "minus": vk = 0xBD; return true;
            case "equal": vk = 0xBB; return true;
            case "comma": vk = 0xBC; return true;
            case "period": vk = 0xBE; return true;
            case "slash": vk = 0xBF; return true;
            case "semicolon": vk = 0xBA; return true;
            case "quote": vk = 0xDE; return true;
            case "bracketleft": vk = 0xDB; return true;
            case "bracketright": vk = 0xDD; return true;
            case "backslash": vk = 0xDC; return true;
            case "backquote": vk = 0xC0; return true;
        }
        if (k.Length >= 2 && k[0] == 'f')
        {
            int n;
            if (int.TryParse(k.Substring(1), out n) && n >= 1 && n <= 24)
            {
                vk = (ushort)(0x6F + n);
                return true;
            }
        }
        if (k.Length == 1)
        {
            char ch = char.ToUpperInvariant(k[0]);
            if ((ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z'))
            {
                vk = ch;
                return true;
            }
        }
        vk = 0;
        return false;
    }

    private static Dictionary<string, object> GetScreenInfo()
    {
        var screens = Screen.AllScreens;
        var monitors = new List<object>();
        for (int i = 0; i < screens.Length; i++)
        {
            var s = screens[i];
            int cx = s.Bounds.X + s.Bounds.Width / 2;
            int cy = s.Bounds.Y + s.Bounds.Height / 2;
            monitors.Add(new Dictionary<string, object>
            {
                { "index", i },
                { "deviceName", s.DeviceName },
                { "primary", s.Primary },
                { "bounds", new Dictionary<string, object> { { "x", s.Bounds.X }, { "y", s.Bounds.Y }, { "width", s.Bounds.Width }, { "height", s.Bounds.Height } } },
                { "workArea", new Dictionary<string, object> { { "x", s.WorkingArea.X }, { "y", s.WorkingArea.Y }, { "width", s.WorkingArea.Width }, { "height", s.WorkingArea.Height } } },
                { "dpiScale", Win32Helper.GetMonitorScale(cx, cy) }
            });
        }
        Win32Helper.POINT pt;
        Win32Helper.GetCursorPos(out pt);
        return new Dictionary<string, object>
        {
            { "virtualBounds", new Dictionary<string, object> {
                { "x", Win32Helper.GetSystemMetrics(Win32Helper.SM_XVIRTUALSCREEN) },
                { "y", Win32Helper.GetSystemMetrics(Win32Helper.SM_YVIRTUALSCREEN) },
                { "width", Win32Helper.GetSystemMetrics(Win32Helper.SM_CXVIRTUALSCREEN) },
                { "height", Win32Helper.GetSystemMetrics(Win32Helper.SM_CYVIRTUALSCREEN) }
            }},
            { "monitors", monitors },
            { "cursor", new Dictionary<string, object> { { "x", pt.X }, { "y", pt.Y } } }
        };
    }

    private static Dictionary<string, object> CaptureScreen(Dictionary<string, object> p)
    {
        Win32Helper.AssertDesktopAccessible();
        var screens = Screen.AllScreens;
        object monitorIndexObj = null;
        int srcX, srcY, srcW, srcH;

        if (p != null && p.ContainsKey("region") && p["region"] is Dictionary<string, object>)
        {
            var r = (Dictionary<string, object>)p["region"];
            srcX = GetInt(r, "x", 0);
            srcY = GetInt(r, "y", 0);
            srcW = GetInt(r, "width", 0);
            srcH = GetInt(r, "height", 0);
        }
        else if (GetBool(p, "activeWindowOnly", false) || !string.IsNullOrEmpty(GetStr(p, "hwnd", "")))
        {
            IntPtr hWnd;
            string hwndArg = GetStr(p, "hwnd", "");
            if (!string.IsNullOrEmpty(hwndArg))
                hWnd = new IntPtr(Convert.ToInt64(hwndArg, 16));
            else
                hWnd = Win32Helper.GetForegroundWindow();
            Win32Helper.RECT wr;
            if (hWnd == IntPtr.Zero || !Win32Helper.GetWindowRect(hWnd, out wr))
                throw new InvalidOperationException("Target window bounds unavailable");
            srcX = wr.Left;
            srcY = wr.Top;
            srcW = wr.Right - wr.Left;
            srcH = wr.Bottom - wr.Top;
        }
        else if (p != null && p.ContainsKey("monitorIndex") && p["monitorIndex"] != null)
        {
            int idx = GetInt(p, "monitorIndex", 0);
            if (idx < 0 || idx >= screens.Length)
                throw new ArgumentOutOfRangeException("monitorIndex");
            monitorIndexObj = idx;
            var b = screens[idx].Bounds;
            srcX = b.X; srcY = b.Y; srcW = b.Width; srcH = b.Height;
        }
        else
        {
            srcX = Win32Helper.GetSystemMetrics(Win32Helper.SM_XVIRTUALSCREEN);
            srcY = Win32Helper.GetSystemMetrics(Win32Helper.SM_YVIRTUALSCREEN);
            srcW = Win32Helper.GetSystemMetrics(Win32Helper.SM_CXVIRTUALSCREEN);
            srcH = Win32Helper.GetSystemMetrics(Win32Helper.SM_CYVIRTUALSCREEN);
        }

        if (srcW <= 0 || srcH <= 0 || srcW > 16384 || srcH > 16384)
            throw new InvalidOperationException("Invalid capture bounds: " + srcW + "x" + srcH);

        int maxWidth = GetInt(p, "maxWidth", 1280);
        string format = GetStr(p, "format", "jpeg");
        long quality = GetInt(p, "jpegQuality", 75);

        using (var bmp = new Bitmap(srcW, srcH, PixelFormat.Format32bppRgb))
        using (var gfx = Graphics.FromImage(bmp))
        {
            gfx.CopyFromScreen(srcX, srcY, 0, 0, new System.Drawing.Size(srcW, srcH), CopyPixelOperation.SourceCopy);
            Bitmap finalBmp = bmp;
            Bitmap resized = null;
            int outW = srcW;
            int outH = srcH;
            try
            {
                if (maxWidth > 0 && srcW > maxWidth)
                {
                    double ratio = maxWidth / (double)srcW;
                    outW = maxWidth;
                    outH = Math.Max(1, (int)Math.Round(srcH * ratio));
                    resized = new Bitmap(outW, outH);
                    using (var rg = Graphics.FromImage(resized))
                    {
                        rg.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        rg.DrawImage(bmp, 0, 0, outW, outH);
                    }
                    finalBmp = resized;
                }

                List<object> marks = null;
                if (GetBool(p, "overlayMarks", false))
                {
                    marks = DrawSetOfMarks(finalBmp, p, srcX, srcY, srcW, srcH, outW, outH);
                }

                using (var ms = new MemoryStream())
                {
                    string mimeType;
                    if (format == "png")
                    {
                        finalBmp.Save(ms, ImageFormat.Png);
                        mimeType = "image/png";
                    }
                    else
                    {
                        ImageCodecInfo codec = null;
                        foreach (var enc in ImageCodecInfo.GetImageEncoders())
                        {
                            if (enc.MimeType == "image/jpeg") { codec = enc; break; }
                        }
                        using (var ep = new EncoderParameters(1))
                        {
                            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                            finalBmp.Save(ms, codec, ep);
                        }
                        mimeType = "image/jpeg";
                    }

                    var res = new Dictionary<string, object>
                    {
                        { "mimeType", mimeType },
                        { "dataBase64", Convert.ToBase64String(ms.ToArray()) },
                        { "originalBounds", new Dictionary<string, object> { { "x", srcX }, { "y", srcY }, { "width", srcW }, { "height", srcH } } },
                        { "imageWidth", outW },
                        { "imageHeight", outH },
                        { "monitorIndex", monitorIndexObj },
                        { "dpiScale", Win32Helper.GetMonitorScale(srcX + srcW / 2, srcY + srcH / 2) }
                    };
                    if (marks != null) res["marks"] = marks;
                    return res;
                }
            }
            finally
            {
                if (resized != null) resized.Dispose();
            }
        }
    }

    private static List<object> DrawSetOfMarks(
        Bitmap canvas,
        Dictionary<string, object> p,
        int srcX,
        int srcY,
        int srcW,
        int srcH,
        int outW,
        int outH)
    {
        var marks = new List<object>();
        int maxMarks = Math.Max(1, Math.Min(150, GetInt(p, "maxMarks", 60)));
        var uiParams = new Dictionary<string, object>
        {
            { "hwnd", GetStr(p, "hwnd", "") },
            { "focusDocument", GetBool(p, "focusDocument", false) },
            { "interactiveOnly", true },
            { "maxElements", maxMarks * 2 },
            { "maxDepth", 14 }
        };
        Dictionary<string, object> tree;
        try
        {
            tree = GetUiTree(uiParams);
        }
        catch
        {
            return marks;
        }
        var elements = tree.ContainsKey("elements") ? tree["elements"] as List<object> : null;
        if (elements == null || elements.Count == 0) return marks;

        double scaleX = outW / (double)srcW;
        double scaleY = outH / (double)srcH;

        using (var g = Graphics.FromImage(canvas))
        using (var pen = new Pen(Color.FromArgb(220, 239, 68, 68), 2f))
        using (var badgeBg = new SolidBrush(Color.FromArgb(230, 220, 38, 38)))
        using (var badgeFg = new SolidBrush(Color.White))
        using (var font = new Font("Segoe UI", 9f, System.Drawing.FontStyle.Bold))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            int markId = 1;
            foreach (var item in elements)
            {
                if (markId > maxMarks) break;
                var d = item as Dictionary<string, object>;
                if (d == null || !d.ContainsKey("bounds")) continue;
                var b = d["bounds"] as Dictionary<string, object>;
                if (b == null) continue;
                int bx = GetInt(b, "x", 0);
                int by = GetInt(b, "y", 0);
                int bw = GetInt(b, "width", 0);
                int bh = GetInt(b, "height", 0);
                if (bw <= 2 || bh <= 2) continue;
                if (bx + bw <= srcX || by + bh <= srcY || bx >= srcX + srcW || by >= srcY + srcH) continue;

                float dx = (float)((bx - srcX) * scaleX);
                float dy = (float)((by - srcY) * scaleY);
                float dw = Math.Max(4f, (float)(bw * scaleX));
                float dh = Math.Max(4f, (float)(bh * scaleY));

                g.DrawRectangle(pen, dx, dy, dw, dh);
                string label = markId.ToString();
                var sz = g.MeasureString(label, font);
                float lx = Math.Max(0f, Math.Min(outW - sz.Width - 2f, dx));
                float ly = Math.Max(0f, Math.Min(outH - sz.Height - 2f, dy - sz.Height + 2f < 0 ? dy : dy - sz.Height + 2f));
                g.FillRectangle(badgeBg, lx, ly, sz.Width + 2f, sz.Height);
                g.DrawString(label, font, badgeFg, lx + 1f, ly);

                marks.Add(new Dictionary<string, object>
                {
                    { "id", markId },
                    { "type", GetStr(d, "type", "") },
                    { "name", GetStr(d, "name", "") },
                    { "automationId", GetStr(d, "automationId", "") },
                    { "bounds", b },
                    { "center", new Dictionary<string, object> { { "x", bx + bw / 2 }, { "y", by + bh / 2 } } }
                });
                markId++;
            }
        }
        return marks;
    }

    private static Dictionary<string, object> ReadClipboardImage(Dictionary<string, object> p)
    {
        if (!Clipboard.ContainsImage())
        {
            return new Dictionary<string, object> { { "hasImage", false } };
        }
        int maxWidth = GetInt(p, "maxWidth", 1280);
        using (var img = Clipboard.GetImage())
        {
            if (img == null) return new Dictionary<string, object> { { "hasImage", false } };
            int outW = img.Width;
            int outH = img.Height;
            Bitmap resized = null;
            Image finalImg = img;
            try
            {
                if (maxWidth > 0 && img.Width > maxWidth)
                {
                    double ratio = maxWidth / (double)img.Width;
                    outW = maxWidth;
                    outH = Math.Max(1, (int)Math.Round(img.Height * ratio));
                    resized = new Bitmap(outW, outH);
                    using (var rg = Graphics.FromImage(resized))
                    {
                        rg.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        rg.DrawImage(img, 0, 0, outW, outH);
                    }
                    finalImg = resized;
                }
                using (var ms = new MemoryStream())
                {
                    finalImg.Save(ms, ImageFormat.Png);
                    return new Dictionary<string, object>
                    {
                        { "hasImage", true },
                        { "mimeType", "image/png" },
                        { "dataBase64", Convert.ToBase64String(ms.ToArray()) },
                        { "width", outW },
                        { "height", outH }
                    };
                }
            }
            finally
            {
                if (resized != null) resized.Dispose();
            }
        }
    }

    private static Dictionary<string, object> ReadClipboardFiles()
    {
        var files = new List<string>();
        if (Clipboard.ContainsFileDropList())
        {
            var list = Clipboard.GetFileDropList();
            foreach (string f in list) files.Add(f);
        }
        return new Dictionary<string, object> { { "files", files } };
    }

    private static Dictionary<string, object> WriteClipboardImage(Dictionary<string, object> p)
    {
        string b64 = GetStr(p, "dataBase64", "");
        string filePath = GetStr(p, "filePath", "");
        if (string.IsNullOrEmpty(b64) && string.IsNullOrEmpty(filePath))
            throw new InvalidOperationException("Provide either dataBase64 or filePath");

        if (!string.IsNullOrEmpty(b64))
        {
            byte[] bytes = Convert.FromBase64String(b64);
            using (var ms = new MemoryStream(bytes))
            using (var loaded = Image.FromStream(ms))
            using (var bmp = new Bitmap(loaded))
            {
                Clipboard.SetImage(bmp);
                return new Dictionary<string, object> { { "width", bmp.Width }, { "height", bmp.Height } };
            }
        }
        else
        {
            if (!File.Exists(filePath)) throw new FileNotFoundException("Image file not found", filePath);
            using (var img = Image.FromFile(filePath))
            using (var bmp = new Bitmap(img))
            {
                Clipboard.SetImage(bmp);
                return new Dictionary<string, object> { { "width", bmp.Width }, { "height", bmp.Height } };
            }
        }
    }

    private static AutomationElement ResolveRootElement(Dictionary<string, object> p)
    {
        string hwndArg = GetStr(p, "hwnd", "");
        if (!string.IsNullOrEmpty(hwndArg))
        {
            long hwndVal = Convert.ToInt64(hwndArg, 16);
            return AutomationElement.FromHandle(new IntPtr(hwndVal));
        }
        IntPtr fg = Win32Helper.GetForegroundWindow();
        if (fg == IntPtr.Zero) return AutomationElement.RootElement;
        return AutomationElement.FromHandle(fg);
    }

    private static string ShortControlType(ControlType ct)
    {
        if (ct == null) return "Unknown";
        string prog = ct.ProgrammaticName ?? "";
        int dot = prog.LastIndexOf('.');
        return dot >= 0 ? prog.Substring(dot + 1) : prog;
    }

    private static bool IsInteractiveType(string ct)
    {
        switch (ct)
        {
            case "Button":
            case "Edit":
            case "Hyperlink":
            case "MenuItem":
            case "TabItem":
            case "CheckBox":
            case "RadioButton":
            case "ComboBox":
            case "ListItem":
            case "TreeItem":
            case "DataItem":
            case "SplitButton":
            case "Document":
            case "Slider":
            case "Spinner":
            case "ToolBar":
                return true;
            default:
                return false;
        }
    }

    private static string TryGetElementValue(AutomationElement el)
    {
        object patObj;
        if (el.TryGetCurrentPattern(ValuePattern.Pattern, out patObj))
        {
            var vp = patObj as ValuePattern;
            if (vp != null)
            {
                string v = vp.Current.Value ?? "";
                if (v.Length > 200) v = v.Substring(0, 200);
                return v;
            }
        }
        return "";
    }

    private static Dictionary<string, object> ElementToDict(AutomationElement el, int index, int depth)
    {
        var cur = el.Current;
        string ct = ShortControlType(cur.ControlType);
        Rect r = cur.BoundingRectangle;
        bool hasRect = !r.IsEmpty && !double.IsInfinity(r.X) && !double.IsInfinity(r.Y) && r.Width > 0 && r.Height > 0;
        int rx = hasRect ? (int)Math.Round(r.X) : 0;
        int ry = hasRect ? (int)Math.Round(r.Y) : 0;
        int rw = hasRect ? (int)Math.Round(r.Width) : 0;
        int rh = hasRect ? (int)Math.Round(r.Height) : 0;

        string name = (cur.Name ?? "").Trim();
        if (name.Length > 160) name = name.Substring(0, 160);

        var d = new Dictionary<string, object>
        {
            { "id", index },
            { "depth", depth },
            { "type", ct },
            { "name", name },
            { "automationId", cur.AutomationId ?? "" },
            { "enabled", cur.IsEnabled },
            { "offscreen", cur.IsOffscreen }
        };
        if (hasRect)
        {
            d["bounds"] = new Dictionary<string, object> { { "x", rx }, { "y", ry }, { "width", rw }, { "height", rh } };
            d["center"] = new Dictionary<string, object> { { "x", rx + rw / 2 }, { "y", ry + rh / 2 } };
        }
        if (ct == "Edit" || ct == "ComboBox" || ct == "Document")
        {
            if (!cur.IsPassword)
            {
                string val = TryGetElementValue(el);
                if (!string.IsNullOrEmpty(val)) d["value"] = val;
            }
        }
        return d;
    }

    private static bool GetBool(Dictionary<string, object> d, string key, bool fallback)
    {
        if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
        return Convert.ToBoolean(d[key]);
    }

    private static AutomationElement FindDocumentElement(AutomationElement root)
    {
        var walker = TreeWalker.ControlViewWalker;
        var queue = new Queue<KeyValuePair<AutomationElement, int>>();
        queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
        int visited = 0;

        while (queue.Count > 0 && visited < 800)
        {
            var item = queue.Dequeue();
            var el = item.Key;
            int depth = item.Value;
            visited++;

            if (depth > 0)
            {
                try
                {
                    if (el.Current.ControlType == ControlType.Document && !el.Current.IsOffscreen)
                    {
                        return el;
                    }
                }
                catch { continue; }
            }

            if (depth < 14)
            {
                try
                {
                    AutomationElement child = walker.GetFirstChild(el);
                    while (child != null)
                    {
                        queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, depth + 1));
                        child = walker.GetNextSibling(child);
                    }
                }
                catch { }
            }
        }
        return null;
    }

    private static Dictionary<string, object> GetUiTree(Dictionary<string, object> p)
    {
        var windowRoot = ResolveRootElement(p);
        bool focusDocument = GetBool(p, "focusDocument", false);
        var root = windowRoot;
        bool focusedOnDocument = false;

        if (focusDocument)
        {
            var doc = FindDocumentElement(windowRoot);
            if (doc != null)
            {
                root = doc;
                focusedOnDocument = true;
            }
        }

        int maxElements = Math.Max(1, Math.Min(800, GetInt(p, "maxElements", 150)));
        int maxDepth = Math.Max(1, Math.Min(35, GetInt(p, "maxDepth", 12)));
        bool includeOffscreen = GetBool(p, "includeOffscreen", false);
        bool interactiveOnly = GetBool(p, "interactiveOnly", false);
        string nameFilter = GetStr(p, "nameContains", "").Trim().ToLowerInvariant();
        string typeFilter = GetStr(p, "controlType", "").Trim().ToLowerInvariant();

        var results = new List<object>();
        var queue = new Queue<KeyValuePair<AutomationElement, int>>();
        queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
        var walker = TreeWalker.ControlViewWalker;
        bool truncated = false;

        while (queue.Count > 0)
        {
            var item = queue.Dequeue();
            var el = item.Key;
            int depth = item.Value;

            if (depth > 0)
            {
                try
                {
                    var cur = el.Current;
                    if (!includeOffscreen && cur.IsOffscreen) continue;

                    string ct = ShortControlType(cur.ControlType);
                    string name = (cur.Name ?? "").Trim();
                    string autoId = cur.AutomationId ?? "";
                    bool match = true;

                    if (interactiveOnly && !IsInteractiveType(ct)) match = false;
                    if (!string.IsNullOrEmpty(typeFilter) && ct.ToLowerInvariant() != typeFilter) match = false;
                    if (!string.IsNullOrEmpty(nameFilter) && name.ToLowerInvariant().IndexOf(nameFilter) < 0) match = false;
                    if (string.IsNullOrEmpty(nameFilter) && string.IsNullOrEmpty(typeFilter) && !interactiveOnly)
                    {
                        // Skip completely empty unnamed structural containers to save tokens.
                        if (string.IsNullOrEmpty(name) && string.IsNullOrEmpty(autoId) && !IsInteractiveType(ct))
                            match = false;
                    }

                    if (match)
                    {
                        results.Add(ElementToDict(el, results.Count + 1, depth));
                        if (results.Count >= maxElements)
                        {
                            truncated = true;
                            break;
                        }
                    }
                }
                catch { continue; }
            }

            if (depth < maxDepth)
            {
                try
                {
                    AutomationElement child = walker.GetFirstChild(el);
                    while (child != null)
                    {
                        queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, depth + 1));
                        child = walker.GetNextSibling(child);
                    }
                }
                catch { }
            }
        }

        string rootTitle = "";
        string rootHwnd = "";
        try { rootTitle = root.Current.Name ?? ""; } catch { }
        try { rootHwnd = "0x" + new IntPtr(windowRoot.Current.NativeWindowHandle).ToInt64().ToString("X"); } catch { }

        return new Dictionary<string, object>
        {
            { "windowTitle", rootTitle },
            { "hwnd", rootHwnd },
            { "focusedOnDocument", focusedOnDocument },
            { "count", results.Count },
            { "truncated", truncated },
            { "elements", results }
        };
    }

    private static T AwaitWinRt<T>(Windows.Foundation.IAsyncOperation<T> op, int timeoutMs = 25000)
    {
        var done = new ManualResetEventSlim(false);
        int disposed = 0;
        try
        {
            op.Completed = (info, status) =>
            {
                if (System.Threading.Volatile.Read(ref disposed) == 0)
                {
                    try { done.Set(); } catch (ObjectDisposedException) { }
                }
            };
            if (op.Status == Windows.Foundation.AsyncStatus.Started)
            {
                if (!done.Wait(timeoutMs))
                {
                    try { op.Cancel(); } catch { }
                    throw new TimeoutException("WinRT async operation timed out after " + timeoutMs + "ms");
                }
            }
            if (op.Status == Windows.Foundation.AsyncStatus.Error)
            {
                throw op.ErrorCode ?? new InvalidOperationException("WinRT async operation failed");
            }
            return op.GetResults();
        }
        finally
        {
            System.Threading.Interlocked.Exchange(ref disposed, 1);
            done.Dispose();
        }
    }

    private static Dictionary<string, object> RunScreenOcr(Dictionary<string, object> p)
    {
        Win32Helper.AssertDesktopAccessible();
        var screens = Screen.AllScreens;
        int srcX, srcY, srcW, srcH;
        string targetDesc = "virtual_desktop";

        if (p != null && p.ContainsKey("region") && p["region"] is Dictionary<string, object>)
        {
            var r = (Dictionary<string, object>)p["region"];
            srcX = GetInt(r, "x", 0);
            srcY = GetInt(r, "y", 0);
            srcW = GetInt(r, "width", 0);
            srcH = GetInt(r, "height", 0);
            targetDesc = "region";
        }
        else if (GetBool(p, "activeWindowOnly", false) || !string.IsNullOrEmpty(GetStr(p, "hwnd", "")))
        {
            IntPtr hWnd;
            string hwndArg = GetStr(p, "hwnd", "");
            if (!string.IsNullOrEmpty(hwndArg))
                hWnd = new IntPtr(Convert.ToInt64(hwndArg, 16));
            else
                hWnd = Win32Helper.GetForegroundWindow();
            Win32Helper.RECT wr;
            if (hWnd == IntPtr.Zero || !Win32Helper.GetWindowRect(hWnd, out wr))
                throw new InvalidOperationException("Target window bounds unavailable");
            srcX = wr.Left;
            srcY = wr.Top;
            srcW = wr.Right - wr.Left;
            srcH = wr.Bottom - wr.Top;
            targetDesc = "window:0x" + hWnd.ToInt64().ToString("X");
        }
        else if (p != null && p.ContainsKey("monitorIndex") && p["monitorIndex"] != null)
        {
            int idx = GetInt(p, "monitorIndex", 0);
            if (idx < 0 || idx >= screens.Length)
                throw new ArgumentOutOfRangeException("monitorIndex");
            var b = screens[idx].Bounds;
            srcX = b.X; srcY = b.Y; srcW = b.Width; srcH = b.Height;
            targetDesc = "monitor:" + idx;
        }
        else
        {
            srcX = Win32Helper.GetSystemMetrics(Win32Helper.SM_XVIRTUALSCREEN);
            srcY = Win32Helper.GetSystemMetrics(Win32Helper.SM_YVIRTUALSCREEN);
            srcW = Win32Helper.GetSystemMetrics(Win32Helper.SM_CXVIRTUALSCREEN);
            srcH = Win32Helper.GetSystemMetrics(Win32Helper.SM_CYVIRTUALSCREEN);
        }

        if (srcW <= 0 || srcH <= 0 || srcW > 16384 || srcH > 16384)
            throw new InvalidOperationException("Invalid OCR bounds: " + srcW + "x" + srcH);

        string langTag = GetStr(p, "language", "").Trim();
        OcrEngine engine = null;
        if (!string.IsNullOrEmpty(langTag))
        {
            var lang = new Language(langTag);
            engine = OcrEngine.TryCreateFromLanguage(lang);
        }
        if (engine == null) engine = OcrEngine.TryCreateFromUserProfileLanguages();
        if (engine == null) engine = OcrEngine.TryCreateFromLanguage(new Language("ja"));
        if (engine == null) engine = OcrEngine.TryCreateFromLanguage(new Language("en-US"));
        if (engine == null)
            throw new InvalidOperationException("No Windows OCR language pack available.");

        int maxLines = Math.Max(1, Math.Min(600, GetInt(p, "maxLines", 200)));
        string textFilter = GetStr(p, "textContains", "").Trim().ToLowerInvariant();
        int maxWidth = GetInt(p, "maxWidth", 0);

        byte[] pngBytes;
        double scaleX = 1.0;
        double scaleY = 1.0;

        using (var bmp = new Bitmap(srcW, srcH, PixelFormat.Format32bppRgb))
        using (var gfx = Graphics.FromImage(bmp))
        {
            gfx.CopyFromScreen(srcX, srcY, 0, 0, new System.Drawing.Size(srcW, srcH), CopyPixelOperation.SourceCopy);
            Bitmap finalBmp = bmp;
            Bitmap resized = null;
            try
            {
                if (maxWidth > 0 && srcW > maxWidth)
                {
                    double ratio = maxWidth / (double)srcW;
                    int outW = maxWidth;
                    int outH = Math.Max(1, (int)Math.Round(srcH * ratio));
                    resized = new Bitmap(outW, outH);
                    using (var rg = Graphics.FromImage(resized))
                    {
                        rg.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        rg.DrawImage(bmp, 0, 0, outW, outH);
                    }
                    finalBmp = resized;
                    scaleX = srcW / (double)outW;
                    scaleY = srcH / (double)outH;
                }
                using (var ms = new MemoryStream())
                {
                    finalBmp.Save(ms, ImageFormat.Png);
                    pngBytes = ms.ToArray();
                }
            }
            finally
            {
                if (resized != null) resized.Dispose();
            }
        }

        using (var ras = new InMemoryRandomAccessStream())
        {
            using (var writer = new DataWriter(ras.GetOutputStreamAt(0)))
            {
                writer.WriteBytes(pngBytes);
                AwaitWinRt(writer.StoreAsync());
                AwaitWinRt(writer.FlushAsync());
                writer.DetachStream();
            }
            ras.Seek(0);
            var decoder = AwaitWinRt(BitmapDecoder.CreateAsync(ras));
            using (var softBmp = AwaitWinRt(decoder.GetSoftwareBitmapAsync()))
            {
                var ocrRes = AwaitWinRt(engine.RecognizeAsync(softBmp));
                var lines = new List<object>();
                bool truncated = false;

                foreach (var line in ocrRes.Lines)
                {
                    string txt = (line.Text ?? "").Trim();
                    if (string.IsNullOrEmpty(txt)) continue;
                    if (!string.IsNullOrEmpty(textFilter) && txt.ToLowerInvariant().IndexOf(textFilter) < 0) continue;

                    double minX = double.MaxValue, minY = double.MaxValue, maxX = double.MinValue, maxY = double.MinValue;
                    foreach (var w in line.Words)
                    {
                        var br = w.BoundingRect;
                        if (br.X < minX) minX = br.X;
                        if (br.Y < minY) minY = br.Y;
                        if (br.X + br.Width > maxX) maxX = br.X + br.Width;
                        if (br.Y + br.Height > maxY) maxY = br.Y + br.Height;
                    }
                    int bx = srcX + (int)Math.Round((minX == double.MaxValue ? 0 : minX) * scaleX);
                    int by = srcY + (int)Math.Round((minY == double.MaxValue ? 0 : minY) * scaleY);
                    int bw = Math.Max(0, (int)Math.Round(((maxX > minX ? maxX - minX : 0)) * scaleX));
                    int bh = Math.Max(0, (int)Math.Round(((maxY > minY ? maxY - minY : 0)) * scaleY));

                    lines.Add(new Dictionary<string, object>
                    {
                        { "text", txt },
                        { "bounds", new Dictionary<string, object> { { "x", bx }, { "y", by }, { "width", bw }, { "height", bh } } },
                        { "center", new Dictionary<string, object> { { "x", bx + bw / 2 }, { "y", by + bh / 2 } } }
                    });
                    if (lines.Count >= maxLines)
                    {
                        truncated = true;
                        break;
                    }
                }

                return new Dictionary<string, object>
                {
                    { "target", targetDesc },
                    { "language", engine.RecognizerLanguage.LanguageTag },
                    { "originalBounds", new Dictionary<string, object> { { "x", srcX }, { "y", srcY }, { "width", srcW }, { "height", srcH } } },
                    { "count", lines.Count },
                    { "truncated", truncated },
                    { "lines", lines }
                };
            }
        }
    }

    private static AutomationElement FindUiElement(Dictionary<string, object> p)
    {
        var windowRoot = ResolveRootElement(p);
        var root = windowRoot;
        if (GetBool(p, "focusDocument", false))
        {
            var doc = FindDocumentElement(windowRoot);
            if (doc != null) root = doc;
        }

        string nameContains = GetStr(p, "nameContains", "").Trim().ToLowerInvariant();
        string automationId = GetStr(p, "automationId", "").Trim();
        string controlType = GetStr(p, "controlType", "").Trim().ToLowerInvariant();
        int targetIndex = Math.Max(0, GetInt(p, "index", 0));
        if (string.IsNullOrEmpty(nameContains) && string.IsNullOrEmpty(automationId))
            throw new InvalidOperationException("Provide nameContains or automationId");

        var walker = TreeWalker.ControlViewWalker;
        var queue = new Queue<KeyValuePair<AutomationElement, int>>();
        queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
        int visited = 0;
        int matchedCount = 0;

        while (queue.Count > 0 && visited < 2000)
        {
            var item = queue.Dequeue();
            var el = item.Key;
            int depth = item.Value;
            visited++;

            if (depth > 0)
            {
                try
                {
                    var cur = el.Current;
                    if (cur.IsOffscreen) continue;
                    string ct = ShortControlType(cur.ControlType);
                    string name = (cur.Name ?? "").Trim();
                    string autoId = cur.AutomationId ?? "";

                    bool ok = true;
                    if (!string.IsNullOrEmpty(controlType) && ct.ToLowerInvariant() != controlType) ok = false;
                    if (!string.IsNullOrEmpty(automationId) && !string.Equals(autoId, automationId, StringComparison.OrdinalIgnoreCase)) ok = false;
                    if (!string.IsNullOrEmpty(nameContains) && name.ToLowerInvariant().IndexOf(nameContains) < 0) ok = false;

                    if (ok)
                    {
                        if (matchedCount == targetIndex) return el;
                        matchedCount++;
                    }
                }
                catch { continue; }
            }

            if (depth < 14)
            {
                try
                {
                    AutomationElement child = walker.GetFirstChild(el);
                    while (child != null)
                    {
                        queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, depth + 1));
                        child = walker.GetNextSibling(child);
                    }
                }
                catch { }
            }
        }

        if (matchedCount > 0)
            throw new InvalidOperationException("UI element index " + targetIndex + " out of range (matched " + matchedCount + " element(s))");
        throw new InvalidOperationException("UI element not found");
    }

    private static Dictionary<string, object> ClickUiElement(Dictionary<string, object> p)
    {
        Win32Helper.AssertDesktopAccessible();
        var found = FindUiElement(p);
        string method = GetStr(p, "method", "auto").Trim().ToLowerInvariant();

        string usedMethod = "mouse";
        object patObj;
        if (method == "auto" || method == "invoke")
        {
            if (found.TryGetCurrentPattern(InvokePattern.Pattern, out patObj))
            {
                ((InvokePattern)patObj).Invoke();
                usedMethod = "invoke";
            }
            else if (found.TryGetCurrentPattern(TogglePattern.Pattern, out patObj))
            {
                ((TogglePattern)patObj).Toggle();
                usedMethod = "toggle";
            }
            else if (found.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj))
            {
                ((SelectionItemPattern)patObj).Select();
                usedMethod = "select";
            }
        }

        if (usedMethod == "mouse")
        {
            Rect r = found.Current.BoundingRectangle;
            if (r.IsEmpty || r.Width <= 0 || r.Height <= 0)
                throw new InvalidOperationException("UI element has no clickable bounding rectangle");
            int cx = (int)Math.Round(r.X + r.Width / 2.0);
            int cy = (int)Math.Round(r.Y + r.Height / 2.0);
            Win32Helper.ClickMouse(cx, cy, "left", 1);
        }

        var info = ElementToDict(found, 1, 0);
        info["method"] = usedMethod;
        return info;
    }

    private static Dictionary<string, object> SetUiValue(Dictionary<string, object> p)
    {
        Win32Helper.AssertDesktopAccessible();
        var found = FindUiElement(p);
        string value = GetStr(p, "value", "");

        string usedMethod = "value_pattern";
        object patObj;
        bool setViaPattern = false;
        if (found.TryGetCurrentPattern(ValuePattern.Pattern, out patObj))
        {
            var vp = patObj as ValuePattern;
            if (vp != null && !vp.Current.IsReadOnly)
            {
                try { found.SetFocus(); } catch { }
                vp.SetValue(value);
                setViaPattern = true;
            }
        }

        if (!setViaPattern)
        {
            usedMethod = "keyboard_fallback";
            try { found.SetFocus(); } catch { }
            Rect r = found.Current.BoundingRectangle;
            if (!r.IsEmpty && r.Width > 0 && r.Height > 0)
            {
                int cx = (int)Math.Round(r.X + r.Width / 2.0);
                int cy = (int)Math.Round(r.Y + r.Height / 2.0);
                Win32Helper.ClickMouse(cx, cy, "left", 1);
                Thread.Sleep(40);
            }
            Win32Helper.PressHotkey(new ushort[] { 0x11, (ushort)'A' }, new bool[] { false, false });
            Thread.Sleep(25);
            if (string.IsNullOrEmpty(value))
            {
                Win32Helper.PressHotkey(new ushort[] { 0x08 }, new bool[] { false });
            }
            else
            {
                Win32Helper.TypeUnicode(value);
            }
        }

        var info = ElementToDict(found, 1, 0);
        info["method"] = usedMethod;
        return info;
    }

    private static Dictionary<string, object> ManageWindow(Dictionary<string, object> p)
    {
        Win32Helper.AssertDesktopAccessible();
        var wins = Win32Helper.ListWindows();
        Dictionary<string, object> target = null;
        string hwndArg = GetStr(p, "hwnd", "");
        string titleArg = GetStr(p, "titleContains", "");
        foreach (var w in wins)
        {
            if (!string.IsNullOrEmpty(hwndArg) && string.Equals((string)w["hwnd"], hwndArg, StringComparison.OrdinalIgnoreCase))
            { target = w; break; }
            if (!string.IsNullOrEmpty(titleArg) && ((string)w["title"]).IndexOf(titleArg, StringComparison.OrdinalIgnoreCase) >= 0)
            { target = w; break; }
        }
        if (target == null) throw new InvalidOperationException("Window not found");

        string action = GetStr(p, "action", "").Trim().ToLowerInvariant();
        long hwndVal = Convert.ToInt64((string)target["hwnd"], 16);
        var hWnd = new IntPtr(hwndVal);

        switch (action)
        {
            case "maximize":
                Win32Helper.ShowWindow(hWnd, Win32Helper.SW_MAXIMIZE);
                Thread.Sleep(40);
                break;
            case "minimize":
                Win32Helper.ShowWindow(hWnd, Win32Helper.SW_MINIMIZE);
                Thread.Sleep(40);
                break;
            case "restore":
                Win32Helper.ShowWindow(hWnd, Win32Helper.SW_RESTORE);
                Thread.Sleep(40);
                break;
            case "move":
            case "resize":
                if (Win32Helper.IsIconic(hWnd) || Win32Helper.IsZoomed(hWnd))
                {
                    Win32Helper.ShowWindow(hWnd, Win32Helper.SW_RESTORE);
                    Thread.Sleep(40);
                }
                bool hasPos = p != null && p.ContainsKey("x") && p["x"] != null && p.ContainsKey("y") && p["y"] != null;
                bool hasSize = p != null && p.ContainsKey("width") && p["width"] != null && p.ContainsKey("height") && p["height"] != null;
                if (action == "move" && !hasPos) throw new InvalidOperationException("Provide x and y for move");
                if (action == "resize" && !hasSize) throw new InvalidOperationException("Provide width and height for resize");
                uint flags = Win32Helper.SWP_NOZORDER | Win32Helper.SWP_NOACTIVATE;
                if (!hasPos) flags |= Win32Helper.SWP_NOMOVE;
                if (!hasSize) flags |= Win32Helper.SWP_NOSIZE;
                int nx = hasPos ? GetInt(p, "x", 0) : 0;
                int ny = hasPos ? GetInt(p, "y", 0) : 0;
                int nw = hasSize ? GetInt(p, "width", 0) : 0;
                int nh = hasSize ? GetInt(p, "height", 0) : 0;
                if (!Win32Helper.SetWindowPos(hWnd, IntPtr.Zero, nx, ny, nw, nh, flags))
                    throw new InvalidOperationException("SetWindowPos failed");
                Thread.Sleep(40);
                break;
            case "close":
                if (!Win32Helper.PostMessage(hWnd, Win32Helper.WM_CLOSE, IntPtr.Zero, IntPtr.Zero))
                    throw new InvalidOperationException("PostMessage(WM_CLOSE) failed");
                target["action"] = action;
                target["closed"] = true;
                return target;
            default:
                throw new InvalidOperationException("Unsupported window_manage action: " + action);
        }

        Win32Helper.RECT wr;
        if (Win32Helper.GetWindowRect(hWnd, out wr))
        {
            target["bounds"] = new Dictionary<string, object>
            {
                { "x", wr.Left },
                { "y", wr.Top },
                { "width", wr.Right - wr.Left },
                { "height", wr.Bottom - wr.Top }
            };
        }
        target["minimized"] = Win32Helper.IsIconic(hWnd);
        target["active"] = Win32Helper.GetForegroundWindow() == hWnd;
        target["action"] = action;
        return target;
    }

    private static void ExtractModifiers(Dictionary<string, object> p, out ushort[] vks, out bool[] exts)
    {
        var vkList = new List<ushort>();
        var extList = new List<bool>();
        var modsObj = p != null && p.ContainsKey("modifiers") ? p["modifiers"] as System.Collections.ArrayList : null;
        if (modsObj != null)
        {
            foreach (var mo in modsObj)
            {
                string raw = (Convert.ToString(mo) ?? "").Trim().ToLowerInvariant();
                if (raw != "ctrl" && raw != "control" && raw != "alt" && raw != "option" && raw != "shift" && raw != "win" && raw != "meta" && raw != "super" && raw != "cmd")
                    throw new InvalidOperationException("Unsupported modifier key: '" + raw + "'");
                ushort vk;
                bool ext;
                if (TryGetVk(raw, out vk, out ext))
                {
                    if (!vkList.Contains(vk))
                    {
                        vkList.Add(vk);
                        extList.Add(ext);
                    }
                }
            }
        }
        vks = vkList.ToArray();
        exts = extList.ToArray();
    }

    private static Dictionary<string, object> SampleScreenGrid(Dictionary<string, object> p)
    {
        Win32Helper.AssertDesktopAccessible();
        var screens = Screen.AllScreens;
        int srcX, srcY, srcW, srcH;

        if (p != null && p.ContainsKey("region") && p["region"] is Dictionary<string, object>)
        {
            var r = (Dictionary<string, object>)p["region"];
            srcX = GetInt(r, "x", 0);
            srcY = GetInt(r, "y", 0);
            srcW = GetInt(r, "width", 0);
            srcH = GetInt(r, "height", 0);
        }
        else if (GetBool(p, "activeWindowOnly", false) || !string.IsNullOrEmpty(GetStr(p, "hwnd", "")))
        {
            IntPtr hWnd;
            string hwndArg = GetStr(p, "hwnd", "");
            if (!string.IsNullOrEmpty(hwndArg))
                hWnd = new IntPtr(Convert.ToInt64(hwndArg, 16));
            else
                hWnd = Win32Helper.GetForegroundWindow();
            Win32Helper.RECT wr;
            if (hWnd == IntPtr.Zero || !Win32Helper.GetWindowRect(hWnd, out wr))
                throw new InvalidOperationException("Target window bounds unavailable");
            srcX = wr.Left;
            srcY = wr.Top;
            srcW = wr.Right - wr.Left;
            srcH = wr.Bottom - wr.Top;
        }
        else if (p != null && p.ContainsKey("monitorIndex") && p["monitorIndex"] != null)
        {
            int idx = GetInt(p, "monitorIndex", 0);
            if (idx < 0 || idx >= screens.Length)
                throw new ArgumentOutOfRangeException("monitorIndex");
            var b = screens[idx].Bounds;
            srcX = b.X; srcY = b.Y; srcW = b.Width; srcH = b.Height;
        }
        else
        {
            srcX = Win32Helper.GetSystemMetrics(Win32Helper.SM_XVIRTUALSCREEN);
            srcY = Win32Helper.GetSystemMetrics(Win32Helper.SM_YVIRTUALSCREEN);
            srcW = Win32Helper.GetSystemMetrics(Win32Helper.SM_CXVIRTUALSCREEN);
            srcH = Win32Helper.GetSystemMetrics(Win32Helper.SM_CYVIRTUALSCREEN);
        }

        if (srcW <= 0 || srcH <= 0 || srcW > 16384 || srcH > 16384)
            throw new InvalidOperationException("Invalid capture bounds: " + srcW + "x" + srcH);

        int gridW = Math.Max(16, Math.Min(256, GetInt(p, "gridWidth", 96)));
        int gridH = Math.Max(16, Math.Min(256, GetInt(p, "gridHeight", 54)));

        using (var bmp = new Bitmap(srcW, srcH, PixelFormat.Format24bppRgb))
        using (var gfx = Graphics.FromImage(bmp))
        using (var small = new Bitmap(gridW, gridH, PixelFormat.Format24bppRgb))
        using (var sg = Graphics.FromImage(small))
        {
            gfx.CopyFromScreen(srcX, srcY, 0, 0, new System.Drawing.Size(srcW, srcH), CopyPixelOperation.SourceCopy);
            sg.InterpolationMode = InterpolationMode.Bilinear;
            sg.DrawImage(bmp, 0, 0, gridW, gridH);

            var rect = new Rectangle(0, 0, gridW, gridH);
            var data = small.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            byte[] pixels = new byte[gridW * gridH * 3];
            try
            {
                int rowBytes = gridW * 3;
                for (int y = 0; y < gridH; y++)
                {
                    IntPtr rowPtr = new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride);
                    Marshal.Copy(rowPtr, pixels, y * rowBytes, rowBytes);
                }
            }
            finally
            {
                small.UnlockBits(data);
            }

            return new Dictionary<string, object>
            {
                { "width", gridW },
                { "height", gridH },
                { "pixelsBase64", Convert.ToBase64String(pixels) },
                { "originalBounds", new Dictionary<string, object> { { "x", srcX }, { "y", srcY }, { "width", srcW }, { "height", srcH } } }
            };
        }
    }

    private static Dictionary<string, object> ProcessImageFile(Dictionary<string, object> p)
    {
        string filePath = GetStr(p, "filePath", "");
        if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath))
            throw new FileNotFoundException("Image file not found", filePath);

        int maxWidth = GetInt(p, "maxWidth", 0);
        string format = GetStr(p, "format", "original").Trim().ToLowerInvariant();
        long quality = Math.Max(10, Math.Min(100, GetInt(p, "jpegQuality", 80)));

        byte[] rawBytes = File.ReadAllBytes(filePath);
        using (var srcMs = new MemoryStream(rawBytes))
        using (var img = Image.FromStream(srcMs))
        {
            int origW = img.Width;
            int origH = img.Height;
            int cropX = 0, cropY = 0, cropW = origW, cropH = origH;

            if (p != null && p.ContainsKey("region") && p["region"] is Dictionary<string, object>)
            {
                var r = (Dictionary<string, object>)p["region"];
                int rx = GetInt(r, "x", 0);
                int ry = GetInt(r, "y", 0);
                int rw = GetInt(r, "width", origW);
                int rh = GetInt(r, "height", origH);
                int x0 = Math.Max(0, Math.Min(origW, rx));
                int y0 = Math.Max(0, Math.Min(origH, ry));
                int x1 = Math.Max(0, Math.Min(origW, rx + rw));
                int y1 = Math.Max(0, Math.Min(origH, ry + rh));
                cropX = x0;
                cropY = y0;
                cropW = x1 - x0;
                cropH = y1 - y0;
                if (cropW <= 0 || cropH <= 0)
                    throw new InvalidOperationException("Crop region is outside image bounds (" + origW + "x" + origH + ")");
            }

            int outW = cropW;
            int outH = cropH;
            if (maxWidth > 0 && cropW > maxWidth)
            {
                double ratio = maxWidth / (double)cropW;
                outW = maxWidth;
                outH = Math.Max(1, (int)Math.Round(cropH * ratio));
            }

            string ext = Path.GetExtension(filePath).ToLowerInvariant();
            bool useJpeg = format == "jpeg" || (format == "original" && (ext == ".jpg" || ext == ".jpeg"));

            using (var outBmp = new Bitmap(outW, outH, useJpeg ? PixelFormat.Format24bppRgb : PixelFormat.Format32bppArgb))
            using (var g = Graphics.FromImage(outBmp))
            {
                if (useJpeg) g.Clear(Color.White);
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.SmoothingMode = SmoothingMode.HighQuality;
                g.DrawImage(
                    img,
                    new Rectangle(0, 0, outW, outH),
                    new Rectangle(cropX, cropY, cropW, cropH),
                    GraphicsUnit.Pixel);

                using (var outMs = new MemoryStream())
                {
                    string mimeType;
                    if (useJpeg)
                    {
                        ImageCodecInfo codec = null;
                        foreach (var enc in ImageCodecInfo.GetImageEncoders())
                        {
                            if (enc.MimeType == "image/jpeg") { codec = enc; break; }
                        }
                        using (var ep = new EncoderParameters(1))
                        {
                            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                            outBmp.Save(outMs, codec, ep);
                        }
                        mimeType = "image/jpeg";
                    }
                    else
                    {
                        outBmp.Save(outMs, ImageFormat.Png);
                        mimeType = "image/png";
                    }

                    byte[] encoded = outMs.ToArray();
                    return new Dictionary<string, object>
                    {
                        { "mimeType", mimeType },
                        { "dataBase64", Convert.ToBase64String(encoded) },
                        { "originalWidth", origW },
                        { "originalHeight", origH },
                        { "imageWidth", outW },
                        { "imageHeight", outH },
                        { "cropBounds", new Dictionary<string, object> { { "x", cropX }, { "y", cropY }, { "width", cropW }, { "height", cropH } } },
                        { "sizeBytes", encoded.Length }
                    };
                }
            }
        }
    }

    private static void WriteLine(object obj)
    {
        Console.Out.WriteLine(Json.Serialize(obj));
        Console.Out.Flush();
    }

    [STAThread]
    private static void Main()
    {
        var utf8NoBom = new UTF8Encoding(false);
        Console.InputEncoding = utf8NoBom;
        Console.OutputEncoding = utf8NoBom;
        Win32Helper.EnableDpiAwareness();

        WriteLine(new Dictionary<string, object> { { "ready", true } });

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0) continue;

            object id = null;
            try
            {
                var req = Json.Deserialize<Dictionary<string, object>>(line);
                if (req.ContainsKey("id")) id = req["id"];
                string method = GetStr(req, "method", "");
                var p = req.ContainsKey("params") ? req["params"] as Dictionary<string, object> : null;
                object result;

                switch (method)
                {
                    case "ping":
                        result = new Dictionary<string, object> { { "ok", true }, { "desktop", Win32Helper.CheckInputDesktop() } };
                        break;
                    case "screen_info":
                        result = GetScreenInfo();
                        break;
                    case "capture":
                        result = CaptureScreen(p);
                        break;
                    case "move":
                        Win32Helper.AssertDesktopAccessible();
                        Win32Helper.MoveMouse(GetInt(p, "x", 0), GetInt(p, "y", 0));
                        result = new Dictionary<string, object> { { "ok", true } };
                        break;
                    case "click":
                        Win32Helper.AssertDesktopAccessible();
                        {
                            ushort[] modVks;
                            bool[] modExts;
                            ExtractModifiers(p, out modVks, out modExts);
                            int cx = GetInt(p, "x", 0);
                            int cy = GetInt(p, "y", 0);
                            string btn = GetStr(p, "button", "left");
                            int clk = GetInt(p, "clicks", 1);
                            Win32Helper.WithModifiers(modVks, modExts, () => Win32Helper.ClickMouse(cx, cy, btn, clk));
                        }
                        result = new Dictionary<string, object> { { "ok", true } };
                        break;
                    case "drag":
                        Win32Helper.AssertDesktopAccessible();
                        {
                            ushort[] modVks;
                            bool[] modExts;
                            ExtractModifiers(p, out modVks, out modExts);
                            int fx = GetInt(p, "fromX", 0);
                            int fy = GetInt(p, "fromY", 0);
                            int tx = GetInt(p, "toX", 0);
                            int ty = GetInt(p, "toY", 0);
                            string btn = GetStr(p, "button", "left");
                            int st = GetInt(p, "steps", 12);
                            Win32Helper.WithModifiers(modVks, modExts, () => Win32Helper.DragMouse(fx, fy, tx, ty, btn, st));
                        }
                        result = new Dictionary<string, object> { { "ok", true } };
                        break;
                    case "scroll":
                        Win32Helper.AssertDesktopAccessible();
                        {
                            ushort[] modVks;
                            bool[] modExts;
                            ExtractModifiers(p, out modVks, out modExts);
                            bool hasPos = p != null && p.ContainsKey("x") && p["x"] != null && p.ContainsKey("y") && p["y"] != null;
                            int sx = hasPos ? GetInt(p, "x", 0) : 0;
                            int sy = hasPos ? GetInt(p, "y", 0) : 0;
                            int dx = GetInt(p, "deltaX", 0);
                            int dy = GetInt(p, "deltaY", 0);
                            Win32Helper.WithModifiers(modVks, modExts, () =>
                            {
                                if (hasPos) Win32Helper.MoveMouse(sx, sy);
                                Win32Helper.ScrollMouse(dx, dy);
                            });
                        }
                        result = new Dictionary<string, object> { { "ok", true } };
                        break;
                    case "type":
                        Win32Helper.AssertDesktopAccessible();
                        Win32Helper.TypeUnicode(GetStr(p, "text", ""));
                        result = new Dictionary<string, object> { { "ok", true } };
                        break;
                    case "hotkey":
                        Win32Helper.AssertDesktopAccessible();
                        var keysObj = p != null && p.ContainsKey("keys") ? p["keys"] as System.Collections.ArrayList : null;
                        if (keysObj == null || keysObj.Count == 0) throw new InvalidOperationException("No keys specified");
                        var vks = new List<ushort>();
                        var exts = new List<bool>();
                        foreach (var ko in keysObj)
                        {
                            ushort vk;
                            bool ext;
                            if (!TryGetVk(Convert.ToString(ko), out vk, out ext))
                                throw new InvalidOperationException("Unsupported key name: '" + ko + "'");
                            vks.Add(vk);
                            exts.Add(ext);
                        }
                        Win32Helper.PressHotkey(vks.ToArray(), exts.ToArray());
                        result = new Dictionary<string, object> { { "ok", true } };
                        break;
                    case "list_windows":
                        result = new Dictionary<string, object> { { "windows", Win32Helper.ListWindows() } };
                        break;
                    case "focus_window":
                        Win32Helper.AssertDesktopAccessible();
                        var wins = Win32Helper.ListWindows();
                        Dictionary<string, object> target = null;
                        string hwndArg = GetStr(p, "hwnd", "");
                        string titleArg = GetStr(p, "titleContains", "");
                        foreach (var w in wins)
                        {
                            if (!string.IsNullOrEmpty(hwndArg) && string.Equals((string)w["hwnd"], hwndArg, StringComparison.OrdinalIgnoreCase))
                            { target = w; break; }
                            if (!string.IsNullOrEmpty(titleArg) && ((string)w["title"]).IndexOf(titleArg, StringComparison.OrdinalIgnoreCase) >= 0)
                            { target = w; break; }
                        }
                        if (target == null) throw new InvalidOperationException("Window not found");
                        long hwndVal = Convert.ToInt64((string)target["hwnd"], 16);
                        Win32Helper.FocusWindow(hwndVal);
                        target["minimized"] = false;
                        target["active"] = true;
                        result = target;
                        break;
                    case "manage_window":
                        result = ManageWindow(p);
                        break;
                    case "clipboard_read":
                        result = new Dictionary<string, object> { { "text", Clipboard.ContainsText() ? Clipboard.GetText() : "" } };
                        break;
                    case "clipboard_read_image":
                        result = ReadClipboardImage(p);
                        break;
                    case "clipboard_read_files":
                        result = ReadClipboardFiles();
                        break;
                    case "clipboard_write":
                        Clipboard.SetText(GetStr(p, "text", ""));
                        result = new Dictionary<string, object> { { "ok", true } };
                        break;
                    case "clipboard_write_image":
                        result = WriteClipboardImage(p);
                        break;
                    case "ui_tree":
                        result = GetUiTree(p);
                        break;
                    case "ui_click":
                        result = ClickUiElement(p);
                        break;
                    case "ui_set_value":
                        result = SetUiValue(p);
                        break;
                    case "screen_ocr":
                        result = RunScreenOcr(p);
                        break;
                    case "sample_screen_grid":
                        result = SampleScreenGrid(p);
                        break;
                    case "process_image_file":
                        result = ProcessImageFile(p);
                        break;
                    case "exit":
                        WriteLine(new Dictionary<string, object> { { "id", id }, { "ok", true }, { "result", new Dictionary<string, object> { { "ok", true } } } });
                        return;
                    default:
                        throw new InvalidOperationException("Unknown method: " + method);
                }

                WriteLine(new Dictionary<string, object> { { "id", id }, { "ok", true }, { "result", result } });
            }
            catch (Exception ex)
            {
                WriteLine(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", ex.Message } });
            }
        }
    }
}
