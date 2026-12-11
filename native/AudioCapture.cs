using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

class AudioCapture
{
    static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    static readonly Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
    static readonly Guid IID_IAudioSessionManager2 = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
    static readonly Guid IID_IAudioSessionControl2 = new Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d");
    static readonly Guid IID_IMMDeviceEnumerator = new Guid("A95664D2-9614-4F35-A746-DE8DB63617E6");
    static readonly Guid CLSID_MMDeviceEnumerator = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");

    const uint AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
    const uint AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;
    const uint AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
    const uint AUDCLNT_STREAMFLAGS_EVENTCALLBACK = 0x00040000;
    const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x2;
    static volatile bool capturing = false;

    // ======== P/Invoke ========
    [DllImport("gdi32.dll")]
    static extern int D3DKMTSetProcessSchedulingPriorityClass(IntPtr hProcess, int priorityClass);
    [DllImport("gdi32.dll")]
    static extern int D3DKMTGetProcessSchedulingPriorityClass(IntPtr hProcess, out int priorityClass);
    [DllImport("winmm.dll")]
    static extern uint timeBeginPeriod(uint uPeriod);
    [DllImport("ole32.dll")]
    static extern int CoInitializeEx(IntPtr pvReserved, uint dwCoInit);
    [DllImport("ole32.dll")]
    static extern void CoUninitialize();
    [DllImport("ole32.dll")]
    static extern int CoCreateInstance(
        [MarshalAs(UnmanagedType.LPStruct)] Guid rclsid, IntPtr pUnkOuter, uint dwClsContext,
        [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IntPtr ppv);
    [DllImport("Mmdevapi.dll", PreserveSig = true)]
    static extern int ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
        IntPtr activationParams, IntPtr completionHandler, out IntPtr activationOperation);

