using System;
using System.Globalization;
using System.Runtime.InteropServices;
namespace DshUia {
public static partial class Engine {
 [ComImport,Guid("59213F4F-7346-49E5-B120-80555987A148"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
 interface IRangeWriter {
  [PreserveSig]int SetValue(double value);
  [PreserveSig]int get_CurrentValue(out double value);
  [PreserveSig]int get_CurrentIsReadOnly(out int value);
  [PreserveSig]int get_CurrentMaximum(out double value);
  [PreserveSig]int get_CurrentMinimum(out double value);
  [PreserveSig]int get_CurrentLargeChange(out double value);
  [PreserveSig]int get_CurrentSmallChange(out double value);
  [PreserveSig]int get_CachedValue(out double value);
  [PreserveSig]int get_CachedIsReadOnly(out int value);
  [PreserveSig]int get_CachedMaximum(out double value);
  [PreserveSig]int get_CachedMinimum(out double value);
  [PreserveSig]int get_CachedLargeChange(out double value);
  [PreserveSig]int get_CachedSmallChange(out double value);
 }
 static void SetCurrentValue(IUIAutomationElement target,string value){
  object raw=null;
  try{
   if(target.GetCurrentPattern(UIA_ValuePatternId,out raw)==0 && raw is IUIAutomationValuePattern){Marshal.ThrowExceptionForHR(((IUIAutomationValuePattern)raw).SetValue(value));return;}
   if(raw!=null&&Marshal.IsComObject(raw))Marshal.ReleaseComObject(raw);raw=null;
   int rangeHr=target.GetCurrentPattern(10003,out raw);var range=raw as IRangeWriter;
   if(rangeHr==unchecked((int)0x80040204) || (rangeHr==0 && range==null))throw new InvalidOperationException("[UIA_PATTERN_UNAVAILABLE] This control exposes neither writable Value nor RangeValue. Focus the control and use its supported keyboard controls, or observe it visually (action_sent=false).");
   Marshal.ThrowExceptionForHR(rangeHr);
   double number,min,max;int readOnly;
   if(!Double.TryParse(value,NumberStyles.Float,CultureInfo.InvariantCulture,out number)||Double.IsNaN(number)||Double.IsInfinity(number))throw new ArgumentException("[BAD_REQUEST] RangeValue requires a finite number (action_sent=false)");
   Marshal.ThrowExceptionForHR(range.get_CurrentIsReadOnly(out readOnly));
   Marshal.ThrowExceptionForHR(range.get_CurrentMinimum(out min));Marshal.ThrowExceptionForHR(range.get_CurrentMaximum(out max));
   if(readOnly!=0||number<min||number>max)throw new ArgumentException("[BAD_REQUEST] RangeValue is read-only or outside its range (action_sent=false)");
   Marshal.ThrowExceptionForHR(range.SetValue(number));
  }finally{if(raw!=null&&Marshal.IsComObject(raw))Marshal.ReleaseComObject(raw);}
 }
}
}
