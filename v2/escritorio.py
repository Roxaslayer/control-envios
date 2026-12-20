"""Control de envíos 2.0 para Windows: el sistema de Next Cargo en la PC de la oficina.

Sin ventana negra: arranca la copia de la oficina del sistema (node\\node.exe con
sistema\\nube\\copia.js, del repositorio NextCargo-Aduana), la vigila y la vuelve a abrir
si se cae, abre el sistema en su propia ventana (Edge o Chrome en modo aplicación) y deja
un ícono junto al reloj con el menú. Cerrar la ventana no apaga el sistema: los teléfonos
de la oficina siguen funcionando hasta que se elige "Salir" en ese menú.

La primera vez la ventana pide la llave de esta PC (la da la administración en el sistema,
Configuración, «Copias de la oficina»). Con la PC conectada, lo que había en la 1.4
(datos/envios.db y datos/fotos) pasa solo al sistema, una vez; esos archivos no se tocan.

Solo usa la biblioteca estándar, como la 1.4: corre sobre el Python firmado (Smart App
Control), y node.exe es el oficial, firmado por la OpenJS Foundation.
"""
import argparse
import ctypes
import ctypes.wintypes as w
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
import winreg
from datetime import datetime
from pathlib import Path

import actualizar
import server

APP_KEY = "ControlEnvios"
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
LOG_MAX = 1_000_000
HERE = Path(__file__).resolve().parent
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
CADA_ACTUALIZACION = 6 * 3600   # cada cuánto se mira si hay una versión nueva


# ---- registro (no hay consola donde escribir) ------------------------------

def _rotar(log):
    try:
        if log.exists() and log.stat().st_size > LOG_MAX:
            log.replace(log.with_suffix(".log.1"))
    except OSError:
        pass


def setup_log():
    server.DATA_DIR.mkdir(parents=True, exist_ok=True)
    log = server.DATA_DIR / "registro.log"
    _rotar(log)
    f = open(log, "a", encoding="utf-8", buffering=1)
    sys.stdout = f
    sys.stderr = f


def note(msg):
    print(f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {msg}")


def message(text, error=False):
    flags = 0x10 if error else 0x40  # ícono de error o de información
    ctypes.windll.user32.MessageBoxW(None, text, server.APP_NAME, flags)


def ask(text):
    """Pregunta de sí o no. True si eligen Sí."""
    return ctypes.windll.user32.MessageBoxW(None, text, server.APP_NAME, 0x4 | 0x20) == 6


# ---- ventana ---------------------------------------------------------------

def find_browser():
    roots = [os.environ.get(k) for k in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA")]
    rels = [r"Microsoft\Edge\Application\msedge.exe", r"Google\Chrome\Application\chrome.exe"]
    for rel in rels:
        for root in roots:
            if root and (Path(root) / rel).is_file():
                return str(Path(root) / rel)
    return None


def open_window(port, path="/"):
    url = f"http://localhost:{port}{path}"
    exe = find_browser()
    if not exe:
        webbrowser.open(url)
        return
    # El mismo perfil de la 1.4: la ventana del sistema no se mezcla con el navegador de la oficina.
    profile = Path(os.environ.get("LOCALAPPDATA") or server.DATA_DIR) / APP_KEY / "ventana"
    subprocess.Popen(
        [exe, f"--app={url}", f"--user-data-dir={profile}", "--window-size=1320,860",
         "--no-first-run", "--no-default-browser-check"],
        close_fds=True,
    )


def already_running(port):
    """La versión de Control de envíos que ya contesta en ese puerto (la 1.4 o la 2.0), o None."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/estado", timeout=1.5) as r:
            return str(json.loads(r.read().decode("utf-8"))["version"])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def port_free(port):
    """True si nadie escucha en ese puerto (la versión anterior ya lo soltó)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        s.bind(("0.0.0.0", port))
        return True
    except OSError:
        return False
    finally:
        s.close()


def lan_addresses():
    ips = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith(("127.", "169.254.")):
                ips.add(ip)
    except OSError:
        pass
    return sorted(ips)


# ---- inicio con Windows y acceso directo (igual que la 1.4) ----------------

def launch_command(extra=""):
    cmd = f'"{sys.executable}" "{HERE / "abrir.py"}"'
    return f"{cmd} {extra}".strip()


def startup_enabled():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
            value, _ = winreg.QueryValueEx(k, APP_KEY)
            return value == launch_command("--inicio")
    except OSError:
        return False


def set_startup(on):
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
        if on:
            winreg.SetValueEx(k, APP_KEY, 0, winreg.REG_SZ, launch_command("--inicio"))
        else:
            try:
                winreg.DeleteValue(k, APP_KEY)
            except FileNotFoundError:
                pass


def make_desktop_shortcut():
    """Acceso directo en el escritorio. Las rutas van por variables de entorno, no dentro del comando."""
    env = dict(os.environ)
    env.update(CE_TARGET=sys.executable, CE_ARGS=f'"{HERE / "abrir.py"}"',
               CE_DIR=str(Path(sys.executable).parent), CE_ICON=str(HERE / "icono.ico"))
    ps = (
        "$d=[Environment]::GetFolderPath('Desktop');"
        "$s=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $d 'Control de envíos.lnk'));"
        "$s.TargetPath=$env:CE_TARGET;$s.Arguments=$env:CE_ARGS;$s.WorkingDirectory=$env:CE_DIR;"
        "$s.IconLocation=$env:CE_ICON+',0';$s.Description='Control de envíos';$s.Save()"
    )
    r = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
                       env=env, capture_output=True, timeout=30, creationflags=CREATE_NO_WINDOW)
    if r.returncode != 0:
        raise OSError(r.stderr.decode("utf-8", "replace")[:300])


# ---- el sistema: node.exe con la copia de la oficina -----------------------
# Va dentro de un "trabajo" de Windows que se cierra con este proceso: si Control de envíos
# se cierra o se cae, node.exe se cierra con él y no queda ocupando el puerto.

class _BASIC(ctypes.Structure):
    _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", w.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", w.DWORD),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", w.DWORD), ("SchedulingClass", w.DWORD)]