    // ======== Structures ========
    [StructLayout(LayoutKind.Sequential)]
    struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    // ======== Managed COM Interfaces ========
    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr audioSessionGuid);
        [PreserveSig] int GetBufferSize(out uint numBufferFrames);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint numPaddingFrames);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closestMatch);
        [PreserveSig] int GetMixFormat(out IntPtr deviceFormat);
        [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr eventHandle);
        [PreserveSig] int GetService([MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IntPtr service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint numFramesAvailable, out uint flags, out ulong devicePosition, out ulong qpcPosition);
        [PreserveSig] int ReleaseBuffer(uint numFramesRead);
        [PreserveSig] int GetNextPacketSize(out uint numFramesInNextPacket);
    }

    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceCompletionHandler
    {
        void ActivateCompleted(IntPtr activateOperation);
    }

    [ComImport, Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAgileObject { }

    // ======== Completion Handler ========
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetActivateResultDelegate(IntPtr self, out int activateResult, out IntPtr activatedInterface);

    [ComVisible(true)]
    class ActivationHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public ManualResetEvent CompletionEvent = new ManualResetEvent(false);
        public IntPtr AudioClientPtr;
        public int HResult = unchecked((int)0x80004005);

        public void ActivateCompleted(IntPtr activateOperation)
        {
            try
            {
                IntPtr vt = Marshal.ReadIntPtr(activateOperation);
                var getResult = Marshal.GetDelegateForFunctionPointer<GetActivateResultDelegate>(Marshal.ReadIntPtr(vt, 3 * IntPtr.Size));
                int hr;
                IntPtr iface;
                int callHr = getResult(activateOperation, out hr, out iface);
                if (callHr == 0) { HResult = hr; AudioClientPtr = iface; }
                else { HResult = callHr; }
            }
            catch {}
            finally { CompletionEvent.Set(); }
        }
    }

    // ======== Vtable helpers (only for IMMDevice* which have no managed interface) ========
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetDefaultAudioEndpointDelegate(IntPtr self, int dataFlow, int role, out IntPtr device);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int ActivateDelegate(IntPtr self, [MarshalAs(UnmanagedType.LPStruct)] Guid iid, uint clsCtx, IntPtr p, out IntPtr iface);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetSessionEnumeratorDelegate(IntPtr self, out IntPtr enumerator);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetCountDelegate(IntPtr self, out int count);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetSessionDelegate(IntPtr self, int index, out IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetProcessIdDelegate(IntPtr self, out uint pid);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetStateDelegate(IntPtr self, out int state);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int QueryInterfaceDelegate(IntPtr self, ref Guid riid, out IntPtr ppv);

    static T V<T>(IntPtr obj, int index) where T : class
    {
        IntPtr vt = Marshal.ReadIntPtr(obj);
        return Marshal.GetDelegateForFunctionPointer<T>(Marshal.ReadIntPtr(vt, index * IntPtr.Size));
    }

    static IntPtr GetDefaultDevice()
    {
        IntPtr enumerator;
        CoCreateInstance(CLSID_MMDeviceEnumerator, IntPtr.Zero, 23, IID_IMMDeviceEnumerator, out enumerator);
        IntPtr device;
        V<GetDefaultAudioEndpointDelegate>(enumerator, 4)(enumerator, 0, 0, out device);
        Marshal.Release(enumerator);
        return device;
    }

    static IAudioClient ActivateAudioClientOnDevice(IntPtr device)
    {
        IntPtr ptr;
        V<ActivateDelegate>(device, 3)(device, IID_IAudioClient, 23, IntPtr.Zero, out ptr);
        return (IAudioClient)Marshal.GetObjectForIUnknown(ptr);
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int EnumAudioEndpointsDelegate(IntPtr self, int dataFlow, uint stateMask, out IntPtr devices);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int ItemDelegate(IntPtr self, uint index, out IntPtr device);

    // Every playback device in use: speakers, headphones, a monitor's HDMI sound, virtual cables
    static List<IntPtr> ActiveRenderDevices()
    {
        var devices = new List<IntPtr>();
        IntPtr enumerator;
        if (CoCreateInstance(CLSID_MMDeviceEnumerator, IntPtr.Zero, 23, IID_IMMDeviceEnumerator, out enumerator) != 0) return devices;
        IntPtr collection;
        if (V<EnumAudioEndpointsDelegate>(enumerator, 3)(enumerator, 0 /* eRender */, 1 /* DEVICE_STATE_ACTIVE */, out collection) == 0)
        {
            int count;
            V<GetCountDelegate>(collection, 3)(collection, out count);
            for (uint i = 0; i < count; i++)
            {
                IntPtr device;
                if (V<ItemDelegate>(collection, 4)(collection, i, out device) == 0) devices.Add(device);
            }
            Marshal.Release(collection);
        }
        Marshal.Release(enumerator);
        return devices;
    }

    // The programs with sound on one device (pid 0, Windows' own sounds, left out), and whether each is playing
    static void DeviceSessions(IntPtr device, Dictionary<uint, bool> found)
    {
        IntPtr sessionManager;
        if (V<ActivateDelegate>(device, 3)(device, IID_IAudioSessionManager2, 23, IntPtr.Zero, out sessionManager) != 0) return;
        IntPtr sessionEnum;
        if (V<GetSessionEnumeratorDelegate>(sessionManager, 5)(sessionManager, out sessionEnum) == 0)
        {
            int count;
            V<GetCountDelegate>(sessionEnum, 3)(sessionEnum, out count);
            Guid iid = IID_IAudioSessionControl2;
            for (int i = 0; i < count; i++)
            {
                IntPtr sc;
                if (V<GetSessionDelegate>(sessionEnum, 4)(sessionEnum, i, out sc) != 0) continue;
                IntPtr sc2;
                if (V<QueryInterfaceDelegate>(sc, 0)(sc, ref iid, out sc2) == 0)
                {
                    uint pid;
                    V<GetProcessIdDelegate>(sc2, 14)(sc2, out pid);
                    int state;
                    V<GetStateDelegate>(sc, 3)(sc, out state);
                    bool playing;
                    if (pid != 0) found[pid] = (found.TryGetValue(pid, out playing) && playing) || state == 1;
                    Marshal.Release(sc2);
                }
                Marshal.Release(sc);
            }
            Marshal.Release(sessionEnum);
        }
        Marshal.Release(sessionManager);
    }

    // The same over every playback device. Only the default one was looked at before, so a game sent to a
    // monitor's speakers or a second headset didn't show up, and "all of the PC but..." missed it.
    static Dictionary<uint, bool> AllSessions()
    {
        var found = new Dictionary<uint, bool>();
        foreach (IntPtr device in ActiveRenderDevices())
        {
            try { DeviceSessions(device, found); } catch {}
            Marshal.Release(device);
        }
        return found;
    }

    // ======== List Sessions ========
    static void ListAudioSessions()
    {
        CoInitializeEx(IntPtr.Zero, 0);
        try
        {
            var sessions = new List<string>();
            foreach (var s in AllSessions())
            {
                string name = "unknown";
                try { name = Process.GetProcessById((int)s.Key).ProcessName; } catch {}
                sessions.Add("{\"pid\":" + s.Key + ",\"name\":\"" + Esc(name) + "\",\"state\":\"" + (s.Value ? "active" : "inactive") + "\"}");
            }
            WriteJson("{\"sessions\":[" + string.Join(",", sessions) + "]}");
        }
        finally { CoUninitialize(); }
    }

    // What every process loopback asks for: 48 kHz stereo float. Windows converts what the programs play
    // into it, folding surround channels into the two. The default device's own format came as 8 channels
    // from a 7.1 headset, and the page kept only the front two of them (voices sit in the center channel).
    static IntPtr StereoFormat()
    {
        IntPtr f = Marshal.AllocHGlobal(18);
        Marshal.WriteInt16(f, 0, 3);          // WAVE_FORMAT_IEEE_FLOAT
        Marshal.WriteInt16(f, 2, 2);          // channels
        Marshal.WriteInt32(f, 4, 48000);      // samples per second
        Marshal.WriteInt32(f, 8, 48000 * 8);  // bytes per second
        Marshal.WriteInt16(f, 12, 8);         // block align
        Marshal.WriteInt16(f, 14, 32);        // bits per sample
        Marshal.WriteInt16(f, 16, 0);
        return f;
    }
    const uint CONVERT_FLAGS = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;

    // Programs that take other programs' sound and play it again on another device (mixers, voice and
    // speaker effects). Everything else on the PC already comes with its own sound, so theirs would be
    // heard twice, and through Krisp or NVIDIA Broadcast the call friends are in would come back to them.
    static readonly string[] RELAYS = { "voicemeeter", "steelseriessonar", "wavelink", "nvidia broadcast", "krisp", "fxsound", "boom3d" };
    static bool IsRelay(string exeName)
    {
        string n = (exeName ?? "").ToLowerInvariant();
        foreach (string r in RELAYS) if (n.StartsWith(r)) return true;
        return false;
    }

    static Dictionary<uint, PROCESSENTRY32W> ProcessTable()
    {
        var byPid = new Dictionary<uint, PROCESSENTRY32W>();
        IntPtr snap = CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
        var entry = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)) };
        if (Process32FirstW(snap, ref entry))
        {
            do { byPid[entry.th32ProcessID] = entry; } while (Process32NextW(snap, ref entry));
        }
        CloseHandle(snap);
        return byPid;
    }

    static List<uint> RelayPids()
    {
        var pids = new List<uint>();
        foreach (var p in ProcessTable().Values) if (IsRelay(p.szExeFile)) pids.Add(p.th32ProcessID);
        return pids;
    }

    // ======== All of the PC but some programs, on every playback device ========
    // The default device's loopback only hears what plays there: a game sent to a monitor's speakers or a
    // second headset, or a default device changed while live, came out silent (a friend with two
    // monitors). A process loopback that leaves out one program tree hears every program on every device.
    // With a relay running, or more than one program to leave out, each program is captured on its own and
    // mixed instead (see CaptureSystemExceptMany). Windows before 10 2004 has no process loopback: there
    // "everything" falls back to the default device's loopback.
    static void CaptureAllBut(uint[] roots, string mode, bool fallBackToDefaultDevice)
    {
        var leaveOut = new List<uint>(roots);
        leaveOut.AddRange(RelayPids());
        if (leaveOut.Count > 1) { CaptureSystemExceptMany(leaveOut.ToArray(), mode); return; }
        if (!CaptureProcessAudio(roots[0], true, mode, fallBackToDefaultDevice) && fallBackToDefaultDevice) CaptureSystemAudio();
    }

    // ======== System Audio Loopback ========
    static void CaptureSystemAudio()
    {
        CoInitializeEx(IntPtr.Zero, 0);
        try
        {
            IntPtr device = GetDefaultDevice();
            IAudioClient ac = ActivateAudioClientOnDevice(device);

            IntPtr formatPtr;
            ac.GetMixFormat(out formatPtr);
            var fmt = Marshal.PtrToStructure<WAVEFORMATEX>(formatPtr);

            AutoResetEvent evt;
            int hr = InitializeClient(ac, formatPtr, out evt);
            if (hr != 0) { WriteJson("{\"error\":\"Initialize loopback failed: 0x" + hr.ToString("X8") + "\"}"); return; }

            IntPtr ccPtr;
            ac.GetService(IID_IAudioCaptureClient, out ccPtr);
            var cc = (IAudioCaptureClient)Marshal.GetObjectForIUnknown(ccPtr);

            ac.Start();

            WriteJson("{\"started\":true,\"sampleRate\":" + fmt.nSamplesPerSec + ",\"channels\":" + fmt.nChannels + ",\"bitsPerSample\":" + fmt.wBitsPerSample + ",\"mode\":\"system\"}");

            CaptureLoop(cc, fmt, evt);
            ac.Stop();
            Marshal.Release(device);
        }
        finally { CoUninitialize(); }
    }

    // ======== Process Audio Loopback ========
    // exclude=false: only this process tree's sound. exclude=true: everything the PC plays except this
    // process tree ("all of the PC but Discord"), which Windows does in the same loopback mode.
    // quiet: a failure to start returns false without reporting it, for a caller with another way to try.
    static bool CaptureProcessAudio(uint targetPid, bool exclude, string mode = "process", bool quiet = false)
    {
        CoInitializeEx(IntPtr.Zero, 0);
        try
        {
            IntPtr formatPtr = StereoFormat();
            string error;
            AutoResetEvent evt;
            IAudioClient ac = OpenProcessLoopback(targetPid, exclude, formatPtr, out evt, out error);
            if (ac == null)
            {
                if (!quiet) WriteJson("{\"error\":\"Process loopback " + Esc(error) + "\"}");
                return false;
            }

            IntPtr ccPtr;
            ac.GetService(IID_IAudioCaptureClient, out ccPtr);
            var cc = (IAudioCaptureClient)Marshal.GetObjectForIUnknown(ccPtr);
            int hr = ac.Start();
            if (hr != 0)
            {
                if (!quiet) WriteJson("{\"error\":\"Process loopback start 0x" + hr.ToString("X8") + "\"}");
                return false;
            }

            WriteJson("{\"started\":true,\"sampleRate\":48000,\"channels\":2,\"bitsPerSample\":32,\"mode\":\"" + mode + "\",\"pid\":" + targetPid + "}");
            CaptureLoop(cc, Marshal.PtrToStructure<WAVEFORMATEX>(formatPtr), evt);
            ac.Stop();
            return true;
        }
        finally { CoUninitialize(); }
    }

    // The top process of the program whose window has this title (hidden windows count: a program in
    // the tray still has one). For programs that don't run under their own name, like an Electron app
    // started from its project (electron.exe).
    static void TitleRoot(string title)
    {
        uint found = 0;
        EnumWindows((hwnd, l) =>
        {
            int len = GetWindowTextLength(hwnd);
            if (len != title.Length) return true;
            var text = new System.Text.StringBuilder(len + 1);
            GetWindowTextW(hwnd, text, text.Capacity);
            if (!string.Equals(text.ToString(), title, StringComparison.OrdinalIgnoreCase)) return true;
            GetWindowThreadProcessId(hwnd, out found);
            return false;
        }, IntPtr.Zero);
        if (found != 0)
        {
            // Up to the first process of the same program (Electron's window lives in a child)
            var byPid = new Dictionary<uint, PROCESSENTRY32W>();
            IntPtr snap = CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
            var entry = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)) };
            if (Process32FirstW(snap, ref entry)) { do { byPid[entry.th32ProcessID] = entry; } while (Process32NextW(snap, ref entry)); }
            CloseHandle(snap);
            for (int i = 0; i < 16; i++)
            {
                PROCESSENTRY32W me, parent;
                if (!byPid.TryGetValue(found, out me) || !byPid.TryGetValue(me.th32ParentProcessID, out parent)) break;
                if (!string.Equals(me.szExeFile, parent.szExeFile, StringComparison.OrdinalIgnoreCase)) break;
                found = parent.th32ProcessID;
            }
        }
        WriteJson("{\"roots\":[" + (found != 0 ? found.ToString() : "") + "]}");
    }

    // ======== All of the PC but several programs ========
    // Windows leaves out only one process tree per loopback. To leave out more (Discord and FrogPad,
    // whose sounds friends already hear through the call), each program playing sound is captured on
    // its own (its process tree) and mixed here. Programs that start playing later join within a second.
    // Windows' own sounds (no process) aren't in it.
    class MixSource
    {
        public uint Pid;
        public volatile bool Alive = true;
        public readonly object Lock = new object();
        public float[] Ring;
        public int Start, Count;
        public bool Primed;

        public void Push(float[] src, int n)
        {
            lock (Lock)
            {
                for (int i = 0; i < n; i++)
                {
                    if (Count == Ring.Length) { Start = (Start + 1) % Ring.Length; Count--; }
                    Ring[(Start + Count) % Ring.Length] = src[i];
                    Count++;
                }
            }
        }
    }

    // Every program with sound on any playback device right now (pid 0, Windows' own sounds, left out)
    static List<uint> SessionPids()
    {
        return new List<uint>(AllSessions().Keys);
    }

    static Dictionary<uint, uint> ParentMap(Dictionary<uint, PROCESSENTRY32W> table)
    {
        var parents = new Dictionary<uint, uint>();
        foreach (var p in table.Values) parents[p.th32ProcessID] = p.th32ParentProcessID;
        return parents;
    }

    // a is b, or one of its ancestors
    static bool IsAncestorOrSelf(Dictionary<uint, uint> parents, uint a, uint b)
    {
        uint p = b;
        for (int i = 0; i < 64; i++)
        {
            if (p == a) return true;
            uint next;
            if (!parents.TryGetValue(p, out next) || next == p || next == 0) return false;
            p = next;
        }
        return false;
    }

    // A process loopback on one process tree (include) or on everything but it (exclude)
    static IAudioClient OpenProcessLoopback(uint pid, bool exclude, IntPtr formatPtr, out AutoResetEvent evt, out string error)
    {
        error = null;
        evt = null;
        IntPtr paramsPtr = Marshal.AllocHGlobal(12);
        IntPtr propVarPtr = Marshal.AllocHGlobal(24);
        try
        {
            Marshal.WriteInt32(paramsPtr, 0, 1);
            Marshal.WriteInt32(paramsPtr, 4, (int)pid);
            Marshal.WriteInt32(paramsPtr, 8, exclude ? 1 : 0);
            for (int i = 0; i < 24; i++) Marshal.WriteByte(propVarPtr, i, 0);
            Marshal.WriteInt16(propVarPtr, 0, 0x0041);
            Marshal.WriteInt32(propVarPtr, 8, 12);
            Marshal.WriteIntPtr(propVarPtr, 16, paramsPtr);
            var handler = new ActivationHandler();
            var pin = GCHandle.Alloc(handler);
            IntPtr handlerPtr = Marshal.GetComInterfaceForObject(handler, typeof(IActivateAudioInterfaceCompletionHandler));
            IntPtr asyncOp;
            int hr = ActivateAudioInterfaceAsync("VAD\\Process_Loopback", IID_IAudioClient, propVarPtr, handlerPtr, out asyncOp);
            bool done = hr == 0 && handler.CompletionEvent.WaitOne(10000);
            Marshal.Release(handlerPtr);
            pin.Free();
            if (!done || handler.HResult != 0 || handler.AudioClientPtr == IntPtr.Zero) { error = "activation 0x" + (hr != 0 ? hr : handler.HResult).ToString("X8"); return null; }
            Guid iidAC = IID_IAudioClient;
            IntPtr acPtr;
            hr = Marshal.QueryInterface(handler.AudioClientPtr, ref iidAC, out acPtr);
            Marshal.Release(handler.AudioClientPtr);
            if (hr != 0) { error = "QI 0x" + hr.ToString("X8"); return null; }
            var ac = (IAudioClient)Marshal.GetObjectForIUnknown(acPtr);
            Marshal.Release(acPtr);
            hr = InitializeClient(ac, formatPtr, out evt, CONVERT_FLAGS);
            if (hr != 0) { error = "init 0x" + hr.ToString("X8"); return null; }
            return ac;
        }
        finally
        {
            Marshal.FreeHGlobal(paramsPtr);
            Marshal.FreeHGlobal(propVarPtr);
        }
    }

    static void RunMixSource(MixSource src, IntPtr formatPtr, int channels)
    {
        CoInitializeEx(IntPtr.Zero, 0);
        try
        {
            string error;
            AutoResetEvent ignored;
            IAudioClient ac = OpenProcessLoopback(src.Pid, false, formatPtr, out ignored, out error);
            if (ac == null) { src.Alive = false; return; }
            IntPtr ccPtr;
            ac.GetService(IID_IAudioCaptureClient, out ccPtr);
            var cc = (IAudioCaptureClient)Marshal.GetObjectForIUnknown(ccPtr);
            ac.Start();
            float[] tmp = new float[4096];
            while (capturing && src.Alive)
            {
                Thread.Sleep(5);
                uint packet;
                if (cc.GetNextPacketSize(out packet) != 0) break;
                while (packet > 0 && capturing)
                {
                    IntPtr data; uint frames, flags; ulong dp, qp;
                    if (cc.GetBuffer(out data, out frames, out flags, out dp, out qp) != 0) { packet = 0; break; }
                    int n = (int)frames * channels;
                    if (tmp.Length < n) tmp = new float[n];
                    if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0) Array.Clear(tmp, 0, n);
                    else Marshal.Copy(data, tmp, 0, n);
                    src.Push(tmp, n);
                    cc.ReleaseBuffer(frames);
                    if (cc.GetNextPacketSize(out packet) != 0) { src.Alive = false; break; }
                }
            }
            ac.Stop();
        }
        catch {}
        finally
        {
            src.Alive = false;
            CoUninitialize();
        }
    }

    static void CaptureSystemExceptMany(uint[] roots, string mode = "system-except")
    {
        CoInitializeEx(IntPtr.Zero, 0);
        try
        {
            IntPtr formatPtr = StereoFormat();
            const int rate = 48000, ch = 2;

            capturing = true;
            timeBeginPeriod(1);
            WriteJson("{\"started\":true,\"sampleRate\":" + rate + ",\"channels\":" + ch + ",\"bitsPerSample\":32,\"mode\":\"" + mode + "\",\"excluded\":" + roots.Length + "}");

            var sources = new List<MixSource>();
            var binaryOut = Console.OpenStandardOutput();
            // A cushion per program so tiny clock differences between the devices don't crackle
            int cushion = rate / 1000 * 30 * ch;
            float[] mix = new float[rate / 10 * ch];
            byte[] outBuf = new byte[4 + mix.Length * 4];
            var clock = Stopwatch.StartNew();
            long emitted = 0;
            long nextScan = 0;

            while (capturing)
            {
                long nowMs = clock.ElapsedMilliseconds;
                if (nowMs >= nextScan)
                {
                    nextScan = nowMs + 1000;
                    sources.RemoveAll(s => !s.Alive);
                    try
                    {
                        var table = ProcessTable();
                        var parents = ParentMap(table);
                        foreach (uint pid in SessionPids())
                        {
                            // Left out: the excluded programs and anything running under them...
                            PROCESSENTRY32W entry;
                            bool excluded = table.TryGetValue(pid, out entry) && IsRelay(entry.szExeFile);
                            if (!excluded) foreach (uint r in roots) if (IsAncestorOrSelf(parents, r, pid)) { excluded = true; break; }
                            // ...and anything with one of them under it, since a tree is captured whole
                            if (!excluded) foreach (uint r in roots) if (IsAncestorOrSelf(parents, pid, r)) { excluded = true; break; }
                            if (excluded) continue;
                            // Already heard through another program's tree (or the other way round)
                            bool covered = false;
                            foreach (var s in sources) if (IsAncestorOrSelf(parents, s.Pid, pid) || IsAncestorOrSelf(parents, pid, s.Pid)) { covered = true; break; }
                            if (covered) continue;
                            var src = new MixSource { Pid = pid, Ring = new float[rate / 2 * ch] };
                            sources.Add(src);
                            var t = new Thread(() => RunMixSource(src, formatPtr, ch));
                            t.IsBackground = true;
                            t.Start();
                        }
                    }
                    catch {}
                }

                Thread.Sleep(5);
                long due = clock.ElapsedTicks * rate / Stopwatch.Frequency - emitted;
                if (due < rate / 200) continue;
                // Fell far behind (the PC froze for a moment): skip ahead instead of catching up in a burst
                if (due > rate / 10) { emitted += due - rate / 100; due = rate / 100; }
                int n = (int)due * ch;
                Array.Clear(mix, 0, n);
                foreach (var s in sources)
                {
                    lock (s.Lock)
                    {
                        if (!s.Primed) { if (s.Count < cushion) continue; s.Primed = true; }
                        int take = Math.Min(n, s.Count);
                        for (int i = 0; i < take; i++) mix[i] += s.Ring[(s.Start + i) % s.Ring.Length];
                        s.Start = (s.Start + take) % s.Ring.Length;
                        s.Count -= take;
                        if (s.Count == 0) s.Primed = false;
                        // Too much waiting (its clock runs a little fast): drop the excess, keep the cushion
                        if (s.Count > cushion * 4) { int drop = s.Count - cushion; s.Start = (s.Start + drop) % s.Ring.Length; s.Count -= drop; }
                    }
                }
                int bytes = n * 4;
                outBuf[0] = (byte)bytes; outBuf[1] = (byte)(bytes >> 8); outBuf[2] = (byte)(bytes >> 16); outBuf[3] = (byte)(bytes >> 24);
                for (int i = 0; i < n; i++) { float v = mix[i]; mix[i] = v > 1f ? 1f : (v < -1f ? -1f : v); }
                Buffer.BlockCopy(mix, 0, outBuf, 4, bytes);
                try { binaryOut.Write(outBuf, 0, 4 + bytes); } catch { capturing = false; }
                emitted += due;
            }
            foreach (var s in sources) s.Alive = false;
        }
        finally { CoUninitialize(); }
    }

    // Event-driven when supported; falls back to polling if the event flag is rejected
    static int InitializeClient(IAudioClient ac, IntPtr formatPtr, out AutoResetEvent evt, uint extraFlags = 0)
    {
        evt = null;
        int hr = ac.Initialize(0, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | extraFlags, 200000, 0, formatPtr, IntPtr.Zero);
        if (hr == 0)
        {
            var e = new AutoResetEvent(false);
            if (ac.SetEventHandle(e.SafeWaitHandle.DangerousGetHandle()) == 0) evt = e;
            return 0;
        }
        return ac.Initialize(0, AUDCLNT_STREAMFLAGS_LOOPBACK | extraFlags, 200000, 0, formatPtr, IntPtr.Zero);
    }

    // ======== Capture Loop ========
    static void CaptureLoop(IAudioCaptureClient cc, WAVEFORMATEX fmt, AutoResetEvent evt)
    {
        capturing = true;
        timeBeginPeriod(1);
        var binaryOut = Console.OpenStandardOutput();
        byte[] buf = new byte[4 + 4096];

        while (capturing)
        {
            // Timeout keeps the loop alive even if the device never signals the event
            if (evt != null) evt.WaitOne(10); else Thread.Sleep(2);

            uint packetSize;
            if (cc.GetNextPacketSize(out packetSize) != 0) break;

            while (packetSize > 0 && capturing)
            {
                IntPtr data; uint numFrames, flags; ulong dp, qp;
                int hr = cc.GetBuffer(out data, out numFrames, out flags, out dp, out qp);
                if (hr != 0) break;

                int bytes = (int)(numFrames * fmt.nBlockAlign);
                if (bytes > 0)
                {
                    if (buf.Length < 4 + bytes) buf = new byte[4 + bytes];
                    buf[0] = (byte)bytes; buf[1] = (byte)(bytes >> 8);
                    buf[2] = (byte)(bytes >> 16); buf[3] = (byte)(bytes >> 24);
                    if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0) Array.Clear(buf, 4, bytes);
                    else Marshal.Copy(data, buf, 4, bytes);
                    try { binaryOut.Write(buf, 0, 4 + bytes); }
                    catch { capturing = false; }
                }

                cc.ReleaseBuffer(numFrames);
                if (cc.GetNextPacketSize(out packetSize) != 0) { capturing = false; break; }
            }
        }
    }

    // Same approach as OBS: a full-screen game otherwise starves capture/encode of GPU time
    static void SetGpuPriority(string[] args)
    {
        int cls = int.Parse(args[args.Length - 1]);
        var results = new List<string>();
        for (int i = 1; i < args.Length - 1; i++)
        {
            int pid = int.Parse(args[i]);
            try
            {
                using (var p = Process.GetProcessById(pid))
                {
                    int status = D3DKMTSetProcessSchedulingPriorityClass(p.Handle, cls);
                    int now;
                    D3DKMTGetProcessSchedulingPriorityClass(p.Handle, out now);
                    results.Add("{\"pid\":" + pid + ",\"status\":" + status + ",\"class\":" + now + "}");
                }
            }
            catch (Exception ex)
            {
                results.Add("{\"pid\":" + pid + ",\"error\":\"" + Esc(ex.Message) + "\"}");
            }
        }
        WriteJson("{\"gpuPriority\":[" + string.Join(",", results) + "]}");
    }

    delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hwnd);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, System.Text.StringBuilder text, int max);

    // Windows someone could pick, the same way Chromium lists them: visible, titled, not cloaked (other virtual desktops,
    // suspended UWP). Used to notice that one opened, closed, was minimized or came back (an "m" after the id while
    // minimized); asking Electron for its source list takes ~400 ms of the main process, this takes a few.
    // Chromium leaves minimized windows out of its list, so those also come with their title and program.
    static void ListWindows()
    {
        const int DWMWA_CLOAKED = 14;
        var ids = new List<string>();
        var minimized = new List<string>();
        EnumWindows((hwnd, l) =>
        {
            if (IsWindowVisible(hwnd) && GetWindowTextLength(hwnd) > 0)
            {
                int cloaked;
                if (DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, 4) != 0 || cloaked == 0)
                {
                    string id = hwnd.ToInt64().ToString();
                    if (IsIconic(hwnd))
                    {
                        var title = new System.Text.StringBuilder(GetWindowTextLength(hwnd) + 1);
                        GetWindowTextW(hwnd, title, title.Capacity);
                        uint pid;
                        GetWindowThreadProcessId(hwnd, out pid);
                        minimized.Add("{\"id\":" + id + ",\"pid\":" + pid + ",\"title\":\"" + Esc(title.ToString()) + "\"}");
                        id += "m";
                    }
                    ids.Add("\"" + id + "\"");
                }
            }
            return true;
        }, IntPtr.Zero);
        WriteJson("{\"windows\":[" + string.Join(",", ids) + "],\"minimized\":[" + string.Join(",", minimized) + "]}");
    }

    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W entry);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32W
    {
        public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID;
        public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase; public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }

    // Which program a window belongs to, so the app can pre-pick that program's sound. Games and
    // browsers often play audio from a helper process, so the owner's descendants come along too.
    static void WindowOwner(string hwndText)
    {
        uint pid;
        GetWindowThreadProcessId(new IntPtr(long.Parse(hwndText)), out pid);
        if (pid == 0) { WriteJson("{\"error\":\"window not found\"}"); return; }
        string name = "";
        try { name = Process.GetProcessById((int)pid).ProcessName; } catch {}

        var children = new Dictionary<uint, List<uint>>();
        IntPtr snap = CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
        var entry = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)) };
        if (Process32FirstW(snap, ref entry))
        {
            do
            {
                List<uint> list;
                if (!children.TryGetValue(entry.th32ParentProcessID, out list)) children[entry.th32ParentProcessID] = list = new List<uint>();
                list.Add(entry.th32ProcessID);
            } while (Process32NextW(snap, ref entry));
        }
        CloseHandle(snap);

        var descendants = new List<uint>();
        var queue = new Queue<uint>(new[] { pid });
        while (queue.Count > 0 && descendants.Count < 200)
        {
            List<uint> kids;
            if (!children.TryGetValue(queue.Dequeue(), out kids)) continue;
            foreach (var k in kids) { if (k != pid && !descendants.Contains(k)) { descendants.Add(k); queue.Enqueue(k); } }
        }
        WriteJson("{\"pid\":" + pid + ",\"name\":\"" + Esc(name) + "\",\"descendants\":[" + string.Join(",", descendants) + "]}");
    }

    // The top process of a program that runs as several (Discord: Discord.exe and its helpers, all named
    // the same): the one whose parent isn't the same program. Excluding its tree takes them all.
    static void ProcessRoot(string exeName)
    {
        var byPid = new Dictionary<uint, PROCESSENTRY32W>();
        IntPtr snap = CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
        var entry = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)) };
        if (Process32FirstW(snap, ref entry))
        {
            do { byPid[entry.th32ProcessID] = entry; } while (Process32NextW(snap, ref entry));
        }
        CloseHandle(snap);
        var roots = new List<uint>();
        foreach (var p in byPid.Values)
        {
            if (!string.Equals(p.szExeFile, exeName, StringComparison.OrdinalIgnoreCase)) continue;
            PROCESSENTRY32W parent;
            bool parentSame = byPid.TryGetValue(p.th32ParentProcessID, out parent) && string.Equals(parent.szExeFile, exeName, StringComparison.OrdinalIgnoreCase);
            if (!parentSame) roots.Add(p.th32ProcessID);
        }
        WriteJson("{\"roots\":[" + string.Join(",", roots) + "]}");
    }

    // ======== Foreground watcher ========
    // While a whole screen is shared, the app names the game for viewers from the window in front. This
    // reports every change of that window as a JSON line, from system events: nothing is polled.
    delegate void WinEventDelegate(IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmod, WinEventDelegate callback, uint idProcess, uint idThread, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern int GetMessageW(out MSG msg, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessageW(ref MSG msg);
    [DllImport("user32.dll")] static extern bool PostThreadMessageW(uint thread, uint msg, IntPtr w, IntPtr l);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int x, y; }
    const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
    // Kept in a field: the system calls it from native code, so the GC must not collect it
    static WinEventDelegate foregroundCallback;

    static void ReportForeground(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return;
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        string exe = "";
        try { exe = Process.GetProcessById((int)pid).ProcessName; } catch {}
        RECT r;
        GetWindowRect(hwnd, out r);
        WriteJson("{\"hwnd\":" + hwnd.ToInt64() + ",\"pid\":" + pid + ",\"exe\":\"" + Esc(exe) + "\",\"x\":" + r.Left + ",\"y\":" + r.Top
            + ",\"w\":" + (r.Right - r.Left) + ",\"h\":" + (r.Bottom - r.Top) + "}");
    }

    static void WatchForeground()
    {
        uint loopThread = GetCurrentThreadId();
        foregroundCallback = (hook, type, hwnd, idObject, idChild, thread, time) => ReportForeground(hwnd);
        // Out of context: the callback runs on this thread's message loop, nothing is injected anywhere
        IntPtr hookForeground = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, foregroundCallback, 0, 0, 0);
        ReportForeground(GetForegroundWindow());
        // "stop" on stdin (or the app closing it) ends the loop
        var stdin = new Thread(() =>
        {
            try { while (true) { string l = Console.In.ReadLine(); if (l == null || l.Trim() == "stop") break; } } catch {}
            PostThreadMessageW(loopThread, 0x0012 /* WM_QUIT */, IntPtr.Zero, IntPtr.Zero);
        });
        stdin.IsBackground = true;
        stdin.Start();
        MSG msg;
        while (GetMessageW(out msg, IntPtr.Zero, 0, 0) > 0) { TranslateMessage(ref msg); DispatchMessageW(ref msg); }
        UnhookWinEvent(hookForeground);
    }

    static void WriteJson(string json) { Console.Error.WriteLine(json); Console.Error.Flush(); }
    // Control characters and anything outside ASCII as \u escapes: the JSON stays valid and intact whatever
    // code page the console uses (window titles carry accents and emoji)
    static string Esc(string s)
    {
        var sb = new System.Text.StringBuilder(s.Length + 8);
        foreach (char c in s)
        {
            if (c == '\\') sb.Append("\\\\");
            else if (c == '"') sb.Append("\\\"");
            else if (c < 0x20 || c > 0x7E) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.ToString();
    }

    // ======== Whole-screen capture on the GPU ========
    // Chromium captures a whole screen with Desktop Duplication too, but copies every frame to memory and
    // limits itself to half a core: ~32 fps on Windows before 11 24H2. Here each new picture of the screen is
    // copied on the GPU into one of a few shared textures, which the app's main process imports (Electron's
    // sharedTexture) and hands to the page as video frames: nothing leaves the GPU. The mouse isn't in the
    // picture (Desktop Duplication keeps it apart), and windows excluded from capture stay out.
    //   screen-capture <left> <top> <fps> <app pid> <GPU vendor id> <GPU device id> [pattern]
    // The screen is the one whose top-left corner (physical pixels) is <left>,<top>. Its GPU must be the
    // one Chromium draws with (vendor and device id, 0 0 to skip the check): another GPU's textures can't
    // be opened there. "pattern" draws a moving orange card instead, for automated tests that must never
    // take the real screen. Lines on stdout: {"ready":...} with the handles (valid in the app's process),
    // then "f <slot> <timestamp in us>" per frame, and {"error":...} if it has to stop on its own.
    // stdin: "free <slot>" once the app is done with a frame, "fps <n>", "stop" (or closing it).
    static class ScreenCapture
    {
        [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1([MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IntPtr factory);
        [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int driverType, IntPtr software, uint flags, IntPtr levels, uint numLevels, uint sdkVersion, out IntPtr device, out int level, out IntPtr context);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr srcProcess, IntPtr src, IntPtr dstProcess, out IntPtr dst, uint access, bool inherit, uint options);
        [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int QIFn(IntPtr self, ref Guid iid, out IntPtr obj);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate uint ReleaseFn(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int IndexFn(IntPtr self, uint index, out IntPtr obj);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int DescFn(IntPtr self, IntPtr desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void DescVoidFn(IntPtr self, IntPtr desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int DuplicateOutputFn(IntPtr self, IntPtr device, out IntPtr duplication);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int AcquireFn(IntPtr self, uint timeoutMs, IntPtr info, out IntPtr resource);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ReleaseFrameFn(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateFn(IntPtr self, IntPtr desc, IntPtr init, out IntPtr obj);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateViewFn(IntPtr self, IntPtr resource, IntPtr desc, out IntPtr view);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateQueryFn(IntPtr self, IntPtr desc, out IntPtr query);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SharedHandleFn(IntPtr self, IntPtr attributes, uint access, IntPtr name, out IntPtr handle);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void CopyFn(IntPtr self, IntPtr dst, IntPtr src);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void ClearFn(IntPtr self, IntPtr view, float[] color);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void AsyncFn(IntPtr self, IntPtr async);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetDataFn(IntPtr self, IntPtr async, IntPtr data, uint size, uint flags);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void FlushFn(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int EnqueueSetEventFn(IntPtr self, IntPtr evt);

        static T Fn<T>(IntPtr obj, int slot) where T : class
        {
            return Marshal.GetDelegateForFunctionPointer<T>(Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj), slot * IntPtr.Size));
        }
        static void Rel(IntPtr p) { if (p != IntPtr.Zero) Fn<ReleaseFn>(p, 2)(p); }
        static IntPtr QI(IntPtr p, Guid iid) { IntPtr o; return Fn<QIFn>(p, 0)(p, ref iid, out o) == 0 ? o : IntPtr.Zero; }

        static readonly Guid IID_IDXGIFactory1 = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        static readonly Guid IID_IDXGIOutput1 = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
        static readonly Guid IID_IDXGIResource1 = new Guid("30961379-4609-4a41-998e-54fe567ee0c1");
        static readonly Guid IID_ID3D11Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
        static readonly Guid IID_IDXGIDevice2 = new Guid("05008617-fbfd-4051-a790-144884b4f6a9");
        const int WAIT_TIMEOUT = unchecked((int)0x887A0027), ACCESS_LOST = unchecked((int)0x887A0026);
        const int SLOTS = 6;

        static readonly object gate = new object();
        static readonly bool[] busy = new bool[SLOTS];
        static int nextSlot;
        static volatile bool running = true;
        static volatile int fps = 60;
        static readonly ManualResetEvent stopAsked = new ManualResetEvent(false);
        static StreamWriter output;
        static long acquired, delivered, early, noSlot, lost, repeated, waitUsTotal;
        // Pacing: the timestamp the next frame gets, and the last frame sent
        static long due;
        static int lastSlot = -1;
        static long lastEmitUs;

        static void Say(string line) { lock (output) output.WriteLine(line); }
        static long NowUs() { return Stopwatch.GetTimestamp() * 1000000 / Stopwatch.Frequency; }

        static void Emit(int slot)
        {
            long interval = 1000000 / fps;
            long now = NowUs();
            if (due == 0) due = now;
            // Timestamps at least a frame apart, so the app's fps limit keeps every frame sent
            long ts = due;
            due = Math.Max(due + interval, now + interval / 2);
            delivered++;
            lastSlot = slot;
            lastEmitUs = now;
            Say("f " + slot + " " + ts);
        }

        // A still screen sends no new pictures: the last one goes again once a second, so someone who joins
        // (or a viewer asking for a full picture) gets one. Its texture still holds it: slots are reused in turn.
        static void RepeatIfStill()
        {
            if (lastSlot < 0 || NowUs() - lastEmitUs < 1000000) return;
            lock (gate)
            {
                if (busy[lastSlot]) return;
                busy[lastSlot] = true;
            }
            repeated++;
            Emit(lastSlot);
        }

        static int TakeSlot()
        {
            lock (gate)
            {
                for (int k = 0; k < SLOTS; k++)
                {
                    int s = (nextSlot + k) % SLOTS;
                    if (!busy[s]) { busy[s] = true; nextSlot = (s + 1) % SLOTS; return s; }
                }
            }
            return -1;
        }

        static void ReadCommands()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    line = line.Trim();
                    int n;
                    if (line.StartsWith("free ") && int.TryParse(line.Substring(5), out n) && n >= 0 && n < SLOTS) { lock (gate) busy[n] = false; }
                    else if (line.StartsWith("fps ") && int.TryParse(line.Substring(4), out n)) fps = Math.Max(1, Math.Min(120, n));
                    else if (line == "stop") break;
                }
            }
            catch {}
            running = false;
            stopAsked.Set();
        }

        public static void Run(string[] args)
        {
            output = new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true };
            var thread = new Thread(ReadCommands);
            thread.IsBackground = true;
            thread.Start();
            IntPtr appProcess = IntPtr.Zero;
            var appHandles = new List<IntPtr>();
            string error;
            try
            {
                fps = Math.Max(1, Math.Min(120, int.Parse(args[3])));
                error = Capture(int.Parse(args[1]), int.Parse(args[2]), uint.Parse(args[4]), uint.Parse(args[5]), uint.Parse(args[6]),
                    args.Length > 7 && args[7] == "pattern", ref appProcess, appHandles);
            }
            catch (Exception ex) { error = ex.GetType().Name + ": " + ex.Message; }
            if (error != null)
            {
                Say("{\"error\":\"" + Esc(error) + "\"}");
                // The app stops taking frames when it reads that and answers "stop": only then are its copies closed
                stopAsked.WaitOne(5000);
            }
            if (appProcess != IntPtr.Zero)
            {
                foreach (IntPtr h in appHandles) { IntPtr ignored; DuplicateHandle(appProcess, h, IntPtr.Zero, out ignored, 0, false, 1 /* DUPLICATE_CLOSE_SOURCE */); }
                CloseHandle(appProcess);
            }
            Say("{\"stats\":true,\"acquired\":" + acquired + ",\"delivered\":" + delivered + ",\"early\":" + early + ",\"noSlot\":" + noSlot +
                ",\"lost\":" + lost + ",\"repeated\":" + repeated + ",\"waitAvgUs\":" + (delivered > 0 ? waitUsTotal / delivered : 0) + "}");
        }

        // Returns why it stopped on its own, or null when it was asked to stop
        static string Capture(int left, int top, uint appPid, uint wantVendor, uint wantDevice, bool pattern, ref IntPtr appProcess, List<IntPtr> appHandles)
        {
            // Physical pixels, the same as the app's display origin
            try { SetProcessDpiAwarenessContext(new IntPtr(-4) /* PER_MONITOR_AWARE_V2 */); } catch {}
            IntPtr factory;
            int hr = CreateDXGIFactory1(IID_IDXGIFactory1, out factory);
            if (hr != 0) return "factory 0x" + hr.ToString("X8");

            IntPtr adapter = IntPtr.Zero, output1 = IntPtr.Zero, first = IntPtr.Zero;
            IntPtr adapterDesc = Marshal.AllocHGlobal(320), outputDesc = Marshal.AllocHGlobal(96);
            uint vendor = 0, device = 0, firstVendor = 0, firstDevice = 0;
            string outputName = "";
            for (uint a = 0; adapter == IntPtr.Zero; a++)
            {
                IntPtr ad;
                if (Fn<IndexFn>(factory, 12)(factory, a, out ad) != 0) break; // EnumAdapters1
                Fn<DescFn>(ad, 10)(ad, adapterDesc); // GetDesc1: VendorId at 256, DeviceId at 260
                uint v = (uint)Marshal.ReadInt32(adapterDesc, 256), d = (uint)Marshal.ReadInt32(adapterDesc, 260);
                if (pattern)
                {
                    // The GPU Chromium draws with, else the first one
                    if (v == wantVendor && d == wantDevice) { adapter = ad; vendor = v; device = d; break; }
                    if (first == IntPtr.Zero) { first = ad; firstVendor = v; firstDevice = d; } else Rel(ad);
                    continue;
                }
                for (uint o = 0; ; o++)
                {
                    IntPtr op;
                    if (Fn<IndexFn>(ad, 7)(ad, o, out op) != 0) break; // EnumOutputs
                    Fn<DescFn>(op, 7)(op, outputDesc);
                    bool attached = Marshal.ReadInt32(outputDesc, 80) != 0;
                    if (attached && Marshal.ReadInt32(outputDesc, 64) == left && Marshal.ReadInt32(outputDesc, 68) == top)
                    {
                        output1 = QI(op, IID_IDXGIOutput1);
                        outputName = Marshal.PtrToStringUni(outputDesc) ?? "";
                        adapter = ad; vendor = v; device = d;
                        Rel(op);
                        break;
                    }
                    Rel(op);
                }
                if (adapter != ad) Rel(ad);
            }
            if (pattern && adapter == IntPtr.Zero) { adapter = first; vendor = firstVendor; device = firstDevice; first = IntPtr.Zero; }
            Rel(first);
            if (adapter == IntPtr.Zero) return pattern ? "no GPU" : "no screen at " + left + "," + top;
            if (!pattern && output1 == IntPtr.Zero) return "no IDXGIOutput1";
            // Chromium draws with another GPU (a laptop's screen on its integrated GPU, the game on the other)
            if (!pattern && wantVendor != 0 && (vendor != wantVendor || device != wantDevice)) return "other GPU";

            IntPtr dev, ctx;
            int level;
            hr = D3D11CreateDevice(adapter, 0 /* UNKNOWN: this adapter */, IntPtr.Zero, 0x20 /* BGRA_SUPPORT */, IntPtr.Zero, 0, 7, out dev, out level, out ctx);
            if (hr != 0) return "device 0x" + hr.ToString("X8");

            int width = 1280, height = 720;
            IntPtr dupl = IntPtr.Zero;
            IntPtr duplDesc = Marshal.AllocHGlobal(36);
            if (!pattern)
            {
                hr = Fn<DuplicateOutputFn>(output1, 22)(output1, dev, out dupl);
                if (hr != 0) return "duplicate 0x" + hr.ToString("X8");
                Fn<DescVoidFn>(dupl, 7)(dupl, duplDesc);
                width = Marshal.ReadInt32(duplDesc, 0); height = Marshal.ReadInt32(duplDesc, 4);
                int format = Marshal.ReadInt32(duplDesc, 16), rotation = Marshal.ReadInt32(duplDesc, 28), inMemory = Marshal.ReadInt32(duplDesc, 32);
                if (rotation > 1) return "rotated screen";
                if (format != 87 /* B8G8R8A8_UNORM */) return "format " + format;
                if (inMemory != 0) return "picture in system memory";
            }

            // The shared textures, their handles put straight into the app's process
            appProcess = OpenProcess(0x40 /* PROCESS_DUP_HANDLE */, false, appPid);
            if (appProcess == IntPtr.Zero) return "open app process " + Marshal.GetLastWin32Error();
            IntPtr texDesc = Marshal.AllocHGlobal(44);
            Marshal.Copy(new[] { width, height, 1, 1, 87, 1, 0, 0 /* DEFAULT */, 0x28 /* SHADER_RESOURCE | RENDER_TARGET */, 0, 0x2 | 0x800 /* SHARED | SHARED_NTHANDLE */ }, 0, texDesc, 11);
            var tex = new IntPtr[SLOTS];
            var views = new IntPtr[SLOTS];
            for (int i = 0; i < SLOTS; i++)
            {
                hr = Fn<CreateFn>(dev, 5)(dev, texDesc, IntPtr.Zero, out tex[i]); // CreateTexture2D
                if (hr != 0) return "texture 0x" + hr.ToString("X8");
                IntPtr res1 = QI(tex[i], IID_IDXGIResource1);
                if (res1 == IntPtr.Zero) return "no IDXGIResource1";
                IntPtr own;
                hr = Fn<SharedHandleFn>(res1, 13)(res1, IntPtr.Zero, 0x80000001 /* READ | WRITE */, IntPtr.Zero, out own);
                Rel(res1);
                if (hr != 0) return "shared handle 0x" + hr.ToString("X8");
                IntPtr theirs;
                bool ok = DuplicateHandle(GetCurrentProcess(), own, appProcess, out theirs, 0, false, 2 /* SAME_ACCESS */);
                int err = Marshal.GetLastWin32Error();
                CloseHandle(own);
                if (!ok) return "handle to app " + err;
                appHandles.Add(theirs);
                if (pattern && Fn<CreateViewFn>(dev, 9)(dev, tex[i], IntPtr.Zero, out views[i]) != 0) return "render target";
            }

            // The GPU sets this event once a copy is done (IDXGIDevice2::EnqueueSetEvent): waiting costs no CPU
            IntPtr dxgiDevice2 = QI(dev, IID_IDXGIDevice2);
            var enqueueSetEvent = dxgiDevice2 != IntPtr.Zero ? Fn<EnqueueSetEventFn>(dxgiDevice2, 16) : null;
            var done = new AutoResetEvent(false);
            IntPtr doneHandle = done.SafeWaitHandle.DangerousGetHandle();
            IntPtr queryDesc = Marshal.AllocHGlobal(8);
            Marshal.WriteInt64(queryDesc, 0, 0); // D3D11_QUERY_EVENT
            IntPtr query;
            Fn<CreateQueryFn>(dev, 24)(dev, queryDesc, out query);
            var end = Fn<AsyncFn>(ctx, 28);
            var getData = Fn<GetDataFn>(ctx, 29);
            var copy = Fn<CopyFn>(ctx, 47);
            var clear = Fn<ClearFn>(ctx, 50);
            var flush = Fn<FlushFn>(ctx, 111);
            Action waitGpu = () =>
            {
                long t0 = NowUs();
                if (enqueueSetEvent != null && enqueueSetEvent(dxgiDevice2, doneHandle) == 0) done.WaitOne(200);
                else
                {
                    end(ctx, query);
                    flush(ctx);
                    while (getData(ctx, query, IntPtr.Zero, 0, 0) == 1 && NowUs() - t0 < 200000) Thread.Sleep(1);
                }
                waitUsTotal += NowUs() - t0;
            };

            var handleList = new List<string>();
            foreach (IntPtr h in appHandles) handleList.Add(h.ToInt64().ToString());
            Say("{\"ready\":true,\"width\":" + width + ",\"height\":" + height + ",\"vendorId\":" + vendor + ",\"deviceId\":" + device +
                ",\"output\":\"" + Esc(outputName) + "\",\"pattern\":" + (pattern ? "true" : "false") + ",\"handles\":[" + string.Join(",", handleList) + "]}");

            timeBeginPeriod(1);
            IntPtr info = Marshal.AllocHGlobal(48);
            bool held = false;
            // The first picture after (re)starting the duplication goes out whether or not it changed
            bool fresh = true;
            var acquire = dupl != IntPtr.Zero ? Fn<AcquireFn>(dupl, 8) : null;
            var releaseFrame = dupl != IntPtr.Zero ? Fn<ReleaseFrameFn>(dupl, 14) : null;
            while (running)
            {
                long interval = 1000000 / fps, slack = interval * 15 / 100;
                IntPtr desktop = IntPtr.Zero;
                if (pattern)
                {
                    if (due != 0 && NowUs() < due - slack) { Thread.Sleep(1); continue; }
                }
                else
                {
                    if (held) { releaseFrame(dupl); held = false; }
                    IntPtr resource;
                    hr = acquire(dupl, 100, info, out resource);
                    if (hr == WAIT_TIMEOUT) { RepeatIfStill(); continue; }
                    if (hr == ACCESS_LOST)
                    {
                        // A resolution change, a UAC prompt, a game switching to fullscreen: duplicate again
                        lost++;
                        Rel(dupl);
                        dupl = IntPtr.Zero;
                        long giveUp = NowUs() + 20000000;
                        while (running && dupl == IntPtr.Zero && NowUs() < giveUp)
                        {
                            Thread.Sleep(100);
                            if (Fn<DuplicateOutputFn>(output1, 22)(output1, dev, out dupl) != 0) dupl = IntPtr.Zero;
                        }
                        if (!running) return null;
                        if (dupl == IntPtr.Zero) return "screen lost";
                        Fn<DescVoidFn>(dupl, 7)(dupl, duplDesc);
                        // A new size needs new textures: the app starts over with a new capture
                        if (Marshal.ReadInt32(duplDesc, 0) != width || Marshal.ReadInt32(duplDesc, 4) != height) return "size changed";
                        acquire = Fn<AcquireFn>(dupl, 8);
                        releaseFrame = Fn<ReleaseFrameFn>(dupl, 14);
                        fresh = true;
                        continue;
                    }
                    if (hr != 0) return "acquire 0x" + hr.ToString("X8");
                    held = true;
                    acquired++;
                    // Only the mouse moved: nothing new in the picture
                    if (Marshal.ReadInt64(info, 0) == 0 && !fresh) { Rel(resource); RepeatIfStill(); continue; }
                    fresh = false;
                    desktop = QI(resource, IID_ID3D11Texture2D);
                    Rel(resource);
                    if (desktop == IntPtr.Zero) continue;
                    // Early (a game drawing faster than the stream's fps): this picture waits until it's due rather
                    // than being dropped, so the last change before a still screen is never lost
                    long now0 = NowUs();
                    if (due != 0 && now0 < due - slack)
                    {
                        early++;
                        Thread.Sleep((int)Math.Min(50, (due - slack - now0 + 999) / 1000));
                    }
                }
                int slot = TakeSlot();
                if (slot < 0) { noSlot++; Rel(desktop); if (pattern) Thread.Sleep(2); continue; }
                if (pattern) clear(ctx, views[slot], new[] { 1f, 0.45f + 0.1f * (float)Math.Sin(delivered * 0.2), 0f, 1f });
                else { copy(ctx, tex[slot], desktop); Rel(desktop); }
                waitGpu();
                Emit(slot);
            }
            if (held && dupl != IntPtr.Zero) releaseFrame(dupl);
            return null;
        }
    }

    static void Main(string[] args)
    {
        if (args.Length == 0) { Console.Error.WriteLine("Usage: AudioCapture.exe list | capture <pid> | capture-all <own pid> | capture-exclude <pid> | capture-exclude-many <pid,pid> | capture-system | screen-capture ... | proc-root <exe>"); Environment.Exit(1); }

        try
        {
            if (args[0] == "list") { ListAudioSessions(); return; }
            if (args[0] == "windows") { ListWindows(); return; }
            if (args[0] == "window-owner" && args.Length > 1) { WindowOwner(args[1]); return; }
            if (args[0] == "gpu-priority" && args.Length > 2) { SetGpuPriority(args); return; }
            if (args[0] == "proc-root" && args.Length > 1) { ProcessRoot(args[1]); return; }
            if (args[0] == "title-root" && args.Length > 1) { TitleRoot(args[1]); return; }
            if (args[0] == "watch-foreground") { WatchForeground(); return; }
            if (args[0] == "screen-capture" && args.Length > 6) { ScreenCapture.Run(args); return; }

            var stdinThread = new Thread(() => {
                try { while (true) { string l = Console.In.ReadLine(); if (l == null || l.Trim() == "stop") { capturing = false; break; } } }
                catch { capturing = false; }
            });
            stdinThread.IsBackground = true;
            stdinThread.Start();

            if (args[0] == "capture" && args.Length > 1)
                CaptureProcessAudio(uint.Parse(args[1]), false);
            // Everything the PC plays on any device, but FrogShare itself (the pid given)
            else if (args[0] == "capture-all" && args.Length > 1)
                CaptureAllBut(new[] { uint.Parse(args[1]) }, "all", true);
            else if (args[0] == "capture-exclude" && args.Length > 1)
                CaptureAllBut(new[] { uint.Parse(args[1]) }, "system-except", false);
            else if (args[0] == "capture-system")
                CaptureSystemAudio();
            else if (args[0] == "capture-exclude-many" && args.Length > 1)
                CaptureAllBut(Array.ConvertAll(args[1].Split(','), uint.Parse), "system-except", false);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("{\"error\":\"" + Esc(ex.Message) + "\"}");
            Environment.Exit(1);
        }
    }
}
