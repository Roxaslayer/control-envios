"""Control de envíos para Windows, como programa de escritorio.

Sin ventana negra: arranca el servidor, abre el sistema en su propia ventana
(Edge o Chrome en modo aplicación, sin barra de direcciones) y deja un ícono
junto al reloj con el menú. Cerrar la ventana no apaga el sistema: los teléfonos
siguen funcionando hasta que se elige "Salir" en ese menú.

Solo usa la biblioteca estándar: el ícono junto al reloj se hace con la API de
Windows por ctypes, para que el programa corra sobre el Python firmado sin
cargar ninguna DLL sin firma (Smart App Control las bloquea).
"""
import argparse
import ctypes
import ctypes.wintypes as w
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
import winreg
from datetime import datetime
from http.server import ThreadingHTTPServer
from pathlib import Path

import actualizar
import server

APP_KEY = "ControlEnvios"
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
LOG_MAX = 1_000_000
HERE = Path(__file__).resolve().parent


# ---- registro (no hay consola donde escribir) ------------------------------

def setup_log():
    server.DATA_DIR.mkdir(parents=True, exist_ok=True)
    log = server.DATA_DIR / "registro.log"
    try:
        if log.exists() and log.stat().st_size > LOG_MAX:
            log.replace(log.with_suffix(".log.1"))
    except OSError:
        pass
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
    # Perfil propio: la ventana del sistema no se mezcla con el navegador de la oficina.
    profile = Path(os.environ.get("LOCALAPPDATA") or server.DATA_DIR) / APP_KEY / "ventana"
    subprocess.Popen(
        [exe, f"--app={url}", f"--user-data-dir={profile}", "--window-size=1320,860",
         "--no-first-run", "--no-default-browser-check"],
        close_fds=True,
    )