class _IO(ctypes.Structure):
    _fields_ = [(n, ctypes.c_uint64) for n in ("ReadOps", "WriteOps", "OtherOps", "ReadBytes", "WriteBytes", "OtherBytes")]


class _EXTENDED(ctypes.Structure):
    _fields_ = [("BasicLimitInformation", _BASIC), ("IoInfo", _IO), ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t)]


def _job():
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateJobObjectW.restype = w.HANDLE
    k32.CreateJobObjectW.argtypes = [w.LPVOID, w.LPCWSTR]
    k32.SetInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, w.LPVOID, w.DWORD]
    k32.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
    job = k32.CreateJobObjectW(None, None)
    if not job:
        return None, k32
    info = _EXTENDED()
    info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
        return None, k32
    return job, k32


class Sistema:
    """Arranca node.exe con la copia, lo vuelve a abrir si se cierra solo y lo cierra al salir."""

    def __init__(self, port, lan):
        self.port, self.lan = port, lan
        self.proc = None
        self.stopping = False
        self.job, self.k32 = _job()
        self.fallos = 0
        self.avisado = False

    def command(self):
        args = [str(server.NODE), "--use-system-ca", "--disable-warning=ExperimentalWarning", str(server.COPIA),
                "--puerto", str(self.port), "--datos", str(server.SISTEMA_DATOS), "--programa", server.VERSION]
        if (server.DATA_DIR / "envios.db").is_file():
            args += ["--control-envios", str(server.DATA_DIR)]
        if not self.lan:
            args.append("--solo-esta-pc")
        return args

    def start(self):
        server.SISTEMA_DATOS.mkdir(parents=True, exist_ok=True)
        log = server.DATA_DIR / "sistema.log"
        _rotar(log)
        salida = open(log, "a", encoding="utf-8")
        salida.write(f"\n[{datetime.now():%Y-%m-%d %H:%M:%S}] Abriendo el sistema\n")
        salida.flush()
        self.empezo = time.time()
        self.proc = subprocess.Popen(self.command(), cwd=str(server.COPIA.parent), stdin=subprocess.DEVNULL,
                                     stdout=salida, stderr=subprocess.STDOUT, creationflags=CREATE_NO_WINDOW)
        salida.close()
        if self.job:
            self.k32.AssignProcessToJobObject(self.job, int(self.proc._handle))
        threading.Thread(target=self._watch, args=(self.proc,), daemon=True).start()

    def _watch(self, proc):
        code = proc.wait()
        if self.stopping:
            return
        rapido = time.time() - self.empezo < 15
        self.fallos = self.fallos + 1 if rapido else 0
        note(f"El sistema se cerró solo (código {code}); se vuelve a abrir")
        if self.fallos >= 3 and not self.avisado:
            self.avisado = True
            threading.Thread(target=message, args=("El sistema no pudo abrirse. Se sigue intentando. "
                                                   "Detalles en datos/sistema.log.", True), daemon=True).start()
        time.sleep(min(60, 2 * (self.fallos + 1)))
        if not self.stopping:
            self.start()

    def stop(self):
        self.stopping = True
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()


