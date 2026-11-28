"""Protocol adapter for one IDLE editor and one task-owned text document."""
import base64
import ctypes
from ctypes import wintypes
from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import queue
import struct
import sys
import tempfile
import threading

MAX_CHARS = 65536


def create_preview_grabber(image):
    # Pillow's Windows screen grab holds the GIL during GDI calls. WinDLL
    # releases it so a stalled sidebar capture cannot hold up Tk requests.
    user = ctypes.WinDLL("user32")
    gdi = ctypes.WinDLL("gdi32")
    handle = wintypes.HANDLE
    pointer = ctypes.c_void_p
    uint = wintypes.UINT
    integer = ctypes.c_int

    def bind(library, name, result, *args):
        function = getattr(library, name)
        function.restype = result
        function.argtypes = args
        return function

    get_dc = bind(user, "GetDC", handle, handle)
    release_dc = bind(user, "ReleaseDC", integer, handle, handle)
    get_rect = bind(user, "GetClientRect", wintypes.BOOL, handle, ctypes.POINTER(wintypes.RECT))
    window_dpi = bind(user, "GetWindowDpiAwarenessContext", handle, handle)
    set_dpi = bind(user, "SetThreadDpiAwarenessContext", handle, handle)
    compatible_dc = bind(gdi, "CreateCompatibleDC", handle, handle)
    delete_dc = bind(gdi, "DeleteDC", wintypes.BOOL, handle)
    make_bitmap = bind(gdi, "CreateDIBSection", handle, handle, pointer, uint, ctypes.POINTER(pointer), handle, wintypes.DWORD)
    select = bind(gdi, "SelectObject", handle, handle, handle)
    delete_bitmap = bind(gdi, "DeleteObject", wintypes.BOOL, handle)
    bitblt = bind(gdi, "BitBlt", wintypes.BOOL, handle, integer, integer, integer, integer, handle, integer, integer, wintypes.DWORD)
    flush = bind(gdi, "GdiFlush", wintypes.BOOL)

    def grab(hwnd):
        source = get_dc(hwnd)
        if not source:
            raise OSError("IDLE window has no device context")
        target = bitmap = previous = None
        try:
            rect = wintypes.RECT()
            dpi = set_dpi(window_dpi(hwnd))
            try:
                if not get_rect(hwnd, ctypes.byref(rect)) or rect.right <= 0 or rect.bottom <= 0:
                    raise OSError("IDLE window has no visible client area")
            finally:
                if dpi:
                    set_dpi(dpi)

            width, height = rect.right, rect.bottom
            # BITMAPINFOHEADER for a top-down, uncompressed 32-bit DIB.
            info = struct.pack("<IiiHHIIiiII", 40, width, -height, 1, 32, 0, 0, 0, 0, 0, 0)
            pixels = pointer()
            target = compatible_dc(source)
            if not target:
                raise OSError("could not create an IDLE preview device context")
            bitmap = make_bitmap(target, info, 0, ctypes.byref(pixels), None, 0)
            if not bitmap:
                raise OSError("could not allocate an IDLE preview bitmap")
            previous = select(target, bitmap)
            if not previous or not bitblt(target, 0, 0, width, height, source, 0, 0, 0x00CC0020) or not flush():
                raise OSError("could not capture the IDLE client area")
            return image.frombytes("RGB", (width, height), ctypes.string_at(pixels, width * height * 4), "raw", "BGRX")
        finally:
            if previous:
                select(target, previous)
            if bitmap:
                delete_bitmap(bitmap)
            if target:
                delete_dc(target)
            release_dc(hwnd, source)

    return grab


