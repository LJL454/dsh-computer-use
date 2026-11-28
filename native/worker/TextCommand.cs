using System;
namespace DshWorker {
internal static class TextCommand {
 internal static object Run(Scope scope,object args) {
  long hwnd=Convert.ToInt64(R.Member(args,"hwnd")??0);if(hwnd==0)hwnd=DshNative.GetForegroundWindow().ToInt64();
  string text,error;bool truncated;object[] rows;
  DshUia.Engine.ReadText(hwnd,R.Str(R.Member(args,"automationId")),R.Str(R.Member(args,"name")),R.Str(R.Member(args,"controlType")),R.Str(R.Member(args,"className")),Convert.ToInt32(R.Member(args,"index")??0),out text,out truncated,out rows,out error);
  if(error!="")throw new InvalidOperationException(error);
  var converted=R.Array(R.Call(scope,"ConvertFrom-ComRows",new Args(new object[]{rows})));
  return R.Map(new object[]{"action","get_text","value",text,"truncated",truncated,"wrote",false,"matched",converted.Length>0?converted[0]:null});
 }
}
}