# ---- actualizaciones (desde GitHub, como la 1.4) ---------------------------

DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200


def restart_after_update(port, lan, tray):
    """Abre la versión nueva y cierra esta. La opción --tras-actualizar no se cambia nunca:
    la usa la versión anterior para abrir la siguiente."""
    args = [sys.executable, str(HERE / "abrir.py"), "--tras-actualizar", "--puerto", str(port)]
    if not lan:
        args.append("--solo-esta-pc")
    try:
        subprocess.Popen(args, close_fds=True, creationflags=DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
        note("Abriendo la versión nueva")
    except OSError as e:
        note(f"No se pudo abrir la versión nueva: {e!r}")
        message("La versión nueva quedó instalada, pero no se pudo abrir sola. "
                "Ábrala con el acceso directo del escritorio.", error=True)
    if tray is not None:
        user32.PostMessageW(tray.hwnd, WM_CLOSE, 0, 0)


def update_now(tray, quiet=False):
    """Busca una versión nueva; si la hay y la aceptan, la instala y vuelve a abrir el programa."""
    base = server.base_dir()
    if not actualizar.is_portable(base):
        if not quiet:
            message("Esta copia del programa no se actualiza sola.")
        return
    try:
        rel = actualizar.latest(server.VERSION, force=not quiet)
    except actualizar.UpdateError as e:
        note(f"Buscar actualización: {e} {e.detail}")
        if not quiet:
            message(f"No se pudo buscar la versión nueva: {e}.", error=True)
        return
    if not actualizar.is_newer(rel["version"], server.VERSION):
        if not quiet:
            message(f"Ya tiene la última versión ({server.VERSION}).")
        return
    if quiet:
        tray.balloon_now("Hay una versión nueva de Control de envíos",
                         f"La {rel['version']}. Para instalarla: «Buscar actualización» en este ícono.")
        return
    notas = (rel.get("notas") or "").strip()[:700]
    if not ask(f"Hay una versión nueva: la {rel['version']}.\n\n{notas}\n\n¿Instalarla ahora? "
               "El sistema se cierra un momento y vuelve a abrir solo. Los datos no se tocan."):
        return
    if not actualizar.INSTALL_LOCK.acquire(blocking=False):
        return
    try:
        tray.balloon_now("Actualizando Control de envíos", "Descargando la versión nueva. Tarda unos minutos.")
        stage = actualizar.download_and_stage(rel, base, server.VERSION)
        actualizar.apply(stage, base)
    except actualizar.UpdateError as e:
        actualizar.INSTALL_LOCK.release()
        note(f"Actualizar: {e} {e.detail}")
        message(f"No se pudo actualizar: {e}", error=True)
        return
    note(f"Actualizado de {server.VERSION} a {rel['version']}; reiniciando")
    restart_after_update(tray.port, tray.lan, tray)


# ---- ícono junto al reloj (API de Windows por ctypes, igual que la 1.4) ----

LRESULT = ctypes.c_ssize_t
WNDPROC = ctypes.WINFUNCTYPE(LRESULT, w.HWND, w.UINT, w.WPARAM, w.LPARAM)


class WNDCLASSEXW(ctypes.Structure):
    _fields_ = [("cbSize", w.UINT), ("style", w.UINT), ("lpfnWndProc", WNDPROC),
                ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int),
                ("hInstance", w.HINSTANCE), ("hIcon", w.HICON), ("hCursor", w.HANDLE),
                ("hbrBackground", w.HBRUSH), ("lpszMenuName", w.LPCWSTR),
                ("lpszClassName", w.LPCWSTR), ("hIconSm", w.HICON)]


class GUID(ctypes.Structure):
    _fields_ = [("Data1", w.DWORD), ("Data2", w.WORD), ("Data3", w.WORD),
                ("Data4", ctypes.c_ubyte * 8)]


