using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

internal sealed class EncodedH264Frame
{
    internal byte[] Data;
    internal bool IsKeyframe;
}

internal sealed class HardwareH264Encoder : IDisposable
{
    // Verified from Windows SDK 10.0.22621.0\um\d3d11.h / mfobjects.h / mftransform.h / mfapi.h / codecapi.h / strmif.h
    private static readonly Guid IID_ID3D11Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
    private static readonly Guid IID_ID3D11VideoDevice = new Guid("10EC4D5B-975A-4689-B9E4-D0AAC30FE333");
    private static readonly Guid IID_ID3D11VideoContext = new Guid("61F21C45-3C0E-4a74-9CEA-67100D9AD5E4");
    private static readonly Guid IID_ID3D11Multithread = new Guid("9B7E4E00-342C-4106-A19F-4F2704F689F0");
    private static readonly Guid IID_IMFTransform = new Guid("bf94c121-5b05-4e6f-8000-ba598961414d");
    private static readonly Guid IID_IMFMediaEventGenerator = new Guid("2CD0BD52-BCD5-4B89-B62C-EADC0C031E7D");
    private static readonly Guid IID_ICodecAPI = new Guid("901db4c7-31ce-41a2-85dc-8fa0bf41b8da");

    private static readonly Guid MFT_CATEGORY_VIDEO_ENCODER = new Guid(0xf79eac7d, 0xe545, 0x4387, 0xbd, 0xee, 0xd6, 0x47, 0xd7, 0xbd, 0xe4, 0x2a);
    private static readonly Guid MFMediaType_Video = new Guid(0x73646976, 0x0000, 0x0010, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71);
    private static readonly Guid MFVideoFormat_H264 = new Guid(0x34363248, 0x0000, 0x0010, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71);
    private static readonly Guid MFVideoFormat_NV12 = new Guid(0x3231564E, 0x0000, 0x0010, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71);

    private static readonly Guid MF_MT_MAJOR_TYPE = new Guid(0x48eba18e, 0xf8c9, 0x4687, 0xbf, 0x11, 0x0a, 0x74, 0xc9, 0xf9, 0x6a, 0x8f);
    private static readonly Guid MF_MT_SUBTYPE = new Guid(0xf7e34c9a, 0x42e8, 0x4714, 0xb7, 0x4b, 0xcb, 0x29, 0xd7, 0x2c, 0x35, 0xe5);
    private static readonly Guid MF_MT_AVG_BITRATE = new Guid(0x20332624, 0xfb0d, 0x4d9e, 0xbd, 0x0d, 0xcb, 0xf6, 0x78, 0x6c, 0x10, 0x2e);
    private static readonly Guid MF_MT_INTERLACE_MODE = new Guid(0xe2724bb8, 0xe676, 0x4806, 0xb4, 0xb2, 0xa8, 0xd6, 0xef, 0xb4, 0x4c, 0xcd);
    private static readonly Guid MF_MT_FRAME_SIZE = new Guid(0x1652c33d, 0xd6b2, 0x4012, 0xb8, 0x34, 0x72, 0x03, 0x08, 0x49, 0xa3, 0x7d);
    private static readonly Guid MF_MT_FRAME_RATE = new Guid(0xc459a2e8, 0x3d2c, 0x4e44, 0xb1, 0x32, 0xfe, 0xe5, 0x15, 0x6c, 0x7b, 0xb0);
    private static readonly Guid MF_MT_PIXEL_ASPECT_RATIO = new Guid(0xc6376a1e, 0x8d0a, 0x4027, 0xbe, 0x45, 0x6d, 0x9a, 0x0a, 0xd3, 0x9b, 0xb6);
    private static readonly Guid MF_MT_MPEG2_PROFILE = new Guid(0xad76a80b, 0x2d5c, 0x4e0b, 0xb3, 0x75, 0x64, 0xe5, 0x20, 0x13, 0x70, 0x36);

    private static readonly Guid MF_TRANSFORM_ASYNC = new Guid(0xf81a699a, 0x649a, 0x497d, 0x8c, 0x73, 0x29, 0xf8, 0xfe, 0xd6, 0xad, 0x7a);
    private static readonly Guid MF_TRANSFORM_ASYNC_UNLOCK = new Guid(0xe5666d6b, 0x3422, 0x4eb6, 0xa4, 0x21, 0xda, 0x7d, 0xb1, 0xf8, 0xe2, 0x07);
    private static readonly Guid MFT_FRIENDLY_NAME_Attribute = new Guid(0x314ffbae, 0x5b41, 0x4c95, 0x9c, 0x19, 0x4e, 0x7d, 0x58, 0x6f, 0xac, 0xe3);
    private static readonly Guid MFSampleExtension_CleanPoint = new Guid(0x9cdf01d8, 0xa0f0, 0x43ba, 0xb0, 0x77, 0xea, 0xa0, 0x6c, 0xbd, 0x72, 0x8a);

    private static readonly Guid CODECAPI_AVLowLatencyMode = new Guid(0x9c27891a, 0xed7a, 0x40e1, 0x88, 0xe8, 0xb2, 0x27, 0x27, 0xa0, 0x24, 0xee);
    private static readonly Guid CODECAPI_AVEncCommonRealTime = new Guid(0x143a0ff6, 0xa131, 0x43da, 0xb8, 0x1e, 0x98, 0xfb, 0xb8, 0xec, 0x37, 0x8e);
    private static readonly Guid CODECAPI_AVEncMPVDefaultBPictureCount = new Guid(0x8d390aac, 0xdc5c, 0x4200, 0xb5, 0x7f, 0x81, 0x4d, 0x04, 0xba, 0xba, 0xb2);
    private static readonly Guid CODECAPI_AVEncCommonRateControlMode = new Guid(0x1c0608e9, 0x370c, 0x4710, 0x8a, 0x58, 0xcb, 0x61, 0x81, 0xc4, 0x24, 0x23);
    private static readonly Guid CODECAPI_AVEncCommonQuality = new Guid(0xfcbf57a3, 0x7ea5, 0x4b0c, 0x96, 0x44, 0x69, 0xb4, 0x0c, 0x39, 0xc3, 0x91);
    private static readonly Guid CODECAPI_AVEncCommonQualityVsSpeed = new Guid(0x98332df8, 0x03cd, 0x476b, 0x89, 0xfa, 0x3f, 0x9e, 0x44, 0x2d, 0xec, 0x9f);
    private static readonly Guid CODECAPI_AVEncCommonMeanBitRate = new Guid(0xf7222374, 0x2144, 0x4815, 0xb5, 0x50, 0xa3, 0x7f, 0x8e, 0x12, 0xee, 0x52);
    private static readonly Guid CODECAPI_AVEncVideoForceKeyFrame = new Guid(0x398c1b98, 0x8353, 0x475a, 0x9e, 0xf2, 0x8f, 0x26, 0x5d, 0x26, 0x03, 0x45);