def run_editor():
    import tkinter as tk
    from idlelib.editor import EditorWindow
    from PIL import Image, ImageGrab

    grab_preview = create_preview_grabber(Image)

    class TaskEditor(EditorWindow):
        def update_recent_files_list(self, *args, **kwargs):
            pass  # Keep task documents out of the user's IDLE history.

        def get_standard_extension_names(self):
            return []

    root = tk.Tk()
    root.withdraw()
    folder = Path(tempfile.mkdtemp(prefix="dsh-idle-"))
    document = folder / "document.txt"
    recovery = folder / "recovery.txt"
    document.touch()
    editor = TaskEditor(root=root, filename=str(document))
    editor.top.geometry("1080x720")
    editor.top.update_idletasks()
    inbox = queue.Queue(32)
    done = False
    operation = None
    history = {}
    delivered = False
    scroll_pending = False
    preview_pending = False
    preview_frame = None

    def checkpoint():
        temp = recovery.with_suffix(".tmp")
        temp.write_text(editor.text.get("1.0", "end-1c"), encoding="utf-8")
        temp.replace(recovery)

    def read_requests():
        try:
            for line in sys.stdin.buffer:
                if done:
                    return
                inbox.put(json.loads(line))
                root.tk.call(pump_command)
        finally:
            if not done:
                inbox.put(None)
                root.tk.call(pump_command)

    def snapshot_window():
        # wm frame resolves the outer HWND of precisely this Tk toplevel.
        return int(str(editor.top.frame()), 0)

    def capture_window(hwnd, grab):
        pid = ctypes.c_ulong()
        ctypes.windll.user32.GetWindowThreadProcessId(ctypes.c_void_p(hwnd), ctypes.byref(pid))
        if pid.value != os.getpid():
            raise ValueError("IDLE window no longer belongs to this editor")
        im = grab(hwnd)
        resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.BICUBIC)
        im.thumbnail((1600, 1200), resample)
        stream = io.BytesIO()
        im.save(stream, format="JPEG", quality=92, subsampling=0)
        raw = stream.getvalue()
        return dict(dataBase64=base64.b64encode(raw).decode("ascii"), format="jpeg",
                    width=im.width, height=im.height, bytes=len(raw),
                    capturedAt=datetime.now(timezone.utc).isoformat(), sha256=hashlib.sha256(raw).hexdigest())

    def snapshot():
        nonlocal scroll_pending
        editor.text.see("insert")
        scroll_pending = False
        hwnd = snapshot_window()
        root.update_idletasks()
        return capture_window(hwnd, lambda target: ImageGrab.grab(window=target))

    def start_preview():
        nonlocal preview_pending, scroll_pending
        if done:
            return
        try:
            if scroll_pending:
                # Keep the edited line visible without horizontally scrolling a long paste.
                editor.text.see("insert linestart")
                scroll_pending = False
                root.after_idle(start_preview)
                return
            hwnd = snapshot_window()
        except (tk.TclError, ValueError):
            preview_pending = False
            return

        def sample():
            nonlocal preview_pending, preview_frame
            try:
                preview_frame = capture_window(hwnd, grab_preview)
            except (OSError, ValueError):
                pass
            finally:
                preview_pending = False

        threading.Thread(target=sample, daemon=True).start()

    def preview():
        # Background sidebar frames use a one-frame mailbox so the write pipe stays free.
        nonlocal preview_pending, preview_frame
        frame, preview_frame = preview_frame, None
        if not preview_pending:
            preview_pending = True
            root.after_idle(start_preview)
        return frame or {}

    def progress():
        if operation is None:
            return {}
        return {k: operation[k] for k in ("id", "written", "status")}

    def remember():
        if operation and operation["status"] != "running":
            history[operation["id"]] = (hashlib.sha256(operation["text"].encode()).digest(), progress())

    def advance():
        nonlocal scroll_pending
        if not operation or operation["status"] != "running":
            return
        try:
            offset = operation["written"]
            part = operation["text"][offset:offset + 2048]
            start = editor.text.index("insert")
            editor.text.insert("insert", part)
            if editor.text.get(start, "insert") != part:
                raise ValueError("IDLE text readback differed from the requested input")
            scroll_pending = True
            operation["written"] += len(part)
            complete = operation["written"] >= len(operation["text"])
            if complete or operation["written"] % 8192 == 0:
                checkpoint()
            if complete:
                operation["status"] = "completed"
        except Exception as exc:
            operation.update(status="interrupted", error=str(exc))
            checkpoint()
        finally:
            remember()

    def dispatch(method, params):
        nonlocal operation, delivered, done
        busy = operation and operation["status"] == "running"
        if method in ("open", "state"):
            return dict(app="idle", pid=os.getpid(), dirty=not editor.get_saved(),
                        operation=progress(), recoveryPath=str(recovery), savedPath=str(document))
        if method == "capture":
            return preview() if params.get("preview") is True else snapshot()
        if method == "continue":
            if not operation or operation["id"] != params["operationId"]:
                raise ValueError("operation no longer belongs to this editor")
            if operation["status"] == "running" and params["offset"] == operation["written"]:
                advance()
            return progress()
        if method == "release":
            if busy:
                operation["status"] = "interrupted"
                checkpoint()
                remember()
            return {"released": [], "operation": progress()}
        if method == "type":
            op_id, text = params["operationId"], params["text"]
            if isinstance(text, str):
                text = text.replace("\r\n", "\n").replace("\r", "\n")
            if op_id in history:
                digest, receipt = history[op_id]
                if not isinstance(text, str) or hashlib.sha256(text.encode()).digest() != digest:
                    raise ValueError("operationId already belongs to different input")
                return receipt
            if operation and operation["id"] == op_id:
                if operation["text"] != text:
                    raise ValueError("operationId already belongs to different input")
                return progress()
            if busy:
                raise ValueError("IDLE is still typing")
            if not isinstance(text, str) or not text or len(text) > MAX_CHARS or len(editor.text.get("1.0", "end-1c")) + len(text) > MAX_CHARS:
                raise ValueError("document or input exceeds the pilot text limit")
            delivered = False
            operation = dict(id=op_id, text=text, written=0, status="running")
            advance()
            return progress()
        if busy:
            raise ValueError("wait for the current input to finish")
        if method == "save":
            # IDLE owns encoding, line endings and writing the actual file.
            editor.io.save(None)
            if not editor.get_saved():
                raise IOError("IDLE did not confirm saving")
            data = document.read_bytes()
            return dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        if method == "export":
            if not editor.get_saved():
                raise ValueError("save the edited document first")
            data = document.read_bytes()
            return dict(dataBase64=base64.b64encode(data).decode("ascii"), bytes=len(data),
                        sha256=hashlib.sha256(data).hexdigest())
        if method == "delivered":
            if not editor.get_saved() or hashlib.sha256(document.read_bytes()).hexdigest() != params["sha256"]:
                raise ValueError("delivered revision does not match the saved document")
            delivered = True
            return {"acknowledged": True}
        if method == "close":
            if not editor.get_saved():
                return dict(keptOpen=True, recoveryPath=str(recovery))
            done = True
            return dict(closed=True)
        raise ValueError("unsupported IDLE operation")

    def pump():
        nonlocal done
        if done:
            return
        frame = inbox.get_nowait()
        if frame is None or frame.get("kind") == "bye":
            done = True
        elif frame.get("kind") == "request":
            try:
                result = dispatch(frame["method"], frame.get("params") or {})
                reply = dict(v=1, kind="reply", id=frame["id"], result=result)
            except Exception as exc:
                reply = dict(v=1, kind="error", id=frame["id"], code="IDLE_OPERATION_FAILED", reason=str(exc))
            print(json.dumps(reply, ensure_ascii=True), flush=True)
        if done:
            root.quit()

    # Register once so the reader can hand each request directly to Tk's thread.
    pump_command = root.register(pump)
    reader = threading.Thread(target=read_requests, daemon=True)
    root.after(0, reader.start)
    try:
        root.mainloop()
    finally:
        clean_receipt = delivered and done and editor.get_saved()
        done = True
        if not editor.get_saved():
            checkpoint()
        editor._close()
        root.destroy()
        if clean_receipt:
            # Only remove our own received and acknowledged task files.
            for item in (document, recovery):
                item.unlink(missing_ok=True)
            if not any(folder.iterdir()):
                folder.rmdir()


if __name__ == "__main__":
    # The native host has authenticated the parent, selected the WTS child and owns stdin.
    own = ctypes.c_ulong()
    if len(sys.argv) != 3 or not ctypes.windll.kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(own)):
        sys.exit("missing Windows session identity")
    if not (own.value == int(sys.argv[1]) and own.value > 0 and int(sys.argv[2]) > 0 and own.value != int(sys.argv[2])):
        sys.exit("refused editor startup outside the specified child")
    run_editor()