def already_running(port):
    """La versión del sistema que ya está abierto en ese puerto, o None."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/estado", timeout=1.5) as r:
            return str(json.loads(r.read().decode("utf-8"))["version"])
    except (OSError, ValueError, KeyError, TypeError):
        return None


# ---- inicio con Windows y acceso directo -----------------------------------

def launch_command(extra=""):
    """Cómo se abre este programa: el .exe del Python firmado más el script de arranque."""
    cmd = f'"{sys.executable}" "{HERE / "abrir.py"}"'
    return f"{cmd} {extra}".strip()


def startup_value():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
            return winreg.QueryValueEx(k, APP_KEY)[0]
    except OSError:
        return None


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
    """Acceso directo en el escritorio con el ícono de Next Cargo.
    Las rutas van por variables de entorno, no dentro del comando."""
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
                       env=env, capture_output=True, timeout=30,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if r.returncode != 0:
        raise OSError(r.stderr.decode("utf-8", "replace")[:300])


# ---- traer los datos de una copia anterior ---------------------------------
# Si la versión nueva se descomprimió en otra carpeta en vez de encima de la
# anterior, al abrirla por primera vez se ofrece traer los datos de aquella.

SKIP_WALK = {"appdata", "node_modules", ".git", "windows", "program files",
             "program files (x86)", "$recycle.bin", "datos", "app"}


def _shell_places():
    """Escritorio y Documentos reales (pueden estar en OneDrive) y el acceso directo."""
    ps = ("[Console]::OutputEncoding=[Text.Encoding]::UTF8;"
          "$d=[Environment]::GetFolderPath('Desktop');$o=[Environment]::GetFolderPath('MyDocuments');"
          "$l=Join-Path $d 'Control de envíos.lnk';$a='';"
          "if(Test-Path -LiteralPath $l){$a=(New-Object -ComObject WScript.Shell).CreateShortcut($l).Arguments};"
          "@{escritorio=$d;documentos=$o;acceso=$a}|ConvertTo-Json -Compress")
    try:
        r = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
                           capture_output=True, timeout=30,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return json.loads(r.stdout.decode("utf-8-sig") or "{}")
    except (OSError, subprocess.SubprocessError, ValueError):
        return {}


def _install_from_command(text):
    """De '"...\\Control de envios.exe" "...\\app\\abrir.py" --inicio' saca la carpeta."""
    m = re.search(r'"([^"]+)[\\/]app[\\/]abrir\.py"', text or "")
    return Path(m.group(1)) if m else None


def previous_installs():
    """Otras carpetas del sistema con datos, la más usada hace menos tiempo primero."""
    here = server.base_dir().resolve()
    found, seen = [], set()

    def consider(base):
        try:
            base = Path(base).resolve()
        except OSError:
            return
        if base == here or base in seen:
            return
        seen.add(base)
        if (base / "datos" / "envios.db").is_file() and any(base.glob("python3*._pth")):
            found.append(base)

    places = _shell_places()
    for cmd in (startup_value(), places.get("acceso")):
        old = _install_from_command(cmd)
        if old:
            consider(old)

    home = Path.home()
    roots = [(places.get("escritorio"), 3), (places.get("documentos"), 3),
             (home / "Downloads", 3), (home / "Desktop", 3), (home / "Documents", 3), (home, 2)]
    budget = [20000]
    for root, depth in roots:
        if root and Path(root).is_dir():
            _walk(Path(root), depth, consider, budget)
    return sorted(found, key=lambda b: (b / "datos" / "envios.db").stat().st_mtime, reverse=True)


def _walk(folder, depth, consider, budget):
    if depth < 0 or budget[0] <= 0:
        return
    try:
        entries = list(os.scandir(folder))
    except OSError:
        return
    budget[0] -= len(entries)
    names = {e.name.lower() for e in entries}
    if "datos" in names and any(n.startswith("python3") and n.endswith("._pth") for n in names):
        consider(folder)
        return
    for e in entries:
        if e.is_dir(follow_symlinks=False) and e.name.lower() not in SKIP_WALK \
                and not e.name.startswith("."):
            _walk(Path(e.path), depth - 1, consider, budget)


def bring_data(old_base):
    """Copia la base y los respaldos de la carpeta anterior. La anterior no se toca."""
    old = old_base / "datos"
    server.DATA_DIR.mkdir(parents=True, exist_ok=True)
    if (old / "respaldos").is_dir():
        shutil.copytree(old / "respaldos", server.BACKUP_DIR, dirs_exist_ok=True)
    if (old / "fotos").is_dir():
        shutil.copytree(old / "fotos", server.FOTOS_DIR, dirs_exist_ok=True)
    tmp = server.DB_PATH.with_name("envios.db.copiando")
    src = sqlite3.connect(old / "envios.db", timeout=10)
    dst = sqlite3.connect(tmp)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    os.replace(tmp, server.DB_PATH)


def offer_previous_data():
    try:
        olds = previous_installs()
    except OSError as e:
        note(f"No se pudo buscar una copia anterior: {e!r}")
        return False
    if not olds:
        return False
    old = olds[0]
    note(f"Copia anterior con datos: {old}")
    if not ask("Encontré los datos de una versión anterior del sistema en:\n\n"
               f"{old}\n\n¿Quieres traerlos a esta versión? Los envíos, las fotos, las "
               "personas con su PIN y los ajustes quedan igual. La carpeta anterior no se toca."):
        note("No quisieron traer los datos anteriores")
        return False
    try:
        bring_data(old)
    except (OSError, sqlite3.Error) as e:
        note(f"No se pudieron traer los datos: {e!r}")
        message("No se pudieron traer los datos de la versión anterior. Siguen a salvo en "
                f"{old}. Detalles en datos/registro.log.", error=True)
        return False
    note("Datos anteriores traídos")
    # El acceso directo y el inicio con Windows apuntaban a la carpeta anterior.
    try:
        make_desktop_shortcut()
    except (OSError, subprocess.SubprocessError) as e:
        note(f"No se pudo rehacer el acceso directo: {e!r}")
    if startup_value():
        try:
            set_startup(True)
        except OSError as e:
            note(f"No se pudo cambiar el inicio con Windows: {e!r}")
    message("Listo: se trajeron los envíos, las fotos, las personas y los ajustes de la versión anterior. "
            "El acceso directo del escritorio ahora abre esta versión.")
    return True


# ---- reinicio después de actualizar ----------------------------------------

DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200


def restart_after_update(port, lan, tray):
    """Abre la versión nueva y cierra esta. La opción --tras-actualizar no se cambia nunca:
    la usa la versión anterior para abrir la siguiente."""
    args = [sys.executable, str(HERE / "abrir.py"), "--tras-actualizar", "--puerto", str(port)]
    if not lan:
        args.append("--solo-esta-pc")
    try:
        subprocess.Popen(args, close_fds=True,
                         creationflags=DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
        note("Abriendo la versión nueva")
    except OSError as e:
        note(f"No se pudo abrir la versión nueva: {e!r}")
        message("La versión nueva quedó instalada, pero no se pudo abrir sola. "
                "Ábrela con el acceso directo del escritorio.", error=True)
    if tray is not None:
        user32.PostMessageW(tray.hwnd, WM_CLOSE, 0, 0)


# ---- ícono junto al reloj (API de Windows por ctypes) ----------------------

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

    ABRIR, TELEFONO, CARPETA, INICIO, ACCESO, SALIR = range(1, 7)

    def __init__(self, port, first_run, balloon=None):
        self.port = port
        self.first_run = first_run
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
        self.hicon = user32.LoadImageW(None, str(HERE / "icono.ico"), IMAGE_ICON, 0, 0,
                                       LR_LOADFROMFILE)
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
        note(f"Ícono junto al reloj: {'listo' if ok else 'no se pudo mostrar'}"
             f" (ícono {'cargado' if self.hicon else 'no encontrado'})")
        if self.first_run:
            nid.uFlags = NIF_INFO
            nid.szInfoTitle = "Control de envíos está abierto"
            nid.szInfo = ("Aunque cierres la ventana, sigue funcionando para los teléfonos. "
                          "Para abrirlo o cerrarlo, usa este ícono.")
            shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid))
            self.first_run = False
        elif self.balloon:
            nid.uFlags = NIF_INFO
            nid.szInfoTitle, nid.szInfo = self.balloon
            shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid))
            self.balloon = None

    def _menu(self):
        m = user32.CreatePopupMenu()
        user32.AppendMenuW(m, MF_STRING, self.ABRIR, "Abrir Control de envíos")
        user32.AppendMenuW(m, MF_STRING | (0 if server.RUNTIME["lan"] else MF_GRAYED),
                           self.TELEFONO, "Conectar un teléfono")
        user32.AppendMenuW(m, MF_STRING, self.CARPETA, "Abrir carpeta de datos")
        user32.AppendMenuW(m, MF_SEPARATOR, 0, None)
        user32.AppendMenuW(m, MF_STRING | (MF_CHECKED if startup_enabled() else 0),
                           self.INICIO, "Abrir al encender la PC")
        user32.AppendMenuW(m, MF_STRING, self.ACCESO, "Crear acceso directo en el escritorio")
        user32.AppendMenuW(m, MF_SEPARATOR, 0, None)
        user32.AppendMenuW(m, MF_STRING, self.SALIR, "Salir (los teléfonos dejan de funcionar)")
        pt = w.POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        user32.SetForegroundWindow(self.hwnd)
        cmd = user32.TrackPopupMenu(m, TPM_RIGHTBUTTON | TPM_NONOTIFY | TPM_RETURNCMD,
                                    pt.x, pt.y, 0, self.hwnd, None)
        user32.PostMessageW(self.hwnd, WM_NULL, 0, 0)
        user32.DestroyMenu(m)
        if cmd:
            self._run(cmd)

    def _run(self, cmd):
        try:
            if cmd == self.ABRIR:
                open_window(self.port)
            elif cmd == self.TELEFONO:
                open_window(self.port, "/#telefono")
            elif cmd == self.CARPETA:
                os.startfile(server.DATA_DIR)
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
    p.add_argument("--borrar-pin", action="store_true")
    p.add_argument("--tras-actualizar", action="store_true", help=argparse.SUPPRESS)
    args = p.parse_args()

    setup_log()
    port = args.puerto
    portable = actualizar.is_portable(server.base_dir())

    if args.tras_actualizar:
        # La versión anterior se está cerrando: esperar a que suelte el puerto.
        for _ in range(60):
            if already_running(port) is None:
                break
            time.sleep(0.5)
        time.sleep(1)
        note(f"Versión {server.VERSION} abierta después de actualizar")
    else:
        running = already_running(port)
        if running:
            # Ya está abierto (por ejemplo desde el inicio de Windows): solo muestra la ventana.
            if running != server.VERSION and actualizar.is_newer(server.VERSION, running):
                message(f"Está abierta la versión anterior del sistema ({running}). Ciérrala con "
                        "«Salir» en el ícono junto al reloj y vuelve a abrir esta "
                        f"({server.VERSION}).")
            elif not args.inicio:
                open_window(port)
            return

    if portable:
        removed = actualizar.cleanup(server.base_dir())
        if removed:
            note(f"Limpieza de la actualización: {removed} archivos viejos borrados")

    brought = False
    if portable and not server.DB_PATH.exists() and not args.inicio and not args.tras_actualizar:
        brought = offer_previous_data()

    first_run = not server.DB_PATH.exists()
    server.init_db()
    if args.borrar_pin:
        server.borrar_pin()
        note("PIN de la administración borrado")
        message("PIN de la administración borrado. Al abrir el sistema podrás crear uno nuevo. "
                "Las demás personas siguen con el suyo.")
    try:
        server.daily_backup()
    except (OSError, server.sqlite3.Error) as e:
        note(f"No se pudo hacer el respaldo del día: {e!r}")

    host = "127.0.0.1" if args.solo_esta_pc else "0.0.0.0"
    httpd = None
    for _ in range(20 if args.tras_actualizar else 1):
        try:
            httpd = ThreadingHTTPServer((host, port), server.Handler)
            break
        except OSError as e:
            err = e
            time.sleep(0.5)
    if httpd is None:
        note(f"Puerto {port} ocupado: {err!r}")
        message(f"Otro programa está usando el puerto {port}. Cierra ese programa "
                f"o abre el sistema con otro puerto (--puerto 8766).", error=True)
        return
    httpd.daemon_threads = True
    server.RUNTIME.update(port=port, lan=not args.solo_esta_pc)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    server.start_bcv_thread()
    note(f"Abierto en el puerto {port}; red: {', '.join(server.lan_addresses()) or 'ninguna'}")

    if first_run and not brought:
        try:
            make_desktop_shortcut()
            note("Acceso directo creado en el escritorio")
        except (OSError, subprocess.SubprocessError) as e:
            note(f"No se pudo crear el acceso directo: {e!r}")

    if not args.inicio and not args.tras_actualizar:
        open_window(port)
    balloon = (("Control de envíos actualizado", f"Ya tienes la versión {server.VERSION}. "
                "Tus envíos siguen igual.") if args.tras_actualizar else None)
    tray = Tray(port, first_run, balloon)
    server.RUNTIME["reiniciar"] = lambda: restart_after_update(port, not args.solo_esta_pc, tray)
    try:
        tray.loop()
    finally:
        httpd.shutdown()
        httpd.server_close()


if __name__ == "__main__":
    main()