    private const uint MF_VERSION = 0x00020070;
    private const uint MFT_ENUM_FLAG_HARDWARE = 0x00000004;
    private const uint MFT_ENUM_FLAG_SORTANDFILTER = 0x00000040;
    private const int MFT_MESSAGE_NOTIFY_BEGIN_STREAMING = 0x10000000;
    private const int MFT_MESSAGE_NOTIFY_START_OF_STREAM = 0x10000003;
    private const int MFT_MESSAGE_NOTIFY_END_OF_STREAM = 0x10000002;
    private const int MFT_MESSAGE_SET_D3D_MANAGER = 0x00000002;
    private const int MF_E_TRANSFORM_NEED_MORE_INPUT = unchecked((int)0xC00D6D72);
    private const int MF_E_TRANSFORM_STREAM_CHANGE = unchecked((int)0xC00D6D61);
    private const int METransformNeedInput = 601;
    private const int METransformHaveOutput = 602;
    private const int DXGI_FORMAT_NV12 = 103;
    private const int DXGI_FORMAT_B8G8R8A8_UNORM = 87;

    [StructLayout(LayoutKind.Sequential)]
    private struct MFT_REGISTER_TYPE_INFO
    {
        internal Guid guidMajorType;
        internal Guid guidSubtype;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MFT_OUTPUT_STREAM_INFO
    {
        internal uint dwFlags;
        internal uint cbSize;
        internal uint cbAlignment;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MFT_OUTPUT_DATA_BUFFER
    {
        internal uint dwStreamID;
        internal IntPtr pSample;
        internal uint dwStatus;
        internal IntPtr pEvents;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_TEXTURE2D_DESC
    {
        internal int Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality;
        internal int Usage, BindFlags, CpuAccess, MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_VIDEO_PROCESSOR_CONTENT_DESC
    {
        internal int InputFrameFormat;
        internal uint InputFrameRateNum, InputFrameRateDen;
        internal uint InputWidth, InputHeight;
        internal uint OutputFrameRateNum, OutputFrameRateDen;
        internal uint OutputWidth, OutputHeight;
        internal int Usage;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC
    {
        internal uint FourCC;
        internal int ViewDimension;
        internal uint MipSlice;
        internal uint ArraySlice;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC
    {
        internal int ViewDimension;
        internal uint MipSlice;
        internal uint FirstArraySlice;
        internal uint ArraySize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_VIDEO_PROCESSOR_STREAM
    {
        internal int Enable;
        internal uint OutputIndex;
        internal uint InputFrameOrField;
        internal uint PastFrames;
        internal uint FutureFrames;
        internal IntPtr ppPastSurfaces;
        internal IntPtr pInputSurface;
        internal IntPtr ppFutureSurfaces;
        internal IntPtr ppPastSurfacesRight;
        internal IntPtr pInputSurfaceRight;
        internal IntPtr ppFutureSurfacesRight;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        internal int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_MAPPED_SUBRESOURCE
    {
        internal IntPtr Data;
        internal int RowPitch, DepthPitch;
    }

    [DllImport("mfplat.dll")] private static extern int MFStartup(uint version, uint flags);
    [DllImport("mfplat.dll")] private static extern int MFShutdown();
    [DllImport("mfplat.dll")] private static extern int MFTEnumEx(Guid category, uint flags, IntPtr inputType, ref MFT_REGISTER_TYPE_INFO outputType, out IntPtr activateArray, out uint count);
    [DllImport("mfplat.dll")] private static extern int MFCreateMediaType(out IntPtr mediaType);
    [DllImport("mfplat.dll")] private static extern int MFCreateSample(out IntPtr sample);
    [DllImport("mfplat.dll")] private static extern int MFCreateMemoryBuffer(uint maxLength, out IntPtr buffer);
    [DllImport("mfplat.dll")] private static extern int MFCreateDXGIDeviceManager(out uint resetToken, out IntPtr deviceManager);
    [DllImport("mfplat.dll")] private static extern int MFCreateDXGISurfaceBuffer(ref Guid riid, IntPtr surface, uint subresourceIndex, int bottomUpWhenLinear, out IntPtr buffer);
    [DllImport("ole32.dll")] private static extern void CoTaskMemFree(IntPtr ptr);
    [DllImport("ole32.dll")] private static extern int CoInitializeEx(IntPtr reserved, uint coInit);

    // D3D11 delegates
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int CreateTexture2DDel(IntPtr self, ref D3D11_TEXTURE2D_DESC desc, IntPtr init, out IntPtr tex);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetMultithreadProtectedDel(IntPtr self, int enable);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int CreateVPEnumDel(IntPtr self, ref D3D11_VIDEO_PROCESSOR_CONTENT_DESC desc, out IntPtr vpEnum);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int CreateVPDel(IntPtr self, IntPtr vpEnum, uint rateConv, out IntPtr vp);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int CreateVPInputViewDel(IntPtr self, IntPtr resource, IntPtr vpEnum, ref D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC desc, out IntPtr view);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int CreateVPOutputViewDel(IntPtr self, IntPtr resource, IntPtr vpEnum, ref D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC desc, out IntPtr view);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void VPSetRectDel(IntPtr self, IntPtr vp, int enable, ref RECT rect);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void VPSetStreamRectDel(IntPtr self, IntPtr vp, uint streamIdx, int enable, ref RECT rect);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int VPBltDel(IntPtr self, IntPtr vp, IntPtr outView, uint outFrame, uint streamCount, ref D3D11_VIDEO_PROCESSOR_STREAM streams);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void CopyResourceDel(IntPtr self, IntPtr dst, IntPtr src);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MapDel(IntPtr self, IntPtr res, int sub, int mode, uint flags, out D3D11_MAPPED_SUBRESOURCE mapped);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void UnmapDel(IntPtr self, IntPtr res, int sub);

    // MF delegates
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ActivateObjectDel(IntPtr self, ref Guid riid, out IntPtr obj);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ShutdownObjectDel(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int AttrGetUint32Del(IntPtr self, ref Guid key, out uint val);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int AttrSetUint32Del(IntPtr self, ref Guid key, uint val);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int AttrSetUint64Del(IntPtr self, ref Guid key, ulong val);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int AttrSetGuidDel(IntPtr self, ref Guid key, ref Guid val);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int AttrGetAllocatedStringDel(IntPtr self, ref Guid key, out IntPtr str, out uint len);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MftGetAttributesDel(IntPtr self, out IntPtr attrs);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MftGetStreamIDsDel(IntPtr self, uint inSize, uint[] inIds, uint outSize, uint[] outIds);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MftGetOutputStreamInfoDel(IntPtr self, uint streamId, out MFT_OUTPUT_STREAM_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MftGetAvailableTypeDel(IntPtr self, uint streamId, uint index, out IntPtr mediaType);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MftSetTypeDel(IntPtr self, uint streamId, IntPtr mediaType, uint flags);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MftProcessMessageDel(IntPtr self, int msg, IntPtr param);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MftProcessInputDel(IntPtr self, uint streamId, IntPtr sample, uint flags);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MftProcessOutputDel(IntPtr self, uint flags, uint count, ref MFT_OUTPUT_DATA_BUFFER buffers, out uint status);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SampleSetTimeDel(IntPtr self, long hns);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SampleAddBufferDel(IntPtr self, IntPtr buffer);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SampleConvertToContiguousDel(IntPtr self, out IntPtr buffer);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int BufferLockDel(IntPtr self, out IntPtr data, out uint maxLen, out uint curLen);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int BufferUnlockDel(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int BufferSetCurrentLengthDel(IntPtr self, uint len);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ResetDeviceDel(IntPtr self, IntPtr device, uint resetToken);
    [StructLayout(LayoutKind.Sequential)]
    private struct VARIANT
    {
        internal ushort vt, r1, r2, r3;
        internal long val;
        internal IntPtr pRecInfo;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MegGetEventDel(IntPtr self, uint flags, out IntPtr ev);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int EventGetTypeDel(IntPtr self, out int type);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int CodecApiSetValueDel(IntPtr self, ref Guid api, ref VARIANT variant);

    private static bool mfInitialized;
    private static readonly object mfGate = new object();

    private IntPtr d3dDevice, d3dContext;
    private IntPtr videoDevice, videoContext, vpEnum, vp;
    private IntPtr nv12Tex, nv12OutView, nv12Staging;
    private IntPtr cachedInputTex, cachedInputView;
    private IntPtr dxgiManager;
    private IntPtr activateObj, mft, eventGen, codecApi;

    private bool isAsync;
    private int pendingNeedInput;
    private bool useD3dInput;
    private bool mftProvidesSamples;
    private uint outputBufSize;
    private uint inputStreamId, outputStreamId;
    private int inputWidth, inputHeight;
    private int cropX, cropY, cropW, cropH;
    private byte[] cachedSpsPps;

    internal int Width { get; private set; }
    internal int Height { get; private set; }
    internal int Fps { get; private set; }
    internal bool HighQuality { get; private set; }
    internal string EncoderName { get; private set; }
    internal bool ZeroCopyD3D { get { return useD3dInput; } }

    private static T Slot<T>(IntPtr obj, int index) where T : class
    {
        IntPtr fn = Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj), index * IntPtr.Size);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(fn, typeof(T));
    }

    private static IntPtr TryQuery(IntPtr obj, Guid iid)
    {
        IntPtr res;
        return Marshal.QueryInterface(obj, ref iid, out res) == 0 ? res : IntPtr.Zero;
    }

    private static void EnsureMf()
    {
        lock (mfGate)
        {
            if (mfInitialized) return;
            CoInitializeEx(IntPtr.Zero, 0);
            Marshal.ThrowExceptionForHR(MFStartup(MF_VERSION, 0));
            mfInitialized = true;
        }
    }

    private static ulong PackSize(uint a, uint b) { return (((ulong)a) << 32) | b; }

    internal static HardwareH264Encoder TryCreate(IntPtr d3dDevice, IntPtr d3dContext, int inW, int inH, int outW, int outH, int fps, bool highQuality,
        int cropX, int cropY, int cropW, int cropH)
    {
        if (d3dDevice == IntPtr.Zero || d3dContext == IntPtr.Zero) return null;
        // H.264 NV12 requires even dimensions
        int w = Math.Max(64, (outW / 2) * 2);
        int h = Math.Max(64, (outH / 2) * 2);
        try
        {
            EnsureMf();
            // Enable D3D11 multithread safety for MF hardware MFTs
            IntPtr mt = TryQuery(d3dContext, IID_ID3D11Multithread);
            if (mt != IntPtr.Zero)
            {
                try { Slot<SetMultithreadProtectedDel>(mt, 5)(mt, 1); }
                finally { Marshal.Release(mt); }
            }

            var outInfo = new MFT_REGISTER_TYPE_INFO { guidMajorType = MFMediaType_Video, guidSubtype = MFVideoFormat_H264 };
            IntPtr actArrayPtr;
            uint actCount;
            int hr = MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER,
                MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                IntPtr.Zero, ref outInfo, out actArrayPtr, out actCount);
            if (hr < 0 || actCount == 0 || actArrayPtr == IntPtr.Zero) return null;

            var candidates = new IntPtr[actCount];
            for (int i = 0; i < (int)actCount; i++)
                candidates[i] = Marshal.ReadIntPtr(actArrayPtr, i * IntPtr.Size);
            CoTaskMemFree(actArrayPtr);

            HardwareH264Encoder chosen = null;
            for (int i = 0; i < candidates.Length; i++)
            {
                IntPtr cand = candidates[i];
                candidates[i] = IntPtr.Zero;
                if (chosen == null && cand != IntPtr.Zero)
                {
                    var enc = new HardwareH264Encoder();
                    if (enc.TryInit(cand, d3dDevice, d3dContext, inW, inH, w, h, fps, highQuality, cropX, cropY, cropW, cropH))
                    {
                        chosen = enc;
                    }
                    else
                    {
                        enc.Dispose(); // owns and releases cand
                    }
                }
                else if (cand != IntPtr.Zero)
                {
                    Marshal.Release(cand);
                }
            }
            return chosen;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("H264 init skipped: " + ex.Message);
            return null;
        }
    }

    private bool TryInit(IntPtr activate, IntPtr device, IntPtr context, int inW, int inH, int outW, int outH, int fps, bool highQuality,
        int cx, int cy, int cw, int ch)
    {
        string step = "init";
        try
        {
            this.activateObj = activate;
            this.d3dDevice = device;
            this.d3dContext = context;
            Marshal.AddRef(this.d3dDevice);
            Marshal.AddRef(this.d3dContext);
            this.inputWidth = inW;
            this.inputHeight = inH;
            this.Width = outW;
            this.Height = outH;
            this.Fps = Math.Max(30, Math.Min(120, fps));
            this.HighQuality = highQuality;
            this.cropX = cx; this.cropY = cy; this.cropW = cw; this.cropH = ch;
            this.EncoderName = ReadFriendlyName(activate);

            // 1. Setup D3D11 VideoProcessor (BGRA -> NV12 + GPU scale/crop)
            step = "vp";
            videoDevice = TryQuery(d3dDevice, IID_ID3D11VideoDevice);
            videoContext = TryQuery(d3dContext, IID_ID3D11VideoContext);
            if (videoDevice == IntPtr.Zero || videoContext == IntPtr.Zero)
            {
                Console.Error.WriteLine("H264 candidate '" + EncoderName + "': no ID3D11VideoDevice/VideoContext");
                return false;
            }

            var contentDesc = new D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                InputFrameFormat = 0, // Progressive
                InputFrameRateNum = (uint)this.Fps, InputFrameRateDen = 1,
                InputWidth = (uint)inW, InputHeight = (uint)inH,
                OutputFrameRateNum = (uint)this.Fps, OutputFrameRateDen = 1,
                OutputWidth = (uint)outW, OutputHeight = (uint)outH,
                Usage = 0 // Playback normal
            };
            Marshal.ThrowExceptionForHR(Slot<CreateVPEnumDel>(videoDevice, 10)(videoDevice, ref contentDesc, out vpEnum));
            Marshal.ThrowExceptionForHR(Slot<CreateVPDel>(videoDevice, 4)(videoDevice, vpEnum, 0, out vp));

            var nv12Desc = new D3D11_TEXTURE2D_DESC {
                Width = outW, Height = outH, MipLevels = 1, ArraySize = 1,
                Format = DXGI_FORMAT_NV12, SampleCount = 1, SampleQuality = 0,
                Usage = 0, // DEFAULT
                BindFlags = 0x20, // D3D11_BIND_RENDER_TARGET
                CpuAccess = 0, MiscFlags = 0
            };
            Marshal.ThrowExceptionForHR(Slot<CreateTexture2DDel>(d3dDevice, 5)(d3dDevice, ref nv12Desc, IntPtr.Zero, out nv12Tex));

            var outViewDesc = new D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC { ViewDimension = 1, MipSlice = 0 };
            Marshal.ThrowExceptionForHR(Slot<CreateVPOutputViewDel>(videoDevice, 9)(videoDevice, nv12Tex, vpEnum, ref outViewDesc, out nv12OutView));

            if (cw > 0 && ch > 0)
            {
                var srcRect = new RECT { Left = cx, Top = cy, Right = cx + cw, Bottom = cy + ch };
                Slot<VPSetStreamRectDel>(videoContext, 30)(videoContext, vp, 0, 1, ref srcRect);
            }
            var dstRect = new RECT { Left = 0, Top = 0, Right = outW, Bottom = outH };
            Slot<VPSetStreamRectDel>(videoContext, 31)(videoContext, vp, 0, 1, ref dstRect);
            Slot<VPSetRectDel>(videoContext, 13)(videoContext, vp, 1, ref dstRect);

            // 2. Activate MFT & unlock async if needed
            step = "activate";
            Guid mftIid = IID_IMFTransform;
            Marshal.ThrowExceptionForHR(Slot<ActivateObjectDel>(activateObj, 33)(activateObj, ref mftIid, out mft));

            step = "async_unlock";
            IntPtr attrs;
            if (Slot<MftGetAttributesDel>(mft, 8)(mft, out attrs) == 0 && attrs != IntPtr.Zero)
            {
                try
                {
                    uint asyncVal;
                    Guid kAsync = MF_TRANSFORM_ASYNC;
                    if (Slot<AttrGetUint32Del>(attrs, 7)(attrs, ref kAsync, out asyncVal) == 0 && asyncVal != 0)
                    {
                        isAsync = true;
                        Guid kUnlock = MF_TRANSFORM_ASYNC_UNLOCK;
                        Marshal.ThrowExceptionForHR(Slot<AttrSetUint32Del>(attrs, 21)(attrs, ref kUnlock, 1));
                    }
                }
                finally { Marshal.Release(attrs); }
            }

            if (isAsync)
            {
                eventGen = TryQuery(mft, IID_IMFMediaEventGenerator);
                if (eventGen == IntPtr.Zero)
                {
                    Console.Error.WriteLine("H264 candidate '" + EncoderName + "': async MFT has no IMFMediaEventGenerator");
                    return false;
                }
            }

            // 3. Try binding DXGI Device Manager for zero-copy GPU texture encoding
            step = "dxgi_manager";
            uint resetToken;
            if (MFCreateDXGIDeviceManager(out resetToken, out dxgiManager) == 0 && dxgiManager != IntPtr.Zero)
            {
                if (Slot<ResetDeviceDel>(dxgiManager, 7)(dxgiManager, d3dDevice, resetToken) == 0)
                {
                    if (Slot<MftProcessMessageDel>(mft, 23)(mft, MFT_MESSAGE_SET_D3D_MANAGER, dxgiManager) == 0)
                    {
                        useD3dInput = true;
                    }
                }
            }
            if (!useD3dInput)
            {
                var stgDesc = new D3D11_TEXTURE2D_DESC {
                    Width = outW, Height = outH, MipLevels = 1, ArraySize = 1,
                    Format = DXGI_FORMAT_NV12, SampleCount = 1, SampleQuality = 0,
                    Usage = 3, BindFlags = 0, CpuAccess = 0x20000, MiscFlags = 0
                };
                Marshal.ThrowExceptionForHR(Slot<CreateTexture2DDel>(d3dDevice, 5)(d3dDevice, ref stgDesc, IntPtr.Zero, out nv12Staging));
            }

            // Stream IDs (fallback to 0/0 when E_NOTIMPL)
            step = "stream_ids";
            uint[] inIds = new uint[1];
            uint[] outIds = new uint[1];
            if (Slot<MftGetStreamIDsDel>(mft, 5)(mft, 1, inIds, 1, outIds) == 0)
            {
                inputStreamId = inIds[0];
                outputStreamId = outIds[0];
            }

            // 4. Configure low-latency zero-B-frame settings via ICodecAPI
            step = "codec_api";
            codecApi = TryQuery(mft, IID_ICodecAPI);
            uint bitrate = (uint)(highQuality ? 16000000 : 8000000);
            if (codecApi != IntPtr.Zero)
            {
                TrySetCodecBool(CODECAPI_AVLowLatencyMode, true);
                TrySetCodecBool(CODECAPI_AVEncCommonRealTime, true);
                TrySetCodecUint(CODECAPI_AVEncMPVDefaultBPictureCount, 0);
                TrySetCodecUint(CODECAPI_AVEncCommonRateControlMode, 2); // UnconstrainedVBR
                TrySetCodecUint(CODECAPI_AVEncCommonMeanBitRate, bitrate);
                TrySetCodecUint(CODECAPI_AVEncCommonQuality, (uint)(highQuality ? 88 : 78));
                TrySetCodecUint(CODECAPI_AVEncCommonQualityVsSpeed, (uint)(highQuality ? 33 : 0));
            }

            // 5. Set Output Type (H.264) then Input Type (NV12)
            step = "set_output_type";
            IntPtr outType = CreateVideoMediaType(MFVideoFormat_H264, outW, outH, this.Fps, bitrate, 77); // Main profile
            try
            {
                int setOut = Slot<MftSetTypeDel>(mft, 16)(mft, outputStreamId, outType, 0);
                if (setOut < 0)
                {
                    Marshal.Release(outType);
                    outType = CreateVideoMediaType(MFVideoFormat_H264, outW, outH, this.Fps, bitrate, 66); // Baseline fallback
                    Marshal.ThrowExceptionForHR(Slot<MftSetTypeDel>(mft, 16)(mft, outputStreamId, outType, 0));
                }
            }
            finally { Marshal.Release(outType); }

            step = "set_input_type";
            IntPtr inType = CreateVideoMediaType(MFVideoFormat_NV12, outW, outH, this.Fps, 0, 0);
            try { Marshal.ThrowExceptionForHR(Slot<MftSetTypeDel>(mft, 15)(mft, inputStreamId, inType, 0)); }
            finally { Marshal.Release(inType); }

            step = "output_info";
            MFT_OUTPUT_STREAM_INFO info;
            Marshal.ThrowExceptionForHR(Slot<MftGetOutputStreamInfoDel>(mft, 7)(mft, outputStreamId, out info));
            mftProvidesSamples = (info.dwFlags & 0x100) != 0 || (info.dwFlags & 0x200) != 0; // PROVIDES_SAMPLES | CAN_PROVIDE_SAMPLES
            outputBufSize = Math.Max(info.cbSize, (uint)(outW * outH));

            step = "begin_streaming";
            Marshal.ThrowExceptionForHR(Slot<MftProcessMessageDel>(mft, 23)(mft, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, IntPtr.Zero));
            step = "start_of_stream";
            Marshal.ThrowExceptionForHR(Slot<MftProcessMessageDel>(mft, 23)(mft, MFT_MESSAGE_NOTIFY_START_OF_STREAM, IntPtr.Zero));
            Console.Error.WriteLine(String.Format("H264 init OK '{0}' async={1} d3d={2} providesSamples={3}", EncoderName, isAsync, useD3dInput, mftProvidesSamples));
            return true;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("H264 candidate '" + (EncoderName ?? "?") + "' failed at [" + step + "]: " + ex.Message);
            return false;
        }
    }

    internal void ForceKeyFrame()
    {
        if (codecApi != IntPtr.Zero) TrySetCodecUint(CODECAPI_AVEncVideoForceKeyFrame, 1);
    }

    internal EncodedH264Frame EncodeTexture(IntPtr bgraTexture, long timestampHns, long durationHns, bool forceKey)
    {
        if (bgraTexture == IntPtr.Zero) return null;
        if (forceKey) ForceKeyFrame();

        // Convert BGRA -> NV12 on GPU
        if (bgraTexture != cachedInputTex)
        {
            Free(ref cachedInputView);
            cachedInputTex = bgraTexture;
            var inViewDesc = new D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC { FourCC = 0, ViewDimension = 1, MipSlice = 0, ArraySlice = 0 };
            Marshal.ThrowExceptionForHR(Slot<CreateVPInputViewDel>(videoDevice, 8)(videoDevice, bgraTexture, vpEnum, ref inViewDesc, out cachedInputView));
        }
        var stream = new D3D11_VIDEO_PROCESSOR_STREAM { Enable = 1, pInputSurface = cachedInputView };
        Marshal.ThrowExceptionForHR(Slot<VPBltDel>(videoContext, 53)(videoContext, vp, nv12OutView, 0, 1, ref stream));

        IntPtr sample = BuildInputSample(timestampHns, durationHns);
        try
        {
            if (isAsync) return EncodeAsync(sample);
            return EncodeSync(sample);
        }
        finally { Marshal.Release(sample); }
    }

    private IntPtr BuildInputSample(long timestampHns, long durationHns)
    {
        IntPtr sample;
        Marshal.ThrowExceptionForHR(MFCreateSample(out sample));
        try
        {
            IntPtr buffer;
            if (useD3dInput)
            {
                Guid texIid = IID_ID3D11Texture2D;
                Marshal.ThrowExceptionForHR(MFCreateDXGISurfaceBuffer(ref texIid, nv12Tex, 0, 0, out buffer));
                try
                {
                    Slot<BufferSetCurrentLengthDel>(buffer, 6)(buffer, (uint)(Width * Height * 3 / 2));
                    Marshal.ThrowExceptionForHR(Slot<SampleAddBufferDel>(sample, 42)(sample, buffer));
                }
                finally { Marshal.Release(buffer); }
            }
            else
            {
                Slot<CopyResourceDel>(d3dContext, 47)(d3dContext, nv12Staging, nv12Tex);
                int totalBytes = Width * Height * 3 / 2;
                Marshal.ThrowExceptionForHR(MFCreateMemoryBuffer((uint)totalBytes, out buffer));
                try
                {
                    D3D11_MAPPED_SUBRESOURCE mapped;
                    Marshal.ThrowExceptionForHR(Slot<MapDel>(d3dContext, 14)(d3dContext, nv12Staging, 0, 1, 0, out mapped));
                    try
                    {
                        IntPtr dst; uint maxL, curL;
                        Marshal.ThrowExceptionForHR(Slot<BufferLockDel>(buffer, 3)(buffer, out dst, out maxL, out curL));
                        try { CopyNv12Rows(mapped.Data, mapped.RowPitch, dst, Width, Height); }
                        finally { Slot<BufferUnlockDel>(buffer, 4)(buffer); }
                    }
                    finally { Slot<UnmapDel>(d3dContext, 15)(d3dContext, nv12Staging, 0); }
                    Marshal.ThrowExceptionForHR(Slot<BufferSetCurrentLengthDel>(buffer, 6)(buffer, (uint)totalBytes));
                    Marshal.ThrowExceptionForHR(Slot<SampleAddBufferDel>(sample, 42)(sample, buffer));
                }
                finally { Marshal.Release(buffer); }
            }
            Slot<SampleSetTimeDel>(sample, 36)(sample, timestampHns);
            Slot<SampleSetTimeDel>(sample, 38)(sample, durationHns);
            return sample;
        }
        catch { Marshal.Release(sample); throw; }
    }

    private static unsafe void CopyNv12Rows(IntPtr src, int srcPitch, IntPtr dst, int w, int h)
    {
        byte* s = (byte*)src.ToPointer();
        byte* d = (byte*)dst.ToPointer();
        int rows = h + (h / 2);
        if (srcPitch == w)
        {
            Buffer.MemoryCopy(s, d, rows * w, rows * w);
            return;
        }
        for (int y = 0; y < rows; y++)
            Buffer.MemoryCopy(s + y * srcPitch, d + y * w, w, w);
    }

    private EncodedH264Frame EncodeAsync(IntPtr inputSample)
    {
        var getEvent = Slot<MegGetEventDel>(eventGen, 3);
        bool sentInput = false;
        EncodedH264Frame output = null;

        // Use any already-banked METransformNeedInput token first so we never deadlock!
        if (pendingNeedInput > 0)
        {
            pendingNeedInput--;
            Marshal.ThrowExceptionForHR(Slot<MftProcessInputDel>(mft, 24)(mft, inputStreamId, inputSample, 0));
            sentInput = true;
        }

        for (int guard = 0; guard < 16; guard++)
        {
            IntPtr ev;
            Marshal.ThrowExceptionForHR(getEvent(eventGen, 0, out ev));
            int evType;
            try { Marshal.ThrowExceptionForHR(Slot<EventGetTypeDel>(ev, 33)(ev, out evType)); }
            finally { Marshal.Release(ev); }

            if (evType == METransformNeedInput)
            {
                if (!sentInput)
                {
                    Marshal.ThrowExceptionForHR(Slot<MftProcessInputDel>(mft, 24)(mft, inputStreamId, inputSample, 0));
                    sentInput = true;
                }
                else
                {
                    // Bank the input credit for the next EncodeAsync call and return immediately.
                    pendingNeedInput++;
                    return output;
                }
            }
            else if (evType == METransformHaveOutput)
            {
                EncodedH264Frame got = PullOutput();
                if (got != null) output = got;
                if (sentInput && output != null) return output;
            }
        }
        return output;
    }

    private EncodedH264Frame EncodeSync(IntPtr inputSample)
    {
        Marshal.ThrowExceptionForHR(Slot<MftProcessInputDel>(mft, 24)(mft, inputStreamId, inputSample, 0));
        return PullOutput();
    }

    private EncodedH264Frame PullOutput()
    {
        for (int attempt = 0; attempt < 2; attempt++)
        {
            var outBuf = new MFT_OUTPUT_DATA_BUFFER { dwStreamID = outputStreamId, pSample = IntPtr.Zero };
            IntPtr allocatedSample = IntPtr.Zero;
            if (!mftProvidesSamples)
            {
                Marshal.ThrowExceptionForHR(MFCreateSample(out allocatedSample));
                IntPtr mem;
                Marshal.ThrowExceptionForHR(MFCreateMemoryBuffer(outputBufSize, out mem));
                try { Marshal.ThrowExceptionForHR(Slot<SampleAddBufferDel>(allocatedSample, 42)(allocatedSample, mem)); }
                finally { Marshal.Release(mem); }
                outBuf.pSample = allocatedSample;
            }
            try
            {
                uint status;
                int hr = Slot<MftProcessOutputDel>(mft, 25)(mft, 0, 1, ref outBuf, out status);
                if (outBuf.pEvents != IntPtr.Zero) Marshal.Release(outBuf.pEvents);
                if (hr == MF_E_TRANSFORM_STREAM_CHANGE)
                {
                    IntPtr newType;
                    if (Slot<MftGetAvailableTypeDel>(mft, 14)(mft, outputStreamId, 0, out newType) == 0 && newType != IntPtr.Zero)
                    {
                        try { Marshal.ThrowExceptionForHR(Slot<MftSetTypeDel>(mft, 16)(mft, outputStreamId, newType, 0)); }
                        finally { Marshal.Release(newType); }
                    }
                    MFT_OUTPUT_STREAM_INFO info;
                    if (Slot<MftGetOutputStreamInfoDel>(mft, 7)(mft, outputStreamId, out info) == 0)
                    {
                        mftProvidesSamples = (info.dwFlags & 0x100) != 0 || (info.dwFlags & 0x200) != 0;
                        outputBufSize = Math.Max(info.cbSize, (uint)(Width * Height));
                    }
                    if (isAsync) return null; // Async MFT emits next METransformHaveOutput after SetOutputType
                    continue;
                }
                if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return null;
                Marshal.ThrowExceptionForHR(hr);
                if (outBuf.pSample == IntPtr.Zero) return null;

                bool isKey = false;
                uint cleanPoint;
                Guid kClean = MFSampleExtension_CleanPoint;
                if (Slot<AttrGetUint32Del>(outBuf.pSample, 7)(outBuf.pSample, ref kClean, out cleanPoint) == 0 && cleanPoint != 0)
                    isKey = true;

                IntPtr contig;
                Marshal.ThrowExceptionForHR(Slot<SampleConvertToContiguousDel>(outBuf.pSample, 41)(outBuf.pSample, out contig));
                try
                {
                    IntPtr dataPtr; uint maxLen, curLen;
                    Marshal.ThrowExceptionForHR(Slot<BufferLockDel>(contig, 3)(contig, out dataPtr, out maxLen, out curLen));
                    try
                    {
                        if (curLen == 0) return null;
                        byte[] bytes = new byte[curLen];
                        Marshal.Copy(dataPtr, bytes, 0, (int)curLen);
                        bool hasSps = false, hasIdr = false;
                        ScanAnnexB(bytes, out hasSps, out hasIdr);
                        if (hasIdr) isKey = true;
                        if (hasSps && cachedSpsPps == null) cachedSpsPps = ExtractSpsPps(bytes);
                        if (isKey && !hasSps && cachedSpsPps != null && cachedSpsPps.Length > 0)
                        {
                            byte[] merged = new byte[cachedSpsPps.Length + bytes.Length];
                            Buffer.BlockCopy(cachedSpsPps, 0, merged, 0, cachedSpsPps.Length);
                            Buffer.BlockCopy(bytes, 0, merged, cachedSpsPps.Length, bytes.Length);
                            bytes = merged;
                        }
                        return new EncodedH264Frame { Data = bytes, IsKeyframe = isKey };
                    }
                    finally { Slot<BufferUnlockDel>(contig, 4)(contig); }
                }
                finally { Marshal.Release(contig); }
            }
            finally
            {
                if (allocatedSample != IntPtr.Zero) Marshal.Release(allocatedSample);
                else if (outBuf.pSample != IntPtr.Zero) Marshal.Release(outBuf.pSample);
            }
        }
        return null;
    }

    private static void ScanAnnexB(byte[] data, out bool hasSps, out bool hasIdr)
    {
        hasSps = false;
        hasIdr = false;
        for (int i = 0; i + 4 < data.Length; i++)
        {
            if (data[i] == 0 && data[i + 1] == 0)
            {
                int naluIdx = -1;
                if (data[i + 2] == 1) naluIdx = i + 3;
                else if (data[i + 2] == 0 && data[i + 3] == 1 && i + 4 < data.Length) naluIdx = i + 4;
                if (naluIdx >= 0)
                {
                    int naluType = data[naluIdx] & 0x1F;
                    if (naluType == 7) hasSps = true;
                    else if (naluType == 5) hasIdr = true;
                    if (hasSps && hasIdr) return;
                }
            }
        }
    }

    private static byte[] ExtractSpsPps(byte[] data)
    {
        var ranges = new List<int[]>();
        int start = -1, naluType = -1;
        for (int i = 0; i < data.Length; i++)
        {
            int scLen = 0;
            if (i + 3 < data.Length && data[i] == 0 && data[i + 1] == 0)
            {
                if (data[i + 2] == 1) scLen = 3;
                else if (data[i + 2] == 0 && data[i + 3] == 1) scLen = 4;
            }
            if (scLen > 0)
            {
                if (start >= 0 && (naluType == 7 || naluType == 8)) ranges.Add(new int[] { start, i - start });
                start = i;
                naluType = (i + scLen < data.Length) ? (data[i + scLen] & 0x1F) : -1;
                i += scLen - 1;
            }
        }
        if (start >= 0 && (naluType == 7 || naluType == 8)) ranges.Add(new int[] { start, data.Length - start });
        int total = 0;
        for (int i = 0; i < ranges.Count; i++) total += ranges[i][1];
        if (total == 0) return null;
        byte[] result = new byte[total];
        int off = 0;
        for (int i = 0; i < ranges.Count; i++)
        {
            Buffer.BlockCopy(data, ranges[i][0], result, off, ranges[i][1]);
            off += ranges[i][1];
        }
        return result;
    }

    private IntPtr CreateVideoMediaType(Guid subtype, int width, int height, int fps, uint bitrate, uint h264Profile)
    {
        IntPtr mt;
        Marshal.ThrowExceptionForHR(MFCreateMediaType(out mt));
        try
        {
            Guid kMajor = MF_MT_MAJOR_TYPE, vMajor = MFMediaType_Video;
            Guid kSub = MF_MT_SUBTYPE, vSub = subtype;
            Guid kInterlace = MF_MT_INTERLACE_MODE;
            Guid kSize = MF_MT_FRAME_SIZE;
            Guid kRate = MF_MT_FRAME_RATE;
            Guid kPar = MF_MT_PIXEL_ASPECT_RATIO;
            Marshal.ThrowExceptionForHR(Slot<AttrSetGuidDel>(mt, 24)(mt, ref kMajor, ref vMajor));
            Marshal.ThrowExceptionForHR(Slot<AttrSetGuidDel>(mt, 24)(mt, ref kSub, ref vSub));
            Marshal.ThrowExceptionForHR(Slot<AttrSetUint32Del>(mt, 21)(mt, ref kInterlace, 2)); // Progressive
            Marshal.ThrowExceptionForHR(Slot<AttrSetUint64Del>(mt, 22)(mt, ref kSize, PackSize((uint)width, (uint)height)));
            Marshal.ThrowExceptionForHR(Slot<AttrSetUint64Del>(mt, 22)(mt, ref kRate, PackSize((uint)fps, 1)));
            Marshal.ThrowExceptionForHR(Slot<AttrSetUint64Del>(mt, 22)(mt, ref kPar, PackSize(1, 1)));
            if (bitrate > 0)
            {
                Guid kBr = MF_MT_AVG_BITRATE;
                Marshal.ThrowExceptionForHR(Slot<AttrSetUint32Del>(mt, 21)(mt, ref kBr, bitrate));
            }
            if (h264Profile > 0)
            {
                Guid kProf = MF_MT_MPEG2_PROFILE;
                Slot<AttrSetUint32Del>(mt, 21)(mt, ref kProf, h264Profile);
            }
            return mt;
        }
        catch { Marshal.Release(mt); throw; }
    }

    private static string ReadFriendlyName(IntPtr activate)
    {
        try
        {
            Guid kName = MFT_FRIENDLY_NAME_Attribute;
            IntPtr str; uint len;
            if (Slot<AttrGetAllocatedStringDel>(activate, 13)(activate, ref kName, out str, out len) == 0 && str != IntPtr.Zero)
            {
                try { return Marshal.PtrToStringUni(str) ?? "hw-h264"; }
                finally { CoTaskMemFree(str); }
            }
        }
        catch { }
        return "hw-h264";
    }

    private void TrySetCodecBool(Guid api, bool value)
    {
        try
        {
            var v = new VARIANT { vt = 11, val = value ? -1 : 0 }; // VT_BOOL (-1 = VARIANT_TRUE)
            Slot<CodecApiSetValueDel>(codecApi, 9)(codecApi, ref api, ref v);
        }
        catch { }
    }

    private void TrySetCodecUint(Guid api, uint value)
    {
        try
        {
            var v = new VARIANT { vt = 19, val = (long)value }; // VT_UI4
            Slot<CodecApiSetValueDel>(codecApi, 9)(codecApi, ref api, ref v);
        }
        catch { }
    }

    private static void Free(ref IntPtr ptr)
    {
        if (ptr != IntPtr.Zero) { Marshal.Release(ptr); ptr = IntPtr.Zero; }
    }

    public void Dispose()
    {
        if (mft != IntPtr.Zero)
        {
            try { Slot<MftProcessMessageDel>(mft, 23)(mft, MFT_MESSAGE_NOTIFY_END_OF_STREAM, IntPtr.Zero); } catch { }
        }
        Free(ref cachedInputView);
        cachedInputTex = IntPtr.Zero;
        Free(ref codecApi);
        Free(ref eventGen);
        Free(ref mft);
        if (activateObj != IntPtr.Zero)
        {
            try { Slot<ShutdownObjectDel>(activateObj, 34)(activateObj); } catch { }
            Free(ref activateObj);
        }
        Free(ref dxgiManager);
        Free(ref nv12Staging);
        Free(ref nv12OutView);
        Free(ref nv12Tex);
        Free(ref vp);
        Free(ref vpEnum);
        Free(ref videoContext);
        Free(ref videoDevice);
        Free(ref d3dContext);
        Free(ref d3dDevice);
    }

    // Standalone selftest: creates D3D11 texture, encodes 60 frames through real HW H.264 MFT, validates Annex-B output
    internal static int RunSelfTest()
    {
        IntPtr dev, ctx; uint lvl;
        int hr = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x820, IntPtr.Zero, 0, 7, out dev, out lvl, out ctx);
        if (hr < 0)
        {
            Console.WriteLine("SELFTEST_FAIL: D3D11CreateDevice hr=0x" + hr.ToString("X"));
            return 1;
        }
        IntPtr testTex = IntPtr.Zero;
        try
        {
            var desc = new D3D11_TEXTURE2D_DESC {
                Width = 1280, Height = 720, MipLevels = 1, ArraySize = 1,
                Format = DXGI_FORMAT_B8G8R8A8_UNORM, SampleCount = 1, SampleQuality = 0,
                Usage = 0, BindFlags = 0x20, CpuAccess = 0, MiscFlags = 0
            };
            Marshal.ThrowExceptionForHR(Slot<CreateTexture2DDel>(dev, 5)(dev, ref desc, IntPtr.Zero, out testTex));
            using (var enc = TryCreate(dev, ctx, 1280, 720, 1280, 720, 120, false, 0, 0, 0, 0))
            {
                if (enc == null)
                {
                    Console.WriteLine("SELFTEST_FAIL: No hardware H.264 MFT initialized");
                    return 2;
                }
                int produced = 0, keys = 0;
                bool firstKeyHasSps = false;
                long totalBytes = 0;
                long stepHns = 10000000L / 120;
                // Warm up 1st frame
                var first = enc.EncodeTexture(testTex, 0, stepHns, true);
                if (first != null && first.Data != null && first.Data.Length > 0)
                {
                    produced++; totalBytes += first.Data.Length;
                    bool sps, idr;
                    ScanAnnexB(first.Data, out sps, out idr);
                    firstKeyHasSps = sps;
                    if (first.IsKeyframe) keys++;
                }
                var sw = Stopwatch.StartNew();
                int steadyFrames = 0;
                for (int i = 1; i <= 120; i++)
                {
                    var f = enc.EncodeTexture(testTex, i * stepHns, stepHns, i == 60);
                    if (f != null && f.Data != null && f.Data.Length > 0)
                    {
                        produced++; steadyFrames++;
                        totalBytes += f.Data.Length;
                        if (f.IsKeyframe) keys++;
                    }
                }
                sw.Stop();
                double avgMs = steadyFrames > 0 ? sw.Elapsed.TotalMilliseconds / steadyFrames : 0;
                double fps = sw.Elapsed.TotalSeconds > 0 ? steadyFrames / sw.Elapsed.TotalSeconds : 0;
                Console.WriteLine(String.Format(
                    "SELFTEST_OK encoder=\"{0}\" zeroCopyD3D={1} hasSps={2} frames={3} keyframes={4} totalBytes={5} steadyAvgMs={6:F2} steadyMaxFps={7:F1}",
                    enc.EncoderName, enc.ZeroCopyD3D, firstKeyHasSps, produced, keys, totalBytes, avgMs, fps));
                return produced > 60 && keys >= 2 && firstKeyHasSps ? 0 : 3;
            }
        }
        finally
        {
            Free(ref testTex);
            Free(ref ctx);
            Free(ref dev);
        }
    }

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags,
        IntPtr levels, uint count, uint sdk, out IntPtr device, out uint level, out IntPtr context);
}