class NOTIFYICONDATAW(ctypes.Structure):
    _fields_ = [("cbSize", w.DWORD), ("hWnd", w.HWND), ("uID", w.UINT), ("uFlags", w.UINT),
                ("uCallbackMessage", w.UINT), ("hIcon", w.HICON), ("szTip", w.WCHAR * 128),
                ("dwState", w.DWORD), ("dwStateMask", w.DWORD), ("szInfo", w.WCHAR * 256),
                ("uVersion", w.UINT), ("szInfoTitle", w.WCHAR * 64), ("dwInfoFlags", w.DWORD),
                ("guidItem", GUID), ("hBalloonIcon", w.HICON)]


NIM_ADD, NIM_MODIFY, NIM_DELETE = 0, 1, 2
NIF_MESSAGE, NIF_ICON, NIF_TIP, NIF_INFO = 0x1, 0x2, 0x4, 0x10
WM_DESTROY, WM_CLOSE, WM_NULL = 0x2, 0x10, 0x0
WM_LBUTTONUP, WM_LBUTTONDBLCLK, WM_RBUTTONUP = 0x202, 0x203, 0x205
WM_TRAY = 0x8000 + 1  # WM_APP + 1
MF_STRING, MF_GRAYED, MF_CHECKED, MF_SEPARATOR = 0x0, 0x1, 0x8, 0x800
TPM_RIGHTBUTTON, TPM_NONOTIFY, TPM_RETURNCMD = 0x2, 0x80, 0x100
IMAGE_ICON, LR_LOADFROMFILE = 1, 0x10

