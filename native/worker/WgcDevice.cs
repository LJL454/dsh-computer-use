// The D3D11 device Windows.Graphics.Capture needs - first step of the P0-1 implementation.
//
// What this file does: creates a hardware D3D11 device with BGRA support, takes its IDXGIDevice, and
// wraps it into the WinRT `IDirect3DDevice` that `GraphicsCaptureItem` requires. What it does NOT do:
// create frame pools or capture anything - those need the item, and the item needs a window.
//
// Why BGRA support: without `D3D11_CREATE_DEVICE_BGRA_SUPPORT` the interop with WinRT's surface types
// fails at the *first frame*, not at creation, which turns a one-line mistake into a mystery later.
//
// Failure is reported by name (`WGC_DEVICE_UNAVAILABLE` plus the HRESULT), never as a null device.

using System;
using System.Runtime.InteropServices;

namespace DshWorker
{
    /// <summary>D3D11 device creation and the WinRT wrapper around it.</summary>
    public static class WgcDevice
    {
        public const string DeviceUnavailable = "WGC_DEVICE_UNAVAILABLE";

        private const int DriverTypeHardware = 1;
        private const int DriverTypeWarp = 5;
        private const uint CreateBgraSupport = 0x20;
        private const uint SdkVersion = 7;
        private const int FeatureLevel11 = 0xb000;

        [DllImport("d3d11.dll")]
        private static extern int D3D11CreateDevice(
            IntPtr adapter,
            int driverType,
            IntPtr software,
            uint flags,
            IntPtr featureLevels,
            uint featureLevelCount,
            uint sdkVersion,
            out IntPtr device,
            out int featureLevel,
            out IntPtr immediateContext);

        [DllImport("d3d11.dll")]
        private static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgiDevice, out IntPtr graphicsDevice);

        /// <summary>IDXGIDevice, the interface `CreateDirect3D11DeviceFromDXGIDevice` takes.</summary>
        private static readonly Guid IidDxgiDevice = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");

        /// <summary>
        /// Create the device, or explain why not.
        /// </summary>
        /// <param name="graphicsDevice">The WinRT device on success, null on failure.</param>
        /// <param name="error">A named code with the HRESULT on failure, empty on success.</param>
        public static bool TryCreateDevice(out object graphicsDevice, out string error)
        {
            graphicsDevice = null;
            error = "";

            IntPtr featureLevels = Marshal.AllocHGlobal(sizeof(int));
            Marshal.WriteInt32(featureLevels, FeatureLevel11);
            IntPtr device;
            IntPtr context;
            int featureLevel;
            int hr;
            try
            {
                hr = D3D11CreateDevice(IntPtr.Zero, DriverTypeHardware, IntPtr.Zero, CreateBgraSupport,
                    featureLevels, 1, SdkVersion, out device, out featureLevel, out context);
                if (hr != 0)
                {
                    // A machine without a hardware device (no GPU, a session without one) is not broken;
                    // WARP is the software rasteriser and supports the same interop.
                    hr = D3D11CreateDevice(IntPtr.Zero, DriverTypeWarp, IntPtr.Zero, CreateBgraSupport,
                        featureLevels, 1, SdkVersion, out device, out featureLevel, out context);
                }
            }
            finally
            {
                Marshal.FreeHGlobal(featureLevels);
            }

            if (hr != 0 || device == IntPtr.Zero)
            {
                error = DeviceUnavailable + " D3D11CreateDevice 0x" + hr.ToString("X8");
                return false;
            }

            IntPtr dxgi = IntPtr.Zero;
            IntPtr wrapped = IntPtr.Zero;
            try
            {
                Guid iid = IidDxgiDevice;
                hr = Marshal.QueryInterface(device, ref iid, out dxgi);
                if (hr != 0 || dxgi == IntPtr.Zero)
                {
                    error = DeviceUnavailable + " QueryInterface(IDXGIDevice) 0x" + hr.ToString("X8");
                    return false;
                }

                hr = CreateDirect3D11DeviceFromDXGIDevice(dxgi, out wrapped);
                if (hr != 0 || wrapped == IntPtr.Zero)
                {
                    error = DeviceUnavailable + " CreateDirect3D11DeviceFromDXGIDevice 0x" + hr.ToString("X8");
                    return false;
                }

                graphicsDevice = Marshal.GetObjectForIUnknown(wrapped);
                return graphicsDevice != null;
            }
            catch (Exception problem)
            {
                error = DeviceUnavailable + " " + problem.GetType().Name;
                return false;
            }
            finally
            {
                if (dxgi != IntPtr.Zero) Marshal.Release(dxgi);
                if (wrapped != IntPtr.Zero) Marshal.Release(wrapped);
                if (context != IntPtr.Zero) Marshal.Release(context);
                if (device != IntPtr.Zero) Marshal.Release(device);
            }
        }

        /// <summary>One line for logs: whether a device could be made, and why not when it could not.</summary>
        public static string Describe()
        {
            object device;
            string error;
            bool ok = TryCreateDevice(out device, out error);
            if (ok) return "DEVICE_OK " + device.GetType().FullName;
            return "DEVICE_FAILED " + error;
        }
    }
}