user32 = ctypes.WinDLL("user32", use_last_error=True)
shell32 = ctypes.WinDLL("shell32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

user32.DefWindowProcW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
user32.DefWindowProcW.restype = LRESULT
user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
user32.RegisterClassExW.restype = w.ATOM
user32.CreateWindowExW.argtypes = [w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD, ctypes.c_int,
                                   ctypes.c_int, ctypes.c_int, ctypes.c_int, w.HWND, w.HMENU,
                                   w.HINSTANCE, w.LPVOID]
user32.CreateWindowExW.restype = w.HWND
user32.LoadImageW.argtypes = [w.HINSTANCE, w.LPCWSTR, w.UINT, ctypes.c_int, ctypes.c_int, w.UINT]
user32.LoadImageW.restype = w.HANDLE
user32.CreatePopupMenu.restype = w.HMENU
user32.AppendMenuW.argtypes = [w.HMENU, w.UINT, ctypes.c_size_t, w.LPCWSTR]
user32.TrackPopupMenu.argtypes = [w.HMENU, w.UINT, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                  w.HWND, w.LPVOID]
user32.TrackPopupMenu.restype = ctypes.c_int
user32.DestroyMenu.argtypes = [w.HMENU]
user32.SetForegroundWindow.argtypes = [w.HWND]
user32.PostMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
user32.DestroyWindow.argtypes = [w.HWND]
user32.GetMessageW.argtypes = [ctypes.POINTER(w.MSG), w.HWND, w.UINT, w.UINT]
user32.TranslateMessage.argtypes = [ctypes.POINTER(w.MSG)]
user32.DispatchMessageW.argtypes = [ctypes.POINTER(w.MSG)]
user32.DispatchMessageW.restype = LRESULT
user32.RegisterWindowMessageW.argtypes = [w.LPCWSTR]
user32.RegisterWindowMessageW.restype = w.UINT
shell32.Shell_NotifyIconW.argtypes = [w.DWORD, ctypes.POINTER(NOTIFYICONDATAW)]
shell32.Shell_NotifyIconW.restype = w.BOOL
kernel32.GetModuleHandleW.argtypes = [w.LPCWSTR]
kernel32.GetModuleHandleW.restype = w.HMODULE


class Tray:
    """Ícono junto al reloj con su menú. Corre en el hilo principal."""

    ABRIR, TELEFONO, CARPETA, ACTUALIZAR, INICIO, ACCESO, SALIR = range(1, 8)

    def __init__(self, port, lan, balloon=None):
        self.port, self.lan = port, lan
        self.balloon = balloon
        self._proc = WNDPROC(self._wndproc)  # se guarda para que no lo libere el recolector
        self.taskbar_created = user32.RegisterWindowMessageW("TaskbarCreated")
        hinst = kernel32.GetModuleHandleW(None)
        wc = WNDCLASSEXW()
        wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
        wc.lpfnWndProc = self._proc
        wc.hInstance = hinst
        wc.lpszClassName = "ControlEnviosTray"
        user32.RegisterClassExW(ctypes.byref(wc))
        self.hwnd = user32.CreateWindowExW(0, wc.lpszClassName, server.APP_NAME, 0,
                                           0, 0, 0, 0, None, None, hinst, None)
        self.hicon = user32.LoadImageW(None, str(HERE / "icono.ico"), IMAGE_ICON, 0, 0, LR_LOADFROMFILE)
        self._add()

    def _nid(self):
        nid = NOTIFYICONDATAW()
        nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
        nid.hWnd = self.hwnd
        nid.uID = 1
        return nid

    def _add(self):
        nid = self._nid()
        nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
        nid.uCallbackMessage = WM_TRAY
        nid.hIcon = self.hicon
        nid.szTip = "Control de envíos · Next Cargo"
        ok = shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid))
        note(f"Ícono junto al reloj: {'listo' if ok else 'no se pudo mostrar'}")
        if self.balloon:
            self.balloon_now(*self.balloon)
            self.balloon = None

    def balloon_now(self, title, text):
        nid = self._nid()
        nid.uFlags = NIF_INFO
        nid.szInfoTitle, nid.szInfo = title[:63], text[:255]
        shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid))

    def _menu(self):
        m = user32.CreatePopupMenu()
        user32.AppendMenuW(m, MF_STRING, self.ABRIR, "Abrir Control de envíos")
        user32.AppendMenuW(m, MF_STRING | (0 if self.lan else MF_GRAYED), self.TELEFONO, "Conectar un teléfono")
        user32.AppendMenuW(m, MF_STRING, self.CARPETA, "Abrir carpeta de datos")
        user32.AppendMenuW(m, MF_STRING, self.ACTUALIZAR, "Buscar actualización")
        user32.AppendMenuW(m, MF_SEPARATOR, 0, None)
        user32.AppendMenuW(m, MF_STRING | (MF_CHECKED if startup_enabled() else 0), self.INICIO, "Abrir al encender la PC")
        user32.AppendMenuW(m, MF_STRING, self.ACCESO, "Crear acceso directo en el escritorio")
        user32.AppendMenuW(m, MF_SEPARATOR, 0, None)
        user32.AppendMenuW(m, MF_STRING, self.SALIR, "Salir (los teléfonos dejan de funcionar)")
        pt = w.POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        user32.SetForegroundWindow(self.hwnd)
        cmd = user32.TrackPopupMenu(m, TPM_RIGHTBUTTON | TPM_NONOTIFY | TPM_RETURNCMD, pt.x, pt.y, 0, self.hwnd, None)
        user32.PostMessageW(self.hwnd, WM_NULL, 0, 0)
        user32.DestroyMenu(m)
        if cmd:
            self._run(cmd)

    def _run(self, cmd):
        try:
            if cmd == self.ABRIR:
                open_window(self.port)
            elif cmd == self.TELEFONO:
                ips = lan_addresses()
                message("En el teléfono, conectado al wifi de la oficina, abra Chrome y escriba:\n\n"
                        + ("\n".join(f"http://{ip}:{self.port}" for ip in ips) or "(esta PC no está en ninguna red)")
                        + "\n\nEntre con su usuario y contraseña del sistema.")
            elif cmd == self.CARPETA:
                os.startfile(server.DATA_DIR)
            elif cmd == self.ACTUALIZAR:
                threading.Thread(target=update_now, args=(self,), daemon=True).start()
            elif cmd == self.INICIO:
                set_startup(not startup_enabled())
            elif cmd == self.ACCESO:
                make_desktop_shortcut()
                message("Listo: el acceso directo «Control de envíos» está en el escritorio.")
            elif cmd == self.SALIR:
                note("Cerrado desde el menú")
                user32.DestroyWindow(self.hwnd)
        except (OSError, subprocess.SubprocessError) as e:
            note(f"Error en el menú ({cmd}): {e!r}")
            message("No se pudo completar esa acción. Detalles en datos/registro.log.", error=True)

    def _wndproc(self, hwnd, msg, wparam, lparam):
        if msg == WM_TRAY:
            if lparam in (WM_LBUTTONUP, WM_LBUTTONDBLCLK):
                open_window(self.port)
            elif lparam == WM_RBUTTONUP:
                self._menu()
            return 0
        if msg == self.taskbar_created and msg:  # el Explorador se reinició: volver a poner el ícono
            self._add()
            return 0
        if msg == WM_CLOSE:
            user32.DestroyWindow(hwnd)
            return 0
        if msg == WM_DESTROY:
            shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(self._nid()))
            user32.PostQuitMessage(0)
            return 0
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def loop(self):
        msg = w.MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))


# ---- arranque --------------------------------------------------------------

def main():
    p = argparse.ArgumentParser(description=server.APP_NAME)
    p.add_argument("--puerto", type=int, default=8765)
    p.add_argument("--solo-esta-pc", action="store_true")
    p.add_argument("--inicio", action="store_true", help="Arranque con Windows: sin abrir ventana")
    p.add_argument("--borrar-pin", action="store_true", help=argparse.SUPPRESS)  # de la 1.4: ya no hay PIN
    p.add_argument("--tras-actualizar", action="store_true", help=argparse.SUPPRESS)
    args = p.parse_args()

    nuevo = not server.DATA_DIR.exists()
    setup_log()
    port, lan = args.puerto, not args.solo_esta_pc
    portable = actualizar.is_portable(server.base_dir())

    if args.tras_actualizar:
        # La versión anterior se está cerrando: esperar a que suelte el puerto.
        for _ in range(120):
            if port_free(port):
                break
            time.sleep(0.5)
        note(f"Versión {server.VERSION} abierta después de actualizar")
    else:
        running = already_running(port)
        if running:
            # Ya está abierto (por ejemplo desde el inicio de Windows): solo muestra la ventana.
            if running != server.VERSION and actualizar.is_newer(server.VERSION, running):
                message(f"Está abierta la versión anterior del programa ({running}). Ciérrela con "
                        "«Salir» en el ícono junto al reloj y vuelva a abrir esta "
                        f"({server.VERSION}).")
            elif not args.inicio:
                open_window(port)
            return
        if not port_free(port):
            note(f"Puerto {port} ocupado por otro programa")
            message(f"Otro programa está usando el puerto {port}. Cierre ese programa "
                    "o abra el sistema con otro puerto (--puerto 8766).", error=True)
            return

    if portable:
        removed = actualizar.cleanup(server.base_dir())
        if removed:
            note(f"Limpieza de la actualización: {removed} archivos viejos borrados")

    if not server.NODE.is_file() or not server.COPIA.is_file():
        note(f"Falta {server.NODE if not server.NODE.is_file() else server.COPIA}")
        message("Al programa le faltan archivos. Vuelva a descargarlo desde la página de Control de envíos.", error=True)
        return

    sistema = Sistema(port, lan)
    sistema.start()
    note(f"Sistema abierto en el puerto {port}; red: {', '.join(lan_addresses()) or 'ninguna'}")
    for _ in range(60):   # hasta que contesta, para no abrir una ventana vacía
        if already_running(port):
            break
        time.sleep(0.5)

    if nuevo:
        try:
            make_desktop_shortcut()
            note("Acceso directo creado en el escritorio")
        except (OSError, subprocess.SubprocessError) as e:
            note(f"No se pudo crear el acceso directo: {e!r}")

    # Después de actualizar desde la 1.4, su ventana sigue abierta y se recarga sola.
    if not args.inicio and not args.tras_actualizar:
        open_window(port)
    conectada = (server.SISTEMA_DATOS / "copia.json").is_file()
    balloon = None
    if args.tras_actualizar:
        balloon = ("Control de envíos " + server.VERSION, "Ahora es el sistema de Next Cargo. "
                   + ("Sus envíos siguen igual." if conectada else "Conecte esta PC con la llave que le da la administración."))
    elif nuevo or not conectada:
        balloon = ("Control de envíos está abierto", "Aunque cierre la ventana, sigue funcionando para los teléfonos. "
                   "Para abrirlo o cerrarlo, use este ícono.")
    tray = Tray(port, lan, balloon)

    def revisar():
        while True:
            time.sleep(CADA_ACTUALIZACION)
            update_now(tray, quiet=True)
    threading.Thread(target=revisar, daemon=True).start()
    try:
        tray.loop()
    finally:
        sistema.stop()


if __name__ == "__main__":
    main()
